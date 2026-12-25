import { useMemo, useState } from 'react';
import type { LsmDb, LsmStep } from '../../engine/lsm';
import { Journey } from '../../player/Journey';
import { NOSQL_TERMS } from '../../player/terms';
import { DocumentsScene, KeyValueScene } from './DocumentsScene';
import { EXPERIMENTS, makeConfig, moreUsers, SAMPLES, summary, WHY, type Documents } from './journey';
import { NoSqlScene } from './NoSqlScene';

const STANDARD = makeConfig({ ...SAMPLES }).beats.flatMap((b) => b.commands ?? []);

export function NoSqlPage({ active }: { active: boolean }) {
  const [docs, setDocs] = useState<Documents>({ ...SAMPLES });
  const config = useMemo(() => makeConfig(docs), [docs]);
  return (
    <Journey<LsmDb, LsmStep>
      config={config}
      address="nosql"
      standard={STANDARD}
      active={active}
      theme="nosql"
      terms={NOSQL_TERMS}
      why={WHY}
      experiments={EXPERIMENTS}
      bulk={{ label: 'Add 20 users', commands: moreUsers }}
      inputLabel="Run a command: insert, find, delete, range, flush, merge or crash"
      placeholder={'insert {"_id": "user:08", "name": "Jim"}'}
      exploreIntro="The users you stored are still here. Write your own document, or pick an experiment. Everything you run can be stepped through, forward and back."
      summary={summary}
      scene={(p) =>
        p.beat?.id === 'documents' ? (
          <DocumentsScene docs={docs} onChange={setDocs} />
        ) : p.beat?.id === 'key-value' ? (
          <KeyValueScene doc={docs['user:03']} />
        ) : (
          <NoSqlScene {...p} />
        )
      }
    />
  );
}
