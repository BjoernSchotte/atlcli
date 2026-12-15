import { mermaidMacroSource, narvaMermaidStorage, type MermaidMacro } from "./mermaid-macro.js";
import MarkdownIt from "markdown-it";
import taskLists from "markdown-it-task-lists";
import sub from "markdown-it-sub";
import sup from "markdown-it-sup";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { KNOWN_MACROS } from "./known-macros.js";
import {
  MACRO_REGEX,
  CONFLUENCE_MACRO_REGEX,
  PANEL_MACRO_REGEX,
  EXCERPT_MACRO_REGEX,
  EXCERPT_INCLUDE_REGEX,
  INCLUDE_MACRO_REGEX,
  GALLERY_MACRO_REGEX,
  ATTACHMENTS_MACRO_REGEX,
  MULTIMEDIA_MACRO_REGEX,
  WIDGET_MACRO_REGEX,
  SECTION_MACRO_REGEX,
  SECTION_COLUMN_REGEX,
  CHILDREN_MACRO_REGEX,
  CONTENT_BY_LABEL_REGEX,
  RECENTLY_UPDATED_REGEX,
  PAGETREE_MACRO_REGEX,
  TOC_ZONE_MACRO_REGEX,
  PAGE_PROPERTIES_MACRO_REGEX,
  PAGE_PROPERTIES_REPORT_REGEX,
  TASK_REPORT_MACRO_REGEX,
  LABELS_LIST_MACRO_REGEX,
  POPULAR_LABELS_MACRO_REGEX,
  RELATED_LABELS_MACRO_REGEX,
  BLOG_POSTS_MACRO_REGEX,
  SPACES_LIST_MACRO_REGEX,
  PAGE_INDEX_MACRO_REGEX,
  CONTRIBUTORS_MACRO_REGEX,
  CHANGE_HISTORY_MACRO_REGEX,
  LOREMIPSUM_MACRO_REGEX,
  TOC_PARAMETERS,
  parseMacroParams,
  replaceNestedBlocks,
  splitMacroTitle,
} from "./macro-syntax.js";
export { KNOWN_MACROS } from "./known-macros.js";
import { sha256HexOfUtf8 } from "./sha256.js";
import { encodeBase64, decodeBase64 } from "@atlcli/core";
import { stripFrontmatter } from "./frontmatter.js";
import { normalizeEmojiShortName } from "./emoji-projection.js";
import { narvaMermaidSourceFromAdfExtension, parseXml, type XmlElement } from "./export-blocks.js";
import { decodeHTML } from "entities";
import { mentionIdFromAttributes, STORAGE_MENTION_PATTERN, USERKEY_MENTION_PREFIX } from "./mention-ids.js";

// ============ Smart Link Types and Utilities ============

/** Display modes for Atlassian Smart Links */
export type SmartLinkAppearance = "inline" | "card" | "embed";

/** Options for markdown conversion functions */
export interface ConversionOptions {
  /** Base URL of the Atlassian instance (e.g., "https://company.atlassian.net") */
  baseUrl?: string;
  /** Emit deprecation warnings for legacy syntax */
  emitWarnings?: boolean;
  /** Callback for deprecation warnings */
  onWarning?: (message: string) => void;
  /**
   * Display names by mention id (`ConfluenceClient.mentionNames`), used when a
   * mention's storage carries no link body. Without a name the id is shown.
   */
  mentionNames?: ReadonlyMap<string, string>;
  /**
   * Macro a ```mermaid fence is written as on push. Pull decodes both.
   * Default `"mermaid-integration"`; `"narva"` is the free Narva Forge app.
   */
  mermaidMacro?: MermaidMacro;
}

/** URL patterns for detecting Atlassian product URLs */
const ATLASSIAN_URL_PATTERNS = {
  jira: /\/browse\/([A-Z][A-Z0-9]*-\d+)/i,
  confluence: /\/spaces\/([^\/]+)\/pages\/(\d+)/i,
  confluenceDisplay: /\/display\/([^\/]+)\//i,
  trello: /^https?:\/\/trello\.com\/(c|b)\/([a-zA-Z0-9]+)/i,
  bitbucket: /^https?:\/\/bitbucket\.org\/([^\/]+)\/([^\/]+)/i,
};

/**
 * Check if a URL matches the given baseUrl's hostname.
 */
function urlMatchesBaseUrl(url: string, baseUrl: string): boolean {
  try {
    const urlHost = new URL(url).hostname.toLowerCase();
    const baseHost = new URL(baseUrl).hostname.toLowerCase();
    return urlHost === baseHost;
  } catch {
    return false;
  }
}

/**
 * Check if a URL is an Atlassian product URL (Jira, Confluence, etc.)
 */
function isAtlassianUrl(url: string): boolean {
  return (
    ATLASSIAN_URL_PATTERNS.jira.test(url) ||
    ATLASSIAN_URL_PATTERNS.confluence.test(url) ||
    ATLASSIAN_URL_PATTERNS.confluenceDisplay.test(url) ||
    ATLASSIAN_URL_PATTERNS.trello.test(url) ||
    ATLASSIAN_URL_PATTERNS.bitbucket.test(url)
  );
}

// ============ Markdown Conversion ============

const md = new MarkdownIt({
  html: true,  // Allow HTML passthrough for macro placeholders
  linkify: true,
  breaks: false,
  // No smart quotes or (c)/--/... replacements: the Markdown is a sync copy of
  // the page, so a push must write the characters exactly as written. English
  // curly quotes are also wrong for most other languages.
  typographer: false,
})
  .use(taskLists, { label: true, labelAfter: false })
  .use(sub)  // ~subscript~
  .use(sup); // ^superscript^

// markdown-it writes `<br />\n`; Confluence keeps that newline as a leading
// space of the next line (in storage and ADF), so write the break alone.
md.renderer.rules.hardbreak = () => "<br />";

/** Macro for ```mermaid fences during the current (synchronous) markdownToStorage call. */
let activeMermaidMacro: MermaidMacro | undefined;

md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const info = (token.info || "").trim();
  const content = token.content;

  // This macro requires Mermaid Integration for Confluence to be installed.
  const narva = activeMermaidMacro === "narva";
  const mermaid = info.match(narva ? /^mermaid$/i : /^mermaid(?:\{theme="(default|forest|dark|neutral)"\})?$/i);
  if (mermaid && narva) return narvaMermaidStorage(content);
  if (mermaid) {
    const theme = (mermaid[1] ?? "default").toLowerCase();
    return `<ac:structured-macro ac:name="mermaid" ac:schema-version="1"><ac:parameter ac:name="theme">${theme}</ac:parameter>${serializePlainTextBody(JSON.stringify({ diagramDefinition: content }))}</ac:structured-macro>`;
  }

  // markdown-it ends fence content with the newline before the closing fence;
  // the pull side re-adds it, so drop exactly one to keep round trips stable.
  const code = content.endsWith("\n") ? content.slice(0, -1) : content;

  // Handle noformat blocks: ```noformat
  if (info.toLowerCase() === "noformat") {
    return `<ac:structured-macro ac:name="noformat">\n${serializePlainTextBody(code)}\n</ac:structured-macro>`;
  }

  // Parse extended syntax: ```lang{title="..." collapse}
  const extendedMatch = info.match(/^(\w*)\{(.+)\}$/);
  if (extendedMatch) {
    const lang = extendedMatch[1] || "";
    const attrsStr = extendedMatch[2];

    // Parse attributes
    const titleMatch = attrsStr.match(/title="([^"]*)"/);
    const hasCollapse = /\bcollapse\b/.test(attrsStr);

    const title = titleMatch ? titleMatch[1] : "";

    // Build Confluence code macro
    let macroHtml = `<ac:structured-macro ac:name="code">`;
    if (lang) {
      macroHtml += `\n<ac:parameter ac:name="language">${escapeHtml(lang)}</ac:parameter>`;
    }
    if (title) {
      macroHtml += `\n<ac:parameter ac:name="title">${escapeHtml(title)}</ac:parameter>`;
    }
    if (hasCollapse) {
      macroHtml += `\n<ac:parameter ac:name="collapse">true</ac:parameter>`;
    }
    macroHtml += `\n${serializePlainTextBody(code)}\n</ac:structured-macro>`;

    return macroHtml;
  }

  // Regular code block
  let macroHtml = `<ac:structured-macro ac:name="code">`;
  if (info) {
    macroHtml += `\n<ac:parameter ac:name="language">${escapeHtml(info)}</ac:parameter>`;
  }
  macroHtml += `\n${serializePlainTextBody(code)}\n</ac:structured-macro>`;
  return macroHtml;
};

/**
 * Supported Confluence macro types for ::: syntax
 */
const PANEL_MACROS = ["info", "note", "warning", "tip"];


// Draw.io macro names. Single source of truth so both regexes below stay in
// sync when a new variant is added.
const DRAWIO_MACRO_NAMES = "drawio|inc-drawio|drawio-sketch";
const DRAWIO_RAW_MACRO_REGEX = new RegExp(
  `^:::confluence\\s+(${DRAWIO_MACRO_NAMES})\\n[\\s\\S]*?<!--raw\\n([\\s\\S]*?)\\n-->[\\s\\S]*?^:::\\s*$`,
  "gm",
);
// `/v1` is canonical. The unversioned form remains accepted as legacy input.
const DRAWIO_MANAGED_MACRO_REGEX = /^<!--atlcli:drawio(?:\/v1)?\n([\s\S]*?)\n-->\n!\[[^\]]*\]\(\.\/(?:[\w.-]+\.attachments\/|attachments\/)[^)]+\)(?:\{[^}]+\})?\s*$/gm;

/**
 * Convert ::: macro blocks to placeholders, render markdown, then replace placeholders.
 * @param markdown - The markdown content to convert
 * @param options - Optional conversion options (baseUrl for smart links, warnings)
 */
export function markdownToStorage(markdown: string, options?: ConversionOptions): string {
  const previousMermaidMacro = activeMermaidMacro;
  activeMermaidMacro = options?.mermaidMacro;
  try {
    return markdownToStorageInner(markdown, options);
  } finally {
    activeMermaidMacro = previousMermaidMacro;
  }
}

