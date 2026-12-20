/* Attack Radar — frontend. Reads /api/* served by the Worker. */

const REFRESH_MS = 5 * 60 * 1000;
const GEOJSON_URL = "https://cdn.jsdelivr.net/gh/nvkelso/natural-earth-vector@master/geojson/ne_110m_admin_0_countries.geojson";

const LAYER_LABEL = { layer7: "web (L7) attacks", layer3: "network DDoS (L3)" };
const TYPE_LABEL = {
  layer7: "By mitigation type",
  layer3: "By attack vector",
};
const PRETTY_TYPE = {
  DDOS: "HTTP DDoS", WAF: "WAF (web exploits)", BOT_MANAGEMENT: "Bot management", ACCESS_RULES: "Access rules",
  IP_REPUTATION: "IP reputation", API_SHIELD: "API Shield", DATA_LOSS_PREVENTION: "Data loss prevention",
};

const state = { layer: "layer7", direction: "target", days: 7, selected: null, data: null, nextRefresh: 0 };

// ── Color scale for shares (%). Attack shares are very skewed, so use log-like stops.
const STOPS = [0.25, 0.5, 1, 2, 5, 10, 20];
const COLORS = ["#2b2730", "#4a2c2a", "#6e3524", "#9a431d", "#c75617", "#ef7a1a", "#ffa94d", "#ffe0a3"];
const NO_DATA = "#1a2030";
function color(v) {
  if (v == null) return NO_DATA;
  let i = 0;
  while (i < STOPS.length && v >= STOPS[i]) i++;
  return COLORS[i];
}

