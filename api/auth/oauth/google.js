import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import {
  getQueryParam,
  getSupabaseConfig,
  resolveRequestOrigin,
  resolveSafeNextUrl,
  serializeCookie,
} from '../_helpers.js';

const OAUTH_PKCE_COOKIE_NAME = 'sb_oauth_pkce';
const OAUTH_PKCE_COOKIE_PATH = '/api/auth/oauth';
const OAUTH_PKCE_MAX_AGE = 600;

/**
 * GET /api/auth/oauth/google
 * Starts server-side PKCE OAuth flow with Supabase Auth (Google provider).
 *
 * Stores the PKCE code_verifier and validated `next` target in a short-lived
 * HttpOnly cookie so tokens never touch localStorage or URL fragments.
 */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  const { supabaseUrl, supabaseAnonKey } = getSupabaseConfig();
  if (!supabaseUrl || !supabaseAnonKey) {
    res.setHeader('Location', '/?auth_error=oauth_misconfigured');
    return res.status(302).end();
  }

  const { origin, isLocal } = resolveRequestOrigin(req);
  const rawNext = getQueryParam(req, 'next');
  const safeNext = resolveSafeNextUrl(rawNext, '/');

  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  const cookiePayload = Buffer.from(
    JSON.stringify({ v: codeVerifier, n: safeNext }),
    'utf8',
  ).toString('base64url');

  const callbackUrl = `${origin}/api/auth/oauth/callback`;
  const authorizeUrl = new URL(`${supabaseUrl}/auth/v1/authorize`);
  authorizeUrl.searchParams.set('provider', 'google');
  authorizeUrl.searchParams.set('redirect_to', callbackUrl);
  authorizeUrl.searchParams.set('code_challenge', codeChallenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');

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
