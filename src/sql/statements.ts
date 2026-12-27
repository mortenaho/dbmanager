import type { EngineKind } from "../types";

type Span = { start: number; end: number; ambiguous: boolean };

// Keep UTF-16 offsets aligned with Monaco, including CRLF and non-BMP text.
export function scanSql(sql: string, engine: EngineKind, cursor = -1) {
  const mask = sql.split("");
  let literal = false, incomplete = false;
  for (let i = 0; i < sql.length;) {
    const start = i;
    const ch = sql[i];
    let closed = false;
    const line = sql.startsWith("--", i) || (engine === "mysql" && ch === "#");
    const comment = line || sql.startsWith("/*", i);
    if (line) {
      while (i < sql.length && sql[i] !== "\n") i++;
      closed = true;
    } else if (comment) {
      i += 2;
      let depth = 1;
      while (i < sql.length && depth) {
        if (sql.startsWith("*/", i)) { depth--; i += 2; }
        else if (engine !== "mysql" && sql.startsWith("/*", i)) { depth++; i += 2; }
        else i++;
      }
      closed = depth === 0;
    } else if ("'\"`".includes(ch) || (ch === "[" && engine === "mssql")) {
      const end = ch === "[" ? "]" : ch;
      const escapes = engine === "mysql" || (engine === "postgres" && /[Ee]/.test(sql[i - 1] || ""));
      i++;
      while (i < sql.length) {
        if (escapes && sql[i] === "\\") { i = Math.min(i + 2, sql.length); continue; }
        if (sql[i++] !== end) continue;
        if (sql[i] === end) i++;
        else { closed = true; break; }
      }
    } else if (engine === "postgres" && ch === "$") {
      const tag = sql.slice(i).match(/^\$(?:[a-z_]\w*)?\$/i)?.[0];
      if (!tag) { i++; continue; }
      const end = sql.indexOf(tag, i + tag.length);
      closed = end >= 0;
      i = closed ? end + tag.length : sql.length;
    } else { i++; continue; }
    if (cursor > start && (cursor < i || (cursor === i && (line || !closed)))) literal = true;
    if (!closed) incomplete = true;
    for (let j = start; j < i; j++) if (!/[\r\n]/.test(mask[j])) mask[j] = comment ? " " : "_";
  }
  const code = mask.join("");
  const spans: Span[] = [];
  let start = 0;
  function push(end: number, ambiguous = false) {
    const body = code.slice(start, end);
    if (body.replace(/;/g, "").trim()) spans.push({ start, end, ambiguous });
    start = end;
  }
  const separators = engine === "mssql" ? /^[ \t]*go[ \t]*\r?$/gim : /(?!) /g;
  for (const match of [...code.matchAll(separators), { index: sql.length, 0: "" }]) {
    const end = match.index!;
    const batch = code.slice(start, end);
    if (/\b(?:create|alter)\s+(?:(?:or\s+(?:alter|replace))\s+)?(?:proc(?:edure)?|function|trigger|package)\b|\b(?:delimiter|begin\s+(?!transaction|tran\b|work\b)\w+)/i.test(batch)) {
      push(end, true);
    } else {
      for (let j = start; j < end; j++) if (code[j] === ";") push(j + 1);
      push(end);
    }
    start = end + match[0].length;
  }
  return { code, spans, literal, incomplete };
}

export function executionRange(sql: string, engine: EngineKind, cursor: number, current: boolean) {
  const { spans, incomplete } = scanSql(sql, engine);
  const span = spans.find(s => s.end === cursor && sql[cursor - 1] === ";") ??
    spans.find(s => s.start <= cursor && cursor < s.end) ??
    spans.find(s => s.start >= cursor) ?? spans[spans.length - 1];
  if (!span) return null;
  const start = current ? span.start : 0;
  const end = current ? span.end : sql.length;
  const line = (at: number) => sql.slice(0, at).split("\n").length;
  const text = sql.slice(start, end).trim();
  const first = start + sql.slice(start, end).indexOf(text);
  return { sql: text, count: current ? 1 : spans.length, first: line(first), last: line(first + text.length),
    preview: current && (span.ambiguous || incomplete), batch: current ? span.ambiguous : spans.some(s => s.ambiguous) };
}
