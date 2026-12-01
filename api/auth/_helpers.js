import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { isAllowedOrigin } from '../../shared/allowed-origins.js';

/**
 * Shared helpers for /api/auth/* Vercel serverless functions.
 *
 * Required Vercel environment variables:
 * - SUPABASE_URL
 * - SUPABASE_ANON_KEY
 */

export const COOKIE_DOMAIN = '.yundev.space';
export const COOKIE_PATH = '/';
export const ACCESS_FALLBACK_MAX_AGE = 3600;
export const REFRESH_MAX_AGE = 2592000;
export const SESSION_ABSOLUTE_MAX_AGE = 14 * 24 * 60 * 60;

const CLOCK_SKEW_TOLERANCE_SEC = 300;
const DEFAULT_ALLOWED_ORIGIN = 'https://yundev.space';
const ALLOWED_HEADERS = 'content-type, x-csrf-token';

/**
 * Fail-closed dev-origin check:
 * - Local dev (VERCEL_ENV === 'development' or (VERCEL_ENV === undefined && VERCEL !== '1'))
 *   allows localhost origins when NODE_ENV !== 'production'.
 * - On Vercel (VERCEL === '1'), a missing VERCEL_ENV counts as production;
 *   preview and production never allow localhost origins.
 */
export function shouldAllowDevOrigins() {
  return (
    (process.env.VERCEL_ENV === 'development' ||
      (process.env.VERCEL_ENV === undefined && process.env.VERCEL !== '1')) &&
    process.env.NODE_ENV !== 'production'
  );
}

export function getHeader(req, targetName) {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') {
    return '';
  }
  const lower = targetName.toLowerCase();
  if (typeof headers[lower] === 'string') {
    return headers[lower];
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const value = headers[key];
      return typeof value === 'string' ? value : '';
    }
  }
  return '';
}

export function applyCors(req, res, allowedMethods) {
  const origin = getHeader(req, 'origin');
  const allowDev = shouldAllowDevOrigins();
  if (isAllowedOrigin(origin, { allowDev })) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', DEFAULT_ALLOWED_ORIGIN);
  }

  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', allowedMethods);
  res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req?.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }

  return false;
}

export function isValidCookieToken(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code < 0x21 ||
      code > 0x7e ||
      code === 0x22 ||
      code === 0x2c ||
      code === 0x3b ||
      code === 0x5c
    ) {
      return false;
    }
  }
  return true;
}

export function parseJsonBody(body) {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body;
  }
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function parseCookies(cookieHeader) {
  const cookies = Object.create(null);
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return cookies;
  }
  for (const pair of cookieHeader.split(';')) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = pair.slice(0, eqIndex).trim();
    const rawValue = pair.slice(eqIndex + 1).trim();
    if (!name) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

export function serializeCookie(
  name,
  value,
  { httpOnly, maxAge, path = COOKIE_PATH, domain = COOKIE_DOMAIN, secure = true },
) {
  const parts = [`${name}=${value}`];
  if (httpOnly) {
    parts.push('HttpOnly');
  }
  if (secure) {
    parts.push('Secure');
  }
  parts.push('SameSite=Lax');
  parts.push(`Path=${path}`);
  if (domain) {
    parts.push(`Domain=${domain}`);
  }
  parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

export function clearSessionCookies() {
  return [
    serializeCookie('sb_access', '', { httpOnly: true, maxAge: 0 }),
    serializeCookie('sb_refresh', '', { httpOnly: true, maxAge: 0 }),
    serializeCookie('csrf', '', { httpOnly: false, maxAge: 0 }),
  ];
}

export function getPasswordAuthTime(accessToken) {
  if (typeof accessToken !== 'string') {
    return null;
  }
  const parts = accessToken.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const payloadText = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadText);
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.amr)) {
      return null;
    }
    let maxPasswordTime = null;
    let maxAnyTime = null;
    for (const entry of payload.amr) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const ts = entry.timestamp;
      if (typeof ts !== 'number' || !Number.isFinite(ts)) {
        continue;
      }
      if (entry.method === 'password' && (maxPasswordTime === null || ts > maxPasswordTime)) {
        maxPasswordTime = ts;
      }
      if (maxAnyTime === null || ts > maxAnyTime) {
        maxAnyTime = ts;
      }
    }
    return maxPasswordTime !== null ? maxPasswordTime : maxAnyTime;
  } catch {
    return null;
  }
}

