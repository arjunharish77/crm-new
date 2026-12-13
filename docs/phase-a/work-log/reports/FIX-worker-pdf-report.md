# FIX: worker PDF generation (ERR_PACKAGE_PATH_NOT_EXPORTED under tsx)

Status: DONE. Commits created: none (owner commits at the end).

## Root cause
`@react-pdf/renderer` and its dependencies are ESM-only ("type": "module"). The CRM package has no "type": "module", so `tsx scripts/worker.ts` runs in CommonJS mode and compiles the **static** `import { ... } from "@react-pdf/renderer"` at the top of `report-pdf.tsx` / `invoice-pdf.tsx` into `require()`. When the package is pulled in through require(), the nested import inside `@react-pdf/textkit` of `@react-pdf/hyphenate/en-us` is resolved against the package's exports map, which only has an `import` condition, so Node throws `ERR_PACKAGE_PATH_NOT_EXPORTED`. The error happens at module load, so it is not caught by the try/catch + raw-PDF fallback in `renderReportTablePdf`; the export job fails.
A bare `await import("@react-pdf/renderer")` in a tsx script stays a native ESM import and works. (Confirmed: scratch script with dynamic import rendered fine; the failure only appears when the library is loaded by a static import in a CJS-compiled file.) The web app (Next bundle) is unaffected. `invoice-pdf.tsx` had the same latent bug (the demo seed worked around it).

## Options evaluated
- (a) Native dynamic `import()` of the library: works, minimal, no resolver hacks, no dependency or Docker change. CHOSEN. (`.mts` was not needed and would complicate the `@/` alias and the Next bundle.)
- (b) Resolver shim like partners.ts: works but monkeypatches `Module._resolveFilename` globally; rejected as the more fragile option.
- (c) Bundle the worker: bigger, Dockerfile change; not needed.
- (d) Pin/patch dependency: hyphenate 0.1.0 exports only "import"; no dependency change required, so none made.

## Fix
In both PDF modules the static value import was replaced by `import type { Styles }` plus a lazy loader (`loadPdfLib()` using `await import("@react-pdf/renderer")`, cached; `pdf()` accessor). Components destructure `Document/Page/View/Text(/Image)` from `pdf()` at render time (after `loadPdfLib()` has run in the exported render functions). `StyleSheet.create` (identity function) is replaced by a typed local `sheet()` helper. Rendering output and the existing raw-PDF fallbacks are unchanged. The demo seed's resolver patch became redundant and was removed.

## Exact files changed
- src/lib/server/report-pdf.tsx
- src/lib/server/invoice-pdf.tsx
- scripts/demo/partners.ts (removed `allowHyphenateSubpaths` shim, its call, and the now-unused `path` / `Module` imports)
No changes to scripts/worker.ts, Dockerfile, docker-compose, package.json, lockfile, next.config.ts, or any off-limits files. Scratch scripts under scripts/ were deleted.

## Proof
1. Scratch repro under `npx tsx` (CJS mode): a script that dynamically imported the library rendered `%PDF-`. The real modules, original version (from git HEAD, run under tsx): `FAIL Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath './en-us' is not defined by "exports" in .../@react-pdf/hyphenate/package.json`.
2. Worker path after fix, under tsx, importing via the `@/lib/server/...` alias exactly as exports.ts does (`renderReportTablePdf`, `renderDashboardTabPdf`, `renderPartnerInvoicePdf` with valid snapshots, checking the output was real react-pdf output and not the raw fallback):
   ```
   report %PDF- 2236 REAL
   dashboard %PDF- 2258 REAL
   invoice %PDF- 2885 REAL
   ```
   I did not run processExportRequest (needs a DB ExportRequest row and writes); the render function it calls (`renderReportTablePdf`) was exercised directly.
3. No export smoke script exists (scripts/ has none for exports). demo-seed-smoke not run (per instructions); the partner invoice renders as real react-pdf under tsx without the shim, so the shim removal should be safe, but please run demo-seed-smoke.
4. `npx vitest run tests/export-formats.test.ts tests/dashboard-tab-pdf-export.test.ts`: 13 passed.
5. tsc: no errors in my files. Remaining errors at the time were in other agents' files (phone-system tabs missing, record-activity-feed.tsx). ESLint on the 3 changed files: clean. Full `npx vitest run`: 4203 passed, 1 failed (tests/change-history-record-scope.test.ts, which relates to the untracked change-history.ts of another workstream, not PDF code). `npm run build`: default 4 GB heap runs out of memory (FATAL heap limit, environmental, repo-wide size); with `NODE_OPTIONS=--max-old-space-size=8192 npm run build` it completes successfully, so the dynamic import works in the Next bundle.

## Node 24 note
Not tested (local Node 23.10). The fix removes the dependency on require(esm) resolution altogether and uses plain native `import()`, which behaves the same on Node 24. Recommend a quick `npx tsx` render check in the production image after deploy.

Commits created: none (owner commits at the end).
