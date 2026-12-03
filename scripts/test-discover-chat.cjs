const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const mysql = require('mysql2/promise');
const jwt = require('jsonwebtoken');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(process.env.DB_HOST));
  assert.notEqual(process.env.NODE_ENV, 'production');
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const ids = [], conversations = [];
  const origin = 'http://localhost:' + (process.env.PORT || 5002);
  const token = id => jwt.sign({ sub: id, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '10m' });
  let browser;
  const user = async (name, guest = false) => {
    const id = randomUUID(); ids.push(id);
    await db.execute("INSERT INTO users (id,name,email,password,gender,role,status,onboardingCompleted,photos,notifyMessages,isGuest) VALUES (?,?,?,'test-only',?,'user','active',1,'[]',0,?)", [id, name, id + '@discover-chat.reelaxy.test', guest ? 'male' : 'female', guest]);
    return id;
  };
  const api = async (id, url, method = 'GET', body) => {
    const response = await fetch(origin + url, { method, headers: { Authorization: 'Bearer ' + token(id), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const data = await response.json(); assert(response.ok, JSON.stringify(data)); return data;
  };
  try {
    const hostName = 'Discover Chat Host';
    const host = await user(hostName), outsider = await user('Unrelated Viewer');
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
    for (const guest of [true, false]) {
      const viewer = await user(guest ? 'Guest Test Viewer' : 'Registered Test Viewer', guest);
      const context = await browser.newContext({ viewport: guest ? { width: 390, height: 844 } : { width: 1366, height: 768 } });
      await context.addCookies([{ name: 'sm_auth', value: '1', domain: 'localhost', path: '/' }]);
      await context.addInitScript(value => localStorage.setItem('sm_token', value), token(viewer));
      // Keep discovery deterministic; chat creation, metadata, sending and read
      // requests all go to the real local API and database.
      await context.route(origin + '/discovery?**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [{ id: host, name: hostName, gender: 'female', age: 27, photos: [], distanceKm: 1, isVerified: true, kycMatched: true }], hasMore: false }) }));
      const page = await context.newPage();
      await page.goto('http://localhost:3002/user/discover', { timeout: 90000 });
      await page.getByRole('button', { name: 'Chat with ' + hostName, exact: true }).click({ timeout: 45000 });
      await page.waitForURL('**/user/messages?id=*');
      const conversation = new URL(page.url()).searchParams.get('id');
      assert(conversation); conversations.push(conversation);
      const selected = await api(viewer, '/matches/conversation/' + conversation);
      assert.equal(selected.hasMessages, false);
      assert.equal((await api(viewer, '/matches?filter=messages&limit=100')).length, 0);
      const unauthorized = await fetch(origin + '/matches/conversation/' + conversation, { headers: { Authorization: 'Bearer ' + token(outsider) } });
      assert.equal(unauthorized.status, 404);
      const composer = page.getByPlaceholder('Type a message...', { exact: true });
      await composer.waitFor({ timeout: 45000 });
      assert(await composer.isEnabled());
      const chat = page.locator('.chat-theme-surface > section').first();
      await chat.getByText(hostName, { exact: false }).first().waitFor();
      await composer.fill('Hello from Discover');
      await composer.press('Enter');
      await chat.getByText('Hello from Discover', { exact: true }).waitFor();
      await page.waitForTimeout(500);
      assert((await api(host, '/matches?filter=messages&limit=100')).some(match => match.id === conversation));
      await page.reload();
      await chat.getByText('Hello from Discover', { exact: true }).waitFor();
      await api(viewer, '/messages/conversation/' + conversation, 'DELETE');
      await page.locator('aside').getByText(hostName, { exact: true }).waitFor({ state: 'hidden' });
      await page.goto('http://localhost:3002/user/discover');
      await page.getByRole('button', { name: 'Chat with ' + hostName, exact: true }).click();
      await composer.waitFor();
      assert.equal((await api(viewer, '/messages/' + conversation)).length, 0);
      await composer.fill('Hello again');
      await composer.press('Enter');
      await chat.getByText('Hello again', { exact: true }).waitFor();
      console.log('PASS ' + (guest ? 'Guest mobile' : 'Registered desktop') + ': Discover opens empty chat and composer, first message reaches recipient list, refresh works, cleared chat reopens; unrelated account denied.');
      await context.close();
    }
  } finally {
    if (browser) await browser.close();
    for (const id of conversations) await db.execute('DELETE FROM matches WHERE id=?', [id]);
    for (const id of ids) await db.execute('DELETE FROM users WHERE id=?', [id]);
    await db.end();
    console.log('Temporary Discover chat test data removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
