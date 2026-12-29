import { DiffEditor } from "@monaco-editor/react";
import { useState } from "react";
import { listAllColumns, listColumns, loadSettings } from "../api";
import { assistantPrompt, assistantTasks, isDotNet, usesSelection, schemaText, type AssistantTask } from "../ask";
import { engineLabel, errorText, type AskReply, type ColumnRef, type Connection } from "../types";

type Selection = { text: string; line: number; replace: (sql: string) => void };
type Review = { selection?: Selection; provider: string; baseUrl: string; model: string; schema: string; question: string };
type Props = {
  width: number;
  connection?: Connection | null;
  database: string;
  onClose: () => void;
  capture: () => Selection | undefined;
  onOpen: (sql: string) => void;
  onAsk: (review: Review) => Promise<AskReply>;
};

export function AskDialog({ width, connection, database, capture, onOpen, onClose, onAsk }: Props) {
  const [task, setTask] = useState<AssistantTask>("draft");
  const [reply, setReply] = useState<AskReply>();
  const [count, setCount] = useState(10);
  const [namespace, setNamespace] = useState("App.Models");
  const [name, setName] = useState("Result");
  function discard() { setReply(undefined); setReview(undefined); setError(""); }
  const [question, setQuestion] = useState("");
  const [columns, setColumns] = useState<ColumnRef[]>([]);
  const [selected, setSelected] = useState(new Set<number>());
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const target = connection && !connection.offline && database ? connection : null;
  const tables = new Map<string, number[]>();
  columns.forEach((c, i) => {
    const key = JSON.stringify([c.schema, c.table]);
    if (!tables.has(key)) tables.set(key, []);
    tables.get(key)!.push(i);
  });

  async function run(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); }
    catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function prepare() {
    if (!target) return;
    const selection = usesSelection(task) ? capture() : undefined;
    const prompt = assistantPrompt(task, question, selection?.text ?? "", selection?.line ?? 1, count, namespace, name);
    const approved = columns.filter((_, i) => selected.has(i));
    if (["procedure", "data", "entity", "dto"].includes(task) && !approved.length)
      throw new Error("Choose the required tables and columns before previewing.");
    const { aiProvider: provider, aiBaseUrl: baseUrl, aiModel: model } = await loadSettings();
    if (schemaText(approved).truncated) throw new Error("Select fewer columns (24 per table, 80 tables).");
    const enriched: ColumnRef[] = [];
    for (const ids of tables.values()) {
      const allowed = ids.filter(i => selected.has(i));
      if (!allowed.length) continue;
      const first = columns[allowed[0]];
      const info = await listColumns(target.id, database, first.schema, first.table);
      for (const i of allowed) {
        const c = columns[i];
        const meta = info.find(m => m.name === c.name);
        if (!meta) throw new Error("Schema changed. Reload metadata.");
        enriched.push({ ...c, dataType: meta.dataType + (meta.nullable ? " NULL" : " NOT NULL") + (meta.primaryKey ? " PK" : "") });
      }
    }
    const schema = schemaText(enriched);
    if (schema.truncated) throw new Error("Too much metadata. Select fewer columns.");
    setReview({ provider, baseUrl, model, schema: schema.text, question: prompt, selection });
  }
  return <aside className="ai-pane" style={{ width }} aria-label="AI">
    <div className="ai-caption">AI<button className="icon-btn" title="Close" disabled={busy} onClick={onClose}>×</button></div>
    <div className="ai-body" style={{ overflow: "auto", overflowWrap: "anywhere" }}>
      {!target ? <p>Select a connected query, table designer or database details tab first.</p> : <>
        <strong>{target.name} · {target.username}@{target.host}:{target.port} / {database}</strong>
        {target.environment === "Production" && <strong role="alert">Production target — review all SQL before use.</strong>}
        {reply && review ? <>
          <strong>{assistantTasks[task][0]} · {isDotNet(task) ? "C# only" : "Not executed"}</strong>
          <p style={{ userSelect: "text", whiteSpace: "pre-wrap" }}>{reply.note}</p>
          {review.selection && !isDotNet(task) && task !== "explain" ?
            <DiffEditor height="320px" language="sql" original={review.selection.text} modified={reply.sql}
              options={{ readOnly: true, renderSideBySide: false, minimap: { enabled: false }, automaticLayout: true }} /> :
            <textarea aria-label="Assistant result" readOnly style={{ minHeight: 200, fontFamily: "var(--mono)" }} value={reply.sql} />}
          {!isDotNet(task) && /\b(drop|delete|update|truncate|alter|insert|create)\b/i.test(reply.sql) &&
            <strong role="alert">May modify data or schema. Review before running.</strong>}
          <div className="ai-actions" style={{ flexWrap: "wrap" }}>
            <button onClick={discard}>Reject</button>
            <button disabled={busy} onClick={() => void run(() => navigator.clipboard.writeText(reply.sql))}>Copy {isDotNet(task) ? "C#" : "SQL"}</button>
            {!isDotNet(task) && <button onClick={() => { discard(); onOpen(reply.sql); }}>New query tab</button>}
            {review.selection && (task === "fix" || task === "optimize") &&
              <button onClick={() => void run(async () => { review.selection!.replace(reply.sql); discard(); })}>Replace reviewed range</button>}
          </div>
        </> : review ? <>
          <p>{review.provider === "codex" ? "Codex CLI · configured CLI model and account" :
            (review.baseUrl || "https://api.openai.com/v1") + " · " + (review.model || "gpt-4o-mini")}</p>
          <label htmlFor="ask-review">Data to send</label>
          <textarea id="ask-review" readOnly style={{ minHeight: 180, width: "100%" }}
            value={"Engine: " + engineLabel(target.engine) + "\nDatabase: " + database + "\nSchema:\n" +
              (review.schema || "(no tables loaded)") + "\n\nQuestion:\n" + review.question} />
          <p>Check for sensitive text. Output is for review only.</p>
          <div className="ai-actions">
            <button disabled={busy} onClick={() => setReview(undefined)}>Back</button>
            <button className="default" disabled={busy} onClick={() => void run(async () => {
              setReply(await onAsk(review));
            })}>{busy ? "Drafting…" : "Confirm and send"}</button>
          </div>
        </> : <>
          <label>Action
            <select value={task} disabled={busy} style={{ width: "100%" }} onChange={e => setTask(e.target.value as AssistantTask)}>
              {Object.entries(assistantTasks).map(([id, [label]]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          {usesSelection(task) && <p>Only the selected SQL is included. Add any relevant error or plan below.</p>}
          {task === "data" && <label>Rows per table <input type="number" min={1} value={count} disabled={busy} onChange={e => setCount(Number(e.target.value))} /></label>}
          {isDotNet(task) && <>
            <label>Namespace <input disabled={busy} value={namespace} onChange={e => setNamespace(e.target.value)} /></label>
            <label>Type name <input disabled={busy} value={name} onChange={e => setName(e.target.value)} /></label>
          </>}
          <label htmlFor="ask-question">{task === "draft" ? "Question" : "Additional instructions (optional)"}</label>
          <textarea id="ask-question" className="ask-question" value={question} autoFocus disabled={busy}
            maxLength={4000} placeholder="Describe the query you need" onChange={e => setQuestion(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void run(prepare); }
            }} />
          <p>No metadata is selected by default. Loading names does not contact the model.</p>
          <button disabled={busy} onClick={() => void run(async () => {
            setSelected(new Set()); setColumns(await listAllColumns(target.id, database));
          })}>{columns.length ? "Reload metadata" : "Choose tables and columns"}</button>
          <div style={{ maxHeight: "32vh", overflow: "auto" }}>
            {[...tables].map(([key, ids]) => {
              const c = columns[ids[0]];
              return <details key={key}><summary>{[c.schema, c.table].filter(Boolean).join(".")} ({ids.filter(i => selected.has(i)).length}/{ids.length})</summary>
                {ids.map(i => <label key={i} style={{ display: "block" }}>
                  <input type="checkbox" disabled={busy} checked={selected.has(i)} onChange={e => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(i); else next.delete(i);
                    setSelected(next);
                  }} /> {columns[i].name} · {columns[i].dataType}
                </label>)}
              </details>;
            })}
          </div>
          <button className="default" disabled={busy || (task === "draft" && !question.trim())} onClick={() => void run(prepare)}>Preview request</button>
        </>}
      </>}
      {error && <div role="alert" className="dialog-error">{error}</div>}
    </div>
  </aside>;
}
