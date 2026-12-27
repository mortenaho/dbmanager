import { scanSql } from "./statements";
import { quoteIdent, type EngineKind } from "../types";

export type SqlCatalog = {
  connectionId?: string;
  engine: EngineKind;
  database: string;
  databases: string[];
  tables: Array<{ schema: string; name: string; kind: string }>;
  columns: Array<{ schema: string; table: string; name: string; dataType: string; nullable?: boolean | null }>;
  foreignKeys?: (string | null)[][];
  parameters?: (string | null)[][];
  routines: Array<{ schema: string; name: string; kind: string }>;
  catalogs?: Record<string, SqlCatalog>;
};

export type SqlSnippet = {
  label: string;
  detail: string;
  documentation: string;
  insertText: string;
};

export type SqlSuggestion = {
  label: string;
  kind: "snippet" | "function" | "database" | "schema" | "table" | "view" | "column" | "routine" | "keyword";
  insertText: string;
  filterText: string;
  detail: string;
  documentation?: string;
  snippet?: boolean;
  sort: string;
};

export const SQL_SNIPPETS: SqlSnippet[] = [
  {
    label: "sel",
    detail: "SELECT",
    documentation: "Select rows from a table",
    insertText: "SELECT ${2:*}\nFROM ${1:table}\nWHERE ${3:condition};",
  },
  {
    label: "select",
    detail: "SELECT",
    documentation: "Select rows from a table",
    insertText: "SELECT ${2:*}\nFROM ${1:table}\nWHERE ${3:condition};",
  },
  {
    label: "ins",
    detail: "INSERT",
    documentation: "Insert one row",
    insertText: "INSERT INTO ${1:table} (${2:column})\nVALUES (${3:value});",
  },
  {
    label: "upd",
    detail: "UPDATE",
    documentation: "Update rows",
    insertText: "UPDATE ${1:table}\nSET ${2:column} = ${3:value}\nWHERE ${4:condition};",
  },
  {
    label: "del",
    detail: "DELETE",
    documentation: "Delete rows",
    insertText: "DELETE FROM ${1:table}\nWHERE ${2:condition};",
  },
  {
    label: "join",
    detail: "INNER JOIN",
    documentation: "Join another table",
    insertText: "INNER JOIN ${1:other} ON ${1:other}.${2:column} = ${3:table}.${2:column}",
  },
  {
    label: "leftjoin",
    detail: "LEFT JOIN",
    documentation: "Left join another table",
    insertText: "LEFT JOIN ${1:other} ON ${1:other}.${2:column} = ${3:table}.${2:column}",
  },
  {
    label: "cte",
    detail: "WITH",
    documentation: "Common table expression",
    insertText: "WITH ${2:cte} AS (\n    SELECT ${3:*}\n    FROM ${1:table}\n)\nSELECT ${3:*}\nFROM ${2:cte};",
  },
  {
    label: "groupby",
    detail: "GROUP BY",
    documentation: "Group and aggregate",
    insertText: "SELECT ${2:column}, COUNT(*) AS row_count\nFROM ${1:table}\nGROUP BY ${2:column}\nORDER BY row_count DESC;",
  },
  {
    label: "createproc",
    detail: "CREATE PROCEDURE",
    documentation: "Stored procedure stub",
    insertText: "CREATE PROCEDURE ${2:procedure_name}\nAS\nBEGIN\n    SELECT ${3:*}\n    FROM ${1:table};\nEND;",
  },
  {
    label: "createfn",
    detail: "CREATE FUNCTION",
    documentation: "Function stub",
    insertText: "CREATE FUNCTION ${1:function_name}()\nRETURNS ${2:int}\nAS\nBEGIN\n    RETURN ${3:0};\nEND;",
  },
];

export function sqlSnippets(engine: EngineKind, snippets = SQL_SNIPPETS): SqlSnippet[] {
  const shared = snippets.filter((item) => !["createproc", "createfn"].includes(item.label));
  const extras: SqlSnippet[] = [
    { label: "exists", detail: "SELECT WHERE EXISTS", documentation: "Filter using a correlated subquery", insertText: "SELECT ${2:t}.*\nFROM ${1:table} AS ${2:t}\nWHERE EXISTS (\n    SELECT 1 FROM ${3:other_table} AS o\n    WHERE o.${4:column} = ${2:t}.${4:column}\n);" },
    { label: "case", detail: "CASE WHEN", documentation: "Conditional expression", insertText: "CASE WHEN ${1:condition} THEN ${2:value} ELSE ${3:other_value} END AS ${4:alias}" },
    { label: "rownumber", detail: "ROW_NUMBER OVER", documentation: "Number rows within a partition", insertText: "ROW_NUMBER() OVER (PARTITION BY ${1:column} ORDER BY ${2:column} DESC) AS ${3:row_num}" },
    { label: "createtable", detail: "CREATE TABLE", documentation: "Create a table with a primary key", insertText: "CREATE TABLE ${1:table_name} (\n    ${2:id} INT PRIMARY KEY,\n    ${3:name} VARCHAR(255) NOT NULL\n);" },
    { label: "page", detail: "SELECT paginated rows", documentation: "Pagination with deterministic ordering", insertText: engine === "mssql" ? "SELECT ${2:*}\nFROM ${1:table}\nORDER BY ${3:column}\nOFFSET ${4:0} ROWS FETCH NEXT ${5:100} ROWS ONLY;" : "SELECT ${2:*}\nFROM ${1:table}\nORDER BY ${3:column}\nLIMIT ${4:100} OFFSET ${5:0};" },
  ];
  if (engine === "mssql") extras.push(...snippets.filter((item) => ["createproc", "createfn"].includes(item.label)));
  return [...shared, ...extras];
}

const SHARED_FUNCTIONS = ["COUNT", "SUM", "AVG", "MIN", "MAX", "COALESCE", "NULLIF", "CAST", "UPPER", "LOWER", "TRIM", "ROUND", "ABS", "CONCAT", "REPLACE", "ROW_NUMBER", "RANK", "DENSE_RANK", "LAG", "LEAD"];

