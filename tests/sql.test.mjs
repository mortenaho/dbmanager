import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const modules = new Map();
function load(path) {
  if (modules.has(path)) return modules.get(path);
  const exports = {};
  modules.set(path, exports);
  const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  new Function("require", "exports", outputText)(
    (specifier) => load(resolve(dirname(path), `${specifier}.ts`)), exports,
  );
  return exports;
}
const { buildSqlSuggestions, completionDatabases, emptyCatalog, SQL_SNIPPETS, sqlFunctions } = load(resolve(root, "src/sql/complete.ts"));
const { buildTableStatements } = load(resolve(root, "src/sql/tableDesign.ts"));
const { migration, migrationSql } = load(resolve(root, "src/sql/migration.ts"));

test("diagram migration resolves renames and excludes destructive statements by default", () => {
  const table = { schema: "sales", name: "items", columns: [{ name: "price", type: "bigint", notNull: true, pk: false }] };
  const model = { tables: [table], refs: [], errors: [] };
  const live = new Map([[table, ["cost", "legacy"].map(name => ({ name, dataType: "int", nullable: true, primaryKey: false }))]]);
  for (const engine of ["postgres", "mssql", "mysql"]) {
    const { pending } = migration(model, engine, live, {});
    assert.equal(pending.length, 1);
    const plan = migration(model, engine, live, { [pending[0].id]: "rename:cost" });
    const sql = migrationSql(plan);
    assert.match(sql, engine === "mssql" ? /sp_rename/ : /RENAME COLUMN/);
    assert.match(sql, engine === "mysql" ? /MODIFY COLUMN/ : /ALTER COLUMN/);
    assert.doesNotMatch(sql, /DROP COLUMN|CREATE TABLE/);
    assert.match(migrationSql(plan, true), /DROP COLUMN .*legacy/);
  }
});

test("diagram migration creates new tables before references without recreating existing parents", () => {
  const parent = { schema: "public", name: "parent", columns: [{ name: "id", type: "int", pk: true }] };
  const child = { ...parent, name: "child" };
  const refs = [{ fromSchema: "public", toSchema: "public", fromTable: "child", toTable: "parent", fromColumn: "id", toColumn: "id", fromEnd: "many", toEnd: "one" }];
  const live = new Map([[parent, [{ name: "id", dataType: "int", primaryKey: true, nullable: false }]]]);
  const sql = migrationSql(migration({ tables: [parent, child], refs }, "postgres", live, {}));
  assert.match(sql, /CREATE TABLE "public"."child"[\s\S]*FOREIGN KEY[\s\S]*REFERENCES "public"."parent"/);
  assert.equal(sql.match(/CREATE TABLE/g).length, 1);
});
const { reorderMysqlColumns } = load(resolve(root, "src/sql/columnOrder.ts"));
const { collectDrafts, parseDrafts } = load(resolve(root, "src/sql/drafts.ts"));
const { moveTab, retainedTabs, selectPane, togglePin } = load(resolve(root, "src/sql/tabLayout.ts"));

test("pinned SQL tabs survive group close and remain grouped when reordered", () => {
  const tabs = ["a", "b", "c"].map(id => ({ id }));
  const pinned = togglePin(tabs, "c");
  assert.deepEqual(pinned.map(t => t.id), ["c", "a", "b"]);
  assert.deepEqual(retainedTabs(pinned, null).map(t => t.id), ["c"]);
  assert.deepEqual(retainedTabs(pinned, "b").map(t => t.id), ["c", "b"]);
  assert.equal(moveTab(pinned, "a", "c"), pinned);
  assert.deepEqual(moveTab(pinned, "b", "a").map(t => t.id), ["c", "b", "a"]);
  assert.deepEqual(retainedTabs(togglePin(pinned, "c"), null), []);
});

test("changing focus keeps pane positions and replaces only the focused document", () => {
  for (const direction of ["right", "down"]) {
    const split = { first: "a", second: "b", direction };
    assert.equal(selectPane(split, "a", "b"), split);
    assert.deepEqual(selectPane(split, "b", "c"), { ...split, second: "c" });
    assert.deepEqual(selectPane(split, "a", "c"), { ...split, first: "c" });
  }
});

test("SQL recovery preserves Unicode, tab order and cursor without live session data", () => {
  const first = { title: "a.sql", sql: "SELECT N'سلام'\n", savedSql: "", database: "Exam",
    line: 2, column: 1, connectionId: "session", filePath: "private.sql", resultSets: ["private"] };
  const drafts = collectDrafts([first, { ...first, savedSql: first.sql }, { ...first, title: "b.sql", sql: "", savedSql: null }],
    [{ id: "session", name: "Test", host: "localhost", port: 1433, password: "secret" }]);
  const data = JSON.stringify(drafts);
  assert.doesNotMatch(data, /session|private|secret/);
  assert.deepEqual(parseDrafts(data), [
    { title: "a.sql", sql: first.sql, database: "Exam", line: 2, column: 1, target: "Test / localhost:1433" },
    { title: "b.sql", sql: "", database: "Exam", line: 2, column: 1, target: "Test / localhost:1433" },
  ]);
});

