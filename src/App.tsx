import { useEffect, useState } from 'react';
import { NoSqlPage } from './pages/nosql/NoSqlPage';
import { isProblemHash, ProblemsPage } from './pages/problems/ProblemsPage';
import { RacePage } from './pages/race/RacePage';
import { PostgresPage } from './pages/postgres/PostgresPage';

const PAGES = { postgres: 'PostgreSQL', nosql: 'NoSQL', problems: 'Problems', race: 'Race' } as const;
type PageId = keyof typeof PAGES;

const fromHash = (): PageId => {
  const id = location.hash.slice(1);
  return isProblemHash(id) ? 'problems' : id === 'nosql' || id === 'race' ? id : 'postgres';
};

export function App() {
  const [page, setPage] = useState(fromHash);
  const [raceOpened, setRaceOpened] = useState(page === 'race');
  if (page === 'race' && !raceOpened) setRaceOpened(true);
  useEffect(() => {
    const onHash = () => setPage(fromHash());
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  return (
    <>
      <header className="site">
        <h1>Database internals visualizer</h1>
        <nav aria-label="Pages">
          {(Object.keys(PAGES) as PageId[]).map((id) => (
            <a key={id} className="button" href={`#${id}`} aria-current={id === page ? 'page' : undefined}>
              {PAGES[id]}
            </a>
          ))}
        </nav>
      </header>
      {/* All stay mounted so that switching does not lose anyone's place. */}
      <main hidden={page !== 'postgres'}>
        <PostgresPage active={page === 'postgres'} />
      </main>
      <main hidden={page !== 'nosql'}>
        <NoSqlPage active={page === 'nosql'} />
      </main>
      <main hidden={page !== 'problems'}>
        <ProblemsPage active={page === 'problems'} />
      </main>
      <main hidden={page !== 'race'}>{raceOpened && <RacePage active={page === 'race'} />}</main>
    </>
  );
}
