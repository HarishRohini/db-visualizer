import type { QueryResult, RunOptions } from '../types';
import { parseCommand, type Command } from './command';
import {
  allFiles,
  BLOCK_SIZE,
  byKey,
  entryKey,
  filterBits,
  firstKey,
  lastKey,
  makeFile,
  newest,
} from './file';
import type { DataFile, Entry, Fields, LsmDb, LsmFocus, LsmRun, LsmStep, LsmZone, Verdict } from './types';

/** The usual size of memory. */
export const MEMORY_LIMIT = 4;
/** Level 0 files allowed before they are merged automatically. */
export const LEVEL0_LIMIT = 3;
const MERGED_FILE_SIZE = 6;

export const emptyDb = ({ memoryLimit = MEMORY_LIMIT } = {}): LsmDb => ({
  memoryLimit,
  memory: [],
  log: [],
  level0: [],
  level1: [],
  nextSeq: 1,
  nextFile: 1,
});

export const documentText = (e: Entry) => JSON.stringify({ _id: e.key, ...e.fields });
const count = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const RESULT_COLUMNS = ['_id', 'document'];

/** Run one command. `base` is never changed: every step holds its own snapshot. */
export function run(base: LsmDb, command: string, options: RunOptions = {}): LsmRun {
  try {
    return new Executor(base, command, options.snapshots !== false).execute(parseCommand(command));
  } catch (e) {
    return { command, before: base, db: base, steps: [], result: null, error: (e as Error).message };
  }
}

class Executor {
  private db: LsmDb;
  private steps: LsmStep[] = [];
  private stats = { logWrites: 0, filesWritten: 0, blocksRead: 0, filesSkipped: 0 };
  private verdicts: { memory?: Verdict; files: Record<number, Verdict> } = { files: {} };

  constructor(
    private base: LsmDb,
    private command: string,
    private snapshots: boolean,
  ) {
    this.db = structuredClone(base);
  }

  execute(c: Command): LsmRun {
    const result = this.dispatch(c);
    return { command: this.command, before: this.base, db: this.db, steps: this.steps, result, error: null };
  }

  private dispatch(c: Command): QueryResult | null {
    switch (c.type) {
      case 'insert':
        this.write(c.key, c.fields);
        return null;
      case 'delete':
        this.write(c.key, null);
        return null;
      case 'find':
        return this.find(c.key);
      case 'range':
        return this.range(c.from, c.to);
      case 'flush':
        if (this.db.memory.length) this.flush();
        else this.step('nothing', 'Memory', 'Nothing to write out', 'Memory is empty.');
        return null;
      case 'merge':
        this.merge(false);
        return null;
      case 'crash':
        this.crash();
        return null;
    }
  }

  private step(
    kind: string,
    zone: LsmZone,
    title: string,
    text: string,
    focus: LsmFocus = {},
    minor = false,
  ) {
    this.steps.push({
      kind,
      zone,
      title,
      text,
      minor,
      ...focus,
      verdicts: structuredClone(this.verdicts),
      stats: { ...this.stats },
      db: this.snapshots ? structuredClone(this.db) : this.db,
    });
  }

  /* ---------- writing ---------- */

  private write(key: string, fields: Fields | null) {
    const { db } = this;
    const entry: Entry = { seq: db.nextSeq++, key, fields: fields ?? {}, ...(!fields && { deleted: true }) };
    const incoming = entry;
    this.step(
      'arrive',
      'Document',
      fields ? 'Split the document into key and value' : 'Write a delete marker',
      fields
        ? `The _id, ${key}, becomes the key. Everything else is stored as one value, and the database does not look inside it.`
        : `Files on disk cannot be edited, so a delete is written like any other change: a marker that says ${key} is gone.`,
      { incoming },
      true,
    );
    db.log.push(entry);
    this.stats.logWrites++;
    this.step(
      'append-log',
      'Log',
      'Add a copy to the end of the log',
      `The log is a file on disk that only ever grows at the end. Nothing is looked up first, not even whether ${key} already exists.`,
      { incoming, log: [entry.seq] },
    );
    const replaced = db.memory.find((e) => e.key === key);
    db.memory = [...db.memory.filter((e) => e.key !== key), entry].sort(byKey);
    this.step(
      'add-memory',
      'Memory',
      replaced ? 'Replace the copy in memory' : 'Slide a copy into memory, in key order',
      `${
        replaced
          ? `${key} was still in memory, so the newer version takes its place.`
          : `Memory (the memtable) is kept sorted, so ${key} goes between its neighbours.`
      } The ${fields ? 'insert' : 'delete'} is finished: the log keeps it safe, and memory makes it quick to find.`,
      { incoming, memory: [entry.seq] },
    );
    if (db.memory.length >= db.memoryLimit) this.flush();
  }