const ENGINE_FUNCTIONS: Record<EngineKind, string[]> = {
  mssql: ["GETDATE", "ISNULL", "LEN", "SUBSTRING", "DATEADD", "DATEDIFF", "STRING_AGG", "CONVERT", "LEFT", "RIGHT"],
  postgres: ["NOW", "LENGTH", "SUBSTRING", "STRING_AGG", "DATE_TRUNC", "TO_CHAR", "LEFT", "RIGHT", "GREATEST", "LEAST"],
  mysql: ["NOW", "IFNULL", "LENGTH", "SUBSTRING", "GROUP_CONCAT", "DATE_ADD", "DATE_SUB", "LEFT", "RIGHT"],
};

const KEYWORDS = new Set(
  `SELECT FROM WHERE JOIN INNER LEFT RIGHT FULL CROSS OUTER ON AND OR NOT
INSERT INTO VALUES UPDATE SET DELETE USE DATABASE TABLE CREATE ALTER DROP
TRUNCATE PROCEDURE FUNCTION EXEC EXECUTE CALL AS ORDER GROUP BY HAVING
LIMIT OFFSET UNION ALL DISTINCT TOP BEGIN END WITH GO RETURNING WHEN THEN
ELSE CASE IS NULL IN EXISTS BETWEEN LIKE ASC DESC OVER PARTITION APPLY PIVOT`
    .split(/\s+/)
    .filter(Boolean),
);

const TABLE_KEYWORDS = new Set(["FROM", "JOIN", "INTO", "UPDATE", "TABLE"]);
const COLUMN_KEYWORDS = new Set(["SELECT", "WHERE", "SET", "ON", "HAVING", "RETURNING", "BY", "AND", "OR", "WHEN", "THEN", "ELSE", "VALUES"]);
const DATABASE_KEYWORDS = new Set(["USE", "DATABASE"]);
const ROUTINE_KEYWORDS = new Set(["EXEC", "EXECUTE", "CALL"]);

/** Defaults inserted by snippets. They are not typed filters unless a real object has that exact name. */
const SNIPPET_PLACEHOLDERS = new Set([
  "table",
  "column",
  "condition",
  "other",
  "other_table",
  "other_value",
  "procedure_name",
  "function_name",
  "table_name",
  "row_num",
  "cte",
]);

/** Predicates offered after a column/expression in WHERE / ON / HAVING / SET. */
const CONDITION_OPS: Array<{
  label: string;
  detail: string;
  documentation: string;
  insertText: string;
  filterText: string;
  when: "compare" | "logic" | "any";
}> = [
  { label: "LIKE", detail: "LIKE", documentation: "Pattern match", insertText: "LIKE '${1:%}'", filterText: "like", when: "compare" },
  { label: "NOT LIKE", detail: "NOT LIKE", documentation: "Negated pattern match", insertText: "NOT LIKE '${1:%}'", filterText: "not like", when: "compare" },
  { label: "IS NULL", detail: "IS NULL", documentation: "Null check", insertText: "IS NULL", filterText: "is null", when: "compare" },
  { label: "IS NOT NULL", detail: "IS NOT NULL", documentation: "Not-null check", insertText: "IS NOT NULL", filterText: "is not null", when: "compare" },
  { label: "IN", detail: "IN", documentation: "Match any value in a list", insertText: "IN (${1})", filterText: "in", when: "compare" },
  { label: "NOT IN", detail: "NOT IN", documentation: "Exclude values in a list", insertText: "NOT IN (${1})", filterText: "not in", when: "compare" },
  { label: "BETWEEN", detail: "BETWEEN", documentation: "Inclusive range", insertText: "BETWEEN ${1} AND ${2}", filterText: "between", when: "compare" },
  { label: "EXISTS", detail: "EXISTS", documentation: "Subquery existence check", insertText: "EXISTS (${1})", filterText: "exists", when: "any" },
  { label: "=", detail: "=", documentation: "Equals", insertText: "= ${1}", filterText: "eq equals", when: "compare" },
  { label: "<>", detail: "<>", documentation: "Not equal", insertText: "<> ${1}", filterText: "ne not equal <>", when: "compare" },
  { label: "!=", detail: "!=", documentation: "Not equal", insertText: "!= ${1}", filterText: "ne not equal !=", when: "compare" },
  { label: "<", detail: "<", documentation: "Less than", insertText: "< ${1}", filterText: "lt less", when: "compare" },
  { label: ">", detail: ">", documentation: "Greater than", insertText: "> ${1}", filterText: "gt greater", when: "compare" },
  { label: "<=", detail: "<=", documentation: "Less or equal", insertText: "<= ${1}", filterText: "le less equal", when: "compare" },
  { label: ">=", detail: ">=", documentation: "Greater or equal", insertText: ">= ${1}", filterText: "ge greater equal", when: "compare" },
  { label: "AND", detail: "AND", documentation: "Combine conditions", insertText: "AND ", filterText: "and", when: "logic" },
  { label: "OR", detail: "OR", documentation: "Alternate conditions", insertText: "OR ", filterText: "or", when: "logic" },
  { label: "NOT", detail: "NOT", documentation: "Negate the next condition", insertText: "NOT ", filterText: "not", when: "any" },
];

