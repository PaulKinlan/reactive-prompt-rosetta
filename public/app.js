// @ts-check
import {
  ENGINE_DEFS,
  ENGINE_IDS,
  TORTURE_TESTS,
  canonicalHash,
  createSpecToPrdSession,
  normalizeSemanticText,
  runDeadlockFuzzCheck,
  runDeterministicPromptStep,
  runTortureTest,
} from "./lib/engines.js";
import { highlightElement } from "./lib/syntax-highlight.js";

/**
 * Configure compact embed mode (?embed=1 or framed) and rAF-throttled ResizeObserver
 * height bridge for parent host pages.
 */
function setupEmbedModeAndHeightBridge() {
  let isFramed = false;
  try {
    isFramed = window.self !== window.top;
  } catch {
    isFramed = true;
  }
  const embedParam = new URLSearchParams(window.location.search).get("embed") === "1";
  if (embedParam || isFramed) {
    document.documentElement.dataset.embed = "1";
  }

  let rafPending = false;
  let lastPostedHeight = 0;

  const emitHeight = () => {
    rafPending = false;
    const height = Math.ceil(document.documentElement.scrollHeight);
    if (height === lastPostedHeight || height <= 0) return;
    lastPostedHeight = height;
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "aifocus:lab-height", height }, "*");
    }
  };

  const scheduleEmit = () => {
    if (rafPending) return;
    rafPending = true;
    window.requestAnimationFrame(emitHeight);
  };

  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(scheduleEmit);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
  }
  window.addEventListener("resize", scheduleEmit);
  scheduleEmit();

  return scheduleEmit;
}

/**
 * Helper to clear an element and append new child nodes via DOM APIs only.
 * @param {Element} el
 * @param {Node[]} nodes
 */
function replaceNodes(el, nodes) {
  el.replaceChildren(...nodes);
}

/**
 * Populate a <ul> element with <li> items safely via textContent.
 * @param {HTMLElement} ul
 * @param {string[]} items
 */
function renderBulletList(ul, items) {
  const nodes = items.map((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    return li;
  });
  replaceNodes(ul, nodes);
}

/** @type {WeakMap<HTMLElement, string[]>} */
const logBuffers = new WeakMap();

/**
 * Reset a dark <pre><code> log buffer cleanly.
 * @param {HTMLElement} codeEl
 */
function clearLogLines(codeEl) {
  logBuffers.set(codeEl, []);
  codeEl.textContent = "";
}

/**
 * Append a formatted line to a dark <pre><code> log buffer (capped at 120 lines)
 * and render syntax-highlighted wire tokens using DOM nodes only.
 * @param {HTMLElement} codeEl
 * @param {string} line
 */
function appendLogLine(codeEl, line) {
  let existing = logBuffers.get(codeEl);
  if (!existing) {
    const seed = codeEl.textContent ? codeEl.textContent.split("\n") : [];
    existing =
      seed.length === 1 && (seed[0].startsWith("Ready.") || seed[0].startsWith("Initializing "))
        ? []
        : seed;
    logBuffers.set(codeEl, existing);
  }
  existing.push(line);
  if (existing.length > 120) {
    existing.splice(0, existing.length - 120);
  }
  highlightElement(codeEl, existing.join("\n"), "wire");
  const pre = codeEl.parentElement;
  if (pre) {
    pre.scrollTop = pre.scrollHeight;
  }
}

/**
 * Check Chrome Built-in AI Prompt API (LanguageModel) availability.
 * @returns {Promise<{ supported: boolean, availability: string }>}
 */
async function detectChromeLanguageModel() {
  if (typeof globalThis === "undefined" || !("LanguageModel" in globalThis)) {
    return { supported: false, availability: "not-present" };
  }
  try {
    const lm = /** @type {any} */ (globalThis).LanguageModel;
    const availability = typeof lm.availability === "function" ? await lm.availability() : "unavailable";
    return { supported: availability !== "unavailable", availability: String(availability) };
  } catch {
    return { supported: false, availability: "error" };
  }
}

/**
 * Build a prompt-step executor for Live Worker (/api/prompt-step), Simulated Fast,
 * or Chrome Built-in AI (LanguageModel) with automatic Worker fallback.
 *
 * @param {"simulated" | "worker" | "chrome-ai"} mode
 * @param {(line: string) => void} wireLog
 * @returns {import("./lib/engines.js").PromptExecutor}
 */
