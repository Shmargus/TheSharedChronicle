const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const multer = require('multer');

const { JsonStore, slugify } = require('./store');
const { createAuth, createCampaignAccessAuth, createPlayerAuth, safeEqual } = require('./auth');
const { importCharacter } = require('./dndbeyond');

const ROOT = path.resolve(__dirname, '..');
const MEMBER_KINDS = new Set(['player-character', 'pet', 'minion', 'familiar', 'companion', 'guest']);
const COMPANION_KINDS = new Set(['pet', 'minion', 'familiar', 'companion']);
const CHARACTER_KINDS = new Set(['player-character', 'guest']);
const SHEET_KINDS = new Set([...CHARACTER_KINDS, ...COMPANION_KINDS]);
const BOOKMARK_SECTIONS = new Set(['stories', 'npcs', 'party']);
const STORY_TYPES = new Set(['event', 'quest', 'clue', 'location', 'lore', 'note']);
const RECORD_SKINS = new Set(['parchment', 'magical-note', 'druidic-note']);
const THREAD_STATUSES = new Set(['open', 'resolved']);
const NPC_STATUSES = new Set(['unknown', 'alive', 'missing', 'dead']);
const IMAGE_MIME_TYPES = new Map([
  ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'], ['image/gif', '.gif']
]);
const FIVE_ETOOLS_DATA_ROOT = 'https://raw.githubusercontent.com/5etools-mirror-3/5etools-src/main/data';
const bookOutlineCache = new Map();

function text(value, maxLength, fallback = '') {
  const normalized = typeof value === 'string' ? value.trim() : fallback;
  return normalized.slice(0, maxLength);
}

function boolean(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback;
}

function recordSkin(value, fallback = '') {
  if (value === '') return '';
  return RECORD_SKINS.has(value) ? value : fallback;
}

function integer(value, fallback = null) {
  if (value === '' || value === null || value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function tags(value, fallback = []) {
  const values = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : fallback);
  return [...new Set(values.map((item) => text(item, 32).toLocaleLowerCase()).filter(Boolean))].slice(0, 12);
}

function externalUrl(value) {
  const candidate = text(value, 700);
  if (!candidate) return '';
  try {
    const url = new URL(candidate);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : '';
  } catch {
    return '';
  }
}

function fiveEToolsUrl(value, { required = false } = {}) {
  const candidate = text(value, 1200);
  if (!candidate && !required) return '';
  try {
    const url = new URL(candidate);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (host !== '5e.tools' && !host.endsWith('.5e.tools'))) throw new Error();
    return url.toString();
  } catch {
    throw Object.assign(new Error('Use a valid HTTPS link on 5e.tools.'), { status: 400 });
  }
}

function normalizedBookName(value) {
  return `${value || ''}`.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function fiveEToolsBookReference(book) {
  const url = new URL(book.url);
  const isBook = /(?:^|\/)book\.html$/i.test(url.pathname);
  const kind = isBook ? 'book' : 'adventure';
  return { kind, indexUrl: `${FIVE_ETOOLS_DATA_ROOT}/${isBook ? 'books' : 'adventures'}.json`, requestedId: decodeURIComponent(url.hash.slice(1).split(',')[0] || '') };
}

function fiveEToolsHash(value) {
  return encodeURIComponent(`${value}`).toLowerCase();
}

function avatarUrl(value) {
  const candidate = text(value, 700);
  if (candidate.startsWith('/images/') || candidate.startsWith('/uploads/') || candidate.startsWith('/campaign-uploads/')) return candidate;
  return externalUrl(candidate);
}

function findCampaign(data, identifier) {
  return data.campaigns.find((campaign) => campaign.id === identifier || campaign.slug === identifier);
}

function requireCampaign(data, identifier) {
  const campaign = findCampaign(data, identifier);
  if (!campaign) throw Object.assign(new Error('Campaign not found.'), { status: 404 });
  return campaign;
}

function campaignSummary(campaign, { includeHidden = true } = {}) {
  const stories = campaign.stories.filter((story) => includeHidden || !story.hiddenFromPlayers);
  const npcs = campaign.npcs.filter((npc) => includeHidden || !npc.hiddenFromPlayers);
  return {
    id: campaign.id,
    slug: campaign.slug,
    name: campaign.name,
    subtitle: campaign.subtitle,
    description: campaign.description,
    createdAt: campaign.createdAt,
    requiresSecretWords: Boolean(campaign.secretWordsHash),
    counts: {
      party: campaign.party.filter((member) => !member.archived).length,
      stories: stories.length,
      npcs: npcs.length
    },
    lastActivityAt: [...stories, ...npcs]
      .map((entry) => entry.updatedAt || entry.createdAt)
      .filter(Boolean)
      .sort()
      .at(-1) || campaign.createdAt
  };
}

function hashSecretWords(secretWords) {
  const salt = crypto.randomBytes(16);
  return new Promise((resolve, reject) => {
    crypto.scrypt(secretWords, salt, 64, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(`scrypt$${salt.toString('base64url')}$${derivedKey.toString('base64url')}`);
    });
  });
}

function secretWordsMatch(candidate, storedHash) {
  const [algorithm, saltValue, expectedValue] = String(storedHash || '').split('$');
  if (algorithm !== 'scrypt' || !saltValue || !expectedValue) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    crypto.scrypt(candidate, Buffer.from(saltValue, 'base64url'), 64, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(safeEqual(derivedKey.toString('base64url'), expectedValue));
    });
  });
}

function publicMember(member) {
  const { id, kind, name, playerName, level, classes, species, tagline, avatar, dndBeyondUrl, ownerId, present, archived, order, hp } = member;
  const publicHp = hp || (CHARACTER_KINDS.has(kind) && member.dndBeyond?.hitPoints ? {
    current: member.dndBeyond.currentHitPoints ?? member.dndBeyond.hitPoints,
    max: member.dndBeyond.hitPoints,
    temp: member.dndBeyond.temporaryHitPoints || 0
  } : null);
  const sheet = member.dndBeyond ? {
    sourceType: member.dndBeyond.sourceType || 'character',
    importedAt: member.dndBeyond.importedAt,
    sourceModifiedAt: member.dndBeyond.sourceModifiedAt,
    sheetUrl: member.dndBeyond.sheetUrl,
    readonlyUrl: member.dndBeyond.readonlyUrl,
    abilityScores: member.dndBeyond.abilityScores,
    abilityModifiers: member.dndBeyond.abilityModifiers,
    speeds: member.dndBeyond.speeds,
    hitPoints: member.dndBeyond.hitPoints,
    currentHitPoints: member.dndBeyond.currentHitPoints,
    temporaryHitPoints: member.dndBeyond.temporaryHitPoints,
    armorClass: member.dndBeyond.armorClass,
    initiative: member.dndBeyond.initiative,
    proficiencyBonus: member.dndBeyond.proficiencyBonus,
    savingThrows: member.dndBeyond.savingThrows,
    passiveSenses: member.dndBeyond.passiveSenses,
    challengeRating: member.dndBeyond.challengeRating,
    typeLine: member.dndBeyond.typeLine,
    speedText: member.dndBeyond.speedText,
    hitPointFormula: member.dndBeyond.hitPointFormula,
    skills: member.dndBeyond.skills,
    senses: member.dndBeyond.senses,
    languages: member.dndBeyond.languages,
    proficiencies: member.dndBeyond.proficiencies,
    actions: member.dndBeyond.sourceType === 'monster' ? member.dndBeyond.actions : undefined
  } : null;
  return { id, kind, name, playerName, level, classes, species, tagline, avatar, dndBeyondUrl, ownerId, present, archived: Boolean(archived), order, hp: publicHp, dndBeyond: sheet };
}

function publicSnapshot(campaign, { includeHidden = false, actorId = null } = {}) {
  const actor = campaign.party.find((member) => member.id === actorId);
  const bookmarks = (actor?.bookmarks || []).filter((bookmark) => {
    const collection = bookmark.section === 'party' ? campaign.party : campaign[bookmark.section];
    const target = collection?.find((entry) => entry.id === bookmark.id && !entry.archived);
    return Boolean(target && (bookmark.section === 'party' || includeHidden || !target.hiddenFromPlayers));
  });
  return {
    campaign: campaignSummary(campaign, { includeHidden }),
    party: campaign.party
      .filter((member) => includeHidden || !member.archived)
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
      .map(publicMember),
    stories: campaign.stories.filter((story) => includeHidden || !story.hiddenFromPlayers).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || new Date(b.createdAt) - new Date(a.createdAt)),
    npcs: campaign.npcs.filter((npc) => includeHidden || !npc.hiddenFromPlayers).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt)),
    bookmarks
  };
}

function isDmAuthored(entry) {
  return entry.authorId === 'admin' || (!entry.authorId && ['dm', 'admin'].includes(String(entry.author || '').toLowerCase()));
}

