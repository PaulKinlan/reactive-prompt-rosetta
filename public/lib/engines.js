// @ts-check
/**
 * Pure ESM composable reactive prompt engine adapters shared by browser UI and Node tests.
 * Covers 7 architectures sharing one composable adapter contract (`createEngineAdapter`):
 *   1. naive-effect       (synchronous signal/effect baseline reproducing all 6 hazards)
 *   2. async-resource     (Resource<T> state machine + AbortController + epoch join barrier)
 *   3. wicg-observable    (EventTarget.when / MiniObservable + switchMap|exhaustMap|concatMap|mergeMap)
 *   4. salsa-cutoff       (Epoch barrier + canonical structured schema hash early-cutoff)
 *   5. collection-ivm     (Epoch barrier + keyed collection delta propagation + incremental rollup)
 *   6. event-sourced-pin  (Epoch barrier + append-only event log + human-pin conflict state + replay)
 *   7. composed-reference (Composes MiniObservable switchMap + epoch barrier + Salsa cutoff + keyed IVM + event-sourced pinning)
 */

import {
  STOP_PHRASES,
  canonicalHash,
  derivePromptOutput,
  normalizeSemanticText,
  sleepAbortable,
  stableStringify,
} from "./prompt-step-core.js";

export {
  STOP_PHRASES,
  canonicalHash,
  derivePromptOutput,
  normalizeSemanticText,
  sleepAbortable,
  stableStringify,
};

/**
 * @typedef {"naive-effect" | "async-resource" | "wicg-observable" | "salsa-cutoff" | "collection-ivm" | "event-sourced-pin" | "composed-reference"} EngineId
 * @typedef {"switchMap" | "exhaustMap" | "concatMap" | "mergeMap"} WicgOperator
 * @typedef {import("./prompt-step-core.js").PromptStepResult} PromptStepResult
 * @typedef {{
 *   step: string,
 *   input: string,
 *   prompt?: string,
 *   latencyMs?: number,
 *   jitterSeed?: number,
 *   epoch?: number,
 *   rowKey?: string | null,
 *   mode?: string,
 * }} StepSpec
 * @typedef {(spec: StepSpec, opts?: { signal?: AbortSignal, onDelta?: (chunk: string) => void }) => Promise<PromptStepResult>} PromptExecutor
 * @typedef {{
 *   coldBootGuard: boolean,
 *   cancellation: "none" | "abort-latest" | "observable",
 *   concurrencyOperator: WicgOperator | null,
 *   epochBarrier: boolean,
 *   schemaEarlyCutoff: boolean,
 *   keyedIvm: boolean,
 *   eventSourcedPin: boolean,
 * }} EngineCapabilities
 */

export const ENGINE_IDS = /** @type {const} */ ([
  "naive-effect",
  "async-resource",
  "wicg-observable",
  "salsa-cutoff",
  "collection-ivm",
  "event-sourced-pin",
  "composed-reference",
]);

export const TORTURE_TESTS = [
  {
    id: "cold-boot",
    shortLabel: "CB",
    label: "1. Cold Boot undefined Trap",
    summary: "Subscribes downstream prompts while root input is still undefined before initial hydration.",
  },
  {
    id: "rapid-burst",
    shortLabel: "RB",
    label: "2. Rapid 5-Edit Burst",
    summary: "Dispatches 5 edits 10ms apart where edit #1 is slowest (180ms) and edit #5 is fastest (25ms).",
  },
  {
    id: "diamond",
    shortLabel: "DM",
    label: "3. Diamond Glitch (A->B,C->D)",
    summary: "Updates root A feeding fast B (25ms) and slow C (125ms) that join at D.",
  },
  {
    id: "jitter",
    shortLabel: "JT",
    label: "4. Wording Jitter Cascade",
    summary: "Sends 3 paraphrased inputs producing distinct prose but identical structured JSON fields.",
  },
  {
    id: "human-pin",
    shortLabel: "HP",
    label: "5. Human Edit + Upstream Change",
    summary: "Applies a manual human edit on Step 1, then mutates upstream Input A.",
  },
  {
    id: "list-ivm",
    shortLabel: "IVM",
    label: "6. 10-Row List + 1-Row Edit",
    summary: "Maintains a 10-row requirement list + summary rollup and edits only row #4.",
  },
];

/** @type {Record<EngineId, EngineCapabilities>} */
export const ENGINE_CAPABILITIES = {
  "naive-effect": {
    coldBootGuard: false,
    cancellation: "none",
    concurrencyOperator: null,
    epochBarrier: false,
    schemaEarlyCutoff: false,
    keyedIvm: false,
    eventSourcedPin: false,
  },
  "async-resource": {
    coldBootGuard: true,
    cancellation: "abort-latest",
    concurrencyOperator: null,
    epochBarrier: true,
    schemaEarlyCutoff: false,
    keyedIvm: false,
    eventSourcedPin: false,
  },
  "wicg-observable": {
    coldBootGuard: true,
    cancellation: "observable",
    concurrencyOperator: "switchMap",
    epochBarrier: false,
    schemaEarlyCutoff: false,
    keyedIvm: false,
    eventSourcedPin: false,
  },
  "salsa-cutoff": {
    coldBootGuard: true,
    cancellation: "abort-latest",
    concurrencyOperator: null,
    epochBarrier: true,
    schemaEarlyCutoff: true,
    keyedIvm: false,
    eventSourcedPin: false,
  },
  "collection-ivm": {
    coldBootGuard: true,
    cancellation: "abort-latest",
    concurrencyOperator: null,
    epochBarrier: true,
    schemaEarlyCutoff: false,
    keyedIvm: true,
    eventSourcedPin: false,
  },
  "event-sourced-pin": {
    coldBootGuard: true,
    cancellation: "abort-latest",
    concurrencyOperator: null,
    epochBarrier: true,
    schemaEarlyCutoff: false,
    keyedIvm: false,
    eventSourcedPin: true,
  },
  "composed-reference": {
    coldBootGuard: true,
    cancellation: "observable",
    concurrencyOperator: "switchMap",
    epochBarrier: true,
    schemaEarlyCutoff: true,
    keyedIvm: true,
    eventSourcedPin: true,
  },
};

