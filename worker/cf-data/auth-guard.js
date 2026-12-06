import {
  getHeader,
  isValidCookieToken,
  parseCookies,
  timingSafeEqualStrings,
} from '../../api/auth/_helpers.js';
import { getClientIp } from '../../api/auth/_ratelimit.js';
import { verifySession } from '../cf-auth/service.js';
import { checkCloudflareRateLimit } from '../cf-ratelimit.js';

/**
 * Shared authentication, rate-limit, and CSRF guard for Cloudflare D1 Data Layer handlers.
 */
export async function requireCfDataAuth(
  req,
  res,
  env,
  { ipBucket, userBucket, requireCsrf = false } = {},
) {
  const clientIp = getClientIp(req);
  if (ipBucket) {
    const ipRl = await checkCloudflareRateLimit(env.RL_API, `${ipBucket}:${clientIp}`);
    if (ipRl.configured && !ipRl.allowed) {
      res.setHeader('Retry-After', '60');
      res.status(429).json({ ok: false, error: 'rate_limited' });
      return { ok: false };
    }
  }

  const cookies = parseCookies(getHeader(req, 'cookie'));
  const accessToken = cookies.sb_access;

  if (!isValidCookieToken(accessToken)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return { ok: false };
  }

  const jwtSecret = (env.AUTH_JWT_SECRET || '').trim();
  if (!env.DB || jwtSecret.length < 16) {
    res.status(500).json({ ok: false, error: 'server_misconfigured' });
    return { ok: false };
  }

  const verified = await verifySession(env.DB, jwtSecret, accessToken);
  if (!verified.ok) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return { ok: false };
  }

  const userId = verified.user.id;
  if (userBucket) {
    const userRl = await checkCloudflareRateLimit(env.RL_API, `${userBucket}:${userId}`);
    if (userRl.configured && !userRl.allowed) {
      res.setHeader('Retry-After', '60');
      res.status(429).json({ ok: false, error: 'rate_limited' });
      return { ok: false };
    }
  }

  if (requireCsrf) {
    const csrfCookie = cookies.csrf;
    const csrfHeader = getHeader(req, 'x-csrf-token').trim();
    if (!timingSafeEqualStrings(csrfCookie, csrfHeader)) {
      res.status(403).json({ ok: false, error: 'csrf_mismatch' });
      return { ok: false };
    }
  }

  return { ok: true, userId, user: verified.user, cookies };
}
