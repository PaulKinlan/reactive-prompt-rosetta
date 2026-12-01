// @ts-check
/**
 * Pure ESM reactive prompt engine implementations shared by browser UI and Node tests.
 * Covers 6 architectures:
 *   1. naive-effect      (accumulate() + synchronous effect(), reproducing naive signal bugs)
 *   2. async-resource    (Resource<T> state machine + AbortController + epoch join barrier)
 *   3. wicg-observable   (EventTarget.when / Observable + switchMap|exhaustMap|concatMap|mergeMap)
 *   4. salsa-cutoff      (Revision DAG + canonical structured schema hash early-cutoff)
 *   5. collection-ivm    (Keyed collection delta propagation + incremental summary rollup)
 *   6. event-sourced-pin (Immutable append-only event log + human-pin conflict state + replay)
 */

export const ENGINE_IDS = /** @type {const} */ ([
  "naive-effect",
  "async-resource",
  "wicg-observable",
  "salsa-cutoff",
  "collection-ivm",
  "event-sourced-pin",
]);

export const TORTURE_TESTS = [
  {
    id: "cold-boot",
    label: "1. Cold Boot undefined Trap",
    summary: "Subscribes downstream prompts while root input is still undefined before initial hydration.",
  },
  {
    id: "rapid-burst",
    label: "2. Rapid 5-Edit Burst",
    summary: "Dispatches 5 edits 12ms apart where edit #1 is slowest (180ms) and edit #5 is fastest (35ms).",
  },
  {
    id: "diamond",
    label: "3. Diamond Glitch (A->B,C->D)",
    summary: "Updates root A feeding fast B (30ms) and slow C (130ms) that join at D.",
  },
  {
    id: "jitter",
    label: "4. Wording Jitter Cascade",
    summary: "Sends 3 paraphrased inputs producing distinct prose but identical structured JSON fields.",
  },
  {
    id: "human-pin",
    label: "5. Human Edit + Upstream Change",
    summary: "Applies a manual human edit on Step 1, then mutates upstream Input A.",
  },
  {
    id: "list-ivm",
    label: "6. 10-Row List + 1-Row Edit",
    summary: "Maintains a 10-row requirement list + summary rollup and edits only row #4.",
  },
];