/** Continuations after a FROM / JOIN table reference (not more tables/databases). */
const TABLE_FOLLOW_OPS: Array<{
  label: string;
  detail: string;
  documentation: string;
  insertText: string;
  filterText: string;
  contexts: Array<"from" | "join" | "update" | "into">;
}> = [
  { label: "WHERE", detail: "WHERE", documentation: "Filter rows", insertText: "WHERE ", filterText: "where", contexts: ["from", "join", "update"] },
  { label: "INNER JOIN", detail: "INNER JOIN", documentation: "Inner join another table", insertText: "INNER JOIN ${1:table} ON ${2:condition}", filterText: "inner join", contexts: ["from", "join"] },
  { label: "LEFT JOIN", detail: "LEFT JOIN", documentation: "Left outer join", insertText: "LEFT JOIN ${1:table} ON ${2:condition}", filterText: "left join left outer", contexts: ["from", "join"] },
  { label: "RIGHT JOIN", detail: "RIGHT JOIN", documentation: "Right outer join", insertText: "RIGHT JOIN ${1:table} ON ${2:condition}", filterText: "right join right outer", contexts: ["from", "join"] },
  { label: "FULL JOIN", detail: "FULL JOIN", documentation: "Full outer join", insertText: "FULL JOIN ${1:table} ON ${2:condition}", filterText: "full join full outer", contexts: ["from", "join"] },
  { label: "CROSS JOIN", detail: "CROSS JOIN", documentation: "Cartesian join", insertText: "CROSS JOIN ${1:table}", filterText: "cross join", contexts: ["from", "join"] },
  { label: "JOIN", detail: "JOIN", documentation: "Join another table", insertText: "JOIN ${1:table} ON ${2:condition}", filterText: "join", contexts: ["from", "join"] },
  { label: "ON", detail: "ON", documentation: "Join condition", insertText: "ON ", filterText: "on", contexts: ["join"] },
  { label: "GROUP BY", detail: "GROUP BY", documentation: "Group rows", insertText: "GROUP BY ${1:column}", filterText: "group by", contexts: ["from", "join"] },
  { label: "ORDER BY", detail: "ORDER BY", documentation: "Sort rows", insertText: "ORDER BY ${1:column}", filterText: "order by", contexts: ["from", "join"] },
  { label: "HAVING", detail: "HAVING", documentation: "Filter groups", insertText: "HAVING ", filterText: "having", contexts: ["from", "join"] },
  { label: "UNION", detail: "UNION", documentation: "Combine result sets", insertText: "UNION\n", filterText: "union", contexts: ["from", "join"] },
  { label: "UNION ALL", detail: "UNION ALL", documentation: "Combine result sets keeping duplicates", insertText: "UNION ALL\n", filterText: "union all", contexts: ["from", "join"] },
  { label: "SET", detail: "SET", documentation: "Assign column values", insertText: "SET ${1:column} = ${2:value}", filterText: "set", contexts: ["update"] },
  { label: "VALUES", detail: "VALUES", documentation: "Insert value list", insertText: "VALUES (${1})", filterText: "values", contexts: ["into"] },
  { label: "SELECT", detail: "SELECT", documentation: "Insert from query", insertText: "SELECT ${1:*}\nFROM ${2:table}", filterText: "select", contexts: ["into"] },
];

type Clause = "database" | "table" | "column" | "routine" | "statement";

type Tok = {
  kind: "ident" | "keyword" | "symbol";
  text: string;
  upper: string;
  start: number;
  end: number;
};

type TableRef = { schema: string; name: string; alias: string; database?: string };

const QUOTED_IDENT = "`[^`]*`";
const IDENT = `(?:\\[[^\\]]+\\]|${QUOTED_IDENT}|"[^"]*"|[A-Za-z_][A-Za-z0-9_@#$]*)`;
const DOTTED = new RegExp(`(${IDENT}(?:\\s*\\.\\s*${IDENT})*)\\s*\\.\\s*([A-Za-z0-9_@#$]*)$`);

export function emptyCatalog(engine: EngineKind): SqlCatalog {
  return { engine, database: "", databases: [], tables: [], columns: [], routines: [] };
}

/** Only request databases explicitly qualified in SQL; never scan the server. */
export function completionDatabases(sql: string, offset: number, catalog: SqlCatalog): string[] {
  if (catalog.engine === "postgres") return [];
  const statement = locateStatement(sql, offset, catalog.engine);
  if (statement.literal) return [];
  const tokens = tokenize(statement.text);
  return catalog.databases.filter((database) =>
    !same(database, catalog.database) && tokens.some((token, index) =>
      token.kind === "ident" && same(token.text, database) && tokens[index + 1]?.text === "."),
  );
}

function databaseCatalog(catalog: SqlCatalog, database: string): SqlCatalog | undefined {
  if (same(catalog.database, database)) return catalog;
  return Object.values(catalog.catalogs ?? {}).find((item) => same(item.database, database));
}

export function sqlFunctions(engine: EngineKind): string[] {
  return [...SHARED_FUNCTIONS, ...ENGINE_FUNCTIONS[engine]];
}

export function buildSqlSuggestions(input: {
  sql: string;
  offset: number;
  catalog: SqlCatalog;
  snippets: SqlSnippet[];
  functions: string[];
}): SqlSuggestion[] {
  const located = locateStatement(input.sql, input.offset, input.catalog.engine);
  if (located.literal) return [];
  const before = located.text.slice(0, located.cursor);
  const tokens = scopedTokens(located.text, located.cursor);
  const beforeTokens = tokens.filter((token) => token.start < located.cursor);
  const completeTokens = beforeTokens.filter((token) => !(token.kind !== "symbol" && token.end >= located.cursor));
  const dotted = dottedTail(before);
  const rawWord = dotted ? dotted.word : trailingWord(before);
  const ignored = snippetPlaceholder(rawWord, input.catalog);
  const word = ignored ? "" : rawWord;
  const clause = clauseAt(completeTokens);
  const refs = referencedTables(tokens, input.catalog);

  let items: SqlSuggestion[];
  if (dotted) items = membersAfterDot(dotted.parts, clause, input.catalog, refs, word);
  else if (clause === "database") items = databases(input.catalog, word);
  else if (clause === "table") {
    items = tableClause(input.catalog, word, completeTokens);
    if (completeTokens[completeTokens.length - 1]?.upper === "JOIN")
      items.unshift(...joinOptions(input.catalog, referencedTables(completeTokens, input.catalog), word));
  }
  else if (clause === "routine") items = routines(input.catalog, word);
  else if (clause === "column") items = columnClause(input.catalog, refs, input.functions, word, completeTokens);
  else items = statementClause(sqlSnippets(input.catalog.engine, input.snippets), input.functions, word);
  if (ignored) items = items.map((item) => ({ ...item, filterText: rawWord }));
  return visible(word, items);
}

function statementClause(snippets: SqlSnippet[], functions: string[], word: string): SqlSuggestion[] {
  const items: SqlSuggestion[] = [];
  for (const snippet of snippets) {
    if (!starts(word, snippet.label) && !starts(word, snippet.detail)) continue;
    items.push({
      label: snippet.label,
      kind: "snippet",
      insertText: snippet.insertText,
      filterText: snippet.label,
      detail: snippet.detail,
      documentation: snippet.documentation,
      snippet: true,
      sort: `0${snippet.label}`,
    });
  }
  if (word) items.push(...functionsOf(functions, word, "1"));
  return items;
}

