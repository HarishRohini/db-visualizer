import { useEffect, useMemo, useState } from 'react';
import type { PgDb, PgStep } from '../../engine/postgres';
import { Journey } from '../../player/Journey';
import { route } from '../../player/link';
import { POSTGRES_TERMS } from '../../player/terms';
import { Zone } from '../../player/Zone';
import { config, EXPERIMENTS, moreRows, summary, WHY } from '../postgres/journey';
import { PostgresScene } from '../postgres/PostgresScene';
import { Compare } from './Compare';
import { PROBLEMS, type Problem } from './problems';

export const isProblemHash = (id: string) => id === 'problems' || PROBLEMS.some((p) => p.id === id);
const fromHash = () => PROBLEMS.find((p) => p.id === route().id) ?? null;

export function ProblemsPage({ active }: { active: boolean }) {
  const [open, setOpen] = useState(fromHash);
  /** Problems stay mounted once visited, so nobody loses their place. */
  const [visited, setVisited] = useState<Problem[]>(open ? [open] : []);
  useEffect(() => {
    const onHash = () => {
      if (!isProblemHash(route().id)) return;
      const problem = fromHash();
      setOpen(problem);
      if (problem) setVisited((v) => (v.includes(problem) ? v : [...v, problem]));
      scrollTo(0, 0);
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  return (
    <div className="problems">
      <div className="problem-list" hidden={!!open}>
        <h2>Problems from real projects</h2>
        <p>Start from something you might notice at work. Make a guess, look inside, then fix it.</p>
        <ul>
          {PROBLEMS.map((p) => (
            <li key={p.id}>
              <div>
                <h3>{p.title}</h3>
                <p>{p.symptom}</p>
              </div>
              <a className="button primary" href={`#${p.id}`} aria-label={`Investigate: ${p.title}`}>
                Investigate
              </a>
            </li>
          ))}
        </ul>
      </div>
      {visited.map((p) => (
        <div key={p.id} hidden={p !== open}>
          <p className="crumb">
            <a href="#problems">All problems</a>
            {p.title}
          </p>
          <ProblemJourney problem={p} active={active && p === open} />
        </div>
      ))}
    </div>
  );
}

function ProblemJourney({ problem, active }: { problem: Problem; active: boolean }) {
  const own = useMemo(() => ({ ...config, beats: problem.beats, settings: undefined }), [problem]);
  return (
    <Journey<PgDb, PgStep>
      config={own}
      address={problem.id}
      active={active}
      theme="problems"
      terms={POSTGRES_TERMS}
      why={WHY}
      experiments={EXPERIMENTS}
      bulk={{ label: 'Add 20 rows', commands: moreRows }}
      inputLabel="Run any SQL"
      placeholder="VACUUM users"
      exploreIntro="This is the table from the last screen. Run your own statements on it, or pick an experiment."
      summary={summary}
      scene={(p) => {
        if (p.beat?.id !== 'compare') return <PostgresScene {...p} />;
        if (p.guessing)
          return (
            <Zone title="The numbers" filled>
              <p>Make your guess first.</p>
            </Zone>
          );
        return <Compare data={problem.compare()} />;
      }}
    />
  );
}
