# Reactive Prompt Models Rosetta Stone

Side-by-side interactive comparison of seven composable reactive execution architectures for multi-step LLM prompt graphs, built on Cloudflare Workers and Web-standard APIs.

## Problem Context

Signal-driven prompt utilities such as [`@paulkinlan/reactive-prompt`](https://github.com/PaulKinlan/reactive-prompt) wire reactive dependencies with `accumulate()` and `effect()`. While cancellation solves single-node request races, multi-stage prompt graphs expose six distinct runtime failure modes:

1. **Cold Boot `undefined` Trap**: Downstream effects execute immediately with literal `"undefined"` strings before upstream inputs hydrate.
2. **Rapid 5-Edit Burst**: Uncancelled slower requests resolve after faster newer requests and overwrite final outputs.
3. **Diamond Glitch (`A -> B, C -> D`)**: Parallel branches with skewed latencies trigger downstream join `D` on torn epochs (`B_new + C_old`).
4. **Wording Jitter Cascade**: Cosmetic paraphrasing triggers full downstream re-execution even when extracted structured fields are unchanged.
5. **Human Edit Overwrite**: Upstream changes unconditionally clobber manual user edits made to intermediate stages.
6. **`O(N)` List Recomputation**: Editing 1 row in an `N`-row specification list re-runs all `N` row prompts instead of applying a keyed delta.

## Seven Composable Architectures

All seven engines share a uniform `createEngineAdapter()` contract composing real runtime primitives:

- `naive-effect`: Synchronous signal/effect baseline demonstrating all six hazards (0/6).
- `async-resource`: Explicit `Resource<T>` cancellation (`AbortController`) + epoch join barrier (3/6).
- `wicg-observable`: Feature-detects native `EventTarget.prototype.when` (backed by `MiniObservable`) and exposes `switchMap`, `exhaustMap`, `concatMap`, and `mergeMap` across both torture tests and Tab 2 (2/6).
- `salsa-cutoff`: Epoch barrier + canonical sorted-JSON schema fingerprints (`canonicalHash`) to short-circuit downstream stages on identical-schema wording jitter (4/6).
- `collection-ivm`: Epoch barrier + keyed collection incremental view maintenance propagating single-row deltas + incremental summary rollups (4/6).
- `event-sourced-pin`: Epoch barrier + immutable append-only event log with pinned human edits, non-destructive conflict staging (`keep-human`, `accept-model`, `merge`), and deterministic cursor time-travel replay (4/6).
- `composed-reference`: Composes `MiniObservable` `switchMap` cancellation + epoch join barriers + Salsa canonical schema early cutoff + keyed collection IVM + event-sourced pinning, scoring 6/6 on the torture suite and verified by a deadlock/livelock fuzz check (`runDeadlockFuzzCheck`).

## Project Structure

- `public/lib/prompt-step-core.js`: Shared deterministic prompt derivation (`STOP_PHRASES`, `stableStringify`, `canonicalHash`, `normalizeSemanticText`, `sleepAbortable`, `derivePromptOutput`) imported identically by both the Worker and client engines.
- `src/worker.ts`: Cloudflare Worker serving `public/index.html` with strict CSP headers (`frame-ancestors`) and routing `/api/prompt-step` and `/api/health`.
- `src/prompt-step.ts`: Abort-aware NDJSON `ReadableStream` generator (`POST /api/prompt-step`) backed by `public/lib/prompt-step-core.js`.
- `public/lib/engines.js`: Pure ESM composable reactive engine adapters, `MiniObservable`, 5-node Spec-to-PRD session controller, and `runDeadlockFuzzCheck()`.
- `public/index.html`, `public/styles.css`, `public/app.js`: Two-gear interactive UI with responsive `@container arch-diagram` layouts, `?embed=1` compact framing + `ResizeObserver` `aifocus:lab-height` bridge, light/dark CSS tokens (`#1c1a17`-aligned), live Worker default backend, and auto-run 7×6 scorecard.
- `tests/rosetta.test.mjs`: Automated test suite verifying all seven engines, Engine 7 deadlock/livelock fuzz check, composable adapter contract, Worker NDJSON streaming/abort behavior, strict CSP headers, and static security/tone invariants.

## Development & Verification

```sh
npm run check
```
