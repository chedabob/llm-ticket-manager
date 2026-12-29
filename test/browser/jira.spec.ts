import { expect, test } from '@playwright/test';

const csv = (title: string) => `Summary,Issue key,Issue id,Issue Type,Status,Status Category,Project key,Project name,Priority,Description,Comment,Attachment,Created,Updated
${title},OPS-1,1,Bug,To Do,To Do,OPS,Operations,High,It is *slow*,25/Dec/26 8:00 PM;1:a;Seen it too,25/Dec/26 8:00 PM;z;shot.png;https://site.example/rest/api/3/attachment/content/7,25/Dec/26 7:24 PM,25/Dec/26 7:24 PM
Closed one,OPS-2,2,Story,Done,Done,OPS,Operations,Low,,,,25/Dec/26 7:24 PM,25/Dec/26 7:24 PM`;
const file = (title: string) => ({ name: 'jira.csv', mimeType: 'text/csv', buffer: Buffer.from(csv(title)) });

test('import, approve, copy back, and import again', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  page.on('dialog', d => d.accept());
  await page.goto('/#projects');
  const input = page.locator('input[type=file]');
  await input.setInputFiles(file('Slow page'));
  await expect(page.getByText('2 new tickets')).toBeVisible();
  await expect(page.getByLabel('To Do (1)')).toHaveValue('todo');
  await page.screenshot({ path: 'test-results/import.png' });
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.getByRole('button', { name: 'Open OPS' }).click();
  const jira = page.getByRole('region', { name: 'Ready for JIRA update' });
  await expect(jira).toBeVisible();

  await page.getByRole('button', { name: 'Slow page' }).click();
  const panel = page.getByRole('complementary');
  await expect(panel.locator('.md strong')).toHaveText('slow');
  await expect(panel.locator('.comments').getByText('Seen it too')).toBeVisible();
  await expect(panel.getByRole('link', { name: 'OPS-1', exact: true })).toHaveAttribute('href', 'https://site.example/browse/OPS-1');
  await panel.getByRole('button', { name: 'Edit title' }).click();
  await panel.getByLabel('Title').fill('Slow start page');
  await panel.getByRole('button', { name: 'Save' }).click();
  await panel.getByLabel('Column').selectOption('review');
  await panel.getByRole('button', { name: 'Approve and move to Ready for JIRA update' }).click();
  await expect(jira.getByRole('article')).toContainText('2 to copy');
  const sync = panel.getByRole('region', { name: 'JIRA update' });
  await sync.getByRole('button', { name: 'Copy' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Slow start page');
  await sync.getByLabel('Title').click();
  await expect(sync.locator('li.done')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/jira.png' });
  await sync.getByRole('button', { name: 'Mark as updated' }).click();
  await expect(page.getByRole('region', { name: 'Done', exact: true }).getByRole('article')).toHaveCount(2);

  await page.goto('/#projects');
  await input.setInputFiles(file('Slow start page'));
  await expect(page.getByText('0 new tickets, 0 changed, 2 unchanged')).toBeVisible();
});