test("SQL recovery rejects corrupt draft data", () => {
  for (const raw of ["{", "null", "[{}]", "[null]"]) assert.throws(() => parseDrafts(raw));
});
const remote = {
  ...emptyCatalog("mssql"), database: "Archive", databases: ["Main", "Archive"],
  tables: [{ schema: "audit", name: "Events", kind: "table" }],
  columns: [{ schema: "audit", table: "Events", name: "RemoteId", dataType: "int" }],
};
const catalog = {
  ...emptyCatalog("mssql"), database: "Main", databases: ["Main", "Archive"],
  tables: [{ schema: "dbo", name: "Events", kind: "table" }],
  columns: [{ schema: "dbo", table: "Events", name: "LocalId", dataType: "int" }],
  catalogs: { Archive: remote },
};
function suggest(sql, source = catalog, offset = sql.length) {
  return buildSqlSuggestions({ sql, offset, catalog: source, snippets: SQL_SNIPPETS, functions: sqlFunctions(source.engine) });
}
test("database, schema, table and column completion follows the remote catalog", () => {
  assert(suggest("SELECT * FROM Arch").some((item) => item.label === "Archive"));
  assert.deepEqual(suggest("SELECT * FROM Archive.").map((item) => item.label), ["audit"]);
  assert.deepEqual(suggest("SELECT * FROM [Archive].[audit].").map((item) => item.label), ["Events"]);
  assert.deepEqual(suggest("SELECT Archive.audit.Events.").map((item) => item.label), ["RemoteId"]);
  assert.equal(suggest("SELECT * FROM Archive.dbo.").length, 0);
});
test("remote aliases do not pick columns from a same-named local table", () => {
  const sql = "SELECT e. FROM Archive.audit.Events e";
  assert.deepEqual(suggest(sql, catalog, sql.indexOf("e.") + 2).map((item) => item.label), ["RemoteId"]);
  const mixed = "SELECT e. FROM dbo.Events e JOIN Archive.audit.Events a ON e.LocalId = a.RemoteId";
  assert.deepEqual(suggest(mixed, catalog, mixed.indexOf("e.") + 2).map((item) => item.label), ["LocalId"]);
});
test("metadata loading ignores SQL strings, comments and other statements", () => {
  for (const sql of ["SELECT 'Archive.'", "SELECT 1 -- Archive.", "SELECT * FROM Archive.audit.Events; SELECT "]) {
    assert.deepEqual(completionDatabases(sql, sql.length, catalog), []);
  }
  const sql = "SELECT * FROM [Archive].[audit].";
  assert.deepEqual(completionDatabases(sql, sql.length, catalog), ["Archive"]);
});
test("MySQL qualified completion uses database.table.column", () => {
  const mysql = { ...catalog, engine: "mysql", catalogs: { Archive: { ...remote, engine: "mysql" } } };
  assert.deepEqual(suggest("SELECT * FROM Archive.", mysql).map((item) => item.label), ["Events"]);
  assert.deepEqual(suggest("SELECT Archive.Events.", mysql).map((item) => item.label), ["RemoteId"]);
});
test("PostgreSQL does not use another database's metadata", () => {
  const pg = { ...catalog, engine: "postgres" };
  assert.equal(suggest("SELECT * FROM Archive.", pg).length, 0);
  assert.deepEqual(completionDatabases("SELECT * FROM Archive.", 22, pg), []);
});
test("snippets follow the SQL dialect and include pagination and table creation", () => {
  assert(suggest("page").some((item) => item.insertText.includes("FETCH NEXT")));
  assert(suggest("page", { ...catalog, engine: "postgres" }).some((item) => item.insertText.includes("LIMIT")));
  assert.equal(suggest("createproc", { ...catalog, engine: "mysql" }).length, 0);
  assert(suggest("createtable").some((item) => item.snippet));
});
test("column names stay available in SELECT and comparisons", () => {
  const select = "SELECT \nFROM dbo.Events";
  assert(suggest(select, catalog, "SELECT ".length).some((item) => item.label === "LocalId"));
  const compared = "SELECT * FROM dbo.Events WHERE LocalId = ";
  const names = suggest(compared).map((item) => item.label);
  assert(names.includes("LocalId"));
  assert(names.includes("="));
  assert(suggest("SELECT * FROM dbo.Events WHERE ").some((item) => item.label === "LocalId"));
});
test("schema prefix still lists its tables and databases", () => {
  const items = suggest("SELECT * FROM dbo");
  assert(items.some((item) => item.label === "dbo.Events"));
  assert(items.some((item) => item.kind === "schema" && item.label === "dbo"));
  assert(suggest("SELECT * FROM Arch").some((item) => item.kind === "database" && item.label === "Archive"));
});
test("snippet placeholders do not hide catalog names", () => {
  const sql = "SELECT *\nFROM table\nWHERE condition";
  const atTable = sql.indexOf("table") + "table".length;
  const tables = suggest(sql, catalog, atTable);
  assert(tables.some((item) => item.label === "dbo.Events"));
  assert(tables.some((item) => item.kind === "database" && item.label === "Archive"));
  assert(tables.every((item) => item.filterText === "table"));
  const fields = suggest(sql);
  assert(fields.some((item) => item.label === "LocalId"));
  assert(fields.every((item) => item.filterText === "condition"));
});
const column = (name, originalName = name) => ({
  name, originalName, dataType: "int", length: 0, precision: 0, scale: 0,
  nullable: true, primaryKey: false, identity: false, seed: 1, increment: 1,
  defaultValue: "", comment: "",
});
const design = {
  engine: "mssql", schema: "dbo", name: "Example", creating: false,
  previous: [column("Id"), column("Value")], primaryKey: "",
  previousIndexes: [], nextIndexes: [], previousRelations: [], nextRelations: [],
};
test("adding and positioning a column produces a single rollback-protected batch", () => {
  const result = buildTableStatements({ ...design, next: [column("Id"), column("Added", ""), column("Value")] });
  assert.equal(result.error, "");
  assert.equal(result.statements.length, 1);
  const sql = result.statements[0];
  assert(sql.indexOf("BEGIN TRANSACTION") < sql.indexOf("ADD [Added]"));
  assert(sql.indexOf("ADD [Added]") < sql.indexOf("DECLARE @target"));
  assert(sql.includes("(0, N'Id'), (1, N'Added'), (2, N'Value')"));
  assert(sql.includes("ROLLBACK TRANSACTION"));
});
test("reordering supports column edits while append-only edits avoid rebuilding", () => {
  const result = buildTableStatements({ ...design, next: [{ ...column("Value"), dataType: "bigint" }, column("Id")] });
  assert.equal(result.error, "");
  assert(result.statements[0].includes("ALTER COLUMN"));
  const append = buildTableStatements({ ...design, next: [...design.previous, column("Added", "")] });
  assert.equal(append.error, "");
  assert(!append.statements.some((sql) => sql.includes("DROP TABLE")));
});
test("new tables use displayed order, unsupported existing-table reorder remains explicit", () => {
  const next = [column("Value"), column("Id")];
  assert.match(buildTableStatements({ ...design, engine: "postgres", next }).error, /PostgreSQL does not support/);
  const created = buildTableStatements({ ...design, creating: true, next });
  assert.equal(created.error, "");
  const sql = created.statements.find((statement) => statement.includes("CREATE TABLE"));
  assert(sql.indexOf("[Value]") < sql.indexOf("[Id]"));
});
test("MySQL existing and newly inserted columns can be reordered", () => {
  const result = buildTableStatements({ ...design, engine: "mysql", schema: "appdb", next: [column("Value"), column("Added", ""), column("Id")] });
  assert.equal(result.error, "");
  assert.deepEqual(result.mysqlOrder, ["Value", "Added", "Id"]);
  assert(result.statements.some((sql) => sql.includes("ADD `Added`")));
  assert(!result.statements.some((sql) => sql.includes("BEGIN TRANSACTION")));
});
test("MySQL reordering preserves complete definitions from SHOW CREATE TABLE", () => {
  const create = "CREATE TABLE `cache_locks` (\n"
    + "  `key` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'key, (id)',\n"
    + "  `owner` enum('a,b','c') NOT NULL DEFAULT 'a,b',\n"
    + "  `expiration` bigint unsigned NOT NULL DEFAULT 0,\n"
    + "  `computed` bigint GENERATED ALWAYS AS ((`expiration` + 1)) STORED,\n"
    + "  PRIMARY KEY (`key`)\n) ENGINE=InnoDB";
  const sql = reorderMysqlColumns("appdb", "cache_locks", ["key", "expiration", "owner", "computed"], create);
  assert(sql.includes("ALTER TABLE `appdb`.`cache_locks`"));
  assert(sql.includes("COMMENT 'key, (id)' FIRST"));
  assert(sql.includes("`expiration` bigint unsigned NOT NULL DEFAULT 0 AFTER `key`"));
  assert(sql.includes("`owner` enum('a,b','c') NOT NULL DEFAULT 'a,b' AFTER `expiration`"));
  assert(sql.includes("GENERATED ALWAYS AS ((`expiration` + 1)) STORED AFTER `owner`"));
  assert(!sql.includes("DROP"));
});
test("MySQL reordering validates metadata and handles escaped identifiers and comments", () => {
  const create = "CREATE TABLE `t` (`a``b` int NOT NULL, `c` varchar(50) COMMENT 'it\\'s, (ok)', KEY `k` (`c`))";
  const sql = reorderMysqlColumns("db`name", "t", ["c", "a`b"], create);
  assert(sql.includes("ALTER TABLE `db``name`.`t`"));
  assert(sql.includes("COMMENT 'it\\'s, (ok)' FIRST"));
  assert(sql.includes("`a``b` int NOT NULL AFTER `c`"));
  assert.throws(() => reorderMysqlColumns("db", "t", ["missing", "c"], create), /Table columns changed/);
  assert.throws(() => reorderMysqlColumns("db", "t", ["c", "c"], create), /Table columns changed/);
  assert.throws(() => reorderMysqlColumns("db", "t", ["c"], ""), /definitions could not be read/);
});
const { dropObjectSql } = load(resolve(root, "src/types.ts"));
const { copyText, selectionStats, localRows, inferType } = load(resolve(root, "src/sql/resultGrid.ts"));
const { resultsToJson, resultsToXlsx } = load(resolve(root, "src/export.ts"));
const results = {
  columns: ["n", "label", "label", "label_2"],
  rows: [["0", "سلام,\n\"x\"", "", "=1+1"], ["10", "O'Brien", "a|b", "9007199254740993"], [null, "other", null, ""]]
};
const numbers = { rows: [0,1,2], cols: [0] };

