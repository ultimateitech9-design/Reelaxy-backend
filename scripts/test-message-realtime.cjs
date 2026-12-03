const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const mysql = require('mysql2/promise');
const jwt = require('jsonwebtoken');
const { io } = require('../../frontend/node_modules/socket.io-client');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(process.env.DB_HOST));
  assert.notEqual(process.env.NODE_ENV, 'production');
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const viewer = randomUUID(), sender = randomUUID(), conversation = randomUUID();
  const name = 'Realtime Test ' + sender.slice(0, 6);
  const origin = 'http://localhost:' + (process.env.PORT || 5002);
  const token = id => jwt.sign({ sub: id, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '10m' });
  const sockets = [];
  let browser;
  const api = async (id, url, method = 'GET', body) => {
    const response = await fetch(origin + url, { method, headers: { Authorization: 'Bearer ' + token(id), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const result = await response.json();
    assert(response.ok, `${method} ${url}: ${JSON.stringify(result)}`);
    return result;
  };
  const once = (socket, event, predicate = () => true) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(event, handler); reject(Error('Timed out: ' + event)); }, 15000);
    const handler = payload => { if (!predicate(payload)) return; clearTimeout(timer); socket.off(event, handler); resolve(payload); };
    socket.on(event, handler);
  });
  const connect = async id => {
    const socket = io(origin, { auth: { token: token(id) }, transports: ['websocket'] });
    sockets.push(socket);
    await once(socket, 'presenceReady');
    return socket;
  };
  try {
    for (const id of [viewer, sender]) await db.execute("INSERT INTO users (id,name,email,password,gender,role,status,onboardingCompleted,photos,notifyMessages) VALUES (?,?,?,'test-only','female','user','active',1,'[]',0)", [id, id === sender ? name : 'Realtime Viewer', id + '@realtime.reelaxy.test']);
    await db.execute("INSERT INTO matches (id,senderId,receiverId,status) VALUES (?,?,?,'MATCHED')", [conversation, sender, viewer]);
    const insert = async (content, deletedForUserIds = null, deletedForEveryone = false, createdAt = new Date()) => {
      const id = randomUUID();
      await db.execute('INSERT INTO messages (id,conversationId,senderId,receiverId,content,isRead,deletedForUserIds,deletedForEveryone,createdAt) VALUES (?,?,?,?,?,0,?,?,?)', [id, conversation, sender, viewer, content, deletedForUserIds, deletedForEveryone, createdAt]);
      return id;
    };
    for (let i = 0; i < 55; i++) await insert('Hidden ' + i, JSON.stringify([viewer]));
    assert.equal((await api(viewer, '/messages/' + conversation)).length, 0);
    const active = await api(viewer, '/matches?filter=active&limit=100');
    assert.equal(active.find(row => row.id === conversation).unreadCount, 0);
    assert.equal((await api(viewer, '/matches?filter=messages&limit=100')).length, 0);
    const older = await insert('Older visible message', null, false, new Date(Date.now() - 86400000));
    assert.equal((await api(viewer, '/messages/' + conversation + '?limit=1'))[0].id, older);
    for (const content of ['__chat_theme__:violet', '[CONTROL:DISAPPEARING_MODE:24h]', '__call_log__:{}']) await insert(content);
    await insert('This message was deleted', null, true);
    let row = (await api(viewer, '/matches?filter=messages&limit=100')).find(row => row.id === conversation);
    assert.equal(row.unreadCount, 1);
    assert.equal(row.lastMessage, 'Older visible message');
    console.log('PASS: hidden/deleted/internal messages excluded from badge, preview and sidebar; pagination skips 55 hidden records.');

    const viewerSocket = await connect(viewer), secondViewer = await connect(viewer), senderSocket = await connect(sender);
    const send = async content => {
      const result = await senderSocket.timeout(10000).emitWithAck('sendMessage', { conversationId: conversation, receiverId: viewer, content });
      assert(!result.error, result.error);
      return result.data;
    };
    let delivery = once(viewerSocket, 'receiveMessage', message => message.content === 'REST delivered now');
    const started = performance.now();
    const saved = await api(sender, '/messages/' + conversation, 'POST', { receiverId: viewer, content: 'REST delivered now' });
    assert.equal((await delivery).id, saved.id);
    console.log('PASS: REST fallback delivered over socket in ' + Math.round(performance.now() - started) + 'ms locally.');
    for (const content of ['Call me 123', 'Phone ९८७', 'Number ١٢٣', '１２３', '²']) {
      const rejected = await fetch(origin + '/messages/' + conversation, { method: 'POST', headers: { Authorization: 'Bearer ' + token(sender), 'Content-Type': 'application/json' }, body: JSON.stringify({ receiverId: viewer, content }) });
      assert.equal(rejected.status, 400);
    }
    const numericSend = await senderSocket.timeout(10000).emitWithAck('sendMessage', { conversationId: conversation, receiverId: viewer, content: 'Call 123' });
    assert.match(numericSend.error, /Numbers are not allowed/);
    const numericEdit = await senderSocket.timeout(10000).emitWithAck('editMessage', { messageId: saved.id, receiverId: viewer, content: 'Changed 456' });
    assert.match(numericEdit.error, /Numbers are not allowed/);
    console.log('PASS: REST, socket send and message edit reject numbers including Unicode digits.');
    const read = once(secondViewer, 'messagesRead', payload => payload.conversationId === conversation);
    await api(viewer, '/messages/' + conversation + '/read', 'PATCH');
    assert((await read).messageIds.includes(saved.id));
    row = (await api(viewer, '/matches?filter=active&limit=100')).find(row => row.id === conversation);
    assert.equal(row.unreadCount, 0);
    const changed = once(viewerSocket, 'conversationsChanged');
    const deleted = await senderSocket.timeout(10000).emitWithAck('deleteMessage', { messageId: saved.id, receiverId: viewer, scope: 'everyone' });
    assert(!deleted.error, deleted.error);
    await changed;
    row = (await api(viewer, '/matches?filter=messages&limit=100')).find(row => row.id === conversation);
    assert.equal(row.lastMessage, 'Older visible message');
    await api(viewer, '/messages/conversation/' + conversation, 'DELETE');
    assert.equal((await api(viewer, '/matches?filter=messages&limit=100')).length, 0);
    await send('Chat reopened');
    assert.equal((await api(viewer, '/messages/' + conversation)).length, 1);
    console.log('PASS: read syncs across tabs; delete refreshes preview; cleared chat reopens without restoring old messages.');

    if (process.env.PLAYWRIGHT_MODULE) {
      const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
      browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
      const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
      await context.addCookies([{ name: 'sm_auth', value: '1', domain: 'localhost', path: '/' }]);
      await context.addInitScript(value => localStorage.setItem('sm_token', value), token(viewer));
      await context.addInitScript(() => {
        const OriginalWebSocket = window.WebSocket;
        window.__realtimeTestSockets = [];
        window.WebSocket = class extends OriginalWebSocket {
          constructor(...args) { super(...args); window.__realtimeTestSockets.push(this); }
        };
      });
      const page = await context.newPage();
      const url = 'http://localhost:3002/user/messages?id=' + conversation;
      const chat = page.locator('.chat-theme-surface > section').first();
      await page.goto(url, { timeout: 90000 });
      await chat.getByText('Chat reopened', { exact: true }).waitFor({ timeout: 45000 });
      await page.waitForTimeout(1000);
      const composer = page.getByPlaceholder('Type a message...', { exact: true });
      await composer.fill('Hello 123४५६٧٨９² world');
      assert.equal(await composer.inputValue(), 'Hello  world');
      await composer.pressSequentially('9302153055');
      assert.equal(await composer.inputValue(), 'Hello  world');
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.evaluate(() => navigator.clipboard.writeText('Call 123४५६ me'));
      await composer.fill('');
      await composer.press('Control+V');
      await page.waitForTimeout(100);
      assert.equal(await composer.inputValue(), 'Call  me');
      await composer.fill('');
      console.log('PASS: browser typing and real clipboard paste cannot insert numbers or produce ###.');
      const timings = [];
      for (let i = 0; i < 3; i++) {
        const content = 'Realtime browser message ' + ['one', 'two', 'three'][i];
        const start = performance.now();
        await send(content);
        await chat.getByText(content, { exact: true }).waitFor();
        assert.equal(await chat.getByText(content, { exact: true }).count(), 1);
        timings.push(Math.round(performance.now() - start));
      }
      await page.evaluate(() => window.__realtimeTestSockets.forEach(socket => socket.close()));
      await send('Message during socket reconnect');
      await chat.getByText('Message during socket reconnect', { exact: true }).waitFor();
      await page.goto('http://localhost:3002/user/discover');
      await send('Arrived while outside Messages');
      await page.goto(url);
      await chat.getByText('Arrived while outside Messages', { exact: true }).waitFor();
      const content = 'REST browser fallback';
      await api(sender, '/messages/' + conversation, 'POST', { receiverId: viewer, content });
      await chat.getByText(content, { exact: true }).waitFor();
      await api(viewer, '/messages/conversation/' + conversation, 'DELETE');
      await page.locator('aside').getByText(name, { exact: true }).waitFor({ state: 'hidden' });
      await page.reload();
      await page.getByPlaceholder('Search matches...').waitFor();
      assert.equal(await page.locator('aside').getByText(name, { exact: true }).count(), 0);
      console.log('PASS: live browser rendering once per message (' + timings.join(', ') + 'ms locally), socket reconnect recovery, same-session missed-message sync, REST delivery, cleared sidebar and reload.');
    }
  } finally {
    if (browser) await browser.close();
    sockets.forEach(socket => socket.disconnect());
    await db.execute('DELETE FROM matches WHERE id=?', [conversation]);
    await db.execute('DELETE FROM users WHERE id IN (?,?)', [viewer, sender]);
    await db.end();
    console.log('Temporary realtime test data removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
