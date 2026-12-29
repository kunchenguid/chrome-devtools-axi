import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AxiError } from "axi-sdk-js";

// --- Mock the client layer ---

const { callTool } = vi.hoisted(() => ({
  callTool: vi.fn(),
}));

vi.mock("../src/client.js", () => ({
  CdpError: class CdpError extends AxiError {
    constructor(
      message: string,
      public readonly code: string,
      public readonly suggestions: string[] = [],
    ) {
      super(message, code, suggestions);
    }
  },
  callTool,
  ensureBridge: vi.fn(),
  getSessionSnapshotIfRunning: vi.fn(),
  stopBridge: vi.fn(),
}));

import { main, getCommandHelp } from "../src/cli.js";
import { CdpError } from "../src/client.js";
import {
  createPageHelper,
  fillRef,
  isUidRef,
  parseEvalOutput,
  runScript,
} from "../src/run.js";
import * as generation from "../src/generation.js";

/** Mock response for the evaluate_script call that page.open() makes to read url+status. */
const OPEN_INFO_RESPONSE =
  'Script ran on page and returned:\n```json\n{"url":"https://example.com","status":200}\n```';

/**
 * The reconnect-cleared error exactly as `src/client.ts` ships it, rebuilt on
 * the mocked `CdpError` so `isRecoverableOpenError`'s `instanceof` still holds.
 * Taking the message from production rather than copying it is the point: it
 * is what `page.open`'s documented post-reconnect recovery is pinned on.
 */
async function reconnectClearedError(): Promise<CdpError> {
  const actual =
    await vi.importActual<typeof import("../src/client.js")>(
      "../src/client.js",
    );
  const shipped = actual.pageIdentityClearedError();
  return new CdpError(shipped.message, shipped.code, shipped.suggestions);
}

