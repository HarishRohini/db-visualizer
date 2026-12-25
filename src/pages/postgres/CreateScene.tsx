import { useState } from 'react';
import type { PgDb, PgStep } from '../../engine/postgres';
import { Zone } from '../../player/Zone';

const COLUMNS = [
  ['id', 'int', 'PRIMARY KEY'],
  ['name', 'text', ''],
  ['age', 'int', ''],
];

/** The table as a description, then as two empty files. */
export function CreateScene({ step, db }: { step: PgStep | null; db: PgDb }) {
  const files = Object.values(db.tables);
  return (
    <div className="create">
      <Zone title="The statement" className="statement">
        <pre>
          CREATE TABLE <mark data-fid="stmt:table">users</mark>
          {' (\n'}
          {COLUMNS.map(([name, type, extra], i) => (
            <span key={name}>
              {'  '}
              <mark data-fid={`stmt:${name}`}>{`${name} ${type}`}</mark>
              {extra && (
                <>
                  {' '}
                  <mark data-fid="stmt:pk">{extra}</mark>
                </>
              )}
              {i < COLUMNS.length - 1 ? ',\n' : '\n'}
            </span>
          ))}
          )
        </pre>
      </Zone>
      <Zone
        title="Catalog"
        note="PostgreSQL’s own tables about your tables"
        filled
        active={step?.zone === 'Catalog' ? 'write' : null}
      >
        <div className="catalog">
          <div>
            <h4>pg_class: tables and indexes</h4>
            {db.classes.map((c) => (
              <span
                key={c.name}
                className={`line ${step?.kind === 'catalog-table' ? 'write' : ''}`}
                data-fid={`class:${c.name}`}
                data-from={c.kind === 'index' ? 'stmt:pk' : 'stmt:table'}
              >
                {c.name}
                <small>{c.kind}</small>
              </span>
            ))}
            {!db.classes.length && <p className="blank">Nothing of yours yet</p>}
          </div>
          <div>
            <h4>pg_attribute: columns</h4>
            {db.attributes.map((a) => (
              <span
                key={a.name}
                className={`line ${step?.kind === 'catalog-columns' ? 'write' : ''}`}
                data-fid={`attr:${a.name}`}
                data-from={`stmt:${a.name}`}
              >
                {a.table}.{a.name}
                <small>{a.type}</small>
              </span>
            ))}
            {!db.attributes.length && <p className="blank">Nothing of yours yet</p>}
          </div>
        </div>
      </Zone>
      <Zone
        title="Disk"
        note="Every table and every index is a file"
        active={step?.zone === 'Disk' ? 'write' : null}
        className="disk"
      >
        <div className="files">
          {files.map((t) => (
            <span
              key={t.name}
              className={`file ${step?.kind === 'create-heap' ? 'write' : ''}`}
              data-fid={`file:${t.name}`}
              data-from={`class:${t.name}`}
            >
              <b>{t.name}</b>
              the rows
              <small>0 bytes, no pages yet</small>
            </span>
          ))}
          {files
            .filter((t) => t.indexes.length)
            .map((t) => (
              <span
                key={t.name}
                className={`file ${step?.kind === 'create-index' ? 'write' : ''}`}
                data-fid={`file:${t.name}_pkey`}
                data-from="stmt:pk"
              >
                <b>{t.name}_pkey</b>
                the index
                <small>block 0 says: no root yet</small>
              </span>
            ))}
          {!files.length && <p className="blank">Empty. No files.</p>}
        </div>
      </Zone>
    </div>
  );
}

const PARTS = {
  header: [
    'Page header',
    '24 bytes',
    'Says where the free space starts and ends, and which log record last changed the page.',
  ],
  slots: [
    'Slots',
    '4 bytes each, growing down',
    'A numbered list at the top. Slot 1 says where row 1 starts, and so on. The index points at slots, so a row can be moved inside its page without anyone noticing.',
  ],
  free: [
    'Free space',
    'shrinks from both sides',
    'New slots eat into it from above and new rows from below. When a row no longer fits, it goes to another page.',
  ],
  rows: [
    'Rows',
    'about 40 bytes each, growing up',
    'Each row starts with 24 bytes of bookkeeping: who created it, who deleted it, and where its next version is. After that come id, name and age.',
  ],
} as const;

/** A page before there is one. */
export function Anatomy() {
  const [part, setPart] = useState<keyof typeof PARTS>('slots');
  const [title, size, text] = PARTS[part];
  return (
    <Zone title="A page of the users table" note="Preview: the file is still empty" filled>
      <div className="anatomy">
        <div className="outline">
          {(Object.keys(PARTS) as (keyof typeof PARTS)[]).map((id) => (
            <button key={id} className={`part ${id}`} aria-pressed={id === part} onClick={() => setPart(id)}>
              <b>{PARTS[id][0]}</b>
              {id === 'slots' && <span>1 2 3 ↓</span>}
              {id === 'rows' && <span>↑ row 3, row 2, row 1</span>}
            </button>
          ))}
        </div>
        <div className="about" aria-live="polite">
          <h4>{title}</h4>
          <small>{size}</small>
          <p>{text}</p>
        </div>
      </div>
    </Zone>
  );
}