function columnClause(
  catalog: SqlCatalog,
  refs: TableRef[],
  functions: string[],
  word: string,
  tokens: Tok[],
): SqlSuggestion[] {
  const items: SqlSuggestion[] = [];
  const inPredicate = inPredicateClause(tokens);
  const wantCompare = inPredicate && expectCompareOp(tokens, refs, catalog);
  const wantLogic = inPredicate && expectLogicOp(tokens);
  if (wantCompare || wantLogic || (inPredicate && word)) {
    items.push(...conditionOps(word, wantCompare, wantLogic));
  }
  const targets = refs.length ? refs : catalog.tables.map(asRef);
  items.push(...columnsOf(catalog, targets, word, "2"));
  if (!refs.length) {
    items.push(...tablesOf(catalog, catalog.tables, word, false, "3"));
    items.push(...databases(catalog, word).map((item) => ({ ...item, sort: `4${item.label}` })));
  }
  if (word) items.push(...functionsOf(functions, word, "5"));
  return items;
}

function conditionOps(word: string, wantCompare: boolean, wantLogic: boolean): SqlSuggestion[] {
  const items: SqlSuggestion[] = [];
  for (const op of CONDITION_OPS) {
    if (op.when === "compare" && !(wantCompare || word)) continue;
    if (op.when === "logic" && !(wantLogic || word)) continue;
    if (!matchesCondition(word, op.label, op.filterText)) continue;
    const sortBucket = op.when === "logic" ? "0" : wantCompare ? "0" : "1";
    items.push({
      label: op.label,
      kind: "keyword",
      insertText: op.insertText,
      filterText: `${op.label} ${op.filterText}`,
      detail: op.detail,
      documentation: op.documentation,
      snippet: op.insertText.includes("${"),
      sort: `${sortBucket}${op.label}`,
    });
  }
  return items;
}

function matchesCondition(word: string, label: string, filterText: string): boolean {
  if (!word) return true;
  const needle = word.toLowerCase();
  if (label.toLowerCase().startsWith(needle)) return true;
  if (filterText.toLowerCase().startsWith(needle)) return true;
  // Allow typing "isn" → IS NOT NULL, "notl" → NOT LIKE
  const compact = label.toLowerCase().replace(/\s+/g, "");
  if (compact.startsWith(needle.replace(/\s+/g, ""))) return true;
  return filterText
    .toLowerCase()
    .split(/\s+/)
    .some((part) => part.startsWith(needle));
}

function lastNonSymbol(tokens: Tok[]): Tok | null {
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    if (tokens[index].kind !== "symbol" || tokens[index].text === ")") return tokens[index];
  }
  return null;
}

/** True inside WHERE / HAVING / ON / SET (and after AND / OR), not in the SELECT list. */
function inPredicateClause(tokens: Tok[]): boolean {
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (token.kind !== "keyword") continue;
    if (["WHERE", "HAVING", "ON", "AND", "OR", "WHEN", "SET"].includes(token.upper)) return true;
    if (
      ["SELECT", "FROM", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "GROUP", "ORDER", "INSERT", "INTO", "VALUES", "UPDATE", "DELETE"].includes(
        token.upper,
      )
    ) {
      return false;
    }
  }
  return false;
}

/** After a column / expression, offer LIKE / IS NULL / = / … */
function expectCompareOp(tokens: Tok[], refs: TableRef[], catalog: SqlCatalog): boolean {
  const last = lastNonSymbol(tokens);
  if (!last) return false;
  if (last.text === ")") return true;
  if (last.kind !== "ident") return false;
  if (snippetPlaceholder(last.text, catalog)) return false;
  // Bare table alias usually continues with ".column", not an operator.
  if (refs.some((ref) => ref.alias && same(ref.alias, last.text))) return false;
  return true;
}

/** After IS NULL / IS NOT NULL (and similar finished predicates), offer AND / OR. */
function expectLogicOp(tokens: Tok[]): boolean {
  const last = lastNonSymbol(tokens);
  if (!last) return false;
  return last.upper === "NULL";
}

function joinOptions(catalog: SqlCatalog, refs: TableRef[], word: string): SqlSuggestion[] {
  const groups = new Map<string, SqlSuggestion>();
  const q = (name: string) => quoteIdent(catalog.engine, name);
  for (const ref of refs) {
    if (ref.database && !same(ref.database, catalog.database)) continue;
    if (refs.some(other => other !== ref && same(other.alias || other.name, ref.alias || ref.name))) continue;
    for (const row of catalog.foreignKeys ?? []) {
      const [fk, schema, table, column, rs, rt, rc] = row;
      if (!fk || !schema || !table || !column || !rs || !rt || !rc) continue;
      for (const reverse of [false, true]) {
        if (!same(ref.schema, reverse ? rs : schema) || !same(ref.name, reverse ? rt : table)) continue;
        const target = reverse ? table : rt;
        if (!starts(word, target) && !starts(word, fk)) continue;
        const path = q(reverse ? schema : rs) + "." + q(target);
        let alias = target;
        for (let n = 2; refs.some(r => same(r.alias || r.name, alias)); n++) alias = target + n;
        const key = JSON.stringify([schema,table,fk,reverse,ref.alias]);
        const condition = q(ref.alias || ref.name) + "." + q(reverse ? rc : column) + " = " + q(alias) + "." + q(reverse ? column : rc);
        const current = groups.get(key);
        if (current) {
          current.insertText += " AND " + condition;
          current.detail += " AND " + condition;
          current.documentation = current.insertText;
        } else {
          const insertText = path + (alias === target ? "" : " AS " + q(alias)) + " ON " + condition;
          groups.set(key, { label: target + " · " + fk + " · " + (ref.alias || ref.name) + (reverse ? " ←" : " →"),
            kind: "table", filterText: target + " " + fk, insertText, documentation: insertText, detail: condition, sort: "0" + fk });
        }
      }
    }
  }
  return [...groups.values()];
}

function tableClause(catalog: SqlCatalog, word: string, tokens: Tok[]): SqlSuggestion[] {
  if (afterTableRef(tokens, catalog)) {
    return tableFollowOps(word, tokens);
  }
  return [
    ...tablesOf(catalog, catalog.tables, word, false, "1"),
    ...schemas(catalog, word, "2"),
    ...databases(catalog, word).map((item) => ({ ...item, sort: `3${item.label}` })),
  ];
}

function tableFollowOps(word: string, tokens: Tok[]): SqlSuggestion[] {
  const context = tableFollowContext(tokens);
  const items: SqlSuggestion[] = [];
  for (const op of TABLE_FOLLOW_OPS) {
    if (!op.contexts.includes(context)) continue;
    if (op.label === "ON" && !needsJoinOn(tokens)) continue;
    if (!matchesCondition(word, op.label, op.filterText)) continue;
    items.push({
      label: op.label,
      kind: "keyword",
      insertText: op.insertText,
      filterText: `${op.label} ${op.filterText}`,
      detail: op.detail,
      documentation: op.documentation,
      snippet: op.insertText.includes("${"),
      sort: `0${op.label}`,
    });
  }
  return items;
}

