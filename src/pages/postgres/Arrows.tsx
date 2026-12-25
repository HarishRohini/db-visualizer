import { useLayoutEffect, useRef, useState } from 'react';
import type { PgStep } from '../../engine/postgres';

interface Arrow {
  line: string;
  head: string;
  tone: 'read' | 'write';
}

/** Connect an index key with its row, and an old row version with its replacement. */
export function Arrows({ step }: { step: PgStep | null }) {
  const svg = useRef<SVGSVGElement>(null);
  const [arrows, setArrows] = useState<Arrow[]>([]);

  useLayoutEffect(() => {
    const root = svg.current!.parentElement!;
    const draw = () => {
      const o = root.getBoundingClientRect();
      const out: Arrow[] = [];
      const row = (key: string) =>
        root.querySelector(`[data-row="${CSS.escape(key)}"]`)?.getBoundingClientRect();
      const entry = root.querySelector('[data-entry]');
      const tree = root.querySelector('.scroll')?.getBoundingClientRect();
      if (step?.entry && entry && tree) {
        const k = entry.getBoundingClientRect();
        const to = row(`${step.table}:${step.entry.page}:${step.entry.slot}`);
        if (to && k.left >= tree.left - 4 && k.right <= tree.right + 4) {
          const x = k.left + k.width / 2 - o.left;
          const y = k.bottom - o.top + 22;
          const turn = tree.bottom - o.top + 8;
          const ex = to.left - o.left;
          const ey = to.top + to.height / 2 - o.top;
          const lane = Math.max(4, ex - 11);
          out.push({
            line: `M${x} ${y}V${turn}H${lane}V${ey}H${ex - 2}`,
            head: `M${ex + 6} ${ey}l-10 -6v12z`,
            tone: step.kind.startsWith('fetch') ? 'read' : 'write',
          });
        }
      }
      if (step && step.rows.length > 1 && /^(update|fetch)/.test(step.kind)) {
        for (let i = 1; i < step.rows.length; i++) {
          const a = row(step.rows[i - 1]);
          const b = row(step.rows[i]);
          if (!a || !b) continue;
          const tone = step.kind === 'fetch' ? 'read' : 'write';
          const x = a.right - o.left;
          const y = a.top + a.height / 2 - o.top;
          const ey = b.top + b.height / 2 - o.top;
          if (step.rows[i - 1].split(':')[1] === step.rows[i].split(':')[1])
            out.push({ line: `M${x} ${y}h10V${ey}H${x + 6}`, head: `M${x - 1} ${ey}l10 -6v12z`, tone });
          else {
            const ex = b.left - o.left;
            const page = root
              .querySelector(`[data-row="${CSS.escape(step.rows[i - 1])}"]`)!
              .closest('.page')!;
            const under = page.getBoundingClientRect().bottom - o.top + 9;
            out.push({
              line: `M${x} ${y}h10V${under}H${ex - 9}V${ey}H${ex - 2}`,
              head: `M${ex + 6} ${ey}l-10 -6v12z`,
              tone,
            });
          }
        }
      }
      setArrows(out);
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(root);
    root.addEventListener('scroll', draw, true);
    return () => {
      observer.disconnect();
      root.removeEventListener('scroll', draw, true);
    };
  }, [step]);

  return (
    <svg ref={svg} className="arrows" aria-hidden="true">
      {arrows.map((a, i) => (
        // A new key restarts the fade-in, so arrows appear after things have landed.
        <g key={`${step?.kind}-${step?.title}-${i}-${a.line.length}`} className={a.tone}>
          <path className="halo" d={a.line} />
          <path className="line" d={a.line} />
          <path className="head" d={a.head} />
        </g>
      ))}
    </svg>
  );
}
