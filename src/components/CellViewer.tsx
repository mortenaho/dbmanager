import { useMemo, useState, type ReactNode } from "react";

type Branch = { label: string; children?: Branch[] };

function jsonBranch(name: string, value: unknown): Branch {
  if (!value || typeof value !== "object") return { label: name + ": " + JSON.stringify(value) };
  const entries = Object.entries(value);
  return { label: name + (Array.isArray(value) ? " [" : " {") + entries.length + (Array.isArray(value) ? "]" : "}"),
    children: entries.map(([k,v]) => jsonBranch(k,v)) };
}

function xmlBranch(element: Element): Branch {
  const attrs = Array.from(element.attributes, a => " " + a.name + "=" + JSON.stringify(a.value)).join("");
  return { label: "<" + element.tagName + attrs + ">", children: Array.from(element.childNodes)
    .filter(n => n.nodeType === 1 || n.textContent?.trim())
    .map(n => n.nodeType === 1 ? xmlBranch(n as Element) : { label: n.textContent ?? "" }) };
}

function branchView(node: Branch, depth = 0): ReactNode {
  if (!node.children?.length) return <div>{node.label}</div>;
  return <details open={depth < 2}><summary>{node.label}</summary>
    {node.children.map((child,i) => <div key={i} style={{paddingLeft:16}}>{branchView(child,depth + 1)}</div>)}
  </details>;
}

export function CellViewer({ value, column, close }: { value: string | null; column: string; close: () => void }) {
  const [formatted, setFormatted] = useState(false);
  const [note, setNote] = useState("");
  const raw = value ?? "NULL";
  const parsed = useMemo(() => {
    if (!formatted) return null;
    try {
      if (raw.trimStart().startsWith("<")) {
        if (/<!DOCTYPE|<!ENTITY/i.test(raw)) return null;
        const doc = new DOMParser().parseFromString(raw, "application/xml");
        if (doc.querySelector("parsererror")) return null;
        return xmlBranch(doc.documentElement);
      }
      return jsonBranch("JSON", JSON.parse(raw));
    } catch { return null; }
  }, [raw,formatted]);
  return <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") close(); }}>
    <div role="dialog" aria-label="Cell value" className="dialog result-dialog">
      <div className="dialog-title">{column} · {value === null ? "NULL" : value === "" ? "Empty string" : raw.length.toLocaleString() + " characters"}</div>
      <div className="dialog-actions">
        <button autoFocus aria-pressed={!formatted} onClick={() => setFormatted(false)}>Raw</button>
        <button disabled={!value} aria-pressed={formatted} onClick={() => setFormatted(true)}>JSON / XML tree</button>
        <button onClick={async () => {
          try { await navigator.clipboard.writeText(raw); setNote("Copied raw value"); }
          catch { setNote("Clipboard unavailable"); }
        }}>Copy raw</button>
        <span role="status">{note}</span>
        <button onClick={close}>Close</button>
      </div>
      {formatted && !parsed && <div role="alert" className="dialog-error">Invalid or unsupported JSON / XML. Showing raw content.</div>}
      <div className="dialog-body result-value">{parsed ? branchView(parsed) : raw}</div>
      <div className="affected">Full value received by the grid. Source-side shortening cannot be detected.</div>
    </div>
  </div>;
}
