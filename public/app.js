const COLLAPSED_ENTRIES_STORAGE_KEY = 'shared-chronicle:collapsed-entries:v1';

function readCollapsedEntries() {
  try {
    const stored = JSON.parse(localStorage.getItem(COLLAPSED_ENTRIES_STORAGE_KEY) || '[]');
    return new Set(Array.isArray(stored) ? stored.filter((key) => typeof key === 'string').slice(-1000) : []);
  } catch { return new Set(); }
}

const state = {
  campaigns: [], campaign: null, party: [], stories: [], npcs: [], bookmarks: [], section: 'stories', mode: 'chronicle', currentMember: null,
  adminParty: [], currentImport: null, isAdmin: false, playerSession: null,
  playerInviteToken: '', pendingAdminAction: null, pendingCampaignIdentifier: '',
  bookWorkspace: { book: null, notes: [] }, bookOutline: null,
  backupAdmin: { settings: null, backups: [] },
  collapsedEntries: readCollapsedEntries(),
  liveEvents: null, liveCampaignId: '', liveRevision: -1, livePollTimer: null, healthSyncTimer: null, liveRefreshTimer: null, liveRefreshInFlight: false, liveRefreshQueued: false
};

const companionKinds = new Set(['pet', 'minion', 'familiar', 'companion']);
const kindLabels = {
  'player-character': 'Player character', guest: 'Guest character', pet: 'Pet',
  minion: 'Minion', familiar: 'Familiar', companion: 'Companion'
};
const entryTypeDisplay = {
  event: { glyph: '✦', label: 'Story' }, quest: { glyph: '⚑', label: 'Quest' }, clue: { glyph: '◆', label: 'Clue' },
  location: { glyph: '⌖', label: 'Location' }, lore: { glyph: '✧', label: 'Lore' }, note: { glyph: '•', label: 'Note' }
};
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: options.body instanceof FormData ? options.headers : { 'Content-Type': 'application/json', ...options.headers }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload;
}

function formatDate(value) {
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Amsterdam' }).format(new Date(value));
}

function initials(name = '?') {
  return name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase();
}

function formatClassLevel(member) {
  const details = [];
  if (member.level) details.push(`Level ${member.level}`);
  if (member.species) details.push(member.species);
  return details.join(' · ') || kindLabels[member.kind] || 'Adventurer';
}

function signedValue(value) {
  const number = Number(value) || 0;
  return `${number >= 0 ? '+' : ''}${number}`;
}

function avatar(member, className = '') {
  const wrap = make('span', `avatar-shell ${className}`.trim());
  wrap.append(make('span', 'avatar-fallback', initials(member.name)));
  if (member.avatar) {
    const image = new Image(); image.src = member.avatar; image.alt = '';
    image.addEventListener('load', () => wrap.append(image));
  }
  return wrap;
}

function dmAvatar() {
  const wrap = make('span', 'avatar-shell author-avatar dm-avatar');
  wrap.title = 'Dungeon Master';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const outer = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  outer.setAttribute('d', 'M12 2.4 20.7 8.7 17.4 19.6H6.6L3.3 8.7 12 2.4Z');
  const facets = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  facets.setAttribute('d', 'm12 2.4-3.5 6.3L12 15l3.5-6.3L12 2.4ZM3.3 8.7h5.2m7 0h5.2M6.6 19.6 12 15l5.4 4.6');
  svg.append(outer, facets); wrap.append(svg); return wrap;
}

function showToast(message, isError = false) {
  const toast = $('#toast'); toast.textContent = message;
  toast.classList.toggle('is-error', isError); toast.classList.add('is-visible');
  clearTimeout(showToast.timeout); showToast.timeout = setTimeout(() => toast.classList.remove('is-visible'), 3400);
}

function setSyncStatus(status, label) {
  const element = $('#sync-status'); if (!element) return; element.className = `sync-status is-${status}`; $('span', element).textContent = label;
}

function showLanding(push = true) {
  disconnectCampaignEvents();
  state.campaign = null;
  $('#book-workspace-view').classList.add('is-hidden');
  $('#campaign-view').classList.add('is-hidden');
  $('#player-landing-view').classList.add('is-hidden');
  $('#landing-view').classList.remove('is-hidden');
  document.title = 'The Shared Chronicle';
  if (push && location.pathname !== '/') history.pushState({}, '', '/');
  loadCampaigns().catch((error) => showToast(error.message, true));
}

