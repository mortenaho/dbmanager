import { useMemo, useState } from "react";

type Operator = { name: string; cost: string; depth: number; details: string };

function operators(raw: string): Operator[] {
  const result: Operator[] = [];
  if (raw.trim().startsWith("<")) {
    const doc = new DOMParser().parseFromString(raw, "application/xml");
    for (const node of Array.from(doc.getElementsByTagNameNS("*", "RelOp"))) {
      let depth = 0;
      for (let p = node.parentElement; p; p = p.parentElement) if (p.localName === "RelOp") depth++;
      result.push({ name: node.getAttribute("PhysicalOp") || "Operator", depth,
        cost: node.getAttribute("EstimatedTotalSubtreeCost") || "—",
        details: Array.from(node.attributes, attr => attr.name + ": " + attr.value).join("\n") });
    }
  } else if (raw.trim().startsWith("->")) {
    for (const line of raw.split("\n")) if (line.trim().startsWith("->")) {
      result.push({ name: line.trim().slice(2).split("  (")[0], depth: Math.floor(line.indexOf("->") / 4),
        cost: line.match(/cost=([\d.]+)/)?.[1] ?? "—", details: line.trim() });
    }
  } else {
    function walk(value: unknown, key: string, depth: number) {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) { value.forEach(v => walk(v, key, depth)); return; }
      const obj = value as Record<string, unknown>;
      const cost = obj.cost_info as Record<string, unknown> | undefined;
      if (obj["Node Type"] || obj.table_name || cost || ["nested_loop","ordering_operation","grouping_operation"].includes(key)) {
        result.push({ name: String(obj["Node Type"] ?? (obj.table_name ? obj.access_type + " · " + obj.table_name : key)),
          cost: String(obj["Total Cost"] ?? cost?.query_cost ?? cost?.prefix_cost ?? "—"), depth,
          details: JSON.stringify({ ...obj, Plans: undefined, nested_loop: undefined }, null, 2) });
        depth++;
      }
      for (const [k,v] of Object.entries(obj)) walk(v,k,depth);
    }
    try { walk(JSON.parse(raw), "Plan", 0); } catch { /* Keep native text available. */ }
  }
  return result;
}

export function PlanDialog({ raw, title, close }: { raw: string; title: string; close: () => void }) {
  const nodes = useMemo(() => operators(raw), [raw]);
  const [selected, select] = useState(0);
  return <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") close(); }}>
    <div className="dialog" role="dialog" aria-label="Execution plan" style={{width:"min(1050px,95vw)"}}>
      <div className="dialog-title">{title}</div>
      <div className="dialog-body" style={{display:"grid",gridTemplateColumns:"minmax(160px, 42%) 1fr", height:"60vh"}}>
        <div style={{overflow:"auto"}}>
          {nodes.map((node,i) => <button key={i} style={{display:"block", textAlign:"left", width:"100%", height:"auto",
            padding:"6px 8px", paddingLeft: 8 + node.depth * 14, background: selected === i ? "var(--selection)" : undefined}}
            onClick={() => select(i)}>{node.name} · Cost {node.cost}</button>)}
          <button onClick={() => select(-1)}>Native plan</button>
        </div>
        <pre style={{overflow:"auto", whiteSpace:"pre-wrap", userSelect:"text", margin:0, padding:10}}>{nodes[selected]?.details ?? raw}</pre>
      </div>
      <div className="dialog-actions"><button autoFocus onClick={close}>Close</button></div>
    </div>
  </div>;
}
