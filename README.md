# Database internals visualizer

See what happens inside a database when you create a table, insert, look up, update and delete, one step at a
time. For developers who know SQL but have never looked underneath.

There are two databases, each with its own small simulated storage engine:

- **PostgreSQL**: catalog, table pages, B-tree index, row versions, memory, log, checkpoint and vacuum.
- **NoSQL**: JSON documents in an LSM-tree, the design behind Cassandra and RocksDB. Log, sorted memory,
  files, Bloom filters and merging.

Three more pages build on them:

- **Problems** starts from things developers notice at work: a table that keeps getting slower to read, inserts
  that slowed down after a switch to random ids, an index that is ignored, and what `SELECT *` costs. You guess,
  look inside, fix it and compare the numbers.
- **Race** runs the same work on both engines and counts what each one reads, writes and keeps.
- **Sessions** puts two transactions side by side: who sees which version, who waits, a deadlock, and a
  transaction someone forgot to close.

The two database pages each start empty, build up a small data set in guided chapters, and then let you run your own commands
on it. In the PostgreSQL playground you can add indexes, `EXPLAIN` a query and see its plan next to the pages it
reads, and pull the plug to watch the log bring everything back. **Settings** changes the size of pages, index blocks
and memory. **Share** makes a link that opens the same data at the same step. The link holds the commands
themselves, and nothing is sent anywhere.

Everything runs in the browser. There is no server and no real database.

## Run it

```bash
npm install
npm run dev
```

| Command             | What it does                                                        |
| ------------------- | ------------------------------------------------------------------- |
| `npm test`          | Engine tests, including random commands checked against a plain map |
| `npm run e2e`       | Browser tests (run `npx playwright install chromium` once first)    |
| `npm run typecheck` | TypeScript                                                          |
| `npm run format`    | Prettier                                                            |
| `npm run build`     | Static site in `dist/`                                              |

### Compare with a real PostgreSQL server

The engine can be checked against a real server (tested with version 16, with the `pageinspect` extension available).
The test creates a database called `db_visualizer_check` and drops it afterwards:

```bash
DATABASE_CHECK=1 PGHOST=localhost PGPORT=5432 PGUSER=postgres npx vitest run src/engine/postgres/real.test.ts
```

It needs `psql`. Without `DATABASE_CHECK` it is skipped.

## How it fits together

```
src/engine/postgres   SQL parser, pages, B-tree, buffers, log, vacuum
src/engine/lsm        Commands, memory, files, Bloom filters, merging
src/player            Chapters, step controls, flying elements (shared by both pages)
src/pages/postgres    Chapters, experiments and pictures for PostgreSQL
src/pages/nosql       The same for NoSQL
src/pages/problems    Problems, and the measurements behind them
src/pages/race        The race; the counting is in src/engine/compare.ts
src/pages/sessions    Two sessions
e2e                   Browser tests
```

An engine takes a database and a command, and returns a list of steps. Every step has a title, an explanation,
what to highlight, and a complete snapshot of the database at that moment. Snapshots are what make it
possible to pause in the middle of a page split or to go backwards. The engines know nothing about the screen.

The pictures are drawn from the current snapshot alone. Movement comes from `useFlights`: an element with a
`data-fid` is remembered, and flies to its new place when it moves. `data-from` says where a new element came
from.

Chapters are data. To add one, add a beat to `journey.ts` in the page's folder, or a problem to `problems.ts`. The right
answer to a question is a check on what the engine did, so it cannot go out of date.

## What is simplified

- A PostgreSQL page is 256 bytes instead of 8,192, and an index block holds 4 keys, so that both fill up quickly.
- Log records hold whole pages. Real ones mostly describe just the change.
- There are no savepoints, no `SERIALIZABLE`, and transactions are only on the Sessions page.
- The PostgreSQL planner follows simple rules instead of estimating costs.
- NoSQL memory holds 4 documents instead of megabytes, and there are two levels of files.
- PostgreSQL behaviour is compared with a real server by the test above. Crash recovery and the NoSQL engine are not:
  they are checked with random commands against simple models only.

## What is next

See the [roadmap](docs/roadmap.md).
