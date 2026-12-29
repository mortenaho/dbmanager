import { useState } from "react";
import { errorText } from "../types";

export function MaskingDialog({ names, columns, save, close }: {
  names: string[]; columns: string[]; save: (values: string[]) => Promise<void>; close: () => void;
}) {
  const [values, setValues] = useState(names);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choices = [...new Set([...values, ...columns])];
  async function apply() {
    setBusy(true);
    try { await save(values); close(); }
    catch (reason) { setError(errorText(reason)); setBusy(false); }
  }
  return <div className="overlay front" onKeyDown={e => {
    e.stopPropagation();
    if (e.key === "Escape" && !busy) close();
  }}>
    <section className="dialog" role="dialog" aria-modal="true" aria-label="Data Masking">
      <div className="dialog-title">Data Masking</div>
      <div className="dialog-body">
        <p>Hide matching result column labels across all connections, ignoring case. Include aliases explicitly. This does not change database values or restrict database access.</p>
        <p>Grid, cell details, copy and exports: <code>09123456789 → •••• · 7 → •••• · NULL → ••••</code></p>
        <form onSubmit={e => {
          e.preventDefault();
          if (!busy && name.trim()) { setValues([...new Set([...values, name.trim()])]); setName(""); }
        }}>
          <input autoFocus aria-label="Result column label" placeholder="Column or alias" disabled={busy} value={name} onChange={e => setName(e.target.value)} />
          <button disabled={busy || !name.trim()}>Add</button>
        </form>
        <div style={{ maxHeight: "24vh", overflow: "auto" }}>
          {choices.map(label => <label key={label} style={{ display: "block", padding: 4 }}>
            <input type="checkbox" disabled={busy} checked={values.includes(label)}
              onChange={e => setValues(e.target.checked ? [...values,label] : values.filter(v => v !== label))} /> {label}
          </label>)}
        </div>
        <p>While active, history results are not cached. History, AI, data comparison, script generation, backups and performance monitoring are unavailable. Existing history and recovery backups are not erased.</p>
        <p>SQL editor text and other column names are not masked.</p>
        {error && <div role="alert">{error}</div>}
      </div>
      <div className="dialog-actions">
        <button disabled={busy} onClick={() => setValues([])}>Clear selection</button>
        <button disabled={busy || !!name.trim()} className="default" onClick={() => void apply()}>{values.length ? "Apply masking" : "Disable masking"}</button>
        <button disabled={busy} onClick={close}>Cancel</button>
      </div>
    </section>
  </div>;
}
