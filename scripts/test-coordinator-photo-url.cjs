// Browser regression: URL in an imported CSV becomes a persisted profile photo.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const mysql = require('mysql2/promise');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(process.env.DB_HOST));
  assert.notEqual(process.env.NODE_ENV, 'production');
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const coordinator = randomUUID(), viewer = randomUUID(), users = [];
  const email = randomUUID() + '@photo-url.reelaxy.test';
  const origin = 'http://localhost:' + (process.env.PORT || 5002);
  let browser;
  try {
    await db.execute('INSERT INTO agents (id,name,email,password) VALUES (?,?,?,?)', [coordinator, 'Photo URL Import Test', coordinator + '@photo-url.reelaxy.test', 'test-only']);
    await db.execute("INSERT INTO users (id,name,email,password,gender,role,status,birthDate,photos) VALUES (?,?,?,'test-only','male','user','active','1995-01-01','[]')", [viewer, 'Photo URL Viewer', viewer + '@photo-url.reelaxy.test']);
    users.push(viewer);
    const coordinatorToken = jwt.sign({ sub: coordinator, version: 0 }, process.env.JWT_SECRET.trim() + ':reelaxy-coordinator', { audience: 'coordinator', expiresIn: '10m' });
    const picture = await sharp({ create: { width: 120, height: 160, channels: 3, background: '#a855f7' } }).png().toBuffer();
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.addInitScript(token => sessionStorage.setItem('reelaxy_coordinator_token', token), coordinatorToken);
    await context.route('https://images.example.invalid/import-test.png', route => route.fulfill({ status: 200, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: picture }));
    const page = await context.newPage();
    await page.goto('http://localhost:3002/coordinator/dashboard');
    await page.getByRole('navigation', { name: 'Coordinator navigation' }).getByRole('button', { name: 'Create accounts', exact: true }).click();
    await page.locator('input[type=file][accept*=".csv"]').setInputFiles({ name: 'photo-urls.csv', mimeType: 'text/csv', buffer: Buffer.from(`full_name,email,temporary_password,gender,date_of_birth,img_url\nPhoto URL User,${email},PhotoPassword123!,Female,1997-03-03,https://images.example.invalid/import-test.png`) });
    await page.getByText('1 spreadsheet row imported', { exact: true }).waitFor();
    const preview = page.locator('.ag-draft-photo img');
    await preview.evaluate(image => image.decode());
    assert((await preview.getAttribute('src')).startsWith('data:image/jpeg;base64,'));
    await page.getByRole('checkbox').check();
    const responsePromise = page.waitForResponse(response => new URL(response.url()).pathname === '/coordinators/users/bulk');
    await page.getByRole('button', { name: 'Create 1 account', exact: true }).click();
    const response = await responsePromise, result = await response.json();
    if (Array.isArray(result.users)) users.push(...result.users.map(user => user.id));
    assert.equal(response.status(), 201, JSON.stringify(result));
    const account = result.users[0];
    const login = await fetch(origin + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'PhotoPassword123!' }) });
    assert.equal(login.status, 200); const session = await login.json();
    const meResponse = await fetch(origin + '/users/me', { headers: { Authorization: 'Bearer ' + session.access_token } });
    assert(meResponse.ok); const me = await meResponse.json();
    assert(me.photos[0].startsWith('data:image/jpeg;base64,'));
    const viewerToken = jwt.sign({ sub: viewer, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const details = await fetch(origin + '/users/' + account.id + '/details', { headers: { Authorization: 'Bearer ' + viewerToken } });
    assert(details.ok); assert.equal((await details.json()).photos[0], me.photos[0]);
    const memberContext = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    await memberContext.addCookies([{ name: 'sm_auth', value: '1', domain: 'localhost', path: '/' }]);
    await memberContext.addInitScript(token => localStorage.setItem('sm_token', token), session.access_token);
    const profile = await memberContext.newPage();
    await profile.goto('http://localhost:3002/user/profile');
    const profilePhoto = profile.locator('#sec-photos img[alt="Photo 1"]');
    await profilePhoto.waitFor({ state: 'visible' });
    await profilePhoto.evaluate(image => image.decode());
    assert.equal(await profilePhoto.getAttribute('src'), me.photos[0]);
    await profile.reload();
    await profilePhoto.waitFor({ state: 'visible' });
    await profilePhoto.evaluate(image => image.decode());
    console.log('PASS: img_url CSV previews the downloaded photo; save persists JPEG; login profile displays it after refresh; other users receive the same photo.');
  } finally {
    if (browser) await browser.close();
    for (const id of users) { await db.execute('DELETE FROM audit_logs WHERE userId=?', [id]); await db.execute('DELETE FROM users WHERE id=?', [id]); }
    await db.execute('DELETE FROM agents WHERE id=?', [coordinator]);
    await db.end();
    console.log('Temporary photo import test accounts removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