export const ENGINE_DEFS = {
  "naive-effect": {
    id: /** @type {const} */ ("naive-effect"),
    name: "Naive Signal Effect",
    tagline: "accumulate() + synchronous effect() without epoch or pin guards",
    mechanism:
      "Interpolates signals into template text and invokes async runners inside synchronous effect() subscriptions.",
    scalesWhere: [
      "Minimal wiring for single-step isolated prompt widgets with one leaf input.",
      "Zero boilerplate when prompt outputs do not chain into multi-branch DAGs.",
    ],
    breaksWhere: [
      "Cold boot fires downstream prompts on literal 'undefined' strings before upstream resolves.",
      "Without AbortController, slow earlier completions overwrite faster newer completions.",
      "Diamond graphs (A->B, C->D) run D on torn epochs when B finishes before C.",
      "Cosmetic wording jitter cascades across the entire downstream tree.",
      "Upstream updates unconditionally clobber manual user edits.",
      "Single-row list edits recompute all N rows.",
    ],
    codeSnippet: `// Model 1: Naive Signal Effect (synchronous signal + effect)
function wirePrompt(rootSig, run) {
  const out = createNaiveSignal(undefined);
  createNaiveEffect([rootSig], () => {
    // Trap 1: fires immediately while rootSig holds undefined
    const promptText = String(rootSig.get());
    // Trap 2: no AbortController -> slow v1 overwrites fast v5
    // Trap 3: diamond A->B,C->D fires D on stale C
    // Trap 5: overwrites manual human edits in out
    run(promptText).then((result) => out.set(result.text));
  });
  return out;
}`,
  },
  "async-resource": {
    id: /** @type {const} */ ("async-resource"),
    name: "Async Resource + Epoch Barrier",
    tagline: "Explicit Resource<T> state machine + AbortController + join barrier",
    mechanism:
      "Tracks idle|pending|streaming|ready|stale|error|aborted per node, aborts superseded epochs, and blocks joins until all inputs match the target epoch.",
    scalesWhere: [
      "Deterministic cancellation under rapid user typing via AbortSignal propagation.",
      "Eliminates diamond glitches on deep multi-branch DAGs via epoch join barriers.",
      "Clean UI loading, streaming, stale, and error states without undefined leaks.",
    ],
    breaksWhere: [
      "Cosmetic wording changes still re-trigger every downstream stage (no semantic cutoff).",
      "Does not protect manual user edits when upstream inputs change.",
      "Treats N-row lists as one opaque Resource, recomputing O(N) items on 1-row edits.",
    ],
    codeSnippet: `// Model 2: Async Resource State Machine + Epoch Join Barrier
async function runResourceNode(node, gate, epoch, run) {
  if (!gate.isReadyForEpoch(epoch)) {
    node.status = "pending"; // Epoch join barrier prevents diamond glitch
    return;
  }
  node.controller?.abort("superseded");
  node.controller = new AbortController();
  node.status = "pending";
  const res = await run({ signal: node.controller.signal });
  if (node.controller.signal.aborted) return;
  node.value = res.text;
  node.epoch = epoch;
  node.status = "ready";
}`,
  },
  "wicg-observable": {
    id: /** @type {const} */ ("wicg-observable"),
    name: "WICG Observable + Operators",
    tagline: "EventTarget.when() / MiniObservable with switchMap, exhaustMap, concatMap, mergeMap",
    mechanism:
      "Models DOM and prompt inputs as push-based Observables with explicit concurrency operators and AbortSignal-backed unsubscription.",
    scalesWhere: [
      "Native EventTarget.prototype.when integration with declarative cancellation via signal.",
      "Explicit backpressure strategies: switchMap (latest), exhaustMap (lock), concatMap (FIFO queue), mergeMap (parallel).",
      "Simple .filter() guards eliminate undefined cold-boot calls.",
    ],
    breaksWhere: [
      "Standard combineLatest emits torn tuples on diamond DAGs unless augmented with epoch barriers.",
      "Operators govern temporal concurrency, not semantic equality (jitter still cascades).",
      "No built-in human-pin conflict state or keyed O(1) list maintenance.",
    ],
    codeSnippet: `// Model 3: WICG Observable + Concurrency Operator (MiniObservable)
const input$ = MiniObservable
  .fromEventTarget(target, "spec-edit", "spec-edit-end")
  .filter((val) => val !== undefined) // Blocks cold-boot undefined
  .debounceTime(debounceMs)
  .applyConcurrency(operator, (val, signal) =>
    invokeStep(val, { signal })       // switchMap | exhaustMap | concatMap | mergeMap
  );`,
  },
  "salsa-cutoff": {
    id: /** @type {const} */ ("salsa-cutoff"),
    name: "Salsa / Adapton Early Cutoff",
    tagline: "Structured JSON output + canonical schema-hash verification",
    mechanism:
      "Separates prose rendering from canonical JSON schema fingerprints. If an upstream step re-runs on wording jitter and emits the same schemaHash, downstream nodes stay cached.",
    scalesWhere: [
      "Cuts downstream model token spend when upstream phrasing fluctuates without changing semantics.",
      "Pairs with epoch barriers and AbortController for glitch-free, race-free DAG verification.",
    ],
    breaksWhere: [
      "Requires upstream steps to emit deterministic structured schemas alongside prose.",
      "Single-value verification still recomputes whole arrays unless combined with keyed IVM.",
      "Does not model interactive human ownership or merge conflicts.",
    ],
    codeSnippet: `// Model 4: Salsa / Adapton Early-Cutoff Verification
async function verifyNode(verifier, scopeKey, upstreamOut, run) {
  const verdict = verifier.verify(scopeKey, upstreamOut.schemaHash);
  if (verdict.hit) {
    return verdict.cachedValue; // Skip downstream model call
  }
  const next = await run(upstreamOut);
  verifier.commit(scopeKey, upstreamOut.schemaHash, next);
  return next;
}`,
  },
  "collection-ivm": {
    id: /** @type {const} */ ("collection-ivm"),
    name: "Keyed Collection IVM",
    tagline: "Relational row deltas + O(1) incremental rollup summary",
    mechanism:
      "Maintains per-row keyed computations and propagates { op, rowKey, next } deltas into an incremental rollup instead of stuffing N rows into one prompt.",
    scalesWhere: [
      "Editing 1 row in an N-row spec computes 1 row call + 1 rollup call instead of N + 1 calls.",
      "Isolates per-row AbortControllers so fast edits to Row 4 never cancel Row 2.",
    ],
    breaksWhere: [
      "Requires decomposing list prompts into associative per-row schemas and a commutative rollup.",
      "Global cross-row constraints (e.g., global ranking or deduplication) still touch affected rows.",
      "Lacks built-in human conflict resolution or wording-jitter schema cutoff.",
    ],
    codeSnippet: `// Model 5: Keyed Incremental View Maintenance (IVM)
async function applyRowDelta(store, rowKey, nextRow, runRow, runRollup) {
  // Only execute prompt step for the single mutated rowKey
  const signal = store.resetRowController(rowKey);
  const rowOut = await runRow(nextRow, { signal });
  store.rows.set(rowKey, rowOut);
  // Re-run incremental rollup using 1 changed row + N-1 cached rows
  return runRollup({ changedKey: rowKey, reusedCount: store.rows.size - 1 });
}`,
  },
  "event-sourced-pin": {
    id: /** @type {const} */ ("event-sourced-pin"),
    name: "Event-Sourced Log + Human Pin",
    tagline: "Append-only event log + non-destructive conflict state + time-travel replay",
    mechanism:
      "Every mutation, model run, and manual edit is an immutable event. Pinned human edits never get overwritten; upstream changes produce an inspectable conflict proposal.",
    scalesWhere: [
      "Guarantees zero lost human edits when upstream context evolves mid-review.",
      "Full deterministic auditability and time-travel cursor replay from event logs.",
      "Explicit keep-human / accept-model / merge resolution workflow.",
    ],
    breaksWhere: [
      "Requires periodic log compaction or snapshots on very long sessions.",
      "Adds UI complexity for conflict resolution instead of silent automatic overwrites.",
      "Without keyed IVM or schema hashing, still recomputes unpinned lists and jitter.",
    ],
    codeSnippet: `// Model 6: Event-Sourced Log + Human-Pinned Overrides
function reduceStep(state, event) {
  if (event.type === "HumanPinned") {
    return { ...state, value: event.text, source: "human", pinned: true, status: "ready" };
  }
  if (event.type === "ModelProposal" && state.pinned) {
    // Never clobber human edit: surface conflict for explicit resolution
    return { ...state, pendingProposal: event.text, status: "conflict" };
  }
  if (event.type === "ConflictResolved") {
    return { ...state, value: event.resolvedText, status: "ready", pendingProposal: null };
  }
  return state;
}`,
  },
  "composed-reference": {
    id: /** @type {const} */ ("composed-reference"),
    name: "Composed Reference Engine",
    tagline: "MiniObservable switchMap + Epoch Barrier + Salsa Cutoff + Keyed IVM + Event-Sourced Pin",
    mechanism:
      "Composes all five orthogonal reactive primitives in one adapter: filtered switchMap cancellation, per-epoch join barriers, canonical schema-hash early cutoff, keyed row IVM, and append-only human pin preservation.",
    scalesWhere: [
      "Passes all 6/6 torture hazards without sacrificing cancellation, determinism, or human ownership.",
      "Per-epoch join gates abort cleanly on switchMap supersession with zero cross-epoch deadlocks.",
      "Isolates per-row IVM controllers from upstream DAG switches so edits settle without livelock.",
    ],
    breaksWhere: [
      "Higher structural complexity: requires explicit schema contracts, keyed rows, and conflict UX.",
      "Schema early cutoff still depends on upstream structured extraction stability.",
    ],
    codeSnippet: `// Model 7: Composed Reference Engine (all 5 primitives composed)
const adapter = createEngineAdapter("composed-reference");
// 1. MiniObservable.filter(!undefined).applyConcurrency("switchMap") -> cold-boot + burst safety
// 2. EpochJoinGate(["step1", "step2"])   -> 0 diamond glitches, aborts cleanly per epoch
// 3. SalsaCutoffVerifier(schemaHash)     -> skips downstream on identical canonical schema
// 4. KeyedIvmStore(perRowControllers)    -> O(1) single-row delta + rollup
// 5. EventSourcedPinStore(reduceEvents)  -> preserves pinned edits + deterministic replay`,
  },
};

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleepPlain(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic prompt-step simulator backed by the shared `derivePromptOutput` core.
 * Produces identical normalized `schemaHash` and text format as `/api/prompt-step`.
 *
 * @param {StepSpec} spec
 * @param {{ signal?: AbortSignal, onDelta?: (chunk: string) => void }} [opts]
 */
export async function runDeterministicPromptStep(spec, opts = {}) {
  const signal = opts.signal;
  if (signal?.aborted) {
    throw new DOMException("Aborted before start", "AbortError");
  }

  const result = derivePromptOutput(spec);
  const latencyMs = result.latencyMs;

  const half = Math.floor(latencyMs / 2);
  if (half > 0) {
    const ok1 = await sleepAbortable(half, signal);
    if (!ok1) throw new DOMException("Aborted during first half", "AbortError");
    opts.onDelta?.(result.text.slice(0, Math.ceil(result.text.length / 2)));
  }

  const rest = Math.max(0, latencyMs - half);
  if (rest > 0) {
    const ok2 = await sleepAbortable(rest, signal);
    if (!ok2) throw new DOMException("Aborted during second half", "AbortError");
  }
  opts.onDelta?.(result.text);

  if (signal?.aborted) {
    throw new DOMException("Aborted before resolve", "AbortError");
  }

  return result;
}

/**
 * Minimal synchronous signal primitive used by the `naive-effect` adapter to demonstrate
 * genuine synchronous cold-boot subscription firing without guards.
 *
 * @template T
 * @param {T} initialValue
 */
export function createNaiveSignal(initialValue) {
  let current = initialValue;
  /** @type {Set<() => void>} */
  const subscribers = new Set();
  return {
    get: () => current,
    /** @param {T} next */
    set: (next) => {
      current = next;
      for (const fn of Array.from(subscribers)) {
        fn();
      }
    },
    /** @param {() => void} fn */
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },
  };
}

/**
 * Register a synchronous effect that executes immediately on mount (even when deps are undefined).
 *
 * @param {Array<{ subscribe: (fn: () => void) => () => void }>} deps
 * @param {() => void} fn
 */
export function createNaiveEffect(deps, fn) {
  const unsubs = deps.map((dep) => dep.subscribe(fn));
  fn();
  return () => {
    for (const u of unsubs) u();
  };
}

/**
 * Lightweight WICG Observable implementation with feature-detection for native EventTarget.prototype.when.
 * Supports AbortSignal teardown and composable concurrency operators.
 */
export class MiniObservable {
  /**
   * @param {(observer: { next: (v: any) => void, error: (e: any) => void, complete: () => void }, signal: AbortSignal) => (void | (() => void))} subscribeFn
   */
  constructor(subscribeFn) {
    this._subscribeFn = subscribeFn;
  }

  /**
   * @param {EventTarget | null | undefined} target
   * @param {string} eventName
   * @param {string} [completeEventName]
   * @returns {MiniObservable}
   */
  static fromEventTarget(target, eventName, completeEventName) {
    if (target && typeof (/** @type {any} */ (target)).when === "function") {
      const nativeObs = (/** @type {any} */ (target)).when(eventName);
      return new MiniObservable((observer, signal) => {
        const sub = nativeObs.subscribe(
          {
            next: (/** @type {any} */ ev) => observer.next(ev instanceof CustomEvent ? ev.detail : ev),
            error: (/** @type {any} */ e) => observer.error(e),
            complete: () => observer.complete(),
          },
          { signal }
        );
        const onEnd = () => observer.complete();
        if (completeEventName) {
          target.addEventListener(completeEventName, onEnd, { signal, once: true });
        }
        return () => {
          if (sub && typeof sub.unsubscribe === "function") sub.unsubscribe();
          if (completeEventName) target.removeEventListener(completeEventName, onEnd);
        };
      });
    }
    return new MiniObservable((observer, signal) => {
      if (!target) {
        observer.complete();
        return;
      }
      const handler = (/** @type {Event} */ ev) => {
        if (!signal.aborted) {
          observer.next(ev instanceof CustomEvent ? ev.detail : ev);
        }
      };
      const onEnd = () => observer.complete();
      target.addEventListener(eventName, handler, { signal });
      if (completeEventName) {
        target.addEventListener(completeEventName, onEnd, { signal, once: true });
      }
      return () => {
        target.removeEventListener(eventName, handler);
        if (completeEventName) target.removeEventListener(completeEventName, onEnd);
      };
    });
  }

  /**
   * @param {{ next?: (v: any) => void, error?: (e: any) => void, complete?: () => void } | ((v: any) => void)} observerOrFn
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {{ unsubscribe: () => void }}
   */
  subscribe(observerOrFn, options = {}) {
    const observer =
      typeof observerOrFn === "function"
        ? { next: observerOrFn, error: () => {}, complete: () => {} }
        : {
            next: observerOrFn.next ?? (() => {}),
            error: observerOrFn.error ?? (() => {}),
            complete: observerOrFn.complete ?? (() => {}),
          };
    const ac = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = () => ac.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        ac.abort(externalSignal.reason);
        return { unsubscribe: () => {} };
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    /** @type {void | (() => void)} */
    let teardown;
    let closed = false;
    const safeObserver = {
      next: (/** @type {any} */ v) => {
        if (!closed && !ac.signal.aborted) observer.next(v);
      },
      error: (/** @type {any} */ e) => {
        if (!closed && !ac.signal.aborted) {
          closed = true;
          observer.error(e);
        }
      },
      complete: () => {
        if (!closed && !ac.signal.aborted) {
          closed = true;
          observer.complete();
        }
      },
    };

    try {
      teardown = this._subscribeFn(safeObserver, ac.signal);
    } catch (err) {
      safeObserver.error(err);
    }

    return {
      unsubscribe: () => {
        if (closed) return;
        closed = true;
        ac.abort();
        externalSignal?.removeEventListener("abort", onExternalAbort);
        if (typeof teardown === "function") teardown();
      },
    };
  }

