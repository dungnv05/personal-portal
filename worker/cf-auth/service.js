import {
  hashPassword,
  randomToken,
  sha256Hex,
  signAccessJwt,
  timingSafeEqualBytes,
  verifyAccessJwt,
  verifyPassword,
} from './crypto.js';

export const ACCESS_TTL_SEC = 3600;
export const REFRESH_TTL_SEC = 30 * 24 * 60 * 60;
export const SESSION_ABSOLUTE_MAX_AGE_SEC = 14 * 24 * 60 * 60;
export const RESET_TOKEN_TTL_SEC = 30 * 60;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TEXT_ENCODER = new TextEncoder();

export function normalizeEmail(rawEmail) {
  if (typeof rawEmail !== 'string') {
    return null;
  }
  const trimmed = rawEmail.trim().toLowerCase();
  if (!trimmed || trimmed.length > 254 || !EMAIL_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function buildPublicUser(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    email: typeof row.email === 'string' ? row.email : null,
    display_name: typeof row.display_name === 'string' ? row.display_name : null,
    avatar_url: row.custom_avatar_url || row.avatar_url || null,
  };
}

async function createSessionTokens(db, jwtSecret, userRow, authMethod, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const sessionId = crypto.randomUUID();
  const refreshSecret = randomToken(32);
  const refreshHash = await sha256Hex(refreshSecret);
  const expiresAt = Math.min(nowSec + REFRESH_TTL_SEC, nowSec + SESSION_ABSOLUTE_MAX_AGE_SEC);

  await db
    .prepare(
      'INSERT INTO sessions (id, user_id, refresh_token_hash, auth_method, auth_time, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
    )
    .bind(sessionId, userRow.id, refreshHash, authMethod, nowSec, expiresAt)
    .run();

  const accessToken = await signAccessJwt(
    jwtSecret,
    {
      sub: userRow.id,
      email: userRow.email,
      sid: sessionId,
      authMethod,
      authTime: nowSec,
    },
    ACCESS_TTL_SEC,
    nowMs,
  );

  return {
    accessToken,
    refreshToken: `${sessionId}.${refreshSecret}`,
    accessMaxAge: ACCESS_TTL_SEC,
  };
}

export async function registerWithEmail(db, jwtSecret, { email, password, displayName = null }, nowMs = Date.now()) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) {
    return { ok: false, status: 400, error: 'invalid_email' };
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return { ok: false, status: 400, error: 'weak_password' };
  }

  const existing = await db.prepare('SELECT id FROM users WHERE email = ?1').bind(normEmail).first();
  if (existing) {
    return { ok: false, status: 409, error: 'email_already_exists' };
  }

  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  const cleanName = typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 50) : null;

  await db
    .prepare(
      'INSERT INTO users (id, email, password_hash, password_reset_required, email_verified, display_name) VALUES (?1, ?2, ?3, 0, 0, ?4)',
    )
    .bind(userId, normEmail, passwordHash, cleanName)
    .run();

  const userRow = await db
    .prepare('SELECT id, email, display_name, avatar_url, custom_avatar_url FROM users WHERE id = ?1')
    .bind(userId)
    .first();

  const tokens = await createSessionTokens(db, jwtSecret, userRow, 'password', nowMs);
  return { ok: true, status: 200, user: buildPublicUser(userRow), ...tokens };
}

export async function loginWithEmail(db, jwtSecret, { email, password }, nowMs = Date.now()) {
  const normEmail = normalizeEmail(email);
  if (!normEmail || typeof password !== 'string' || password.length === 0) {
    return { ok: false, status: 401, error: 'invalid_credentials' };
  }

  const userRow = await db
    .prepare(
      'SELECT id, email, password_hash, password_reset_required, display_name, avatar_url, custom_avatar_url FROM users WHERE email = ?1',
    )
    .bind(normEmail)
    .first();

  if (!userRow) {
    return { ok: false, status: 401, error: 'invalid_credentials' };
  }

  if (userRow.password_reset_required === 1 || !userRow.password_hash) {
    return { ok: false, status: 403, error: 'password_reset_required' };
  }

  const valid = await verifyPassword(password, userRow.password_hash);
  if (!valid) {
    return { ok: false, status: 401, error: 'invalid_credentials' };
  }

  const tokens = await createSessionTokens(db, jwtSecret, userRow, 'password', nowMs);
  return { ok: true, status: 200, user: buildPublicUser(userRow), ...tokens };
}

