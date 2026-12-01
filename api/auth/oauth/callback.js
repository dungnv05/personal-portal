import { Buffer } from 'node:buffer';
import {
  COOKIE_DOMAIN,
  REFRESH_MAX_AGE,
  computeAccessMaxAge,
  exchangeGoogleOAuthCode,
  exchangeSupabaseIdToken,
  exchangeSupabasePkceCode,
  generateCsrfToken,
  getHeader,
  getQueryParam,
  isSessionPastAbsoluteCap,
  parseCookies,
  resolveRequestOrigin,
  resolveSafeNextUrl,
  serializeCookie,
  timingSafeEqualStrings,
} from '../_helpers.js';
import { rateLimit } from '../_ratelimit.js';

const OAUTH_PKCE_COOKIE_NAME = 'sb_oauth_pkce';
const OAUTH_PKCE_COOKIE_PATH = '/api/auth/oauth';

function decodePkceCookie(rawCookie) {
  if (typeof rawCookie !== 'string' || rawCookie.length === 0) {
    return null;
  }
  try {
    const jsonText = Buffer.from(rawCookie, 'base64url').toString('utf8');
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const mode = parsed.m === 'direct' ? 'direct' : 'supabase';
    const verifier = typeof parsed.v === 'string' ? parsed.v.trim() : '';
    const state = typeof parsed.s === 'string' ? parsed.s.trim() : '';
    const rawNonce = typeof parsed.o === 'string' ? parsed.o.trim() : '';
    const next = typeof parsed.n === 'string' ? parsed.n : '/';
    if (verifier.length < 32) {
      return null;
    }
    if (mode === 'direct' && (state.length < 16 || rawNonce.length < 16)) {
      return null;
    }
    return {
      mode,
      verifier,
      state,
      rawNonce,
      next: resolveSafeNextUrl(next, '/'),
    };
  } catch {
    return null;
  }
}

function buildErrorRedirect(errorCode, safeNext) {
  const params = new URLSearchParams();
  params.set('auth_error', errorCode);
  if (safeNext && safeNext !== '/') {
    params.set('next', safeNext);
  }
  return `/?${params.toString()}`;
}

/**
 * GET /api/auth/oauth/callback
 * Exchanges the OAuth authorization code server-side (either Direct Google OAuth
 * -> Supabase id_token, or Supabase PKCE) and issues shared *.yundev.space
 * HttpOnly session cookies.
 */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  if (await rateLimit(req, res, { bucket: 'oauth', limit: 20, windowSec: 60 })) {
    return;
  }

  const { origin, isLocal } = resolveRequestOrigin(req);
  const clearPkceCookie = serializeCookie(OAUTH_PKCE_COOKIE_NAME, '', {
    httpOnly: true,
    maxAge: 0,
    path: OAUTH_PKCE_COOKIE_PATH,
    domain: '',
    secure: !isLocal,
  });

  const cookies = parseCookies(getHeader(req, 'cookie'));
  const pkceState = decodePkceCookie(cookies[OAUTH_PKCE_COOKIE_NAME]);
  const safeNext = pkceState?.next ?? '/';

  const providerError = getQueryParam(req, 'error').trim();
  if (providerError) {
    const mappedCode = providerError === 'access_denied' ? 'oauth_cancelled' : 'oauth_failed';
    res.setHeader('Set-Cookie', clearPkceCookie);
    res.setHeader('Location', buildErrorRedirect(mappedCode, safeNext));
    return res.status(302).end();
  }

  const authCode = getQueryParam(req, 'code').trim();
  if (!authCode || !pkceState) {
    res.setHeader('Set-Cookie', clearPkceCookie);
    res.setHeader('Location', buildErrorRedirect('oauth_invalid_state', safeNext));
    return res.status(302).end();
  }

  let exchange;
  if (pkceState.mode === 'direct') {
    const queryState = getQueryParam(req, 'state').trim();
    if (!timingSafeEqualStrings(queryState, pkceState.state)) {
      res.setHeader('Set-Cookie', clearPkceCookie);
      res.setHeader('Location', buildErrorRedirect('oauth_invalid_state', safeNext));
      return res.status(302).end();
    }

    const callbackUrl = `${origin}/api/auth/oauth/callback`;
    const googleExchange = await exchangeGoogleOAuthCode(authCode, pkceState.verifier, callbackUrl);
    if (googleExchange.status === 'misconfigured') {
      res.setHeader('Set-Cookie', clearPkceCookie);
      res.setHeader('Location', buildErrorRedirect('oauth_misconfigured', safeNext));
      return res.status(302).end();
    }
    if (googleExchange.status !== 'ok') {
      res.setHeader('Set-Cookie', clearPkceCookie);
      res.setHeader('Location', buildErrorRedirect('oauth_exchange_failed', safeNext));
      return res.status(302).end();
    }

    exchange = await exchangeSupabaseIdToken(googleExchange.idToken, pkceState.rawNonce);
  } else {
    exchange = await exchangeSupabasePkceCode(authCode, pkceState.verifier);
  }

  if (exchange.status === 'misconfigured') {
    res.setHeader('Set-Cookie', clearPkceCookie);
    res.setHeader('Location', buildErrorRedirect('oauth_misconfigured', safeNext));
    return res.status(302).end();
  }

  if (exchange.status !== 'ok') {
    res.setHeader('Set-Cookie', clearPkceCookie);
    res.setHeader('Location', buildErrorRedirect('oauth_exchange_failed', safeNext));
    return res.status(302).end();
  }

  if (isSessionPastAbsoluteCap(exchange.accessToken)) {
    res.setHeader('Set-Cookie', clearPkceCookie);
    res.setHeader('Location', buildErrorRedirect('oauth_exchange_failed', safeNext));
    return res.status(302).end();
  }

  const accessMaxAge = computeAccessMaxAge(exchange.accessToken);
  const csrfToken = generateCsrfToken();
  const cookieDomain = isLocal ? '' : COOKIE_DOMAIN;
  const cookieSecure = !isLocal;

  res.setHeader('Set-Cookie', [
    serializeCookie('sb_access', exchange.accessToken, {
      httpOnly: true,
      maxAge: accessMaxAge,
      domain: cookieDomain,
      secure: cookieSecure,
    }),
    serializeCookie('sb_refresh', exchange.refreshToken, {
      httpOnly: true,
      maxAge: REFRESH_MAX_AGE,
      domain: cookieDomain,
      secure: cookieSecure,
    }),
    serializeCookie('csrf', csrfToken, {
      httpOnly: false,
      maxAge: REFRESH_MAX_AGE,
      domain: cookieDomain,
      secure: cookieSecure,
    }),
    clearPkceCookie,
  ]);
  res.setHeader('Location', safeNext);
  return res.status(302).end();
}