export function isSessionPastAbsoluteCap(accessToken, nowMs = Date.now()) {
  const authTime = getPasswordAuthTime(accessToken);
  if (authTime === null) {
    return true;
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (authTime - nowSec > CLOCK_SKEW_TOLERANCE_SEC) {
    return true;
  }
  return nowSec - authTime > SESSION_ABSOLUTE_MAX_AGE;
}

const ALLOWED_APEX_HOST = 'yundev.space';
const ALLOWED_SUBDOMAIN_SUFFIX = '.yundev.space';
const HTTPS_SCHEME_PREFIX = /^https:\/\//i;
const SAME_ORIGIN_BASE = 'https://yundev.space';

export function isAllowedPortalHost(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0) {
    return false;
  }
  const normalized = hostname.toLowerCase();
  if (normalized === ALLOWED_APEX_HOST) {
    return true;
  }
  if (!normalized.endsWith(ALLOWED_SUBDOMAIN_SUFFIX)) {
    return false;
  }
  if (normalized.length <= ALLOWED_SUBDOMAIN_SUFFIX.length) {
    return false;
  }
  if (normalized.startsWith('.') || normalized.includes('..')) {
    return false;
  }
  return true;
}

export function resolveSafeNextUrl(rawNext, fallback = '/') {
  if (typeof rawNext !== 'string' || hasControlChars(rawNext)) {
    return fallback;
  }

  const candidate = rawNext.trim();
  if (candidate.length === 0) {
    return fallback;
  }

  if (candidate.startsWith('/')) {
    if (candidate.startsWith('//') || candidate.startsWith('/\\')) {
      return fallback;
    }
    try {
      const parsed = new URL(candidate, SAME_ORIGIN_BASE);
      if (parsed.origin !== SAME_ORIGIN_BASE) {
        return fallback;
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return fallback;
    }
  }

  if (!HTTPS_SCHEME_PREFIX.test(candidate)) {
    return fallback;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') {
      return fallback;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return fallback;
    }
    if (parsed.port !== '') {
      return fallback;
    }
    if (!isAllowedPortalHost(parsed.hostname)) {
      return fallback;
    }
    return parsed.href;
  } catch {
    return fallback;
  }
}

export function resolveRequestOrigin(req) {
  const rawHost = (getHeader(req, 'x-forwarded-host') || getHeader(req, 'host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();

  if (!rawHost) {
    return { origin: DEFAULT_ALLOWED_ORIGIN, isLocal: false };
  }

  const localMatch = /^(localhost|127\.0\.0\.1)(?::(\d{1,5}))?$/.exec(rawHost);
  if (localMatch) {
    const port = localMatch[2] ? `:${localMatch[2]}` : '';
    return { origin: `http://${localMatch[1]}${port}`, isLocal: true };
  }

  if (isAllowedPortalHost(rawHost)) {
    return { origin: `https://${rawHost}`, isLocal: false };
  }

  return { origin: DEFAULT_ALLOWED_ORIGIN, isLocal: false };
}

export function getQueryParam(req, key) {
  if (req?.query && typeof req.query === 'object') {
    const value = req.query[key];
    if (typeof value === 'string') {
      return value;
    }
    if (Array.isArray(value) && typeof value[0] === 'string') {
      return value[0];
    }
  }
  if (typeof req?.url === 'string') {
    try {
      const parsed = new URL(req.url, SAME_ORIGIN_BASE);
      return parsed.searchParams.get(key) ?? '';
    } catch {
      return '';
    }
  }
  return '';
}

export function getSupabaseConfig() {
  const supabaseUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
  return { supabaseUrl, supabaseAnonKey };
}

export function getGoogleOAuthConfig() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  return {
    clientId,
    clientSecret,
    enabled: clientId.length > 0 && clientSecret.length > 0,
  };
}

export async function exchangeGoogleOAuthCode(authCode, codeVerifier, redirectUri) {
  const { clientId, clientSecret, enabled } = getGoogleOAuthConfig();

  if (!enabled) {
    return { status: 'misconfigured' };
  }

  const form = new URLSearchParams({
    code: authCode,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  });

  let response;
  try {
    response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
  } catch {
    return { status: 'upstream_error' };
  }

  if (!response || !response.ok) {
    return { status: 'invalid' };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return { status: 'invalid' };
  }

  const idToken = typeof payload?.id_token === 'string' ? payload.id_token.trim() : '';
  if (!idToken) {
    return { status: 'invalid' };
  }

  return {
    status: 'ok',
    idToken,
  };
}

export async function exchangeSupabaseIdToken(idToken, rawNonce) {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseConfig();

  if (!supabaseUrl || !supabaseAnonKey) {
    return { status: 'misconfigured' };
  }

  const body = {
    provider: 'google',
    id_token: idToken,
  };
  if (typeof rawNonce === 'string' && rawNonce.length > 0) {
    body.nonce = rawNonce;
  }

  let response;
  try {
    response = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=id_token`, {
      method: 'POST',
      headers: {
        apikey: supabaseAnonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { status: 'upstream_error' };
  }

  if (!response || !response.ok) {
    return { status: 'invalid' };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return { status: 'invalid' };
  }

  const accessToken = typeof payload?.access_token === 'string' ? payload.access_token.trim() : '';
  const refreshToken = typeof payload?.refresh_token === 'string' ? payload.refresh_token.trim() : '';

  if (!isValidCookieToken(accessToken) || !isValidCookieToken(refreshToken)) {
    return { status: 'invalid' };
  }

  return {
    status: 'ok',
    accessToken,
    refreshToken,
  };
}

export async function exchangeSupabasePkceCode(authCode, codeVerifier) {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseConfig();

  if (!supabaseUrl || !supabaseAnonKey) {
    return { status: 'misconfigured' };
  }

  let response;
  try {
    response = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=pkce`, {
      method: 'POST',
      headers: {
        apikey: supabaseAnonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        auth_code: authCode,
        code_verifier: codeVerifier,
      }),
    });
  } catch {
    return { status: 'upstream_error' };
  }

  if (!response || !response.ok) {
    return { status: 'invalid' };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return { status: 'invalid' };
  }

  const accessToken = typeof payload?.access_token === 'string' ? payload.access_token.trim() : '';
  const refreshToken = typeof payload?.refresh_token === 'string' ? payload.refresh_token.trim() : '';

  if (!isValidCookieToken(accessToken) || !isValidCookieToken(refreshToken)) {
    return { status: 'invalid' };
  }

  return {
    status: 'ok',
    accessToken,
    refreshToken,
  };
}