function createBackendExecutor(mode, wireLog) {
  /** @type {import("./lib/engines.js").PromptExecutor} */
  const runWorkerStep = async (spec, opts = {}) => {
    const payload = {
      step: spec.step,
      input: spec.input,
      prompt: spec.input,
      latencyMs: spec.latencyMs ?? 120,
      jitterSeed: spec.jitterSeed ?? 0,
      epoch: spec.epoch ?? 1,
      rowKey: spec.rowKey ?? null,
      mode: spec.mode ?? "step",
    };
    wireLog(
      `[HTTP ->] POST /api/prompt-step step=${payload.step} epoch=${payload.epoch} rowKey=${payload.rowKey ?? "-"} latency=${payload.latencyMs}ms`
    );

    const response = await fetch("/api/prompt-step", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: opts.signal,
    });

    wireLog(
      `[HTTP <-] ${response.status} ${response.headers.get("content-type") ?? "unknown"}`
    );
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status} from /api/prompt-step`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let accumulated = "";
    /** @type {import("./lib/engines.js").PromptStepResult | null} */
    let finalFrame = null;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          const frame = JSON.parse(trimmed);
          if (frame.type === "delta") {
            accumulated += frame.chunk ?? "";
            opts.onDelta?.(accumulated);
            wireLog(`[NDJSON delta] step=${frame.step} chunk=${frame.chunkIndex} tokens=${frame.tokens}`);
          } else if (frame.type === "done") {
            finalFrame = frame;
            wireLog(
              `[NDJSON done] step=${frame.step} epoch=${frame.epoch} schemaHash=${frame.schemaHash} tokens=${frame.tokens}`
            );
          }
        }
      }
    } catch (err) {
      if (err && /** @type {any} */ (err).name === "AbortError") {
        wireLog(`[HTTP ABORT] step=${payload.step} epoch=${payload.epoch}`);
      }
      throw err;
    } finally {
      reader.releaseLock();
    }

    if (!finalFrame) {
      throw new DOMException("Stream ended before done frame", "AbortError");
    }
    return finalFrame;
  };

  /** @type {import("./lib/engines.js").PromptExecutor} */
  const runChromeAiStep = async (spec, opts = {}) => {
    const probe = await detectChromeLanguageModel();
    if (!probe.supported) {
      wireLog(
        `[LanguageModel] availability=${probe.availability}; falling back to POST /api/prompt-step`
      );
      return runWorkerStep(spec, opts);
    }

    const lm = /** @type {any} */ (globalThis).LanguageModel;
    /** @type {any} */
    let session = null;
    try {
      session = await lm.create({
        initialPrompts: [
          {
            role: "system",
            content:
              "Return concise JSON with keys summary, priority (P0|P1|P2), and constraints (string array).",
          },
        ],
      });
      const schemaConstraint = {
        type: "object",
        properties: {
          summary: { type: "string" },
          priority: { type: "string", enum: ["P0", "P1", "P2"] },
          constraints: { type: "array", items: { type: "string" } },
        },
        required: ["summary", "priority", "constraints"],
      };
      const promptText = `Step ${spec.step} (epoch ${spec.epoch ?? 1}): ${spec.input}`;
      wireLog(`[LanguageModel ->] promptStreaming step=${spec.step} epoch=${spec.epoch ?? 1}`);
      const stream = session.promptStreaming(promptText, {
        signal: opts.signal,
        responseConstraint: schemaConstraint,
      });
      let complete = "";
      for await (const chunk of stream) {
        complete += chunk;
        opts.onDelta?.(complete);
      }
      const parsed = JSON.parse(complete);
      const normalized = normalizeSemanticText(spec.input);
      const keywords = Array.from(new Set(normalized.split(" ").filter((w) => w.length >= 2))).slice(0, 6);
      const subject = keywords.slice(0, 3).join("-") || "general-spec";
      /** @type {import("./lib/engines.js").PromptStepResult["schema"]} */
      const schema = {
        step: spec.step,
        subject,
        keywords,
        priority: parsed.priority,
        constraints: Array.isArray(parsed.constraints) ? parsed.constraints : ["standard-sla"],
        rowKey: spec.rowKey ?? null,
      };
      const schemaHash = canonicalHash(schema);
      wireLog(`[LanguageModel <-] step=${spec.step} schemaHash=${schemaHash}`);
      return {
        step: spec.step,
        epoch: spec.epoch ?? 1,
        rowKey: spec.rowKey ?? null,
        text: `[LanguageModel ${spec.step}#e${spec.epoch ?? 1}] ${parsed.summary}`,
        schema,
        schemaHash,
        tokens: Math.max(20, Math.ceil(complete.length / 4)),
        latencyMs: spec.latencyMs ?? 0,
        jitterSeed: spec.jitterSeed ?? 0,
      };
    } catch (err) {
      if (err && /** @type {any} */ (err).name === "AbortError") {
        wireLog(`[LanguageModel ABORT] step=${spec.step}`);
        throw err;
      }
      wireLog(
        `[LanguageModel fallback] ${err instanceof Error ? err.message : String(err)} -> POST /api/prompt-step`
      );
      return runWorkerStep(spec, opts);
    } finally {
      if (session && typeof session.destroy === "function") {
        session.destroy();
      }
    }
  };

  if (mode === "worker") return runWorkerStep;
  if (mode === "chrome-ai") return runChromeAiStep;
  return async (spec, opts = {}) => runDeterministicPromptStep(spec, opts);
}

/**
 * Initialize Tab 1 + Tab 2 interactive UI.
 */
