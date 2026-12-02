import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ENGINE_CAPABILITIES,
  ENGINE_IDS,
  TORTURE_TESTS,
  canonicalHash as clientCanonicalHash,
  createEngineAdapter,
  createSpecToPrdSession,
  derivePromptOutput as clientDerivePromptOutput,
  reducePromptEvents,
  runDeadlockFuzzCheck,
  runTortureTest,
} from "../public/lib/engines.js";
import {
  canonicalHash as workerCanonicalHash,
  derivePromptOutput as workerDerivePromptOutput,
  handlePromptStep,
} from "../src/prompt-step.ts";
import worker from "../src/worker.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("1. naive-effect exhibits undefined cold-boot firing, diamond glitch, race overwrite, and human-edit loss", async () => {
  const coldBoot = await runTortureTest("naive-effect", "cold-boot");
  assert.ok(coldBoot.metrics.coldBootUndefinedCalls >= 1, "expected undefined calls on cold boot");
  assert.equal(coldBoot.passed, false);

  const burst = await runTortureTest("naive-effect", "rapid-burst");
  assert.ok(burst.metrics.raceCorruptions >= 1, "expected out-of-order race corruption");
  assert.equal(burst.passed, false);

  const diamond = await runTortureTest("naive-effect", "diamond");
  assert.ok(diamond.metrics.glitches >= 1, "expected diamond glitch on unequal branch latency");
  assert.equal(diamond.passed, false);

  const humanPin = await runTortureTest("naive-effect", "human-pin");
  assert.ok(humanPin.metrics.humanEditsLost >= 1, "expected human edit overwrite");
  assert.equal(humanPin.passed, false);
});

test("2. async-resource achieves 0 glitches, 0 race corruptions, and >= 3 aborts on 5-edit burst", async () => {
  const burst = await runTortureTest("async-resource", "rapid-burst");
  assert.equal(burst.metrics.raceCorruptions, 0);
  assert.ok(burst.metrics.aborted >= 3, `expected >= 3 aborts, got ${burst.metrics.aborted}`);
  assert.equal(burst.passed, true);

  const diamond = await runTortureTest("async-resource", "diamond");
  assert.equal(diamond.metrics.glitches, 0);
  assert.equal(diamond.passed, true);

  const coldBoot = await runTortureTest("async-resource", "cold-boot");
  assert.equal(coldBoot.metrics.coldBootUndefinedCalls, 0);
  assert.equal(coldBoot.passed, true);
});

test("3. wicg-observable distinguishes switchMap, exhaustMap, and concatMap via MiniObservable", async () => {
  const switchRes = await runTortureTest("wicg-observable", "rapid-burst", {
    wicgOperator: "switchMap",
  });
  const exhaustRes = await runTortureTest("wicg-observable", "rapid-burst", {
    wicgOperator: "exhaustMap",
  });
  const concatRes = await runTortureTest("wicg-observable", "rapid-burst", {
    wicgOperator: "concatMap",
  });

  // switchMap aborts superseded in-flight runs and delivers latest v5
  assert.ok(switchRes.metrics.aborted >= 3, `switchMap aborts=${switchRes.metrics.aborted}`);
  assert.equal(switchRes.metrics.raceCorruptions, 0);
  assert.match(switchRes.finalOutput, /spec-v5/);

  // exhaustMap drops intermediate burst events while first run is active
  assert.equal(exhaustRes.metrics.aborted, 0);
  assert.ok(exhaustRes.metrics.dropped >= 3, `exhaustMap dropped=${exhaustRes.metrics.dropped}`);
  assert.equal(exhaustRes.metrics.completed, 1);
  assert.match(exhaustRes.finalOutput, /spec-v1/);

  // concatMap queues all 5 edits sequentially with zero aborts and zero drops
  assert.equal(concatRes.metrics.aborted, 0);
  assert.equal(concatRes.metrics.dropped, 0);
  assert.equal(concatRes.metrics.completed, 5);
  assert.equal(concatRes.metrics.raceCorruptions, 0);
  assert.match(concatRes.finalOutput, /spec-v5/);

  // Optional debounce collapses rapid 10ms-spaced burst into a single call
  const debouncedRes = await runTortureTest("wicg-observable", "rapid-burst", {
    wicgOperator: "switchMap",
    debounceMs: 30,
  });
  assert.equal(debouncedRes.metrics.calls, 1);
  assert.equal(debouncedRes.metrics.aborted, 0);
  assert.match(debouncedRes.finalOutput, /spec-v5/);

  // Tab 2 session uses MiniObservable for wicg-observable (exhaustMap drops concurrent trigger)
  const obsSession = createSpecToPrdSession({ engineId: "wicg-observable", wicgOperator: "exhaustMap" });
  obsSession.setTiming({ latencyMs: 30, diamondSkewMs: 10 });
  assert.equal(obsSession.getSnapshot().usesMiniObservable, true);
  const firstRun = obsSession.updateContext("First context run");
  const droppedRun = obsSession.updateContext("Second context dropped while busy");
  await Promise.all([firstRun, droppedRun]);
  assert.equal(obsSession.getSnapshot().metrics.dropped, 1);
  obsSession.dispose();
});

