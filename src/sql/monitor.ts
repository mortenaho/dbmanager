import type { HistoryQuery } from "../types";

type Cells = (string | null)[];
export type SessionSample = {
  id: string; identity: string; user: string; database: string; state: string;
  wait: number | null; blockers: string[]; event: string;
};

export function sessions(rows: Cells[]) {
  const found = new Map<string, SessionSample>();
  for (const [id, started, user, database, state, ms, blocker, event] of rows) {
    if (!id) continue;
    const item = found.get(id) ?? {
      id, identity: started ? JSON.stringify([id, started]) : "", user: user ?? "Unknown",
      database: database ?? "Unknown", state: state ?? "Unknown",
      wait: ms == null ? null : Number(ms), blockers: [] as string[], event: event ?? "—",
    };
    if (blocker && !item.blockers.includes(blocker)) item.blockers.push(blocker);
    found.set(id, item);
  }
  return [...found.values()];
}

export function waitChain(all: SessionSample[], selected: SessionSample) {
  const byId = new Map(all.map(s => [s.id, s]));
  const seen = new Set<string>();
  const queue = [selected];
  const result: SessionSample[] = [];
  while (queue.length) {
    const next = queue.pop()!;
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    result.push(next);
    for (const id of next.blockers) {
      const parent = byId.get(id);
      if (parent) queue.push(parent);
    }
  }
  return result;
}

export type Metric = { id: string; time: number; elapsed: number; count: number; cpu: number | null; reads: number | null; text: string; status: string };
export function historyMetrics(rows: HistoryQuery[], since: number, reveal: boolean): Metric[] {
  const recent = rows.filter(r => Date.parse(r.createdAt) >= since);
  const counts = new Map<string, number>();
  for (const r of recent) counts.set(r.sql, (counts.get(r.sql) ?? 0) + 1);
  return recent.map(r => ({ id: String(r.id), time: Date.parse(r.createdAt), elapsed: r.elapsedMs,
    count: counts.get(r.sql)!, cpu: null, reads: null, text: reveal ? r.sql : "", status: r.status }));
}

export function cacheMetrics(rows: Cells[], now: number, since: number): Metric[] {
  return rows.map(([plan, offset, age, elapsed, count, cpu, reads, text]) => ({
    id: plan + ":" + offset, time: now - Number(age) * 1000, elapsed: Number(elapsed),
    count: Number(count), cpu: cpu == null ? null : Number(cpu), reads: reads == null ? null : Number(reads),
    text: text ?? "", status: "Cached",
  })).filter(r => r.time >= since);
}
