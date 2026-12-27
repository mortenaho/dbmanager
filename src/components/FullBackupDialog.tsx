import { useState } from "react";
import { fullBackup } from "../api";
import { errorText } from "../types";

export function FullBackupDialog(props: {
  connectionId: string;
  database: string;
  server: string;
  onCancel: () => void;
  onCompleted: (path: string) => void;
}) {
  const [path, setPath] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    const target = path.trim();
    if (!/^(?:[a-z]:[\\/]|\\\\[^\\]+\\|\/).+\.bak$/i.test(target)) {
      setError("Enter a server file path ending in .bak.");
      return;
    }
    if (!window.confirm("Create a copy-only full backup of " + props.server + " / " + props.database + " on the server at " + target + "?")) return;
    setBusy(true);
    setError("");
    try {
      await fullBackup(props.connectionId, props.database, target);
      setSaved(target);
      setBusy(false);
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
    }
  }

  if (saved) return <div className="overlay"><section role="dialog" aria-label="Backup completed" className="dialog small">
    <div className="dialog-body">Backup completed on {props.server}<input aria-label="Backup path" readOnly autoFocus value={saved} onFocus={e => e.target.select()} /></div>
    <div className="dialog-actions"><button onClick={() => props.onCompleted(saved)}>Done</button></div>
  </section></div>;

  return (
    <div className="overlay" onMouseDown={() => !busy && props.onCancel()}>
      <form className="dialog small" onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="dialog-title">Full Backup (.bak) · {props.database}</div>
        <div className="dialog-body">
          <p>The file is created on the SQL Server host <strong>{props.server}</strong>, not as a local SQL script. Enter a full path in an existing folder that SQL Server can write to.</p>
          <div className="field">
            <label htmlFor="backup-path">Server backup file path</label>
            <input id="backup-path" autoFocus value={path} disabled={busy}
              placeholder={"C:\\Backup\\" + props.database + ".bak or /var/opt/mssql/backup/" + props.database + ".bak"}
              onChange={(event) => setPath(event.target.value)} />
          </div>
          <p>Creates a copy-only full backup. Existing backup sets in the file are preserved.</p>
          {error ? <div className="dialog-error">{error}</div> : null}
        </div>
        <div className="dialog-actions">
          <button type="submit" className="default" disabled={busy}>{busy ? "Backing up..." : "Back Up"}</button>
          <button type="button" disabled={busy} onClick={props.onCancel}>Cancel</button>
        </div>
      </form>
    </div>
  );
}