test("4. salsa-cutoff achieves cutoffHits >= 1 on identical-schema wording jitter", async () => {
  const jitter = await runTortureTest("salsa-cutoff", "jitter");
  assert.ok(jitter.metrics.cutoffHits >= 1, `expected cutoffHits >= 1, got ${jitter.metrics.cutoffHits}`);
  assert.equal(jitter.passed, true);

  // Contrast with naive-effect having 0 early cutoffs
  const naiveJitter = await runTortureTest("naive-effect", "jitter");
  assert.equal(naiveJitter.metrics.cutoffHits, 0);
  assert.ok(jitter.metrics.calls < naiveJitter.metrics.calls);
});

test("5. collection-ivm executes only 1 row compute (+ rollup) on a single-row edit in a 10-row list", async () => {
  const ivm = await runTortureTest("collection-ivm", "list-ivm");
  assert.equal(ivm.metrics.rowComputes, 1);
  assert.equal(ivm.metrics.calls, 2);
  assert.equal(ivm.metrics.reusedRows, 9);
  assert.equal(ivm.passed, true);

  const baseline = await runTortureTest("async-resource", "list-ivm");
  assert.equal(baseline.metrics.rowComputes, 10);
  assert.equal(baseline.metrics.calls, 11);
});

test("6. event-sourced-pin preserves manual edits (humanEditsLost === 0) and replays identically", async () => {
  const pinRes = await runTortureTest("event-sourced-pin", "human-pin");
  assert.equal(pinRes.metrics.humanEditsLost, 0);
  assert.equal(pinRes.replayVerified, true);
  assert.equal(pinRes.passed, true);
  assert.ok(pinRes.eventLog.length >= 5);

  const replayA = reducePromptEvents(pinRes.eventLog);
  const replayB = reducePromptEvents([...pinRes.eventLog]);
  assert.deepEqual(replayA, replayB);
  assert.equal(replayA.steps.step1.status, "conflict");
  assert.equal(replayA.steps.step1.pinned, true);
});

test("7. Engine 7 (composed-reference) passes all 6/6 torture hazards with 0 glitches, races, or lost pins", async () => {
  assert.ok(ENGINE_IDS.includes("composed-reference"));
  let passCount = 0;
  for (const t of TORTURE_TESTS) {
    const res = await runTortureTest("composed-reference", t.id);
    assert.equal(res.passed, true, `composed-reference failed torture test ${t.id}`);
    assert.equal(res.metrics.glitches, 0, `unexpected glitch in ${t.id}`);
    assert.equal(res.metrics.raceCorruptions, 0, `unexpected race in ${t.id}`);
    assert.equal(res.metrics.humanEditsLost, 0, `unexpected lost human edit in ${t.id}`);
    passCount += 1;
  }
  assert.equal(passCount, 6);
});