/** Last FROM / JOIN / UPDATE / INTO that introduced the current table slot. */
function tableFollowContext(tokens: Tok[]): "from" | "join" | "update" | "into" {
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (token.kind !== "keyword") continue;
    if (token.upper === "UPDATE") return "update";
    if (token.upper === "INTO") return "into";
    if (token.upper === "JOIN" || token.upper === "APPLY") return "join";
    if (token.upper === "FROM") return "from";
  }
  return "from";
}

/**
 * True once a table name is present after FROM/JOIN/UPDATE/INTO
 * (optional alias included). A trailing comma means another table is expected.
 * A bare schema/database name alone still expects ".table", so stay in table mode.
 */
function afterTableRef(tokens: Tok[], catalog: SqlCatalog): boolean {
  let intro = -1;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "keyword" || !TABLE_KEYWORDS.has(token.upper)) continue;
    if (token.upper === "TABLE") {
      const previous = previousKeyword(tokens, index);
      if (!previous || !["CREATE", "ALTER", "DROP", "TRUNCATE"].includes(previous)) continue;
    }
    intro = index;
  }
  if (intro < 0) return false;
  const qualified = readQualified(tokens, intro + 1);
  if (!qualified.parts.length) return false;
  let index = qualified.next;
  let hasAlias = false;
  if (tokens[index]?.upper === "AS" && tokens[index + 1]?.kind === "ident") {
    index += 2;
    hasAlias = true;
  } else if (tokens[index]?.kind === "ident") {
    index += 1;
    hasAlias = true;
  }
  if (tokens[index]?.text === ",") return false;
  if (hasAlias) return true;
  if (matchQualified(qualified.parts, catalog).length) return true;
  // Single unknown/schema/db token without alias → keep suggesting tables.
  if (qualified.parts.length === 1) {
    const name = qualified.parts[0];
    if (schemaNames(catalog).some((schema) => same(schema, name))) return false;
    if (isDatabase(catalog, name)) return false;
  }
  return qualified.parts.length >= 2;
}

function needsJoinOn(tokens: Tok[]): boolean {
  let joinAt = -1;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "keyword") continue;
    if (token.upper === "JOIN" || token.upper === "APPLY") joinAt = index;
    if (joinAt >= 0 && token.upper === "ON") joinAt = -1;
    if (["WHERE", "GROUP", "ORDER", "HAVING", "UNION", "EXCEPT", "INTERSECT"].includes(token.upper)) {
      break;
    }
  }
  if (joinAt < 0) return false;
  return readQualified(tokens, joinAt + 1).parts.length > 0;
}

function membersAfterDot(
  parts: string[],
  clause: Clause,
  catalog: SqlCatalog,
  refs: TableRef[],
  word: string,
): SqlSuggestion[] {
  if (!parts.length) return [];
  const alias = parts.length === 1 && refs.filter((ref) => ref.alias && same(ref.alias, parts[0]));
  if (alias && alias.length && clause !== "table") return columnsOf(catalog, alias, word, "1");
  if (catalog.engine !== "postgres" && isDatabase(catalog, parts[0])) {
    const target = databaseCatalog(catalog, parts[0]);
    if (!target) return [];
    if (parts.length === 1) return databaseTail(target, parts[0], word);
    if (parts.length === 2 && catalog.engine !== "mysql") {
      return tablesOf(target, target.tables.filter((table) => same(table.schema, parts[1])), word, true, "1");
    }
    return tableColumns(target, catalog.engine === "mysql" ? "" : parts[parts.length - 2], parts[parts.length - 1], clause, word);
  }
  if (parts.length === 1) return onePart(parts[0], clause, catalog, refs, word);
  if (parts.length === 2) return twoParts(parts[0], parts[1], clause, catalog, word);
  return tableColumns(catalog, parts[parts.length - 2] ?? "", parts[parts.length - 1] ?? "", clause, word);
}

function onePart(name: string, clause: Clause, catalog: SqlCatalog, refs: TableRef[], word: string): SqlSuggestion[] {
  const aliasRefs = refs.filter((ref) => ref.alias && same(ref.alias, name));
  const schemaHit = schemaNames(catalog).some((schema) => same(schema, name));
  const dbHit = isDatabase(catalog, name);
  const tableHit = catalog.tables.some((table) => same(table.name, name));
  if (aliasRefs.length && clause !== "table") return columnsOf(catalog, aliasRefs, word, "1");
  if (clause === "table") {
    if (schemaHit) return tablesOf(catalog, catalog.tables.filter((table) => same(table.schema, name)), word, true, "1");
    if (dbHit) return databaseTail(catalog, name, word);
    return [];
  }
  if (tableHit && schemaHit) {
    const used = refs.some((ref) => same(ref.name, name));
    if (used) return columnsOf(catalog, refs.filter((ref) => same(ref.name, name)), word, "1");
    return tablesOf(catalog, catalog.tables.filter((table) => same(table.schema, name)), word, true, "1");
  }
  if (tableHit) return columnsOf(catalog, catalog.tables.filter((table) => same(table.name, name)).map(asRef), word, "1");
  if (schemaHit) return tablesOf(catalog, catalog.tables.filter((table) => same(table.schema, name)), word, true, "1");
  if (dbHit) return databaseTail(catalog, name, word);
  return [];
}

function twoParts(a: string, b: string, clause: Clause, catalog: SqlCatalog, word: string): SqlSuggestion[] {
  const db = isDatabase(catalog, a);
  const schemaB = schemaNames(catalog).some((schema) => same(schema, b));
  const schemaA = schemaNames(catalog).some((schema) => same(schema, a));
  const tableAB = catalog.tables.some((table) => same(table.schema, a) && same(table.name, b));
  if (db && schemaB && ownsDatabase(catalog, a)) {
    return tablesOf(catalog, catalog.tables.filter((table) => same(table.schema, b)), word, true, "1");
  }
  if (schemaA && tableAB) return tableColumns(catalog, a, b, clause, word);
  if (db && ownsDatabase(catalog, a) && catalog.tables.some((table) => same(table.name, b))) {
    return tableColumns(catalog, "", b, clause, word);
  }
  if (schemaA && !tableAB) return [];
  return [];
}

