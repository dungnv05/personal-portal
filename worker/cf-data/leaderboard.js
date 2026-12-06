import { getHeader, shouldAllowDevOrigins } from '../../api/auth/_helpers.js';
import { getClientIp } from '../../api/auth/_ratelimit.js';
import { checkCloudflareRateLimit } from '../cf-ratelimit.js';

const ALLOWED_ORIGINS = new Set([
  'https://vang-vong-su-viet.yundev.space',
  'https://www.yundev.space',
  'https://yundev.space',
]);
const DEV_ORIGINS = new Set(['http://localhost:5173', 'http://127.0.0.1:5173']);

function isAllowedLeaderboardOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return shouldAllowDevOrigins() && DEV_ORIGINS.has(origin);
}

/**
 * Public read-only leaderboard backed by D1 `player_profiles`.
 * Never exposes `id`, `email`, or `full_state_json`.
 */
export async function handleCfLeaderboard(req, res, env) {
  const origin = getHeader(req, 'origin').trim();
  const allowedOrigin = isAllowedLeaderboardOrigin(origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader(
    'Access-Control-Allow-Origin',
    allowedOrigin ? origin : 'https://vang-vong-su-viet.yundev.space',
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');

  if (req.method === 'OPTIONS') {
    if (origin && !allowedOrigin) {
      return res.status(403).json({ ok: false, error: 'origin_forbidden' });
    }
    res.setHeader('Access-Control-Max-Age', '600');
    return res.status(204).end();
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  const rl = await checkCloudflareRateLimit(env.RL_API, `cf-leaderboard:${getClientIp(req)}`);
  if (rl.configured && !rl.allowed) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ ok: false, error: 'rate_limited' });
  }

  let game = req?.query?.game;
  let rawLimit = req?.query?.limit;
  if ((game === undefined || rawLimit === undefined) && typeof req?.url === 'string') {
    try {
      const parsed = new URL(req.url, 'https://yundev.space');
      if (game === undefined) game = parsed.searchParams.get('game') ?? undefined;
      if (rawLimit === undefined) rawLimit = parsed.searchParams.get('limit') ?? undefined;
    } catch {
      return res.status(400).json({ ok: false, error: 'invalid_query' });
    }
  }

  if (game && game !== 'vang-vong') {
    return res.status(400).json({ ok: false, error: 'invalid_query' });
  }

  const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 10;
  const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 20 ? parsedLimit : 10;

  if (!env.DB) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ ok: true, entries: [] });
  }

  try {
    const result = await env.DB.prepare(
      `SELECT player_name, max_unlocked_stage, pvp_score
       FROM player_profiles
       ORDER BY max_unlocked_stage DESC, pvp_score DESC, last_synced_at DESC
       LIMIT ?1`,
    )
      .bind(limit)
      .all();

    const rows = Array.isArray(result?.results) ? result.results : [];
    const entries = rows.map((row, idx) => {
      const rawName = typeof row.player_name === 'string' ? row.player_name.trim() : '';
      const safeName = !rawName || rawName.includes('@') ? 'Anh Hùng' : rawName;
      return {
        rank: idx + 1,
        display_name: safeName,
        max_unlocked_stage: Number(row.max_unlocked_stage || 0),
        pvp_score: Number(row.pvp_score || 0),
      };
    });

    res.setHeader('Cache-Control', 'public, max-age=30');
    return res.status(200).json({ ok: true, entries });
  } catch {
    return res.status(502).json({ ok: false, error: 'upstream_error' });
  }
}
