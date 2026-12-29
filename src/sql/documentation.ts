import type { DbObject, EngineKind } from "../types";

export type DocSection = { title: string; headings: string[]; rows: (string | null)[][] | null };
export type DocItem = { object: DbObject; sections: DocSection[] };

export function signatureSql(engine: EngineKind, database: string, object: DbObject) {
  const quote = (s: string) => (engine === "mssql" ? "N" : "") + "'" + s.replace(/'/g, "''") + "'";
  const schema = quote(engine === "mysql" ? database : object.schema);
  const name = quote(object.name);
  if (engine === "postgres") return `SELECT p.oid::text, pg_catalog.pg_get_function_identity_arguments(p.oid),
    pg_catalog.pg_get_function_result(p.oid) FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=${schema} AND p.proname=${name} AND p.prokind='${object.kind === "procedure" ? "p" : "f"}' ORDER BY p.oid`;
  return `SELECT r.SPECIFIC_NAME, p.PARAMETER_MODE, p.PARAMETER_NAME,
    ${engine === "mysql" ? "p.DTD_IDENTIFIER" : "p.DATA_TYPE"}, r.DATA_TYPE
    FROM INFORMATION_SCHEMA.ROUTINES r LEFT JOIN INFORMATION_SCHEMA.PARAMETERS p
    ON p.SPECIFIC_SCHEMA=r.SPECIFIC_SCHEMA AND p.SPECIFIC_NAME=r.SPECIFIC_NAME
    WHERE r.ROUTINE_SCHEMA=${schema} AND r.ROUTINE_NAME=${name}
    AND r.ROUTINE_TYPE='${object.kind === "procedure" ? "PROCEDURE" : "FUNCTION"}'
    ORDER BY r.SPECIFIC_NAME, p.ORDINAL_POSITION`;
}

function html(value: string | null) {
  return (value || "—").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderDocumentation(engine: string, database: string, items: DocItem[], generated: string) {
  const title = (o: DbObject) => html([o.schema, o.name].filter(Boolean).join(".")) + " · " + html(o.kind);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(database)} · Database documentation</title>
<style>
body{font:15px/1.5 system-ui;color:#24374c;margin:auto;padding:3vw;max-width:1080px;overflow-wrap:anywhere}
h1,h2{letter-spacing:-.03em}h2{border-top:2px solid #168398;padding-top:1em}
h3{font-size:1em}a{color:#006e85}nav{background:#edf6f8;padding:1em}nav a{display:block}
table{width:100%;border-collapse:collapse;font-size:.93em}td,th{padding:.45em;text-align:left;border-bottom:1px solid #cedce4;white-space:pre-wrap}th{background:#e8eff5}
small{color:#536a7f}section{overflow:auto}h2,h3{break-after:avoid}tr{break-inside:avoid}
</style></head><body><header id="contents"><h1>${html(database)}</h1>
<p>${html(engine)} · ${items.length} selected objects · ${html(generated)}</p>
<small>Visible metadata only. — = not supplied. No table data or routine bodies included.</small></header>
<nav>${items.map(({ object },i) => `<a href="#object-${i}">${title(object)}</a>`).join("")}</nav>
${items.map(({ object, sections },i) => `<article id="object-${i}"><h2>${title(object)}</h2>
${sections.map(({ title, headings, rows }) => `<section><h3>${html(title)}</h3>
${!rows ? "<p>Unavailable — check permissions or refresh metadata.</p>" : !rows.length ? "<p>No visible entries.</p>" :
  `<table><thead><tr>${headings.map(h => "<th>" + html(h) + "</th>").join("")}</tr></thead><tbody>${rows.map(row =>
    "<tr>" + row.map(v => '<td dir="auto">' + html(v) + "</td>").join("") + "</tr>").join("")}</tbody></table>`}
</section>`).join("")}<p><a href="#contents">Back to contents</a></p></article>`).join("")}
</body></html>`;
}
