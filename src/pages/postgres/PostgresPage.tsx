import { useState } from 'react';
import { isTuple, parse, type IndexEntry, type PgDb, type PgStep, type Value } from '../../engine/postgres';
import { Journey, type SceneProps } from '../../player/Journey';
import { POSTGRES_TERMS } from '../../player/terms';
import { Zone } from '../../player/Zone';
import { Arrows } from './Arrows';
import { Anatomy, CreateScene } from './CreateScene';
import { HeapView, rowFid } from './HeapView';
import { inspect, type Selection } from './inspect';
import { config, EXPERIMENTS, moreRows, summary, WHY } from './journey';
import { Storage } from './Storage';
import { TreeView } from './TreeView';

export function PostgresPage({ active }: { active: boolean }) {
  return (
    <Journey<PgDb, PgStep>
      config={config}
      active={active}
      theme="postgres"
      terms={POSTGRES_TERMS}
      why={WHY}
      experiments={EXPERIMENTS}
      bulk={{ label: 'Add 20 rows', commands: moreRows }}
      inputLabel="Run any SQL"
      placeholder="SELECT * FROM users WHERE id = 25"
      exploreIntro="The table you built is still here. Type any statement, or pick an experiment. Everything you run can be stepped through, forward and back."
      summary={summary}
      scene={(p) => <Scene {...p} />}
    />
  );
}

function Scene({ step, db, before, beat }: SceneProps<PgDb, PgStep>) {
  const [detail, setDetail] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  if (beat?.id === 'create') return <CreateScene step={step} db={db} />;
  if (beat?.id === 'anatomy') return <Anatomy />;
  if (beat?.id === 'storage') return <Storage db={db} before={before} step={step} detail={false} />;

  const names = Object.keys(db.tables);
  const name = [step?.table, picked, names[0]].find((n) => n && db.tables[n]);
  const table = name ? db.tables[name] : undefined;
  const old = name ? before.tables[name] : undefined;
  const fidOf = (e: IndexEntry) => {
    const row = table?.heap[e.page]?.slots[e.slot - 1];
    return isTuple(row) ? rowFid(table!.name, e.page, e.slot, row.xmin) : '';
  };
  const changed = JSON.stringify(before.tables) !== JSON.stringify(db.tables);
  const active = (zone: string) => (step?.zone === zone ? (changed ? 'write' : 'read') : null);

  return (
    <>
      <div className="picture">
        <Tray step={step} commands={step ? [] : (beat?.commands ?? [])} />
        <Zone
          title={table ? `Index of ${table.name}` : 'Index'}
          note="Keys in sorted order. Under each key is the address of its row: page, slot."
          filled
          active={active('Index')}
        >
          {table?.root ? (
            <TreeView table={table} before={old} step={step} rowFid={fidOf} />
          ) : (
            <p className="blank">
              {!table
                ? 'There is no table yet.'
                : table.hasIndex
                  ? 'Empty. The first row will create the root.'
                  : 'This table has no primary key, so it has no index. Every lookup reads the whole table.'}
            </p>
          )}
        </Zone>
        <Zone
          title={table ? `Table ${table.name}` : 'Table'}
          note={
            table && `${table.cols.map((c) => c.name).join(', ')}. Rows sit in pages, in order of arrival.`
          }
          active={active('Table')}
          extra={
            !beat && (
              <span className="row end">
                {names.length > 1 &&
                  names.map((n) => (
                    <button
                      key={n}
                      aria-pressed={n === name}
                      disabled={!!step?.table && n !== name}
                      onClick={() => setPicked(n)}
                    >
                      {n}
                    </button>
                  ))}
                <button aria-pressed={detail} onClick={() => setDetail(!detail)}>
                  Internal fields
                </button>
              </span>
            )
          }
        >
          {table && (
            <HeapView
              db={db}
              table={table}
              before={old}
              step={step}
              detail={detail}
              onSelect={setSelection}
            />
          )}
        </Zone>
        <Arrows step={step} />
      </div>
      {selection && <Bytes db={db} selection={selection} onClose={() => setSelection(null)} />}
      {!beat && <Storage db={db} before={before} step={step} detail={detail} />}
    </>
  );
}

const show = (values: Value[]) => values.map((v) => v ?? 'null').join(' · ');

/** The rows on their way in. */
function Tray({ step, commands }: { step: PgStep | null; commands: string[] }) {
  const rows = step
    ? step.incoming
      ? [step.incoming]
      : []
    : commands.flatMap((c) => {
        const s = parse(c);
        return s.type === 'insert' ? s.rows : [];
      });
  return (
    <div className="tray" data-fid="tray">
      <b>Arriving</b>
      {rows.map((r) => (
        <span key={String(r[0])} className="tuple" data-fid={`in:${r[0]}`} data-from="tray">
          <span className="values">{show(r)}</span>
        </span>
      ))}
      {!rows.length && <small>nothing right now</small>}
    </div>
  );
}

function Bytes({ db, selection, onClose }: { db: PgDb; selection: Selection; onClose: () => void }) {
  const { title, fields } = inspect(db, selection);
  return (
    <Zone
      title="Exactly as stored"
      note={title}
      extra={
        <span className="row end">
          <button onClick={onClose}>Close</button>
        </span>
      }
    >
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Offset</th>
              <th>Bytes</th>
              <th>Field</th>
              <th>Meaning</th>
            </tr>
          </thead>
          <tbody>
            {fields.map((f) => (
              <tr key={f.offset}>
                <td>{f.offset}</td>
                <td className="mono">{f.bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}</td>
                <td>{f.field}</td>
                <td>{f.meaning}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Zone>
  );
}