async function loadCampaigns() {
  const [campaigns, session] = await Promise.all([api('/api/campaigns'), api('/api/admin/session')]);
  state.campaigns = campaigns;
  state.isAdmin = session.authenticated;
  $('#landing-admin-button').textContent = state.isAdmin ? 'Admin controls' : 'Admin';
  renderCampaigns();
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderBackupAdmin() {
  const { settings, backups } = state.backupAdmin;
  const form = $('#backup-settings-form');
  form.elements.limit.value = settings.limit;
  form.elements.cadenceHours.value = String(settings.cadenceHours);
  $('#backup-schedule-status').textContent = settings.cadenceHours
    ? `Automatic backups run every ${settings.cadenceHours === 1 ? 'hour' : `${settings.cadenceHours} hours`}. Last scheduled backup: ${settings.lastScheduledAt ? formatDate(settings.lastScheduledAt) : 'not yet run'}.`
    : 'Scheduled backups are disabled. Backups before changes and manual backups remain active.';
  const list = $('#backup-file-list'); list.replaceChildren();
  if (!backups.length) {
    const empty = make('div', 'empty-state compact-empty'); empty.append(make('h3', '', 'No backup files yet'), make('p', '', 'Use “Back up now” to create the first campaign snapshots.')); list.append(empty); return;
  }
  backups.slice(0, 100).forEach((backup) => {
    const row = make('div', 'backup-file'); const copy = make('div', 'backup-file-copy');
    copy.append(make('strong', '', backup.campaignName), make('small', '', `${formatDate(backup.createdAt)} · ${formatFileSize(backup.size)} · ${backup.filename}`));
    const actions = make('div', 'backup-file-actions');
    const restore = make('button', 'button button-danger small-button', 'Restore'); restore.type = 'button';
    restore.addEventListener('click', () => restoreBackup(backup, restore));
    const download = make('a', 'button button-ghost small-button', 'Download');
    download.href = `/api/admin/backups/${encodeURIComponent(backup.campaignId)}/${encodeURIComponent(backup.filename)}`;
    actions.append(restore, download); row.append(copy, actions); list.append(row);
  });
}

async function restoreBackup(backup, button) {
  const warning = `Restore “${backup.campaignName}” from ${formatDate(backup.createdAt)}?\n\nThis replaces the campaign's current content. A safety backup of the current campaign will be created first.`;
  if (!window.confirm(warning)) return;
  const typedName = window.prompt(`Type the campaign name to confirm the restore:\n\n${backup.campaignName}`);
  if (typedName === null) return;
  if (typedName.trim() !== backup.campaignName) {
    showToast('Restore cancelled: the campaign name did not match.', true); return;
  }
  button.disabled = true; $('#backup-settings-error').textContent = '';
  try {
    await api(`/api/admin/backups/${encodeURIComponent(backup.campaignId)}/${encodeURIComponent(backup.filename)}/restore`, { method: 'POST', body: '{}' });
    state.backupAdmin = await api('/api/admin/backups'); renderBackupAdmin(); await loadCampaigns();
    showToast(`${backup.campaignName} restored. A safety backup was created first.`);
  } catch (error) { $('#backup-settings-error').textContent = error.message; }
  finally { button.disabled = false; }
}

async function openBackupAdmin() {
  state.backupAdmin = await api('/api/admin/backups');
  $('#backup-settings-error').textContent = '';
  renderBackupAdmin(); $('#backup-admin-dialog').showModal();
}

function renderCampaigns() {
  const grid = $('#campaign-grid'); grid.replaceChildren();
  $('#campaign-count').textContent = `${state.campaigns.length} ${state.campaigns.length === 1 ? 'campaign' : 'campaigns'}`;
  if (!state.campaigns.length) {
    const empty = make('div', 'empty-state campaign-empty');
    empty.append(make('span', 'empty-glyph', '✦'), make('h3', '', 'No campaigns yet'), make('p', '', 'Create the first chronicle for your group.'));
    grid.append(empty); return;
  }
  state.campaigns.forEach((campaign, index) => {
    const card = make('article', 'campaign-card'); card.tabIndex = 0; card.style.setProperty('--delay', `${index * 60}ms`);
    const top = make('div', 'campaign-card-top');
    top.append(make('span', 'campaign-sigil', initials(campaign.name)), make('span', 'campaign-arrow', campaign.requiresSecretWords ? '🔒' : '↗'));
    card.append(top, make('h3', '', campaign.name), make('p', '', campaign.description || campaign.subtitle || 'A shared party chronicle.'));
    const stats = make('div', 'campaign-stats');
    stats.append(make('span', '', `${campaign.counts.party} party`), make('span', '', `${campaign.counts.stories} stories`), make('span', '', `${campaign.counts.npcs} NPCs`));
    card.append(stats);
    if (state.isAdmin) {
      const actions = make('div', 'campaign-admin-actions');
      const edit = make('button', 'button button-ghost small-button', 'Edit'); edit.type = 'button';
      edit.addEventListener('click', (event) => { event.stopPropagation(); openCampaignDialog(campaign); });
      const remove = make('button', 'button button-danger small-button', 'Delete'); remove.type = 'button';
      remove.addEventListener('click', (event) => { event.stopPropagation(); deleteCampaign(campaign); });
      actions.append(edit, remove); card.append(actions);
    }
    card.addEventListener('click', () => loadCampaignAccess(campaign.slug, true));
    card.addEventListener('keydown', (event) => { if (event.target === card && (event.key === 'Enter' || event.key === ' ')) loadCampaignAccess(campaign.slug, true); });
    grid.append(card);
  });
}

async function loadPlayerInvite(token, push = false) {
  disconnectCampaignEvents();
  const payload = await api(`/api/player-invites/${encodeURIComponent(token)}`);
  state.playerInviteToken = token;
  state.pendingCampaignIdentifier = payload.campaign.slug;
  $('#landing-view').classList.add('is-hidden'); $('#campaign-view').classList.add('is-hidden'); $('#player-landing-view').classList.remove('is-hidden');
  $('#player-campaign-name').textContent = payload.campaign.name;
  const grid = $('#player-character-grid'); grid.replaceChildren();
  if (!payload.players.length) {
    const empty = make('div', 'empty-state'); empty.append(make('h3', '', 'No player characters available'), make('p', '', 'Ask the admin to add the party first.')); grid.append(empty);
  }
  payload.players.forEach((player, index) => {
    const button = make('button', 'player-choice-card'); button.type = 'button'; button.style.setProperty('--delay', `${index * 55}ms`);
    button.append(avatar(player, 'avatar-choice'), make('h2', '', player.name), make('p', '', formatClassLevel(player)));
    button.addEventListener('click', () => selectPlayerCharacter(token, player.id)); grid.append(button);
  });
  document.title = `${payload.campaign.name} · Choose your character`;
  if (push) history.pushState({}, '', `/players/${token}`);
}

async function loadCampaignAccess(identifier, push = false) {
  disconnectCampaignEvents();
  const payload = await api(`/api/campaign-access/${encodeURIComponent(identifier)}`);
  state.pendingCampaignIdentifier = payload.campaign.slug;
  if (push) history.pushState({}, '', `/campaign/${payload.campaign.slug}`);
  if (payload.locked) {
    const dialog = $('#secret-words-dialog');
    $('#secret-words-heading').textContent = `Enter ${payload.campaign.name}`;
    $('#secret-words-error').textContent = '';
    $('#secret-words-form').reset();
    if (!dialog.open) dialog.showModal();
    return;
  }
  $('#landing-view').classList.add('is-hidden'); $('#campaign-view').classList.add('is-hidden'); $('#player-landing-view').classList.remove('is-hidden');
  $('#player-campaign-name').textContent = payload.campaign.name;
  const grid = $('#player-character-grid'); grid.replaceChildren();
  if (!payload.players.length || !payload.playerAccessEnabled) {
    const empty = make('div', 'empty-state');
    empty.append(make('h3', '', 'No player characters available'), make('p', '', payload.playerAccessEnabled ? 'Ask the DM to mark a character as present.' : 'Ask the DM to enable player access.'));
    grid.append(empty);
  }
  payload.players.forEach((player, index) => {
    const button = make('button', 'player-choice-card'); button.type = 'button'; button.style.setProperty('--delay', `${index * 55}ms`);
    button.append(avatar(player, 'avatar-choice'), make('h2', '', player.name), make('p', '', formatClassLevel(player)));
    button.addEventListener('click', () => selectCampaignCharacter(payload.campaign.slug, player.id)); grid.append(button);
  });
  document.title = `${payload.campaign.name} · Choose your identity`;
}

async function selectCampaignCharacter(identifier, memberId) {
  try {
    const result = await api(`/api/campaign-access/${encodeURIComponent(identifier)}/select`, { method: 'POST', body: JSON.stringify({ memberId }) });
    state.isAdmin = false;
    state.playerSession = { authenticated: true, campaignId: result.campaign.id, player: result.player };
    await openCampaign(result.campaign.id, false); showToast(`Welcome, ${result.player.name}.`);
  } catch (error) { showToast(error.message, true); }
}

async function selectPlayerCharacter(token, memberId) {
  try {
    const result = await api(`/api/player-invites/${encodeURIComponent(token)}/select`, { method: 'POST', body: JSON.stringify({ memberId }) });
    state.isAdmin = false;
    state.playerSession = { authenticated: true, campaignId: result.campaign.id, player: result.player };
    await openCampaign(result.campaign.id, true); showToast(`Welcome, ${result.player.name}.`);
  } catch (error) { showToast(error.message, true); }
}

function playerForCurrentCampaign() {
  return state.playerSession?.authenticated && state.playerSession.campaignId === state.campaign?.id ? state.playerSession.player : null;
}

function syncPlayerUi() {
  const player = playerForCurrentCampaign();
  $('#player-identity').classList.toggle('is-hidden', !player);
  if (player) $('#player-identity-name').textContent = player.name;
  $('#bookmarks-mode').classList.toggle('is-hidden', !player);
  $('[data-mobile-bookmarks]')?.classList.toggle('is-hidden', !player);
}

function openOwnProfile() {
  const player = playerForCurrentCampaign(); if (!player) return;
  const form = $('#profile-form'); form.reset();
  form.elements.name.value = player.name || ''; form.elements.playerName.value = player.playerName || '';
  form.elements.species.value = player.species || ''; form.elements.classes.value = player.classes || '';
  form.elements.level.value = player.level || ''; form.elements.tagline.value = player.tagline || '';
  form.elements.avatar.value = player.avatar || ''; form.elements.dndBeyondUrl.value = player.dndBeyondUrl || '';
  form.elements.present.checked = player.present ?? true; $('#profile-error').textContent = ''; $('#profile-dialog').showModal();
}

function ownedCompanions() {
  const player = playerForCurrentCampaign();
  return player ? state.party.filter((member) => companionKinds.has(member.kind) && member.ownerId === player.id) : [];
}

function openCompanionManager() {
  if (!playerForCurrentCampaign()) return;
  renderPlayerCompanions(); resetPlayerCompanionForm(); $('#companion-manager-dialog').showModal();
}

function renderPlayerCompanions() {
  const list = $('#player-companion-list'); list.replaceChildren(); const companions = ownedCompanions();
  if (!companions.length) { const empty = make('div', 'empty-state compact-empty'); empty.append(make('h3', '', 'No controlled tokens yet'), make('p', '', 'Create a pet, summon, familiar or companion below.')); list.append(empty); return; }
  companions.forEach((member) => {
    const card = make('button', 'player-token-card'); card.type = 'button'; card.append(avatar(member, 'avatar-medium'));
    const copy = make('span', 'player-token-copy'); copy.append(make('strong', '', member.name), make('small', '', `${kindLabels[member.kind]}${member.dndBeyond ? ' · D&D Beyond linked' : ''}`)); card.append(copy);
    card.append(make('span', 'token-hp-badge', member.hp ? `${member.hp.current}/${member.hp.max} HP` : 'HP not set'));
    card.addEventListener('click', () => resetPlayerCompanionForm(member)); list.append(card);
  });
}

function resetPlayerCompanionForm(member = null) {
  const form = $('#player-companion-form'); form.reset();
  form.elements.id.value = member?.id || ''; form.elements.kind.value = member?.kind || 'pet'; form.elements.name.value = member?.name || '';
  form.elements.dndBeyondUrl.value = member?.dndBeyondUrl || ''; form.elements.maxHitPoints.value = member?.hp?.max || member?.dndBeyond?.hitPoints || '';
  form.elements.currentHitPoints.value = member?.hp?.current ?? ''; form.elements.temporaryHitPoints.value = member?.hp?.temp || '';
  form.elements.tagline.value = member?.tagline || ''; form.elements.avatar.value = member?.avatar || '';
  $('#delete-player-companion').classList.toggle('is-hidden', !member); $('#save-player-companion').textContent = member ? 'Save changes' : 'Create token';
  $('#player-companion-error').textContent = ''; $('#player-companion-import-status').textContent = '';
}

function openCampaignDialog(campaign = null) {
  const form = $('#campaign-form'); form.reset();
  form.elements.id.value = campaign?.id || '';
  form.elements.name.value = campaign?.name || '';
  form.elements.subtitle.value = campaign?.subtitle || '';
  form.elements.description.value = campaign?.description || '';
  form.elements.secretWords.value = '';
  form.elements.removeSecretWords.checked = false;
  $('#remove-secret-words-field').classList.toggle('is-hidden', !campaign?.requiresSecretWords);
  $('#campaign-dialog-eyebrow').textContent = campaign ? 'Campaign settings' : 'New chronicle';
  $('#campaign-dialog-heading').textContent = campaign ? `Edit ${campaign.name}` : 'Add a campaign';
  $('#campaign-submit').textContent = campaign ? 'Save campaign' : 'Create campaign';
  $('#campaign-error').textContent = '';
  $('#campaign-dialog').showModal();
}

async function deleteCampaign(campaign) {
  if (!confirm(`Delete “${campaign.name}” and all of its party, stories and NPCs? A JSON backup will be created first.`)) return;
  try {
    await api(`/api/admin/campaigns/${campaign.id}`, { method: 'DELETE' });
    if (state.campaign?.id === campaign.id) showLanding(); else await loadCampaigns();
    showToast(`${campaign.name} deleted.`);
  } catch (error) { showToast(error.message, true); }
}

async function openCampaign(identifier, push = true) {
  const payload = await api(`/api/campaigns/${encodeURIComponent(identifier)}`);
  if (state.campaign?.id !== payload.campaign.id) { state.mode = 'chronicle'; $('#global-search').value = ''; }
  state.campaign = payload.campaign; state.party = payload.party; state.stories = payload.stories; state.npcs = payload.npcs; state.bookmarks = payload.bookmarks || [];
  state.liveRevision = payload.revision ?? state.liveRevision;
  if (state.playerSession?.authenticated && state.playerSession.campaignId === state.campaign.id) {
    const currentPlayer = state.party.find((member) => member.id === state.playerSession.player.id);
    if (currentPlayer) state.playerSession.player = currentPlayer;
  }
  $('#landing-view').classList.add('is-hidden'); $('#player-landing-view').classList.add('is-hidden'); $('#book-workspace-view').classList.add('is-hidden'); $('#campaign-view').classList.remove('is-hidden');
  $('#sidebar-campaign-name').textContent = state.campaign.name; $('#campaign-name').textContent = state.campaign.name;
  $('#campaign-description').textContent = state.campaign.description || state.campaign.subtitle || '';
  $('#story-count').textContent = state.stories.length; $('#npc-count').textContent = state.npcs.length;
  $('#campaign-edit-button').classList.toggle('is-hidden', !state.isAdmin);
  $('#book-workspace-button').classList.toggle('is-hidden', !state.isAdmin);
  document.title = `${state.campaign.name} · The Shared Chronicle`;
  if (push) history.pushState({}, '', `/campaign/${state.campaign.slug}`);
  renderParty(); renderCampaignView(); syncPlayerUi(); connectCampaignEvents(state.campaign.id);
  if ($('#companion-manager-dialog')?.open) renderPlayerCompanions();
}

function disconnectCampaignEvents() {
  clearInterval(state.healthSyncTimer); state.healthSyncTimer = null;
  clearInterval(state.livePollTimer); state.livePollTimer = null; state.liveRevision = -1;
  clearTimeout(state.liveRefreshTimer); state.liveRefreshTimer = null; state.liveRefreshQueued = false;
  state.liveEvents?.close(); state.liveEvents = null; state.liveCampaignId = '';
}

function stopLivePolling() {
  clearInterval(state.livePollTimer); state.livePollTimer = null;
}

function startLivePolling(campaignId) {
  if (state.livePollTimer || state.liveCampaignId !== campaignId) return;
  pollCampaignRevision(campaignId);
  state.livePollTimer = setInterval(() => pollCampaignRevision(campaignId), 5000);
}

function connectCampaignEvents(campaignId) {
  if (!campaignId || (state.liveEvents && state.liveCampaignId === campaignId)) return;
  const knownRevision = state.liveRevision;
  disconnectCampaignEvents(); state.liveRevision = knownRevision;
  state.liveCampaignId = campaignId;
  setSyncStatus('reconnecting', 'Connecting…');
  state.healthSyncTimer = setInterval(() => syncCampaignSheet(campaignId), 10000);
  setTimeout(() => { if (state.liveCampaignId === campaignId) syncCampaignSheet(campaignId); }, 150);
  const url = `/api/campaigns/${encodeURIComponent(campaignId)}/events`;
  if (typeof EventSource !== 'undefined') {
    const events = new EventSource(url);
    state.liveEvents = events;
    events.addEventListener('open', () => { stopLivePolling(); setSyncStatus('live', 'Live'); });
    events.addEventListener('campaign-update', () => scheduleLiveCampaignRefresh(campaignId));
    events.addEventListener('error', () => { setSyncStatus('reconnecting', 'Reconnecting…'); startLivePolling(campaignId); });
    return;
  }

  const controller = new AbortController();
  state.liveEvents = { close: () => controller.abort() };
  stopLivePolling();
  setSyncStatus('live', 'Live');
  consumeCampaignEventStream(url, campaignId, controller).catch((error) => {
    if (!controller.signal.aborted) console.warn('Live campaign stream failed:', error);
  });
}

async function syncCampaignSheet(campaignId) {
  if (state.campaign?.id !== campaignId) return;
  try {
    const result = await api(`/api/campaigns/${encodeURIComponent(campaignId)}/party/sync-sheet`, { method: 'POST', body: '{}' });
    setSyncStatus('live', `Sheets synced ${new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date())}`);
    if (result.updated?.length && state.campaign?.id === campaignId) await openCampaign(campaignId, false);
  } catch (error) {
    setSyncStatus('error', 'Sheet sync delayed');
    if (!error.message.includes('sign in') && !error.message.includes('Choose your character')) console.warn('D&D Beyond sheet sync failed:', error);
  }
}

async function pollCampaignRevision(campaignId) {
  if (state.liveCampaignId !== campaignId || state.campaign?.id !== campaignId) return;
  try {
    const result = await api(`/api/campaigns/${encodeURIComponent(campaignId)}/revision`);
    if (state.liveRevision >= 0 && result.revision !== state.liveRevision) scheduleLiveCampaignRefresh(campaignId);
  } catch (error) {
    if (!error.message.includes('sign in') && !error.message.includes('Choose your character') && !error.message.includes('not found')) console.warn('Live campaign check failed:', error);
  }
}

async function consumeCampaignEventStream(url, campaignId, controller) {
  try {
    const response = await fetch(url, { credentials: 'same-origin', signal: controller.signal, headers: { Accept: 'text/event-stream' } });
    if (!response.ok || !response.body) throw new Error(`Live updates unavailable (${response.status}).`);
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
    while (!controller.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        if (/^event: campaign-update$/m.test(block)) scheduleLiveCampaignRefresh(campaignId);
      }
    }
  } finally {
    if (!controller.signal.aborted && state.liveCampaignId === campaignId) {
      state.liveEvents = null;
      startLivePolling(campaignId);
      setTimeout(() => { if (state.liveCampaignId === campaignId && !state.liveEvents) connectCampaignEvents(campaignId); }, 2000);
    }
  }
}

function scheduleLiveCampaignRefresh(campaignId) {
  if (state.campaign?.id !== campaignId) return;
  clearTimeout(state.liveRefreshTimer);
  state.liveRefreshTimer = setTimeout(async () => {
    state.liveRefreshTimer = null;
    if (state.liveRefreshInFlight) { state.liveRefreshQueued = true; return; }
    state.liveRefreshInFlight = true;
    try {
      await openCampaign(campaignId, false);
    } catch (error) {
      if (error.message.includes('sign in') || error.message.includes('Choose your character') || error.message.includes('not found')) disconnectCampaignEvents();
      else console.warn('Live campaign refresh failed:', error);
    } finally {
      state.liveRefreshInFlight = false;
      if (state.liveRefreshQueued) { state.liveRefreshQueued = false; scheduleLiveCampaignRefresh(campaignId); }
    }
  }, 80);
}

function renderCampaignView() {
  const term = $('#global-search').value.trim().toLocaleLowerCase();
  const searching = term.length > 0;
  $('#search-results-view').classList.toggle('is-hidden', !searching);
  $('#chronicle-view').classList.toggle('is-hidden', searching || state.mode !== 'chronicle');
  $('#directory-view').classList.toggle('is-hidden', searching || state.mode === 'chronicle');
  $$('[data-campaign-mode]').forEach((button) => button.classList.toggle('is-active', button.dataset.campaignMode === state.mode));
  if (searching) return renderGlobalSearch(term);
  if (state.mode === 'chronicle') return renderContent();
  renderDirectory();
}

function renderGlobalSearch(term) {
  const results = [];
  state.stories.forEach((entry) => { if (`${entry.title} ${entry.summary} ${entry.entryType || ''} ${(entry.tags || []).join(' ')}`.toLocaleLowerCase().includes(term)) results.push({ section: 'stories', entry }); });
  state.npcs.forEach((entry) => { if (`${entry.name} ${entry.summary} ${entry.location || ''} ${entry.affiliation || ''} ${(entry.tags || []).join(' ')}`.toLocaleLowerCase().includes(term)) results.push({ section: 'npcs', entry }); });
  state.party.filter((entry) => !entry.archived).forEach((entry) => { if (`${entry.name} ${entry.playerName || ''} ${entry.classes || ''} ${entry.species || ''} ${entry.tagline || ''}`.toLocaleLowerCase().includes(term)) results.push({ section: 'party', entry }); });
  $('#search-result-count').textContent = String(results.length);
  const list = $('#search-result-list'); list.replaceChildren();
  if (!results.length) { const empty = make('div', 'empty-state'); empty.append(make('h3', '', 'No campaign matches found'), make('p', '', 'Try a name, tag, location, quest or character.')); list.append(empty); return; }
  [['stories', 'Story details'], ['npcs', 'NPCs'], ['party', 'Party']].forEach(([section, label]) => {
    const matches = results.filter((result) => result.section === section); if (!matches.length) return;
    const group = make('section', `search-result-group is-${section}`); const heading = make('h3'); heading.append(document.createTextNode(label), make('span', '', String(matches.length))); const grid = make('div', 'directory-grid'); renderDirectoryItems(grid, matches, '');
    group.append(heading, grid); list.append(group); highlightMatches(grid, term);
  });
}

