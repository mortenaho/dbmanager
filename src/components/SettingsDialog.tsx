import { useEffect, useState } from "react";
import { clearHistory, loadSettings, saveSettings } from "../api";
import { errorText } from "../types";
import { ClearIcon, SaveIcon } from "./Icons";

const CHOICES = [
  { days: 1, label: "1 day" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "1 year" },
  { days: 0, label: "Never" },
];

type Props = {
  onClose: () => void;
  onSaved: (message: string) => void;
};

export function SettingsDialog({ onClose, onSaved }: Props) {
  const [days, setDays] = useState(30);
  const [provider, setProvider] = useState<"api" | "codex">("api");
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [model, setModel] = useState("gpt-4o-mini");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    loadSettings()
      .then((settings) => {
        setDays(settings.historyDays);
        setProvider(settings.aiProvider ?? "api");
        if (settings.aiBaseUrl) setBaseUrl(settings.aiBaseUrl);
        if (settings.aiModel) setModel(settings.aiModel);
        setApiKey(settings.aiApiKey);
      })
      .catch((reason) => setError(errorText(reason)));
  }, []);

  async function save() {
    setBusy(true);
    setError("");
    try {
      const saved = await saveSettings({
        historyDays: days,
        aiProvider: provider,
        aiBaseUrl: baseUrl.trim(),
        aiModel: model.trim(),
        aiApiKey: apiKey.trim(),
      });
      const choice = CHOICES.find((item) => item.days === saved.historyDays);
      onSaved(
        saved.historyDays === 0
          ? "History will be kept until you clear it."
          : `History older than ${choice?.label ?? `${saved.historyDays} days`} will be deleted.`,
      );
      onClose();
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
    }
  }

  async function clear() {
    if (!window.confirm("Delete all saved queries, results, and logs?")) return;
    setBusy(true);
    setError("");
    try {
      await clearHistory();
      onSaved("History cleared.");
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="overlay front" onMouseDown={onClose}>
      <div className="dialog" onMouseDown={(event) => event.stopPropagation()}>
        <div className="dialog-title">Options</div>
        <div className="dialog-body">
          <div className="section-label">History</div>
          <div className="field">
            <label htmlFor="history-days">Delete history after</label>
            <select id="history-days" value={days} onChange={(event) => setDays(Number(event.target.value))}>
              {CHOICES.map((choice) => (
                <option key={choice.days} value={choice.days}>
                  {choice.label}
                </option>
              ))}
            </select>
          </div>
          <p className="settings-hint">
            Queries, cached results, and the application log older than this are removed. Remembered connection passwords use the system credential store.
            Never keeps history until you clear it.
          </p>
          <div className="section-label">Assistant</div>
          <div className="field">
            <label htmlFor="ai-provider">Provider</label>
            <select id="ai-provider" value={provider} onChange={(event) => setProvider(event.target.value as "api" | "codex")}>
              <option value="api">OpenAI-compatible API</option>
              <option value="codex">Codex CLI (local login)</option>
            </select>
          </div>
          {provider === "codex" ? (
            <p className="settings-hint">
              Uses the installed Codex CLI and its current login. Run codex login in a terminal first.
              No API key is needed here. Codex drafts SQL in a read-only workspace; you review and run it.
            </p>
          ) : <>
          <div className="field">
            <label htmlFor="ai-base">Base URL</label>
            <input id="ai-base" value={baseUrl} spellCheck={false} onChange={(event) => setBaseUrl(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="ai-model">Model</label>
            <input id="ai-model" value={model} spellCheck={false} onChange={(event) => setModel(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="ai-key">API key</label>
            <input id="ai-key" type="password" value={apiKey} spellCheck={false} onChange={(event) => setApiKey(event.target.value)} />
          </div>
          <p className="settings-hint">
            Any OpenAI-compatible service. The key stays in the local settings database and is used only to draft SQL.
          </p>
          </>}
        </div>
        {error ? <div className="dialog-error">{error}</div> : null}
        <div className="dialog-actions">
          <button type="button" disabled={busy} onClick={() => void clear()}>
            <ClearIcon />
            Clear history
          </button>
          <span className="spacer" />
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="default" type="button" disabled={busy} onClick={() => void save()}>
            <SaveIcon />
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
