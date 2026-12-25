import { useLayoutEffect, useRef, type RefObject } from 'react';

type Box = { x: number; y: number };
const TOO_MANY = 30;

/**
 * Animate things from where they were to where they are now.
 *
 * Elements with `data-fid` are remembered between renders. When one turns up in a new place, a copy flies
 * there from the old one. An element that is new can name where it came from in `data-from`: a list of ids
 * separated by "|", of which the first that was on screen is used. `data-alias` adds a second id.
 */
export function useFlights(
  scene: RefObject<HTMLElement | null>,
  layer: RefObject<HTMLElement | null>,
  key: unknown,
  speed: number,
) {
  const known = useRef<Map<string, Box> | null>(null);
  const landing = useRef<(() => void)[]>([]);

  const measure = () => {
    const root = scene.current!.getBoundingClientRect();
    const boxes = new Map<string, Box>();
    for (const el of scene.current!.querySelectorAll<HTMLElement>('[data-fid]')) {
      const r = el.getBoundingClientRect();
      if (!r.width) continue;
      const box = { x: r.left - root.left, y: r.top - root.top };
      if (el.dataset.alias && !boxes.has(el.dataset.alias)) boxes.set(el.dataset.alias, box);
      boxes.set(el.dataset.fid!, box);
    }
    return boxes;
  };

  useLayoutEffect(() => {
    if (!scene.current || !layer.current) return;
    landing.current.forEach((finish) => finish());
    landing.current = [];
    const before = known.current;
    const now = measure();
    known.current = now;
    if (!before?.size || matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const flights: { el: HTMLElement; from: Box | null; to: Box }[] = [];
    for (const el of scene.current.querySelectorAll<HTMLElement>('[data-fid]')) {
      const to = now.get(el.dataset.fid!);
      if (!to) continue;
      const sources = [el.dataset.fid!, ...(el.dataset.from?.split('|') ?? [])];
      const from = sources.map((s) => before.get(s)).find(Boolean) ?? null;
      if (!from || Math.hypot(from.x - to.x, from.y - to.y) > 4) flights.push({ el, from, to });
    }
    const calm = flights.length > TOO_MANY;
    for (const { el, from, to } of flights) {
      if (!from || calm) {
        el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 400 / speed, easing: 'ease-out' });
        continue;
      }
      const copy = el.cloneNode(true) as HTMLElement;
      for (const name of ['data-fid', 'data-alias', 'data-from', 'data-row', 'data-focus', 'id'])
        copy.removeAttribute(name);
      const { width, height } = el.getBoundingClientRect();
      Object.assign(copy.style, {
        position: 'absolute',
        margin: '0',
        left: `${to.x}px`,
        top: `${to.y}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
      copy.classList.add('flying');
      layer.current.append(copy);
      el.style.visibility = 'hidden';
      const flight = copy.animate(
        [{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: 'none' }],
        { duration: 750 / speed, easing: 'cubic-bezier(.35,.05,.2,1)' },
      );
      const finish = () => {
        flight.onfinish = null;
        copy.remove();
        el.style.visibility = '';
      };
      flight.onfinish = finish;
      landing.current.push(finish);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Things also move when the window is resized or a part is scrolled. That is not worth a flight.
  useLayoutEffect(() => {
    const el = scene.current;
    if (!el) return;
    const again = () => {
      if (known.current) known.current = measure();
    };
    const observer = new ResizeObserver(again);
    observer.observe(el);
    el.addEventListener('scroll', again, true);
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', again, true);
      landing.current.forEach((finish) => finish());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
