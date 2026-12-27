import { useEffect, useRef, useState } from "react";

type Command = {
  label: string;
  scope: string;
  description: string;
  shortcut?: string;
  reason?: string;
  run: () => void;
};

export function CommandPalette({ commands, close }: { commands: Command[]; close: () => void }) {
  const [query, setQuery] = useState("");
  const [index, select] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const matches = commands.filter(c =>
    [c.label, c.scope, c.shortcut, c.description].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index, query]);
  function execute(command?: Command) {
    if (!command || command.reason) return;
    close();
    command.run();
  }
  return <div className="overlay front" onMouseDown={close}>
    <section className="dialog command-palette" role="dialog" aria-modal="true" aria-label="Command Palette"
      onMouseDown={e => e.stopPropagation()} onKeyDown={e => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") close();
        else if (e.key === "Enter") execute(matches[index]);
        else if (matches.length && (e.key === "ArrowDown" || e.key === "ArrowUp"))
          select((index + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
        else return;
        e.preventDefault();
      }}>
      <input autoFocus role="combobox" aria-label="Find command" aria-expanded="true" aria-controls="commands"
        aria-activedescendant={matches[index] ? "command-" + index : undefined}
        placeholder="Search commands or shortcuts…" value={query} onChange={e => { setQuery(e.target.value); select(0); }} />
      <div id="commands" role="listbox" ref={list}>
        {matches.map((c, i) => <div key={c.label} id={"command-" + i} role="option" aria-selected={index === i}
          aria-disabled={!!c.reason} onMouseDown={e => e.preventDefault()} onClick={() => execute(c)}>
          <kbd>{c.shortcut}</kbd>{c.scope} · {c.label}
          <small>{c.reason || c.description}</small>
        </div>)}
      </div>
      {!matches.length && <p role="status">No matching commands</p>}
    </section>
  </div>;
}