const $ = (sel) => document.querySelector(sel);
const fmtPct = (v) => (v == null ? "—" : `${v >= 10 ? v.toFixed(1) : v.toFixed(2)}%`);
const fmtTime = (sec) => new Date(sec * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const ago = (sec) => {
  const m = Math.round((Date.now() / 1000 - sec) / 60);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === "class" ? (n.className = v) : k.startsWith("data-") ? n.setAttribute(k, v) : (n[k] = v);
  for (const c of children) n.append(c);
  return n;
}

async function api(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// ───────────────────────────── Map ─────────────────────────────

const map = L.map("map", { worldCopyJump: true, minZoom: 1, maxZoom: 6, zoomSnap: 0.25, scrollWheelZoom: false }).setView([25, 10], 1.6);
map.attributionControl.setPrefix(false);
map.attributionControl.addAttribution('Data © <a href="https://radar.cloudflare.com">Cloudflare Radar</a> · Borders: Natural Earth');

let geoLayer = null;
let shares = {};

const legend = L.control({ position: "bottomleft" });
legend.onAdd = () => {
  const div = L.DomUtil.create("div", "legend");
  const rows = [`<i style="background:${NO_DATA}"></i>no data / &lt; top 50`];
  rows.push(`<i style="background:${COLORS[0]}"></i>&lt; ${STOPS[0]}%`);
  STOPS.forEach((s, i) => rows.push(`<i style="background:${COLORS[i + 1]}"></i>${i + 1 < STOPS.length ? `${s}–${STOPS[i + 1]}%` : `≥ ${s}%`}`));
  div.innerHTML = `<b>Share of attacks</b><br>${rows.join("<br>")}`;
  return div;
};
legend.addTo(map);

const isoOf = (f) => {
  const p = f.properties;
  return [p.ISO_A2_EH, p.ISO_A2, p.WB_A2].find((c) => c && c !== "-99") ?? null;
};

async function loadGeo() {
  const geo = await (await fetch(GEOJSON_URL)).json();
  geoLayer = L.geoJSON(geo, {
    style: () => ({ color: "#0b0e14", weight: 0.6, fillOpacity: 0.9, fillColor: NO_DATA }),
    onEachFeature: (f, layer) => {
      layer.on({
        mouseover: () => layer.setStyle({ weight: 1.6, color: "#ffffff" }),
        mouseout: () => layer.setStyle({ weight: 0.6, color: "#0b0e14" }),
        click: () => isoOf(f) && selectCountry(isoOf(f)),
      });
    },
  }).addTo(map);
  paintMap();
}

function paintMap() {
  if (!geoLayer) return;
  const verb = state.direction === "target" ? "targeted" : "originated";
  geoLayer.eachLayer((layer) => {
    const code = isoOf(layer.feature);
    const v = shares[code];
    layer.setStyle({ fillColor: color(v) });
    layer.bindTooltip(`<b>${layer.feature.properties.NAME}</b><br>${v == null ? "not in top 50" : `${fmtPct(v)} of ${LAYER_LABEL[state.layer]} ${verb} here`}`, { sticky: true });
  });
}

// ───────────────────────────── Charts ─────────────────────────────

Chart.defaults.color = "#8a93a6";
Chart.defaults.borderColor = "#232a3a";
Chart.defaults.font.family = getComputedStyle(document.documentElement).fontFamily;

const lineOpts = (yLabel) => ({
  responsive: true,
  maintainAspectRatio: false,
  interaction: { mode: "index", intersect: false },
  plugins: { legend: { display: false } },
  scales: {
    x: { ticks: { maxTicksLimit: 8, maxRotation: 0 } },
    y: { beginAtZero: true, title: { display: !!yLabel, text: yLabel } },
  },
  elements: { point: { radius: 0, hoverRadius: 4 }, line: { tension: 0.3, borderWidth: 2 } },
});

const tsChart = new Chart($("#ts-chart"), {
  type: "line",
  data: { labels: [], datasets: [{ label: "Attack volume (normalized)", data: [], borderColor: "#f6821f", backgroundColor: "rgba(246,130,31,.15)", fill: true }] },
  options: lineOpts(""),
});

const trendChart = new Chart($("#trend-chart"), {
  type: "line",
  data: { labels: [], datasets: [{ label: "Share of attacks (%)", data: [], borderColor: "#ff5c5c", backgroundColor: "rgba(255,92,92,.12)", fill: true }] },
  options: lineOpts("% of attacks"),
});

// ───────────────────────────── Render ─────────────────────────────

function renderSpikes(spikes) {
  const box = $("#spikes");
  box.replaceChildren();
  box.hidden = !spikes.length;
  for (const s of spikes) {
    const pct = `+${Math.round(s.pct)}%`;
    let node;
    if (s.kind === "global") {
      node = el("div", { class: "spike" }, "🔺 ", el("strong", {}, `${LAYER_LABEL[state.layer]} ${pct}`), " this hour vs the 24h average");
    } else {
      const who = s.direction === "target" ? `Attacks on ${s.name}` : `Attacks from ${s.name}`;
      node = el("div", { class: "spike", title: "Click to see trend" }, "🔺 ", el("strong", {}, `${who} up ${Math.round(s.pct)}%`),
        ` this hour (${fmtPct(s.share)} of all attacks vs ${fmtPct(s.baseline)} avg)`);
      node.onclick = () => selectCountry(s.country);
    }
    box.append(node);
  }
}

function renderTypes(types) {
  $("#types-title").textContent = TYPE_LABEL[state.layer];
  const max = Math.max(1, ...types.map((t) => t.share));
  const list = $("#types");
  list.replaceChildren();
  if (!types.length) list.append(el("li", { class: "muted" }, "No data yet"));
  for (const t of types.slice(0, 8)) {
    const fill = el("div", { class: "fill" });
    fill.style.width = `${(t.share / max) * 100}%`;
    list.append(el("li", {}, el("span", {}, PRETTY_TYPE[t.type] ?? t.type), el("span", { class: "num" }, fmtPct(t.share)), el("div", { class: "track" }, fill)));
  }
}

function renderTop(countries) {
  $("#top-title").textContent = state.direction === "target" ? "Most attacked countries" : "Top attack origins";
  const body = $("#top");
  body.replaceChildren();
  countries.slice(0, 10).forEach((c, i) => {
    const tr = el("tr", { "data-country": c.country }, el("td", { class: "muted" }, String(i + 1)), el("td", {}, `${c.name} (${c.country})`), el("td", { class: "num" }, fmtPct(c.share)));
    if (c.country === state.selected) tr.classList.add("selected");
    tr.onclick = () => selectCountry(c.country);
    body.append(tr);
  });
  if (!countries.length) body.append(el("tr", {}, el("td", { colSpan: 3, class: "muted" }, "No data yet")));
}

function renderTimeseries(ts) {
  const t = ts?.timestamps ?? [];
  tsChart.data.labels = t.map((x) => new Date(x).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
  tsChart.data.datasets[0].data = ts?.values ?? [];
  tsChart.data.datasets[0].label = `${LAYER_LABEL[state.layer]} (normalized)`;
  tsChart.update();
}

function renderStatus(d) {
  const s = $("#status");
  const ok = d.lastRun?.ok;
  s.classList.toggle("bad", !ok);
  s.replaceChildren(el("span", { class: "dot" }), d.lastRun ? `Updated ${ago(d.lastRun.ts)}` : "No data yet", el("span", { id: "countdown" }));
  s.title = d.lastRun?.detail ?? "Last collection succeeded";
  $("#history").textContent = d.history?.hours ? ` · ${d.history.hours} hours of history stored since ${fmtTime(d.history.since)}` : "";
}

function render(d) {
  state.data = d;
  shares = Object.fromEntries(d.countries.map((c) => [c.country, c.share]));
  const dirWord = state.direction === "target" ? "target" : "origin";
  $("#map-title").textContent = `Share of ${LAYER_LABEL[state.layer]} by ${dirWord} country`;
  $("#map-hour").textContent = d.hour ? `hour starting ${fmtTime(d.hour)}` : "";
  paintMap();
  renderSpikes(d.spikes);
  renderTypes(d.types);
  renderTop(d.countries);
  renderTimeseries(d.timeseries);
  renderStatus(d);

  if (d.lastRun && !d.lastRun.ok) showError(`Last collection had errors:\n${d.lastRun.detail}`);
  else showError(null);

  if (!state.selected || !d.countries.some((c) => c.country === state.selected)) state.selected = d.countries[0]?.country ?? null;
  loadTrend();
}

function showError(msg) {
  const e = $("#error");
  e.hidden = !msg;
  e.textContent = msg ?? "";
}

// ───────────────────────────── Trend ─────────────────────────────

async function loadTrend() {
  if (!state.selected) return;
  document.querySelectorAll("#top tr").forEach((tr) => tr.classList.toggle("selected", tr.dataset.country === state.selected));
  try {
    const t = await api(`/api/trend?layer=${state.layer}&direction=${state.direction}&country=${state.selected}&days=${state.days}`);
    const verb = state.direction === "target" ? "targeting" : "from";
    $("#trend-title").textContent = `Trend · ${LAYER_LABEL[state.layer]} ${verb} ${t.name} (${t.country})`;
    trendChart.data.labels = t.points.map((p) => fmtTime(p.hour));
    trendChart.data.datasets[0].data = t.points.map((p) => p.share);
    // Few points (new deployment or a country rarely in the top 50): draw dots so they're visible.
    trendChart.data.datasets[0].pointRadius = t.points.length < 30 ? 3 : 0;
    trendChart.update();
    $("#trend-note").textContent =
      t.points.length === 0
        ? `${t.name} hasn't been in the top 50 for this view in the selected range.`
        : t.points.length < 24
        ? `Only ${t.points.length} hourly point(s) stored so far — history is being backfilled every 15 minutes (7 days in about 11 hours).`
        : `History collected by this dashboard every 15 minutes (${t.points.length} hourly points) — Radar itself doesn't keep this per-country view.`;
  } catch (err) {
    $("#trend-note").textContent = `Could not load trend: ${err.message}`;
  }
}

function selectCountry(code) {
  state.selected = code;
  loadTrend();
  $(".trend-card").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// ───────────────────────────── Refresh loop ─────────────────────────────

async function refresh() {
  state.nextRefresh = Date.now() + REFRESH_MS;
  try {
    render(await api(`/api/overview?layer=${state.layer}&direction=${state.direction}`));
  } catch (err) {
    showError(`Could not load data: ${err.message}`);
    $("#status").classList.add("bad");
  }
}

setInterval(() => {
  const c = document.getElementById("countdown");
  if (c) {
    const s = Math.max(0, Math.round((state.nextRefresh - Date.now()) / 1000));
    c.textContent = ` · next in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }
  if (Date.now() >= state.nextRefresh && !document.hidden) refresh();
}, 1000);
document.addEventListener("visibilitychange", () => !document.hidden && Date.now() >= state.nextRefresh && refresh());

function bindSeg(attr, key, onChange) {
  document.querySelectorAll(`[data-${attr}]`).forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll(`[data-${attr}]`).forEach((x) => x.classList.toggle("active", x === b));
      state[key] = attr === "days" ? Number(b.dataset[attr]) : b.dataset[attr];
      onChange();
    }),
  );
}
bindSeg("layer", "layer", refresh);
bindSeg("direction", "direction", refresh);
bindSeg("days", "days", loadTrend);

loadGeo().catch((err) => showError(`Could not load world map: ${err.message}`));
refresh();
