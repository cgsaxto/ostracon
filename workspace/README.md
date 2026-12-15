# Ostracon — Evolution Workspace

Frontend web UI for [Ostracon](../README.md). It reads an Ostracon SQLite index (via `ostracon ui`) or static export (via `ostracon export`) and presents five auditable views: **Match Ladder**, **Timeline**, **Slot Discontinuities**, **Churn Hotspots**, and **Ostracised Approaches**.

**Honest blanks by design**: most commits do not state *why* a change was made, so rows without span-verified evidence stay blank rather than being filled with speculation. Warm accent styling is reserved exclusively for verbatim quotes verified against the source commit or linked PR/issue text.

## Data Contract

`src/api.ts` is the sole data boundary. All endpoints use relative `./api/*.json` paths so both the local server (`ostracon ui`) and subpath-hosted static sites (`ostracon export`, e.g., GitHub Pages) share identical bundles and routes:

| Endpoint | Contents |
|---|---|
| `api/summary.json` | Corpus counts, schema version, change-level distribution, lineage health, reachability coverage |
| `api/entities.json` | Curated declaration entry list (up to 400 declarations sorted by rationale / change count) |
| `api/entity-search.json` | Full search catalog (all indexed entities locally; exported subset on static sites) |
| `api/ladder.json` | Match-ladder L1–L5 distribution and cross-file move evidence |
| `api/discontinuities.json` | Slot discontinuities (with optional code snippets when `--repo` is explicitly passed) |
| `api/hotspots.json` | Structural churn hotspots (test-file exclusion matches CLI predicate) |
| `api/ostracised.json` | Ostracised approaches (Grade A verified vs Grade C suspected) |
| `api/rationales.json` | Deduplicated rationale groups with fan-out scope |
| `api/evolution/<stable_key>.json` | Complete timeline for a single declaration |

## Local Development

```bash
# Terminal 1: start the read-only local API server
pnpm ui -- --db <index.db> --port 4319

# Terminal 2: start the Vite dev server (proxies /api -> 127.0.0.1:4319)
npm install
npm run dev
```

Run frontend contract tests (37 Vitest tests):

```bash
npm run test
```

## Stack

React 18 · TypeScript · Vite · Tailwind CSS · TanStack Query · Framer Motion · Lucide · Self-hosted `woff2` fonts (zero external network requests)
