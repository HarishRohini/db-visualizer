import type { Run, StepBase } from '../types';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Fields = { [key: string]: Json };

/** One write. A delete is a write too: it has no fields, only a marker. */
export interface Entry {
  /** Position in the order of all writes. The highest number for a key wins. */
  seq: number;
  key: string;
  fields: Fields;
  deleted?: true;
}

/** A sorted file (SSTable). It never changes after it has been written. */
export interface DataFile {
  id: number;
  level: 0 | 1;
  entries: Entry[];
  bloom: boolean[];
  /** First key of every block. */
  index: string[];
}

export interface LsmDb {
  /** Kept sorted by key. */
  memory: Entry[];
  /** Kept in order of arrival. */
  log: Entry[];
  /** Files straight from memory, newest first. Their key ranges may overlap. */
  level0: DataFile[];
  /** Merged files, sorted by key. Their key ranges never overlap. */
  level1: DataFile[];
  nextSeq: number;
  nextFile: number;
  /** Documents that fit in memory before they become a file. */
  memoryLimit: number;
}

export type LsmZone = 'Document' | 'Log' | 'Memory' | 'Files' | 'Answer';
export type Verdict =
  'out-of-range' | 'filter-no' | 'filter-maybe' | 'false-alarm' | 'found' | 'missing' | 'read';

export interface LsmFocus {
  incoming?: Entry;
  /** Sequence numbers of highlighted entries, by place. */
  memory?: number[];
  log?: number[];
  /** Highlighted entries inside files, as `fileId:seq`. */
  entries?: string[];
  files?: number[];
  /** Bits of a file's filter being looked at. */
  bits?: { file: number; at: number[] };
  block?: { file: number; at: number };
  /** The key being searched for, and where the search is now. */
  probe?: { label: string; at: 'memory' | number | 'answer' };
}
export interface LsmStats {
  logWrites: number;
  filesWritten: number;
  blocksRead: number;
  filesSkipped: number;
}
export interface LsmStep extends StepBase<LsmDb>, LsmFocus {
  zone: LsmZone;
  /** What the search has learned about each place so far. */
  verdicts: { memory?: Verdict; files: Record<number, Verdict> };
  stats: LsmStats;
}
export type LsmRun = Run<LsmDb, LsmStep>;
