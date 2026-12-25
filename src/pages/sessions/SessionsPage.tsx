import type { PgDb, PgStep } from '../../engine/postgres';
import { Journey } from '../../player/Journey';
import { POSTGRES_TERMS } from '../../player/terms';
import { SessionsScene } from './SessionsScene';
import { config, EXPERIMENTS, NAMES, summary, WHY } from './stories';

export function SessionsPage({ active }: { active: boolean }) {
  return (
    <Journey<PgDb, PgStep>
      config={config}
      address="sessions"
      active={active}
      theme="sessions"
      terms={POSTGRES_TERMS}
      why={WHY}
      experiments={EXPERIMENTS}
      speakers={NAMES}
      inputLabel="Run SQL as"
      placeholder="UPDATE users SET age = 50 WHERE id = 1"
      exploreIntro="Two sessions, one table. Open a transaction in one of them, change something, and see what the other one gets."
      summary={summary}
      scene={(p) => <SessionsScene {...p} />}
    />
  );
}
