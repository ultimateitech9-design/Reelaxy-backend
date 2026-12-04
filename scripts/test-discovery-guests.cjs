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
const { DiscoveryDismissal } = require('../dist/discovery/discovery-dismissal.entity');
const ts = require('typescript');

async function run() {
  assert(['localhost', '127.0.0.1'].includes(ds.options.host));
  ds.setOptions({ entities: [...ds.options.entities, DiscoveryDismissal] });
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
    const guestViewer = await make('Discovery guest viewer', { gender: null });
    const nonBinary = await make('Discovery non-binary viewer', { gender: 'non-binary', isGuest: false, birthDate: new Date('1995-01-01') });
    const prefix = 'GuestRegression ' + randomUUID().slice(0, 8);
    const eligible = [await make(prefix + ' Male Guest'), await make(prefix + ' Legacy Guest', { gender: null }), await make(prefix + ' Adult Guest', { birthDate: new Date('1995-01-01') })];
    await make(prefix + ' Inactive', { status: 'deactivated' });
    await make(prefix + ' Female Guest', { gender: 'female' });
    const guestProfession = 'Guest Profession ' + randomUUID().slice(0, 8);
    const adultFemale = await make(prefix + ' Adult Female Guest', { gender: 'female', birthDate: new Date('1997-03-03'), profession: guestProfession, spokenLanguages: ['Hindi'] });
    const aliasFemale = await make(prefix + ' Adult Woman Guest', { gender: ' woman ', birthDate: new Date('1995-01-01') });
    const registeredFemale = await make(prefix + ' Registered Female', { isGuest: false, gender: 'female', birthDate: new Date('1995-01-01') });
    await make(prefix + ' Underage Female Guest', { gender: 'female', birthDate: new Date('2015-01-01') });
    await make(prefix + ' Inactive Female Guest', { gender: 'female', status: 'deactivated', birthDate: new Date('1995-01-01') });
    await make(prefix + ' Older Female Guest', { gender: 'female', birthDate: new Date('1900-01-01') });
    const blockedFemale = await make(prefix + ' Blocked Female Guest', { gender: 'female', birthDate: new Date('1995-01-01') });
    for (const viewer of [man, guestViewer, nonBinary]) await runner.manager.getRepository(MatchRelation).save({ senderId: viewer.id, receiverId: blockedFemale.id, status: 'BLOCKED' });
    await make(prefix + ' Underage', { birthDate: new Date('2015-01-01') });
    await make(prefix + ' Incomplete Member', { isGuest: false });
    const blocked = await make(prefix + ' Blocked');
    await runner.manager.getRepository(MatchRelation).save({ senderId: woman.id, receiverId: blocked.id, status: 'BLOCKED' });
    await runner.manager.getRepository(MatchRelation).save({ senderId: nonBinary.id, receiverId: blocked.id, status: 'BLOCKED' });
    const discovery = new DiscoveryService(repository, { searchUserIds: async () => null }, runner.manager.getRepository(DiscoveryDismissal));
    const nonBinaryProfile = await make('NonBinaryVisibility ' + randomUUID(), { gender: 'non-binary', isGuest: false, birthDate: new Date('1995-01-01') });
    for (const viewer of [woman, man, guestViewer]) {
      const result = await discovery.getSuggestions(viewer.id, { search: nonBinaryProfile.name, queue: true });
      assert.deepEqual(result.items.map(profile => profile.id), [nonBinaryProfile.id], 'Incoming Non-binary visibility updates must survive the merge');
    }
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
    await discovery.dismiss(woman.id, eligible[0].id);
    const dismissed = await discovery.getSuggestions(woman.id, { ...filters, limit: 24 });
    assert(!dismissed.items.some(profile => profile.id === eligible[0].id), 'Incoming Not interested action must hide the profile');
    await discovery.undismiss(woman.id, eligible[0].id);
    const restored = await discovery.getSuggestions(woman.id, { ...filters, limit: 24 });
    assert(restored.items.some(profile => profile.id === eligible[0].id), 'Undo must restore the profile');
    for (const [interestedIn, expected] of [
      ['male', eligible.map(profile => profile.id)],
      ['female', [adultFemale.id, aliasFemale.id, registeredFemale.id]],
      [undefined, [adultFemale.id, aliasFemale.id, registeredFemale.id]],
      ['everyone', [adultFemale.id, aliasFemale.id, registeredFemale.id]],
    ]) {
      for (const compact of [false, true]) {
        const result = await discovery.getSuggestions(nonBinary.id, { ...filters, interestedIn, limit: 24, compact, nameSearch: compact });
        assert.deepEqual(result.items.map(profile => profile.id).sort(), [...expected].sort(), 'Non-binary preference must apply to cards and search, preserving blocks and age limits');
      }
    }
    assert((await discovery.professionOptions(nonBinary.id, 'female')).professions.some(option => option.name === guestProfession));
    assert(!(await discovery.professionOptions(nonBinary.id, 'male')).professions.some(option => option.name === guestProfession));
    const forcedWomen = await discovery.getSuggestions(woman.id, { ...filters, interestedIn: 'female', limit: 24 });
    assert.deepEqual(forcedWomen.items.map(profile => profile.id).sort(), eligible.map(profile => profile.id).sort(), 'Female viewer defaults cannot be overridden with this filter');
    for (const viewer of [man, guestViewer]) {
      const expected = [adultFemale.id, aliasFemale.id, registeredFemale.id].sort();
      const result = await discovery.getSuggestions(viewer.id, { ...filters, limit: 24 });
      assert.deepEqual(result.items.map(profile => profile.id).sort(), expected, 'Men and guests see adult female guests alongside registered women');
      assert(result.items.every(profile => frontendFilter(profile, { ...filters, search: '', interests: [] })));
      const search = await discovery.getSuggestions(viewer.id, { ...filters, nameSearch: true, compact: true, limit: 24 });
      assert.deepEqual(search.items.map(profile => profile.id).sort(), expected);
      const verifiedOnly = await discovery.getSuggestions(viewer.id, { ...filters, verifiedOnly: true, limit: 24 });
      assert.equal(verifiedOnly.items.length, 0);
      const onlineOnly = await discovery.getSuggestions(viewer.id, { ...filters, presence: 'online', limit: 24 });
      assert.equal(onlineOnly.items.length, 0);
      const narrowAge = await discovery.getSuggestions(viewer.id, { ...filters, ageMin: 40, limit: 24 });
      assert.equal(narrowAge.items.length, 0);
      const profession = await discovery.getSuggestions(viewer.id, { ...filters, search: undefined, professions: [guestProfession], limit: 24 });
      assert.deepEqual(profession.items.map(profile => profile.id), [adultFemale.id]);
      assert((await discovery.professionOptions(viewer.id)).professions.some(option => option.name === guestProfession));
      assert((await discovery.languageOptions(viewer.id)).languages.some(option => option.name === 'Hindi'));
      assert.equal((await repository.findOneByOrFail({ id: adultFemale.id })).isGuest, true, 'Visibility must not convert a guest into a registered account');
      const forcedMen = await discovery.getSuggestions(viewer.id, { ...filters, interestedIn: 'male', limit: 24 });
      assert.deepEqual(forcedMen.items.map(profile => profile.id).sort(), expected, 'Male and guest viewer defaults cannot be overridden with this filter');
    }
    // Real query + cursor pagination: online first, then nearest distance,
    // without a guest penalty or a recency override.
    const rankingProfession = 'Ranking ' + randomUUID();
    await repository.update(woman.id, { locationLatitude: 28.6, locationLongitude: 77.2 });
    await repository.update(nonBinary.id, { locationLatitude: 28.6, locationLongitude: 77.2 });
    const rankingProfile = (name, extra = {}) => make(name, { profession: rankingProfession, locationLatitude: 28.61, locationLongitude: 77.2, ...extra });
    const onlineNear = await rankingProfile('Online nearby guest', { isOnline: true });
    const onlineFar = await rankingProfile('Online distant member', { isOnline: true, isGuest: false, birthDate: new Date('1995-01-01'), locationLatitude: 30 });
    const onlineUnknown = await rankingProfile('Online guest without GPS', { isOnline: true, locationLatitude: null, locationLongitude: null });
    const offlineNear = await rankingProfile('Offline nearby member', { isGuest: false, birthDate: new Date('1995-01-01') });
    const hiddenOnline = await rankingProfile('Hidden online status guest', { isOnline: true, showOnlineStatus: false, locationLatitude: 28.62 });
    const offlineFar = await rankingProfile('Offline distant guest', { locationLatitude: 29 });
    const offlineUnknown = await rankingProfile('Newest offline guest without GPS', { locationLatitude: null, locationLongitude: null, createdAt: new Date('2091-01-01T00:00:00Z') });
    const expectedRanking = [onlineNear, onlineFar, onlineUnknown, offlineNear, hiddenOnline, offlineFar, offlineUnknown].map(profile => profile.id);
    const applyDeclaration = parsed.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'applyFilters');
    const applyJs = ts.transpileModule(applyDeclaration.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
    const applyFrontend = new Function('matchesNonDistanceFilters', 'getProfileDistanceKm', applyJs + '\nreturn applyFilters;')(frontendFilter, profile => profile.distanceKm ?? null);
    for (const viewer of [woman, nonBinary]) {
      const ordered = [];
      let rankingCursor;
      do {
        const page = await discovery.getSuggestions(viewer.id, { queue: true, limit: 2, professions: [rankingProfession], interestedIn: 'male', cursor: rankingCursor });
        ordered.push(...page.items); rankingCursor = page.nextCursor;
      } while (rankingCursor);
      assert.deepEqual(ordered.map(profile => profile.id), expectedRanking, 'Online status must rank first, then distance within each group, consistently across cursor pages');
      assert.equal(ordered.find(profile => profile.id === hiddenOnline.id).isOnline, false, 'Private online status must not be disclosed by ordering');
      const frontendResult = applyFrontend(ordered, { ageMin: 18, ageMax: 90, maxDistance: 10000, interests: [], goals: [] });
      assert.deepEqual(frontendResult.map(profile => profile.id), expectedRanking, 'Frontend must preserve online-first and distance ordering');
      for (const presence of ['online', 'offline']) {
        const page = await discovery.getSuggestions(viewer.id, { queue: true, limit: 24, professions: [rankingProfession], interestedIn: 'male', presence });
        assert.deepEqual(page.items.map(profile => profile.id), expectedRanking.slice(presence === 'online' ? 0 : 3, presence === 'online' ? 3 : undefined));
      }
    }
    console.log('PASS: online first, then distance for guests and permanent profiles; missing GPS, private online status, cursor pagination, presence filters and frontend order verified.');
    console.log('PASS: female Discover and compact search return active guests; real page filter keeps unknown-age guest cards.');
    console.log('PASS: only Non-binary viewers can select Male/Female; cards, search, defaults, profession options and visibility restrictions verified.');
    console.log('PASS: male and guest viewers see adult female guest profiles in Discover and compact search, including profession/language options.');
    console.log('PASS: gender aliases, blocks, inactive/underage/unknown-age/over-90 exclusions, age/profession/online/verified filters, pagination; guest account status preserved.');
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
    await ds.destroy();
    console.log('Temporary discovery test data rolled back.');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
