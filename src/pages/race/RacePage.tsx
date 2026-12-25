import { useEffect, useMemo, useState } from 'react';
import {
  conclusions,
  race,
  space,
  workload,
  WORKLOADS,
  type Moment,
  type WorkloadId,
} from '../../engine/compare';
import { allFiles, BLOCK_SIZE, MEMORY_LIMIT, type DataFile } from '../../engine/lsm';
import { Zone } from '../../player/Zone';

const COUNTS = [50, 100, 200];
const SPEEDS = [1, 4, 16];
const SIDES = { pg: 'PostgreSQL', lsm: 'LSM-tree' } as const;
const number = new Intl.NumberFormat('en');

export function RacePage({ active }: { active: boolean }) {
  const [id, setId] = useState<WorkloadId>('insert');
  const [count, setCount] = useState(100);
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(4);
  const moments = useMemo(() => race(workload(id, count)), [id, count]);
  const last = moments.length - 1;
  const now = moments[at];
  const running = playing && active && at < last;

  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => setAt(at + 1), 640 / speed);
    return () => clearTimeout(timer);
  }, [running, at, speed]);

  const restart = (change: () => void) => {
    change();
    setAt(0);
    setPlaying(false);
  };

  return (
    <div className="race">
      <div className="race-head">
        <h2>The same work, two designs</h2>
        <p>
          PostgreSQL and an LSM-tree get the same operations at the same time. Watch which pages and files
          each of them has to touch.
        </p>
        <fieldset>
          <legend>Kind of work</legend>
          {(Object.keys(WORKLOADS) as WorkloadId[]).map((w) => (
            <button key={w} aria-pressed={w === id} onClick={() => restart(() => setId(w))}>
              {WORKLOADS[w].name}
            </button>
          ))}
        </fieldset>
        <p className="note">{WORKLOADS[id].note}</p>
        <div className="row">
          <button
            className="primary"
            data-testid="race-play"
            onClick={() => {
              if (at === last) setAt(0);
              setPlaying(!running);
            }}
          >
            {running ? 'Pause' : at === last ? 'Run again' : at ? 'Go on' : 'Start'}
          </button>
          <button disabled={at === last} onClick={() => (setPlaying(false), setAt(at + 1))}>
            One step
          </button>
          <button disabled={at === last} onClick={() => (setPlaying(false), setAt(last))}>
            To the end
          </button>
          <label>
            Operations{' '}
            <select value={count} onChange={(e) => restart(() => setCount(Number(e.target.value)))}>
              {COUNTS.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <label>
            Speed{' '}
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              {SPEEDS.map((n) => (
                <option key={n} value={n}>
                  {n}×
                </option>
              ))}
            </select>
          </label>
        </div>
        <input
          type="range"
          aria-label="Operation"
          min={0}
          max={last}
          value={at}
          onChange={(e) => {
            setPlaying(false);
            setAt(Number(e.target.value));
          }}
        />
        <p className="race-now">
          <b>{at === 0 ? 'Ready' : at === last ? 'Finished' : `Operation ${at} of ${count}`}</b> {now.label}
        </p>
      </div>
      <p className="legend">
        <i className="read" /> looked at <i className="write" /> new or changed
      </p>
      <div className="race-sides">
        <PostgresMap now={now} before={moments[Math.max(0, at - 1)]} />
        <LsmMap now={now} before={moments[Math.max(0, at - 1)]} />
      </div>
      <Zone
        title="Work so far"
        note="Work, not time: these are not benchmark results. Everything is counted in this small simulation."
      >
        <Totals now={now} />
        {at === last && (
          <div className="learned" data-testid="race-result">
            <b>What this shows</b>
            {conclusions(moments, id).map((c) => (
              <p key={c}>{c}</p>
            ))}
          </div>
        )}
        <details>
          <summary>How this is counted</summary>
          <ul>
            <li>
              A place is a table page or index leaf in PostgreSQL, and a block of a file in the LSM-tree. A
              page holds about 5 users here, a block holds 2.
            </li>
            <li>
              The way to the data is left out on both sides: the upper blocks of the B-tree, and the filters
              and block indexes of the files. Real databases keep those in memory.
            </li>
            <li>Cleaning up counts too: VACUUM for PostgreSQL, merging for the LSM-tree.</li>
            <li>
              At the end PostgreSQL runs a checkpoint and the LSM-tree writes out its memory, so that no work
              is left undone.
            </li>
            <li>
              This LSM-tree merges all of its files every time. Real ones merge a part, and write less for it
              than you see here once there is a lot of data.
            </li>
          </ul>
        </details>
      </Zone>
    </div>
  );
}

