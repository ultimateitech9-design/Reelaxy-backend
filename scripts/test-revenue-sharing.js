// Integration checks against local MySQL. Every fixture and setting is rolled back.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const ds = require('../dist/data-source').default;
const { DirectCallsService } = require('../dist/direct-calls/direct-calls.service');
const { UsersService } = require('../dist/users/users.service');
const { CoordinatorsService } = require('../dist/coordinators/coordinators.service');
const { User } = require('../dist/users/user.entity');
const { Coordinator } = require('../dist/coordinators/coordinator.entity');
const { CoinTransaction } = require('../dist/users/coin-transaction.entity');
const { VideoCall } = require('../dist/messages/video-call.entity');
const { PlatformSetting } = require('../dist/platform/platform-setting.entity');

async function run() {
  assert(['127.0.0.1', 'localhost'].includes(process.env.DB_HOST));
  assert.equal(process.env.DB_NAME, 'reelaxy');
  assert.notEqual(process.env.NODE_ENV, 'production');
  await ds.initialize();
  const runner = ds.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const manager = runner.manager;
    const repo = entity => manager.getRepository(entity);
    const db = { getRepository: repo, transaction: callback => manager.transaction(callback) };
    const direct = new DirectCallsService(db, repo(PlatformSetting), repo(VideoCall), repo(User), null, null);
    const users = new UsersService(repo(User), null, null, repo(CoinTransaction), db, null, null, direct);
    const agent = await repo(Coordinator).save(repo(Coordinator).create({ name: 'Revenue test agent', email: `${randomUUID()}@revenue.test`, password: 'test-only', status: 'active' }));
    const createUser = (name, agentId = null) => repo(User).save(repo(User).create({ name, email: `${randomUUID()}@revenue.test`, password: 'test-only', coinBalance: 10000, earnedCoinBalance: 0, createdByCoordinatorId: agentId, status: 'active' }));
    const sender = await createUser('Revenue test sender');
    const linked = await createUser('Revenue test linked', agent.id);
    const independent = await createUser('Revenue test independent');

    await repo(PlatformSetting).save({ key: 'direct_calls', value: { receiverPercent: 45, coordinatorPercent: 15, giftReceiverPercent: 65 } });
    assert.equal((await direct.settings()).receiverWithoutCoordinatorPercent, 60);
    const legacy = await direct.revenueShare(manager, independent, 100, 'chatGift', await direct.settings());
    assert.equal(legacy.userCoins, 80, 'Existing chat split stays unchanged until settings are saved');

    const settings = await direct.updateSettings({ receiverPercent: 40, coordinatorPercent: 20, receiverWithoutCoordinatorPercent: 75,
      giftReceiverPercent: 55, giftCoordinatorPercent: 15, giftReceiverWithoutCoordinatorPercent: 85, giftAmounts: [101] });
    assert.equal(settings.receiverWithoutCoordinatorPercent, 75);
    for (const invalid of [{ receiverPercent: 90, coordinatorPercent: 20 }, { giftReceiverPercent: 90, giftCoordinatorPercent: 20 },
      { receiverWithoutCoordinatorPercent: 101 }, { giftReceiverWithoutCoordinatorPercent: -1 }, { giftCoordinatorPercent: 2.5 }]) {
      await assert.rejects(() => direct.updateSettings(invalid));
    }
    assert.equal((await direct.settings()).giftReceiverPercent, 55, 'Invalid settings are not persisted');

    let expectedAgent = 0;
    for (const receiver of [linked, independent]) {
      for (const activity of ['chatGift', 'callGift', 'audio', 'video']) {
        const call = activity === 'chatGift' ? null : await repo(VideoCall).save(repo(VideoCall).create({ callerId: sender.id, receiverId: receiver.id,
          conversationId: null, mode: 'direct', status: 'active', isFreeTrial: false, callType: activity === 'audio' ? 'audio' : 'video', ratePerMinute: 101 }));
        const beforeSender = await repo(User).findOneByOrFail({ id: sender.id });
        const beforeReceiver = await repo(User).findOneByOrFail({ id: receiver.id });
        if (activity === 'chatGift') await users.sendGift(sender.id, receiver.id, 101, 'Integration test');
        else if (activity === 'callGift') await direct.sendCallGift(sender.id, call.id, 101);
        else assert.equal((await direct.chargeMinute(call.id)).charged, true);
        const gift = activity.endsWith('Gift');
        const withAgent = receiver.id === linked.id;
        const userCoins = Math.floor(101 * (gift ? (withAgent ? 55 : 85) : (withAgent ? 40 : 75)) / 100);
        const agentCoins = withAgent ? Math.floor(101 * (gift ? 15 : 20) / 100) : 0;
        const afterSender = await repo(User).findOneByOrFail({ id: sender.id });
        const afterReceiver = await repo(User).findOneByOrFail({ id: receiver.id });
        assert.equal(beforeSender.coinBalance - afterSender.coinBalance, 101);
        assert.equal(afterReceiver.earnedCoinBalance - beforeReceiver.earnedCoinBalance, userCoins);
        const tx = await repo(CoinTransaction).findOneOrFail({ where: { senderId: sender.id, receiverId: receiver.id, callId: call?.id ?? require('typeorm').IsNull() } });
        assert.equal(tx.userCoins, userCoins);
        assert.equal(tx.coordinatorCoins, agentCoins);
        assert.equal(tx.coordinatorId, withAgent ? agent.id : null);
        assert.equal(tx.userCoins + tx.coordinatorCoins + tx.platformCoins, 101, 'Coin conservation including rounding');
        expectedAgent += agentCoins;
        assert.equal((await repo(Coordinator).findOneByOrFail({ id: agent.id })).earnedCoinBalance, expectedAgent);
        console.log(`PASS: ${activity}, ${withAgent ? 'with' : 'without'} agent: receiver ${userCoins}, agent ${agentCoins}, platform ${tx.platformCoins}`);
      }
    }
    const reports = new CoordinatorsService(repo(Coordinator), repo(User), db, null, null, null);
    const earnings = await reports.earnings(agent.id);
    assert.equal(earnings.allTime, expectedAgent, 'Gift and call agent earnings are included in reports');
    assert.equal(earnings.paidMinutes, 2, 'Gift transactions do not count as call minutes');
    await repo(Coordinator).update(agent.id, { status: 'banned' });
    const inactive = await direct.revenueShare(manager, linked, 100, 'gift', await direct.settings());
    assert.equal(inactive.userCoins, 85);
    assert.equal(inactive.coordinatorCoins, 0);
    assert.equal(inactive.coordinatorId, null);

    await repo(User).update(sender.id, { coinBalance: 1, earnedCoinBalance: 0 });
    const count = await repo(CoinTransaction).countBy({ senderId: sender.id });
    await assert.rejects(() => users.sendGift(sender.id, independent.id, 101));
    assert.equal(await repo(CoinTransaction).countBy({ senderId: sender.id }), count);
    assert.equal((await repo(User).findOneByOrFail({ id: sender.id })).coinBalance, 1);
    console.log('PASS: validation, saved settings, legacy defaults, inactive agents, insufficient balance and earnings reports.');
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
    await ds.destroy();
    console.log('All test accounts, transactions and settings rolled back.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
