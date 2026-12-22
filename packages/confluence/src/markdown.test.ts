import { describe, test, expect } from "bun:test";
import {
  markdownToStorage,
  storageToMarkdown,
  normalizeMarkdown,
  hashContent,
  isImageFile,
  replaceAttachmentPaths,
  extractAttachmentRefs,
} from "./markdown.js";
import { updateDrawioAttachmentVersions } from "./drawio-storage.js";

describe("markdownToStorage", () => {
  test("converts basic markdown to HTML", () => {
    const md = "# Hello\n\nThis is a paragraph.";
    const html = markdownToStorage(md);
    expect(html).toContain("<h1>Hello</h1>");
    expect(html).toContain("<p>This is a paragraph.</p>");
  });

  test("converts code blocks with language", () => {
    const md = "```typescript\nconst x = 1;\n```";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:structured-macro ac:name="code">');
    expect(html).toContain('<ac:parameter ac:name="language">typescript</ac:parameter>');
    expect(html).toContain("<![CDATA[const x = 1;");
    expect(html).toContain("</ac:plain-text-body>");
    expect(html).toContain("</ac:structured-macro>");
  });

  test("converts code blocks without language to code macro (regression: no <pre><code>)", () => {
    const md = "```\n# Default Code Owners\n* @Schneider.Felix.SE @Karpic.Jelenko\n```";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:structured-macro ac:name="code">');
    expect(html).toContain("<![CDATA[# Default Code Owners");
    expect(html).toContain("@Schneider.Felix.SE @Karpic.Jelenko");
    expect(html).toContain("</ac:plain-text-body>");
    expect(html).not.toContain('ac:name="language"');
    expect(html).not.toContain('<pre><code');
    expect(html).not.toContain('class=""');
  });

  test("converts code blocks with 'text' language to code macro (regression: round-trip)", () => {
    const md = "```text\nplain text content\n```";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:structured-macro ac:name="code">');
    expect(html).toContain('<ac:parameter ac:name="language">text</ac:parameter>');
    expect(html).toContain("<![CDATA[plain text content");
    expect(html).not.toContain('<pre><code');
  });

  test("splits CDATA terminators inside code blocks", () => {
    const md = '```xml\nconst terminator = "]]>";\n```';
    const html = markdownToStorage(md);
    expect(html).toContain('<![CDATA[const terminator = "]]]]><![CDATA[>";');
    expect(storageToMarkdown(html)).toContain('const terminator = "]]>";');
  });

  test("converts task lists to Confluence format", () => {
    const md = "- [ ] Unchecked\n- [x] Checked";
    const html = markdownToStorage(md);
    expect(html).toContain("<ac:task-list>");
    expect(html).toContain("<ac:task>");
    expect(html).toContain("<ac:task-status>incomplete</ac:task-status>");
    expect(html).toContain("<ac:task-status>complete</ac:task-status>");
    expect(html).toContain("Unchecked");
    expect(html).toContain("Checked");
  });

  test("converts date macros to time element", () => {
    const md = "Meeting on {date:2024-01-15} at 3pm";
    const html = markdownToStorage(md);
    expect(html).toContain('<time datetime="2024-01-15" />');
  });

  test("converts emoticons to ac:emoticon", () => {
    const md = "Great job :thumbs-up: and :smile:";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:emoticon ac:name="thumbs-up" />');
    expect(html).toContain('<ac:emoticon ac:name="smile" />');
  });

  test("does not convert unknown emoticons", () => {
    const md = "This :not-a-real-emoticon: stays";
    const html = markdownToStorage(md);
    expect(html).toContain(":not-a-real-emoticon:");
    expect(html).not.toContain("ac:emoticon");
  });

  test("converts emoticon aliases to Confluence names", () => {
    const md = "Good :+1: idea :bulb: check :check:";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:emoticon ac:name="thumbs-up" />');
    expect(html).toContain('<ac:emoticon ac:name="light-on" />');
    expect(html).toContain('<ac:emoticon ac:name="tick" />');
  });

  test("converts user mentions to ac:link", () => {
    const md = "Please review @[John Doe](123456:abcd-efgh)";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:link><ri:user ri:account-id="123456:abcd-efgh" />');
    expect(html).toContain("<![CDATA[John Doe]]>");
    expect(html).toContain("</ac:plain-text-link-body></ac:link>");
  });

  test("a CDATA terminator in link text does not end the CDATA section early", () => {
    const split = "<![CDATA[a]]]]><![CDATA[>b]]></ac:plain-text-link-body>";
    expect(markdownToStorage("@[a\\]\\]>b](acc-1)")).toContain(split);
    expect(markdownToStorage("See !report.pdf|a]]>b! here")).toContain(split);
  });

  test("mention round trip: userkey ids, unnamed mentions without a body", () => {
    expect(markdownToStorage("@[Server User](userkey:8a7f)")).toContain('<ac:link><ri:user ri:userkey="8a7f" /><ac:plain-text-link-body><![CDATA[Server User]]>');
    expect(markdownToStorage("@[acc-1](acc-1)")).toContain('<ac:link><ri:user ri:account-id="acc-1" /></ac:link>');
    const bracketed = storageToMarkdown('<p><ac:link><ri:user ri:account-id="acc-1" /><ac:plain-text-link-body><![CDATA[Max Muster [extern]]]></ac:plain-text-link-body></ac:link></p>');
    expect(bracketed).toContain("@[Max Muster \\[extern\\]](acc-1)");
    expect(markdownToStorage(bracketed)).toContain('<ri:user ri:account-id="acc-1" /><ac:plain-text-link-body><![CDATA[Max Muster [extern]]]>');
    const storage = '<p>x <ac:link><ri:user ri:userkey="8a7f" /></ac:link></p>';
    expect(markdownToStorage(storageToMarkdown(storage))).toContain('<ri:user ri:userkey="8a7f" />');
  });

  test("converts colored text to span with style", () => {
    const md = "This is {color:red}important{color} text";
    const html = markdownToStorage(md);
    expect(html).toContain('<span style="color: red;">important</span>');
  });

  test("converts hex color codes", () => {
    const md = "Use {color:#0066cc}brand blue{color} here";
    const html = markdownToStorage(md);
    expect(html).toContain('<span style="color: #0066cc;">brand blue</span>');
  });

  test("handles nested formatting in colored text", () => {
    const md = "This is {color:green}**bold green**{color}";
    const html = markdownToStorage(md);
    expect(html).toContain("color: green");
    expect(html).toContain("<strong>");
  });

  test("converts background color to span with style", () => {
    const md = "This is {bg:yellow}highlighted{bg} text";
    const html = markdownToStorage(md);
    expect(html).toContain('<span style="background-color: yellow;">highlighted</span>');
  });

  test("converts hex background color", () => {
    const md = "Use {bg:#FFFF00}bright yellow{bg} here";
    const html = markdownToStorage(md);
    expect(html).toContain('<span style="background-color: #FFFF00;">bright yellow</span>');
  });

  test("converts subscript to sub element", () => {
    const md = "H~2~O is water";
    const html = markdownToStorage(md);
    expect(html).toContain("<sub>2</sub>");
  });

  test("converts superscript to sup element", () => {
    const md = "E=mc^2^";
    const html = markdownToStorage(md);
    expect(html).toContain("<sup>2</sup>");
  });

  test("converts noformat blocks to noformat macro", () => {
    const md = "```noformat\nThis is preformatted text\nwith no highlighting\n```";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:structured-macro ac:name="noformat">');
    expect(html).toContain("<![CDATA[This is preformatted text");
    expect(html).toContain("</ac:plain-text-body>");
  });

  test("converts tables", () => {
    const md = "| A | B |\n|---|---|\n| 1 | 2 |";
    const html = markdownToStorage(md);
    expect(html).toContain("<table>");
    expect(html).toContain("<th>");
    expect(html).toContain("<td>");
  });
});

