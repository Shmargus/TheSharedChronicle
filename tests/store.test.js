const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { JsonStore } = require('../src/store');
const { createApp } = require('../src/app');
const { summarizeCharacter } = require('../src/dndbeyond');
const seedPath = path.resolve(__dirname, '..', 'seed', 'campaign-data.json');

async function temporaryStorage(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-chronicle-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, dataDir: path.join(root, 'data'), uploadDir: path.join(root, 'uploads') };
}

function characterPayload(id = 123456789, name = 'Imported Hero') {
  return {
    success: true,
    data: {
      id, name, readonlyUrl: `https://www.dndbeyond.com/characters/${id}`, dateModified: '2026-07-14T12:00:00.000Z',
      decorations: { avatarUrl: 'https://www.dndbeyond.com/avatars/hero.png', themeColor: { themeColor: '#7658b5' } },
      race: { fullName: 'Human', weightSpeeds: { normal: { walk: 30, fly: 0, swim: 0, climb: 0, burrow: 0 } }, racialTraits: [] },
      classes: [{ level: 5, definition: { name: 'Wizard', hitDice: 6 }, subclassDefinition: { name: 'Evoker' } }],
      stats: [8, 14, 13, 17, 12, 10].map((value, index) => ({ id: index + 1, value })),
      bonusStats: [], overrideStats: [], modifiers: { race: [{ type: 'language', friendlySubtypeName: 'Common' }], class: [], background: [], item: [], feat: [], condition: [] },
      background: { definition: { name: 'Sage' } }, alignmentId: 2, baseHitPoints: 28, bonusHitPoints: 0,
      inventory: [], spells: {}, classSpells: [], feats: [], features: [], actions: {}, conditions: [], traits: {}, notes: {}
    }
  };
}

function monsterPage() {
  return `<!doctype html><html><head><meta property="og:image" content="https://www.dndbeyond.com/avatars/goblin-minion.png"></head><body>
    <h1>Goblin Minion</h1><p>Small Fey (Goblinoid), Chaotic Neutral</p><p>AC 12 Initiative +2 (12)</p><p>HP 7 (2d6)</p><p>Speed 30 ft.</p>
    <p>STR 8 -1 -1</p><p>DEX 15 +2 +2</p><p>CON 10 +0 +0</p><p>INT 10 +0 +0</p><p>WIS 8 -1 -1</p><p>CHA 8 -1 -1</p>
    <p>Skills Stealth +6</p><p>Senses Darkvision 60 ft.; Passive Perception 9</p><p>Languages Common, Goblin</p><p>CR 1/8 (XP 25; PB +2)</p>
    <p>Actions</p><p>Dagger. Melee or Ranged Attack Roll: +4. Hit: 4 Piercing damage.</p>
    <p>Bonus Actions</p><p>Nimble Escape. The goblin takes the Disengage or Hide action.</p><p>Habitat: Forest</p><h2>Comments</h2>
  </body></html>`;
}

function cookieFromResponse(response, name) {
  return response.headers.get('set-cookie')?.match(new RegExp(`${name}=[^;,]*`))?.[0] || '';
}

async function readSseEvent(reader, expectedName) {
  const decoder = new TextDecoder();
  let buffer = '';
  const timeout = setTimeout(() => reader.cancel('Timed out waiting for live update.'), 3000);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`Live stream ended before ${expectedName}.`);
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      const boundary = buffer.indexOf('\n\n');
      if (boundary < 0) continue;
      const block = buffer.slice(0, boundary);
      const event = block.match(/^event: (.+)$/m)?.[1] || 'message';
      if (event !== expectedName) { buffer = buffer.slice(boundary + 2); continue; }
      const data = block.match(/^data: (.+)$/m)?.[1];
      return data ? JSON.parse(data) : null;
    }
  } finally { clearTimeout(timeout); }
}

