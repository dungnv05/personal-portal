import { buildPublicUser } from '../cf-auth/service.js';

export const AVATAR_EXTENSIONS = ['webp', 'png', 'jpg'];

/**
 * Upload a validated avatar image to R2 (`env.AVATARS_BUCKET`), delete stale extensions,
 * and update `users.custom_avatar_url` in D1.
 */
export async function uploadAvatarToR2(bucket, db, { userId, bytes, detected, publicBaseUrl }) {
  if (!bucket || typeof bucket.put !== 'function' || !db) {
    return { ok: false, status: 503, error: 'avatar_storage_unconfigured' };
  }
  const cleanBase = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase) {
    return { ok: false, status: 503, error: 'avatar_storage_unconfigured' };
  }

  const key = `${userId}/avatar.${detected.ext}`;
  try {
    await bucket.put(key, bytes, {
      httpMetadata: {
        contentType: detected.mime,
        cacheControl: 'public, max-age=3600',
      },
    });
    const staleKeys = AVATAR_EXTENSIONS.filter((ext) => ext !== detected.ext).map(
      (ext) => `${userId}/avatar.${ext}`,
    );
    await Promise.all(staleKeys.map((k) => bucket.delete(k).catch(() => {})));
  } catch {
    return { ok: false, status: 502, error: 'storage_upload_failed' };
  }

  const publicUrl = `${cleanBase}/${key}?v=${Date.now()}`;
  await db
    .prepare("UPDATE users SET custom_avatar_url = ?1, updated_at = datetime('now') WHERE id = ?2")
    .bind(publicUrl, userId)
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

/**
 * Remove all custom avatar objects for `userId` from R2 and clear `users.custom_avatar_url`.
 */
export async function deleteAvatarFromR2(bucket, db, { userId }) {
  if (!bucket || typeof bucket.delete !== 'function' || !db) {
    return { ok: false, status: 503, error: 'avatar_storage_unconfigured' };
  }

  await Promise.all(
    AVATAR_EXTENSIONS.map((ext) => bucket.delete(`${userId}/avatar.${ext}`).catch(() => {})),
  );

  await db
    .prepare("UPDATE users SET custom_avatar_url = NULL, updated_at = datetime('now') WHERE id = ?1")
    .bind(userId)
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
