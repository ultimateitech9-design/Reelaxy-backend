// Local-only parser/API/browser regression. The supplied CSV is previewed,
// never submitted; only isolated synthetic accounts are created and removed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const ts = require('typescript');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const mysql = require('mysql2/promise');
const jwt = require('jsonwebtoken');

function frontendModule(file, imports) {
  const sandbox = { exports: {}, require: name => imports[name] || {} };
  const source = fs.readFileSync(path.join(__dirname, '../../frontend/src/features/coordinators/', file), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, sandbox);
  return sandbox.exports;
}

async function run() {
  const apiModule = frontendModule('api.ts', { '@/config/runtime': { API_ORIGIN: 'http://localhost:5002' } });
  const csv = frontendModule('csv.ts', { './api': apiModule });
  const supplied = process.env.COORDINATOR_CSV_FIXTURE;
  const minimal = csv.parseUsersCsv('user_id,Full Name,Gmail,Pass,Sex\nlegacy-id,Minimal User,test@example.invalid,Temporary123!,Female')[0];
  assert.equal(minimal.birthDate, ''); assert.equal(minimal.gender, 'female'); assert.equal(minimal.city, ''); assert.equal(minimal.id, undefined);
  assert.equal(minimal.name, 'Minimal User'); assert.equal(minimal.email, 'test@example.invalid');
  assert.throws(() => csv.parseUsersCsv('name,password\nExample,Temporary123!'), /name, email, password and gender/);
  assert.throws(() => csv.parseUsersCsv('name,email,password\nExample,e@example.invalid,Temporary123!'), /gender/);
  assert.throws(() => csv.parseUsersCsv('name,full_name,email,password\nA,B,e@example.invalid,Temporary123!'), /duplicate columns/);
  const full = csv.parseUsersCsv('name,email,password,birthDate,gender,city,languages,photo1\nFull User,full@example.invalid,Temporary123!,1997-03-03,Woman,Delhi,"Hindi, English",https://example.invalid/avatar.svg')[0];
  assert.equal(full.gender, 'female'); assert.equal(full.languages, 'Hindi, English'); assert.equal(full.photos.length, 1);
  const excel = require('../../frontend/node_modules/xlsx');
  const spreadsheet = frontendModule('spreadsheet.ts', { './csv': csv, xlsx: excel });
  const batchHeaders = ['name', 'email', 'password', 'gender'];
  const batchRows = count => Array.from({ length: count }, (_, index) => ['Batch User ' + index, `batch${index}@example.invalid`, 'Temporary123!', 'female']);
  assert.equal(csv.parseUsersCsv(csv.csvText([batchHeaders, ...batchRows(100)])).length, 100);
  assert.throws(() => csv.parseUsersCsv(csv.csvText([batchHeaders, ...batchRows(101)])), /100/);
  for (const bookType of ['xlsx', 'biff8']) {
    const sheet = excel.utils.aoa_to_sheet([
      ['user_id', 'Full Name', 'Gmail', 'Temporary Password', 'Sex', 'date_of_birth', 'languages_spoken'],
      ['legacy-id', 'Excel User', 'excel@example.invalid', 'Temporary123!', 'Female', new Date(Date.UTC(1997, 2, 3)), 'Hindi|English'],
      ['old-user', 'Minimal User', 'minimal@example.invalid', '  Password99  ', 'Male', '', ''],
    ]);
    const book = excel.utils.book_new(); excel.utils.book_append_sheet(book, sheet, 'Users');
    const buffer = excel.write(book, { type: 'buffer', bookType });
    const imported = await spreadsheet.parseUsersSpreadsheet(new File([buffer], bookType === 'xlsx' ? 'users.xlsx' : 'users.xls'));
    assert.equal(imported.length, 2); assert.equal(imported[0].birthDate, '1997-03-03');
    assert.equal(imported[0].gender, 'female'); assert.equal(imported[0].languages, 'Hindi,English');
    assert.equal(imported[1].password, '  Password99  '); assert.equal(imported[1].birthDate, '');
    for (const count of [100, 101]) {
      const bulkBook = excel.utils.book_new(); excel.utils.book_append_sheet(bulkBook, excel.utils.aoa_to_sheet([batchHeaders, ...batchRows(count)]), 'Users');
      const file = new File([excel.write(bulkBook, { type: 'buffer', bookType })], bookType === 'xlsx' ? 'batch.xlsx' : 'batch.xls');
      if (count === 100) assert.equal((await spreadsheet.parseUsersSpreadsheet(file)).length, 100);
      else await assert.rejects(spreadsheet.parseUsersSpreadsheet(file), /100/);
    }
  }
  assert.equal(csv.parseUsersCsv('name,email,password,gender,dob\nExample,e@example.invalid,Temporary123!,male,31/12/1998')[0].birthDate, '1998-12-31');
  console.log('PASS: native XLSX/XLS files, Excel date cells, Sheets DD/MM/YYYY dates, aliases and exact password text.');
  console.log('PASS: CSV, XLSX and XLS accept 100 profiles and reject 101.');
  const roundtrip = csv.parseUsersCsv(csv.csvText(csv.templateRows([{ ...full, photos: [] }])))[0];
  assert.equal(roundtrip.languages, 'Hindi, English');
  if (supplied) {
    const imported = csv.parseUsersCsv(fs.readFileSync(supplied, 'utf8'));
    assert.equal(imported.length, 10);
    assert(imported.every(row => row.name && row.email && row.password && row.languages && row.photos.length === 1));
    console.log('PASS: supplied CSV maps all ten profiles, languages and image URLs without renaming headers.');
  }
  console.log('PASS: minimal fields, common header aliases, extra user-ID column, duplicate-column validation and language round-trip.');
  assert(['localhost', '127.0.0.1'].includes(process.env.DB_HOST));
  assert.notEqual(process.env.NODE_ENV, 'production');
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const coordinator = randomUUID(), created = [];
  let browser;
  try {
    await db.execute('INSERT INTO agents (id,name,email,password) VALUES (?,?,?,?)', [coordinator, 'CSV Import Test', coordinator + '@csv.reelaxy.test', 'test-only']);
    const token = jwt.sign({ sub: coordinator, version: 0 }, process.env.JWT_SECRET.trim() + ':reelaxy-coordinator', { audience: 'coordinator', expiresIn: '10m' });
    const origin = 'http://localhost:' + (process.env.PORT || 5002);
    const post = (body) => fetch(origin + '/coordinators/users/bulk', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const base = { name: 'Minimal API User', email: randomUUID() + '@csv.reelaxy.test', password: 'Temporary123!', gender: 'female' };
    const second = { ...base, name: 'Second Minimal API User', email: randomUUID() + '@csv.reelaxy.test' };
    const response = await post({ users: [base, second], consentConfirmed: true });
    const result = await response.json();
    if (Array.isArray(result.users)) created.push(...result.users.map(user => user.id));
    assert.equal(response.status, 201, JSON.stringify(result));
    assert.equal(result.users.length, 2);
    for (const account of result.users) {
      const [[ownership]] = await db.execute('SELECT createdByAgentId FROM users WHERE id=?', [account.id]);
      assert.equal(ownership.createdByAgentId, coordinator);
    }
    const [[saved]] = await db.execute('SELECT birthDate,gender,city,onboardingCompleted,createdByAgentId FROM users WHERE id=?', [result.users[0].id]);
    assert.equal(saved.birthDate, null); assert.equal(saved.gender, 'female'); assert.equal(saved.city, null);
    assert.equal(saved.onboardingCompleted, 0); assert.equal(saved.createdByAgentId, coordinator);
    const login = await fetch(origin + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: base.email, password: base.password }) });
    assert.equal(login.status, 200); const session = await login.json(); assert.equal(session.user.id, result.users[0].id); assert(session.access_token);
    const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    const complete = { ...base, name: 'Complete CSV User', email: randomUUID() + '@csv.reelaxy.test', birthDate: '1997-03-03', gender: 'Female', city: 'Delhi', phone: '+919000000001', profession: 'Designer', bio: 'CSV profile details', spokenLanguages: ['Hindi', 'English'], photos: [photo] };
    const fullResponse = await post({ users: [complete], consentConfirmed: true });
    const fullResult = await fullResponse.json();
    if (Array.isArray(fullResult.users)) created.push(...fullResult.users.map(user => user.id));
    assert.equal(fullResponse.status, 201, JSON.stringify(fullResult));
    const [[completeSaved]] = await db.execute('SELECT gender,city,phone,profession,bio,spokenLanguages,photos FROM users WHERE id=?', [fullResult.users[0].id]);
    for (const key of ['city', 'phone', 'profession', 'bio']) assert.equal(completeSaved[key], complete[key]);
    assert.equal(completeSaved.gender, 'female');
    const json = value => typeof value === 'string' ? JSON.parse(value) : value;
    assert.deepEqual(json(completeSaved.spokenLanguages), ['Hindi', 'English']);
    assert.deepEqual(json(completeSaved.photos), [photo]);
    for (const overrides of [{ birthDate: '2015-01-01' }, { birthDate: '2000-02-30' }, { gender: 'invalid' }, { gender: '' }, { gender: undefined }, { gender: null }, { password: '' }, { email: '' }]) {
      const rejected = await post({ users: [{ ...base, email: randomUUID() + '@csv.reelaxy.test', ...overrides }], consentConfirmed: true });
      assert.equal(rejected.status, 400);
    }
    assert.equal((await post({ users: [{ ...base, email: randomUUID() + '@csv.reelaxy.test' }], consentConfirmed: false })).status, 400);
    assert.equal((await post({ users: batchRows(101).map(([name, email, password, gender]) => ({ name, email, password, gender })), consentConfirmed: true })).status, 400);
    console.log('PASS: API creates both minimal and full profiles, preserves photos/languages/details, leaves missing fields null and rejects invalid supplied data or missing adult consent.');

    if (process.env.PLAYWRIGHT_MODULE) {
      const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
      browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.addInitScript(value => sessionStorage.setItem('reelaxy_coordinator_token', value), token);
      // Deterministic remote SVG fixture proves browser URL -> JPEG conversion.
      await page.route('https://api.dicebear.com/**', route => route.fulfill({ status: 200, contentType: 'image/svg+xml', headers: { 'access-control-allow-origin': '*' }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="200"><rect width="160" height="200" fill="#c084fc"/><circle cx="80" cy="80" r="35" fill="#fbcfe8"/></svg>' }));
      const openCreate = async () => {
        await page.goto('http://localhost:3002/coordinator/dashboard', { timeout: 90000 });
        await page.getByRole('navigation', { name: 'Coordinator navigation' }).getByRole('button', { name: 'Create accounts', exact: true }).click({ timeout: 45000 });
      };
      await openCreate();
      const input = page.locator('input[type=file][accept*=".csv"]');
      if (supplied) {
        await input.setInputFiles(supplied);
        await page.getByText('10 spreadsheet rows imported', { exact: true }).waitFor({ timeout: 45000 });
        assert.equal(await page.getByLabel(/Full name/).count(), 10);
        assert.equal(await page.locator('.ag-draft-photo img[src^="data:image/jpeg;base64,"]').count(), 10);
        assert.equal(await page.getByLabel(/Languages spoken/).count(), 10);
        console.log('PASS: supplied CSV previews ten complete rows with all remote SVG avatars converted to JPEG; no supplied accounts submitted.');
        await openCreate();
      }
      const email = randomUUID() + '@csv.reelaxy.test';
      const sourceId = randomUUID();
      const batch = Array.from({ length: 100 }, (_, index) => ({ name: `Minimal Browser User ${index}`, email: index + '.' + email, password: 'Temporary123!', gender: 'female' }));
      const batchCsv = 'user_id,full_name,email,temporary_password,gender\n' + batch.map(user => `${sourceId},${user.name},${user.email},${user.password},${user.gender}`).join('\n');
      await input.setInputFiles({ name: 'hundred-users.csv', mimeType: 'text/csv', buffer: Buffer.from(batchCsv) });
      await page.getByText('100 spreadsheet rows imported', { exact: true }).waitFor();
      assert.equal(await page.getByLabel(/Full name/).count(), 100);
      assert.equal(await page.getByLabel(/Date of birth/).first().getAttribute('required'), null);
      assert.equal(await page.getByLabel(/^City/).first().getAttribute('required'), null);
      assert(await page.getByRole('button', { name: /Add another user/ }).isDisabled());
      assert(await page.getByText('Add up to 100 users in one batch.', { exact: true }).isVisible());
      await page.getByRole('checkbox').check();
      const request = page.waitForResponse(response => new URL(response.url()).pathname === '/coordinators/users/bulk', { timeout: 120000 });
      const batchStarted = performance.now();
      await page.getByRole('button', { name: 'Create 100 accounts', exact: true }).click();
      const createdResponse = await request, data = await createdResponse.json();
      if (Array.isArray(data.users)) created.push(...data.users.map(user => user.id));
      assert.equal(createdResponse.status(), 201, JSON.stringify(data));
      assert.equal(data.users.length, 100); assert.equal(new Set(data.users.map(user => user.id)).size, 100);
      const submitted = createdResponse.request().postDataJSON().users[0];
      assert.equal(submitted.birthDate, undefined); assert.equal(submitted.gender, 'female'); assert.equal(submitted.city, undefined); assert.equal(submitted.id, undefined);
      assert.notEqual(data.users[0].id, sourceId);
      const placeholders = data.users.map(() => '?').join(',');
      const [[ownedBatch]] = await db.execute(`SELECT COUNT(*) AS count FROM users WHERE id IN (${placeholders}) AND createdByAgentId=?`, [...data.users.map(user => user.id), coordinator]);
      assert.equal(ownedBatch.count, 100);
      for (const user of [batch[0], batch[99]]) {
        const login = await fetch(origin + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: user.email, password: user.password }) });
        assert.equal(login.status, 200);
        const loggedIn = await login.json();
        assert(data.users.some(account => account.email === user.email && account.id === loggedIn.user.id));
      }
      console.log('PASS: browser imports 100 rows, blocks row 101, shows the 100-user limit, saves all under the coordinator, and first/last imported credentials sign in (' + Math.round((performance.now() - batchStarted) / 1000) + 's locally).');

      for (const bookType of ['xlsx', 'biff8']) {
        await openCreate();
        const email = randomUUID() + '@csv.reelaxy.test';
        const sheet = excel.utils.aoa_to_sheet([
          ['full_name', 'email', 'temporary_password', 'gender', 'date_of_birth', 'city', 'languages_spoken'],
          ['Native Excel User', email, 'ExcelPassword123!', 'Female', new Date(Date.UTC(1997, 2, 3)), 'Delhi', 'Hindi, English'],
        ]);
        const book = excel.utils.book_new(); excel.utils.book_append_sheet(book, sheet, 'Users');
        await input.setInputFiles({ name: bookType === 'xlsx' ? 'users.xlsx' : 'users.xls', mimeType: bookType === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/vnd.ms-excel', buffer: excel.write(book, { type: 'buffer', bookType }) });
        await page.getByText('1 spreadsheet row imported', { exact: true }).waitFor();
        assert.equal(await page.getByLabel(/Full name/).inputValue(), 'Native Excel User');
        assert.equal(await page.getByLabel(/Date of birth/).inputValue(), '1997-03-03');
        await page.getByRole('checkbox').check();
        const savedResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/coordinators/users/bulk');
        await page.getByRole('button', { name: 'Create 1 account', exact: true }).click();
        const saved = await savedResponse, createdData = await saved.json();
        if (Array.isArray(createdData.users)) created.push(...createdData.users.map(user => user.id));
        assert.equal(saved.status(), 201, JSON.stringify(createdData));
        const [[owned]] = await db.execute('SELECT createdByAgentId FROM users WHERE id=?', [createdData.users[0].id]);
        assert.equal(owned.createdByAgentId, coordinator);
        const login = await fetch(origin + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'ExcelPassword123!' }) });
        assert.equal(login.status, 200);
        assert.equal((await login.json()).user.id, createdData.users[0].id);
        console.log('PASS ' + bookType + ': import fills form; save creates coordinator-owned account; imported email/password signs in.');
      }
    }
  } finally {
    if (browser) await browser.close();
    for (const id of created) { await db.execute('DELETE FROM audit_logs WHERE userId=?', [id]); await db.execute('DELETE FROM users WHERE id=?', [id]); }
    await db.execute('DELETE FROM agents WHERE id=?', [coordinator]);
    await db.end();
    console.log('Temporary coordinator and synthetic accounts removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
