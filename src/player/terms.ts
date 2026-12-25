/** Definitions that both pages can link to from their explanations. */
export const POSTGRES_TERMS: Record<string, string> = {
  'row address':
    'Page number plus slot number, such as (0,4). PostgreSQL calls it a TID, and it is what an index stores.',
  slot: 'A small numbered pointer at the top of a page that says where a row starts. Rows can shift inside the page while their slot number stays the same. PostgreSQL calls it a line pointer.',
  signpost:
    'A key in the upper blocks of the tree: smaller keys go left, equal or larger keys go right. Also called a separator.',
  leaf: 'A bottom block of the tree. Only leaves hold row addresses, and they are linked from left to right.',
  root: 'The top block of the tree, where every search starts.',
  'B-tree': 'A sorted tree of blocks in which every leaf is the same distance from the top.',
  xmin: 'The number of the transaction that created this row version.',
  xmax: 'The number of the transaction that deleted or replaced this row version. Zero means nobody has.',
  'HOT update':
    'Heap-only tuple: an update that stays on the same page and changes no indexed column, so the index can be left alone.',
  'version chain':
    'Old row versions point to their replacement, so an old address still leads to the current row.',
  metapage: 'Block 0 of an index. It records which block is the root.',
  'dead version':
    'A row version that no transaction can see any more. It takes up space until it is vacuumed.',
  bloat: 'Space taken by dead row versions, which scans still have to step over.',
  'visibility map':
    'A small extra file with a mark for each table page on which every row is visible to everyone.',
  snapshot:
    'A note of which transactions had finished at one moment. It decides which row versions a query counts.',
  'READ COMMITTED':
    'The default level. Every statement takes a new snapshot, so it sees what has been committed by then.',
  'REPEATABLE READ':
    'A level where the whole transaction works with one snapshot, taken by its first statement.',
  planner: 'The part of PostgreSQL that decides how to run a query.',
  pg_class: 'The system table with one line for every table and index.',
  pg_attribute: 'The system table with one line for every column.',
  checkpoint: 'The moment when all changed pages are written to the data files.',
};

export const NOSQL_TERMS: Record<string, string> = {
  memtable: 'The sorted list in memory that collects recent writes.',
  SSTable: 'Sorted string table: a file of entries in key order that is never edited.',
  'Bloom filter':
    'A small row of bits that can say “definitely not here” or “maybe here”. It is never wrong about “not here”.',
  'delete marker':
    'Files never change, so a delete has to be written as a new entry. Also called a tombstone.',
  block: 'A few neighbouring entries in a file. A read fetches one block, not the whole file.',
  key: 'What a document is found by. Here it is always the _id.',
};
