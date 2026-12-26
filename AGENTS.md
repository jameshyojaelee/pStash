# pStash Agent & Developer Fast-Tooling Guide

## Fast Code Search
- **NEVER run `grep -rn` across the repo root or `apps/` / `packages/`** (crawls `node_modules/`, `target/`, and `dist/`).
- **ALWAYS use `git grep`**:
  ```bash
  git grep -n "pattern" -- packages/ apps/ e2e/
  ```

## Fast Typecheck, Unit Tests & E2E
- `npm run typecheck` runs all 10 workspaces in parallel via `scripts/parallel-typecheck.mjs` (~5–7s instead of ~33s serial).
- `npm test` runs Vitest scaling forks to local CPU cores (pass a file path for fast targeted checks).
- `npx playwright test` runs with `fullyParallel: true` across multiple workers and automatically uses `vite preview` whenever `apps/web/dist` is built (run `npm run build:web` once before E2E for fastest execution).
- Rust desktop/plugin manifests configure `[profile.dev] debug = "line-tables-only"` and `[profile.dev.package."*"] opt-level = 2, debug = 0`.