function highlightMatches(root, term) {
  if (!term) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); const nodes = [];
  while (walker.nextNode()) if (walker.currentNode.nodeValue.toLocaleLowerCase().includes(term) && !walker.currentNode.parentElement.closest('button, time, .entry-admin-actions')) nodes.push(walker.currentNode);
  nodes.forEach((node) => { const source = node.nodeValue; const index = source.toLocaleLowerCase().indexOf(term); const fragment = document.createDocumentFragment(); fragment.append(source.slice(0, index), make('mark', 'search-highlight', source.slice(index, index + term.length)), source.slice(index + term.length)); node.replaceWith(fragment); });
}

function bookmarkedItems() {
  return state.bookmarks.map((bookmark) => {
    const collection = bookmark.section === 'party' ? state.party : state[bookmark.section];
    const entry = collection?.find((item) => item.id === bookmark.id);
    return entry ? { section: bookmark.section, entry } : null;
  }).filter(Boolean);
}

function renderDirectory() {
  let items; let eyebrow; let title; let description;
  if (state.mode === 'quests') {
    items = state.stories.filter((entry) => entry.entryType === 'quest').sort((a, b) => (a.status === 'resolved') - (b.status === 'resolved')) .map((entry) => ({ section: 'stories', entry }));
    eyebrow = 'Objectives and loose ends'; title = 'Quest board'; description = 'Open work first, resolved quests kept for the record.';
  } else if (state.mode === 'locations') {
    items = state.stories.filter((entry) => entry.entryType === 'location').map((entry) => ({ section: 'stories', entry }));
    eyebrow = 'Places worth remembering'; title = 'Location directory'; description = 'Every recorded place, searchable through the campaign-wide search.';
  } else {
    items = bookmarkedItems(); eyebrow = 'Saved for this character'; title = 'My bookmarks'; description = 'A private shortlist visible only while writing as this character.';
  }
  $('#directory-view').dataset.directoryMode = state.mode;
  $('#directory-eyebrow').textContent = eyebrow; $('#directory-title').textContent = title; $('#directory-description').textContent = description; $('#directory-count').textContent = `${items.length} ${items.length === 1 ? 'item' : 'items'}`;
  renderDirectoryItems($('#directory-list'), items, state.mode === 'bookmarks' ? 'Bookmark a story, NPC or party member to keep it here.' : `No ${state.mode} recorded yet.`);
}

function renderDirectoryItems(list, items, emptyMessage) {
  list.replaceChildren();
  if (!items.length) { const empty = make('div', 'empty-state'); empty.append(make('h3', '', emptyMessage)); list.append(empty); return; }
  items.forEach(({ section, entry }, index) => {
    if (section === 'stories') list.append(renderStory(entry, index));
    else if (section === 'npcs') list.append(renderNpc(entry, index));
    else {
      const card = make('button', 'directory-member'); card.type = 'button'; card.append(avatar(entry, 'avatar-medium'));
      const copy = make('span'); copy.append(make('strong', '', entry.name), make('small', '', formatClassLevel(entry))); card.append(copy); card.addEventListener('click', () => showMember(entry)); list.append(card);
    }
  });
}

function isBookmarked(section, id) { return state.bookmarks.some((bookmark) => bookmark.section === section && bookmark.id === id); }

async function toggleBookmark(section, id) {
  if (!playerForCurrentCampaign()) return;
  try {
    const saved = isBookmarked(section, id);
    const result = await api(`/api/player/bookmarks/${section}/${id}`, { method: saved ? 'DELETE' : 'PUT', body: '{}' });
    state.bookmarks = result.bookmarks; renderCampaignView();
    if (state.currentMember?.id === id) syncMemberBookmarkButton();
    showToast(saved ? 'Bookmark removed.' : 'Bookmarked for this character.');
  } catch (error) { showToast(error.message, true); }
}

function renderContent() {
  const storyTerm = $('#story-search').value.trim().toLocaleLowerCase();
  const npcTerm = $('#npc-search').value.trim().toLocaleLowerCase();
  const storyFilter = $('#story-filter').value; const npcFilter = $('#npc-filter').value;
  const stories = state.stories.filter((entry) => {
    const matchesTerm = !storyTerm || `${entry.title} ${entry.summary} ${entry.author} ${entry.editedBy || ''} ${entry.entryType || ''} ${(entry.tags || []).join(' ')}`.toLocaleLowerCase().includes(storyTerm);
    const matchesFilter = storyFilter === 'all' || (storyFilter === 'pinned' && entry.pinned) || (storyFilter === 'open' && ['quest', 'clue'].includes(entry.entryType) && (entry.status || 'open') === 'open') || entry.entryType === storyFilter;
    return matchesTerm && matchesFilter;
  });
  const npcs = state.npcs.filter((entry) => {
    const matchesTerm = !npcTerm || `${entry.name} ${entry.summary} ${entry.author} ${entry.editedBy || ''} ${entry.location || ''} ${entry.affiliation || ''} ${(entry.tags || []).join(' ')}`.toLocaleLowerCase().includes(npcTerm);
    const matchesFilter = npcFilter === 'all' || (npcFilter === 'pinned' && entry.pinned) || entry.status === npcFilter;
    return matchesTerm && matchesFilter;
  });
  renderColumn($('#story-list'), stories, 'stories', state.stories.length > 0); renderColumn($('#npc-list'), npcs, 'npcs', state.npcs.length > 0);
}

function renderMetadata(entry, section) {
  const meta = make('div', 'entry-metadata');
  if (entry.pinned) meta.append(make('span', 'meta-chip pinned', '★ Pinned'));
  if (section === 'stories') {
    meta.append(make('span', `meta-chip type-${entry.entryType || 'event'}`, entry.entryType || 'event'));
    if (['quest', 'clue'].includes(entry.entryType)) meta.append(make('span', `meta-chip status-${entry.status || 'open'}`, entry.status || 'open'));
  } else {
    meta.append(make('span', `meta-chip npc-${entry.status || 'unknown'}`, entry.status || 'unknown'));
    if (entry.location) meta.append(make('span', 'meta-chip', `⌖ ${entry.location}`));
    if (entry.affiliation) meta.append(make('span', 'meta-chip', entry.affiliation));
  }
  (entry.tags || []).forEach((tag) => meta.append(make('span', 'meta-chip tag', `#${tag}`)));
  return meta;
}

function renderColumn(list, entries, section, isFiltered = false) {
  list.replaceChildren();
  if (!entries.length) {
    const empty = make('div', 'empty-state compact-empty');
    empty.append(make('span', 'empty-glyph', section === 'stories' ? '✦' : '◆'));
    empty.append(make('h3', '', isFiltered ? 'No matching entries' : (section === 'stories' ? 'No story details yet' : 'No NPCs recorded yet')));
    empty.append(make('p', '', isFiltered ? 'Try a different search or filter.' : (section === 'stories' ? 'Record the first discovery, decision or event.' : 'Add the first face the party should remember.')));
    list.append(empty); return;
  }
  entries.forEach((entry, index) => list.append(section === 'stories' ? renderStory(entry, index) : renderNpc(entry, index)));
}

function enableEntryCollapse(card, entry, section, button) {
  const key = `${state.campaign?.id || 'campaign'}:${section}:${entry.id}`;
  const label = section === 'stories' ? entry.title : entry.name;
  const sync = () => {
    const collapsed = state.collapsedEntries.has(key);
    card.classList.toggle('is-collapsed', collapsed);
    button.textContent = collapsed ? '⌄' : '⌃';
    button.setAttribute('aria-expanded', String(!collapsed));
    button.setAttribute('aria-label', `${collapsed ? 'Expand' : 'Collapse'} ${label}`);
    button.title = `${collapsed ? 'Expand' : 'Collapse'} this entry`;
  };
  const toggle = () => {
    if (state.collapsedEntries.has(key)) state.collapsedEntries.delete(key);
    else state.collapsedEntries.add(key);
    try { localStorage.setItem(COLLAPSED_ENTRIES_STORAGE_KEY, JSON.stringify([...state.collapsedEntries].slice(-1000))); } catch {}
    sync();
  };
  button.addEventListener('click', (event) => { event.stopPropagation(); toggle(); });
  card.classList.add('collapsible-entry');
  card.addEventListener('click', (event) => {
    if (event.target.closest('a, button, input, textarea, select, label')) return;
    if (window.getSelection()?.toString()) return;
    toggle();
  });
  sync();
}

function renderStory(story, index) {
  const type = story.entryType || 'event'; const display = entryTypeDisplay[type] || entryTypeDisplay.event;
  const skinClass = story.visualSkin === 'parchment' ? ' skin-parchment' : story.visualSkin === 'magical-note' ? ' skin-magical-note' : story.visualSkin === 'druidic-note' ? ' skin-druidic-note' : '';
  const card = make('article', `content-card story-card type-${type}${skinClass}${story.hiddenFromPlayers ? ' is-dm-only' : ''}`); card.id = `story-${story.id}`; card.style.setProperty('--delay', `${Math.min(index * 50, 300)}ms`);
  const top = make('div', 'card-topline'); const labels = make('div', 'card-labels'); labels.append(make('span', `entry-type story type-${type}`, `${display.glyph} ${display.label}`)); if (story.hiddenFromPlayers) labels.append(make('span', 'visibility-badge', '🔒 DM only · Hidden from players')); const topActions = make('div', 'card-topline-actions'); const collapse = make('button', 'entry-collapse-button'); collapse.type = 'button'; topActions.append(make('time', '', formatDate(story.createdAt)), collapse); top.append(labels, topActions); card.append(top);
  card.append(make('h2', '', story.title), renderMetadata(story, 'stories'), renderRichText(story.summary), renderLinkedRecords(story, 'stories'));
  card.append(renderByline(story));
  if (state.isAdmin || playerForCurrentCampaign()) card.append(renderEntryActions(story, 'stories'));
  enableEntryCollapse(card, story, 'stories', collapse);
  return card;
}

function renderNpc(npc, index) {
  const skinClass = npc.visualSkin === 'parchment' ? ' skin-parchment' : npc.visualSkin === 'magical-note' ? ' skin-magical-note' : npc.visualSkin === 'druidic-note' ? ' skin-druidic-note' : '';
  const card = make('article', `content-card npc-card${skinClass}${npc.hiddenFromPlayers ? ' is-dm-only' : ''}`); card.id = `npc-${npc.id}`; card.style.setProperty('--delay', `${Math.min(index * 50, 300)}ms`);
  const top = make('div', 'card-topline'); const labels = make('div', 'card-labels'); labels.append(make('span', 'entry-type npc', '◆ NPC')); if (npc.hiddenFromPlayers) labels.append(make('span', 'visibility-badge', '🔒 DM only · Hidden from players')); const topActions = make('div', 'card-topline-actions'); const collapse = make('button', 'entry-collapse-button'); collapse.type = 'button'; topActions.append(make('time', '', formatDate(npc.updatedAt || npc.createdAt)), collapse); top.append(labels, topActions); card.append(top);
  card.append(make('h2', '', npc.name), renderMetadata(npc, 'npcs'), renderRichText(npc.summary), renderLinkedRecords(npc, 'npcs'), renderByline(npc));
  if (state.isAdmin || playerForCurrentCampaign()) card.append(renderEntryActions(npc, 'npcs'));
  enableEntryCollapse(card, npc, 'npcs', collapse);
  return card;
}

function recordForKey(key) {
  const [section, id] = String(key || '').split(':'); const collection = section === 'stories' ? state.stories : section === 'npcs' ? state.npcs : [];
  const entry = collection.find((item) => item.id === id); return entry ? { section, entry, key: `${section}:${id}` } : null;
}

function relatedRecords(entry, section) {
  const ownKey = `${section}:${entry.id}`; const keys = new Set(entry.linkedRecords || []);
  [...state.stories.map((item) => ({ section: 'stories', entry: item })), ...state.npcs.map((item) => ({ section: 'npcs', entry: item }))].forEach((candidate) => {
    if ((candidate.entry.linkedRecords || []).includes(ownKey)) keys.add(`${candidate.section}:${candidate.entry.id}`);
  });
  return [...keys].map(recordForKey).filter(Boolean);
}

function renderLinkedRecords(entry, section) {
  const records = relatedRecords(entry, section); const wrap = make('div', 'linked-records'); if (!records.length) return wrap;
  wrap.append(make('span', 'linked-label', 'Linked records'));
  records.forEach((record) => { const button = make('button', `record-chip ${record.section === 'npcs' ? 'is-npc' : `is-${record.entry.entryType || 'story'}`}`, record.entry.name || record.entry.title); button.type = 'button'; button.addEventListener('click', () => focusRecord(record)); wrap.append(button); });
  return wrap;
}

function focusRecord(record) {
  $('#global-search').value = ''; $('#story-search').value = ''; $('#npc-search').value = ''; $('#story-filter').value = 'all'; $('#npc-filter').value = 'all'; state.mode = record.section === 'stories' && record.entry.entryType === 'quest' ? 'quests' : record.section === 'stories' && record.entry.entryType === 'location' ? 'locations' : 'chronicle'; renderCampaignView();
  requestAnimationFrame(() => { const card = document.getElementById(`${record.section === 'npcs' ? 'npc' : 'story'}-${record.entry.id}`); if (!card && state.mode !== 'chronicle') { state.mode = 'chronicle'; renderCampaignView(); requestAnimationFrame(() => focusRecord(record)); return; } if (!card) return; card.scrollIntoView({ behavior: 'smooth', block: 'center' }); card.classList.add('is-highlighted'); setTimeout(() => card.classList.remove('is-highlighted'), 1800); });
}

function renderEntryActions(entry, section) {
  const actions = make('div', 'entry-admin-actions');
  if (playerForCurrentCampaign()) {
    const bookmark = make('button', `button button-ghost small-button${isBookmarked(section, entry.id) ? ' is-bookmarked' : ''}`, isBookmarked(section, entry.id) ? '★ Saved' : '☆ Bookmark'); bookmark.type = 'button';
    bookmark.addEventListener('click', () => toggleBookmark(section, entry.id)); actions.append(bookmark);
  }
  const edit = make('button', 'button button-ghost small-button', 'Edit'); edit.type = 'button';
  edit.addEventListener('click', () => { state.section = section; openEntryDialog(entry); });
  const remove = make('button', 'button button-danger small-button', 'Delete'); remove.type = 'button';
  remove.addEventListener('click', () => deleteEntry(entry, section));
  actions.append(edit);
  if (canDeleteEntry(entry)) actions.append(remove);
  return actions;
}

