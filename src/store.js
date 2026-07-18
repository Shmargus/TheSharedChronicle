const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');

const STORE_VERSION = 3;
const DEFAULT_BACKUP_LIMIT = 50;
const DEFAULT_BACKUP_CADENCE_HOURS = 24;

function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function clone(value) {
  return structuredClone(value);
}

function slugify(value) {
  return String(value || 'campaign')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 70) || 'campaign';
}

function migrateLegacyData(data) {
  if (Array.isArray(data?.campaigns)) return { data, migrated: false };

  const legacyCampaign = data?.campaign && typeof data.campaign === 'object' ? data.campaign : {};
  const notes = Array.isArray(data?.notes) ? data.notes : [];
  const now = new Date().toISOString();
  const campaign = {
    id: crypto.randomUUID(),
    slug: slugify(legacyCampaign.name || 'The Shared Chronicle'),
    name: String(legacyCampaign.name || 'The Shared Chronicle'),
    subtitle: String(legacyCampaign.subtitle || 'The party chronicle'),
    description: String(legacyCampaign.description || ''),
    createdAt: now,
    party: Array.isArray(data?.party) ? data.party : [],
    stories: notes.filter((note) => note.type !== 'npc').map((note) => ({
      ...note,
      type: undefined,
      linkedNpcIds: Array.isArray(note.linkedNpcIds) ? note.linkedNpcIds : []
    })),
    npcs: notes.filter((note) => note.type === 'npc').map((note) => ({
      id: note.id || crypto.randomUUID(),
      name: note.title || 'Unnamed NPC',
      summary: note.summary || '',
      author: note.author || 'Unknown',
      createdAt: note.createdAt || now,
      updatedAt: note.createdAt || now
    })),
    referenceBook: null,
    referenceNotes: []
  };

  campaign.stories.forEach((story) => { delete story.type; });
  return { data: { version: 2, campaigns: [campaign] }, migrated: true };
}

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
}

async function exists(filePath) {
  try { await fs.access(filePath); return true; } catch { return false; }
}

async function writeJsonAtomic(filePath, value) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, filePath);
}

class JsonStore extends EventEmitter {
  constructor({ dataDir, uploadDir, seedPath, backupLimit = DEFAULT_BACKUP_LIMIT, backupCadenceHours = DEFAULT_BACKUP_CADENCE_HOURS }) {
    super();
    this.dataDir = path.resolve(dataDir);
    this.legacyUploadDir = path.resolve(uploadDir);
    this.uploadDir = this.legacyUploadDir;
    this.campaignsDir = path.join(this.dataDir, 'campaigns');
    this.archivedCampaignsDir = path.join(this.dataDir, 'archived-campaigns');
    this.migrationBackupDir = path.join(this.dataDir, 'migration-backups');
    this.indexPath = path.join(this.dataDir, 'index.json');
    this.filePath = this.indexPath;
    this.legacyFilePath = path.join(this.dataDir, 'campaign-data.json');
    this.seedPath = path.resolve(seedPath);
    this.initialBackupLimit = boundedInteger(backupLimit, DEFAULT_BACKUP_LIMIT, 1, 500);
    this.initialBackupCadenceHours = boundedInteger(backupCadenceHours, DEFAULT_BACKUP_CADENCE_HOURS, 0, 720);
    this.index = null;
    this.data = null;
    this.writeQueue = Promise.resolve();
  }

  campaignDir(campaignId) {
    return path.join(this.campaignsDir, String(campaignId));
  }

  campaignFilePath(campaignId) {
    return path.join(this.campaignDir(campaignId), 'campaign.json');
  }

  campaignBackupDir(campaignId) {
    return path.join(this.campaignDir(campaignId), 'backups');
  }

  campaignUploadsDir(campaignId) {
    return path.join(this.campaignDir(campaignId), 'uploads');
  }

