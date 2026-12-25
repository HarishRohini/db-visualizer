import { useState } from 'react';
import type { PlanLine } from '../../engine/postgres';
import { Zone } from '../../player/Zone';

const HOW = [
  ['Seq Scan', 'Every page of the table is read.'],
  ['Index Scan', 'The index gives row addresses, and each row is fetched from the table.'],
  [
    'Index Only Scan',
    'The index has all the columns. The table is only used to check rows on changed pages.',
  ],
  ['Index Cond', 'The part of the filter that the index answers. This is what makes a query fast.'],
  ['Filter', 'What is left. It is checked on each row after it has been read.'],
  ['Rows Removed by Filter', 'Rows that were read for nothing. A high number asks for a better index.'],
  ['Heap Fetches', 'How often an index-only scan had to check the table after all.'],
  [
    'Buffers',
    'Pages looked at. “hit” was already in memory, “read” came from disk. A page looked at twice counts twice.',
  ],
];

/** The plan of the current query. Pointing at a line lights up its pages. */
export function PlanPanel({ lines, onLight }: { lines: PlanLine[]; onLight: (pages: string[]) => void }) {
  const [on, setOn] = useState<number | null>(null);
  const light = (i: number | null) => {
    setOn(i);
    onLight(i === null ? [] : lines[i].pages);
  };
  const ran = lines[0].text.includes('(actual');
  return (
    <Zone
      title="Query plan"
      note={
        ran
          ? 'Point at a line, or tap it, to see the pages it is about.'
          : 'Not run, so there are no numbers. EXPLAIN ANALYZE runs the query too.'
      }
    >
      <div className="plan" onMouseLeave={() => light(null)}>
        {lines.map((l, i) => (
          <button
            key={i}
            className={i === on ? 'on' : ''}
            onMouseEnter={() => light(i)}
            onFocus={() => light(i)}
            onBlur={() => light(null)}
            onClick={() => light(i)}
          >
            {l.text}
          </button>
        ))}
      </div>
      <details>
        <summary>How to read this</summary>
        <dl className="how">
          {HOW.map(([term, meaning]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{meaning}</dd>
            </div>
          ))}
        </dl>
        <p>
          PostgreSQL also prints costs and times. They are left out because this planner follows fixed rules:
          it takes the index that narrows the search most. The real one estimates costs, so it may choose
          differently.
        </p>
      </details>
    </Zone>
  );
}