function isDmAuthoredEntry(entry) {
  return entry.authorId === 'admin' || (!entry.authorId && ['dm', 'admin'].includes(String(entry.author || '').toLocaleLowerCase()));
}

function canDeleteEntry(entry) {
  if (state.isAdmin) return true;
  const player = playerForCurrentCampaign();
  return Boolean(player && (entry.authorId === player.id || (!entry.authorId && entry.author?.toLocaleLowerCase() === player.name.toLocaleLowerCase())));
}

async function deleteEntry(entry, section) {
  const label = section === 'stories' ? entry.title : entry.name;
  if (!confirm(`Delete “${label}”? A JSON backup will be created first.`)) return;
  try {
    await api(`/api/campaigns/${state.campaign.id}/${section}/${entry.id}`, { method: 'DELETE' });
    await openCampaign(state.campaign.id, false); showToast(`${section === 'stories' ? 'Story detail' : 'NPC'} deleted.`);
  } catch (error) { showToast(error.message, true); }
}

function renderByline(entry) {
  const footer = make('footer', 'card-footer');
  const authorCharacter = state.party.find((member) => member.id === entry.authorId)
    || state.party.find((member) => member.name.toLocaleLowerCase() === String(entry.author || '').toLocaleLowerCase());
  footer.append(isDmAuthoredEntry(entry) ? dmAvatar() : avatar(authorCharacter || { name: entry.author }, 'author-avatar'));
  const copy = make('span'); copy.append('Added by ', make('strong', '', entry.author));
  if (entry.editedBy) copy.append(' · Edited by ', make('strong', '', entry.editedBy));
  footer.append(copy); return footer;
}

