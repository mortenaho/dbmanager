import type { QueryTab } from "../types";

export type Split = { first: string; second: string; direction: "right" | "down" };

export function selectPane(split: Split | null, active: string | null, next: string) {
  if (!split || next === split.first || next === split.second) return split;
  return active === split.first ? { ...split, first: next } : { ...split, second: next };
}

export function togglePin(tabs: QueryTab[], id: string) {
  const updated = tabs.map(t => t.id === id ? { ...t, pinned: !t.pinned } : t);
  return updated.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
}

export function moveTab(tabs: QueryTab[], id: string, target: string) {
  const from = tabs.findIndex(t => t.id === id);
  const to = tabs.findIndex(t => t.id === target);
  if (from < 0 || to < 0 || from === to || !!tabs[from].pinned !== !!tabs[to].pinned) return tabs;
  const next = [...tabs];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function retainedTabs(tabs: QueryTab[], keep: string | null) {
  return tabs.filter(t => t.pinned || t.id === keep);
}
