import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Machine } from "../machine/compile.ts";
import type { DocBundle } from "./docs.ts";

const STYLES = new URL("./templates/styles.css", import.meta.url);

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-|-$/g, "");
}

function inline(text: string): string {
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  return out;
}

/**
 * Minimal Markdown subset used by generated docs: headings, fenced code (with mermaid
 * passthrough), tables, lists, blockquotes and paragraphs. No external markdown library.
 */
export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const html: string[] = [];
  let i = 0;
  let sectionOpen = false;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const lang = line.slice(3).trim();
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++]);
      i++; // closing fence
      if (lang === "mermaid") html.push(`<pre class="mermaid">${escapeHtml(body.join("\n"))}</pre>`);
      else html.push(`<pre class="code${lang ? ` lang-${lang}` : ""}"><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    const head = /^(#{1,4})\s+(.*)$/.exec(line);
    if (head) {
      const level = head[1].length;
      const id = slug(head[2]);
      if (level === 2 && sectionOpen) html.push("</section>");
      if (level === 2) {
        html.push(`<section class="card" id="${id}">`);
        sectionOpen = true;
      }
      html.push(`<h${level}>${inline(head[2])}</h${level}>`);
      i++;
      continue;
    }
    if (/^\|/.test(line) && /^\|[\s:|-]+\|?\s*$/.test(lines[i + 1] || "")) {
      const rows: string[][] = [];
      const readRow = (row: string): string[] =>
        row
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((cell) => cell.trim());
      const header = readRow(line);
      i += 2;
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(readRow(lines[i++]));
      html.push(`<table><thead><tr>${header.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows
        .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
        .join("")}</tbody></table>`);
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^[-*]\s+/, ""));
      html.push(`<ul>${items.map((it) => `<li>${inline(it)}</li>`).join("")}</ul>`);
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) items.push(lines[i++].replace(/^\d+\.\s+/, ""));
      html.push(`<ol>${items.map((it) => `<li>${inline(it)}</li>`).join("")}</ol>`);
      continue;
    }
    if (/^>\s?/.test(line)) {
      const parts: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) parts.push(lines[i++].replace(/^>\s?/, ""));
      html.push(`<blockquote>${inline(parts.join(" "))}</blockquote>`);
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|[-*]\s|\d+\.\s|\||>)/.test(lines[i])) para.push(lines[i++]);
    html.push(`<p>${inline(para.join(" "))}</p>`);
  }
  if (sectionOpen) html.push("</section>");
  return html.join("\n");
}

const SITE_CSS = `
.layout { display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 20px; padding: 20px; align-items: start; }
@media (max-width: 880px) { .layout { grid-template-columns: 1fr; } }
nav.toc { position: sticky; top: 16px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px; }
nav.toc a { display: block; color: var(--ink); text-decoration: none; padding: 4px 6px; border-radius: 6px; font-size: 13px; }
nav.toc a:hover { background: var(--accent-soft); color: var(--accent); }
article section.card { scroll-margin-top: 12px; }
article h3 { font-size: 13px; margin: 14px 0 6px; }
article p { margin: 8px 0; }
article ul, article ol { margin: 8px 0; padding-left: 20px; }
article code { background: #f0f3f3; padding: 1px 4px; border-radius: 4px; font-size: 12.5px; }
article pre.code { background: #f4f6f6; border: 1px solid var(--line); border-radius: 6px; padding: 10px; overflow: auto; font-size: 12.5px; }
article pre.mermaid { background: #fbfcfc; border: 1px solid var(--line); border-radius: 6px; padding: 10px; overflow: auto; white-space: normal; }
article table { border-collapse: collapse; margin: 10px 0; width: 100%; font-size: 13px; }
article th, article td { border: 1px solid var(--line); padding: 5px 8px; text-align: left; vertical-align: top; }
article th { background: #f4f6f6; }
article blockquote { margin: 10px 0; padding: 8px 12px; border-left: 3px solid var(--accent); background: var(--accent-soft); color: var(--ink); }
`;

/** Write a self-contained single page HTML spec viewer into outDir. */
export function writeSite(machine: Machine, docs: DocBundle, outDir: string): string[] {
  const written: string[] = [];
  mkdirSync(outDir, { recursive: true });
  copyFileSync(STYLES, join(outDir, "styles.css"));
  written.push("styles.css");

  const toc = docs.order.map((name) => `<a href="#${slug(name)}">${escapeHtml(name.replace(/^\d+-/, ""))}</a>`).join("\n");
  const body = docs.order.map((name) => `<article data-doc="${escapeHtml(name)}">\n${renderMarkdown(docs.files[name])}\n</article>`).join("\n");
  const title = `${machine.meta.app} MIRA 说明文档`;
  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="./styles.css" />
    <style>${SITE_CSS}</style>
  </head>
  <body>
    <div id="app">
      <header class="topbar">
        <div class="brand">${escapeHtml(machine.meta.app)}<small>MIRA ${escapeHtml(machine.meta.spec)} docs</small></div>
        <nav class="screens"><div class="seg"><button onclick="location.href='./web/index.html'">演示 Demo</button></div></nav>
      </header>
      <div class="layout">
        <nav class="toc">
${toc}
        </nav>
        <div>
${body}
        </div>
      </div>
    </div>
    <script type="module">
      try {
        const mermaid = (await import("https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs")).default;
        // this module runs after DOMContentLoaded, so startOnLoad has already fired; render explicitly
        mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "neutral" });
        await mermaid.run({ querySelector: "pre.mermaid" });
      } catch (err) {
        // Diagrams need the network; their source stays readable offline.
        document.documentElement.dataset.mermaid = "unavailable";
      }
    </script>
  </body>
</html>
`;
  writeFileSync(join(outDir, "index.html"), html, "utf8");
  written.push("index.html");
  return written.sort();
}