function renderRichText(value) {
  const container = make('p', 'entry-summary rich-text');
  const source = String(value || '');
  const markdown = /\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]+)\)/giu;
  const url = /(?:https?:\/\/|www\.)[^\s<]+/giu;
  let position = 0;

  while (position < source.length) {
    const candidates = [];
    markdown.lastIndex = position; const markdownMatch = markdown.exec(source);
    if (markdownMatch) candidates.push({ type: 'markdown', index: markdownMatch.index, end: markdown.lastIndex, label: markdownMatch[1], href: markdownMatch[2] });
    url.lastIndex = position; const urlMatch = url.exec(source);
    if (urlMatch) candidates.push({ type: 'url', index: urlMatch.index, end: url.lastIndex, label: urlMatch[0], href: urlMatch[0] });
    const npcMatch = nextNpcMatch(source, position);
    if (npcMatch) candidates.push(npcMatch);
    const characterMatch = nextCharacterMatch(source, position);
    if (characterMatch) candidates.push(characterMatch);
    const priority = { markdown: 0, url: 1, npc: 2, character: 3 };
    candidates.sort((a, b) => a.index - b.index || b.label.length - a.label.length || priority[a.type] - priority[b.type]);
    const match = candidates[0];
    if (!match) { container.append(document.createTextNode(source.slice(position))); break; }
    if (match.index > position) container.append(document.createTextNode(source.slice(position, match.index)));
    const link = make('a', match.type === 'npc' ? 'inline-npc-link' : (match.type === 'character' ? 'inline-character-link' : 'inline-page-link'), match.label);
    if (match.type === 'npc') {
      link.href = `#npc-${match.npc.id}`;
      link.addEventListener('click', (event) => { event.preventDefault(); focusNpc(match.npc.id); });
    } else if (match.type === 'character') {
      link.href = `#character-${match.character.id}`;
      link.addEventListener('click', (event) => { event.preventDefault(); showMember(match.character); });
    } else {
      link.href = match.href.startsWith('www.') ? `https://${match.href}` : match.href;
      if (/^https?:\/\//i.test(link.href)) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    }
    container.append(link); position = match.end;
  }
  return container;
}

function nextNpcMatch(source, position) {
  let best = null;
  state.npcs.forEach((npc) => {
    npcNameAliases(npc.name).forEach((alias) => {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const expression = new RegExp(`(^|[^\\p{L}\\p{N}])(${escaped})(?=$|[^\\p{L}\\p{N}])`, 'giu');
      expression.lastIndex = position;
      const match = expression.exec(source);
      if (!match) return;
      const index = match.index + match[1].length;
      const candidate = { type: 'npc', index, end: index + match[2].length, label: match[2], npc };
      if (!best || candidate.index < best.index || (candidate.index === best.index && candidate.label.length > best.label.length)) best = candidate;
    });
  });
  return best;
}

function npcNameAliases(name) {
  const fullName = String(name || '').trim();
  const ignored = new Set(['the', 'and', 'von', 'van', 'de', 'of']);
  return [...new Set([fullName, ...fullName.split(/\s+/).filter((part) => part.length >= 3 && !ignored.has(part.toLowerCase()))])]
    .filter((part) => part.length >= 3).sort((a, b) => b.length - a.length);
}

function nextCharacterMatch(source, position) {
  let best = null;
  state.party.forEach((character) => {
    npcNameAliases(character.name).forEach((alias) => {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const expression = new RegExp(`(^|[^\\p{L}\\p{N}])(${escaped})(?=$|[^\\p{L}\\p{N}])`, 'giu');
      expression.lastIndex = position;
      const match = expression.exec(source);
      if (!match) return;
      const index = match.index + match[1].length;
      const candidate = { type: 'character', index, end: index + match[2].length, label: match[2], character };
      if (!best || candidate.index < best.index || (candidate.index === best.index && candidate.label.length > best.label.length)) best = candidate;
    });
  });
  return best;
}

function focusNpc(id) {
  requestAnimationFrame(() => {
    const card = document.getElementById(`npc-${id}`); if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' }); card.classList.add('is-highlighted');
    setTimeout(() => card.classList.remove('is-highlighted'), 1800);
  });
}

function partyHealthBar(member, compact = false) {
  if (member.archived || !member.present || !member.hp?.max) return null;
  const percent = Math.max(0, Math.min(100, Math.round((member.hp.current / member.hp.max) * 100)));
  const wrap = make('span', `party-health${compact ? ' is-compact' : ''}${percent <= 25 ? ' is-critical' : (percent <= 50 ? ' is-wounded' : '')}`);
  wrap.setAttribute('aria-label', `${member.name}: ${member.hp.current} of ${member.hp.max} hit points${member.hp.temp ? `, plus ${member.hp.temp} temporary` : ''}`);
  const label = make('span', 'party-health-label'); label.append(make('span', '', `${member.hp.current}/${member.hp.max} HP`)); if (member.hp.temp) label.append(make('span', 'party-health-temp', `+${member.hp.temp}`));
  const track = make('span', 'party-health-track'); const fill = make('span', 'party-health-fill'); fill.style.width = `${percent}%`; track.append(fill); wrap.append(label, track); return wrap;
}

function renderParty() {
  const list = $('#party-list'); list.replaceChildren(); scheduleMemberPreviewClose(true);
  const mains = state.party.filter((member) => !companionKinds.has(member.kind)); const owned = new Set();
  if (!state.party.length) {
    const empty = make('div', 'party-empty'); empty.append(make('span', '', '✦'), make('strong', '', 'No party yet'), make('small', '', 'Add the first character through Party setup.')); list.append(empty); return;
  }
  mains.sort((a, b) => Number(a.archived) - Number(b.archived) || (a.order || 0) - (b.order || 0)).forEach((member) => {
    const group = make('div', `party-group${member.present ? '' : ' is-absent'}${member.archived ? ' is-archived' : ''}`); const button = make('button', 'party-member'); button.type = 'button'; button.append(avatar(member, 'avatar-large'));
    const copy = make('span', 'party-member-copy'); const nameLine = make('span', 'party-name-line'); nameLine.append(make('strong', '', member.name)); if (member.archived) nameLine.append(make('b', 'archive-badge', 'Archived')); copy.append(nameLine, make('small', '', formatClassLevel(member))); const mainHealth = partyHealthBar(member); if (mainHealth) copy.append(mainHealth); button.append(copy);
    button.addEventListener('click', () => { scheduleMemberPreviewClose(true); showMember(member); });
    button.addEventListener('mouseenter', () => showMemberPreview(member, button)); button.addEventListener('mouseleave', scheduleMemberPreviewClose);
    button.addEventListener('focus', () => showMemberPreview(member, button)); button.addEventListener('blur', scheduleMemberPreviewClose); group.append(button);
    const companions = state.party.filter((item) => item.ownerId === member.id && companionKinds.has(item.kind));
    if (companions.length) {
      const row = make('div', 'companion-row'); companions.forEach((companion) => {
        owned.add(companion.id); const child = make('button', `companion-button${companion.present ? '' : ' is-absent'}`); child.type = 'button'; child.append(avatar(companion, 'avatar-small')); const companionCopy = make('span', 'companion-copy'); companionCopy.append(make('span', 'companion-label', companion.name)); const companionHealth = partyHealthBar(companion, true); if (companionHealth) companionCopy.append(companionHealth); child.append(companionCopy);
        child.addEventListener('click', () => { scheduleMemberPreviewClose(true); showMember(companion); });
        child.addEventListener('mouseenter', () => showMemberPreview(companion, child)); child.addEventListener('mouseleave', scheduleMemberPreviewClose);
        child.addEventListener('focus', () => showMemberPreview(companion, child)); child.addEventListener('blur', scheduleMemberPreviewClose);
        row.append(child);
      }); group.append(row);
    }
    list.append(group);
  });
  state.party.filter((item) => companionKinds.has(item.kind) && !owned.has(item.id)).forEach((member) => { const button = make('button', 'party-member compact'); button.type = 'button'; button.append(avatar(member, 'avatar-medium'), make('strong', '', member.name)); button.addEventListener('click', () => { scheduleMemberPreviewClose(true); showMember(member); }); button.addEventListener('mouseenter', () => showMemberPreview(member, button)); button.addEventListener('mouseleave', scheduleMemberPreviewClose); button.addEventListener('focus', () => showMemberPreview(member, button)); button.addEventListener('blur', scheduleMemberPreviewClose); list.append(button); });
}

function showMember(member) {
  state.currentMember = member;
  $('#member-dialog-avatar').src = member.avatar || ''; $('#member-dialog-avatar').alt = `${member.name} avatar`;
  $('#member-dialog-kind').textContent = kindLabels[member.kind] || member.kind; $('#member-dialog-name').textContent = member.name;
  $('#member-dialog-tagline').textContent = member.tagline || '';
  $('#member-dialog-level').textContent = member.level ? String(member.level) : '—'; $('#member-dialog-species').textContent = member.species || '—';
  const link = $('#member-dialog-link'); link.href = member.dndBeyondUrl || '#'; link.hidden = !member.dndBeyondUrl; renderSheetInsights(member.dndBeyond); renderMemberHp(member); syncMemberBookmarkButton(); $('#member-dialog').showModal();
}

function renderMemberHp(member) {
  const section = $('#member-hp-section'); const isCompanion = companionKinds.has(member.kind); section.classList.toggle('is-hidden', !isCompanion || !member.hp);
  if (!isCompanion || !member.hp) return;
  $('#member-hp-current').textContent = member.hp.current; $('#member-hp-max').textContent = member.hp.max;
  const form = $('#member-hp-form'); form.elements.current.value = member.hp.current; form.elements.current.max = member.hp.max; form.elements.temp.value = member.hp.temp || 0;
  const player = playerForCurrentCampaign(); const canManage = state.isAdmin || player?.id === member.ownerId;
  $$('input,button', form).forEach((control) => { control.disabled = !canManage; });
  $('#member-hp-note').textContent = member.hp.temp ? `${member.hp.temp} temporary HP${member.hp.updatedBy ? ` · last changed by ${member.hp.updatedBy}` : ''}` : (canManage ? 'Current and temporary HP are maintained here; maximum HP comes from the linked sheet or DM setup.' : 'Only the owner or DM can change this companion’s HP.');
}

function syncMemberBookmarkButton() {
  const button = $('#member-bookmark-button'); const member = state.currentMember; const visible = Boolean(member && playerForCurrentCampaign()); button.classList.toggle('is-hidden', !visible);
  if (visible) button.textContent = isBookmarked('party', member.id) ? '★ Saved' : '☆ Bookmark';
}

function showMemberPreview(member, anchor) {
  if (innerWidth <= 650 || matchMedia('(hover: none)').matches) return;
  clearTimeout(showMemberPreview.closeTimer); let preview = $('#member-preview'); if (!preview) { preview = make('aside', 'member-preview'); preview.id = 'member-preview'; preview.setAttribute('role', 'tooltip'); document.body.append(preview); }
  anchor.setAttribute('aria-describedby', 'member-preview');
  preview.replaceChildren();
  const sheet = member.dndBeyond; const isMonster = sheet?.sourceType === 'monster'; const isCompanion = companionKinds.has(member.kind);
  preview.className = `member-preview ${isCompanion ? 'is-companion-preview' : 'is-player-preview'}${isMonster ? ' is-monster-preview' : ''}`;
  const crest = make('div', 'preview-crest'); crest.append(avatar(member, 'avatar-preview'));
  const top = make('div', 'member-preview-top'); top.append(crest); const copy = make('span', 'member-preview-identity'); copy.append(make('small', 'preview-kicker', isCompanion ? (kindLabels[member.kind] || 'Companion') : 'Party character'), make('strong', '', member.name), make('span', '', isMonster ? `${member.species || 'Monster'}${sheet.challengeRating ? ` · CR ${sheet.challengeRating}` : ''}` : formatClassLevel(member))); top.append(copy); preview.append(top);
  if (member.hp) { const hp = make('div', 'preview-hp'); const hpCopy = make('span'); hpCopy.append(make('small', '', 'Hit points'), make('strong', '', `${member.hp.current} / ${member.hp.max}`)); hp.append(hpCopy); if (member.hp.temp) hp.append(make('b', '', `+${member.hp.temp} temp`)); preview.append(hp); }
  if (isMonster) { const stats = make('div', 'preview-monster-stats'); [['AC', sheet.armorClass], ['Speed', sheet.speedText], ['Init', sheet.initiative]].filter(([, value]) => value !== null && value !== undefined && value !== '').forEach(([label, value]) => { const item = make('span'); item.append(make('small', '', label), make('strong', '', String(value))); stats.append(item); }); preview.append(stats); }
  if (sheet && !isMonster) {
    const initiative = typeof sheet.initiative === 'object' ? sheet.initiative.display : sheet.initiative;
    const core = make('div', 'preview-core-stats'); [['AC', sheet.armorClass], ['Initiative', initiative], ['Proficiency', sheet.proficiencyBonus ? `+${sheet.proficiencyBonus}` : null], ['Speed', sheet.speedText]].filter(([, value]) => value !== null && value !== undefined && value !== '').forEach(([label, value]) => { const item = make('span'); item.append(make('small', '', label), make('strong', '', String(value))); core.append(item); }); preview.append(core);
  }
  if (sheet?.abilityScores) { const abilities = make('div', 'preview-abilities'); Object.entries(sheet.abilityScores).forEach(([label, value]) => { const item = make('span'); item.append(make('small', '', label), make('strong', '', value)); if (!isMonster && sheet.abilityModifiers) item.append(make('b', '', signedValue(sheet.abilityModifiers[label]))); abilities.append(item); }); preview.append(abilities); }
  if (sheet && !isMonster && sheet.skills?.length) {
    const trained = sheet.skills.filter((skill) => skill.proficiency !== 'none').sort((a, b) => Number(b.value) - Number(a.value)).slice(0, 4);
    if (trained.length) { const skills = make('div', 'preview-trained-skills'); skills.append(make('small', '', 'Trained skills')); const list = make('div'); trained.forEach((skill) => { const item = make('span'); item.append(make('span', '', skill.name), make('strong', '', signedValue(skill.value))); list.append(item); }); skills.append(list); preview.append(skills); }
  }
  if (isMonster && sheet.actions?.length) { const actions = make('div', 'preview-actions'); actions.append(make('small', '', 'Notable actions')); sheet.actions.slice(0, 3).forEach((action) => { const line = make('p'); line.append(make('strong', '', `${action.name}. `), document.createTextNode(action.description)); actions.append(line); }); preview.append(actions); }
  if (!sheet) preview.append(make('p', 'preview-empty', member.dndBeyondUrl ? 'Open the linked page for full details.' : `Link a public D&D Beyond ${isCompanion ? 'sheet or monster' : 'character'} to show live stats here.`));
  preview.append(make('div', 'preview-footer', 'Click to open the full record'));
  preview.classList.add('is-visible'); const rect = anchor.getBoundingClientRect(); const width = preview.offsetWidth || 390; const height = preview.offsetHeight || 300; const preferredLeft = rect.right + 14; preview.style.left = `${preferredLeft + width <= innerWidth - 12 ? preferredLeft : Math.max(12, rect.left - width - 14)}px`; preview.style.top = `${Math.max(12, Math.min(innerHeight - height - 12, rect.top - 8))}px`;
  preview.addEventListener('mouseenter', () => clearTimeout(showMemberPreview.closeTimer), { once: true }); preview.addEventListener('mouseleave', scheduleMemberPreviewClose, { once: true });
}

function scheduleMemberPreviewClose(immediate = false) { clearTimeout(showMemberPreview.closeTimer); const close = () => { $('#member-preview')?.classList.remove('is-visible'); $$('[aria-describedby="member-preview"]').forEach((element) => element.removeAttribute('aria-describedby')); }; if (immediate === true) close(); else showMemberPreview.closeTimer = setTimeout(close, 180); }

function renderSheetInsights(sheet) {
  const section = $('#member-dialog-sheet'); section.hidden = !sheet; if (!sheet) return;
  const isMonster = sheet.sourceType === 'monster';
  $('.sheet-insights-heading .eyebrow', section).textContent = isMonster ? 'Monster stat block' : 'Core abilities';
  $('.sheet-insights-heading h3', section).textContent = isMonster ? 'Notable stats' : 'Main stats';
  $('#member-dialog-synced').textContent = sheet.importedAt ? `Synced ${formatDate(sheet.importedAt)}` : '';
  const abilities = $('#member-dialog-abilities'); abilities.replaceChildren(); abilities.classList.remove('is-active'); delete abilities.dataset.sheetPanel;
  const tabs = $('#character-sheet-tabs'); tabs.replaceChildren(); tabs.hidden = isMonster;
  const modifierText = (value) => `${Number(value) >= 0 ? '+' : ''}${Number(value) || 0}`;
  Object.entries(sheet.abilityScores || {}).forEach(([label, value]) => { const item = make('div', 'ability-score'); item.append(make('span', '', label), make('strong', '', String(value))); if (!isMonster && sheet.abilityModifiers) item.append(make('small', '', modifierText(sheet.abilityModifiers[label]))); abilities.append(item); });
  $('.monster-sheet-details', section)?.remove(); $('.character-sheet-details', section)?.remove();
  if (isMonster) {
    const details = make('div', 'monster-sheet-details'); const stats = make('dl', 'monster-stat-grid');
    [['Armor class', sheet.armorClass], ['Maximum HP', sheet.hitPoints ? `${sheet.hitPoints}${sheet.hitPointFormula ? ` (${sheet.hitPointFormula})` : ''}` : '—'], ['Speed', sheet.speedText || '—'], ['Initiative', sheet.initiative || '—'], ['Challenge', sheet.challengeRating || '—'], ['Senses', sheet.senses || '—'], ['Skills', sheet.skills || '—'], ['Languages', (sheet.languages || []).join(', ') || '—']].forEach(([label, value]) => { const item = make('div'); item.append(make('dt', '', label), make('dd', '', String(value ?? '—'))); stats.append(item); });
    details.append(stats);
    if (sheet.actions?.length) { const actions = make('div', 'monster-action-list'); actions.append(make('h4', '', 'Actions')); sheet.actions.forEach((action) => { const item = make('p'); item.append(make('strong', '', `${action.name}. `), document.createTextNode(action.description)); actions.append(item); }); details.append(actions); }
    section.append(details);
  } else {
    [['overview', 'Overview'], ['skills', 'Skills'], ['proficiencies', 'Proficiencies']].forEach(([key, label], index) => { const button = make('button', `sheet-tab${index ? '' : ' is-active'}`, label); button.type = 'button'; button.dataset.sheetTab = key; button.addEventListener('click', () => setCharacterSheetTab(key)); tabs.append(button); });
    abilities.dataset.sheetPanel = 'overview'; abilities.classList.add('is-active');
    const details = make('div', 'character-sheet-details');
    const overview = make('div', 'sheet-panel is-active'); overview.dataset.sheetPanel = 'overview'; const core = make('div', 'character-core-grid');
    const initiative = typeof sheet.initiative === 'object' ? `${sheet.initiative.display}${sheet.initiative.advantage ? ' adv.' : ''}` : (sheet.initiative || '—');
    [['AC', sheet.armorClass], ['Initiative', initiative], ['Proficiency', sheet.proficiencyBonus ? `+${sheet.proficiencyBonus}` : '—'], ['Speed', sheet.speedText || '—'], ['Passive Perception', sheet.passiveSenses?.Perception ?? '—']].forEach(([label, value]) => { const item = make('div'); item.append(make('small', '', label), make('strong', '', String(value ?? '—'))); core.append(item); });
    overview.append(core);

    const saves = make('div', 'sheet-reference-block'); saves.append(make('h4', '', 'Saving throws'));
    const saveGrid = make('div', 'save-grid'); Object.entries(sheet.savingThrows || {}).forEach(([label, save]) => { const item = make('span', save.proficient ? 'is-proficient' : ''); item.append(make('small', '', label), make('strong', '', modifierText(save.value))); saveGrid.append(item); }); saves.append(saveGrid); overview.append(saves); details.append(overview);

    const skillBlock = make('div', 'sheet-reference-block sheet-panel'); skillBlock.dataset.sheetPanel = 'skills'; skillBlock.append(make('h4', '', 'Skills'));
    const skillGrid = make('div', 'skill-grid'); (sheet.skills || []).forEach((skill) => { const item = make('div', skill.proficiency !== 'none' ? 'is-proficient' : ''); const name = make('span'); name.append(document.createTextNode(skill.name), make('small', '', ` ${skill.ability}`)); const value = make('strong', '', modifierText(skill.value)); if (skill.proficiency === 'expertise') value.title = 'Expertise'; else if (skill.proficiency === 'proficient') value.title = 'Proficient'; skillGrid.append(item); item.append(name, value); }); skillBlock.append(skillGrid); details.append(skillBlock);

    const proficiencyBlock = make('div', 'sheet-reference-block sheet-panel'); proficiencyBlock.dataset.sheetPanel = 'proficiencies'; proficiencyBlock.append(make('h4', '', 'Proficiencies & languages'));
    const proficiencyList = make('dl', 'proficiency-list'); const groups = [['Armor', sheet.proficiencies?.armor], ['Weapons', sheet.proficiencies?.weapons], ['Tools', sheet.proficiencies?.tools], ['Languages', sheet.languages]]; groups.forEach(([label, values]) => { const item = make('div'); item.append(make('dt', '', label), make('dd', '', Array.isArray(values) && values.length ? values.join(', ') : 'None')); proficiencyList.append(item); }); proficiencyBlock.append(proficiencyList); details.append(proficiencyBlock);
    section.append(details);
  }
}

function setCharacterSheetTab(tab) {
  $$('.sheet-tab', $('#member-dialog-sheet')).forEach((button) => button.classList.toggle('is-active', button.dataset.sheetTab === tab));
  $$('[data-sheet-panel]', $('#member-dialog-sheet')).forEach((panel) => panel.classList.toggle('is-active', panel.dataset.sheetPanel === tab));
}

function openEntryDialog(entry = null) {
  const isStory = state.section === 'stories'; const form = $('#entry-form'); form.reset();
  form.elements.id.value = entry?.id || '';
  $('#entry-eyebrow').textContent = entry ? 'Edit chronicle entry' : (isStory ? 'Add to the story' : 'Add to the cast');
  $('#entry-heading').textContent = entry ? `Edit ${isStory ? entry.title : entry.name}` : (isStory ? 'New story detail' : 'New NPC');
  $('#entry-help').textContent = isStory ? 'Record lore, discoveries, choices or important events.' : 'Create a permanent NPC entry for this campaign.';
  $('#entry-title-label').textContent = isStory ? 'Title' : 'NPC name'; form.elements.title.placeholder = isStory ? 'The black key' : 'Baron Veldran';
  $('#entry-submit').textContent = entry ? 'Save changes' : (isStory ? 'Publish story detail' : 'Add NPC'); $('#story-link-help').hidden = !isStory;
  $('#story-tracking-fields').classList.toggle('is-hidden', !isStory); $('#npc-tracking-fields').classList.toggle('is-hidden', isStory);
  if (entry) {
    form.elements.title.value = isStory ? entry.title : entry.name;
    form.elements.summary.value = entry.summary;
    form.elements.tags.value = (entry.tags || []).join(', '); form.elements.pinned.checked = Boolean(entry.pinned);
    form.elements.visualSkin.value = entry.visualSkin || '';
    if (isStory) { form.elements.entryType.value = entry.entryType || 'event'; form.elements.status.value = entry.status || 'open'; }
    else { form.elements.npcStatus.value = entry.status || 'unknown'; form.elements.location.value = entry.location || ''; form.elements.affiliation.value = entry.affiliation || ''; }
  }
  syncStoryStatusField();
  const canControlVisibility = state.isAdmin && (!entry || isDmAuthoredEntry(entry));
  $('#entry-visibility-field').classList.toggle('is-hidden', !canControlVisibility);
  form.elements.hiddenFromPlayers.checked = canControlVisibility && Boolean(entry?.hiddenFromPlayers);
  syncEntryVisibilityControl();
  $('#npc-name-suggestions').classList.add('is-hidden');
  $('#npc-name-suggestions').replaceChildren();
  renderLinkedRecordPicker(entry);
  form.dataset.dirty = 'false'; $('#entry-error').textContent = ''; $('#entry-dialog').showModal();
}

function renderLinkedRecordPicker(entry = null) {
  const picker = $('#linked-record-picker'); picker.replaceChildren(); const currentKey = entry ? `${state.section}:${entry.id}` : '';
  const selected = new Set(entry?.linkedRecords || []); const records = [
    ...state.stories.map((item) => ({ section: 'stories', entry: item })),
    ...state.npcs.map((item) => ({ section: 'npcs', entry: item }))
  ].filter((record) => `${record.section}:${record.entry.id}` !== currentKey);
  if (!records.length) { picker.append(make('p', 'muted-note', 'Add another campaign record first.')); return; }
  records.forEach((record) => { const key = `${record.section}:${record.entry.id}`; const label = make('label', 'linked-record-option'); const input = document.createElement('input'); input.type = 'checkbox'; input.name = 'linkedRecords'; input.value = key; input.checked = selected.has(key); const copy = make('span'); copy.append(make('strong', '', record.entry.name || record.entry.title), make('small', '', record.section === 'npcs' ? 'NPC' : (record.entry.entryType || 'Story detail'))); label.append(input, copy); picker.append(label); });
}

function selectedLinkedRecords(form) { return $$('input[name="linkedRecords"]:checked', form).map((input) => input.value); }

function syncEntryVisibilityControl() {
  const hidden = $('#entry-form').elements.hiddenFromPlayers.checked;
  const control = $('#entry-visibility-field'); const stateLabel = $('#entry-visibility-state');
  control.classList.toggle('is-active', hidden);
  stateLabel.textContent = hidden ? '🔒 DM only' : 'Visible to players';
}

function syncStoryStatusField() {
  const form = $('#entry-form'); const tracksThread = ['quest', 'clue'].includes(form.elements.entryType.value);
  $('#story-status-field').classList.toggle('is-hidden', state.section !== 'stories' || !tracksThread);
  form.elements.status.disabled = !tracksThread;
}

function renderNpcNameSuggestions() {
  const form = $('#entry-form'); const suggestions = $('#npc-name-suggestions'); suggestions.replaceChildren();
  if (state.section !== 'npcs') { suggestions.classList.add('is-hidden'); return; }
  const query = form.elements.title.value.trim().toLocaleLowerCase();
  if (query.length < 2) { suggestions.classList.add('is-hidden'); return; }
  const hits = state.npcs
    .filter((npc) => npc.name.toLocaleLowerCase().includes(query) && npc.id !== form.elements.id.value)
    .slice(0, 6);
  if (!hits.length) { suggestions.classList.add('is-hidden'); return; }
  hits.forEach((npc) => {
    const option = make('button', 'name-suggestion'); option.type = 'button'; option.setAttribute('role', 'option');
    const mark = make('span', 'suggestion-mark', initials(npc.name));
    const copy = make('span', 'suggestion-copy'); copy.append(make('strong', '', npc.name), make('small', '', npc.summary.slice(0, 110)));
    option.append(mark, copy, make('span', 'suggestion-action', 'Use existing'));
    option.addEventListener('click', () => selectNpcSuggestion(npc)); suggestions.append(option);
  });
  suggestions.classList.remove('is-hidden');
}

function selectNpcSuggestion(npc) {
  const form = $('#entry-form');
  form.elements.id.value = npc.id;
  form.elements.title.value = npc.name;
  form.elements.summary.value = npc.summary;
  form.elements.npcStatus.value = npc.status || 'unknown';
  form.elements.location.value = npc.location || '';
  form.elements.affiliation.value = npc.affiliation || '';
  form.elements.tags.value = (npc.tags || []).join(', ');
  form.elements.pinned.checked = Boolean(npc.pinned);
  renderLinkedRecordPicker(npc);
  const canControlVisibility = state.isAdmin && isDmAuthoredEntry(npc);
  $('#entry-visibility-field').classList.toggle('is-hidden', !canControlVisibility);
  form.elements.hiddenFromPlayers.checked = canControlVisibility && Boolean(npc.hiddenFromPlayers);
  syncEntryVisibilityControl();
  $('#entry-eyebrow').textContent = 'Existing NPC';
  $('#entry-heading').textContent = `Edit ${npc.name}`;
  $('#entry-submit').textContent = 'Save changes';
  $('#npc-name-suggestions').classList.add('is-hidden');
  form.elements.summary.focus();
}

async function requireAdmin(action) {
  const session = await api('/api/admin/session');
  if (session.authenticated) { state.isAdmin = true; return action(); }
  state.pendingAdminAction = action; $('#login-error').textContent = ''; $('#login-dialog').showModal();
}

function promptAdmin(action) {
  state.pendingAdminAction = action;
  $('#login-error').textContent = '';
  $('#login-form').reset();
  $('#login-dialog').showModal();
}

async function openAdmin() {
  if (!state.campaign) return;
  state.isAdmin = true; $('#campaign-edit-button').classList.remove('is-hidden'); renderContent();
  await Promise.all([loadAdminParty(), loadPlayerLinkSettings()]); $('#admin-dialog').showModal();
}

async function openBookWorkspace(push = true) {
  state.bookWorkspace = normalizeBookWorkspace(await api(`/api/admin/campaigns/${state.campaign.id}/book-workspace`));
  const form = $('#book-link-form');
  form.elements.title.value = state.bookWorkspace.book?.title || '';
  form.elements.url.value = state.bookWorkspace.book?.url || '';
  $('#book-link-error').textContent = '';
  resetBookNoteForm();
  renderBookWorkspace();
  $('#landing-view').classList.add('is-hidden'); $('#player-landing-view').classList.add('is-hidden'); $('#campaign-view').classList.add('is-hidden');
  $('#book-workspace-view').classList.remove('is-hidden');
  $('#book-page-title').textContent = `${state.campaign.name} — Campaign book`;
  if (state.bookWorkspace.book?.url) loadBookReader(state.bookWorkspace.book.url);
  document.title = `Campaign book · ${state.campaign.name}`;
  if (push) history.pushState({}, '', `/campaign/${state.campaign.slug}/book`);
  loadBookOutline().catch(() => {});
}

function closeBookWorkspace(push = true) {
  $('#book-workspace-view').classList.add('is-hidden'); $('#campaign-view').classList.remove('is-hidden');
  document.title = `${state.campaign.name} · The Shared Chronicle`;
  if (push) history.pushState({}, '', `/campaign/${state.campaign.slug}`);
}

function loadBookReader(value) {
  let url;
  try {
    url = new URL(value);
    if (url.protocol !== 'https:' || (url.hostname !== '5e.tools' && !url.hostname.endsWith('.5e.tools'))) throw new Error();
  } catch {
    showToast('Use a valid HTTPS link on 5e.tools.', true); return false;
  }
  const normalized = url.toString(); const frame = $('#book-reader-frame');
  $('#book-reader-url').value = normalized; $('#book-reader-external').href = normalized;
  $('#book-reader-empty').classList.add('is-hidden');
  if (frame.dataset.current !== normalized) { frame.src = normalized; frame.dataset.current = normalized; }
  return true;
}

function renderBookWorkspace() {
  const { book, notes } = normalizeBookWorkspace(state.bookWorkspace);
  $('#book-current').classList.toggle('is-hidden', !book);
  if (book) {
    $('#book-current-title').textContent = book.title;
    $('#book-current-link').href = book.url;
  }
  const term = $('#book-note-search').value.trim().toLocaleLowerCase();
  const matches = notes.filter((note) => !term || `${note.title} ${note.location} ${note.body}`.toLocaleLowerCase().includes(term));
  const list = $('#book-note-list'); list.replaceChildren();
  if (!matches.length) {
    const empty = make('div', 'book-note-empty', book ? 'No matching notes yet.' : 'Link a campaign book to begin.');
    list.append(empty); return;
  }
  matches.forEach((note) => {
    const card = make('article', `book-note-shortcut${note.pinned ? ' is-pinned' : ''}`);
    const copy = make('button', 'book-note-select'); copy.type = 'button';
    const title = make('strong', '', note.title);
    if (note.pinned) title.prepend(make('span', 'pin-mark', '📌 '));
    copy.append(title, make('small', '', note.location || 'Unlabelled location'));
    copy.addEventListener('click', () => { editBookNote(note); if (note.deepLink) loadBookReader(note.deepLink); }); card.append(copy);
    if (note.deepLink) {
      const jump = make('button', 'book-note-jump', 'View'); jump.type = 'button'; jump.title = 'Show this place beside the note'; jump.addEventListener('click', () => loadBookReader(note.deepLink)); card.append(jump);
    }
    list.append(card);
  });
}

async function loadBookOutline() {
  const wrapper = $('#book-outline'); const status = $('#book-outline-status');
  state.bookOutline = null;
  wrapper.classList.toggle('is-hidden', !state.bookWorkspace.book);
  $('#book-outline-list').replaceChildren();
  if (!state.bookWorkspace.book) return;
  status.textContent = 'Recognizing chapters and sections…';
  try {
    state.bookOutline = await api(`/api/admin/campaigns/${state.campaign.id}/book-workspace/outline`);
    status.textContent = state.bookOutline.correctedLink ? `Recognized ${state.bookOutline.title}; corrected the saved link identifier for navigation.` : `Recognized ${state.bookOutline.title}.`;
    renderBookOutline();
  } catch (error) {
    status.textContent = error.message;
    $('#book-outline-count').textContent = '';
  }
}

function renderBookOutline() {
  if (!state.bookOutline) return;
  const term = $('#book-outline-search').value.trim().toLocaleLowerCase();
  const list = $('#book-outline-list'); list.replaceChildren();
  const chapterMatches = state.bookOutline.chapters.map((chapter) => ({
    ...chapter,
    visibleSections: chapter.sections.filter((section) => !term || section.name.toLocaleLowerCase().includes(term))
  })).filter((chapter) => !term || chapter.label.toLocaleLowerCase().includes(term) || chapter.visibleSections.length);
  const sectionCount = state.bookOutline.chapters.reduce((total, chapter) => total + chapter.sections.length, 0);
  $('#book-outline-count').textContent = `${state.bookOutline.chapters.length} chapters · ${sectionCount} places`;
  if (!chapterMatches.length) { list.append(make('div', 'book-note-empty', 'No matching chapter or area.')); return; }
  chapterMatches.forEach((chapter) => {
    const group = make('details', 'outline-chapter'); group.open = Boolean(term);
    const summary = make('summary', 'outline-chapter-summary');
    const label = make('button', 'outline-jump', chapter.label); label.type = 'button';
    label.addEventListener('click', (event) => { event.preventDefault(); loadBookReader(chapter.url); });
    const pin = make('button', 'outline-pin', '+ Pin'); pin.type = 'button'; pin.title = `Create a note at ${chapter.label}`;
    pin.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); prepareBookNoteLocation(chapter.label, chapter.url); });
    summary.append(label, pin); group.append(summary);
    const sections = term && chapter.label.toLocaleLowerCase().includes(term) ? chapter.sections : chapter.visibleSections;
    if (sections.length) {
      const sectionList = make('div', 'outline-sections');
      sections.forEach((section) => {
        const row = make('div', `outline-section depth-${Math.min(section.depth || 0, 2)}`);
        const jump = make('button', 'outline-section-jump', section.name); jump.type = 'button';
        jump.addEventListener('click', () => loadBookReader(section.url));
        const sectionPin = make('button', 'outline-pin', '+'); sectionPin.type = 'button'; sectionPin.title = `Pin ${section.name}`;
        sectionPin.addEventListener('click', () => prepareBookNoteLocation(`${chapter.label} — ${section.name}`, section.url));
        row.append(jump, sectionPin); sectionList.append(row);
      });
      group.append(sectionList);
    }
    list.append(group);
  });
}