  /**
   * @param {(value: any) => boolean} predicate
   * @returns {MiniObservable}
   */
  filter(predicate) {
    return new MiniObservable((observer, signal) => {
      const sub = this.subscribe(
        {
          next: (v) => {
            if (predicate(v)) observer.next(v);
          },
          error: (e) => observer.error(e),
          complete: () => observer.complete(),
        },
        { signal }
      );
      return () => sub.unsubscribe();
    });
  }

  /**
   * @param {number} ms
   * @returns {MiniObservable}
   */
  debounceTime(ms) {
    if (!ms || ms <= 0) return this;
    return new MiniObservable((observer, signal) => {
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      let hasPending = false;
      /** @type {any} */
      let latestVal = undefined;
      const flush = () => {
        if (!hasPending) return;
        hasPending = false;
        const v = latestVal;
        latestVal = undefined;
        observer.next(v);
      };
      const sub = this.subscribe(
        {
          next: (v) => {
            latestVal = v;
            hasPending = true;
            if (timer !== null) clearTimeout(timer);
            timer = setTimeout(flush, ms);
          },
          error: (e) => {
            if (timer !== null) clearTimeout(timer);
            observer.error(e);
          },
          complete: () => {
            if (timer !== null) clearTimeout(timer);
            flush();
            observer.complete();
          },
        },
        { signal }
      );
      return () => {
        if (timer !== null) clearTimeout(timer);
        sub.unsubscribe();
      };
    });
  }

  /**
   * @param {WicgOperator} operator
   * @param {(value: any, signal: AbortSignal) => Promise<any>} projectAsync
   * @param {{ onAbort?: (value: any) => void, onDrop?: (value: any) => void }} [hooks]
   * @returns {MiniObservable}
   */
  applyConcurrency(operator, projectAsync, hooks = {}) {
    return new MiniObservable((observer, outerSignal) => {
      /** @type {AbortController | null} */
      let activeController = null;
      /** @type {any} */
      let activeValue = undefined;
      let activeCount = 0;
      let outerCompleted = false;
      /** @type {any[]} */
      const queue = [];

      const checkDone = () => {
        if (outerCompleted && activeCount === 0 && queue.length === 0) {
          observer.complete();
        }
      };

      const launchInner = (/** @type {any} */ val) => {
        const innerAc = new AbortController();
        const onOuterAbort = () => innerAc.abort(outerSignal.reason);
        outerSignal.addEventListener("abort", onOuterAbort, { once: true });
        if (operator === "switchMap") {
          if (activeController) {
            const prevVal = activeValue;
            activeController.abort("switchMap superseded");
            hooks.onAbort?.(prevVal);
          }
          activeController = innerAc;
          activeValue = val;
        }
        activeCount += 1;

        Promise.resolve()
          .then(() => projectAsync(val, innerAc.signal))
          .then(
            (result) => {
              outerSignal.removeEventListener("abort", onOuterAbort);
              activeCount -= 1;
              if (!innerAc.signal.aborted && !outerSignal.aborted) {
                observer.next(result);
              }
              if (operator === "switchMap" && activeController === innerAc) {
                activeController = null;
                activeValue = undefined;
              }
              if (operator === "concatMap" && queue.length > 0 && !outerSignal.aborted) {
                const nextVal = queue.shift();
                launchInner(nextVal);
              } else {
                checkDone();
              }
            },
            (err) => {
              outerSignal.removeEventListener("abort", onOuterAbort);
              activeCount -= 1;
              if (operator === "switchMap" && activeController === innerAc) {
                activeController = null;
                activeValue = undefined;
              }
              if (innerAc.signal.aborted || (err && err.name === "AbortError")) {
                if (operator === "concatMap" && queue.length > 0 && !outerSignal.aborted) {
                  launchInner(queue.shift());
                } else {
                  checkDone();
                }
                return;
              }
              observer.error(err);
            }
          );
      };

      const sub = this.subscribe(
        {
          next: (val) => {
            if (operator === "exhaustMap") {
              if (activeCount > 0) {
                hooks.onDrop?.(val);
                return;
              }
              launchInner(val);
              return;
            }
            if (operator === "concatMap") {
              if (activeCount > 0) {
                queue.push(val);
                return;
              }
              launchInner(val);
              return;
            }
            launchInner(val);
          },
          error: (e) => observer.error(e),
          complete: () => {
            outerCompleted = true;
            checkDone();
          },
        },
        { signal: outerSignal }
      );

      return () => {
        if (activeController) {
          const prevVal = activeValue;
          activeController.abort("unsubscribed");
          hooks.onAbort?.(prevVal);
          activeController = null;
          activeValue = undefined;
        }
        while (queue.length > 0) {
          const dropped = queue.shift();
          hooks.onDrop?.(dropped);
        }
        sub.unsubscribe();
      };
    });
  }
}

/**
 * Pure deterministic reducer for event-sourced engines (`event-sourced-pin`, `composed-reference`).
 * Allows exact time-travel cursor replay over any prefix of events.
 *
 * @param {any[]} events
 * @param {number} [cursor]
 */
export function reducePromptEvents(events, cursor = events.length) {
  const limit = Math.max(0, Math.min(events.length, cursor));
  const state = {
    epoch: 0,
    input: "",
    steps: /** @type {Record<string, { value: string, source: "none" | "model" | "human", pinned: boolean, status: string, pendingProposal: string | null }>} */ ({
      step1: { value: "", source: "none", pinned: false, status: "idle", pendingProposal: null },
      step2: { value: "", source: "none", pinned: false, status: "idle", pendingProposal: null },
      step4: { value: "", source: "none", pinned: false, status: "idle", pendingProposal: null },
    }),
  };

  for (let i = 0; i < limit; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "InputEdited") {
      state.epoch = ev.epoch ?? state.epoch + 1;
      state.input = String(ev.text ?? "");
    } else if (ev.type === "StepCompleted") {
      const target =
        state.steps[ev.step] ??
        (state.steps[ev.step] = {
          value: "",
          source: "none",
          pinned: false,
          status: "idle",
          pendingProposal: null,
        });
      if (!target.pinned) {
        target.value = String(ev.text ?? "");
        target.source = "model";
        target.status = "ready";
        target.pendingProposal = null;
      }
    } else if (ev.type === "HumanPinned") {
      const target =
        state.steps[ev.step] ??
        (state.steps[ev.step] = {
          value: "",
          source: "none",
          pinned: false,
          status: "idle",
          pendingProposal: null,
        });
      target.value = String(ev.text ?? "");
      target.source = "human";
      target.pinned = true;
      target.status = "ready";
      target.pendingProposal = null;
    } else if (ev.type === "ModelProposal" || ev.type === "ConflictDetected") {
      const target = state.steps[ev.step];
      if (target && target.pinned) {
        target.pendingProposal = String(ev.proposal ?? ev.text ?? "");
        target.status = "conflict";
      }
    } else if (ev.type === "ConflictResolved") {
      const target = state.steps[ev.step];
      if (target) {
        if (ev.resolution === "keep-human") {
          target.status = "ready";
          target.pendingProposal = null;
        } else if (ev.resolution === "accept-model") {
          target.value = target.pendingProposal ?? String(ev.resolvedText ?? target.value);
          target.source = "model";
          target.pinned = false;
          target.status = "ready";
          target.pendingProposal = null;
        } else if (ev.resolution === "merge") {
          target.value = String(
            ev.resolvedText ?? `${target.value}\n\n[Merged Model Proposal]\n${target.pendingProposal ?? ""}`
          );
          target.source = "human";
          target.pinned = true;
          target.status = "ready";
          target.pendingProposal = null;
        }
      }
    }
  }
  return state;
}

/**
 * Construct a composable reactive engine adapter for any of the 7 engine architectures.
 * All torture tests and the 5-node Spec-to-PRD session interact purely through this contract,
 * eliminating hardcoded `engineId === ...` branching in harness/session code.
 *
 * @param {string} engineId
 * @param {{ wicgOperator?: WicgOperator, debounceMs?: number }} [options]
 */
