// Real browser/WebRTC regression on local Reelaxy using temporary accounts.
// PLAYWRIGHT_MODULE can point to a separately installed playwright package.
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
  const ids = [randomUUID(), randomUUID()];
  const testHome = process.env.TEST_HOME_CALLS === '1';
  let browser;
  try {
    for (const [index, id] of ids.entries()) {
      await db.execute(`INSERT INTO users (id,name,email,password,role,status,gender,onboardingCompleted,coinBalance,photos,birthDate) VALUES (?,?,?,'test-only','user','active',?,1,10000,'[]','1998-01-01')`,
        [id, `Reload ${index ? 'Receiver' : 'Caller'}`, `${id}@reload.reelaxy.test`, index ? 'female' : 'male']);
    }
    await db.execute("INSERT INTO video_calls (id,callerId,receiverId,status,callType,mode,startedAt,endedAt) VALUES (?,?,?,'ended','audio','direct',NOW(),NOW())", [randomUUID(), ...ids]);
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE || 'C:/Program Files/Google/Chrome/Application/chrome.exe', args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    for (const type of ['audio', 'video']) {
      const contexts = await Promise.all(ids.map(() => browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 900 } })));
      try {
        const pages = await Promise.all(contexts.map(async (context, index) => {
          await context.addCookies([{ name: 'sm_auth', value: '1', domain: 'localhost', path: '/' }]);
          const token = jwt.sign({ sub: ids[index], role: 'user' }, process.env.JWT_SECRET, { expiresIn: '15m' });
          await context.addInitScript(token => {
            localStorage.setItem('sm_token', token);
            window.__testPeers = [];
            const Original = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends Original {
              constructor(...args) { super(...args); window.__testPeers.push(this); }
            };
          }, token);
          const page = await context.newPage();
          page.on('pageerror', error => console.error('Browser error:', error.message));
          await page.goto('http://localhost:3002' + (testHome && index === 1 ? '/' : '/user/calls'), { waitUntil: 'domcontentloaded', timeout: 120000 });
          return page;
        }));
        const [caller, receiver] = pages;
        if (testHome) {
          await receiver.getByRole('link', { name: 'Discover', exact: true }).first().waitFor({ timeout: 60000 });
          const until = Date.now() + 15000;
          let online = false;
          while (Date.now() < until) {
            const [[presence]] = await db.execute('SELECT isOnline FROM users WHERE id=?', [ids[1]]);
            if (presence.isOnline === 1) { online = true; break; }
            await new Promise(resolve => setTimeout(resolve, 200));
          }
          assert(online, 'A signed-in user on Home must be online once the socket connects');
        }
        await caller.getByRole('button', { name: `${type === 'audio' ? 'Voice' : 'Video'} call Reload Receiver`, exact: true }).first().click({ timeout: 60000 });
        await receiver.getByRole('button', { name: 'Accept', exact: true }).click({ timeout: 30000 });
        const connected = async page => {
          await page.getByRole('toolbar', { name: 'Call controls' }).waitFor({ timeout: 45000 });
          await page.waitForFunction(() => window.__testPeers.at(-1)?.connectionState === 'connected', { timeout: 45000 });
        };
        await Promise.all(pages.map(connected));
        const callId = await caller.evaluate(() => JSON.parse(sessionStorage.getItem('reelaxy:active-call:v1')).callId);
        const [[original]] = await db.execute('SELECT startedAt FROM video_calls WHERE id=?', [callId]);
        const verify = async label => {
          await Promise.all(pages.map(connected));
          const [[call]] = await db.execute('SELECT status,billedMinutes,coinsCharged,ratePerMinute,startedAt FROM video_calls WHERE id=?', [callId]);
          assert.equal(call.status, 'active');
          assert.equal(call.startedAt.getTime(), original.startedAt.getTime(), 'Call clock must not restart');
          assert.equal(call.coinsCharged, call.billedMinutes * call.ratePerMinute);
          assert(call.billedMinutes <= 1 + Math.floor((Date.now() - call.startedAt.getTime() + 1000) / 60000), 'Reload must not charge an extra minute');
          for (const page of pages) assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('reelaxy:active-call:v1')).callId), callId);
          console.log(`PASS: ${type}, ${label}, same active call and billing`);
        };
        await verify('initial connection');
        if (testHome) {
          const count = await receiver.evaluate(() => window.__testPeers.length);
          await receiver.evaluate(() => document.querySelector('a[href="/user/discover"]').click());
          await receiver.waitForURL('**/user/discover');
          await receiver.getByRole('link', { name: 'Reelaxy home', exact: true }).evaluate(link => link.click());
          await receiver.waitForURL('http://localhost:3002/');
          assert.equal(await receiver.evaluate(() => window.__testPeers.length), count, 'Home/app navigation must preserve the live peer');
          await verify('Home to Discover and back during a call');
          const renewed = jwt.sign({ sub: ids[0], role: 'user', renewedForTest: true }, process.env.JWT_SECRET, { expiresIn: '15m' });
          const callerCount = await caller.evaluate(() => window.__testPeers.length);
          await caller.evaluate(token => { localStorage.setItem('sm_token', token); window.dispatchEvent(new CustomEvent('reelaxy-auth-change', { detail: true })); }, renewed);
          await caller.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await caller.evaluate(() => window.__testPeers.length), callerCount, 'Token renewal must preserve the peer');
          console.log(`PASS: ${type}, incoming call on Home, online presence and token renewal`);
        }
        await caller.getByRole('button', { name: 'Mute microphone', exact: true }).click();
        if (type === 'video') await caller.getByRole('button', { name: 'Turn camera off', exact: true }).click();
        await caller.reload({ waitUntil: 'domcontentloaded' });
        await verify('caller refresh');
        await caller.getByRole('button', { name: 'Unmute microphone', exact: true }).waitFor();
        assert.equal(await caller.evaluate(() => window.__testPeers.at(-1).getSenders().find(sender => sender.track?.kind === 'audio').track.enabled), false);
        if (type === 'video') {
          await caller.getByRole('button', { name: 'Turn camera on', exact: true }).waitFor();
          assert.equal(await caller.evaluate(() => window.__testPeers.at(-1).getSenders().find(sender => sender.track?.kind === 'video').track.enabled), false);
          await caller.getByRole('button', { name: 'Turn camera on', exact: true }).click();
        }
        await caller.getByRole('button', { name: 'Unmute microphone', exact: true }).click();
        await receiver.reload({ waitUntil: 'domcontentloaded' });
        await verify('receiver refresh');
        await Promise.all(pages.map(page => page.reload({ waitUntil: 'domcontentloaded' })));
        await verify('both refresh together');
        for (const page of pages) {
          await page.waitForFunction(async type => {
            const stats = await window.__testPeers.at(-1).getStats();
            return [...stats.values()].some(report => report.type === 'inbound-rtp' && report.kind === (type === 'video' ? 'video' : 'audio') && report.bytesReceived > 0);
          }, type, { timeout: 20000 });
        }
        if (type === 'video') {
          await contexts[0].addInitScript(() => {
            window.__realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            if (sessionStorage.getItem('test:block-media')) navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Test permission denied', 'NotAllowedError'));
          });
          await caller.evaluate(() => sessionStorage.setItem('test:block-media', '1'));
          await caller.reload({ waitUntil: 'domcontentloaded' });
          await caller.getByRole('button', { name: 'Retry connection', exact: true }).waitFor();
          await caller.getByRole('button', { name: 'End call', exact: true }).waitFor();
          await caller.evaluate(() => { sessionStorage.removeItem('test:block-media'); navigator.mediaDevices.getUserMedia = window.__realGetUserMedia; });
          await caller.getByRole('button', { name: 'Retry connection', exact: true }).click();
          await verify('permission failure and manual retry');
        }
        await caller.getByRole('button', { name: 'End call', exact: true }).click();
        await Promise.all(pages.map(page => page.getByRole('toolbar', { name: 'Call controls' }).waitFor({ state: 'hidden' })));
        await caller.reload({ waitUntil: 'domcontentloaded' });
        assert.equal(await caller.evaluate(() => sessionStorage.getItem('reelaxy:active-call:v1')), null);
        await caller.evaluate(saved => sessionStorage.setItem('reelaxy:active-call:v1', JSON.stringify(saved)), { callId, userId: ids[0], micOn: true, cameraOn: true, soundOn: true });
        await caller.reload({ waitUntil: 'domcontentloaded' });
        await caller.waitForFunction(() => !sessionStorage.getItem('reelaxy:active-call:v1'));
        assert.equal(await caller.getByRole('toolbar', { name: 'Call controls' }).count(), 0, 'Ended calls must not reopen from stale storage');
        console.log(`PASS: ${type}, media flows after reload; End clears recovery`);
        if (testHome) {
          const oldToken = await receiver.evaluate(() => localStorage.getItem('sm_token'));
          await receiver.evaluate(() => { localStorage.removeItem('sm_token'); sessionStorage.removeItem('sm_token'); window.dispatchEvent(new CustomEvent('reelaxy-auth-change', { detail: false })); });
          const waitPresence = async expected => {
            const until = Date.now() + 10000;
            while (Date.now() < until) {
              const [[row]] = await db.execute('SELECT isOnline FROM users WHERE id=?', [ids[1]]);
              if (row.isOnline === expected) return;
              await new Promise(resolve => setTimeout(resolve, 200));
            }
            assert.fail(`Expected Home presence ${expected}`);
          };
          await waitPresence(0);
          await receiver.evaluate(token => { localStorage.setItem('sm_token', token); window.dispatchEvent(new CustomEvent('reelaxy-auth-change', { detail: true })); }, oldToken);
          await waitPresence(1);
          console.log(`PASS: ${type}, logout disconnects Home presence and login reconnects without navigation`);
          if (type === 'video') {
            await caller.getByRole('button', { name: 'Video call Reload Receiver', exact: true }).first().click();
            await receiver.getByRole('button', { name: 'Accept', exact: true }).click();
            await Promise.all(pages.map(connected));
            await receiver.evaluate(() => { localStorage.removeItem('sm_token'); sessionStorage.removeItem('sm_token'); window.dispatchEvent(new CustomEvent('reelaxy-auth-change', { detail: false })); });
            await caller.getByRole('toolbar', { name: 'Call controls' }).waitFor({ state: 'hidden' });
            assert.equal(await receiver.evaluate(() => sessionStorage.getItem('reelaxy:active-call:v1')), null);
            console.log('PASS: explicit logout ends the live call and clears recovery');
          }
        }
      } finally { await Promise.all(contexts.map(context => context.close())); }
    }
  } finally {
    if (browser) await browser.close();
    await db.execute('DELETE FROM coin_transactions WHERE senderId IN (?,?) OR receiverId IN (?,?)', [...ids, ...ids]);
    await db.execute('DELETE FROM video_calls WHERE callerId IN (?,?) OR receiverId IN (?,?)', [...ids, ...ids]);
    await db.execute('DELETE FROM users WHERE id IN (?,?)', ids);
    await db.end();
    console.log('Temporary call accounts and transactions removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
