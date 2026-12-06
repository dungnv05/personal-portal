import { Buffer } from 'node:buffer';
import { isAllowedOrigin } from '../../shared/allowed-origins.js';
import {
  COOKIE_DOMAIN,
  REFRESH_MAX_AGE,
  applyCors,
  clearSessionCookies,
  generateCsrfToken,
  getGoogleOAuthConfig,
  getHeader,
  getQueryParam,
  parseCookies,
  parseJsonBody,
  resolveRequestOrigin,
  resolveSafeNextUrl,
  sanitizeDisplayName,
  serializeCookie,
  shouldAllowDevOrigins,
  timingSafeEqualStrings,
} from '../../api/auth/_helpers.js';
import { getClientIp } from '../../api/auth/_ratelimit.js';
import { sendPasswordResetEmail } from '../cf-email/send.js';
import { checkCloudflareRateLimit } from '../cf-ratelimit.js';
import { deleteAvatarFromR2, uploadAvatarToR2 } from '../cf-storage/avatars.js';
import {
  confirmPasswordReset,
  loginWithEmail,
  loginWithGoogle,
  logoutSession,
  refreshSession,
  registerWithEmail,
  requestPasswordReset,
  updateDisplayName,
  verifySession,
} from './service.js';

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_BASE64_CHARS = 700000;
const MAX_DECODED_BYTES = 524288;
const OAUTH_PKCE_COOKIE_NAME = 'sb_oauth_pkce';
const OAUTH_PKCE_COOKIE_PATH = '/api/auth/oauth';
const OAUTH_PKCE_MAX_AGE = 600;

function detectImageType(bytes) {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function getCookieDomainForReq(req) {
  const { isLocal } = resolveRequestOrigin(req);
  return {
    domain: isLocal ? '' : COOKIE_DOMAIN,
    secure: !isLocal,
  };
}

function setAuthCookies(req, res, { accessToken, refreshToken, accessMaxAge }) {
  const { domain, secure } = getCookieDomainForReq(req);
  const csrfToken = generateCsrfToken();
  res.setHeader('Set-Cookie', [
    serializeCookie('sb_access', accessToken, { httpOnly: true, maxAge: accessMaxAge, domain, secure }),
    serializeCookie('sb_refresh', refreshToken, { httpOnly: true, maxAge: REFRESH_MAX_AGE, domain, secure }),
    serializeCookie('csrf', csrfToken, { httpOnly: false, maxAge: REFRESH_MAX_AGE, domain, secure }),
  ]);
}

async function enforceRateLimit(req, res, env, bucket) {
  const rl = await checkCloudflareRateLimit(env.RL_AUTH, `${bucket}:${getClientIp(req)}`);
  if (rl.configured && !rl.allowed) {
    res.setHeader('Retry-After', '60');
    res.status(429).json({ ok: false, error: 'rate_limited' });
    return true;
  }
  return false;
}

async function verifyTurnstileIfConfigured(env, req, token) {
  const secret = (env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) {
    return true;
  }
  if (typeof token !== 'string' || !token.trim()) {
    return false;
  }
  try {
    const form = new URLSearchParams({
      secret,
      response: token.trim(),
      remoteip: getClientIp(req),
    });
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });
    const data = await resp.json();
    return Boolean(data?.success);
  } catch {
    return false;
  }
}

