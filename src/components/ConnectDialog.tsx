import { useEffect, useState } from "react";
import { deleteProfile, loadProfiles, organizeProfiles, testConnection } from "../api";
import { defaultPort, engineLabel, environments, type Environment, errorText, type ConnectPayload, type EngineKind, type Profile } from "../types";
import { ConnectIcon, DeleteIcon } from "./Icons";

type Props = {
  selectedId?: string | null;
  initialError?: string;
  onProfilesChanged: (profiles: Profile[]) => void;
  onCancel: () => void;
  onConnect: (payload: ConnectPayload, profile: Profile) => Promise<void>;
};

const engines: EngineKind[] = ["mssql", "postgres", "mysql"];

function emptyForm(engine: EngineKind = "mssql"): ConnectPayload & { rememberPassword: boolean; name: string; environment: Environment; folder: string } {
  return {
    engine,
    folder: "",
    environment: "Unspecified",
    readOnly: false,
    name: "",
    host: "localhost",
    port: defaultPort(engine),
    username: engine === "postgres" ? "postgres" : engine === "mysql" ? "root" : "sa",
    password: "",
    windowsAuth: false,
    database: "",
    trustCert: true,
    encrypt: engine === "mssql",
    ssl: false,
    rememberPassword: false,
  };
}

export function ConnectDialog({ selectedId, initialError = "", onCancel, onConnect, onProfilesChanged }: Props) {
  const [form, setForm] = useState(emptyForm);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [favoritesOnly, setFavoritesOnly] = useState(() => localStorage.getItem("dbm.favoritesOnly") === "1");
  const [profileId, setProfileId] = useState("");
  const [error, setError] = useState(initialError);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ form: typeof form; success: boolean; message: string } | null>(null);

  useEffect(() => {
    let cancel = false;
    loadProfiles()
      .then((items) => {
        if (cancel) return;
        setProfiles(items);
        if (selectedId === null) return;
        const chosen = selectedId ? items.find(item => item.id === selectedId)
          : items.find(item => !favoritesOnly || item.favorite);
        if (!chosen) return;
        setProfileId(chosen.id);
        setForm(formFromProfile(chosen));
      })
      .catch((reason) => {
        if (!cancel) setError(errorText(reason));
      });
    return () => {
      cancel = true;
    };
  }, [selectedId]);

  function update<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function changeEngine(engine: EngineKind) {
    setForm((current) => ({
      ...current,
      engine,
      windowsAuth: false,
      port: defaultPort(engine),
      username:
        current.username === "sa" || current.username === "postgres" || current.username === "root"
          ? engine === "postgres"
            ? "postgres"
            : engine === "mysql"
              ? "root"
              : "sa"
          : current.username,
      encrypt: engine === "mssql",
      ssl: false,
    }));
  }

  function applyProfile(id: string) {
    setProfileId(id);
    const profile = profiles.find((item) => item.id === id);
    setForm(profile ? formFromProfile(profile) : emptyForm());
  }

  function formFromProfile(profile: Profile) {
    return {
      engine: profile.engine,
      environment: profile.environment || "Unspecified" as Environment,
      folder: profile.folder || "",
      readOnly: profile.readOnly ?? false,
      name: profile.name,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      password: "",
      windowsAuth: profile.windowsAuth ?? false,
      database: profile.database,
      trustCert: profile.trustCert,
      encrypt: profile.encrypt,
      ssl: profile.ssl,
      rememberPassword: profile.rememberPassword,
    };
  }

  async function removeProfile() {
<<<<<<< HEAD
    if (!profileId || busy) return;
    setBusy(true);
=======
    if (!profileId) return;
>>>>>>> ecb9b8245b8e6328f03fc642d45a5bfe77bcb0f0
    try {
      await deleteProfile(profileId);
    } catch (reason) {
      setError(errorText(reason));
      return;
<<<<<<< HEAD
    } finally {
      setBusy(false);
=======
>>>>>>> ecb9b8245b8e6328f03fc642d45a5bfe77bcb0f0
    }
    const next = profiles.filter(item => item.id !== profileId);
    setProfiles(next);
    onProfilesChanged(next);
    applyProfile("");
  }

  const chosen = profiles.find(p => p.id === profileId);
  const folders = [...new Set(profiles.map(p => p.folder || "").filter(Boolean))].sort();
  const ordered = profiles.filter(p => !favoritesOnly || p.favorite || p.id === profileId)
    .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || (a.folder || "").localeCompare(b.folder || ""));

  async function organize(changes: Profile[]) {
    setBusy(true);
    setError("");
    try {
      const next = await organizeProfiles(changes);
      setProfiles(next);
      onProfilesChanged(next);
      const updated = next.find(p => p.id === profileId);
<<<<<<< HEAD
      if (updated && favoritesOnly && !updated.favorite) applyProfile("");
      else if (updated && updated.folder !== chosen?.folder) update("folder", updated.folder || "");
=======
      if (updated && updated.folder !== chosen?.folder) update("folder", updated.folder || "");
>>>>>>> ecb9b8245b8e6328f03fc642d45a5bfe77bcb0f0
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  function duplicate() {
    if (!chosen) return;
    let suffix = 1;
    let name = chosen.name + " (copy)";
<<<<<<< HEAD
    while (profiles.some(p => (p.folder || "").toLowerCase() === (chosen.folder || "").toLowerCase()
      && p.name.trim().toLowerCase() === name.toLowerCase())) {
=======
    while (profiles.some(p => p.folder === chosen.folder && p.name === name)) {
>>>>>>> ecb9b8245b8e6328f03fc642d45a5bfe77bcb0f0
      name = chosen.name + " (copy " + (++suffix) + ")";
    }
    setProfileId("");
    setForm({ ...formFromProfile(chosen), name, password: "", rememberPassword: false });
    setError("");
  }

  const savedPassword = !form.windowsAuth && profiles.some(item => item.id === profileId && item.rememberPassword);

  function connectionPayload(): ConnectPayload {
    return {
        readOnly: form.readOnly,
        savedProfileId: savedPassword && !form.password ? profileId : undefined,
        engine: form.engine,
        name: form.name.trim() || `${form.host},${form.port}`,
        host: form.host.trim(),
        port: Number(form.port),
        username: form.windowsAuth ? "" : form.username,
        password: form.windowsAuth ? "" : form.password,
        windowsAuth: form.engine === "mssql" && form.windowsAuth,
        database: form.database.trim(),
        trustCert: form.trustCert,
        encrypt: form.encrypt,
        ssl: form.ssl,
      };
  }

  async function runTest() {
    if (busy || testing) return;
    const payload = connectionPayload();
<<<<<<< HEAD
    const database = payload.database || ({ mssql: "master", postgres: "postgres", mysql: "(no database)" })[payload.engine];
    const target = `${engineLabel(payload.engine)} · ${payload.host}:${payload.port}/${database}`;
=======
    const target = `${engineLabel(payload.engine)} · ${payload.host}:${payload.port}${payload.database ? "/" + payload.database : ""}`;
>>>>>>> ecb9b8245b8e6328f03fc642d45a5bfe77bcb0f0
    setError("");
    setResult(null);
    setTesting(true);
    const started = performance.now();
    const summary = () => `${target} · ${Math.round(performance.now() - started)} ms`;
    try {
      await testConnection(payload);
      setResult({ form, success: true, message: `Connection successful · ${summary()}` });
    } catch (reason) {
      setResult({ form, success: false, message: `${summary()} — ${errorText(reason)}` });
    } finally {
      setTesting(false);
    }
  }

  async function submit() {
    if (busy || testing) return;
    setBusy(true);
    setResult(null);
    setError("");
    const payload = connectionPayload();
    const { password, savedProfileId, ...metadata } = payload;
    const profile: Profile = {
      id: profileId,
      folder: form.folder.trim(),
      environment: form.environment,
      favorite: chosen?.favorite ?? false,
      pinnedAt: chosen?.pinnedAt ?? null,
      ...metadata,
      rememberPassword: !form.windowsAuth && form.rememberPassword,
    };
    try {
      if (profiles.some(p => p.id !== profileId && (p.folder || "").toLowerCase() === profile.folder?.toLowerCase()
        && p.name.toLowerCase() === profile.name.toLowerCase())) {
        throw new Error("Choose a different display name or folder.");
      }
      await onConnect(payload, profile);
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
    }
  }

  const lastConnected = profiles.find(item => item.id === profileId)?.lastConnectedAt;

  return (
    <div className="overlay" onMouseDown={onCancel}>
      <form
        className="dialog connection-manager"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="dialog-title">Connect to Server</div>
        <fieldset className="dialog-body" disabled={testing || busy} style={{ border: 0, margin: 0, minWidth: 0 }}>
          <div className="field">
            <label htmlFor="saved">Saved</label>
            <div className="saved-row">
              <select id="saved" value={profileId} onChange={(event) => applyProfile(event.target.value)}>
                <option value="">New connection</option>
                {ordered.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.pinnedAt ? "Pinned / " : ""}{profile.folder ? profile.folder + " / " : ""}{profile.name} ({engineLabel(profile.engine)})
<<<<<<< HEAD
                    {profile.lastConnectedAt ? " · " + new Date(profile.lastConnectedAt).toLocaleString() : ""}
=======
>>>>>>> ecb9b8245b8e6328f03fc642d45a5bfe77bcb0f0
                  </option>
                ))}
              </select>
              <button type="button" disabled={!profileId} onClick={() => { if (window.confirm("Delete the saved profile and its stored password?")) void removeProfile(); }}>
                <DeleteIcon />
                Delete
              </button>
            </div>
          </div>
          <div className="profile-controls">
            <label><input type="checkbox" checked={favoritesOnly} onChange={event => {
              const enabled = event.target.checked;
              setFavoritesOnly(enabled);
              localStorage.setItem("dbm.favoritesOnly", enabled ? "1" : "0");
              if (enabled && !chosen?.favorite) applyProfile("");
            }} /> Favorites only</label>
            <button type="button" disabled={!chosen} onClick={duplicate}>Duplicate</button>
            <button type="button" disabled={!chosen} aria-pressed={!!chosen?.favorite}
              onClick={() => chosen && void organize([{ ...chosen, favorite: !chosen.favorite }])}>
              {chosen?.favorite ? "Unfavorite" : "Favorite"}
            </button>
            <button type="button" disabled={!chosen} aria-pressed={!!chosen?.pinnedAt}
              onClick={() => chosen && void organize([{ ...chosen, pinnedAt: chosen.pinnedAt ? null : Date.now() }])}>
              {chosen?.pinnedAt ? "Unpin" : "Pin"}
            </button>
          </div>
          <div className="field">
            <label htmlFor="folder">Folder</label>
            <div className="saved-row">
              <input id="folder" list="folders" placeholder="Root or new folder" value={form.folder}
                onChange={event => update("folder", event.target.value)} />
              <datalist id="folders">{folders.map(folder => <option key={folder} value={folder} />)}</datalist>
              <button type="button" disabled={!chosen || form.folder.trim() === (chosen.folder || "")}
                onClick={() => chosen && void organize([{ ...chosen, folder: form.folder.trim() }])}>Move</button>
              <button type="button" disabled={!folders.includes(form.folder.trim())} onClick={() => {
                const folder = form.folder.trim();
                if (window.confirm("Remove folder " + folder + " and move its profiles to Root?")) {
                  void organize(profiles.filter(p => p.folder === folder).map(p => ({ ...p, folder: "" })));
                }
              }}>Remove folder</button>
            </div>
          </div>
          <div className="field">
            <label htmlFor="environment">Environment</label>
            <div className="saved-row">
              <select id="environment" value={form.environment} onChange={event => {
                const environment = event.target.value as Environment;
                setForm(prev => ({ ...prev, environment, readOnly: environment === "Production" || prev.readOnly }));
              }}>
                {environments.map(env => <option key={env}>{env}</option>)}
              </select>
              <label><input type="checkbox" checked={!!form.readOnly} onChange={event => {
                if (event.target.checked || window.confirm("Allow changes on " + form.host + ":" + form.port + "/" + (form.database || "default") + "?")) {
                  update("readOnly", event.target.checked);
                }
              }} /> Read only</label>
            </div>
          </div>
          {form.readOnly && <small>App guard for simple SELECT queries. Use a read-only database account for enforcement.</small>}
          {lastConnected && (
            <div className="field">
              <span>Last connected</span>
              <time dateTime={lastConnected}>{new Date(lastConnected).toLocaleString()}</time>
            </div>
          )}
          <div className="field">
            <label htmlFor="engine">Server type</label>
            <select
              id="engine"
              value={form.engine}
              onChange={(event) => changeEngine(event.target.value as EngineKind)}
            >
              {engines.map((engine) => (
                <option key={engine} value={engine}>
                  {engineLabel(engine)}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="host">Server name</label>
            <input
              id="host"
              required
              value={form.host}
              autoFocus={!profileId || form.password.length > 0}
              onChange={(event) => update("host", event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="login">Authentication</label>
            <select id="login" value={form.windowsAuth ? "windows" : "sql"} disabled={form.engine !== "mssql" || busy}
              onChange={(event) => update("windowsAuth", event.target.value === "windows")}>
              <option value="sql">
                {form.engine === "mssql" ? "SQL Server Authentication" : "Database user"}
              </option>
              {form.engine === "mssql" ? <option value="windows">Windows Authentication</option> : null}
            </select>
          </div>
          <div className="field">
            <label htmlFor="user">User name</label>
            <input id="user" value={form.windowsAuth ? "Current Windows user" : form.username} disabled={form.windowsAuth} onChange={(event) => update("username", event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              placeholder={savedPassword ? "Saved password - type to replace" : ""}
              disabled={form.windowsAuth}
              value={form.windowsAuth ? "" : form.password}
              autoFocus={!form.windowsAuth && profileId.length > 0 && form.password.length === 0}
              onChange={(event) => update("password", event.target.value)}
            />
          </div>
          <div className="checks">
            <label>
              <input
                type="checkbox"
                disabled={form.windowsAuth}
                checked={!form.windowsAuth && form.rememberPassword}
                onChange={(event) => update("rememberPassword", event.target.checked)}
              />
              Remember password in system credential store
            </label>
          </div>
          <div className="section-label">Connection properties</div>
          <div className="field">
            <label htmlFor="dbname">Connect to database</label>
            <input
              id="dbname"
              value={form.database}
              placeholder={form.engine === "mssql" ? "master" : form.engine === "postgres" ? "postgres" : "optional"}
              onChange={(event) => update("database", event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="port">Port</label>
            <input
              id="port"
              required
              type="number"
              min={1}
              max={65535}
              value={form.port}
              onChange={(event) => update("port", Number(event.target.value))}
            />
          </div>
          <div className="field">
            <label htmlFor="cname">Display name</label>
            <input
              id="cname"
              value={form.name}
              placeholder="Optional"
              onChange={(event) => update("name", event.target.value)}
            />
          </div>
          {form.engine === "mssql" ? (
            <div className="checks">
              <label>
                <input
                  type="checkbox"
                  checked={form.encrypt}
                  onChange={(event) => update("encrypt", event.target.checked)}
                />
                Encrypt connection
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={form.trustCert}
                  onChange={(event) => update("trustCert", event.target.checked)}
                />
                Trust server certificate
              </label>
            </div>
          ) : (
            <div className="checks">
              <label>
                <input type="checkbox" checked={form.ssl} onChange={(event) => update("ssl", event.target.checked)} />
                Use SSL
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={form.trustCert}
                  onChange={(event) => update("trustCert", event.target.checked)}
                />
                Trust server certificate
              </label>
            </div>
          )}
        </fieldset>
        {result?.form === form && (
          <div role={result.success ? "status" : "alert"} className={result.success ? "" : "dialog-error"}
            style={{ margin: "8px 16px", overflowWrap: "anywhere", color: result.success ? "var(--studio-link)" : undefined }}>
            {result.message}
          </div>
        )}
        {error ? <div className="dialog-error">{error}</div> : null}
        <div className="dialog-actions">
          <button type="button" disabled={busy || testing} style={{ marginRight: "auto" }}
            onClick={event => { if (event.currentTarget.form?.reportValidity()) void runTest(); }}>
            {testing ? "Testing..." : "Test Connection"}
          </button>
          <button className="default" type="submit" disabled={busy || testing}>
            <ConnectIcon />
            {busy ? "Connecting..." : "Connect"}
          </button>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
