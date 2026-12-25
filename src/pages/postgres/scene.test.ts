import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import { emptyDb, run, type PgDb } from '../../engine/postgres';
import { seeded } from '../../engine/random';
import { PostgresScene } from './PostgresScene';

/** Right after a crash the data files can be a mix of old and new pages. The picture has to survive that. */
it('draws every step of a recovery, whatever the data files look like', () => {
  let torn = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const random = seeded(seed);
    let db: PgDb = emptyDb({ frames: 4 });
    const apply = (sql: string) => (db = run(db, sql, { snapshots: false }).db);
    apply('CREATE TABLE users (id INT PRIMARY KEY, name TEXT, age INT)');
    for (let i = 0; i < 40; i++) {
      const id = Math.floor(random() * 60);
      apply(
        random() < 0.75
          ? `INSERT INTO users VALUES (${id}, 'n${id}', ${i})`
          : `DELETE FROM users WHERE id = ${id}`,
      );
      if (random() < 0.05) apply('CHECKPOINT');
      if (random() < 0.1) apply('VACUUM users');
      if (i % 4) continue;
      let before = db;
      for (const step of run(db, 'CRASH').steps) {
        if (step.text.includes('do not even fit together')) torn++;
        const props = { step, db: step.db, before, beat: null, guessing: false };
        const html = renderToString(createElement(PostgresScene, props as never));
        expect(html).toContain('class="picture"');
        before = step.db;
      }
    }
  }
  expect(torn).toBeGreaterThan(0);
});