test("selection statistics ignore blanks, keep zero and avoid floating point rounding", () => {
  assert.deepEqual(selectionStats(results, numbers), {count:3, numbers:2, sum:"10", average:"5"});
  assert.equal(selectionStats(results, {rows:[0,2], cols:[2]}).average, "—");
  assert.equal(selectionStats({rows:[["9007199254740993.1"],["0.2"],["-1"]]}, numbers).sum, "9007199254740992.3");
  assert.equal(selectionStats({rows:[["1e-2"],["2e-2"],["0"]]}, numbers).average, "0.01");
});

test("sparse clipboard output does not leak adjacent cells and escapes delimiters", () => {
  const pick = { rows:[0,1], cols:[0,1,2], sparse:new Map([[0,new Set([1])],[1,new Set([0,2])]]) };
  assert.deepEqual(JSON.parse(copyText(results, pick, "JSON")), [{label:results.rows[0][1]}, {n:"10",label_2:"a|b"}]);
  assert.equal(copyText(results, pick, "CSV"), 'n,label,label_2\r\n,"سلام,\n""x""",\r\n10,,a|b');
  assert.ok(copyText(results, pick, "Markdown").includes("a\\|b"));
  assert.deepEqual(selectionStats(results,pick), {count:3,numbers:1,sum:"10",average:"10"});
});

