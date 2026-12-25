import { useMemo, useState } from 'react';

/** Text in which known terms can be clicked for a definition. */
export function Explained({ text, terms }: { text: string; terms: Record<string, string> }) {
  const [open, setOpen] = useState<string | null>(null);
  const parts = useMemo(() => {
    const names = Object.keys(terms).sort((a, b) => b.length - a.length);
    const pattern = new RegExp(`\\b(${names.join('|')})(s?)\\b`, 'gi');
    const used = new Set<string>();
    const out: (string | { term: string; shown: string })[] = [];
    let from = 0;
    for (const m of text.matchAll(pattern)) {
      const term = names.find((n) => n.toLowerCase() === m[1].toLowerCase())!;
      if (used.has(term)) continue;
      used.add(term);
      out.push(text.slice(from, m.index), { term, shown: m[0] });
      from = m.index + m[0].length;
    }
    out.push(text.slice(from));
    return out;
  }, [text, terms]);
  const definition = parts.some((p) => typeof p === 'object' && p.term === open) && open ? terms[open] : null;

  return (
    <>
      <p>
        {parts.map((p, i) =>
          typeof p === 'string' ? (
            p
          ) : (
            <button
              key={i}
              className="term"
              aria-expanded={open === p.term}
              onClick={() => setOpen(open === p.term ? null : p.term)}
            >
              {p.shown}
            </button>
          ),
        )}
      </p>
      {definition && <p className="definition">{definition}</p>}
    </>
  );
}
