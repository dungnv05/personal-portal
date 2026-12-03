import { DEV_ORIGINS } from '../../shared/allowed-origins.js';
import { getHeader, shouldAllowDevOrigins } from '../auth/_helpers.js';

export const BABY_ALLOWED_ORIGINS = Object.freeze({
  'https://baby-journey.yundev.space': true,
  'https://www.yundev.space': true,
  'https://yundev.space': true,
});

export const BABY_ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
export const BABY_ALLOWED_HEADERS = 'content-type, x-csrf-token';

export function isAllowedBabyOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(BABY_ALLOWED_ORIGINS, origin)) {
    return true;
  }
  if (shouldAllowDevOrigins()) {
    for (let i = 0; i < DEV_ORIGINS.length; i += 1) {
      if (origin === DEV_ORIGINS[i]) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Applies CORS & security response headers and handles preflight/method checks.
 * Returns true if the response was already finalized (OPTIONS or error).
 */
export function applyBabyCors(req, res) {
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'private, no-store');

  const origin = getHeader(req, 'origin');
  const allowedOrigin = isAllowedBabyOrigin(origin);

  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  if (req?.method === 'OPTIONS') {
    if (!origin || !allowedOrigin) {
      res.status(403).json({ ok: false, error: 'origin_forbidden' });
      return true;
    }
    res.setHeader('Access-Control-Allow-Methods', BABY_ALLOWED_METHODS);
    res.setHeader('Access-Control-Allow-Headers', BABY_ALLOWED_HEADERS);
    res.setHeader('Access-Control-Max-Age', '600');
    res.status(204).end();
    return true;
  }

  const allowedMethodsSet = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  if (!allowedMethodsSet.includes(req?.method)) {
    res.setHeader('Allow', BABY_ALLOWED_METHODS);
    res.status(405).json({ ok: false, error: 'method_not_allowed' });
    return true;
  }

  if (req.method === 'GET') {
    if (origin && !allowedOrigin) {
      res.status(403).json({ ok: false, error: 'origin_forbidden' });
      return true;
    }
  } else if (!origin || !allowedOrigin) {
    res.status(403).json({ ok: false, error: 'origin_forbidden' });
    return true;
  }

  return false;
}

/**
 * Normalizes /api/baby/:path* whether Vercel passes string, array, or raw URL.
 */
export function normalizeBabyPath(req) {
  const rawQueryPath = req?.query?.path;
  let routePath = '';

  if (Array.isArray(rawQueryPath)) {
    routePath = rawQueryPath.filter(Boolean).join('/');
  } else if (typeof rawQueryPath === 'string' && rawQueryPath.length > 0) {
    routePath = rawQueryPath;
  } else if (typeof req?.url === 'string') {
    const pathname = req.url.split('?')[0] || '';
    const match = /^\/api\/baby\/?(.*)$/.exec(pathname);
    if (match && match[1]) {
      routePath = match[1];
    }
  }

  return routePath.replace(/^\/+|\/+$/g, '');
}
