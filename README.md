# Places · No website export

Small web app: enter a **business type**, choose **US state** and **city**, search **Google Places** with full pagination, run **Place Details** on each candidate, then export **only listings that have no website URL on Places**. There is **no application-level limit** on how many such rows are exported (beyond whatever Google returns for the Text Search query).

## Prerequisites

- Node.js 18+
- A Google Cloud project with **[Places API (New)](https://developers.google.com/maps/documentation/places/web-service/overview)** enabled
- An API key that is allowed to call that API (restrict the key to your server IP in production)

## Setup

1. Copy `.env.example` to `.env` and set:

   ```bash
   GOOGLE_API_KEY=your_key_here
   ```

2. Install and run:

   ```bash
   npm install
   npm start
   ```

3. Open [http://localhost:3000](http://localhost:3000).

Optional env vars: `PORT`, `PLACES_DETAILS_DELAY_MS`, `PLACES_SEARCH_MAX_PAGES`, plus optional web enrichment keys (see **Web enrichment** below).

## Web enrichment (optional)

When **Enrich from web** is checked in the UI, the server:

1. Calls **Serper** using `SERPER_API_KEY` with a query like `"Business Name" City ST contact email phone`.
2. Collects top organic links (skipping obvious Google Maps / search URLs).
3. Scrapes up to **`ENRICH_MAX_PAGES_SCRAPE`** URLs per business via **Firecrawl** (`FIRECRAWL_API_KEY`, `POST https://api.firecrawl.dev/v2/scrape`) with `formats: ["markdown"]`.
4. Extracts emails and US-style phones from the markdown; **Phone (web)** only includes numbers that differ from **Phone (Places)**.

You are responsible for complying with third-party terms and applicable outreach laws. Keys remain server-side only.

**Web enrichment caps:** By default **every exported row** is enriched when the checkbox is on (no row limit). Set **`ENRICH_MAX_PLACES`** in `.env` or **`maxPlacesToEnrich`** in JSON only if you want to limit Serper/Firecrawl spend; excess rows get `Skipped: enrichment row cap`.

**POST overrides** (`/api/export-no-website` JSON): optional `maxPlacesToEnrich`, `maxSerpResultsPerPlace` (clamped 3–10), `maxPagesToScrapePerPlace` (clamped 1–5). Env defaults apply when omitted (`ENRICH_MAX_*`).

**Extraction:** Regex on scraped markdown (including `mailto:`); **Phone (web)** excludes numbers that match **Phone (Places)**. LLM-assisted extraction is not enabled by default; you can extend [`services/contactEnrichment.js`](services/contactEnrichment.js) if needed.

**Throughput:** Bounded parallelism speeds enrichment without an agent runtime: **`ENRICH_ROW_CONCURRENCY`** (default **2**) runs multiple businesses at once; **`ENRICH_SCRAPE_CONCURRENCY`** (default **3**) scrapes several URLs per business in parallel chunks. Increase slowly—Serper/Firecrawl may throttle.

### Agentic frameworks — usually not the right fit here

The export path is a **fixed DAG** (Places → Serper → Firecrawl → regex). Agent stacks (e.g. LangGraph) help when an LLM must **choose tools and iterate until a goal is met** (chat assistants, open-ended research). For batch spreadsheets they add cost, latency, and nondeterminism without beating a scripted pipeline. Use agents if you later add **conversational search**, **dynamic query strategies**, or **multi-step reasoning**; keep **Express + concurrency** for this workload.

## Behavior

- **State / city** dropdowns come from [`country-state-city`](https://www.npmjs.com/package/country-state-city) (US subdivisions and cities in the dataset).
- **Text Search** uses `{businessType} in {city}, {state}` (state as **ISO code**, e.g. `TX`).
- The server **paginates Text Search** until Google stops returning `nextPageToken` (no app-enforced page limit). Set **`PLACES_SEARCH_MAX_PAGES`** only if you need an emergency cap on loop iterations.
- **Google’s own limits** still apply: Text Search may return at most **20 places per page** and often **stops after a bounded total per query** (see current Places docs). This app does not trim results below what Google returns.
- After Place Details, any listing with a non-empty **website** URL on Places is **dropped**. Every remaining row is exported—**no row-count cap** in the app (Google still limits how many places one Text Search query can return).- Optional **`PLACES_DETAILS_DELAY_MS`** (default `100`) spaces out Details calls.

## API routes (internal)

- `GET /api/geo/us-states` — `{ states: [{ code, name }] }`
- `GET /api/geo/us-cities/:stateCode` — `{ cities: string[] }`

## Cost note

Each export uses **one Text Search request per page** plus **one Place Details request per unique place** returned. With web enrichment, add **Serper** plus **Firecrawl** usage per enriched row. Places usage is billed by Google; Serper/Firecrawl by their vendors. Keep keys secret.

## Troubleshooting

### `403` / `API_KEY_SERVICE_BLOCKED` / “SearchText are blocked”

Your key is not allowed to call **Places API (New)** (`places.googleapis.com`).

1. Open [Google Cloud Console](https://console.cloud.google.com/) and select the **same project** as the API key (the error metadata includes a project number — use the matching project).
2. **APIs & Services → Library** → search **Places API (New)** → **Enable**.  
   Having only the legacy “Places API” enabled may not authorize `places:searchText` on the new endpoint.
3. **APIs & Services → Credentials** → open your key → **API restrictions**: either **Don’t restrict key** (local dev) or **Restrict key** and include **Places API (New)** (and any other Maps APIs you need).
4. Confirm **billing** is enabled on that project.

Keys created for Gemini / other products still need **Places API (New)** enabled and allowed on that key for this app.

