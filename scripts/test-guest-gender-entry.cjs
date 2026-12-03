const assert = require('node:assert/strict');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const mysql = require('mysql2/promise');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(process.env.DB_HOST));
  assert.notEqual(process.env.NODE_ENV, 'production');
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const origin = 'http://localhost:' + (process.env.PORT || 5002);
  let browser;
  const ids = [];
  try {
    for (const body of [{}, { gender: 'female' }, { gender: 'non-binary' }]) {
      const response = await fetch(origin + '/auth/guest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 400, 'Guest creation requires an explicit Male choice');
    }
    console.log('PASS: API rejects missing, Female and Non-binary guest choices.');
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
    for (const [url, label, viewport] of [
      ['/', 'Try as Guest', { width: 1366, height: 768 }],
      ['/login', 'Continue as Guest', { width: 390, height: 844 }],
      ['/register', /Skip sign-up/, { width: 1366, height: 768 }],
    ]) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      let guestRequests = 0;
      page.on('request', request => { if (new URL(request.url()).pathname === '/auth/guest') guestRequests++; });
      await page.goto('http://localhost:3002' + url, { timeout: 90000 });
      const button = page.getByRole('button', { name: label, exact: typeof label === 'string' });
      await button.click({ timeout: 45000 });
      const choice = page.getByRole('dialog', { name: 'Choose your gender', exact: true });
      await choice.waitFor();
      assert.equal(guestRequests, 0);
      await page.keyboard.press('Escape');
      await choice.waitFor({ state: 'hidden' });
      assert.equal(guestRequests, 0);
      await button.click();
      await choice.getByRole('button', { name: 'Female', exact: true }).click();
      await page.waitForURL('**/register?**');
      await page.waitForFunction(() => document.querySelector('#signup-gender')?.value === 'female');
      assert.equal(await page.getByRole('button', { name: /continue as Guest/i }).count(), 0);
      assert(await page.getByText('Languages you speak', { exact: true }).isVisible());
      assert.equal(guestRequests, 0, 'Female flow must never request a guest account');
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#signup-gender')?.value === 'female');
      assert.equal(await page.getByRole('button', { name: /continue as Guest/i }).count(), 0);
      await page.selectOption('#signup-gender', 'male');
      assert.equal(await page.getByRole('button', { name: /continue as Guest/i }).count(), 0, 'This registration flow must not offer a guest shortcut');
      console.log('PASS ' + url + ': choice required, cancel creates no account; Female prefills registration, guest shortcut stays hidden after refresh.');
      await context.close();
    }
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto('http://localhost:3002/login');
    await page.getByRole('button', { name: 'Continue as Guest', exact: true }).click();
    const responsePromise = page.waitForResponse(response => new URL(response.url()).pathname === '/auth/guest');
    await page.getByRole('dialog', { name: 'Choose your gender' }).getByRole('button', { name: 'Male', exact: true }).click();
    const response = await responsePromise;
    assert.equal(response.request().postDataJSON().gender, 'male');
    assert(response.ok());
    const body = await response.json();
    ids.push(body.user.id);
    await page.waitForURL('**/user/discover');
    const [[user]] = await db.execute('SELECT gender,isGuest FROM users WHERE id=?', [body.user.id]);
    assert.equal(user.gender, 'male');
    assert.equal(Boolean(user.isGuest), true);
    console.log('PASS: Male choice creates a real male guest session and opens Discover.');
    await context.close();
  } finally {
    if (browser) await browser.close();
    for (const id of ids) await db.execute('DELETE FROM users WHERE id=?', [id]);
    await db.end();
    console.log('Temporary guest-entry test account removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