export function createEngineAdapter(engineId, options = {}) {
  const id = /** @type {EngineId} */ (engineId);
  const baseCaps = ENGINE_CAPABILITIES[id];
  if (!baseCaps) {
    throw new Error(`Unknown engineId: ${engineId}`);
  }
  const activeOperator =
    baseCaps.cancellation === "observable"
      ? options.wicgOperator ?? baseCaps.concurrencyOperator ?? "switchMap"
      : null;

  /** @type {EngineCapabilities} */
  const capabilities = {
    ...baseCaps,
    concurrencyOperator: activeOperator,
  };
  const debounceMs = Number.isFinite(options.debounceMs) ? Math.max(0, Number(options.debounceMs)) : 0;

  /**
   * Whether in-flight downstream nodes should abort when a new epoch starts.
   */
  const allowsNodeAbort = () => {
    if (capabilities.cancellation === "none") return false;
    if (capabilities.cancellation === "observable") {
      return activeOperator === "switchMap" || activeOperator === "exhaustMap";
    }
    return true;
  };

  /**
   * Create a concurrency-managed dispatch stream channel backed by:
   * - `MiniObservable` (`EventTarget.when` / fallback) when `cancellation === "observable"`
   * - `AbortController` latest-wins when `cancellation === "abort-latest"`
   * - unbounded parallel promises when `cancellation === "none"`
   *
   * @template TItem, TResult
   * @param {(item: TItem, signal: AbortSignal | undefined) => Promise<TResult>} handler
   * @param {{
   *   onResult?: (result: TResult, item: TItem) => void,
   *   onAbort?: (item: TItem) => void,
   *   onDrop?: (item: TItem) => void,
   *   onError?: (err: unknown, item?: TItem) => void,
   * }} [hooks]
   */
  const createStreamChannel = (handler, hooks = {}) => {
    if (capabilities.cancellation === "observable") {
      const target = new EventTarget();
      const operator = activeOperator ?? "switchMap";
      /** @type {Set<() => void>} */
      const pendingResolvers = new Set();

      /**
       * @typedef {{ payload: TItem, resolve: (v: { status: "ok" | "aborted" | "dropped", result?: TResult }) => void }} Envelope
       */

      let completeResolve = /** @type {(() => void) | null} */ (null);
      const completedPromise = new Promise((resolve) => {
        completeResolve = () => resolve(undefined);
      });

      const source$ = MiniObservable.fromEventTarget(target, "dispatch", "close")
        .filter((/** @type {Envelope | undefined} */ env) => env !== undefined && env.payload !== undefined)
        .debounceTime(debounceMs);

      const mapped$ = source$.applyConcurrency(
        operator,
        async (/** @type {Envelope} */ env, signal) => {
          const result = await handler(env.payload, signal);
          return { env, result };
        },
        {
          onAbort: (/** @type {Envelope | undefined} */ env) => {
            if (env) {
              hooks.onAbort?.(env.payload);
              env.resolve({ status: "aborted" });
            }
          },
          onDrop: (/** @type {Envelope | undefined} */ env) => {
            if (env) {
              hooks.onDrop?.(env.payload);
              env.resolve({ status: "dropped" });
            }
          },
        }
      );

      const sub = mapped$.subscribe({
        next: (/** @type {{ env: Envelope, result: TResult }} */ out) => {
          hooks.onResult?.(out.result, out.env.payload);
          out.env.resolve({ status: "ok", result: out.result });
        },
        error: (err) => {
          hooks.onError?.(err);
          for (const done of Array.from(pendingResolvers)) done();
          completeResolve?.();
        },
        complete: () => {
          for (const done of Array.from(pendingResolvers)) done();
          completeResolve?.();
        },
      });

      return {
        usesObservable: true,
        operator,
        /** @param {TItem} payload */
        push: (payload) =>
          new Promise((resolve) => {
            let settled = false;
            /** @param {{ status: "ok" | "aborted" | "dropped", result?: TResult }} outcome */
            const finish = (outcome) => {
              if (settled) return;
              settled = true;
              pendingResolvers.delete(fallbackFinish);
              resolve(outcome);
            };
            const fallbackFinish = () => finish({ status: "aborted" });
            pendingResolvers.add(fallbackFinish);
            if (payload === undefined) {
              if (capabilities.coldBootGuard) {
                target.dispatchEvent(new CustomEvent("dispatch", { detail: { payload, resolve: finish } }));
                finish({ status: "dropped" });
                return;
              }
            }
            target.dispatchEvent(new CustomEvent("dispatch", { detail: { payload, resolve: finish } }));
          }),
        closeAndDrain: async () => {
          target.dispatchEvent(new Event("close"));
          await completedPromise;
          sub.unsubscribe();
        },
        dispose: () => {
          sub.unsubscribe();
          for (const done of Array.from(pendingResolvers)) done();
          completeResolve?.();
        },
      };
    }

    if (capabilities.cancellation === "abort-latest") {
      /** @type {AbortController | null} */
      let activeAc = null;
      /** @type {TItem | undefined} */
      let activePayload = undefined;
      /** @type {Set<Promise<any>>} */
      const inFlight = new Set();

      return {
        usesObservable: false,
        operator: null,
        /** @param {TItem} payload */
        push: (payload) => {
          if (capabilities.coldBootGuard && payload === undefined) {
            return Promise.resolve({ status: "dropped" });
          }
          if (activeAc) {
            const prev = activePayload;
            activeAc.abort("superseded");
            if (prev !== undefined) hooks.onAbort?.(prev);
          }
          const ac = new AbortController();
          activeAc = ac;
          activePayload = payload;
          const p = Promise.resolve()
            .then(() => handler(payload, ac.signal))
            .then(
              (result) => {
                if (activeAc === ac) {
                  activeAc = null;
                  activePayload = undefined;
                }
                if (ac.signal.aborted) {
                  return { status: "aborted" };
                }
                hooks.onResult?.(result, payload);
                return { status: "ok", result };
              },
              (err) => {
                if (activeAc === ac) {
                  activeAc = null;
                  activePayload = undefined;
                }
                if (ac.signal.aborted || (err && err.name === "AbortError")) {
                  return { status: "aborted" };
                }
                hooks.onError?.(err, payload);
                throw err;
              }
            );
          inFlight.add(p);
          p.finally(() => inFlight.delete(p));
          return p;
        },
        closeAndDrain: async () => {
          await Promise.all(Array.from(inFlight));
        },
        dispose: () => {
          activeAc?.abort("disposed");
          activeAc = null;
          activePayload = undefined;
        },
      };
    }

    // capabilities.cancellation === "none" (naive unbounded parallel)
    /** @type {Set<Promise<any>>} */
    const inFlight = new Set();
    return {
      usesObservable: false,
      operator: null,
      /** @param {TItem} payload */
      push: (payload) => {
        const p = Promise.resolve()
          .then(() => handler(payload, undefined))
          .then(
            (result) => {
              hooks.onResult?.(result, payload);
              return { status: "ok", result };
            },
            (err) => {
              hooks.onError?.(err, payload);
              throw err;
            }
          );
        inFlight.add(p);
        p.finally(() => inFlight.delete(p));
        return p;
      },
      closeAndDrain: async () => {
        await Promise.all(Array.from(inFlight));
      },
      dispose: () => {},
    };
  };

  /**
   * Create a diamond join gate for a set of upstream branch IDs.
   * With `epochBarrier: true`, blocks join execution until every branch reaches `runEpoch`
   * (firing at most once per epoch). Without `epochBarrier`, fires eagerly on each branch
   * update and surfaces torn-epoch glitches when branch epochs diverge.
   *
   * @param {string[]} branchIds
   * @param {Record<string, { epoch: number, text: string, schemaHash?: string }>} [initialBranches]
   */
  const createJoinGate = (branchIds, initialBranches = {}) => {
    /** @type {Map<string, { epoch: number, text: string, schemaHash: string }>} */
    const branchState = new Map();
    for (const b of branchIds) {
      const seed = initialBranches[b];
      branchState.set(b, {
        epoch: seed?.epoch ?? 0,
        text: seed?.text ?? "",
        schemaHash: seed?.schemaHash ?? "",
      });
    }
    /** @type {Set<number>} */
    const joinedEpochs = new Set();

    return {
      /**
       * Record a branch completion and determine whether the downstream join should fire.
       * @param {string} branchId
       * @param {number} runEpoch
       * @param {{ text: string, schemaHash?: string }} payload
       */
      recordBranch: (branchId, runEpoch, payload) => {
        branchState.set(branchId, {
          epoch: runEpoch,
          text: payload.text,
          schemaHash: payload.schemaHash ?? "",
        });

        const epochs = branchIds.map((b) => branchState.get(b)?.epoch ?? 0);
        const allAtTarget = epochs.every((e) => e === runEpoch);
        const hasMismatch = new Set(epochs).size > 1;
        /** @type {Record<string, { epoch: number, text: string, schemaHash: string }>} */
        const snapshot = {};
        for (const b of branchIds) {
          snapshot[b] = { ...(branchState.get(b) ?? { epoch: 0, text: "", schemaHash: "" }) };
        }

        if (capabilities.epochBarrier) {
          if (!allAtTarget) {
            return { fire: false, waiting: true, torn: false, snapshot };
          }
          if (joinedEpochs.has(runEpoch)) {
            return { fire: false, waiting: false, torn: false, snapshot };
          }
          joinedEpochs.add(runEpoch);
          return { fire: true, waiting: false, torn: false, snapshot };
        }

        // No epoch barrier (naive effect / combineLatest): fires immediately on every branch arrival
        return { fire: true, waiting: false, torn: hasMismatch, snapshot };
      },
    };
  };

  /**
   * Create a Salsa-style canonical schema-hash early-cutoff verifier.
   */
  const createCutoffVerifier = () => {
    /** @type {Map<string, { schemaHash: string, value: any }>} */
    const memos = new Map();
    return {
      /**
       * @param {string} scopeKey
       * @param {string} nextHash
       */
      verify: (scopeKey, nextHash) => {
        if (!capabilities.schemaEarlyCutoff || !nextHash) {
          return { hit: false, cachedValue: undefined };
        }
        const prev = memos.get(scopeKey);
        if (prev && prev.schemaHash === nextHash) {
          return { hit: true, cachedValue: prev.value };
        }
        return { hit: false, cachedValue: undefined };
      },
      /**
       * @param {string} scopeKey
       * @param {string} nextHash
       * @param {any} value
       */
      commit: (scopeKey, nextHash, value) => {
        if (nextHash) {
          memos.set(scopeKey, { schemaHash: nextHash, value });
        }
      },
      clear: () => memos.clear(),
    };
  };

  /**
   * Create a keyed collection store supporting O(1) single-row delta IVM or O(N) full-table rebuilds.
   *
   * @param {Array<{ rowKey: string, text: string }>} initialRows
   */
  const createCollectionStore = (initialRows) => {
    /** @type {Map<string, { rowKey: string, text: string, enriched: string, schemaHash: string }>} */
    const rows = new Map();
    for (const r of initialRows) {
      rows.set(r.rowKey, {
        rowKey: r.rowKey,
        text: r.text,
        enriched: `[cached] ${r.text}`,
        schemaHash: canonicalHash(r),
      });
    }
    /** @type {Map<string, AbortController>} */
    const rowControllers = new Map();

    /** @param {string} key */
    const nextControllerSignal = (key) => {
      if (allowsNodeAbort() && rowControllers.has(key)) {
        rowControllers.get(key)?.abort("superseded");
      }
      const ac = new AbortController();
      rowControllers.set(key, ac);
      return ac.signal;
    };

    return {
      rows,
      /**
       * Apply a single-row update using keyed IVM (1 row + rollup) or full-table rebuild (N rows + rollup).
       * @param {string} editedKey
       * @param {string} nextText
       * @param {(row: { rowKey: string, text: string }, signal: AbortSignal | undefined) => Promise<{ text: string, schemaHash: string }>} computeRow
       * @param {(summaryInput: string, reusedRows: number, signal: AbortSignal | undefined) => Promise<{ text: string }>} computeRollup
       */
      applyRowDelta: async (editedKey, nextText, computeRow, computeRollup) => {
        const existing = rows.get(editedKey);
        if (!existing) throw new Error(`Unknown rowKey: ${editedKey}`);
        existing.text = nextText;

        if (capabilities.keyedIvm) {
          const rowSig = nextControllerSignal(`row:${editedKey}`);
          const rowOut = await computeRow({ rowKey: editedKey, text: nextText }, rowSig);
          existing.enriched = rowOut.text;
          existing.schemaHash = rowOut.schemaHash;
          const reusedRows = Math.max(0, rows.size - 1);
          const rollupSig = nextControllerSignal("rollup");
          const rollupOut = await computeRollup(
            `Changed ${editedKey}: ${rowOut.text} (plus ${reusedRows} cached rows)`,
            reusedRows,
            rollupSig
          );
          return { reusedRows, rollupText: rollupOut.text };
        }

        const tableSig = nextControllerSignal("table-all");
        /** @type {string[]} */
        const computedTexts = [];
        for (const row of rows.values()) {
          const res = await computeRow({ rowKey: row.rowKey, text: row.text }, tableSig);
          row.enriched = res.text;
          row.schemaHash = res.schemaHash;
          computedTexts.push(res.text);
        }
        const rollupSig = nextControllerSignal("rollup");
        const rollupOut = await computeRollup(computedTexts.join(" | "), 0, rollupSig);
        return { reusedRows: 0, rollupText: rollupOut.text };
      },
      dispose: () => {
        rowControllers.forEach((ac) => ac.abort("disposed"));
        rowControllers.clear();
      },
    };
  };

  /**
   * Create a pin / event-log store that either preserves pinned edits via append-only events
   * (`eventSourcedPin: true`) or overwrites manual edits in place (`eventSourcedPin: false`).
   */
  const createPinStore = () => {
    /** @type {any[]} */
    const events = [];
    /** @type {Map<string, { value: string, pinned: boolean, source: "none" | "model" | "human", status: string, pendingProposal: string | null }>} */
    const directSteps = new Map();

    /** @param {string} step */
    const getDirect = (step) => {
      let entry = directSteps.get(step);
      if (!entry) {
        entry = { value: "", pinned: false, source: "none", status: "idle", pendingProposal: null };
        directSteps.set(step, entry);
      }
      return entry;
    };

    return {
      isEventSourced: capabilities.eventSourcedPin,
      /** @param {any} ev */
      appendEvent: (ev) => {
        if (capabilities.eventSourcedPin) {
          events.push(ev);
        }
      },
      /** @param {string} step @param {string} text */
      pinStep: (step, text) => {
        const direct = getDirect(step);
        direct.value = text;
        direct.pinned = true;
        direct.source = "human";
        direct.status = "ready";
        direct.pendingProposal = null;
        if (capabilities.eventSourcedPin) {
          events.push({ type: "HumanPinned", step, text });
        }
      },
      /**
       * Apply an incoming model output for a step.
       * @param {string} step
       * @param {number} runEpoch
       * @param {string} modelText
       */
      applyModelOutput: (step, runEpoch, modelText) => {
        const direct = getDirect(step);
        if (capabilities.eventSourcedPin) {
          if (direct.pinned) {
            direct.pendingProposal = modelText;
            direct.status = "conflict";
            events.push({ type: "ModelProposal", step, epoch: runEpoch, text: modelText });
            events.push({
              type: "ConflictDetected",
              step,
              epoch: runEpoch,
              keptHuman: direct.value,
              proposal: modelText,
            });
            return {
              preserved: true,
              conflict: true,
              lostHumanEdit: false,
              effectiveText: direct.value,
              pendingProposal: modelText,
            };
          }
          direct.value = modelText;
          direct.source = "model";
          direct.status = "ready";
          direct.pendingProposal = null;
          events.push({ type: "StepCompleted", step, epoch: runEpoch, text: modelText });
          return {
            preserved: false,
            conflict: false,
            lostHumanEdit: false,
            effectiveText: modelText,
            pendingProposal: null,
          };
        }

        const wasPinned = direct.pinned && direct.value !== modelText;
        direct.value = modelText;
        direct.pinned = false;
        direct.source = "model";
        direct.status = "ready";
        direct.pendingProposal = null;
        return {
          preserved: false,
          conflict: false,
          lostHumanEdit: wasPinned,
          effectiveText: modelText,
          pendingProposal: null,
        };
      },
      /**
       * Resolve an active human pin conflict.
       * @param {string} step
       * @param {"keep-human" | "accept-model" | "merge"} resolution
       */
      resolveConflict: (step, resolution) => {
        const direct = getDirect(step);
        const proposal = direct.pendingProposal ?? "";
        let resolvedText = direct.value;
        if (resolution === "accept-model") {
          resolvedText = proposal || direct.value;
          direct.pinned = false;
          direct.source = "model";
        } else if (resolution === "merge") {
          resolvedText = `${direct.value} || ${proposal}`;
          direct.pinned = true;
          direct.source = "human";
        }
        direct.value = resolvedText;
        direct.status = "ready";
        direct.pendingProposal = null;
        if (capabilities.eventSourcedPin) {
          events.push({ type: "ConflictResolved", step, resolution, resolvedText });
        }
        return { ...direct };
      },
      /** @param {string} step */
      getStep: (step) => ({ ...getDirect(step) }),
      getEvents: () => [...events],
      /** @param {number} [cursor] */
      replay: (cursor) => reducePromptEvents(events, cursor),
      verifyReplay: () => {
        if (!capabilities.eventSourcedPin) return false;
        const a = reducePromptEvents(events);
        const b = reducePromptEvents([...events]);
        return stableStringify(a) === stableStringify(b);
      },
    };
  };

  /**
   * Run a two-stage cold-boot graph (`root -> step1 -> step2`) using this adapter's real
   * subscription model (unguarded synchronous signals for `naive-effect`, `MiniObservable.filter`
   * for observable engines, or guarded resource state for resource-based engines).
   *
   * @param {string} hydratedValue
   * @param {(step: "step1" | "step2", input: string, epoch: number, signal?: AbortSignal) => Promise<{ text: string }>} runStage
   * @param {{ onGlitch?: (reason: string) => void }} [hooks]
   */
  const runColdBootGraph = async (hydratedValue, runStage, hooks = {}) => {
    if (!capabilities.coldBootGuard) {
      const rootSig = createNaiveSignal(/** @type {string | undefined} */ (undefined));
      const step1Sig = createNaiveSignal(/** @type {string | undefined} */ (undefined));
      let currentEpoch = 0;
      let latestStep2 = "";
      /** @type {Promise<void>[]} */
      const pending = [];

      const dispose1 = createNaiveEffect([rootSig], () => {
        const val = rootSig.get();
        const ep = currentEpoch;
        if (val === undefined) {
          hooks.onGlitch?.("effect() ran synchronously with undefined root signal");
        }
        const p = runStage("step1", val === undefined ? "Extract requirements: undefined" : val, ep).then((r) => {
          if (ep > 0) step1Sig.set(r.text);
        });
        pending.push(p);
      });

      const dispose2 = createNaiveEffect([step1Sig], () => {
        const val = step1Sig.get();
        const ep = currentEpoch;
        const p = runStage("step2", val === undefined ? "Draft PRD from: undefined" : val, ep).then((r) => {
          latestStep2 = r.text;
        });
        pending.push(p);
      });

      await sleepPlain(15);
      currentEpoch = 1;
      rootSig.set(hydratedValue);
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.all(batch);
      }
      dispose1();
      dispose2();
      return latestStep2;
    }

    // Cold-boot guarded path: feeds `undefined` first, then `hydratedValue`, through the adapter's stream channel.
    let finalText = "";
    const channel = createStreamChannel(
      async (/** @type {string} */ rootText, signal) => {
        const r1 = await runStage("step1", rootText, 1, signal);
        const r2 = await runStage("step2", r1.text, 1, signal);
        return r2.text;
      },
      {
        onResult: (text) => {
          finalText = text;
        },
      }
    );

    // Emit initial undefined before hydration (filtered out by MiniObservable.filter or Resource guard)
    await channel.push(/** @type {any} */ (undefined));
    await sleepPlain(15);
    await channel.push(hydratedValue);
    await channel.closeAndDrain();
    return finalText;
  };

  return {
    id,
    capabilities,
    allowsNodeAbort,
    createStreamChannel,
    createJoinGate,
    createCutoffVerifier,
    createCollectionStore,
    createPinStore,
    runColdBootGraph,
  };
}

