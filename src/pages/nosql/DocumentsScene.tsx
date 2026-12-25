import { useState } from 'react';
import { parseDocument } from '../../engine/lsm';
import { Zone } from '../../player/Zone';
import { SAMPLES, type Documents, type SampleId } from './journey';

const ORDER = Object.keys(SAMPLES) as SampleId[];

/** The sample documents. They can be edited, as long as the _id stays the same. */
export function DocumentsScene({ docs, onChange }: { docs: Documents; onChange: (docs: Documents) => void }) {
  return (
    <Zone title="Sample documents" note="Click into one to change it. Add a field, or remove one." filled>
      <div className="cards">
        {ORDER.map((id) => (
          <DocumentCard
            key={id}
            id={id}
            text={docs[id]}
            onChange={(text) => onChange({ ...docs, [id]: text })}
          />
        ))}
      </div>
    </Zone>
  );
}

function DocumentCard({
  id,
  text,
  onChange,
}: {
  id: SampleId;
  text: string;
  onChange: (text: string) => void;
}) {
  const [draft, setDraft] = useState(text);
  const [error, setError] = useState('');
  const edit = (value: string) => {
    setDraft(value);
    try {
      if (parseDocument(value).key !== id)
        throw new Error(`keep "_id": "${id}" so that the next screens still work`);
      setError('');
      onChange(value);
    } catch (e) {
      setError(`${(e as Error).message}. The last valid version will be used.`);
    }
  };
  return (
    <div className="card">
      <label htmlFor={`doc-${id}`}>
        found by <mark>{id}</mark>
      </label>
      <textarea
        id={`doc-${id}`}
        rows={6}
        spellCheck={false}
        value={draft}
        onChange={(e) => edit(e.target.value)}
        aria-invalid={!!error}
      />
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/** One document taken apart. */
export function KeyValueScene({ doc }: { doc: string }) {
  const { key, fields } = parseDocument(doc);
  const value = JSON.stringify(fields);
  const bytes = new TextEncoder().encode(value);
  return (
    <Zone title="Inside the storage engine" filled>
      <div className="key-value">
        <pre className="card">{doc}</pre>
        <span className="big-arrow" aria-hidden="true" />
        <div className="pair">
          <div className="half">
            <h4>Key</h4>
            <mark>{key}</mark>
            <small>Used to sort and to search</small>
          </div>
          <div className="half">
            <h4>Value</h4>
            <code>{value}</code>
            <small>
              {bytes.length} bytes:{' '}
              {[...bytes.slice(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}
              {bytes.length > 10 && ' …'}
            </small>
          </div>
        </div>
      </div>
    </Zone>
  );
}
