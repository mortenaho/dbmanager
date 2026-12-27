import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { KeyboardIcon } from "./Icons";

const repo = "mortenaho/dbmanager";
const latestUrl = `https://github.com/${repo}/releases/latest`;

export function AboutDialog({ onClose, onHelp }: { onClose: () => void; onHelp: () => void }) {
  const [version, setVersion] = useState("");
  const [latest, setLatest] = useState("");
  const [openFailed, setOpenFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    const timeout = window.setTimeout(() => controller.abort(), 6500);
    void getVersion().then(value => { if (!disposed) setVersion(value); }).catch(() => { if (!disposed) setVersion("Unavailable"); });
    void fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: controller.signal, credentials: "omit", cache: "no-cache",
    }).then(async response => {
      if (!response.ok) throw new Error();
      const { tag_name } = await response.json();
      if (typeof tag_name !== "string" || !/^v?\d+\.\d+\.\d+$/.test(tag_name)) throw new Error();
      if (!disposed) setLatest(tag_name.replace(/^v/, ""));
    }).catch(() => { if (!disposed) setLatest("Unavailable"); }).finally(() => window.clearTimeout(timeout));
    return () => { disposed = true; controller.abort(); window.clearTimeout(timeout); };
  }, []);

  const available = /^\d+\.\d+\.\d+$/.test(version) && latest !== "Unavailable" &&
    latest.localeCompare(version, "en", { numeric: true }) > 0;
  return (
    <div className="overlay" onMouseDown={onClose}>
      <section className="dialog studio-about" role="dialog" aria-modal="true" aria-labelledby="about-title"
        onMouseDown={event => event.stopPropagation()}>
        <header>
          <img src="/logo.png" width={54} height={54} alt="" />
          <div><small>MoriX</small><h2 id="about-title">DB Manager</h2></div>
          <button autoFocus aria-label="Close" onClick={onClose}>×</button>
        </header>
        <div className="about-engines">
          {Object.entries({ microsoftsqlserver: "SQL Server", postgresql: "PostgreSQL", mysql: "MySQL" }).map(([icon, label]) => (
            <span key={icon}><img width={19} height={19} src={`/engines/${icon}.svg`} alt="" />{label}</span>
          ))}
        </div>
        <dl aria-live="polite">
          <dt>Installed version</dt><dd>{version || "Loading..."}</dd>
          <dt>Latest release</dt><dd>{latest || "Checking..."}</dd>
        </dl>
        <div className="about-update">
          {available ? "Update available" : latest && latest === version && latest !== "Unavailable" ? "You’re up to date" :
            !latest || !version ? "Checking versions..." : /^\d+\.\d+\.\d+$/.test(version) && latest !== "Unavailable" ? "Installed version is newer than the latest release." : "Could not compare versions. View releases on GitHub."}
          {(openFailed || latest === "Unavailable" || version === "Unavailable") && <p role="alert">{latestUrl}</p>}
        </div>
        <div className="dialog-actions">
          <button onClick={onHelp}><KeyboardIcon />Shortcuts</button>
          <a href={latestUrl} onClick={event => {
            event.preventDefault();
            void openUrl(latestUrl).catch(() => setOpenFailed(true));
          }}>{available ? `Download v${latest}` : "Latest release on GitHub"} ↗</a>
        </div>
      </section>
    </div>
  );
}