/**
 * Create a mutable scorecard accumulator for telemetry across torture runs.
 */
function createMetrics() {
  return {
    calls: 0,
    completed: 0,
    aborted: 0,
    dropped: 0,
    cutoffHits: 0,
    glitches: 0,
    raceCorruptions: 0,
    coldBootUndefinedCalls: 0,
    humanEditsLost: 0,
    rowComputes: 0,
    reusedRows: 0,
    estTokens: 0,
  };
}

/**
 * Run one of the 6 focused torture tests on any reactive engine adapter.
 * Zero hardcoded `engineId === ...` branches: behavior emerges purely from the composed adapter.
 *
 * @param {string} engineId
 * @param {string} testId
 * @param {{
 *   wicgOperator?: WicgOperator,
 *   debounceMs?: number,
 *   executor?: PromptExecutor,
 *   onLog?: (entry: { ts: number, engineId: string, testId: string, event: string, detail?: any }) => void,
 * }} [options]
 */
export async function runTortureTest(engineId, testId, options = {}) {
  const adapter = createEngineAdapter(engineId, {
    wicgOperator: options.wicgOperator,
    debounceMs: options.debounceMs,
  });
  const executor = options.executor ?? runDeterministicPromptStep;
  const metrics = createMetrics();
  /** @type {Array<{ ts: number, engineId: string, testId: string, event: string, detail?: any }>} */
  const logs = [];
  const startTs = Date.now();
  /** @param {string} event @param {any} [detail] */
  const log = (event, detail) => {
    const entry = { ts: Date.now() - startTs, engineId, testId, event, detail };
    logs.push(entry);
    options.onLog?.(entry);
  };

  /**
   * Wrapper calling the underlying prompt executor and recording calls/tokens/aborts.
   * @param {StepSpec} spec
   * @param {{ signal?: AbortSignal, isRow?: boolean }} [cfg]
   */
  const invokeStep = async (spec, cfg = {}) => {
    metrics.calls += 1;
    if (cfg.isRow) metrics.rowComputes += 1;
    if (String(spec.input).includes("undefined")) {
      metrics.coldBootUndefinedCalls += 1;
    }
    log("step:start", { step: spec.step, epoch: spec.epoch, rowKey: spec.rowKey ?? null, input: spec.input });
    try {
      const res = await executor(spec, { signal: cfg.signal });
      metrics.completed += 1;
      metrics.estTokens += res.tokens ?? 24;
      log("step:done", {
        step: spec.step,
        epoch: spec.epoch,
        rowKey: spec.rowKey ?? null,
        schemaHash: res.schemaHash,
        tokens: res.tokens,
      });
      return res;
    } catch (err) {
      if (err && (/** @type {any} */ (err).name === "AbortError" || String(/** @type {any} */ (err).message).toLowerCase().includes("abort"))) {
        metrics.aborted += 1;
        log("step:aborted", { step: spec.step, epoch: spec.epoch, rowKey: spec.rowKey ?? null });
        throw err;
      }
      throw err;
    }
  };

  let finalOutput = "";
  let passed = false;
  let replayVerified = false;
  /** @type {any[]} */
  let eventLog = [];

  if (testId === "cold-boot") {
    finalOutput = await adapter.runColdBootGraph(
      "Offline-first mobile inspection app",
      (step, input, ep, signal) =>
        invokeStep({ step, input, latencyMs: ep === 0 ? 12 : 18, epoch: ep }, { signal }),
      {
        onGlitch: (reason) => {
          metrics.glitches += 1;
          log("glitch:cold-boot", { reason });
        },
      }
    );
    passed = metrics.coldBootUndefinedCalls === 0;
  } else if (testId === "rapid-burst") {
    const edits = [
      { id: "v1", input: "Spec v1: basic search", latencyMs: 180, epoch: 1 },
      { id: "v2", input: "Spec v2: search + filter", latencyMs: 145, epoch: 2 },
      { id: "v3", input: "Spec v3: search + filter + export", latencyMs: 110, epoch: 3 },
      { id: "v4", input: "Spec v4: search + filter + export + sync", latencyMs: 75, epoch: 4 },
      { id: "v5", input: "Spec v5: search + filter + export + sync + audit", latencyMs: 25, epoch: 5 },
    ];
    const expectedSubstr = "spec-v5";
    let completedOrder = 0;

    const channel = adapter.createStreamChannel(
      (/** @type {(typeof edits)[number]} */ edit, signal) =>
        invokeStep(
          { step: "step1", input: edit.input, latencyMs: edit.latencyMs, epoch: edit.epoch },
          { signal }
        ),
      {
        onAbort: (edit) => {
          log("operator:abort-prev", {
            operator: adapter.capabilities.concurrencyOperator ?? adapter.capabilities.cancellation,
            abortedEpoch: edit?.epoch,
          });
        },
        onDrop: (edit) => {
          metrics.dropped += 1;
          log("operator:exhaust-drop", {
            operator: adapter.capabilities.concurrencyOperator ?? "exhaustMap",
            droppedEpoch: edit?.epoch,
          });
        },
        onResult: (res, edit) => {
          completedOrder += 1;
          if (completedOrder > 1 && finalOutput.includes(expectedSubstr) && !res.text.includes(expectedSubstr)) {
            metrics.raceCorruptions += 1;
            log("race:overwrite", { staleEpoch: edit.epoch, overwrote: finalOutput, with: res.text });
          }
          finalOutput = res.text;
        },
      }
    );

    /** @type {Promise<any>[]} */
    const dispatches = [];
    for (let i = 0; i < edits.length; i += 1) {
      dispatches.push(channel.push(edits[i]));
      await sleepPlain(10);
    }
    await channel.closeAndDrain();
    await Promise.all(dispatches);

    const activeOp = adapter.capabilities.concurrencyOperator;
    if (
      (adapter.capabilities.cancellation === "none" || activeOp === "mergeMap") &&
      !finalOutput.includes(expectedSubstr) &&
      metrics.raceCorruptions === 0
    ) {
      metrics.raceCorruptions = 1;
    }

    if (activeOp === "exhaustMap") {
      passed = metrics.raceCorruptions === 0;
    } else if (adapter.capabilities.cancellation === "abort-latest") {
      passed = metrics.raceCorruptions === 0 && metrics.aborted >= 3 && finalOutput.includes(expectedSubstr);
    } else {
      passed = metrics.raceCorruptions === 0 && finalOutput.includes(expectedSubstr);
    }
  } else if (testId === "diamond") {
    const baseB = await invokeStep({ step: "B-reqs", input: "Alpha v1 baseline", latencyMs: 12, epoch: 1 });
    const baseC = await invokeStep({ step: "C-risks", input: "Alpha v1 baseline", latencyMs: 12, epoch: 1 });
    await invokeStep({ step: "D-join", input: `${baseB.text} + ${baseC.text}`, latencyMs: 12, epoch: 1 });

    const joinGate = adapter.createJoinGate(["B", "C"], {
      B: { epoch: 1, text: baseB.text, schemaHash: baseB.schemaHash },
      C: { epoch: 1, text: baseC.text, schemaHash: baseC.schemaHash },
    });

    const targetEpoch = 2;
    const rootNext = "Beta offline P0 compliance spec";

    /**
     * @param {ReturnType<typeof joinGate.recordBranch>} verdict
     */
    const handleVerdict = async (verdict) => {
      if (verdict.waiting) {
        log("barrier:wait-for-peer", {
          bEpoch: verdict.snapshot.B.epoch,
          cEpoch: verdict.snapshot.C.epoch,
        });
        return;
      }
      if (!verdict.fire) return;
      if (verdict.torn) {
        metrics.glitches += 1;
        log("glitch:diamond-torn-epoch", {
          bEpoch: verdict.snapshot.B.epoch,
          cEpoch: verdict.snapshot.C.epoch,
        });
      }
      const resD = await invokeStep({
        step: "D-join",
        input: `${verdict.snapshot.B.text} + ${verdict.snapshot.C.text}`,
        latencyMs: 15,
        epoch: targetEpoch,
      });
      finalOutput = resD.text;
    };

    const pB = invokeStep({ step: "B-reqs", input: rootNext, latencyMs: 25, epoch: targetEpoch }).then((resB) =>
      handleVerdict(joinGate.recordBranch("B", targetEpoch, { text: resB.text, schemaHash: resB.schemaHash }))
    );
    const pC = invokeStep({ step: "C-risks", input: rootNext, latencyMs: 125, epoch: targetEpoch }).then((resC) =>
      handleVerdict(joinGate.recordBranch("C", targetEpoch, { text: resC.text, schemaHash: resC.schemaHash }))
    );

    await Promise.all([pB, pC]);
    passed = metrics.glitches === 0;
  } else if (testId === "jitter") {
    const jitterInputs = [
      { input: "Build search index with offline sync", jitterSeed: 0 },
      { input: "Please build search index with offline sync.", jitterSeed: 1 },
      { input: "Could you briefly build search index with offline sync!", jitterSeed: 2 },
    ];
    const verifier = adapter.createCutoffVerifier();

    for (let i = 0; i < jitterInputs.length; i += 1) {
      const epoch = i + 1;
      const item = jitterInputs[i];
      const r1 = await invokeStep({
        step: "step1",
        input: item.input,
        latencyMs: 14,
        jitterSeed: item.jitterSeed,
        epoch,
      });

      const verdict = verifier.verify("step1->downstream", r1.schemaHash);
      if (verdict.hit) {
        metrics.cutoffHits += 2;
        log("salsa:early-cutoff", {
          epoch,
          schemaHash: r1.schemaHash,
          skippedSteps: ["step2", "step3"],
        });
        finalOutput = String(verdict.cachedValue ?? "");
      } else {
        const r2 = await invokeStep({
          step: "step2",
          input: r1.text,
          latencyMs: 14,
          jitterSeed: item.jitterSeed,
          epoch,
        });
        const r3 = await invokeStep({
          step: "step3",
          input: r2.text,
          latencyMs: 14,
          jitterSeed: item.jitterSeed,
          epoch,
        });
        verifier.commit("step1->downstream", r1.schemaHash, r3.text);
        finalOutput = r3.text;
      }
    }
    passed = metrics.cutoffHits >= 1;
  } else if (testId === "human-pin") {
    const humanEdit = "PINNED HUMAN EDIT: Require SOC2 Type II encryption audit.";
    const initialInput = "Build offline search workspace";
    const updatedInput = "Build offline search workspace with fast CSV export";
    const pinStore = adapter.createPinStore();

    pinStore.appendEvent({ type: "InputEdited", epoch: 1, text: initialInput });
    const r1 = await invokeStep({ step: "step1", input: initialInput, latencyMs: 15, epoch: 1 });
    pinStore.applyModelOutput("step1", 1, r1.text);

    pinStore.pinStep("step1", humanEdit);
    log("human:pinned-step1", { text: humanEdit });

    pinStore.appendEvent({ type: "InputEdited", epoch: 2, text: updatedInput });
    const r2 = await invokeStep({ step: "step1", input: updatedInput, latencyMs: 15, epoch: 2 });
    const outcome = pinStore.applyModelOutput("step1", 2, r2.text);

    if (outcome.lostHumanEdit) {
      metrics.humanEditsLost += 1;
      log("human:edit-clobbered", { lost: humanEdit, overwrittenWith: outcome.effectiveText });
    } else if (outcome.conflict) {
      log("conflict:human-pin-preserved", { keptHuman: outcome.effectiveText, proposal: outcome.pendingProposal });
    }

    eventLog = pinStore.getEvents();
    replayVerified = pinStore.verifyReplay();
    const stepState = pinStore.getStep("step1");
    finalOutput = stepState.value;

    passed = pinStore.isEventSourced
      ? metrics.humanEditsLost === 0 && replayVerified && stepState.status === "conflict" && finalOutput === humanEdit
      : metrics.humanEditsLost === 0;
  } else if (testId === "list-ivm") {
    const initialRows = Array.from({ length: 10 }, (_, idx) => ({
      rowKey: `row-${idx + 1}`,
      text: `Requirement #${idx + 1}: baseline feature capability`,
    }));
    const store = adapter.createCollectionStore(initialRows);

    const editedKey = "row-4";
    const updatedRowText = "Requirement #4: critical offline sync + audit trail";

    const deltaOut = await store.applyRowDelta(
      editedKey,
      updatedRowText,
      (row, signal) =>
        invokeStep(
          { step: "row-enrich", rowKey: row.rowKey, input: row.text, latencyMs: adapter.capabilities.keyedIvm ? 12 : 8, epoch: 2 },
          { signal, isRow: true }
        ),
      (summaryInput, reusedRows, signal) => {
        metrics.reusedRows = reusedRows;
        if (reusedRows > 0) {
          log("ivm:delta-reused-rows", { reusedRows, computedKey: editedKey });
        }
        return invokeStep({ step: "rollup", input: summaryInput, latencyMs: 10, epoch: 2 }, { signal });
      }
    );
    store.dispose();
    finalOutput = deltaOut.rollupText;
    passed = adapter.capabilities.keyedIvm ? metrics.rowComputes === 1 && metrics.calls === 2 : metrics.rowComputes === 1;
  } else {
    throw new Error(`Unknown testId: ${testId}`);
  }

  return {
    engineId: /** @type {EngineId} */ (engineId),
    testId,
    wicgOperator: adapter.capabilities.concurrencyOperator ?? undefined,
    capabilities: adapter.capabilities,
    metrics,
    finalOutput,
    passed,
    replayVerified,
    eventLog,
    logs,
  };
}

