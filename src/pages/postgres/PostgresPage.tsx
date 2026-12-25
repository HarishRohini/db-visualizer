import type { PgDb, PgStep } from '../../engine/postgres';
import { Journey } from '../../player/Journey';
import { POSTGRES_TERMS } from '../../player/terms';
import { config, EXPERIMENTS, moreRows, summary, WHY } from './journey';
import { PostgresScene } from './PostgresScene';

export function PostgresPage({ active }: { active: boolean }) {
  return (
    <Journey<PgDb, PgStep>
      config={config}
      address="postgres"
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
      scene={(p) => <PostgresScene {...p} />}
    />
  );
}