function actorForRequest(req, campaign, auth, playerAuth) {
  if (auth.isAdmin(req)) return { id: 'admin', name: 'DM', role: 'admin' };
  const session = playerAuth.getSession(req);
  if (session?.campaignId !== campaign.id || !campaign.playerInviteToken || session.inviteToken !== campaign.playerInviteToken) return null;
  const player = campaign.party.find((member) => member.id === session.memberId && member.kind === 'player-character' && !member.archived);
  return player ? { id: player.id, name: player.name, role: 'player' } : null;
}

function auditEvent(action, actor, at = new Date().toISOString()) {
  return { action, actorId: actor.id, actorName: actor.name, actorRole: actor.role, at };
}

function linkedRecords(value, campaign, currentSection, currentId, fallback = []) {
  const requested = Array.isArray(value) ? value : fallback;
  const valid = new Set([
    ...campaign.stories.map((entry) => `stories:${entry.id}`),
    ...campaign.npcs.map((entry) => `npcs:${entry.id}`)
  ]);
  valid.delete(`${currentSection}:${currentId}`);
  return [...new Set(requested.map((item) => text(item, 100)).filter((item) => valid.has(item)))].slice(0, 30);
}

function removeRecordLinks(campaign, section, id) {
  const key = `${section}:${id}`;
  [...campaign.stories, ...campaign.npcs].forEach((entry) => { entry.linkedRecords = (entry.linkedRecords || []).filter((item) => item !== key); });
}

function normalizeMember(body, existing = {}, importedCharacter = null) {
  const kind = MEMBER_KINDS.has(body.kind) ? body.kind : (existing.kind || 'player-character');
  const characterSource = SHEET_KINDS.has(kind)
    ? (importedCharacter ? 'dndbeyond' : (body.characterSource === 'manual' ? 'manual' : existing.characterSource || 'manual'))
    : null;
  const member = {
    ...existing,
    kind,
    name: text(body.name, 80, existing.name || ''),
    playerName: text(body.playerName, 80, existing.playerName || ''),
    level: Math.max(0, Math.min(30, integer(body.level, existing.level ?? null) ?? 0)) || null,
    classes: text(body.classes, 120, existing.classes || ''),
    species: text(body.species, 80, existing.species || ''),
    tagline: text(body.tagline, 180, existing.tagline || ''),
    avatar: avatarUrl(body.avatar !== undefined ? body.avatar : existing.avatar),
    dndBeyondUrl: externalUrl(body.dndBeyondUrl !== undefined ? body.dndBeyondUrl : existing.dndBeyondUrl),
    ownerId: COMPANION_KINDS.has(kind) ? text(body.ownerId, 80, existing.ownerId || '') || null : null,
    present: boolean(body.present, existing.present ?? true),
    archived: boolean(body.archived, existing.archived ?? false),
    characterSource,
    dndBeyond: SHEET_KINDS.has(kind) && characterSource === 'dndbeyond'
      ? (importedCharacter || existing.dndBeyond || null)
      : null
  };
  if (importedCharacter) {
    member.name = importedCharacter.name;
    member.level = importedCharacter.level || null;
    member.classes = importedCharacter.classesText;
    member.species = importedCharacter.species;
    member.avatar = importedCharacter.avatar;
    member.dndBeyondUrl = importedCharacter.sheetUrl;
  }
  if (COMPANION_KINDS.has(kind)) {
    const importedMaximum = importedCharacter?.hitPoints || null;
    const maximum = importedMaximum || Math.max(1, Math.min(9999, integer(body.maxHitPoints, existing.hp?.max || 0))) || null;
    const current = existing.hp?.current ?? importedMaximum ?? maximum;
    member.hp = maximum ? {
      current: Math.max(0, Math.min(maximum, current ?? maximum)), max: maximum,
      temp: Math.max(0, Math.min(9999, existing.hp?.temp ?? importedCharacter?.temporaryHitPoints ?? 0))
    } : null;
  } else if (CHARACTER_KINDS.has(kind)) {
    const maximum = importedCharacter?.hitPoints || existing.hp?.max || null;
    member.hp = maximum ? {
      current: Math.max(0, Math.min(maximum, importedCharacter?.currentHitPoints ?? existing.hp?.current ?? maximum)),
      max: maximum,
      temp: Math.max(0, Math.min(9999, importedCharacter?.temporaryHitPoints ?? existing.hp?.temp ?? 0))
    } : null;
  } else {
    member.hp = null;
  }
  return member;
}

function applyCompanionHp(member, body = {}) {
  if (!COMPANION_KINDS.has(member.kind) || !member.hp) return member;
  member.hp.current = Math.max(0, Math.min(member.hp.max, integer(body.currentHitPoints, member.hp.current)));
  member.hp.temp = Math.max(0, Math.min(9999, integer(body.temporaryHitPoints, member.hp.temp || 0)));
  return member;
}