export const ENGINE_DEFS = {
  "naive-effect": {
    id: "naive-effect",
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
    codeSnippet: `// Model 1: Naive Signal Effect (accumulate + synchronous effect)
function wirePrompt(deps, run) {
  const out = signal(undefined);
  effect(() => {
    // Trap 1: fires immediately while deps hold undefined
    const promptText = accumulate(deps);
    // Trap 2: no AbortController -> slow v1 overwrites fast v5
    // Trap 3: diamond A->B,C->D fires D on stale C
    // Trap 5: overwrites manual human edits in out.value
    run(promptText).then((result) => {
      out.value = result.text;
    });
  });
  return out;
}`,
  },
  "async-resource": {
    id: "async-resource",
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
async function runResourceNode(node, parents, epoch, run) {
  if (parents.some((p) => p.status !== "ready" || p.epoch !== epoch)) {
    node.status = "pending"; // Epoch join barrier prevents diamond glitch
    return;
  }
  node.controller?.abort("superseded");
  node.controller = new AbortController();
  node.status = "pending";
  const res = await run(parents, { signal: node.controller.signal });
  if (node.controller.signal.aborted) return;
  node.value = res.text;
  node.epoch = epoch;
  node.status = "ready";
}`,
  },
  "wicg-observable": {
    id: "wicg-observable",
    name: "WICG Observable + Operators",
    tagline: "EventTarget.when() / Observable with switchMap, exhaustMap, concatMap, mergeMap",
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
    codeSnippet: `// Model 3: WICG Observable + Concurrency Operator (switchMap)
const input$ = typeof target.when === "function"
  ? target.when("input")
  : createMiniObservable(target, "input");

const result$ = input$
  .filter((val) => val !== undefined) // Avoid cold-boot undefined
  .switchMap((val, signal) =>         // Or exhaustMap / concatMap / mergeMap
    fromPromptStep(val, { signal })   // Aborts prior run automatically
  );`,
  },
  "salsa-cutoff": {
    id: "salsa-cutoff",
    name: "Salsa / Adapton Early Cutoff",
    tagline: "Structured JSON output + canonical schema-hash verification",
    mechanism:
      "Separates prose rendering from canonical JSON schema fingerprints. If an upstream step re-runs on wording jitter and emits the same schemaHash, downstream nodes stay cached.",
    scalesWhere: [
      "Cuts downstream LLM token spend when upstream phrasing fluctuates without changing semantics.",
      "Pairs with epoch barriers and AbortController for glitch-free, race-free DAG verification.",
    ],
    breaksWhere: [
      "Requires upstream steps to emit deterministic structured schemas alongside prose.",
      "Single-value verification still recomputes whole arrays unless combined with keyed IVM.",
      "Does not model interactive human ownership or merge conflicts.",
    ],
    codeSnippet: `// Model 4: Salsa / Adapton Early-Cutoff Verification
async function verifyNode(node, upstream, epoch, run) {
  const upstreamOut = await upstream.ensure(epoch);
  // Compare canonical schema hash rather than raw prose text
  if (node.lastInputSchemaHash === upstreamOut.schemaHash) {
    node.cutoffHits += 1;
    return node.cachedResult; // Skip LLM call completely
  }
  const next = await run(upstreamOut, { signal: node.abortFor(epoch) });
  node.lastInputSchemaHash = upstreamOut.schemaHash;
  node.cachedResult = next;
  return next;
}`,
  },
  "collection-ivm": {
    id: "collection-ivm",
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
async function applyRowDelta(store, delta, runRow, runRollup) {
  // Only execute prompt step for the single mutated rowKey
  const rowController = store.resetController(delta.rowKey);
  const rowOut = await runRow(delta.next, { signal: rowController.signal });
  store.rows.set(delta.rowKey, rowOut);
  // Re-run incremental rollup using 1 changed row + N-1 cached rows
  return runRollup({ changedKey: delta.rowKey, rows: store.rows });
}`,
  },
  "event-sourced-pin": {
    id: "event-sourced-pin",
    name: "Event-Sourced Log + Human Pin",
    tagline: "Append-only event log + non-destructive conflict state + time-travel replay",
    mechanism:
      "Every mutation, model run, and manual edit is an immutable event. Pinned human edits never get overwritten; upstream changes produce a inspectable conflict proposal.",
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
};

const STOP_PHRASES = /\b(please|kindly|briefly|just|actually|basically|maybe|could you|can you)\b/gi;

/**
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

/**
 * Deterministic 64-bit FNV-1a hex fingerprint over canonical sorted JSON.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalHash(value) {
  const canonical = stableStringify(value);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i += 1) {
    const code = canonical.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const p2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${p1}${p2}`;
}

/**
 * @param {string} raw
 * @returns {string}
 */
export function normalizeSemanticText(raw) {
  return String(raw ?? "")
    .replace(STOP_PHRASES, " ")
    .replace(/[!?.:,;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * @param {number} ms
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<boolean>}
 */
export function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);

  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleepPlain(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic prompt-step simulator used when running unit tests or simulated fast mode.
 * Produces identical normalized schemaHash across cosmetic wording jitter while varying prose.
 *
 * @param {{
 *   step: string,
 *   input: string,
 *   prompt?: string,
 *   latencyMs?: number,
 *   jitterSeed?: number,
 *   epoch?: number,
 *   rowKey?: string | null,
 * }} spec
 * @param {{ signal?: AbortSignal, onDelta?: (chunk: string) => void }} [opts]
 */
export async function runDeterministicPromptStep(spec, opts = {}) {
  const signal = opts.signal;
  if (signal?.aborted) {
    throw new DOMException("Aborted before start", "AbortError");
  }

  const latencyMs = Number.isFinite(spec.latencyMs) ? Math.max(0, Number(spec.latencyMs)) : 35;
  const jitterSeed = Number.isFinite(spec.jitterSeed) ? Math.trunc(Number(spec.jitterSeed)) : 0;
  const epoch = Number.isFinite(spec.epoch) ? Math.trunc(Number(spec.epoch)) : 1;
  const rowKey = spec.rowKey ?? null;
  const sourceText = String(spec.input ?? spec.prompt ?? "empty");
  const normalized = normalizeSemanticText(sourceText);
  const words = normalized.split(" ").filter((w) => w.length >= 2);
  const keywords = Array.from(new Set(words)).slice(0, 6);

  const priority =
    normalized.includes("critical") || normalized.includes("p0") || normalized.includes("offline")
      ? "P0"
      : normalized.includes("p2") || normalized.includes("optional")
        ? "P2"
        : "P1";

  /** @type {string[]} */
  const constraints = [];
  if (normalized.includes("offline")) constraints.push("offline-first");
  if (normalized.includes("local") || normalized.includes("device")) constraints.push("on-device");
  if (normalized.includes("soc2") || normalized.includes("compliance") || normalized.includes("audit")) {
    constraints.push("audit-trail");
  }
  if (normalized.includes("latency") || normalized.includes("fast")) constraints.push("bounded-latency");
  if (constraints.length === 0) constraints.push("standard-sla");

  const subject = keywords.slice(0, 3).join("-") || "general-spec";
  const schema = {
    step: spec.step,
    subject,
    keywords,
    priority,
    constraints,
    rowKey,
  };
  const schemaHash = canonicalHash(schema);

  const variants = [
    "Extracted structured state",
    "Synthesized normalized stage output",
    "Compiled verified stage output",
    "Generated deterministic summary",
  ];
  const opener = variants[Math.abs(jitterSeed) % variants.length];
  const jitterMarker = jitterSeed % 2 === 1 ? " [paraphrase]" : "";
  const text = `[${spec.step}#e${epoch}] ${opener} for ${subject} (${priority}; ${constraints.join(",")})${jitterMarker}.`;
  const tokens = Math.max(18, Math.ceil((sourceText.length + text.length) / 4));

  const half = Math.floor(latencyMs / 2);
  if (half > 0) {
    const ok1 = await sleepAbortable(half, signal);
    if (!ok1) throw new DOMException("Aborted during first half", "AbortError");
    opts.onDelta?.(text.slice(0, Math.ceil(text.length / 2)));
  }

  const rest = Math.max(0, latencyMs - half);
  if (rest > 0) {
    const ok2 = await sleepAbortable(rest, signal);
    if (!ok2) throw new DOMException("Aborted during second half", "AbortError");
  }
  opts.onDelta?.(text);

  if (signal?.aborted) {
    throw new DOMException("Aborted before resolve", "AbortError");
  }

  return {
    step: spec.step,
    epoch,
    rowKey,
    text,
    schema,
    schemaHash,
    tokens,
    latencyMs,
    jitterSeed,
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
    // Feature-detect native WICG EventTarget.prototype.when when available in modern Chrome/browsers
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
      let timer = /** @type {any} */ (null);
      let hasPending = false;
      let latestVal = /** @type {any} */ (undefined);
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
            clearTimeout(timer);
            timer = setTimeout(flush, ms);
          },
          error: (e) => {
            clearTimeout(timer);
            observer.error(e);
          },
          complete: () => {
            clearTimeout(timer);
            flush();
            observer.complete();
          },
        },
        { signal }
      );
      return () => {
        clearTimeout(timer);
        sub.unsubscribe();
      };
    });
  }

  /**
   * @param {"switchMap" | "exhaustMap" | "concatMap" | "mergeMap"} operator
   * @param {(value: any, signal: AbortSignal) => Promise<any>} projectAsync
   * @param {{ onAbort?: (value: any) => void, onDrop?: (value: any) => void }} [hooks]
   * @returns {MiniObservable}
   */
  applyConcurrency(operator, projectAsync, hooks = {}) {
    return new MiniObservable((observer, outerSignal) => {
      let activeController = /** @type {AbortController | null} */ (null);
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
            activeController.abort("switchMap superseded");
            hooks.onAbort?.(val);
          }
          activeController = innerAc;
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
            // switchMap or mergeMap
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
        activeController?.abort();
        sub.unsubscribe();
      };
    });
  }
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
 * Run one of the 6 focused torture tests on a single reactive engine.
 *
 * @param {string} engineId
 * @param {string} testId
 * @param {{
 *   wicgOperator?: "switchMap" | "exhaustMap" | "concatMap" | "mergeMap",
 *   debounceMs?: number,
 *   executor?: (spec: any, opts?: { signal?: AbortSignal, onDelta?: (chunk: string) => void }) => Promise<any>,
 *   onLog?: (entry: { ts: number, engineId: string, testId: string, event: string, detail?: any }) => void,
 * }} [options]
 */