afterEach(() => {
  callTool.mockReset();
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// --- 1. No-args output teaches `run` ---

describe("no-args output", () => {
  it("only suggests open in the no-session output", async () => {
    const { getSessionSnapshotIfRunning } = await import("../src/client.js");
    (
      getSessionSnapshotIfRunning as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce(null);

    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    await main([]);

    const output = String(write.mock.calls[0]?.[0]);
    expect(output).toContain(
      "Run `chrome-devtools-axi open <url>` to start browsing",
    );
    expect(output).toContain("help[1]:");
    expect(output).not.toContain("chrome-devtools-axi run");
  });
});

// --- 2. `run --help` documents the script API ---

describe("run --help", () => {
  it("documents the compact script API", () => {
    const help = getCommandHelp("run");
    expect(help).not.toBeNull();
    expect(help).toContain("page.open");
    expect(help).toContain("page.eval");
    expect(help).toContain("page.snapshot");
    expect(help).toContain("page.click");
    expect(help).toContain("page.fill");
    expect(help).toContain("page.wait");
    expect(help).toContain("page.type");
    expect(help).toContain("page.press");
    expect(help).toContain("page.back");
    expect(help).toContain("example");
  });
});

// --- 3. Eval result parser unwraps remote tool output ---

describe("parseEvalOutput", () => {
  it("extracts JSON value from MCP wrapper", () => {
    const output = 'Script ran on page and returned:\n```json\n"hello"\n```';
    expect(parseEvalOutput(output)).toBe("hello");
  });

  it("extracts numeric value", () => {
    const output = "Script ran on page and returned:\n```json\n42\n```";
    expect(parseEvalOutput(output)).toBe(42);
  });

  it("extracts object value", () => {
    const output = 'Script ran on page and returned:\n```json\n{"a":1}\n```';
    expect(parseEvalOutput(output)).toEqual({ a: 1 });
  });

  it("extracts null", () => {
    const output = "Script ran on page and returned:\n```json\nnull\n```";
    expect(parseEvalOutput(output)).toBeNull();
  });

  it("falls back to raw trimmed string when no JSON block", () => {
    expect(parseEvalOutput("just text")).toBe("just text");
  });
});

// --- 4. Script helper object maps commands to bridge calls ---

describe("createPageHelper", () => {
  beforeEach(() => {
    vi.spyOn(generation, "getCurrentGeneration").mockReturnValue(7);
  });

  it("page.open calls navigate_page, falls back to new_page, returns { url, status }", async () => {
    callTool
      .mockRejectedValueOnce(new CdpError("not connected", "BROWSER_ERROR"))
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce(OPEN_INFO_RESPONSE);

    const page = createPageHelper(callTool);
    const result = await page.open("https://example.com");

    expect(callTool).toHaveBeenCalledWith("navigate_page", {
      type: "url",
      url: "https://example.com",
    });
    expect(callTool).toHaveBeenCalledWith("new_page", {
      url: "https://example.com",
    });
    expect(result).toEqual({ url: "https://example.com", status: 200 });
  });

  it("page.open falls back to new_page when a browser reconnect dropped the selection", async () => {
    callTool
      .mockRejectedValueOnce(await reconnectClearedError())
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce(OPEN_INFO_RESPONSE);

    const page = createPageHelper(callTool);
    const result = await page.open("https://example.com");

    expect(callTool).toHaveBeenCalledWith("new_page", {
      url: "https://example.com",
    });
    expect(result).toEqual({ url: "https://example.com", status: 200 });
  });

  it("page.open succeeds on first try when page exists", async () => {
    callTool
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce(OPEN_INFO_RESPONSE);

    const page = createPageHelper(callTool);
    const result = await page.open("https://example.com");

    expect(callTool).toHaveBeenCalledWith("navigate_page", {
      type: "url",
      url: "https://example.com",
    });
    expect(result.url).toBe("https://example.com");
    expect(result.status).toBe(200);
  });

  it("page.eval with string expression", async () => {
    callTool.mockResolvedValueOnce(
      'Script ran on page and returned:\n```json\n"Example Domain"\n```',
    );

    const page = createPageHelper(callTool);
    const result = await page.eval("document.title");

    expect(callTool).toHaveBeenCalledWith("evaluate_script", {
      function: "() => (document.title)",
    });
    expect(result).toBe("Example Domain");
  });

  it("page.eval with function", async () => {
    callTool.mockResolvedValueOnce(
      "Script ran on page and returned:\n```json\n3\n```",
    );

    const page = createPageHelper(callTool);
    const result = await page.eval(() => 1 + 2);

    expect(callTool).toHaveBeenCalledWith("evaluate_script", {
      function: expect.stringContaining("() => 1 + 2"),
    });
    expect(result).toBe(3);
  });

  it("page.snapshot stamps refs with its generation", async () => {
    vi.spyOn(generation, "bumpGeneration").mockReturnValue(7);
    callTool.mockResolvedValue(
      '## Latest page snapshot\nRootWebArea "Title"\n  uid=1 link "Home"',
    );

    const page = createPageHelper(callTool);
    const snap = await page.snapshot();

    expect(callTool.mock.calls.slice(0, 2).map(([name]) => name)).toEqual([
      "evaluate_script",
      "take_snapshot",
    ]);
    expect(callTool).toHaveBeenCalledWith("take_snapshot");
    expect(snap).toContain("RootWebArea");
    expect(snap).not.toContain("## Latest");
    expect(snap).toContain("uid=g7:1");
  });

  it("page.snapshot recaptures after a mutation during capture", async () => {
    vi.spyOn(generation, "bumpGeneration")
      .mockReturnValueOnce(7)
      .mockReturnValueOnce(8);
    callTool
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce('RootWebArea "First"\n  uid=1 link "Home"')
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"generation":7,"mutations":1}\n```',
      )
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce('RootWebArea "Second"\n  uid=2 link "Account"')
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"generation":8,"mutations":0}\n```',
      );

    const snap = await createPageHelper(callTool).snapshot();

    expect(callTool.mock.calls.map(([name]) => name)).toEqual([
      "evaluate_script",
      "take_snapshot",
      "evaluate_script",
      "evaluate_script",
      "take_snapshot",
      "evaluate_script",
    ]);
    expect(snap).toContain('RootWebArea "Second"');
    expect(snap).toContain("uid=g8:2");
  });

  it("page.wait with number waits by duration", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.wait(500);

    expect(callTool).toHaveBeenCalledWith("evaluate_script", {
      function: "() => (new Promise(r => setTimeout(r, 500)))",
    });
  });

  it("page.wait with a number past the MCP request timeout sleeps in chunks (#157)", async () => {
    callTool.mockResolvedValue("");

    const page = createPageHelper(callTool);
    await page.wait(45000);

    expect(callTool.mock.calls).toEqual([
      [
        "evaluate_script",
        { function: "() => (new Promise(r => setTimeout(r, 20000)))" },
      ],
      [
        "evaluate_script",
        { function: "() => (new Promise(r => setTimeout(r, 20000)))" },
      ],
      [
        "evaluate_script",
        { function: "() => (new Promise(r => setTimeout(r, 5000)))" },
      ],
    ]);
  });

  it("page.wait sends the next chunk only after the previous sleep finishes (#157)", async () => {
    let finishFirst!: (value: string) => void;
    callTool
      .mockReturnValueOnce(new Promise<string>((r) => (finishFirst = r)))
      .mockResolvedValue("");

    const pending = createPageHelper(callTool).wait(25000);
    await new Promise((r) => setTimeout(r, 0));
    expect(callTool).toHaveBeenCalledTimes(1);

    finishFirst("");
    await pending;
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("page.wait rejects a non-finite duration without sending a call", async () => {
    const page = createPageHelper(callTool);

    await expect(page.wait(Infinity)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("Infinity"),
    });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("page.wait with string sends a callable that resolves once the selector matches", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.wait(".results");

    const [tool, args] = callTool.mock.calls[0];
    expect(tool).toBe("evaluate_script");
    let present = false;
    const observers: Array<{ callback: () => void; observing: unknown[] }> = [];
    class TestMutationObserver {
      observing: unknown[] = [];
      constructor(public readonly callback: () => void) {
        observers.push(this);
      }
      observe(target: unknown, options: unknown) {
        this.observing.push([target, options]);
      }
      disconnect() {
        this.observing = [];
      }
    }
    const timers: number[] = [];
    vi.stubGlobal("document", {
      body: "body",
      querySelector: (selector: string) =>
        selector === ".results" && present ? {} : null,
    });
    vi.stubGlobal("MutationObserver", TestMutationObserver);
    vi.stubGlobal("setTimeout", (_fn: () => void, ms: number) => {
      timers.push(ms);
      return timers.length;
    });
    vi.stubGlobal("clearTimeout", () => {});

    const pending = new Function(`return (${args.function})`)()();
    expect(pending).toBeInstanceOf(Promise);
    expect(observers).toHaveLength(1);
    expect(observers[0].observing).toEqual([
      ["body", { childList: true, subtree: true, attributes: true }],
    ]);
    expect(timers).toEqual([30000]);

    present = true;
    observers[0].callback();
    await expect(pending).resolves.toBeUndefined();
    expect(observers[0].observing).toEqual([]);
  });

  it("page.wait with selector resolves immediately when it already matches", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.wait("#loaded", 5000);

    const [tool, args] = callTool.mock.calls[0];
    expect(tool).toBe("evaluate_script");
    const observed: unknown[] = [];
    vi.stubGlobal("document", {
      body: "body",
      querySelector: (selector: string) => (selector === "#loaded" ? {} : null),
    });
    vi.stubGlobal(
      "MutationObserver",
      class {
        observe(...rest: unknown[]) {
          observed.push(rest);
        }
      },
    );
    const timers: number[] = [];
    vi.stubGlobal("setTimeout", (_fn: () => void, ms: number) => {
      timers.push(ms);
      return 1;
    });

    await expect(
      new Function(`return (${args.function})`)()(),
    ).resolves.toBeUndefined();
    expect(observed).toEqual([]);
    expect(timers).toEqual([]);
  });

  it("page.wait with selector rejects with the timeout error", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.wait("#never", 5000);

    const [, args] = callTool.mock.calls[0];
    let fire: (() => void) | undefined;
    const timers: number[] = [];
    vi.stubGlobal("document", { body: "body", querySelector: () => null });
    vi.stubGlobal(
      "MutationObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("setTimeout", (fn: () => void, ms: number) => {
      fire = fn;
      timers.push(ms);
      return 1;
    });

    const pending = new Function(`return (${args.function})`)()();
    expect(timers).toEqual([5000]);
    fire!();
    await expect(pending).rejects.toThrow("Timeout waiting for: #never");
  });

  it("page.click calls click with a fresh uid", async () => {
    vi.spyOn(generation, "getCurrentGeneration").mockReturnValue(7);
    callTool
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"generation":7,"mutations":0}\n```',
      )
      .mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.click("@12");

    expect(callTool).toHaveBeenCalledWith("click", { uid: "12" });
  });

  it("page.click accepts uid without @", async () => {
    callTool
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"generation":7,"mutations":0}\n```',
      )
      .mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.click("5");

    expect(callTool).toHaveBeenCalledWith("click", { uid: "5" });
  });

  it("page.click accepts stamped uid refs", async () => {
    callTool
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"generation":7,"mutations":0}\n```',
      )
      .mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.click("@g7:12_3");

    expect(callTool).toHaveBeenCalledWith("click", { uid: "12_3" });
  });

  it("page.click with CSS selector sends a callable that clicks the element once", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.click("a[href='/wiki/Charles_Babbage']");

    expect(callTool).not.toHaveBeenCalledWith("click", expect.anything());
    const [tool, args] = callTool.mock.calls[0];
    expect(tool).toBe("evaluate_script");
    const calls: string[] = [];
    vi.stubGlobal("document", {
      querySelector: (selector: string) =>
        selector === "a[href='/wiki/Charles_Babbage']"
          ? {
              scrollIntoView: (options: unknown) =>
                calls.push(`scrollIntoView:${JSON.stringify(options)}`),
              click: () => calls.push("click"),
            }
          : null,
    });

    const compiled = new Function(`return (${args.function})`)();
    expect(typeof compiled).toBe("function");
    compiled();
    expect(calls).toEqual(['scrollIntoView:{"block":"center"}', "click"]);
  });

  it("page.click with CSS selector throws when nothing matches", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.click(".submit-btn");

    const [, args] = callTool.mock.calls[0];
    vi.stubGlobal("document", { querySelector: () => null });

    expect(() => new Function(`return (${args.function})`)()()).toThrow(
      "Element not found: .submit-btn",
    );
  });

  it("page.fill calls fill with a fresh uid and value", async () => {
    vi.spyOn(generation, "getCurrentGeneration").mockReturnValue(7);
    callTool
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"generation":7,"mutations":0}\n```',
      )
      .mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.fill("@3", "hello");

    expect(callTool).toHaveBeenCalledWith("fill", { uid: "3", value: "hello" });
  });

  it("page.fill accepts stamped uid refs", async () => {
    callTool
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"generation":7,"mutations":0}\n```',
      )
      .mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.fill("@g7:3", "hello");

    expect(callTool).toHaveBeenCalledWith("fill", { uid: "3", value: "hello" });
  });

  it("page.fill with CSS selector updates the native value and sends events", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.fill("input[name='search']", "query");

    const fn = callTool.mock.calls[0][1].function;
    class Field {
      currentValue = "";
      trackerValue = "";
      readonly events: string[] = [];
      readonly observedExternalValues: boolean[] = [];

      focus(): void {}

      dispatchEvent(event: { type: string }): boolean {
        if (event.type === "input") {
          const changed = this.currentValue !== this.trackerValue;
          this.observedExternalValues.push(changed);
          if (changed) this.trackerValue = this.currentValue;
        }
        this.events.push(event.type);
        return true;
      }
    }
    class Input extends Field {}
    class TextArea extends Field {}
    class Select extends Field {}
    for (const Element of [Input, TextArea, Select]) {
      Object.defineProperty(Element.prototype, "value", {
        get(this: Field): string {
          return this.currentValue;
        },
        set(this: Field, value: string) {
          this.currentValue = value;
        },
      });
    }
    class TestEvent {
      constructor(public readonly type: string) {}
    }
    const elements = [new Input(), new TextArea(), new Select()];
    let current = elements[0];
    vi.stubGlobal("document", {
      querySelector: (selector: string) =>
        selector === "input[name='search']" ? current : null,
    });
    vi.stubGlobal("HTMLInputElement", Input);
    vi.stubGlobal("HTMLTextAreaElement", TextArea);
    vi.stubGlobal("HTMLSelectElement", Select);
    vi.stubGlobal("Event", TestEvent);

    for (const element of elements) {
      const proto = Object.getPrototypeOf(element);
      const nativeValue = Object.getOwnPropertyDescriptor(proto, "value")!;
      Object.defineProperty(element, "value", {
        get(this: Field): string {
          return nativeValue.get!.call(this);
        },
        set(this: Field, value: string) {
          nativeValue.set!.call(this, value);
          this.trackerValue = value;
        },
      });
      current = element;
      new Function(`return (${fn})`)()();
      expect(element.currentValue).toBe("query");
      expect(element.events).toEqual(["input", "change"]);
      expect(element.observedExternalValues).toEqual([true]);
    }
  });

  describe("fillRef", () => {
    const EVAL_RESPONSE = (value: boolean): string =>
      `Script ran on page and returned:\n\`\`\`json\n${value}\n\`\`\``;

    class Field {
      currentValue = "";
      trackerValue = "";
      type = "text";
      disabled = false;
      readOnly = false;
      focused = false;
      inheritedDisabled = false;
      readonly events: string[] = [];
      readonly observedExternalValues: boolean[] = [];

      focus(): void {
        this.focused = true;
      }

      /** Mirrors the browser's :disabled, which is also true inside <fieldset disabled>. */
      matches(selector: string): boolean {
        return (
          selector === ":disabled" && (this.disabled || this.inheritedDisabled)
        );
      }

      dispatchEvent(event: { type: string }): boolean {
        if (event.type === "input") {
          // React only reacts when the value differs from what its tracker saw.
          const changed = this.currentValue !== this.trackerValue;
          this.observedExternalValues.push(changed);
          if (changed) this.trackerValue = this.currentValue;
        }
        this.events.push(event.type);
        return true;
      }
    }
    class Input extends Field {}
    class TextArea extends Field {}
    class Select extends Field {}

    class TestEvent {
      constructor(public readonly type: string) {}
    }

    /** Give the element React's own-property `value` that records writes in the tracker. */
    function trackValueWrites(element: Field): void {
      const nativeValue = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(element),
        "value",
      )!;
      Object.defineProperty(element, "value", {
        get(this: Field): string {
          return nativeValue.get!.call(this);
        },
        set(this: Field, value: string) {
          nativeValue.set!.call(this, value);
          this.trackerValue = value;
        },
      });
    }

    beforeEach(() => {
      for (const Element of [Input, TextArea, Select]) {
        Object.defineProperty(Element.prototype, "value", {
          configurable: true,
          get(this: Field): string {
            return this.currentValue;
          },
          set(this: Field, value: string) {
            this.currentValue = value;
          },
        });
      }
      vi.stubGlobal("HTMLInputElement", Input);
      vi.stubGlobal("HTMLTextAreaElement", TextArea);
      vi.stubGlobal("HTMLSelectElement", Select);
      vi.stubGlobal("Event", TestEvent);
    });

    function sentFunction(): (element: Field) => boolean {
      const call = callTool.mock.calls.find(
        ([name]) => name === "evaluate_script",
      );
      return new Function(`return (${call![1].function})`)();
    }

    it("sets the value through the prototype setter so a controlled field sees the change", async () => {
      callTool.mockResolvedValueOnce(EVAL_RESPONSE(true));

      await fillRef(callTool, "5", "hello world");

      expect(callTool).toHaveBeenCalledTimes(1);
      expect(callTool).toHaveBeenCalledWith("evaluate_script", {
        function: expect.any(String),
        args: ["5"],
      });
      for (const Element of [Input, TextArea]) {
        const element = new Element();
        trackValueWrites(element);
        expect(sentFunction()(element)).toBe(true);
        expect(element.currentValue).toBe("hello world");
        expect(element.focused).toBe(true);
        expect(element.events).toEqual(["input", "change"]);
        expect(element.observedExternalValues).toEqual([true]);
      }
    });

    it("leaves selects, non-text inputs and read-only or disabled fields to MCP fill", async () => {
      callTool.mockResolvedValueOnce(EVAL_RESPONSE(false));
      await fillRef(callTool, "5", "hello");

      const unhandled: Field[] = [
        new Select(),
        Object.assign(new Input(), { type: "checkbox" }),
        Object.assign(new Input(), { type: "file" }),
        Object.assign(new TextArea(), { readOnly: true }),
        Object.assign(new Input(), { disabled: true }),
        Object.assign(new Input(), { inheritedDisabled: true }),
        { currentValue: "" } as Field,
      ];
      for (const element of unhandled) {
        expect(sentFunction()(element)).toBe(false);
        expect(element.currentValue).toBe("");
      }
    });

    it("leaves a field disabled only via an ancestor <fieldset disabled> to MCP fill", async () => {
      callTool.mockResolvedValueOnce(EVAL_RESPONSE(false));
      await fillRef(callTool, "5", "hello");

      const element = Object.assign(new Input(), { inheritedDisabled: true });
      expect(element.disabled).toBe(false);
      expect(sentFunction()(element)).toBe(false);
      expect(element.currentValue).toBe("");
    });

    it("falls back to MCP fill when the native path declines", async () => {
      callTool
        .mockResolvedValueOnce(EVAL_RESPONSE(false))
        .mockResolvedValueOnce("");

      await fillRef(callTool, "5", "hello");

      expect(callTool).toHaveBeenNthCalledWith(2, "fill", {
        uid: "5",
        value: "hello",
      });
    });

    it("does not call MCP fill after the native path filled the field", async () => {
      callTool.mockResolvedValueOnce(EVAL_RESPONSE(true));

      await fillRef(callTool, "5", "hello");

      expect(callTool).not.toHaveBeenCalledWith("fill", expect.anything());
    });

    it("page.fill with a uid uses the native path", async () => {
      vi.spyOn(generation, "getCurrentGeneration").mockReturnValue(7);
      callTool
        .mockResolvedValueOnce(
          'Script ran on page and returned:\n```json\n{"generation":7,"mutations":0}\n```',
        )
        .mockResolvedValueOnce(EVAL_RESPONSE(true));

      await createPageHelper(callTool).fill("@g7:3", "hello");

      expect(callTool).toHaveBeenLastCalledWith("evaluate_script", {
        function: expect.stringContaining('"hello"'),
        args: ["3"],
      });
      expect(callTool).not.toHaveBeenCalledWith("fill", expect.anything());
    });
  });

  it.each([
    ["click", (page: ReturnType<typeof createPageHelper>) => page.click("@12")],
    [
      "fill",
      (page: ReturnType<typeof createPageHelper>) => page.fill("@12", "text"),
    ],
  ])(
    "page.%s rejects an unobserved uid before MCP acts",
    async (_name, action) => {
      callTool.mockResolvedValueOnce(
        "Script ran on page and returned:\n```json\nnull\n```",
      );

      await expect(action(createPageHelper(callTool))).rejects.toMatchObject({
        code: "STALE_REF",
      });
      expect(callTool).not.toHaveBeenCalledWith("click", expect.anything());
      expect(callTool).not.toHaveBeenCalledWith("fill", expect.anything());
    },
  );

  it("page.type calls type_text", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.type("hello");

    expect(callTool).toHaveBeenCalledWith("type_text", { text: "hello" });
  });

  it("page.press calls press_key", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.press("Enter");

    expect(callTool).toHaveBeenCalledWith("press_key", { key: "Enter" });
  });

  it("page.back calls navigate_page with back", async () => {
    callTool.mockResolvedValueOnce("");

    const page = createPageHelper(callTool);
    await page.back();

    expect(callTool).toHaveBeenCalledWith("navigate_page", { type: "back" });
  });
});