  private flush() {
    const { db } = this;
    const entries = db.memory;
    const file = makeFile(db.nextFile++, 0, entries);
    db.level0.unshift(file);
    db.memory = [];
    this.stats.filesWritten++;
    this.step(
      'flush',
      'Files',
      `Memory becomes file ${file.id}`,
      `${entries.length >= db.memoryLimit ? 'Memory is full. ' : ''}The ${count(entries.length, 'document')} ${entries.length === 1 ? 'is' : 'are'} already sorted, so they go to disk in one pass as file ${file.id}, an SSTable. From now on this file never changes.`,
      { files: [file.id], entries: entries.map((e) => entryKey(file.id, e.seq)) },
    );
    db.log = [];
    this.step(
      'clear-log',
      'Log',
      'Clear the log',
      'The log was there to rebuild memory after a crash. Those documents are now safe in a file, so the log can start again from empty.',
    );
    if (db.level0.length > LEVEL0_LIMIT) this.merge(true);
  }

  private merge(automatic: boolean) {
    const { db } = this;
    const sources = allFiles(db);
    if (!sources.length) {
      this.step('nothing', 'Files', 'Nothing to merge', 'There are no files on disk yet.');
      return;
    }
    const total = sources.reduce((n, f) => n + f.entries.length, 0);
    const winners = newest(sources.flatMap((f) => f.entries));
    const kept = [...winners.values()].filter((e) => !e.deleted).sort(byKey);
    const markers = winners.size - kept.length;
    const survivors = new Set(kept.map((e) => e.seq));
    this.step(
      'merge-read',
      'Files',
      automatic ? 'Too many files, so merge them' : 'Read all files side by side',
      `${automatic ? `More than ${LEVEL0_LIMIT} unmerged files would slow down every search. ` : ''}Every file is already sorted, so merging is easy. For each _id, only the newest version in these files is kept, shown highlighted. Memory does not take part.`,
      {
        files: sources.map((f) => f.id),
        entries: sources.flatMap((f) =>
          f.entries.filter((e) => survivors.has(e.seq)).map((e) => entryKey(f.id, e.seq)),
        ),
      },
    );
    db.level0 = [];
    db.level1 = [];
    for (let i = 0; i < kept.length; i += MERGED_FILE_SIZE)
      db.level1.push(makeFile(db.nextFile++, 1, kept.slice(i, i + MERGED_FILE_SIZE)));
    this.stats.filesWritten += db.level1.length;
    this.step(
      'merge-write',
      'Files',
      'Write merged files and drop the old ones',
      `${count(total, 'entry', 'entries')} became ${kept.length}. ${count(total - winners.size, 'old version')} and ${count(markers, 'delete marker')} are gone. Merged files never overlap, so any _id can be in only one of them.`,
      {
        files: db.level1.map((f) => f.id),
        entries: db.level1.flatMap((f) => f.entries.map((e) => entryKey(f.id, e.seq))),
      },
    );
  }

  private crash() {
    const { db } = this;
    const lost = db.memory.length;
    db.memory = [];
    this.step(
      'crash',
      'Memory',
      'The power goes out',
      `Memory is wiped${lost ? `, and its ${count(lost, 'document')} had not reached a file yet` : ', though it was empty anyway'}. Everything on disk is untouched.`,
    );
    db.memory = [...newest(db.log).values()].sort(byKey);
    this.step(
      'replay',
      'Log',
      'Restart and replay the log',
      db.log.length
        ? 'The database reads the log from the start and repeats every write. Memory is back exactly as it was, so nothing was lost.'
        : 'The log is empty, so there is nothing to recover.',
      { log: db.log.map((e) => e.seq), memory: db.memory.map((e) => e.seq) },
    );
  }

  /* ---------- reading ---------- */

  private find(key: string): QueryResult {
    const hit = this.search(key);
    const found = hit && !hit.deleted;
    this.step(
      found ? 'answer' : 'answer-missing',
      'Answer',
      found ? 'Return the document' : 'Not found',
      found
        ? `The document is ${documentText(hit)}`
        : hit
          ? `${key} was deleted.`
          : `${key} is nowhere. Proving that means ruling out every file, which is why the filters matter so much.`,
      { probe: { label: key, at: 'answer' } },
    );
    return { cols: RESULT_COLUMNS, rows: found ? [[key, documentText(hit)]] : [] };
  }

  /** Newest place first: memory, then level 0 from the newest file, then level 1. */
  private search(key: string): Entry | undefined {
    const { db, verdicts } = this;
    const here = db.memory.find((e) => e.key === key);
    verdicts.memory = here ? 'found' : 'missing';
    this.step(
      'look-memory',
      'Memory',
      'Look in memory first',
      here
        ? here.deleted
          ? `The newest entry for ${key} is a delete marker. That settles it: older versions in files must be ignored.`
          : `${key} is in memory. Memory always has the newest version, so no file has to be opened.`
        : `${key} is not in memory. The search moves on to the files, newest first.`,
      { memory: here && [here.seq], probe: { label: key, at: 'memory' } },
    );
    if (here) return here;
    for (const file of allFiles(db)) {
      const hit = this.searchFile(file, key);
      if (hit) return hit;
    }
  }

