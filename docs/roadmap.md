# Roadmap: from "how it works" to "why my query is slow"

**Status:** proposed. Nothing in here has been built yet.

The app shows how a database stores and finds data. It does not yet show why a developer should care. This plan
adds that, starting with problems people meet at work.

## Order of work

| #   | Milestone                                                 | What a developer gets                                         | Engine work |
| --- | --------------------------------------------------------- | ------------------------------------------------------------- | ----------- |
| 1   | [Scenarios and predictions](#1-scenarios-and-predictions) | Two real problems to investigate, with guesses before answers | None        |
| 2   | [More indexes](#2-more-indexes)                           | Two more problems: an ignored index, and `SELECT *`           | Large       |
| 3   | [EXPLAIN](#3-explain)                                     | A query plan linked to the picture                            | Medium      |
| 4   | [The race](#4-the-race)                                   | One workload on both engines, side by side                    | Small       |
| 5   | [Two sessions](#5-two-sessions)                           | Snapshots, lock waits and a deadlock                          | Large       |
| 6   | [Smaller additions](#6-smaller-additions)                 | Share links, settings, crash recovery, "try it for real"      | Mixed       |

Milestones 1, 4 and 6 stand alone. Milestone 3 needs the plan object from 2. Milestone 5 is last of the large ones
because it changes the rule for which rows are visible, which everything else relies on.

## 1. Scenarios and predictions

### What the learner sees

A third entry in the header, **Problems**, next to PostgreSQL and NoSQL. It lists problems in a developer's words.
Each one runs through the same five stages:

1. **Symptom.** What you would notice at work, in one or two sentences.
2. **Guess.** One question with two to four answers.
3. **Look inside.** The steps, played in the scene that already exists.
4. **Fix.** Run the change, then run the same query again.
5. **Compare.** Before and after, as two or three numbers, and one sentence on what to do in a real database.

### Problem A: "We keep deleting and updating, and the table only gets slower"

The engine already behaves this way. Measured with 10 rows and `UPDATE users SET age = age + 1` on all of them:

| After              | Pages in the table | Pages read to scan 10 rows |
| ------------------ | ------------------ | -------------------------- |
| 10 inserts         | 2                  | 2                          |
| 1 round of updates | 4                  | 4                          |
| 2 rounds           | 6                  | 6                          |
| 4 rounds           | 10                 | 10                         |
| `VACUUM`           | 10                 | 10                         |
| 1 more round       | 10                 | 10                         |

- **Guess:** "After `VACUUM`, how many pages will the scan read?" Most people will say 2. The answer is 10: the space
  can be used again, but the file does not shrink.
- **Fix:** vacuum before the next round, not after four of them. The table then stays small.
- **In a real database:** autovacuum does this. Look at `n_dead_tup` in `pg_stat_user_tables`.

### Problem B: "Inserts got slower after we switched to random ids"

This also works today. Measured with 60 inserts of the same ids, in order and shuffled three different ways:

|                      | In order | Shuffled |
| -------------------- | -------- | -------- |
| Index block splits   | 18       | 23 to 25 |
| Leaf blocks          | 15       | 20       |
| How full a leaf is   | 100%     | 75%      |
| Pages read from disk | 7        | 50 to 63 |
| Pages written        | 33       | 76 to 84 |

- **Guess:** "Which costs more with random ids: the splits, or something else?" Splits rise a little. The real
  difference is that inserts land all over the index, so the pages they need are no longer in memory.
- **Fix:** ids that grow over time, such as `bigint` identity columns or UUID version 7.
- **Simplification to state on screen:** shuffled numbers stand in for UUIDs. A UUID stored as text would take up most
  of a 256-byte page.

### Predictions in the existing chapters

One question at each of these points. "Skip" is always there, nothing is scored, and a wrong answer gets a reason,
not a red cross.

| Page       | Before this screen | Question                               |
| ---------- | ------------------ | -------------------------------------- |
| PostgreSQL | The fifth row      | The index block is full. What happens? |
| PostgreSQL | The sixth row      | Which page will this row go to?        |
| PostgreSQL | Checkpoint         | Which of these are already on disk?    |
| NoSQL      | Ada and Edgar      | In which order will memory hold them?  |
| NoSQL      | Change and delete  | How is a document deleted from a file? |
| NoSQL      | Find Linus         | How many files must be opened?         |

### How to build it

- `src/player/state.ts`: add an optional `question` to `Beat`: the text, the answers, a reason for each, and
  `correct(run)`, which works out the right answer from the engine's own result. A typed-in answer could go stale when
  the engine changes; this cannot.
- `JourneyState` gets the chosen answer. `next` stops at an unanswered question; Play stops there too.
- New `src/pages/problems/`: `problems.ts` holds each problem as data, `ProblemPage.tsx` shows them, and
  `Compare.tsx` shows before and after. The PostgreSQL `Scene` moves out of `PostgresPage.tsx` so both can use it.
- Setup commands run through `bulk`, which already folds many commands into one step.
- Routes: `#problems`, `#bloat`, `#random-ids`.

### Done when

- Both problems can be played from symptom to comparison, on desktop and phone, with keyboard only.
- An engine test pins the shape of each table above: scans grow every round, `VACUUM` does not shrink this table, and
  shuffled inserts read more pages than ordered ones.
- Every prediction's right answer comes from a run, and a test checks that exactly one answer is right.

## 2. More indexes

### Problem C: "There is an index on name, but the query does not use it"

`WHERE lower(name) = 'ada'` reads the whole table, because the index is sorted by `name`, not by `lower(name)`.
**Fix:** `CREATE INDEX ON users (lower(name))`.

### Problem D: "`SELECT *` is slow, but selecting one column is fast"

With an index on `(age, name)`, `SELECT name ... WHERE age = 30` can be answered from the index alone. `SELECT *`
has to visit the table for every row. **Guess:** "How many table pages will each one read?"

**The catch worth showing:** after an update, the page is no longer marked all-visible, so even the first query
goes back to the table until the next `VACUUM`.

### Also visible for free

Today, updating `age` leaves the index alone (a HOT update). Once `age` is indexed, the same update has to add an
entry to every index. That shows what each extra index costs.

### How to build it

The engine currently assumes one index per table. That is the main change:

| Now                                                    | Needed                                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------- |
| `Table` holds `hasIndex`, `nodes`, `root`, `lastBlock` | `Table.indexes: Index[]`, each with those plus name, keys, unique |
| `indexKey()` always adds `_pkey`                       | It takes the index name                                           |
| `IndexEntry.key` is one value                          | A list of values, compared left to right, nulls last              |
| `pageName()` and `summary()` look for `_pkey`          | Look the file up in the catalog                                   |
| `scan()` chooses between primary key and full scan     | Returns a `Plan` object, which milestone 3 prints                 |
| An update is HOT when the primary key is unchanged     | HOT when no column used by any index has changed                  |
| `VACUUM` cleans one index                              | It cleans every index before it frees slots                       |

New to the parser: `CREATE INDEX [name] ON table (...)`, `DROP INDEX`, and `lower(column)` in conditions and index keys.
New to the engine: an all-visible mark per table page, set by `VACUUM` and cleared by any change to that page.

On screen, the index area gets one tab per index. The active index is picked by the current step.

**Do it in two commits.** First move the primary key into `Table.indexes` with no change in behaviour, so the existing
tests prove nothing broke. Then add new kinds of index.

### Done when

- Both problems play through, and the existing tests pass unchanged after the first commit.
- The random test creates and drops indexes along the way. After every statement, each index holds exactly one
  entry for each row version that needs one, and a query gives the same rows with and without indexes.

## 3. EXPLAIN

`EXPLAIN` and `EXPLAIN ANALYZE` print a plan the way PostgreSQL does. Point at a line, or focus it, and the pages it
touched light up. Every result in Explore also gets a "Show plan" button.

```
Index Scan using users_pkey on users  (actual rows=1)
  Index Cond: (id = 25)
  Buffers: shared hit=3
```

- The text is printed from the `Plan` object and the step counters, so it cannot disagree with the picture.
- Node types: Seq Scan, Index Scan, Index Only Scan. PostgreSQL also has bitmap scans, which this engine does not do.
- **No made-up costs or timings.** The planner here follows fixed rules, so `cost=` is left out and the page says why.
- A short "How to read this" explains each part.

**Done when** the buffer counts match the pages highlighted, checked by a test for every node type.

## 4. The race

One workload runs on both engines at once, on a new page at `#race`.

- **Workloads:** insert in random order, change the same few rows many times, find by key, read a range, and a mix.
- **Controls:** number of operations (up to 200), play, pause, step, and speed.
- **On screen:** each engine as a small map of pages or files that light up when touched, and running totals:
  pages or blocks read, pages or files written, log records, and space used compared with live data.
- **Ending:** a sentence worked out from the totals, such as "The LSM-tree wrote fewer times, but had to look in more
  places to read".

### Making the comparison fair

This needs care, because it is easy to mislead here:

- The engines count different things. A PostgreSQL page is 256 bytes, and an LSM block is two entries. Both must
  be turned into bytes, using one shared size for each row.
- A file written during a merge must count at its full size. That is the real cost of an LSM-tree.
- PostgreSQL must run a checkpoint at the end, and the LSM-tree must write out its memory, so neither hides unfinished
  work.
- It counts work, not time. The page must say so: these are not benchmark results.

**How to build it:** `src/engine/compare.ts` turns a workload into commands for both engines and adds up the
totals. Every step carries a full snapshot, which is too much for 200 operations on two engines, so `run` gets an option
to keep only the last step.

**Done when** both engines hold the same rows after every workload, the totals match a hand-counted example, and a
200-operation race stays smooth on a phone.

## 5. Two sessions

Two SQL consoles, A and B, on one table. The scene marks which row versions each of them can see.

1. **Old and new at once.** A updates a row and does not commit. B still reads the old version. A commits, and B
   reads the new one.
2. **Waiting.** A and B update the same row. B waits until A commits or rolls back.
3. **Deadlock.** Each holds a row that the other needs. PostgreSQL cancels one of them.
4. **The forgotten transaction.** A leaves a transaction open, so `VACUUM` cannot remove dead rows. This is a
   common real cause of the bloat in Problem A.

### How to build it

This changes the most basic rule in the engine. `isVisible()` now only checks for failed transactions, because every
statement commits on its own.

- Transactions get a state: running, committed or failed. Each session has its own snapshot.
- `isVisible(db, row)` becomes `isVisible(db, row, snapshot)`, and all callers pass one in.
- New statements: `BEGIN`, `COMMIT`, `ROLLBACK`, and `REPEATABLE READ` next to the default `READ COMMITTED`.
- A blocked statement is a new kind of result: a run that has paused and continues when the lock is free.
- `VACUUM` keeps every version that an open snapshot might still need.

**Done when** the four stories play through, and random two-session scripts match a simple reference model for both
isolation levels.

## 6. Smaller additions

Any of these can fill a gap between milestones.

| Addition                      | How                                                                                                                                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Share links**               | Put the list of commands and the step number in the address, and replay them on opening. Limit the number and length of commands, since anyone can write a link. The claude.ai artifact only accepts simple `#name` addresses, so there it can only link to named scenes. |
| **Settings**                  | Page size, keys per index block, memory frames, and LSM memory limit. These are constants today; they become a `settings` object in the database state. Changing one replays the commands.                                                                                |
| **PostgreSQL crash recovery** | "Pull the plug" as on the NoSQL page. Log records only hold a description today. They need to hold the change itself, so that replay is real and not faked.                                                                                                               |
| **Try it for real**           | Next to the byte view, show the matching `pageinspect` query, such as `heap_page_items(get_raw_page('users', 0))`, with a copy button.                                                                                                                                    |

"Try it for real" has a second use. Running those queries on a real PostgreSQL server would be the first check of
this simulation against the real thing. **Do that before milestone 3**, because printing PostgreSQL-style plans
invites people to trust the details.

## Rules for all of it

- **Every number on screen comes from the engine.** Nothing is typed in by hand.
- **Say what is simplified, where it matters**, not only in the README.
- **The picture explains first, text second.** One new idea on each screen.
- **Every milestone** adds engine tests, a browser test on desktop and phone, and README changes, and works in dark
  mode, with reduced motion and by keyboard.

## Left out on purpose

- **More databases.** Going deeper on these two teaches more than a third engine.
- **Accounts, scores and badges.** They need a server and do not explain anything.
- **Joins and query optimisation.** A large subject of its own. Worth another look after milestone 3.

## First step

Milestone 1, in this order:

1. Questions in `state.ts` and `Journey.tsx`, with the six predictions in the existing chapters.
2. Move the PostgreSQL scene out of its page.
3. The Problems page, with Problem A.
4. Problem B and the comparison.
