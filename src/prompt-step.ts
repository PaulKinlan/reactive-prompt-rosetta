export interface PromptStepParams {
  step: string;
  prompt: string;
  input: string;
  latencyMs: number;
  jitterSeed: number;
  epoch: number;
  rowKey: string | null;
  mode: string;
}

export interface PromptSchema {
  step: string;
  subject: string;
  keywords: string[];
  priority: "P0" | "P1" | "P2";
  constraints: string[];
  rowKey: string | null;
}

export interface PromptStepResult {
  step: string;
  epoch: number;
  rowKey: string | null;
  text: string;
  schema: PromptSchema;
  schemaHash: string;
  tokens: number;
  latencyMs: number;
  jitterSeed: number;
}

const STOP_PHRASES = /\b(please|kindly|briefly|just|actually|basically|maybe|could you|can you)\b/gi;

/**
 * Deterministic 64-bit FNV-1a hex fingerprint over canonical sorted JSON.
 */
export function canonicalHash(value: unknown): string {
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

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

/**
 * Normalize cosmetic wording jitter so minor punctuation/filler differences
 * hash to the same canonical prompt schema.
 */
export function normalizeSemanticText(raw: string): string {
  return raw
    .replace(STOP_PHRASES, " ")
    .replace(/[!?.:,;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function derivePromptOutput(params: PromptStepParams): PromptStepResult {
  const sourceText = params.input || params.prompt || "empty";
  const normalized = normalizeSemanticText(sourceText);
  const tokensList = normalized.split(" ").filter((t) => t.length >= 2);
  const uniqueKeywords = Array.from(new Set(tokensList)).slice(0, 6);

  const priority: "P0" | "P1" | "P2" =
    normalized.includes("critical") || normalized.includes("p0") || normalized.includes("offline")
      ? "P0"
      : normalized.includes("p2") || normalized.includes("optional")
        ? "P2"
        : "P1";

  const constraints: string[] = [];
  if (normalized.includes("offline")) constraints.push("offline-first");
  if (normalized.includes("local") || normalized.includes("device")) constraints.push("on-device");
  if (normalized.includes("soc2") || normalized.includes("compliance") || normalized.includes("audit")) {
    constraints.push("audit-trail");
  }
  if (normalized.includes("latency") || normalized.includes("fast")) constraints.push("bounded-latency");
  if (constraints.length === 0) constraints.push("standard-sla");

  const subject = uniqueKeywords.slice(0, 3).join("-") || "general-spec";

  const schema: PromptSchema = {
    step: params.step,
    subject,
    keywords: uniqueKeywords,
    priority,
    constraints,
    rowKey: params.rowKey,
  };
  const schemaHash = canonicalHash(schema);

  const jitterVariants = [
    "Extracted deterministic structure",
    "Synthesized normalized specification",
    "Compiled structured analysis",
    "Generated canonical stage summary",
  ];
  const jitterIndex = Math.abs(Math.trunc(params.jitterSeed)) % jitterVariants.length;
  const opener = jitterVariants[jitterIndex];
  const suffix = params.jitterSeed % 2 === 1 ? " [variant-b]" : "";

  const text =
    `[${params.step}#e${params.epoch}] ${opener} for ${subject} ` +
    `(priority=${priority}, constraints=${constraints.join(",")}, ` +
    `terms=${uniqueKeywords.join("|") || "none"})${suffix}.`;

  const estTokens = Math.max(18, Math.ceil((sourceText.length + text.length) / 4));

  return {
    step: params.step,
    epoch: params.epoch,
    rowKey: params.rowKey,
    text,
    schema,
    schemaHash,
    tokens: estTokens,
    latencyMs: params.latencyMs,
    jitterSeed: params.jitterSeed,
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<boolean> {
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

export function createPromptStepStream(
  params: PromptStepParams,
  signal?: AbortSignal | null
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const internalCancel = new AbortController();

  const onExternalAbort = () => {
    internalCancel.abort(signal?.reason ?? new DOMException("Aborted", "AbortError"));
  };
  if (signal) {
    if (signal.aborted) {
      internalCancel.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const mergedSignal = internalCancel.signal;
      const cleanup = () => {
        signal?.removeEventListener("abort", onExternalAbort);
      };

      const enqueueLine = (obj: unknown): boolean => {
        if (mergedSignal.aborted) return false;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
          return true;
        } catch {
          return false;
        }
      };

      try {
        if (mergedSignal.aborted) {
          controller.close();
          return;
        }

        const result = derivePromptOutput(params);
        const mid = Math.ceil(result.text.length / 2);
        const chunkA = result.text.slice(0, mid);
        const chunkB = result.text.slice(mid);
        const chunkDelay = Math.max(0, Math.floor(params.latencyMs / 3));

        if (
          !enqueueLine({
            type: "start",
            step: result.step,
            epoch: result.epoch,
            rowKey: result.rowKey,
            latencyMs: result.latencyMs,
            jitterSeed: result.jitterSeed,
            ts: Date.now(),
          })
        ) {
          return;
        }

        if (!(await sleepAbortable(chunkDelay, mergedSignal))) {
          try {
            controller.close();
          } catch {
            // Stream already closed or cancelled
          }
          return;
        }

        if (
          !enqueueLine({
            type: "delta",
            step: result.step,
            epoch: result.epoch,
            chunkIndex: 0,
            chunk: chunkA,
            tokens: Math.ceil(result.tokens / 2),
          })
        ) {
          return;
        }

        if (!(await sleepAbortable(chunkDelay, mergedSignal))) {
          try {
            controller.close();
          } catch {
            // Stream already closed or cancelled
          }
          return;
        }

        if (
          !enqueueLine({
            type: "delta",
            step: result.step,
            epoch: result.epoch,
            chunkIndex: 1,
            chunk: chunkB,
            tokens: Math.floor(result.tokens / 2),
          })
        ) {
          return;
        }

        const remaining = Math.max(0, params.latencyMs - chunkDelay * 2);
        if (!(await sleepAbortable(remaining, mergedSignal))) {
          try {
            controller.close();
          } catch {
            // Stream already closed or cancelled
          }
          return;
        }

        enqueueLine({
          type: "done",
          ...result,
        });
        try {
          controller.close();
        } catch {
          // Stream already closed or cancelled
        }
      } finally {
        cleanup();
      }
    },
    cancel() {
      internalCancel.abort(new DOMException("Stream cancelled", "AbortError"));
      signal?.removeEventListener("abort", onExternalAbort);
    },
  });
}

export function parsePromptStepParams(url: URL, body: Record<string, unknown> | null): PromptStepParams {
  const qLatency = url.searchParams.get("latencyMs");
  const qJitter = url.searchParams.get("jitterSeed");
  const qEpoch = url.searchParams.get("epoch");
  const qStep = url.searchParams.get("step");
  const qRowKey = url.searchParams.get("rowKey");
  const qMode = url.searchParams.get("mode");

  const rawLatency = Number(body?.latencyMs ?? qLatency ?? 120);
  const latencyMs = Number.isFinite(rawLatency) ? Math.min(4000, Math.max(0, Math.round(rawLatency))) : 120;

  const rawJitter = Number(body?.jitterSeed ?? qJitter ?? 0);
  const jitterSeed = Number.isFinite(rawJitter) ? Math.trunc(rawJitter) : 0;

  const rawEpoch = Number(body?.epoch ?? qEpoch ?? 1);
  const epoch = Number.isFinite(rawEpoch) && rawEpoch >= 0 ? Math.trunc(rawEpoch) : 1;

  const step = String(body?.step ?? qStep ?? "step").slice(0, 64);
  const prompt = String(body?.prompt ?? url.searchParams.get("prompt") ?? "").slice(0, 4000);
  const input = String(body?.input ?? url.searchParams.get("input") ?? prompt).slice(0, 4000);
  const rowKeyVal = body?.rowKey ?? qRowKey ?? null;
  const rowKey = rowKeyVal !== null && rowKeyVal !== undefined && String(rowKeyVal) !== ""
    ? String(rowKeyVal).slice(0, 64)
    : null;
  const mode = String(body?.mode ?? qMode ?? "step").slice(0, 32);

  return {
    step,
    prompt,
    input,
    latencyMs,
    jitterSeed,
    epoch,
    rowKey,
    mode,
  };
}

export async function handlePromptStep(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed; use POST" }, { status: 405 });
  }

  const url = new URL(request.url);
  let body: Record<string, unknown> | null = null;
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const parsed: unknown = await request.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      return Response.json({ error: "Invalid JSON request body" }, { status: 400 });
    }
  } else if (request.body) {
    const text = await request.text();
    if (text.trim().startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        return Response.json({ error: "Invalid JSON request body" }, { status: 400 });
      }
    } else if (text.trim().length > 0) {
      body = { prompt: text.trim(), input: text.trim() };
    }
  }

  const params = parsePromptStepParams(url, body);
  const stream = createPromptStepStream(params, request.signal);

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