test('JsonStore starts empty, backs up changes and migrates legacy single-campaign data', async (t) => {
  const dirs = await temporaryStorage(t);
  const store = await new JsonStore({ ...dirs, seedPath, backupLimit: 5 }).init();
  assert.deepEqual(store.read(), { version: 3, campaigns: [] });
  const updates = [];
  store.on('update', (event) => updates.push(event));
  await store.update((draft) => draft.campaigns.push({ id: 'one', slug: 'one', name: 'One', subtitle: '', description: '', createdAt: new Date().toISOString(), party: [], stories: [], npcs: [] }));
  assert.deepEqual(updates, [{ changedCampaignIds: ['one'] }]);
  assert.equal((await fs.readFile(store.campaignFilePath('one'), 'utf8')).includes('"name": "One"'), true);
  await store.update((draft) => { draft.campaigns[0].description = 'Changed safely.'; });
  assert.equal((await fs.readdir(store.campaignBackupDir('one'))).length, 1);
  const restarted = await new JsonStore({ ...dirs, seedPath, backupLimit: 5 }).init();
  assert.equal(restarted.read().campaigns[0].name, 'One', 'startup must preserve runtime campaigns instead of copying the seed again');

  const legacyDirs = await temporaryStorage(t);
  await fs.mkdir(legacyDirs.dataDir, { recursive: true });
  await fs.writeFile(path.join(legacyDirs.dataDir, 'campaign-data.json'), JSON.stringify({
    campaign: { name: 'Legacy Chronicle', subtitle: 'Old format', description: '' }, party: [{ id: 'hero', name: 'Hero', avatar: '/uploads/hero.png' }],
    notes: [{ id: 'story-1', type: 'story', title: 'Old story', summary: 'Remembered.', author: 'DM', createdAt: '2026-01-01T00:00:00.000Z' }, { id: 'npc-1', type: 'npc', title: 'Old NPC', summary: 'Known face.', author: 'DM', createdAt: '2026-01-01T00:00:00.000Z' }]
  }));
  await fs.mkdir(legacyDirs.uploadDir, { recursive: true });
  await fs.writeFile(path.join(legacyDirs.uploadDir, 'hero.png'), 'legacy-image');
  const migrated = await new JsonStore({ ...legacyDirs, seedPath, backupLimit: 5 }).init();
  assert.equal(migrated.read().campaigns[0].name, 'Legacy Chronicle');
  assert.equal(migrated.read().campaigns[0].stories.length, 1);
  assert.equal(migrated.read().campaigns[0].npcs.length, 1);
  assert.equal((await fs.readdir(migrated.migrationBackupDir)).length, 1);
  const migratedCampaign = migrated.read().campaigns[0];
  assert.match(migratedCampaign.party[0].avatar, /^\/campaign-uploads\/.+\/hero\.png$/);
  assert.equal(await fs.readFile(path.join(migrated.campaignUploadsDir(migratedCampaign.id), 'hero.png'), 'utf8'), 'legacy-image');
});

test('rolling backups respect retention and scheduled cadence', async (t) => {
  const dirs = await temporaryStorage(t);
  const store = await new JsonStore({ ...dirs, seedPath, backupLimit: 5, backupCadenceHours: 24 }).init();
  await store.update((draft) => draft.campaigns.push({ id: 'rolling', slug: 'rolling', name: 'Rolling', subtitle: '', description: '', createdAt: new Date().toISOString(), party: [], stories: [], npcs: [] }));
  await store.updateBackupSettings({ limit: 2, cadenceHours: 1 });
  await store.createBackup('manual'); await store.createBackup('manual'); await store.createBackup('manual');
  assert.equal((await store.listBackups()).length, 2);
  assert.deepEqual(await store.runScheduledBackupIfDue(new Date('2030-01-01T00:00:00.000Z')).then((items) => items.map((item) => item.campaignId)), ['rolling']);
  assert.equal((await store.listBackups()).length, 2);
  assert.equal(store.backupSettings().lastScheduledAt !== null, true);
  assert.deepEqual(await store.runScheduledBackupIfDue(new Date(store.backupSettings().lastScheduledAt)), []);
});

test('D&D Beyond maximum HP includes Constitution modifier for every character level', () => {
  const payload = characterPayload(); payload.data.classes[0].level = 12; payload.data.baseHitPoints = 96; payload.data.stats[2].value = 16; payload.data.removedHitPoints = 5;
  const character = summarizeCharacter(payload.data, 'https://www.dndbeyond.com/characters/123456789');
  assert.equal(character.hitPoints, 132); assert.equal(character.currentHitPoints, 127);
});

test('D&D Beyond core sheet honours selected ASIs, proficiencies, expertise and derived stats', () => {
  const payload = characterPayload(); const data = payload.data;
  data.classes[0].level = 12; data.classes[0].definition.name = 'Warlock'; data.classes[0].definition.hitDice = 8;
  data.stats = [8, 15, 14, 8, 10, 15].map((value, index) => ({ id: index + 1, value })); data.baseHitPoints = 96;
  data.choices = { class: [{ label: 'Choose an Ability Score', optionValue: 3521, componentId: 325 }, { label: 'Choose an Ability Score', optionValue: 3525, componentId: 325 }, { label: 'Choose a Warlock Skill', optionValue: 4084, componentId: 469 }, { label: 'Choose a Warlock Skill', optionValue: 4086, componentId: 469 }], feat: [{ label: 'Choose an Ability Score', optionValue: 3525, componentId: 900 }, { label: 'Choose an Ability Score', optionValue: 3525, componentId: 900 }, { label: 'Choose an Ability Score', optionValue: 3525, componentId: 901 }, { label: 'Choose a Skill Expertise', optionValue: 6104, componentId: 901 }] };
  data.modifiers = { race: [{ type: 'bonus', subType: 'constitution-score', fixedValue: 2, isGranted: true }, { type: 'bonus', subType: 'charisma-score', fixedValue: 1, isGranted: true }, { type: 'proficiency', subType: 'acrobatics', friendlySubtypeName: 'Acrobatics', isGranted: true }], class: [{ type: 'proficiency', subType: 'wisdom-saving-throws', isGranted: true }, { type: 'proficiency', subType: 'charisma-saving-throws', isGranted: true }, { type: 'proficiency', subType: 'deception', componentId: 469, isGranted: false }, { type: 'proficiency', subType: 'intimidation', componentId: 469, isGranted: false }], background: [], item: [], feat: [{ type: 'expertise', subType: 'persuasion', componentId: 901, isGranted: false }], condition: [] };
  data.inventory = [{ equipped: false, definition: { name: 'Scale Mail', type: 'Medium Armor', armorClass: 14 } }];
  const character = summarizeCharacter(data, 'https://www.dndbeyond.com/characters/123456789');
  assert.deepEqual(character.abilityScores, { STR: 8, DEX: 16, CON: 16, INT: 8, WIS: 10, CHA: 20 });
  assert.equal(character.hitPoints, 132); assert.equal(character.armorClass, 14); assert.deepEqual(character.initiative, { value: 3, display: '+3', advantage: false });
  assert.deepEqual(character.savingThrows.WIS, { value: 4, proficient: true }); assert.deepEqual(character.savingThrows.CHA, { value: 9, proficient: true });
  assert.deepEqual(character.skills.find((skill) => skill.name === 'Acrobatics'), { name: 'Acrobatics', ability: 'DEX', value: 7, proficiency: 'proficient' });
  assert.deepEqual(character.skills.find((skill) => skill.name === 'Persuasion'), { name: 'Persuasion', ability: 'CHA', value: 13, proficiency: 'expertise' });
  assert.deepEqual(character.passiveSenses, { Perception: 10, Investigation: 9, Insight: 10 });
});