function decodeGoogleIdTokenPayload(idToken) {
  if (typeof idToken !== 'string') {
    return null;
  }
  const parts = idToken.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const jsonText = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

export async function handleCfAuth(pathname, req, res, env) {
  const db = env.DB;
  const jwtSecret = (env.AUTH_JWT_SECRET || '').trim();

  if (pathname === '/api/auth/register') {
    if (applyCors(req, res, 'POST, OPTIONS')) return;
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-register')) return;

    const origin = getHeader(req, 'origin').trim();
    if (!isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
      return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
    }
    if (!db || jwtSecret.length < 16) {
      return res.status(500).json({ ok: false, error: 'server_misconfigured' });
    }
    const body = parseJsonBody(req.body);
    if (!body) {
      return res.status(400).json({ ok: false, error: 'invalid_body' });
    }
    if (!(await verifyTurnstileIfConfigured(env, req, body.captcha_token))) {
      return res.status(400).json({ ok: false, error: 'captcha_failed' });
    }
    const result = await registerWithEmail(db, jwtSecret, {
      email: body.email,
      password: body.password,
      displayName: body.display_name,
    });
    if (!result.ok) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }
    setAuthCookies(req, res, result);
    return res.status(200).json({ ok: true, user: result.user });
  }

  if (pathname === '/api/auth/login') {
    if (applyCors(req, res, 'POST, OPTIONS')) return;
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-login')) return;

    const origin = getHeader(req, 'origin').trim();
    if (!isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
      return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
    }
    if (!db || jwtSecret.length < 16) {
      return res.status(500).json({ ok: false, error: 'server_misconfigured' });
    }
    const body = parseJsonBody(req.body);
    if (!body) {
      return res.status(400).json({ ok: false, error: 'invalid_body' });
    }
    if (!(await verifyTurnstileIfConfigured(env, req, body.captcha_token))) {
      return res.status(400).json({ ok: false, error: 'captcha_failed' });
    }
    const result = await loginWithEmail(db, jwtSecret, {
      email: body.email,
      password: body.password,
    });
    if (!result.ok) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }
    setAuthCookies(req, res, result);
    return res.status(200).json({ ok: true, user: result.user });
  }

  if (pathname === '/api/auth/password-reset/request') {
    if (applyCors(req, res, 'POST, OPTIONS')) return;
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-pwreset-req')) return;

    const origin = getHeader(req, 'origin').trim();
    if (!isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
      return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
    }
    if (!db) {
      return res.status(500).json({ ok: false, error: 'server_misconfigured' });
    }
    const body = parseJsonBody(req.body);
    const result = await requestPasswordReset(db, body?.email);
    if (!result.ok) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }
    if (result.dispatched) {
      const { origin: reqOrigin } = resolveRequestOrigin(req);
      const resetUrl = `${reqOrigin}/?auth=reset&token=${encodeURIComponent(result.rawToken)}`;
      await sendPasswordResetEmail(env.EMAIL, {
        to: result.email,
        resetUrl,
        fromEmail: (env.EMAIL_FROM || '').trim() || 'no-reply@mail.yundev.space',
      });
    }
    return res.status(200).json({ ok: true });
  }

  if (pathname === '/api/auth/password-reset/confirm') {
    if (applyCors(req, res, 'POST, OPTIONS')) return;
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-pwreset-conf')) return;

    const origin = getHeader(req, 'origin').trim();
    if (!isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
      return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
    }
    if (!db) {
      return res.status(500).json({ ok: false, error: 'server_misconfigured' });
    }
    const body = parseJsonBody(req.body);
    const result = await confirmPasswordReset(db, {
      token: body?.token,
      newPassword: body?.new_password,
    });
    if (!result.ok) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }
    res.setHeader('Set-Cookie', clearSessionCookies());
    return res.status(200).json({ ok: true });
  }

  if (pathname === '/api/auth/me') {
    if (applyCors(req, res, 'GET, OPTIONS')) return;
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-me')) return;

    const cookies = parseCookies(getHeader(req, 'cookie'));
    const accessToken = cookies.sb_access;
    const hasRefreshContext = Boolean(cookies.sb_refresh || cookies.csrf);
    if (!accessToken) {
      if (!hasRefreshContext) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ ok: false, user: null });
      }
      return res.status(401).json({ ok: false });
    }
    if (!db || jwtSecret.length < 16) {
      return res.status(500).json({ ok: false });
    }
    const verified = await verifySession(db, jwtSecret, accessToken);
    if (!verified.ok) {
      return res.status(verified.status).json({ ok: false, error: verified.error });
    }
    return res.status(200).json({ ok: true, user: verified.user });
  }

  if (pathname === '/api/auth/refresh') {
    if (applyCors(req, res, 'POST, OPTIONS')) return;
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-refresh')) return;

    const origin = getHeader(req, 'origin').trim();
    if (origin && !isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
      return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
    }
    const cookies = parseCookies(getHeader(req, 'cookie'));
    if (!timingSafeEqualStrings(cookies.csrf, getHeader(req, 'x-csrf-token').trim())) {
      return res.status(403).json({ ok: false, error: 'csrf_mismatch' });
    }
    if (!db || jwtSecret.length < 16) {
      return res.status(500).json({ ok: false, error: 'server_misconfigured' });
    }
    const refreshed = await refreshSession(db, jwtSecret, cookies.sb_refresh);
    if (!refreshed.ok) {
      if (refreshed.status === 401) {
        res.setHeader('Set-Cookie', clearSessionCookies());
      }
      return res.status(refreshed.status).json({ ok: false, error: refreshed.error });
    }
    setAuthCookies(req, res, refreshed);
    return res.status(200).json({ ok: true, user: refreshed.user });
  }

  if (pathname === '/api/auth/logout') {
    if (applyCors(req, res, 'POST, OPTIONS')) return;
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-logout')) return;

    const origin = getHeader(req, 'origin').trim();
    if (origin && !isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
      return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
    }
    const cookies = parseCookies(getHeader(req, 'cookie'));
    if (!timingSafeEqualStrings(cookies.csrf, getHeader(req, 'x-csrf-token').trim())) {
      return res.status(403).json({ ok: false, error: 'csrf_mismatch' });
    }
    if (db && cookies.sb_refresh) {
      await logoutSession(db, cookies.sb_refresh).catch(() => {});
    }
    res.setHeader('Set-Cookie', clearSessionCookies());
    return res.status(200).json({ ok: true });
  }

  if (pathname === '/api/auth/profile') {
    if (applyCors(req, res, 'POST, OPTIONS')) return;
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-profile')) return;

    const origin = getHeader(req, 'origin').trim();
    if (origin && !isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
      return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
    }
    const cookies = parseCookies(getHeader(req, 'cookie'));
    if (!timingSafeEqualStrings(cookies.csrf, getHeader(req, 'x-csrf-token').trim())) {
      return res.status(403).json({ ok: false, error: 'csrf_mismatch' });
    }
    if (!db || jwtSecret.length < 16) {
      return res.status(500).json({ ok: false, error: 'server_misconfigured' });
    }
    const verified = await verifySession(db, jwtSecret, cookies.sb_access);
    if (!verified.ok) {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    const body = parseJsonBody(req.body);
    const displayName = sanitizeDisplayName(body?.display_name, 50);
    if (!displayName) {
      return res.status(400).json({ ok: false, error: 'invalid_display_name' });
    }
    const updated = await updateDisplayName(db, verified.user.id, displayName);
    return res.status(updated.status).json(
      updated.ok ? { ok: true, user: updated.user } : { ok: false, error: updated.error },
    );
  }

  if (pathname === '/api/auth/avatar') {
    if (applyCors(req, res, 'POST, DELETE, OPTIONS')) return;
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      res.setHeader('Allow', 'POST, DELETE, OPTIONS');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-avatar')) return;

    const origin = getHeader(req, 'origin').trim();
    if (!isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
      return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
    }
    const cookies = parseCookies(getHeader(req, 'cookie'));
    if (!timingSafeEqualStrings(cookies.csrf, getHeader(req, 'x-csrf-token').trim())) {
      return res.status(403).json({ ok: false, error: 'csrf_mismatch' });
    }
    if (!db || jwtSecret.length < 16) {
      return res.status(500).json({ ok: false, error: 'server_misconfigured' });
    }
    const verified = await verifySession(db, jwtSecret, cookies.sb_access);
    if (!verified.ok) {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    const userId = verified.user.id;
    if (!USER_ID_PATTERN.test(userId)) {
      return res.status(400).json({ ok: false, error: 'invalid_user' });
    }

    if (req.method === 'DELETE') {
      const removed = await deleteAvatarFromR2(env.AVATARS_BUCKET, db, { userId });
      return res.status(removed.status).json(
        removed.ok ? { ok: true, user: removed.user } : { ok: false, error: removed.error },
      );
    }

    const contentType = getHeader(req, 'content-type').trim().toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return res.status(415).json({ ok: false, error: 'unsupported_media_type' });
    }
    const body = parseJsonBody(req.body);
    if (!body || typeof body.image_base64 !== 'string') {
      return res.status(400).json({ ok: false, error: 'invalid_image' });
    }
    const cleaned = body.image_base64.replace(/\s+/g, '');
    if (!cleaned || cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
      return res.status(400).json({ ok: false, error: 'invalid_image' });
    }
    if (cleaned.length > MAX_BASE64_CHARS) {
      return res.status(413).json({ ok: false, error: 'payload_too_large' });
    }
    const bytes = new Uint8Array(Buffer.from(cleaned, 'base64'));
    if (bytes.length === 0) {
      return res.status(400).json({ ok: false, error: 'invalid_image' });
    }
    if (bytes.length > MAX_DECODED_BYTES) {
      return res.status(413).json({ ok: false, error: 'payload_too_large' });
    }
    const detected = detectImageType(bytes);
    if (!detected) {
      return res.status(400).json({ ok: false, error: 'unsupported_image_type' });
    }
    if (
      body.content_type !== undefined &&
      body.content_type !== null &&
      (typeof body.content_type !== 'string' || body.content_type.trim().toLowerCase() !== detected.mime)
    ) {
      return res.status(400).json({ ok: false, error: 'unsupported_image_type' });
    }

    const uploaded = await uploadAvatarToR2(env.AVATARS_BUCKET, db, {
      userId,
      bytes,
      detected,
      publicBaseUrl: env.AVATARS_PUBLIC_URL || 'https://avatars.yundev.space',
    });
    return res.status(uploaded.status).json(
      uploaded.ok ? { ok: true, user: uploaded.user } : { ok: false, error: uploaded.error },
    );
  }

  if (pathname === '/api/auth/oauth/google') {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-oauth')) return;
    const googleConfig = getGoogleOAuthConfig();
    if (!googleConfig.enabled) {
      res.setHeader('Location', '/?auth_error=oauth_misconfigured');
      return res.status(302).end();
    }
    const { origin, isLocal } = resolveRequestOrigin(req);
    const safeNext = resolveSafeNextUrl(getQueryParam(req, 'next'), '/');
    const callbackUrl = `${origin}/api/auth/oauth/callback`;
    const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const challengeBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const codeChallenge = Buffer.from(challengeBuf).toString('base64url');

    const cookiePayload = Buffer.from(
      JSON.stringify({ v: verifier, s: state, n: safeNext }),
      'utf8',
    ).toString('base64url');

    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', googleConfig.clientId);
    authUrl.searchParams.set('redirect_uri', callbackUrl);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('prompt', 'select_account');

    res.setHeader(
      'Set-Cookie',
      serializeCookie(OAUTH_PKCE_COOKIE_NAME, cookiePayload, {
        httpOnly: true,
        maxAge: OAUTH_PKCE_MAX_AGE,
        path: OAUTH_PKCE_COOKIE_PATH,
        domain: '',
        secure: !isLocal,
      }),
    );
    res.setHeader('Location', authUrl.toString());
    return res.status(302).end();
  }

  if (pathname === '/api/auth/oauth/callback') {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
    if (await enforceRateLimit(req, res, env, 'cf-oauth')) return;
    const { origin, isLocal } = resolveRequestOrigin(req);
    const clearPkce = serializeCookie(OAUTH_PKCE_COOKIE_NAME, '', {
      httpOnly: true,
      maxAge: 0,
      path: OAUTH_PKCE_COOKIE_PATH,
      domain: '',
      secure: !isLocal,
    });
    const cookies = parseCookies(getHeader(req, 'cookie'));
    let pkce = null;
    try {
      pkce = JSON.parse(Buffer.from(cookies[OAUTH_PKCE_COOKIE_NAME] || '', 'base64url').toString('utf8'));
    } catch {
      pkce = null;
    }
    const safeNext = resolveSafeNextUrl(pkce?.n || '/', '/');
    const authCode = getQueryParam(req, 'code').trim();
    const queryState = getQueryParam(req, 'state').trim();
    if (!authCode || !pkce?.v || !timingSafeEqualStrings(queryState, pkce?.s)) {
      res.setHeader('Set-Cookie', clearPkce);
      res.setHeader('Location', '/?auth_error=oauth_invalid_state');
      return res.status(302).end();
    }
    const googleConfig = getGoogleOAuthConfig();
    if (!googleConfig.enabled || !db || jwtSecret.length < 16) {
      res.setHeader('Set-Cookie', clearPkce);
      res.setHeader('Location', '/?auth_error=oauth_misconfigured');
      return res.status(302).end();
    }
    try {
      const form = new URLSearchParams({
        code: authCode,
        client_id: googleConfig.clientId,
        client_secret: googleConfig.clientSecret,
        redirect_uri: `${origin}/api/auth/oauth/callback`,
        grant_type: 'authorization_code',
        code_verifier: pkce.v,
      });
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      const tokenJson = await tokenRes.json();
      const claims = decodeGoogleIdTokenPayload(tokenJson?.id_token);
      if (!tokenRes.ok || !claims?.sub || !claims?.email) {
        res.setHeader('Set-Cookie', clearPkce);
        res.setHeader('Location', '/?auth_error=oauth_exchange_failed');
        return res.status(302).end();
      }
      const loginRes = await loginWithGoogle(db, jwtSecret, {
        sub: claims.sub,
        email: claims.email,
        displayName: claims.name || null,
        avatarUrl: claims.picture || null,
      });
      if (!loginRes.ok) {
        res.setHeader('Set-Cookie', clearPkce);
        res.setHeader('Location', '/?auth_error=oauth_exchange_failed');
        return res.status(302).end();
      }
      const { domain, secure } = getCookieDomainForReq(req);
      const csrfToken = generateCsrfToken();
      res.setHeader('Set-Cookie', [
        clearPkce,
        serializeCookie('sb_access', loginRes.accessToken, { httpOnly: true, maxAge: loginRes.accessMaxAge, domain, secure }),
        serializeCookie('sb_refresh', loginRes.refreshToken, { httpOnly: true, maxAge: REFRESH_MAX_AGE, domain, secure }),
        serializeCookie('csrf', csrfToken, { httpOnly: false, maxAge: REFRESH_MAX_AGE, domain, secure }),
      ]);
      res.setHeader('Location', safeNext);
      return res.status(302).end();
    } catch {
      res.setHeader('Set-Cookie', clearPkce);
      res.setHeader('Location', '/?auth_error=oauth_exchange_failed');
      return res.status(302).end();
    }
  }

  return res.status(404).json({ ok: false, error: 'not_found' });
}