function tableColumns(catalog: SqlCatalog, schema: string, table: string, clause: Clause, word: string): SqlSuggestion[] {
  if (clause === "table") return [];
  const refs = catalog.tables
    .filter((item) => same(item.name, table) && (!schema || same(item.schema, schema)))
    .map(asRef);
  return columnsOf(catalog, refs, word, "1");
}

function databaseTail(catalog: SqlCatalog, name: string, word: string): SqlSuggestion[] {
  if (!ownsDatabase(catalog, name)) return [];
  if (catalog.engine === "mysql") {
    return tablesOf(catalog, catalog.tables.filter((table) => same(table.schema, name) || same(catalog.database, name)), word, true, "1");
  }
  return schemas(catalog, word, "1");
}

function databases(catalog: SqlCatalog, word: string): SqlSuggestion[] {
  return catalog.databases
    .filter((name) => starts(word, name))
    .map((name) => ({
      label: name,
      kind: "database" as const,
      insertText: plainIdent(catalog.engine, name),
      filterText: name,
      detail: "database",
      sort: `1${name}`,
    }));
}

function schemas(catalog: SqlCatalog, word: string, sort: string): SqlSuggestion[] {
  return schemaNames(catalog)
    .filter((name) => starts(word, name))
    .map((name) => ({
      label: name,
      kind: "schema" as const,
      insertText: plainIdent(catalog.engine, name),
      filterText: name,
      detail: "schema",
      sort: `${sort}${name}`,
    }));
}

function tablesOf(
  catalog: SqlCatalog,
  tables: SqlCatalog["tables"],
  word: string,
  bare: boolean,
  sort: string,
): SqlSuggestion[] {
  const items: SqlSuggestion[] = [];
  for (const table of tables) {
    const qualified = catalog.engine === "mysql" || !table.schema ? table.name : `${table.schema}.${table.name}`;
    const byName = starts(word, table.name);
    const byQualified = starts(word, qualified);
    const bySchema = qualified.toLowerCase() !== table.name.toLowerCase() && Boolean(table.schema) && !word.includes(".") && starts(word, table.schema);
    if (!byName && !byQualified && !bySchema) continue;
    const label = bare || catalog.engine === "mysql" ? table.name : qualified;
    items.push({
      label,
      kind: table.kind === "view" ? "view" : "table",
      insertText: bare || catalog.engine === "mysql" ? plainIdent(catalog.engine, table.name) : qualify(catalog.engine, table.schema, table.name),
      filterText: bare ? table.name : bySchema || word.includes(".") ? qualified : `${table.name} ${qualified}`,
      detail: table.kind,
      sort: `${sort}${table.name}`,
    });
  }
  return items;
}

