import { expect, test, type Locator, type Page } from '@playwright/test';

const next = (page: Page) => page.getByTestId('next').filter({ visible: true });
const heading = (page: Page) => page.locator('.guide h2').filter({ visible: true });
const button = (page: Page, name: string): Locator => page.getByRole('button', { name, exact: true });

const skip = (page: Page) => page.getByTestId('skip').filter({ visible: true });

async function continueTo(page: Page, title: string) {
  for (let i = 0; i < 60 && (await heading(page).innerText()) !== title; i++)
    await ((await skip(page).count()) ? skip(page) : next(page)).click();
  await expect(heading(page)).toHaveText(title);
}
async function finish(page: Page) {
  while (await next(page).count()) await next(page).click();
}

test.beforeEach(({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
});
test.afterEach(async ({ page }) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow, 'the page must not scroll sideways').toBeLessThanOrEqual(0);
});

test('PostgreSQL: from an empty database to exploring', async ({ page }) => {
  await page.goto('/');
  await expect(heading(page)).toHaveText('An empty database');
  await expect(page.getByText('Empty. No files.')).toBeVisible();

  await continueTo(page, 'Create the primary key index');
  await expect(page.locator('.file')).toHaveCount(2);

  await continueTo(page, 'What a page will look like');
  await page.getByRole('button', { name: 'Page header' }).click();
  await expect(page.locator('.about h4')).toHaveText('Page header');

  await continueTo(page, 'The first row');
  await continueTo(page, 'Create the root of the index');
  await expect(page.locator('.pages .tuple')).toHaveText('30 · Grace · 45');
  await expect(page.locator('.arrows .line')).toHaveCount(1);

  await continueTo(page, 'Grow a new root');
  await expect(page.locator('.node')).toHaveCount(3);

  await continueTo(page, 'Where is the data right now?');
  await continueTo(page, 'It is all yours');
  await expect(page.locator('.pages .page')).toHaveCount(2);
});

test('PostgreSQL: run SQL, step back and undo', async ({ page }) => {
  await page.goto('/#postgres');
  await page.getByRole('button', { name: 'Explore', exact: true }).click();
  const input = page.getByLabel('Run any SQL');

  await input.fill('SELEC 1');
  await button(page, 'Run').click();
  await expect(page.getByRole('alert')).toBeVisible();

  await input.fill('SELECT name FROM users WHERE id = 25');
  await input.press('Enter');
  await finish(page);
  await expect(page.locator('.result td')).toHaveText('Noor');

  await button(page, 'Update, page is full').click();
  await finish(page);
  await expect(page.locator('.pages .dead')).toHaveCount(1);
  await button(page, 'Undo').click();
  await expect(page.locator('.pages .dead')).toHaveCount(0);

  await page.locator('.pages .tuple').first().click();
  await expect(page.getByRole('cell', { name: 't_xmin' })).toBeVisible();

  const last = await heading(page).innerText();
  await button(page, 'Back').click();
  await expect(heading(page)).not.toHaveText(last);
});

test('NoSQL: from an empty store to exploring, with an edited document', async ({ page }) => {
  await page.goto('/#nosql');
  await expect(heading(page)).toHaveText('An empty store');
  await next(page).click();

  const grace = page.getByLabel('found by user:03');
  await grace.fill('{"_id": "user:99"}');
  await expect(page.getByText(/keep "_id": "user:03"/)).toBeVisible();
  await grace.fill('{"_id": "user:03", "name": "Grace", "city": "Paris"}');

  await continueTo(page, 'From document to key and value');
  await expect(page.locator('.half code')).toHaveText('{"name":"Grace","city":"Paris"}');

  await continueTo(page, 'One document, two places');
  await continueTo(page, 'Slide a copy into memory, in key order');
  await expect(page.locator('.stores .entry', { hasText: 'Paris' })).toHaveCount(2);
  await expect(page.getByText('Files on disk')).toBeHidden();

  await continueTo(page, 'Memory becomes file 1');
  await expect(page.locator('.data-file .entry')).toHaveCount(4);

  await continueTo(page, 'Skip file 2: its filter says no');
  await expect(page.locator('.bits .ring')).toHaveCount(2);

  await continueTo(page, 'Write merged files and drop the old ones');
  await expect(page.locator('.data-file .entry b')).toHaveText([
    'user:01',
    'user:02',
    'user:03',
    'user:05',
    'user:07',
  ]);
  await continueTo(page, 'It is all yours');
});

