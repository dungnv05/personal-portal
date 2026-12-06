import { applyCors } from '../api/auth/_helpers.js';
import configHandler from '../api/config.js';
import pregnancyHandler from '../api/pregnancy.js';
import saveHandler from '../api/save.js';
import babyHandler from '../api/baby.js';
import meHandler from '../api/auth/me.js';
import sessionHandler from '../api/auth/session.js';
import refreshHandler from '../api/auth/refresh.js';
import logoutHandler from '../api/auth/logout.js';
import profileHandler from '../api/auth/profile.js';
import avatarHandler from '../api/auth/avatar.js';
import oauthGoogleHandler from '../api/auth/oauth/google.js';
import oauthCallbackHandler from '../api/auth/oauth/callback.js';
import { handleCfAuth } from './cf-auth/handlers.js';
import { handleCfBaby } from './cf-data/baby.js';
import { handleCfLeaderboard } from './cf-data/leaderboard.js';
import { handleCfPregnancy } from './cf-data/pregnancy.js';
import { handleCfSave } from './cf-data/save.js';

const MAX_BODY_BYTES = 1024 * 1024;

export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-XSS-Protection': '0',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https://*.googleusercontent.com https://*.supabase.co https://avatars.yundev.space; connect-src 'self' https://*.supabase.co https://yundev.space https://www.yundev.space https://tinh-luong.yundev.space https://brse.yundev.space https://vang-vong-su-viet.yundev.space https://ivf-journey.yundev.space https://baby-journey.yundev.space https://challenges.cloudflare.com https://cloudflareinsights.com; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'; upgrade-insecure-requests",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
});

const EXACT_ROUTES = Object.freeze({
  '/api/config': configHandler,
  '/api/pregnancy': pregnancyHandler,
  '/api/save': saveHandler,
  '/api/auth/me': meHandler,
  '/api/auth/session': sessionHandler,
  '/api/auth/refresh': refreshHandler,
  '/api/auth/logout': logoutHandler,
  '/api/auth/profile': profileHandler,
  '/api/auth/avatar': avatarHandler,
  '/api/auth/oauth/google': oauthGoogleHandler,
  '/api/auth/oauth/callback': oauthCallbackHandler,
});

const CF_AUTH_ROUTES = new Set([
  '/api/auth/register',
  '/api/auth/login',
  '/api/auth/password-reset/request',
  '/api/auth/password-reset/confirm',
  '/api/auth/me',
  '/api/auth/refresh',
  '/api/auth/logout',
  '/api/auth/profile',
  '/api/auth/avatar',
  '/api/auth/oauth/google',
  '/api/auth/oauth/callback',
]);

function syncEnvToProcess(env) {
  if (!env || typeof env !== 'object') {
    return;
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') {
      process.env[key] = value;
    }
  }
}

function buildQuery(searchParams, extraQuery = {}) {
  const query = {};
  for (const key of searchParams.keys()) {
    const values = searchParams.getAll(key);
    query[key] = values.length > 1 ? values : values[0];
  }
  for (const [key, value] of Object.entries(extraQuery)) {
    if (value !== undefined && value !== '') {
      query[key] = value;
    }
  }
  return query;
}

function applySecurityHeaders(headers) {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }
}

async function readRequestBody(request, headers) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
    return { ok: true, body: undefined };
  }

  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: 'payload_too_large' };
  }

  if (buf.byteLength === 0) {
    return { ok: true, body: undefined };
  }

  if (!headers['content-length']) {
    headers['content-length'] = String(buf.byteLength);
  }

  const rawText = new TextDecoder('utf-8').decode(buf);
  const contentType = (headers['content-type'] || '').trim().toLowerCase();
  if (contentType.startsWith('application/json')) {
    try {
      return { ok: true, body: JSON.parse(rawText) };
    } catch {
      return { ok: true, body: rawText };
    }
  }
  return { ok: true, body: rawText };
}

