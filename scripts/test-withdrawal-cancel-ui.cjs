const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');
const jwt = require('jsonwebtoken');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(process.env.DB_HOST));
  assert.equal(process.env.DB_NAME, 'reelaxy');
  assert.notEqual(process.env.NODE_ENV, 'production');
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const id = randomUUID(), name = 'Cancel UI ' + id.slice(0, 8);
  const origin = 'http://127.0.0.1:' + (process.env.PORT || 5002);
  let browser;
  try {
    await db.execute("INSERT INTO users (id,name,email,password,gender,role,status,onboardingCompleted,earnedCoinBalance,photos) VALUES (?,?,?,'test-only','female','user','active',1,3000,'[]')", [id, name, id + '@cancel-ui.reelaxy.test']);
    const token = jwt.sign({ sub: id, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const response = await fetch(origin + '/wallet/withdrawals', { method: 'POST', headers, body: JSON.stringify({ coins: 1000, payout: { method: 'bank', accountHolder: name, accountNumber: '12345678901', bankName: 'Test Bank', ifsc: 'SBIN0001234' } }) });
    assert.equal(response.status, 201);
    const request = await response.json();
    const [[admin]] = await db.query("SELECT id,email FROM users WHERE role='super_admin' AND status='active' LIMIT 1");
    assert(admin);
    const staffToken = jwt.sign({ sub: admin.id, email: admin.email, role: 'super_admin' }, process.env.JWT_SECRET, { expiresIn: '10m' });
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
    const memberContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await memberContext.addCookies([{ name: 'sm_auth', value: '1', domain: 'localhost', path: '/' }]);
    await memberContext.addInitScript(token => localStorage.setItem('sm_token', token), token);
    const adminContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await adminContext.addCookies(Object.entries({ management_token: staffToken, management_client_token: staffToken, management_role: 'super_admin', management_client_role: 'super_admin' }).map(([name, value]) => ({ name, value, domain: 'localhost', path: '/' })));
    const member = await memberContext.newPage(), staff = await adminContext.newPage();
    await Promise.all([member.goto('http://localhost:3002/user/withdraw', { waitUntil: 'domcontentloaded', timeout: 120000 }), staff.goto('http://localhost:3002/super-admin/withdrawals', { waitUntil: 'domcontentloaded', timeout: 120000 })]);
    const cancel = member.getByRole('button', { name: 'Cancel withdrawal of 1000 coins', exact: true });
    await cancel.waitFor({ timeout: 45000 });
    const adminRow = staff.locator('tbody tr').filter({ hasText: name });
    await adminRow.getByRole('button', { name: 'Mark Paid', exact: true }).waitFor({ timeout: 45000 });
    await cancel.click();
    await member.getByText('Cancelled', { exact: true }).waitFor();
    await member.getByText('3000 coins', { exact: true }).waitFor();
    assert.equal(await cancel.count(), 0);
    await adminRow.getByText('Cancelled', { exact: true }).waitFor({ timeout: 25000 });
    assert.equal(await adminRow.getByRole('button', { name: 'Mark Paid', exact: true }).count(), 0);
    assert.equal(await adminRow.getByRole('button', { name: 'Reject', exact: true }).count(), 0);
    const repeat = await fetch(origin + `/wallet/withdrawals/${request.id}/cancel`, { method: 'POST', headers });
    assert.equal(repeat.status, 201);
    const [[owner]] = await db.execute('SELECT earnedCoinBalance FROM users WHERE id=?', [id]);
    assert.equal(owner.earnedCoinBalance, 3000);
    await member.reload({ waitUntil: 'domcontentloaded' });
    await member.getByText('Cancelled', { exact: true }).waitFor();
    console.log('PASS: Cancel next to Pending; coins restored; Cancelled persists on refresh and updates open Superadmin page without payment actions.');
  } finally {
    if (browser) await browser.close();
    await db.execute('DELETE FROM coin_transactions WHERE userId=?', [id]);
    await db.execute('DELETE FROM users WHERE id=?', [id]);
    await db.end();
    console.log('Temporary withdrawal UI test data removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