  private searchFile(file: DataFile, key: string): Entry | undefined {
    const { id } = file;
    const { files } = this.verdicts;
    const probe = { label: key, at: id };
    if (key < firstKey(file) || key > lastKey(file)) {
      files[id] = 'out-of-range';
      this.stats.filesSkipped++;
      this.step(
        'skip-range',
        'Files',
        `Skip file ${id}: outside its range`,
        `File ${id} holds ${firstKey(file)} to ${lastKey(file)}, so ${key} cannot be inside.`,
        { files: [id], probe },
      );
      return;
    }
    const at = filterBits(key, file.bloom.length);
    if (!at.every((b) => file.bloom[b])) {
      files[id] = 'filter-no';
      this.stats.filesSkipped++;
      this.step(
        'skip-filter',
        'Files',
        `Skip file ${id}: its filter says no`,
        `Every file has a Bloom filter, a row of bits set by the keys inside. ${key} belongs to the two ringed bits, and at least one is empty. That proves it is not in this file, without opening it.`,
        { files: [id], bits: { file: id, at }, probe },
      );
      return;
    }
    files[id] = 'filter-maybe';
    this.step(
      'filter-maybe',
      'Files',
      `File ${id} might have it`,
      `Both ringed bits for ${key} are set, so the Bloom filter answers “maybe”. Now it is worth opening the file.`,
      { files: [id], bits: { file: id, at }, probe },
    );
    const block = file.index.filter((k) => k <= key).length - 1;
    const entries = file.entries.slice(block * BLOCK_SIZE, (block + 1) * BLOCK_SIZE);
    const hit = entries.find((e) => e.key === key);
    files[id] = hit ? 'found' : 'false-alarm';
    this.stats.blocksRead++;
    this.step(
      hit ? 'read-block' : 'false-alarm',
      'Files',
      hit ? 'Read one block and find it' : 'A false alarm',
      `The first key of each block shows that ${key} could only be in block ${block + 1}, so just that block is read. ${
        hit
          ? hit.deleted
            ? 'It holds a delete marker, so the document is gone and older files do not matter.'
            : 'It is there. Files are searched newest first, so older versions do not matter.'
          : 'It is not there: other keys happened to set the same bits. A false alarm costs one wasted read, never a wrong answer.'
      }`,
      {
        files: [id],
        block: { file: id, at: block },
        entries: (hit ? [hit] : entries).map((e) => entryKey(id, e.seq)),
        probe,
      },
    );
    return hit;
  }

  private range(from: string, to: string): QueryResult {
    const { db, verdicts, stats } = this;
    const label = `${from} to ${to}`;
    const inside = (e: Entry) => e.key >= from && e.key <= to;
    const inMemory = db.memory.filter(inside);
    const seen = [...inMemory];
    verdicts.memory = inMemory.length ? 'read' : 'missing';
    this.step(
      'range-memory',
      'Memory',
      'Collect matches from memory',
      `${inMemory.length || 'No'} ${inMemory.length === 1 ? 'entry falls' : 'entries fall'} between ${from} and ${to}.`,
      { memory: inMemory.map((e) => e.seq), probe: { label, at: 'memory' } },
    );
    for (const f of allFiles(db)) {
      const probe = { label, at: f.id };
      if (lastKey(f) < from || firstKey(f) > to) {
        verdicts.files[f.id] = 'out-of-range';
        stats.filesSkipped++;
        this.step(
          'skip-range',
          'Files',
          `Skip file ${f.id}: outside its range`,
          `File ${f.id} holds ${firstKey(f)} to ${lastKey(f)}.`,
          { files: [f.id], probe },
        );
        continue;
      }
      const hits = f.entries.filter(inside);
      seen.push(...hits);
      const blocks = new Set(f.entries.flatMap((e, i) => (inside(e) ? [Math.floor(i / BLOCK_SIZE)] : [])));
      stats.blocksRead += Math.max(1, blocks.size);
      verdicts.files[f.id] = 'read';
      this.step(
        'range-file',
        'Files',
        `Read the range from file ${f.id}`,
        `${hits.length || 'No'} ${hits.length === 1 ? 'entry matches' : 'entries match'}. A Bloom filter only answers “is this exact key here?”, so it cannot help with a range.`,
        { files: [f.id], entries: hits.map((e) => entryKey(f.id, e.seq)), probe },
      );
    }
    const rows = [...newest(seen).values()].filter((e) => !e.deleted).sort(byKey);
    const kept = new Set(rows.map((e) => e.seq));
    this.step(
      'range-merge',
      'Answer',
      'Put them together, newest wins',
      `The sorted lists are merged. For each _id the newest version wins and deleted ones are dropped, which leaves ${rows.length}.`,
      {
        memory: rows.map((e) => e.seq),
        entries: allFiles(db).flatMap((f) =>
          f.entries.filter((e) => kept.has(e.seq)).map((e) => entryKey(f.id, e.seq)),
        ),
        probe: { label, at: 'answer' },
      },
    );
    return { cols: RESULT_COLUMNS, rows: rows.map((e) => [e.key, documentText(e)]) };
  }
}
