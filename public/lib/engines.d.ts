export type EngineId =
  | "naive-effect"
  | "async-resource"
  | "wicg-observable"
  | "salsa-cutoff"
  | "collection-ivm"
  | "event-sourced-pin";

export type WicgOperator = "switchMap" | "exhaustMap" | "concatMap" | "mergeMap";

export interface EngineDef {
  id: EngineId;
  name: string;
  tagline: string;
  mechanism: string;
  scalesWhere: string[];
  breaksWhere: string[];
  codeSnippet: string;
}

export interface TortureTestDef {
  id: string;
  label: string;
  summary: string;
}

export interface TortureMetrics {
  calls: number;
  completed: number;
  aborted: number;
  dropped: number;
  cutoffHits: number;
  glitches: number;
  raceCorruptions: number;
  coldBootUndefinedCalls: number;
  humanEditsLost: number;
  rowComputes: number;
  reusedRows: number;
  estTokens: number;
}

export interface TortureResult {
  engineId: EngineId;
  testId: string;
  wicgOperator?: WicgOperator;
  metrics: TortureMetrics;
  finalOutput: string;
  passed: boolean;
  replayVerified: boolean;
  eventLog: unknown[];
  logs: Array<{ ts: number; engineId: string; testId: string; event: string; detail?: unknown }>;
}

export declare const ENGINE_IDS: readonly EngineId[];
export declare const TORTURE_TESTS: TortureTestDef[];
export declare const ENGINE_DEFS: Record<EngineId, EngineDef>;

export declare function stableStringify(value: unknown): string;
export declare function canonicalHash(value: unknown): string;
export declare function normalizeSemanticText(raw: string): string;
export declare function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<boolean>;
export declare function runDeterministicPromptStep(
  spec: {
    step: string;
    input: string;
    prompt?: string;
    latencyMs?: number;
    jitterSeed?: number;
    epoch?: number;
    rowKey?: string | null;
  },
  opts?: { signal?: AbortSignal; onDelta?: (chunk: string) => void }
): Promise<{
  step: string;
  epoch: number;
  rowKey: string | null;
  text: string;
  schema: Record<string, unknown>;
  schemaHash: string;
  tokens: number;
  latencyMs: number;
  jitterSeed: number;
}>;

export declare class MiniObservable {
  constructor(
    subscribeFn: (
      observer: { next: (v: unknown) => void; error: (e: unknown) => void; complete: () => void },
      signal: AbortSignal
    ) => void | (() => void)
  );
  static fromEventTarget(
    target: EventTarget | null | undefined,
    eventName: string,
    completeEventName?: string
  ): MiniObservable;
  subscribe(
    observerOrFn:
      | { next?: (v: unknown) => void; error?: (e: unknown) => void; complete?: () => void }
      | ((v: unknown) => void),
    options?: { signal?: AbortSignal }
  ): { unsubscribe: () => void };
  filter(predicate: (value: unknown) => boolean): MiniObservable;
  debounceTime(ms: number): MiniObservable;
  applyConcurrency(
    operator: WicgOperator,
    projectAsync: (value: unknown, signal: AbortSignal) => Promise<unknown>,
    hooks?: { onAbort?: (value: unknown) => void; onDrop?: (value: unknown) => void }
  ): MiniObservable;
}

export declare function runTortureTest(
  engineId: EngineId | string,
  testId: string,
  options?: {
    wicgOperator?: WicgOperator;
    debounceMs?: number;
    executor?: (spec: unknown, opts?: { signal?: AbortSignal; onDelta?: (chunk: string) => void }) => Promise<unknown>;
    onLog?: (entry: { ts: number; engineId: string; testId: string; event: string; detail?: unknown }) => void;
  }
): Promise<TortureResult>;

export declare function reducePromptEvents(events: unknown[], cursor?: number): {
  epoch: number;
  input: string;
  steps: Record<
    string,
    {
      value: string;
      source: "none" | "model" | "human";
      pinned: boolean;
      status: string;
      pendingProposal: string | null;
    }
  >;
};

export declare function createSpecToPrdSession(config?: {
  engineId?: EngineId | string;
  wicgOperator?: WicgOperator;
  executor?: (spec: unknown, opts?: { signal?: AbortSignal; onDelta?: (chunk: string) => void }) => Promise<unknown>;
  onStateChange?: (snapshot: unknown) => void;
  onLog?: (entry: unknown) => void;
}): {
  getSnapshot: () => any;
  setEngine: (nextEngine: EngineId | string) => void;
  setWicgOperator: (op: WicgOperator) => void;
  setExecutor: (fn: (spec: unknown, opts?: unknown) => Promise<unknown>) => void;
  setTiming: (cfg: { latencyMs?: number; diamondSkewMs?: number; jitterEnabled?: boolean }) => void;
  updateContext: (nextContext: string, opts?: { jitter?: boolean }) => Promise<void>;
  updateFeatureRow: (rowId: string, newDetail: string) => Promise<void>;
  pinStep1: (manualText: string) => void;
  resolveStep1Conflict: (resolution: "keep-human" | "accept-model" | "merge") => void;
  replayAtCursor: (cursor: number) => ReturnType<typeof reducePromptEvents>;
};