function columnsOf(catalog: SqlCatalog, refs: Array<{ schema: string; name: string; database?: string }>, word: string, sort: string): SqlSuggestion[] {
  const items: SqlSuggestion[] = [];
  const seen = new Set<string>();
  const sources = [catalog, ...Object.values(catalog.catalogs ?? {})];
  for (const source of sources) for (const column of source.columns) {
    const hit = refs.some((ref) => same(ref.database ?? catalog.database, source.database) && same(ref.name, column.table) && (!ref.schema || same(ref.schema, column.schema)));
    if (!hit || !starts(word, column.name)) continue;
    const key = `${source.database}.${column.schema}.${column.table}.${column.name}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      label: column.name,
      kind: "column",
      insertText: plainIdent(catalog.engine, column.name),
      filterText: column.name,
      detail: `${source.database}.${column.schema ? `${column.schema}.` : ""}${column.table} · ${column.dataType}`,
      sort: `${sort}${column.name}`,
    });
  }
  return items;
}

function routines(catalog: SqlCatalog, word: string): SqlSuggestion[] {
  return catalog.routines
    .filter((routine) => starts(word, routine.name))
    .map((routine) => {
      const qualified =
        catalog.engine === "mysql" || !routine.schema
          ? plainIdent(catalog.engine, routine.name)
          : `${plainIdent(catalog.engine, routine.schema)}.${plainIdent(catalog.engine, routine.name)}`;
      return {
        label: routine.name,
        kind: "routine" as const,
        insertText: `${qualified}(\${1})`,
        filterText: routine.name,
        detail: `${routine.kind} · ${routine.schema}`,
        snippet: true,
        sort: `1${routine.name}`,
      };
    });
}

function functionsOf(functions: string[], word: string, sort: string): SqlSuggestion[] {
  const seen = new Set<string>();
  const items: SqlSuggestion[] = [];
  for (const name of functions) {
    const key = name.toUpperCase();
    if (seen.has(key) || !starts(word, name)) continue;
    seen.add(key);
    items.push({
      label: name,
      kind: "function",
      insertText: `${name}(\${1})`,
      filterText: name,
      detail: "function",
      snippet: true,
      sort: `${sort}${name}`,
    });
  }
  return items;
}

function referencedTables(tokens: Tok[], catalog: SqlCatalog): TableRef[] {
  const refs: TableRef[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "keyword" || !TABLE_KEYWORDS.has(token.upper)) continue;
    if (token.upper === "TABLE") {
      const previous = previousKeyword(tokens, index);
      if (!previous || !["CREATE", "ALTER", "DROP", "TRUNCATE"].includes(previous)) continue;
    }
    const qualified = readQualified(tokens, index + 1);
    if (!qualified.parts.length) continue;
    let cursor = qualified.next;
    let alias = "";
    if (tokens[cursor]?.upper === "AS" && tokens[cursor + 1]?.kind === "ident") {
      alias = tokens[cursor + 1].text;
      cursor += 2;
    } else if (tokens[cursor]?.kind === "ident") {
      alias = tokens[cursor].text;
    }
    const remote = catalog.engine !== "postgres" && qualified.parts.length > 1 && isDatabase(catalog, qualified.parts[0]);
    const database = remote ? qualified.parts[0] : catalog.database;
    const source = databaseCatalog(catalog, database);
    const parts = remote ? qualified.parts.slice(1) : qualified.parts;
    const matched = source ? matchQualified(parts, source) : [];
    if (!matched.length) {
      const name = parts[parts.length - 1] ?? "";
      if (snippetPlaceholder(name, source ?? catalog)) continue;
      refs.push({
        schema: parts.length > 1 ? parts[parts.length - 2] : "",
        database,
        name: qualified.parts[qualified.parts.length - 1],
        alias,
      });
      continue;
    }
    for (const table of matched) refs.push({ schema: table.schema, name: table.name, alias, database });
  }
  return refs;
}

function matchQualified(parts: string[], catalog: SqlCatalog): SqlCatalog["tables"] {
  if (parts.length === 1) return catalog.tables.filter((table) => same(table.name, parts[0]));
  if (parts.length === 2) {
    const bySchema = catalog.tables.filter((table) => same(table.schema, parts[0]) && same(table.name, parts[1]));
    if (bySchema.length) return bySchema;
    if (isDatabase(catalog, parts[0])) return catalog.tables.filter((table) => same(table.name, parts[1]));
    return [];
  }
  if (parts.length >= 3) {
    const schema = parts[parts.length - 2];
    const name = parts[parts.length - 1];
    return catalog.tables.filter((table) => same(table.schema, schema) && same(table.name, name));
  }
  return [];
}

function readQualified(tokens: Tok[], start: number): { parts: string[]; next: number } {
  const parts: string[] = [];
  let index = start;
  if (tokens[index]?.kind !== "ident") return { parts, next: index };
  parts.push(tokens[index].text);
  index += 1;
  while (tokens[index]?.text === "." && tokens[index + 1]?.kind === "ident") {
    parts.push(tokens[index + 1].text);
    index += 2;
  }
  return { parts, next: index };
}

function clauseAt(tokens: Tok[]): Clause {
  let clause: Clause = "statement";
  const stack: Clause[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.text === "(") {
      stack.push(clause);
      const previous = previousWord(tokens, index);
      if (clause === "table" && previous?.kind === "ident") clause = "column";
      else if (clause === "table") clause = "statement";
      continue;
    }
    if (token.text === ")") {
      clause = stack.pop() ?? "statement";
      continue;
    }
    if (token.kind !== "keyword") continue;
    if (DATABASE_KEYWORDS.has(token.upper)) clause = "database";
    else if (TABLE_KEYWORDS.has(token.upper)) clause = "table";
    else if (COLUMN_KEYWORDS.has(token.upper)) clause = "column";
    else if (ROUTINE_KEYWORDS.has(token.upper) || token.upper === "PROCEDURE" || token.upper === "FUNCTION") clause = "routine";
  }
  return clause;
}

function previousWord(tokens: Tok[], index: number): Tok | null {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (tokens[cursor].kind !== "symbol") return tokens[cursor];
  }
  return null;
}

function previousKeyword(tokens: Tok[], index: number): string {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (tokens[cursor].kind === "keyword") return tokens[cursor].upper;
  }
  return "";
}

function dottedTail(before: string): { parts: string[]; word: string } | null {
  const match = DOTTED.exec(before);
  if (!match) return null;
  const parts = match[1].split(".").map((part) => unquote(part.trim())).filter(Boolean);
  if (!parts.length) return null;
  return { parts, word: match[2] ?? "" };
}

function trailingWord(before: string): string {
  const match = /[A-Za-z0-9_@#$]+$/.exec(before);
  return match ? match[0] : "";
}

function tokenize(sql: string): Tok[] {
  const tokens: Tok[] = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      index += 1;
      continue;
    }
    if (char === "-" && sql[index + 1] === "-") {
      while (index < sql.length && sql[index] !== "\n") index += 1;
      continue;
    }
    if (char === "/" && sql[index + 1] === "*") {
      index += 2;
      while (index < sql.length && !(sql[index] === "*" && sql[index + 1] === "/")) index += 1;
      index = Math.min(sql.length, index + 2);
      continue;
    }
    if (char === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (sql[index] === "'") {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === "[") {
      const start = index;
      index += 1;
      let body = "";
      while (index < sql.length) {
        if (sql[index] === "]" && sql[index + 1] === "]") {
          body += "]";
          index += 2;
          continue;
        }
        if (sql[index] === "]") {
          index += 1;
          break;
        }
        body += sql[index];
        index += 1;
      }
      tokens.push({ kind: "ident", text: body, upper: body.toUpperCase(), start, end: index });
      continue;
    }
    if (char === "`" || char === '"') {
      const quote = char;
      const start = index;
      index += 1;
      let body = "";
      while (index < sql.length) {
        if (sql[index] === quote && sql[index + 1] === quote) {
          body += quote;
          index += 2;
          continue;
        }
        if (sql[index] === quote) {
          index += 1;
          break;
        }
        body += sql[index];
        index += 1;
      }
      tokens.push({ kind: "ident", text: body, upper: body.toUpperCase(), start, end: index });
      continue;
    }
    if (char === "." || char === "," || char === "(" || char === ")" || char === ";") {
      tokens.push({ kind: "symbol", text: char, upper: char, start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(char) || char === "@" || char === "#") {
      const start = index;
      index += 1;
      while (index < sql.length && /[A-Za-z0-9_@#$]/.test(sql[index])) index += 1;
      const text = sql.slice(start, index);
      const upper = text.toUpperCase();
      tokens.push({
        kind: KEYWORDS.has(upper) ? "keyword" : "ident",
        text,
        upper,
        start,
        end: index,
      });
      continue;
    }
    index += 1;
  }
  return tokens;
}

function locateStatement(sql: string, offset: number, engine: EngineKind) {
  const { code, literal } = scanSql(sql, engine, offset);
  const split = engine === "mssql" ? /;|^[ \t]*GO[ \t]*\r?$/gim : /;/g;
  let start = 0, end = sql.length;
  for (const match of code.matchAll(split)) {
    if (match.index! >= offset) { end = match.index!; break; }
    start = match.index! + match[0].length;
  }
  return { text: sql.slice(start, end), cursor: offset - start, literal };
}

// Keep nested SELECTs from leaking aliases into siblings or the outer query.
function scopedTokens(text: string, cursor: number) {
  const tokens = tokenize(text);
  const stack: number[] = [];
  const scopes: [number, number][] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text === "(") stack.push(i);
    if (tokens[i].text === ")" && stack.length) {
      const start = stack.pop()!;
      if (["SELECT", "WITH"].includes(tokens[start + 1]?.upper)) scopes.push([start,i]);
    }
  }
  for (const start of stack) if (["SELECT","WITH"].includes(tokens[start + 1]?.upper)) scopes.push([start,tokens.length]);
  const active = scopes.find(([a,b]) => tokens[a].start < cursor && (tokens[b]?.start ?? text.length) >= cursor);
  const [start,end] = active ?? [-1,tokens.length];
  const hidden = scopes.filter(([a,b]) => a > start && b <= end);
  return tokens.filter((_,i) => i > start && i < end && !hidden.some(([a,b]) => i > a && i < b));
}

export function editorReferences(sql: string, offset: number, catalog: SqlCatalog) {
  const part = locateStatement(sql, offset, catalog.engine);
  return part.literal ? [] : referencedTables(scopedTokens(part.text, part.cursor), catalog);
}

export function routineSignatures(catalog: SqlCatalog, name: string, schema?: string) {
  const groups = new Map<string, {schema: string; name: string; specific: string; parameters: {label: string}[]}>();
  for (const [owner, routine, specific, parameter, type, value] of catalog.parameters ?? []) {
    if (!owner || !routine || !specific || !same(name, routine) || (schema && !same(owner, schema))) continue;
    const key = JSON.stringify([owner, routine, specific]);
    if (!groups.has(key)) groups.set(key, {schema: owner, name: routine, specific, parameters: []});
    const parameters = groups.get(key)!.parameters;
    if (type) parameters.push({label: (parameter || "$" + (parameters.length + 1)) + " " + type +
      (value == null ? "" : " = " + value)});
  }
  return [...groups.values()];
}

// sys.parameters omits T-SQL defaults. Mask quoted commas and comments first.
export function parameterDefaults(source: string) {
  const { code } = scanSql(source, "mssql");
  const defaults = new Map<string, string>();
  const start = code.search(/@[\w$#]+/);
  if (start < 0 || /\bAS\s+(?:BEGIN|SELECT|RETURN|DECLARE|SET)\b/i.test(code.slice(0, start))) return defaults;
  const header = code.slice(start).split(/\b(?:AS|RETURNS|WITH)\b/i)[0];
  let depth = 0, field = 0;
  for (let i = 0; i <= header.length; i++) {
    if (header[i] === "(") depth++;
    else if (header[i] === ")" && depth) depth--;
    else if ((!depth && /[,)]/.test(header[i])) || i === header.length) {
      const part = header.slice(field, i);
      const name = part.match(/@[\w$#]+/)?.[0];
      const equal = part.indexOf("=");
      if (name && equal >= 0) {
        const end = part.replace(/\s+(?:OUT|OUTPUT|READONLY)\s*$/i, "").trimEnd().length;
        defaults.set(name.toLowerCase(), source.slice(start + field + equal + 1, start + field + end).trim());
      }
      field = i + 1;
    }
  }
  return defaults;
}

export function callAt(sql: string, offset: number, catalog: SqlCatalog) {
  const part = locateStatement(sql, offset, catalog.engine);
  if (part.literal) return;
  const tokens = tokenize(part.text.slice(0, part.cursor));
  let depth = 0, index = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.text === ")") { depth++; continue; }
    if (t.text === "(" && depth) { depth--; continue; }
    if (depth) continue;
    if (t.text === ",") index++;
    const exec = ["EXEC","EXECUTE"].includes(t.upper);
    if (t.text !== "(" && !exec) continue;
    const parts = exec ? readQualified(tokens, i + 1).parts :
      [tokens[i - 2]?.text === "." ? tokens[i - 3]?.text : "", tokens[i - 1]?.text].filter(Boolean);
    const name = parts.pop();
    if (!name) return;
    const candidates = routineSignatures(catalog, name, parts.pop());
    if (candidates.length) return { index, candidates };
  }
}

function schemaNames(catalog: SqlCatalog): string[] {
  const names = new Set<string>();
  for (const table of catalog.tables) {
    if (table.schema) names.add(table.schema);
  }
  return [...names];
}

function isDatabase(catalog: SqlCatalog, name: string): boolean {
  return same(catalog.database, name) || catalog.databases.some((database) => same(database, name));
}

function ownsDatabase(catalog: SqlCatalog, name: string): boolean {
  if (!catalog.database) return isDatabase(catalog, name);
  return same(catalog.database, name);
}

function asRef(table: { schema: string; name: string }): TableRef {
  return { schema: table.schema, name: table.name, alias: "" };
}

function qualify(engine: EngineKind, schema: string, name: string): string {
  if (engine === "mysql" || !schema) return plainIdent(engine, name);
  return `${plainIdent(engine, schema)}.${plainIdent(engine, name)}`;
}

function plainIdent(engine: EngineKind, name: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  return quoteIdent(engine, name);
}

function unquote(value: string): string {
  if (value.startsWith("[") && value.endsWith("]")) return value.slice(1, -1).replace(/]]/g, "]");
  if ((value.startsWith("`") && value.endsWith("`")) || (value.startsWith('"') && value.endsWith('"'))) {
    return value.slice(1, -1).replace(/``/g, "`").replace(/""/g, '"');
  }
  return value;
}

