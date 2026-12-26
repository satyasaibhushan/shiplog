# Architecture

## Overview

A free, open-source CLI tool that spins up a local web UI to show developers **what they actually built** across their GitHub repositories in a given time period. It fetches commits, PRs, and diffs from GitHub, deduplicates them, and sends summary prompts to the local ModelBridge service.

**No hosted backend or API key is required. Shiplog and ModelBridge run locally; ModelBridge can use CLI subscriptions or optional API keys.**

---

## Core Flow

```
User runs CLI command
  → Spins up local web server
  → Opens browser at http://localhost:<port>
  → User selects date range, repos, scope
  → Fetches GitHub data over HTTPS with the `gh` token
  → Deduplicates commits by patch-id
  → Groups into PRs + orphan clusters
  → Summarizes through ModelBridge (map-reduce)
  → Displays rich, interactive summary in browser
```

---

## Tech Stack

### CLI & Server

| Component       | Technology                | Why                                                    |
| --------------- | ------------------------- | ------------------------------------------------------ |
| Runtime         | Bun                       | Fast runtime, built-in bundler, native SQLite, TS-first |
| Package Manager | bun                       | Blazing fast installs, built into the runtime           |
| Bundler         | Bun (bun build)           | Built-in, fast, zero-config for CLI + frontend          |
| Server          | Hono (Bun native)         | Ultra-lightweight (20k+ req/s), first-class Bun support |
| Browser Launch  | `open` package            | Cross-platform default browser opening                 |

### Frontend (Local Web UI)

| Component          | Technology                    | Why                                           |
| ------------------ | ----------------------------- | --------------------------------------------- |
| Framework          | React 19                      | Component model, ecosystem                    |
| Dev Server + HMR   | Bun (`--hot`)                 | Built-in, no extra tooling needed             |
| Build              | Bun (`bun build`)             | Native bundler, fast production builds        |
| Styling            | Tailwind CSS                  | Rapid UI development                          |
| Syntax Highlighting| react-syntax-highlighter      | Prism-based, wide language support             |
| Markdown Rendering | react-markdown                | Render reports in the private hosted view     |
| Icons              | lucide-react                  | Clean, consistent icon set                    |

### Data & Caching

| Component | Technology                   | Why                                              |
| --------- | ---------------------------- | ------------------------------------------------ |
| Database  | SQLite via bun:sqlite        | Zero setup, native to Bun, synchronous (fastest) |
| ORM       | Drizzle ORM                  | Type-safe queries, lightweight, great migrations  |
| Location  | `~/.shiplog/cache.sqlite`    | User's home directory, persists across runs       |

### External Dependencies (User's Machine)

| Tool         | Purpose                        | Required? |
| ------------ | ------------------------------ | --------- |
| `gh` CLI     | GitHub auth (token source)     | Yes       |
| ModelBridge  | Shared model-provider gateway  | Yes       |
| Provider     | CLI subscription or API key    | One ready |

---

## Architecture Diagram

```
┌─────────────────────────────────────────────────────┐
│                   User's Machine                     │
│                                                      │
│  ┌──────────────┐     ┌──────────────────────────┐  │
│  │   CLI Entry   │────▸│  Hono Server (Bun)       │  │
│  │  (bin/cli.ts) │     │                          │  │
│  └──────────────┘     │  ┌────────────────────┐  │  │
│                        │  │   React Frontend   │  │  │
│                        │  │   (bundled static)  │  │  │
│                        │  └────────┬───────────┘  │  │
│                        │           │ API calls     │  │
│                        │  ┌────────▼───────────┐  │  │
│                        │  │   API Routes        │  │  │
│                        │  │   /api/repos        │  │  │
│                        │  │   /api/contributions│  │  │
│                        │  │   /api/summary      │  │  │
│                        │  └────────┬───────────┘  │  │
│                        └───────────┼──────────────┘  │
│                                    │                  │
│         ┌──────────────────────────┼───────────┐     │
│         │              │           │            │     │
│    ┌────▼─────┐  ┌─────▼────┐ ┌───▼──────┐         │
│    │  GitHub  │  │ModelBridge│ │  SQLite  │          │
│    │   API    │  │  service  │ │  Cache   │          │
│    └──────────┘  └──────────┘ └──────────┘          │
│                                                      │
└─────────────────────────────────────────────────────┘
```

---

## Data Flow

