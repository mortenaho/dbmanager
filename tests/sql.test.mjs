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
