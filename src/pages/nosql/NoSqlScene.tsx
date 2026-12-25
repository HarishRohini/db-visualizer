import { useState, type ReactNode } from 'react';
import {
  allFiles,
  BLOCK_SIZE,
  current,
  entryKey,
  firstKey,
  lastKey,
  MEMORY_LIMIT,
  parseCommand,
  type DataFile,
  type Entry,
  type Fields,
  type LsmDb,
  type LsmStep,
  type Verdict,
} from '../../engine/lsm';
import type { SceneProps } from '../../player/Journey';
import { Zone } from '../../player/Zone';

const VERDICTS: Record<Verdict, string> = {
  'out-of-range': 'Skipped: outside its range',
  'filter-no': 'Skipped: filter says no',
  'filter-maybe': 'Filter says maybe',
  'false-alarm': 'False alarm',
  found: 'Found here',
  missing: 'Not here',
  read: 'Read',
};
const SKIPPED: Verdict[] = ['out-of-range', 'filter-no'];

const describe = (fields: Fields) =>
  Object.values(fields)
    .map((v) => (Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v)))
    .join(' · ');

function Row(props: {
  entry: Entry;
  tone?: string;
  old?: boolean;
  fid: string;
  alias?: string;
  from?: string;
  order?: number;
}) {
  const { entry, tone = '', old, fid, alias, from, order } = props;
  return (
    <div
      className={`entry ${tone} ${old || entry.deleted ? 'dead' : ''} ${entry.deleted ? 'marker' : ''}`}
      data-fid={fid}
      data-alias={alias}
      data-from={from}
      title={JSON.stringify({ _id: entry.key, ...entry.fields })}
    >
      {order !== undefined && <i>{order}</i>}
      <b>{entry.key}</b>
      <span>{entry.deleted ? 'deleted' : describe(entry.fields)}</span>
      {old && !entry.deleted && <small>old</small>}
    </div>
  );
}

const Probe = ({ label }: { label: string }) => (
  <span className="probe" data-fid="probe" data-from="tray">
    {label}
  </span>
);

export function NoSqlScene({ step, db, before, beat, guessing }: SceneProps<LsmDb, LsmStep>) {
  const [internals, setInternals] = useState(false);
  const now = current(db);
  const isOld = (e: Entry) => (now.get(e.key)?.seq ?? 0) > e.seq;
  const files = allFiles(db);
  const probeAt = step?.probe?.at;
  const has = (list: number[] | undefined, n: number) => !!list?.includes(n);
  const wroteMemory = JSON.stringify(before.memory) !== JSON.stringify(db.memory);
  const wroteLog = JSON.stringify(before.log) !== JSON.stringify(db.log);
  const wroteFiles =
    JSON.stringify([before.level0, before.level1]) !== JSON.stringify([db.level0, db.level1]);
  const active = (zone: LsmStep['zone'], wrote: boolean) =>
    step?.zone === zone ? (wrote ? 'write' : 'read') : null;
  const oldFiles = new Set(allFiles(before).map((f) => f.id));

  const file = (f: DataFile) => (
    <FileCard
      key={f.id}
      file={f}
      step={step}
      isNew={!oldFiles.has(f.id)}
      isOld={isOld}
      internals={internals}
    />
  );
  // In the chapters, the place for files only shows up once memory is about to become one.
  const showFiles = !beat || files.length > 0 || !['empty', 'two-places', 'two-orders'].includes(beat.id);

  return (
    <div className={`flow ${showFiles ? '' : 'no-files'}`}>
      <div className="arrivals">
        <Arrivals step={step} commands={step ? [] : (beat?.commands ?? [])} />
      </div>

      <div className="stores">
        <Zone
          title="Memory"
          note={`${guessing ? '' : 'Sorted by key. '}Room for ${MEMORY_LIMIT}.`}
          filled
          active={active('Memory', wroteMemory)}
          extra={
            <>
              {probeAt === 'memory' && <Probe label={step!.probe!.label} />}
              {step?.verdicts.memory && <span className="verdict">{VERDICTS[step.verdicts.memory]}</span>}
            </>
          }
        >
          <div className="stack">
            {db.memory.map((e) => (
              <Row
                key={e.seq}
                entry={e}
                fid={`mem:${e.seq}`}
                from={`doc:${e.key}|log:${e.seq}|tray`}
                tone={has(step?.memory, e.seq) ? (wroteMemory ? 'write' : 'read') : ''}
              />
            ))}
            {Array.from({ length: Math.max(0, MEMORY_LIMIT - db.memory.length) }, (_, i) => (
              <div key={`free-${i}`} className="entry none">
                free
              </div>
            ))}
          </div>
        </Zone>
        <Zone
          title="Log on disk"
          note="In order of arrival. Only read after a crash."
          active={active('Log', wroteLog)}
        >
          <div className="stack">
            {db.log.map((e, i) => (
              <Row
                key={e.seq}
                entry={e}
                order={i + 1}
                fid={`log:${e.seq}`}
                from={`doc:${e.key}|tray`}
                tone={has(step?.log, e.seq) ? (wroteLog ? 'write' : 'read') : ''}
              />
            ))}
            {!db.log.length && <p className="blank">Empty.</p>}
          </div>
        </Zone>
      </div>

      {showFiles && (
        <Zone
          title="Files on disk"
          note={guessing ? undefined : 'Sorted by key. Once written, a file never changes.'}
          className="files-zone"
          active={active('Files', wroteFiles)}
          extra={
            !beat && (
              <span className="row end">
                <button aria-pressed={internals} onClick={() => setInternals(!internals)}>
                  Filters and blocks
                </button>
              </span>
            )
          }
        >
          {!files.length && <p className="blank">No files yet. Memory becomes one when it is full.</p>}
          {db.level0.length > 0 && (
            <>
              <h4>New files, newest first</h4>
              <div className="file-grid">{db.level0.map(file)}</div>
            </>
          )}
          {db.level1.length > 0 && (
            <>
              <h4>Merged files, in key order</h4>
              <div className="file-grid">{db.level1.map(file)}</div>
            </>
          )}
        </Zone>
      )}
    </div>
  );
}

