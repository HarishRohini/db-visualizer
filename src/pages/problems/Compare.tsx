import { Zone } from '../../player/Zone';

export interface Metric {
  name: string;
  values: { label: string; value: number }[];
}
export interface Comparison {
  title: string;
  note: string;
  metrics: Metric[];
  /** What to do about it in a real database. */
  advice: string[];
  sql: string;
}

/** Each metric has its own scale, and every bar carries its number. */
export function Compare({ data }: { data: Comparison }) {
  return (
    <div className="compare">
      <Zone title={data.title} note={data.note}>
        <div className="metrics">
          {data.metrics.map((m) => {
            const most = Math.max(...m.values.map((v) => v.value), 1);
            return (
              <div key={m.name}>
                <h4>{m.name}</h4>
                <dl>
                  {m.values.map((v) => (
                    <div key={v.label}>
                      <dt>{v.label}</dt>
                      <dd>
                        <span className="bar" style={{ width: `${(v.value / most) * 85}%` }} />
                        {v.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            );
          })}
        </div>
      </Zone>
      <Zone title="In a real database" filled>
        <p>{data.advice[0]}</p>
        <pre tabIndex={0}>{data.sql}</pre>
        {data.advice.slice(1).map((text) => (
          <p key={text}>{text}</p>
        ))}
      </Zone>
    </div>
  );
}