export async function loginWithGoogle(
  db,
  jwtSecret,
  { sub, email, displayName = null, avatarUrl = null },
  nowMs = Date.now(),
) {
  if (typeof sub !== 'string' || !sub.trim()) {
    return { ok: false, status: 401, error: 'oauth_exchange_failed' };
  }
  const normEmail = normalizeEmail(email);
  if (!normEmail) {
    return { ok: false, status: 401, error: 'oauth_exchange_failed' };
  }

  const existingIdentity = await db
    .prepare('SELECT user_id FROM oauth_identities WHERE provider = ?1 AND provider_sub = ?2')
    .bind('google', sub)
    .first();

  let userId = existingIdentity?.user_id || null;
  if (!userId) {
    const existingUser = await db.prepare('SELECT id FROM users WHERE email = ?1').bind(normEmail).first();
    if (existingUser) {
      userId = existingUser.id;
    } else {
      userId = crypto.randomUUID();
      await db
        .prepare(
          'INSERT INTO users (id, email, password_hash, password_reset_required, email_verified, display_name, avatar_url) VALUES (?1, ?2, NULL, 0, 1, ?3, ?4)',
        )
        .bind(userId, normEmail, displayName, avatarUrl)
        .run();
    }

    await db
      .prepare('INSERT INTO oauth_identities (provider, provider_sub, user_id, email) VALUES (?1, ?2, ?3, ?4)')
      .bind('google', sub, userId, normEmail)
      .run();
  }

  const userRow = await db
    .prepare('SELECT id, email, display_name, avatar_url, custom_avatar_url FROM users WHERE id = ?1')
    .bind(userId)
    .first();

  const tokens = await createSessionTokens(db, jwtSecret, userRow, 'google', nowMs);
  return { ok: true, status: 200, user: buildPublicUser(userRow), ...tokens };
}

export async function verifySession(db, jwtSecret, accessToken, nowMs = Date.now()) {
  const payload = await verifyAccessJwt(jwtSecret, accessToken, nowMs);
  if (!payload) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  const nowSec = Math.floor(nowMs / 1000);
  const row = await db
    .prepare(
      `SELECT s.id AS sid, s.auth_time, s.expires_at, s.revoked_at,
              u.id, u.email, u.display_name, u.avatar_url, u.custom_avatar_url
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ?1`,
    )
    .bind(payload.sid)
    .first();

  if (
    !row ||
    row.revoked_at !== null ||
    row.expires_at <= nowSec ||
    nowSec - row.auth_time > SESSION_ABSOLUTE_MAX_AGE_SEC
  ) {
    return { ok: false, status: 401, error: 'session_expired' };
  }

  return { ok: true, status: 200, sid: row.sid, user: buildPublicUser(row) };
}

export async function refreshSession(db, jwtSecret, rawRefreshToken, nowMs = Date.now()) {
  if (typeof rawRefreshToken !== 'string' || !rawRefreshToken.includes('.')) {
    return { ok: false, status: 401, error: 'refresh_failed' };
  }
  const dotIdx = rawRefreshToken.indexOf('.');
  const sessionId = rawRefreshToken.slice(0, dotIdx);
  const secretPart = rawRefreshToken.slice(dotIdx + 1);
  if (!sessionId || !secretPart) {
    return { ok: false, status: 401, error: 'refresh_failed' };
  }

  const nowSec = Math.floor(nowMs / 1000);
  const row = await db
    .prepare(
      `SELECT s.id AS sid, s.user_id, s.refresh_token_hash, s.auth_method, s.auth_time, s.expires_at, s.revoked_at,
              u.id, u.email, u.display_name, u.avatar_url, u.custom_avatar_url
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ?1`,
    )
    .bind(sessionId)
    .first();

  if (!row || row.revoked_at !== null || row.expires_at <= nowSec) {
    return { ok: false, status: 401, error: 'refresh_failed' };
  }

  if (nowSec - row.auth_time > SESSION_ABSOLUTE_MAX_AGE_SEC) {
    return { ok: false, status: 401, error: 'session_expired' };
  }

  const presentedHash = await sha256Hex(secretPart);
  const matches = timingSafeEqualBytes(
    TEXT_ENCODER.encode(presentedHash),
    TEXT_ENCODER.encode(row.refresh_token_hash),
  );
  if (!matches) {
    // Reuse or tampering detected -> revoke session immediately
    await db
      .prepare('UPDATE sessions SET revoked_at = ?1 WHERE id = ?2')
      .bind(nowSec, sessionId)
      .run();
    return { ok: false, status: 401, error: 'refresh_failed' };
  }

  const newSecret = randomToken(32);
  const newHash = await sha256Hex(newSecret);
  const rotatedIso = new Date(nowMs).toISOString();

  const upd = await db
    .prepare(
      'UPDATE sessions SET refresh_token_hash = ?1, rotated_at = ?2 WHERE id = ?3 AND refresh_token_hash = ?4 AND revoked_at IS NULL',
    )
    .bind(newHash, rotatedIso, sessionId, row.refresh_token_hash)
    .run();

  if ((upd?.meta?.changes ?? 0) === 0) {
    return { ok: false, status: 409, error: 'refresh_retry' };
  }

  const accessToken = await signAccessJwt(
    jwtSecret,
    {
      sub: row.user_id,
      email: row.email,
      sid: sessionId,
      authMethod: row.auth_method,
      authTime: row.auth_time,
    },
    ACCESS_TTL_SEC,
    nowMs,
  );

  return {
    ok: true,
    status: 200,
    user: buildPublicUser(row),
    accessToken,
    refreshToken: `${sessionId}.${newSecret}`,
    accessMaxAge: ACCESS_TTL_SEC,
  };
}