function Totals({ now }: { now: Moment }) {
  const used = space(now);
  const metrics = [
    { name: 'Places looked at', pg: now.total.pg.read, lsm: now.total.lsm.read },
    { name: 'Bytes written to data files', pg: now.total.pg.written, lsm: now.total.lsm.written },
    { name: 'Log records', pg: now.total.pg.logRecords, lsm: now.total.lsm.logRecords },
    { name: `Bytes in data files (${number.format(used.live)} of live rows)`, pg: used.pg, lsm: used.lsm },
  ];
  return (
    <div className="metrics race-metrics">
      {metrics.map((m) => {
        const most = Math.max(m.pg, m.lsm, 1);
        return (
          <div key={m.name}>
            <h4>{m.name}</h4>
            <dl>
              {(['pg', 'lsm'] as const).map((side) => (
                <div key={side}>
                  <dt>{SIDES[side]}</dt>
                  <dd>
                    <span className="bar" style={{ width: `${(m[side] / most) * 75}%` }} />
                    {number.format(m[side])}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        );
      })}
    </div>
  );
}

const tone = (touched: boolean, changed: boolean) => (changed ? 'write' : touched ? 'read' : '');

function PostgresMap({ now, before }: { now: Moment; before: Moment }) {
  const [t, old] = [now.pg.tables.users, before.pg.tables.users];
  const [ix, oldIx] = [t.indexes[0], old.indexes[0]];
  const has = (key: string) => now.touched.pg.includes(key);
  const blocks = Object.keys(ix.nodes).map(Number);
  return (
    <Zone title="PostgreSQL">
      <Cells
        title="Table pages"
        empty="No pages yet"
        cells={t.heap.map((p, i) => ({
          key: String(i),
          name: `Page ${i}`,
          tone: tone(has(`users:${i}`), p.lsn !== old.heap[i]?.lsn),
        }))}
      />
      <Cells
        title="Index blocks"
        empty="No blocks yet"
        cells={blocks.map((b) => ({
          key: String(b),
          name: `Block ${b}`,
          tone: tone(has(`${ix.name}:${b}`), JSON.stringify(ix.nodes[b]) !== JSON.stringify(oldIx.nodes[b])),
        }))}
      />
    </Zone>
  );
}

function LsmMap({ now, before }: { now: Moment; before: Moment }) {
  const { memory } = now.lsm;
  const seen = new Set(before.lsm.memory.map((e) => e.seq));
  const old = new Set(allFiles(before.lsm).map((f) => f.id));
  const file = (f: DataFile) => (
    <span key={f.id} className={`race-file ${tone(now.touched.lsm.includes(f.id), !old.has(f.id))}`}>
      {f.index.map((k) => (
        <i key={k} title={`File ${f.id}, block of up to ${BLOCK_SIZE} users from ${k}`} />
      ))}
    </span>
  );
  return (
    <Zone title="LSM-tree">
      <Cells
        title="Memory"
        cells={Array.from({ length: MEMORY_LIMIT }, (_, i) => ({
          key: String(i),
          name: memory[i]?.key ?? 'free',
          tone: !memory[i] ? 'none' : tone(false, !seen.has(memory[i].seq)),
        }))}
      />
      <h4>New files</h4>
      <div className="cells">
        {now.lsm.level0.map(file)}
        {!now.lsm.level0.length && <small>None</small>}
      </div>
      <h4>Merged files</h4>
      <div className="cells">
        {now.lsm.level1.map(file)}
        {!now.lsm.level1.length && <small>None yet</small>}
      </div>
    </Zone>
  );
}

function Cells({
  title,
  empty,
  cells,
}: {
  title: string;
  empty?: string;
  cells: { key: string; name: string; tone: string }[];
}) {
  return (
    <>
      <h4>
        {title} <small>{empty && cells.length > 0 && cells.length}</small>
      </h4>
      <div className="cells">
        {cells.map((c) => (
          <i key={c.key} className={c.tone} title={c.name} />
        ))}
        {!cells.length && <small>{empty}</small>}
      </div>
    </>
  );
}