  async ensureCampaignDirectories(campaignId) {
    await Promise.all([
      fs.mkdir(this.campaignDir(campaignId), { recursive: true }),
      fs.mkdir(this.campaignBackupDir(campaignId), { recursive: true }),
      fs.mkdir(this.campaignUploadsDir(campaignId), { recursive: true })
    ]);
    return this.campaignUploadsDir(campaignId);
  }

  defaultIndex(campaignIds = []) {
    return {
      version: STORE_VERSION,
      campaignIds,
      backup: {
        limit: this.initialBackupLimit,
        cadenceHours: this.initialBackupCadenceHours,
        lastScheduledAt: null
      }
    };
  }

  normalizeIndex(index) {
    return {
      version: STORE_VERSION,
      campaignIds: Array.isArray(index?.campaignIds) ? [...new Set(index.campaignIds.map(String))] : [],
      backup: {
        limit: boundedInteger(index?.backup?.limit, this.initialBackupLimit, 1, 500),
        cadenceHours: boundedInteger(index?.backup?.cadenceHours, this.initialBackupCadenceHours, 0, 720),
        lastScheduledAt: index?.backup?.lastScheduledAt || null
      }
    };
  }

  async init() {
    await Promise.all([
      fs.mkdir(this.dataDir, { recursive: true }),
      fs.mkdir(this.legacyUploadDir, { recursive: true }),
      fs.mkdir(this.campaignsDir, { recursive: true }),
      fs.mkdir(this.archivedCampaignsDir, { recursive: true }),
      fs.mkdir(this.migrationBackupDir, { recursive: true })
    ]);

    if (await exists(this.indexPath)) await this.loadLayout();
    else await this.migrateToCampaignLayout();
    return this;
  }

  async loadLayout() {
    this.index = this.normalizeIndex(JSON.parse(await fs.readFile(this.indexPath, 'utf8')));
    const campaigns = [];
    for (const campaignId of this.index.campaignIds) {
      const filePath = this.campaignFilePath(campaignId);
      if (!await exists(filePath)) throw new Error(`Campaign data is missing for ${campaignId}. Expected ${filePath}.`);
      campaigns.push(JSON.parse(await fs.readFile(filePath, 'utf8')));
      await this.ensureCampaignDirectories(campaignId);
    }
    this.data = { version: STORE_VERSION, campaigns };
    this.validate(this.data);
  }

  async migrateToCampaignLayout() {
    const sourcePath = await exists(this.legacyFilePath) ? this.legacyFilePath : this.seedPath;
    const raw = await fs.readFile(sourcePath, 'utf8');
    const migration = migrateLegacyData(JSON.parse(raw));
    const data = { version: STORE_VERSION, campaigns: migration.data.campaigns || [] };
    this.validate(data);

    if (sourcePath === this.legacyFilePath) {
      const backupName = `campaign-data-before-folder-migration-${timestampForFile()}.json`;
      await fs.copyFile(this.legacyFilePath, path.join(this.migrationBackupDir, backupName));
    }

    for (const campaign of data.campaigns) {
      await this.ensureCampaignDirectories(campaign.id);
      const migratedCampaign = await this.migrateUploadReferences(campaign);
      await writeJsonAtomic(this.campaignFilePath(campaign.id), migratedCampaign);
    }
    this.index = this.defaultIndex(data.campaigns.map((campaign) => campaign.id));
    await writeJsonAtomic(this.indexPath, this.index);
    await this.loadLayout();
  }