test('NoSQL: memory survives a crash, and pages keep their place', async ({ page }) => {
  await page.goto('/#nosql');
  await button(page, 'Explore').click();
  await button(page, 'Insert a new user').click();
  await finish(page);
  await button(page, 'Pull the plug').click();
  await expect(page.locator('.stores .entry:not(.none)')).toHaveCount(1);
  await finish(page);
  await expect(page.locator('.stores .entry:not(.none)')).toHaveCount(2);

  await page.getByRole('link', { name: 'PostgreSQL' }).click();
  await expect(heading(page)).toHaveText('An empty database');
  await page.getByRole('link', { name: 'NoSQL' }).click();
  await expect(heading(page)).toHaveText('Restart and replay the log');
});

test('Play runs to the end of a statement and stops', async ({ page }) => {
  await page.goto('/');
  await next(page).click();
  await page.getByLabel('Speed').filter({ visible: true }).selectOption('2');
  await page.clock.install();
  await button(page, 'Play').click();
  for (let i = 0; i < 6; i++) await page.clock.runFor(6000);
  await expect(heading(page)).toHaveText('Commit');
  await expect(button(page, 'Continue')).toBeVisible();
});

test('the summary is in view after clicking through quickly', async ({ page }) => {
  await page.goto('/#nosql');
  await button(page, 'Explore').click();
  await button(page, 'Add 20 users').click();
  await button(page, 'A range').click();
  await finish(page);
  await expect(heading(page)).toHaveText('Put them together, newest wins');
  await expect(heading(page)).toBeInViewport();
});

test('a guess has to be made or skipped, and is explained afterwards', async ({ page }) => {
  await page.goto('/');
  await continueTo(page, 'The index block is full');
  await expect(next(page)).toBeDisabled();
  await page.keyboard.press('ArrowRight');
  await expect(heading(page)).toHaveText('The index block is full');
  await button(page, 'The block grows to hold five keys').click();
  await continueTo(page, 'Grow a new root');
  await expect(page.locator('.verdict-box')).toContainText('Not this time');
  await expect(page.locator('.verdict-box')).toContainText('The answer: “The block splits into two”');

  await continueTo(page, 'Where is the data right now?');
  await expect(page.getByText('Make your guess first.')).toHaveCount(2);
  await button(page, 'Only the log').click();
  await expect(page.locator('.verdict-box')).toContainText('You guessed it');
  await expect(page.getByText('Make your guess first.')).toHaveCount(0);
});

test('Problem: a table that only gets slower', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Problems', exact: true }).click();
  await page.getByRole('link', { name: /Investigate: .*gets slower every week/ }).click();
  await expect(heading(page)).toHaveText('Day one: ten users');
  await continueTo(page, 'Four nights later');
  await expect(page.locator('.question legend').filter({ visible: true })).toBeInViewport();
  await button(page, 'Still 2, for the same ten rows').click();
  await next(page).click();
  await expect(heading(page)).toHaveText('10 pages for ten rows');
  await expect(page.locator('.pages .page')).toHaveCount(10);
  await expect(heading(page)).toBeInViewport();
  await continueTo(page, '2 pages after four nights');
  await continueTo(page, 'Same work, very different tables');
  await expect(page.locator('.metrics dd').filter({ visible: true })).toHaveText([
    '10',
    '10',
    '2',
    '40',
    '0',
    '0',
  ]);
  await next(page).click();
  await button(page, 'By name').click();
  await finish(page);
  await expect(page.locator('.result td').first()).toBeVisible();
});