// --- 5. Script runner executes script content and only exposes script stdout ---

describe("runScript", () => {
  it("loads scripts when the temporary directory contains a #", () => {
    const dir = mkdtempSync(join(tmpdir(), "cda-#-"));
    try {
      // Use Node's ESM loader because Vitest rewrites dynamic imports.
      const cli = join(import.meta.dirname, "../bin/chrome-devtools-axi.ts");
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", cli, "run"],
        {
          input: 'console.log("a|b > c")',
          encoding: "utf8",
          env: { ...process.env, TMPDIR: dir, TEMP: dir },
          timeout: 20_000,
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toBe("a|b > c\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("captures script console.log output", async () => {
    const result = await runScript(
      `console.log("hello from script");`,
      callTool,
    );

    expect(result.stdout).toBe("hello from script\n");
  });

  it("captures multiple console.log lines", async () => {
    const result = await runScript(
      `console.log("line1"); console.log("line2");`,
      callTool,
    );

    expect(result.stdout).toBe("line1\nline2\n");
  });

  it("supports top-level await", async () => {
    callTool
      .mockResolvedValueOnce("") // navigate_page
      .mockResolvedValueOnce(OPEN_INFO_RESPONSE) // evaluate_script for url+status
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n"Example Domain"\n```',
      );

    const result = await runScript(
      `
await page.open("https://example.com");
const result = await page.eval("document.title");
console.log(result);
`,
      callTool,
    );

    expect(result.stdout).toBe("Example Domain\n");
  });

  it("supports default export function", async () => {
    const result = await runScript(
      `export default async function() { console.log("from export"); }`,
      callTool,
    );

    expect(result.stdout).toBe("from export\n");
  });

  it("returns empty stdout when script prints nothing", async () => {
    const result = await runScript(`const x = 1 + 2;`, callTool);

    expect(result.stdout).toBe("");
  });
});

// --- 6. Validation errors ---

describe("run command validation", () => {
  it("errors when stdin is a TTY (no script piped)", async () => {
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
    });

    await main(["run"]);

    Object.defineProperty(process.stdin, "isTTY", {
      value: undefined,
      configurable: true,
    });
    const output = String(write.mock.calls[0]?.[0]);
    expect(output).toContain("No script provided");
    expect(output).toContain("VALIDATION_ERROR");
    expect(process.exitCode).toBe(2);
  });
});

// --- 7. page.open falls back when no page/session ---

describe("page.open fallback", () => {
  it("falls back to new_page on session-closed error", async () => {
    callTool
      .mockRejectedValueOnce(new CdpError("session closed", "BROWSER_ERROR"))
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"url":"https://test.com","status":200}\n```',
      );

    const page = createPageHelper(callTool);
    await page.open("https://test.com");

    expect(callTool).toHaveBeenCalledWith("new_page", {
      url: "https://test.com",
    });
  });

  it("does not fall back on non-recoverable errors", async () => {
    callTool.mockRejectedValueOnce(new CdpError("some other error", "TIMEOUT"));

    const page = createPageHelper(callTool);
    await expect(page.open("https://test.com")).rejects.toThrow(
      "some other error",
    );
  });
});

// --- 8. page.snapshot strips wrapper headers ---

describe("page.snapshot header stripping", () => {
  it("strips MCP preamble from snapshot", async () => {
    callTool
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce(
        'Page snapshot captured.\n\n## Latest page snapshot\n\nRootWebArea "Hi"\n  uid=1 button "OK"',
      );

    const page = createPageHelper(callTool);
    const snap = await page.snapshot();

    expect(snap).toMatch(/^RootWebArea/);
    expect(snap).not.toContain("Latest page snapshot");
    expect(snap).not.toContain("Page snapshot captured");
  });
});

// --- 9. page.eval string and function both work ---

describe("page.eval variants", () => {
  it("wraps string expression in arrow function", async () => {
    callTool.mockResolvedValueOnce(
      "Script ran on page and returned:\n```json\ntrue\n```",
    );

    const page = createPageHelper(callTool);
    await page.eval("true");

    expect(callTool).toHaveBeenCalledWith("evaluate_script", {
      function: "() => (true)",
    });
  });

  it("serializes function argument", async () => {
    callTool.mockResolvedValueOnce(
      "Script ran on page and returned:\n```json\n[]\n```",
    );

    const page = createPageHelper(callTool);
    await page.eval(() => []);

    const fn = callTool.mock.calls[0][1].function;
    expect(fn).toContain("() => []");
  });

  it("sends a function value verbatim even when its parameter list spans lines", async () => {
    callTool.mockResolvedValueOnce(
      "Script ran on page and returned:\n```json\n3\n```",
    );
    const fn = new Function("return (\n  a,\n  b,\n) => a + b")() as (
      ...args: unknown[]
    ) => unknown;

    const page = createPageHelper(callTool);
    const result = await page.eval(fn);

    const sent = callTool.mock.calls[0][1].function;
    expect(sent).toBe(String(fn));
    expect(new Function(`return (${sent})`)()(1, 2)).toBe(3);
    expect(result).toBe(3);
  });

  it("unwraps an arrow IIFE so MCP receives a function (not a value)", async () => {
    callTool.mockResolvedValueOnce(
      "Script ran on page and returned:\n```json\n42\n```",
    );

    const page = createPageHelper(callTool);
    const result = await page.eval("(() => 42)()");

    // The function passed to MCP should be a callable arrow, not the IIFE
    // double-wrapped as `() => ((() => 42)())`.
    expect(callTool).toHaveBeenCalledWith("evaluate_script", {
      function: "() => 42",
    });
    expect(result).toBe(42);
  });

  it("unwraps a multi-statement arrow IIFE", async () => {
    callTool.mockResolvedValueOnce(
      "Script ran on page and returned:\n```json\n6\n```",
    );

    const page = createPageHelper(callTool);
    await page.eval("(() => { const x = 5; return x + 1 })()");

    expect(callTool).toHaveBeenCalledWith("evaluate_script", {
      function: "() => { const x = 5; return x + 1 }",
    });
  });

  it("unwraps an async arrow IIFE", async () => {
    callTool.mockResolvedValueOnce(
      "Script ran on page and returned:\n```json\n7\n```",
    );

    const page = createPageHelper(callTool);
    await page.eval("(async () => 7)()");

    expect(callTool).toHaveBeenCalledWith("evaluate_script", {
      function: "async () => 7",
    });
  });

  it("passes a bare arrow string through unchanged", async () => {
    callTool.mockResolvedValueOnce(
      "Script ran on page and returned:\n```json\n42\n```",
    );

    const page = createPageHelper(callTool);
    await page.eval("() => 42");

    expect(callTool).toHaveBeenCalledWith("evaluate_script", {
      function: "() => 42",
    });
  });
});

// --- 10. isUidRef detection ---

describe("isUidRef", () => {
  it("recognizes @-prefixed numeric refs", () => {
    expect(isUidRef("@12")).toBe(true);
    expect(isUidRef("@1_3")).toBe(true);
    expect(isUidRef("@26_181")).toBe(true);
  });

  it("recognizes bare numeric refs", () => {
    expect(isUidRef("5")).toBe(true);
    expect(isUidRef("26_181")).toBe(true);
  });

  it("recognizes generation-stamped refs", () => {
    expect(isUidRef("@g7:12")).toBe(true);
    expect(isUidRef("g7:12_3")).toBe(true);
  });

  it("rejects CSS selectors", () => {
    expect(isUidRef(".button")).toBe(false);
    expect(isUidRef("#main")).toBe(false);
    expect(isUidRef("a[href='/wiki']")).toBe(false);
    expect(isUidRef("input[name='q']")).toBe(false);
    expect(isUidRef("div > span")).toBe(false);
    expect(isUidRef("button.primary")).toBe(false);
  });
});

// --- 11. page.open returns { url, status } ---

describe("page.open return value", () => {
  it("returns url and status from navigation", async () => {
    callTool
      .mockResolvedValueOnce("") // navigate_page
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"url":"https://example.com/","status":200}\n```',
      );

    const page = createPageHelper(callTool);
    const result = await page.open("https://example.com");

    expect(result.url).toBe("https://example.com/");
    expect(result.status).toBe(200);
  });

  it("returns 404 status", async () => {
    callTool
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"url":"https://httpbin.org/status/404","status":404}\n```',
      );

    const page = createPageHelper(callTool);
    const result = await page.open("https://httpbin.org/status/404");

    expect(result.status).toBe(404);
  });

  it("returns null status when performance API unavailable", async () => {
    callTool
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce(
        'Script ran on page and returned:\n```json\n{"url":"https://example.com","status":null}\n```',
      );

    const page = createPageHelper(callTool);
    const result = await page.open("https://example.com");

    expect(result.status).toBeNull();
  });
});