test("mapped INSERT and C# preserve escaping, nulls and numeric values", () => {
  const pick = {rows:[1,2],cols:[0,1]};
  const map = {engine:"mssql",schema:"dbo",table:"a]b",names:["id","label"],types:["long","string"]};
  assert.throws(() => copyText(results,pick,"INSERT"));
  assert.throws(() => copyText(results,pick,"INSERT",{...map,table:""}));
  const sql = copyText(results,pick,"INSERT",map);
  assert.ok(sql.includes("[dbo].[a]]b] ([id], [label]) VALUES (N'10', N'O''Brien')"));
  assert.ok(sql.includes("VALUES (NULL, N'other')"));
  const cs = copyText(results,pick,"C# Object",map);
  assert.ok(cs.includes("(long?)10L") && cs.includes("(long?)null"));
  assert.equal(inferType(["001","2"]), "string");
});

test("numeric and chronological grid sorting is local, stable and composable", () => {
  const set = { rows:[["10","a","2026-03-01T04:00:00Z"],["2","abc","2026-03-01T05:00:00+03:30"],["12","b","2026-02-01"]] };
  assert.deepEqual(localRows(set, {1:"A"}, {col:0,dir:1}).map(r=>r[0]), ["2","10"]);
  assert.deepEqual(localRows(set, {1:"a",0:"1"}, null), [set.rows[0]]);
  assert.deepEqual(localRows(set, {}, {col:2,dir:1}).map(r=>r[0]), ["12","2","10"]);
  assert.equal(set.rows[0][0], "10");
});