  async migrateUploadReferences(value, campaignId = value?.id) {
    if (typeof value === 'string') {
      const match = value.match(/^\/uploads\/([^/?#]+)$/);
      if (!match || !campaignId) return value;
      const filename = path.basename(match[1]);
      const source = path.join(this.legacyUploadDir, filename);
      if (!await exists(source)) return value;
      const destination = path.join(this.campaignUploadsDir(campaignId), filename);
      if (!await exists(destination)) await fs.copyFile(source, destination);
      return `/campaign-uploads/${encodeURIComponent(campaignId)}/${encodeURIComponent(filename)}`;
    }
    if (Array.isArray(value)) return Promise.all(value.map((item) => this.migrateUploadReferences(item, campaignId)));
    if (value && typeof value === 'object') {
      const result = {};
      for (const [key, item] of Object.entries(value)) result[key] = await this.migrateUploadReferences(item, campaignId);
      return result;
    }
    return value;
  }

  validate(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.campaigns)) {
      throw new Error('Campaign storage must contain a campaigns array.');
    }
    const ids = new Set();
    data.campaigns.forEach((campaign) => {
      if (!campaign || !campaign.id || !campaign.name) throw new Error('Every campaign needs an id and name.');
      if (ids.has(campaign.id)) throw new Error(`Duplicate campaign id: ${campaign.id}.`);
      ids.add(campaign.id);
      if (!Array.isArray(campaign.party) || !Array.isArray(campaign.stories) || !Array.isArray(campaign.npcs)) {
        throw new Error(`Campaign ${campaign.name} must contain party, stories and npcs arrays.`);
      }
    });
  }

  read() {
    if (!this.data) throw new Error('Store has not been initialized.');
    return clone(this.data);
  }

  backupSettings() {
    return clone(this.index.backup);
  }

  async updateBackupSettings({ limit, cadenceHours }) {
    const operation = this.writeQueue.then(async () => {
      this.index.backup.limit = boundedInteger(limit, this.index.backup.limit, 1, 500);
      this.index.backup.cadenceHours = boundedInteger(cadenceHours, this.index.backup.cadenceHours, 0, 720);
      await writeJsonAtomic(this.indexPath, this.index);
      await this.pruneAllBackups();
      return this.backupSettings();
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  async update(mutator) {
    const operation = this.writeQueue.then(async () => {
      const previous = this.data;
      const draft = clone(this.data);
      const result = await mutator(draft);
      draft.version = STORE_VERSION;
      this.validate(draft);
      const changedCampaignIds = await this.persist(draft, previous);
      this.data = draft;
      if (changedCampaignIds.length) this.emit('update', { changedCampaignIds });
      return result;
    });

    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  async persist(nextData, previousData = this.data) {
    const previousCampaigns = new Map((previousData?.campaigns || []).map((campaign) => [campaign.id, campaign]));
    const currentCampaigns = new Map(nextData.campaigns.map((campaign) => [campaign.id, campaign]));
    const changedCampaignIds = [...new Set([...previousCampaigns.keys(), ...currentCampaigns.keys()])]
      .filter((id) => JSON.stringify(previousCampaigns.get(id)) !== JSON.stringify(currentCampaigns.get(id)));

    for (const campaignId of changedCampaignIds) {
      const current = currentCampaigns.get(campaignId);
      const previous = previousCampaigns.get(campaignId);
      if (current) {
        await this.ensureCampaignDirectories(campaignId);
        if (previous && await exists(this.campaignFilePath(campaignId))) await this.backupCampaign(campaignId, 'change');
        await writeJsonAtomic(this.campaignFilePath(campaignId), current);
      }
    }

    this.index.campaignIds = nextData.campaigns.map((campaign) => campaign.id);
    await writeJsonAtomic(this.indexPath, this.index);

    for (const campaignId of changedCampaignIds) {
      if (currentCampaigns.has(campaignId) || !previousCampaigns.has(campaignId)) continue;
      const source = this.campaignDir(campaignId);
      if (!await exists(source)) continue;
      const destination = path.join(this.archivedCampaignsDir, `${campaignId}-${timestampForFile()}`);
      await fs.rename(source, destination);
    }
    await this.pruneAllBackups();
    return changedCampaignIds;
  }

  async backupCampaign(campaignId, reason = 'manual') {
    const source = this.campaignFilePath(campaignId);
    if (!await exists(source)) return null;
    await fs.mkdir(this.campaignBackupDir(campaignId), { recursive: true });
    const safeReason = String(reason).replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
    const filename = `campaign-${timestampForFile()}-${safeReason}-${crypto.randomBytes(3).toString('hex')}.json`;
    const destination = path.join(this.campaignBackupDir(campaignId), filename);
    await fs.copyFile(source, destination);
    return filename;
  }

  async createBackup(reason = 'manual') {
    const operation = this.writeQueue.then(async () => {
      const created = [];
      for (const campaign of this.data.campaigns) {
        const filename = await this.backupCampaign(campaign.id, reason);
        if (filename) created.push({ campaignId: campaign.id, campaignName: campaign.name, filename });
      }
      if (reason === 'scheduled') {
        this.index.backup.lastScheduledAt = new Date().toISOString();
        await writeJsonAtomic(this.indexPath, this.index);
      }
      await this.pruneAllBackups();
      return created;
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  async runScheduledBackupIfDue(now = new Date()) {
    const { cadenceHours, lastScheduledAt } = this.index.backup;
    if (!cadenceHours || !this.data.campaigns.length) return [];
    const last = lastScheduledAt ? new Date(lastScheduledAt).getTime() : 0;
    if (now.getTime() - last < cadenceHours * 60 * 60 * 1000) return [];
    return this.createBackup('scheduled');
  }

  async listBackups() {
    const records = [];
    for (const campaign of this.data.campaigns) {
      const backupDir = this.campaignBackupDir(campaign.id);
      const entries = await fs.readdir(backupDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !/^campaign-[a-zA-Z0-9.-]+\.json$/.test(entry.name)) continue;
        const stat = await fs.stat(path.join(backupDir, entry.name));
        records.push({
          campaignId: campaign.id,
          campaignName: campaign.name,
          filename: entry.name,
          size: stat.size,
          createdAt: stat.mtime.toISOString()
        });
      }
    }
    return records.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  async pruneAllBackups() {
    await Promise.all(this.data.campaigns.map((campaign) => this.pruneBackups(campaign.id)));
  }

  async pruneBackups(campaignId) {
    const backupDir = this.campaignBackupDir(campaignId);
    const entries = await fs.readdir(backupDir, { withFileTypes: true }).catch(() => []);
    const backups = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    await Promise.all(backups.slice(this.index.backup.limit).map((name) => fs.unlink(path.join(backupDir, name))));
  }

  backupPath(campaignId, filename) {
    if (!this.index.campaignIds.includes(campaignId) || !/^campaign-[a-zA-Z0-9.-]+\.json$/.test(filename)) return null;
    return path.join(this.campaignBackupDir(campaignId), filename);
  }

  async restoreBackup(campaignId, filename) {
    const filePath = this.backupPath(campaignId, filename);
    if (!filePath) throw Object.assign(new Error('Backup not found.'), { status: 404 });

    let restored;
    try {
      restored = JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') throw Object.assign(new Error('Backup not found.'), { status: 404 });
      throw Object.assign(new Error('The backup file is not valid campaign data.'), { status: 400 });
    }
    if (restored?.id !== campaignId) throw Object.assign(new Error('This backup belongs to a different campaign.'), { status: 400 });

    const validationDraft = this.read();
    const validationIndex = validationDraft.campaigns.findIndex((campaign) => campaign.id === campaignId);
    if (validationIndex < 0) throw Object.assign(new Error('Campaign not found.'), { status: 404 });
    validationDraft.campaigns[validationIndex] = clone(restored);
    try { this.validate(validationDraft); }
    catch { throw Object.assign(new Error('The backup file is not valid campaign data.'), { status: 400 }); }

    return this.update((draft) => {
      const index = draft.campaigns.findIndex((campaign) => campaign.id === campaignId);
      if (index < 0) throw Object.assign(new Error('Campaign not found.'), { status: 404 });
      draft.campaigns[index] = clone(restored);
      return clone(restored);
    });
  }
}

module.exports = { JsonStore, STORE_VERSION, migrateLegacyData, slugify, timestampForFile };