test('Problem: random ids, using only the keyboard', async ({ page }) => {
  await page.goto('/#random-ids');
  await expect(heading(page)).toHaveText('Before the switch');
  for (let i = 0; i < 80 && !(await skip(page).count()); i++) await page.keyboard.press('ArrowRight');
  await expect(heading(page)).toHaveText('All 60 inserts, both ways');
  await expect(page.locator('.metrics')).toHaveCount(0);
  await button(page, 'Pages read from disk').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.verdict-box')).toContainText('You guessed it');
  await expect(page.locator('.metrics')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(heading(page)).toHaveText('Ids that grow over time');

  await page.getByRole('link', { name: 'All problems' }).click();
  await expect(page.getByRole('link', { name: /^Investigate/ })).toHaveCount(4);
  await page.goBack();
  await expect(heading(page)).toHaveText('Ids that grow over time');
});

test('Problem: an index that is not used', async ({ page }) => {
  await page.goto('/#ignored-index');
  await continueTo(page, 'Ignore upper and lower case');
  await button(page, 'No, it reads the whole table').click();
  await continueTo(page, 'Index what the query asks for');
  await continueTo(page, 'Sort the keys and build the tree');
  const tabs = page.getByRole('group', { name: 'Indexes' }).filter({ visible: true });
  await expect(tabs.getByRole('button', { pressed: true })).toHaveText('lower(name)');
  await continueTo(page, 'The same query again');
  await tabs.getByRole('button', { name: 'name', exact: true }).click();
  await expect(page.locator('.key', { hasText: 'Ada' }).filter({ visible: true }).first()).toBeVisible();
  await continueTo(page, 'What it gains, and what it costs');
  await next(page).click();
  await button(page, 'Drop an index').click();
  await finish(page);
  await expect(tabs.getByRole('button')).toHaveCount(2);
});

test('Problem: SELECT * and an index-only scan', async ({ page }) => {
  await page.goto('/#select-star');
  await continueTo(page, 'Only the name');
  await button(page, 'None').click();
  await continueTo(page, 'Answer from the index alone');
  await expect(page.locator('.pages .page.read, .pages .page.write')).toHaveCount(0);
  await continueTo(page, 'After one small update');
  await button(page, 'One').click();
  await continueTo(page, 'Check the row in the table');
  await continueTo(page, 'VACUUM brings the marks back');
  await continueTo(page, 'Same rows, different work');
  await expect(page.locator('.metrics dd').filter({ visible: true })).toHaveText(['6', '0', '1', '0']);
});

test('a query plan lights up the pages it is about', async ({ page }) => {
  await page.goto('/#postgres');
  await button(page, 'Explore').click();
  await button(page, 'By key').click();
  await finish(page);
  await button(page, 'Show plan').click();
  await expect(page.locator('.plan button').first()).toContainText('Index Scan using users_pkey');
  await page.locator('.plan button', { hasText: 'Buffers' }).focus();
  await expect(page.locator('.node.lit')).toHaveCount(2);
  await expect(page.locator('.page.lit')).toHaveCount(1);
  await page.locator('.plan button', { hasText: 'Index Cond' }).focus();
  await expect(page.locator('.page.lit')).toHaveCount(0);
  await page.locator('.pages .tuple').first().click();
  await expect(page.locator('.copy pre')).toContainText('heap_page_items');
});

test('Race: run a workload to the end and compare', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Race', exact: true }).click();
  await button(page, 'Find a user by key').click();
  await page.getByLabel('Operations').selectOption('50');
  await button(page, 'One step').click();
  await expect(page.locator('.race-now')).toContainText('Operation 1 of 50');
  await expect(page.locator('.cells .read').first()).toBeVisible();
  await page.getByLabel('Speed').selectOption('16');
  await page.getByTestId('race-play').click();
  await expect(page.locator('.race-now')).toContainText('Finished', { timeout: 15000 });
  await expect(page.getByTestId('race-result')).toContainText('Nothing was written');
  await button(page, 'Change the same few users').click();
  await expect(page.locator('.race-now')).toContainText('Ready');
  await button(page, 'To the end').click();
  await expect(page.getByTestId('race-result')).toContainText('to data files');
});