function markdownToStorageInner(markdown: string, options?: ConversionOptions): string {
  // Strip frontmatter before processing (defensive - callers should also strip)
  const stripped = stripFrontmatter(markdown);

  const macros: { placeholder: string; html: string }[] = [];
  let placeholderIndex = 0;

  // Nested ::: blocks convert on their own first (innermost first), so each
  // block regex below sees a single level. Their own placeholder namespace
  // keeps the recursive calls from replacing the outer call's placeholders.
  const nested: string[] = [];
  const content = replaceNestedBlocks(stripped, (block) => {
    nested.push(markdownToStorage(block, options).trim());
    return `<!--ATLCLI_NESTED_${nested.length - 1}-->`;
  });

  // Inline macros (status ... bg) use plain-text placeholders: an HTML comment
  // at the start of a line opens a raw HTML block in markdown-it, which drops
  // the line's hard break and leaves the macro outside its paragraph.
  // Handle inline status macros: {status:color}text{status}
  let processed = content.replace(STATUS_REGEX, (_, color, text) => {
    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    const normalizedColor = color.charAt(0).toUpperCase() + color.slice(1).toLowerCase();
    const html = `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${escapeHtml(normalizedColor)}</ac:parameter><ac:parameter ac:name="title">${escapeHtml(text.trim())}</ac:parameter></ac:structured-macro>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle anchor macros: {#anchor-name}
  processed = processed.replace(ANCHOR_REGEX, (_, anchorName) => {
    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    const html = `<ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">${escapeHtml(anchorName)}</ac:parameter></ac:structured-macro>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle jira macros: {jira:PROJ-123} or {jira:PROJ-123|showSummary}
  // Note: This syntax is deprecated in favor of full URLs
  processed = processed.replace(JIRA_REGEX, (_, issueKey, jiraOpts) => {
    // Emit deprecation warning if enabled
    if (options?.emitWarnings && options?.onWarning) {
      const baseUrl = options.baseUrl || "https://your-instance.atlassian.net";
      options.onWarning(
        `Deprecation: {jira:${issueKey}} syntax is deprecated. ` +
        `Use [${issueKey}](${baseUrl}/browse/${issueKey}) instead.`
      );
    }

    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    let html = `<ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">${escapeHtml(issueKey)}</ac:parameter>`;
    if (jiraOpts) {
      // Parse options - handle columns= specially since it can contain commas
      // First extract columns= if present
      const columnsMatch = jiraOpts.match(/columns=([^,]*(?:,[^,=]*)*?)(?:,(?=\w+=)|,(?=showSummary|count)|$)/);
      let remainingOpts = jiraOpts;
      if (columnsMatch) {
        html += `<ac:parameter ac:name="columns">${escapeHtml(columnsMatch[1])}</ac:parameter>`;
        remainingOpts = jiraOpts.replace(columnsMatch[0], "").replace(/^,|,$/g, "");
      }
      // Parse remaining simple options
      const simpleOpts = remainingOpts.split(",").map((o: string) => o.trim()).filter(Boolean);
      for (const opt of simpleOpts) {
        if (opt === "showSummary") {
          html += `<ac:parameter ac:name="showSummary">true</ac:parameter>`;
        } else if (opt === "count") {
          html += `<ac:parameter ac:name="count">true</ac:parameter>`;
        }
      }
    }
    html += `</ac:structured-macro>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle date macros: {date:2024-01-15}
  processed = processed.replace(DATE_REGEX, (_, dateValue) => {
    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    const html = `<time datetime="${escapeHtml(dateValue)}" />`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle emoticons: :smile: :thumbs-up: :+1: etc.
  processed = processed.replace(EMOTICON_REGEX, (match, name) => {
    const emoticonName = normalizeEmojiShortName(name);
    if (!emoticonName) return match;
    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    const html = `<ac:emoticon ac:name="${escapeHtml(emoticonName)}" />`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle user mentions: @[Display Name](account-id)
  processed = processed.replace(MENTION_REGEX, (_, escapedName: string, id: string) => {
    // `\[` and `\]` let a name carry brackets ("Max Muster [extern]"); an empty name is unnamed.
    const displayName = escapedName.replace(/\\(.)/g, "$1") || id;
    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    const user = id.startsWith(USERKEY_MENTION_PREFIX)
      ? `ri:userkey="${escapeHtml(id.slice(USERKEY_MENTION_PREFIX.length))}"`
      : `ri:account-id="${escapeHtml(id)}"`;
    // An unnamed mention (`@[id](id)`) gets no link body, so Confluence shows the live name.
    const body = displayName === id ? "" : `<ac:plain-text-link-body>${cdataSection(displayName)}</ac:plain-text-link-body>`;
    const html = `<ac:link><ri:user ${user} />${body}</ac:link>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle colored text: {color:red}text{color}
  processed = processed.replace(COLOR_REGEX, (_, color, text) => {
    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    const normalizedColor = color.trim();
    // Render inner markdown and strip wrapping <p> tags for inline use
    const innerHtml = md.render(text.trim()).replace(/^<p>|<\/p>\n?$/g, '');
    const html = `<span style="color: ${escapeHtml(normalizedColor)};">${innerHtml}</span>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle background color: {bg:yellow}text{bg}
  processed = processed.replace(BG_COLOR_REGEX, (_, color, text) => {
    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    const normalizedColor = color.trim();
    const innerHtml = md.render(text.trim()).replace(/^<p>|<\/p>\n?$/g, '');
    const html = `<span style="background-color: ${escapeHtml(normalizedColor)};">${innerHtml}</span>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle panel macro with parameters: :::panel title="Title" bgColor="#fff"
  processed = processed.replace(PANEL_MACRO_REGEX, (_, params, content) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    const trimmedContent = (content || "").trim();

    // Parse parameters
    const titleMatch = params?.match(/title="([^"]*)"/i);
    const bgColorMatch = params?.match(/bgColor="([^"]*)"/i);
    const borderColorMatch = params?.match(/borderColor="([^"]*)"/i);

    let panelHtml = `<ac:structured-macro ac:name="panel">`;
    if (titleMatch) {
      panelHtml += `\n<ac:parameter ac:name="title">${escapeHtml(titleMatch[1])}</ac:parameter>`;
    }
    if (bgColorMatch) {
      panelHtml += `\n<ac:parameter ac:name="bgColor">${escapeHtml(bgColorMatch[1])}</ac:parameter>`;
    }
    if (borderColorMatch) {
      panelHtml += `\n<ac:parameter ac:name="borderColor">${escapeHtml(borderColorMatch[1])}</ac:parameter>`;
    }
    panelHtml += `\n<ac:rich-text-body>\n${md.render(trimmedContent).trim()}\n</ac:rich-text-body>\n</ac:structured-macro>`;

    macros.push({ placeholder, html: panelHtml });
    return placeholder;
  });

  // Handle excerpt macro: :::excerpt name="intro" hidden
  processed = processed.replace(EXCERPT_MACRO_REGEX, (_, params, content) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    const trimmedContent = (content || "").trim();

    // Parse parameters
    const nameMatch = params?.match(/name="([^"]*)"/i);
    const hasHidden = params ? /\bhidden\b/i.test(params) : false;

    let excerptHtml = `<ac:structured-macro ac:name="excerpt">`;
    if (nameMatch) {
      excerptHtml += `\n<ac:parameter ac:name="name">${escapeHtml(nameMatch[1])}</ac:parameter>`;
    }
    if (hasHidden) {
      excerptHtml += `\n<ac:parameter ac:name="hidden">true</ac:parameter>`;
    }
    excerptHtml += `\n<ac:rich-text-body>\n${md.render(trimmedContent).trim()}\n</ac:rich-text-body>\n</ac:structured-macro>`;

    macros.push({ placeholder, html: excerptHtml });
    return placeholder;
  });

  // Handle excerpt-include macro: :::excerpt-include page="id" name="name"
  processed = processed.replace(EXCERPT_INCLUDE_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    // Parse parameters
    const pageMatch = params?.match(/page="([^"]*)"/i);
    const nameMatch = params?.match(/name="([^"]*)"/i);
    const noPanelMatch = params ? /\bnopanel\b/i.test(params) : false;

    // excerpt-include uses ri:content-id for page reference
    let html = `<ac:structured-macro ac:name="excerpt-include">`;
    if (pageMatch) {
      html += `\n<ac:parameter ac:name=""><ri:page ri:content-id="${escapeHtml(pageMatch[1])}" /></ac:parameter>`;
    }
    if (nameMatch) {
      html += `\n<ac:parameter ac:name="name">${escapeHtml(nameMatch[1])}</ac:parameter>`;
    }
    if (noPanelMatch) {
      html += `\n<ac:parameter ac:name="nopanel">true</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle include macro: :::include page="id"
  processed = processed.replace(INCLUDE_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    // Parse parameters
    const pageMatch = params?.match(/page="([^"]*)"/i);

    let html = `<ac:structured-macro ac:name="include">`;
    if (pageMatch) {
      html += `\n<ac:parameter ac:name=""><ri:page ri:content-id="${escapeHtml(pageMatch[1])}" /></ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle gallery macro: :::gallery columns=3
  processed = processed.replace(GALLERY_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    // Parse parameters
    const columnsMatch = params?.match(/columns=(\d+)/i);
    const includeMatch = params?.match(/include="([^"]*)"/i);
    const excludeMatch = params?.match(/exclude="([^"]*)"/i);

    let html = `<ac:structured-macro ac:name="gallery">`;
    if (columnsMatch) {
      html += `\n<ac:parameter ac:name="columns">${escapeHtml(columnsMatch[1])}</ac:parameter>`;
    }
    if (includeMatch) {
      html += `\n<ac:parameter ac:name="include">${escapeHtml(includeMatch[1])}</ac:parameter>`;
    }
    if (excludeMatch) {
      html += `\n<ac:parameter ac:name="exclude">${escapeHtml(excludeMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle attachments macro: :::attachments patterns="*.pdf"
  processed = processed.replace(ATTACHMENTS_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    // Parse parameters
    const patternsMatch = params?.match(/patterns="([^"]*)"/i);
    const sortMatch = params?.match(/sort="([^"]*)"/i);
    const oldMatch = params ? /\bold\b/i.test(params) : false;

    let html = `<ac:structured-macro ac:name="attachments">`;
    if (patternsMatch) {
      html += `\n<ac:parameter ac:name="patterns">${escapeHtml(patternsMatch[1])}</ac:parameter>`;
    }
    if (sortMatch) {
      html += `\n<ac:parameter ac:name="sort">${escapeHtml(sortMatch[1])}</ac:parameter>`;
    }
    if (oldMatch) {
      html += `\n<ac:parameter ac:name="old">true</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle multimedia macro: :::multimedia file="video.mp4" width="640" height="480"
  // Multimedia is for ATTACHED files, not external URLs (use widget for external)
  // Uses ri:attachment with ri:filename
  processed = processed.replace(MULTIMEDIA_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    // Parse parameters
    const fileMatch = params?.match(/file="([^"]*)"/i);
    const widthMatch = params?.match(/width="([^"]*)"/i);
    const heightMatch = params?.match(/height="([^"]*)"/i);
    const autostartMatch = params ? /\bautostart\b/i.test(params) : false;

    let html = `<ac:structured-macro ac:name="multimedia">`;
    if (fileMatch) {
      // File parameter uses ri:attachment with ri:filename
      html += `\n<ac:parameter ac:name="name"><ri:attachment ri:filename="${escapeHtml(fileMatch[1])}" /></ac:parameter>`;
    }
    if (widthMatch) {
      html += `\n<ac:parameter ac:name="width">${escapeHtml(widthMatch[1])}</ac:parameter>`;
    }
    if (heightMatch) {
      html += `\n<ac:parameter ac:name="height">${escapeHtml(heightMatch[1])}</ac:parameter>`;
    }
    if (autostartMatch) {
      html += `\n<ac:parameter ac:name="autostart">true</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle widget macro: :::widget url="..."
  // URL uses ri:url element with ri:value attribute
  processed = processed.replace(WIDGET_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    // Parse parameters
    const urlMatch = params?.match(/url="([^"]*)"/i);
    const widthMatch = params?.match(/width="([^"]*)"/i);
    const heightMatch = params?.match(/height="([^"]*)"/i);

    let html = `<ac:structured-macro ac:name="widget">`;
    if (heightMatch) {
      html += `\n<ac:parameter ac:name="height">${escapeHtml(heightMatch[1])}</ac:parameter>`;
    }
    if (widthMatch) {
      html += `\n<ac:parameter ac:name="width">${escapeHtml(widthMatch[1])}</ac:parameter>`;
    }
    if (urlMatch) {
      // URL parameter uses ri:url with ri:value attribute
      html += `\n<ac:parameter ac:name="url"><ri:url ri:value="${escapeHtml(urlMatch[1])}" /></ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle section macro with nested columns
  // Section contains column macros inside
  processed = processed.replace(SECTION_MACRO_REGEX, (_, params, content) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    // Parse section parameters
    const hasBorder = params ? /\bborder\b/i.test(params) : false;

    // Process columns inside the section
    let columnsHtml = "";
    let columnMatch;
    SECTION_COLUMN_REGEX.lastIndex = 0;

    while ((columnMatch = SECTION_COLUMN_REGEX.exec(content)) !== null) {
      const columnParams = columnMatch[1] || "";
      const columnContent = columnMatch[2].trim();

      const widthMatch = columnParams.match(/width="([^"]*)"/i);

      let columnHtml = `<ac:structured-macro ac:name="column">`;
      if (widthMatch) {
        columnHtml += `\n<ac:parameter ac:name="width">${escapeHtml(widthMatch[1])}</ac:parameter>`;
      }
      columnHtml += `\n<ac:rich-text-body>\n${md.render(columnContent).trim()}\n</ac:rich-text-body>\n</ac:structured-macro>`;
      columnsHtml += columnHtml + "\n";
    }

    let sectionHtml = `<ac:structured-macro ac:name="section">`;
    if (hasBorder) {
      sectionHtml += `\n<ac:parameter ac:name="border">true</ac:parameter>`;
    }
    sectionHtml += `\n<ac:rich-text-body>\n${columnsHtml}</ac:rich-text-body>\n</ac:structured-macro>`;

    macros.push({ placeholder, html: sectionHtml });
    return placeholder;
  });

  // Handle children macro: :::children depth=2 sort="title" all
  processed = processed.replace(CHILDREN_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const depthMatch = params?.match(/depth=(\d+)/i);
    const sortMatch = params?.match(/sort="([^"]*)"/i);
    const pageMatch = params?.match(/page="([^"]*)"/i);
    const hasAll = params ? /\ball\b/i.test(params) : false;
    const hasReverse = params ? /\breverse\b/i.test(params) : false;

    let html = `<ac:structured-macro ac:name="children">`;
    if (pageMatch) {
      // Page parameter requires ac:link wrapper with ri:page element
      html += `\n<ac:parameter ac:name="page"><ac:link><ri:page ri:content-title="${escapeHtml(pageMatch[1])}" /></ac:link></ac:parameter>`;
    }
    if (depthMatch) {
      html += `\n<ac:parameter ac:name="depth">${escapeHtml(depthMatch[1])}</ac:parameter>`;
    }
    if (sortMatch) {
      html += `\n<ac:parameter ac:name="sort">${escapeHtml(sortMatch[1])}</ac:parameter>`;
    }
    if (hasAll) {
      html += `\n<ac:parameter ac:name="all">true</ac:parameter>`;
    }
    if (hasReverse) {
      html += `\n<ac:parameter ac:name="reverse">true</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle content-by-label macro: :::content-by-label labels="label1,label2" spaces="SPACE" max=10
  processed = processed.replace(CONTENT_BY_LABEL_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const labelsMatch = params?.match(/labels="([^"]*)"/i);
    const spacesMatch = params?.match(/spaces="([^"]*)"/i);
    const maxMatch = params?.match(/max=(\d+)/i);
    const sortMatch = params?.match(/sort="([^"]*)"/i);

    let html = `<ac:structured-macro ac:name="contentbylabel">`;
    if (labelsMatch) {
      html += `\n<ac:parameter ac:name="labels">${escapeHtml(labelsMatch[1])}</ac:parameter>`;
    }
    if (spacesMatch) {
      html += `\n<ac:parameter ac:name="spaces">${escapeHtml(spacesMatch[1])}</ac:parameter>`;
    }
    if (maxMatch) {
      html += `\n<ac:parameter ac:name="max">${escapeHtml(maxMatch[1])}</ac:parameter>`;
    }
    if (sortMatch) {
      html += `\n<ac:parameter ac:name="sort">${escapeHtml(sortMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle recently-updated macro: :::recently-updated max=10 spaces="SPACE"
  processed = processed.replace(RECENTLY_UPDATED_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const maxMatch = params?.match(/max=(\d+)/i);
    const spacesMatch = params?.match(/spaces="([^"]*)"/i);
    const typesMatch = params?.match(/types="([^"]*)"/i);

    let html = `<ac:structured-macro ac:name="recently-updated">`;
    if (maxMatch) {
      html += `\n<ac:parameter ac:name="max">${escapeHtml(maxMatch[1])}</ac:parameter>`;
    }
    if (spacesMatch) {
      html += `\n<ac:parameter ac:name="spaces">${escapeHtml(spacesMatch[1])}</ac:parameter>`;
    }
    if (typesMatch) {
      html += `\n<ac:parameter ac:name="types">${escapeHtml(typesMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle pagetree macro: :::pagetree root="PageName" startDepth=2
  processed = processed.replace(PAGETREE_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const rootMatch = params?.match(/root="([^"]*)"/i);
    const startDepthMatch = params?.match(/startDepth=(\d+)/i);
    const hasExpandCollapseAll = params ? /\bexpandCollapseAll\b/i.test(params) : false;
    const hasSearchBox = params ? /\bsearchBox\b/i.test(params) : false;

    let html = `<ac:structured-macro ac:name="pagetree">`;
    if (rootMatch) {
      // Root parameter requires ac:link wrapper with ri:page element
      html += `\n<ac:parameter ac:name="root"><ac:link><ri:page ri:content-title="${escapeHtml(rootMatch[1])}" /></ac:link></ac:parameter>`;
    }
    if (startDepthMatch) {
      html += `\n<ac:parameter ac:name="startDepth">${escapeHtml(startDepthMatch[1])}</ac:parameter>`;
    }
    if (hasExpandCollapseAll) {
      html += `\n<ac:parameter ac:name="expandCollapseAll">true</ac:parameter>`;
    }
    if (hasSearchBox) {
      html += `\n<ac:parameter ac:name="searchBox">true</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle toc-zone macro: :::toc-zone minLevel=2 maxLevel=4
  processed = processed.replace(TOC_ZONE_MACRO_REGEX, (_, params, content) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    const trimmedContent = (content || "").trim();

    const minLevelMatch = params?.match(/minLevel=(\d+)/i);
    const maxLevelMatch = params?.match(/maxLevel=(\d+)/i);
    const locationMatch = params?.match(/location=(top|bottom)/i);

    let html = `<ac:structured-macro ac:name="toc-zone">`;
    if (minLevelMatch) {
      html += `\n<ac:parameter ac:name="minLevel">${escapeHtml(minLevelMatch[1])}</ac:parameter>`;
    }
    if (maxLevelMatch) {
      html += `\n<ac:parameter ac:name="maxLevel">${escapeHtml(maxLevelMatch[1])}</ac:parameter>`;
    }
    if (locationMatch) {
      html += `\n<ac:parameter ac:name="location">${escapeHtml(locationMatch[1])}</ac:parameter>`;
    }
    const innerHtml = md.render(trimmedContent).trim();
    html += `\n<ac:rich-text-body>${innerHtml}</ac:rich-text-body>`;
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle page-properties macro: :::page-properties id="info"
  // Confluence calls this "details" internally
  processed = processed.replace(PAGE_PROPERTIES_MACRO_REGEX, (_, params, content) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    const trimmedContent = (content || "").trim();

    const idMatch = params?.match(/id="([^"]*)"/i);
    const hasHidden = params ? /\bhidden\b/i.test(params) : false;

    let html = `<ac:structured-macro ac:name="details">`;
    if (idMatch) {
      html += `\n<ac:parameter ac:name="id">${escapeHtml(idMatch[1])}</ac:parameter>`;
    }
    if (hasHidden) {
      html += `\n<ac:parameter ac:name="hidden">true</ac:parameter>`;
    }
    const innerHtml = md.render(trimmedContent).trim();
    html += `\n<ac:rich-text-body>${innerHtml}</ac:rich-text-body>`;
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle page-properties-report macro: :::page-properties-report labels="status"
  // Confluence calls this "detailssummary" internally
  processed = processed.replace(PAGE_PROPERTIES_REPORT_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const labelsMatch = params?.match(/labels="([^"]*)"/i);
    const spacesMatch = params?.match(/spaces="([^"]*)"/i);
    const cqlMatch = params?.match(/cql="([^"]*)"/i);
    const headingsMatch = params?.match(/headings="([^"]*)"/i);
    const sortByMatch = params?.match(/sortBy="([^"]*)"/i);
    const pageSizeMatch = params?.match(/pageSize=(\d+)/i);

    let html = `<ac:structured-macro ac:name="detailssummary">`;
    if (labelsMatch) {
      html += `\n<ac:parameter ac:name="label">${escapeHtml(labelsMatch[1])}</ac:parameter>`;
    }
    if (spacesMatch) {
      html += `\n<ac:parameter ac:name="spaces">${escapeHtml(spacesMatch[1])}</ac:parameter>`;
    }
    if (cqlMatch) {
      html += `\n<ac:parameter ac:name="cql">${escapeHtml(cqlMatch[1])}</ac:parameter>`;
    }
    if (headingsMatch) {
      html += `\n<ac:parameter ac:name="headings">${escapeHtml(headingsMatch[1])}</ac:parameter>`;
    }
    if (sortByMatch) {
      html += `\n<ac:parameter ac:name="sortBy">${escapeHtml(sortByMatch[1])}</ac:parameter>`;
    }
    if (pageSizeMatch) {
      html += `\n<ac:parameter ac:name="pageSize">${escapeHtml(pageSizeMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle task-report macro: :::task-report spaces="DEV" labels="sprint-1"
  // Confluence calls this "tasks-report-macro" internally
  processed = processed.replace(TASK_REPORT_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const spacesMatch = params?.match(/spaces="([^"]*)"/i);
    const labelsMatch = params?.match(/labels="([^"]*)"/i);
    const daysMatch = params?.match(/days=(\d+)/i);
    const assigneeMatch = params?.match(/assignee="([^"]*)"/i);
    const statusMatch = params?.match(/status=(complete|incomplete)/i);

    let html = `<ac:structured-macro ac:name="tasks-report-macro">`;
    if (spacesMatch) {
      html += `\n<ac:parameter ac:name="spaces">${escapeHtml(spacesMatch[1])}</ac:parameter>`;
    }
    if (labelsMatch) {
      html += `\n<ac:parameter ac:name="labels">${escapeHtml(labelsMatch[1])}</ac:parameter>`;
    }
    if (daysMatch) {
      html += `\n<ac:parameter ac:name="days">${escapeHtml(daysMatch[1])}</ac:parameter>`;
    }
    if (assigneeMatch) {
      html += `\n<ac:parameter ac:name="assignee">${escapeHtml(assigneeMatch[1])}</ac:parameter>`;
    }
    if (statusMatch) {
      html += `\n<ac:parameter ac:name="status">${escapeHtml(statusMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle labels-list macro: :::labels
  processed = processed.replace(LABELS_LIST_MACRO_REGEX, () => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    const html = `<ac:structured-macro ac:name="labels-list"/>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle popular-labels macro: :::popular-labels count=20 spaces="DEV"
  processed = processed.replace(POPULAR_LABELS_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const countMatch = params?.match(/count=(\d+)/i);
    const spacesMatch = params?.match(/spaces="([^"]*)"/i);
    const styleMatch = params?.match(/style=(list|heatmap)/i);

    let html = `<ac:structured-macro ac:name="popular-labels">`;
    if (countMatch) {
      html += `\n<ac:parameter ac:name="count">${escapeHtml(countMatch[1])}</ac:parameter>`;
    }
    if (spacesMatch) {
      html += `\n<ac:parameter ac:name="spaces">${escapeHtml(spacesMatch[1])}</ac:parameter>`;
    }
    if (styleMatch) {
      html += `\n<ac:parameter ac:name="style">${escapeHtml(styleMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle related-labels macro: :::related-labels labels="api,docs"
  processed = processed.replace(RELATED_LABELS_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const labelsMatch = params?.match(/labels="([^"]*)"/i);

    let html = `<ac:structured-macro ac:name="related-labels">`;
    if (labelsMatch) {
      html += `\n<ac:parameter ac:name="labels">${escapeHtml(labelsMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle blog-posts macro: :::blog-posts max=10 spaces="DEV,OPS" author="557058:abc" labels="news"
  processed = processed.replace(BLOG_POSTS_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const maxMatch = params?.match(/max=(\d+)/i);
    const spacesMatch = params?.match(/spaces="([^"]*)"/i);
    const authorMatch = params?.match(/author="([^"]*)"/i);
    const labelsMatch = params?.match(/labels="([^"]*)"/i);
    const timeMatch = params?.match(/time="([^"]*)"/i);
    const sortMatch = params?.match(/sort=(created|modified|creation|title)/i);
    const contentMatch = params?.match(/content=(titles|excerpts|full)/i);

    let html = `<ac:structured-macro ac:name="blog-posts">`;
    if (maxMatch) {
      html += `\n<ac:parameter ac:name="max">${escapeHtml(maxMatch[1])}</ac:parameter>`;
    }
    // spaces param requires ri:space elements for each space key
    if (spacesMatch && spacesMatch[1]) {
      const spaceKeys = spacesMatch[1].split(",").map((s: string) => s.trim()).filter((s: string) => s);
      if (spaceKeys.length > 0) {
        const spaceElements = spaceKeys.map((key: string) => `<ri:space ri:space-key="${escapeHtml(key)}"/>`).join("");
        html += `\n<ac:parameter ac:name="spaces">${spaceElements}</ac:parameter>`;
      }
    }
    // author param requires ri:user element with account-id
    if (authorMatch && authorMatch[1]) {
      html += `\n<ac:parameter ac:name="author"><ri:user ri:account-id="${escapeHtml(authorMatch[1])}"/></ac:parameter>`;
    }
    if (labelsMatch) {
      html += `\n<ac:parameter ac:name="labels">${escapeHtml(labelsMatch[1])}</ac:parameter>`;
    }
    if (timeMatch) {
      html += `\n<ac:parameter ac:name="time">${escapeHtml(timeMatch[1])}</ac:parameter>`;
    }
    if (sortMatch) {
      html += `\n<ac:parameter ac:name="sort">${escapeHtml(sortMatch[1])}</ac:parameter>`;
    }
    if (contentMatch) {
      html += `\n<ac:parameter ac:name="content">${escapeHtml(contentMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle spaces-list macro: :::spaces-list spaces="DEV,OPS"
  processed = processed.replace(SPACES_LIST_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const spacesMatch = params?.match(/spaces="([^"]*)"/i);
    const widthMatch = params?.match(/width="([^"]*)"/i);
    const themeMatch = params?.match(/theme=(?:"([^"]*)"|(\w+))/i);

    let html = `<ac:structured-macro ac:name="spaces-list">`;
    if (spacesMatch) {
      html += `\n<ac:parameter ac:name="spaces">${escapeHtml(spacesMatch[1])}</ac:parameter>`;
    }
    if (widthMatch) {
      html += `\n<ac:parameter ac:name="width">${escapeHtml(widthMatch[1])}</ac:parameter>`;
    }
    if (themeMatch) {
      const theme = themeMatch[1] || themeMatch[2];
      html += `\n<ac:parameter ac:name="theme">${escapeHtml(theme)}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle page-index macro: :::page-index
  processed = processed.replace(PAGE_INDEX_MACRO_REGEX, () => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    const html = `<ac:structured-macro ac:name="index"/>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle contributors macro: :::contributors mode=list limit=10
  processed = processed.replace(CONTRIBUTORS_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const modeMatch = params?.match(/mode=(list|inline)/i);
    const limitMatch = params?.match(/limit=(\d+)/i);
    const showCountMatch = params?.match(/showCount=(true|false)/i);
    const orderMatch = params?.match(/order=(name|count|update)/i);
    const scopeMatch = params?.match(/scope=(page|descendants)/i);

    let html = `<ac:structured-macro ac:name="contributors">`;
    if (modeMatch) {
      html += `\n<ac:parameter ac:name="mode">${escapeHtml(modeMatch[1])}</ac:parameter>`;
    }
    if (limitMatch) {
      html += `\n<ac:parameter ac:name="limit">${escapeHtml(limitMatch[1])}</ac:parameter>`;
    }
    if (showCountMatch) {
      html += `\n<ac:parameter ac:name="showCount">${escapeHtml(showCountMatch[1])}</ac:parameter>`;
    }
    if (orderMatch) {
      html += `\n<ac:parameter ac:name="order">${escapeHtml(orderMatch[1])}</ac:parameter>`;
    }
    if (scopeMatch) {
      html += `\n<ac:parameter ac:name="scope">${escapeHtml(scopeMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle change-history macro: :::change-history limit=10
  processed = processed.replace(CHANGE_HISTORY_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const limitMatch = params?.match(/limit=(\d+)/i);

    let html = `<ac:structured-macro ac:name="change-history">`;
    if (limitMatch) {
      html += `\n<ac:parameter ac:name="limit">${escapeHtml(limitMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle loremipsum macro: :::loremipsum paragraphs=3
  processed = processed.replace(LOREMIPSUM_MACRO_REGEX, (_, params) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    const paragraphsMatch = params?.match(/paragraphs=(\d+)/i);

    let html = `<ac:structured-macro ac:name="loremipsum">`;
    if (paragraphsMatch) {
      html += `\n<ac:parameter ac:name="paragraphs">${escapeHtml(paragraphsMatch[1])}</ac:parameter>`;
    }
    html += `\n</ac:structured-macro>`;

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Restore managed Draw.io blocks before generic Markdown rendering. The
  // original macro XML is retained verbatim, including app-specific metadata.
  processed = processed.replace(DRAWIO_MANAGED_MACRO_REGEX, (_, rawXml) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    macros.push({ placeholder, html: rawXml });
    return placeholder;
  });

  // Handle preserved :::confluence blocks (restore raw XML)
  processed = processed.replace(CONFLUENCE_MACRO_REGEX, (_, macroName, content) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    // Extract raw XML from <!--raw ... --> comment
    const rawMatch = content.match(/<!--raw\n([\s\S]*?)\n-->/);
    if (rawMatch) {
      macros.push({ placeholder, html: rawMatch[1] });
    } else {
      // No raw content - create empty macro placeholder
      macros.push({ placeholder, html: `<!-- atlcli: ${macroName} macro content lost -->` });
    }

    return placeholder;
  });

  // Replace ::: blocks with placeholders
  processed = processed.replace(MACRO_REGEX, (_, macro, title, content) => {
    const trimmedContent = (content || "").trim();
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

    let html: string;

    // A quoted title may be followed by parameters (`"Details" expanded=true`);
    // only the quoted part is the title. Unsupported parameters are dropped and
    // reported by `docs check`.
    const stripQuotes = (t: string | undefined): string | undefined => splitMacroTitle(t).title;

    if (macro === "toc") {
      // For toc the capture holds parameters: `:::toc minLevel=2 maxLevel=3`
      let tocParams = "";
      for (const [key, value] of parseMacroParams(title)) {
        const name = TOC_PARAMETERS.get(key.toLowerCase());
        if (name) tocParams += `\n<ac:parameter ac:name="${name}">${escapeHtml(value)}</ac:parameter>`;
      }
      html = tocParams
        ? `<ac:structured-macro ac:name="toc">${tocParams}\n</ac:structured-macro>`
        : `<ac:structured-macro ac:name="toc"/>`;
    } else if (macro === "expand") {
      const expandTitle = stripQuotes(title) || "Click to expand";
      html = `<ac:structured-macro ac:name="expand">
<ac:parameter ac:name="title">${escapeHtml(expandTitle)}</ac:parameter>
<ac:rich-text-body>
${md.render(trimmedContent).trim()}
</ac:rich-text-body>
</ac:structured-macro>`;
    } else if (PANEL_MACROS.includes(macro)) {
      // Panel macros: info, note, warning, tip
      let panelHtml = `<ac:structured-macro ac:name="${macro}">`;
      const panelTitle = stripQuotes(title);
      if (panelTitle) {
        panelHtml += `\n<ac:parameter ac:name="title">${escapeHtml(panelTitle)}</ac:parameter>`;
      }
      panelHtml += `
<ac:rich-text-body>
${md.render(trimmedContent).trim()}
</ac:rich-text-body>
</ac:structured-macro>`;
      html = panelHtml;
    } else {
      // Unknown macro - keep original
      return _;
    }

    macros.push({ placeholder, html });
    return placeholder;
  });

  // Protect inline code from attachment processing
  // Replace `...` with placeholders to prevent matching attachment patterns inside code
  const inlineCodeBlocks: string[] = [];
  processed = processed.replace(/`[^`]+`/g, (match) => {
    const idx = inlineCodeBlocks.length;
    inlineCodeBlocks.push(match);
    return `<!--INLINE_CODE_${idx}-->`;
  });

  // Handle Confluence wiki attachment syntax: !filename.ext! or !filename.ext|alt text!
  // This allows users to use familiar Confluence syntax in markdown
  processed = processed.replace(
    /!([^|!\s]+\.\w+)(?:\|([^!]*))?!/g,
    (_, filename, alt) => {
      const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
      // Determine if it's an image or other attachment
      if (isImageFile(filename)) {
        let html = `<ac:image><ri:attachment ri:filename="${escapeHtml(filename)}"`;
        if (alt) html += ` ac:alt="${escapeHtml(alt.trim())}"`;
        html += `/></ac:image>`;
        macros.push({ placeholder, html });
      } else {
        const linkText = alt?.trim() || filename;
        const html = `<ac:link><ri:attachment ri:filename="${escapeHtml(filename)}"/><ac:plain-text-link-body>${cdataSection(linkText)}</ac:plain-text-link-body></ac:link>`;
        macros.push({ placeholder, html });
      }
      return placeholder;
    }
  );

  // Handle image attachments with size syntax: ![alt](./page.attachments/img.png){width=600}
  processed = processed.replace(
    /!\[([^\]]*)\]\(\.\/([\w.-]+\.attachments)\/([^)]+)\)\{([^}]+)\}/g,
    (_, alt, _attachDir, filename, sizeAttrs) => {
      const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;

      // Parse size attributes
      const widthMatch = sizeAttrs.match(/width=(\d+)/);
      const heightMatch = sizeAttrs.match(/height=(\d+)/);

      let html = `<ac:image`;
      if (widthMatch) html += ` ac:width="${widthMatch[1]}"`;
      if (heightMatch) html += ` ac:height="${heightMatch[1]}"`;
      html += `><ri:attachment ri:filename="${escapeHtml(filename)}"`;
      if (alt) html += ` ac:alt="${escapeHtml(alt)}"`;
      html += `/></ac:image>`;

      macros.push({ placeholder, html });
      return placeholder;
    }
  );

  // Handle image attachments: ![alt](./page.attachments/image.png)
  processed = processed.replace(LOCAL_IMAGE_REGEX, (_, alt, _attachDir, filename) => {
    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    let html = `<ac:image><ri:attachment ri:filename="${escapeHtml(filename)}"`;
    if (alt) html += ` ac:alt="${escapeHtml(alt)}"`;
    html += `/></ac:image>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle non-image attachment links: [text](./page.attachments/file.pdf)
  // Only match if not already matched as an image (check extension)
  processed = processed.replace(LOCAL_ATTACHMENT_LINK_REGEX, (match, text, _attachDir, filename) => {
    // Skip if it's an image (already handled above)
    if (isImageFile(filename)) {
      return match;
    }

    const placeholder = `<!--MACRO_PLACEHOLDER_${placeholderIndex++}-->`;
    const html = `<ac:link><ri:attachment ri:filename="${escapeHtml(filename)}"/><ac:plain-text-link-body>${cdataSection(text)}</ac:plain-text-link-body></ac:link>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Handle page links: [text](page:SPACE/Title#anchor). Here, where inline code is set aside.
  processed = processed.replace(PAGE_LINK_REGEX, (match, escapedText: string, target: string) => {
    const ref = parsePageLinkTarget(target);
    if (!ref) return match;
    const text = escapedText.replace(/\\(.)/g, "$1");
    const placeholder = `ATLCLIINLINE${placeholderIndex++}X`;
    const attrs =
      (ref.id ? ` ri:content-id="${escapeHtml(ref.id)}"` : "") +
      (ref.title ? ` ri:content-title="${escapeHtml(ref.title)}"` : "") +
      (ref.space ? ` ri:space-key="${escapeHtml(ref.space)}"` : "");
    // A link named like its page gets no link body, so Confluence shows the live title.
    const body = !text || text === (ref.title ?? pageLinkLabel(ref)) ? "" : `<ac:plain-text-link-body>${cdataSection(text)}</ac:plain-text-link-body>`;
    const html = `<ac:link${ref.anchor ? ` ac:anchor="${escapeHtml(ref.anchor)}"` : ""}><ri:page${attrs} />${body}</ac:link>`;
    macros.push({ placeholder, html });
    return placeholder;
  });

  // Convert Atlassian URLs to smart links if baseUrl is provided
  // Matches: [text](url) or [text](url)<!--card--> or [text](url)<!--embed-->
  if (options?.baseUrl) {
    const smartLinkRegex = /\[([^\]]+)\]\(([^)]+)\)(?:<!--(card|embed)-->)?/g;
    processed = processed.replace(smartLinkRegex, (match, text, url, appearance) => {
      // Only convert if URL matches profile baseUrl and is an Atlassian URL
      if (!urlMatchesBaseUrl(url, options.baseUrl!) || !isAtlassianUrl(url)) {
        return match; // Leave as regular markdown link
      }

      // Plain-text placeholder, not an HTML comment: a comment at the start of
      // a line opens a raw HTML block in markdown-it, so the rest of that line
      // ("[PROJ-1](url) Fix \*this\*") would skip inline markdown entirely.
      const placeholder = `ATLCLISMARTLINK${placeholderIndex++}X`;
      const displayMode = appearance || "inline";

      // Use anchor tag for all appearances - Confluence strips attributes from div elements
      // The data-card-appearance attribute controls display mode (inline/card/embed)
      const html = `<a href="${escapeHtml(url)}" data-card-appearance="${displayMode}">${escapeHtml(text)}</a>`;

      macros.push({ placeholder, html });
      return placeholder;
    });
  }

  // Restore inline code blocks before markdown rendering
  for (let i = 0; i < inlineCodeBlocks.length; i++) {
    processed = processed.replace(`<!--INLINE_CODE_${i}-->`, inlineCodeBlocks[i]);
  }

  // Render markdown
  let result = md.render(processed);

  result = restoreTableLayout(result);

  // Convert task lists to Confluence ac:task-list format
  // markdown-it-task-lists produces: <ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" disabled> text</li></ul>
  result = convertTaskListsToConfluence(result);

  // Replace placeholders with actual macro HTML. Later placeholders hold the
  // earlier ones (a status inside an info body), so restore outermost first.
  // Function replacers keep `$&`-like text in raw macro XML literal.
  const restore = (placeholder: string, html: string) => {
    // A block placeholder might be wrapped in <p> tags; inline ones stay in theirs.
    if (!placeholder.startsWith("ATLCLIINLINE")) result = result.replace(`<p>${placeholder}</p>`, () => html);
    result = result.replace(placeholder, () => html);
  };
  for (const { placeholder, html } of [...macros].reverse()) restore(placeholder, html);
  for (let i = nested.length - 1; i >= 0; i--) restore(`<!--ATLCLI_NESTED_${i}-->`, nested[i]);

  return result;
}

/**
 * Convert HTML task lists (from markdown-it-task-lists) to Confluence ac:task-list format.
 * Input: <ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" disabled> text</li></ul>
 * Output: <ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>text</ac:task-body></ac:task></ac:task-list>
 */
function convertTaskListsToConfluence(html: string): string {
  // Match task list ULs - they have class="contains-task-list"
  return html.replace(
    /<ul class="contains-task-list">([\s\S]*?)<\/ul>/gi,
    (_, listContent) => {
      let taskId = 1;
      const tasks: string[] = [];

      // Match each task list item - checkbox attributes can be in any order
      // With labelAfter: false, markdown-it-task-lists produces:
      // <li class="task-list-item"><label><input class="..." checked="" disabled="" type="checkbox"> content</label></li>
      const itemRegex = /<li class="task-list-item">\s*<label>\s*<input([^>]*)>\s*([\s\S]*?)<\/label>\s*<\/li>/gi;
      let itemMatch;
      while ((itemMatch = itemRegex.exec(listContent)) !== null) {
        const attrs = itemMatch[1];
        // Check if this is actually a checkbox (should always be, but verify)
        if (!/type="checkbox"/i.test(attrs)) continue;
        const isChecked = /\bchecked\b/i.test(attrs);
        const status = isChecked ? "complete" : "incomplete";
        // Get the task body content (after the checkbox, before </label>)
        const body = itemMatch[2].trim();

        tasks.push(
          `<ac:task>` +
          `<ac:task-id>${taskId++}</ac:task-id>` +
          `<ac:task-status>${status}</ac:task-status>` +
          `<ac:task-body>${body}</ac:task-body>` +
          `</ac:task>`
        );
      }

      if (tasks.length === 0) {
        // No tasks found, return original
        return `<ul class="contains-task-list">${listContent}</ul>`;
      }

      return `<ac:task-list>${tasks.join("")}</ac:task-list>`;
    }
  );
}

/**
 * Macros we explicitly convert to markdown syntax.
 * All others will be preserved as :::confluence blocks.
 */
/**
 * Strip table `<colgroup>`/`<col>` column-sizing metadata emitted by the modern
 * Confluence Cloud editor.
 *
 * Markdown tables cannot express per-column widths, so this data is lost either
 * way — but leaving it in breaks table conversion outright: turndown-plugin-gfm's
 * `isHeadingRow` treats a `<tbody>` as the header section only when it is the
 * table's first child (or follows an empty `<thead>`). A leading `<colgroup>`
 * makes the `<tbody>` a non-first sibling, so the heading row is never detected,
 * the GFM `table` rule declines the node, and its `keep` fallback dumps the whole
 * table back out as raw storage XML (observed: `<th ac:local-id=…><p local-id=…>`
 * passthrough). Removing the colgroup restores the tbody-first invariant.
 *
 * Exported so the intermediate export-block walker (spec 004 Task 2) sees the
 * identical normalized markup the markdown path does — both consumers strip the
 * same column metadata rather than each inventing their own pass.
 */
export function stripTableColumnMetadata(storage: string): string {
  storage = storage.replace(/<colgroup\b[^>]*>[\s\S]*?<\/colgroup>/gi, "");
  storage = storage.replace(/<col\b[^>]*\/?>/gi, "");
  return storage;
}

const TABLE_LAYOUT_COMMENT_REGEX = /<!--atlcli:table\/v1((?:\s+[\w:-]+="[^"]*")*)\s*-->/;

/**
 * Put a `<div data-atlcli-table>` before each table that has layout metadata:
 * its attributes (`data-table-width`, `data-layout`, ...) and the `<col>`
 * widths. storageToMarkdown writes it as an `<!--atlcli:table/v1 ...-->`
 * comment above the Markdown table and markdownToStorage restores it.
 */
function markTableLayout(storage: string): string {
  return storage.replace(
    /<table\b([^>]*)>(\s*<colgroup\b[^>]*>([\s\S]*?)<\/colgroup>)?/gi,
    (match, attrs: string, _colgroup, cols: string | undefined) => {
      const kept = Array.from(attrs.matchAll(/([\w:-]+)="([^"]*)"/g))
        .filter(([, name, value]) => !/(^|:)local-id$/.test(name) && !value.includes("--"))
        .map(([, name, value]) => `${name}="${value}"`);
      // Absent and "default" layout are the same in Confluence: no marker noise.
      if (kept.length === 1 && kept[0] === 'data-layout="default"') kept.length = 0;
      const widths = Array.from((cols ?? "").matchAll(/<col\b[^>]*>/gi), ([col]) =>
        col.match(/width:\s*([\d.]+)px/i)?.[1] ?? "");
      if (widths.some(Boolean)) kept.push(`cols="${widths.join(",")}"`);
      if (kept.length === 0) return match;
      return `<div data-atlcli-table="${escapeHtml(kept.join(" "))}">table</div>${match}`;
    },
  );
}

/**
 * Restore the `<!--atlcli:table/v1 ...-->` layout comment onto the table
 * markdown-it rendered right after it. Column widths only come back while the
 * column count still matches. Comments not followed by a table are dropped.
 */
function restoreTableLayout(html: string): string {
  return html.replace(
    new RegExp(`${TABLE_LAYOUT_COMMENT_REGEX.source}\\s*(<table>)?`, "g"),
    (_, attrs: string, table: string | undefined, offset: number) => {
      if (!table) return "";
      const firstRow = html.slice(offset).match(/<tr>([\s\S]*?)<\/tr>/)?.[1] ?? "";
      const columns = (firstRow.match(/<t[hd]\b/g) ?? []).length;
      let cols = "";
      const tableAttrs = attrs.replace(/\s+cols="([^"]*)"/, (_m, widths: string) => {
        const list = widths.split(",");
        if (list.length === columns) {
          cols = `<colgroup>${list.map((w) => w ? `<col style="width: ${w}px;" />` : "<col />").join("")}</colgroup>`;
        }
        return "";
      });
      return `<table${tableAttrs}>${cols}`;
    },
  );
}

/**
 * Regex for inline status macro: {status:color}text{status}
 */
const STATUS_REGEX = /\{status:(\w+)\}([^{]*)\{status\}/gi;

/**
 * Regex for anchor macro: {#anchor-name}
 */
const ANCHOR_REGEX = /\{#([a-zA-Z][a-zA-Z0-9_-]*)\}/g;

/**
 * Regex for jira macro: {jira:PROJ-123} or {jira:PROJ-123|showSummary}
 * Supports optional parameters after pipe: showSummary, count, etc.
 */
const JIRA_REGEX = /\{jira:([A-Z][A-Z0-9]*-\d+)(?:\|([^}]*))?\}/gi;

/**
 * Regex for date macro: {date:2024-01-15}
 * Supports ISO date format YYYY-MM-DD
 */
const DATE_REGEX = /\{date:(\d{4}-\d{2}-\d{2})\}/gi;

/**
 * Regex for emoticon: :smile: :thumbs-up: :+1: etc.
 * Supports letters, numbers, hyphens, underscores, and +/- for aliases
 */
const EMOTICON_REGEX = /:([a-z0-9_][-a-z0-9_]*|[+-]1):/gi;

/**
 * Regex for user mentions: @[Display Name](account-id)
 * The account-id is typically in format like "123456:abcd-efgh-ijkl" or "admin"
 */
const MENTION_REGEX = /@\[((?:\\.|[^\]\\])*)\]\(([^)\s]+)\)/g;

/**
 * A link to another Confluence page (`<ac:link><ri:page …/></ac:link>`), which
 * names its target by title, space and/or id rather than by URL. In markdown:
 * `[text](page:SPACE/Title?id=123#anchor)`; the space (same space when
 * absent), the id and the anchor are optional and every part is URI-encoded.
 */
interface PageLinkRef {
  id?: string;
  title?: string;
  space?: string;
  anchor?: string;
}

const PAGE_LINK_REGEX = /(?<!!)\[((?:\\.|[^\]\\])*)\]\(page:([^)\s]*)\)/g;

/** Groups: 1 = `ac:link` attributes, 2 = `ri:page` attributes, 3 = plain-text body, 4 = rich body. */
const STORAGE_PAGE_LINK_PATTERN =
  /<ac:link\b([^>]*)>\s*<ri:page\b([^>]*?)\s*(?:\/>|>\s*<\/ri:page>)\s*(?:<ac:plain-text-link-body>([\s\S]*?)<\/ac:plain-text-link-body>|<ac:link-body>([\s\S]*?)<\/ac:link-body>)?\s*<\/ac:link>/gi;

// Parentheses would end the markdown link target; the rest is what encodeURIComponent leaves alone.
const encodePageLinkPart = (part: string) => encodeURIComponent(part).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);

function pageLinkTarget(ref: PageLinkRef): string {
  return (
    "page:" +
    (ref.space && ref.title ? `${encodePageLinkPart(ref.space)}/` : "") +
    (ref.title ? encodePageLinkPart(ref.title) : "") +
    (ref.id ? `?id=${encodePageLinkPart(ref.id)}` : "") +
    (ref.anchor ? `#${encodePageLinkPart(ref.anchor)}` : "")
  );
}

/** The target after `page:`; undefined when it names no page or is not validly encoded. */
function parsePageLinkTarget(target: string): PageLinkRef | undefined {
  const match = /^(?:([^/?#]+)\/)?([^/?#]*)(?:\?id=([^#]*))?(?:#(.*))?$/.exec(target);
  if (!match) return undefined;
  try {
    const [space, title, id, anchor] = match.slice(1).map((part) => (part ? decodeURIComponent(part) : undefined));
    return title || id ? { id, title, space, anchor } : undefined;
  } catch {
    return undefined;
  }
}

const pageLinkLabel = (ref: PageLinkRef) => ref.title ?? `Page ${ref.id}`;

/**
 * Regex for colored text: {color:red}text{color} or {color:#FF0000}text{color}
 * Supports CSS color names and hex codes
 */
const COLOR_REGEX = /\{color:([^}]+)\}([\s\S]*?)\{color\}/gi;

/**
 * Regex for background color: {bg:yellow}text{bg} or {bg:#FFFF00}text{bg}
 * Supports CSS color names and hex codes
 */
const BG_COLOR_REGEX = /\{bg:([^}]+)\}([\s\S]*?)\{bg\}/gi;

/**
 * Regex for local attachment image references: ![alt](./path.attachments/image.png)
 * Matches images from .attachments/ directories
 */
const LOCAL_IMAGE_REGEX = /!\[([^\]]*)\]\(\.\/([\w.-]+\.attachments)\/([^)]+)\)/g;

/**
 * Regex for local non-image attachment links: [text](./path.attachments/file.pdf)
 * Matches file links from .attachments/ directories (but not images)
 */
const LOCAL_ATTACHMENT_LINK_REGEX = /\[([^\]]+)\]\(\.\/([\w.-]+\.attachments)\/([^)]+)\)/g;

/**
 * Image file extensions (case-insensitive check)
 */
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp", ".ico"];

/**
 * Check if a filename is an image based on extension
 */
export function isImageFile(filename: string): boolean {
  const ext = filename.toLowerCase().slice(filename.lastIndexOf("."));
  return IMAGE_EXTENSIONS.includes(ext);
}

/**
 * Replace generic attachment paths with page-specific paths.
 * Converts ./attachments/file.ext to ./page.attachments/file.ext
 * @param markdown The markdown content with generic attachment paths
 * @param pageFilename The page filename (e.g., "architecture.md")
 * @returns Markdown with page-specific attachment paths
 */
export function replaceAttachmentPaths(markdown: string, pageFilename: string): string {
  // Get the base name without extension
  const baseName = pageFilename.replace(/\.md$/i, "");
  const attachmentsDir = `${baseName}.attachments`;

  // Replace image references: ![alt](./attachments/file) -> ![alt](./page.attachments/file)
  let result = markdown.replace(
    /!\[([^\]]*)\]\(\.\/attachments\/([^)]+)\)/g,
    `![$1](./${attachmentsDir}/$2)`
  );

  // Replace link references: [text](./attachments/file) -> [text](./page.attachments/file)
  result = result.replace(
    /\[([^\]]+)\]\(\.\/attachments\/([^)]+)\)/g,
    `[$1](./${attachmentsDir}/$2)`
  );

  return result;
}

/**
 * Extract all attachment references from markdown content.
 * Returns filenames referenced in the markdown (for sync comparison).
 * Excludes references inside code blocks and inline code.
 */
export function extractAttachmentRefs(markdown: string): string[] {
  const refs: Set<string> = new Set();

  // A Draw.io macro owns both its editable source and the generated PNG shown
  // by the Confluence app. Preserved raw macros otherwise have no Markdown
  // attachment reference, so the source was invisible to docs push.
  for (const match of markdown.matchAll(DRAWIO_RAW_MACRO_REGEX)) {
    addDrawioAttachmentRefs(refs, match[2]);
  }
  for (const match of markdown.matchAll(DRAWIO_MANAGED_MACRO_REGEX)) {
    addDrawioAttachmentRefs(refs, match[1]);
  }

  // Remove code blocks and inline code to avoid matching examples
  const withoutCode = markdown
    .replace(/```[\s\S]*?```/g, "") // Remove fenced code blocks
    .replace(/`[^`]+`/g, ""); // Remove inline code

  // Match images: ![alt](./page.attachments/file.ext)
  const imageMatches = withoutCode.matchAll(/!\[[^\]]*\]\(\.\/([\w.-]+\.attachments)\/([^)]+)\)/g);
  for (const match of imageMatches) {
    refs.add(match[2]);
  }

  // Match images with size: ![alt](./page.attachments/file.ext){...}
  const imageSizeMatches = withoutCode.matchAll(/!\[[^\]]*\]\(\.\/([\w.-]+\.attachments)\/([^)]+)\)\{[^}]+\}/g);
  for (const match of imageSizeMatches) {
    refs.add(match[2]);
  }

  // Match links: [text](./page.attachments/file.ext)
  const linkMatches = withoutCode.matchAll(/\[[^\]]+\]\(\.\/([\w.-]+\.attachments)\/([^)]+)\)/g);
  for (const match of linkMatches) {
    // Exclude images (which start with !)
    refs.add(match[2]);
  }

  // Match Confluence wiki syntax: !filename.ext! or !filename.ext|alt!
  // This allows users to use the familiar Confluence syntax in markdown
  const wikiMatches = withoutCode.matchAll(/!([^|!\s]+\.\w+)(?:\|[^!]*)!/g);
  for (const match of wikiMatches) {
    refs.add(match[1]);
  }

  return Array.from(refs);
}

function addDrawioAttachmentRefs(refs: Set<string>, rawXml: string): void {
  const diagramName = drawioDiagramName(rawXml);
  if (!diagramName) return;
  refs.add(diagramName);
  refs.add(`${diagramName}.png`);
}

function drawioDiagramName(rawXml: string): string | undefined {
  const params = drawioParameters(rawXml);
  const value = params.find((p) => p.name === "diagramname" || p.name === "name")?.value;
  if (!value || value === "." || value === ".." || value.includes("/") || value.includes("\\") || value.includes("\0")) {
    return undefined;
  }
  return value;
}

function drawioDimensions(rawXml: string): { width?: string; height?: string } {
  const params = drawioParameters(rawXml);
  return {
    width: params.find((p) => p.name === "width")?.value,
    height: params.find((p) => p.name === "height")?.value,
  };
}

// Read `<ac:parameter ac:name="…">value</ac:parameter>` pairs via the shared
// parseXml tokenizer (house rule: never regex-slice storage XML — a non-greedy
// close-tag regex mis-slices nested macros, see macro-extract.ts / export-blocks.ts).
function drawioParameters(rawXml: string): { name: string; value: string }[] {
  const nodes = parseXml(rawXml);
  return nodes.flatMap((node) => {
    if (node.type !== "element") return [];
    return node.children
      .filter((c): c is XmlElement => c.type === "element" && c.name === "ac:parameter")
      .map((p) => ({ name: (p.attrs["ac:name"] ?? "").toLowerCase(), value: elementText(p).trim() }));
  });
}

function elementText(node: XmlElement): string {
  return node.children.map((c) => (c.type === "text" ? c.text : elementText(c))).join("");
}

/** Diagram source of a Narva Mermaid `ac:adf-extension`, else undefined. */
function narvaMermaidSourceFromStorage(raw: string): string | undefined {
  const root = parseXml(raw)[0];
  return root && root.type === "element" ? narvaMermaidSourceFromAdfExtension(root) : undefined;
}

/**
 * Preprocess Confluence storage to convert macros to placeholder HTML
 * that turndown can process.
 */
function preprocessStorageMacros(storage: string, options?: ConversionOptions): string {
  // Decode only self-contained, supported Mermaid macros. Everything else
  // continues to the raw-XML preservation path below, including v2 attachments.
  storage = storage.replace(
    /<ac:structured-macro\b(?=[^>]*\bac:name="mermaid")[^>]*>(?:<!\[CDATA\[[\s\S]*?\]\]>|(?!<\/ac:structured-macro>)[\s\S])*<\/ac:structured-macro>/gi,
    (raw) => {
      const element = parseXml(raw)[0];
      if (!element || element.type !== "element") return raw;
      const parameters = element.children.filter((child): child is XmlElement => child.type === "element" && child.name === "ac:parameter");
      if (parameters.some((parameter) => parameter.attrs["ac:name"] !== "theme")) return raw;
      const themeParameter = parameters.find((parameter) => parameter.attrs["ac:name"] === "theme");
      const theme = themeParameter?.children.map((child) => child.type === "text" ? child.text : "").join("") || "default";
      if (!["default", "forest", "dark", "neutral"].includes(theme)) return raw;
      const body = element.children.find((child): child is XmlElement => child.type === "element" && child.name === "ac:plain-text-body");
      const source = mermaidMacroSource(body?.children.map((child) => child.type === "text" ? child.text : "").join("") ?? "");
      if (source === undefined) return raw;
      return `<pre data-macro="mermaid" data-theme="${theme}"><code>${escapeHtml(source)}</code></pre>`;
    },
  );

  // Narva "Mermaid Diagram" (Forge): only the primary node, not its fallback copy.
  storage = storage.replace(/<ac:adf-extension>[\s\S]*?<\/ac:adf-extension>/g, (raw) => {
    const source = narvaMermaidSourceFromStorage(raw);
    return source === undefined ? raw : `<pre data-macro="mermaid" data-theme="default"><code>${escapeHtml(source)}</code></pre>`;
  });

  // Convert smart links with data-card-appearance (inline mode)
  // <a href="..." data-card-appearance="inline">text</a>
  storage = storage.replace(
    /<a\s+href="([^"]+)"\s*data-card-appearance="(inline|card|embed)"[^>]*>([^<]*)<\/a>/gi,
    (_, url, appearance, text) => {
      return `<span data-smartlink="true" data-url="${escapeEncoded(url)}" data-appearance="${appearance}" data-text="${escapeEncoded(text)}">[${escapeEncoded(text)}]</span>`;
    }
  );

  // Also handle href after data-card-appearance
  storage = storage.replace(
    /<a\s+data-card-appearance="(inline|card|embed)"[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/gi,
    (_, appearance, url, text) => {
      return `<span data-smartlink="true" data-url="${escapeEncoded(url)}" data-appearance="${appearance}" data-text="${escapeEncoded(text)}">[${escapeEncoded(text)}]</span>`;
    }
  );

  // Convert smart links wrapped in div (card/embed mode)
  // <div data-card-appearance="embed"><a href="...">text</a></div>
  storage = storage.replace(
    /<div\s+data-card-appearance="(card|embed)"[^>]*>\s*<a\s+href="([^"]+)"[^>]*>([^<]*)<\/a>\s*<\/div>/gi,
    (_, appearance, url, text) => {
      return `<div data-smartlink="true" data-url="${escapeEncoded(url)}" data-appearance="${appearance}" data-text="${escapeEncoded(text)}">[${escapeEncoded(text)}]</div>`;
    }
  );

  // The per-macro regexes below stop at the first closing tag, so they only
  // ever run on one macro without nested macros: unknown macros are kept
  // whole first, then known macros convert innermost first.
  storage = preserveUnknownMacros(storage);
  // Table layout (width, alignment, column widths) moves into a marker the
  // Markdown keeps; then the colgroup goes, see {@link stripTableColumnMetadata}.
  // Runs after unknown macros are kept raw, so their XML stays byte for byte.
  storage = stripTableColumnMetadata(markTableLayout(storage));
  storage = mapLeafMacros(storage, (macro) => convertStorageElements(macro, options));
  return convertStorageElements(storage, options);
}

/** Convert known macros and other Confluence elements to placeholder HTML. */
function convertStorageElements(storage: string, options?: ConversionOptions): string {
  // Convert panel macros (info, note, warning, tip)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="(info|note|warning|tip)"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, macroName, inner) => {
      const titleMatch = inner.match(/<ac:parameter\s+ac:name="title"[^>]*>([^<]*)<\/ac:parameter>/i);
      const title = titleMatch ? titleMatch[1] : "";
      const bodyMatch = inner.match(/<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/i);
      const body = bodyMatch ? bodyMatch[1] : "";
      return `<div data-macro="${macroName}" data-title="${escapeEncoded(title)}">${body}</div>`;
    }
  );

  // Convert expand macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="expand"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const titleMatch = inner.match(/<ac:parameter\s+ac:name="title"[^>]*>([^<]*)<\/ac:parameter>/i);
      const title = titleMatch ? titleMatch[1] : "Click to expand";
      const bodyMatch = inner.match(/<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/i);
      const body = bodyMatch ? bodyMatch[1] : "";
      return `<div data-macro="expand" data-title="${escapeEncoded(title)}">${body}</div>`;
    }
  );

  // Convert toc macro (add placeholder text so turndown doesn't drop it)
  // Handle self-closing and body variants separately to avoid greedy matches.
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="toc"[^>]*\/>/gi,
    () => `<div data-macro="toc">TOC</div>`
  );
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="toc"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner: string) => {
      // Keep the parameters as `:::toc` markdown (`minLevel=2 style=none`).
      // Confluence reorders stored parameters, so emit them in the documented
      // TOC_PARAMETERS order to keep pulls stable.
      const order = [...TOC_PARAMETERS.values()];
      const rank = (name: string) => {
        const i = order.indexOf(name);
        return i < 0 ? order.length : i;
      };
      const found = [...inner.matchAll(/<ac:parameter\s+ac:name="([^"]+)"[^>]*>([^<]*)<\/ac:parameter>/gi)];
      let params = "";
      for (const m of found.sort((a, b) => rank(a[1]) - rank(b[1]))) {
        const value = decodeHTML(m[2]);
        params += ` ${m[1]}=${/^[\w.,%-]+$/.test(value) ? value : `"${value}"`}`;
      }
      return `<div data-macro="toc" data-params="${escapeHtml(params)}">TOC</div>`;
    }
  );

  // Convert status macro (inline lozenge)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="status"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const colorMatch = inner.match(/<ac:parameter\s+ac:name="colou?r"[^>]*>([^<]*)<\/ac:parameter>/i);
      const titleMatch = inner.match(/<ac:parameter\s+ac:name="title"[^>]*>([^<]*)<\/ac:parameter>/i);
      const color = colorMatch ? colorMatch[1].toLowerCase() : "grey";
      const title = titleMatch ? titleMatch[1] : "";
      return `<span data-macro="status" data-color="${escapeEncoded(color)}" data-title="${escapeEncoded(title)}">[${escapeEncoded(title)}]</span>`;
    }
  );

  // Convert date macro (ac:structured-macro format)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="date"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      // Date can be in parameter with name="" or name="date"
      const dateMatch = inner.match(/<ac:parameter\s+ac:name="[^"]*"[^>]*>([^<]*)<\/ac:parameter>/i);
      const dateValue = dateMatch ? dateMatch[1] : "";
      return `<span data-macro="date" data-date="${escapeEncoded(dateValue)}">${escapeEncoded(dateValue)}</span>`;
    }
  );

  // Convert HTML5 time element to date macro placeholder
  storage = storage.replace(
    /<time\s+datetime="([^"]+)"[^>]*(?:\/>|><\/time>)/gi,
    (_, dateValue) => {
      return `<span data-macro="date" data-date="${escapeEncoded(dateValue)}">${escapeEncoded(dateValue)}</span>`;
    }
  );

  // Convert ac:emoticon to placeholder for markdown :name: syntax
  storage = storage.replace(
    /<ac:emoticon\s+ac:name="([^"]+)"[^>]*\/>/gi,
    (_, name) => {
      return `<span data-emoticon="${escapeEncoded(name)}">:${escapeEncoded(name)}:</span>`;
    }
  );

  // Convert user mentions. The name is the link body, else the looked-up name, else the id.
  storage = storage.replace(STORAGE_MENTION_PATTERN, (match, attrs: string, plainBody?: string, richBody?: string) => {
    const id = mentionIdFromAttributes(attrs);
    if (!id) return match;
    const body = plainBody !== undefined ? mentionBodyText(plainBody) : richBody !== undefined ? decodeHTML(richBody.replace(/<[^>]*>/g, "")) : "";
    const displayName = body.trim() || options?.mentionNames?.get(id);
    const name = displayName ? ` data-display-name="${escapeHtml(displayName)}"` : "";
    return `<span data-mention="true" data-account-id="${escapeHtml(id)}"${name}>@${escapeHtml(displayName ?? id)}</span>`;
  });

  // Convert colored spans to placeholder for turndown
  storage = storage.replace(
    /<span\s+style="color:\s*([^;"]+);?"[^>]*>([\s\S]*?)<\/span>/gi,
    (_, color, content) => {
      return `<span data-color="${escapeEncoded(color.trim())}">${content}</span>`;
    }
  );

  // Convert background-color spans to placeholder for turndown
  storage = storage.replace(
    /<span\s+style="background-color:\s*([^;"]+);?"[^>]*>([\s\S]*?)<\/span>/gi,
    (_, color, content) => {
      return `<span data-bg-color="${escapeEncoded(color.trim())}">${content}</span>`;
    }
  );

  // Convert anchor macro (use a zero-width space so turndown doesn't drop it)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="anchor"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      // Anchor name can be in parameter with name="" or name="0"
      const nameMatch = inner.match(/<ac:parameter\s+ac:name="[^"]*"[^>]*>([^<]*)<\/ac:parameter>/i);
      const anchorName = nameMatch ? nameMatch[1] : "";
      return `<span data-macro="anchor" data-name="${escapeEncoded(anchorName)}">\u200B</span>`;
    }
  );

  // Convert jira macro (inline issue link)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="jira"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const keyMatch = inner.match(/<ac:parameter\s+ac:name="key"[^>]*>([^<]*)<\/ac:parameter>/i);
      const showSummaryMatch = inner.match(/<ac:parameter\s+ac:name="showSummary"[^>]*>([^<]*)<\/ac:parameter>/i);
      const countMatch = inner.match(/<ac:parameter\s+ac:name="count"[^>]*>([^<]*)<\/ac:parameter>/i);
      const columnsMatch = inner.match(/<ac:parameter\s+ac:name="columns"[^>]*>([^<]*)<\/ac:parameter>/i);

      const key = keyMatch ? keyMatch[1] : "";
      const showSummary = showSummaryMatch ? showSummaryMatch[1].toLowerCase() === "true" : false;
      const count = countMatch ? countMatch[1].toLowerCase() === "true" : false;
      const columns = columnsMatch ? columnsMatch[1] : "";

      return `<span data-macro="jira" data-key="${escapeEncoded(key)}" data-showsummary="${showSummary}" data-count="${count}" data-columns="${escapeEncoded(columns)}">[${escapeEncoded(key)}]</span>`;
    }
  );

  // Convert generic panel macro (with custom colors)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="panel"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const titleMatch = inner.match(/<ac:parameter\s+ac:name="title"[^>]*>([^<]*)<\/ac:parameter>/i);
      const bgColorMatch = inner.match(/<ac:parameter\s+ac:name="bgColor"[^>]*>([^<]*)<\/ac:parameter>/i);
      const borderColorMatch = inner.match(/<ac:parameter\s+ac:name="borderColor"[^>]*>([^<]*)<\/ac:parameter>/i);
      const bodyMatch = inner.match(/<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/i);

      const title = titleMatch ? titleMatch[1] : "";
      const bgColor = bgColorMatch ? bgColorMatch[1] : "";
      const borderColor = borderColorMatch ? borderColorMatch[1] : "";
      const body = bodyMatch ? bodyMatch[1] : "";

      return `<div data-macro="panel" data-title="${escapeEncoded(title)}" data-bgcolor="${escapeEncoded(bgColor)}" data-bordercolor="${escapeEncoded(borderColor)}">${body}</div>`;
    }
  );

  // Cloud canonicalizes empty code/noformat macros to self-closing elements.
  storage = storage.replace(
    /<ac:structured-macro\b(?=[^>]*\bac:name="(code|noformat)")[^>]*\/>/gi,
    '<ac:structured-macro ac:name="$1"></ac:structured-macro>',
  );

  // Convert code macro (with language, title, collapse)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="code"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const langMatch = inner.match(/<ac:parameter\s+ac:name="language"[^>]*>([^<]*)<\/ac:parameter>/i);
      const titleMatch = inner.match(/<ac:parameter\s+ac:name="title"[^>]*>([^<]*)<\/ac:parameter>/i);
      const collapseMatch = inner.match(/<ac:parameter\s+ac:name="collapse"[^>]*>([^<]*)<\/ac:parameter>/i);
      const lang = langMatch ? langMatch[1] : "";
      const title = titleMatch ? titleMatch[1] : "";
      const collapse = collapseMatch ? collapseMatch[1] : "";
      const code = extractPlainTextBody(inner);

      return `<pre data-macro="code" data-lang="${escapeEncoded(lang)}" data-title="${escapeEncoded(title)}" data-collapse="${escapeEncoded(collapse)}"><code>${escapeHtml(code)}</code></pre>`;
    }
  );

  // Convert noformat macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="noformat"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const content = extractPlainTextBody(inner);
      return `<pre data-macro="noformat"><code>${escapeHtml(content)}</code></pre>`;
    }
  );

  // Convert excerpt macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="excerpt"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const nameMatch = inner.match(/<ac:parameter\s+ac:name="name"[^>]*>([^<]*)<\/ac:parameter>/i);
      const hiddenMatch = inner.match(/<ac:parameter\s+ac:name="hidden"[^>]*>([^<]*)<\/ac:parameter>/i);
      const bodyMatch = inner.match(/<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/i);

      const name = nameMatch ? nameMatch[1] : "";
      const hidden = hiddenMatch ? hiddenMatch[1].toLowerCase() === "true" : false;
      const body = bodyMatch ? bodyMatch[1] : "";

      return `<div data-macro="excerpt" data-name="${escapeEncoded(name)}" data-hidden="${hidden}">${body}</div>`;
    }
  );

  // Convert excerpt-include macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="excerpt-include"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      // Page reference can be ri:content-id or ri:content-title
      const pageIdMatch = inner.match(/<ri:page[^>]*ri:content-id="([^"]*)"[^>]*\/>/i);
      const pageTitleMatch = inner.match(/<ri:page[^>]*ri:content-title="([^"]*)"[^>]*\/>/i);
      const nameMatch = inner.match(/<ac:parameter\s+ac:name="name"[^>]*>([^<]*)<\/ac:parameter>/i);
      const noPanelMatch = inner.match(/<ac:parameter\s+ac:name="nopanel"[^>]*>([^<]*)<\/ac:parameter>/i);

      const pageId = pageIdMatch ? pageIdMatch[1] : "";
      const pageTitle = pageTitleMatch ? pageTitleMatch[1] : "";
      const name = nameMatch ? nameMatch[1] : "";
      const noPanel = noPanelMatch ? noPanelMatch[1].toLowerCase() === "true" : false;

      return `<div data-macro="excerpt-include" data-page-id="${escapeEncoded(pageId)}" data-page-title="${escapeEncoded(pageTitle)}" data-name="${escapeEncoded(name)}" data-nopanel="${noPanel}">*[excerpt-include]*</div>`;
    }
  );

  // Convert include macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="include"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      // Page reference can be ri:content-id or ri:content-title
      const pageIdMatch = inner.match(/<ri:page[^>]*ri:content-id="([^"]*)"[^>]*\/>/i);
      const pageTitleMatch = inner.match(/<ri:page[^>]*ri:content-title="([^"]*)"[^>]*\/>/i);

      const pageId = pageIdMatch ? pageIdMatch[1] : "";
      const pageTitle = pageTitleMatch ? pageTitleMatch[1] : "";

      return `<div data-macro="include" data-page-id="${escapeEncoded(pageId)}" data-page-title="${escapeEncoded(pageTitle)}">*[include]*</div>`;
    }
  );

  // Convert gallery macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="gallery"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const columnsMatch = inner.match(/<ac:parameter\s+ac:name="columns"[^>]*>([^<]*)<\/ac:parameter>/i);
      const includeMatch = inner.match(/<ac:parameter\s+ac:name="include"[^>]*>([^<]*)<\/ac:parameter>/i);
      const excludeMatch = inner.match(/<ac:parameter\s+ac:name="exclude"[^>]*>([^<]*)<\/ac:parameter>/i);

      const columns = columnsMatch ? columnsMatch[1] : "";
      const include = includeMatch ? includeMatch[1] : "";
      const exclude = excludeMatch ? excludeMatch[1] : "";

      return `<div data-macro="gallery" data-columns="${escapeEncoded(columns)}" data-include="${escapeEncoded(include)}" data-exclude="${escapeEncoded(exclude)}">*[gallery]*</div>`;
    }
  );

  // Convert gallery macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="gallery"[^>]*\/>/gi,
    () => `<div data-macro="gallery" data-columns="" data-include="" data-exclude="">*[gallery]*</div>`
  );

  // Convert attachments macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="attachments"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const patternsMatch = inner.match(/<ac:parameter\s+ac:name="patterns"[^>]*>([^<]*)<\/ac:parameter>/i);
      const sortMatch = inner.match(/<ac:parameter\s+ac:name="sort"[^>]*>([^<]*)<\/ac:parameter>/i);
      const oldMatch = inner.match(/<ac:parameter\s+ac:name="old"[^>]*>([^<]*)<\/ac:parameter>/i);

      const patterns = patternsMatch ? patternsMatch[1] : "";
      const sort = sortMatch ? sortMatch[1] : "";
      const old = oldMatch ? oldMatch[1].toLowerCase() === "true" : false;

      return `<div data-macro="attachments" data-patterns="${escapeEncoded(patterns)}" data-sort="${escapeEncoded(sort)}" data-old="${old}">*[attachments]*</div>`;
    }
  );

  // Convert attachments macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="attachments"[^>]*\/>/gi,
    () => `<div data-macro="attachments" data-patterns="" data-sort="" data-old="false">*[attachments]*</div>`
  );

  // Convert multimedia macro
  // Multimedia is for attached files, uses ri:attachment with ri:filename
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="multimedia"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      // File attachment via ri:attachment
      const fileMatch = inner.match(/<ri:attachment\s+ri:filename="([^"]*)"[^>]*\/>/i);
      const widthMatch = inner.match(/<ac:parameter\s+ac:name="width"[^>]*>([^<]*)<\/ac:parameter>/i);
      const heightMatch = inner.match(/<ac:parameter\s+ac:name="height"[^>]*>([^<]*)<\/ac:parameter>/i);
      const autostartMatch = inner.match(/<ac:parameter\s+ac:name="autostart"[^>]*>([^<]*)<\/ac:parameter>/i);

      const file = fileMatch ? fileMatch[1] : "";
      const width = widthMatch ? widthMatch[1] : "";
      const height = heightMatch ? heightMatch[1] : "";
      const autostart = autostartMatch ? autostartMatch[1].toLowerCase() === "true" : false;

      return `<div data-macro="multimedia" data-file="${escapeEncoded(file)}" data-width="${escapeEncoded(width)}" data-height="${escapeEncoded(height)}" data-autostart="${autostart}">*[multimedia]*</div>`;
    }
  );

  // Convert widget macro
  // URL can be either plain text or ri:url element with ri:value attribute
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="widget"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      // Try ri:url format first, then plain text
      const riUrlMatch = inner.match(/<ac:parameter\s+ac:name="url"[^>]*>\s*<ri:url\s+ri:value="([^"]*)"[^>]*\/>\s*<\/ac:parameter>/i);
      const plainUrlMatch = inner.match(/<ac:parameter\s+ac:name="url"[^>]*>([^<]*)<\/ac:parameter>/i);
      const widthMatch = inner.match(/<ac:parameter\s+ac:name="width"[^>]*>([^<]*)<\/ac:parameter>/i);
      const heightMatch = inner.match(/<ac:parameter\s+ac:name="height"[^>]*>([^<]*)<\/ac:parameter>/i);

      const url = riUrlMatch ? riUrlMatch[1] : (plainUrlMatch ? plainUrlMatch[1] : "");
      const width = widthMatch ? widthMatch[1] : "";
      const height = heightMatch ? heightMatch[1] : "";

      return `<div data-macro="widget" data-url="${escapeEncoded(url)}" data-width="${escapeEncoded(width)}" data-height="${escapeEncoded(height)}">*[widget]*</div>`;
    }
  );

  // Convert column macros FIRST (before section) to avoid nested regex issues
  // Column must be processed before section because section's body contains columns
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="column"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const widthMatch = inner.match(/<ac:parameter\s+ac:name="width"[^>]*>([^<]*)<\/ac:parameter>/i);
      const bodyMatch = inner.match(/<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/i);

      const width = widthMatch ? widthMatch[1] : "";
      const body = bodyMatch ? bodyMatch[1] : "";

      return `<div data-macro="column" data-width="${escapeEncoded(width)}">${body}</div>`;
    }
  );

  // Convert section macro (columns already converted to divs above)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="section"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const borderMatch = inner.match(/<ac:parameter\s+ac:name="border"[^>]*>([^<]*)<\/ac:parameter>/i);
      const bodyMatch = inner.match(/<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/i);

      const border = borderMatch ? borderMatch[1].toLowerCase() === "true" : false;
      const body = bodyMatch ? bodyMatch[1] : "";

      return `<div data-macro="section" data-border="${border}">${body}</div>`;
    }
  );

  // Convert children macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="children"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      // Page parameter can be plain text OR ac:link with ri:page
      const pageLinkMatch = inner.match(/<ac:parameter\s+ac:name="page"[^>]*>[\s\S]*?<ri:page[^>]*ri:content-title="([^"]*)"[^>]*\/>[\s\S]*?<\/ac:parameter>/i);
      const pagePlainMatch = inner.match(/<ac:parameter\s+ac:name="page"[^>]*>([^<]+)<\/ac:parameter>/i);
      const depthMatch = inner.match(/<ac:parameter\s+ac:name="depth"[^>]*>([^<]*)<\/ac:parameter>/i);
      const sortMatch = inner.match(/<ac:parameter\s+ac:name="sort"[^>]*>([^<]*)<\/ac:parameter>/i);
      const allMatch = inner.match(/<ac:parameter\s+ac:name="all"[^>]*>([^<]*)<\/ac:parameter>/i);
      const reverseMatch = inner.match(/<ac:parameter\s+ac:name="reverse"[^>]*>([^<]*)<\/ac:parameter>/i);

      const page = pageLinkMatch ? pageLinkMatch[1] : (pagePlainMatch ? pagePlainMatch[1] : "");
      const depth = depthMatch ? depthMatch[1] : "";
      const sort = sortMatch ? sortMatch[1] : "";
      const all = allMatch ? allMatch[1].toLowerCase() === "true" : false;
      const reverse = reverseMatch ? reverseMatch[1].toLowerCase() === "true" : false;

      return `<div data-macro="children" data-page="${escapeEncoded(page)}" data-depth="${escapeEncoded(depth)}" data-sort="${escapeEncoded(sort)}" data-all="${all}" data-reverse="${reverse}">*[children]*</div>`;
    }
  );

  // Convert children macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="children"[^>]*\/>/gi,
    () => `<div data-macro="children" data-page="" data-depth="" data-sort="" data-all="false" data-reverse="false">*[children]*</div>`
  );

  // Convert contentbylabel macro (note: Confluence uses "contentbylabel" not "content-by-label")
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="contentbylabel"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const labelsMatch = inner.match(/<ac:parameter\s+ac:name="labels"[^>]*>([^<]*)<\/ac:parameter>/i);
      const spacesMatch = inner.match(/<ac:parameter\s+ac:name="spaces"[^>]*>([^<]*)<\/ac:parameter>/i);
      const maxMatch = inner.match(/<ac:parameter\s+ac:name="max"[^>]*>([^<]*)<\/ac:parameter>/i);
      const sortMatch = inner.match(/<ac:parameter\s+ac:name="sort"[^>]*>([^<]*)<\/ac:parameter>/i);

      const labels = labelsMatch ? labelsMatch[1] : "";
      const spaces = spacesMatch ? spacesMatch[1] : "";
      const max = maxMatch ? maxMatch[1] : "";
      const sort = sortMatch ? sortMatch[1] : "";

      return `<div data-macro="content-by-label" data-labels="${escapeEncoded(labels)}" data-spaces="${escapeEncoded(spaces)}" data-max="${escapeEncoded(max)}" data-sort="${escapeEncoded(sort)}">*[content-by-label]*</div>`;
    }
  );

  // Convert contentbylabel macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="contentbylabel"[^>]*\/>/gi,
    () => `<div data-macro="content-by-label" data-labels="" data-spaces="" data-max="" data-sort="">*[content-by-label]*</div>`
  );

  // Convert recently-updated macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="recently-updated"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const maxMatch = inner.match(/<ac:parameter\s+ac:name="max"[^>]*>([^<]*)<\/ac:parameter>/i);
      const spacesMatch = inner.match(/<ac:parameter\s+ac:name="spaces"[^>]*>([^<]*)<\/ac:parameter>/i);
      const typesMatch = inner.match(/<ac:parameter\s+ac:name="types"[^>]*>([^<]*)<\/ac:parameter>/i);

      const max = maxMatch ? maxMatch[1] : "";
      const spaces = spacesMatch ? spacesMatch[1] : "";
      const types = typesMatch ? typesMatch[1] : "";

      return `<div data-macro="recently-updated" data-max="${escapeEncoded(max)}" data-spaces="${escapeEncoded(spaces)}" data-types="${escapeEncoded(types)}">*[recently-updated]*</div>`;
    }
  );

  // Convert recently-updated macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="recently-updated"[^>]*\/>/gi,
    () => `<div data-macro="recently-updated" data-max="" data-spaces="" data-types="">*[recently-updated]*</div>`
  );

  // Convert pagetree macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="pagetree"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      // Root parameter can be plain text OR ac:link with ri:page
      const rootLinkMatch = inner.match(/<ac:parameter\s+ac:name="root"[^>]*>[\s\S]*?<ri:page[^>]*ri:content-title="([^"]*)"[^>]*\/>[\s\S]*?<\/ac:parameter>/i);
      const rootPlainMatch = inner.match(/<ac:parameter\s+ac:name="root"[^>]*>([^<]+)<\/ac:parameter>/i);
      const startDepthMatch = inner.match(/<ac:parameter\s+ac:name="startDepth"[^>]*>([^<]*)<\/ac:parameter>/i);
      const expandCollapseAllMatch = inner.match(/<ac:parameter\s+ac:name="expandCollapseAll"[^>]*>([^<]*)<\/ac:parameter>/i);
      const searchBoxMatch = inner.match(/<ac:parameter\s+ac:name="searchBox"[^>]*>([^<]*)<\/ac:parameter>/i);

      const root = rootLinkMatch ? rootLinkMatch[1] : (rootPlainMatch ? rootPlainMatch[1] : "");
      const startDepth = startDepthMatch ? startDepthMatch[1] : "";
      const expandCollapseAll = expandCollapseAllMatch ? expandCollapseAllMatch[1].toLowerCase() === "true" : false;
      const searchBox = searchBoxMatch ? searchBoxMatch[1].toLowerCase() === "true" : false;

      return `<div data-macro="pagetree" data-root="${escapeEncoded(root)}" data-startdepth="${escapeEncoded(startDepth)}" data-expandcollapseall="${expandCollapseAll}" data-searchbox="${searchBox}">*[pagetree]*</div>`;
    }
  );

  // Convert pagetree macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="pagetree"[^>]*\/>/gi,
    () => `<div data-macro="pagetree" data-root="" data-startdepth="" data-expandcollapseall="false" data-searchbox="false">*[pagetree]*</div>`
  );

  // Convert toc-zone macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="toc-zone"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const minLevelMatch = inner.match(/<ac:parameter\s+ac:name="minLevel"[^>]*>([^<]*)<\/ac:parameter>/i);
      const maxLevelMatch = inner.match(/<ac:parameter\s+ac:name="maxLevel"[^>]*>([^<]*)<\/ac:parameter>/i);
      const locationMatch = inner.match(/<ac:parameter\s+ac:name="location"[^>]*>([^<]*)<\/ac:parameter>/i);
      const bodyMatch = inner.match(/<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/i);

      const minLevel = minLevelMatch ? minLevelMatch[1] : "";
      const maxLevel = maxLevelMatch ? maxLevelMatch[1] : "";
      const location = locationMatch ? locationMatch[1] : "";
      const body = bodyMatch ? bodyMatch[1] : "";

      return `<div data-macro="toc-zone" data-minlevel="${escapeEncoded(minLevel)}" data-maxlevel="${escapeEncoded(maxLevel)}" data-location="${escapeEncoded(location)}">${body}</div>`;
    }
  );

  // Convert page-properties (details) macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="details"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const idMatch = inner.match(/<ac:parameter\s+ac:name="id"[^>]*>([^<]*)<\/ac:parameter>/i);
      const hiddenMatch = inner.match(/<ac:parameter\s+ac:name="hidden"[^>]*>([^<]*)<\/ac:parameter>/i);
      const bodyMatch = inner.match(/<ac:rich-text-body>([\s\S]*?)<\/ac:rich-text-body>/i);

      const id = idMatch ? idMatch[1] : "";
      const hidden = hiddenMatch ? hiddenMatch[1].toLowerCase() === "true" : false;
      const body = bodyMatch ? bodyMatch[1] : "";

      return `<div data-macro="page-properties" data-id="${escapeEncoded(id)}" data-hidden="${hidden}">${body}</div>`;
    }
  );

  // Convert page-properties-report (detailssummary) macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="detailssummary"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const labelMatch = inner.match(/<ac:parameter\s+ac:name="label"[^>]*>([^<]*)<\/ac:parameter>/i);
      const spacesMatch = inner.match(/<ac:parameter\s+ac:name="spaces"[^>]*>([^<]*)<\/ac:parameter>/i);
      const cqlMatch = inner.match(/<ac:parameter\s+ac:name="cql"[^>]*>([^<]*)<\/ac:parameter>/i);
      const headingsMatch = inner.match(/<ac:parameter\s+ac:name="headings"[^>]*>([^<]*)<\/ac:parameter>/i);
      const sortByMatch = inner.match(/<ac:parameter\s+ac:name="sortBy"[^>]*>([^<]*)<\/ac:parameter>/i);
      const pageSizeMatch = inner.match(/<ac:parameter\s+ac:name="pageSize"[^>]*>([^<]*)<\/ac:parameter>/i);

      const labels = labelMatch ? labelMatch[1] : "";
      const spaces = spacesMatch ? spacesMatch[1] : "";
      const cql = cqlMatch ? cqlMatch[1] : "";
      const headings = headingsMatch ? headingsMatch[1] : "";
      const sortBy = sortByMatch ? sortByMatch[1] : "";
      const pageSize = pageSizeMatch ? pageSizeMatch[1] : "";

      return `<div data-macro="page-properties-report" data-labels="${escapeEncoded(labels)}" data-spaces="${escapeEncoded(spaces)}" data-cql="${escapeEncoded(cql)}" data-headings="${escapeEncoded(headings)}" data-sortby="${escapeEncoded(sortBy)}" data-pagesize="${escapeEncoded(pageSize)}">*[page-properties-report]*</div>`;
    }
  );

  // Convert page-properties-report (detailssummary) macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="detailssummary"[^>]*\/>/gi,
    () => `<div data-macro="page-properties-report" data-labels="" data-spaces="" data-cql="" data-headings="" data-sortby="" data-pagesize="">*[page-properties-report]*</div>`
  );

  // Convert task-report (tasks-report-macro) macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="tasks-report-macro"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const spacesMatch = inner.match(/<ac:parameter\s+ac:name="spaces"[^>]*>([^<]*)<\/ac:parameter>/i);
      const labelsMatch = inner.match(/<ac:parameter\s+ac:name="labels"[^>]*>([^<]*)<\/ac:parameter>/i);
      const daysMatch = inner.match(/<ac:parameter\s+ac:name="days"[^>]*>([^<]*)<\/ac:parameter>/i);
      const assigneeMatch = inner.match(/<ac:parameter\s+ac:name="assignee"[^>]*>([^<]*)<\/ac:parameter>/i);
      const statusMatch = inner.match(/<ac:parameter\s+ac:name="status"[^>]*>([^<]*)<\/ac:parameter>/i);

      const spaces = spacesMatch ? spacesMatch[1] : "";
      const labels = labelsMatch ? labelsMatch[1] : "";
      const days = daysMatch ? daysMatch[1] : "";
      const assignee = assigneeMatch ? assigneeMatch[1] : "";
      const status = statusMatch ? statusMatch[1] : "";

      return `<div data-macro="task-report" data-spaces="${escapeEncoded(spaces)}" data-labels="${escapeEncoded(labels)}" data-days="${escapeEncoded(days)}" data-assignee="${escapeEncoded(assignee)}" data-status="${escapeEncoded(status)}">*[task-report]*</div>`;
    }
  );

  // Convert task-report (tasks-report-macro) macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="tasks-report-macro"[^>]*\/>/gi,
    () => `<div data-macro="task-report" data-spaces="" data-labels="" data-days="" data-assignee="" data-status="">*[task-report]*</div>`
  );

  // Convert labels-list macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="labels-list"[^>]*\/?>([\s\S]*?<\/ac:structured-macro>)?/gi,
    () => `<div data-macro="labels">*[labels]*</div>`
  );

  // Convert popular-labels macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="popular-labels"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const countMatch = inner.match(/<ac:parameter\s+ac:name="count"[^>]*>([^<]*)<\/ac:parameter>/i);
      const spacesMatch = inner.match(/<ac:parameter\s+ac:name="spaces"[^>]*>([^<]*)<\/ac:parameter>/i);
      const styleMatch = inner.match(/<ac:parameter\s+ac:name="style"[^>]*>([^<]*)<\/ac:parameter>/i);

      const count = countMatch ? countMatch[1] : "";
      const spaces = spacesMatch ? spacesMatch[1] : "";
      const style = styleMatch ? styleMatch[1] : "";

      return `<div data-macro="popular-labels" data-count="${escapeEncoded(count)}" data-spaces="${escapeEncoded(spaces)}" data-style="${escapeEncoded(style)}">*[popular-labels]*</div>`;
    }
  );

  // Convert popular-labels macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="popular-labels"[^>]*\/>/gi,
    () => `<div data-macro="popular-labels" data-count="" data-spaces="" data-style="">*[popular-labels]*</div>`
  );

  // Convert related-labels macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="related-labels"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const labelsMatch = inner.match(/<ac:parameter\s+ac:name="labels"[^>]*>([^<]*)<\/ac:parameter>/i);
      const labels = labelsMatch ? labelsMatch[1] : "";

      return `<div data-macro="related-labels" data-labels="${escapeEncoded(labels)}">*[related-labels]*</div>`;
    }
  );

  // Convert related-labels macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="related-labels"[^>]*\/>/gi,
    () => `<div data-macro="related-labels" data-labels="">*[related-labels]*</div>`
  );

  // Convert blog-posts macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="blog-posts"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const maxMatch = inner.match(/<ac:parameter\s+ac:name="max"[^>]*>([^<]*)<\/ac:parameter>/i);
      const labelsMatch = inner.match(/<ac:parameter\s+ac:name="labels"[^>]*>([^<]*)<\/ac:parameter>/i);
      const timeMatch = inner.match(/<ac:parameter\s+ac:name="time"[^>]*>([^<]*)<\/ac:parameter>/i);
      const sortMatch = inner.match(/<ac:parameter\s+ac:name="sort"[^>]*>([^<]*)<\/ac:parameter>/i);
      const contentMatch = inner.match(/<ac:parameter\s+ac:name="content"[^>]*>([^<]*)<\/ac:parameter>/i);

      // Extract spaces from ri:space elements
      const spacesParamMatch = inner.match(/<ac:parameter\s+ac:name="spaces"[^>]*>([\s\S]*?)<\/ac:parameter>/i);
      let spaces = "";
      if (spacesParamMatch) {
        const spaceKeyMatches = spacesParamMatch[1].matchAll(/ri:space-key="([^"]*)"/gi);
        const spaceKeys = [...spaceKeyMatches].map(m => m[1]);
        spaces = spaceKeys.join(",");
      }

      // Extract author from ri:user element (account-id)
      const authorParamMatch = inner.match(/<ac:parameter\s+ac:name="author"[^>]*>([\s\S]*?)<\/ac:parameter>/i);
      let author = "";
      if (authorParamMatch) {
        const accountIdMatch = authorParamMatch[1].match(/ri:account-id="([^"]*)"/i);
        if (accountIdMatch) {
          author = accountIdMatch[1];
        }
      }

      const max = maxMatch ? maxMatch[1] : "";
      const labels = labelsMatch ? labelsMatch[1] : "";
      const time = timeMatch ? timeMatch[1] : "";
      const sort = sortMatch ? sortMatch[1] : "";
      const content = contentMatch ? contentMatch[1] : "";

      return `<div data-macro="blog-posts" data-max="${escapeEncoded(max)}" data-spaces="${escapeEncoded(spaces)}" data-author="${escapeEncoded(author)}" data-labels="${escapeEncoded(labels)}" data-time="${escapeEncoded(time)}" data-sort="${escapeEncoded(sort)}" data-content="${escapeHtml(content)}">*[blog-posts]*</div>`;
    }
  );

  // Convert blog-posts macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="blog-posts"[^>]*\/>/gi,
    () => `<div data-macro="blog-posts" data-max="" data-spaces="" data-author="" data-labels="" data-time="" data-sort="" data-content="">*[blog-posts]*</div>`
  );

  // Convert spaces-list macro
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="spaces-list"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const spacesMatch = inner.match(/<ac:parameter\s+ac:name="spaces"[^>]*>([^<]*)<\/ac:parameter>/i);
      const widthMatch = inner.match(/<ac:parameter\s+ac:name="width"[^>]*>([^<]*)<\/ac:parameter>/i);
      const themeMatch = inner.match(/<ac:parameter\s+ac:name="theme"[^>]*>([^<]*)<\/ac:parameter>/i);

      const spaces = spacesMatch ? spacesMatch[1] : "";
      const width = widthMatch ? widthMatch[1] : "";
      const theme = themeMatch ? themeMatch[1] : "";

      return `<div data-macro="spaces-list" data-spaces="${escapeEncoded(spaces)}" data-width="${escapeEncoded(width)}" data-theme="${escapeEncoded(theme)}">*[spaces-list]*</div>`;
    }
  );

  // Convert spaces-list macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="spaces-list"[^>]*\/>/gi,
    () => `<div data-macro="spaces-list" data-spaces="" data-width="" data-theme="">*[spaces-list]*</div>`
  );

  // Convert page-index macro (ac:name="index")
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="index"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    () => `<div data-macro="page-index">*[page-index]*</div>`
  );

  // Convert page-index macro (self-closing)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="index"[^>]*\/>/gi,
    () => `<div data-macro="page-index">*[page-index]*</div>`
  );

  // Convert contributors macro (self-closing) - MUST be before body version
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="contributors"[^>]*\/>/gi,
    () => `<div data-macro="contributors" data-mode="" data-limit="" data-showcount="" data-order="" data-scope="">*[contributors]*</div>`
  );

  // Convert contributors macro (with body)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="contributors"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const modeMatch = inner.match(/<ac:parameter\s+ac:name="mode"[^>]*>([^<]*)<\/ac:parameter>/i);
      const limitMatch = inner.match(/<ac:parameter\s+ac:name="limit"[^>]*>([^<]*)<\/ac:parameter>/i);
      const showCountMatch = inner.match(/<ac:parameter\s+ac:name="showCount"[^>]*>([^<]*)<\/ac:parameter>/i);
      const orderMatch = inner.match(/<ac:parameter\s+ac:name="order"[^>]*>([^<]*)<\/ac:parameter>/i);
      const scopeMatch = inner.match(/<ac:parameter\s+ac:name="scope"[^>]*>([^<]*)<\/ac:parameter>/i);

      const mode = modeMatch ? modeMatch[1] : "";
      const limit = limitMatch ? limitMatch[1] : "";
      const showCount = showCountMatch ? showCountMatch[1] : "";
      const order = orderMatch ? orderMatch[1] : "";
      const scope = scopeMatch ? scopeMatch[1] : "";

      return `<div data-macro="contributors" data-mode="${escapeEncoded(mode)}" data-limit="${escapeEncoded(limit)}" data-showcount="${escapeEncoded(showCount)}" data-order="${escapeEncoded(order)}" data-scope="${escapeEncoded(scope)}">*[contributors]*</div>`;
    }
  );

  // Convert change-history macro (self-closing) - MUST be before body version
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="change-history"[^>]*\/>/gi,
    () => `<div data-macro="change-history" data-limit="">*[change-history]*</div>`
  );

  // Convert change-history macro (with body)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="change-history"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const limitMatch = inner.match(/<ac:parameter\s+ac:name="limit"[^>]*>([^<]*)<\/ac:parameter>/i);
      const limit = limitMatch ? limitMatch[1] : "";

      return `<div data-macro="change-history" data-limit="${escapeEncoded(limit)}">*[change-history]*</div>`;
    }
  );

  // Convert loremipsum macro (self-closing) - MUST be before body version
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="loremipsum"[^>]*\/>/gi,
    () => `<div data-macro="loremipsum" data-paragraphs="">*[loremipsum]*</div>`
  );

  // Convert loremipsum macro (with body)
  storage = storage.replace(
    /<ac:structured-macro\s+ac:name="loremipsum"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi,
    (_, inner) => {
      const paragraphsMatch = inner.match(/<ac:parameter\s+ac:name="paragraphs"[^>]*>([^<]*)<\/ac:parameter>/i);
      const paragraphs = paragraphsMatch ? paragraphsMatch[1] : "";

      return `<div data-macro="loremipsum" data-paragraphs="${escapeEncoded(paragraphs)}">*[loremipsum]*</div>`;
    }
  );

  // Convert ac:task-list (Confluence native tasks) to HTML checkbox list
  // This allows turndown's taskList rule to convert them to markdown task syntax
  storage = storage.replace(
    /<ac:task-list>([\s\S]*?)<\/ac:task-list>/gi,
    (_, inner) => {
      // Extract all tasks from the task list
      const taskItems: string[] = [];
      const taskRegex = /<ac:task>([\s\S]*?)<\/ac:task>/gi;
      let taskMatch;
      while ((taskMatch = taskRegex.exec(inner)) !== null) {
        const taskContent = taskMatch[1];
        // Extract status (complete/incomplete)
        const statusMatch = taskContent.match(/<ac:task-status>([^<]*)<\/ac:task-status>/i);
        const isComplete = statusMatch && statusMatch[1].toLowerCase() === "complete";
        // Extract task body - may contain HTML like spans
        const bodyMatch = taskContent.match(/<ac:task-body>([\s\S]*?)<\/ac:task-body>/i);
        const body = bodyMatch ? bodyMatch[1] : "";
        // Create checkbox input
        const checkbox = isComplete ? '<input type="checkbox" checked>' : '<input type="checkbox">';
        taskItems.push(`<li>${checkbox} ${body}</li>`);
      }
      return `<ul class="task-list">${taskItems.join("")}</ul>`;
    }
  );

  // Convert ac:image with ri:attachment (image attachments), whatever the
  // attribute order and whichever element carries ac:alt:
  // <ac:image ac:align="center" ac:width="600"><ri:attachment ri:filename="img.png" ac:alt="Alt text"/></ac:image>
  storage = storage.replace(
    /<ac:image\b([^>]*)>\s*<ri:attachment\b([^>]*?)\/>\s*<\/ac:image>/gi,
    (match, imageAttrs: string, attachmentAttrs: string) => {
      const attr = (attrs: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1];
      const filename = attr(attachmentAttrs, "ri:filename");
      if (!filename) return match;
      const alt = attr(attachmentAttrs, "ac:alt") ?? attr(imageAttrs, "ac:alt");
      const width = /^\d+$/.exec(attr(imageAttrs, "ac:width") ?? "")?.[0];
      const height = /^\d+$/.exec(attr(imageAttrs, "ac:height") ?? "")?.[0];

      let attrs = `data-attachment="true" data-filename="${escapeEncoded(filename)}"`;
      if (alt) attrs += ` alt="${escapeEncoded(alt)}"`;
      if (width) attrs += ` data-width="${width}"`;
      if (height) attrs += ` data-height="${height}"`;
      return `<img ${attrs} src="./${escapeEncoded(filename)}">`;
    }
  );

  // Convert ac:link with ri:attachment (file attachment links)
  // Handles: <ac:link><ri:attachment ri:filename="doc.pdf"/><ac:plain-text-link-body><![CDATA[Document]]></ac:plain-text-link-body></ac:link>
  storage = storage.replace(
    /<ac:link[^>]*>\s*<ri:attachment\s+ri:filename="([^"]+)"[^>]*\/>\s*<ac:plain-text-link-body>([\s\S]*?)<\/ac:plain-text-link-body>\s*<\/ac:link>/gi,
    (_, filename, linkBody) => {
      return `<a data-attachment="true" data-filename="${escapeEncoded(filename)}" href="./${escapeEncoded(filename)}">${escapeHtml(mentionBodyText(linkBody).trim())}</a>`;
    }
  );

  // Handle ac:link with ri:attachment but without plain-text-link-body (just use filename as text)
  storage = storage.replace(
    /<ac:link[^>]*>\s*<ri:attachment\s+ri:filename="([^"]+)"[^>]*\/>\s*<\/ac:link>/gi,
    (_, filename) => {
      return `<a data-attachment="true" data-filename="${escapeEncoded(filename)}" href="./${escapeEncoded(filename)}">${escapeEncoded(filename)}</a>`;
    }
  );

  // Convert links to other pages. Runs after the macros: a page reference
  // inside a macro parameter (include, children) or a preserved macro is theirs.
  storage = storage.replace(STORAGE_PAGE_LINK_PATTERN, (match, linkAttrs: string, pageAttrs: string, plainBody?: string, richBody?: string) => {
    const attr = (attrs: string, name: string) => {
      const value = new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1];
      return value ? decodeHTML(value) : undefined;
    };
    const ref: PageLinkRef = {
      id: attr(pageAttrs, "ri:content-id"),
      title: attr(pageAttrs, "ri:content-title"),
      space: attr(pageAttrs, "ri:space-key"),
      anchor: attr(linkAttrs, "ac:anchor"),
    };
    if (!ref.title && !ref.id) return match;
    const body = plainBody !== undefined ? mentionBodyText(plainBody) : richBody !== undefined ? decodeHTML(richBody.replace(/<[^>]*>/g, "")) : "";
    return `<a data-page-link="${escapeHtml(pageLinkTarget(ref))}">${escapeHtml(body.trim() || pageLinkLabel(ref))}</a>`;
  });

  return storage;
}

const MACRO_TAG_REGEX = /<!\[CDATA\[[\s\S]*?\]\]>|<ac:structured-macro\b[^>]*>|<\/ac:structured-macro>/gi;

interface MacroSpan {
  start: number;
  end: number;
  name: string;
  /** Whether another macro sits inside this one. */
  parent: boolean;
  /** Whether an enclosing macro is unknown. */
  inUnknown: boolean;
}

/**
 * Every balanced `<ac:structured-macro>` in `storage`, in closing order.
 * CDATA is skipped, so code bodies never count as macros; stray or unclosed
 * tags are left out.
 */
function scanMacros(storage: string): MacroSpan[] {
  const spans: MacroSpan[] = [];
  const stack: MacroSpan[] = [];
  for (const tag of storage.matchAll(MACRO_TAG_REGEX)) {
    const text = tag[0];
    if (text.startsWith("<!")) continue;
    if (text.startsWith("</")) {
      const span = stack.pop();
      if (!span) continue;
      span.end = tag.index! + text.length;
      spans.push(span);
      continue;
    }
    const outer = stack[stack.length - 1];
    if (outer) outer.parent = true;
    const span: MacroSpan = {
      start: tag.index!,
      end: tag.index! + text.length,
      name: text.match(/\bac:name="([^"]*)"/i)?.[1] ?? "",
      parent: false,
      inUnknown: stack.some((s) => !isKnownMacro(s.name)),
    };
    if (text.endsWith("/>")) spans.push(span);
    else stack.push(span);
  }
  return spans;
}

function isKnownMacro(name: string): boolean {
  return KNOWN_MACROS.includes(name.toLowerCase());
}

function spliceSpans(storage: string, spans: MacroSpan[], replace: (raw: string, span: MacroSpan) => string): string {
  let out = storage;
  for (const span of [...spans].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, span.start) + replace(out.slice(span.start, span.end), span) + out.slice(span.end);
  }
  return out;
}

/**
 * Keep each unknown/3rd-party macro (whitelist approach) as raw XML,
 * including any macros nested in it, so a push restores it byte for byte.
 */
function preserveUnknownMacros(storage: string): string {
  const unknown = scanMacros(storage).filter((span) => !isKnownMacro(span.name) && !span.inUnknown);
  return spliceSpans(storage, unknown, (raw, { name }) =>
    `<div data-macro="confluence" data-macro-name="${escapeHtml(name)}" data-raw="${encodeRawXml(raw)}">*[${escapeHtml(name)} macro]*</div>`,
  );
}

/**
 * Apply `convert` to macros without nested macros until none are left, so
 * inner macros are converted before the macro around them. A macro that
 * `convert` leaves as it is is restored unchanged at the end.
 */
function mapLeafMacros(storage: string, convert: (macro: string) => string): string {
  const kept: string[] = [];
  for (;;) {
    const leaves = scanMacros(storage).filter((span) => !span.parent);
    if (leaves.length === 0) break;
    storage = spliceSpans(storage, leaves, (raw) => {
      const converted = convert(raw);
      if (converted !== raw) return converted;
      kept.push(raw);
      return `\uE000${kept.length - 1}\uE001`;
    });
  }
  return storage.replace(/\uE000(\d+)\uE001/g, (_, i: string) => kept[Number(i)]);
}

/**
 * Encode raw XML for safe storage in data attribute.
 *
 * Uses the isomorphic base64 helpers from `@atlcli/core` (TextEncoder/btoa)
 * rather than the node-only global, so unknown-macro preservation works in the
 * Chrome extension panel bundle (spec 003, finding #6). The output is
 * byte-identical to the former node base64 encode of the raw XML.
 */
function encodeRawXml(xml: string): string {
  return encodeBase64(xml);
}

/**
 * Decode raw XML from data attribute (inverse of {@link encodeRawXml}).
 */
function decodeRawXml(encoded: string): string {
  return decodeBase64(encoded);
}

/**
 * Convert Confluence storage format to markdown.
 * @param storage - The Confluence storage format HTML
 * @param options - Optional conversion options (baseUrl for smart link URLs)
 */
export function storageToMarkdown(storage: string, options?: ConversionOptions): string {
  // Preprocess Confluence macros
  const preprocessed = preprocessStorageMacros(storage, options);

  const renderCodeFence = (node: HTMLElement): string => {
    const codeNode = (node.firstChild as any) ?? null;
    const macroType = (node as any).getAttribute?.("data-macro");

    // Check if this is a Confluence noformat macro
    if (macroType === "noformat") {
      const text = codeNode?.textContent ?? "";
      return `\n\n\`\`\`noformat\n${text}\n\`\`\`\n\n`;
    }

    if (macroType === "mermaid") {
      const text = String(codeNode?.textContent ?? "");
      const theme = (node as any).getAttribute?.("data-theme") || "default";
      const info = theme === "default" ? "mermaid" : `mermaid{theme="${theme}"}`;
      const fence = "`".repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length + 1)));
      return `\n\n${fence}${info}\n${text.endsWith("\n") ? text : text + "\n"}${fence}\n\n`;
    }

    // Check if this is a Confluence code macro
    if (macroType === "code") {
      const lang = (node as any).getAttribute?.("data-lang") || "";
      const title = (node as any).getAttribute?.("data-title") || "";
      const collapse = (node as any).getAttribute?.("data-collapse") || "";
      const text = codeNode?.textContent ?? "";

      // Build info string with optional title and collapse
      let infoString = lang;
      if (title || collapse === "true") {
        // Use extended syntax: ```lang {title="..." collapse}
        let attrs = "";
        if (title) attrs += ` title="${title}"`;
        if (collapse === "true") attrs += " collapse";
        infoString = `${lang}{${attrs.trim()}}`;
      }

      return `\n\n\`\`\`${infoString}\n${text}\n\`\`\`\n\n`;
    }

    // Regular code block
    const className = codeNode?.getAttribute?.("class") ?? "";
    const lang = className.replace(/^language-/, "").trim();
    const text = codeNode?.textContent ?? "";
    return `\n\n\`\`\`${lang ? " " + lang : ""}\n${text}\n\`\`\`\n\n`;
  };

  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
    strongDelimiter: "**",
    // Turndown routes whitespace-only nodes here before checking custom rules.
    blankReplacement: (content, node) => {
      if (node.nodeName === "PRE" && node.firstChild?.nodeName === "CODE") {
        return renderCodeFence(node);
      }
      const spacer = spacerParagraph(node);
      if (spacer) return spacer;
      // A blank wrapper may contain a code fence rendered by a child.
      return (node as any).isBlock ? `\n\n${content}\n\n` : content;
    },
  });
  service.use(gfm);

  // Confluence wraps table-cell content in block elements such as <p>. Turndown
  // renders those blocks with surrounding newlines, while the GFM table plugin
  // inserts the result verbatim between pipes. Normalize only table cells so a
  // logical row always remains a single Markdown line.
  service.addRule("normalizedTableCell", {
    filter: ["th", "td"],
    replacement: (content, node) => {
      const normalizedContent = content
        .trim()
        .replace(/[ \t]*\n+[ \t]*/g, "<br>")
        .replace(/\\*\|/g, (match) => {
          const backslashes = match.slice(0, -1);
          return backslashes.length % 2 === 0 ? `${backslashes}\\|` : match;
        });

      const siblingCells = Array.from((node.parentNode as any)?.childNodes ?? [])
        .filter((sibling: any) => sibling.nodeName === "TH" || sibling.nodeName === "TD");
      const prefix = siblingCells[0] === node ? "| " : " ";

      return `${prefix}${normalizedContent} |`;
    },
  });

  service.addRule("tableLayout", {
    filter: (node) => node.nodeName === "DIV" && (node as any).hasAttribute?.("data-atlcli-table"),
    // A comment inside a table cell would break the row; nested tables fall back.
    replacement: (_content, node) => insideCellOrList(node)
      ? ""
      : `\n\n<!--atlcli:table/v1 ${(node as any).getAttribute("data-atlcli-table")}-->\n\n`,
  });

  service.addRule("spacerParagraph", {
    filter: (node) => spacerParagraph(node) !== undefined,
    replacement: (_content, node) => spacerParagraph(node)!,
  });

  // Handle inline status macro
  service.addRule("statusMacro", {
    filter: (node) => {
      return node.nodeName === "SPAN" && (node as any).getAttribute?.("data-macro") === "status";
    },
    replacement: (_content, node) => {
      const color = (node as any).getAttribute?.("data-color") || "grey";
      const title = (node as any).getAttribute?.("data-title") || "";
      return `{status:${color}}${title}{status}`;
    },
  });

  // Handle anchor macro
  service.addRule("anchorMacro", {
    filter: (node) => {
      return node.nodeName === "SPAN" && (node as any).getAttribute?.("data-macro") === "anchor";
    },
    replacement: (_content, node) => {
      const name = (node as any).getAttribute?.("data-name") || "";
      return name ? `{#${name}}` : "";
    },
  });

  // Handle date macro
  service.addRule("dateMacro", {
    filter: (node) => {
      return node.nodeName === "SPAN" && (node as any).getAttribute?.("data-macro") === "date";
    },
    replacement: (_content, node) => {
      const dateValue = (node as any).getAttribute?.("data-date") || "";
      return dateValue ? `{date:${dateValue}}` : "";
    },
  });

  // Handle emoticon
  service.addRule("emoticon", {
    filter: (node) => {
      return node.nodeName === "SPAN" && (node as any).hasAttribute?.("data-emoticon");
    },
    replacement: (_content, node) => {
      const name = (node as any).getAttribute?.("data-emoticon") || "";
      return name ? `:${name}:` : "";
    },
  });

  // Handle user mentions
  service.addRule("userMention", {
    filter: (node) => {
      return node.nodeName === "SPAN" && (node as any).getAttribute?.("data-mention") === "true";
    },
    replacement: (_content, node) => {
      const accountId = (node as any).getAttribute?.("data-account-id") || "";
      const displayName = (node as any).getAttribute?.("data-display-name") || accountId;
      if (!accountId) return "";
      return `@[${displayName.replace(/[\\[\]]/g, "\\$&")}](${accountId})`;
    },
  });

  // Handle colored text
  service.addRule("coloredText", {
    filter: (node) => {
      // A status lozenge also carries data-color; it belongs to statusMacro.
      return (
        node.nodeName === "SPAN" &&
        (node as any).hasAttribute?.("data-color") &&
        !(node as any).hasAttribute?.("data-macro")
      );
    },
    replacement: (content, node) => {
      const color = (node as any).getAttribute?.("data-color") || "";
      if (!color || !content.trim()) return content;
      return `{color:${color}}${content}{color}`;
    },
  });

  // Handle background color
  service.addRule("bgColor", {
    filter: (node) => {
      return node.nodeName === "SPAN" && (node as any).hasAttribute?.("data-bg-color");
    },
    replacement: (content, node) => {
      const color = (node as any).getAttribute?.("data-bg-color") || "";
      if (!color || !content.trim()) return content;
      return `{bg:${color}}${content}{bg}`;
    },
  });

  // Handle subscript
  service.addRule("subscript", {
    filter: "sub",
    replacement: (content) => {
      return content ? `~${content}~` : "";
    },
  });

  // Handle superscript
  service.addRule("superscript", {
    filter: "sup",
    replacement: (content) => {
      return content ? `^${content}^` : "";
    },
  });

  // Handle jira macro - convert to full URL if baseUrl available
  service.addRule("jiraMacro", {
    filter: (node) => {
      return node.nodeName === "SPAN" && (node as any).getAttribute?.("data-macro") === "jira";
    },
    replacement: (_content, node) => {
      const key = (node as any).getAttribute?.("data-key") || "";
      const showSummary = (node as any).getAttribute?.("data-showsummary") === "true";
      const count = (node as any).getAttribute?.("data-count") === "true";
      const columns = (node as any).getAttribute?.("data-columns") || "";

      if (!key) return "";

      // If baseUrl is available, output full URL (preferred format)
      if (options?.baseUrl) {
        const url = `${options.baseUrl}/browse/${key}`;
        return `[${key}](${url})`;
      }

      // Fallback to legacy {jira:KEY} syntax if no baseUrl
      const opts: string[] = [];
      if (showSummary) opts.push("showSummary");
      if (count) opts.push("count");
      if (columns) opts.push(`columns=${columns}`);

      if (opts.length > 0) {
        return `{jira:${key}|${opts.join(",")}}`;
      }
      return `{jira:${key}}`;
    },
  });

  // Handle smart links (data-smartlink attribute)
  service.addRule("smartLink", {
    filter: (node) => {
      const tagName = node.nodeName;
      return (tagName === "SPAN" || tagName === "DIV") &&
             (node as any).getAttribute?.("data-smartlink") === "true";
    },
    replacement: (_content, node) => {
      const url = (node as any).getAttribute?.("data-url") || "";
      const text = (node as any).getAttribute?.("data-text") || "";
      const appearance = (node as any).getAttribute?.("data-appearance") || "inline";

      if (!url) return text || "";

      // Build markdown link
      let link = `[${text}](${url})`;

      // Add appearance annotation if not inline (default)
      if (appearance === "card" || appearance === "embed") {
        link += `<!--${appearance}-->`;
      }

      return link;
    },
  });

  // Handle attachment images: <img data-attachment="true" data-filename="..." ...>
  service.addRule("attachmentImage", {
    filter: (node) => {
      return node.nodeName === "IMG" && (node as any).getAttribute?.("data-attachment") === "true";
    },
    replacement: (_content, node) => {
      const filename = (node as any).getAttribute?.("data-filename") || "";
      const alt = (node as any).getAttribute?.("alt") || "";
      const width = (node as any).getAttribute?.("data-width") || "";
      const height = (node as any).getAttribute?.("data-height") || "";

      // Build markdown image with optional size syntax
      let result = `![${alt}](./attachments/${filename})`;

      // Add size attributes if present
      if (width || height) {
        const attrs: string[] = [];
        if (width) attrs.push(`width=${width}`);
        if (height) attrs.push(`height=${height}`);
        result += `{${attrs.join(" ")}}`;
      }

      return result;
    },
  });

  // Handle attachment links: <a data-attachment="true" data-filename="..." ...>text</a>
  service.addRule("attachmentLink", {
    filter: (node) => {
      return node.nodeName === "A" && (node as any).getAttribute?.("data-attachment") === "true";
    },
    replacement: (content, node) => {
      const filename = (node as any).getAttribute?.("data-filename") || "";
      const linkText = content.trim() || filename;
      return `[${linkText}](./attachments/${filename})`;
    },
  });

  // Handle links to other pages: <a data-page-link="page:SPACE/Title">text</a>
  service.addRule("pageLink", {
    filter: (node) => {
      return node.nodeName === "A" && !!(node as any).getAttribute?.("data-page-link");
    },
    replacement: (_content, node) => {
      const text = String((node as any).textContent ?? "");
      return `[${text.replace(/[\\[\]]/g, "\\$&")}](${(node as any).getAttribute("data-page-link")})`;
    },
  });

  // Handle Confluence macros converted to data-macro divs
  service.addRule("confluenceMacro", {
    filter: (node) => {
      return node.nodeName === "DIV" && (node as any).getAttribute?.("data-macro");
    },
    replacement: (content, node) => {
      const macroType = (node as any).getAttribute?.("data-macro") || "";
      const title = (node as any).getAttribute?.("data-title") || "";

      if (macroType === "toc") {
        const params = (node as any).getAttribute?.("data-params") || "";
        return `\n\n:::toc${params}\n:::\n\n`;
      }

      // A title that starts with a quote is wrapped in quotes again, so it is
      // not split into title + parameters on the next push.
      const quotedTitle = /^["']/.test(title) ? `"${title}"` : title;

      if (macroType === "expand") {
        return `\n\n:::expand ${quotedTitle}\n${content.trim()}\n:::\n\n`;
      }

      // Panel macros (info, note, warning, tip)
      if (PANEL_MACROS.includes(macroType)) {
        const titlePart = title ? ` ${quotedTitle}` : "";
        return `\n\n:::${macroType}${titlePart}\n${content.trim()}\n:::\n\n`;
      }

      // Generic panel macro with custom colors
      if (macroType === "panel") {
        const bgColor = (node as any).getAttribute?.("data-bgcolor") || "";
        const borderColor = (node as any).getAttribute?.("data-bordercolor") || "";

        let params = "";
        if (title) params += ` title="${title}"`;
        if (bgColor) params += ` bgColor="${bgColor}"`;
        if (borderColor) params += ` borderColor="${borderColor}"`;

        return `\n\n:::panel${params}\n${content.trim()}\n:::\n\n`;
      }

      // Excerpt macro
      if (macroType === "excerpt") {
        const name = (node as any).getAttribute?.("data-name") || "";
        const hidden = (node as any).getAttribute?.("data-hidden") === "true";

        let params = "";
        if (name) params += ` name="${name}"`;
        if (hidden) params += " hidden";

        return `\n\n:::excerpt${params}\n${content.trim()}\n:::\n\n`;
      }

      // Excerpt-include macro
      if (macroType === "excerpt-include") {
        const pageId = (node as any).getAttribute?.("data-page-id") || "";
        const pageTitle = (node as any).getAttribute?.("data-page-title") || "";
        const name = (node as any).getAttribute?.("data-name") || "";
        const noPanel = (node as any).getAttribute?.("data-nopanel") === "true";

        let params = "";
        // Prefer page ID over title for consistency
        if (pageId) params += ` page="${pageId}"`;
        else if (pageTitle) params += ` page="${pageTitle}"`;
        if (name) params += ` name="${name}"`;
        if (noPanel) params += " nopanel";

        return `\n\n:::excerpt-include${params}\n:::\n\n`;
      }

      // Include macro
      if (macroType === "include") {
        const pageId = (node as any).getAttribute?.("data-page-id") || "";
        const pageTitle = (node as any).getAttribute?.("data-page-title") || "";

        let params = "";
        // Prefer page ID over title for consistency
        if (pageId) params += ` page="${pageId}"`;
        else if (pageTitle) params += ` page="${pageTitle}"`;

        return `\n\n:::include${params}\n:::\n\n`;
      }

      // Gallery macro
      if (macroType === "gallery") {
        const columns = (node as any).getAttribute?.("data-columns") || "";
        const include = (node as any).getAttribute?.("data-include") || "";
        const exclude = (node as any).getAttribute?.("data-exclude") || "";

        let params = "";
        if (columns) params += ` columns=${columns}`;
        if (include) params += ` include="${include}"`;
        if (exclude) params += ` exclude="${exclude}"`;

        return `\n\n:::gallery${params}\n:::\n\n`;
      }

      // Attachments macro
      if (macroType === "attachments") {
        const patterns = (node as any).getAttribute?.("data-patterns") || "";
        const sort = (node as any).getAttribute?.("data-sort") || "";
        const old = (node as any).getAttribute?.("data-old") === "true";

        let params = "";
        if (patterns) params += ` patterns="${patterns}"`;
        if (sort) params += ` sort="${sort}"`;
        if (old) params += " old";

        return `\n\n:::attachments${params}\n:::\n\n`;
      }

      // Multimedia macro (for attached files)
      if (macroType === "multimedia") {
        const file = (node as any).getAttribute?.("data-file") || "";
        const width = (node as any).getAttribute?.("data-width") || "";
        const height = (node as any).getAttribute?.("data-height") || "";
        const autostart = (node as any).getAttribute?.("data-autostart") === "true";

        let params = "";
        if (file) params += ` file="${file}"`;
        if (width) params += ` width="${width}"`;
        if (height) params += ` height="${height}"`;
        if (autostart) params += " autostart";

        return `\n\n:::multimedia${params}\n:::\n\n`;
      }

      // Widget macro
      if (macroType === "widget") {
        const url = (node as any).getAttribute?.("data-url") || "";
        const width = (node as any).getAttribute?.("data-width") || "";
        const height = (node as any).getAttribute?.("data-height") || "";

        let params = "";
        if (url) params += ` url="${url}"`;
        if (width) params += ` width="${width}"`;
        if (height) params += ` height="${height}"`;

        return `\n\n:::widget${params}\n:::\n\n`;
      }

      // Column macro (inside section) - must be processed BEFORE section
      // to ensure nested content is converted first
      if (macroType === "column") {
        const width = (node as any).getAttribute?.("data-width") || "";

        let params = "";
        if (width) params += ` width="${width}"`;

        return `\n:::column${params}\n${content.trim()}\n:::column-end\n`;
      }

      // Section macro (contains column macros)
      if (macroType === "section") {
        const border = (node as any).getAttribute?.("data-border") === "true";

        let params = "";
        if (border) params += " border";

        // Content will contain converted column divs
        return `\n\n:::section${params}\n${content}\n:::section-end\n\n`;
      }

      // Children macro (list child pages)
      if (macroType === "children") {
        const page = (node as any).getAttribute?.("data-page") || "";
        const depth = (node as any).getAttribute?.("data-depth") || "";
        const sort = (node as any).getAttribute?.("data-sort") || "";
        const all = (node as any).getAttribute?.("data-all") === "true";
        const reverse = (node as any).getAttribute?.("data-reverse") === "true";

        let params = "";
        if (page) params += ` page="${page}"`;
        if (depth) params += ` depth=${depth}`;
        if (sort) params += ` sort="${sort}"`;
        if (all) params += " all";
        if (reverse) params += " reverse";

        return `\n\n:::children${params}\n:::\n\n`;
      }

      // Content-by-label macro
      if (macroType === "content-by-label") {
        const labels = (node as any).getAttribute?.("data-labels") || "";
        const spaces = (node as any).getAttribute?.("data-spaces") || "";
        const max = (node as any).getAttribute?.("data-max") || "";
        const sort = (node as any).getAttribute?.("data-sort") || "";

        let params = "";
        if (labels) params += ` labels="${labels}"`;
        if (spaces) params += ` spaces="${spaces}"`;
        if (max) params += ` max=${max}`;
        if (sort) params += ` sort="${sort}"`;

        return `\n\n:::content-by-label${params}\n:::\n\n`;
      }

      // Recently-updated macro
      if (macroType === "recently-updated") {
        const max = (node as any).getAttribute?.("data-max") || "";
        const spaces = (node as any).getAttribute?.("data-spaces") || "";
        const types = (node as any).getAttribute?.("data-types") || "";

        let params = "";
        if (max) params += ` max=${max}`;
        if (spaces) params += ` spaces="${spaces}"`;
        if (types) params += ` types="${types}"`;

        return `\n\n:::recently-updated${params}\n:::\n\n`;
      }

      // Pagetree macro
      if (macroType === "pagetree") {
        const root = (node as any).getAttribute?.("data-root") || "";
        const startDepth = (node as any).getAttribute?.("data-startdepth") || "";
        const expandCollapseAll = (node as any).getAttribute?.("data-expandcollapseall") === "true";
        const searchBox = (node as any).getAttribute?.("data-searchbox") === "true";

        let params = "";
        if (root) params += ` root="${root}"`;
        if (startDepth) params += ` startDepth=${startDepth}`;
        if (expandCollapseAll) params += " expandCollapseAll";
        if (searchBox) params += " searchBox";

        return `\n\n:::pagetree${params}\n:::\n\n`;
      }

      // TOC zone macro (has body content)
      if (macroType === "toc-zone") {
        const minLevel = (node as any).getAttribute?.("data-minlevel") || "";
        const maxLevel = (node as any).getAttribute?.("data-maxlevel") || "";
        const location = (node as any).getAttribute?.("data-location") || "";

        let params = "";
        if (minLevel) params += ` minLevel=${minLevel}`;
        if (maxLevel) params += ` maxLevel=${maxLevel}`;
        if (location) params += ` location=${location}`;

        return `\n\n:::toc-zone${params}\n${content.trim()}\n:::\n\n`;
      }

      // Page properties macro (has body content)
      if (macroType === "page-properties") {
        const id = (node as any).getAttribute?.("data-id") || "";
        const hidden = (node as any).getAttribute?.("data-hidden") === "true";

        let params = "";
        if (id) params += ` id="${id}"`;
        if (hidden) params += " hidden";

        return `\n\n:::page-properties${params}\n${content.trim()}\n:::\n\n`;
      }

      // Page properties report macro (no body)
      if (macroType === "page-properties-report") {
        const labels = (node as any).getAttribute?.("data-labels") || "";
        const spaces = (node as any).getAttribute?.("data-spaces") || "";
        const cql = (node as any).getAttribute?.("data-cql") || "";
        const headings = (node as any).getAttribute?.("data-headings") || "";
        const sortBy = (node as any).getAttribute?.("data-sortby") || "";
        const pageSize = (node as any).getAttribute?.("data-pagesize") || "";

        let params = "";
        if (labels) params += ` labels="${labels}"`;
        if (spaces) params += ` spaces="${spaces}"`;
        if (cql) params += ` cql="${cql}"`;
        if (headings) params += ` headings="${headings}"`;
        if (sortBy) params += ` sortBy="${sortBy}"`;
        if (pageSize) params += ` pageSize=${pageSize}`;

        return `\n\n:::page-properties-report${params}\n:::\n\n`;
      }

      // Task report macro (no body)
      if (macroType === "task-report") {
        const spaces = (node as any).getAttribute?.("data-spaces") || "";
        const labels = (node as any).getAttribute?.("data-labels") || "";
        const days = (node as any).getAttribute?.("data-days") || "";
        const assignee = (node as any).getAttribute?.("data-assignee") || "";
        const status = (node as any).getAttribute?.("data-status") || "";

        let params = "";
        if (spaces) params += ` spaces="${spaces}"`;
        if (labels) params += ` labels="${labels}"`;
        if (days) params += ` days=${days}`;
        if (assignee) params += ` assignee="${assignee}"`;
        if (status) params += ` status=${status}`;

        return `\n\n:::task-report${params}\n:::\n\n`;
      }

      // Labels list macro (no params)
      if (macroType === "labels") {
        return `\n\n:::labels\n:::\n\n`;
      }

      // Popular labels macro
      if (macroType === "popular-labels") {
        const count = (node as any).getAttribute?.("data-count") || "";
        const spaces = (node as any).getAttribute?.("data-spaces") || "";
        const style = (node as any).getAttribute?.("data-style") || "";

        let params = "";
        if (count) params += ` count=${count}`;
        if (spaces) params += ` spaces="${spaces}"`;
        if (style) params += ` style=${style}`;

        return `\n\n:::popular-labels${params}\n:::\n\n`;
      }

      // Related labels macro
      if (macroType === "related-labels") {
        const labels = (node as any).getAttribute?.("data-labels") || "";

        let params = "";
        if (labels) params += ` labels="${labels}"`;

        return `\n\n:::related-labels${params}\n:::\n\n`;
      }

      // Blog posts macro
      if (macroType === "blog-posts") {
        const max = (node as any).getAttribute?.("data-max") || "";
        const spaces = (node as any).getAttribute?.("data-spaces") || "";
        const author = (node as any).getAttribute?.("data-author") || "";
        const labels = (node as any).getAttribute?.("data-labels") || "";
        const time = (node as any).getAttribute?.("data-time") || "";
        const sort = (node as any).getAttribute?.("data-sort") || "";
        const content = (node as any).getAttribute?.("data-content") || "";

        let params = "";
        if (max) params += ` max=${max}`;
        if (spaces) params += ` spaces="${spaces}"`;
        if (author) params += ` author="${author}"`;
        if (labels) params += ` labels="${labels}"`;
        if (time) params += ` time="${time}"`;
        if (sort) params += ` sort=${sort}`;
        if (content) params += ` content=${content}`;

        return `\n\n:::blog-posts${params}\n:::\n\n`;
      }

      // Spaces list macro
      if (macroType === "spaces-list") {
        const spaces = (node as any).getAttribute?.("data-spaces") || "";
        const width = (node as any).getAttribute?.("data-width") || "";
        const theme = (node as any).getAttribute?.("data-theme") || "";

        let params = "";
        if (spaces) params += ` spaces="${spaces}"`;
        if (width) params += ` width="${width}"`;
        if (theme) params += ` theme=${theme}`;

        return `\n\n:::spaces-list${params}\n:::\n\n`;
      }

      // Page index macro
      if (macroType === "page-index") {
        return `\n\n:::page-index\n:::\n\n`;
      }

      // Contributors macro
      if (macroType === "contributors") {
        const mode = (node as any).getAttribute?.("data-mode") || "";
        const limit = (node as any).getAttribute?.("data-limit") || "";
        const showCount = (node as any).getAttribute?.("data-showcount") || "";
        const order = (node as any).getAttribute?.("data-order") || "";
        const scope = (node as any).getAttribute?.("data-scope") || "";

        let params = "";
        if (mode) params += ` mode=${mode}`;
        if (limit) params += ` limit=${limit}`;
        if (showCount) params += ` showCount=${showCount}`;
        if (order) params += ` order=${order}`;
        if (scope) params += ` scope=${scope}`;

        return `\n\n:::contributors${params}\n:::\n\n`;
      }

      // Change history macro
      if (macroType === "change-history") {
        const limit = (node as any).getAttribute?.("data-limit") || "";

        let params = "";
        if (limit) params += ` limit=${limit}`;

        return `\n\n:::change-history${params}\n:::\n\n`;
      }

      // Loremipsum macro
      if (macroType === "loremipsum") {
        const paragraphs = (node as any).getAttribute?.("data-paragraphs") || "";

        let params = "";
        if (paragraphs) params += ` paragraphs=${paragraphs}`;

        return `\n\n:::loremipsum${params}\n:::\n\n`;
      }

      // Preserved unknown/3rd-party macros
      if (macroType === "confluence") {
        const macroName = (node as any).getAttribute?.("data-macro-name") || "unknown";
        const rawEncoded = (node as any).getAttribute?.("data-raw") || "";

        if (rawEncoded) {
          const rawXml = decodeRawXml(rawEncoded);
          return `\n\n:::confluence ${macroName}\n<!--raw\n${rawXml}\n-->\n*[${macroName} macro]*\n:::\n\n`;
        }

        return `\n\n:::confluence ${macroName}\n*[${macroName} macro - no content]*\n:::\n\n`;
      }

      return content;
    },
  });

  service.addRule("preCodeFence", {
    filter: (node) => node.nodeName === "PRE" && node.firstChild?.nodeName === "CODE",
    replacement: (_content, node) => renderCodeFence(node),
  });

  service.addRule("taskList", {
    filter: (node) =>
      node.nodeName === "INPUT" && (node as any).getAttribute?.("type") === "checkbox",
    replacement: (_content, node) => {
      const checked = (node as any).hasAttribute?.("checked");
      return checked ? "[x] " : "[ ] ";
    },
  });

  const markdown = service.turndown(preprocessed);
  // Draw.io blocks survive turndown as a generic `*[drawio macro]*` placeholder
  // (the raw XML is preserved via CONFLUENCE_MACRO_REGEX). Rewrite those into a
  // managed preview block so the source/preview pair is visible to docs push.
  return renderDrawioPreviewBlocks(markdown).trim() + "\n";
}

