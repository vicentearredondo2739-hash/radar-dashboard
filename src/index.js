/**
 * Radar Attack Dashboard — Cloudflare Worker
 *
 *  scheduled()  every 15 min: pulls attack data from the Cloudflare Radar API and
 *               stores hourly snapshots in D1 (our own history).
 *  fetch()      /api/* JSON endpoints read by the frontend in /public.
 *
 * Secret: RADAR_TOKEN (API token with "Account → Radar → Read").
 */

const RADAR = "https://api.cloudflare.com/client/v4/radar/attacks";
const LAYERS = ["layer7", "layer3"];
const DIRECTIONS = ["target", "origin"];
// Attack "type" dimension per layer: L7 = which product mitigated it (DDoS, WAF, bots…),
// L3 = network attack vector (SYN flood, UDP flood…).
const TYPE_DIMENSION = { layer7: "mitigation_product", layer3: "vector" };
const TOP_LIMIT = 50; // countries per hour/layer/direction (keeps D1 writes well under the free tier)
const HOUR = 3600;
const DAY = 86400;
const RETENTION_DAYS = 90;
const BACKFILL_DAYS = 7; // fill gaps in the last week…
const BACKFILL_PER_RUN = 4; // …a few hours per run (7 days done in ~11 hours)

// Spike rules: a country's share in the latest hour vs its average over the previous 24h.
const SPIKE = { minPct: 100, minBaselineShare: 0.3, minCurrentShare: 1, minBaselineHours: 3 };

// ───────────────────────────── Radar client ─────────────────────────────

async function radar(env, path, params = {}) {
  const url = new URL(`${RADAR}/${path}`);
  for (const [k, v] of Object.entries({ ...params, format: "json" })) url.searchParams.set(k, String(v));
  const res = await fetch(url, { headers: { Authorization: `Bearer ${env.RADAR_TOKEN}` } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) {
    const msg = body?.errors?.map((e) => e.message).join("; ") || res.statusText;
    throw new Error(`${path}: HTTP ${res.status} ${msg}`);
  }
  return body.result;
}

const iso = (sec) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

const toShares = (obj) =>
  Object.fromEntries(
    Object.entries(obj ?? {})
      .map(([k, v]) => [k, num(v)])
      .filter(([, v]) => v !== null && v > 0),
  );

// Attack-type shares for the hour. The /summary/* endpoints are deprecated and may come back
// empty, so fall back to /timeseries_groups/* over the last day and use its latest non-empty point.
async function attackTypes(env, layer, window) {
  const dim = TYPE_DIMENSION[layer];
  const summary = await radar(env, `${layer}/summary/${dim}`, window).catch(() => null);
  const fromSummary = toShares(summary?.summary_0);
  if (Object.keys(fromSummary).length) return fromSummary;

  const groups = await radar(env, `${layer}/timeseries_groups/${dim}`, { dateRange: "1d", aggInterval: "1h" });
  const serie = groups.serie_0 ?? {};
  const keys = Object.keys(serie).filter((k) => k !== "timestamps" && Array.isArray(serie[k]));
  const len = serie.timestamps?.length ?? 0;
  for (let i = len - 1; i >= 0; i--) {
    const point = toShares(Object.fromEntries(keys.map((k) => [k, serie[k][i]])));
    if (Object.keys(point).length) return point;
  }
  throw new Error(`${layer} attack types: summary and timeseries_groups returned no data (keys: ${Object.keys(serie).join(", ") || "none"})`);
}

// Most recent hours in the backfill window that have no country data yet.
// Each costs 4 Radar requests; keep the total per run under the free plan's 50 subrequests.
async function missingHours(env, hour) {
  const from = hour - BACKFILL_DAYS * DAY;
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT hour FROM country_hourly WHERE layer = 'layer7' AND direction = 'target' AND hour >= ? AND hour < ?",
  )
    .bind(from, hour)
    .all();
  const have = new Set(results.map((r) => r.hour));
  const missing = [];
  for (let h = hour - HOUR; h >= from && missing.length < BACKFILL_PER_RUN; h -= HOUR) if (!have.has(h)) missing.push(h);
  return missing;
}

// ───────────────────────────── Collector ─────────────────────────────

