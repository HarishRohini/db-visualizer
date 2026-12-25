import type { ReactNode } from 'react';

/** A titled part of the picture that says when something is happening in it. */
export function Zone(props: {
  title: string;
  note?: string;
  active?: 'read' | 'write' | null;
  /** Leave the page where it is when this part is active. */
  still?: boolean;
  filled?: boolean;
  className?: string;
  extra?: ReactNode;
  children: ReactNode;
}) {
  const { title, note, active, still, filled, className = '', extra, children } = props;
  return (
    <section
      className={`zone ${filled ? 'filled' : ''} ${className}`}
      data-focus={active && !still ? '' : undefined}
    >
      <header>
        <h3>{title}</h3>
        {active && <span className={`badge ${active}`}>{active === 'write' ? 'Writing' : 'Reading'}</span>}
        {extra}
      </header>
      {note && <p className="note">{note}</p>}
      {children}
    </section>
  );
}
