import { useEffect, useState } from 'react';
import { route } from './player/link';
import { NoSqlPage } from './pages/nosql/NoSqlPage';
import { isProblemHash, ProblemsPage } from './pages/problems/ProblemsPage';
import { RacePage } from './pages/race/RacePage';
import { SessionsPage } from './pages/sessions/SessionsPage';
import { PostgresPage } from './pages/postgres/PostgresPage';

const PAGES = {
  postgres: 'PostgreSQL',
  nosql: 'NoSQL',
  problems: 'Problems',
  race: 'Race',
  sessions: 'Sessions',
} as const;
type PageId = keyof typeof PAGES;

const fromHash = (): PageId => {
  const { id } = route();
  return isProblemHash(id) ? 'problems' : Object.hasOwn(PAGES, id) ? (id as PageId) : 'postgres';
};

export function App() {
  const [page, setPage] = useState(fromHash);
  const [opened, setOpened] = useState<PageId[]>([page]);
  if (!opened.includes(page)) setOpened([...opened, page]);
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
      {/* All stay mounted once opened, so that switching does not lose anyone's place. */}
      <main hidden={page !== 'postgres'}>
        <PostgresPage active={page === 'postgres'} />
      </main>
      <main hidden={page !== 'nosql'}>
        <NoSqlPage active={page === 'nosql'} />
      </main>
      <main hidden={page !== 'problems'}>
        <ProblemsPage active={page === 'problems'} />
      </main>
      <main hidden={page !== 'sessions'}>
        {opened.includes('sessions') && <SessionsPage active={page === 'sessions'} />}
      </main>
      <main hidden={page !== 'race'}>{opened.includes('race') && <RacePage active={page === 'race'} />}</main>
    </>
  );
}