test("multi-result exports name grids, preserve duplicate headers and never emit formula cells", () => {
  const sets = [results,{columns:[],rows:[]},results];
  const json = JSON.parse(resultsToJson(sets));
  assert.deepEqual(Object.keys(json), ["Results 1","Results 2"]);
  assert.equal(json["Results 1"][1].label_2_2, "9007199254740993");
  const book = new TextDecoder().decode(resultsToXlsx(sets));
  assert.ok(book.includes('name="Results 2"') && book.includes("<t>=1+1</t>") && !book.includes("<f>"));
  assert.throws(() => resultsToXlsx([{columns:["text"],rows:[["x".repeat(32768)]]}]), /JSON/);
});
const { executionRange } = load(resolve(root, "src/sql/statements.ts"));
const { callAt } = load(resolve(root, "src/sql/complete.ts"));

test("current SQL preserves quoted semicolons and separates SQL Server batches", () => {
  const sql = "SELECT ';' /* ; */;\r\n GO -- next\r\nSELECT [a;b], 2; -- ;";
  assert.equal(executionRange(sql, "mssql", 3, false).count, 2);
  assert.equal(executionRange("SELECT 1;\nSELECT 2;", "mssql", 9, true).sql, "SELECT 1;");
  assert.equal(executionRange(sql, "mssql", sql.indexOf("2;"), true).sql, "SELECT [a;b], 2;");
  assert.equal(executionRange("SELECT $$a;b$$;", "postgres", 0, false).count, 1);
  assert.equal(executionRange("CREATE PROC p AS BEGIN SELECT 1; SELECT 2; END", "mssql", 25, true).preview, true);
});

test("completion respects comments and the innermost SELECT alias", () => {
  assert.deepEqual(suggest("SELECT 1 -- SELECT x."), []);
  const local = { ...catalog, tables: [...catalog.tables, { schema: "dbo", name: "Other", kind: "table" }],
    columns: [...catalog.columns, { schema: "dbo", table: "Other", name: "OtherId", dataType: "int" }] };
  const sql = "SELECT e. FROM dbo.Events e WHERE EXISTS (SELECT e. FROM dbo.Other e)";
  assert.deepEqual(suggest(sql, local, sql.lastIndexOf("e.") + 2).map(i => i.label), ["OtherId"]);
  assert.deepEqual(suggest(sql, local, sql.indexOf("e.") + 2).map(i => i.label), ["LocalId"]);
});

test("join suggestions keep different FK paths separate and pair compound keys", () => {
  const sql = "SELECT * FROM dbo.Events e JOIN ";
  const foreignKeys = [["FK_A","dbo","Events","Id","dbo","Child","EventId"],
    ["FK_A","dbo","Events","Tenant","dbo","Child","Tenant"],
    ["FK_B","dbo","Events","Owner","dbo","Child","Id"]];
  const joins = suggest(sql, { ...catalog, foreignKeys }).filter(i => i.label.includes("FK_"));
  assert.equal(joins.length, 2);
  assert.equal(joins[0].insertText, "[dbo].[Child] ON [e].[Id] = [Child].[EventId] AND [e].[Tenant] = [Child].[Tenant]");
  assert.equal(suggest(sql).some(i => i.insertText.includes(" ON ")), false);
});

test("signature help ignores nested commas and quoted strings", () => {
  const { parameterDefaults } = load(resolve(root, "src/sql/complete.ts"));
  const defaults = parameterDefaults("CREATE PROC pay @p decimal(9,2) = 2.5, @s varchar(99) = 'a,b' AS SELECT @p");
  assert.deepEqual([...defaults], [["@p", "2.5"], ["@s", "'a,b'"]]);
  const source = { ...catalog, parameters: [["dbo","pay","1","amount","int",null],["dbo","pay","1","memo","text","'abc'"]] };
  for (const sql of ["EXEC dbo.pay 'a,b', ", "CALL dbo.pay(coalesce(1,2), "]) {
    const help = callAt(sql, sql.length, source);
    assert.equal(help.index, 1);
    assert.equal(help.candidates[0].parameters[1].label, "memo text = 'abc'");
  }
});
const { parsePastedColumns, columnErrors, compatibleTypes } = load(resolve(root, "src/sql/designerInput.ts"));
const { parseSearch, searchTargets, qualified, neighbors, profileKey } = load(resolve(root, "src/sql/explorer.ts"));

test("designer rejects cleared existing names instead of generating DROP", () => {
  const result = buildTableStatements({ ...design, next: [column("Id"), column("", "Value")] });
  assert.match(result.error, /empty names/);
  assert.deepEqual(result.statements, []);
});