export function computeAccessMaxAge(accessToken) {
  if (typeof accessToken !== 'string') {
    return ACCESS_FALLBACK_MAX_AGE;
  }
  const parts = accessToken.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return ACCESS_FALLBACK_MAX_AGE;
  }
  try {
    const payloadText = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadText);
    if (payload && typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const remaining = Math.floor(payload.exp - nowSeconds);
      if (remaining > 0) {
        return remaining;
      }
    }
  } catch {
    // Non-JWT or undecodable payload falls back to default Max-Age.
  }
  return ACCESS_FALLBACK_MAX_AGE;
}

export function generateCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const digestA = crypto.createHash('sha256').update(bufA).digest();
  const digestB = crypto.createHash('sha256').update(bufB).digest();
  return crypto.timingSafeEqual(digestA, digestB) && bufA.length === bufB.length;
}

export function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function sanitizeDisplayName(value, maxLength = 60) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength || hasControlChars(trimmed)) {
    return null;
  }
  return trimmed;
}

export function sanitizeAvatarUrl(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

export function buildUserPayload(rawUser) {
  const metadata =
    rawUser?.user_metadata && typeof rawUser.user_metadata === 'object'
      ? rawUser.user_metadata
      : null;
  const displayName =
    sanitizeDisplayName(metadata?.custom_display_name) ??
    sanitizeDisplayName(metadata?.display_name) ??
    sanitizeDisplayName(metadata?.full_name) ??
    null;
  const avatarUrl =
    sanitizeAvatarUrl(metadata?.avatar_url) ??
    sanitizeAvatarUrl(rawUser?.avatar_url) ??
    null;
  return {
    id: rawUser.id,
    email: typeof rawUser.email === 'string' ? rawUser.email : null,
    display_name: displayName,
    avatar_url: avatarUrl,
  };
}

export async function validateSupabaseAccessToken(accessToken) {
  const supabaseUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || '').trim();

  if (!supabaseUrl || !supabaseAnonKey) {
    return { status: 'misconfigured' };
  }

  let response;
  try {
    response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
      },
    });
  } catch {
    return { status: 'upstream_error' };
  }

  if (!response || !response.ok) {
    return { status: 'invalid' };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return { status: 'invalid' };
  }

  if (!payload || typeof payload.id !== 'string' || payload.id.length === 0) {
    return { status: 'invalid' };
  }

  return {
    status: 'ok',
    user: buildUserPayload(payload),
  };
}