function snippetPlaceholder(word: string, catalog: SqlCatalog): boolean {
  const key = word.toLowerCase();
  if (!SNIPPET_PLACEHOLDERS.has(key)) return false;
  if (catalog.databases.some((name) => same(name, word))) return false;
  if (catalog.tables.some((table) => same(table.name, word) || same(table.schema, word))) return false;
  if (catalog.columns.some((column) => same(column.name, word))) return false;
  for (const nested of Object.values(catalog.catalogs ?? {})) {
    if (!snippetPlaceholder(word, { ...nested, catalogs: undefined })) return false;
  }
  return true;
}

function visible(word: string, items: SqlSuggestion[]): SqlSuggestion[] {
  return unique(items).map((item) => {
    if (!word) return item;
    const filter = item.filterText || item.label;
    if (starts(word, filter) || starts(word, item.label)) return item;
    return { ...item, filterText: `${word}${filter}` };
  });
}

function starts(word: string, text: string): boolean {
  if (!word) return true;
  return text.toLowerCase().startsWith(word.toLowerCase());
}

function same(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function unique(items: SqlSuggestion[]): SqlSuggestion[] {
  const seen = new Set<string>();
  const result: SqlSuggestion[] = [];
  for (const item of items) {
    const key = `${item.kind}:${item.label}:${item.insertText}:${item.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}
