import { isRunning, isTuple, type PgDb, type PgStep, type Session } from '../../engine/postgres';
import type { SceneProps } from '../../player/Journey';
import { Zone } from '../../player/Zone';
import { Arrows } from '../postgres/Arrows';
import { HeapView } from '../postgres/HeapView';
import { NAMES } from './stories';

/** Two consoles on one table. */
export function SessionsScene({ step, db, before }: SceneProps<PgDb, PgStep>) {
  const table = db.tables.users ?? Object.values(db.tables)[0];
  const changed = JSON.stringify(before.tables) !== JSON.stringify(db.tables);
  return (
    <>
      <div className="consoles">
        {NAMES.map((n) => (
          <Console key={n} name={n} session={db.sessions[n]} active={step?.session === n} />
        ))}
      </div>
      <div className="picture">
        <Zone
          title={`Table ${table.name}`}
          note={`${table.cols.map((c) => c.name).join(', ')}. The letters say which session sees a version. The index is left out here.`}
          active={step?.zone === 'Table' || step?.pages.length ? (changed ? 'write' : 'read') : null}
        >
          <HeapView
            db={db}
            table={table}
            before={before.tables[table.name]}
            step={step}
            detail
            lit={[]}
            viewers={NAMES}
          />
        </Zone>
        <Arrows step={step} />
      </div>
      <Transactions db={db} />
    </>
  );
}

function stateOf(s: Session | undefined) {
  if (s?.waiting) return `waiting for transaction ${s.waiting.xid}`;
  if (!s || s.block === 'none') return 'no open transaction';
  if (s.block === 'failed') return 'transaction failed';
  return `in ${s.xid ? `transaction ${s.xid}` : 'a transaction'}, ${s.level}`;
}

function Console({ name, session, active }: { name: string; session?: Session; active: boolean }) {
  return (
    <section
      className={`session s-${name} ${active ? 'active' : ''} ${session?.waiting ? 'waiting' : ''}`}
      aria-label={`Session ${name}`}
    >
      <header>
        <b className="who">{name}</b>
        <h3>Session {name}</h3>
        <small>{stateOf(session)}</small>
      </header>
      <ol>
        {(session?.output ?? []).slice(-3).map((o, i, all) => (
          <li key={session!.output.length - all.length + i}>
            <code>{o.sql}</code>
            {o.rows && o.rows.cols[0] !== 'QUERY PLAN' && (
              <ul>
                {o.rows.rows.slice(0, 6).map((r, j) => (
                  <li key={j}>{r.map((v) => v ?? 'null').join(' · ')}</li>
                ))}
              </ul>
            )}
            {o.rows?.cols[0] === 'QUERY PLAN' && <pre>{o.rows.rows.map((r) => r[0]).join('\n')}</pre>}
            <span className={o.tone}>{o.reply || '…'}</span>
          </li>
        ))}
        {!session?.output.length && <li className="note">Nothing yet</li>}
      </ol>
    </section>
  );
}

/** What the database knows about each transaction number in the table. */
function Transactions({ db }: { db: PgDb }) {
  const numbers = new Set(Object.values(db.sessions).flatMap((s) => (s.xid ? [s.xid] : [])));
  for (const t of Object.values(db.tables))
    for (const s of t.heap.flatMap((p) => p.slots))
      if (isTuple(s)) [s.xmin, s.xmax].forEach((x) => x && numbers.add(x));
  const list = [...numbers].sort((a, b) => a - b).slice(-8);
  const owner = (xid: number) => Object.values(db.sessions).find((s) => s.xid === xid)?.name;
  return (
    <Zone
      title="Transactions"
      note="xmin and xmax on a row only say which transaction. Whether it counts is looked up here."
    >
      <ul className="transactions">
        {list.map((x) => (
          <li key={x}>
            <b>{x}</b>{' '}
            {isRunning(db, x) ? (
              <span className="running">running in {owner(x)}</span>
            ) : db.aborted[x] ? (
              <span className="failed">rolled back</span>
            ) : (
              'committed'
            )}
          </li>
        ))}
      </ul>
    </Zone>
  );
}