test('Sessions: a wait and a deadlock', async ({ page }) => {
  await page.goto('/#sessions');
  await button(page, 'Explore').click();
  const console_ = (name: string) => page.getByRole('region', { name: `Session ${name}`, exact: true });
  const group = (name: string) => page.locator('.experiments:visible > div', { hasText: `Session ${name}` });
  const finish = async () => {
    const next = page.getByTestId('next').filter({ visible: true });
    while (await next.count()) await next.click();
  };
  const update = async (name: string, who: string) => {
    await group(name)
      .getByRole('button', { name: `Update ${who}` })
      .click();
    await finish();
  };
  await group('A').getByRole('button', { name: 'Begin', exact: true }).click();
  await update('A', 'Ada');
  await update('B', 'Ada');
  await expect(console_('B')).toContainText('waiting for transaction');
  await expect(group('B').getByRole('button', { name: 'Read all' })).toBeDisabled();
  await group('A').getByRole('button', { name: 'Commit' }).click();
  await finish();
  await expect(console_('B')).toContainText('UPDATE 1');

  for (const n of ['A', 'B']) await group(n).getByRole('button', { name: 'Begin', exact: true }).click();
  await update('A', 'Ada');
  await update('B', 'Bob');
  await update('A', 'Bob');
  await update('B', 'Ada');
  await expect(console_('B')).toContainText('ERROR: deadlock detected');
  await expect(console_('A')).not.toContainText('waiting');

  await page.getByRole('button', { name: 'Session B', exact: true }).click();
  await page.getByLabel('Run SQL as').fill('ROLLBACK');
  await button(page, 'Run').click();
  await expect(console_('B')).toContainText('no open transaction');
});

test('Pull the plug, change a setting, and share the result', async ({ page }) => {
  await page.goto('/');
  await button(page, 'Explore').click();
  const shown = page.locator('main:not([hidden])');
  await expect(button(page, 'Pull the plug')).toBeDisabled();
  await page.getByLabel('Run any SQL').fill("INSERT INTO users VALUES (60, 'Joan', 30)");
  await button(page, 'Run').click();
  while (await page.getByTestId('next').filter({ visible: true }).count())
    await page.getByTestId('next').filter({ visible: true }).click();
  const rows = (await shown.locator('.pages .tuple .values').allTextContents()).sort();
  expect(rows).toHaveLength(7);
  await button(page, 'Pull the plug').click();
  await expect(heading(page)).toHaveText('The power goes out');
  await expect(shown.locator('.tile.dirty')).toHaveCount(0);
  await expect(shown.locator('.pages .tuple')).toHaveCount(6);
  while (await page.getByTestId('next').filter({ visible: true }).count())
    await page.getByTestId('next').filter({ visible: true }).click();
  expect((await shown.locator('.pages .tuple .values').allTextContents()).sort()).toEqual(rows);

  await expect(shown.locator('.pages .page')).toHaveCount(2);
  await shown.getByText('Settings', { exact: true }).click();
  await shown.getByLabel('Bytes in a page').selectOption('1024');
  await expect(shown.locator('.pages .page')).toHaveCount(1);

  await button(page, 'By key').click();
  await page.getByTestId('next').filter({ visible: true }).click();
  const title = await heading(page).textContent();
  await shown.getByText('Share', { exact: true }).click();
  const link = (await shown.locator('.options pre').textContent())!;
  expect(link).toContain('#postgres~');
  const other = await page.context().newPage();
  await other.goto(link);
  await expect(heading(other)).toHaveText(title!);
  await expect(other.locator('main:not([hidden]) .pages .page')).toHaveCount(1);
  await other.goto('/#nosql~broken');
  await expect(other.getByRole('alert')).toContainText('This link is not complete');
});
