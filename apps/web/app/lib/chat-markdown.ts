/**
 * Minimal, safe "markdown-ish" parser for Playground replies. Produces a
 * small AST that the component renders as React text nodes — never HTML
 * strings, never links or images — so model output cannot inject markup,
 * navigate, or fetch remote resources. Unclosed code fences (mid-stream)
 * render as code until the fence closes.
 */
export type InlineNode =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; text: string };

export type ChatBlock =
  | { kind: "code"; lang: string | null; text: string }
  | { kind: "heading"; inline: InlineNode[] }
  | { kind: "list"; ordered: boolean; items: InlineNode[][] }
  | { kind: "paragraph"; lines: InlineNode[][] };

const FENCE = /^\s*```\s*([\w+#.-]*)\s*$/;
const HEADING = /^#{1,6}\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d{1,4}[.)]\s+(.*)$/;
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)/g;

export function parseInline(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push({ kind: "text", text: text.slice(last, index) });
    const token = match[0];
    if (token.startsWith("`")) nodes.push({ kind: "code", text: token.slice(1, -1) });
    else nodes.push({ kind: "strong", text: token.slice(2, -2) });
    last = index + token.length;
  }
  if (last < text.length) nodes.push({ kind: "text", text: text.slice(last) });
  return nodes;
}

export function parseChatMarkdown(source: string): ChatBlock[] {
  const blocks: ChatBlock[] = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: InlineNode[][] | null = null;
  let list: { ordered: boolean; items: InlineNode[][] } | null = null;

  const closeOpen = (): void => {
    if (paragraph !== null) blocks.push({ kind: "paragraph", lines: paragraph });
    if (list !== null) blocks.push({ kind: "list", ordered: list.ordered, items: list.items });
    paragraph = null;
    list = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    if (fence !== null) {
      closeOpen();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      blocks.push({ kind: "code", lang: fence[1].length > 0 ? fence[1] : null, text: body.join("\n") });
      continue;
    }
    if (line.trim().length === 0) {
      closeOpen();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      closeOpen();
      blocks.push({ kind: "heading", inline: parseInline(heading[1]) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet === null ? ORDERED.exec(line) : null;
    const item = bullet ?? ordered;
    if (item !== null) {
      const isOrdered = ordered !== null;
      if (list === null || list.ordered !== isOrdered) {
        closeOpen();
        list = { ordered: isOrdered, items: [] };
      }
      list.items.push(parseInline(item[1]));
      continue;
    }
    if (list !== null) closeOpen();
    paragraph ??= [];
    paragraph.push(parseInline(line));
  }
  closeOpen();
  return blocks;
}