test("8. Engine 7 (composed-reference) deadlock/livelock fuzz check settles cleanly under interleaved operations", async () => {
  const fuzz = await runDeadlockFuzzCheck("composed-reference", { timeoutMs: 4000 });
  assert.equal(fuzz.deadlocked, false, "composed-reference deadlocked under interleaved edits");
  assert.equal(fuzz.livelocked, false, "composed-reference livelocked under interleaved edits");
  assert.equal(fuzz.nodesSettled, true, `expected terminal node states, got ${JSON.stringify(fuzz.nodeStatuses)}`);
  assert.equal(fuzz.replayDeterministic, true, "event log replay must be deterministic");
  assert.equal(fuzz.metrics.glitches, 0);
  assert.equal(fuzz.metrics.raceCorruptions, 0);
  assert.equal(fuzz.metrics.humanEditsLost, 0);
  assert.ok(fuzz.metrics.cutoffHits >= 1, `expected cutoffHits >= 1, got ${fuzz.metrics.cutoffHits}`);
  assert.ok(fuzz.metrics.reusedRows >= 5, `expected reusedRows >= 5, got ${fuzz.metrics.reusedRows}`);
  assert.equal(fuzz.passed, true);
});

test("9. Composable adapter contract holds across all 7 engines and shared prompt-step-core matches Worker", () => {
  assert.equal(ENGINE_IDS.length, 7);

  for (const id of ENGINE_IDS) {
    const adapter = createEngineAdapter(id);
    assert.equal(adapter.id, id);
    assert.deepEqual(adapter.capabilities, ENGINE_CAPABILITIES[id]);
    assert.equal(typeof adapter.createStreamChannel, "function");
    assert.equal(typeof adapter.createJoinGate, "function");
    assert.equal(typeof adapter.createCutoffVerifier, "function");
    assert.equal(typeof adapter.createCollectionStore, "function");
    assert.equal(typeof adapter.createPinStore, "function");
    assert.equal(typeof adapter.runColdBootGraph, "function");
  }

  // Verify Worker and Client share exact canonical derivation from prompt-step-core.js
  assert.equal(clientCanonicalHash, workerCanonicalHash);
  assert.equal(clientDerivePromptOutput, workerDerivePromptOutput);
  const sample = {
    step: "step1",
    prompt: "Please build offline-first P0 audit search!",
    input: "Please build offline-first P0 audit search!",
    latencyMs: 25,
    jitterSeed: 1,
    epoch: 3,
    rowKey: null,
    mode: "step",
  };
  assert.deepEqual(clientDerivePromptOutput(sample), workerDerivePromptOutput(sample));

  // Verify runTortureTest and createSpecToPrdSession contain zero hardcoded `engineId ===` branching
  const enginesSrc = fs.readFileSync(path.join(ROOT, "public/lib/engines.js"), "utf8");
  const tortureSection = enginesSrc.slice(enginesSrc.indexOf("export async function runTortureTest"));
  assert.equal(/\bengineId\s*===/.test(tortureSection), false, "engines.js must not branch on engineId === in harness/session");
  assert.equal(/\bengineId\s*!==/.test(tortureSection), false, "engines.js must not branch on engineId !== in harness/session");
});

