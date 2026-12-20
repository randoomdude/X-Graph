# X-Graph

A clean-room, local-first resurrection of the classic 2022 `graph.bunnypa.ws` X (Twitter) follow-cluster map — built for Node 24 (`node:sqlite`), Vite, React, Graphology, and Canvas2D.

## Features

- **Classic Cluster Map Feel:** Pure `#000000` canvas, Louvain community-colored avatar rings, square-root follower sizing, translucent hover-edge rays, ForceAtlas2 running in a native Web Worker, and tiled high-res PNG poster export (up to `8192px`).
- **Scales Past 10,000 Nodes:** Replaces dense `N × N` overlap matrices with sparse inverted indexes + `HeapOrderedEdges` selection, viewport-culled Canvas2D zoom-LOD rendering, and 2D quadtree picking.
- **Built-in Demo Mode ($0):** Seed a deterministic 600–2,000 account multilingual X network in one click to test 2-hop, bio-proxy, and hybrid clustering immediately.
- **X Archive + Sampled SocialData / Apify Adapters:**
  - Import `following.js`, `follower.js`, `account.js`, `profile.js`, `like.js`, `tweets.js`, JSON, or CSV offline.
  - Run preflight cost estimates that skip already-cached and mega-accounts before spending a cent.
  - Enforce a hard `maxBudgetUsd` ceiling checked before every paid request, with page-by-page SQLite cursor resume.
  - API keys stay in server memory for the active job only and are never saved to SQLite or `localStorage`.
- **Local Browser (HAR) & $0 Bio/Interaction Proxy Mode:**
  - Import DevTools `.har` files captured while browsing X to extract profiles and follow edges offline.
  - Cluster 1-hop profiles at **$0** using built-in multilingual Unicode script + TF-IDF cosine similarity (plus optional local OpenAI-compatible embeddings such as Ollama, LM Studio, or Unsloth Studio) and X Archive interaction signals.
- **Same-Origin SSRF-Safe Avatar Cache:** Caches `pbs.twimg.com` / `abs.twimg.com` images in SQLite for CORS-safe PNG export, falling back to deterministic circular monogram SVGs.

## Quick Start

Requires **Node.js 24+** (uses built-in `node:sqlite`, no native compilation needed).

```bash
npm install
npm run dev
```

Open `http://127.0.0.1:5173` in your browser (the Express API binds locally to `http://127.0.0.1:3001` by default).

### Production Build

```bash
npm run build
npm start
```

### Verification Commands

```bash
npm run typecheck
npm test
npm run build
```

## Architecture

- `src/shared/` — Canonical TypeScript contracts (`types.ts`) and Classic 2022 defaults (`constants.ts`).
- `src/server/db.ts` — Node 24 `node:sqlite` store with automatic `dataset_version` cache invalidation.
- `src/server/graph/` — Sparse 2-hop overlap engine (`overlapEngine.ts`), multilingual bio/interaction & optional local embedding proxy clustering (`proxySimilarity.ts`), and deterministic demo generator (`demoGenerator.ts`).
- `src/server/importers/` — Offline X Data Archive (`xArchiveParser.ts`) and DevTools HAR 1.2 GraphQL (`harParser.ts`) parsers.
- `src/server/adapters/` — Swappable SocialData and Apify adapters plus budget-capped resumable `HarvestManager` (`harvestRunner.ts`).
- `src/server/avatarProxy.ts` — Strict HTTPS allowlist proxy (`pbs.twimg.com`, `abs.twimg.com`) and XML-escaped monogram SVG generator.
- `src/client/` — Full-bleed Canvas2D zoom-LOD renderer, 2D quadtree, native Vite module ForceAtlas2 worker, Louvain coloring, tiled PNG exporter, and 3-tab Data Sources modal.

## License

[MIT](LICENSE)
