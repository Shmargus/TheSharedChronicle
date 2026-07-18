const crypto = require('node:crypto');

const COOKIE_NAME = 'campaign_admin';
const PLAYER_COOKIE_NAME = 'campaign_player';
const CAMPAIGN_ACCESS_COOKIE_NAME = 'campaign_access';
const SESSION_DURATION_SECONDS = 8 * 60 * 60;
const PLAYER_SESSION_DURATION_SECONDS = 30 * 24 * 60 * 60;
const CAMPAIGN_ACCESS_DURATION_SECONDS = 12 * 60 * 60;

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function parseCookies(header = '') {
  return Object.fromEntries(
    header.split(';').map((part) => {
      const separator = part.indexOf('=');
      if (separator < 0) return [part.trim(), ''];
      return [part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim())];
    }).filter(([key]) => key)
  );
}

function createAuth({ password, secret, secureCookie = false }) {
  const signingSecret = secret || crypto.createHash('sha256').update(`campaign-feed:${password}`).digest('hex');

  function sign(payload) {
    return crypto.createHmac('sha256', signingSecret).update(payload).digest('base64url');
  }

  function createToken() {
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_DURATION_SECONDS })).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }

  function verifyToken(token = '') {
    const [payload, signature] = token.split('.');
    if (!payload || !signature || !safeEqual(signature, sign(payload))) return false;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return Number(parsed.exp) > Math.floor(Date.now() / 1000);
    } catch {
      return false;
    }
  }

  function isAdmin(req) {
    return verifyToken(parseCookies(req.headers.cookie)[COOKIE_NAME]);
  }

  function requireAdmin(req, res, next) {
    if (!isAdmin(req)) return res.status(401).json({ error: 'Admin login required.' });
    next();
  }

  function setCookie(res) {
    res.cookie(COOKIE_NAME, createToken(), {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookie,
      maxAge: SESSION_DURATION_SECONDS * 1000,
      path: '/'
    });
  }

  function clearCookie(res) {
    res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'lax', secure: secureCookie, path: '/' });
  }

  return { clearCookie, isAdmin, passwordMatches: (candidate) => safeEqual(candidate, password), requireAdmin, setCookie };
}

function createPlayerAuth({ secret, secureCookie = false }) {
  const signingSecret = crypto.createHash('sha256').update(`campaign-player:${secret}`).digest('hex');

  function sign(payload) {
    return crypto.createHmac('sha256', signingSecret).update(payload).digest('base64url');
  }

  function createToken(campaignId, memberId, inviteToken) {
    const payload = Buffer.from(JSON.stringify({
      campaignId,
      memberId,
      inviteToken,
      exp: Math.floor(Date.now() / 1000) + PLAYER_SESSION_DURATION_SECONDS
    })).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }

  function getSession(req) {
    const token = parseCookies(req.headers.cookie)[PLAYER_COOKIE_NAME] || '';
    const [payload, signature] = token.split('.');
    if (!payload || !signature || !safeEqual(signature, sign(payload))) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return Number(parsed.exp) > Math.floor(Date.now() / 1000) && parsed.campaignId && parsed.memberId ? parsed : null;
    } catch {
      return null;
    }
  }

  function requirePlayer(req, res, next) {
    const session = getSession(req);
    if (!session) return res.status(401).json({ error: 'Choose your character through the player link first.' });
    req.playerSession = session;
    next();
  }

  function setCookie(res, campaignId, memberId, inviteToken) {
    res.cookie(PLAYER_COOKIE_NAME, createToken(campaignId, memberId, inviteToken), {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookie,
      maxAge: PLAYER_SESSION_DURATION_SECONDS * 1000,
      path: '/'
    });
  }

  function clearCookie(res) {
    res.clearCookie(PLAYER_COOKIE_NAME, { httpOnly: true, sameSite: 'lax', secure: secureCookie, path: '/' });
  }

  return { clearCookie, getSession, requirePlayer, setCookie };
}

function createCampaignAccessAuth({ secret, secureCookie = false }) {
  const signingSecret = crypto.createHash('sha256').update(`campaign-access:${secret}`).digest('hex');

  function sign(payload) {
    return crypto.createHmac('sha256', signingSecret).update(payload).digest('base64url');
  }

  function secretVersion(secretWordsHash) {
    return crypto.createHmac('sha256', signingSecret).update(secretWordsHash || '').digest('base64url').slice(0, 24);
  }

  function createToken(campaign) {
    const payload = Buffer.from(JSON.stringify({
      campaignId: campaign.id,
      secretVersion: secretVersion(campaign.secretWordsHash),
      exp: Math.floor(Date.now() / 1000) + CAMPAIGN_ACCESS_DURATION_SECONDS
    })).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }

  function isAuthorized(req, campaign) {
    if (!campaign.secretWordsHash) return true;
    const token = parseCookies(req.headers.cookie)[CAMPAIGN_ACCESS_COOKIE_NAME] || '';
    const [payload, signature] = token.split('.');
    if (!payload || !signature || !safeEqual(signature, sign(payload))) return false;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return Number(parsed.exp) > Math.floor(Date.now() / 1000)
        && parsed.campaignId === campaign.id
        && parsed.secretVersion === secretVersion(campaign.secretWordsHash);
    } catch {
      return false;
    }
  }

  function setCookie(res, campaign) {
    res.cookie(CAMPAIGN_ACCESS_COOKIE_NAME, createToken(campaign), {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookie,
      maxAge: CAMPAIGN_ACCESS_DURATION_SECONDS * 1000,
      path: '/'
    });
  }

  return { isAuthorized, setCookie };
}

module.exports = {
  CAMPAIGN_ACCESS_COOKIE_NAME, COOKIE_NAME, PLAYER_COOKIE_NAME,
  createAuth, createCampaignAccessAuth, createPlayerAuth, parseCookies, safeEqual
};