export async function runTortureTest(engineId, testId, options = {}) {
  if (!ENGINE_DEFS[/** @type {keyof typeof ENGINE_DEFS} */ (engineId)]) {
    throw new Error(`Unknown engineId: ${engineId}`);
  }
  const executor = options.executor ?? runDeterministicPromptStep;
  const wicgOperator = options.wicgOperator ?? "switchMap";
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
   * @param {any} spec
   * @param {{ signal?: AbortSignal, isRow?: boolean, allowUnsafeNoAbort?: boolean }} [cfg]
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
      if (err && (err.name === "AbortError" || String(err.message).toLowerCase().includes("abort"))) {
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
    let rootValue = /** @type {string | undefined} */ (undefined);
    let step1Value = /** @type {string | undefined} */ (undefined);

    if (engineId === "naive-effect") {
      // Naive synchronous effect subscribes immediately with rootValue === undefined
      const p1 = invokeStep({ step: "step1", input: `Extract requirements: ${String(rootValue)}`, latencyMs: 12, epoch: 0 });
      const p2 = invokeStep({ step: "step2", input: `Draft PRD from: ${String(step1Value)}`, latencyMs: 12, epoch: 0 });
      metrics.glitches += 1;
      log("glitch:cold-boot", { reason: "effect() ran with undefined upstream signals" });
      await Promise.all([p1, p2]);
    }

    await sleepPlain(15);
    rootValue = "Offline-first mobile inspection app";
    const r1 = await invokeStep({ step: "step1", input: rootValue, latencyMs: 18, epoch: 1 });
    step1Value = r1.text;
    const r2 = await invokeStep({ step: "step2", input: step1Value, latencyMs: 18, epoch: 1 });
    finalOutput = r2.text;
    passed = metrics.coldBootUndefinedCalls === 0;
  } else if (testId === "rapid-burst") {
    const edits = [
      { id: "v1", input: "Spec v1: basic search", latencyMs: 180 },
      { id: "v2", input: "Spec v2: search + filter", latencyMs: 145 },
      { id: "v3", input: "Spec v3: search + filter + export", latencyMs: 110 },
      { id: "v4", input: "Spec v4: search + filter + export + sync", latencyMs: 75 },
      { id: "v5", input: "Spec v5: search + filter + export + sync + audit", latencyMs: 25 },
    ];
    const expectedSubstr = "spec-v5";

    if (engineId === "naive-effect") {
      /** @type {Promise<void>[]} */
      const inFlight = [];
      let completedOrder = 0;
      for (let i = 0; i < edits.length; i += 1) {
        const edit = edits[i];
        const epoch = i + 1;
        const p = invokeStep({ step: "step1", input: edit.input, latencyMs: edit.latencyMs, epoch }).then((res) => {
          completedOrder += 1;
          // Out-of-order slower request overwrites newer already-resolved output
          if (completedOrder > 1 && finalOutput.includes(expectedSubstr)) {
            metrics.raceCorruptions += 1;
            log("race:overwrite", { staleEpoch: epoch, overwrote: finalOutput, with: res.text });
          }
          finalOutput = res.text;
        });
        inFlight.push(p);
        await sleepPlain(10);
      }
      await Promise.all(inFlight);
      if (!finalOutput.includes(expectedSubstr) && metrics.raceCorruptions === 0) {
        metrics.raceCorruptions = 1;
      }
      passed = metrics.raceCorruptions === 0 && finalOutput.includes(expectedSubstr);
    } else if (engineId === "wicg-observable") {
      const target = new EventTarget();
      const debounceMs = Number.isFinite(options.debounceMs) ? Number(options.debounceMs) : 0;
      const source$ = MiniObservable.fromEventTarget(target, "spec-edit", "spec-edit-end")
        .filter((v) => v !== undefined)
        .debounceTime(debounceMs);
      /** @type {any[]} */
      const results = [];
      await new Promise((resolve, reject) => {
        const mapped$ = source$.applyConcurrency(
          wicgOperator,
          (edit, signal) =>
            invokeStep({ step: "step1", input: edit.input, latencyMs: edit.latencyMs, epoch: edit.epoch }, { signal }),
          {
            onAbort: () => log("operator:abort-prev", { operator: wicgOperator }),
            onDrop: () => {
              metrics.dropped += 1;
              log("operator:exhaust-drop", { operator: wicgOperator });
            },
          }
        );

        const sub = mapped$.subscribe({
          next: (res) => {
            if (results.length > 0 && finalOutput.includes(expectedSubstr) && !res.text.includes(expectedSubstr)) {
              metrics.raceCorruptions += 1;
              log("race:overwrite", { operator: wicgOperator, with: res.text });
            }
            results.push(res);
            finalOutput = res.text;
          },
          error: reject,
          complete: () => {
            sub.unsubscribe();
            resolve(undefined);
          },
        });

        (async () => {
          for (let i = 0; i < edits.length; i += 1) {
            target.dispatchEvent(
              new CustomEvent("spec-edit", { detail: { ...edits[i], epoch: i + 1 } })
            );
            await sleepPlain(10);
          }
          target.dispatchEvent(new Event("spec-edit-end"));
        })();
      });
      if (wicgOperator === "mergeMap" && !finalOutput.includes(expectedSubstr) && metrics.raceCorruptions === 0) {
        metrics.raceCorruptions = 1;
      }
      passed = metrics.raceCorruptions === 0 && (wicgOperator === "exhaustMap" || finalOutput.includes(expectedSubstr));
    } else {
      // async-resource, salsa-cutoff, collection-ivm, event-sourced-pin: AbortController + epoch ownership
      let currentAc = /** @type {AbortController | null} */ (null);
      /** @type {Promise<void>[]} */
      const tasks = [];
      for (let i = 0; i < edits.length; i += 1) {
        if (currentAc) {
          currentAc.abort("superseded");
        }
        const ac = new AbortController();
        currentAc = ac;
        const epoch = i + 1;
        const edit = edits[i];
        const t = invokeStep({ step: "step1", input: edit.input, latencyMs: edit.latencyMs, epoch }, { signal: ac.signal })
          .then((res) => {
            if (!ac.signal.aborted && epoch === edits.length) {
              finalOutput = res.text;
            }
          })
          .catch((err) => {
            if (!err || err.name !== "AbortError") throw err;
          });
        tasks.push(t);
        await sleepPlain(10);
      }
      await Promise.all(tasks);
      passed = metrics.raceCorruptions === 0 && metrics.aborted >= 3 && finalOutput.includes(expectedSubstr);
    }
  } else if (testId === "diamond") {
    // Baseline epoch 1
    const baseB = await invokeStep({ step: "B-reqs", input: "Alpha v1 baseline", latencyMs: 12, epoch: 1 });
    const baseC = await invokeStep({ step: "C-risks", input: "Alpha v1 baseline", latencyMs: 12, epoch: 1 });
    await invokeStep({ step: "D-join", input: `${baseB.text} + ${baseC.text}`, latencyMs: 12, epoch: 1 });

    // Epoch 2 update on A: B finishes in 25ms, C finishes in 125ms
    let bState = { epoch: 1, text: baseB.text, status: "ready" };
    let cState = { epoch: 1, text: baseC.text, status: "ready" };
    const targetEpoch = 2;
    const rootNext = "Beta offline P0 compliance spec";

    const runD = async (/** @type {number} */ expectedEpoch) => {
      if (bState.epoch !== cState.epoch) {
        metrics.glitches += 1;
        log("glitch:diamond-torn-epoch", { bEpoch: bState.epoch, cEpoch: cState.epoch });
      }
      const resD = await invokeStep({
        step: "D-join",
        input: `${bState.text} + ${cState.text}`,
        latencyMs: 15,
        epoch: expectedEpoch,
      });
      finalOutput = resD.text;
    };

    const hasEpochBarrier =
      engineId === "async-resource" ||
      engineId === "salsa-cutoff" ||
      engineId === "collection-ivm" ||
      engineId === "event-sourced-pin";

    const pB = invokeStep({ step: "B-reqs", input: rootNext, latencyMs: 25, epoch: targetEpoch }).then(async (resB) => {
      bState = { epoch: targetEpoch, text: resB.text, status: "ready" };
      if (!hasEpochBarrier) {
        // Naive effect and combineLatest immediately fire D with stale C (epoch 1)
        await runD(targetEpoch);
      } else if (cState.epoch === targetEpoch && cState.status === "ready") {
        await runD(targetEpoch);
      } else {
        log("barrier:wait-for-C", { bEpoch: bState.epoch, cEpoch: cState.epoch });
      }
    });

    const pC = invokeStep({ step: "C-risks", input: rootNext, latencyMs: 125, epoch: targetEpoch }).then(async (resC) => {
      cState = { epoch: targetEpoch, text: resC.text, status: "ready" };
      if (!hasEpochBarrier || (bState.epoch === targetEpoch && bState.status === "ready")) {
        await runD(targetEpoch);
      }
    });

    await Promise.all([pB, pC]);
    passed = metrics.glitches === 0;
  } else if (testId === "jitter") {
    const jitterInputs = [
      { input: "Build search index with offline sync", jitterSeed: 0 },
      { input: "Please build search index with offline sync.", jitterSeed: 1 },
      { input: "Could you briefly build search index with offline sync!", jitterSeed: 2 },
    ];
    let lastStep1SchemaHash = "";
    let step2Text = "";
    let step3Text = "";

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

      if (engineId === "salsa-cutoff" && lastStep1SchemaHash === r1.schemaHash) {
        metrics.cutoffHits += 2; // Both step2 and step3 early-cutoff!
        log("salsa:early-cutoff", {
          epoch,
          schemaHash: r1.schemaHash,
          skippedSteps: ["step2", "step3"],
        });
        finalOutput = step3Text;
      } else {
        lastStep1SchemaHash = r1.schemaHash;
        const r2 = await invokeStep({
          step: "step2",
          input: r1.text,
          latencyMs: 14,
          jitterSeed: item.jitterSeed,
          epoch,
        });
        step2Text = r2.text;
        const r3 = await invokeStep({
          step: "step3",
          input: step2Text,
          latencyMs: 14,
          jitterSeed: item.jitterSeed,
          epoch,
        });
        step3Text = r3.text;
        finalOutput = step3Text;
      }
    }
    passed = metrics.cutoffHits >= 1;
  } else if (testId === "human-pin") {
    const humanEdit = "PINNED HUMAN EDIT: Require SOC2 Type II encryption audit.";
    const initialInput = "Build offline search workspace";
    const updatedInput = "Build offline search workspace with fast CSV export";

    if (engineId === "event-sourced-pin") {
      /** @type {any[]} */
      const logEvents = [];
      const append = (/** @type {any} */ ev) => {
        logEvents.push(ev);
        log(`event:${ev.type}`, ev);
      };

      const r1 = await invokeStep({ step: "step1", input: initialInput, latencyMs: 15, epoch: 1 });
      append({ type: "InputEdited", epoch: 1, text: initialInput });
      append({ type: "StepCompleted", step: "step1", epoch: 1, text: r1.text });

      append({ type: "HumanPinned", step: "step1", text: humanEdit });
      append({ type: "InputEdited", epoch: 2, text: updatedInput });

      const proposal = await invokeStep({ step: "step1", input: updatedInput, latencyMs: 15, epoch: 2 });
      append({ type: "ModelProposal", step: "step1", epoch: 2, text: proposal.text });
      append({ type: "ConflictDetected", step: "step1", epoch: 2, keptHuman: humanEdit, proposal: proposal.text });

      const reducedA = reducePromptEvents(logEvents);
      const reducedB = reducePromptEvents([...logEvents]);
      replayVerified = stableStringify(reducedA) === stableStringify(reducedB);
      eventLog = logEvents;
      finalOutput = reducedA.steps.step1.value;
      // Verify human edit was never overwritten
      if (reducedA.steps.step1.value !== humanEdit) {
        metrics.humanEditsLost += 1;
      }
      passed = metrics.humanEditsLost === 0 && replayVerified && reducedA.steps.step1.status === "conflict";
    } else {
      await invokeStep({ step: "step1", input: initialInput, latencyMs: 15, epoch: 1 });
      // Human edits step1 directly
      let step1Current = humanEdit;
      log("human:edited-step1", { text: step1Current });
      // Upstream changes -> non-pinned engines unconditionally overwrite step1
      const overwritten = await invokeStep({ step: "step1", input: updatedInput, latencyMs: 15, epoch: 2 });
      if (overwritten.text !== humanEdit) {
        metrics.humanEditsLost += 1;
        log("human:edit-clobbered", { lost: humanEdit, overwrittenWith: overwritten.text });
      }
      step1Current = overwritten.text;
      finalOutput = step1Current;
      passed = metrics.humanEditsLost === 0;
    }
  } else if (testId === "list-ivm") {
    const rows = Array.from({ length: 10 }, (_, idx) => ({
      rowKey: `row-${idx + 1}`,
      text: `Requirement #${idx + 1}: baseline feature capability`,
    }));

    // Warm cached outputs from initial load (we measure the incremental 1-row edit delta!)
    /** @type {Map<string, any>} */
    const rowCache = new Map();
    for (const row of rows) {
      rowCache.set(row.rowKey, {
        rowKey: row.rowKey,
        text: `[cached] ${row.text}`,
        schemaHash: canonicalHash(row),
      });
    }

    // Mutate single row #4
    const editedKey = "row-4";
    rows[3] = { rowKey: editedKey, text: "Requirement #4: critical offline sync + audit trail" };

    if (engineId === "collection-ivm") {
      // Only compute the 1 changed row + 1 incremental summary rollup
      const rowOut = await invokeStep(
        { step: "row-enrich", rowKey: editedKey, input: rows[3].text, latencyMs: 12, epoch: 2 },
        { isRow: true }
      );
      rowCache.set(editedKey, rowOut);
      metrics.reusedRows = rows.length - 1;
      log("ivm:delta-reused-rows", { reusedRows: metrics.reusedRows, computedKey: editedKey });

      const rollupOut = await invokeStep({
        step: "rollup",
        input: `Changed ${editedKey}: ${rowOut.text} (plus ${metrics.reusedRows} cached rows)`,
        latencyMs: 12,
        epoch: 2,
      });
      finalOutput = rollupOut.text;
      passed = metrics.rowComputes === 1 && metrics.calls === 2;
    } else {
      // Recomputes all N=10 rows + 1 rollup
      const results = [];
      for (const row of rows) {
        const res = await invokeStep(
          { step: "row-enrich", rowKey: row.rowKey, input: row.text, latencyMs: 8, epoch: 2 },
          { isRow: true }
        );
        results.push(res.text);
      }
      const rollupOut = await invokeStep({
        step: "rollup",
        input: results.join(" | "),
        latencyMs: 10,
        epoch: 2,
      });
      finalOutput = rollupOut.text;
      passed = metrics.rowComputes === 1;
    }
  } else {
    throw new Error(`Unknown testId: ${testId}`);
  }

  return {
    engineId,
    testId,
    wicgOperator: engineId === "wicg-observable" ? wicgOperator : undefined,
    metrics,
    finalOutput,
    passed,
    replayVerified,
    eventLog,
    logs,
  };
}