export async function collect(env) {
  if (!env.RADAR_TOKEN) throw new Error("RADAR_TOKEN secret is not set (npx wrangler secret put RADAR_TOKEN)");

  const now = Math.floor(Date.now() / 1000);
  // Last complete UTC hour. Shares (not volumes) are stored, so a slightly
  // incomplete hour because of Radar's processing delay is still meaningful.
  const hour = Math.floor(now / HOUR) * HOUR - HOUR;
  const window = { dateStart: iso(hour), dateEnd: iso(hour + HOUR) };

  const stmts = [];
  const tasks = [];

  for (const layer of LAYERS) {
    // 1) Last 24h timeseries — displayed as-is (Radar normalizes it per query).
    tasks.push(
      radar(env, `${layer}/timeseries`, { dateRange: "1d", aggInterval: "1h" }).then((r) => {
        const s = r.serie_0;
        const body = JSON.stringify({ timestamps: s.timestamps, values: s.values.map(num) });
        stmts.push(
          env.DB.prepare("INSERT OR REPLACE INTO cache (key, updated, body) VALUES (?, ?, ?)").bind(`timeseries:${layer}`, now, body),
        );
      }),
    );

    // 2) Attack type breakdown for the last hour.
    tasks.push(
      attackTypes(env, layer, window).then((types) => {
        for (const [type, share] of Object.entries(types)) {
          stmts.push(
            env.DB.prepare("INSERT OR REPLACE INTO type_hourly (hour, layer, type, share) VALUES (?, ?, ?, ?)").bind(hour, layer, type, share),
          );
        }
      }),
    );

  }

  // 3) Top target / origin countries for the last hour, plus a few missing past hours
  //    (backfill) so trends have history from day one instead of growing 1 point per hour.
  const hours = [hour, ...(await missingHours(env, hour))];
  for (const h of hours) {
    const win = { dateStart: iso(h), dateEnd: iso(h + HOUR) };
    for (const layer of LAYERS) {
      for (const dir of DIRECTIONS) {
        tasks.push(
          radar(env, `${layer}/top/locations/${dir}`, { ...win, limit: TOP_LIMIT }).then((r) => {
            for (const row of r.top_0 ?? []) {
              const code = row[`${dir}CountryAlpha2`];
              const share = num(row.value);
              if (!code || share === null) continue;
              stmts.push(
                env.DB.prepare(
                  "INSERT OR REPLACE INTO country_hourly (hour, layer, direction, country, name, share) VALUES (?, ?, ?, ?, ?, ?)",
                ).bind(h, layer, dir, code, row[`${dir}CountryName`] ?? code, share),
              );
            }
          }),
        );
      }
    }
  }

  const errors = (await Promise.allSettled(tasks)).filter((r) => r.status === "rejected").map((r) => String(r.reason?.message ?? r.reason));

  stmts.push(
    env.DB.prepare("INSERT OR REPLACE INTO runs (ts, ok, detail) VALUES (?, ?, ?)").bind(now, errors.length ? 0 : 1, errors.join("\n") || null),
  );

  // Retention: once a day (first run after 00:00 UTC) drop old rows.
  if (now % DAY < 15 * 60) {
    const cutoff = now - RETENTION_DAYS * DAY;
    stmts.push(env.DB.prepare("DELETE FROM country_hourly WHERE hour < ?").bind(cutoff));
    stmts.push(env.DB.prepare("DELETE FROM type_hourly WHERE hour < ?").bind(cutoff));
    stmts.push(env.DB.prepare("DELETE FROM runs WHERE ts < ?").bind(cutoff));
  }

  await env.DB.batch(stmts);
  if (errors.length) console.warn("Radar collection finished with errors:", errors);
  return { hour, errors };
}

// ───────────────────────────── Queries ─────────────────────────────

async function latestRun(env) {
  return env.DB.prepare("SELECT ts, ok, detail FROM runs ORDER BY ts DESC LIMIT 1").first();
}

async function spikes(env, layer, dir) {
  const { results } = await env.DB.prepare(
    `WITH latest AS (SELECT MAX(hour) AS h FROM country_hourly WHERE layer = ?1 AND direction = ?2),
     recent AS (
       SELECT c.country, c.name, c.share FROM country_hourly c, latest
       WHERE c.layer = ?1 AND c.direction = ?2 AND c.hour = latest.h),
     base AS (
       SELECT c.country, AVG(c.share) AS avg_share, COUNT(*) AS n FROM country_hourly c, latest
       WHERE c.layer = ?1 AND c.direction = ?2 AND c.hour >= latest.h - 86400 AND c.hour < latest.h
       GROUP BY c.country)
     SELECT r.country, r.name, r.share, b.avg_share AS baseline, b.n AS hours,
            (r.share - b.avg_share) * 100.0 / b.avg_share AS pct
     FROM recent r JOIN base b USING (country)
     WHERE b.n >= ?3 AND b.avg_share >= ?4 AND r.share >= ?5
       AND (r.share - b.avg_share) * 100.0 / b.avg_share >= ?6
     ORDER BY pct DESC LIMIT 5`,
  )
    .bind(layer, dir, SPIKE.minBaselineHours, SPIKE.minBaselineShare, SPIKE.minCurrentShare, SPIKE.minPct)
    .all();
  return results.map((r) => ({ kind: "country", direction: dir, ...r }));
}

