import { useState } from "react";
import { listAllColumns, loadSettings } from "../api";
import { schemaText } from "../ask";
import { engineLabel, errorText, type ColumnRef, type Connection } from "../types";

type Review = { provider: string; baseUrl: string; model: string; schema: string; question: string };
type Props = {
  width: number;
  connection?: Connection | null;
  database: string;
  onClose: () => void;
  onAsk: (review: Review) => Promise<void>;
};

export function AskDialog({ width, connection, database, onClose, onAsk }: Props) {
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
    if (!target || !question.trim()) return;
    const { aiProvider: provider, aiBaseUrl: baseUrl, aiModel: model } = await loadSettings();
    const schema = schemaText(columns.filter((_, i) => selected.has(i)));
    if (schema.truncated) throw new Error("Too much metadata. Select fewer columns (24 per table, 80 tables).");
    setReview({ provider, baseUrl, model, schema: schema.text, question: question.trim() });
  }
  return <aside className="ai-pane" style={{ width }} aria-label="AI">
    <div className="ai-caption">AI<button className="icon-btn" title="Close" disabled={busy} onClick={onClose}>×</button></div>
    <div className="ai-body" style={{ overflow: "auto", overflowWrap: "anywhere" }}>
      {!target ? <p>Select a connected query, table designer or database details tab first.</p> : <>
        <strong>{target.name} · {target.username}@{target.host}:{target.port} / {database}</strong>
        {review ? <>
          <p>{review.provider === "codex" ? "Codex CLI · configured CLI model and account" :
            (review.baseUrl || "https://api.openai.com/v1") + " · " + (review.model || "gpt-4o-mini")}</p>
          <label htmlFor="ask-review">Data to send</label>
          <textarea id="ask-review" readOnly style={{ minHeight: 180, width: "100%" }}
            value={"Engine: " + engineLabel(target.engine) + "\nDatabase: " + database + "\nSchema:\n" +
              (review.schema || "(no tables loaded)") + "\n\nQuestion:\n" + review.question} />
          <p>Check for sensitive text. The SQL draft will not run automatically.</p>
          <div className="ai-actions">
            <button disabled={busy} onClick={() => setReview(undefined)}>Back</button>
            <button className="default" disabled={busy} onClick={() => void run(async () => {
              setReview(undefined); await onAsk(review);
            })}>{busy ? "Drafting…" : "Confirm and send"}</button>
          </div>
        </> : <>
          <label htmlFor="ask-question">Question</label>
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
          <button className="default" disabled={busy || !question.trim()} onClick={() => void run(prepare)}>Preview request</button>
        </>}
      </>}
      {error && <div role="alert" className="dialog-error">{error}</div>}
    </div>
  </aside>;
}
