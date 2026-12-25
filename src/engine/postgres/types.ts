import type { QueryResult, Run, StepBase } from '../types';
import type { Condition } from './sql';

export type Value = number | string | null;
export type ColumnType = 'int' | 'text';
export interface Column {
  name: string;
  type: ColumnType;
  pk?: boolean;
}

/** Page number and 1-based slot number. PostgreSQL calls this a TID. */
export type Address = [page: number, slot: number];

export interface Tuple {
  kind: 'tuple';
  xmin: number;
  /** 0 while nobody has deleted or replaced this version. */
  xmax: number;
  ctid: Address;
  offset: number;
  size: number;
  values: Value[];
  /** This version was replaced by a heap-only version on the same page. */
  hotUpdated?: boolean;
  /** No index entry points straight at this version. */
  heapOnly?: boolean;
  fromUpdate?: boolean;
}
export type Slot = Tuple | { kind: 'redirect'; to: number } | { kind: 'unused' };

export interface HeapPage {
  lsn: number;
  /** In bytes. */
  size: number;
  /** Set by VACUUM: every row here is visible to everyone. Any change to the page clears it. */
  allVisible?: boolean;
  slots: Slot[];
}

/** One value for each column of the index. */
export type Key = Value[];
export interface IndexEntry {
  key: Key;
  page: number;
  slot: number;
}
export interface IndexNode {
  leaf: boolean;
  keys: IndexEntry[];
  children: number[];
  /** Right sibling block, or 0. */
  next: number;
}

/** A column of an index: the plain value, or the value in lower case. */
export interface IndexColumn {
  col: string;
  lower?: boolean;
}
export interface Index {
  /** Also the name of its file. */
  name: string;
  cols: IndexColumn[];
  unique: boolean;
  nodes: Record<number, IndexNode>;
  /** Block number of the root, or 0 while the index is empty. */
  root: number;
  lastBlock: number;
}

export interface Table {
  name: string;
  cols: Column[];
  heap: HeapPage[];
  /** The primary key, if there is one, comes first. */
  indexes: Index[];
}

/** How a query finds its rows. */
export interface Plan {
  node: 'Seq Scan' | 'Index Scan' | 'Index Only Scan';
  table: string;
  index?: string;
  /** Conditions answered by the index. */
  indexCond: Condition[];
  /** Conditions checked on each row afterwards. */
  filter: Condition[];
}

/** A line of EXPLAIN output, and the pages it is about. */
export interface PlanLine {
  text: string;
  pages: string[];
}

export interface Frame {
  key: string;
  usage: number;
  dirty: boolean;
}
/** The contents of a page as text, so that copies are cheap. `lsn` is the end of the last log record about it. */
export interface PageImage {
  readonly lsn: number;
  readonly data: string;
}
/** Never changed once written. */
export interface WalRecord {
  readonly lsn: number;
  readonly op: string;
  readonly info: string;
  /** The pages as they are after this change, or null if they are gone. Real records are much more compact. */
  readonly pages: Readonly<Record<string, PageImage | null>>;
  /** All tables, columns and indexes, if this changed them. */
  readonly catalog?: string;
  readonly commits?: number;
}
/** What recovery starts from. */
export interface Checkpoint {
  readonly lsn: number;
  readonly catalog: string;
  readonly aborted: Readonly<Record<number, true>>;
  readonly nextXid: number;
  readonly running: readonly number[];
}

export interface Settings {
  /** Bytes in a page. */
  pageSize: number;
  /** Entries that fit in one index page. */
  keys: number;
  /** Pages that fit in memory. */
  frames: number;
}

/** Which transactions count as finished. Taken once, so that later commits do not change what a query sees. */
export interface Snapshot {
  /** The transaction that is looking. It always sees its own changes. */
  own: number;
  /** Numbers from here on had not been given out yet. */
  next: number;
  running: number[];
}

/** How far an INSERT, UPDATE or DELETE has come. Plain data, so a waiting statement can go on later. */
export interface Cursor {
  /** Row addresses, or the rows to insert. */
  items: (Address | Value[])[];
  i: number;
  /** The new version of the current row, once it is on its page. */
  placed: Address | null;
  /** How many indexes know about it. */
  indexed: number;
  done: number;
}

export type IsolationLevel = 'read committed' | 'repeatable read';
export interface Session {
  name: string;
  block: 'none' | 'open' | 'failed';
  level: IsolationLevel;
  /** Only given out when the transaction first changes something. */
  xid: number;
  snapshot: Snapshot | null;
  /** Set while a statement waits for another transaction to end. */
  waiting: { xid: number; sql: string; cursor: Cursor } | null;
  output: { sql: string; reply: string; rows?: QueryResult; tone?: 'error' | 'wait' }[];
}

export interface PgDb {
  classes: { name: string; kind: 'table' | 'index' }[];
  attributes: { table: string; name: string; type: ColumnType }[];
  tables: Record<string, Table>;
  frames: (Frame | null)[];
  hand: number;
  /** The data files. A page here can be older than the one in memory. */
  disk: Record<string, PageImage>;
  /** The last log record about each page. */
  pageLsn: Record<string, number>;
  checkpoint: Checkpoint;
  settings: Settings;
  wal: WalRecord[];
  lsn: number;
  flushed: number;
  nextXid: number;
  aborted: Record<number, true>;
  /** Only filled on the page with two sessions. Without a name, every statement is its own transaction. */
  sessions: Record<string, Session>;
}

export type PgZone = 'Query' | 'Catalog' | 'Index' | 'Table' | 'Log' | 'Disk';

export interface PgFocus {
  /** Page keys being touched: `users:0` for the table, `users_pkey:3` for its index. */
  pages?: string[];
  /** Rows being touched, as `users:0:4`. */
  rows?: string[];
  /** The index this step works on. */
  index?: string;
  /** Key to highlight in the index. */
  key?: Key;
  /** Index entry to highlight and connect to its row. */
  entry?: IndexEntry;
  /** The values on their way in. */
  incoming?: Value[];
  /** A row that is on its page but not yet in the slot list. */
  pendingSlot?: string;
  /** The key being searched for. */
  probe?: string;
}

export interface PgStats {
  hits: number;
  reads: number;
  writes: number;
  wal: number;
}

export interface PgStep extends StepBase<PgDb>, PgFocus {
  zone: PgZone;
  pages: string[];
  rows: string[];
  /** Every page touched so far by this command. */
  visited: string[];
  table: string | null;
  stats: PgStats;
  /** On the last step of a query: how it was run. */
  plan?: PlanLine[];
  /** Every page looked at and every page written to a data file by this command so far, in order. */
  looked: string[];
  wrote: string[];
  buffers: string[];
  /** Which session is doing this. */
  session?: string;
}
export type PgRun = Run<PgDb, PgStep>;
