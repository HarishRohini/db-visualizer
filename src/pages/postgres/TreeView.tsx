import { useLayoutEffect, useRef } from 'react';
import {
  compareEntries,
  compareKeys,
  indexKey,
  showKey,
  type Index,
  type IndexEntry,
  type PgStep,
} from '../../engine/postgres';

const KEY = { min: 50, max: 116, h: 34 };
/** Wide enough for the longest key, so that all blocks of an index look alike. */
const keyWidth = (ix: Index) => {
  const longest = Math.max(
    ...Object.values(ix.nodes).flatMap((n) => n.keys.map((k) => showKey(k.key).length)),
    0,
  );
  return Math.min(KEY.max, Math.max(KEY.min, longest * 8.4 + 14));
};
const GAP = { x: 30, y: 62 };
const TOP = 26;

export const entryFid = (index: string, e: IndexEntry) =>
  `key:${index}:${showKey(e.key)}:${e.page}:${e.slot}`;
const signFid = (index: string, e: IndexEntry) => `sign:${index}:${showKey(e.key)}:${e.page}:${e.slot}`;

/** Position every block: leaves side by side, parents centred above their children. */
function layout(t: Index) {
  const levels: number[][] = [];
  const w1 = keyWidth(t);
  // Right after a crash, blocks can be missing or out of date, so only follow what is there.
  const seen = new Set<number>();
  for (let starts = [t.root]; starts.length;) {
    const level: number[] = [];
    for (const start of starts)
      for (let b = start; t.nodes[b] && !seen.has(b); b = t.nodes[b].next) {
        seen.add(b);
        level.push(b);
      }
    if (level.length) levels.push(level);
    starts = level.flatMap((b) => t.nodes[b].children);
  }
  const width = (b: number) => Math.max(1, t.nodes[b].keys.length) * w1;
  const at: Record<number, { x: number; y: number; w: number }> = {};
  let right = 0;
  let leafX = 4;
  for (let depth = levels.length - 1; depth >= 0; depth--) {
    let edge = 4 - GAP.x;
    for (const b of levels[depth]) {
      const node = t.nodes[b];
      const w = width(b);
      let x = leafX;
      const below = node.children.flatMap((c) => at[c] ?? []);
      if (!node.leaf) x = edge + GAP.x;
      if (below.length) {
        const a = below[0];
        const z = below.at(-1)!;
        x = Math.max(edge + GAP.x, (a.x + z.x + z.w) / 2 - w / 2);
      }
      at[b] = { x, y: TOP + depth * (KEY.h + GAP.y), w };
      edge = x + w;
      if (node.leaf) leafX = edge + GAP.x;
      right = Math.max(right, edge);
    }
  }
  return {
    blocks: levels.flat(),
    at,
    keyW: w1,
    width: right + 4,
    height: TOP + Math.max(0, levels.length - 1) * (KEY.h + GAP.y) + KEY.h + 26,
  };
}

interface Props {
  index: Index;
  before: Index | undefined;
  step: PgStep | null;
  rowFid: (e: IndexEntry) => string;
  /** Blocks to point out. */
  lit: string[];
}

export function TreeView({ index, before, step, rowFid, lit }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const { blocks, at, keyW, width, height } = layout(index);
  const id = (b: number) => indexKey(index.name, b);
  const visited = (b: number) => !!step?.visited.includes(id(b));
  const state = (b: number) => {
    if (!step?.pages.includes(id(b))) return visited(b) ? 'seen' : '';
    return JSON.stringify(before?.nodes[b]) === JSON.stringify(index.nodes[b]) ? 'read' : 'write';
  };
  /** Signposts are made from the first leaf entry with that key. */
  const leafEntry = (k: IndexEntry) => {
    for (const b of blocks)
      if (index.nodes[b].leaf)
        for (const e of index.nodes[b].keys)
          if (!compareKeys(e.key, k.key) && (k.page < 0 || !compareEntries(e, k))) return e;
    return k;
  };
  const focus = blocks.find((b) => step?.pages.includes(id(b)));

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && focus !== undefined && el.scrollWidth > el.clientWidth) {
      const { x, w } = at[focus];
      el.scrollLeft = x + w / 2 - el.clientWidth / 2;
    }
  });

  return (
    <div className="scroll" ref={scroller}>
      <div className="tree" style={{ width, height }}>
        <svg width={width} height={height} aria-hidden="true">
          {blocks.flatMap((b) => {
            const node = index.nodes[b];
            const p = at[b];
            const lines = node.children.flatMap((c, i) => {
              if (!at[c]) return [];
              const sx = p.x + i * keyW;
              const ex = at[c].x + at[c].w / 2;
              const sy = p.y + KEY.h;
              const ey = at[c].y - 20;
              return (
                <path
                  key={`${b}-${c}`}
                  className={visited(b) && visited(c) ? 'path' : ''}
                  d={`M${sx} ${sy}C${sx} ${sy + 26} ${ex} ${ey - 26} ${ex} ${ey}`}
                />
              );
            });
            if (node.next && at[node.next]) {
              const y = p.y + KEY.h / 2;
              lines.push(
                <path key={`${b}-next`} d={`M${p.x + p.w + 2} ${y}H${at[node.next].x - 5}m-6 -4l6 4l-6 4`} />,
              );
            }
            return lines;
          })}
        </svg>
        {blocks.map((b) => {
          const node = index.nodes[b];
          const p = at[b];
          const s = state(b);
          const label =
            b === index.root
              ? node.leaf
                ? 'root and leaf'
                : 'root'
              : s === 'write' && !before?.nodes[b]
                ? 'new block'
                : 'block';
          return (
            <div
              key={b}
              className={`node ${s} ${lit.includes(id(b)) ? 'lit' : ''}`}
              style={{ left: p.x, top: p.y, width: p.w, height: KEY.h }}
            >
              <span className="node-name">
                {label}, {b}
                {step?.probe && step.pages.includes(id(b)) && s === 'read' && (
                  <span className="probe" data-fid="probe" data-from="tray">
                    {step.probe}
                  </span>
                )}
              </span>
              {node.keys.map((k, i) => {
                const isEntry = !!step?.entry && node.leaf && compareEntries(step.entry, k) === 0;
                const hit =
                  isEntry ||
                  (node.leaf &&
                    !!step?.key &&
                    compareKeys(step.key, k.key) === 0 &&
                    step.pages.includes(id(b)));
                const tone = hit ? (s === 'write' ? 'hit-write' : 'hit-read') : '';
                return (
                  <span
                    key={`${showKey(k.key)}:${k.page}:${k.slot}`}
                    className={`key ${tone}`}
                    style={{ left: i * keyW, width: keyW, height: KEY.h }}
                    data-fid={node.leaf ? entryFid(index.name, k) : signFid(index.name, k)}
                    data-from={node.leaf ? rowFid(k) : entryFid(index.name, leafEntry(k))}
                    data-entry={isEntry ? '' : undefined}
                  >
                    {showKey(k.key)}
                  </span>
                );
              })}
              {!node.keys.length && (
                <span className="key empty" style={{ left: 0, width: keyW, height: KEY.h }} />
              )}
              {node.leaf &&
                node.keys.map((k, i) => (
                  <span key={i} className="address" style={{ left: i * keyW, width: keyW, top: KEY.h }}>
                    {k.page},{k.slot}
                  </span>
                ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