function prepareBookNoteLocation(location, url) {
  resetBookNoteForm();
  const form = $('#book-note-form');
  form.elements.title.value = location.split(' — ').at(-1);
  form.elements.location.value = location;
  form.elements.deepLink.value = url;
  form.elements.pinned.checked = true;
  loadBookReader(url);
  form.elements.body.focus();
}

function resetBookNoteForm() {
  const form = $('#book-note-form'); form.reset(); form.elements.id.value = '';
  form.elements.deepLink.value = $('#book-reader-url').value || state.bookWorkspace.book?.url || '';
  $('#book-note-heading').textContent = 'Add a note'; $('#book-note-error').textContent = '';
  $('#delete-book-note').classList.add('is-hidden');
}

function editBookNote(note) {
  const form = $('#book-note-form');
  form.elements.id.value = note.id; form.elements.title.value = note.title;
  form.elements.location.value = note.location || ''; form.elements.deepLink.value = note.deepLink || '';
  form.elements.body.value = note.body || ''; form.elements.pinned.checked = Boolean(note.pinned);
  $('#book-note-heading').textContent = `Edit ${note.title}`; $('#book-note-error').textContent = '';
  $('#delete-book-note').classList.remove('is-hidden');
}

async function refreshBookWorkspace() {
  state.bookWorkspace = normalizeBookWorkspace(await api(`/api/admin/campaigns/${state.campaign.id}/book-workspace`));
  renderBookWorkspace();
}

function normalizeBookWorkspace(payload) {
  return {
    book: payload?.book && typeof payload.book === 'object' ? payload.book : null,
    notes: Array.isArray(payload?.notes) ? payload.notes : []
  };
}

async function loadAdminParty() {
  state.adminParty = await api(`/api/admin/campaigns/${state.campaign.id}/party`); renderAdminParty(); resetMemberForm();
}

async function loadPlayerLinkSettings() {
  const result = await api(`/api/admin/campaigns/${state.campaign.id}/player-link`);
  $('#player-link-result').classList.toggle('is-hidden', !result.enabled);
  $('#create-player-link').classList.toggle('is-hidden', result.enabled);
  $('#player-link-url').value = result.url || '';
}

async function createPlayerLink(rotate = false) {
  try {
    const result = await api(`/api/admin/campaigns/${state.campaign.id}/player-link`, { method: 'POST', body: JSON.stringify({ rotate }) });
    $('#player-link-result').classList.remove('is-hidden'); $('#create-player-link').classList.add('is-hidden'); $('#player-link-url').value = result.url;
    showToast(rotate ? 'Player link replaced.' : 'Player link created.');
  } catch (error) { showToast(error.message, true); }
}

async function copyPlayerLink() {
  const input = $('#player-link-url');
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(input.value);
    else { input.select(); document.execCommand('copy'); }
    showToast('Player link copied.');
  } catch { input.select(); showToast('Select and copy the link manually.'); }
}

async function revokePlayerLink() {
  if (!confirm('Revoke this player link? The link and all player sessions created through it will stop working.')) return;
  try {
    await api(`/api/admin/campaigns/${state.campaign.id}/player-link`, { method: 'DELETE' });
    $('#player-link-result').classList.add('is-hidden'); $('#create-player-link').classList.remove('is-hidden'); $('#player-link-url').value = '';
    showToast('Player link revoked.');
  } catch (error) { showToast(error.message, true); }
}