test("10. Worker POST /api/prompt-step streams valid NDJSON and stops on AbortSignal", async () => {
  // Full stream case
  const reqFull = new Request("https://example.test/api/prompt-step", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      step: "step1",
      input: "Build offline-first P0 audit search",
      latencyMs: 30,
      jitterSeed: 1,
      epoch: 4,
    }),
  });
  const resFull = await handlePromptStep(reqFull);
  assert.equal(resFull.status, 200);
  assert.match(resFull.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const textFull = await resFull.text();
  const frames = textFull
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(frames[0].type, "start");
  assert.ok(frames.some((f) => f.type === "delta"));
  const doneFrame = frames.at(-1);
  assert.equal(doneFrame.type, "done");
  assert.equal(doneFrame.epoch, 4);
  assert.ok(typeof doneFrame.schemaHash === "string" && doneFrame.schemaHash.length === 16);

  // AbortSignal cancellation case
  const ac = new AbortController();
  const reqAbort = new Request("https://example.test/api/prompt-step", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      step: "step-slow",
      input: "Long latency step",
      latencyMs: 600,
      epoch: 9,
    }),
    signal: ac.signal,
  });

  const resAbort = await handlePromptStep(reqAbort);
  assert.equal(resAbort.status, 200);
  const reader = resAbort.body.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);

  ac.abort("user superseded");
  const decoder = new TextDecoder();
  let collected = decoder.decode(firstChunk.value);
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    collected += decoder.decode(next.value);
  }
  const abortFrames = collected
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.ok(
    !abortFrames.some((f) => f.type === "done"),
    "aborted stream must stop before emitting done frame"
  );
});

test("11. Worker GET / and static assets apply strict CSP, no-cache headers, and route API cleanly", async () => {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  const fakeEnv = {
    ASSETS: {
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname.endsWith(".css")) {
          return new Response("body{}", { status: 200, headers: { "Content-Type": "text/css" } });
        }
        if (pathname.endsWith(".js")) {
          return new Response("export {};", { status: 200, headers: { "Content-Type": "text/javascript" } });
        }
        return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    },
  };
  const resp = await worker.fetch(new Request("https://example.test/"), fakeEnv, /** @type {any} */ ({}));
  assert.equal(resp.status, 200);
  const csp = resp.headers.get("Content-Security-Policy") ?? "";
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'self' https:\/\/aifoc\.us https:\/\/\*\.aifoc\.us http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*/);
  assert.equal(resp.headers.get("Cache-Control"), "no-cache");
  assert.equal(resp.headers.get("X-Frame-Options"), null);

  for (const assetPath of [
    "/index.html",
    "/styles.css",
    "/app.js",
    "/lib/prompt-step-core.js",
    "/lib/engines.js",
    "/lib/syntax-highlight.js",
  ]) {
    const assetResp = await worker.fetch(new Request(`https://example.test${assetPath}`), fakeEnv, /** @type {any} */ ({}));
    assert.equal(assetResp.status, 200);
    assert.equal(assetResp.headers.get("Cache-Control"), "no-cache", `Expected no-cache for ${assetPath}`);
    assert.equal(assetResp.headers.get("X-Frame-Options"), null);
    assert.equal(assetResp.headers.get("X-Content-Type-Options"), "nosniff");
  }

  const healthResp = await worker.fetch(new Request("https://example.test/api/health"), fakeEnv, /** @type {any} */ ({}));
  assert.equal(healthResp.status, 200);
  const healthJson = await healthResp.json();
  assert.equal(healthJson.ok, true);
});