### 1. GitHub Data Fetching

```
GitHub REST + GraphQL endpoints (see "GitHub transport")
  → List user's repos & orgs
  → Fetch commits in date range
  → Fetch PRs (merged/open/closed based on scope)
  → Fetch diffs for each commit
```

#### GitHub transport

- The token comes from `GH_TOKEN` / `GITHUB_TOKEN`, else one `gh auth token` per process, re-read once after a 401.
- Requests use pooled `fetch` (HTTP/2, or HTTP/1.1 for an origin that cannot negotiate it), at most 8 at a time. Rate-limit pauses of up to a minute are waited out, and a limit that names no time gets a full minute.
- The token is only attached to `api.github.com`. Redirects are followed by hand and refused if they leave it, as are pagination links. No setting or environment variable changes the host; tests and the benchmark inject a local stub in code, together with a made-up token.
- GET responses are revalidated by ETag from the `http_cache` table, keyed by URL and a truncated token hash so one account never reads another's entry, and a 304 costs no primary rate limit. Commit details are immutable and already in `commits`, so they are not stored twice.
- PR size and commits are asked over GraphQL in batches, and REST answers whatever a batch cannot. Which PR a direct commit belongs to is always asked of REST, because GraphQL differs off the default branch.
- With no token, or `GH_HOST` naming an Enterprise host, every request goes through a `gh api` subprocess instead.
- `bun scripts/bench-github-sync.ts` compares the two paths against a local stub.

### 2. Deduplication Pipeline

```
Raw commits (may include duplicates from branches/cherry-picks)
  → Compute patch-id for each commit (hash of diff content)
  → Deduplicate: one entry per unique patch-id
  → Store in SQLite: commit SHA, patch-id, diff, metadata
```

### 3. Grouping Strategy

```
Deduplicated commits
  ├── Linked to a PR → Group under PR
  └── Orphaned → Cluster by:
        1. File path proximity (same directory)
        2. Time proximity (commits within hours)
        3. Cap at ~15-20 per group
```

### 4. LLM Summarization (Map-Reduce)

```
MAP phase (parallel):
  ├── PR Group 1 → ModelBridge → summary_1
  ├── PR Group 2 → ModelBridge → summary_2
  ├── Orphan Cluster A → ModelBridge → summary_3
  └── Orphan Cluster B → ModelBridge → summary_4

REDUCE phase:
  └── All summaries → ModelBridge → Final roll-up summary
```

### 5. Diff Filtering (Before LLM)

Excluded from LLM input:
- `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`
- `*.lock` files
- Generated code (`.gen.ts`, `.generated.*`)
- Binary files
- Files over a configurable size threshold

Deprioritized (summarized by reference):
- Test files (`*.test.*`, `*.spec.*`)
- Config files (`.eslintrc`, `tsconfig.json`)

Prioritized:
- Source code in `src/`, `lib/`, `app/`, etc.

---

## Caching Architecture

### Two-Layer Cache (SQLite)

```
Layer 1: Commit Cache (raw GitHub data, never expires)
┌─────────────────────────────────────────────────┐
│ commit_sha (PK) │ patch_id │ diff │ files │ ... │
└─────────────────────────────────────────────────┘

Layer 2: Summary Cache (LLM output, never expires)
┌───────────────────────────────────────────────────┐
│ content_hash (PK) │ summary_type │ summary │ ...  │
│                    │ (pr/orphan/  │         │      │
│                    │  rollup)     │         │      │
└───────────────────────────────────────────────────┘

Dedup Index:
┌──────────────────────────────┐
│ patch_id (PK) │ commit_sha   │
│               │ (first seen) │
└──────────────────────────────┘
```

### Cache Key Strategy

| Cache Level        | Key                                     | Immutable? |
| ------------------ | --------------------------------------- | ---------- |
| Commit diff        | `commit SHA`                            | Yes        |
| Dedup index        | `patch-id`                              | Yes        |
| PR summary         | `repo:pr_number`                        | Yes (merged)|
| Orphan group       | `hash(sorted commit SHAs in group)`     | Yes        |
| Roll-up summary    | `hash(sorted underlying summary keys)`  | Yes        |

---

## User Scope Filters

```
Contribution Scope (user-configurable):
  ☑ Merged PRs           — completed, shipped work
  ☐ Open PRs             — work in progress
  ☐ Closed (unmerged) PRs — abandoned/rejected work
  ☐ Direct commits       — pushes without a PR
  ☐ Fork branches        — code not yet PR'd
```