/**
 * Pure deterministic reducer for Model 6 (Event-Sourced Log + Human Pin).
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
      const target = state.steps[ev.step] ?? (state.steps[ev.step] = {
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
      const target = state.steps[ev.step] ?? (state.steps[ev.step] = {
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
          target.value = String(ev.resolvedText ?? `${target.value}\n\n[Merged Model Proposal]\n${target.pendingProposal ?? ""}`);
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
 * Interactive 5-Node Spec-to-PRD Synthesizer workflow controller.
 * Executes real prompt runs across any of the 6 reactive models while emitting DAG state & wire logs.
 *
 * @param {{
 *   engineId?: string,
 *   wicgOperator?: "switchMap" | "exhaustMap" | "concatMap" | "mergeMap",
 *   executor?: (spec: any, opts?: { signal?: AbortSignal, onDelta?: (chunk: string) => void }) => Promise<any>,
 *   onStateChange?: (snapshot: any) => void,
 *   onLog?: (entry: any) => void,
 * }} [config]
 */
export function createSpecToPrdSession(config = {}) {
  let engineId = config.engineId ?? "async-resource";
  let wicgOperator = config.wicgOperator ?? "switchMap";
  let executor = config.executor ?? runDeterministicPromptStep;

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
  /** @type {any[]} */
  const eventLog = [];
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

  let exhaustBusy = false;
  let concatQueue = Promise.resolve();

  /** @param {string} event @param {any} [detail] */
  const emitLog = (event, detail) => {
    const entry = { ts: Date.now(), engineId, epoch, event, detail };
    config.onLog?.(entry);
  };

  const notify = () => {
    config.onStateChange?.(getSnapshot());
  };

  const getSnapshot = () => ({
    engineId,
    wicgOperator,
    epoch,
    latencyMs,
    diamondSkewMs,
    jitterEnabled,
    jitterSeed,
    contextText,
    metrics: { ...metrics },
    eventLog: [...eventLog],
    nodes: {
      input: { ...nodes.input },
      step1: { ...nodes.step1 },
      step2: { ...nodes.step2 },
      step3: { ...nodes.step3, rows: nodes.step3.rows.map((r) => ({ ...r })) },
      step4: { ...nodes.step4 },
    },
  });

  /**
   * @param {string} key
   * @param {boolean} allowAbort
   */
  const nextSignal = (key, allowAbort) => {
    if (allowAbort && controllers.has(key)) {
      controllers.get(key)?.abort("superseded");
    }
    const ac = new AbortController();
    controllers.set(key, ac);
    return ac.signal;
  };

  /**
   * @param {any} spec
   * @param {{ signal?: AbortSignal, isRow?: boolean, onDelta?: (text: string) => void }} [opts]
   */
  const runNodeCall = async (spec, opts = {}) => {
    metrics.calls += 1;
    if (opts.isRow) metrics.rowComputes += 1;
    emitLog("dispatch", { step: spec.step, rowKey: spec.rowKey ?? null, epoch: spec.epoch, latencyMs: spec.latencyMs });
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
      if (err && (err.name === "AbortError" || String(err.message).toLowerCase().includes("abort"))) {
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
   */
  const runDownstreamJoin = async (runEpoch, onlyRowKey = null) => {
    const allowAbort = engineId !== "naive-effect" && !(engineId === "wicg-observable" && wicgOperator === "mergeMap");

    if (onlyRowKey && engineId === "collection-ivm") {
      // Keyed O(1) IVM: recompute only the edited row + summary rollup
      const targetRow = nodes.step3.rows.find((r) => r.id === onlyRowKey);
      if (!targetRow) return;
      targetRow.status = "running";
      nodes.step3.status = "running";
      notify();

      const rowSignal = nextSignal(`row:${onlyRowKey}`, allowAbort);
      try {
        const res = await runNodeCall(
          {
            step: "feature-row",
            rowKey: targetRow.id,
            input: `${targetRow.title}: ${targetRow.detail} | req=${nodes.step1.text}`,
            latencyMs: Math.max(30, Math.round(latencyMs * 0.6)),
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
        if (err && err.name === "AbortError") {
          targetRow.status = "aborted";
          notify();
          return;
        }
        throw err;
      }
    } else {
      // Recompute all 6 rows
      nodes.step3.status = "running";
      nodes.step3.rows.forEach((r) => {
        r.status = "running";
      });
      notify();

      const tableSignal = nextSignal("step3-all", allowAbort);
      try {
        const rowPromises = nodes.step3.rows.map(async (row, idx) => {
          const res = await runNodeCall(
            {
              step: "feature-row",
              rowKey: row.id,
              input: `${row.title}: ${row.detail} | req=${nodes.step1.text} | risk=${nodes.step2.text}`,
              latencyMs: Math.max(25, Math.round(latencyMs * 0.4) + idx * 12),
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
        if (err && err.name === "AbortError") {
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

    // Step 4: Executive PRD Draft
    nodes.step4.status = "running";
    notify();
    const prdSignal = nextSignal("step4", allowAbort);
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
      if (engineId === "naive-effect" && nodes.step4.epoch > runEpoch) {
        metrics.raceCorruptions += 1;
        emitLog("race:prd-overwrite", { olderEpoch: runEpoch, newerEpoch: nodes.step4.epoch });
      }
      nodes.step4.text = res4.text;
      nodes.step4.epoch = runEpoch;
      nodes.step4.status = "ready";
      if (engineId === "event-sourced-pin") {
        eventLog.push({ type: "StepCompleted", step: "step4", epoch: runEpoch, text: res4.text });
      }
      notify();
    } catch (err) {
      if (err && err.name === "AbortError") {
        nodes.step4.status = "aborted";
        notify();
        return;
      }
      throw err;
    }
  };

  /**
   * Execute a full DAG update from root context input.
   * @param {string} nextContext
   * @param {{ jitter?: boolean }} [opts]
   */
  const executeContextRun = async (nextContext, opts = {}) => {
    epoch += 1;
    const runEpoch = epoch;
    contextText = nextContext;
    if (opts.jitter) jitterSeed += 1;
    nodes.input = { ...nodes.input, text: nextContext, epoch: runEpoch, status: "ready" };

    if (engineId === "event-sourced-pin") {
      eventLog.push({ type: "InputEdited", epoch: runEpoch, text: nextContext });
    }

    const allowAbort =
      engineId !== "naive-effect" &&
      !(engineId === "wicg-observable" && (wicgOperator === "concatMap" || wicgOperator === "mergeMap"));

    const useBarrier =
      engineId === "async-resource" ||
      engineId === "salsa-cutoff" ||
      engineId === "collection-ivm" ||
      engineId === "event-sourced-pin";

    const s1PrevHash = nodes.step1.schemaHash;
    const s2PrevHash = nodes.step2.schemaHash;

    const sig1 = nextSignal("step1", allowAbort);
    const sig2 = nextSignal("step2", allowAbort);

    if (!nodes.step1.pinned || engineId !== "event-sourced-pin") {
      nodes.step1.status = "running";
    }
    nodes.step2.status = "running";
    notify();

    let s1DoneEpoch = 0;
    let s2DoneEpoch = 0;
    let s1NewHash = "";
    let s2NewHash = "";

    const maybeJoin = async () => {
      if (sig1.aborted || sig2.aborted) return;
      if (useBarrier && (s1DoneEpoch !== runEpoch || s2DoneEpoch !== runEpoch)) {
        emitLog("barrier:waiting", { runEpoch, s1DoneEpoch, s2DoneEpoch });
        return;
      }
      if (!useBarrier && s1DoneEpoch !== s2DoneEpoch) {
        metrics.glitches += 1;
        emitLog("glitch:diamond-join", { runEpoch, s1Epoch: s1DoneEpoch, s2Epoch: s2DoneEpoch });
      }

      if (engineId === "salsa-cutoff" && s1PrevHash && s2PrevHash && s1NewHash === s1PrevHash && s2NewHash === s2PrevHash) {
        metrics.cutoffHits += 2;
        nodes.step3.status = "cutoff-cached";
        nodes.step4.status = "cutoff-cached";
        emitLog("salsa:early-cutoff", { runEpoch, s1SchemaHash: s1NewHash, s2SchemaHash: s2NewHash });
        notify();
        return;
      }

      await runDownstreamJoin(runEpoch);
    };

    const p1 = runNodeCall(
      {
        step: "step1-reqs",
        input: nextContext,
        latencyMs: Math.max(30, Math.round(latencyMs * 0.6)),
        jitterSeed,
        epoch: runEpoch,
      },
      {
        signal: sig1,
        onDelta: (partial) => {
          if (engineId === "event-sourced-pin" && nodes.step1.pinned) return;
          nodes.step1.text = partial;
          nodes.step1.status = "streaming";
          notify();
        },
      }
    ).then(
      async (res1) => {
        s1DoneEpoch = runEpoch;
        s1NewHash = res1.schemaHash;
        nodes.step1.schemaHash = res1.schemaHash;
        nodes.step1.epoch = runEpoch;

        if (engineId === "event-sourced-pin" && nodes.step1.pinned) {
          nodes.step1.pendingProposal = res1.text;
          nodes.step1.status = "conflict";
          eventLog.push({ type: "ModelProposal", step: "step1", epoch: runEpoch, text: res1.text });
          eventLog.push({
            type: "ConflictDetected",
            step: "step1",
            epoch: runEpoch,
            keptHuman: nodes.step1.text,
            proposal: res1.text,
          });
          emitLog("conflict:human-pin-preserved", { runEpoch });
        } else {
          if (nodes.step1.pinned && engineId !== "event-sourced-pin") {
            metrics.humanEditsLost += 1;
            nodes.step1.pinned = false;
            emitLog("human-pin:overwritten", { runEpoch, engineId });
          }
          nodes.step1.text = res1.text;
          nodes.step1.source = "model";
          nodes.step1.status = "ready";
          if (engineId === "event-sourced-pin") {
            eventLog.push({ type: "StepCompleted", step: "step1", epoch: runEpoch, text: res1.text });
          }
        }
        notify();
        await maybeJoin();
      },
      (err) => {
        if (err && err.name === "AbortError") {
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
        latencyMs: Math.max(40, latencyMs + diamondSkewMs),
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
        s2DoneEpoch = runEpoch;
        s2NewHash = res2.schemaHash;
        nodes.step2.schemaHash = res2.schemaHash;
        nodes.step2.epoch = runEpoch;
        nodes.step2.text = res2.text;
        nodes.step2.status = "ready";
        if (engineId === "event-sourced-pin") {
          eventLog.push({ type: "StepCompleted", step: "step2", epoch: runEpoch, text: res2.text });
        }
        notify();
        await maybeJoin();
      },
      (err) => {
        if (err && err.name === "AbortError") {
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

  /**
   * Public trigger that respects WICG concurrency operators when `wicg-observable` is active.
   * @param {string} nextContext
   * @param {{ jitter?: boolean }} [opts]
   */
  const updateContext = async (nextContext, opts = {}) => {
    if (engineId === "wicg-observable") {
      if (wicgOperator === "exhaustMap") {
        if (exhaustBusy) {
          metrics.dropped += 1;
          emitLog("operator:exhaust-drop", { text: nextContext });
          notify();
          return;
        }
        exhaustBusy = true;
        try {
          await executeContextRun(nextContext, opts);
        } finally {
          exhaustBusy = false;
        }
        return;
      }
      if (wicgOperator === "concatMap") {
        concatQueue = concatQueue.then(() => executeContextRun(nextContext, opts));
        await concatQueue;
        return;
      }
    }
    await executeContextRun(nextContext, opts);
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
    if (engineId === "event-sourced-pin") {
      eventLog.push({ type: "HumanPinned", step: "step1", text: manualText });
    }
    emitLog("human:pinned-step1", { text: manualText });
    notify();
  };

  /**
   * Resolve a Step 1 pin conflict in `event-sourced-pin`.
   * @param {"keep-human" | "accept-model" | "merge"} resolution
   */
  const resolveStep1Conflict = (resolution) => {
    const proposal = nodes.step1.pendingProposal ?? "";
    let resolvedText = nodes.step1.text;
    if (resolution === "accept-model") {
      resolvedText = proposal || nodes.step1.text;
      nodes.step1.pinned = false;
      nodes.step1.source = "model";
    } else if (resolution === "merge") {
      resolvedText = `${nodes.step1.text} || ${proposal}`;
      nodes.step1.pinned = true;
      nodes.step1.source = "human";
    }
    nodes.step1.text = resolvedText;
    nodes.step1.status = "ready";
    nodes.step1.pendingProposal = null;
    eventLog.push({ type: "ConflictResolved", step: "step1", resolution, resolvedText });
    emitLog("conflict:resolved", { resolution });
    notify();
  };

  /**
   * Switch active engine live without losing current input context.
   * @param {string} nextEngine
   */
  const setEngine = (nextEngine) => {
    if (!ENGINE_DEFS[/** @type {keyof typeof ENGINE_DEFS} */ (nextEngine)]) return;
    controllers.forEach((ac) => ac.abort("engine switched"));
    controllers.clear();
    engineId = nextEngine;
    emitLog("engine:switched", { engineId });
    notify();
  };

  return {
    getSnapshot,
    setEngine,
    /** @param {"switchMap" | "exhaustMap" | "concatMap" | "mergeMap"} op */
    setWicgOperator: (op) => {
      wicgOperator = op;
      notify();
    },
    /** @param {(spec: any, opts?: any) => Promise<any>} fn */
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
    replayAtCursor: (/** @type {number} */ cursor) => reducePromptEvents(eventLog, cursor),
  };
}
