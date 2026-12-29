/**
 * Script runner for `chrome-devtools-axi run`.
 *
 * Reads a script from stdin, provides a minimal `page` global, and executes it.
 * Only the script's own console.log output is visible to the caller.
 */

import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { CdpError } from "./client.js";
import { openMayCreatePage } from "./pages.js";
import { captureFreshSnapshot, parseUidFresh } from "./uid-freshness.js";

type CallTool = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<string>;

// --- JS expression wrapping ---

/**
 * If `s` is a no-arg IIFE of the form `(<fn-expr>)()`, return `<fn-expr>`.
 * Returns `s` unchanged otherwise. Walks parens with depth-tracking and
 * skips string literals so nested parens inside strings don't fool us.
 *
 * Conservative: only unwraps when the trailing call is `()` (empty args),
 * which covers the common documented IIFE form.
 */
function unwrapNoArgIIFE(s: string): string {
  const candidate = s.endsWith(";") ? s.slice(0, -1).trimEnd() : s;
  if (
    candidate.length < 4 ||
    candidate[0] !== "(" ||
    !candidate.endsWith(")")
  ) {
    return s;
  }
  let depth = 0;
  let inString: string | null = null;
  let escape = false;
  let closeIdx = -1;
  for (let i = 0; i < candidate.length; i++) {
    const c = candidate[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (c === "\\") {
        escape = true;
        continue;
      }
      if (c === inString) inString = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      inString = c;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) return s;
  const rest = candidate.slice(closeIdx + 1).trim();
  if (rest !== "()") return s;
  const inner = candidate.slice(1, closeIdx).trim();
  if (
    /^(async\s*)?(\(.*?\)\s*=>|[a-zA-Z_$][a-zA-Z0-9_$]*\s*=>|function[\s*(])/.test(
      inner,
    )
  ) {
    return inner;
  }
  return s;
}

/** Wrap plain JS expressions for MCP evaluate_script, but pass functions through unchanged. */
export function wrapJsExpression(js: string): string {
  const trimmed = unwrapNoArgIIFE(js.trim());
  if (
    /^(async\s*)?(\(.*?\)\s*=>|[a-zA-Z_$][a-zA-Z0-9_$]*\s*=>|function[\s*(])/.test(
      trimmed,
    )
  ) {
    return trimmed;
  }
  return `() => (${trimmed})`;
}

// --- Value parsing ---

/** Extract the actual JS value from MCP evaluate_script response wrapper. */
export function parseEvalOutput(output: string): unknown {
  const jsonBlock = output.match(/```json\n([\s\S]*?)\n```/);
  if (jsonBlock) {
    try {
      return JSON.parse(jsonBlock[1].trim());
    } catch {
      return jsonBlock[1].trim();
    }
  }
  const preamble = "Script ran on page and returned:";
  if (output.includes(preamble)) {
    const raw = output.slice(output.indexOf(preamble) + preamble.length).trim();
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return output.trim();
}

// --- Ref fill ---

/**
 * evaluate_script payload that fills a text field through the prototype `value`
 * setter, then sends bubbling input and change events. Returns true when it
 * filled the element and false for anything it does not handle.
 *
 * MCP `fill` assigns through the element's own `value` property. React records
 * that write in its value tracker, so the following input event looks like no
 * change and a controlled field never updates its state.
 */
function nativeFillFunction(text: string): string {
  return `(el) => {
  const textTypes = ['text', 'search', 'url', 'tel', 'email', 'password', 'number'];
  const fillable = el instanceof HTMLTextAreaElement
    || (el instanceof HTMLInputElement && textTypes.includes(el.type));
  if (!fillable || el.matches(':disabled') || el.readOnly) return false;
  el.focus();
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(text)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}`;
}

/**
 * Fill the element behind a fresh snapshot uid. Text inputs and textareas take
 * the native-setter path so controlled React fields follow the value; selects,
 * checkboxes, contenteditable and read-only or disabled fields keep MCP `fill`.
 */
export async function fillRef(
  callTool: CallTool,
  uid: string,
  text: string,
): Promise<void> {
  const handled = parseEvalOutput(
    await callTool("evaluate_script", {
      function: nativeFillFunction(text),
      args: [uid],
    }),
  );
  if (handled !== true) await callTool("fill", { uid, value: text });
}

/** Strip MCP preamble/headers from snapshot text, returning just the accessibility tree. */
function stripSnapshotHeader(text: string): string {
  const lines = text.split("\n");
  const treeStart = lines.findIndex((l) => /\bRootWebArea\b|\buid=/.test(l));
  if (treeStart > 0) return lines.slice(treeStart).join("\n");
  return text.replace(/^[\s\S]*?##\s+Latest page snapshot\s*\n/, "");
}

/** Check if an open error is recoverable by falling back to new_page. */
export function isRecoverableOpenError(error: unknown): boolean {
  if (!openMayCreatePage()) return false;
  if (!(error instanceof CdpError)) return false;
  if (error.code !== "BROWSER_ERROR") return false;
  return /not connected|session (?:closed|not found)|no page/i.test(
    error.message,
  );
}

// --- Selector detection ---

const UID_RE = /^@?(?:\d[\d_]*|g\d+:.+)$/;

/** Returns true when the string looks like a @uid ref (e.g. "@12", "26_181"). */
export function isUidRef(s: string): boolean {
  return UID_RE.test(s);
}

const DEFAULT_WAIT_TIMEOUT = 30_000;

/**
 * Longest single in-page sleep. The bridge's MCP client fails any request
 * still pending after the SDK's 60s default (`MCP error -32001: Request timed
 * out`, issue #157), so a duration wait is sent as consecutive sleeps of at
 * most this long that sum to the requested time.
 */
const WAIT_CHUNK_MS = 20_000;

/** Wait `ms` in the page, one `evaluate_script` sleep per chunk. */
export async function waitForDuration(
  callTool: CallTool,
  ms: number,
): Promise<void> {
  if (!Number.isFinite(ms)) {
    throw new CdpError(`Invalid wait duration: ${ms}`, "VALIDATION_ERROR", [
      "Pass a finite number of milliseconds, e.g. `await page.wait(1000)`",
    ]);
  }
  let remaining = ms;
  do {
    const chunk = Math.min(remaining, WAIT_CHUNK_MS);
    await callTool("evaluate_script", {
      function: wrapJsExpression(`new Promise(r => setTimeout(r, ${chunk}))`),
    });
    remaining -= chunk;
  } while (remaining > 0);
}

// --- Page helper ---

export interface OpenResult {
  url: string;
  status: number | null;
}

export interface PageHelper {
  open(url: string): Promise<OpenResult>;
  eval(jsOrFn: string | ((...args: unknown[]) => unknown)): Promise<unknown>;
  wait(ms: number): Promise<void>;
  wait(selector: string, timeout?: number): Promise<void>;
  snapshot(): Promise<string>;
  click(refOrSelector: string): Promise<void>;
  fill(refOrSelector: string, text: string): Promise<void>;
  type(text: string): Promise<void>;
  press(key: string): Promise<void>;
  back(): Promise<void>;
}

export function createPageHelper(callTool: CallTool): PageHelper {
  // evaluate_script requires a callable, not its result.
  function callFunction(code: string): Promise<string> {
    return callTool("evaluate_script", { function: wrapJsExpression(code) });
  }

  /** Run JS in the page and return the parsed value. */
  async function evalJs(code: string): Promise<unknown> {
    return parseEvalOutput(await callFunction(code));
  }

  return {
    async open(url: string): Promise<OpenResult> {
      if (!url) {
        throw new CdpError("Missing URL", "VALIDATION_ERROR", [
          'Start with `await page.open("https://example.com")`',
        ]);
      }
      try {
        await callTool("navigate_page", { type: "url", url });
      } catch (error) {
        if (!isRecoverableOpenError(error)) throw error;
        await callTool("new_page", { url });
      }
      const info = await evalJs(
        `() => ({ url: location.href, status: performance.getEntriesByType('navigation').pop()?.responseStatus ?? null })`,
      );
      const result = info as Record<string, unknown>;
      return {
        url: String(result?.url ?? url),
        status: typeof result?.status === "number" ? result.status : null,
      };
    },

    async eval(
      jsOrFn: string | ((...args: unknown[]) => unknown),
    ): Promise<unknown> {
      if (typeof jsOrFn === "function") {
        // A real function is already callable; send its source verbatim.
        // wrapJsExpression's head regex cannot recognize every function
        // source (method shorthand, multiline parameter lists) and would
        // wrap it so MCP returns the function instead of calling it.
        return parseEvalOutput(
          await callTool("evaluate_script", { function: String(jsOrFn) }),
        );
      }
      return evalJs(jsOrFn);
    },

    async wait(msOrSelector: number | string, timeout?: number): Promise<void> {
      if (typeof msOrSelector === "number") {
        await waitForDuration(callTool, msOrSelector);
      } else {
        const ms = timeout ?? DEFAULT_WAIT_TIMEOUT;
        const sel = JSON.stringify(msOrSelector);
        await callFunction(`new Promise((resolve, reject) => {
  const sel = ${sel};
  if (document.querySelector(sel)) { resolve(); return; }
  const observer = new MutationObserver(() => {
    if (document.querySelector(sel)) {
      observer.disconnect();
      clearTimeout(timer);
      resolve();
    }
  });
  const timer = setTimeout(() => {
    observer.disconnect();
    reject(new Error('Timeout waiting for: ' + sel));
  }, ${ms});
  observer.observe(document.body, { childList: true, subtree: true, attributes: true });
})`);
      }
    },

    async snapshot(): Promise<string> {
      return captureFreshSnapshot(callTool, async () =>
        stripSnapshotHeader(await callTool("take_snapshot")),
      );
    },

    async click(refOrSelector: string): Promise<void> {
      if (isUidRef(refOrSelector)) {
        await callTool("click", {
          uid: await parseUidFresh(refOrSelector, callTool),
        });
      } else {
        const sel = JSON.stringify(refOrSelector);
        await callFunction(`() => {
  const el = document.querySelector(${sel});
  if (!el) throw new Error('Element not found: ' + ${sel});
  el.scrollIntoView({ block: 'center' });
  el.click();
}`);
      }
    },

    async fill(refOrSelector: string, text: string): Promise<void> {
      if (isUidRef(refOrSelector)) {
        await fillRef(
          callTool,
          await parseUidFresh(refOrSelector, callTool),
          text,
        );
      } else {
        const sel = JSON.stringify(refOrSelector);
        const val = JSON.stringify(text);
        await callFunction(`() => {
  const el = document.querySelector(${sel});
  if (!el) throw new Error('Element not found: ' + ${sel});
  el.focus();
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
    : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${val});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}`);
      }
    },

    async type(text: string): Promise<void> {
      await callTool("type_text", { text });
    },

    async press(key: string): Promise<void> {
      await callTool("press_key", { key });
    },

    async back(): Promise<void> {
      await callTool("navigate_page", { type: "back" });
    },
  };
}

// --- Script runner ---

export interface RunResult {
  stdout: string;
}

/** Read all of stdin into a string. */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function runScript(
  content: string,
  callTool: CallTool,
): Promise<RunResult> {
  const page = createPageHelper(callTool);

  // Write to a temp .mjs so dynamic import supports top-level await
  const tmpDir = mkdtempSync(join(tmpdir(), "cda-run-"));
  const tmpFile = join(tmpDir, "script.mjs");
  writeFileSync(tmpFile, content, "utf-8");

  // Capture console.log output from the script
  const lines: string[] = [];
  const origLog = console.log;
  const captureLog = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };

  // Inject page global and capture console
  const prevPage = (globalThis as Record<string, unknown>).page;
  (globalThis as Record<string, unknown>).page = page;
  console.log = captureLog;

  try {
    const mod = await import(pathToFileURL(tmpFile).href);

    // Support optional default export function
    if (typeof mod.default === "function") {
      await mod.default();
    }
  } finally {
    console.log = origLog;
    if (prevPage === undefined) {
      delete (globalThis as Record<string, unknown>).page;
    } else {
      (globalThis as Record<string, unknown>).page = prevPage;
    }
    // Clean up temp file
    try {
      unlinkSync(tmpFile);
      rmdirSync(tmpDir);
    } catch {
      /* best effort */
    }
  }

  const stdout = lines.length > 0 ? lines.join("\n") + "\n" : "";
  return { stdout };
}
