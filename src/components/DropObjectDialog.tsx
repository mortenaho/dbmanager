import { useRef, useState } from "react";
import { dropObjectSql, errorText, type Connection, type DbObject } from "../types";

export type DropTarget = { connection: Connection; database: string; object: DbObject };

export function DropObjectDialog({ target, onCancel, onConfirm }: {
  target: DropTarget;
  onCancel: () => void;
  onConfirm: (sql: string) => Promise<void>;
}) {
  const { connection, database, object } = target;
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const table = object.kind === "table";
  const submitting = useRef(false);
  const ready = !busy && confirmation === object.name && confirmation.length > 0;
  async function submit() {
    if (!ready || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      await onConfirm(dropObjectSql(connection.engine, database, object));
    } catch (reason) {
      setError(errorText(reason));
      setConfirmation("");
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="overlay" onKeyDown={event => {
      if (event.key === "Escape" && !busy) onCancel();
    }}>
      <div className="dialog drop-dialog" role="alertdialog" aria-modal="true" aria-labelledby="drop-title">
        <div className="dialog-title" id="drop-title">Delete {table ? "Table" : "Stored Procedure"}</div>
        <div className="dialog-body">
          <div>{connection.environment || "Unspecified"} / {connection.name} / {connection.username}@{connection.host}:{connection.port} / {database}</div>
          <strong>{connection.engine !== "mysql" && object.schema + "."}{object.name}</strong>
          <p>{table ? "This deletes the table and all its data." : "This deletes the stored procedure."} This action cannot be undone in DB Manager.</p>
          <label htmlFor="drop-name">Type <b>{object.name}</b> to confirm deletion.</label>
          <input id="drop-name" autoFocus autoComplete="off" disabled={busy} value={confirmation}
            onChange={event => setConfirmation(event.target.value)} />
          {error && <div role="alert" className="dialog-error" style={{ userSelect: "text" }}>{error}</div>}
        </div>
        <div className="dialog-actions">
          <button disabled={busy} onClick={onCancel}>Cancel</button>
          <button className="danger" disabled={!ready} onClick={() => void submit()}>{busy ? "Deleting..." : "Delete"}</button>
        </div>
      </div>
    </div>
  );
}
