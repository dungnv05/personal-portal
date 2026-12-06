import {
  getHeader,
  parseJsonBody,
  shouldAllowDevOrigins,
} from '../../api/auth/_helpers.js';
import {
  mapLegacyVangVongState,
  summarizeVangVongSave,
  validateVangVongSave,
} from '../../api/_vang-vong-save.js';
import { requireCfDataAuth } from './auth-guard.js';

const VANG_VONG_ORIGIN = 'https://vang-vong-su-viet.yundev.space';
const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];
const ORIGIN_GAME = { [VANG_VONG_ORIGIN]: 'vang-vong' };
const ALLOWED_GAMES = new Set(['vang-vong']);
const MAX_CONTENT_LENGTH_BYTES = 70000;
const MAX_BASE_VERSION = 2147483646;
const ALLOWED_HEADERS = 'content-type, x-csrf-token';

function resolveOriginGame(origin) {
  if (typeof origin !== 'string' || origin.length === 0) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(ORIGIN_GAME, origin)) {
    return ORIGIN_GAME[origin];
  }
  if (shouldAllowDevOrigins()) {
    for (let i = 0; i < DEV_ORIGINS.length; i += 1) {
      if (origin === DEV_ORIGINS[i]) {
        return 'vang-vong';
      }
    }
  }
  return null;
}

function parseSaveQuery(req) {
  let game = req?.query?.game;
  let slotRaw = req?.query?.slot;
  let action = req?.query?.action;

  if (
    (game === undefined || slotRaw === undefined || (req?.method === 'POST' && action === undefined)) &&
    typeof req?.url === 'string'
  ) {
    try {
      const parsed = new URL(req.url, 'https://yundev.space');
      if (game === undefined) game = parsed.searchParams.get('game') ?? undefined;
      if (slotRaw === undefined) slotRaw = parsed.searchParams.get('slot') ?? undefined;
      if (action === undefined) action = parsed.searchParams.get('action') ?? undefined;
    } catch {
      return null;
    }
  }

  if (typeof game !== 'string' || !ALLOWED_GAMES.has(game)) {
    return null;
  }

  let slot;
  if (typeof slotRaw === 'number') {
    slot = slotRaw;
  } else if (typeof slotRaw === 'string' && /^[0-2]$/.test(slotRaw)) {
    slot = Number(slotRaw);
  } else {
    return null;
  }

  if (!Number.isInteger(slot) || slot < 0 || slot > 2) {
    return null;
  }

  if (req?.method === 'POST' && action !== 'import') {
    return null;
  }

  return { game, slot, action };
}

function isImportExcluded(userId, env) {
  const raw = env?.CLOUD_SAVE_IMPORT_EXCLUDED_USER_IDS ?? process.env.CLOUD_SAVE_IMPORT_EXCLUDED_USER_IDS ?? '';
  if (!raw) return false;
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(userId);
}

function isEmptyImportBody(rawBody) {
  if (rawBody === undefined || rawBody === null || rawBody === '') {
    return true;
  }
  const parsed = parseJsonBody(rawBody);
  return parsed !== null && Object.keys(parsed).length === 0;
}

function parseSaveJson(rawData) {
  if (rawData && typeof rawData === 'object') {
    return rawData;
  }
  if (typeof rawData === 'string') {
    try {
      return JSON.parse(rawData);
    } catch {
      return null;
    }
  }
  return null;
}

async function resolveConflict(db, userId, game, slot, clientValue, baseVersion) {
  let row;
  try {
    row = await db
      .prepare('SELECT data, version, updated_at FROM game_saves WHERE user_id = ?1 AND game = ?2 AND slot = ?3')
      .bind(userId, game, slot)
      .first();
  } catch {
    return { ok: false };
  }

  let server = null;
  if (row) {
    const parsedData = parseSaveJson(row.data);
    const sv = validateVangVongSave(parsedData, { nowMs: Number.MAX_SAFE_INTEGER });
    if (sv.ok) {
      server = {
        version: row.version,
        updated_at: row.updated_at,
        schemaVersion: sv.value.schemaVersion,
        summary: summarizeVangVongSave(sv.value),
      };
    } else {
      server = {
        version: row.version,
        updated_at: row.updated_at,
        schemaVersion: Number.isSafeInteger(parsedData?.schemaVersion) ? parsedData.schemaVersion : null,
        summary: null,
        invalid: true,
      };
    }
  }

  return {
    ok: true,
    body: {
      ok: false,
      error: 'version_conflict',
      server,
      client: {
        baseVersion,
        summary: summarizeVangVongSave(clientValue),
      },
    },
  };
}

