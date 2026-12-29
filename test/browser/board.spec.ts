import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, test, type Page } from '@playwright/test';

async function agent(role: string) {
  const client = new Client({ name: 'browser-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:4455/mcp')));
  const call = async (name: string, args: object = {}) => {
    const r: any = await client.callTool({ name, arguments: { ...(me && { agent_id: me.agent_id }), ...args } as any });
    if (r.isError) throw new Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  let me: any;
  me = await call('register_agent', { role, model: 'test-model' });
  return { ...me, call } as { name: string; named_after: string; agent_id: string; call: typeof call };
}
const column = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const card = (page: Page, title: string) => page.getByRole('article').filter({ hasText: title });
const add = async (page: Page, title: string, description = '') => {
  await page.getByRole('button', { name: 'New ticket' }).click();
  await page.getByLabel('Title').fill(title);
  await page.getByLabel('Description').fill(description);
  await page.getByRole('button', { name: 'Create ticket' }).click();
  await page.getByRole('complementary').getByRole('button', { name: 'Close' }).click();
};

test('a ticket goes from creation through a send-back to Done, live', async ({ page }) => {
  const problems: string[] = [];
  page.on('pageerror', e => problems.push(e.message));
  page.on('console', m => m.type() === 'error' && problems.push(m.text()));
  await page.goto('/');
  await page.getByLabel('Key').fill('web');
  await page.getByLabel('Name').fill('Website');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name: 'Website' })).toBeVisible();
  await expect(column(page, 'Ready for JIRA update')).toHaveCount(0);

  await add(page, 'Login loops on Safari', 'Fails on **Safari** only.\n\n<img src=x onerror="window.hacked=1">');
  await add(page, 'Cache search results');
  await expect(column(page, 'To do').getByRole('article')).toHaveCount(2);

  // An agent's claim shows up without a reload, within a second, with its avatar and full name on hover.
  const a = await agent('frontend');
  await a.call('claim_ticket', { ticket: 'WEB-1' });
  await expect(column(page, 'In progress').getByText(a.name, { exact: true })).toBeVisible({ timeout: 1000 });
  await expect(column(page, 'In progress').getByTitle(a.named_after).first()).toBeVisible();

  // An open draft survives a live update from an agent.
  await card(page, 'Login loops').click();
  const panel = page.getByRole('complementary');
  await expect(panel.locator('.md strong')).toHaveText('Safari');
  await panel.getByLabel('Add a comment').fill('Half a thought');
  await a.call('add_comment', { ticket: 'WEB-1', body: 'Found the cause' });
  await expect(panel.getByText('Found the cause')).toBeVisible();
  await expect(panel.getByLabel('Add a comment')).toHaveValue('Half a thought');
  await panel.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(panel.locator('.comments').getByText('Half a thought')).toBeVisible();

  // A save over an agent's newer change is refused once, then allowed.
  await panel.getByRole('button', { name: 'Edit title' }).click();
  await panel.getByLabel('Title').fill('Login loops in Safari');
  await a.call('update_ticket', { ticket: 'WEB-1', version: (await a.call('get_ticket', { ticket: 'WEB-1' })).version, branch: 'fix/login' });
  await panel.getByRole('button', { name: 'Save' }).click();
  await expect(panel.getByRole('alert')).toContainText('has changed since');
  await panel.getByRole('button', { name: 'Save' }).click();
  await expect(panel.getByRole('heading', { name: 'Login loops in Safari' })).toBeVisible();
  await panel.locator('input[type=file]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
  await expect(panel.getByRole('link', { name: 'notes.txt' })).toBeVisible();
  await page.screenshot({ path: 'test-results/panel.png' });
  await panel.getByRole('button', { name: 'Close' }).click();

  // Submit, then drag back to To do: that must ask for a comment.
  await a.call('submit_for_review', { ticket: 'WEB-1', work_summary: 'Kept the cookie', testing_notes: 'Tried it in Safari' });
  await expect(page.getByRole('link', { name: 'Review (1)' })).toBeVisible({ timeout: 1000 });
  await card(page, 'Login loops').dragTo(column(page, 'To do'));
  await expect(panel.getByLabel('What needs to change?')).toBeFocused();
  await page.screenshot({ path: 'test-results/review.png' });
  await panel.getByLabel('What needs to change?').fill('Add a test please');
  await panel.getByRole('button', { name: 'Send back' }).click();
  await expect(column(page, 'To do').getByRole('article').first()).toContainText('Changes requested');

  const b = await agent('tests');
  expect((await b.call('claim_ticket')).key).toBe('WEB-1');
  await b.call('submit_for_review', { ticket: 'WEB-1', work_summary: 'Added a test', testing_notes: 'It passes' });
  await panel.getByRole('button', { name: /Approve and move to Done/ }).click();
  await expect(column(page, 'Done').getByRole('article')).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).hacked)).toBeUndefined();
  expect(problems.filter(p => !/409|404.*\/x|Failed to load resource/.test(p))).toEqual([]);
});

test('dragging, filters, agents and phone width', async ({ page }) => {
  await page.goto('/#board/WEB');
  await add(page, 'Third ticket');
  const todo = column(page, 'To do').getByRole('article');
  await expect(todo).toHaveCount(2);
  await card(page, 'Third ticket').dragTo(card(page, 'Cache search'), { targetPosition: { x: 20, y: 4 } });
  await expect(todo.first()).toContainText('Third ticket');
  await card(page, 'Cache search').dragTo(column(page, 'Backlog'));
  await expect(column(page, 'Backlog').getByRole('article')).toHaveCount(1);

  const c = await agent('reviewer');
  await c.call('claim_ticket', { ticket: 'WEB-3' });
  await page.getByRole('button', { name: `held by ${c.name}` }).click();
  await expect(page.getByRole('article')).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.screenshot({ path: 'test-results/board.png' });

  await page.getByRole('link', { name: 'Agents' }).click();
  await page.getByRole('button', { name: 'Release' }).click();
  await expect(page.getByRole('button', { name: 'Release' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show activity' }).first().click();
  await page.screenshot({ path: 'test-results/agents.png' });

  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/#board/WEB?WEB-3');
  await expect(page.getByRole('heading', { name: 'Third ticket' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: 'test-results/phone.png' });
});