async function invokeApiHandler(request, env, handler, extraQuery = {}) {
  syncEnvToProcess(env);

  const url = new URL(request.url);
  const headers = Object.fromEntries(request.headers.entries());
  if (!headers.host) {
    headers.host = url.host;
  }

  const parsedInput = await readRequestBody(request, headers);
  if (!parsedInput.ok) {
    const errHeaders = new Headers({ 'Cache-Control': 'no-store, max-age=0' });
    applySecurityHeaders(errHeaders);
    return Response.json(
      { ok: false, error: parsedInput.error },
      { status: parsedInput.status, headers: errHeaders },
    );
  }

  const req = {
    method: request.method,
    url: `${url.pathname}${url.search}`,
    headers,
    query: buildQuery(url.searchParams, extraQuery),
    body: parsedInput.body,
  };

  const resHeaders = new Headers();
  let responseBody = null;
  let ended = false;

  const res = {
    statusCode: 200,
    setHeader(name, value) {
      if (Array.isArray(value)) {
        resHeaders.delete(name);
        for (const item of value) {
          resHeaders.append(name, String(item));
        }
      } else {
        resHeaders.set(name, String(value));
      }
    },
    getHeader(name) {
      return resHeaders.get(name) ?? undefined;
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      if (!resHeaders.has('Content-Type')) {
        resHeaders.set('Content-Type', 'application/json; charset=utf-8');
      }
      responseBody = JSON.stringify(payload);
      ended = true;
      return res;
    },
    end(chunk = '') {
      if (!ended) {
        if (chunk !== undefined && chunk !== null && chunk !== '') {
          responseBody =
            typeof chunk === 'string' ? chunk : new TextDecoder('utf-8').decode(chunk);
        }
        ended = true;
      }
      return res;
    },
  };

  await handler(req, res);

  applySecurityHeaders(resHeaders);
  const status = res.statusCode || 200;
  const finalBody = status === 204 || status === 304 ? null : responseBody;
  return new Response(finalBody, {
    status,
    headers: resHeaders,
  });
}

function normalizeApiPath(pathname) {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

export async function handleFetch(request, env = {}) {
  const url = new URL(request.url);
  if (url.hostname === 'yundev.space') {
    return new Response(null, {
      status: 308,
      headers: {
        Location: `https://www.yundev.space${url.pathname}${url.search}`,
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
        'Cache-Control': 'public, max-age=300',
      },
    });
  }

  const pathname = url.pathname;
  const normalized = normalizeApiPath(pathname);

  if (normalized === '/api/health') {
    const headers = new Headers({ 'Cache-Control': 'no-store, max-age=0' });
    applySecurityHeaders(headers);
    return Response.json(
      {
        ok: true,
        runtime: 'cloudflare-workers',
        auth_backend: env.AUTH_BACKEND || 'supabase',
        bindings: {
          d1: Boolean(env.DB),
          r2: Boolean(env.AVATARS_BUCKET),
          rate_limit: Boolean(env.RL_AUTH),
          email: Boolean(env.EMAIL),
        },
      },
      { status: 200, headers },
    );
  }

  if (normalized === '/api/leaderboard') {
    return invokeApiHandler(request, env, (req, res) => handleCfLeaderboard(req, res, env));
  }

  if (env.AUTH_BACKEND === 'cloudflare') {
    if (normalized === '/api/config') {
      return invokeApiHandler(request, env, (req, res) => {
        if (applyCors(req, res, 'GET, OPTIONS')) return;
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET, OPTIONS');
          return res.status(405).json({ ok: false, error: 'method_not_allowed' });
        }
        return res.status(200).json({ supabaseUrl: '', supabaseAnonKey: '', authBackend: 'cloudflare' });
      });
    }
    if (CF_AUTH_ROUTES.has(normalized)) {
      return invokeApiHandler(request, env, (req, res) => handleCfAuth(normalized, req, res, env));
    }
    if (normalized === '/api/save') {
      return invokeApiHandler(request, env, (req, res) => handleCfSave(req, res, env));
    }
    if (normalized === '/api/pregnancy') {
      return invokeApiHandler(request, env, (req, res) => handleCfPregnancy(req, res, env));
    }
    if (normalized === '/api/baby' || normalized.startsWith('/api/baby/')) {
      const subPath = normalized.slice('/api/baby'.length).replace(/^\/+/, '');
      return invokeApiHandler(
        request,
        env,
        (req, res) => handleCfBaby(req, res, env),
        subPath ? { path: subPath } : {},
      );
    }
  }

  if (Object.prototype.hasOwnProperty.call(EXACT_ROUTES, normalized)) {
    return invokeApiHandler(request, env, EXACT_ROUTES[normalized]);
  }

  if (normalized === '/api/baby' || normalized.startsWith('/api/baby/')) {
    const subPath = normalized.slice('/api/baby'.length).replace(/^\/+/, '');
    return invokeApiHandler(request, env, babyHandler, subPath ? { path: subPath } : {});
  }

  if (pathname.startsWith('/api/')) {
    const notFoundHeaders = new Headers({ 'Cache-Control': 'no-store, max-age=0' });
    applySecurityHeaders(notFoundHeaders);
    return Response.json(
      { ok: false, error: 'not_found' },
      { status: 404, headers: notFoundHeaders },
    );
  }

  return env.ASSETS.fetch(request);
}

export default {
  fetch(request, env) {
    return handleFetch(request, env);
  },
};