test("spreadsheet paste keeps order and validates each row against existing names", () => {
  const input = "Name\tnvarchar(64)\tno\r\nPrice\tdecimal(8,2)\t1\r\n";
  const rows = parsePastedColumns("mssql", input, []);
  assert.deepEqual(rows.map(r => [r.name, r.nullable, r.error]), [["Name", false, ""], ["Price", true, ""]]);
  assert.equal(rows[0].length, 64);
  assert.equal(rows[1].scale, 2);
  assert.ok(parsePastedColumns("mssql", input, ["name"])[0].error);
  const bad = parsePastedColumns("mysql", "A\tint\tyes\na\tint\t0\nB\tvarchar(0)\t1\nC\tdate\tmaybe", []);
  assert.ok(bad.every(row => row.error));
});

test("designer validates type limits and ordered relationship mappings", () => {
  const fields = [{ ...column("A"), dataType: "nvarchar", length: 4001 },
    { ...column("B"), dataType: "decimal", precision: 3, scale: 4 }];
  assert.ok(columnErrors("mssql", fields).every(Boolean));
  assert.ok(compatibleTypes("int4", "integer"));
  assert.ok(!compatibleTypes("bigint", "varchar(30)"));
  const bad = buildTableStatements({ ...design, next: design.previous, nextRelations: [
    { name: "FK", columns: ["Id","Value"], refSchema: "dbo", refTable: "Other", refColumns: ["id","id"] }
  ] });
  assert.match(bad.error, /more than once/);
});

test("explorer typed queries respect database and server scope", () => {
  const a = { id: "1", profileId: "alice", database: "db", databases: ["db", "other"] };
  const b = { ...a, id: "2", profileId: "bob" };
  const current = { connectionId: a.id, database: "other" };
  assert.deepEqual(parseSearch("sp:Payment"), { kind: "procedure", term: "payment" });
  assert.equal(parseSearch("unknown:x"), null);
  assert.deepEqual(searchTargets([a,b], current, "database"), [{ connection: a, database: "other" }]);
  assert.equal(searchTargets([a,b], current, "server").length, 2);
  assert.equal(searchTargets([a,b], current, "all").length, 4);
  assert.notEqual(profileKey(a), profileKey(b));
});

test("explorer quotes drops and traverses direct dependencies without self loops", () => {
  const a = { kind: "table", schema: "dbo", name: "T]" };
  const b = { kind: "view", schema: "dbo", name: "V" };
  assert.equal(qualified({connection:{engine:"mssql"}, object:a, column:"Key"}), "[dbo].[T]]].[Key]");
  const edges = [["dbo","V","V","dbo","T]","U"], ["dbo","V","V","dbo","V","V"]];
  assert.deepEqual(neighbors(edges, [a,b], a, false), [b]);
  assert.deepEqual(neighbors(edges, [a,b], b, true), [a]);
});
test("drop statements qualify and escape table and procedure identifiers", () => {
  const table = { kind: "table", schema: "Ex]am", name: "Qu]iz" };
  assert.equal(dropObjectSql("mssql", "Academy", table), "DROP TABLE [Ex]]am].[Qu]]iz];");
  const procedure = { kind: "procedure", schema: "public", name: 'Get"Quiz' };
  assert.equal(dropObjectSql("postgres", "Academy", procedure), 'DROP PROCEDURE "public"."Get""Quiz";');
  assert.equal(dropObjectSql("mysql", "A`B", procedure), 'DROP PROCEDURE `A``B`.`Get"Quiz`;');
  assert.equal(dropObjectSql("mssql", "Academy", procedure), 'DROP PROCEDURE [public].[Get"Quiz];');
});
test("drop rejects unsupported kinds and ambiguous targets", () => {
  const object = { kind: "table", schema: "dbo", name: "Quiz" };
  for (const change of [{ kind: "view" }, { schema: "" }, { name: "Quiz\nGO\n" }]) {
    assert.throws(() => dropObjectSql("mssql", "Academy", { ...object, ...change }));
  }
});

test("DBML note and indexes columns are not metadata blocks", () => {
  const { parseDbml } = load(resolve(root, "src/sql/dbml.ts"));
  const model = parseDbml("Table items {\n note text\n indexes integer\n Note: 'description'\n}");
  assert.deepEqual(model.tables[0].columns.map(c => c.name), ["note", "indexes"]);
});