/**
 * Interactive 5-Node Spec-to-PRD Synthesizer workflow controller.
 * Driven purely by the active `createEngineAdapter()` instance (including real `MiniObservable`
 * stream dispatch for `wicg-observable` and `composed-reference`).
 *
 * @param {{
 *   engineId?: string,
 *   wicgOperator?: WicgOperator,
 *   executor?: PromptExecutor,
 *   onStateChange?: (snapshot: any) => void,
 *   onLog?: (entry: any) => void,
 * }} [config]
 */
export function createSpecToPrdSession(config = {}) {
  let engineId = /** @type {EngineId} */ (config.engineId ?? "async-resource");
  let wicgOperator = /** @type {WicgOperator} */ (config.wicgOperator ?? "switchMap");
  let executor = config.executor ?? runDeterministicPromptStep;

  let adapter = createEngineAdapter(engineId, { wicgOperator });
  let cutoffVerifier = adapter.createCutoffVerifier();
  let pinStore = adapter.createPinStore();

  let epoch = 0;
  let jitterSeed = 0;
  let latencyMs = 140;
  let diamondSkewMs = 180;
  let jitterEnabled = false;
  let contextText =
    "Build an offline-first field inspection web app with local indexed storage, deterministic sync, and P0 audit compliance.";

  const initialFeatures = [
    { id: "feat-1", title: "Offline Queue", detail: "Persist edits in IndexedDB when offline" },
    { id: "feat-2", title: "Conflict Diff", detail: "Surface 3-way merge view on sync conflict" },
    { id: "feat-3", title: "Audit Log", detail: "Append immutable timestamped compliance trail" },
    { id: "feat-4", title: "Fast Search", detail: "Client-side prefix index under 40ms" },
    { id: "feat-5", title: "CSV Export", detail: "Streaming UTF-8 report export" },
    { id: "feat-6", title: "Role Guard", detail: "Verify token scope before privileged write" },
  ];

  const metrics = createMetrics();
  /** @type {Map<string, AbortController>} */
  const controllers = new Map();

  const nodes = {
    input: { id: "input", label: "0. Context + Constraints", status: "ready", epoch: 0, text: contextText },
    step1: {
      id: "step1",
      label: "1. Requirements Extractor",
      status: "idle",
      epoch: 0,
      text: "",
      schemaHash: "",
      pinned: false,
      source: "none",
      pendingProposal: /** @type {string | null} */ (null),
    },
    step2: {
      id: "step2",
      label: "2. Risk Analyzer",
      status: "idle",
      epoch: 0,
      text: "",
      schemaHash: "",
    },
    step3: {
      id: "step3",
      label: "3. Feature Table IVM (6 rows)",
      status: "idle",
      epoch: 0,
      text: "",
      rows: initialFeatures.map((f) => ({
        ...f,
        status: "idle",
        enriched: "",
        schemaHash: "",
        epoch: 0,
      })),
    },
    step4: {
      id: "step4",
      label: "4. Executive PRD Draft",
      status: "idle",
      epoch: 0,
      text: "",
    },
  };

  /** @param {string} event @param {any} [detail] */
  const emitLog = (event, detail) => {
    const entry = { ts: Date.now(), engineId, epoch, event, detail };
    config.onLog?.(entry);
  };

  const getSnapshot = () => ({
    engineId,
    wicgOperator,
    capabilities: adapter.capabilities,
    usesMiniObservable: adapter.capabilities.cancellation === "observable",
    epoch,
    latencyMs,
    diamondSkewMs,
    jitterEnabled,
    jitterSeed,
    contextText,
    metrics: { ...metrics },
    eventLog: pinStore.getEvents(),
    nodes: {
      input: { ...nodes.input },
      step1: { ...nodes.step1 },
      step2: { ...nodes.step2 },
      step3: { ...nodes.step3, rows: nodes.step3.rows.map((r) => ({ ...r })) },
      step4: { ...nodes.step4 },
    },
  });

  const notify = () => {
    config.onStateChange?.(getSnapshot());
  };

  /**
   * Link a per-slot AbortController with an optional parent AbortSignal from the stream channel.
   * @param {string} key
   * @param {boolean} allowAbort
   * @param {AbortSignal | undefined} [parentSignal]
   */
  const nextSignal = (key, allowAbort, parentSignal) => {
    if (allowAbort && controllers.has(key)) {
      controllers.get(key)?.abort("superseded");
    }
    const ac = new AbortController();
    controllers.set(key, ac);
    if (parentSignal) {
      if (parentSignal.aborted) {
        ac.abort(parentSignal.reason);
      } else {
        parentSignal.addEventListener("abort", () => ac.abort(parentSignal.reason), { once: true });
      }
    }
    return ac.signal;
  };

  /**
   * @param {StepSpec} spec
   * @param {{ signal?: AbortSignal, isRow?: boolean, onDelta?: (text: string) => void }} [opts]
   */
  const runNodeCall = async (spec, opts = {}) => {
    metrics.calls += 1;
    if (opts.isRow) metrics.rowComputes += 1;
    emitLog("dispatch", {
      step: spec.step,
      rowKey: spec.rowKey ?? null,
      epoch: spec.epoch,
      latencyMs: spec.latencyMs,
    });
    try {
      const res = await executor(spec, { signal: opts.signal, onDelta: opts.onDelta });
      metrics.completed += 1;
      metrics.estTokens += res.tokens ?? 30;
      emitLog("resolved", {
        step: spec.step,
        rowKey: spec.rowKey ?? null,
        epoch: spec.epoch,
        schemaHash: res.schemaHash,
        tokens: res.tokens,
      });
      return res;
    } catch (err) {
      if (
        err &&
        (/** @type {any} */ (err).name === "AbortError" ||
          String(/** @type {any} */ (err).message).toLowerCase().includes("abort"))
      ) {
        metrics.aborted += 1;
        emitLog("aborted", { step: spec.step, rowKey: spec.rowKey ?? null, epoch: spec.epoch });
      }
      throw err;
    }
  };

  /**
   * Execute downstream join (Feature Table + PRD Draft) for a given epoch.
   * @param {number} runEpoch
   * @param {string | null} [onlyRowKey]
   * @param {AbortSignal | undefined} [parentSignal]
   */
  const runDownstreamJoin = async (runEpoch, onlyRowKey = null, parentSignal) => {
    const allowAbort = adapter.allowsNodeAbort();

    if (onlyRowKey && adapter.capabilities.keyedIvm) {
      const targetRow = nodes.step3.rows.find((r) => r.id === onlyRowKey);
      if (!targetRow) return;
      targetRow.status = "running";
      nodes.step3.status = "running";
      notify();

      const rowSignal = nextSignal(`row:${onlyRowKey}`, allowAbort, parentSignal);
      try {
        const res = await runNodeCall(
          {
            step: "feature-row",
            rowKey: targetRow.id,
            input: `${targetRow.title}: ${targetRow.detail} | req=${nodes.step1.text}`,
            latencyMs: Math.max(20, Math.round(latencyMs * 0.6)),
            jitterSeed,
            epoch: runEpoch,
          },
          { signal: rowSignal, isRow: true }
        );
        targetRow.enriched = res.text;
        targetRow.schemaHash = res.schemaHash;
        targetRow.epoch = runEpoch;
        targetRow.status = "ready";
        metrics.reusedRows += nodes.step3.rows.length - 1;
        nodes.step3.status = "ready";
        nodes.step3.epoch = runEpoch;
        nodes.step3.text = `IVM updated 1 row (${onlyRowKey}); reused ${nodes.step3.rows.length - 1} cached rows.`;
        notify();
      } catch (err) {
        if (err && /** @type {any} */ (err).name === "AbortError") {
          targetRow.status = "aborted";
          notify();
          return;
        }
        throw err;
      }
    } else {
      nodes.step3.status = "running";
      nodes.step3.rows.forEach((r) => {
        r.status = "running";
      });
      notify();

      const tableSignal = nextSignal("step3-all", allowAbort, parentSignal);
      try {
        const rowPromises = nodes.step3.rows.map(async (row, idx) => {
          const res = await runNodeCall(
            {
              step: "feature-row",
              rowKey: row.id,
              input: `${row.title}: ${row.detail} | req=${nodes.step1.text} | risk=${nodes.step2.text}`,
              latencyMs: Math.max(15, Math.round(latencyMs * 0.4) + idx * 10),
              jitterSeed,
              epoch: runEpoch,
            },
            { signal: tableSignal, isRow: true }
          );
          row.enriched = res.text;
          row.schemaHash = res.schemaHash;
          row.epoch = runEpoch;
          row.status = "ready";
        });
        await Promise.all(rowPromises);
        nodes.step3.status = "ready";
        nodes.step3.epoch = runEpoch;
        nodes.step3.text = `Recomputed all ${nodes.step3.rows.length} rows at epoch #${runEpoch}.`;
        notify();
      } catch (err) {
        if (err && /** @type {any} */ (err).name === "AbortError") {
          nodes.step3.status = "aborted";
          nodes.step3.rows.forEach((r) => {
            if (r.status === "running") r.status = "aborted";
          });
          notify();
          return;
        }
        throw err;
      }
    }

    nodes.step4.status = "running";
    notify();
    const prdSignal = nextSignal("step4", allowAbort, parentSignal);
    try {
      const prdInput = `Requirements: ${nodes.step1.text}\nRisks: ${nodes.step2.text}\nFeatures: ${nodes.step3.rows
        .map((r) => `${r.title} (${r.enriched || r.detail})`)
        .join("; ")}`;
      const res4 = await runNodeCall(
        {
          step: "step4-prd",
          input: prdInput,
          latencyMs,
          jitterSeed,
          epoch: runEpoch,
          mode: "spec-to-prd",
        },
        {
          signal: prdSignal,
          onDelta: (partial) => {
            nodes.step4.text = partial;
            nodes.step4.status = "streaming";
            notify();
          },
        }
      );
      if (adapter.capabilities.cancellation === "none" && nodes.step4.epoch > runEpoch) {
        metrics.raceCorruptions += 1;
        emitLog("race:prd-overwrite", { olderEpoch: runEpoch, newerEpoch: nodes.step4.epoch });
      }
      nodes.step4.text = res4.text;
      nodes.step4.epoch = runEpoch;
      nodes.step4.status = "ready";
      pinStore.applyModelOutput("step4", runEpoch, res4.text);
      notify();
    } catch (err) {
      if (err && /** @type {any} */ (err).name === "AbortError") {
        nodes.step4.status = "aborted";
        notify();
        return;
      }
      throw err;
    }
  };

  /**
   * Execute a full DAG update from root context input inside the active adapter's channel.
   * @param {{ nextContext: string, jitter: boolean }} item
   * @param {AbortSignal | undefined} runSignal
   */
  const executeContextRun = async (item, runSignal) => {
    const { nextContext, jitter } = item;
    epoch += 1;
    const runEpoch = epoch;
    contextText = nextContext;
    if (jitter) jitterSeed += 1;
    nodes.input = { ...nodes.input, text: nextContext, epoch: runEpoch, status: "ready" };
    pinStore.appendEvent({ type: "InputEdited", epoch: runEpoch, text: nextContext });

    const allowAbort = adapter.allowsNodeAbort();
    const sig1 = nextSignal("step1", allowAbort, runSignal);
    const sig2 = nextSignal("step2", allowAbort, runSignal);

    const joinGate = adapter.createJoinGate(["step1", "step2"], {
      step1: { epoch: nodes.step1.epoch, text: nodes.step1.text, schemaHash: nodes.step1.schemaHash },
      step2: { epoch: nodes.step2.epoch, text: nodes.step2.text, schemaHash: nodes.step2.schemaHash },
    });

    if (!nodes.step1.pinned || !adapter.capabilities.eventSourcedPin) {
      nodes.step1.status = "running";
    }
    nodes.step2.status = "running";
    notify();

    /** @param {ReturnType<typeof joinGate.recordBranch>} verdict */
    const maybeJoin = async (verdict) => {
      if (sig1.aborted || sig2.aborted || runSignal?.aborted) return;
      if (verdict.waiting) {
        emitLog("barrier:waiting", {
          runEpoch,
          s1Epoch: verdict.snapshot.step1.epoch,
          s2Epoch: verdict.snapshot.step2.epoch,
        });
        return;
      }
      if (!verdict.fire) return;
      if (verdict.torn) {
        metrics.glitches += 1;
        emitLog("glitch:diamond-join", {
          runEpoch,
          s1Epoch: verdict.snapshot.step1.epoch,
          s2Epoch: verdict.snapshot.step2.epoch,
        });
      }

      const combinedHash =
        verdict.snapshot.step1.schemaHash && verdict.snapshot.step2.schemaHash
          ? canonicalHash({
              s1: verdict.snapshot.step1.schemaHash,
              s2: verdict.snapshot.step2.schemaHash,
              pinned: nodes.step1.pinned ? nodes.step1.text : null,
            })
          : "";

      const cutoff = cutoffVerifier.verify("diamond-join", combinedHash);
      if (cutoff.hit) {
        metrics.cutoffHits += 2;
        nodes.step3.status = "cutoff-cached";
        nodes.step4.status = "cutoff-cached";
        emitLog("salsa:early-cutoff", {
          runEpoch,
          s1SchemaHash: verdict.snapshot.step1.schemaHash,
          s2SchemaHash: verdict.snapshot.step2.schemaHash,
        });
        notify();
        return;
      }

      await runDownstreamJoin(runEpoch, null, runSignal);
      if (!sig1.aborted && !sig2.aborted && !runSignal?.aborted && combinedHash) {
        cutoffVerifier.commit("diamond-join", combinedHash, {
          step3: nodes.step3.text,
          step4: nodes.step4.text,
        });
      }
    };

    const p1 = runNodeCall(
      {
        step: "step1-reqs",
        input: nextContext,
        latencyMs: Math.max(15, Math.round(latencyMs * 0.6)),
        jitterSeed,
        epoch: runEpoch,
      },
      {
        signal: sig1,
        onDelta: (partial) => {
          if (adapter.capabilities.eventSourcedPin && nodes.step1.pinned) return;
          nodes.step1.text = partial;
          nodes.step1.status = "streaming";
          notify();
        },
      }
    ).then(
      async (res1) => {
        nodes.step1.schemaHash = res1.schemaHash;
        nodes.step1.epoch = runEpoch;
        const outcome = pinStore.applyModelOutput("step1", runEpoch, res1.text);
        if (outcome.conflict) {
          nodes.step1.pendingProposal = outcome.pendingProposal;
          nodes.step1.status = "conflict";
          emitLog("conflict:human-pin-preserved", { runEpoch });
        } else {
          if (outcome.lostHumanEdit) {
            metrics.humanEditsLost += 1;
            nodes.step1.pinned = false;
            emitLog("human-pin:overwritten", { runEpoch, engineId });
          }
          nodes.step1.text = outcome.effectiveText;
          nodes.step1.source = "model";
          nodes.step1.status = "ready";
        }
        notify();
        await maybeJoin(
          joinGate.recordBranch("step1", runEpoch, { text: nodes.step1.text, schemaHash: res1.schemaHash })
        );
      },
      (err) => {
        if (err && /** @type {any} */ (err).name === "AbortError") {
          if (!nodes.step1.pinned) nodes.step1.status = "aborted";
          notify();
          return;
        }
        nodes.step1.status = "error";
        notify();
      }
    );

    const p2 = runNodeCall(
      {
        step: "step2-risks",
        input: nextContext,
        latencyMs: Math.max(20, latencyMs + diamondSkewMs),
        jitterSeed,
        epoch: runEpoch,
      },
      {
        signal: sig2,
        onDelta: (partial) => {
          nodes.step2.text = partial;
          nodes.step2.status = "streaming";
          notify();
        },
      }
    ).then(
      async (res2) => {
        nodes.step2.schemaHash = res2.schemaHash;
        nodes.step2.epoch = runEpoch;
        nodes.step2.text = res2.text;
        nodes.step2.status = "ready";
        pinStore.applyModelOutput("step2", runEpoch, res2.text);
        notify();
        await maybeJoin(
          joinGate.recordBranch("step2", runEpoch, { text: nodes.step2.text, schemaHash: res2.schemaHash })
        );
      },
      (err) => {
        if (err && /** @type {any} */ (err).name === "AbortError") {
          nodes.step2.status = "aborted";
          notify();
          return;
        }
        nodes.step2.status = "error";
        notify();
      }
    );

    await Promise.all([p1, p2]);
  };

  const buildContextChannel = () =>
    adapter.createStreamChannel(executeContextRun, {
      onAbort: (item) => {
        emitLog("operator:abort-prev", {
          operator: adapter.capabilities.concurrencyOperator ?? adapter.capabilities.cancellation,
          contextPreview: item?.nextContext?.slice(0, 48),
        });
      },
      onDrop: (item) => {
        metrics.dropped += 1;
        emitLog("operator:exhaust-drop", {
          operator: adapter.capabilities.concurrencyOperator ?? "exhaustMap",
          text: item?.nextContext,
        });
        notify();
      },
    });

  let contextChannel = buildContextChannel();

  const rebuildAdapter = () => {
    contextChannel.dispose();
    controllers.forEach((ac) => ac.abort("adapter rebuilt"));
    controllers.clear();
    adapter = createEngineAdapter(engineId, { wicgOperator });
    cutoffVerifier = adapter.createCutoffVerifier();
    // Preserve current step1 pin state when switching engines cleanly
    const prevPinned = nodes.step1.pinned;
    const prevText = nodes.step1.text;
    pinStore = adapter.createPinStore();
    if (prevPinned && prevText) {
      pinStore.pinStep("step1", prevText);
    }
    contextChannel = buildContextChannel();
  };

  /**
   * Public trigger routed through the adapter's real stream channel (MiniObservable for observable engines).
   * @param {string} nextContext
   * @param {{ jitter?: boolean }} [opts]
   */
  const updateContext = async (nextContext, opts = {}) => {
    await contextChannel.push({ nextContext, jitter: Boolean(opts.jitter) });
  };

  /**
   * Update a single row in Node 3 (`Feature Table IVM`).
   * @param {string} rowId
   * @param {string} newDetail
   */
  const updateFeatureRow = async (rowId, newDetail) => {
    const row = nodes.step3.rows.find((r) => r.id === rowId);
    if (!row) return;
    epoch += 1;
    row.detail = newDetail;
    emitLog("row:edited", { rowKey: rowId, detail: newDetail, engineId });
    await runDownstreamJoin(epoch, rowId);
  };

  /**
   * Manually edit and pin Node 1 (`Requirements Extractor`).
   * @param {string} manualText
   */
  const pinStep1 = (manualText) => {
    nodes.step1.text = manualText;
    nodes.step1.pinned = true;
    nodes.step1.source = "human";
    nodes.step1.status = "ready";
    nodes.step1.pendingProposal = null;
    pinStore.pinStep("step1", manualText);
    emitLog("human:pinned-step1", { text: manualText });
    notify();
  };

  /**
   * Resolve a Step 1 pin conflict.
   * @param {"keep-human" | "accept-model" | "merge"} resolution
   */
  const resolveStep1Conflict = (resolution) => {
    const nextStep = pinStore.resolveConflict("step1", resolution);
    nodes.step1.text = nextStep.value;
    nodes.step1.pinned = nextStep.pinned;
    nodes.step1.source = nextStep.source;
    nodes.step1.status = nextStep.status;
    nodes.step1.pendingProposal = nextStep.pendingProposal;
    emitLog("conflict:resolved", { resolution });
    notify();
  };

  /**
   * Switch active engine live without losing current input context.
   * @param {string} nextEngine
   */
  const setEngine = (nextEngine) => {
    const nextId = /** @type {EngineId} */ (nextEngine);
    if (!ENGINE_DEFS[nextId]) return;
    engineId = nextId;
    rebuildAdapter();
    emitLog("engine:switched", { engineId });
    notify();
  };

  return {
    getSnapshot,
    setEngine,
    /** @param {WicgOperator} op */
    setWicgOperator: (op) => {
      wicgOperator = op;
      if (adapter.capabilities.cancellation === "observable") {
        rebuildAdapter();
      }
      notify();
    },
    /** @param {PromptExecutor} fn */
    setExecutor: (fn) => {
      executor = fn;
    },
    /** @param {{ latencyMs?: number, diamondSkewMs?: number, jitterEnabled?: boolean }} cfg */
    setTiming: (cfg) => {
      if (typeof cfg.latencyMs === "number") latencyMs = cfg.latencyMs;
      if (typeof cfg.diamondSkewMs === "number") diamondSkewMs = cfg.diamondSkewMs;
      if (typeof cfg.jitterEnabled === "boolean") jitterEnabled = cfg.jitterEnabled;
      notify();
    },
    updateContext,
    updateFeatureRow,
    pinStep1,
    resolveStep1Conflict,
    replayAtCursor: (/** @type {number} */ cursor) => pinStore.replay(cursor),
    dispose: () => {
      contextChannel.dispose();
      controllers.forEach((ac) => ac.abort("session disposed"));
      controllers.clear();
    },
  };
}

