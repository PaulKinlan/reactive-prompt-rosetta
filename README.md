# Reactive Prompt Models Rosetta Stone

Side-by-side interactive comparison of six reactive execution architectures for multi-step LLM prompt graphs, built on Cloudflare Workers and Web-standard APIs.

## Problem Context

Signal-driven prompt utilities such as [`@paulkinlan/reactive-prompt`](https://github.com/PaulKinlan/reactive-prompt) wire reactive dependencies with `accumulate()` and `effect()`. While cancellation solves single-node request races, multi-stage prompt graphs expose six distinct runtime failure modes:

1. **Cold Boot `undefined` Trap**: Downstream effects execute immediately with literal `"undefined"` strings before upstream inputs hydrate.
2. **Rapid 5-Edit Burst**: Uncancelled slower requests resolve after faster newer requests and overwrite final outputs.
3. **Diamond Glitch (`A -> B, C -> D`)**: Parallel branches with skewed latencies trigger downstream join `D` on torn epochs (`B_new + C_old`).
4. **Wording Jitter Cascade**: Cosmetic paraphrasing triggers full downstream re-execution even when extracted structured fields are unchanged.
5. **Human Edit Overwrite**: Upstream changes unconditionally clobber manual user edits made to intermediate stages.
6. **`O(N)` List Recomputation**: Editing 1 row in an `N`-row specification list re-runs all `N` row prompts instead of applying a keyed delta.

## Six Compared Architectures

- `naive-effect`: Synchronous `effect()` + `accumulate()` baseline demonstrating all six hazards.
- `async-resource`: Explicit `Resource<T>` state machine (`idle | pending | streaming | ready | stale | error | aborted`) + `AbortController` + epoch join barrier.
- `wicg-observable`: Feature-detects native `EventTarget.prototype.when` (with a lightweight `MiniObservable` fallback) and exposes `switchMap`, `exhaustMap`, `concatMap`, and `mergeMap`.
- `salsa-cutoff`: Revision graph using canonical sorted-JSON schema fingerprints (`canonicalHash`) to short-circuit downstream stages on identical-schema wording jitter.
- `collection-ivm`: Keyed collection incremental view maintenance propagating single-row deltas + incremental summary rollups.
- `event-sourced-pin`: Immutable append-only event log with pinned human edits, non-destructive conflict staging (`keep-human`, `accept-model`, `merge`), and deterministic cursor time-travel replay.

## Project Structure

- `src/worker.ts`: Cloudflare Worker serving `public/index.html` with strict CSP headers and routing `/api/prompt-step` and `/api/health`.
- `src/prompt-step.ts`: Abort-aware NDJSON `ReadableStream` generator (`POST /api/prompt-step`) returning streaming chunks, deterministic prose variants, and canonical schema fingerprints.
- `public/lib/engines.js`: Pure ESM reactive engine implementations and 5-node Spec-to-PRD session manager shared between browser UI and Node tests.
- `public/index.html`, `public/styles.css`, `public/app.js`: Two-gear interactive UI (Tab 1: 6 Torture Tests Scorecard; Tab 2: 5-Node Spec-to-PRD Synthesizer) with feature-detected Chrome Built-in AI (`LanguageModel`) and `/api/prompt-step` fallback.
- `tests/rosetta.test.mjs`: Automated test suite verifying all six engines, Worker NDJSON streaming/abort behavior, strict CSP headers, and static security/tone invariants.

## Development & Verification

```sh
npm install
npx wrangler types
npm run check
```