test("12. Spec-to-PRD 5-node session executes IVM single-row updates, pin resolution, and Engine 7 composition", async () => {
  const session = createSpecToPrdSession({ engineId: "collection-ivm" });
  session.setTiming({ latencyMs: 10, diamondSkewMs: 10 });
  await session.updateContext("Offline search app with P0 compliance");
  const beforeCalls = session.getSnapshot().metrics.calls;
  await session.updateFeatureRow("feat-2", "Updated conflict merge UI");
  const afterSnap = session.getSnapshot();
  assert.equal(afterSnap.metrics.calls - beforeCalls, 2);
  assert.equal(afterSnap.metrics.reusedRows, 5);

  session.setEngine("event-sourced-pin");
  session.pinStep1("Pinned human spec line");
  await session.updateContext("Offline search app with P0 compliance and export");
  assert.equal(session.getSnapshot().nodes.step1.status, "conflict");
  assert.equal(session.getSnapshot().nodes.step1.text, "Pinned human spec line");
  session.resolveStep1Conflict("keep-human");
  assert.equal(session.getSnapshot().nodes.step1.status, "ready");

  session.setEngine("composed-reference");
  assert.equal(session.getSnapshot().usesMiniObservable, true);
  session.resolveStep1Conflict("accept-model");
  await session.updateContext("Offline search app with P0 compliance");
  const cutBefore = session.getSnapshot().metrics.cutoffHits;
  await session.updateContext("Please offline search app with P0 compliance!", { jitter: true });
  assert.ok(session.getSnapshot().metrics.cutoffHits > cutBefore, "Engine 7 should early-cutoff paraphrase jitter");
  session.dispose();
});

test("13. Static security, CSP, responsive diagram, dark mode, embed bridge, and plain-language invariants hold", () => {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "public/styles.css"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");

  // Strict CSP HTML invariants
  assert.equal(/\sstyle\s*=/.test(html), false, "HTML must contain zero inline style attributes");
  assert.equal(/<style[\s>]/i.test(html), false, "HTML must contain zero <style> tags");
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, "HTML must contain zero inline <script> tags");
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, "HTML must contain zero inline on*= handlers");
  assert.equal(/\bsrcdoc\s*=/i.test(html), false, "HTML must contain zero srcdoc attributes");

  // External target="_blank" links must include rel="noopener noreferrer"
  const blankLinks = html.match(/<a\b[^>]*target="_blank"[^>]*>/gi) ?? [];
  assert.ok(blankLinks.length > 0);
  for (const tag of blankLinks) {
    assert.match(tag, /rel="noopener noreferrer"/i, `Missing rel="noopener noreferrer" on ${tag}`);
  }

  // Responsive @container arch-diagram: zero <text> inside any <svg>
  const svgs = html.match(/<svg\b[\s\S]*?<\/svg>/gi) ?? [];
  for (const svg of svgs) {
    assert.equal(/<text\b/i.test(svg), false, "SVGs must be decorative arrows only with zero <text> elements");
  }
  assert.match(css, /container:\s*arch-diagram\s*\/\s*inline-size/);
  assert.match(css, /@container\s+arch-diagram/);

  // Dark mode + embed compact mode + height bridge + default live Worker
  assert.match(css, /color-scheme:\s*light dark/);
  assert.match(css, /light-dark\(/);
  assert.match(css, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.match(css, /:root\[data-embed="1"\]/);
  assert.match(appJs, /aifocus:lab-height/);
  assert.match(appJs, /ResizeObserver/);
  assert.match(appJs, /lastRenderedTradeoffEngineId/);
  assert.match(html, /<option value="worker" selected>/);

  // Zero unsafe DOM/script sinks
  const unsafeSinkRe =
    /\b(innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|createContextualFragment|document\.write|eval)\b|\bnew\s+Function\b|\bsrcdoc\b/;
  for (const rel of [
    "public/app.js",
    "public/lib/prompt-step-core.js",
    "public/lib/engines.js",
    "public/lib/syntax-highlight.js",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(unsafeSinkRe.test(src), false, `${rel} must contain zero unsafe HTML/script sinks`);
  }

  // Zero anthropomorphism across all source and documentation files
  const bannedWords = /\b(thinks|believes|knows|understands|wants|learns|remembers|brain)\b/i;
  for (const rel of [
    "public/index.html",
    "public/app.js",
    "public/lib/prompt-step-core.js",
    "public/lib/engines.js",
    "src/worker.ts",
    "src/prompt-step.ts",
    "README.md",
  ]) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const match = content.match(bannedWords);
    assert.equal(match, null, `${rel} contains anthropomorphic term: ${match?.[0]}`);
  }
});
