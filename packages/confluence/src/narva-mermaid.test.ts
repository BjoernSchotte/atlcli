import { describe, expect, test } from "bun:test";
import { adfToBlocks } from "./adf-to-blocks.js";
import { storageToBlocks } from "./export-blocks.js";
import { markdownToStorage, storageToMarkdown } from "./markdown.js";

const CODE = `C4Context
    title System context - Payments
    Person(customer, "Customer", "Buys products")
    Rel(shop, psp, "Requests payment", "HTTPS")`;

// Shape captured from a live Cloud page (Forge app, with per-page context).
const LIVE = (code: string) => {
  const node = `<ac:adf-node type="extension"><ac:adf-attribute key="extension-key">336440d6-2d95-4275-833f-6351e86634e3/e5743d37-53d6-4daa-a3a1-acca68790e69/static/mermaid-diagram</ac:adf-attribute><ac:adf-attribute key="extension-type">com.atlassian.ecosystem</ac:adf-attribute><ac:adf-attribute key="parameters"><ac:adf-parameter key="local-id">9f6c62ea</ac:adf-parameter><ac:adf-parameter key="embedded-macro-context"><ac:adf-parameter key="extension-data"><ac:adf-parameter key="type">macro</ac:adf-parameter></ac:adf-parameter></ac:adf-parameter><ac:adf-parameter key="guest-params"><ac:adf-parameter key="code">${code.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}</ac:adf-parameter></ac:adf-parameter></ac:adf-attribute><ac:adf-attribute key="text">Mermaid Diagram</ac:adf-attribute></ac:adf-node>`;
  return `<ac:adf-extension>${node}<ac:adf-fallback>${node}</ac:adf-fallback></ac:adf-extension>`;
};

describe("Narva Mermaid (Forge) macro", () => {
  test("pull decodes the live storage into a mermaid fence, once", () => {
    const md = storageToMarkdown(LIVE(CODE));
    expect(md.trim()).toBe("```mermaid\n" + CODE + "\n```");
  });

  test("push with mermaidMacro=narva writes the Forge extension", () => {
    const storage = markdownToStorage("```mermaid\n" + CODE + "\n```", { mermaidMacro: "narva" });
    expect(storage).toContain("<ac:adf-extension>");
    expect(storage).toContain("/static/mermaid-diagram");
    expect(storage).not.toContain('ac:name="mermaid"');
  });

  test("round trip is stable", () => {
    const md = "```mermaid\n" + CODE + "\n```\n";
    const storage = markdownToStorage(md, { mermaidMacro: "narva" });
    expect(storageToMarkdown(storage)).toBe(md);
    expect(markdownToStorage(storageToMarkdown(storage), { mermaidMacro: "narva" }).replace(/[0-9a-f-]{36}/g, "ID"))
      .toBe(storage.replace(/[0-9a-f-]{36}/g, "ID"));
  });

  test("escapes XML-significant characters in the source", () => {
    const code = 'graph TD\n  A["a < b & c"] --> B';
    const storage = markdownToStorage("```mermaid\n" + code + "\n```", { mermaidMacro: "narva" });
    expect(storageToMarkdown(storage).trim()).toBe("```mermaid\n" + code + "\n```");
  });

  test("default push is unchanged (Mermaid Integration macro)", () => {
    expect(markdownToStorage("```mermaid\ngraph TD\n```")).toContain('ac:name="mermaid"');
  });

  test("other Forge extensions stay raw", () => {
    const other = LIVE(CODE).replaceAll("static/mermaid-diagram", "static/other");
    expect(storageToMarkdown(other)).not.toContain("```mermaid");
  });

  test("mermaidMacro does not leak between calls", () => {
    markdownToStorage("x", { mermaidMacro: "narva" });
    expect(markdownToStorage("```mermaid\ngraph TD\n```")).toContain('ac:name="mermaid"');
  });
});

describe("Narva Mermaid export adapters", () => {
  test("Storage export yields one mermaid code block (not the fallback copy)", () => {
    const r = storageToBlocks(LIVE(CODE));
    expect(r.blocks).toEqual([{ type: "codeBlock", language: "mermaid", code: CODE }]);
  });

  test("Cloud ADF export yields a mermaid code block", () => {
    const adf = { type: "doc", version: 1, content: [{ type: "extension", attrs: {
      extensionType: "com.atlassian.ecosystem",
      extensionKey: "336440d6-2d95-4275-833f-6351e86634e3/e5743d37-53d6-4daa-a3a1-acca68790e69/static/mermaid-diagram",
      parameters: { guestParams: { code: CODE } },
    } }] };
    expect(adfToBlocks(adf).blocks).toEqual([{ type: "codeBlock", language: "mermaid", code: CODE }]);
  });
});