// Global spike from the 24h timeseries: latest hour vs the average of the previous ones.
function globalSpike(ts) {
  const v = (ts?.values ?? []).filter((x) => x !== null);
  if (v.length < 6) return null;
  const last = v[v.length - 1];
  const prev = v.slice(0, -1);
  const avg = prev.reduce((a, b) => a + b, 0) / prev.length;
  if (avg <= 0) return null;
  const pct = ((last - avg) * 100) / avg;
  return pct >= SPIKE.minPct ? { kind: "global", pct, share: last, baseline: avg } : null;
}

async function overview(env, layer, dir) {
  const latestHour = await env.DB.prepare("SELECT MAX(hour) AS h FROM country_hourly WHERE layer = ? AND direction = ?")
    .bind(layer, dir)
    .first("h");

  const [countries, types, tsRow, run, stored, countrySpikes] = await Promise.all([
    latestHour === null
      ? { results: [] }
      : env.DB.prepare("SELECT country, name, share FROM country_hourly WHERE layer = ? AND direction = ? AND hour = ? ORDER BY share DESC")
          .bind(layer, dir, latestHour)
          .all(),
    env.DB.prepare(
      "SELECT type, share FROM type_hourly WHERE layer = ?1 AND hour = (SELECT MAX(hour) FROM type_hourly WHERE layer = ?1) ORDER BY share DESC",
    )
      .bind(layer)
      .all(),
    env.DB.prepare("SELECT updated, body FROM cache WHERE key = ?").bind(`timeseries:${layer}`).first(),
    latestRun(env),
    env.DB.prepare("SELECT COUNT(DISTINCT hour) AS n, MIN(hour) AS since FROM country_hourly WHERE layer = ?").bind(layer).first(),
    spikes(env, layer, dir),
  ]);

  const timeseries = tsRow ? JSON.parse(tsRow.body) : null;
  const g = globalSpike(timeseries);

  return {
    layer,
    direction: dir,
    hour: latestHour,
    countries: countries.results,
    types: types.results,
    timeseries,
    spikes: g ? [g, ...countrySpikes] : countrySpikes,
    history: { hours: stored?.n ?? 0, since: stored?.since ?? null },
    lastRun: run,
  };
}

async function trend(env, layer, dir, country, days) {
  const { results } = await env.DB.prepare(
    `SELECT hour, share FROM country_hourly
     WHERE layer = ?1 AND direction = ?2 AND country = ?3
       AND hour >= (SELECT MAX(hour) FROM country_hourly WHERE layer = ?1) - ?4
     ORDER BY hour`,
  )
    .bind(layer, dir, country, days * DAY)
    .all();
  const name = await env.DB.prepare("SELECT name FROM country_hourly WHERE country = ? LIMIT 1").bind(country).first("name");
  return { layer, direction: dir, country, name: name ?? country, days, points: results };
}

// ───────────────────────────── HTTP ─────────────────────────────

const json = (data, status = 200, maxAge = 60) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${maxAge}` },
  });

function params(url) {
  const layer = url.searchParams.get("layer") ?? "layer7";
  const direction = url.searchParams.get("direction") ?? "target";
  if (!LAYERS.includes(layer)) throw new RangeError("layer must be layer7 or layer3");
  if (!DIRECTIONS.includes(direction)) throw new RangeError("direction must be target or origin");
  return { layer, direction };
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(collect(env));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/overview") {
        // First visit after deploy: nothing collected yet → collect once on demand.
        if (!(await latestRun(env))) await collect(env);
        const { layer, direction } = params(url);
        return json(await overview(env, layer, direction));
      }

      if (url.pathname === "/api/trend") {
        const { layer, direction } = params(url);
        const country = (url.searchParams.get("country") ?? "").toUpperCase();
        if (!/^[A-Z]{2}$/.test(country)) throw new RangeError("country must be an ISO alpha-2 code");
        const days = Math.min(Math.max(parseInt(url.searchParams.get("days") ?? "7", 10) || 7, 1), RETENTION_DAYS);
        return json(await trend(env, layer, direction, country, days));
      }

      if (url.pathname === "/api/status") {
        const { results } = await env.DB.prepare("SELECT ts, ok, detail FROM runs ORDER BY ts DESC LIMIT 20").all();
        return json({ runs: results }, 200, 0);
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      const status = err instanceof RangeError ? 400 : 500;
      console.error(err);
      return json({ error: String(err.message ?? err) }, status, 0);
    }
  },
};