describe("storageToMarkdown", () => {
  test("converts basic HTML to markdown", () => {
    const html = "<h1>Hello</h1><p>World</p>";
    const md = storageToMarkdown(html);
    expect(md).toContain("# Hello");
    expect(md).toContain("World");
  });

  test("converts paragraph-wrapped Confluence table cells to valid markdown", () => {
    const storage = `<table><tbody><tr><th><p>TaskID</p></th><th><p>Task Type</p></th><th><p>Description</p></th><th><p>JIRA link</p></th></tr><tr><td><p>I0BB-2565</p></td><td><p>Story</p></td><td><p>some text</p></td><td><p>some text</p></td></tr></tbody></table>`;

    const md = storageToMarkdown(storage);

    expect(md).toBe(
      "| TaskID | Task Type | Description | JIRA link |\n" +
      "| --- | --- | --- | --- |\n" +
      "| I0BB-2565 | Story | some text | some text |\n"
    );
  });

  test("keeps table rows valid when cells contain formatting, pipes, or line breaks", () => {
    const storage = `<table><tbody><tr><th><p>Type</p></th><th><p>Description</p></th></tr><tr><td><p><strong>Story</strong></p></td><td><p>First line<br />Second | line</p></td></tr></tbody></table>`;

    const md = storageToMarkdown(storage);

    expect(md).toBe(
      "| Type | Description |\n" +
      "| --- | --- |\n" +
      "| **Story** | First line<br />Second \\| line |\n"
    );
  });

  test("a hard break is written without a trailing newline and round-trips", () => {
    const markdown = "- **Title**\\\n  Excerpt text\n";
    const storage = markdownToStorage(markdown);
    expect(storage).toContain("<strong>Title</strong><br />Excerpt text");
    expect(storageToMarkdown(storage)).toContain("Excerpt text");
    expect(markdownToStorage("a  \nb")).toContain("a<br />b");
  });

  test("round-trips markdown tables without adding cell whitespace", () => {
    const original =
      "| TaskID | Task Type | Description | JIRA link |\n" +
      "| --- | --- | --- | --- |\n" +
      "| I0BB-2565 | Story | some text | some text |";

    const roundtrip = storageToMarkdown(markdownToStorage(original));

    expect(roundtrip).toBe(original + "\n");
  });

  // Regression (spec 003 live E2E): modern Confluence Cloud editor tables carry a
  // leading <colgroup> for column widths. That made the <tbody> a non-first
  // sibling, defeating turndown-plugin-gfm's heading-row detection, so the GFM
  // `table` rule declined the node and its `keep` fallback dumped the whole
  // table back out as raw storage XML (<th ac:local-id=…><p local-id=…> …).
  test("converts modern Cloud table with leading <colgroup> to a markdown table", () => {
    const storage = `<table data-layout="default" ac:local-id="tbl1"><colgroup><col style="width: 226.0px;"/><col style="width: 226.0px;"/></colgroup><tbody><tr ac:local-id="r1"><th ac:local-id="a4168d7b"><p local-id="87bd62eb7e80"><strong>Next Steps</strong></p></th><th ac:local-id="0d54bcde"><p local-id="44784a6872b1"><strong>Status</strong></p></th></tr><tr ac:local-id="27b00013"><td ac:local-id="c1"><p><ac:emoticon ac:name="warning" ac:emoji-shortname=":warning:" ac:emoji-fallback=":warning:"/> Careful</p></td><td ac:local-id="c2"><p></p></td></tr></tbody></table>`;

    const md = storageToMarkdown(storage);

    // No raw storage XML leaked through.
    expect(md).not.toContain("ac:local-id");
    expect(md).not.toContain("local-id");
    expect(md).not.toContain("<th");
    expect(md).not.toContain("<td");
    expect(md).not.toContain("<colgroup");
    expect(md).not.toContain("<col");
    // Proper markdown table, emoticon in cell mapped to :name: convention.
    // Column widths survive as a layout comment above the table.
    expect(md).toBe(
      '<!--atlcli:table/v1 cols="226.0,226.0"-->\n\n' +
      "| **Next Steps** | **Status** |\n" +
      "| --- | --- |\n" +
      "| :warning: Careful |  |\n"
    );
  });

  test("attribute-laden tr/th/td (ac:local-id) still convert to a markdown table", () => {
    const storage = `<table><tbody><tr ac:local-id="r1"><th ac:local-id="h1"><p local-id="p1">A</p></th><th ac:local-id="h2"><p local-id="p2">B</p></th></tr><tr ac:local-id="r2"><td ac:local-id="d1"><p local-id="p3">1</p></td><td ac:local-id="d2"><p local-id="p4">2</p></td></tr></tbody></table>`;

    const md = storageToMarkdown(storage);

    expect(md).toBe(
      "| A | B |\n" +
      "| --- | --- |\n" +
      "| 1 | 2 |\n"
    );
  });

  test("unwraps <p local-id=…> cell wrappers without leaking attributes", () => {
    const storage = `<table><colgroup><col/></colgroup><tbody><tr><th><p local-id="h">Header</p></th></tr><tr><td><p local-id="b">Body</p></td></tr></tbody></table>`;

    const md = storageToMarkdown(storage);

    expect(md).toBe(
      "| Header |\n" +
      "| --- |\n" +
      "| Body |\n"
    );
  });

  test("converts data-emoticon span inside a table cell to :name: syntax", () => {
    const storage = `<table><tbody><tr><th><p>Note</p></th></tr><tr><td><p><ac:emoticon ac:name="warning" ac:emoji-shortname=":warning:"/> Heads up</p></td></tr></tbody></table>`;

    const md = storageToMarkdown(storage);

    expect(md).toContain("| :warning: Heads up |");
    expect(md).not.toContain("data-emoticon");
    expect(md).not.toContain("ac:emoticon");
  });

  test("nested modern tables (colgroup in outer and inner) both convert", () => {
    const storage = `<table><colgroup><col/></colgroup><tbody><tr><th><p>Outer</p></th></tr><tr><td><table><colgroup><col/></colgroup><tbody><tr><th><p>Inner</p></th></tr><tr><td><p>x</p></td></tr></tbody></table></td></tr></tbody></table>`;

    const md = storageToMarkdown(storage);

    expect(md).not.toContain("<colgroup");
    expect(md).not.toContain("<table");
    expect(md).toContain("| Outer |");
    expect(md).toContain("Inner");
  });

  test("converts code blocks back to fenced syntax", () => {
    const html = '<pre><code class="language-js">const x = 1;</code></pre>';
    const md = storageToMarkdown(html);
    expect(md).toContain("```");
    expect(md).toContain("js");
    expect(md).toContain("const x = 1;");
  });

  test("converts task lists back to checkbox syntax", () => {
    const html = '<input type="checkbox" checked> Done';
    const md = storageToMarkdown(html);
    expect(md).toContain("[x]");
  });

  test("converts Confluence native tasks to markdown", () => {
    const storage = `
      <ac:task-list>
        <ac:task>
          <ac:task-id>1</ac:task-id>
          <ac:task-status>incomplete</ac:task-status>
          <ac:task-body>Buy milk</ac:task-body>
        </ac:task>
        <ac:task>
          <ac:task-id>2</ac:task-id>
          <ac:task-status>complete</ac:task-status>
          <ac:task-body>Write code</ac:task-body>
        </ac:task>
      </ac:task-list>
    `;
    const md = storageToMarkdown(storage);
    expect(md).toContain("[ ]");
    expect(md).toContain("[x]");
    expect(md).toContain("Buy milk");
    expect(md).toContain("Write code");
  });

  test("converts time element to date macro", () => {
    const storage = '<p>Meeting on <time datetime="2024-01-15" /> at 3pm</p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{date:2024-01-15}");
  });

  test("converts Confluence date macro to markdown", () => {
    const storage = '<p>Deadline: <ac:structured-macro ac:name="date"><ac:parameter ac:name="">2025-12-31</ac:parameter></ac:structured-macro></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{date:2025-12-31}");
  });

  test("converts ac:emoticon to markdown", () => {
    const storage = '<p>Great <ac:emoticon ac:name="thumbs-up" /> work!</p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain(":thumbs-up:");
  });

  test("converts user mention with display name to markdown", () => {
    const storage = '<p>Please review <ac:link><ri:user ri:account-id="123456:abcd-efgh" /><ac:plain-text-link-body><![CDATA[John Doe]]></ac:plain-text-link-body></ac:link></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("@[John Doe](123456:abcd-efgh)");
  });

  test("converts user mention without display name to markdown", () => {
    const storage = '<p>CC <ac:link><ri:user ri:account-id="123456:abcd-efgh" /></ac:link></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("@[123456:abcd-efgh](123456:abcd-efgh)");
  });

  test("names an unnamed mention from mentionNames", () => {
    const storage = '<p>CC <ac:link><ri:user ri:account-id="123456:abcd-efgh" /></ac:link></p>';
    const md = storageToMarkdown(storage, { mentionNames: new Map([["123456:abcd-efgh", "Ann Example"]]) });
    expect(md).toContain("@[Ann Example](123456:abcd-efgh)");
  });

  test("converts mention shapes the old pattern dropped: userkey, attribute order, closing tag, link bodies", () => {
    const names = new Map([["userkey:8a7f", "Server User"]]);
    const cases: Array<[string, string]> = [
      ['<ac:link><ri:user ri:userkey="8a7f" /></ac:link>', "@[Server User](userkey:8a7f)"],
      ['<ac:link><ri:user ri:local-id="l1" ri:account-id="acc-1" /></ac:link>', "@[acc-1](acc-1)"],
      ['<ac:link ac:anchor="x"><ri:user ri:account-id="acc-1"></ri:user></ac:link>', "@[acc-1](acc-1)"],
      ['<ac:link><ri:user ri:account-id="acc-1" /><ac:link-body><strong>Rich &amp; Bold</strong></ac:link-body></ac:link>', "@[Rich & Bold](acc-1)"],
      ['<ac:link><ri:user ri:account-id="acc-1" /><ac:plain-text-link-body>Tom &amp; Co</ac:plain-text-link-body></ac:link>', "@[Tom & Co](acc-1)"],
    ];
    for (const [mention, expected] of cases) {
      expect(storageToMarkdown(`<p>x ${mention} y</p>`, { mentionNames: names })).toContain(expected);
    }
  });

  test("converts colored span to markdown syntax", () => {
    const storage = '<p>This is <span style="color: red;">important</span> text</p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{color:red}important{color}");
  });

  test("converts hex color from span", () => {
    const storage = '<p>Use <span style="color: #0066cc;">brand blue</span></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{color:#0066cc}brand blue{color}");
  });

  test("converts rgb color from span", () => {
    const storage = '<p>Text <span style="color: rgb(255, 0, 0);">in red</span></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{color:rgb(255, 0, 0)}in red{color}");
  });

  test("converts background color span to markdown syntax", () => {
    const storage = '<p>This is <span style="background-color: yellow;">highlighted</span> text</p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{bg:yellow}highlighted{bg}");
  });

  test("converts rgb background color from span", () => {
    const storage = '<p>Text <span style="background-color: rgb(255, 255, 0);">yellow bg</span></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{bg:rgb(255, 255, 0)}yellow bg{bg}");
  });

  test("converts sub element to subscript syntax", () => {
    const storage = "<p>H<sub>2</sub>O is water</p>";
    const md = storageToMarkdown(storage);
    expect(md).toContain("H~2~O");
  });

  test("converts sup element to superscript syntax", () => {
    const storage = "<p>E=mc<sup>2</sup></p>";
    const md = storageToMarkdown(storage);
    expect(md).toContain("E=mc^2^");
  });

  test("converts noformat macro to noformat code block", () => {
    const storage = '<ac:structured-macro ac:name="noformat"><ac:plain-text-body><![CDATA[preformatted text]]></ac:plain-text-body></ac:structured-macro>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("```noformat");
    expect(md).toContain("preformatted text");
    expect(md).toContain("```");
  });

  test("ends with single newline", () => {
    const html = "<p>Test</p>";
    const md = storageToMarkdown(html);
    expect(md.endsWith("\n")).toBe(true);
    expect(md.endsWith("\n\n")).toBe(false);
  });
});

describe("normalizeMarkdown", () => {
  test("converts CRLF to LF", () => {
    const input = "Line 1\r\nLine 2\r\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Line 1\nLine 2\n");
  });

  test("removes trailing whitespace from lines", () => {
    const input = "Line 1   \nLine 2\t\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Line 1\nLine 2\n");
  });

  test("collapses multiple blank lines", () => {
    const input = "Line 1\n\n\n\nLine 2\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Line 1\n\nLine 2\n");
  });

  test("ensures single trailing newline", () => {
    const input = "Content";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Content\n");
  });

  test("handles already normalized content", () => {
    const input = "# Title\n\nParagraph\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("# Title\n\nParagraph\n");
  });

  test("handles empty content", () => {
    const result = normalizeMarkdown("");
    expect(result).toBe("\n");
  });
});

