/** Inline body used by Mermaid Integration for Confluence (Connect macro `mermaid`). */
export function mermaidMacroSource(body: string): string | undefined {
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    // Attachment-backed v2 macros have an empty body. Keep those as raw macros.
    if (Object.keys(record).some((key) => key !== "diagramDefinition")) return undefined;
    return typeof record.diagramDefinition === "string" && record.diagramDefinition.trim()
      ? record.diagramDefinition : undefined;
  } catch { return undefined; }
}

/** Which Confluence macro a ```mermaid fence is written as on push. */
export type MermaidMacro = "mermaid-integration" | "narva";

const NARVA_APP = "336440d6-2d95-4275-833f-6351e86634e3/e5743d37-53d6-4daa-a3a1-acca68790e69";
const NARVA_MODULE = "static/mermaid-diagram";
export const NARVA_EXTENSION_KEY = `${NARVA_APP}/${NARVA_MODULE}`;

/** The free Narva "Mermaid Diagram" Forge macro (any app/environment id). */
export function isNarvaMermaidKey(key: string | undefined): boolean {
  return !!key && key.endsWith(`/${NARVA_MODULE}`);
}

const xmlText = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Storage for a Narva Mermaid macro: a Forge `ac:adf-extension`. Confluence
 * fills in the per-page `embedded-macro-context` on save, so it is omitted.
 */
export function narvaMermaidStorage(code: string, localId: string = crypto.randomUUID()): string {
  const node = (
    `<ac:adf-node type="extension">` +
    `<ac:adf-attribute key="extension-key">${NARVA_EXTENSION_KEY}</ac:adf-attribute>` +
    `<ac:adf-attribute key="extension-type">com.atlassian.ecosystem</ac:adf-attribute>` +
    `<ac:adf-attribute key="parameters">` +
    `<ac:adf-parameter key="local-id">${localId}</ac:adf-parameter>` +
    `<ac:adf-parameter key="extension-id">ari:cloud:ecosystem::extension/${NARVA_EXTENSION_KEY}</ac:adf-parameter>` +
    `<ac:adf-parameter key="extension-title">Mermaid Diagram</ac:adf-parameter>` +
    `<ac:adf-parameter key="layout">extension</ac:adf-parameter>` +
    `<ac:adf-parameter key="forge-environment">PRODUCTION</ac:adf-parameter>` +
    `<ac:adf-parameter key="guest-params"><ac:adf-parameter key="code">${xmlText(code.replace(/\n$/, ""))}</ac:adf-parameter></ac:adf-parameter>` +
    `</ac:adf-attribute>` +
    `<ac:adf-attribute key="text">Mermaid Diagram</ac:adf-attribute>` +
    `<ac:adf-attribute key="layout">default</ac:adf-attribute>` +
    `<ac:adf-attribute key="local-id">${localId}</ac:adf-attribute>` +
    `</ac:adf-node>`
  );
  return `<ac:adf-extension>${node}<ac:adf-fallback>${node}</ac:adf-fallback></ac:adf-extension>`;
}
