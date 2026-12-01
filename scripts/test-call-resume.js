const assert = require('node:assert/strict');
const { MessagesGateway } = require('../dist/messages/messages.gateway');

async function run() {
  const call = { id: 'call-1', callerId: 'caller', receiverId: 'receiver', status: 'active', mode: 'direct', callType: 'audio',
    startedAt: new Date(), billedMinutes: 1, coinsCharged: 10, ratePerMinute: 10, isFreeTrial: false };
  const emitted = [];
  let ended = 0;
  const gateway = new MessagesGateway(null, {
    findById: async id => id === call.id ? { ...call } : null,
    participant: async id => ({ id, name: id }),
    busyCandidates: async () => [{ ...call }],
    finish: async () => { ended++; return { ...call, status: 'ended' }; },
  }, { updatePresence: async () => {}, visiblePresence: async () => ({}) }, { presenceRecipients: async () => [] }, null, {
    settings: async () => ({}), rateFor: () => 10, summary: async () => ({ balance: 90 }),
    chargeMinute: () => { throw Error('Resume must never charge a minute'); },
    setEndReason: async () => {}, freeSecondsFor: () => 30,
  }, null);
  gateway.server = { to: room => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) };
  gateway.connectedUsers.set('caller', new Set(['caller-socket']));
  gateway.connectedUsers.set('receiver', new Set(['receiver-socket']));
  gateway.connectedUsers.set('outsider', new Set(['outsider-socket']));
  for (const [user, socket] of [['caller', 'caller-socket'], ['receiver', 'receiver-socket']]) {
    const result = await gateway.handleResumeVideoCall({ callId: call.id, mediaReady: true }, { id: socket });
    assert.equal(result.call.id, call.id);
    assert.equal(result.otherUser.id, user === 'caller' ? 'receiver' : 'caller');
    assert.equal(result.call.billedMinutes, 1);
  }
  assert(emitted.every(event => event.room === 'user:caller' && event.event === 'videoCallReconnect'));
  assert((await gateway.handleResumeVideoCall({ callId: call.id }, { id: 'outsider-socket' })).error);
  assert((await gateway.handleResumeVideoCall({ callId: call.id }, { id: 'anonymous' })).error);
  call.status = 'ended';
  assert((await gateway.handleResumeVideoCall({ callId: call.id }, { id: 'caller-socket' })).error);
  call.status = 'active'; call.isFreeTrial = true; call.startedAt = new Date(Date.now() - 31000);
  assert((await gateway.handleResumeVideoCall({ callId: call.id }, { id: 'caller-socket' })).error);
  assert.equal(ended, 1, 'Reload cannot renew an expired free allowance');
  call.isFreeTrial = false; call.startedAt = new Date();
  const originalTimeout = global.setTimeout;
  const timers = [];
  try {
    global.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return 0; };
    await gateway.handleDisconnect({ id: 'caller-socket' });
    assert.equal(timers[0].ms, 60000);
    gateway.connectedUsers.set('caller', new Set(['new-caller-socket']));
    timers[0].fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ended, 1, 'A refreshed caller must not be ended by an old disconnect timer');
    gateway.connectedUsers.delete('caller');
    timers[0].fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ended, 2, 'Truly offline callers must eventually end instead of billing indefinitely');
  } finally { global.setTimeout = originalTimeout; }
  console.log('PASS: participant-only resume, caller-led negotiation, unchanged billing, expired/ended calls and offline grace.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
