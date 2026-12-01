import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  detectLanguage,
  highlightElement,
  tokenizeCode,
} from "../public/lib/syntax-highlight.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

describe("CSP-safe syntax highlighter (rosetta)", () => {
  it("tokenizes JS + HTML setup snippets losslessly without misreading comparisons", () => {
    const sample = [
      "<!-- 1. Page HTML Setup -->",
      '<select id="complex-engine-select"><option value="salsa-cutoff">4. salsa-cutoff</option></select>',
      "// Early cutoff comparison",
      "if (calls < maxCalls && s1NewHash === s1PrevHash) {",
      '  return fetch("/api/prompt-step", { method: "POST", signal });',
      "}",
    ].join("\n");

    assert.equal(detectLanguage(sample), "js");
    const tokens = tokenizeCode(sample, "js");
    assert.equal(tokens.map((t) => t.value).join(""), sample);

    const types = new Set(tokens.map((t) => t.type));
    assert.ok(types.has("cm"));
    assert.ok(types.has("tag"));
    assert.ok(types.has("attr"));
    assert.ok(types.has("str"));
    assert.ok(types.has("kw"));
    assert.ok(types.has("fn"));
    const maxCallsTok = tokens.find((t) => t.value.includes("maxCalls"));
    assert.equal(maxCallsTok?.type, "plain");
  });

  it("tokenizes wire logs and torture summaries losslessly", () => {
    const sample = [
      "=== Running 6x6 Matrix (36 reactive simulations) ===",
      "[HTTP ->] POST /api/prompt-step step=step1 epoch=2 latency=120ms",
      "[HTTP ABORT] step=step1 epoch=1",
      "[salsa-cutoff | jitter] passed=true calls=3 aborted=0 cutoffs=1 reused=0 glitches=0",
      "[naive-effect | rapid-burst] passed=false calls=5 aborted=0 races=1",
    ].join("\n");

    assert.equal(detectLanguage(sample), "wire");
    const tokens = tokenizeCode(sample, "wire");
    assert.equal(tokens.map((t) => t.value).join(""), sample);

    assert.ok(tokens.some((t) => t.type === "cm" && t.value.startsWith("===")));
    assert.ok(tokens.some((t) => t.type === "kw" && t.value === "POST"));
    assert.ok(tokens.some((t) => t.type === "str" && t.value === "/api/prompt-step"));
    assert.ok(tokens.some((t) => t.type === "ok" && t.value === "passed=true"));
    assert.ok(tokens.some((t) => t.type === "deny" && t.value === "passed=false"));
    assert.ok(tokens.some((t) => t.type === "deny" && t.value === "[HTTP ABORT]"));
  });

  it("highlights in place using DocumentFragment and span nodes only", () => {
    const rendered = [];
    const mockDoc = {
      createDocumentFragment() {
        const children = [];
        return {
          children,
          appendChild(node) {
            children.push(node);
            return node;
          },
        };
      },
      createTextNode(data) {
        return { kind: "text", data };
      },
      createElement(tag) {
        return { kind: "element", tag, className: "", textContent: "" };
      },
    };
    const codeEl = {
      textContent: 'const cutoff = true;',
      dataset: { lang: "js" },
      ownerDocument: mockDoc,
      replaceChildren(frag) {
        rendered.push(...frag.children);
      },
    };

    highlightElement(codeEl);
    assert.equal(codeEl.dataset.highlighted, "true");
    assert.ok(rendered.some((n) => n.kind === "element" && n.className === "hl-kw" && n.textContent === "const"));
    assert.ok(rendered.some((n) => n.kind === "element" && n.className === "hl-kw" && n.textContent === "true"));
  });

  it("keeps syntax highlighter free of unsafe HTML/script sinks", () => {
    const src = fs.readFileSync(path.join(root, "public/lib/syntax-highlight.js"), "utf8");
    const unsafeSinkRe =
      /\b(innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|createContextualFragment|document\.write|eval)\b|\bnew\s+Function\b|\bsrcdoc\b/;
    assert.equal(unsafeSinkRe.test(src), false);
  });
});