test('campaign event stream immediately announces persisted changes to other sessions', async (t) => {
  const dirs = await temporaryStorage(t);
  const { app } = await createApp({ ...dirs, adminPassword: 'test-password', authSecret: 'test-secret' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-password' }) });
  const cookie = cookieFromResponse(login, 'campaign_admin');
  const headers = { 'Content-Type': 'application/json', Cookie: cookie };
  const created = await (await fetch(`${base}/api/admin/campaigns`, { method: 'POST', headers, body: JSON.stringify({ name: 'Live Campaign' }) })).json();
  assert.equal((await fetch(`${base}/api/campaigns/${created.id}/events`)).status, 401);

  const streamResponse = await fetch(`${base}/api/campaigns/${created.id}/events`, { headers: { Cookie: cookie } });
  assert.match(streamResponse.headers.get('content-type'), /^text\/event-stream/);
  const reader = streamResponse.body.getReader();
  const ready = await readSseEvent(reader, 'ready');
  assert.equal(ready.campaignId, created.id); assert.equal(Number.isInteger(ready.revision), true);

  const entryResponse = await fetch(`${base}/api/campaigns/${created.id}/stories`, { method: 'POST', headers, body: JSON.stringify({ title: 'Seen everywhere', summary: 'A live test.' }) });
  assert.equal(entryResponse.status, 201);
  const entry = await entryResponse.json();
  const update = await readSseEvent(reader, 'campaign-update');
  assert.equal(update.campaignId, created.id);
  assert.equal(Number.isInteger(update.revision), true);
  const deleteResponse = await fetch(`${base}/api/campaigns/${created.id}/stories/${entry.id}`, { method: 'DELETE', headers });
  assert.equal(deleteResponse.status, 200);
  const deleteUpdate = await readSseEvent(reader, 'campaign-update');
  assert.equal(deleteUpdate.campaignId, created.id); assert.equal(deleteUpdate.revision, update.revision + 1);
  const revision = await (await fetch(`${base}/api/campaigns/${created.id}/revision`, { headers: { Cookie: cookie } })).json();
  assert.deepEqual(revision, { campaignId: created.id, revision: ready.revision + 2 });
  await reader.cancel();
});

test('campaign Secret Words are hashed and required before character selection', async (t) => {
  const dirs = await temporaryStorage(t);
  const { app, store } = await createApp({ ...dirs, adminPassword: 'test-password', authSecret: 'test-secret' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-password' }) });
  const adminCookie = cookieFromResponse(login, 'campaign_admin');
  const adminHeaders = { 'Content-Type': 'application/json', Cookie: adminCookie };
  const campaign = await (await fetch(`${base}/api/admin/campaigns`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'Whispering Vale', secretWords: 'moon over water' }) })).json();
  const player = await (await fetch(`${base}/api/admin/campaigns/${campaign.id}/party`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'Elara', kind: 'player-character', present: true }) })).json();

  assert.equal((await fetch(`${base}/api/admin/backups`)).status, 401);
  const settingsResponse = await fetch(`${base}/api/admin/backups/settings`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ limit: 3, cadenceHours: 6 }) });
  assert.deepEqual(await settingsResponse.json(), { limit: 3, cadenceHours: 6, lastScheduledAt: null });
  const manualBackup = await (await fetch(`${base}/api/admin/backups`, { method: 'POST', headers: adminHeaders, body: '{}' })).json();
  assert.equal(manualBackup.created.length, 1);
  const backupLibrary = await (await fetch(`${base}/api/admin/backups`, { headers: adminHeaders })).json();
  assert.equal(backupLibrary.backups[0].campaignName, 'Whispering Vale');
  const backupDownload = await fetch(`${base}/api/admin/backups/${campaign.id}/${backupLibrary.backups[0].filename}`, { headers: { Cookie: adminCookie } });
  assert.equal(backupDownload.status, 200); assert.match(await backupDownload.text(), /"name": "Whispering Vale"/);

  const renameResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ name: 'Whispering Vale Changed' }) });
  assert.equal(renameResponse.status, 200);
  assert.equal((await renameResponse.json()).name, 'Whispering Vale Changed');
  assert.equal((await fetch(`${base}/api/admin/backups/${campaign.id}/${manualBackup.created[0].filename}/restore`, { method: 'POST', headers: adminHeaders, body: '{}' })).status, 200);
  assert.equal(store.read().campaigns[0].name, 'Whispering Vale');
  const restoredLibrary = await (await fetch(`${base}/api/admin/backups`, { headers: adminHeaders })).json();
  const restoredFiles = await Promise.all(restoredLibrary.backups.map(async (backup) => fetch(`${base}/api/admin/backups/${backup.campaignId}/${backup.filename}`, { headers: { Cookie: adminCookie } }).then((response) => response.text())));
  assert.equal(restoredFiles.some((contents) => contents.includes('Whispering Vale Changed')), true);

  const publicCampaigns = await (await fetch(`${base}/api/campaigns`)).json();
  assert.equal(publicCampaigns[0].requiresSecretWords, true);
  assert.equal(Object.hasOwn(publicCampaigns[0], 'secretWordsHash'), false);
  assert.match(store.read().campaigns[0].secretWordsHash, /^scrypt\$/);
  assert.equal(JSON.stringify(store.read()).includes('moon over water'), false);

  const locked = await (await fetch(`${base}/api/campaign-access/${campaign.slug}`)).json();
  assert.equal(locked.locked, true); assert.deepEqual(locked.players, []);
  const blockedSelection = await fetch(`${base}/api/campaign-access/${campaign.slug}/select`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ memberId: player.id }) });
  assert.equal(blockedSelection.status, 401);
  const wrong = await fetch(`${base}/api/campaign-access/${campaign.slug}/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secretWords: 'wrong words' }) });
  assert.equal(wrong.status, 401);
  const unlocked = await fetch(`${base}/api/campaign-access/${campaign.slug}/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secretWords: 'moon over water' }) });
  assert.equal(unlocked.status, 200);
  const accessCookie = cookieFromResponse(unlocked, 'campaign_access'); assert.ok(accessCookie);
  const available = await (await fetch(`${base}/api/campaign-access/${campaign.slug}`, { headers: { Cookie: accessCookie } })).json();
  assert.equal(available.locked, false); assert.equal(available.players[0].id, player.id);
  const selected = await fetch(`${base}/api/campaign-access/${campaign.slug}/select`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: accessCookie }, body: JSON.stringify({ memberId: player.id }) });
  assert.equal(selected.status, 200); assert.ok(cookieFromResponse(selected, 'campaign_player'));
});

