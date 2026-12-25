import { useState } from 'react';
import {
  columnText,
  isTuple,
  parse,
  type IndexEntry,
  type PgDb,
  type PgStep,
  type Value,
} from '../../engine/postgres';
import type { SceneProps } from '../../player/Journey';
import { Zone } from '../../player/Zone';
import { Arrows } from './Arrows';
import { Anatomy, CreateScene } from './CreateScene';
import { CopyBox } from '../../player/CopyBox';
import { HeapView, rowFid } from './HeapView';
import { inspect, type Selection } from './inspect';
import { PlanPanel } from './PlanPanel';
import { Storage } from './Storage';
import { TreeView } from './TreeView';

/** The index, the table and, in the playground, memory, disk and log. */
export function PostgresScene({ step, db, before, beat, guessing }: SceneProps<PgDb, PgStep>) {
  const [detail, setDetail] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [pickedIndex, setPickedIndex] = useState<string | null>(null);
  const [showPlan, setShowPlan] = useState(false);
  const [lit, setLit] = useState<string[]>([]);
  const [picked, setPicked] = useState<string | null>(null);

  if (beat?.id === 'create') return <CreateScene step={step} db={db} />;
  if (beat?.id === 'anatomy') return <Anatomy />;
  if (beat?.id === 'storage')
    return <Storage db={db} before={before} step={step} detail={false} guessing={guessing} />;

  const names = Object.keys(db.tables);
  const name = [step?.table, picked, names[0]].find((n) => n && db.tables[n]);
  const table = name ? db.tables[name] : undefined;
  const old = name ? before.tables[name] : undefined;
  const shown = step?.index ?? pickedIndex;
  const index = table?.indexes.find((x) => x.name === shown) ?? table?.indexes.at(-1);
  const fidOf = (e: IndexEntry) => {
    const row = table?.heap[e.page]?.slots[e.slot - 1];
    return isTuple(row) ? rowFid(table!.name, e.page, e.slot, row.xmin) : '';
  };
  const changed = JSON.stringify(before.tables) !== JSON.stringify(db.tables);
  const active = (zone: string) => (step?.zone === zone ? (changed ? 'write' : 'read') : null);

  const plan = !beat && step?.plan;
  const planOpen = plan && (showPlan || step.kind.startsWith('explain'));

  return (
    <>
      {planOpen && <PlanPanel lines={plan} onLight={setLit} />}
      <div className="picture">
        <Tray
          plan={
            plan && !step.kind.startsWith('explain')
              ? { open: showPlan, toggle: () => setShowPlan(!showPlan) }
              : null
          }
          step={step}
          commands={step || beat?.fold ? [] : (beat?.commands ?? [])}
        />
        <Zone
          title={
            !table
              ? 'Index'
              : index && table.indexes.length > 1
                ? `Index ${index.name}`
                : `Index of ${table.name}`
          }
          note={`${index && table!.indexes.length > 1 ? `Sorted by ${index.cols.map(columnText).join(', then ')}.` : 'Keys in sorted order.'} Under each key is the address of its row: page, slot.`}
          extra={
            table &&
            table.indexes.length > 1 && (
              <span className="row end" role="group" aria-label="Indexes">
                {table.indexes.map((x) => (
                  <button
                    key={x.name}
                    aria-pressed={x === index}
                    disabled={!!step?.index && x !== index}
                    onClick={() => setPickedIndex(x.name)}
                  >
                    {x.cols.map(columnText).join(', ')}
                  </button>
                ))}
              </span>
            )
          }
          filled
          active={active('Index')}
        >
          {table && index?.root ? (
            <TreeView
              index={index}
              before={old?.indexes.find((x) => x.name === index.name)}
              step={step}
              rowFid={fidOf}
              lit={planOpen ? lit : []}
            />
          ) : (
            <p className="blank">
              {!table
                ? 'There is no table yet.'
                : index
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
              lit={planOpen ? lit : []}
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
function Tray({
  step,
  commands,
  plan,
}: {
  step: PgStep | null;
  commands: string[];
  plan: { open: boolean; toggle: () => void } | null;
}) {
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
      {plan && (
        <span className="row end">
          <button aria-expanded={plan.open} onClick={plan.toggle}>
            {plan.open ? 'Hide plan' : 'Show plan'}
          </button>
        </span>
      )}
    </div>
  );
}

function Bytes({ db, selection, onClose }: { db: PgDb; selection: Selection; onClose: () => void }) {
  const { title, fields, sql } = inspect(db, selection);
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
      {sql && (
        <>
          <h4 className="real">See this in your own database</h4>
          <p className="note">
            Real pages are 8,192 bytes, so offsets differ. Needs a superuser and{' '}
            <code>CREATE EXTENSION pageinspect;</code>
          </p>
          <CopyBox text={sql} />
        </>
      )}
    </Zone>
  );
}