function renderAdminParty() {
  const list = $('#admin-member-list'); list.replaceChildren();
  if (!state.adminParty.length) list.append(make('p', 'muted-note', 'No party members yet.'));
  state.adminParty.forEach((member, index) => {
    const row = make('article', `admin-member${member.archived ? ' is-archived' : ''}`); row.append(avatar(member, 'avatar-admin'));
    const copy = make('div', 'admin-member-copy'); const owner = member.ownerId ? state.adminParty.find((item) => item.id === member.ownerId) : null; copy.append(make('strong', '', member.name), make('small', '', `${kindLabels[member.kind]}${owner ? ` · ${owner.name}` : ''}`)); row.append(copy);
    const actions = make('div', 'row-actions');
    const up = make('button', 'icon-button small', '↑'); up.type = 'button'; up.disabled = index === 0; up.addEventListener('click', () => moveMember(index, -1));
    const down = make('button', 'icon-button small', '↓'); down.type = 'button'; down.disabled = index === state.adminParty.length - 1; down.addEventListener('click', () => moveMember(index, 1));
    const edit = make('button', 'button button-ghost small-button', 'Edit'); edit.type = 'button'; edit.addEventListener('click', () => resetMemberForm(member)); actions.append(up, down, edit); row.append(actions); list.append(row);
  });
}

function resetMemberForm(member = null) {
  const form = $('#member-form'); form.reset(); state.currentImport = null;
  form.elements.id.value = member?.id || ''; form.elements.kind.value = member?.kind || 'player-character'; form.elements.name.value = member?.name || ''; form.elements.playerName.value = member?.playerName || ''; form.elements.level.value = member?.level || ''; form.elements.classes.value = member?.classes || ''; form.elements.species.value = member?.species || ''; form.elements.tagline.value = member?.tagline || ''; form.elements.avatar.value = member?.avatar || ''; form.elements.dndBeyondUrl.value = member?.dndBeyondUrl || ''; form.elements.present.checked = member?.present ?? true; form.elements.archived.checked = member?.archived ?? false;
  form.elements.maxHitPoints.value = member?.hp?.max || member?.dndBeyond?.hitPoints || '';
  const source = member?.characterSource || (member?.dndBeyond ? 'dndbeyond' : (member ? 'manual' : 'dndbeyond'));
  const sourceInput = form.querySelector(`input[name="characterSource"][value="${source}"]`); if (sourceInput) sourceInput.checked = true;
  form.dataset.hasSheet = String(Boolean(member?.dndBeyond)); form.dataset.dirty = 'false'; populateOwners(member?.ownerId || ''); updateMemberMode(); $('#member-form-heading').textContent = member ? `Edit ${member.name}` : 'Add party member'; $('#remove-member-button').classList.toggle('is-hidden', !member); $('#member-error').textContent = '';
}

function populateOwners(selected = '') {
  const select = $('#member-form').elements.ownerId; select.replaceChildren(new Option('Choose an owner…', ''));
  state.adminParty.filter((member) => !companionKinds.has(member.kind) && !member.archived).forEach((member) => select.append(new Option(member.name, member.id))); select.value = selected;
}

function updateMemberMode() {
  const form = $('#member-form'); const kind = form.elements.kind.value; const isCompanion = companionKinds.has(kind); const isCharacter = kind === 'player-character' || kind === 'guest'; const supportsSheet = isCharacter || isCompanion;
  const source = form.querySelector('input[name="characterSource"]:checked')?.value || 'dndbeyond';
  const isManual = supportsSheet && source === 'manual';
  $('#character-source-picker').classList.toggle('is-hidden', !supportsSheet);
  $('#ddb-import-panel').classList.toggle('is-hidden', !supportsSheet || isManual);
  $('#owner-field').classList.toggle('is-hidden', !isCompanion); form.elements.ownerId.required = isCompanion;
  $('#companion-hp-field').classList.toggle('is-hidden', !isCompanion);
  $('#ddb-import-title').textContent = isCompanion ? 'Import a public character or monster' : 'Start with a public character sheet';
  $('#ddb-import-help').textContent = isCompanion ? 'Character sheets and public monster stat blocks can provide token art, HP and notable stats.' : 'Only public D&D Beyond character sheets can be imported automatically.';
  const canSave = !supportsSheet || isManual || Boolean(state.currentImport) || form.dataset.hasSheet === 'true';
  const lockImportedFields = supportsSheet && !isManual && !state.currentImport && !form.elements.id.value;
  form.elements.avatarFile.disabled = lockImportedFields;
  $$('[data-character-field]', form).forEach((field) => { field.disabled = lockImportedFields; }); $('#member-submit').disabled = !canSave;
  if (supportsSheet && !isManual && !state.currentImport) { $('#ddb-import-status').className = 'import-status is-pending'; $('#ddb-import-status').textContent = form.dataset.hasSheet === 'true' ? 'Existing public sheet data will be kept. Import again to synchronise.' : 'Waiting for a public D&D Beyond sheet.'; }
  if (!supportsSheet || isManual) { $('#ddb-import-status').className = 'import-status'; $('#ddb-import-status').textContent = ''; }
}

function applyImportedCharacter(result, source = 'public') {
  const form = $('#member-form'); const character = result.character;
  state.currentImport = { ...result, source };
  form.querySelector('input[name="characterSource"][value="dndbeyond"]').checked = true;
  form.elements.dndBeyondUrl.value = character.sheetUrl; form.elements.name.value = character.name || ''; form.elements.level.value = character.level || ''; form.elements.classes.value = character.classesText || ''; form.elements.species.value = character.species || ''; form.elements.avatar.value = character.avatar || ''; form.dataset.hasSheet = 'true'; updateMemberMode();
  if (companionKinds.has(form.elements.kind.value)) form.elements.maxHitPoints.value = character.hitPoints || '';
  $('#ddb-import-status').className = 'import-status is-success'; $('#ddb-import-status').textContent = character.sourceType === 'monster' ? `✓ ${character.name} · AC ${character.armorClass || '?'} · ${character.hitPoints || '?'} HP · CR ${character.challengeRating || '?'}` : `✓ ${character.name} · level ${character.level || '?'} · ${character.classesText || 'class unknown'}`; $('#member-form-heading').textContent = form.elements.id.value ? `Edit ${character.name}` : `Add ${character.name}`;
}

async function moveMember(index, direction) {
  const next = index + direction; if (next < 0 || next >= state.adminParty.length) return;
  [state.adminParty[index], state.adminParty[next]] = [state.adminParty[next], state.adminParty[index]]; renderAdminParty();
  try { await api(`/api/admin/campaigns/${state.campaign.id}/party/reorder`, { method: 'POST', body: JSON.stringify({ orderedIds: state.adminParty.map((member) => member.id) }) }); await openCampaign(state.campaign.id, false); }
  catch (error) { showToast(error.message, true); await loadAdminParty(); }
}

async function removeSelectedMember() {
  const id = $('#member-form').elements.id.value; const member = state.adminParty.find((item) => item.id === id);
  if (!member) return;
  const companions = state.adminParty.filter((item) => item.ownerId === member.id);
  const companionNotice = companions.length ? ` This will also remove ${companions.length} attached ${companions.length === 1 ? 'companion' : 'companions'}.` : '';
  if (!confirm(`Remove ${member.name} from the party?${companionNotice}`)) return;
  try {
    await api(`/api/admin/campaigns/${state.campaign.id}/party/${member.id}`, { method: 'DELETE' });
    await Promise.all([loadAdminParty(), openCampaign(state.campaign.id, false)]); showToast(`${member.name} removed from the party.`);
  } catch (error) { showToast(error.message, true); }
}

async function resyncAllSheets() {
  const button = $('#resync-sheets-button'); button.disabled = true; button.textContent = 'Re-syncing…';
  try {
    const result = await api(`/api/admin/campaigns/${state.campaign.id}/party/resync`, { method: 'POST', body: '{}' });
    await Promise.all([loadAdminParty(), openCampaign(state.campaign.id, false)]);
    if (result.failed.length) showToast(`${result.updated.length} synced; failed: ${result.failed.map((item) => item.name).join(', ')}.`, true);
    else showToast(result.updated.length ? `${result.updated.length} public ${result.updated.length === 1 ? 'sheet' : 'sheets'} re-synced.` : 'No active public sheets to re-sync.');
  } catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; button.textContent = 'Re-sync sheets'; }
}