async function initApp() {
  const scheduleHeightEmit = setupEmbedModeAndHeightBridge();

  const chromeBadge = /** @type {HTMLElement} */ (document.getElementById("chrome-ai-badge"));
  const activeBackendPill = /** @type {HTMLElement} */ (document.getElementById("active-backend-pill"));

  const aiProbe = await detectChromeLanguageModel();
  if (aiProbe.supported) {
    chromeBadge.textContent = `LanguageModel: ${aiProbe.availability}`;
    chromeBadge.setAttribute("data-status", "ready");
  } else {
    chromeBadge.textContent = `LanguageModel: ${aiProbe.availability} (Worker fallback ready)`;
    chromeBadge.setAttribute("data-status", "idle");
  }

  // Tabs logic with WAI-ARIA keyboard support
  const tabButtons = /** @type {HTMLButtonElement[]} */ ([
    document.getElementById("tab-simple"),
    document.getElementById("tab-complex"),
  ]);
  const tabPanels = /** @type {HTMLElement[]} */ ([
    document.getElementById("panel-simple"),
    document.getElementById("panel-complex"),
  ]);

  /** @param {number} index */
  function activateTab(index) {
    tabButtons.forEach((btn, i) => {
      const selected = i === index;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.tabIndex = selected ? 0 : -1;
      tabPanels[i].hidden = !selected;
    });
    scheduleHeightEmit();
  }

  tabButtons.forEach((btn, idx) => {
    btn.addEventListener("click", () => activateTab(idx));
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        const nextIdx = (idx + 1) % tabButtons.length;
        activateTab(nextIdx);
        tabButtons[nextIdx].focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        activateTab(0);
        tabButtons[0].focus();
      } else if (e.key === "End") {
        e.preventDefault();
        activateTab(tabButtons.length - 1);
        tabButtons[tabButtons.length - 1].focus();
      }
    });
  });

  // =========================================================================
  // TAB 1: SIMPLE TESTS & 7x6 SCORECARD
  // =========================================================================
  const simpleWicgOp = /** @type {HTMLSelectElement} */ (/** @type {unknown} */ (document.getElementById("simple-wicg-op")));
  const simpleDebounceToggle = /** @type {HTMLInputElement} */ (document.getElementById("simple-debounce-toggle"));
  const simpleBackendSelect = /** @type {HTMLSelectElement} */ (/** @type {unknown} */ (document.getElementById("simple-backend-select")));
  const runAllBtn = /** @type {HTMLButtonElement} */ (document.getElementById("run-all-btn"));
  const runFuzzBtn = /** @type {HTMLButtonElement} */ (document.getElementById("run-fuzz-btn"));
  const fuzzStatusBar = /** @type {HTMLElement} */ (document.getElementById("fuzz-status-bar"));
  const fuzzStatusBadge = /** @type {HTMLElement} */ (document.getElementById("fuzz-status-badge"));
  const fuzzStatusSummary = /** @type {HTMLElement} */ (document.getElementById("fuzz-status-summary"));
  const tortureBtns = /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(".torture-btn"));
  const scorecardScope = /** @type {HTMLElement} */ (document.getElementById("scorecard-scope"));
  const scorecardBody = /** @type {HTMLElement} */ (document.getElementById("scorecard-body"));
  const codeEnginePills = /** @type {HTMLElement} */ (document.getElementById("code-engine-pills"));
  const engineCodeView = /** @type {HTMLElement} */ (document.getElementById("engine-code-view"));
  const simpleEngineHeading = /** @type {HTMLElement} */ (document.getElementById("simple-engine-heading"));
  const simpleEngineMechanism = /** @type {HTMLElement} */ (document.getElementById("simple-engine-mechanism"));
  const simpleScalesList = /** @type {HTMLElement} */ (document.getElementById("simple-scales-list"));
  const simpleBreaksList = /** @type {HTMLElement} */ (document.getElementById("simple-breaks-list"));
  const simpleWireLog = /** @type {HTMLElement} */ (document.getElementById("simple-wire-log"));

  /** @type {import("./lib/engines.js").EngineId} */
  let selectedCodeEngine = "composed-reference";

  /**
   * @typedef {{
   *   calls: number,
   *   aborted: number,
   *   cutoffOrReused: number,
   *   glitches: number,
   *   raceCorruptions: number,
   *   humanEditsLost: number,
   *   estTokens: number,
   *   statusText: string,
   *   statusKind: string,
   *   perTest: Record<string, "pass" | "fail" | "pending">,
   * }} ScorecardRow
   */

  /** @returns {Record<string, "pass" | "fail" | "pending">} */
  function createPendingPerTest() {
    /** @type {Record<string, "pass" | "fail" | "pending">} */
    const map = {};
    for (const t of TORTURE_TESTS) {
      map[t.id] = "pending";
    }
    return map;
  }

  /** @type {Record<string, ScorecardRow>} */
  const scorecardRows = {};
  for (const id of ENGINE_IDS) {
    scorecardRows[id] = {
      calls: 0,
      aborted: 0,
      cutoffOrReused: 0,
      glitches: 0,
      raceCorruptions: 0,
      humanEditsLost: 0,
      estTokens: 0,
      statusText: "pending",
      statusKind: "idle",
      perTest: createPendingPerTest(),
    };
  }

  /** @param {import("./lib/engines.js").EngineId} engineId */
  function renderEngineCodeViewer(engineId) {
    selectedCodeEngine = engineId;
    const def = ENGINE_DEFS[engineId];
    highlightElement(engineCodeView, def.codeSnippet, "js");
    simpleEngineHeading.textContent = `${def.name} (${def.id})`;
    simpleEngineMechanism.textContent = def.mechanism;
    renderBulletList(simpleScalesList, def.scalesWhere);
    renderBulletList(simpleBreaksList, def.breaksWhere);

    Array.from(codeEnginePills.children).forEach((el) => {
      const btn = /** @type {HTMLButtonElement} */ (el);
      const isSelected = btn.dataset.engineId === engineId;
      btn.setAttribute("aria-pressed", isSelected ? "true" : "false");
    });
    renderScorecard();
  }

  const pillButtons = ENGINE_IDS.map((id, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-pill";
    btn.dataset.engineId = id;
    btn.textContent = `${idx + 1}. ${ENGINE_DEFS[id].id}`;
    btn.addEventListener("click", () => renderEngineCodeViewer(id));
    return btn;
  });
  replaceNodes(codeEnginePills, pillButtons);

  function renderScorecard() {
    const trs = ENGINE_IDS.map((id) => {
      const row = scorecardRows[id];
      const def = ENGINE_DEFS[id];
      const tr = document.createElement("tr");
      if (id === selectedCodeEngine) tr.classList.add("is-selected");
      tr.addEventListener("click", () => renderEngineCodeViewer(id));

      const th = document.createElement("th");
      th.scope = "row";
      const strong = document.createElement("strong");
      strong.textContent = def.name;
      const small = document.createElement("div");
      small.textContent = def.id === "wicg-observable" ? `${def.id} (${simpleWicgOp.value})` : def.id;
      th.appendChild(strong);
      th.appendChild(small);
      tr.appendChild(th);

      const tdMatrix = document.createElement("td");
      const pillsWrap = document.createElement("div");
      pillsWrap.className = "matrix-pills";
      for (const test of TORTURE_TESTS) {
        const pill = document.createElement("span");
        pill.className = "matrix-pill";
        const state = row.perTest[test.id] ?? "pending";
        pill.dataset.result = state;
        pill.title = `${test.label}: ${state.toUpperCase()}`;
        pill.textContent = test.shortLabel;
        pillsWrap.appendChild(pill);
      }
      tdMatrix.appendChild(pillsWrap);
      tr.appendChild(tdMatrix);

      const numVals = [
        row.calls,
        row.aborted,
        row.cutoffOrReused,
        row.glitches,
        row.raceCorruptions,
        row.humanEditsLost,
        row.estTokens,
      ];
      for (const val of numVals) {
        const td = document.createElement("td");
        td.className = "num";
        td.textContent = String(val);
        tr.appendChild(td);
      }

      const tdStatus = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.setAttribute("data-status", row.statusKind);
      badge.textContent = row.statusText;
      tdStatus.appendChild(badge);
      tr.appendChild(tdStatus);

      return tr;
    });
    replaceNodes(scorecardBody, trs);
    scheduleHeightEmit();
  }

  let simpleBusy = false;

  /** @param {string} modeLabel */
  function updateBackendPill(modeLabel) {
    activeBackendPill.textContent = `Backend: ${modeLabel}`;
  }

  /** @param {boolean} busy */
  function setSimpleBusy(busy) {
    simpleBusy = busy;
    runAllBtn.disabled = busy;
    runFuzzBtn.disabled = busy;
    tortureBtns.forEach((b) => {
      b.disabled = busy;
    });
  }

  /**
   * Build an executor for Tab 1 with optional silent fallback to deterministic local simulation
   * if `/api/prompt-step` is unavailable during static offline preview.
   * @param {"simulated" | "worker" | "chrome-ai"} backendMode
   * @param {boolean} [allowFallback]
   * @returns {import("./lib/engines.js").PromptExecutor}
   */
  function createSimpleExecutor(backendMode, allowFallback = false) {
    const primary = createBackendExecutor(backendMode, (line) => appendLogLine(simpleWireLog, line));
    if (!allowFallback || backendMode !== "worker") return primary;
    let fellBack = false;
    return async (spec, opts = {}) => {
      if (fellBack) return runDeterministicPromptStep(spec, opts);
      try {
        return await primary(spec, opts);
      } catch (err) {
        if (err && /** @type {any} */ (err).name === "AbortError") throw err;
        fellBack = true;
        appendLogLine(simpleWireLog, "[Worker unavailable] Falling back to local deterministic prompt core");
        updateBackendPill("Simulated Fast (Worker fallback)");
        return runDeterministicPromptStep(spec, opts);
      }
    };
  }

  /**
   * Run a single torture test across all 7 engines.
   * @param {string} testId
   */
  async function executeSingleTortureTest(testId) {
    if (simpleBusy) return;
    setSimpleBusy(true);
    const testMeta = TORTURE_TESTS.find((t) => t.id === testId);
    const backendMode = /** @type {"simulated" | "worker" | "chrome-ai"} */ (simpleBackendSelect.value);
    updateBackendPill(
      backendMode === "worker"
        ? "Worker /api/prompt-step"
        : backendMode === "chrome-ai"
          ? "Chrome LanguageModel"
          : "Simulated Fast"
    );
    scorecardScope.textContent = `${testMeta?.label ?? testId} (${simpleWicgOp.value})`;
    clearLogLines(simpleWireLog);
    appendLogLine(simpleWireLog, `=== Running "${testMeta?.label ?? testId}" across all ${ENGINE_IDS.length} engines ===`);

    const executor = createSimpleExecutor(backendMode, true);

    try {
      for (const id of ENGINE_IDS) {
        scorecardRows[id] = {
          calls: 0,
          aborted: 0,
          cutoffOrReused: 0,
          glitches: 0,
          raceCorruptions: 0,
          humanEditsLost: 0,
          estTokens: 0,
          statusText: "running...",
          statusKind: "running",
          perTest: createPendingPerTest(),
        };
      }
      renderScorecard();

      for (const id of ENGINE_IDS) {
        const res = await runTortureTest(id, testId, {
          wicgOperator: /** @type {import("./lib/engines.js").WicgOperator} */ (simpleWicgOp.value),
          debounceMs: simpleDebounceToggle.checked ? 25 : 0,
          executor,
          onLog: (entry) => {
            appendLogLine(
              simpleWireLog,
              `[${entry.engineId}] +${entry.ts}ms ${entry.event} ${entry.detail ? JSON.stringify(entry.detail) : ""}`
            );
          },
        });
        const perTest = createPendingPerTest();
        perTest[testId] = res.passed ? "pass" : "fail";
        scorecardRows[id] = {
          calls: res.metrics.calls,
          aborted: res.metrics.aborted,
          cutoffOrReused: res.metrics.cutoffHits + res.metrics.reusedRows,
          glitches: res.metrics.glitches,
          raceCorruptions: res.metrics.raceCorruptions,
          humanEditsLost: res.metrics.humanEditsLost,
          estTokens: res.metrics.estTokens,
          statusText: res.passed ? "PASS" : "FAILED HAZARD",
          statusKind: res.passed ? "pass" : "fail",
          perTest,
        };
        renderScorecard();
      }
    } finally {
      setSimpleBusy(false);
    }
  }

  /**
   * Run all 6 torture tests across all 7 engines (42 runs) concurrently per engine.
   * @param {{ compactAutoRun?: boolean }} [runOpts]
   */
  async function executeAllTortureTests(runOpts = {}) {
    if (simpleBusy) return;
    setSimpleBusy(true);
    const backendMode = /** @type {"simulated" | "worker" | "chrome-ai"} */ (simpleBackendSelect.value);
    updateBackendPill(
      backendMode === "worker"
        ? "Worker /api/prompt-step"
        : backendMode === "chrome-ai"
          ? "Chrome LanguageModel"
          : "Simulated Fast"
    );
    const labelSuffix = runOpts.compactAutoRun ? "auto-run" : "manual run";
    scorecardScope.textContent = `All 6 Torture Tests × 7 Engines (${simpleWicgOp.value}, ${labelSuffix})`;
    clearLogLines(simpleWireLog);
    appendLogLine(
      simpleWireLog,
      `=== Running 7x6 Matrix (${ENGINE_IDS.length * TORTURE_TESTS.length} reactive runs via ${backendMode}) ===`
    );

    const executor = createSimpleExecutor(backendMode, true);

    try {
      for (const id of ENGINE_IDS) {
        scorecardRows[id] = {
          calls: 0,
          aborted: 0,
          cutoffOrReused: 0,
          glitches: 0,
          raceCorruptions: 0,
          humanEditsLost: 0,
          estTokens: 0,
          statusText: "0 / 6",
          statusKind: "running",
          perTest: createPendingPerTest(),
        };
      }
      renderScorecard();

      // Run all 7 engines in parallel so the 7x6 matrix completes quickly on initial load
      await Promise.all(
        ENGINE_IDS.map(async (id) => {
          let passCount = 0;
          for (const test of TORTURE_TESTS) {
            const res = await runTortureTest(id, test.id, {
              wicgOperator: /** @type {import("./lib/engines.js").WicgOperator} */ (simpleWicgOp.value),
              debounceMs: simpleDebounceToggle.checked ? 25 : 0,
              executor,
            });
            if (res.passed) passCount += 1;
            scorecardRows[id].perTest[test.id] = res.passed ? "pass" : "fail";
            scorecardRows[id].calls += res.metrics.calls;
            scorecardRows[id].aborted += res.metrics.aborted;
            scorecardRows[id].cutoffOrReused += res.metrics.cutoffHits + res.metrics.reusedRows;
            scorecardRows[id].glitches += res.metrics.glitches;
            scorecardRows[id].raceCorruptions += res.metrics.raceCorruptions;
            scorecardRows[id].humanEditsLost += res.metrics.humanEditsLost;
            scorecardRows[id].estTokens += res.metrics.estTokens;
            appendLogLine(
              simpleWireLog,
              `[${id} | ${test.id}] passed=${res.passed} calls=${res.metrics.calls} aborted=${res.metrics.aborted} cutoffs=${res.metrics.cutoffHits} reused=${res.metrics.reusedRows} glitches=${res.metrics.glitches} races=${res.metrics.raceCorruptions} lostPins=${res.metrics.humanEditsLost}`
            );
          }
          scorecardRows[id].statusText = passCount === 6 ? "6 / 6 PASS" : `${passCount} / 6 passed`;
          scorecardRows[id].statusKind = passCount >= 6 ? "pass" : passCount >= 3 ? "conflict" : "fail";
          renderScorecard();
        })
      );
    } finally {
      setSimpleBusy(false);
    }
  }

  async function executeDeadlockFuzz() {
    if (simpleBusy) return;
    setSimpleBusy(true);
    const backendMode = /** @type {"simulated" | "worker" | "chrome-ai"} */ (simpleBackendSelect.value);
    const executor = createSimpleExecutor(backendMode, true);
    fuzzStatusBar.hidden = false;
    fuzzStatusBadge.setAttribute("data-status", "running");
    fuzzStatusBadge.textContent = "Fuzz: running...";
    fuzzStatusSummary.textContent = "Interleaving rapid context switches, wording jitter, human pins, conflict resolution, and keyed row deltas...";
    appendLogLine(simpleWireLog, "=== Running Engine 7 (composed-reference) Deadlock / Livelock Fuzz Check ===");
    try {
      const fuzz = await runDeadlockFuzzCheck("composed-reference", { executor });
      fuzzStatusBadge.setAttribute("data-status", fuzz.passed ? "pass" : "fail");
      fuzzStatusBadge.textContent = fuzz.passed ? "Fuzz: 0 deadlocks PASS" : "Fuzz: FAILED";
      fuzzStatusSummary.textContent =
        `settled=${fuzz.nodesSettled} deadlocked=${fuzz.deadlocked} livelocked=${fuzz.livelocked} ` +
        `glitches=${fuzz.metrics.glitches} races=${fuzz.metrics.raceCorruptions} lostPins=${fuzz.metrics.humanEditsLost} ` +
        `cutoffs=${fuzz.metrics.cutoffHits} reusedRows=${fuzz.metrics.reusedRows} events=${fuzz.eventCount} (${fuzz.elapsedMs}ms)`;
      appendLogLine(
        simpleWireLog,
        `[composed-reference | deadlock-fuzz] passed=${fuzz.passed} deadlocked=${fuzz.deadlocked} livelocked=${fuzz.livelocked} settled=${fuzz.nodesSettled} elapsed=${fuzz.elapsedMs}ms`
      );
    } finally {
      setSimpleBusy(false);
      scheduleHeightEmit();
    }
  }

  tortureBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const testId = btn.dataset.testId;
      if (testId) executeSingleTortureTest(testId);
    });
  });
  runAllBtn.addEventListener("click", () => executeAllTortureTests({ compactAutoRun: false }));
  runFuzzBtn.addEventListener("click", executeDeadlockFuzz);
  renderEngineCodeViewer("composed-reference");

  // =========================================================================
  // TAB 2: COMPLEX APP STRESS TEST — SPEC-TO-PRD SYNTHESIZER
  // =========================================================================
  const complexEngineSelect = /** @type {HTMLSelectElement} */ (/** @type {unknown} */ (document.getElementById("complex-engine-select")));
  const complexWicgOp = /** @type {HTMLSelectElement} */ (/** @type {unknown} */ (document.getElementById("complex-wicg-op")));
  const complexBackendSelect = /** @type {HTMLSelectElement} */ (/** @type {unknown} */ (document.getElementById("complex-backend-select")));
  const latencySlider = /** @type {HTMLInputElement} */ (document.getElementById("latency-slider"));
  const latencyValue = /** @type {HTMLElement} */ (document.getElementById("latency-value"));
  const skewSlider = /** @type {HTMLInputElement} */ (document.getElementById("skew-slider"));
  const skewValue = /** @type {HTMLElement} */ (document.getElementById("skew-value"));
  const jitterToggle = /** @type {HTMLInputElement} */ (document.getElementById("jitter-toggle"));

  const complexRunBtn = /** @type {HTMLButtonElement} */ (document.getElementById("complex-run-btn"));
  const complexBurstBtn = /** @type {HTMLButtonElement} */ (document.getElementById("complex-burst-btn"));
  const complexJitterBtn = /** @type {HTMLButtonElement} */ (document.getElementById("complex-jitter-btn"));
  const complexDiamondBtn = /** @type {HTMLButtonElement} */ (document.getElementById("complex-diamond-btn"));

  const contextInput = /** @type {HTMLTextAreaElement} */ (document.getElementById("context-input"));
  const pinStep1Input = /** @type {HTMLInputElement} */ (document.getElementById("pin-step1-input"));
  const pinStep1Btn = /** @type {HTMLButtonElement} */ (document.getElementById("pin-step1-btn"));
  const conflictBox = /** @type {HTMLElement} */ (document.getElementById("conflict-box"));
  const conflictProposalText = /** @type {HTMLElement} */ (document.getElementById("conflict-proposal-text"));
  const resolveKeepBtn = /** @type {HTMLButtonElement} */ (document.getElementById("resolve-keep-btn"));
  const resolveAcceptBtn = /** @type {HTMLButtonElement} */ (document.getElementById("resolve-accept-btn"));
  const resolveMergeBtn = /** @type {HTMLButtonElement} */ (document.getElementById("resolve-merge-btn"));

  const ivmRowsContainer = /** @type {HTMLElement} */ (document.getElementById("ivm-rows-container"));
  const complexWireLog = /** @type {HTMLElement} */ (document.getElementById("complex-wire-log"));
  const complexCodeView = /** @type {HTMLElement} */ (document.getElementById("complex-code-view"));
  const complexTradeoffHeading = /** @type {HTMLElement} */ (document.getElementById("complex-tradeoff-heading"));
  const complexTradeoffMechanism = /** @type {HTMLElement} */ (document.getElementById("complex-tradeoff-mechanism"));
  const complexScalesList = /** @type {HTMLElement} */ (document.getElementById("complex-scales-list"));
  const complexBreaksList = /** @type {HTMLElement} */ (document.getElementById("complex-breaks-list"));

  const replayPanel = /** @type {HTMLElement} */ (document.getElementById("replay-panel"));
  const replayCursor = /** @type {HTMLInputElement} */ (document.getElementById("replay-cursor"));
  const replayCursorLabel = /** @type {HTMLElement} */ (document.getElementById("replay-cursor-label"));
  const replayCountBadge = /** @type {HTMLElement} */ (document.getElementById("replay-count-badge"));
  const replaySnapshotView = /** @type {HTMLElement} */ (document.getElementById("replay-snapshot-view"));

  const mCalls = /** @type {HTMLElement} */ (document.getElementById("m-calls"));
  const mAborted = /** @type {HTMLElement} */ (document.getElementById("m-aborted"));
  const mCutoffs = /** @type {HTMLElement} */ (document.getElementById("m-cutoffs"));
  const mErrors = /** @type {HTMLElement} */ (document.getElementById("m-errors"));

  /** @type {Map<string, { input: HTMLInputElement, badge: HTMLElement, result: HTMLElement }>} */
  const rowDomRefs = new Map();

  /** @param {Array<{ id: string, title: string, detail: string, status: string, enriched: string, epoch: number }>} rows */
  function ensureIvmRowsBuilt(rows) {
    if (rowDomRefs.size === rows.length) return;
    const cards = rows.map((row) => {
      const card = document.createElement("div");
      card.className = "ivm-row";

      const top = document.createElement("div");
      top.className = "ivm-row-top";
      const titleSpan = document.createElement("span");
      titleSpan.textContent = row.title;
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.setAttribute("data-status", row.status);
      badge.textContent = row.status;
      top.appendChild(titleSpan);
      top.appendChild(badge);

      const controls = document.createElement("div");
      controls.className = "ivm-row-controls";
      const input = document.createElement("input");
      input.type = "text";
      input.value = row.detail;
      input.setAttribute("aria-label", `Detail for ${row.title}`);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Edit Row";
      btn.addEventListener("click", () => {
        session.updateFeatureRow(row.id, input.value);
      });
      controls.appendChild(input);
      controls.appendChild(btn);

      const result = document.createElement("div");
      result.className = "ivm-row-result";
      result.textContent = row.enriched || "Not yet evaluated";

      card.appendChild(top);
      card.appendChild(controls);
      card.appendChild(result);
      rowDomRefs.set(row.id, { input, badge, result });
      return card;
    });
    replaceNodes(ivmRowsContainer, cards);
  }

  let lastRenderedTradeoffEngineId = "";

  /** @param {import("./lib/engines.js").EngineId} engineId */
  function renderTradeoffs(engineId) {
    if (engineId === lastRenderedTradeoffEngineId) return;
    lastRenderedTradeoffEngineId = engineId;
    const def = ENGINE_DEFS[engineId];
    complexTradeoffHeading.textContent = `Where ${def.name} Scales vs. Where It Breaks`;
    complexTradeoffMechanism.textContent = def.mechanism;
    highlightElement(complexCodeView, def.codeSnippet, "js");
    renderBulletList(complexScalesList, def.scalesWhere);
    renderBulletList(complexBreaksList, def.breaksWhere);
  }

  /** @param {any} snap */
  function renderComplexSnapshot(snap) {
    complexWicgOp.disabled = snap.engineId !== "wicg-observable";
    renderTradeoffs(snap.engineId);

    mCalls.textContent = String(snap.metrics.calls);
    mAborted.textContent = `${snap.metrics.aborted} / ${snap.metrics.dropped}`;
    mCutoffs.textContent = `${snap.metrics.cutoffHits} / ${snap.metrics.reusedRows}`;
    mErrors.textContent = `${snap.metrics.glitches} / ${snap.metrics.raceCorruptions} / ${snap.metrics.humanEditsLost}`;

    const nodeIds = ["input", "step1", "step2", "step3", "step4"];
    for (const id of nodeIds) {
      const node = snap.nodes[id];
      const dagNode = document.getElementById(`dag-node-${id}`);
      const dagStatus = document.getElementById(`dag-status-${id}`);
      const badge = document.getElementById(`badge-${id}`);
      if (dagNode) dagNode.dataset.status = node.status;
      if (dagStatus) dagStatus.textContent = `${node.status} #${node.epoch}`;
      if (badge) {
        badge.setAttribute("data-status", node.status);
        badge.textContent = `${node.status} (epoch #${node.epoch})`;
      }
    }

    const outStep1 = /** @type {HTMLElement} */ (document.getElementById("out-step1"));
    const outStep2 = /** @type {HTMLElement} */ (document.getElementById("out-step2"));
    const outStep3 = /** @type {HTMLElement} */ (document.getElementById("out-step3"));
    const outStep4 = /** @type {HTMLElement} */ (document.getElementById("out-step4"));

    outStep1.textContent = snap.nodes.step1.text || "Waiting to execute...";
    outStep2.textContent = snap.nodes.step2.text || "Waiting to execute...";
    outStep3.textContent =
      snap.nodes.step3.text ||
      "Edit any single row below to compare O(1) keyed delta updates vs. O(N) full-table recomputes.";
    outStep4.textContent = snap.nodes.step4.text || "Waiting for upstream join...";

    const hasConflict = snap.nodes.step1.status === "conflict";
    conflictBox.hidden = !hasConflict;
    if (hasConflict) {
      conflictProposalText.textContent = snap.nodes.step1.pendingProposal ?? "";
    }

    ensureIvmRowsBuilt(snap.nodes.step3.rows);
    for (const row of snap.nodes.step3.rows) {
      const refs = rowDomRefs.get(row.id);
      if (!refs) continue;
      refs.badge.setAttribute("data-status", row.status);
      refs.badge.textContent = `${row.status} #${row.epoch}`;
      refs.result.textContent = row.enriched || "Pending row evaluation";
    }

    const showReplay = Boolean(snap.capabilities?.eventSourcedPin) || snap.eventLog.length > 0;
    replayPanel.hidden = !showReplay;
    if (showReplay) {
      const total = snap.eventLog.length;
      replayCountBadge.textContent = `${total} events`;
      replayCursor.max = String(total);
      replayCursor.value = String(total);
      replayCursorLabel.textContent = `${total} / ${total}`;
      const replayed = session.replayAtCursor(total);
      replaySnapshotView.textContent =
        `Cursor @ ${total} | epoch=${replayed.epoch} | step1.source=${replayed.steps.step1.source} ` +
        `status=${replayed.steps.step1.status} pinned=${replayed.steps.step1.pinned} | ` +
        `value="${replayed.steps.step1.value}"`;
    }
    scheduleHeightEmit();
  }

  const session = createSpecToPrdSession({
    engineId: complexEngineSelect.value,
    wicgOperator: /** @type {import("./lib/engines.js").WicgOperator} */ (complexWicgOp.value),
    onStateChange: renderComplexSnapshot,
    onLog: (entry) => {
      appendLogLine(
        complexWireLog,
        `[${entry.engineId} e#${entry.epoch}] ${entry.event} ${entry.detail ? JSON.stringify(entry.detail) : ""}`
      );
    },
  });

  function syncComplexExecutor() {
    const mode = /** @type {"simulated" | "worker" | "chrome-ai"} */ (complexBackendSelect.value);
    updateBackendPill(
      mode === "worker"
        ? "Worker /api/prompt-step"
        : mode === "chrome-ai"
          ? "Chrome LanguageModel"
          : "Simulated Fast"
    );
    const primary = createBackendExecutor(mode, (line) => appendLogLine(complexWireLog, line));
    session.setExecutor(async (spec, opts = {}) => {
      try {
        return await primary(spec, opts);
      } catch (err) {
        if (mode === "worker" && err && /** @type {any} */ (err).name !== "AbortError") {
          appendLogLine(complexWireLog, "[Worker unavailable] Falling back to local deterministic prompt core");
          return runDeterministicPromptStep(spec, opts);
        }
        throw err;
      }
    });
  }

  complexEngineSelect.addEventListener("change", () => {
    session.setEngine(complexEngineSelect.value);
  });
  complexWicgOp.addEventListener("change", () => {
    session.setWicgOperator(/** @type {import("./lib/engines.js").WicgOperator} */ (complexWicgOp.value));
  });
  complexBackendSelect.addEventListener("change", syncComplexExecutor);
  latencySlider.addEventListener("input", () => {
    const val = Number(latencySlider.value);
    latencyValue.textContent = String(val);
    session.setTiming({ latencyMs: val });
  });
  skewSlider.addEventListener("input", () => {
    const val = Number(skewSlider.value);
    skewValue.textContent = String(val);
    session.setTiming({ diamondSkewMs: val });
  });
  jitterToggle.addEventListener("change", () => {
    session.setTiming({ jitterEnabled: jitterToggle.checked });
  });

  complexRunBtn.addEventListener("click", () => {
    session.updateContext(contextInput.value, { jitter: jitterToggle.checked });
  });

  complexBurstBtn.addEventListener("click", async () => {
    const base = contextInput.value.trim();
    const variants = [
      `${base} [burst-1]`,
      `${base} [burst-2 + search]`,
      `${base} [burst-3 + P0 audit]`,
    ];
    for (const v of variants) {
      contextInput.value = v;
      void session.updateContext(v, { jitter: false });
      await new Promise((r) => setTimeout(r, 25));
    }
  });

  complexJitterBtn.addEventListener("click", () => {
    jitterToggle.checked = true;
    session.setTiming({ jitterEnabled: true });
    const raw = contextInput.value.trim();
    const paraphrased = raw.startsWith("Please ")
      ? raw.replace(/^Please\s+/i, "").replace(/!+$/, ".")
      : `Please ${raw.replace(/\.+$/, "!")}`;
    contextInput.value = paraphrased;
    session.updateContext(paraphrased, { jitter: true });
  });

  complexDiamondBtn.addEventListener("click", () => {
    skewSlider.value = "280";
    skewValue.textContent = "280";
    session.setTiming({ diamondSkewMs: 280 });
    session.updateContext(`${contextInput.value.trim()} [diamond-skew]`, { jitter: false });
  });

  pinStep1Btn.addEventListener("click", () => {
    session.pinStep1(pinStep1Input.value);
  });
  resolveKeepBtn.addEventListener("click", () => session.resolveStep1Conflict("keep-human"));
  resolveAcceptBtn.addEventListener("click", () => session.resolveStep1Conflict("accept-model"));
  resolveMergeBtn.addEventListener("click", () => session.resolveStep1Conflict("merge"));

  replayCursor.addEventListener("input", () => {
    const snap = session.getSnapshot();
    const cursor = Number(replayCursor.value);
    const total = snap.eventLog.length;
    replayCursorLabel.textContent = `${cursor} / ${total}`;
    const replayed = session.replayAtCursor(cursor);
    replaySnapshotView.textContent =
      `Cursor @ ${cursor} | epoch=${replayed.epoch} | step1.source=${replayed.steps.step1.source} ` +
      `status=${replayed.steps.step1.status} pinned=${replayed.steps.step1.pinned} | ` +
      `value="${replayed.steps.step1.value}"`;
  });

  // 3 Things To Try quick-action triggers
  document.getElementById("try-burst-btn")?.addEventListener("click", () => {
    activateTab(0);
    executeSingleTortureTest("rapid-burst");
  });

  document.getElementById("try-jitter-btn")?.addEventListener("click", async () => {
    activateTab(1);
    complexEngineSelect.value = "salsa-cutoff";
    session.setEngine("salsa-cutoff");
    await session.updateContext(contextInput.value, { jitter: false });
    const nextText = `Please ${contextInput.value.trim().replace(/^Please\s+/i, "")}!`;
    contextInput.value = nextText;
    await session.updateContext(nextText, { jitter: true });
  });

  document.getElementById("try-pin-btn")?.addEventListener("click", async () => {
    activateTab(1);
    complexEngineSelect.value = "composed-reference";
    session.setEngine("composed-reference");
    await session.updateContext(contextInput.value, { jitter: false });
    session.pinStep1(pinStep1Input.value);
    const nextText = `${contextInput.value.trim()} + P0 CSV export`;
    contextInput.value = nextText;
    await session.updateContext(nextText, { jitter: false });
  });

  // Highlight static setup code blocks via pure DOM nodes.
  for (const codeEl of document.querySelectorAll("code[data-lang]")) {
    if (
      codeEl instanceof HTMLElement &&
      codeEl !== engineCodeView &&
      codeEl !== complexCodeView
    ) {
      highlightElement(codeEl);
    }
  }

  syncComplexExecutor();
  renderComplexSnapshot(session.getSnapshot());
  renderScorecard();

  // Auto-run compact 7-engine x 6-test matrix on initial page load so visitors see live results immediately.
  void executeAllTortureTests({ compactAutoRun: true });
}

initApp();
