// Real local MySQL checks, including competing cancellation/admin transactions.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { In } = require('typeorm');
const ds = require('../dist/data-source').default;
const { PayoutsService, MIN_WITHDRAWAL_COINS } = require('../dist/payouts/payouts.service');
const { UsersService } = require('../dist/users/users.service');
const { User } = require('../dist/users/user.entity');
const { Coordinator } = require('../dist/coordinators/coordinator.entity');
const { CoinTransaction } = require('../dist/users/coin-transaction.entity');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(process.env.DB_HOST));
  assert.equal(process.env.DB_NAME, 'reelaxy');
  assert.notEqual(process.env.NODE_ENV, 'production');
  await ds.initialize();
  const users = [], agents = [], transactions = [];
  const coins = Math.max(1000, MIN_WITHDRAWAL_COINS);
  const payouts = new PayoutsService(ds, null);
  payouts.notifyWithdrawalStatus = async () => {};
  const admin = new UsersService(ds.getRepository(User), null, null, ds.getRepository(CoinTransaction), ds, payouts, null, null);
  const balance = async owner => (await ds.getRepository(owner instanceof Coordinator ? Coordinator : User).findOneByOrFail({ id: owner.id })).earnedCoinBalance;
  const createOwner = async (agent = false, earnings = 0) => {
    const repository = ds.getRepository(agent ? Coordinator : User);
    const id = randomUUID();
    (agent ? agents : users).push(id);
    return repository.save(repository.create({ id, name: 'Cancellation test', email: `${id}@cancel.reelaxy.test`, password: 'test-only', status: 'active', earnedCoinBalance: earnings, ...(agent ? {} : { gender: 'female', role: 'user' }) }));
  };
  const pending = async (owner, status = 'pending', type = 'withdrawal') => {
    const id = randomUUID(); transactions.push(id);
    return ds.getRepository(CoinTransaction).save({ id, type, status, userId: owner instanceof Coordinator ? null : owner.id,
      coordinatorId: owner instanceof Coordinator ? owner.id : null, grossCoins: coins, userCoins: coins, platformCoins: 0, amountPaise: coins * 100 });
  };
  try {
    const member = await createOwner(false, coins * 3);
    const request = await payouts.requestWithdrawal('user', member.id, { coins, payout: { method: 'bank', accountHolder: 'Test Account', accountNumber: '12345678901', bankName: 'Test Bank', ifsc: 'SBIN0001234' } });
    transactions.push(request.id);
    assert.equal(await balance(member), coins * 2);
    await payouts.cancelWithdrawal('user', member.id, request.id);
    assert.equal(await balance(member), coins * 3);
    await Promise.all([payouts.cancelWithdrawal('user', member.id, request.id), payouts.cancelWithdrawal('user', member.id, request.id)]);
    assert.equal(await balance(member), coins * 3, 'Retries must not refund twice');
    assert.equal((await payouts.withdrawals('user', member.id)).items.find(tx => tx.id === request.id).status, 'cancelled');
    assert.equal((await payouts.walletHistory(member.id)).find(tx => tx.id === request.id).coins, 0);
    assert.equal((await admin.getCoinTransactions()).find(tx => tx.id === request.id).status, 'cancelled');
    await assert.rejects(() => admin.updateWithdrawalStatus(request.id, 'completed'));

    const stranger = await createOwner();
    const other = await pending(stranger);
    await assert.rejects(() => payouts.cancelWithdrawal('user', member.id, other.id));
    await assert.rejects(() => payouts.cancelWithdrawal('coordinator', stranger.id, other.id));
    assert.equal(await balance(stranger), 0);
    for (const status of ['completed', 'rejected']) {
      const tx = await pending(stranger, status);
      await assert.rejects(() => payouts.cancelWithdrawal('user', stranger.id, tx.id));
    }
    const gift = await pending(stranger, 'pending', 'gift');
    await assert.rejects(() => payouts.cancelWithdrawal('user', stranger.id, gift.id));
    const agent = await createOwner(true);
    const agentTx = await pending(agent);
    await payouts.cancelWithdrawal('coordinator', agent.id, agentTx.id);
    assert.equal(await balance(agent), coins);
    assert.equal((await payouts.withdrawals('coordinator', agent.id)).items[0].status, 'cancelled');

    for (const status of ['completed', 'rejected']) {
      const owner = await createOwner();
      const tx = await pending(owner);
      const results = await Promise.allSettled([payouts.cancelWithdrawal('user', owner.id, tx.id), admin.updateWithdrawalStatus(tx.id, status)]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      const final = await ds.getRepository(CoinTransaction).findOneByOrFail({ id: tx.id });
      assert(['cancelled', status].includes(final.status));
      assert.equal(await balance(owner), final.status === 'completed' ? 0 : coins);
      console.log(`PASS: cancellation racing admin ${status}, final ${final.status}, one balance update`);
    }
    const rollbackOwner = await createOwner();
    const rollbackTx = await pending(rollbackOwner);
    const failing = new PayoutsService({ transaction: callback => ds.transaction(manager => callback({ getRepository(entity) {
      const repository = manager.getRepository(entity);
      return entity === CoinTransaction ? new Proxy(repository, { get(target, key) { if (key === 'save') return async () => { throw Error('Simulated ledger failure'); }; const value = target[key]; return typeof value === 'function' ? value.bind(target) : value; } }) : repository;
    } })) }, null);
    await assert.rejects(() => failing.cancelWithdrawal('user', rollbackOwner.id, rollbackTx.id));
    assert.equal(await balance(rollbackOwner), 0, 'A failed ledger write must roll back the refund');
    assert.equal((await ds.getRepository(CoinTransaction).findOneByOrFail({ id: rollbackTx.id })).status, 'pending');
    console.log('PASS: own request, refund, retries, ownership, processed requests, agent support, history/admin status and rollback.');
  } finally {
    if (transactions.length) await ds.getRepository(CoinTransaction).delete({ id: In(transactions) });
    if (users.length) await ds.getRepository(User).delete({ id: In(users) });
    if (agents.length) await ds.getRepository(Coordinator).delete({ id: In(agents) });
    await ds.destroy();
    console.log('Temporary cancellation test data removed.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
