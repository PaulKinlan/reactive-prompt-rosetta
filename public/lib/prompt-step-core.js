// @ts-check
/**
 * Shared deterministic prompt-step core utilities used by both the Cloudflare Worker
 * (`src/prompt-step.ts`) and browser/Node reactive engines (`public/lib/engines.js`).
 */

/**
 * @typedef {{
 *   step: string,
 *   prompt?: string,
 *   input: string,
 *   latencyMs?: number,
 *   jitterSeed?: number,
 *   epoch?: number,
 *   rowKey?: string | null,
 *   mode?: string,
 * }} PromptStepInput
 */

/**
 * @typedef {{
 *   step: string,
 *   subject: string,
 *   keywords: string[],
 *   priority: "P0" | "P1" | "P2",
 *   constraints: string[],
 *   rowKey: string | null,
 * }} PromptSchema
 */

/**
 * @typedef {{
 *   step: string,
 *   epoch: number,
 *   rowKey: string | null,
 *   text: string,
 *   schema: PromptSchema,
 *   schemaHash: string,
 *   tokens: number,
 *   latencyMs: number,
 *   jitterSeed: number,
 * }} PromptStepResult
 */

export const STOP_PHRASES = /\b(please|kindly|briefly|just|actually|basically|maybe|could you|can you)\b/gi;

/**
 * Deterministic key-sorted JSON serialization.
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
 * Normalize cosmetic wording jitter so minor punctuation/filler differences
 * hash to the same canonical prompt schema.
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
 * Abort-aware sleep resolving to `false` when cancelled via `AbortSignal`.
 * @param {number} ms
 * @param {AbortSignal | null | undefined} [signal]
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
 * Derive a deterministic structured schema, canonical `schemaHash`, and prose variant
 * from normalized prompt input parameters.
 * @param {PromptStepInput} params
 * @returns {PromptStepResult}
 */
export function derivePromptOutput(params) {
  const latencyMs = Number.isFinite(params.latencyMs) ? Math.max(0, Number(params.latencyMs)) : 35;
  const jitterSeed = Number.isFinite(params.jitterSeed) ? Math.trunc(Number(params.jitterSeed)) : 0;
  const epoch = Number.isFinite(params.epoch) ? Math.trunc(Number(params.epoch)) : 1;
  const rowKey = params.rowKey ?? null;
  const sourceText = String(params.input || params.prompt || "empty");
  const normalized = normalizeSemanticText(sourceText);
  const tokensList = normalized.split(" ").filter((t) => t.length >= 2);
  const uniqueKeywords = Array.from(new Set(tokensList)).slice(0, 6);

  /** @type {"P0" | "P1" | "P2"} */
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

  const subject = uniqueKeywords.slice(0, 3).join("-") || "general-spec";

  /** @type {PromptSchema} */
  const schema = {
    step: params.step,
    subject,
    keywords: uniqueKeywords,
    priority,
    constraints,
    rowKey,
  };
  const schemaHash = canonicalHash(schema);

  const jitterVariants = [
    "Extracted deterministic structure",
    "Synthesized normalized specification",
    "Compiled structured analysis",
    "Generated canonical stage summary",
  ];
  const jitterIndex = Math.abs(jitterSeed) % jitterVariants.length;
  const opener = jitterVariants[jitterIndex];
  const suffix = jitterSeed % 2 === 1 ? " [variant-b]" : "";

  const text =
    `[${params.step}#e${epoch}] ${opener} for ${subject} ` +
    `(priority=${priority}, constraints=${constraints.join(",")}, ` +
    `terms=${uniqueKeywords.join("|") || "none"})${suffix}.`;

  const estTokens = Math.max(18, Math.ceil((sourceText.length + text.length) / 4));

  return {
    step: params.step,
    epoch,
    rowKey,
    text,
    schema,
    schemaHash,
    tokens: estTokens,
    latencyMs,
    jitterSeed,
  };
}