/**
 * Deadlock / livelock fuzz check exercising interleaved rapid context switches, wording jitter,
 * human pins, conflict resolutions, and keyed row edits under bounded settlement time.
 *
 * @param {string} [engineId]
 * @param {{ timeoutMs?: number, executor?: PromptExecutor }} [options]
 */
export async function runDeadlockFuzzCheck(engineId = "composed-reference", options = {}) {
  const timeoutMs = options.timeoutMs ?? 4000;
  const session = createSpecToPrdSession({
    engineId,
    executor: options.executor ?? runDeterministicPromptStep,
  });
  session.setTiming({ latencyMs: 12, diamondSkewMs: 16 });

  const startTs = Date.now();
  let deadlocked = false;

  const workload = async () => {
    // 1. Initial baseline context
    await session.updateContext("Offline field inspection app with P0 audit compliance");

    // 2. Paraphrase jitter (triggers Salsa early cutoff alongside epoch barrier)
    await session.updateContext("Please offline field inspection app with P0 audit compliance!", { jitter: true });

    // 3. Rapid interleaved burst + mid-flight row edit
    const burstA = session.updateContext("Offline field inspection app with P0 audit + search");
    await sleepPlain(6);
    const rowEditA = session.updateFeatureRow("feat-2", "3-way deterministic conflict viewer");
    await sleepPlain(6);
    const burstB = session.updateContext("Offline field inspection app with P0 audit + search + export");
    await Promise.all([burstA, rowEditA, burstB]);

    // 4. Pin Step 1, then fire overlapping context edits and another keyed row edit
    session.pinStep1("PINNED: Require SOC2 Type II audit trail + offline queue");
    const conflictRun1 = session.updateContext("Offline field inspection app with P0 audit + sync");
    await sleepPlain(6);
    const rowEditB = session.updateFeatureRow("feat-4", "Sub-20ms indexed prefix search");
    const conflictRun2 = session.updateContext("Offline field inspection app with P0 audit + sync + CSV");
    await Promise.all([conflictRun1, rowEditB, conflictRun2]);

    // 5. Resolve conflict via merge, then verify a clean final settle
    session.resolveStep1Conflict("merge");
    await session.updateContext("Offline field inspection app with P0 audit + sync + CSV + offline-first");
  };

  const raceResult = await Promise.race([
    workload().then(() => "settled"),
    sleepPlain(timeoutMs).then(() => "timeout"),
  ]);

  if (raceResult === "timeout") {
    deadlocked = true;
  }

  const snap = session.getSnapshot();
  const elapsedMs = Date.now() - startTs;
  const livelocked = snap.metrics.calls > 120;
  const terminalStatuses = new Set(["ready", "cutoff-cached", "conflict"]);
  const nodesSettled =
    terminalStatuses.has(snap.nodes.step1.status) &&
    terminalStatuses.has(snap.nodes.step2.status) &&
    terminalStatuses.has(snap.nodes.step3.status) &&
    terminalStatuses.has(snap.nodes.step4.status);

  const replayA = session.replayAtCursor(snap.eventLog.length);
  const replayB = reducePromptEvents([...snap.eventLog]);
  const replayDeterministic = stableStringify(replayA) === stableStringify(replayB);

  session.dispose();

  const passed =
    !deadlocked &&
    !livelocked &&
    nodesSettled &&
    snap.metrics.glitches === 0 &&
    snap.metrics.raceCorruptions === 0 &&
    snap.metrics.humanEditsLost === 0 &&
    snap.metrics.cutoffHits >= 1 &&
    snap.metrics.reusedRows >= 5 &&
    replayDeterministic;

  return {
    engineId,
    passed,
    deadlocked,
    livelocked,
    nodesSettled,
    replayDeterministic,
    elapsedMs,
    metrics: snap.metrics,
    nodeStatuses: {
      step1: snap.nodes.step1.status,
      step2: snap.nodes.step2.status,
      step3: snap.nodes.step3.status,
      step4: snap.nodes.step4.status,
    },
    eventCount: snap.eventLog.length,
  };
}