function bindEvents() {
  $$('[data-home]').forEach((item) => item.addEventListener('click', (event) => {
    event.preventDefault();
    if (state.isAdmin) showLanding();
    else requireAdmin(() => showLanding()).catch((error) => showToast(error.message, true));
  }));
  $('#add-story-button').addEventListener('click', () => { state.section = 'stories'; openEntryDialog(); });
  $('#add-npc-button').addEventListener('click', () => { state.section = 'npcs'; openEntryDialog(); });
  $('#entry-form').elements.title.addEventListener('input', renderNpcNameSuggestions);
  $('#entry-form').elements.entryType.addEventListener('change', syncStoryStatusField);
  $('#entry-form').elements.hiddenFromPlayers.addEventListener('change', syncEntryVisibilityControl);
  $('#story-search').addEventListener('input', renderContent);
  $('#npc-search').addEventListener('input', renderContent);
  $('#story-filter').addEventListener('change', renderContent);
  $('#npc-filter').addEventListener('change', renderContent);
  $('#global-search').addEventListener('input', renderCampaignView);
  $$('[data-campaign-mode]').forEach((button) => button.addEventListener('click', () => { state.mode = button.dataset.campaignMode; $('#global-search').value = ''; renderCampaignView(); }));
  addEventListener('keydown', (event) => {
    if (event.key === '/' && !$('dialog[open]') && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) { event.preventDefault(); $('#global-search').focus(); }
    if (event.key === 'Escape' && $('#global-search').value && !$('dialog[open]')) { $('#global-search').value = ''; renderCampaignView(); $('#global-search').focus(); }
    if (event.key === 'Escape' && $('#member-preview')?.classList.contains('is-visible')) scheduleMemberPreviewClose(true);
  });
  $('#choose-dm-button').addEventListener('click', () => requireAdmin(() => openCampaign(state.pendingCampaignIdentifier, false)).catch((error) => showToast(error.message, true)));
  $('#add-campaign-button').addEventListener('click', () => requireAdmin(() => openCampaignDialog()).catch((error) => showToast(error.message, true)));
  $('#landing-admin-button').addEventListener('click', () => requireAdmin(async () => { await loadCampaigns(); await openBackupAdmin(); }).catch((error) => showToast(error.message, true)));
  $('#campaign-edit-button').addEventListener('click', () => requireAdmin(() => openCampaignDialog(state.campaign)).catch((error) => showToast(error.message, true)));
  $('#book-workspace-button').addEventListener('click', () => requireAdmin(openBookWorkspace).catch((error) => showToast(error.message, true)));
  $('#close-book-workspace').addEventListener('click', () => closeBookWorkspace());
  $('#admin-button').addEventListener('click', () => requireAdmin(openAdmin).catch((error) => showToast(error.message, true)));

  $('#book-link-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('button[type="submit"]', form); submit.disabled = true; $('#book-link-error').textContent = '';
    try {
      await api(`/api/admin/campaigns/${state.campaign.id}/book-workspace/book`, { method: 'PUT', body: JSON.stringify({ title: form.elements.title.value, url: form.elements.url.value }) });
      await refreshBookWorkspace(); loadBookReader(form.elements.url.value); await loadBookOutline(); showToast('Campaign book linked and chapters recognized.');
    } catch (error) { $('#book-link-error').textContent = error.message; } finally { submit.disabled = false; }
  });
  $('#book-note-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('button[type="submit"]', form); submit.disabled = true; $('#book-note-error').textContent = '';
    try {
      const id = form.elements.id.value;
      const payload = { title: form.elements.title.value, location: form.elements.location.value, deepLink: form.elements.deepLink.value, body: form.elements.body.value, pinned: form.elements.pinned.checked };
      const base = `/api/admin/campaigns/${state.campaign.id}/book-workspace/notes`;
      await api(id ? `${base}/${id}` : base, { method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload) });
      resetBookNoteForm(); await refreshBookWorkspace(); showToast(id ? 'Private book note updated.' : 'Private book note added.');
    } catch (error) { $('#book-note-error').textContent = error.message; } finally { submit.disabled = false; }
  });
  $('#new-book-note').addEventListener('click', resetBookNoteForm);
  $('#cancel-book-note').addEventListener('click', resetBookNoteForm);
  $('#book-note-search').addEventListener('input', renderBookWorkspace);
  $('#book-outline-search').addEventListener('input', renderBookOutline);
  $('#book-reader-form').addEventListener('submit', (event) => { event.preventDefault(); loadBookReader($('#book-reader-url').value); });
  $('#delete-book-note').addEventListener('click', async () => {
    const id = $('#book-note-form').elements.id.value;
    if (!id || !confirm('Delete this private book note?')) return;
    try {
      await api(`/api/admin/campaigns/${state.campaign.id}/book-workspace/notes/${id}`, { method: 'DELETE' });
      resetBookNoteForm(); await refreshBookWorkspace(); showToast('Private book note deleted.');
    } catch (error) { $('#book-note-error').textContent = error.message; }
  });

  $('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; $('#login-error').textContent = '';
    try { await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: form.elements.password.value }) }); state.isAdmin = true; state.playerSession = null; form.reset(); $('#login-dialog').close(); const action = state.pendingAdminAction; state.pendingAdminAction = null; if (action) await action(); }
    catch (error) { $('#login-error').textContent = error.message; }
  });

  $('#secret-words-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('button[type="submit"]', form); submit.disabled = true; $('#secret-words-error').textContent = '';
    try {
      await api(`/api/campaign-access/${encodeURIComponent(state.pendingCampaignIdentifier)}/unlock`, { method: 'POST', body: JSON.stringify({ secretWords: form.elements.secretWords.value }) });
      form.reset(); $('#secret-words-dialog').close(); await loadCampaignAccess(state.pendingCampaignIdentifier, false);
    } catch (error) { $('#secret-words-error').textContent = error.message; }
    finally { submit.disabled = false; }
  });

  $('#backup-settings-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('button[type="submit"]', form); submit.disabled = true; $('#backup-settings-error').textContent = '';
    try {
      await api('/api/admin/backups/settings', { method: 'PATCH', body: JSON.stringify({ limit: Number(form.elements.limit.value), cadenceHours: Number(form.elements.cadenceHours.value) }) });
      state.backupAdmin = await api('/api/admin/backups'); renderBackupAdmin(); showToast('Backup settings saved.');
    } catch (error) { $('#backup-settings-error').textContent = error.message; }
    finally { submit.disabled = false; }
  });

  $('#create-backup-now').addEventListener('click', async (event) => {
    const button = event.currentTarget; button.disabled = true; $('#backup-settings-error').textContent = '';
    try {
      const result = await api('/api/admin/backups', { method: 'POST', body: '{}' });
      state.backupAdmin = await api('/api/admin/backups'); renderBackupAdmin(); showToast(`${result.created.length} campaign backup${result.created.length === 1 ? '' : 's'} created.`);
    } catch (error) { $('#backup-settings-error').textContent = error.message; }
    finally { button.disabled = false; }
  });

  $('#backup-admin-logout').addEventListener('click', async () => {
    await api('/api/admin/logout', { method: 'POST', body: '{}' }); state.isAdmin = false; $('#backup-admin-dialog').close(); await loadCampaigns(); showToast('Admin session closed.');
  });

  $('#campaign-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('button[type="submit"]', form); submit.disabled = true; $('#campaign-error').textContent = '';
    try {
      const payload = Object.fromEntries(new FormData(form)); const id = payload.id; delete payload.id;
      payload.removeSecretWords = form.elements.removeSecretWords.checked;
      const saved = await api(id ? `/api/admin/campaigns/${id}` : '/api/admin/campaigns', { method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload) });
      form.reset(); $('#campaign-dialog').close(); await loadCampaigns(); await openCampaign(saved.id, !id); showToast(id ? 'Campaign updated.' : 'Campaign created.');
    }
    catch (error) { $('#campaign-error').textContent = error.message; } finally { submit.disabled = false; }
  });

  $('#entry-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('#entry-submit'); submit.disabled = true; $('#entry-error').textContent = '';
    try {
      const data = new FormData(form); const payload = { title: data.get('title'), summary: data.get('summary'), visualSkin: data.get('visualSkin'), hiddenFromPlayers: form.elements.hiddenFromPlayers.checked, tags: data.get('tags'), pinned: form.elements.pinned.checked, linkedRecords: selectedLinkedRecords(form) };
      if (state.section === 'stories') Object.assign(payload, { entryType: data.get('entryType'), status: data.get('status') || 'open' });
      else Object.assign(payload, { npcStatus: data.get('npcStatus'), location: data.get('location'), affiliation: data.get('affiliation') });
      const id = data.get('id'); const publicUrl = `/api/campaigns/${state.campaign.id}/${state.section}`;
      await api(id ? `${publicUrl}/${id}` : publicUrl, { method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload) }); form.dataset.dirty = 'false'; form.reset(); $('#entry-dialog').close(); await openCampaign(state.campaign.id, false); showToast(id ? 'Entry updated.' : (state.section === 'stories' ? 'Story detail published.' : 'NPC added.'));
    } catch (error) { $('#entry-error').textContent = error.message; } finally { submit.disabled = false; }
  });

  $('#admin-logout').addEventListener('click', async () => { const slug = state.campaign?.slug; await api('/api/admin/logout', { method: 'POST', body: '{}' }); state.isAdmin = false; state.campaign = null; state.party = []; state.stories = []; state.npcs = []; $('#admin-dialog').close(); if (slug) await loadCampaignAccess(slug, false); else showLanding(false); showToast('Admin session closed.'); });
  $('#create-player-link').addEventListener('click', () => createPlayerLink(false));
  $('#copy-player-link').addEventListener('click', copyPlayerLink);
  $('#rotate-player-link').addEventListener('click', () => { if (confirm('Replace the player link? The old link and existing player sessions will stop working.')) createPlayerLink(true); });
  $('#revoke-player-link').addEventListener('click', revokePlayerLink);
  $('#edit-own-profile').addEventListener('click', openOwnProfile);
  $('#manage-companions').addEventListener('click', openCompanionManager);
  $('#clear-player-companion').addEventListener('click', () => resetPlayerCompanionForm());
  $('#player-import-companion').addEventListener('click', async () => {
    const form = $('#player-companion-form'); const button = $('#player-import-companion'); button.disabled = true; $('#player-companion-import-status').className = 'import-status is-loading'; $('#player-companion-import-status').textContent = 'Loading public sheet…';
    try {
      const result = await api('/api/player/dndbeyond/import', { method: 'POST', body: JSON.stringify({ url: form.elements.dndBeyondUrl.value }) }); const character = result.character;
      form.elements.dndBeyondUrl.value = character.sheetUrl || form.elements.dndBeyondUrl.value; form.elements.name.value = character.name || form.elements.name.value; form.elements.avatar.value = character.avatar || form.elements.avatar.value; form.elements.maxHitPoints.value = character.hitPoints || form.elements.maxHitPoints.value; if (!form.elements.currentHitPoints.value) form.elements.currentHitPoints.value = character.hitPoints || '';
      $('#player-companion-import-status').className = 'import-status is-success'; $('#player-companion-import-status').textContent = character.sourceType === 'monster' ? `✓ ${character.name} · AC ${character.armorClass || '?'} · ${character.hitPoints || '?'} HP · CR ${character.challengeRating || '?'}` : `✓ ${character.name} · ${character.hitPoints || '?'} maximum HP`;
    } catch (error) { $('#player-companion-import-status').className = 'import-status is-error'; $('#player-companion-import-status').textContent = error.message; } finally { button.disabled = false; }
  });
  $('#player-companion-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('#save-player-companion'); submit.disabled = true; $('#player-companion-error').textContent = '';
    try {
      let avatarUrl = form.elements.avatar.value; const file = form.elements.avatarFile.files[0]; if (file) { const uploadBody = new FormData(); uploadBody.append('avatar', file); avatarUrl = (await api('/api/player/upload', { method: 'POST', body: uploadBody })).url; }
      const payload = { kind: form.elements.kind.value, name: form.elements.name.value, dndBeyondUrl: form.elements.dndBeyondUrl.value, maxHitPoints: form.elements.maxHitPoints.value, currentHitPoints: form.elements.currentHitPoints.value, temporaryHitPoints: form.elements.temporaryHitPoints.value, tagline: form.elements.tagline.value, avatar: avatarUrl, present: true };
      const id = form.elements.id.value; await api(id ? `/api/player/companions/${id}` : '/api/player/companions', { method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload) });
      await openCampaign(state.campaign.id, false); renderPlayerCompanions(); resetPlayerCompanionForm(); showToast(id ? 'Token updated.' : 'Token created.');
    } catch (error) { $('#player-companion-error').textContent = error.message; } finally { submit.disabled = false; }
  });
  $('#delete-player-companion').addEventListener('click', async () => {
    const form = $('#player-companion-form'); const id = form.elements.id.value; if (!id || !confirm(`Remove ${form.elements.name.value || 'this token'}?`)) return;
    try { await api(`/api/player/companions/${id}`, { method: 'DELETE' }); await openCampaign(state.campaign.id, false); renderPlayerCompanions(); resetPlayerCompanionForm(); showToast('Token removed.'); } catch (error) { $('#player-companion-error').textContent = error.message; }
  });
  $('#member-bookmark-button').addEventListener('click', () => { if (state.currentMember) toggleBookmark('party', state.currentMember.id); });
  $('#member-hp-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const member = state.currentMember; if (!member) return; const form = event.currentTarget; const submit = $('button[type="submit"]', form); submit.disabled = true;
    try {
      const updated = await api(`/api/campaigns/${state.campaign.id}/companions/${member.id}/hp`, { method: 'PATCH', body: JSON.stringify({ current: form.elements.current.value, temp: form.elements.temp.value }) });
      const index = state.party.findIndex((item) => item.id === updated.id); if (index >= 0) state.party[index] = updated; state.currentMember = updated; renderParty(); renderMemberHp(updated); showToast(`${updated.name}'s HP updated.`);
    } catch (error) { showToast(error.message, true); } finally { submit.disabled = false; }
  });
  $('#player-logout').addEventListener('click', async () => {
    const campaignSlug = state.campaign?.slug;
    await api('/api/player/logout', { method: 'POST', body: '{}' }); state.playerSession = null;
    if (campaignSlug) await loadCampaignAccess(campaignSlug, true); else await route(false);
  });
  $('#new-member-button').addEventListener('click', () => resetMemberForm()); $('#cancel-member-edit').addEventListener('click', () => resetMemberForm());
  $('#remove-member-button').addEventListener('click', removeSelectedMember);
  $('#resync-sheets-button').addEventListener('click', resyncAllSheets);
  $('#member-form').elements.kind.addEventListener('change', () => { state.currentImport = null; updateMemberMode(); });
  $$('input[name="characterSource"]', $('#member-form')).forEach((input) => input.addEventListener('change', () => { state.currentImport = null; updateMemberMode(); }));
  $('#import-sheet-button').addEventListener('click', async () => {
    const form = $('#member-form'); const button = $('#import-sheet-button'); button.disabled = true; $('#ddb-import-status').className = 'import-status is-loading'; $('#ddb-import-status').textContent = 'Importing public sheet…';
    try { applyImportedCharacter(await api('/api/admin/dndbeyond/import', { method: 'POST', body: JSON.stringify({ url: form.elements.dndBeyondUrl.value }) }), 'public'); }
    catch (error) { $('#ddb-import-status').className = 'import-status is-error'; $('#ddb-import-status').textContent = error.message; } finally { button.disabled = false; }
  });
  $('#member-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('#member-submit'); submit.disabled = true; $('#member-error').textContent = '';
    try {
      let avatarUrl = form.elements.avatar.value; const file = form.elements.avatarFile.files[0];
      if (file) { const body = new FormData(); body.append('avatar', file); avatarUrl = (await api(`/api/admin/campaigns/${state.campaign.id}/upload`, { method: 'POST', body })).url; }
      const payload = { kind: form.elements.kind.value, characterSource: form.querySelector('input[name="characterSource"]:checked')?.value || 'manual', ownerId: form.elements.ownerId.value, name: form.elements.name.value, playerName: form.elements.playerName.value, level: form.elements.level.value, classes: form.elements.classes.value, species: form.elements.species.value, tagline: form.elements.tagline.value, avatar: avatarUrl, dndBeyondUrl: form.elements.dndBeyondUrl.value, maxHitPoints: form.elements.maxHitPoints.value, present: form.elements.present.checked, archived: form.elements.archived.checked };
      if (state.currentImport?.source === 'public') payload.forcePublicImport = true;
      const id = form.elements.id.value; const base = `/api/admin/campaigns/${state.campaign.id}/party`;
      await api(id ? `${base}/${id}` : base, { method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload) }); form.dataset.dirty = 'false'; await Promise.all([loadAdminParty(), openCampaign(state.campaign.id, false)]); showToast(id ? 'Party member updated.' : 'Party member added.');
    } catch (error) { $('#member-error').textContent = error.message; } finally { updateMemberMode(); }
  });

  $('#profile-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.currentTarget; const submit = $('button[type="submit"]', form); submit.disabled = true; $('#profile-error').textContent = '';
    try {
      let avatarUrl = form.elements.avatar.value; const file = form.elements.avatarFile.files[0];
      if (file) { const body = new FormData(); body.append('avatar', file); avatarUrl = (await api('/api/player/upload', { method: 'POST', body })).url; }
      const payload = { name: form.elements.name.value, playerName: form.elements.playerName.value, species: form.elements.species.value, classes: form.elements.classes.value, level: form.elements.level.value, tagline: form.elements.tagline.value, avatar: avatarUrl, dndBeyondUrl: form.elements.dndBeyondUrl.value, present: form.elements.present.checked };
      const updated = await api('/api/player/profile', { method: 'PATCH', body: JSON.stringify(payload) });
      state.playerSession.player = updated; $('#profile-dialog').close(); await openCampaign(state.campaign.id, false); showToast('Your character profile was updated.');
    } catch (error) { $('#profile-error').textContent = error.message; } finally { submit.disabled = false; }
  });

  const closeDialogSafely = (dialog) => { const dirty = $('form[data-dirty="true"]', dialog); if (dirty && !confirm('Discard your unsaved changes?')) return; if (dirty) dirty.dataset.dirty = 'false'; dialog.close(); };
  ['entry-form', 'member-form'].forEach((id) => document.getElementById(id)?.addEventListener('input', (event) => { event.currentTarget.dataset.dirty = 'true'; }));
  $$('[data-close-dialog]').forEach((button) => button.addEventListener('click', () => closeDialogSafely(document.getElementById(button.dataset.closeDialog))));
  $$('dialog').forEach((dialog) => { dialog.addEventListener('click', (event) => { if (event.target === dialog) closeDialogSafely(dialog); }); dialog.addEventListener('cancel', (event) => { if ($('form[data-dirty="true"]', dialog) && !confirm('Discard your unsaved changes?')) event.preventDefault(); }); });
  addEventListener('popstate', () => route(false));
}

async function route(push = false) {
  const [adminSession, playerSession] = await Promise.all([api('/api/admin/session'), api('/api/player/session')]);
  state.isAdmin = adminSession.authenticated; state.playerSession = playerSession.authenticated ? playerSession : null;
  if (playerSession.inviteToken) state.playerInviteToken = playerSession.inviteToken;
  const playerMatch = location.pathname.match(/^\/players\/([^/]+)$/);
  if (playerMatch) return loadPlayerInvite(decodeURIComponent(playerMatch[1]), push);
  const bookMatch = location.pathname.match(/^\/campaign\/([^/]+)\/book$/);
  if (bookMatch) {
    const identifier = decodeURIComponent(bookMatch[1]);
    return requireAdmin(async () => { await openCampaign(identifier, false); await openBookWorkspace(false); });
  }
  const match = location.pathname.match(/^\/campaign\/([^/]+)$/);
  if (match) {
    const identifier = decodeURIComponent(match[1]);
    return loadCampaignAccess(identifier, push);
  }
  return showLanding(push);
}

bindEvents();
route(false).catch((error) => { showLanding(false); showToast(error.message, true); });