function FileCard(props: {
  file: DataFile;
  step: LsmStep | null;
  isNew: boolean;
  isOld: (e: Entry) => boolean;
  internals: boolean;
}) {
  const { file, step, isNew, isOld, internals } = props;
  const on = !!step?.files?.includes(file.id);
  const verdict = step?.verdicts.files[file.id];
  const tone = on ? (isNew ? 'write' : 'read') : '';
  const bits = step?.bits?.file === file.id ? step.bits.at : null;
  const block = step?.block?.file === file.id ? step.block.at : null;
  const showBlocks = internals || block !== null;

  const rows: ReactNode[] = [];
  file.entries.forEach((e, i) => {
    if (showBlocks && i % BLOCK_SIZE === 0) {
      const n = i / BLOCK_SIZE;
      rows.push(
        <small key={`block-${n}`} className={`block-name ${n === block ? 'read' : ''}`}>
          block {n + 1}
          {n === block && ': read'}
        </small>,
      );
    }
    rows.push(
      <Row
        key={e.seq}
        entry={e}
        old={isOld(e)}
        fid={`file:${file.id}:${e.seq}`}
        alias={`stored:${e.seq}`}
        from={`mem:${e.seq}|stored:${e.seq}|tray`}
        tone={step?.entries?.includes(entryKey(file.id, e.seq)) ? (isNew ? 'write' : 'read') : ''}
      />,
    );
  });

  return (
    <article
      className={`data-file ${tone} ${verdict && SKIPPED.includes(verdict) ? 'skipped' : ''}`}
      data-focus={on ? 'item' : undefined}
    >
      <header>
        <b>File {file.id}</b>
        <small>
          {firstKey(file)} to {lastKey(file)}
        </small>
      </header>
      {(step?.probe?.at === file.id || verdict) && (
        <div className="door">
          {step?.probe?.at === file.id && <Probe label={step.probe.label} />}
          {verdict && <span className="verdict">{VERDICTS[verdict]}</span>}
        </div>
      )}
      {(internals || bits) && (
        <div className="filter">
          <small>Bloom filter</small>
          <span className="bits">
            {file.bloom.map((b, i) => (
              <i key={i} className={`${b ? 'set' : ''} ${bits?.includes(i) ? 'ring' : ''}`} />
            ))}
          </span>
        </div>
      )}
      <div className="stack">{rows}</div>
    </article>
  );
}

/** Documents on their way in, or the answer on its way out. */
function Arrivals({ step, commands }: { step: LsmStep | null; commands: string[] }) {
  if (step?.probe?.at === 'answer') {
    const found = step.kind === 'answer' || step.kind === 'range-merge';
    return (
      <Zone title="Answer" className="tray-zone">
        <div className="tray-body" data-fid="tray" data-focus="item">
          <Probe label={step.probe.label} />
          <p>{found ? step.text : 'No such document.'}</p>
        </div>
      </Zone>
    );
  }
  const waiting = commands.flatMap((text) => {
    const c = parseCommand(text);
    if (c.type === 'insert') return [{ key: c.key, body: describe(c.fields) }];
    if (c.type === 'delete') return [{ key: c.key, body: 'delete' }];
    return [];
  });
  const e = step?.incoming;
  const cards = e ? [{ key: e.key, body: e.deleted ? 'delete' : describe(e.fields) }] : waiting;
  return (
    <Zone title={step?.probe ? 'Looking for' : 'Arriving'} className="tray-zone">
      <div className="tray-body" data-fid="tray">
        {cards.map((c, i) => (
          <div key={`${c.key}-${i}`} className="doc-card" data-fid={`doc:${c.key}`} data-from="tray">
            <b>{c.key}</b>
            <span>{c.body}</span>
          </div>
        ))}
        {step?.probe && <span className="wanted">{step.probe.label}</span>}
        {!cards.length && !step?.probe && <p className="blank">Nothing right now.</p>}
      </div>
    </Zone>
  );
}
