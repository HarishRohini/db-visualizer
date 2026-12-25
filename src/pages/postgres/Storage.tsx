import { formatLsn, heapKey, indexKey, type PgDb, type PgStep } from '../../engine/postgres';
import { Zone } from '../../player/Zone';

const OPS: Record<string, string> = {
  'Heap/INSERT': 'Row added',
  'Heap/INSERT+INIT': 'Row added on a new page',
  'Heap/UPDATE': 'Row version moved',
  'Heap/HOT_UPDATE': 'Row version added',
  'Heap/DELETE': 'Row marked deleted',
  'Heap2/PRUNE_VACUUM_SCAN': 'Dead rows removed',
  'Btree/INSERT_LEAF': 'Key added',
  'Btree/INSERT_UPPER': 'Signpost added',
  'Btree/SPLIT_L': 'Index block split',
  'Btree/SPLIT_R': 'Index block split',
  'Btree/NEWROOT': 'New index root',
  'XLOG/FPI': 'Index block written',
  'Heap2/VISIBLE': 'Page marked all-visible',
  'Btree/VACUUM': 'Keys removed',
  'Btree/UNLINK_PAGE': 'Index block removed',
  'Transaction/COMMIT': 'Commit',
  'Transaction/ABORT': 'Abort',
  'XLOG/CHECKPOINT_ONLINE': 'Checkpoint',
  'Storage/CREATE': 'File created',
  'Storage/TRUNCATE': 'File shortened',
};

export const pageName = (db: PgDb, key: string) => {
  const [file, n] = key.split(':');
  if (db.tables[file]) return `${file}, page ${n}`;
  return `${file.endsWith('_pkey') ? `${file.slice(0, -5)} index` : file}, block ${n}`;
};

export function Storage({
  db,
  before,
  step,
  detail,
  guessing = false,
}: {
  db: PgDb;
  before: PgDb;
  step: PgStep | null;
  detail: boolean;
  /** Hide what is on disk while the learner is guessing. */
  guessing?: boolean;
}) {
  const keys = Object.values(db.tables).flatMap((t) => [
    ...t.heap.map((_, p) => heapKey(t.name, p)),
    ...t.indexes.flatMap((ix) => [0, ...Object.keys(ix.nodes).map(Number)].map((b) => indexKey(ix.name, b))),
  ]);
  const written = (key: string) => step?.kind === 'checkpoint-write' && step.pages.includes(key);
  const recovering = !!step && (step.kind === 'crash' || step.kind.startsWith('redo'));
  /** After a crash there is no newer copy in memory, but the log knows of one. */
  const behindLog = (key: string) =>
    recovering && db.wal.some((r) => (r.pages[key]?.lsn ?? 0) > (db.disk[key]?.lsn ?? 0));
  const covered = <p className="blank">Make your guess first.</p>;
  return (
    <div className="storage">
      <Zone title="Memory" note={`Pages are read and changed here. There is room for ${db.frames.length}.`}>
        <div className="tiles">
          {db.frames.map((f, i) =>
            f ? (
              <div
                key={f.key}
                data-fid={`mem:${f.key}`}
                className={`tile ${f.dirty ? 'dirty' : ''} ${step?.pages.includes(f.key) ? 'on' : ''}`}
              >
                <b>{pageName(db, f.key)}</b>
                {f.dirty ? 'changed' : 'same as disk'}
                {detail && `, use count ${f.usage}`}
              </div>
            ) : (
              <div key={i} className="tile none">
                empty
              </div>
            ),
          )}
        </div>
      </Zone>
      <Zone
        title="Data files on disk"
        note={guessing ? undefined : 'Changed pages arrive here later, not at commit.'}
        active={step?.zone === 'Disk' ? (recovering ? 'read' : 'write') : null}
      >
        {guessing ? (
          covered
        ) : (
          <div className="tiles">
            {keys.map((k) => {
              const stale = db.frames.some((f) => f?.key === k && f.dirty) || behindLog(k);
              const there = db.disk[k];
              return (
                <div
                  key={k}
                  className={`tile ${there ? (stale ? 'stale' : '') : 'none'} ${written(k) ? 'write' : ''}`}
                  data-fid={there && !stale ? `disk:${k}` : undefined}
                  data-from={`mem:${k}`}
                >
                  <b>{pageName(db, k)}</b>
                  {there ? (stale ? 'out of date' : 'up to date') : 'not written yet'}
                </div>
              );
            })}
            {!keys.length && <p className="blank">No pages yet.</p>}
          </div>
        )}
      </Zone>
      <Zone
        title="Log on disk"
        still
        note={
          guessing
            ? undefined
            : db.lsn === db.flushed
              ? 'Newest first. Everything in it is safe.'
              : 'Newest first. The latest records reach the disk at commit.'
        }
        active={step?.zone === 'Log' ? (recovering ? 'read' : 'write') : null}
      >
        {guessing ? (
          covered
        ) : (
          <>
            <table>
              <tbody>
                {db.wal
                  .slice(-7)
                  .reverse()
                  .map((r) => (
                    <tr key={r.lsn} className={r.lsn >= before.lsn ? 'fresh' : ''}>
                      {detail && <td>{formatLsn(r.lsn)}</td>}
                      <td>{detail ? r.op : (OPS[r.op] ?? r.op)}</td>
                      <td>{r.info}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
            {!db.wal.length && <p className="blank">Empty.</p>}
          </>
        )}
      </Zone>
    </div>
  );
}