export async function logoutSession(db, rawRefreshToken, nowMs = Date.now()) {
  if (typeof rawRefreshToken !== 'string' || !rawRefreshToken.includes('.')) {
    return;
  }
  const sessionId = rawRefreshToken.slice(0, rawRefreshToken.indexOf('.'));
  if (!sessionId) {
    return;
  }
  const nowSec = Math.floor(nowMs / 1000);
  await db
    .prepare('UPDATE sessions SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL')
    .bind(nowSec, sessionId)
    .run();
}

export async function updateDisplayName(db, userId, displayName) {
  await db
    .prepare("UPDATE users SET display_name = ?1, updated_at = datetime('now') WHERE id = ?2")
    .bind(displayName, userId)
    .run();
  const row = await db
    .prepare('SELECT id, email, display_name, avatar_url, custom_avatar_url FROM users WHERE id = ?1')
    .bind(userId)
    .first();
  if (!row) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  return { ok: true, status: 200, user: buildPublicUser(row) };
}

export async function requestPasswordReset(db, email, nowMs = Date.now()) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) {
    return { ok: false, status: 400, error: 'invalid_email' };
  }

  const userRow = await db.prepare('SELECT id, email FROM users WHERE email = ?1').bind(normEmail).first();
  if (!userRow) {
    // Do not leak user existence
    return { ok: true, status: 200, dispatched: false };
  }

  const rawToken = randomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = Math.floor(nowMs / 1000) + RESET_TOKEN_TTL_SEC;

  await db
    .prepare('INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES (?1, ?2, ?3, ?4)')
    .bind(crypto.randomUUID(), userRow.id, tokenHash, expiresAt)
    .run();

  return { ok: true, status: 200, dispatched: true, email: userRow.email, rawToken };
}

export async function confirmPasswordReset(db, { token, newPassword }, nowMs = Date.now()) {
  if (typeof token !== 'string' || token.trim().length < 16) {
    return { ok: false, status: 400, error: 'invalid_reset_token' };
  }
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    return { ok: false, status: 400, error: 'weak_password' };
  }

  const tokenHash = await sha256Hex(token.trim());
  const nowSec = Math.floor(nowMs / 1000);
  const row = await db
    .prepare('SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ?1')
    .bind(tokenHash)
    .first();

  if (!row || row.used_at !== null || row.expires_at <= nowSec) {
    return { ok: false, status: 400, error: 'invalid_or_expired_reset_token' };
  }

  const passwordHash = await hashPassword(newPassword);
  const consume = await db
    .prepare('UPDATE password_reset_tokens SET used_at = ?1 WHERE id = ?2 AND used_at IS NULL')
    .bind(nowSec, row.id)
    .run();

  if ((consume?.meta?.changes ?? 0) === 0) {
    return { ok: false, status: 400, error: 'invalid_or_expired_reset_token' };
  }

  await db.batch([
    db
      .prepare(
        "UPDATE users SET password_hash = ?1, password_reset_required = 0, email_verified = 1, updated_at = datetime('now') WHERE id = ?2",
      )
      .bind(passwordHash, row.user_id),
    db
      .prepare('UPDATE sessions SET revoked_at = ?1 WHERE user_id = ?2 AND revoked_at IS NULL')
      .bind(nowSec, row.user_id),
  ]);

  return { ok: true, status: 200 };
}