describe("hashContent", () => {
  test("returns consistent hash for same content", () => {
    const content = "Hello, World!";
    const hash1 = hashContent(content);
    const hash2 = hashContent(content);
    expect(hash1).toBe(hash2);
  });

  test("returns different hash for different content", () => {
    const hash1 = hashContent("Hello");
    const hash2 = hashContent("World");
    expect(hash1).not.toBe(hash2);
  });

  test("returns 64-character hex string (SHA-256)", () => {
    const hash = hashContent("test");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("handles empty string", () => {
    const hash = hashContent("");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("handles unicode content", () => {
    const hash = hashContent("Hello \u{1F600} World");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("normalizeMarkdown - additional edge cases", () => {
  test("handles CRLF line endings", () => {
    const input = "Line1\r\nLine2\r\nLine3";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Line1\nLine2\nLine3\n");
  });

  test("preserves multiple consecutive spaces within lines", () => {
    const input = "Word1    Word2\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Word1    Word2\n");
  });

  test("trims leading whitespace from content (uses trim())", () => {
    const input = "    indented code\n        more indented\n";
    const result = normalizeMarkdown(input);
    // Note: trim() removes leading whitespace - this is expected behavior
    expect(result).toBe("indented code\n        more indented\n");
  });

  test("preserves internal indentation", () => {
    const input = "Line1\n    indented\n        double indented\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Line1\n    indented\n        double indented\n");
  });

  test("handles content with only whitespace", () => {
    const input = "   \n\t\n  ";
    const result = normalizeMarkdown(input);
    // Should collapse to single newline since all lines are empty after trim
    expect(result).toBe("\n");
  });

  test("handles multiple trailing newlines", () => {
    const input = "Content\n\n\n\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Content\n");
  });

  test("handles tabs as trailing whitespace", () => {
    const input = "Line1\t\t\nLine2   \t\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Line1\nLine2\n");
  });

  test("preserves single blank line between paragraphs", () => {
    const input = "Paragraph 1\n\nParagraph 2\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Paragraph 1\n\nParagraph 2\n");
  });

  test("normalizes three+ blank lines to one blank line", () => {
    const input = "Section 1\n\n\n\n\nSection 2\n";
    const result = normalizeMarkdown(input);
    expect(result).toBe("Section 1\n\nSection 2\n");
  });

  test("handles markdown with code fences", () => {
    const input = "```js\nconst x = 1;   \n```\n";
    const result = normalizeMarkdown(input);
    // Trailing whitespace inside code should still be trimmed
    expect(result).toBe("```js\nconst x = 1;\n```\n");
  });

  test("idempotent - normalizing twice gives same result", () => {
    const input = "Line1  \r\n\r\n\r\nLine2\t\n";
    const once = normalizeMarkdown(input);
    const twice = normalizeMarkdown(once);
    expect(twice).toBe(once);
  });

  test("handles very long lines", () => {
    const longLine = "x".repeat(10000);
    const input = `${longLine}   \n`;
    const result = normalizeMarkdown(input);
    expect(result).toBe(`${longLine}\n`);
  });
});

describe("hashContent - additional edge cases", () => {
  test("produces known SHA-256 for 'test'", () => {
    // SHA-256 of "test" is well-known
    const hash = hashContent("test");
    expect(hash).toBe("9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08");
  });

  test("produces known SHA-256 for empty string", () => {
    // SHA-256 of "" is well-known
    const hash = hashContent("");
    expect(hash).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  test("whitespace matters for hash", () => {
    const hash1 = hashContent("hello");
    const hash2 = hashContent("hello ");
    const hash3 = hashContent(" hello");
    expect(hash1).not.toBe(hash2);
    expect(hash1).not.toBe(hash3);
    expect(hash2).not.toBe(hash3);
  });

  test("newlines matter for hash", () => {
    const hash1 = hashContent("line1\nline2");
    const hash2 = hashContent("line1\r\nline2");
    expect(hash1).not.toBe(hash2);
  });

  test("case sensitive", () => {
    const hash1 = hashContent("Hello");
    const hash2 = hashContent("hello");
    expect(hash1).not.toBe(hash2);
  });

  test("handles large content efficiently", () => {
    const largeContent = "x".repeat(1_000_000);
    const start = Date.now();
    const hash = hashContent(largeContent);
    const duration = Date.now() - start;
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(duration).toBeLessThan(1000); // Should be fast
  });

  test("handles special characters", () => {
    const content = "Special: <>&\"'`~!@#$%^&*()[]{}|\\";
    const hash = hashContent(content);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("handles multi-byte unicode", () => {
    const content = "日本語 中文 한국어 العربية";
    const hash = hashContent(content);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("handles emoji sequences", () => {
    const content = "👨‍👩‍👧‍👦 🏳️‍🌈 👩🏽‍💻";
    const hash = hashContent(content);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("null bytes in content", () => {
    const content = "before\x00after";
    const hash = hashContent(content);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("normalizeMarkdown + hashContent integration", () => {
  test("normalized content produces consistent hash", () => {
    const variant1 = "Hello\r\nWorld   \n";
    const variant2 = "Hello\nWorld\n";

    const hash1 = hashContent(normalizeMarkdown(variant1));
    const hash2 = hashContent(normalizeMarkdown(variant2));
    expect(hash1).toBe(hash2);
  });

  test("different content produces different hash after normalization", () => {
    const content1 = "Hello World\n";
    const content2 = "Hello  World\n"; // extra space

    const hash1 = hashContent(normalizeMarkdown(content1));
    const hash2 = hashContent(normalizeMarkdown(content2));
    expect(hash1).not.toBe(hash2);
  });

  test("blank line differences are preserved", () => {
    const content1 = "A\n\nB\n";
    const content2 = "A\nB\n";

    const hash1 = hashContent(normalizeMarkdown(content1));
    const hash2 = hashContent(normalizeMarkdown(content2));
    expect(hash1).not.toBe(hash2);
  });
});

describe("round-trip conversion", () => {
  test("basic markdown survives round-trip", () => {
    const original = "# Title\n\nParagraph text.\n";
    const html = markdownToStorage(original);
    const result = storageToMarkdown(html);
    expect(normalizeMarkdown(result)).toBe(normalizeMarkdown(original));
  });

  test("status lozenge survives round-trip instead of turning into coloured text", () => {
    const original = "State: {status:green}Done{status} and {color:red}hot{color}\n";
    const result = storageToMarkdown(markdownToStorage(original));
    expect(result).toContain("{status:green}Done{status}");
    expect(result).toContain("{color:red}hot{color}");
  });

  test("code block survives round-trip", () => {
    const original = "```js\nconst x = 1;\n```\n";
    const html = markdownToStorage(original);
    const result = storageToMarkdown(html);
    expect(result).toContain("```");
    expect(result).toContain("const x = 1;");
  });

  test("code macro without language survives storage → markdown → storage (regression)", () => {
    const originalStorage =
      '<ac:structured-macro ac:name="code" ac:schema-version="1">' +
      '<ac:plain-text-body><![CDATA[# Default Code Owners\n* @Schneider.Felix.SE @Karpic.Jelenko\n]]></ac:plain-text-body>' +
      '</ac:structured-macro>';
    const md = storageToMarkdown(originalStorage);
    const roundtrip = markdownToStorage(md);
    expect(roundtrip).toContain('<ac:structured-macro ac:name="code">');
    expect(roundtrip).not.toContain('ac:name="language"');
    expect(roundtrip).toContain("# Default Code Owners");
    expect(roundtrip).toContain("@Schneider.Felix.SE @Karpic.Jelenko");
    expect(roundtrip).not.toContain('<pre><code');
    expect(roundtrip).not.toContain('class=""');
  });

  test.each(["code", "noformat"])("pulls Cloud self-closing %s macros as empty fences", (macro) => {
    const source = `<p>Before</p><ac:structured-macro ac:schema-version="1" ac:name="${macro}" ac:macro-id="test" /><p>After</p>`;
    const markdown = storageToMarkdown(source);
    expect(markdown).toContain(macro === "code" ? "```\n\n```" : "```noformat\n\n```");
    expect(markdown).toContain("Before");
    expect(markdown).toContain("After");
    expect(markdownToStorage(markdown)).toContain('<ac:plain-text-body><![CDATA[]]></ac:plain-text-body>');
    expect(storageToMarkdown(markdownToStorage(markdown))).toBe(markdown);
  });

  test.each(["code", "noformat"])("preserves empty and newline-only %s macros", (macro) => {
    for (const body of ["", "\n", "\n\n", "\n\n\n"]) {
      const parameters = macro === "code"
        ? '<ac:parameter ac:name="language">sh</ac:parameter><ac:parameter ac:name="title">Empty</ac:parameter><ac:parameter ac:name="collapse">true</ac:parameter>'
        : "";
      const source = `<ac:structured-macro ac:name="${macro}">${parameters}<ac:plain-text-body><![CDATA[${body}]]></ac:plain-text-body></ac:structured-macro>`;
      for (const wrapped of [source, `<div>${source}</div>`, `<p>Before</p>${source}<p>After</p>`]) {
        const original = storageToMarkdown(wrapped);
        expect(original).toContain(macro === "code" ? '```sh{title="Empty" collapse}' : "```noformat");
        let markdown = original;
        for (let cycle = 0; cycle < 3; cycle++) {
          const storage = markdownToStorage(markdown);
          expect(storage).toContain(`<![CDATA[${body}]]>`);
          if (macro === "code") {
            expect(storage).toContain('<ac:parameter ac:name="title">Empty</ac:parameter>');
            expect(storage).toContain('<ac:parameter ac:name="collapse">true</ac:parameter>');
          }
          markdown = storageToMarkdown(storage);
          expect(markdown).toBe(original);
        }
      }
    }
  });

  test("fence content is stored without the closing-fence newline", () => {
    expect(markdownToStorage("```sh\necho hi\n```\n")).toContain("<![CDATA[echo hi]]>");
    expect(markdownToStorage('```sh{title="x"}\necho hi\n```\n')).toContain("<![CDATA[echo hi]]>");
    expect(markdownToStorage("```noformat\nraw\n```\n")).toContain("<![CDATA[raw]]>");
  });

  test("native code body without trailing newline pulls to a tight fence", () => {
    const storage =
      '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[echo hi]]></ac:plain-text-body></ac:structured-macro>';
    expect(storageToMarkdown(storage)).toContain("```\necho hi\n```");
  });

  test.each([
    ["code", "```sh\necho hi\n```\n"],
    ["noformat", "```noformat\nraw\n```\n"],
    ["intentional trailing blank line", "```sh\necho hi\n\n```\n"],
  ])("%s block is stable across repeated round trips (regression)", (_name, original) => {
    const storage = markdownToStorage(original);
    let md = storageToMarkdown(storage);
    expect(md).toBe(original);
    for (let i = 0; i < 3; i++) {
      expect(markdownToStorage(md)).toBe(storage);
      md = storageToMarkdown(markdownToStorage(md));
      expect(md).toBe(original);
    }
  });

  test("split CDATA terminators survive storage → markdown → storage", () => {
    const original = '```xml\nconst terminator = "]]>";\n```\n';
    const storage = markdownToStorage(original);
    const md = storageToMarkdown(storage);
    const roundtrip = markdownToStorage(md);
    expect(md).toContain('const terminator = "]]>";');
    expect(roundtrip).toContain('<![CDATA[const terminator = "]]]]><![CDATA[>";');
  });

  test("list survives round-trip", () => {
    const original = "- Item 1\n- Item 2\n";
    const html = markdownToStorage(original);
    const result = storageToMarkdown(html);
    expect(result).toContain("Item 1");
    expect(result).toContain("Item 2");
  });
});

describe("jira macro", () => {
  test("converts basic jira macro to Confluence storage", () => {
    const md = "See {jira:PROJ-123} for details.";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:structured-macro ac:name="jira">');
    expect(html).toContain('<ac:parameter ac:name="key">PROJ-123</ac:parameter>');
  });

  test("converts jira macro with showSummary option", () => {
    const md = "See {jira:PROJ-456|showSummary} for details.";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:parameter ac:name="key">PROJ-456</ac:parameter>');
    expect(html).toContain('<ac:parameter ac:name="showSummary">true</ac:parameter>');
  });

  test("converts jira macro with multiple options", () => {
    const md = "See {jira:TEST-789|showSummary,count} for details.";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:parameter ac:name="key">TEST-789</ac:parameter>');
    expect(html).toContain('<ac:parameter ac:name="showSummary">true</ac:parameter>');
    expect(html).toContain('<ac:parameter ac:name="count">true</ac:parameter>');
  });

  test("converts jira macro with columns option", () => {
    const md = "See {jira:DEV-100|columns=key,summary,status} for details.";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:parameter ac:name="key">DEV-100</ac:parameter>');
    expect(html).toContain('<ac:parameter ac:name="columns">key,summary,status</ac:parameter>');
  });

  test("converts Confluence jira storage to markdown", () => {
    const storage = '<p>See <ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">PROJ-123</ac:parameter></ac:structured-macro> for details.</p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{jira:PROJ-123}");
  });

  test("converts Confluence jira storage with showSummary to markdown", () => {
    const storage = '<p>See <ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">PROJ-456</ac:parameter><ac:parameter ac:name="showSummary">true</ac:parameter></ac:structured-macro> for details.</p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{jira:PROJ-456|showSummary}");
  });

  test("converts Confluence jira storage with multiple options to markdown", () => {
    const storage = '<p><ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">TEST-789</ac:parameter><ac:parameter ac:name="showSummary">true</ac:parameter><ac:parameter ac:name="count">true</ac:parameter></ac:structured-macro></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("{jira:TEST-789|showSummary,count}");
  });

  test("jira macro survives round-trip", () => {
    const original = "See {jira:PROJ-123} for details.\n";
    const html = markdownToStorage(original);
    const result = storageToMarkdown(html);
    expect(result).toContain("{jira:PROJ-123}");
  });

  test("jira macro with options survives round-trip", () => {
    const original = "See {jira:PROJ-456|showSummary} for details.\n";
    const html = markdownToStorage(original);
    const result = storageToMarkdown(html);
    expect(result).toContain("{jira:PROJ-456|showSummary}");
  });

  test("handles multiple jira macros in same paragraph", () => {
    const md = "Related: {jira:PROJ-1} and {jira:PROJ-2}";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:parameter ac:name="key">PROJ-1</ac:parameter>');
    expect(html).toContain('<ac:parameter ac:name="key">PROJ-2</ac:parameter>');
  });

  test("case insensitive issue key matching", () => {
    // Jira keys are uppercase, but we should handle lowercase gracefully
    const md = "See {jira:proj-123} for details.";
    const html = markdownToStorage(md);
    // The regex is case insensitive, so it should match
    expect(html).toContain('<ac:structured-macro ac:name="jira">');
  });
});

describe("attachment images", () => {
  test("converts basic image attachment to Confluence storage", () => {
    const md = "See the diagram:\n\n![Architecture](./page.attachments/diagram.png)";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:image><ri:attachment ri:filename="diagram.png" ac:alt="Architecture"/></ac:image>');
  });

  test("converts image attachment with size to Confluence storage", () => {
    const md = "![Screenshot](./page.attachments/screen.png){width=800}";
    const html = markdownToStorage(md);
    expect(html).toContain('ac:width="800"');
    expect(html).toContain('ri:filename="screen.png"');
  });

  test("converts image attachment with width and height to Confluence storage", () => {
    const md = "![Logo](./page.attachments/logo.svg){width=200 height=100}";
    const html = markdownToStorage(md);
    expect(html).toContain('ac:width="200"');
    expect(html).toContain('ac:height="100"');
    expect(html).toContain('ri:filename="logo.svg"');
  });

  test("converts Confluence image attachment to markdown", () => {
    const storage = '<p>See <ac:image><ri:attachment ri:filename="diagram.png" ac:alt="Architecture"/></ac:image></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("![Architecture](./attachments/diagram.png)");
  });

  test("converts Confluence image with size to markdown", () => {
    const storage = '<ac:image ac:width="800"><ri:attachment ri:filename="screen.png"/></ac:image>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("![](./attachments/screen.png){width=800}");
  });

  test("converts Confluence image with width and height to markdown", () => {
    const storage = '<ac:image ac:width="200" ac:height="100"><ri:attachment ri:filename="logo.svg"/></ac:image>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("![](./attachments/logo.svg){width=200 height=100}");
  });

  test("handles multiple image attachments", () => {
    const md = "![A](./docs.attachments/a.png) and ![B](./docs.attachments/b.jpg)";
    const html = markdownToStorage(md);
    expect(html).toContain('ri:filename="a.png"');
    expect(html).toContain('ri:filename="b.jpg"');
  });

  test("handles various image extensions", () => {
    const extensions = ["png", "jpg", "jpeg", "gif", "svg", "webp"];
    for (const ext of extensions) {
      const md = `![Test](./page.attachments/image.${ext})`;
      const html = markdownToStorage(md);
      expect(html).toContain(`ri:filename="image.${ext}"`);
      expect(html).toContain('<ac:image>');
    }
  });

  test("does not convert attachment syntax inside inline code", () => {
    const md = "Example: `![alt](./page.attachments/example.png)` syntax";
    const html = markdownToStorage(md);
    // Should NOT convert to ac:image because it's in backticks
    expect(html).not.toContain('<ac:image>');
    expect(html).not.toContain('ri:attachment');
    // Should preserve the code content
    expect(html).toContain('<code>');
    expect(html).toContain('![alt]');
  });

  test("converts real attachments but preserves inline code examples", () => {
    const md = `
Real image: ![Photo](./page.attachments/photo.png)

Example syntax: \`![alt](./page.attachments/example.png)\`
`;
    const html = markdownToStorage(md);
    // Real attachment should be converted
    expect(html).toContain('ri:filename="photo.png"');
    expect(html).toContain('<ac:image>');
    // Example in code should NOT be converted
    expect(html).toContain('<code>');
    // Should only have one ac:image (for the real one)
    const acImageCount = (html.match(/<ac:image>/g) || []).length;
    expect(acImageCount).toBe(1);
  });
});

describe("attachment file links", () => {
  test("converts PDF attachment link to Confluence storage", () => {
    const md = "Download the [Report](./page.attachments/report.pdf)";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:link>');
    expect(html).toContain('<ri:attachment ri:filename="report.pdf"/>');
    expect(html).toContain('<ac:plain-text-link-body><![CDATA[Report]]></ac:plain-text-link-body>');
  });

  test("converts Excel attachment link to Confluence storage", () => {
    const md = "[Spreadsheet](./data.attachments/data.xlsx)";
    const html = markdownToStorage(md);
    expect(html).toContain('<ri:attachment ri:filename="data.xlsx"/>');
    expect(html).toContain('<![CDATA[Spreadsheet]]>');
  });

  test("converts Word document attachment link to Confluence storage", () => {
    const md = "[Document](./page.attachments/spec.docx)";
    const html = markdownToStorage(md);
    expect(html).toContain('<ri:attachment ri:filename="spec.docx"/>');
  });

  test("converts Confluence file attachment link to markdown", () => {
    const storage = '<p>Download the <ac:link><ri:attachment ri:filename="report.pdf"/><ac:plain-text-link-body><![CDATA[Report]]></ac:plain-text-link-body></ac:link></p>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("[Report](./attachments/report.pdf)");
  });

  test("converts Confluence attachment link without CDATA to markdown", () => {
    const storage = '<ac:link><ri:attachment ri:filename="spec.docx"/><ac:plain-text-link-body>Specification</ac:plain-text-link-body></ac:link>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("[Specification](./attachments/spec.docx)");
  });

  test("converts Confluence attachment link without link body to markdown", () => {
    const storage = '<ac:link><ri:attachment ri:filename="data.xlsx"/></ac:link>';
    const md = storageToMarkdown(storage);
    expect(md).toContain("[data.xlsx](./attachments/data.xlsx)");
  });

  test("does not convert image extensions as file links", () => {
    // Image extensions should use ac:image, not ac:link
    const md = "![Image](./page.attachments/photo.png)";
    const html = markdownToStorage(md);
    expect(html).toContain('<ac:image>');
    expect(html).not.toContain('<ac:link>');
  });

  test("handles various file extensions", () => {
    const files = [
      { ext: "pdf", name: "PDF" },
      { ext: "xlsx", name: "Excel" },
      { ext: "docx", name: "Word" },
      { ext: "pptx", name: "PowerPoint" },
      { ext: "zip", name: "Archive" },
      { ext: "txt", name: "Text" },
      { ext: "json", name: "JSON" },
      { ext: "csv", name: "CSV" },
    ];
    for (const { ext, name } of files) {
      const md = `[${name}](./page.attachments/file.${ext})`;
      const html = markdownToStorage(md);
      expect(html).toContain(`ri:filename="file.${ext}"`);
      expect(html).toContain('<ac:link>');
    }
  });
});

describe("attachment mixed content", () => {
  test("handles mixed images and file attachments in same content", () => {
    const md = `
# Documentation

![Diagram](./docs.attachments/arch.png)

Download the [Specification](./docs.attachments/spec.pdf) for details.

See also ![Screenshot](./docs.attachments/screen.jpg){width=600}
`;
    const html = markdownToStorage(md);

    // Should have 2 images and 1 file link
    expect(html).toContain('ri:filename="arch.png"');
    expect(html).toContain('ri:filename="screen.jpg"');
    expect(html).toContain('ac:width="600"');
    expect(html).toContain('ri:filename="spec.pdf"');
    expect(html).toContain('<ac:link>');
  });

  test("preserves non-attachment images", () => {
    const md = "![External](https://example.com/image.png)";
    const html = markdownToStorage(md);
    // Should NOT convert to ac:image (no .attachments/ path)
    expect(html).not.toContain('<ac:image>');
    expect(html).toContain('<img');
  });

  test("preserves non-attachment links", () => {
    const md = "[External PDF](https://example.com/doc.pdf)";
    const html = markdownToStorage(md);
    // Should NOT convert to ac:link (no .attachments/ path)
    expect(html).not.toContain('<ac:link>');
    expect(html).toContain('<a');
  });
});

describe("isImageFile", () => {
  test("returns true for common image extensions", () => {
    expect(isImageFile("photo.png")).toBe(true);
    expect(isImageFile("photo.PNG")).toBe(true);
    expect(isImageFile("photo.jpg")).toBe(true);
    expect(isImageFile("photo.jpeg")).toBe(true);
    expect(isImageFile("icon.gif")).toBe(true);
    expect(isImageFile("logo.svg")).toBe(true);
    expect(isImageFile("image.webp")).toBe(true);
    expect(isImageFile("favicon.ico")).toBe(true);
    expect(isImageFile("image.bmp")).toBe(true);
  });

  test("returns false for non-image extensions", () => {
    expect(isImageFile("doc.pdf")).toBe(false);
    expect(isImageFile("data.xlsx")).toBe(false);
    expect(isImageFile("report.docx")).toBe(false);
    expect(isImageFile("archive.zip")).toBe(false);
    expect(isImageFile("code.js")).toBe(false);
    expect(isImageFile("readme.md")).toBe(false);
  });

  test("handles edge cases", () => {
    expect(isImageFile(".png")).toBe(true); // just extension
    expect(isImageFile("no-extension")).toBe(false);
    expect(isImageFile("")).toBe(false);
  });
});

describe("replaceAttachmentPaths", () => {
  test("replaces image attachment paths", () => {
    const md = "![Diagram](./attachments/arch.png)";
    const result = replaceAttachmentPaths(md, "architecture.md");
    expect(result).toBe("![Diagram](./architecture.attachments/arch.png)");
  });

  test("replaces file attachment paths", () => {
    const md = "[Report](./attachments/report.pdf)";
    const result = replaceAttachmentPaths(md, "docs.md");
    expect(result).toBe("[Report](./docs.attachments/report.pdf)");
  });

  test("replaces multiple attachments", () => {
    const md = `
![Image](./attachments/photo.png)

[PDF](./attachments/doc.pdf)

![Another](./attachments/logo.svg)
`;
    const result = replaceAttachmentPaths(md, "page.md");
    expect(result).toContain("./page.attachments/photo.png");
    expect(result).toContain("./page.attachments/doc.pdf");
    expect(result).toContain("./page.attachments/logo.svg");
  });

  test("preserves size attributes in images", () => {
    const md = "![Photo](./attachments/screen.png){width=800}";
    const result = replaceAttachmentPaths(md, "test.md");
    expect(result).toBe("![Photo](./test.attachments/screen.png){width=800}");
  });

  test("preserves alt text", () => {
    const md = "![Architecture Overview](./attachments/diagram.png)";
    const result = replaceAttachmentPaths(md, "overview.md");
    expect(result).toBe("![Architecture Overview](./overview.attachments/diagram.png)");
  });

  test("handles page filename without .md extension", () => {
    const md = "![Image](./attachments/img.png)";
    const result = replaceAttachmentPaths(md, "page");
    expect(result).toBe("![Image](./page.attachments/img.png)");
  });
});

describe("extractAttachmentRefs", () => {
  test("extracts image attachment references", () => {
    const md = "![Diagram](./docs.attachments/arch.png)";
    const refs = extractAttachmentRefs(md);
    expect(refs).toContain("arch.png");
  });

  test("extracts file attachment references", () => {
    const md = "[Report](./docs.attachments/report.pdf)";
    const refs = extractAttachmentRefs(md);
    expect(refs).toContain("report.pdf");
  });

  test("extracts multiple attachment references", () => {
    const md = `
![Image](./page.attachments/photo.png)
[PDF](./page.attachments/doc.pdf)
![Logo](./page.attachments/logo.svg){width=100}
`;
    const refs = extractAttachmentRefs(md);
    expect(refs).toHaveLength(3);
    expect(refs).toContain("photo.png");
    expect(refs).toContain("doc.pdf");
    expect(refs).toContain("logo.svg");
  });

  test("returns unique references only", () => {
    const md = `
![Image](./page.attachments/photo.png)
![Same](./page.attachments/photo.png)
`;
    const refs = extractAttachmentRefs(md);
    expect(refs).toHaveLength(1);
    expect(refs).toContain("photo.png");
  });

  test("returns empty array for no attachments", () => {
    const md = "# Title\n\nSome text without attachments.";
    const refs = extractAttachmentRefs(md);
    expect(refs).toHaveLength(0);
  });

  test("ignores external URLs", () => {
    const md = "![External](https://example.com/image.png)";
    const refs = extractAttachmentRefs(md);
    expect(refs).toHaveLength(0);
  });

  test("ignores references inside inline code", () => {
    const md = `
Real image: ![Test](./page.attachments/real.png)

Example: \`![alt](./page.attachments/example.png)\` syntax
`;
    const refs = extractAttachmentRefs(md);
    expect(refs).toHaveLength(1);
    expect(refs).toContain("real.png");
    expect(refs).not.toContain("example.png");
  });

  test("ignores references inside code blocks", () => {
    const md = `
![Real](./page.attachments/real.png)

\`\`\`markdown
![Example](./page.attachments/example.png)
\`\`\`
`;
    const refs = extractAttachmentRefs(md);
    expect(refs).toHaveLength(1);
    expect(refs).toContain("real.png");
    expect(refs).not.toContain("example.png");
  });

  test("includes source and preview for a preserved Draw.io macro", () => {
    const md = `:::confluence drawio
<!--raw
<ac:structured-macro ac:name="drawio"><ac:parameter ac:name="diagramName">architecture.drawio</ac:parameter></ac:structured-macro>
-->
*[drawio macro]*
:::
`;

    expect(extractAttachmentRefs(md)).toEqual(["architecture.drawio", "architecture.drawio.png"]);
  });

  test("does not turn an unsafe remote Draw.io name into a local attachment path", () => {
    const md = `:::confluence drawio
<!--raw
<ac:structured-macro ac:name="drawio"><ac:parameter ac:name="diagramName">../../secret.drawio</ac:parameter></ac:structured-macro>
-->
*[drawio macro]*
:::
`;

    expect(extractAttachmentRefs(md)).toEqual([]);
  });

  test("renders a Draw.io preview and restores the original macro", () => {
    const storage = '<ac:structured-macro ac:name="drawio" ac:macro-id="m1"><ac:parameter ac:name="diagramName">architecture.drawio</ac:parameter><ac:parameter ac:name="width">1024</ac:parameter><ac:parameter ac:name="height">768.5</ac:parameter><ac:parameter ac:name="custom">keep-me</ac:parameter></ac:structured-macro>';
    const markdown = storageToMarkdown(storage);

    expect(markdown).toContain("<!--atlcli:drawio");
    expect(markdown).toContain("![architecture.drawio](./attachments/architecture.drawio.png){width=1024 height=768.5}");
    expect(extractAttachmentRefs(markdown)).toEqual(["architecture.drawio", "architecture.drawio.png"]);

    const roundTrip = markdownToStorage(markdown);
    expect(roundTrip).toContain(storage);
    expect(roundTrip).not.toContain("<ac:image>");
  });

  test("accepts the legacy unversioned managed marker", () => {
    const macro = '<ac:structured-macro ac:name="drawio"><ac:parameter ac:name="diagramName">legacy.drawio</ac:parameter></ac:structured-macro>';
    const markdown = `<!--atlcli:drawio\n${macro}\n-->\n![legacy.drawio](./attachments/legacy.drawio.png)`;
    expect(markdownToStorage(markdown)).toContain(macro);
  });

  test("updates Draw.io macro versions after an attachment upload", () => {
    const storage = '<ac:structured-macro ac:name="drawio"><ac:parameter ac:name="contentVer">1</ac:parameter><ac:parameter ac:name="revision">1</ac:parameter><ac:parameter ac:name="diagramName">architecture.drawio</ac:parameter></ac:structured-macro>';

    const updated = updateDrawioAttachmentVersions(
      storage,
      new Map([["architecture.drawio", 2]]),
    );

    expect(updated).toContain('<ac:parameter ac:name="contentVer">2</ac:parameter>');
    expect(updated).toContain('<ac:parameter ac:name="revision">2</ac:parameter>');
  });

  test("updates a Draw.io macro nested inside another macro", () => {
    const inner = '<ac:structured-macro ac:name="drawio"><ac:parameter ac:name="contentVer">1</ac:parameter><ac:parameter ac:name="revision">1</ac:parameter><ac:parameter ac:name="diagramName">architecture.drawio</ac:parameter></ac:structured-macro>';
    const storage = `<ac:structured-macro ac:name="expand"><ac:rich-text-body>${inner}</ac:rich-text-body></ac:structured-macro>`;

    const updated = updateDrawioAttachmentVersions(storage, new Map([["architecture.drawio", 7]]));
    expect(updated).toContain('<ac:parameter ac:name="contentVer">7</ac:parameter>');
    expect(updated).toContain('<ac:parameter ac:name="revision">7</ac:parameter>');
    expect(updated).toContain('<ac:structured-macro ac:name="expand">');
  });

  test("does not update matching parameters on a non-Draw.io macro", () => {
    const storage = '<ac:structured-macro ac:name="third-party"><ac:parameter ac:name="contentVer">1</ac:parameter><ac:parameter ac:name="revision">1</ac:parameter><ac:parameter ac:name="name">architecture.drawio</ac:parameter></ac:structured-macro>';

    expect(updateDrawioAttachmentVersions(storage, new Map([["architecture.drawio", 9]]))).toBe(storage);
  });

  test("leaves a Draw.io macro untouched when its diagram is not in the versions map", () => {
    const storage = '<ac:structured-macro ac:name="drawio"><ac:parameter ac:name="contentVer">1</ac:parameter><ac:parameter ac:name="revision">1</ac:parameter><ac:parameter ac:name="diagramName">other.drawio</ac:parameter></ac:structured-macro>';

    const updated = updateDrawioAttachmentVersions(
      storage,
      new Map([["architecture.drawio", 2]]),
    );

    expect(updated).toBe(storage);
  });

  test("leaves a Draw.io macro untouched when it has no contentVer/revision parameters", () => {
    const storage = '<ac:structured-macro ac:name="drawio"><ac:parameter ac:name="diagramName">architecture.drawio</ac:parameter></ac:structured-macro>';

    const updated = updateDrawioAttachmentVersions(
      storage,
      new Map([["architecture.drawio", 2]]),
    );

    expect(updated).toBe(storage);
  });

  test("does not add attachment refs for a Draw.io macro without a diagram name", () => {
    const md = `:::confluence drawio
<!--raw
<ac:structured-macro ac:name="drawio"></ac:structured-macro>
-->
*[drawio macro]*
:::
`;

    expect(extractAttachmentRefs(md)).toEqual([]);
  });

  test("roundtrips inc-drawio and drawio-sketch macro variants", () => {
    for (const macroName of ["inc-drawio", "drawio-sketch"]) {
      const storage = `<ac:structured-macro ac:name="${macroName}"><ac:parameter ac:name="diagramName">architecture.drawio</ac:parameter></ac:structured-macro>`;
      const markdown = storageToMarkdown(storage);

      expect(markdown).toContain("<!--atlcli:drawio");
      expect(extractAttachmentRefs(markdown)).toEqual(["architecture.drawio", "architecture.drawio.png"]);

      const roundTrip = markdownToStorage(markdown);
      expect(roundTrip).toContain(storage);
    }
  });
});

describe("smart links", () => {
  const baseUrl = "https://example.atlassian.net";

  describe("storageToMarkdown - smart link conversion", () => {
    test("converts inline smart link to markdown URL", () => {
      const storage = '<p>See <a href="https://example.atlassian.net/browse/PROJ-123" data-card-appearance="inline">PROJ-123</a> for details.</p>';
      const md = storageToMarkdown(storage, { baseUrl });
      expect(md).toContain("[PROJ-123](https://example.atlassian.net/browse/PROJ-123)");
      expect(md).not.toContain("<!--");
    });

    test("converts card smart link to markdown URL with annotation", () => {
      const storage = '<div data-card-appearance="card"><a href="https://example.atlassian.net/browse/PROJ-456">PROJ-456</a></div>';
      const md = storageToMarkdown(storage, { baseUrl });
      expect(md).toContain("[PROJ-456](https://example.atlassian.net/browse/PROJ-456)<!--card-->");
    });

    test("converts embed smart link to markdown URL with annotation", () => {
      const storage = '<div data-card-appearance="embed"><a href="https://example.atlassian.net/wiki/spaces/TEAM/pages/123">Page Title</a></div>';
      const md = storageToMarkdown(storage, { baseUrl });
      expect(md).toContain("[Page Title](https://example.atlassian.net/wiki/spaces/TEAM/pages/123)<!--embed-->");
    });

    test("handles smart link without data-card-appearance as inline", () => {
      const storage = '<p><a href="https://example.atlassian.net/browse/TEST-1">TEST-1</a></p>';
      const md = storageToMarkdown(storage, { baseUrl });
      // Regular links should still work even without data-card-appearance
      expect(md).toContain("[TEST-1](https://example.atlassian.net/browse/TEST-1)");
    });
  });

  describe("markdownToStorage - URL to smart link conversion", () => {
    test("converts Jira URL to inline smart link", () => {
      const md = "[PROJ-123](https://example.atlassian.net/browse/PROJ-123)";
      const html = markdownToStorage(md, { baseUrl });
      expect(html).toContain('data-card-appearance="inline"');
      expect(html).toContain('href="https://example.atlassian.net/browse/PROJ-123"');
      expect(html).toContain(">PROJ-123</a>");
    });

  test("converts Confluence URL to inline smart link", () => {
      const md = "[Page Title](https://example.atlassian.net/wiki/spaces/TEAM/pages/12345)";
      const html = markdownToStorage(md, { baseUrl });
      expect(html).toContain('data-card-appearance="inline"');
      expect(html).toContain('href="https://example.atlassian.net/wiki/spaces/TEAM/pages/12345"');
    });

    test("converts URL with card annotation to card smart link", () => {
      const md = "[PROJ-456](https://example.atlassian.net/browse/PROJ-456)<!--card-->";
      const html = markdownToStorage(md, { baseUrl });
      expect(html).toContain('data-card-appearance="card"');
      // Uses anchor tag directly - Confluence strips attributes from div elements
      expect(html).toContain("<a");
    });

    test("converts URL with embed annotation to embed smart link", () => {
      const md = "[Page](https://example.atlassian.net/wiki/spaces/TEAM/pages/123)<!--embed-->";
      const html = markdownToStorage(md, { baseUrl });
      expect(html).toContain('data-card-appearance="embed"');
      // Uses anchor tag directly - Confluence strips attributes from div elements
      expect(html).toContain("<a");
    });

    test("does not convert URLs from different hosts", () => {
      const md = "[PROJ-123](https://other.atlassian.net/browse/PROJ-123)";
      const html = markdownToStorage(md, { baseUrl });
      // Should be a regular link, not a smart link
      expect(html).not.toContain('data-card-appearance');
      expect(html).toContain('<a href="https://other.atlassian.net/browse/PROJ-123">');
    });

    test("does not convert non-Atlassian URLs", () => {
      const md = "[GitHub](https://github.com/user/repo)";
      const html = markdownToStorage(md, { baseUrl });
      expect(html).not.toContain('data-card-appearance');
      expect(html).toContain('<a href="https://github.com/user/repo">');
    });

    test("handles missing baseUrl gracefully", () => {
      const md = "[PROJ-123](https://example.atlassian.net/browse/PROJ-123)";
      const html = markdownToStorage(md);
      // Without baseUrl, should be a regular link
      expect(html).not.toContain('data-card-appearance');
      expect(html).toContain('<a href="https://example.atlassian.net/browse/PROJ-123">');
    });
  });

  test("converts Data Center Confluence URLs with custom context paths to smart links", () => {
    const md = "[Page](https://confluence.example.com/confluence/spaces/TEAM/pages/123)";
    const html = markdownToStorage(md, { baseUrl: "https://confluence.example.com/confluence" });
    expect(html).toContain('href="https://confluence.example.com/confluence/spaces/TEAM/pages/123"');
    expect(html).toContain('data-card-appearance="inline"');
  });

  test("converts legacy Data Center display URLs to smart links", () => {
    const md = "[Page](https://confluence.example.com/confluence/display/TEAM/Page+Title)";
    const html = markdownToStorage(md, { baseUrl: "https://confluence.example.com/confluence" });
    expect(html).toContain('href="https://confluence.example.com/confluence/display/TEAM/Page+Title"');
    expect(html).toContain('data-card-appearance="inline"');
  });

  describe("legacy jira macro with baseUrl", () => {
    test("outputs full URL when baseUrl is provided", () => {
      const storage = '<p><ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">PROJ-123</ac:parameter></ac:structured-macro></p>';
      const md = storageToMarkdown(storage, { baseUrl });
      expect(md).toContain("[PROJ-123](https://example.atlassian.net/browse/PROJ-123)");
      expect(md).not.toContain("{jira:");
    });

    test("falls back to {jira:} syntax without baseUrl", () => {
      const storage = '<p><ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">PROJ-123</ac:parameter></ac:structured-macro></p>';
      const md = storageToMarkdown(storage);
      expect(md).toContain("{jira:PROJ-123}");
      expect(md).not.toContain("https://");
    });

    test("preserves jira macro options with full URL", () => {
      const storage = '<p><ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">PROJ-456</ac:parameter><ac:parameter ac:name="showSummary">true</ac:parameter></ac:structured-macro></p>';
      const md = storageToMarkdown(storage, { baseUrl });
      // With baseUrl, outputs URL with options in comment
      expect(md).toContain("[PROJ-456](https://example.atlassian.net/browse/PROJ-456)");
    });
  });

  describe("round-trip smart link conversion", () => {
    test("inline smart link survives round-trip", () => {
      const original = "[PROJ-123](https://example.atlassian.net/browse/PROJ-123)";
      const storage = markdownToStorage(original, { baseUrl });
      const result = storageToMarkdown(storage, { baseUrl });
      expect(result.trim()).toBe(original);
    });

    test("card smart link survives round-trip", () => {
      const original = "[PROJ-456](https://example.atlassian.net/browse/PROJ-456)<!--card-->";
      const storage = markdownToStorage(original, { baseUrl });
      const result = storageToMarkdown(storage, { baseUrl });
      expect(result.trim()).toBe(original);
    });

    test("embed smart link survives round-trip", () => {
      const original = "[Page](https://example.atlassian.net/wiki/spaces/TEAM/pages/123)<!--embed-->";
      const storage = markdownToStorage(original, { baseUrl });
      const result = storageToMarkdown(storage, { baseUrl });
      expect(result.trim()).toBe(original);
    });
  });

  describe("deprecation warnings", () => {
    test("emits warning for legacy {jira:} syntax when enabled", () => {
      const warnings: string[] = [];
      const options = {
        baseUrl,
        emitWarnings: true,
        onWarning: (msg: string) => warnings.push(msg),
      };

      markdownToStorage("See {jira:PROJ-123} for details.", options);
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings[0]).toContain("deprecated");
    });

    test("does not emit warning when emitWarnings is false", () => {
      const warnings: string[] = [];
      const options = {
        baseUrl,
        emitWarnings: false,
        onWarning: (msg: string) => warnings.push(msg),
      };

      markdownToStorage("See {jira:PROJ-123} for details.", options);
      expect(warnings.length).toBe(0);
    });
  });

  describe("edge cases", () => {
    test("handles multiple smart links in same paragraph", () => {
      const md = "See [PROJ-1](https://example.atlassian.net/browse/PROJ-1) and [PROJ-2](https://example.atlassian.net/browse/PROJ-2)";
      const html = markdownToStorage(md, { baseUrl });
      const inlineCount = (html.match(/data-card-appearance="inline"/g) || []).length;
      expect(inlineCount).toBe(2);
    });

    test("handles mixed smart links and regular links", () => {
      const md = `
[Jira](https://example.atlassian.net/browse/PROJ-123)
[GitHub](https://github.com/user/repo)
[Wiki](https://example.atlassian.net/wiki/spaces/TEAM/pages/123)
`;
      const html = markdownToStorage(md, { baseUrl });
      // Should have 2 smart links (Jira and Wiki)
      const smartLinkCount = (html.match(/data-card-appearance/g) || []).length;
      expect(smartLinkCount).toBe(2);
      // GitHub should be a regular link
      expect(html).toContain('<a href="https://github.com/user/repo">');
    });

    test("preserves smart link text exactly", () => {
      const storage = '<a href="https://example.atlassian.net/browse/PROJ-123" data-card-appearance="inline">Custom Text Here</a>';
      const md = storageToMarkdown(storage, { baseUrl });
      expect(md).toContain("[Custom Text Here]");
    });

    test("handles URL with special characters in path", () => {
      const md = "[Page Name](https://example.atlassian.net/wiki/spaces/My%20Space/pages/123)";
      const html = markdownToStorage(md, { baseUrl });
      expect(html).toContain('href="https://example.atlassian.net/wiki/spaces/My%20Space/pages/123"');
    });
  });
});

describe("Phase 2 macros - Priority 1", () => {
  describe("toc-zone macro", () => {
    test("converts toc-zone to storage format", () => {
      const md = `:::toc-zone minLevel=2 maxLevel=4
## Heading One
Content here
## Heading Two
More content
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="toc-zone"');
      expect(html).toContain('ac:name="minLevel">2</ac:parameter>');
      expect(html).toContain('ac:name="maxLevel">4</ac:parameter>');
      expect(html).toContain("<ac:rich-text-body>");
      expect(html).toContain("<h2>Heading One</h2>");
    });

    test("converts toc-zone with location parameter", () => {
      const md = `:::toc-zone location=bottom
## Content
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="location">bottom</ac:parameter>');
    });

    test("converts storage toc-zone to markdown", () => {
      const storage = `<ac:structured-macro ac:name="toc-zone">
<ac:parameter ac:name="minLevel">2</ac:parameter>
<ac:parameter ac:name="maxLevel">3</ac:parameter>
<ac:rich-text-body><h2>Section</h2><p>Content</p></ac:rich-text-body>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::toc-zone");
      expect(md).toContain("minLevel=2");
      expect(md).toContain("maxLevel=3");
      expect(md).toContain("## Section");
    });

    test("round-trips toc-zone with parameters", () => {
      const original = `:::toc-zone minLevel=2
## Test
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::toc-zone");
      expect(roundtrip).toContain("minLevel=2");
      expect(roundtrip).toContain("## Test");
    });
  });

  // Regression #289
  describe("toc and expand parameters", () => {
    test("toc passes its parameters to storage", () => {
      const html = markdownToStorage(`:::toc minLevel=2 maxlevel=3 style="none" bogus=1\n:::`);
      expect(html).toContain('<ac:parameter ac:name="minLevel">2</ac:parameter>');
      expect(html).toContain('<ac:parameter ac:name="maxLevel">3</ac:parameter>');
      expect(html).toContain('<ac:parameter ac:name="style">none</ac:parameter>');
      expect(html).not.toContain("bogus");
    });

    test("toc without parameters stays a bare macro", () => {
      expect(markdownToStorage(`:::toc\n:::`)).toContain('<ac:structured-macro ac:name="toc"/>');
    });

    test("toc parameters round-trip markdown -> storage -> markdown", () => {
      const original = `:::toc minLevel=2 maxLevel=3 include="^Intro.*"\n:::`;
      expect(storageToMarkdown(markdownToStorage(original)).trim()).toBe(original);
    });

    test("storage toc parameters become :::toc parameters", () => {
      const storage = `<ac:structured-macro ac:name="toc" ac:schema-version="1"><ac:parameter ac:name="maxLevel">3</ac:parameter><ac:parameter ac:name="minLevel">2</ac:parameter></ac:structured-macro>`;
      // Confluence reorders stored parameters; pull emits them in a stable order.
      expect(storageToMarkdown(storage).trim()).toBe(`:::toc minLevel=2 maxLevel=3\n:::`);
    });

    test("storage toc parameter order as Confluence stores it pulls canonically", () => {
      const storage = `<ac:structured-macro ac:name="toc"><ac:parameter ac:name="minLevel">2</ac:parameter><ac:parameter ac:name="include">^(Intro|Second)$</ac:parameter><ac:parameter ac:name="style">none</ac:parameter></ac:structured-macro>`;
      expect(storageToMarkdown(storage).trim()).toBe(`:::toc minLevel=2 style=none include="^(Intro|Second)$"\n:::`);
    });

    test("expand takes only the quoted title, not trailing parameters", () => {
      const html = markdownToStorage(`:::expand "Details" expanded=true\nHidden.\n:::`);
      expect(html).toContain('<ac:parameter ac:name="title">Details</ac:parameter>');
      expect(html).not.toContain("expanded");
    });

    test("unquoted and fully quoted titles are unchanged", () => {
      expect(markdownToStorage(`:::expand Click me now\nx\n:::`)).toContain(">Click me now</ac:parameter>");
      expect(markdownToStorage(`:::info "Say "hi" twice"\nx\n:::`)).toContain(">Say &quot;hi&quot; twice</ac:parameter>");
    });

    test("expand round-trips and a title starting with a quote survives", () => {
      const original = `:::expand Details\nHidden.\n:::`;
      expect(storageToMarkdown(markdownToStorage(original)).trim()).toBe(original);
      const legacy = `<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">"Details" expanded=true</ac:parameter><ac:rich-text-body><p>x</p></ac:rich-text-body></ac:structured-macro>`;
      const pulled = storageToMarkdown(legacy);
      expect(markdownToStorage(pulled)).toContain(">&quot;Details&quot; expanded=true</ac:parameter>");
    });
  });

  describe("page-properties macro", () => {
    test("converts page-properties to storage format", () => {
      const md = `:::page-properties id="project-info"
| Key | Value |
|-----|-------|
| Status | Active |
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="details"');
      expect(html).toContain('ac:name="id">project-info</ac:parameter>');
      expect(html).toContain("<ac:rich-text-body>");
      expect(html).toContain("<table>");
    });

    test("converts page-properties with hidden flag", () => {
      const md = `:::page-properties hidden
| Key | Value |
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="hidden">true</ac:parameter>');
    });

    test("converts storage page-properties to markdown", () => {
      const storage = `<ac:structured-macro ac:name="details">
<ac:parameter ac:name="id">my-props</ac:parameter>
<ac:rich-text-body><table><tr><td>Key</td><td>Value</td></tr></table></ac:rich-text-body>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::page-properties");
      expect(md).toContain('id="my-props"');
    });

    test("round-trips page-properties with id", () => {
      const original = `:::page-properties id="test"
| A | B |
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::page-properties");
      expect(roundtrip).toContain('id="test"');
    });
  });

  describe("page-properties-report macro", () => {
    test("converts page-properties-report to storage format", () => {
      const md = `:::page-properties-report labels="project-status" spaces="DEV,OPS"
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="detailssummary"');
      expect(html).toContain('ac:name="label">project-status</ac:parameter>');
      expect(html).toContain('ac:name="spaces">DEV,OPS</ac:parameter>');
    });

    test("converts page-properties-report with all parameters", () => {
      const md = `:::page-properties-report labels="status" cql="space=DEV" headings="Status,Owner" sortBy="title" pageSize=20
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="label">status</ac:parameter>');
      expect(html).toContain('ac:name="cql">space=DEV</ac:parameter>');
      expect(html).toContain('ac:name="headings">Status,Owner</ac:parameter>');
      expect(html).toContain('ac:name="sortBy">title</ac:parameter>');
      expect(html).toContain('ac:name="pageSize">20</ac:parameter>');
    });

    test("converts storage page-properties-report to markdown", () => {
      const storage = `<ac:structured-macro ac:name="detailssummary">
<ac:parameter ac:name="label">my-label</ac:parameter>
<ac:parameter ac:name="spaces">TEAM</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::page-properties-report");
      expect(md).toContain('labels="my-label"');
      expect(md).toContain('spaces="TEAM"');
    });

    test("round-trips page-properties-report", () => {
      const original = `:::page-properties-report labels="test" spaces="DEV"
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::page-properties-report");
      expect(roundtrip).toContain('labels="test"');
      expect(roundtrip).toContain('spaces="DEV"');
    });
  });

  describe("task-report macro", () => {
    test("converts task-report to storage format", () => {
      const md = `:::task-report spaces="DEV" labels="sprint-1"
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="tasks-report-macro"');
      expect(html).toContain('ac:name="spaces">DEV</ac:parameter>');
      expect(html).toContain('ac:name="labels">sprint-1</ac:parameter>');
    });

    test("converts task-report with all parameters", () => {
      const md = `:::task-report spaces="DEV" labels="sprint" days=30 assignee="john" status=complete
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="spaces">DEV</ac:parameter>');
      expect(html).toContain('ac:name="labels">sprint</ac:parameter>');
      expect(html).toContain('ac:name="days">30</ac:parameter>');
      expect(html).toContain('ac:name="assignee">john</ac:parameter>');
      expect(html).toContain('ac:name="status">complete</ac:parameter>');
    });

    test("converts storage task-report to markdown", () => {
      const storage = `<ac:structured-macro ac:name="tasks-report-macro">
<ac:parameter ac:name="spaces">TEAM</ac:parameter>
<ac:parameter ac:name="days">14</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::task-report");
      expect(md).toContain('spaces="TEAM"');
      expect(md).toContain("days=14");
    });

    test("round-trips task-report", () => {
      const original = `:::task-report spaces="DEV" days=7
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::task-report");
      expect(roundtrip).toContain('spaces="DEV"');
      expect(roundtrip).toContain("days=7");
    });

    test("handles self-closing task-report macro", () => {
      const storage = `<ac:structured-macro ac:name="tasks-report-macro"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::task-report");
    });
  });
});

describe("Phase 2 macros - Priority 2 (Labels)", () => {
  describe("labels-list macro", () => {
    test("converts labels macro to storage format", () => {
      const md = `:::labels
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="labels-list"');
    });

    test("converts storage labels-list to markdown", () => {
      const storage = `<ac:structured-macro ac:name="labels-list"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::labels");
    });

    test("round-trips labels macro", () => {
      const original = `:::labels
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::labels");
    });
  });

  describe("popular-labels macro", () => {
    test("converts popular-labels to storage format", () => {
      const md = `:::popular-labels count=20 spaces="DEV"
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="popular-labels"');
      expect(html).toContain('ac:name="count">20</ac:parameter>');
      expect(html).toContain('ac:name="spaces">DEV</ac:parameter>');
    });

    test("converts popular-labels with style parameter", () => {
      const md = `:::popular-labels count=10 style=heatmap
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="style">heatmap</ac:parameter>');
    });

    test("converts storage popular-labels to markdown", () => {
      const storage = `<ac:structured-macro ac:name="popular-labels">
<ac:parameter ac:name="count">15</ac:parameter>
<ac:parameter ac:name="spaces">TEAM</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::popular-labels");
      expect(md).toContain("count=15");
      expect(md).toContain('spaces="TEAM"');
    });

    test("round-trips popular-labels", () => {
      const original = `:::popular-labels count=25 spaces="DEV"
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::popular-labels");
      expect(roundtrip).toContain("count=25");
      expect(roundtrip).toContain('spaces="DEV"');
    });

    test("handles self-closing popular-labels macro", () => {
      const storage = `<ac:structured-macro ac:name="popular-labels"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::popular-labels");
    });
  });

  describe("related-labels macro", () => {
    test("converts related-labels to storage format", () => {
      const md = `:::related-labels labels="api,documentation"
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="related-labels"');
      expect(html).toContain('ac:name="labels">api,documentation</ac:parameter>');
    });

    test("converts storage related-labels to markdown", () => {
      const storage = `<ac:structured-macro ac:name="related-labels">
<ac:parameter ac:name="labels">frontend,react</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::related-labels");
      expect(md).toContain('labels="frontend,react"');
    });

    test("round-trips related-labels", () => {
      const original = `:::related-labels labels="test,demo"
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::related-labels");
      expect(roundtrip).toContain('labels="test,demo"');
    });

    test("handles self-closing related-labels macro", () => {
      const storage = `<ac:structured-macro ac:name="related-labels"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::related-labels");
    });
  });

  describe("blog-posts macro", () => {
    test("converts blog-posts to storage format with all params", () => {
      const md = `:::blog-posts max=10 labels="news" content=titles
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="blog-posts"');
      expect(html).toContain('ac:name="max">10</ac:parameter>');
      expect(html).toContain('ac:name="labels">news</ac:parameter>');
      expect(html).toContain('ac:name="content">titles</ac:parameter>');
    });

    test("converts blog-posts with time and sort params", () => {
      const md = `:::blog-posts time="30d" sort=created
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="blog-posts"');
      expect(html).toContain('ac:name="time">30d</ac:parameter>');
      expect(html).toContain('ac:name="sort">created</ac:parameter>');
    });

    test("converts storage blog-posts to markdown", () => {
      const storage = `<ac:structured-macro ac:name="blog-posts">
<ac:parameter ac:name="max">5</ac:parameter>
<ac:parameter ac:name="labels">test</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::blog-posts");
      expect(md).toContain("max=5");
      expect(md).toContain('labels="test"');
    });

    test("round-trips blog-posts", () => {
      const original = `:::blog-posts max=10 labels="news"
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::blog-posts");
      expect(roundtrip).toContain("max=10");
      expect(roundtrip).toContain('labels="news"');
    });

    test("handles self-closing blog-posts macro", () => {
      const storage = `<ac:structured-macro ac:name="blog-posts"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::blog-posts");
    });

    test("converts blog-posts spaces param to ri:space elements", () => {
      const md = `:::blog-posts spaces="DEV,OPS"
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="spaces"');
      expect(html).toContain('ri:space-key="DEV"');
      expect(html).toContain('ri:space-key="OPS"');
    });

    test("converts blog-posts author param to ri:user element", () => {
      const md = `:::blog-posts author="557058:abcd-1234-efgh"
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="author"');
      expect(html).toContain('ri:account-id="557058:abcd-1234-efgh"');
    });

    test("converts storage blog-posts with ri:space elements to markdown", () => {
      const storage = `<ac:structured-macro ac:name="blog-posts">
<ac:parameter ac:name="spaces"><ri:space ri:space-key="DEV"/><ri:space ri:space-key="OPS"/></ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::blog-posts");
      expect(md).toContain('spaces="DEV,OPS"');
    });

    test("converts storage blog-posts with ri:user element to markdown", () => {
      const storage = `<ac:structured-macro ac:name="blog-posts">
<ac:parameter ac:name="author"><ri:user ri:account-id="557058:abcd-1234-efgh"/></ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::blog-posts");
      expect(md).toContain('author="557058:abcd-1234-efgh"');
    });

    test("round-trips blog-posts with spaces param", () => {
      const original = `:::blog-posts spaces="DEV,OPS"
:::`;
      const storage = markdownToStorage(original);
      expect(storage).toContain('ri:space-key="DEV"');
      expect(storage).toContain('ri:space-key="OPS"');
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::blog-posts");
      expect(roundtrip).toContain('spaces="DEV,OPS"');
    });

    test("round-trips blog-posts with author param", () => {
      const original = `:::blog-posts author="557058:test-user"
:::`;
      const storage = markdownToStorage(original);
      expect(storage).toContain('ri:account-id="557058:test-user"');
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::blog-posts");
      expect(roundtrip).toContain('author="557058:test-user"');
    });
  });

  describe("spaces-list macro", () => {
    test("converts spaces-list to storage format", () => {
      const md = `:::spaces-list spaces="DEV,OPS"
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="spaces-list"');
      expect(html).toContain('ac:name="spaces">DEV,OPS</ac:parameter>');
    });

    test("converts spaces-list with all params", () => {
      const md = `:::spaces-list spaces="TEAM" width="100%" theme=cards
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="spaces-list"');
      expect(html).toContain('ac:name="spaces">TEAM</ac:parameter>');
      expect(html).toContain('ac:name="width">100%</ac:parameter>');
      expect(html).toContain('ac:name="theme">cards</ac:parameter>');
    });

    test("converts storage spaces-list to markdown", () => {
      const storage = `<ac:structured-macro ac:name="spaces-list">
<ac:parameter ac:name="spaces">DEV,OPS</ac:parameter>
<ac:parameter ac:name="width">80%</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::spaces-list");
      expect(md).toContain('spaces="DEV,OPS"');
      expect(md).toContain('width="80%"');
    });

    test("round-trips spaces-list", () => {
      const original = `:::spaces-list spaces="TEAM"
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::spaces-list");
      expect(roundtrip).toContain('spaces="TEAM"');
    });

    test("handles self-closing spaces-list macro", () => {
      const storage = `<ac:structured-macro ac:name="spaces-list"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::spaces-list");
    });
  });

  describe("page-index macro", () => {
    test("converts page-index to storage format", () => {
      const md = `:::page-index
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="index"');
    });

    test("converts storage page-index (index macro) to markdown", () => {
      const storage = `<ac:structured-macro ac:name="index"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::page-index");
    });

    test("converts storage page-index with body to markdown", () => {
      const storage = `<ac:structured-macro ac:name="index"></ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::page-index");
    });

    test("round-trips page-index", () => {
      const original = `:::page-index
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::page-index");
    });
  });

  describe("contributors macro", () => {
    test("converts contributors to storage format with params", () => {
      const md = `:::contributors mode=list limit=10
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="contributors"');
      expect(html).toContain('ac:name="mode">list</ac:parameter>');
      expect(html).toContain('ac:name="limit">10</ac:parameter>');
    });

    test("converts contributors with all params", () => {
      const md = `:::contributors mode=list limit=5 showCount=true order=update scope=descendants
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="contributors"');
      expect(html).toContain('ac:name="mode">list</ac:parameter>');
      expect(html).toContain('ac:name="limit">5</ac:parameter>');
      expect(html).toContain('ac:name="showCount">true</ac:parameter>');
      expect(html).toContain('ac:name="order">update</ac:parameter>');
      expect(html).toContain('ac:name="scope">descendants</ac:parameter>');
    });

    test("converts storage contributors to markdown", () => {
      const storage = `<ac:structured-macro ac:name="contributors">
<ac:parameter ac:name="mode">list</ac:parameter>
<ac:parameter ac:name="limit">10</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::contributors");
      expect(md).toContain("mode=list");
      expect(md).toContain("limit=10");
    });

    test("round-trips contributors", () => {
      const original = `:::contributors mode=list limit=5
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::contributors");
      expect(roundtrip).toContain("mode=list");
      expect(roundtrip).toContain("limit=5");
    });

    test("handles self-closing contributors macro", () => {
      const storage = `<ac:structured-macro ac:name="contributors"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::contributors");
    });

    test("converts parameterless contributors macro", () => {
      const md = `:::contributors
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="contributors"');
    });
  });

  describe("change-history macro", () => {
    test("converts change-history to storage format", () => {
      const md = `:::change-history
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="change-history"');
    });

    test("converts change-history with limit param", () => {
      const md = `:::change-history limit=20
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="change-history"');
      expect(html).toContain('ac:name="limit">20</ac:parameter>');
    });

    test("converts storage change-history to markdown", () => {
      const storage = `<ac:structured-macro ac:name="change-history">
<ac:parameter ac:name="limit">15</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::change-history");
      expect(md).toContain("limit=15");
    });

    test("round-trips change-history", () => {
      const original = `:::change-history limit=10
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::change-history");
      expect(roundtrip).toContain("limit=10");
    });

    test("handles self-closing change-history macro", () => {
      const storage = `<ac:structured-macro ac:name="change-history"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::change-history");
    });
  });

  describe("loremipsum macro", () => {
    test("converts loremipsum to storage format", () => {
      const md = `:::loremipsum
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="loremipsum"');
    });

    test("converts loremipsum with paragraphs param", () => {
      const md = `:::loremipsum paragraphs=5
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('ac:name="loremipsum"');
      expect(html).toContain('ac:name="paragraphs">5</ac:parameter>');
    });

    test("converts storage loremipsum to markdown", () => {
      const storage = `<ac:structured-macro ac:name="loremipsum">
<ac:parameter ac:name="paragraphs">3</ac:parameter>
</ac:structured-macro>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::loremipsum");
      expect(md).toContain("paragraphs=3");
    });

    test("round-trips loremipsum", () => {
      const original = `:::loremipsum paragraphs=4
:::`;
      const storage = markdownToStorage(original);
      const roundtrip = storageToMarkdown(storage);
      expect(roundtrip).toContain(":::loremipsum");
      expect(roundtrip).toContain("paragraphs=4");
    });

    test("handles self-closing loremipsum macro", () => {
      const storage = `<ac:structured-macro ac:name="loremipsum"/>`;
      const md = storageToMarkdown(storage);
      expect(md).toContain(":::loremipsum");
    });
  });

  describe("macro title quote stripping", () => {
    test("strips double quotes from panel macro titles", () => {
      const md = `:::info "Quoted Title"
Content here
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('<ac:parameter ac:name="title">Quoted Title</ac:parameter>');
      expect(html).not.toContain('"Quoted Title"');
    });

    test("strips single quotes from panel macro titles", () => {
      const md = `:::warning 'Single Quoted'
Content here
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('<ac:parameter ac:name="title">Single Quoted</ac:parameter>');
      expect(html).not.toContain("'Single Quoted'");
    });

    test("strips double quotes from expand macro titles", () => {
      const md = `:::expand "Expand Title"
Hidden content
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('<ac:parameter ac:name="title">Expand Title</ac:parameter>');
      expect(html).not.toContain('"Expand Title"');
    });

    test("preserves unquoted titles", () => {
      const md = `:::tip Unquoted Title
Content
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('<ac:parameter ac:name="title">Unquoted Title</ac:parameter>');
    });

    test("handles panel without title", () => {
      const md = `:::note
Just content
:::`;
      const html = markdownToStorage(md);
      expect(html).toContain('<ac:structured-macro ac:name="note">');
      expect(html).not.toContain('<ac:parameter ac:name="title">');
    });
  });
});
