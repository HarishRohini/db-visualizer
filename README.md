# Database internals visualizer

See what happens inside a database when you create a table, insert, look up, update and delete, one step at a
time. For developers who know SQL but have never looked underneath.

There are two databases, each with its own small simulated storage engine:

- **PostgreSQL**: catalog, table pages, B-tree index, row versions, memory, log, checkpoint and vacuum.
- **NoSQL**: JSON documents in an LSM-tree, the design behind Cassandra and RocksDB. Log, sorted memory,
  files, Bloom filters and merging.

A third page, **Problems**, starts from things developers notice at work: a table that keeps getting slower to read,
and inserts that slowed down after a switch to random ids. You guess, look inside, fix it and compare the numbers.

The two database pages each start empty, build up a small data set in guided chapters, and then let you run your own commands
on it. Everything runs in the browser. There is no server and no real database.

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

## How it fits together

```
src/engine/postgres   SQL parser, pages, B-tree, buffers, log, vacuum
src/engine/lsm        Commands, memory, files, Bloom filters, merging
src/player            Chapters, step controls, flying elements (shared by both pages)
src/pages/postgres    Chapters, experiments and pictures for PostgreSQL
src/pages/nosql       The same for NoSQL
src/pages/problems    Problems, and the measurements behind them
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
- There is one session. Every statement commits on its own.
- The PostgreSQL planner follows simple rules instead of estimating costs.
- NoSQL memory holds 4 documents instead of megabytes, and there are two levels of files.
- The behaviour has not been compared with real servers.

## What is next

See the [roadmap](docs/roadmap.md).
