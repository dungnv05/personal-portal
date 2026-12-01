import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import {
  getGoogleOAuthConfig,
  getQueryParam,
  getSupabaseConfig,
  resolveRequestOrigin,
  resolveSafeNextUrl,
  serializeCookie,
} from '../_helpers.js';
import { rateLimit } from '../_ratelimit.js';

const OAUTH_PKCE_COOKIE_NAME = 'sb_oauth_pkce';
const OAUTH_PKCE_COOKIE_PATH = '/api/auth/oauth';
const OAUTH_PKCE_MAX_AGE = 600;

/**
 * GET /api/auth/oauth/google
 * Starts server-side PKCE OAuth flow for Google sign-in.
 *
 * When GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are configured on the server,
 * redirects directly to Google OAuth 2.0 (so the consent screen shows YunDev /
 * yundev.space instead of *.supabase.co) and later exchanges the Google ID token
 * with Supabase via grant_type=id_token. Otherwise falls back to Supabase's
 * built-in PKCE authorize endpoint.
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

  const { supabaseUrl, supabaseAnonKey } = getSupabaseConfig();
  if (!supabaseUrl || !supabaseAnonKey) {
    res.setHeader('Location', '/?auth_error=oauth_misconfigured');
    return res.status(302).end();
  }

  const { origin, isLocal } = resolveRequestOrigin(req);
  const rawNext = getQueryParam(req, 'next');
  const safeNext = resolveSafeNextUrl(rawNext, '/');
  const callbackUrl = `${origin}/api/auth/oauth/callback`;

  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  const googleConfig = getGoogleOAuthConfig();
  let cookieState;
  let authorizeUrl;

  if (googleConfig.enabled) {
    const state = crypto.randomBytes(32).toString('base64url');
    const rawNonce = crypto.randomBytes(32).toString('base64url');
    const hashedNonce = crypto.createHash('sha256').update(rawNonce).digest('hex');

    cookieState = {
      m: 'direct',
      v: codeVerifier,
      s: state,
      o: rawNonce,
      n: safeNext,
    };

    authorizeUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authorizeUrl.searchParams.set('client_id', googleConfig.clientId);
    authorizeUrl.searchParams.set('redirect_uri', callbackUrl);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('scope', 'openid email profile');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('nonce', hashedNonce);
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('prompt', 'select_account');
  } else {
    cookieState = {
      m: 'supabase',
      v: codeVerifier,
      n: safeNext,
    };

    authorizeUrl = new URL(`${supabaseUrl}/auth/v1/authorize`);
    authorizeUrl.searchParams.set('provider', 'google');
    authorizeUrl.searchParams.set('redirect_to', callbackUrl);
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  }

  const cookiePayload = Buffer.from(JSON.stringify(cookieState), 'utf8').toString('base64url');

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
  res.setHeader('Location', authorizeUrl.toString());
  return res.status(302).end();
}
