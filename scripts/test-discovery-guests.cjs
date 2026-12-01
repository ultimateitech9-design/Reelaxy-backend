// Real API-query output is also checked against the actual Discover page filter.
// All accounts and block records are rolled back.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const ds = require('../dist/data-source').default;
const { User } = require('../dist/users/user.entity');
const { MatchRelation } = require('../dist/matches/match.entity');
const { DiscoveryService } = require('../dist/discovery/discovery.service');
const ts = require('typescript');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(ds.options.host));
  await ds.initialize();
  const runner = ds.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const repository = runner.manager.getRepository(User);
    const make = (name, extra = {}) => repository.save(repository.create({ name, email: randomUUID() + '@discovery.reelaxy.test', password: 'test-only',
      role: 'user', status: 'active', gender: 'male', birthDate: null, photos: [], isGuest: true, ...extra }));
    const woman = await make('Discovery viewer', { isGuest: false, gender: 'female', birthDate: new Date('1995-01-01') });
    const man = await make('Discovery viewer male', { isGuest: false, birthDate: new Date('1995-01-01') });
    const prefix = 'GuestRegression ' + randomUUID().slice(0, 8);
    const eligible = [await make(prefix + ' Male Guest'), await make(prefix + ' Legacy Guest', { gender: null }), await make(prefix + ' Adult Guest', { birthDate: new Date('1995-01-01') })];
    await make(prefix + ' Inactive', { status: 'deactivated' });
    await make(prefix + ' Female Guest', { gender: 'female' });
    await make(prefix + ' Underage', { birthDate: new Date('2015-01-01') });
    await make(prefix + ' Incomplete Member', { isGuest: false });
    const blocked = await make(prefix + ' Blocked');
    await runner.manager.getRepository(MatchRelation).save({ senderId: woman.id, receiverId: blocked.id, status: 'BLOCKED' });
    const discovery = new DiscoveryService(repository, { searchUserIds: async () => null });
    const filters = { search: prefix, ageMin: 18, ageMax: 90, queue: true, limit: 2 };
    const found = [];
    let cursor;
    do {
      const page = await discovery.getSuggestions(woman.id, { ...filters, cursor });
      found.push(...page.items); cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(found.map(profile => profile.id).sort(), eligible.map(profile => profile.id).sort());
    assert(found.every(profile => profile.isGuest === true));
    assert.equal(found.filter(profile => profile.age == null).length, 2);
    const source = fs.readFileSync(path.join(__dirname, '../../frontend/src/app/user/discover/page.tsx'), 'utf8');
    const parsed = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const declaration = parsed.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'matchesNonDistanceFilters');
    assert(declaration);
    const js = ts.transpileModule(declaration.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
    const frontendFilter = new Function(js + '\nreturn matchesNonDistanceFilters;')();
    assert(found.every(profile => frontendFilter(profile, { ...filters, interests: [], search: '' })), 'Actual Discover page must retain returned guests without ages');
    assert.equal(frontendFilter({ age: null, isGuest: false }, { ...filters, search: '', interests: [] }), false);
    const compact = await discovery.getSuggestions(woman.id, { ...filters, nameSearch: true, compact: true, limit: 24 });
    assert.equal(compact.items.length, 3);
    assert(compact.items.every(profile => profile.isGuest === true));
    const verified = await discovery.getSuggestions(woman.id, { ...filters, verifiedOnly: true });
    assert.equal(verified.items.length, 0, 'Guest visibility must not bypass Verified only');
    const maleResult = await discovery.getSuggestions(man.id, filters);
    assert.equal(maleResult.items.length, 0, 'Guests are only shown to female viewers');
    console.log('PASS: female Discover and compact search return active guests; real page filter keeps unknown-age guest cards.');
    console.log('PASS: blocked, inactive, underage, female-guest and incomplete member exclusions, cursor pagination and verified-only settings.');
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
    await ds.destroy();
    console.log('Temporary discovery test data rolled back.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