---

## LLM Integration

### Provider Resolution

```
1. Shiplog requests `GET /v1/providers` from ModelBridge.
2. An explicit provider id must be ready.
3. `auto` uses ModelBridge's first ready provider.
```

### Invocation Boundary

```text
Shiplog summarizer → POST /v1/generate → ModelBridge → selected provider
```

Shiplog owns prompts, filtering, map-reduce orchestration, caching, and persistence. ModelBridge owns credentials, process supervision, provider invocation, and output normalization.

### Prompt Design

The prompts should instruct the LLM to:
- Focus on WHAT was built/changed, not line counts
- Categorize changes (feature, bugfix, refactor, docs, etc.)
- Use plain English, not code jargon
- Be concise but specific
- Reference file paths and function names where relevant

---

## Project Structure

```
├── package.json
├── tsconfig.json
├── ARCHITECTURE.md
├── TASKS.md
│
├── src/
│   ├── cli/                    # CLI entry point & commands
│   │   ├── index.ts            # Main CLI entry (bin)
│   │   ├── setup.ts            # First-run setup & dependency checks
│   │   └── config.ts           # User configuration management
│   │
│   ├── server/                 # Hono API server
│   │   ├── index.ts            # Server setup & static file serving
│   │   └── routes/
│   │       ├── repos.ts        # GET /api/repos — list user's repos
│   │       ├── contributions.ts # POST /api/contributions — fetch & process
│   │       └── summary.ts      # POST /api/summary — trigger summarization
│   │
│   ├── core/                   # Business logic
│   │   ├── github.ts           # GitHub data fetching
│   │   ├── dedup.ts            # Patch-id deduplication
│   │   ├── grouping.ts         # PR grouping + orphan clustering
│   │   ├── filter.ts           # Diff filtering (lock files, generated, etc.)
│   │   ├── summarizer.ts       # Prompt, map-reduce, and cache orchestration
│   │   ├── model-bridge.ts     # Local ModelBridge HTTP client
│   │   ├── provider-status.ts  # ModelBridge status/catalog adapter
│   │   └── cache.ts            # SQLite caching layer
│   │
│   ├── db/                     # Database
│   │   ├── schema.ts           # Drizzle schema definitions
│   │   └── migrations/         # Drizzle migrations
│   │
│   └── web/                    # React frontend (Bun-bundled)
│       ├── index.html
│       ├── main.tsx
│       ├── App.tsx
│       ├── components/
│       │   ├── DateRangePicker.tsx
│       │   ├── RepoSelector.tsx
│       │   ├── ScopeFilter.tsx
│       │   ├── ContributionSummary.tsx
│       │   ├── PRCard.tsx
│       │   ├── DiffViewer.tsx
│       │   └── ExportButton.tsx
│       ├── hooks/
│       │   └── useContributions.ts
│       └── styles/
│           └── globals.css
│
├── prompts/                    # LLM prompt templates
│   ├── pr-summary.txt
│   ├── orphan-summary.txt
│   └── rollup-summary.txt
│
└── tests/
    ├── core/
    └── server/
```

---

## Output Formats

| Format   | How                                          |
| -------- | -------------------------------------------- |
| Web UI   | Default — interactive dashboard in browser   |
| Markdown | `--output markdown` or export button in UI   |
| HTML     | `--output html` or export button in UI       |
| JSON     | `--output json` for programmatic consumption |

---

## Configuration

Stored at `~/.shiplog/config.json`:

```json
{
  "llm": "claude",
  "defaultScope": ["merged-prs", "direct-commits"],
  "excludePatterns": ["*.lock", "*.generated.*"],
  "port": 3847,
  "theme": "dark"
}
```

---

## Rate Limits & Constraints

| Constraint                          | Mitigation                                  |
| ----------------------------------- | ------------------------------------------- |
| GitHub API: 5,000 req/hr            | Cache aggressively, batch requests          |
| GitHub GraphQL: 5,000 points/hr     | Use pagination, respect rate limit headers  |
| LLM context window                  | Cap groups at ~15-20 commits, filter diffs  |
| Large repos (1000+ commits/quarter) | Stream processing, progress indicators      |
| contributionsCollection: 1yr max    | Batch into yearly chunks for longer ranges  |