test('API supports multiple campaigns, admin CRUD, linked NPCs, manual characters and public imports', async (t) => {
  const dirs = await temporaryStorage(t);
  let removedHitPoints = 0; let temporaryHitPoints = 0;
  const dndBeyondFetch = async (url) => {
    if (String(url).includes('/monsters/')) return { ok: true, status: 200, text: async () => monsterPage() };
    const payload = characterPayload(); payload.data.removedHitPoints = removedHitPoints; payload.data.temporaryHitPoints = temporaryHitPoints;
    return { ok: true, status: 200, json: async () => payload };
  };
  const fiveEToolsFetch = async () => ({ ok: true, status: 200, json: async () => ({ adventure: [{ id: 'TAC-REAL', name: 'The Ashen Crown Adventure', contents: [{ name: 'Arrival', ordinal: { type: 'chapter', identifier: 1 }, headers: ['The Old Road', { depth: 1, header: 'A4. Broken Bridge' }] }] }] }) });
  const { app } = await createApp({ ...dirs, adminPassword: 'test-password', authSecret: 'test-secret', dndBeyondFetch, fiveEToolsFetch });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await fetch(`${base}/api/campaigns`)).status, 200);
  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-password' }) });
  const cookie = cookieFromResponse(login, 'campaign_admin'); assert.ok(cookie);
  const adminHeaders = { 'Content-Type': 'application/json', Cookie: cookie };

  const createdResponse = await fetch(`${base}/api/admin/campaigns`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'The Ashen Crown', subtitle: 'A test chronicle', description: 'Separate campaign data.' }) });
  assert.equal(createdResponse.status, 201);
  const campaign = await createdResponse.json();
  assert.equal(campaign.slug, 'the-ashen-crown');

  const privateWorkspaceResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/book-workspace`, { headers: adminHeaders });
  assert.equal(privateWorkspaceResponse.status, 200); assert.deepEqual(await privateWorkspaceResponse.json(), { book: null, notes: [] });
  assert.equal((await fetch(`${base}/api/admin/campaigns/${campaign.id}/book-workspace`)).status, 401);
  const invalidBookResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/book-workspace/book`, { method: 'PUT', headers: adminHeaders, body: JSON.stringify({ title: 'Unsafe', url: 'https://example.com/book' }) });
  assert.equal(invalidBookResponse.status, 400);
  const bookResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/book-workspace/book`, { method: 'PUT', headers: adminHeaders, body: JSON.stringify({ title: 'The Ashen Crown Adventure', url: 'https://5e.tools/adventure.html#tac' }) });
  assert.equal(bookResponse.status, 200);
  const outlineResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/book-workspace/outline`, { headers: adminHeaders });
  assert.equal(outlineResponse.status, 200);
  const outline = await outlineResponse.json(); assert.equal(outline.correctedLink, true); assert.equal(outline.chapters[0].label, 'Chapter 1: Arrival'); assert.match(outline.chapters[0].sections[1].url, /#tac-real,0,a4\.\%20broken\%20bridge,0$/);
  const noteResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/book-workspace/notes`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ title: 'Ambush changes', location: 'Chapter 2, area A4', deepLink: 'https://5e.tools/adventure.html#tac,2,a4', body: 'Move the scouts to the bridge.', pinned: true }) });
  assert.equal(noteResponse.status, 201); const bookNote = await noteResponse.json(); assert.equal(bookNote.author, 'DM'); assert.equal(bookNote.pinned, true);
  const editNoteResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/book-workspace/notes/${bookNote.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ title: 'Ambush changes revised', pinned: false }) });
  assert.equal(editNoteResponse.status, 200); assert.equal((await editNoteResponse.json()).audit.at(-1).action, 'edited');

  const npcResponse = await fetch(`${base}/api/campaigns/${campaign.id}/npcs`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'Baron Veldran', summary: 'A suspicious noble.', author: 'Tester', npcStatus: 'missing', location: 'The old keep', affiliation: 'Ashen Court', visualSkin: 'magical-note', tags: 'noble, suspect', pinned: true }) });
  const npc = await npcResponse.json(); assert.equal(npcResponse.status, 201);
  assert.equal(npc.author, 'DM'); assert.equal(npc.status, 'missing'); assert.equal(npc.location, 'The old keep'); assert.equal(npc.visualSkin, 'magical-note'); assert.deepEqual(npc.tags, ['noble', 'suspect']); assert.equal(npc.pinned, true);
  const storyResponse = await fetch(`${base}/api/campaigns/${campaign.id}/stories`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ title: 'The black key', summary: 'The Baron recognised it.', author: 'Tester', linkedNpcIds: [npc.id], linkedRecords: [`npcs:${npc.id}`], entryType: 'quest', status: 'open', visualSkin: 'parchment', tags: 'urgent, mystery, urgent', pinned: true }) });
  assert.equal(storyResponse.status, 201);
  const adminStory = await storyResponse.json(); assert.equal(adminStory.author, 'DM'); assert.deepEqual(adminStory.linkedNpcIds, [npc.id]);
  assert.equal(adminStory.entryType, 'quest'); assert.equal(adminStory.status, 'open'); assert.equal(adminStory.visualSkin, 'parchment'); assert.deepEqual(adminStory.tags, ['urgent', 'mystery']); assert.equal(adminStory.pinned, true); assert.deepEqual(adminStory.linkedRecords, [`npcs:${npc.id}`]);

  const importResponse = await fetch(`${base}/api/admin/dndbeyond/import`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ url: 'https://www.dndbeyond.com/characters/123456789' }) });
  assert.equal(importResponse.status, 200);
  const characterResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ kind: 'player-character', dndBeyondUrl: 'https://www.dndbeyond.com/characters/123456789', forcePublicImport: true, playerName: 'Tester', present: true }) });
  assert.equal(characterResponse.status, 201);
  const character = await characterResponse.json(); assert.equal(character.name, 'Imported Hero'); assert.deepEqual(character.hp, { current: 33, max: 33, temp: 0 });
  const editImportedResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party/${character.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ kind: 'player-character', characterSource: 'dndbeyond', name: 'Hero with an Admin Alias', classes: 'Wizard 5', species: 'Human', playerName: 'Tester', present: true }) });
  assert.equal(editImportedResponse.status, 200); assert.equal((await editImportedResponse.json()).name, 'Hero with an Admin Alias');
  const resyncResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party/resync`, { method: 'POST', headers: adminHeaders, body: '{}' });
  assert.equal(resyncResponse.status, 200); const resyncResult = await resyncResponse.json(); assert.deepEqual(resyncResult.updated, [character.id]); assert.deepEqual(resyncResult.failed, []);

  const manualCharacterResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ kind: 'guest', characterSource: 'manual', name: 'Manual Hero', playerName: 'Guest', level: 4, classes: 'Fighter 4', species: 'Dwarf', present: true }) });
  assert.equal(manualCharacterResponse.status, 201);
  const manualCharacter = await manualCharacterResponse.json();
  assert.equal(manualCharacter.name, 'Manual Hero'); assert.equal(manualCharacter.characterSource, 'manual'); assert.equal(manualCharacter.dndBeyond, null);

  const importedCompanionResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ kind: 'pet', characterSource: 'dndbeyond', dndBeyondUrl: 'https://www.dndbeyond.com/characters/123456789', forcePublicImport: true, ownerId: character.id, present: true }) });
  assert.equal(importedCompanionResponse.status, 201); const importedCompanion = await importedCompanionResponse.json();
  assert.equal(importedCompanion.ownerId, character.id); assert.equal(importedCompanion.characterSource, 'dndbeyond'); assert.deepEqual(importedCompanion.hp, { current: 33, max: 33, temp: 0 });

  const removableResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ kind: 'player-character', characterSource: 'manual', name: 'Temporary Hero', present: true }) });
  const removable = await removableResponse.json(); assert.equal(removableResponse.status, 201);
  const companionResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ kind: 'familiar', name: 'Temporary Familiar', ownerId: removable.id, present: true }) });
  assert.equal(companionResponse.status, 201);
  const removeMemberResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party/${removable.id}`, { method: 'DELETE', headers: adminHeaders });
  assert.equal(removeMemberResponse.status, 200); assert.equal((await removeMemberResponse.json()).removed.length, 2);

  const editedCampaignResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ name: 'The Ashen Crown Revised', description: 'Admin edited.' }) });
  assert.equal(editedCampaignResponse.status, 200); assert.equal((await editedCampaignResponse.json()).name, 'The Ashen Crown Revised');

  const currentSnapshot = await (await fetch(`${base}/api/campaigns/${campaign.id}`, { headers: adminHeaders })).json();
  const storyId = currentSnapshot.stories[0].id;
  const editStoryResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/stories/${storyId}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ title: 'The black key returns', summary: 'Updated by admin.', author: 'Admin', linkedNpcIds: [npc.id] }) });
  assert.equal(editStoryResponse.status, 200); assert.equal((await editStoryResponse.json()).title, 'The black key returns');
  const editNpcResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/npcs/${npc.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ name: 'Baron Veldran the Unquiet', summary: 'Updated NPC.', author: 'Admin' }) });
  assert.equal(editNpcResponse.status, 200);

  const snapshot = await (await fetch(`${base}/api/campaigns/${campaign.slug}`, { headers: adminHeaders })).json();
  assert.equal(snapshot.stories.length, 1); assert.equal(snapshot.npcs.length, 1); assert.equal(snapshot.party.length, 3);
  assert.equal('referenceBook' in snapshot, false); assert.equal('referenceNotes' in snapshot, false);
  assert.deepEqual(snapshot.stories[0].linkedNpcIds, [npc.id]);
  assert.equal(snapshot.stories[0].id, adminStory.id); assert.equal(snapshot.npcs[0].id, npc.id);

  const playerLinkResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/player-link`, { method: 'POST', headers: adminHeaders, body: '{}' });
  assert.equal(playerLinkResponse.status, 200);
  const playerLink = await playerLinkResponse.json(); assert.match(playerLink.url, /\/campaign\/the-ashen-crown$/);
  const invite = await (await fetch(`${base}/api/campaign-access/${campaign.slug}`)).json();
  assert.equal(invite.players.length, 1); assert.equal(invite.players[0].id, character.id);
  const selectResponse = await fetch(`${base}/api/campaign-access/${campaign.slug}/select`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ memberId: character.id }) });
  assert.equal(selectResponse.status, 200);
  assert.match(selectResponse.headers.get('set-cookie'), /campaign_admin=;/);
  const playerCookie = cookieFromResponse(selectResponse, 'campaign_player'); assert.ok(playerCookie);
  const playerImportResponse = await fetch(`${base}/api/player/dndbeyond/import`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ url: 'https://www.dndbeyond.com/characters/123456789' }) });
  assert.equal(playerImportResponse.status, 200); assert.equal((await playerImportResponse.json()).character.hitPoints, 33);
  removedHitPoints = 6; temporaryHitPoints = 3;
  const healthSyncResponse = await fetch(`${base}/api/campaigns/${campaign.id}/party/sync-sheet`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: '{}' });
  assert.equal(healthSyncResponse.status, 200); assert.deepEqual((await healthSyncResponse.json()).updated, [character.id]);
  const healthSnapshot = await (await fetch(`${base}/api/campaigns/${campaign.id}`, { headers: { Cookie: playerCookie } })).json();
  const syncedCharacter = healthSnapshot.party.find((member) => member.id === character.id);
  assert.deepEqual(syncedCharacter.hp, { current: 27, max: 33, temp: 3 }); assert.equal(syncedCharacter.dndBeyond.armorClass, 12); assert.equal(syncedCharacter.dndBeyond.skills.length, 18);
  assert.equal('inventory' in syncedCharacter.dndBeyond, false); assert.equal('spellNames' in syncedCharacter.dndBeyond, false); assert.equal('actions' in syncedCharacter.dndBeyond, false);
  const monsterImportResponse = await fetch(`${base}/api/player/dndbeyond/import`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ url: 'www.dndbeyond.com/monsters/5195049-goblin-minion' }) });
  assert.equal(monsterImportResponse.status, 200); const monsterImport = (await monsterImportResponse.json()).character;
  assert.equal(monsterImport.sourceType, 'monster'); assert.equal(monsterImport.name, 'Goblin Minion'); assert.equal(monsterImport.hitPoints, 7); assert.equal(monsterImport.armorClass, 12);
  assert.equal(monsterImport.challengeRating, '1/8'); assert.deepEqual(monsterImport.abilityScores, { STR: 8, DEX: 15, CON: 10, INT: 10, WIS: 8, CHA: 8 });
  assert.deepEqual(monsterImport.actionNames, ['Dagger', 'Nimble Escape']);
  const invalidMonsterCharacter = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ kind: 'player-character', dndBeyondUrl: 'https://www.dndbeyond.com/monsters/5195049-goblin-minion', forcePublicImport: true }) });
  assert.equal(invalidMonsterCharacter.status, 400);
  const monsterTokenResponse = await fetch(`${base}/api/player/companions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ kind: 'minion', dndBeyondUrl: 'www.dndbeyond.com/monsters/5195049-goblin-minion' }) });
  assert.equal(monsterTokenResponse.status, 201); const monsterToken = await monsterTokenResponse.json();
  assert.equal(monsterToken.name, 'Goblin Minion'); assert.deepEqual(monsterToken.hp, { current: 7, max: 7, temp: 0 }); assert.equal(monsterToken.dndBeyond.sourceType, 'monster');
  const playerTokenResponse = await fetch(`${base}/api/player/companions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ kind: 'minion', name: 'Clockwork Scout', maxHitPoints: 16, currentHitPoints: 11, temporaryHitPoints: 2, tagline: 'Tiny but determined.' }) });
  assert.equal(playerTokenResponse.status, 201); const playerToken = await playerTokenResponse.json(); assert.equal(playerToken.ownerId, character.id); assert.deepEqual(playerToken.hp, { current: 11, max: 16, temp: 2 });
  const playerTokenEdit = await fetch(`${base}/api/player/companions/${playerToken.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ kind: 'familiar', name: 'Clockwork Owl', maxHitPoints: 18, currentHitPoints: 15, temporaryHitPoints: 0 }) });
  assert.equal(playerTokenEdit.status, 200); assert.equal((await playerTokenEdit.json()).kind, 'familiar');
  const foreignTokenResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/party`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ kind: 'pet', characterSource: 'manual', name: 'Guest Pet', ownerId: manualCharacter.id, maxHitPoints: 8, present: true }) });
  const foreignToken = await foreignTokenResponse.json(); assert.equal(foreignTokenResponse.status, 201);
  assert.equal((await fetch(`${base}/api/player/companions/${foreignToken.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ name: 'Stolen token' }) })).status, 403);
  assert.equal((await fetch(`${base}/api/player/companions/${foreignToken.id}`, { method: 'DELETE', headers: { Cookie: playerCookie } })).status, 403);
  await fetch(`${base}/api/admin/campaigns/${campaign.id}/party/${foreignToken.id}`, { method: 'DELETE', headers: adminHeaders });
  const removePlayerToken = await fetch(`${base}/api/player/companions/${playerToken.id}`, { method: 'DELETE', headers: { Cookie: playerCookie } }); assert.equal(removePlayerToken.status, 200);
  assert.equal((await fetch(`${base}/api/player/companions/${monsterToken.id}`, { method: 'DELETE', headers: { Cookie: playerCookie } })).status, 200);
  const hpResponse = await fetch(`${base}/api/campaigns/${campaign.id}/companions/${importedCompanion.id}/hp`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ current: 19, temp: 4 }) });
  assert.equal(hpResponse.status, 200); assert.deepEqual((await hpResponse.json()).hp.current, 19);
  assert.equal((await fetch(`${base}/api/campaigns/${campaign.id}/companions/${importedCompanion.id}/hp`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ current: 10 }) })).status, 401);
  const bookmarkResponse = await fetch(`${base}/api/player/bookmarks/stories/${storyId}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: '{}' });
  assert.equal(bookmarkResponse.status, 200); assert.deepEqual((await bookmarkResponse.json()).bookmarks.map(({ section, id }) => ({ section, id })), [{ section: 'stories', id: storyId }]);
  const profileResponse = await fetch(`${base}/api/player/profile`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ name: 'Quill', classes: 'Wizard 5', level: 5, tagline: 'Keeper of the notes.', present: true }) });
  assert.equal(profileResponse.status, 200); assert.equal((await profileResponse.json()).name, 'Quill');
  const hideStoryResponse = await fetch(`${base}/api/campaigns/${campaign.id}/stories/${storyId}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ hiddenFromPlayers: true }) });
  assert.equal(hideStoryResponse.status, 200); assert.equal((await hideStoryResponse.json()).hiddenFromPlayers, true);
  const hideNpcResponse = await fetch(`${base}/api/campaigns/${campaign.id}/npcs/${npc.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ hiddenFromPlayers: true }) });
  assert.equal(hideNpcResponse.status, 200);
  const hiddenPlayerSnapshot = await (await fetch(`${base}/api/campaigns/${campaign.id}`, { headers: { Cookie: playerCookie } })).json();
  assert.equal(hiddenPlayerSnapshot.stories.length, 0); assert.equal(hiddenPlayerSnapshot.npcs.length, 0);
  assert.equal(hiddenPlayerSnapshot.campaign.counts.stories, 0); assert.equal(hiddenPlayerSnapshot.campaign.counts.npcs, 0);
  assert.equal(hiddenPlayerSnapshot.bookmarks.length, 0); assert.equal('inventory' in hiddenPlayerSnapshot.party.find((member) => member.id === character.id).dndBeyond, false);
  assert.equal(hiddenPlayerSnapshot.party.find((member) => member.id === importedCompanion.id).hp.current, 19);
  const hiddenPlayerEdit = await fetch(`${base}/api/campaigns/${campaign.id}/stories/${storyId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ title: 'Should remain hidden' }) });
  assert.equal(hiddenPlayerEdit.status, 404);
  const hiddenAdminSnapshot = await (await fetch(`${base}/api/campaigns/${campaign.id}`, { headers: adminHeaders })).json();
  assert.equal(hiddenAdminSnapshot.stories[0].hiddenFromPlayers, true); assert.equal(hiddenAdminSnapshot.npcs[0].hiddenFromPlayers, true);
  await fetch(`${base}/api/campaigns/${campaign.id}/stories/${storyId}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ hiddenFromPlayers: false }) });
  await fetch(`${base}/api/campaigns/${campaign.id}/npcs/${npc.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ hiddenFromPlayers: false }) });
  assert.equal((await (await fetch(`${base}/api/campaigns/${campaign.id}`, { headers: { Cookie: playerCookie } })).json()).bookmarks.length, 1);
  const playerStoryResponse = await fetch(`${base}/api/campaigns/${campaign.id}/stories`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ title: 'A player memory', summary: 'Baron Veldran the Unquiet showed us [the old map](https://example.com/map).', author: 'Forged Author', entryType: 'location', visualSkin: 'magical-note', tags: 'city, visited' }) });
  assert.equal(playerStoryResponse.status, 201); const playerStory = await playerStoryResponse.json();
  assert.equal(playerStory.author, 'Quill'); assert.deepEqual(playerStory.linkedNpcIds, [npc.id]); assert.equal(playerStory.entryType, 'location'); assert.equal(playerStory.visualSkin, 'magical-note'); assert.deepEqual(playerStory.tags, ['city', 'visited']);
  const playerEditResponse = await fetch(`${base}/api/campaigns/${campaign.id}/stories/${storyId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ title: 'The key, remembered', summary: 'Vidar heard the Baron speak.', visualSkin: '' }) });
  assert.equal(playerEditResponse.status, 200); const playerEdit = await playerEditResponse.json();
  assert.equal(playerEdit.author, 'DM'); assert.equal(playerEdit.editedBy, 'Quill'); assert.equal(playerEdit.visualSkin, ''); assert.equal(playerEdit.audit.at(-1).actorId, character.id);
  const forbiddenDelete = await fetch(`${base}/api/campaigns/${campaign.id}/stories/${storyId}`, { method: 'DELETE', headers: { Cookie: playerCookie } });
  assert.equal(forbiddenDelete.status, 403);
  const disposableStoryResponse = await fetch(`${base}/api/campaigns/${campaign.id}/stories`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ title: 'Disposable memory', summary: 'This can be removed by Quill.' }) });
  const disposableStory = await disposableStoryResponse.json(); assert.equal(disposableStoryResponse.status, 201);
  const ownDelete = await fetch(`${base}/api/campaigns/${campaign.id}/stories/${disposableStory.id}`, { method: 'DELETE', headers: { Cookie: playerCookie } });
  assert.equal(ownDelete.status, 200);

  const badDmLogin = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ password: 'wrong-password' }) });
  assert.equal(badDmLogin.status, 401); assert.equal(cookieFromResponse(badDmLogin, 'campaign_admin'), '');
  const dmLogin = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: playerCookie }, body: JSON.stringify({ password: 'test-password' }) });
  assert.equal(dmLogin.status, 200); assert.match(dmLogin.headers.get('set-cookie'), /campaign_player=;/); assert.ok(cookieFromResponse(dmLogin, 'campaign_admin'));

  const rotatedLink = await fetch(`${base}/api/admin/campaigns/${campaign.id}/player-link`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ rotate: true }) });
  assert.equal(rotatedLink.status, 200);
  const expiredPlayerSession = await (await fetch(`${base}/api/player/session`, { headers: { Cookie: playerCookie } })).json();
  assert.equal(expiredPlayerSession.authenticated, false);
  const revokeResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/player-link`, { method: 'DELETE', headers: adminHeaders });
  assert.equal(revokeResponse.status, 200);
  const revokedAccess = await (await fetch(`${base}/api/campaign-access/${campaign.slug}`)).json();
  assert.equal(revokedAccess.playerAccessEnabled, false); assert.deepEqual(revokedAccess.players, []);

  const second = await (await fetch(`${base}/api/admin/campaigns`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'Second Campaign' }) })).json();
  assert.notEqual(second.id, campaign.id);
  assert.equal((await (await fetch(`${base}/api/campaigns`, { headers: adminHeaders })).json()).length, 2);
  const deleteSecondResponse = await fetch(`${base}/api/admin/campaigns/${second.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
  assert.equal(deleteSecondResponse.status, 200); assert.equal((await (await fetch(`${base}/api/campaigns`, { headers: adminHeaders })).json()).length, 1);

  const deleteNpcResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/npcs/${npc.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
  assert.equal(deleteNpcResponse.status, 200);
  const afterNpcDelete = await (await fetch(`${base}/api/campaigns/${campaign.id}`, { headers: adminHeaders })).json();
  assert.equal(afterNpcDelete.npcs.length, 0); assert.deepEqual(afterNpcDelete.stories[0].linkedNpcIds, []); assert.deepEqual(afterNpcDelete.stories[0].linkedRecords, []);
  assert.deepEqual(afterNpcDelete.stories.find((entry) => entry.id === playerStory.id).linkedNpcIds, []);
  const deleteStoryResponse = await fetch(`${base}/api/admin/campaigns/${campaign.id}/stories/${storyId}`, { method: 'DELETE', headers: { Cookie: cookie } });
  assert.equal(deleteStoryResponse.status, 200);
});