async function createApp(options = {}) {
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(ROOT, 'storage', 'data');
  const uploadDir = options.uploadDir || process.env.UPLOAD_DIR || path.join(ROOT, 'storage', 'uploads');
  const isProduction = process.env.NODE_ENV === 'production';
  const adminPassword = options.adminPassword || process.env.ADMIN_PASSWORD || (isProduction ? '' : 'dragonfire');
  if (!adminPassword) throw new Error('ADMIN_PASSWORD is required in production.');

  const authSecret = options.authSecret || process.env.AUTH_SECRET || crypto.createHash('sha256').update(`campaign-feed:${adminPassword}`).digest('hex');
  const store = options.store || await new JsonStore({
    dataDir, uploadDir, seedPath: path.join(ROOT, 'seed', 'campaign-data.json'),
    backupLimit: options.backupLimit || process.env.BACKUP_LIMIT,
    backupCadenceHours: options.backupCadenceHours ?? process.env.BACKUP_CADENCE_HOURS
  }).init();
  if (store.read().campaigns.some((campaign) => !campaign.playerInviteToken && !campaign.playerAccessDisabled)) {
    await store.update((draft) => {
      draft.campaigns.forEach((campaign) => {
        if (!campaign.playerInviteToken && !campaign.playerAccessDisabled) campaign.playerInviteToken = crypto.randomBytes(24).toString('base64url');
      });
    });
  }
  const auth = createAuth({
    password: adminPassword,
    secret: authSecret,
    secureCookie: String(process.env.COOKIE_SECURE).toLowerCase() === 'true'
  });
  const playerAuth = createPlayerAuth({
    secret: authSecret,
    secureCookie: String(process.env.COOKIE_SECURE).toLowerCase() === 'true'
  });
  const campaignAccessAuth = createCampaignAccessAuth({
    secret: authSecret,
    secureCookie: String(process.env.COOKIE_SECURE).toLowerCase() === 'true'
  });
  const requireActivePlayer = (req, res, next) => {
    const session = playerAuth.getSession(req);
    if (!session) return res.status(401).json({ error: 'Choose your character through the player link first.' });
    const campaign = findCampaign(store.read(), session.campaignId);
    if (!campaign?.playerInviteToken || session.inviteToken !== campaign.playerInviteToken) return res.status(401).json({ error: 'This player access link has been revoked.' });
    const member = campaign.party.find((item) => item.id === session.memberId && item.kind === 'player-character' && !item.archived);
    if (!member) return res.status(401).json({ error: 'This player character is no longer available.' });
    req.playerSession = session;
    next();
  };
  const app = express();
  const liveCampaignClients = new Map();
  const campaignRevisions = new Map();
  const healthSyncCache = new Map();
  let liveRevision = 0;
  const publishCampaignChanges = ({ changedCampaignIds = [] } = {}) => {
    liveRevision += 1;
    changedCampaignIds.forEach((campaignId) => {
      campaignRevisions.set(campaignId, (campaignRevisions.get(campaignId) || 0) + 1);
      const clients = liveCampaignClients.get(campaignId);
      if (!clients?.size) return;
      const message = `event: campaign-update\ndata: ${JSON.stringify({ campaignId, revision: liveRevision })}\n\n`;
      clients.forEach((client) => client.write(message));
    });
  };
  if (typeof store.on === 'function') store.on('update', publishCampaignChanges);
  if (typeof store.runScheduledBackupIfDue === 'function') {
    store.runScheduledBackupIfDue().catch((error) => console.error('Scheduled backup failed:', error));
    const backupTimer = setInterval(() => {
      store.runScheduledBackupIfDue().catch((error) => console.error('Scheduled backup failed:', error));
    }, 60 * 1000);
    backupTimer.unref?.();
  }
  const fiveEToolsFetch = options.fiveEToolsFetch || fetch;
  const dndBeyondFetch = options.dndBeyondFetch || fetch;

  async function syncCampaignSheet(campaignId) {
    const cached = healthSyncCache.get(campaignId);
    if (cached?.promise) return cached.promise;
    if (cached?.result && Date.now() - cached.at < 9000) return cached.result;
    const promise = (async () => {
      const campaign = requireCampaign(store.read(), campaignId);
      const targets = campaign.party.filter((member) => CHARACTER_KINDS.has(member.kind) && member.present && !member.archived && member.characterSource === 'dndbeyond' && member.dndBeyondUrl);
      const checks = await Promise.all(targets.map(async (member) => {
        try { return { member, imported: await importCharacter(member.dndBeyondUrl, dndBeyondFetch) }; }
        catch (error) { return { member, error }; }
      }));
      const syncedFields = ['sourceModifiedAt', 'level', 'classesText', 'species', 'proficiencyBonus', 'hitPoints', 'currentHitPoints', 'temporaryHitPoints', 'abilityScores', 'abilityModifiers', 'armorClass', 'initiative', 'savingThrows', 'skills', 'passiveSenses', 'speeds', 'speedText', 'languages', 'proficiencies'];
      const changes = checks.filter(({ member, imported }) => imported && syncedFields.some((field) => JSON.stringify(member.dndBeyond?.[field]) !== JSON.stringify(imported[field])));
      if (changes.length) {
        await store.update((draft) => {
          const currentCampaign = requireCampaign(draft, campaignId);
          changes.forEach(({ member, imported }) => {
            const current = currentCampaign.party.find((item) => item.id === member.id); if (!current) return;
            current.hp = { current: imported.currentHitPoints ?? imported.hitPoints, max: imported.hitPoints, temp: imported.temporaryHitPoints || 0 };
            current.dndBeyond = imported;
            current.level = imported.level || current.level;
            current.classes = imported.classesText || current.classes;
            current.species = imported.species || current.species;
          });
        });
      }
      return {
        checked: checks.length,
        updated: changes.map(({ member }) => member.id),
        failed: checks.filter(({ error }) => error).map(({ member, error }) => ({ id: member.id, name: member.name, error: error.message || 'Sheet sync failed.' }))
      };
    })();
    healthSyncCache.set(campaignId, { promise, at: Date.now(), result: null });
    try {
      const result = await promise; healthSyncCache.set(campaignId, { promise: null, at: Date.now(), result }); return result;
    } catch (error) { healthSyncCache.delete(campaignId); throw error; }
  }
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, callback) => {
        const campaignId = req.params.campaignId || req.playerSession?.campaignId;
        callback(campaignId ? null : new Error('Campaign is required for uploads.'), campaignId ? store.campaignUploadsDir(campaignId) : undefined);
      },
      filename: (req, file, callback) => callback(null, `${crypto.randomUUID()}${IMAGE_MIME_TYPES.get(file.mimetype) || ''}`)
    }),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, callback) => callback(null, IMAGE_MIME_TYPES.has(file.mimetype))
  });

  app.get('/api/health', (req, res) => res.json({ ok: true }));
  app.get('/api/campaigns', (req, res) => res.json(store.read().campaigns.map((campaign) => campaignSummary(campaign, { includeHidden: auth.isAdmin(req) }))));
  app.get('/api/campaigns/:campaignId/events', (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      const actor = actorForRequest(req, campaign, auth, playerAuth);
      if (!actor) return res.status(401).json({ error: 'Choose your character or sign in as the DM.' });

      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders();
      res.write(`retry: 2000\nevent: ready\ndata: ${JSON.stringify({ campaignId: campaign.id, revision: campaignRevisions.get(campaign.id) || 0 })}\n\n`);

      const clients = liveCampaignClients.get(campaign.id) || new Set();
      clients.add(res);
      liveCampaignClients.set(campaign.id, clients);
      const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
      heartbeat.unref?.();
      req.on('close', () => {
        clearInterval(heartbeat);
        clients.delete(res);
        if (!clients.size) liveCampaignClients.delete(campaign.id);
      });
    } catch (error) { next(error); }
  });
  app.get('/api/campaigns/:campaignId/revision', (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      const actor = actorForRequest(req, campaign, auth, playerAuth);
      if (!actor) return res.status(401).json({ error: 'Choose your character or sign in as the DM.' });
      res.set('Cache-Control', 'no-store').json({ campaignId: campaign.id, revision: campaignRevisions.get(campaign.id) || 0 });
    } catch (error) { next(error); }
  });
  app.get('/api/campaigns/:campaignId', (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      const actor = actorForRequest(req, campaign, auth, playerAuth);
      if (!actor) return res.status(401).json({ error: 'Choose your character or sign in as the DM.' });
      res.json({
        ...publicSnapshot(campaign, { includeHidden: actor.role === 'admin', actorId: actor.role === 'player' ? actor.id : null }),
        revision: campaignRevisions.get(campaign.id) || 0
      });
    } catch (error) { next(error); }
  });
  const syncSheetRoute = async (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      const actor = actorForRequest(req, campaign, auth, playerAuth);
      if (!actor) return res.status(401).json({ error: 'Choose your character or sign in as the DM.' });
      res.json(await syncCampaignSheet(campaign.id));
    } catch (error) { next(error); }
  };
  app.post('/api/campaigns/:campaignId/party/sync-sheet', syncSheetRoute);
  app.post('/api/campaigns/:campaignId/party/sync-health', syncSheetRoute);

  app.get('/api/campaign-access/:campaignId', (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      const unlocked = auth.isAdmin(req) || campaignAccessAuth.isAuthorized(req, campaign);
      res.json({
        campaign: campaignSummary(campaign, { includeHidden: false }),
        locked: !unlocked,
        playerAccessEnabled: Boolean(campaign.playerInviteToken),
        players: unlocked && campaign.playerInviteToken ? campaign.party
          .filter((member) => member.kind === 'player-character' && member.present && !member.archived)
          .sort((a, b) => a.order - b.order)
          .map(({ id, name, avatar, classes, level, species, playerName, tagline }) => ({ id, name, avatar, classes, level, species, playerName, tagline })) : []
      });
    } catch (error) { next(error); }
  });

  const secretAttempts = new Map();
  app.post('/api/campaign-access/:campaignId/unlock', async (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      if (!campaign.secretWordsHash || auth.isAdmin(req)) {
        if (campaign.secretWordsHash) campaignAccessAuth.setCookie(res, campaign);
        return res.json({ unlocked: true });
      }
      const attemptKey = `${req.ip}:${campaign.id}`;
      const now = Date.now();
      const recentAttempts = (secretAttempts.get(attemptKey) || []).filter((at) => now - at < 10 * 60 * 1000);
      if (recentAttempts.length >= 5) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
      if (!await secretWordsMatch(String(req.body.secretWords || ''), campaign.secretWordsHash)) {
        recentAttempts.push(now); secretAttempts.set(attemptKey, recentAttempts);
        return res.status(401).json({ error: 'Those are not the Secret Words.' });
      }
      secretAttempts.delete(attemptKey);
      campaignAccessAuth.setCookie(res, campaign);
      res.json({ unlocked: true });
    } catch (error) { next(error); }
  });

  app.post('/api/campaign-access/:campaignId/select', (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      if (!auth.isAdmin(req) && !campaignAccessAuth.isAuthorized(req, campaign)) {
        throw Object.assign(new Error('Enter the campaign Secret Words first.'), { status: 401 });
      }
      if (!campaign.playerInviteToken) throw Object.assign(new Error('Player access has not been enabled for this campaign.'), { status: 403 });
      const member = campaign.party.find((item) => item.id === req.body.memberId && item.kind === 'player-character' && item.present && !item.archived);
      if (!member) throw Object.assign(new Error('That character is not currently available.'), { status: 404 });
      auth.clearCookie(res);
      playerAuth.setCookie(res, campaign.id, member.id, campaign.playerInviteToken);
      res.json({ campaign: campaignSummary(campaign, { includeHidden: false }), player: member });
    } catch (error) { next(error); }
  });

  app.get('/api/player-invites/:token', (req, res, next) => {
    try {
      const campaign = store.read().campaigns.find((item) => item.playerInviteToken === req.params.token);
      if (!campaign) throw Object.assign(new Error('This player link is invalid or has been replaced.'), { status: 404 });
      res.json({
        campaign: campaignSummary(campaign, { includeHidden: false }),
        players: campaign.party
          .filter((member) => member.kind === 'player-character' && member.present && !member.archived)
          .sort((a, b) => a.order - b.order)
          .map(({ id, name, avatar, classes, level, species, playerName, tagline }) => ({ id, name, avatar, classes, level, species, playerName, tagline }))
      });
    } catch (error) { next(error); }
  });

  app.post('/api/player-invites/:token/select', (req, res, next) => {
    try {
      const data = store.read();
      const campaign = data.campaigns.find((item) => item.playerInviteToken === req.params.token);
      if (!campaign) throw Object.assign(new Error('This player link is invalid or has been replaced.'), { status: 404 });
      const member = campaign.party.find((item) => item.id === req.body.memberId && item.kind === 'player-character' && !item.archived);
      if (!member) throw Object.assign(new Error('That character is not available.'), { status: 404 });
      auth.clearCookie(res);
      playerAuth.setCookie(res, campaign.id, member.id, campaign.playerInviteToken);
      res.json({ campaign: campaignSummary(campaign, { includeHidden: false }), player: member });
    } catch (error) { next(error); }
  });

  app.get('/api/player/session', (req, res) => {
    const session = playerAuth.getSession(req);
    if (!session) return res.json({ authenticated: false });
    const campaign = findCampaign(store.read(), session.campaignId);
    const player = campaign?.party.find((member) => member.id === session.memberId && !member.archived);
    if (!campaign || !player || !campaign.playerInviteToken || session.inviteToken !== campaign.playerInviteToken) return res.json({ authenticated: false });
    res.json({ authenticated: true, campaignId: campaign.id, player, inviteToken: campaign.playerInviteToken });
  });

  app.post('/api/player/logout', (req, res) => { playerAuth.clearCookie(res); res.json({ authenticated: false }); });

  app.patch('/api/player/profile', requireActivePlayer, async (req, res, next) => {
    try {
      let updated;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.playerSession.campaignId);
        if (!campaign.playerInviteToken || req.playerSession.inviteToken !== campaign.playerInviteToken) throw Object.assign(new Error('This player access link has been revoked.'), { status: 401 });
        const index = campaign.party.findIndex((member) => member.id === req.playerSession.memberId && member.kind === 'player-character' && !member.archived);
        if (index < 0) throw Object.assign(new Error('Player character not found.'), { status: 404 });
        const existing = campaign.party[index];
        updated = {
          ...existing,
          name: text(req.body.name, 80, existing.name),
          playerName: text(req.body.playerName, 80, existing.playerName || ''),
          level: Math.max(0, Math.min(30, integer(req.body.level, existing.level ?? null) ?? 0)) || null,
          classes: text(req.body.classes, 120, existing.classes || ''),
          species: text(req.body.species, 80, existing.species || ''),
          tagline: text(req.body.tagline, 180, existing.tagline || ''),
          avatar: avatarUrl(req.body.avatar !== undefined ? req.body.avatar : existing.avatar),
          dndBeyondUrl: externalUrl(req.body.dndBeyondUrl !== undefined ? req.body.dndBeyondUrl : existing.dndBeyondUrl),
          present: boolean(req.body.present, existing.present ?? true),
          updatedAt: new Date().toISOString(),
          audit: [...(existing.audit || []), auditEvent('profile-edited', { id: existing.id, name: existing.name, role: 'player' })]
        };
        if (!updated.name) throw Object.assign(new Error('Character name is required.'), { status: 400 });
        campaign.party[index] = updated;
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.post('/api/player/dndbeyond/import', requireActivePlayer, async (req, res, next) => {
    try { res.json({ character: await importCharacter(req.body.url, options.dndBeyondFetch || fetch) }); } catch (error) { next(error); }
  });

  app.post('/api/player/companions', requireActivePlayer, async (req, res, next) => {
    try {
      const kind = COMPANION_KINDS.has(req.body.kind) ? req.body.kind : 'pet';
      const imported = req.body.dndBeyondUrl ? await importCharacter(req.body.dndBeyondUrl, options.dndBeyondFetch || fetch) : null;
      let created;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.playerSession.campaignId);
        const owner = campaign.party.find((member) => member.id === req.playerSession.memberId && member.kind === 'player-character' && !member.archived);
        if (!owner) throw Object.assign(new Error('Player character not found.'), { status: 404 });
        created = applyCompanionHp(normalizeMember({ ...req.body, kind, ownerId: owner.id, characterSource: imported ? 'dndbeyond' : 'manual', present: true, archived: false }, {}, imported), req.body);
        if (!created.name) throw Object.assign(new Error('Token name is required.'), { status: 400 });
        created.id = crypto.randomUUID(); created.order = campaign.party.reduce((max, item) => Math.max(max, item.order || 0), 0) + 1;
        campaign.party.push(created);
      });
      res.status(201).json(publicMember(created));
    } catch (error) { next(error); }
  });

  app.patch('/api/player/companions/:id', requireActivePlayer, async (req, res, next) => {
    try {
      let updated;
      await store.update(async (draft) => {
        const campaign = requireCampaign(draft, req.playerSession.campaignId);
        const index = campaign.party.findIndex((member) => member.id === req.params.id && COMPANION_KINDS.has(member.kind) && !member.archived);
        if (index < 0) throw Object.assign(new Error('Companion token not found.'), { status: 404 });
        const existing = campaign.party[index];
        if (existing.ownerId !== req.playerSession.memberId) throw Object.assign(new Error('You can only manage your own companion tokens.'), { status: 403 });
        const kind = COMPANION_KINDS.has(req.body.kind) ? req.body.kind : existing.kind;
        const requestedUrl = externalUrl(req.body.dndBeyondUrl !== undefined ? req.body.dndBeyondUrl : existing.dndBeyondUrl);
        const changedSheet = Boolean(requestedUrl && requestedUrl !== existing.dndBeyondUrl);
        const imported = changedSheet || req.body.resyncSheet ? await importCharacter(requestedUrl, options.dndBeyondFetch || fetch) : null;
        const normalizedBody = { ...req.body, kind, ownerId: existing.ownerId, dndBeyondUrl: requestedUrl, characterSource: requestedUrl ? 'dndbeyond' : 'manual', archived: false };
        if (requestedUrl && existing.dndBeyond && !imported) normalizedBody.maxHitPoints = existing.hp?.max || existing.dndBeyond.hitPoints;
        updated = applyCompanionHp(normalizeMember(normalizedBody, existing, imported), req.body);
        if (!updated.name) throw Object.assign(new Error('Token name is required.'), { status: 400 });
        campaign.party[index] = updated;
      });
      res.json(publicMember(updated));
    } catch (error) { next(error); }
  });

  app.delete('/api/player/companions/:id', requireActivePlayer, async (req, res, next) => {
    try {
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.playerSession.campaignId);
        const index = campaign.party.findIndex((member) => member.id === req.params.id && COMPANION_KINDS.has(member.kind));
        if (index < 0) throw Object.assign(new Error('Companion token not found.'), { status: 404 });
        if (campaign.party[index].ownerId !== req.playerSession.memberId) throw Object.assign(new Error('You can only remove your own companion tokens.'), { status: 403 });
        campaign.party.splice(index, 1);
        campaign.party.forEach((member) => { member.bookmarks = (member.bookmarks || []).filter((bookmark) => !(bookmark.section === 'party' && bookmark.id === req.params.id)); });
      });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.put('/api/player/bookmarks/:section/:id', requireActivePlayer, async (req, res, next) => {
    try {
      const section = req.params.section;
      if (!BOOKMARK_SECTIONS.has(section)) throw Object.assign(new Error('Bookmark type not found.'), { status: 404 });
      let bookmarks;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.playerSession.campaignId);
        const player = campaign.party.find((member) => member.id === req.playerSession.memberId && !member.archived);
        const collection = section === 'party' ? campaign.party : campaign[section];
        const target = collection.find((entry) => entry.id === req.params.id && !entry.archived);
        if (!target || (section !== 'party' && target.hiddenFromPlayers)) throw Object.assign(new Error('Bookmark target not found.'), { status: 404 });
        const next = [...(player.bookmarks || []).filter((bookmark) => !(bookmark.section === section && bookmark.id === target.id)), { section, id: target.id, createdAt: new Date().toISOString() }];
        player.bookmarks = next.slice(-100);
        bookmarks = player.bookmarks;
      });
      res.json({ bookmarks });
    } catch (error) { next(error); }
  });

  app.delete('/api/player/bookmarks/:section/:id', requireActivePlayer, async (req, res, next) => {
    try {
      let bookmarks;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.playerSession.campaignId);
        const player = campaign.party.find((member) => member.id === req.playerSession.memberId && !member.archived);
        player.bookmarks = (player.bookmarks || []).filter((bookmark) => !(bookmark.section === req.params.section && bookmark.id === req.params.id));
        bookmarks = player.bookmarks;
      });
      res.json({ bookmarks });
    } catch (error) { next(error); }
  });

  app.patch('/api/campaigns/:campaignId/companions/:id/hp', async (req, res, next) => {
    try {
      let updated;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const actor = actorForRequest(req, campaign, auth, playerAuth);
        if (!actor) throw Object.assign(new Error('Choose your character or sign in as the DM.'), { status: 401 });
        const companion = campaign.party.find((member) => member.id === req.params.id && COMPANION_KINDS.has(member.kind) && !member.archived);
        if (!companion) throw Object.assign(new Error('Companion not found.'), { status: 404 });
        if (actor.role !== 'admin' && companion.ownerId !== actor.id) throw Object.assign(new Error('You can only manage your own companions.'), { status: 403 });
        const maximum = companion.hp?.max || companion.dndBeyond?.hitPoints || null;
        if (!maximum) throw Object.assign(new Error('Set a maximum HP value or link a public D&D Beyond sheet first.'), { status: 400 });
        companion.hp = {
          current: Math.max(0, Math.min(maximum, integer(req.body.current, companion.hp?.current ?? maximum))),
          max: maximum,
          temp: Math.max(0, Math.min(9999, integer(req.body.temp, companion.hp?.temp || 0))),
          updatedAt: new Date().toISOString(), updatedBy: actor.name
        };
        updated = publicMember(companion);
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.post('/api/campaigns/:campaignId/stories', async (req, res, next) => {
    try {
      const now = new Date().toISOString();
      const story = {
        id: crypto.randomUUID(), title: text(req.body.title, 120), summary: text(req.body.summary, 6000),
        author: '', createdAt: now,
        entryType: STORY_TYPES.has(req.body.entryType) ? req.body.entryType : 'event',
        visualSkin: recordSkin(req.body.visualSkin),
        status: THREAD_STATUSES.has(req.body.status) ? req.body.status : 'open',
        tags: tags(req.body.tags), pinned: boolean(req.body.pinned, false),
        linkedNpcIds: Array.isArray(req.body.linkedNpcIds) ? [...new Set(req.body.linkedNpcIds.map((id) => text(id, 80)).filter(Boolean))] : [], linkedRecords: []
      };
      if (!story.title || !story.summary) return res.status(400).json({ error: 'Title and description are required.' });
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const actor = actorForRequest(req, campaign, auth, playerAuth);
        if (!actor) throw Object.assign(new Error('Choose your character or sign in as the DM.'), { status: 401 });
        story.author = actor.name;
        story.authorId = actor.id;
        story.hiddenFromPlayers = actor.role === 'admin' && boolean(req.body.hiddenFromPlayers, false);
        story.audit = [auditEvent('created', actor, now)];
        story.linkedRecords = linkedRecords(req.body.linkedRecords, campaign, 'stories', story.id);
        story.linkedNpcIds = [...new Set([...story.linkedNpcIds, ...linkedNpcIdsForText(story.summary, campaign.npcs)])];
        const npcIds = new Set(campaign.npcs.map((npc) => npc.id));
        if (story.linkedNpcIds.some((id) => !npcIds.has(id))) throw Object.assign(new Error('One of the linked NPCs no longer exists.'), { status: 400 });
        campaign.stories.push(story);
      });
      res.status(201).json(story);
    } catch (error) { next(error); }
  });

  app.post('/api/campaigns/:campaignId/npcs', async (req, res, next) => {
    try {
      const now = new Date().toISOString();
      const npc = { id: crypto.randomUUID(), name: text(req.body.name || req.body.title, 120), summary: text(req.body.summary, 6000), author: '', createdAt: now, updatedAt: now, visualSkin: recordSkin(req.body.visualSkin),
        status: NPC_STATUSES.has(req.body.npcStatus || req.body.status) ? (req.body.npcStatus || req.body.status) : 'unknown',
        location: text(req.body.location, 120), affiliation: text(req.body.affiliation, 120), tags: tags(req.body.tags), pinned: boolean(req.body.pinned, false), linkedRecords: [] };
      if (!npc.name || !npc.summary) return res.status(400).json({ error: 'Name and description are required.' });
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const actor = actorForRequest(req, campaign, auth, playerAuth);
        if (!actor) throw Object.assign(new Error('Choose your character or sign in as the DM.'), { status: 401 });
        npc.author = actor.name;
        npc.authorId = actor.id;
        npc.hiddenFromPlayers = actor.role === 'admin' && boolean(req.body.hiddenFromPlayers, false);
        npc.audit = [auditEvent('created', actor, now)];
        npc.linkedRecords = linkedRecords(req.body.linkedRecords, campaign, 'npcs', npc.id);
        campaign.npcs.push(npc);
      });
      res.status(201).json(npc);
    } catch (error) { next(error); }
  });

  app.patch('/api/campaigns/:campaignId/:section/:id', async (req, res, next) => {
    try {
      const section = req.params.section;
      if (!['stories', 'npcs'].includes(section)) throw Object.assign(new Error('Entry type not found.'), { status: 404 });
      let updated;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const actor = actorForRequest(req, campaign, auth, playerAuth);
        if (!actor) throw Object.assign(new Error('Choose your character or sign in as the DM.'), { status: 401 });
        const entries = campaign[section];
        const index = entries.findIndex((entry) => entry.id === req.params.id);
        if (index < 0) throw Object.assign(new Error(section === 'stories' ? 'Story detail not found.' : 'NPC not found.'), { status: 404 });
        const existing = entries[index];
        if (actor.role !== 'admin' && existing.hiddenFromPlayers) throw Object.assign(new Error('Entry not found.'), { status: 404 });
        const now = new Date().toISOString();
        if (section === 'stories') {
          const summary = text(req.body.summary, 6000, existing.summary);
          const linkedNpcIds = [...new Set([...(existing.linkedNpcIds || []), ...linkedNpcIdsForText(summary, campaign.npcs)])];
          const npcIds = new Set(campaign.npcs.map((npc) => npc.id));
          if (linkedNpcIds.some((id) => !npcIds.has(id))) throw Object.assign(new Error('One of the linked NPCs no longer exists.'), { status: 400 });
          updated = { ...existing, title: text(req.body.title, 120, existing.title), summary, linkedNpcIds, linkedRecords: linkedRecords(req.body.linkedRecords, campaign, 'stories', existing.id, existing.linkedRecords || []),
            entryType: STORY_TYPES.has(req.body.entryType) ? req.body.entryType : (existing.entryType || 'event'),
            visualSkin: recordSkin(req.body.visualSkin, existing.visualSkin || ''),
            status: THREAD_STATUSES.has(req.body.status) ? req.body.status : (existing.status || 'open'),
            tags: tags(req.body.tags, existing.tags || []), pinned: boolean(req.body.pinned, existing.pinned || false) };
          delete updated.occurredOn; delete updated.sessionNumber;
          if (!updated.title || !updated.summary) throw Object.assign(new Error('Title and description are required.'), { status: 400 });
        } else {
          updated = { ...existing, name: text(req.body.name || req.body.title, 120, existing.name), summary: text(req.body.summary, 6000, existing.summary), linkedRecords: linkedRecords(req.body.linkedRecords, campaign, 'npcs', existing.id, existing.linkedRecords || []),
            visualSkin: recordSkin(req.body.visualSkin, existing.visualSkin || ''),
            status: NPC_STATUSES.has(req.body.npcStatus || req.body.status) ? (req.body.npcStatus || req.body.status) : (existing.status || 'unknown'),
            location: text(req.body.location, 120, existing.location || ''), affiliation: text(req.body.affiliation, 120, existing.affiliation || ''),
            tags: tags(req.body.tags, existing.tags || []), pinned: boolean(req.body.pinned, existing.pinned || false) };
          if (!updated.name || !updated.summary) throw Object.assign(new Error('Name and description are required.'), { status: 400 });
        }
        updated.updatedAt = now;
        updated.editedBy = actor.name;
        updated.editedById = actor.id;
        updated.audit = [...(existing.audit || []), auditEvent('edited', actor, now)];
        if (actor.role === 'admin' && isDmAuthored(existing) && typeof req.body.hiddenFromPlayers === 'boolean') {
          const wasHidden = Boolean(existing.hiddenFromPlayers);
          updated.hiddenFromPlayers = req.body.hiddenFromPlayers;
          if (wasHidden !== updated.hiddenFromPlayers) updated.audit.push(auditEvent(updated.hiddenFromPlayers ? 'hidden-from-players' : 'shown-to-players', actor, now));
        }
        entries[index] = updated;
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.delete('/api/campaigns/:campaignId/:section/:id', async (req, res, next) => {
    try {
      const section = req.params.section;
      if (!['stories', 'npcs'].includes(section)) throw Object.assign(new Error('Entry type not found.'), { status: 404 });
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const actor = actorForRequest(req, campaign, auth, playerAuth);
        if (!actor) throw Object.assign(new Error('Choose your character or sign in as the DM.'), { status: 401 });
        const entries = campaign[section];
        const index = entries.findIndex((entry) => entry.id === req.params.id);
        if (index < 0) throw Object.assign(new Error(section === 'stories' ? 'Story detail not found.' : 'NPC not found.'), { status: 404 });
        const entry = entries[index];
        if (actor.role !== 'admin' && entry.hiddenFromPlayers) throw Object.assign(new Error('Entry not found.'), { status: 404 });
        const ownsEntry = entry.authorId === actor.id || (!entry.authorId && entry.author?.toLocaleLowerCase() === actor.name.toLocaleLowerCase());
        if (actor.role !== 'admin' && !ownsEntry) throw Object.assign(new Error('You can only delete entries you created.'), { status: 403 });
        entries.splice(index, 1);
        removeRecordLinks(campaign, section, entry.id);
        if (section === 'npcs') campaign.stories.forEach((story) => { story.linkedNpcIds = (story.linkedNpcIds || []).filter((id) => id !== entry.id); });
      });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/campaigns/:campaignId/:section/:id/visibility', auth.requireAdmin, async (req, res, next) => {
    try {
      const section = req.params.section;
      if (!['stories', 'npcs'].includes(section)) throw Object.assign(new Error('Entry type not found.'), { status: 404 });
      let updated;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const entry = campaign[section].find((item) => item.id === req.params.id);
        if (!entry) throw Object.assign(new Error(section === 'stories' ? 'Story detail not found.' : 'NPC not found.'), { status: 404 });
        if (!isDmAuthored(entry)) throw Object.assign(new Error('Only entries authored by the DM can be hidden from players.'), { status: 403 });
        entry.hiddenFromPlayers = Boolean(req.body.hidden);
        entry.updatedAt = new Date().toISOString();
        entry.audit = [...(entry.audit || []), auditEvent(entry.hiddenFromPlayers ? 'hidden-from-players' : 'shown-to-players', { id: 'admin', name: 'DM', role: 'admin' }, entry.updatedAt)];
        updated = entry;
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.get('/api/admin/session', (req, res) => res.json({ authenticated: auth.isAdmin(req) }));
  app.post('/api/admin/login', (req, res) => {
    if (!auth.passwordMatches(req.body.password || '')) return res.status(401).json({ error: 'Incorrect admin password.' });
    playerAuth.clearCookie(res); auth.setCookie(res); res.json({ authenticated: true });
  });
  app.post('/api/admin/logout', (req, res) => { auth.clearCookie(res); res.json({ authenticated: false }); });

  app.get('/api/admin/backups', auth.requireAdmin, async (req, res, next) => {
    try {
      res.json({ settings: store.backupSettings(), backups: await store.listBackups() });
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/backups/settings', auth.requireAdmin, async (req, res, next) => {
    try {
      const limit = integer(req.body.limit);
      const cadenceHours = integer(req.body.cadenceHours);
      if (limit === null || limit < 1 || limit > 500) return res.status(400).json({ error: 'Keep between 1 and 500 backups per campaign.' });
      if (cadenceHours === null || cadenceHours < 0 || cadenceHours > 720) return res.status(400).json({ error: 'Cadence must be between 0 and 720 hours.' });
      res.json(await store.updateBackupSettings({ limit, cadenceHours }));
    } catch (error) { next(error); }
  });

  app.post('/api/admin/backups', auth.requireAdmin, async (req, res, next) => {
    try { res.status(201).json({ created: await store.createBackup('manual') }); }
    catch (error) { next(error); }
  });

  app.get('/api/admin/backups/:campaignId/:filename', auth.requireAdmin, async (req, res, next) => {
    try {
      const filePath = store.backupPath(req.params.campaignId, req.params.filename);
      if (!filePath) return res.status(404).json({ error: 'Backup not found.' });
      await require('node:fs/promises').access(filePath);
      res.download(filePath, req.params.filename);
    } catch (error) {
      if (error.code === 'ENOENT') return res.status(404).json({ error: 'Backup not found.' });
      next(error);
    }
  });

  app.post('/api/admin/backups/:campaignId/:filename/restore', auth.requireAdmin, async (req, res, next) => {
    try {
      const restored = await store.restoreBackup(req.params.campaignId, req.params.filename);
      res.json({ restored: campaignSummary(restored) });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/campaigns', auth.requireAdmin, async (req, res, next) => {
    try {
      const name = text(req.body.name, 100);
      if (!name) return res.status(400).json({ error: 'Campaign name is required.' });
      const secretWords = text(req.body.secretWords, 200);
      const secretWordsHash = secretWords ? await hashSecretWords(secretWords) : undefined;
      let created;
      await store.update((draft) => {
        const baseSlug = slugify(name);
        let slug = baseSlug; let suffix = 2;
        while (draft.campaigns.some((campaign) => campaign.slug === slug)) slug = `${baseSlug}-${suffix++}`;
        created = {
          id: crypto.randomUUID(), slug, name, subtitle: text(req.body.subtitle, 140, 'The party chronicle'),
          description: text(req.body.description, 800), createdAt: new Date().toISOString(),
          secretWordsHash,
          playerInviteToken: crypto.randomBytes(24).toString('base64url'), party: [], stories: [], npcs: [],
          referenceBook: null, referenceNotes: []
        };
        draft.campaigns.push(created);
      });
      res.status(201).json(campaignSummary(created));
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/campaigns/:campaignId', auth.requireAdmin, async (req, res, next) => {
    try {
      const secretWords = text(req.body.secretWords, 200);
      const secretWordsHash = secretWords ? await hashSecretWords(secretWords) : null;
      let updated;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const name = text(req.body.name, 100, campaign.name);
        if (!name) throw Object.assign(new Error('Campaign name is required.'), { status: 400 });
        campaign.name = name;
        campaign.subtitle = text(req.body.subtitle, 140, campaign.subtitle || '');
        campaign.description = text(req.body.description, 800, campaign.description || '');
        if (boolean(req.body.removeSecretWords, false)) delete campaign.secretWordsHash;
        else if (secretWordsHash) campaign.secretWordsHash = secretWordsHash;
        delete campaign.currentArc; delete campaign.nextSessionAt;
        updated = campaignSummary(campaign);
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/campaigns/:campaignId', auth.requireAdmin, async (req, res, next) => {
    try {
      await store.update((draft) => {
        const index = draft.campaigns.findIndex((campaign) => campaign.id === req.params.campaignId || campaign.slug === req.params.campaignId);
        if (index < 0) throw Object.assign(new Error('Campaign not found.'), { status: 404 });
        draft.campaigns.splice(index, 1);
      });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.get('/api/admin/campaigns/:campaignId/book-workspace', auth.requireAdmin, (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      res.json({
        book: campaign.referenceBook || null,
        notes: (campaign.referenceNotes || []).slice().sort((a, b) => Number(b.pinned) - Number(a.pinned) || new Date(b.updatedAt) - new Date(a.updatedAt))
      });
    } catch (error) { next(error); }
  });

  app.get('/api/admin/campaigns/:campaignId/book-workspace/outline', auth.requireAdmin, async (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      if (!campaign.referenceBook) return res.status(400).json({ error: 'Link a campaign book before recognizing chapters.' });
      const reference = fiveEToolsBookReference(campaign.referenceBook);
      const cacheKey = reference.indexUrl;
      let cached = bookOutlineCache.get(cacheKey);
      if (!cached || cached.expiresAt < Date.now()) {
        const response = await fiveEToolsFetch(reference.indexUrl, { headers: { Accept: 'application/json', 'User-Agent': 'The-Shared-Chronicle/1.0' } });
        if (!response.ok) throw Object.assign(new Error(`5etools chapter index is unavailable (${response.status}).`), { status: 502 });
        cached = { payload: await response.json(), expiresAt: Date.now() + 10 * 60 * 1000 };
        bookOutlineCache.set(cacheKey, cached);
      }
      const entries = Array.isArray(cached.payload?.[reference.kind]) ? cached.payload[reference.kind] : [];
      const requestedId = reference.requestedId.toLowerCase();
      const wantedName = normalizedBookName(campaign.referenceBook.title);
      const matched = entries.find((entry) => `${entry.id || ''}`.toLowerCase() === requestedId)
        || entries.find((entry) => normalizedBookName(entry.name) === wantedName)
        || entries.find((entry) => wantedName.length > 5 && (normalizedBookName(entry.name).includes(wantedName) || wantedName.includes(normalizedBookName(entry.name))));
      if (!matched) return res.status(404).json({ error: 'This title was not found in the 5etools chapter index. Check the book title or link, or use manual shortcuts.' });

      const linkedUrl = new URL(campaign.referenceBook.url);
      linkedUrl.hash = '';
      const baseUrl = linkedUrl.toString();
      const chapters = (matched.contents || []).map((chapter, chapterIndex) => {
        const chapterUrl = `${baseUrl}#${fiveEToolsHash(matched.id)},${chapterIndex}`;
        const occurrences = new Map();
        const sections = (chapter.headers || []).map((header) => {
          const name = typeof header === 'string' ? header : header.header;
          const key = `${name}`.toLowerCase().trim();
          const occurrence = occurrences.get(key) || 0;
          occurrences.set(key, occurrence + 1);
          return { name, depth: typeof header === 'object' ? header.depth || 0 : 0, url: `${chapterUrl},${fiveEToolsHash(key)},${occurrence}` };
        });
        const ordinal = chapter.ordinal?.identifier == null ? '' : `${chapter.ordinal.type === 'appendix' ? 'Appendix ' : 'Chapter '}${chapter.ordinal.identifier}: `;
        return { name: chapter.name, label: `${ordinal}${chapter.name}`, index: chapterIndex, url: chapterUrl, sections };
      });
      res.json({ id: matched.id, title: matched.name, kind: reference.kind, correctedLink: matched.id.toLowerCase() !== requestedId, chapters });
    } catch (error) { next(error); }
  });

  app.put('/api/admin/campaigns/:campaignId/book-workspace/book', auth.requireAdmin, async (req, res, next) => {
    try {
      const title = text(req.body.title, 160);
      if (!title) return res.status(400).json({ error: 'Book title is required.' });
      const url = fiveEToolsUrl(req.body.url, { required: true });
      let book;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const now = new Date().toISOString();
        book = {
          id: campaign.referenceBook?.id || crypto.randomUUID(), title, url,
          createdAt: campaign.referenceBook?.createdAt || now, updatedAt: now
        };
        campaign.referenceBook = book;
        campaign.referenceNotes ||= [];
      });
      res.json(book);
    } catch (error) { next(error); }
  });

  app.post('/api/admin/campaigns/:campaignId/book-workspace/notes', auth.requireAdmin, async (req, res, next) => {
    try {
      let note;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        if (!campaign.referenceBook) throw Object.assign(new Error('Link a campaign book before adding notes.'), { status: 400 });
        const title = text(req.body.title, 160);
        if (!title) throw Object.assign(new Error('Note title is required.'), { status: 400 });
        const now = new Date().toISOString();
        note = {
          id: crypto.randomUUID(), title, body: text(req.body.body, 12000),
          location: text(req.body.location, 240), deepLink: fiveEToolsUrl(req.body.deepLink),
          pinned: boolean(req.body.pinned, false), authorId: 'admin', author: 'DM',
          createdAt: now, updatedAt: now,
          audit: [auditEvent('created', { id: 'admin', name: 'DM', role: 'admin' }, now)]
        };
        campaign.referenceNotes ||= [];
        campaign.referenceNotes.push(note);
      });
      res.status(201).json(note);
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/campaigns/:campaignId/book-workspace/notes/:noteId', auth.requireAdmin, async (req, res, next) => {
    try {
      let updated;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const notes = campaign.referenceNotes || [];
        const index = notes.findIndex((note) => note.id === req.params.noteId);
        if (index < 0) throw Object.assign(new Error('Book note not found.'), { status: 404 });
        const existing = notes[index];
        const title = text(req.body.title, 160, existing.title);
        if (!title) throw Object.assign(new Error('Note title is required.'), { status: 400 });
        const now = new Date().toISOString();
        updated = {
          ...existing, title, body: text(req.body.body, 12000, existing.body || ''),
          location: text(req.body.location, 240, existing.location || ''),
          deepLink: req.body.deepLink === undefined ? existing.deepLink : fiveEToolsUrl(req.body.deepLink),
          pinned: boolean(req.body.pinned, existing.pinned), updatedAt: now,
          audit: [...(existing.audit || []), auditEvent('edited', { id: 'admin', name: 'DM', role: 'admin' }, now)]
        };
        notes[index] = updated;
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/campaigns/:campaignId/book-workspace/notes/:noteId', auth.requireAdmin, async (req, res, next) => {
    try {
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const notes = campaign.referenceNotes || [];
        const index = notes.findIndex((note) => note.id === req.params.noteId);
        if (index < 0) throw Object.assign(new Error('Book note not found.'), { status: 404 });
        notes.splice(index, 1);
      });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.get('/api/admin/campaigns/:campaignId/player-link', auth.requireAdmin, (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      const baseUrl = `${req.protocol}://${req.get('host')}`;
      res.json({ enabled: Boolean(campaign.playerInviteToken), url: campaign.playerInviteToken ? `${baseUrl}/campaign/${campaign.slug}` : '' });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/campaigns/:campaignId/player-link', auth.requireAdmin, async (req, res, next) => {
    try {
      let token;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        delete campaign.playerAccessDisabled;
        if (!campaign.playerInviteToken || req.body.rotate) campaign.playerInviteToken = crypto.randomBytes(24).toString('base64url');
        token = campaign.playerInviteToken;
      });
      const baseUrl = `${req.protocol}://${req.get('host')}`;
      res.json({ enabled: true, url: `${baseUrl}/campaign/${requireCampaign(store.read(), req.params.campaignId).slug}` });
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/campaigns/:campaignId/player-link', auth.requireAdmin, async (req, res, next) => {
    try {
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        delete campaign.playerInviteToken;
        campaign.playerAccessDisabled = true;
      });
      res.json({ enabled: false, url: '' });
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/campaigns/:campaignId/stories/:id', auth.requireAdmin, async (req, res, next) => {
    try {
      let updated;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const index = campaign.stories.findIndex((story) => story.id === req.params.id);
        if (index < 0) throw Object.assign(new Error('Story detail not found.'), { status: 404 });
        const existing = campaign.stories[index];
        const linkedNpcIds = Array.isArray(req.body.linkedNpcIds)
          ? [...new Set(req.body.linkedNpcIds.map((id) => text(id, 80)).filter(Boolean))]
          : existing.linkedNpcIds || [];
        linkedNpcIds.push(...linkedNpcIdsForText(text(req.body.summary, 6000, existing.summary), campaign.npcs));
        const uniqueLinkedNpcIds = [...new Set(linkedNpcIds)];
        const npcIds = new Set(campaign.npcs.map((npc) => npc.id));
        if (uniqueLinkedNpcIds.some((id) => !npcIds.has(id))) throw Object.assign(new Error('One of the linked NPCs no longer exists.'), { status: 400 });
        updated = {
          ...existing,
          title: text(req.body.title, 120, existing.title),
          summary: text(req.body.summary, 6000, existing.summary),
          author: existing.author,
          linkedNpcIds: uniqueLinkedNpcIds,
          linkedRecords: linkedRecords(req.body.linkedRecords, campaign, 'stories', existing.id, existing.linkedRecords || []),
          entryType: STORY_TYPES.has(req.body.entryType) ? req.body.entryType : (existing.entryType || 'event'),
          visualSkin: recordSkin(req.body.visualSkin, existing.visualSkin || ''),
          status: THREAD_STATUSES.has(req.body.status) ? req.body.status : (existing.status || 'open'),
          tags: tags(req.body.tags, existing.tags || []), pinned: boolean(req.body.pinned, existing.pinned || false),
          updatedAt: new Date().toISOString(),
          editedBy: 'DM',
          editedById: 'admin',
          audit: [...(existing.audit || []), auditEvent('edited', { id: 'admin', name: 'DM', role: 'admin' })]
        };
        delete updated.occurredOn; delete updated.sessionNumber;
        if (!updated.title || !updated.summary || !updated.author) throw Object.assign(new Error('Title, description and author are required.'), { status: 400 });
        campaign.stories[index] = updated;
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/campaigns/:campaignId/stories/:id', auth.requireAdmin, async (req, res, next) => {
    try {
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId); const stories = campaign.stories;
        const index = stories.findIndex((story) => story.id === req.params.id);
        if (index < 0) throw Object.assign(new Error('Story detail not found.'), { status: 404 });
        stories.splice(index, 1); removeRecordLinks(campaign, 'stories', req.params.id);
      });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/campaigns/:campaignId/npcs/:id', auth.requireAdmin, async (req, res, next) => {
    try {
      let updated;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const index = campaign.npcs.findIndex((npc) => npc.id === req.params.id);
        if (index < 0) throw Object.assign(new Error('NPC not found.'), { status: 404 });
        const existing = campaign.npcs[index];
        updated = {
          ...existing,
          name: text(req.body.name || req.body.title, 120, existing.name),
          summary: text(req.body.summary, 6000, existing.summary),
          linkedRecords: linkedRecords(req.body.linkedRecords, campaign, 'npcs', existing.id, existing.linkedRecords || []),
          status: NPC_STATUSES.has(req.body.npcStatus || req.body.status) ? (req.body.npcStatus || req.body.status) : (existing.status || 'unknown'),
          location: text(req.body.location, 120, existing.location || ''), affiliation: text(req.body.affiliation, 120, existing.affiliation || ''),
          tags: tags(req.body.tags, existing.tags || []), pinned: boolean(req.body.pinned, existing.pinned || false),
          author: existing.author,
          updatedAt: new Date().toISOString(),
          editedBy: 'DM',
          editedById: 'admin',
          audit: [...(existing.audit || []), auditEvent('edited', { id: 'admin', name: 'DM', role: 'admin' })]
        };
        if (!updated.name || !updated.summary || !updated.author) throw Object.assign(new Error('Name, description and author are required.'), { status: 400 });
        campaign.npcs[index] = updated;
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/campaigns/:campaignId/npcs/:id', auth.requireAdmin, async (req, res, next) => {
    try {
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const index = campaign.npcs.findIndex((npc) => npc.id === req.params.id);
        if (index < 0) throw Object.assign(new Error('NPC not found.'), { status: 404 });
        campaign.npcs.splice(index, 1);
        removeRecordLinks(campaign, 'npcs', req.params.id);
        campaign.stories.forEach((story) => {
          story.linkedNpcIds = (story.linkedNpcIds || []).filter((id) => id !== req.params.id);
        });
      });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/dndbeyond/import', auth.requireAdmin, async (req, res, next) => {
    try { res.json({ character: await importCharacter(req.body.url, options.dndBeyondFetch || fetch) }); } catch (error) { next(error); }
  });

  app.get('/api/admin/campaigns/:campaignId/party', auth.requireAdmin, (req, res, next) => {
    try { res.json(requireCampaign(store.read(), req.params.campaignId).party.slice().sort((a, b) => a.order - b.order).map(({ bookmarks, ...member }) => member)); } catch (error) { next(error); }
  });

  app.post('/api/admin/campaigns/:campaignId/party', auth.requireAdmin, async (req, res, next) => {
    try {
      const kind = MEMBER_KINDS.has(req.body.kind) ? req.body.kind : 'player-character';
      const imported = await resolveCharacterImport(kind, req.body, null, options.dndBeyondFetch || fetch);
      const member = normalizeMember(req.body, {}, imported);
      if (!member.name) return res.status(400).json({ error: 'Name is required.' });
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        validateOwner(campaign.party, member.ownerId);
        member.id = crypto.randomUUID();
        member.order = campaign.party.reduce((max, item) => Math.max(max, item.order || 0), 0) + 1;
        campaign.party.push(member);
      });
      res.status(201).json(member);
    } catch (error) { next(error); }
  });

  app.post('/api/admin/campaigns/:campaignId/party/resync', auth.requireAdmin, async (req, res, next) => {
    try {
      const campaign = requireCampaign(store.read(), req.params.campaignId);
      const targets = campaign.party.filter((member) => SHEET_KINDS.has(member.kind) && member.characterSource === 'dndbeyond' && member.dndBeyondUrl && !member.archived);
      const results = await Promise.all(targets.map(async (member) => {
        try { return { member, imported: await importCharacter(member.dndBeyondUrl, options.dndBeyondFetch || fetch) }; }
        catch (error) { return { member, error }; }
      }));
      const successes = results.filter((result) => result.imported);
      if (successes.length) {
        await store.update((draft) => {
          const currentCampaign = requireCampaign(draft, req.params.campaignId);
          successes.forEach(({ member, imported }) => {
            const index = currentCampaign.party.findIndex((item) => item.id === member.id);
            if (index >= 0) currentCampaign.party[index] = normalizeMember({}, currentCampaign.party[index], imported);
          });
        });
      }
      res.json({
        updated: successes.map(({ member }) => member.id),
        failed: results.filter((result) => result.error).map(({ member, error }) => ({ id: member.id, name: member.name, error: error.message || 'Import failed.' }))
      });
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/campaigns/:campaignId/party/:id', auth.requireAdmin, async (req, res, next) => {
    try {
      let updated;
      await store.update(async (draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const index = campaign.party.findIndex((member) => member.id === req.params.id);
        if (index < 0) throw Object.assign(new Error('Party member not found.'), { status: 404 });
        const existing = campaign.party[index];
        const kind = MEMBER_KINDS.has(req.body.kind) ? req.body.kind : existing.kind;
        const imported = await resolveCharacterImport(kind, req.body, existing, options.dndBeyondFetch || fetch);
        updated = normalizeMember(req.body, existing, imported);
        validateOwner(campaign.party, updated.ownerId);
        campaign.party[index] = updated;
      });
      res.json(updated);
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/campaigns/:campaignId/party/:id', auth.requireAdmin, async (req, res, next) => {
    try {
      let removed;
      await store.update((draft) => {
        const campaign = requireCampaign(draft, req.params.campaignId);
        const member = campaign.party.find((item) => item.id === req.params.id);
        if (!member) throw Object.assign(new Error('Party member not found.'), { status: 404 });
        const removedIds = new Set([member.id, ...campaign.party.filter((item) => item.ownerId === member.id).map((item) => item.id)]);
        removed = campaign.party.filter((item) => removedIds.has(item.id));
        campaign.party = campaign.party.filter((item) => !removedIds.has(item.id));
      });
      res.json({ ok: true, removed: removed.map(({ id, name, kind }) => ({ id, name, kind })) });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/campaigns/:campaignId/party/reorder', auth.requireAdmin, async (req, res, next) => {
    try {
      const orderedIds = Array.isArray(req.body.orderedIds) ? req.body.orderedIds : [];
      await store.update((draft) => {
        const party = requireCampaign(draft, req.params.campaignId).party;
        const known = new Set(party.map((member) => member.id));
        if (orderedIds.length !== known.size || orderedIds.some((id) => !known.has(id))) throw Object.assign(new Error('Reorder list must contain every party member exactly once.'), { status: 400 });
        const positions = new Map(orderedIds.map((id, index) => [id, index + 1]));
        party.forEach((member) => { member.order = positions.get(member.id); });
      });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/campaigns/:campaignId/upload', auth.requireAdmin, async (req, res, next) => {
    try { requireCampaign(store.read(), req.params.campaignId); await store.ensureCampaignDirectories(req.params.campaignId); next(); }
    catch (error) { next(error); }
  }, upload.single('avatar'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Choose a JPG, PNG, WEBP or GIF image.' });
    res.status(201).json({ url: `/campaign-uploads/${encodeURIComponent(req.params.campaignId)}/${encodeURIComponent(req.file.filename)}` });
  });

  app.post('/api/player/upload', requireActivePlayer, async (req, res, next) => {
    try { await store.ensureCampaignDirectories(req.playerSession.campaignId); next(); } catch (error) { next(error); }
  }, upload.single('avatar'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Choose a JPG, PNG, WEBP or GIF image.' });
    res.status(201).json({ url: `/campaign-uploads/${encodeURIComponent(req.playerSession.campaignId)}/${encodeURIComponent(req.file.filename)}` });
  });

  app.get('/campaign-uploads/:campaignId/:filename', (req, res, next) => {
    const filename = path.basename(req.params.filename);
    if (filename !== req.params.filename || !/^[a-f0-9-]+\.(?:jpg|png|webp|gif)$/i.test(filename)) return res.status(404).end();
    res.sendFile(filename, { root: store.campaignUploadsDir(req.params.campaignId), maxAge: '7d' }, (error) => {
      if (error && !res.headersSent) next(Object.assign(error, { status: error.status || 404 }));
    });
  });
  app.use('/uploads', express.static(uploadDir, { fallthrough: false, maxAge: '7d' }));
  app.use('/ui', express.static(path.join(ROOT, 'ui'), { fallthrough: false, maxAge: '7d' }));
  app.use(express.static(path.join(ROOT, 'public')));
  app.get(/.*/, (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));
  app.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'Image is larger than 5 MB.' : error.message });
    if (!error.status || error.status >= 500) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : (isProduction ? 'Something went wrong.' : error.message || 'Something went wrong.') });
  });
  return { app, store };
}

function validateOwner(party, ownerId) {
  if (ownerId && !party.some((member) => member.id === ownerId && !COMPANION_KINDS.has(member.kind))) {
    throw Object.assign(new Error('Selected owner does not exist.'), { status: 400 });
  }
}

function linkedNpcIdsForText(summary, npcs) {
  const value = String(summary || '');
  return npcs.filter((npc) => {
    return npcNameAliases(npc.name).some((alias) => {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(value);
    });
  }).map((npc) => npc.id);
}

function npcNameAliases(name) {
  const fullName = String(name || '').trim();
  const ignored = new Set(['the', 'and', 'von', 'van', 'de', 'of']);
  const parts = fullName.split(/\s+/).filter((part) => part.length >= 3 && !ignored.has(part.toLowerCase()));
  return [...new Set([fullName, ...parts].filter((part) => part.length >= 3))].sort((a, b) => b.length - a.length);
}

async function resolveCharacterImport(kind, body, existing, fetchImpl) {
  if (!SHEET_KINDS.has(kind)) return null;
  if (body.characterSource === 'manual') return null;
  if (!body.dndBeyondUrl && !existing?.dndBeyondUrl) return null;
  if (existing?.dndBeyond && !body.forcePublicImport) return null;
  const imported = await importCharacter(body.dndBeyondUrl || existing?.dndBeyondUrl, fetchImpl);
  if (CHARACTER_KINDS.has(kind) && imported.sourceType === 'monster') {
    throw Object.assign(new Error('Monster stat blocks can only be linked to pets, minions, familiars or companions.'), { status: 400 });
  }
  return imported;
}

module.exports = {
  CHARACTER_KINDS, COMPANION_KINDS, MEMBER_KINDS, SHEET_KINDS, campaignSummary, createApp,
  normalizeMember, publicSnapshot
};
