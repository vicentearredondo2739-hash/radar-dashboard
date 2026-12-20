# Attack Radar — a live attack dashboard on the Cloudflare Radar API

<img width="2940" height="1406" alt="image" src="https://github.com/user-attachments/assets/e1dd9a7d-def6-4991-9b69-e3b12ecdfa01" />


**Live demo:** https://radar-dashboard.vicentearredondo2739.workers.dev

A self-hosted take on [Cloudflare Radar](https://radar.cloudflare.com/)'s attack pages:

- 🌍 **World map** (Leaflet) shading countries by their share of web (L7) or network DDoS (L3) attacks, as targets or origins
- 📈 **Last 24h** attack volume line chart (Chart.js)
- 🧩 **Attack types**: mitigation product for L7 (DDoS, WAF, bots…), vector for L3 (SYN flood, UDP…)
- 🔺 **Spike alerts**: "Attacks on X up 300% this hour" — computed from the dashboard's **own stored history**
- 🕰️ **Per-country trends** over 24h / 7d / 30d that Radar doesn't offer, built from snapshots collected every 15 minutes
- 🔄 Auto-refresh every 5 minutes

## Architecture

```
            every 15 min (Cron Trigger)
Cloudflare Radar API ──────────────► Worker: collect() ──► D1 (SQLite)
                                                           │  country_hourly, type_hourly,
Browser ── /index.html, app.js (static assets)             │  cache, runs
        └─ /api/overview, /api/trend ──► Worker: fetch() ◄─┘
```

Design decisions:

- **The token never reaches the browser.** The Worker is the only thing that talks to Radar (and `api.cloudflare.com` doesn't allow browser CORS anyway).
- **Shares, not counts.** Radar publishes percentages and normalized series, not absolute attack counts. The dashboard stores each country's *share of all attacks per hour*, which stays comparable from hour to hour, so trends and spikes are meaningful. (Radar's timeseries is rescaled on every query, so it's only shown for the 24h chart.)
- **Spike detection** compares a country's share in the latest hour with its average over the previous 24 stored hours (at least 3 hours of baseline, baseline ≥ 0.3%, current ≥ 1%, increase ≥ 100%). Thresholds live in `SPIKE` in `src/index.js`.
- **History from day one.** Each run also backfills up to 4 missing past hours, so a fresh deployment has 7 days of per-country history in about 11 hours.
- **Free tier friendly.** At most ~26 Radar requests per run (under the 50-subrequest limit), 90-day retention.

## Radar endpoints used

| Purpose | Endpoint |
|---|---|
| 24h chart | `/radar/attacks/{layer7,layer3}/timeseries?dateRange=1d&aggInterval=1h` |
| Map + top list | `/radar/attacks/{layer}/top/locations/{target,origin}` (last hour) |
| Attack types | `/radar/attacks/{layer}/summary/{mitigation_product,vector}`, falling back to `/timeseries_groups/…` (the summary endpoints are deprecated) |

## Run it yourself

Requirements: [Node.js](https://nodejs.org) 18+, a free Cloudflare account, and an API token with **Account → Radar → Read**.

```bash
npm install
npx wrangler login
npx wrangler d1 create radar-history      # copy the database_id into wrangler.toml
npm run db:init                            # create tables in the remote D1
npx wrangler secret put RADAR_TOKEN        # paste your Radar token
npm run deploy
```

The first visit triggers a collection if the database is empty. After that the cron runs every 15 minutes. Spike alerts and trends need a few hours of history to appear.

### Local development

```bash
cp .dev.vars.example .dev.vars             # put your token in .dev.vars
npm run db:init:local
npm run dev
# trigger the cron manually:
curl "http://localhost:8787/__scheduled?cron=*/15+*+*+*+*"
```

### Debugging

- `GET /api/status` lists the last 20 collector runs and their errors.
- `npm run logs` tails live Worker logs.

## Data & license

Data from [Cloudflare Radar](https://radar.cloudflare.com), licensed [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). Country borders from [Natural Earth](https://www.naturalearthdata.com/) (public domain).
