# Ostracon

> Deterministic, zero-LLM code decision-history indexer and audit workbench.
> Reconstructs **when** a declaration was born, **how** it was structurally reshaped, **why** it changed (verbatim, span-verified quotes only), and **which approaches were tried and later removed** — directly from Git history.

[Live Static Demo](https://cgsaxto.github.io/ostracon-demo/) · [Architecture & Invariants (`docs/architecture.md`)](docs/architecture.md) · [Database Schema (`db/schema.sql`)](db/schema.sql) · [繁體中文 README](README.zh-TW.md)

---

## Core Principle: Zero-LLM Structural Core

Ostracon is **not** a repository Q&A chatbot. Q&A tools summarize a codebase's current snapshot; Ostracon reconstructs its **auditable structural evolution**.

**Design test**: remove every LLM from the stack and the entire structural engine still runs unchanged — Tree-sitter AST parsing, four-layer content hashing, a five-tier identity matching ladder, parent-aware path lineage traversal, incremental checkpointed SQLite/FTS5 indexing, and span-verified verbatim rationale extraction.

- **No fabricated rationales**: most commits explain *what* changed, not *why*. Empty intent cells are reported honestly as blanks rather than filled with speculation.
- **Verbatim span assertions**: every displayed rationale is verified character-for-character (`[charStart, charEnd)`) against the immutable SHA-256 hash of its source commit message or linked PR/issue document.
- **No silent drops**: suppressed rationales (e.g., commits touching a file without modifying the target entity, or release-squash commits whose attribution cannot be assigned to one change) are explicitly counted in the header rather than quietly discarded.

---

## Architecture

```mermaid
flowchart LR
    A["Git History<br/>(topo walk, parent-aware lineage, histogram diff hunks)"] --> B["Tree-sitter AST<br/>(TS / TSX / Python profiles)"]
    B --> C["4-Layer Content Hash<br/>(raw, token, alpha, shape)"]
    C --> D["5-Tier Match Ladder<br/>(L1–L5, two-sided uniqueness + MinHash/Jaccard)"]
    D --> E["SQLite / FTS5 Index<br/>(content-addressed, schema v5, resumable watermarks)"]
    A --> F["Evidence & Claim Passes<br/>(verbatim span verification, zero-LLM)"]
    F --> E
    E --> G["CLI Tools<br/>(why / hotspots / ostracised)"]
    E --> H["Local Workbench<br/>(ostracon ui, 127.0.0.1)"]
    E --> I["Static Export<br/>(ostracon export -> GitHub Pages)"]
```

### Four-Layer Hash & Five-Tier Matching Ladder

| Layer / Tier | Mechanism | Purpose |
|---|---|---|
| **Hash L0 (`raw`)** | Exact source bytes | Detects formatting/comment-only edits (`raw`) vs identical (`none`) |
| **Hash L1 (`token`)** | Comment/whitespace-stripped token stream | Separates formatting from code changes |
| **Hash L2 (`alpha`)** | Alpha-renamed local bindings (`$0`, `$1`, …) | Identifies pure local-variable renames (`token` level) |
| **Hash L3 (`shape`)** | Structural AST skeleton (literals/calls normalized) | Distinguishes literal/call edits (`alpha`) from true refactorings (`shape`) |
| **Match L1–L3b** | Slot continuity & exact hash equality (two-sided unique buckets) | Zero-ambiguity identity tracking within/across renames |
| **Match L3c** | Git `--diff-algorithm=histogram` hunk line-range alignment | Disambiguates identical declarations within the same file |
| **Match L4–L5** | MinHash candidate recall + exact Jaccard verification (`exact_verified = 1`) | Tracks heavy refactorings and cross-file moves/extractions (`--full`) |

Every tier enforces **two-sided bucket uniqueness**: a match is accepted only when exactly one predecessor and one successor occupy the bucket; otherwise `ambiguity_size` is recorded and the pair falls through to stricter evidence.

---

## Live Demo (Zero-LLM Static Export)

**[https://cgsaxto.github.io/ostracon-demo/](https://cgsaxto.github.io/ostracon-demo/)** — no installation required, exploring three pinned open-source corpora (rebuilt with schema v5 parent-aware lineage):

![Ostracon walkthrough: declarations, ostracised approaches, filtering, and timeline with verbatim evidence](https://cgsaxto.github.io/ostracon-demo/ostracon-w4.gif)

| Corpus | Commits | Revisions | Entity-Specific Rationales / Changes | Grade A Ostracised | What It Demonstrates |
|---|---:|---:|---:|---:|---|
| [vuejs/core](https://cgsaxto.github.io/ostracon-demo/vuejs-core/) | 7,156 | 233,651 | **37 / 24,779** | 537 | Non-squashed history where verbatim rationales attribute cleanly to single declarations |
| [t3-oss/create-t3-app](https://cgsaxto.github.io/ostracon-demo/create-t3-app/) | 1,378 | 3,613 | **4 / 1,598** | 102 | **Honest blanks**: release squash destroys attribution; 253 aggregate candidates intentionally withheld |
| [osiris](https://cgsaxto.github.io/ostracon-demo/osiris/) | 99 | 1,579 | **0 / 796** | 94 | Small repo where no commit states an entity-specific rationale (74 batch-shared only) |

The Evolution Workspace exposes five views sharing a single `/api/*.json` contract across both `ostracon ui` (local server) and `ostracon export` (static site): **Match Ladder**, **Timeline**, **Slot Discontinuities**, **Churn Hotspots**, and **Ostracised Approaches** (press `/` anywhere to search declarations; every timeline has a permanent `#<stable_key>` URL).

---

## Requirements

**Node.js >= 24 with built-in SQLite compiled with FTS5.** Verify your runtime first:

```bash
node -e "new (require('node:sqlite').DatabaseSync)(':memory:').exec('CREATE VIRTUAL TABLE t USING fts5(x)')" \
  && echo "FTS5 OK" || echo "This Node.js build lacks SQLite FTS5"
```

Verified working on **Node v24.14.1** (fails on builds compiled without FTS5 such as v23.11.0). Ostracon keeps **zero native-addon build dependencies** (runtime dependencies are solely `web-tree-sitter`, `tree-sitter-typescript`, and `tree-sitter-python`); the trade-off is relying on Node's experimental `node:sqlite` module.

---

## Quick Start

### Install / Run CLI

```bash
# Run directly via npx or install globally
npx ostracon why 'src/auth.ts:validateToken' --repo /path/to/repo
npm i -g ostracon
```

```text
ostracon why <path>:<symbol> [--repo <path>] [--db <file>] [--until <sha>] [--full]
ostracon ostracised [--repo <path>] [--db <file>] [--until <sha>] [--strength A|C] [--include-tests]
ostracon hotspots [--repo <path>] [--db <file>] [--until <sha>] [--limit <n>] [--include-tests]
ostracon evidence extract --db <file> [--repo-id <n>]
ostracon evidence linked --db <file> [--repo-id <n>] [--record-dir <dir> | --replay-dir <dir>]
ostracon ui [--db <file>] [--port <n>] [--repo-id <n>]
ostracon export --db <file> --out <dir> --label <name> [--limit <n>] [--repo <path>]
```

### Example CLI Output

```text
$ ostracon why 'src/match/signature.ts:modMulAdd' --repo . --db /tmp/ostracon.db
src/match/signature.ts:modMulAdd
entity 74b3030695a8  (2 observation(s))

fd402bd52d  2026-08-03  birth
            initial commit: ostracon indexer
            src/match/signature.ts:116-118

751cbcda12  2026-12-15  unchanged  [L1]
            refactor: translate core engine, UI API, and golden tool runtime messages to English
            src/match/signature.ts:116-118
```

```text
$ ostracon hotspots --repo . --db /tmp/ostracon.db --limit 3
152 declaration(s) had structural changes; showing top 3 churn hotspots
(27 additional entry/entries in test files omitted as test scaffolding; pass --include-tests to include them)

"structural" counts control-flow/shape edits; "observed" includes untouched re-observations (when another part of the same file changed in a commit).

   1.   12 structural  (15 observed)  120d
      src/ui/server.ts:createUiServer
      2026-08-16 -> 2026-12-15
   2.   11 structural  (13 observed)  117d
      src/ui/export.ts:exportStaticSite
      2026-08-20 -> 2026-12-15
   3.    9 structural  (16 observed)  43d
      src/cli/ostracised.ts:ostracised
      2026-08-03 -> 2026-09-15

Run `ostracon why <path>:<symbol> --full` to inspect any declaration's full timeline.
```

---

## Reproducible Verification & Test Suite

All claims in this repository are enforced by [`.github/workflows/ci.yml`](.github/workflows/ci.yml) and can be reproduced locally:

```bash
pnpm install
pnpm typecheck          # tsc --noEmit (0 errors required)
pnpm test               # 505 core unit/integration tests + 37 frontend contract tests = 542 tests
pnpm run build          # emits dist/ + offline bundled frontend (zero external network assets)
```

### Pinned Golden Corpora (52 / 52 Baseline Cases in CI)

All corpus clone URLs and pinned commit SHAs live solely in `fixtures/*.yaml`. `pnpm corpus:fetch` verifies that every checked-out `HEAD` matches its pinned SHA before evaluation:

```bash
pnpm corpus:fetch
pnpm golden:index -- --repo corpora/osiris --fixture fixtures/osiris.yaml --db osiris.db
pnpm golden       -- --fixture fixtures/osiris.yaml --db osiris.db \
                     --baseline fixtures/baselines/osiris.json
```

| Golden Fixture | Scope Verified | Baseline Cases |
|---|---|---:|
| `fixtures/osiris.yaml` | Core lineage, change levels, discontinuities, evidence spans | 33 / 33 |
| `fixtures/controlled-typescript.yaml` | Deterministic L3b self-renames & ambiguous position reporting | 9 / 9 |
| `fixtures/requests.yaml` | Python language profile (comments, docstrings, decorators, class methods) | 4 / 4 |
| `fixtures/create-t3-app.yaml` | Cross-file move guard for ostracised approach detection | 3 / 3 |
| `fixtures/vue-core.yaml` | Hard-wrapped multiline quotes & declaration resurrection | 3 / 3 |

CI also packs the npm tarball (`npm pack`), installs it into an isolated temp directory, smoke-tests `why`, `hotspots`, `ui`, `export`, bundled `woff2` fonts, and verifies subpath deployment under `/proj/c/`.

---

## Measured Scaling & Performance Benchmarks

Full-repository indexing cost scales along two independent axes — **commits** and **revisions** (see raw logs in [`docs/benchmarks/`](docs/benchmarks/angular-20260830/README.md)):

| Corpus | Commits | Revisions | Rev / Commit | Full Index Time | Peak RSS | SQLite Size |
|---|---:|---:|---:|---:|---:|---:|
| `t3-oss/create-t3-app` | 1,378 | 3,606 | 2.6 | 9 s | 443 MiB | 4.5 MB |
| `psf/requests` | 6,491 | 148,199 | 22.8 | 100 s | 873 MiB | 52.5 MB |
| `vuejs/core` | 7,156 | 233,665 | 32.7 | 166 s | 1,175 MiB | 93.1 MB |
| `nestjs/nest` | 21,648 | 144,746 | 6.7 | 204 s | 1,158 MiB | 96.0 MB |
| **`angular/angular`** | **38,278** | **2,919,032** | **76.3** | **48 min** | **3,976 MiB**\* | **1.40 GiB** |

\* *The `angular/angular` post-fix run passed `--max-old-space-size=8192` (the earlier 185-minute pre-fix run used default heap sizing at 3,471 MiB RSS), so RSS delta is recorded as an observed run metric rather than attributed to the index change.*

- **Root-cause optimization verified bit-for-bit**: on `angular/angular`, two large revert commits (1,637 and 3,015 files) previously accounted for 96 minutes (52% of a 185-minute run) due to a missing composite index on `revision(repo_id, lineage_id, path)`. Adding `idx_revision_path` reduced full indexing from **185m 23s to 47m 23s (0.26x)**, slowest single commit from **69m 35s to 48s**, and `why` lookup latency from **1,883 ms to 8.1 ms**, with bit-identical row fingerprints across all five identity tables (+16.3% DB size).
- **Resumable chunked indexing (`--until <sha>`)**: watermarks advance transactionally per commit; interrupted runs resume cleanly without recomputing earlier commits and yield identical outputs to single-pass runs.

---

## Known Engineering Limitations (Disclosed Explicitly)

1. **Shallow clones are rejected**: `git clone --depth N` turns the truncation point into false entity births indistinguishable from real ones. Ostracon refuses shallow repositories rather than printing a quiet warning (`git fetch --unshallow` is required; CI must use `fetch-depth: 0`). Partial clones (`--filter=blob:none`) remain supported.
2. **Schema v5 parent-aware lineage requires full rebuild from legacy DBs**: earlier schema v1–v4 indexes used a global mutable path map that suffered parent-state divergence on parallel branches (measured up to 299 divergences on `pypa/pip`, 30 on `psf/requests`, 6 on `vuejs/core`). Schema v5 records parent-aware sparse events (`walk-0.4.0`); legacy DBs open read-only with an explicit lower-bound risk banner until rebuilt.
3. **Merge commits omit rename/copy detection and hunks**: Git combined diffs do not support `-M`/`-C` or single-parent diff hunks, so renames executed inside merge commits appear as delete + add and merge commits intentionally store zero `file_hunk` rows.
4. **Alpha-renaming uses flat name tables, not full scope resolution**: shadowed inner bindings collapse into the outer slot. The bias is strictly conservative (underestimates `change_level` rather than inflating formatting into structural churn), and matching still requires two-sided bucket uniqueness.
5. **Python support is an architectural validation profile, not full product parity**: `.py` files pass all four hash layers, L1–L5 matching, and CI golden tests (`fixtures/requests.yaml`), proving the core is language-agnostic. Known gap: Python docstrings are string literals rather than `comment` nodes, so docstring-only edits classify as `alpha` rather than `raw` (unlike TypeScript JSDoc).
6. **L3c diff hunks transfer rather than eliminate synthetic ambiguity**: inserting an identical declaration into *N* identical blocks remains ambiguous in Git's histogram diff. Ostracon reports `ambiguity_size` explicitly instead of claiming a unique match (`ctrl-position-ambiguous`).
7. **Entity-level excursion detection only (Grades A and C; no Grade B)**: `ostracised` detects single removed declarations verified structurally (`git_revert` or verbatim `inverse_diff` = **Grade A**) or lifecycle-only (**Grade C**, explicitly labeled *suspected*). Construct-level module removals and text-corroborated Grade B claims are not implemented.
8. **Explicit `--repo` opt-in for source snippets & offline `127.0.0.1` UI**: the SQLite index stores blob hashes and byte offsets, never raw source text. `ostracon export` embeds discontinuity code snippets (capped at 24 lines / 4,000 bytes) only when `--repo` is passed explicitly, preventing accidental source publication from private or unlicensed repos. `ostracon ui` binds strictly to `127.0.0.1` and bundles all fonts offline.
9. **Experimental `node:sqlite` + FTS5 runtime dependency**: avoiding native compilation removes `npm install` friction, at the cost of emitting Node's `ExperimentalWarning` and requiring a Node build compiled with FTS5.

---

## Documentation Map

| Resource | Path |
|---|---|
| Database schema (single source of truth) | [`db/schema.sql`](db/schema.sql) |
| Frontend Evolution Workspace guide | [`workspace/README.md`](workspace/README.md) |
| CI gates & verification workflow | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) |
| Architecture & invariants *(Traditional Chinese)* | [`docs/architecture.md`](docs/architecture.md) |
| Module map & historical baselines *(Traditional Chinese)* | [`docs/status.md`](docs/status.md) |
| Golden fixture specification *(Traditional Chinese)* | [`docs/golden-fixtures-spec.md`](docs/golden-fixtures-spec.md) |
| Release changelog *(Traditional Chinese)* | [`CHANGELOG.md`](CHANGELOG.md) |
| Traditional Chinese README | [`README.zh-TW.md`](README.zh-TW.md) |

## License

MIT — see [`LICENSE`](LICENSE).