function insideCellOrList(node: any): boolean {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (["TD", "TH", "LI"].includes(parent.nodeName)) return true;
  }
  return false;
}

/**
 * Empty paragraphs (`<p><br /></p>`, `<p>&nbsp;</p>`) are vertical spacing in
 * Confluence. Markdown has no empty paragraph, so keep them as raw HTML, which
 * markdownToStorage passes through unchanged. Not in table cells or lists,
 * where a raw HTML block would break the surrounding Markdown.
 */
function spacerParagraph(node: any): string | undefined {
  if (node.nodeName !== "P" || insideCellOrList(node)) return undefined;
  let inner = "";
  for (const child of Array.from(node.childNodes as ArrayLike<any>)) {
    if (child.nodeName === "BR") inner += "<br />";
    else if (child.nodeType === 3 && /^[\s\u00a0]*$/.test(child.nodeValue)) inner += child.nodeValue.replace(/[^\u00a0]/g, "").replace(/\u00a0/g, "&nbsp;");
    else return undefined;
  }
  return inner ? `\n\n<p>${inner}</p>\n\n` : undefined;
}

function renderDrawioPreviewBlocks(markdown: string): string {
  return markdown.replace(DRAWIO_RAW_MACRO_REGEX, (block, _macroName, rawXml) => {
    const diagramName = drawioDiagramName(rawXml);
    if (!diagramName) return block;

    const { width, height } = drawioDimensions(rawXml);
    const dimensions = [width && `width=${width}`, height && `height=${height}`]
      .filter(Boolean)
      .join(" ");
    const suffix = dimensions ? `{${dimensions}}` : "";
    return `<!--atlcli:drawio/v1\n${rawXml}\n-->\n![${diagramName}](./attachments/${diagramName}.png)${suffix}`;
  });
}

