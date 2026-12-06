import { DEV_ORIGINS } from '../../shared/allowed-origins.js';
import {
  getHeader,
  parseJsonBody,
  shouldAllowDevOrigins,
} from '../../api/auth/_helpers.js';
import { requireCfDataAuth } from './auth-guard.js';

const ALLOWED_ORIGINS = Object.freeze({
  'https://ivf-journey.yundev.space': true,
  'https://baby-journey.yundev.space': true,
});
const ALLOWED_METHODS = 'GET, PUT, OPTIONS';
const ALLOWED_HEADERS = 'content-type, x-csrf-token';
const MAX_CONTENT_LENGTH_BYTES = 1024;
const DUE_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MIN_DUE_DATE_YEAR = 2020;
const MAX_DUE_DATE_YEAR = 2100;

function isAllowedPregnancyOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(ALLOWED_ORIGINS, origin)) {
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

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidDueDate(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !DUE_DATE_REGEX.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (
    year < MIN_DUE_DATE_YEAR ||
    year > MAX_DUE_DATE_YEAR ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() + 1 === month &&
    utc.getUTCDate() === day
  );
}

export async function handleCfPregnancy(req, res, env) {
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'private, no-store');

  const origin = getHeader(req, 'origin');
  const allowedOrigin = isAllowedPregnancyOrigin(origin);

  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  if (req?.method === 'OPTIONS') {
    if (!origin || !allowedOrigin) {
      return res.status(403).json({ ok: false, error: 'origin_forbidden' });
    }
    res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
    res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
    res.setHeader('Access-Control-Max-Age', '600');
    return res.status(204).end();
  }

  if (req?.method !== 'GET' && req?.method !== 'PUT') {
    res.setHeader('Allow', ALLOWED_METHODS);
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  if (req.method === 'GET') {
    if (origin && !allowedOrigin) {
      return res.status(403).json({ ok: false, error: 'origin_forbidden' });
    }
  } else if (!origin || !allowedOrigin) {
    return res.status(403).json({ ok: false, error: 'origin_forbidden' });
  }

  const syncEnabled = env?.IVF_DUE_DATE_SYNC_ENABLED ?? process.env.IVF_DUE_DATE_SYNC_ENABLED;
  if (syncEnabled !== 'true') {
    return res.status(503).json({ ok: false, error: 'due_date_sync_disabled' });
  }

  const auth = await requireCfDataAuth(req, res, env, {
    ipBucket: 'preg-ip',
    userBucket: req.method === 'GET' ? 'preg-get' : 'preg-put',
    requireCsrf: req.method === 'PUT',
  });
  if (!auth.ok) return;

  const userId = auth.userId;
  const db = env.DB;

  if (req.method === 'PUT') {
    const contentType = getHeader(req, 'content-type').trim().toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return res.status(415).json({ ok: false, error: 'unsupported_media_type' });
    }

    const rawContentLength = getHeader(req, 'content-length').trim();
    if (rawContentLength.length === 0) {
      return res.status(411).json({ ok: false, error: 'length_required' });
    }
    if (!/^\d+$/.test(rawContentLength)) {
      return res.status(400).json({ ok: false, error: 'invalid_content_length' });
    }
    if (Number(rawContentLength) > MAX_CONTENT_LENGTH_BYTES) {
      return res.status(413).json({ ok: false, error: 'payload_too_large' });
    }

    const parsedBody = parseJsonBody(req.body);
    if (!isPlainObject(parsedBody)) {
      return res.status(400).json({ ok: false, error: 'invalid_body' });
    }

    const keys = Object.keys(parsedBody);
    if (keys.length !== 1 || keys[0] !== 'dueDate') {
      return res.status(400).json({ ok: false, error: 'invalid_body' });
    }

    if (!isValidDueDate(parsedBody.dueDate)) {
      return res.status(400).json({ ok: false, error: 'invalid_due_date' });
    }

    if (parsedBody.dueDate === null) {
      try {
        await db.prepare('DELETE FROM pregnancy_profiles WHERE user_id = ?1').bind(userId).run();
      } catch {
        return res.status(502).json({ ok: false, error: 'storage_error' });
      }
      return res.status(200).json({
        ok: true,
        dueDate: null,
        updatedAt: null,
      });
    }

    const updatedAt = new Date().toISOString();
    try {
      await db
        .prepare(
          `INSERT INTO pregnancy_profiles (user_id, due_date, updated_at)
           VALUES (?1, ?2, ?3)
           ON CONFLICT(user_id) DO UPDATE SET
             due_date = excluded.due_date,
             updated_at = excluded.updated_at`,
        )
        .bind(userId, parsedBody.dueDate, updatedAt)
        .run();
    } catch {
      return res.status(502).json({ ok: false, error: 'storage_error' });
    }

    return res.status(200).json({
      ok: true,
      dueDate: parsedBody.dueDate,
      updatedAt,
    });
  }

  let row;
  try {
    row = await db
      .prepare('SELECT due_date, updated_at FROM pregnancy_profiles WHERE user_id = ?1 LIMIT 1')
      .bind(userId)
      .first();
  } catch {
    return res.status(502).json({ ok: false, error: 'storage_error' });
  }

  return res.status(200).json({
    ok: true,
    dueDate: row?.due_date ?? null,
    updatedAt: row?.updated_at ?? null,
  });
}