async function insertInitialSave(db, userId, game, slot, validatedValue) {
  const updatedAt = new Date().toISOString();
  const serialized = JSON.stringify(validatedValue);
  try {
    await db
      .prepare(
        'INSERT INTO game_saves (user_id, game, slot, data, version, updated_at) VALUES (?1, ?2, ?3, ?4, 1, ?5)',
      )
      .bind(userId, game, slot, serialized, updatedAt)
      .run();
    return { status: 'ok', version: 1, updated_at: updatedAt };
  } catch (err) {
    const msg = String(err?.message || '').toUpperCase();
    if (msg.includes('UNIQUE') || msg.includes('PRIMARY KEY') || msg.includes('CONSTRAINT')) {
      return { status: 'conflict' };
    }
    return { status: 'upstream_error' };
  }
}

export async function handleCfSave(req, res, env) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Origin');

  const origin = getHeader(req, 'origin');
  const originGame = resolveOriginGame(origin);

  if (originGame) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  if (req?.method === 'OPTIONS') {
    if (!origin || !originGame) {
      return res.status(403).json({ ok: false, error: 'origin_forbidden' });
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
    res.setHeader('Access-Control-Max-Age', '600');
    return res.status(204).end();
  }

  if (req?.method === 'GET') {
    if (origin && !originGame) {
      return res.status(403).json({ ok: false, error: 'origin_forbidden' });
    }
  } else if (req?.method === 'PUT' || req?.method === 'POST') {
    if (!origin || !originGame) {
      return res.status(403).json({ ok: false, error: 'origin_forbidden' });
    }
  } else if (origin && !originGame) {
    return res.status(403).json({ ok: false, error: 'origin_forbidden' });
  }

  const cloudSaveEnabled = env?.CLOUD_SAVE_ENABLED ?? process.env.CLOUD_SAVE_ENABLED;
  if (cloudSaveEnabled !== 'true') {
    return res.status(503).json({ ok: false, error: 'cloud_save_disabled' });
  }

  if (req?.method !== 'GET' && req?.method !== 'PUT' && req?.method !== 'POST') {
    res.setHeader('Allow', 'GET, PUT, POST, OPTIONS');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  if (req.method === 'PUT' || req.method === 'POST') {
    const rawContentLength = getHeader(req, 'content-length').trim();
    if (rawContentLength.length > 0) {
      const contentLength = Number(rawContentLength);
      if (Number.isFinite(contentLength) && contentLength > MAX_CONTENT_LENGTH_BYTES) {
        return res.status(413).json({ ok: false, error: 'payload_too_large' });
      }
    }
  }

  const userBucket =
    req.method === 'GET' ? 'save-get' : req.method === 'PUT' ? 'save-put' : 'save-import';
  const auth = await requireCfDataAuth(req, res, env, {
    ipBucket: 'save-ip',
    userBucket,
    requireCsrf: req.method === 'PUT' || req.method === 'POST',
  });
  if (!auth.ok) return;

  const userId = auth.userId;
  const db = env.DB;

  const query = parseSaveQuery(req);
  if (!query) {
    return res.status(400).json({ ok: false, error: 'invalid_query' });
  }

  if (originGame && query.game !== originGame) {
    return res.status(403).json({ ok: false, error: 'origin_game_mismatch' });
  }

  if (req.method === 'GET') {
    let row;
    try {
      row = await db
        .prepare('SELECT data, version, updated_at FROM game_saves WHERE user_id = ?1 AND game = ?2 AND slot = ?3')
        .bind(userId, query.game, query.slot)
        .first();
    } catch {
      return res.status(502).json({ ok: false, error: 'upstream_error' });
    }

    if (row) {
      const parsedData = parseSaveJson(row.data);
      const sv = validateVangVongSave(parsedData, { nowMs: Number.MAX_SAFE_INTEGER });
      if (!sv.ok) {
        return res.status(502).json({ ok: false, error: 'corrupt_save' });
      }
      return res.status(200).json({
        ok: true,
        save: {
          data: parsedData,
          version: row.version,
          updated_at: row.updated_at,
        },
      });
    }

    let legacyAvailable = false;
    try {
      if (!isImportExcluded(userId, env)) {
        const legacyRow = await db
          .prepare(
            "SELECT id FROM player_profiles WHERE id = ?1 AND full_state_json IS NOT NULL AND full_state_json != '' AND full_state_json != '{}' LIMIT 1",
          )
          .bind(userId)
          .first();
        legacyAvailable = Boolean(legacyRow);
      }
    } catch {
      legacyAvailable = false;
    }

    return res.status(200).json({
      ok: true,
      save: null,
      legacy_available: legacyAvailable,
    });
  }

  if (req.method === 'PUT') {
    const body = parseJsonBody(req.body);
    if (!body) {
      return res.status(400).json({ ok: false, error: 'invalid_body', path: '' });
    }

    if (Object.prototype.hasOwnProperty.call(body, 'version')) {
      return res.status(400).json({ ok: false, error: 'invalid_body', path: 'version' });
    }

    if (
      !Number.isSafeInteger(body.baseVersion) ||
      body.baseVersion < 0 ||
      body.baseVersion > MAX_BASE_VERSION
    ) {
      return res.status(400).json({ ok: false, error: 'invalid_body', path: 'baseVersion' });
    }

    const bodyKeys = Object.keys(body);
    for (let i = 0; i < bodyKeys.length; i += 1) {
      if (bodyKeys[i] !== 'data' && bodyKeys[i] !== 'baseVersion') {
        return res.status(400).json({ ok: false, error: 'invalid_body', path: '' });
      }
    }

    const v = validateVangVongSave(body.data);
    if (!v.ok) {
      if (v.error === 'unsupported_schema') {
        return res.status(400).json({ ok: false, error: 'unsupported_schema', path: v.path });
      }
      if (v.error === 'payload_too_large') {
        return res.status(413).json({ ok: false, error: 'payload_too_large' });
      }
      return res.status(400).json({ ok: false, error: 'invalid_save', path: v.path });
    }

    const baseVersion = body.baseVersion;
    if (baseVersion === 0) {
      const inserted = await insertInitialSave(db, userId, query.game, query.slot, v.value);
      if (inserted.status === 'ok') {
        return res.status(200).json({
          ok: true,
          version: inserted.version,
          updated_at: inserted.updated_at,
        });
      }
      if (inserted.status === 'conflict') {
        const conflict = await resolveConflict(db, userId, query.game, query.slot, v.value, 0);
        if (!conflict.ok) return res.status(502).json({ ok: false, error: 'upstream_error' });
        return res.status(409).json(conflict.body);
      }
      return res.status(502).json({ ok: false, error: 'upstream_error' });
    }

    const nextVersion = baseVersion + 1;
    const updatedAt = new Date().toISOString();
    const serialized = JSON.stringify(v.value);
    let upd;
    try {
      upd = await db
        .prepare(
          `UPDATE game_saves
           SET previous_data = data,
               previous_version = version,
               previous_updated_at = updated_at,
               data = ?1,
               version = ?2,
               updated_at = ?3
           WHERE user_id = ?4 AND game = ?5 AND slot = ?6 AND version = ?7`,
        )
        .bind(serialized, nextVersion, updatedAt, userId, query.game, query.slot, baseVersion)
        .run();
    } catch {
      return res.status(502).json({ ok: false, error: 'upstream_error' });
    }

    if ((upd?.meta?.changes ?? 0) === 1) {
      return res.status(200).json({
        ok: true,
        version: nextVersion,
        updated_at: updatedAt,
      });
    }

    const conflict = await resolveConflict(db, userId, query.game, query.slot, v.value, baseVersion);
    if (!conflict.ok) {
      return res.status(502).json({ ok: false, error: 'upstream_error' });
    }
    return res.status(409).json(conflict.body);
  }

  // POST ?action=import
  if (!isEmptyImportBody(req.body)) {
    return res.status(400).json({ ok: false, error: 'invalid_body', path: '' });
  }

  if (isImportExcluded(userId, env)) {
    return res.status(403).json({ ok: false, error: 'import_excluded' });
  }

  let legacyRow;
  try {
    legacyRow = await db
      .prepare('SELECT full_state_json FROM player_profiles WHERE id = ?1 LIMIT 1')
      .bind(userId)
      .first();
  } catch {
    return res.status(502).json({ ok: false, error: 'upstream_error' });
  }

  if (!legacyRow || legacyRow.full_state_json === null || legacyRow.full_state_json === undefined) {
    return res.status(404).json({ ok: false, error: 'legacy_not_found' });
  }

  const parsedLegacy = parseSaveJson(legacyRow.full_state_json);
  if (!parsedLegacy) {
    return res.status(400).json({ ok: false, error: 'legacy_invalid', path: '' });
  }

  const cand = mapLegacyVangVongState(parsedLegacy);
  if (cand === null) {
    return res.status(400).json({ ok: false, error: 'legacy_invalid', path: '' });
  }

  const v = validateVangVongSave(cand);
  if (!v.ok) {
    return res.status(400).json({ ok: false, error: 'legacy_invalid', path: v.path });
  }

  const inserted = await insertInitialSave(db, userId, query.game, query.slot, v.value);
  if (inserted.status === 'ok') {
    return res.status(200).json({
      ok: true,
      version: inserted.version,
      updated_at: inserted.updated_at,
      imported: true,
    });
  }
  if (inserted.status === 'conflict') {
    const conflict = await resolveConflict(db, userId, query.game, query.slot, v.value, 0);
    if (!conflict.ok) return res.status(502).json({ ok: false, error: 'upstream_error' });
    return res.status(409).json(conflict.body);
  }
  return res.status(502).json({ ok: false, error: 'upstream_error' });
}
