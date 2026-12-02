// Real local MySQL services and gateway paths; no external push messages sent.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { In } = require('typeorm');
const ds = require('../dist/data-source').default;
const { User } = require('../dist/users/user.entity');
const { MatchRelation } = require('../dist/matches/match.entity');
const { VideoCall } = require('../dist/messages/video-call.entity');
const { CoinTransaction } = require('../dist/users/coin-transaction.entity');
const { PlatformSetting } = require('../dist/platform/platform-setting.entity');
const { DirectCallsService, DEFAULT_DIRECT_CALL_SETTINGS } = require('../dist/direct-calls/direct-calls.service');
const { VideoCallsService } = require('../dist/messages/video-calls.service');
const { MessagesGateway } = require('../dist/messages/messages.gateway');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(ds.options.host));
  await ds.initialize();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const [caller, receiver, stranger] = ids;
  const repo = entity => ds.getRepository(entity);
  const events = [], pushes = [];
  let gateway;
  try {
    for (const id of ids) await repo(User).save(repo(User).create({ id, name: 'Preference Test', email: id + '@call-pref.reelaxy.test', password: 'test-only', role: 'user', status: 'active', coinBalance: 10000, photos: [], allowDirectCalls: true }));
    const relation = await repo(MatchRelation).save({ senderId: caller, receiverId: receiver, status: 'MATCHED' });
    const direct = new DirectCallsService(ds, repo(PlatformSetting), repo(VideoCall), repo(User), repo(MatchRelation), null);
    direct.settings = async () => ({ ...DEFAULT_DIRECT_CALL_SETTINGS, maxCallsPerReceiverPerDay: 1000 });
    const video = new VideoCallsService(repo(VideoCall), repo(MatchRelation), { get: async () => ({ limits: { limitedCalls: false } }) }, repo(User));
    gateway = new MessagesGateway({ upsertCallLog: async call => ({ id: call.id }) }, video, null, null, null, direct, null);
    gateway.server = { to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) };
    gateway.pushCall = async (call, kind) => pushes.push({ id: call.id, kind });
    direct.callPreferenceEvents.on('changed', gateway.callPreferenceChanged);
    gateway.connectedUsers.set(caller, new Set(['caller-socket']));
    gateway.connectedUsers.set(receiver, new Set(['receiver-socket']));
    const start = type => gateway.handleStartDirectCall({ receiverId: receiver, callType: type }, { id: 'caller-socket' });
    const incomingEvents = () => events.filter(event => event.event === 'incomingVideoCall');

    for (const type of ['audio', 'video']) {
      await direct.setAllowDirectCalls(receiver, false);
      assert.equal((await direct.summary(receiver)).allowDirectCalls, false);
      const before = incomingEvents().length, pushCount = pushes.length;
      for (const from of [caller, stranger]) await assert.rejects(() => direct.planCall(from, receiver, type), /turned off/);
      assert((await start(type)).error);
      assert((await gateway.handleStartVideoCall({ conversationId: relation.id, receiverId: receiver, callType: type }, { id: 'caller-socket' })).error);
      await assert.rejects(() => video.start(relation.id, caller, receiver, type), /turned off/);
      assert.equal(incomingEvents().length, before);
      assert.equal(pushes.length, pushCount);
      assert.equal(await video.findIncoming(receiver), null);

      await direct.setAllowDirectCalls(receiver, true);
      const started = await start(type);
      assert(!started.error, started.error);
      const call = started.data.call;
      assert.equal(incomingEvents().length, before + 1);
      assert.equal(pushes.length, pushCount + 1);
      assert.equal((await video.findIncoming(receiver)).id, call.id);
      await direct.setAllowDirectCalls(receiver, false);
      assert.equal((await video.findById(call.id)).status, 'rejected', 'Turning off must dismiss pending rings');
      assert(events.some(event => event.event === 'videoCallEnded' && event.payload.call.id === call.id));
      assert.equal(pushes.length, pushCount + 1, 'No missed-call push after calls were disabled');
      await assert.rejects(() => video.accept(call.id, receiver));

      await direct.setAllowDirectCalls(receiver, true);
      const next = await start(type);
      const accepted = await gateway.handleAcceptVideoCall({ callId: next.data.call.id, callerId: caller }, { id: 'receiver-socket', to: () => ({ emit: () => {} }) });
      assert(!accepted.error, accepted.error);
      assert.equal((await video.findById(next.data.call.id)).status, 'active');
      await direct.setAllowDirectCalls(receiver, false);
      assert.equal((await video.findById(next.data.call.id)).status, 'active', 'Preference affects new calls, not an ongoing conversation');
      await gateway.handleEndVideoCall({ callId: next.data.call.id, otherUserId: receiver }, { id: 'caller-socket' });
      console.log(`PASS: ${type}, Off blocks matched and unmatched callers and legacy calls; On rings; Off cancels pending rings and preserves an active call.`);
    }

    await direct.setAllowDirectCalls(receiver, true);
    gateway.connectedUsers.delete(receiver);
    const offline = await start('audio');
    assert(!offline.error);
    await direct.setAllowDirectCalls(receiver, false);
    await direct.setAllowDirectCalls(receiver, true);
    gateway.connectedUsers.set(receiver, new Set(['receiver-socket']));
    const count = incomingEvents().length;
    await gateway.ringPendingCalls(receiver);
    assert.equal(incomingEvents().length, count, 'Re-enabling must not ring cancelled offline calls');
    await assert.rejects(() => direct.setAllowDirectCalls(receiver, 'false'));
    assert.equal((await direct.summary(receiver)).allowDirectCalls, true);
    console.log('PASS: preference persists, pending offline calls are not replayed and invalid values are rejected.');
  } finally {
    if (gateway) {
      for (const id of [...gateway.callTimers.keys()]) gateway.clearCallTimers(id);
      for (const id of [...gateway.ringTimers.keys()]) gateway.clearRingTimer(id);
    }
    await repo(CoinTransaction).delete([{ senderId: In(ids) }, { receiverId: In(ids) }]);
    await repo(VideoCall).delete([{ callerId: In(ids) }, { receiverId: In(ids) }]);
    await repo(MatchRelation).delete([{ senderId: In(ids) }, { receiverId: In(ids) }]);
    await repo(User).delete({ id: In(ids) });
    await ds.destroy();
    console.log('Temporary call preference test data removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