const { compareSchema } = load(resolve(root, "src/sql/schemaCompare.ts"));
test("schema comparison separates FK changes, missing metadata and direction", () => {
  const entry = { schema: "dbo", name: "items", kind: "table", definition: { columns: [{ name: "id", dataType: "int", primaryKey: true, nullable: false }], foreignKeys: [] } };
  const fk = { ...entry, definition: { ...entry.definition, foreignKeys: [["fk", "id", "dbo", "parent", "id"]] } };
  const status = (a, b, ignore = false) => compareSchema("mssql", a, b, ignore)[0].status;
  assert.equal(status([entry], [fk]), "Different");
  assert.equal(status([entry], [fk], true), "Equal");
  assert.equal(status([entry], []), "Source only");
  assert.equal(status([], [entry]), "Target only");
  assert.equal(status([entry], [{ ...entry, definition: { error: "Denied" } }]), "Unknown");
  assert.throws(() => compareSchema("postgres", [entry, entry], [], false), /Ambiguous/);
});

const { compareRows, syncPlan, verifyRows } = load(resolve(root, "src/sql/dataCompare.ts"));
const mapping = ["org", "id", "value"].map((source,i) => ({ source, target: source, key: i < 2 }));
test("data comparison preserves composite keys, NULL, empty text and case", () => {
  const values = [null, "", "0", "a", "A"];
  const rows = values.map((v,i) => ["1", String(i), v]);
  const diff = compareRows(rows, rows.map((r,i) => [...r.slice(0,2),values[(i+1)%5]]), mapping);
  assert.equal(diff.filter(d => d.status === "Update").length, 5);
  assert.throws(() => compareRows([rows[0],rows[0]], [], mapping), /Duplicate/);
  assert.throws(() => compareRows([], [[null,"1",""]], mapping), /NULL/);
  assert.throws(() => compareRows([], [], []), /key/);
});
test("sync emits only selected changes and verifies untouched rows", () => {
  const a = [["a","1","O'Brien"],["b","1",null]], b = [["a","1","old"],["c","2","keep"]];
  const diff = compareRows(a,b,mapping);
  const selected = diff.filter(d => d.status !== "Delete");
  const sql = syncPlan("postgres", '"items"', mapping, selected);
  assert.equal(sql.length,2);
  assert.match(sql[0], /^INSERT.*NULL/);
  assert.match(sql[1], /O''Brien.*WHERE "org".*AND "id"/);
  const keys = new Set(selected.map(d => d.key));
  verifyRows(diff, compareRows(a,[...a,b[1]],mapping),keys);
  assert.throws(() => verifyRows(diff,compareRows(a,a,mapping),keys), /differs/);
});

test("assistant metadata warns rather than silently dropping columns", () => {
  const { schemaText } = load(resolve(root, "src/ask.ts"));
  const cols = Array.from({ length: 25 }, (_, i) => ({ schema: "dbo", table: "items", name: "c" + i, dataType: "int" }));
  assert.equal(schemaText(cols).truncated, true);
  assert.equal(schemaText([cols[2]]).text, "dbo.items(c2 int)");
  assert.equal(schemaText([]).text, "");
});

const { assistantPrompt, isDotNet } = load(resolve(root, "src/ask.ts"));
test("assistant scopes selection and ignores unrelated editor content", () => {
  assert.throws(() => assistantPrompt("fix", "", "", 1), /Select SQL/);
  assert.match(assistantPrompt("fix", "error", "SELECT x", 7), /line 7:\nSELECT x/);
  assert.doesNotMatch(assistantPrompt("draft", "count rows", "private SQL", 1), /private SQL/);
  assert.throws(() => assistantPrompt("data", "", "", 1, 0), /positive/);
  assert.match(assistantPrompt("data", "", "", 1, 12), /Rows per table: 12/);
  assert.throws(() => assistantPrompt("explain", "", "x".repeat(4001), 1), /4,000/);
});
test("assistant separates .NET output and includes reviewed naming", () => {
  for (const task of ["entity", "dto", "linq"]) {
    assert.equal(isDotNet(task), true);
    assert.match(assistantPrompt(task, "", "SELECT 1", 1, 1, "Example.Models", "Order"), /Example.Models; type: Order/);
  }
  assert.equal(isDotNet("index"), false);
});

const { sessions, waitChain, historyMetrics, cacheMetrics } = load(resolve(root, "src/sql/monitor.ts"));
test("session identity survives refresh but not ID reuse and wait cycles terminate", () => {
  const rows = [["1","start","a","db","wait","50","2"],["1","start","a","db","wait","50","3"],["2","b","b","db","wait",null,"1"],["3","c","c","db","idle",null,null]];
  const all = sessions(rows);
  assert.deepEqual(all[0].blockers, ["2","3"]);
  assert.equal(waitChain(all, all[0]).length, 3);
  assert.equal(all[2].wait, null);
  assert.equal(all[0].identity, sessions(rows)[0].identity);
  assert.notEqual(all[0].identity, sessions([["1","later"]])[0].identity);
  assert.equal(sessions([["1",null]])[0].identity, "");
});
test("performance samples respect window, privacy, missing and zero counters", () => {
  const rows = [0,1,2].map(id => ({ id, sql: "private", createdAt: new Date(id*1000).toISOString(), elapsedMs: 42 }));
  const items = historyMetrics(rows, 1000, false);
  assert.equal(items.length, 2);
  assert.equal(items[0].count, 2);
  assert.equal(items[0].text, "");
  assert.equal(items[0].cpu, null);
  const [sample] = cacheMetrics([["plan","1","2","4","5","0",null,null]], 5000, 1000);
  assert.equal(sample.cpu, 0);
  assert.equal(sample.reads, null);
  assert.equal(sample.time, 3000);
});

