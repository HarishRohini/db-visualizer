import { useEffect, useState } from 'react';
import { NoSqlPage } from './pages/nosql/NoSqlPage';
import { PostgresPage } from './pages/postgres/PostgresPage';

const PAGES = { postgres: 'PostgreSQL', nosql: 'NoSQL' } as const;
type PageId = keyof typeof PAGES;

const fromHash = (): PageId => (location.hash === '#nosql' ? 'nosql' : 'postgres');

export function App() {
  const [page, setPage] = useState(fromHash);
  useEffect(() => {
    const onHash = () => setPage(fromHash());
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  return (
    <>
      <header className="site">
        <h1>Database internals visualizer</h1>
        <nav aria-label="Databases">
          {(Object.keys(PAGES) as PageId[]).map((id) => (
            <a key={id} className="button" href={`#${id}`} aria-current={id === page ? 'page' : undefined}>
              {PAGES[id]}
            </a>
          ))}
        </nav>
      </header>
      {/* Both stay mounted so that switching does not lose anyone's place. */}
      <main hidden={page !== 'postgres'}>
        <PostgresPage active={page === 'postgres'} />
      </main>
      <main hidden={page !== 'nosql'}>
        <NoSqlPage active={page === 'nosql'} />
      </main>
    </>
  );
}
