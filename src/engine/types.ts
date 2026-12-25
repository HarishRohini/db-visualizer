/** One pausable moment. Every step carries a full snapshot, so playback can go both ways. */
export interface StepBase<Db> {
  /** Stable identifier. Explanations and tests refer to this, never to the title. */
  kind: string;
  /** The part of the picture where the action is. */
  zone: string;
  title: string;
  text: string;
  /** Guided chapters leave minor steps out once the learner has seen them. */
  minor?: boolean;
  db: Db;
}

export interface QueryResult {
  cols: string[];
  rows: (string | number | null)[][];
  /** The picture shows it already, so there is no need for a table of results. */
  inPicture?: boolean;
}

export interface Run<Db, Step extends StepBase<Db>> {
  command: string;
  /** State before the first step. */
  before: Db;
  /** State after the last step. Equal to `before` when the command was rejected. */
  db: Db;
  steps: Step[];
  result: QueryResult | null;
  error: string | null;
}

export interface RunOptions {
  /** Turn off to run faster: every step then points at the final state instead of its own copy. */
  snapshots?: boolean;
}