const { saveTemplate } = load(resolve(root, "src/sql/templates.ts"));
test("custom snippets reserve shortcuts per engine and retain Tab stops", () => {
  const item = { engine:"mysql", label:"myselect", detail:"custom", insertText:"SELECT ${1:column} FROM ${2:table}" };
  const saved = saveTemplate([], -1, item);
  assert.throws(() => saveTemplate(saved,-1,{...item,label:"MYSELECT"}), /already/);
  assert.throws(() => saveTemplate([], -1,{...item,label:"sel"}), /already/);
  assert.equal(saveTemplate(saved,-1,{...item,engine:"postgres"}).length,2);
  assert.equal(saveTemplate(saved,0,{...item,detail:"updated"})[0].insertText,item.insertText);
});
const { generateClass, clrType, propertyName } = load(resolve(root,"src/sql/csharp.ts"));
test("local C# mappings preserve original types, composite keys, nullable values and DTO isolation", () => {
  const columns = ["tenant_id","class","price","note"].map((name,i) => {
    const dataType = ["integer","integer","decimal(18,2)","varchar(42)"][i];
    return { name,property:propertyName(name),dataType,primaryKey:i<2,nullable:i>1,clr:clrType("postgres",dataType) };
  });
  const render = (items,entity=true) => generateClass("sales","order","Order","Sample.Models",entity,true,items);
  const code = render(columns);
  assert.match(code,/Order = 1/);
  assert.match(code,/decimal\(18,2\)/);
  assert.match(code,/decimal\? @Price/);
  assert.match(code,/MaxLength\(42\)/);
  assert.doesNotMatch(render(columns,false),/Column\(|\[Key\]/);
  assert.throws(()=>render([...columns,columns[0]]),/conflicting/);
  assert.throws(()=>render([{...columns[0],clr:""}]),/Choose/);
});

const { renderDocumentation, signatureSql } = load(resolve(root, "src/sql/documentation.ts"));
test("documentation escapes multilingual metadata and isolates duplicate names without row data", () => {
  const items = ["a","b"].map(schema => ({
    object: { schema, name: "items", kind: "table", rowCount: 123456, password: "NEVER_EXPORT" },
    sections: [{ title: "Comments", headings: ["Description"], rows: [["توضیح <script>alert(1)</script>"]] },
      { title: "Indexes", headings: [], rows: null }],
  }));
  const html = renderDocumentation("PostgreSQL", "A&B", items, "2026-01-01");
  assert.match(html, /توضیح &lt;script&gt;/);
  assert.match(html, /A&amp;B/);
  assert.doesNotMatch(html, /<script>|123456|NEVER_EXPORT/);
  assert.match(html, /Unavailable/);
  for (const i of [0,1]) {
    assert.ok(html.includes('href="#object-' + i + '"'));
    assert.equal(html.split('id="object-' + i + '"').length,2);
  }
});
test("routine documentation requests signatures, never bodies or parameter defaults", () => {
  for (const engine of ["mssql","postgres","mysql"]) {
    const sql = signatureSql(engine, "db", { schema:"sales", name:"o'brien", kind:"procedure" });
    assert.match(sql, /o''brien/);
    assert.doesNotMatch(sql, /routine_definition|parameter_default|prosrc/i);
  }
});

const { maskResults } = load(resolve(root, "src/sql/masking.ts"));
test("column masking covers aliases, duplicate columns, short values, NULL and empty values", () => {
  const values = ["1", "", null, "۰۹۱۲", "x\\ny"];
  const sets = [{columns:["Phone","id","PHONE"], rows:values.map(v=>[v,"keep",v])}];
  const result = maskResults(sets, ["phone"]);
  for (const row of result[0].rows) assert.deepEqual(row, ["••••","keep","••••"]);
  assert.equal(sets[0].rows[0][0], "1");
  assert.equal(maskResults(sets, []), sets);
  assert.deepEqual(maskResults(sets, null), []);
  assert.deepEqual(maskResults([{columns:["id"],rows:[["raw","extra"]]}],["phone"])[0].rows, [["••••"]]);
});
