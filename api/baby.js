import {
  getHeader,
  isSessionPastAbsoluteCap,
  isValidCookieToken,
  parseCookies,
  parseJsonBody,
  shouldAllowDevOrigins,
  timingSafeEqualStrings,
  validateSupabaseAccessToken,
} from './auth/_helpers.js';
import { isSharedRateLimitConfigured, rateLimit } from './auth/_ratelimit.js';
import { applyBabyCors, normalizeBabyPath } from './_baby/_cors.js';
import {
  handleExport,
  handleFoods,
  handleGrowth,
  handleInviteRedeem,
  handleInvites,
  handleMembers,
  handleMilestones,
  handleProfiles,
  handleVaccines,
} from './_baby/_handlers.js';

const MAX_CONTENT_LENGTH_BYTES = 16384;

const ROUTE_HANDLERS = Object.freeze({
  profiles: handleProfiles,
  growth: handleGrowth,
  vaccines: handleVaccines,
  milestones: handleMilestones,
  foods: handleFoods,
  members: handleMembers,
  invites: handleInvites,
  'invites/redeem': handleInviteRedeem,
  export: handleExport,
});

function hasRequestBody(req) {
  const rawLen = getHeader(req, 'content-length').trim();
  if (rawLen.length > 0 && Number(rawLen) > 0) {
    return true;
  }
  return req.body !== undefined && req.body !== null && req.body !== '';
}

export default async function handler(req, res) {
  if (applyBabyCors(req, res)) {
    return;
  }

  if (!isSharedRateLimitConfigured() && !shouldAllowDevOrigins()) {
    return res.status(503).json({ ok: false, error: 'ratelimit_unavailable' });
  }

  if (await rateLimit(req, res, { bucket: 'baby-ip', limit: 120, windowSec: 60 })) {
    return;
  }

  const routePath = normalizeBabyPath(req);
  const routeHandler = Object.prototype.hasOwnProperty.call(ROUTE_HANDLERS, routePath)
    ? ROUTE_HANDLERS[routePath]
    : null;
  if (!routeHandler) {
    return res.status(404).json({ ok: false, error: 'not_found' });
  }

  const cookies = parseCookies(getHeader(req, 'cookie'));
  const accessToken = cookies.sb_access;

  if (!isValidCookieToken(accessToken)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  const verification = await validateSupabaseAccessToken(accessToken);
  if (verification.status === 'misconfigured') {
    return res.status(500).json({ ok: false, error: 'server_misconfigured' });
  }
  if (verification.status === 'upstream_error') {
    return res.status(502).json({ ok: false, error: 'auth_upstream_error' });
  }
  if (verification.status !== 'ok') {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  if (isSessionPastAbsoluteCap(accessToken)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  const userId = verification.user.id;
  const userBucket =
    req.method === 'GET'
      ? { bucket: 'baby-get', limit: 90, windowSec: 60, key: userId }
      : { bucket: 'baby-write', limit: 40, windowSec: 60, key: userId };
  if (await rateLimit(req, res, userBucket)) {
    return;
  }

  if (routePath === 'invites/redeem') {
    if (await rateLimit(req, res, { bucket: 'baby-invite-redeem-ip', limit: 20, windowSec: 300 })) {
      return;
    }
    if (
      await rateLimit(req, res, {
        bucket: 'baby-invite-redeem-user',
        limit: 10,
        windowSec: 300,
        key: userId,
      })
    ) {
      return;
    }
  }

  let parsedBody = null;
  if (req.method !== 'GET') {
    const csrfCookie = cookies.csrf;
    const csrfHeader = getHeader(req, 'x-csrf-token').trim();
    if (!timingSafeEqualStrings(csrfCookie, csrfHeader)) {
      return res.status(403).json({ ok: false, error: 'csrf_mismatch' });
    }

    const bodyRequired = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
    if (bodyRequired || hasRequestBody(req)) {
      const contentType = getHeader(req, 'content-type').trim().toLowerCase();
      if (!contentType.startsWith('application/json')) {
        return res.status(415).json({ ok: false, error: 'unsupported_media_type' });
      }

      const rawContentLength = getHeader(req, 'content-length').trim();
      if (rawContentLength.length === 0) {
        return res.status(411).json({ ok: false, error: 'length_required' });
      }
      if (!/^\d+$/.test(rawContentLength)) {
        return res.status(400).json({ ok: false, error: 'invalid_content_length' });
      }
      if (Number(rawContentLength) > MAX_CONTENT_LENGTH_BYTES) {
        return res.status(413).json({ ok: false, error: 'payload_too_large' });
      }

      parsedBody = parseJsonBody(req.body);
      if (!parsedBody) {
        return res.status(400).json({ ok: false, error: 'invalid_body' });
      }
    }
  }

  const supabaseUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
  if (!supabaseUrl || !supabaseAnonKey) {
    return res.status(500).json({ ok: false, error: 'server_misconfigured' });
  }

  return routeHandler({
    req,
    res,
    userId,
    accessToken,
    supabaseUrl,
    supabaseAnonKey,
    parsedBody,
  });
}