/**
 * Wrap text in CDATA while preserving literal CDATA terminators.
 * XML represents `]]>` by closing and reopening the CDATA section.
 */
function cdataSection(content: string): string {
  return `<![CDATA[${content.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
}

function serializePlainTextBody(content: string): string {
  return `<ac:plain-text-body>${cdataSection(content)}</ac:plain-text-body>`;
}

/** Extract a Confluence plain-text body and reassemble split CDATA sections. */
function extractPlainTextBody(input: string): string {
  const bodyMatch = input.match(/<ac:plain-text-body>([\s\S]*?)<\/ac:plain-text-body>/i);
  if (!bodyMatch) return "";

  const body = bodyMatch[1];
  if (!body.startsWith("<![CDATA[") || !body.endsWith("]]>")) {
    return body;
  }

  return body
    .slice("<![CDATA[".length, -"]]>".length)
    .replaceAll("]]]]><![CDATA[>", "]]>");
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;");
}

/** Escape a value captured from storage XML, where it is already entity-encoded. */
function escapeEncoded(input: string): string {
  return escapeHtml(decodeHTML(input));
}

/**
 * Normalizes markdown content for consistent comparison.
 * - Converts CRLF to LF
 * - Removes trailing whitespace from lines
 * - Collapses multiple blank lines to single blank line
 * - Ensures single trailing newline
 */
export function normalizeMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n/g, "\n")           // Normalize line endings
    .replace(/[ \t]+$/gm, "")         // Remove trailing whitespace per line
    .replace(/\n{3,}/g, "\n\n")       // Collapse multiple blank lines
    .trim() + "\n";                   // Ensure single trailing newline
}

/**
 * Computes SHA-256 hash of content for change detection.
 * Returns hex-encoded hash string.
 *
 * Backed by {@link sha256HexOfUtf8} rather than `node:crypto` — this module is a
 * browser entrypoint, and the bare `crypto` import this replaced pulled Bun's
 * `crypto-browserify` polyfill (~1.2 MB, and node-global member access with it)
 * into every browser bundle. Digests are unchanged; see `sha256.ts`.
 */
export function hashContent(content: string): string {
  return sha256HexOfUtf8(content);
}

/** A plain-text link body: CDATA sections verbatim, other text entity-decoded. */
function mentionBodyText(body: string): string {
  return body.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+)/g, (_, cdata?: string, text?: string) => cdata ?? decodeHTML(text ?? ""));
}
