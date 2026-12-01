import { Buffer } from 'node:buffer';
import { isAllowedOrigin } from '../../shared/allowed-origins.js';
import {
  applyCors,
  buildUserPayload,
  getHeader,
  getSupabaseConfig,
  isSessionPastAbsoluteCap,
  isValidCookieToken,
  parseCookies,
  parseJsonBody,
  shouldAllowDevOrigins,
  timingSafeEqualStrings,
  validateSupabaseAccessToken,
} from './_helpers.js';
import { rateLimit } from './_ratelimit.js';

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_CONTENT_LENGTH_BYTES = 800000;
const MAX_BASE64_CHARS = 700000;
const MAX_DECODED_BYTES = 524288;
const AVATAR_EXTENSIONS = ['webp', 'png', 'jpg'];

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }

  // WebP: RIFF at 0..4 and WEBP at 8..12
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }

  return null;
}

async function updateCustomAvatarMetadata(supabaseUrl, supabaseAnonKey, accessToken, customAvatarUrl) {
  let response;
  try {
    response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'PUT',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        data: {
          custom_avatar_url: customAvatarUrl,
        },
      }),
    });
  } catch {
    return { status: 'upstream_error' };
  }

  if (response.status === 401 || response.status === 403) {
    return { status: 'unauthorized' };
  }

  if (!response.ok) {
    return { status: 'upstream_error' };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return { status: 'upstream_error' };
  }

  if (!payload || typeof payload.id !== 'string' || payload.id.length === 0) {
    return { status: 'upstream_error' };
  }

  return { status: 'ok', payload };
}

/**
 * POST / DELETE /api/auth/avatar
 * Uploads or removes the signed-in user's custom avatar stored in Supabase Storage
 * (`avatars/<userId>/avatar.<ext>`) and updates `user_metadata.custom_avatar_url`.
 *
 * Required Vercel environment variables:
 * - SUPABASE_URL
 * - SUPABASE_ANON_KEY
 */
export default async function handler(req, res) {
  if (applyCors(req, res, 'POST, DELETE, OPTIONS')) {
    return;
  }

  if (req.method !== 'POST' && req.method !== 'DELETE') {
    res.setHeader('Allow', 'POST, DELETE, OPTIONS');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  if (await rateLimit(req, res, { bucket: 'avatar-ip', limit: 20, windowSec: 60 })) {
    return;
  }

  const origin = getHeader(req, 'origin').trim();
  if (!isAllowedOrigin(origin, { allowDev: shouldAllowDevOrigins() })) {
    return res.status(403).json({ ok: false, error: 'origin_not_allowed' });
  }

  const cookies = parseCookies(getHeader(req, 'cookie'));
  const csrfCookie = cookies.csrf;
  const csrfHeader = getHeader(req, 'x-csrf-token').trim();

  if (!timingSafeEqualStrings(csrfCookie, csrfHeader)) {
    return res.status(403).json({ ok: false, error: 'csrf_mismatch' });
  }

  const accessToken = cookies.sb_access;
  if (!isValidCookieToken(accessToken) || isSessionPastAbsoluteCap(accessToken)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  const verification = await validateSupabaseAccessToken(accessToken);
  if (verification.status === 'misconfigured') {
    return res.status(500).json({ ok: false, error: 'server_misconfigured' });
  }
  if (verification.status === 'upstream_error') {
    return res.status(502).json({ ok: false, error: 'auth_upstream_error' });
  }
  if (verification.status !== 'ok') {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  const userId = verification.user.id;
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
    return res.status(400).json({ ok: false, error: 'invalid_user' });
  }

  if (await rateLimit(req, res, { bucket: 'avatar-user', limit: 10, windowSec: 60, key: userId })) {
    return;
  }

  const { supabaseUrl, supabaseAnonKey } = getSupabaseConfig();
  if (!supabaseUrl || !supabaseAnonKey) {
    return res.status(500).json({ ok: false, error: 'server_misconfigured' });
  }

  const encodedUserId = encodeURIComponent(userId);

  if (req.method === 'DELETE') {
    await Promise.all(
      AVATAR_EXTENSIONS.map((ext) =>
        fetch(`${supabaseUrl}/storage/v1/object/avatars/${encodedUserId}/avatar.${ext}`, {
          method: 'DELETE',
          headers: {
            apikey: supabaseAnonKey,
            Authorization: `Bearer ${accessToken}`,
          },
        }).catch(() => {}),
      ),
    );

    const updated = await updateCustomAvatarMetadata(supabaseUrl, supabaseAnonKey, accessToken, null);
    if (updated.status === 'unauthorized') {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    if (updated.status !== 'ok') {
      return res.status(502).json({ ok: false, error: 'auth_upstream_error' });
    }

    return res.status(200).json({
      ok: true,
      user: buildUserPayload(updated.payload),
    });
  }

  // POST
  const contentType = getHeader(req, 'content-type').trim().toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return res.status(415).json({ ok: false, error: 'unsupported_media_type' });
  }

  const rawContentLength = getHeader(req, 'content-length').trim();
  if (rawContentLength.length > 0) {
    const contentLength = Number(rawContentLength);
    if (Number.isFinite(contentLength) && contentLength > MAX_CONTENT_LENGTH_BYTES) {
      return res.status(413).json({ ok: false, error: 'payload_too_large' });
    }
  }

  const body = parseJsonBody(req.body);
  if (!body || typeof body.image_base64 !== 'string') {
    return res.status(400).json({ ok: false, error: 'invalid_image' });
  }

  const cleaned = body.image_base64.replace(/\s+/g, '');
  if (cleaned.length === 0) {
    return res.status(400).json({ ok: false, error: 'invalid_image' });
  }
  if (cleaned.length > MAX_BASE64_CHARS) {
    return res.status(413).json({ ok: false, error: 'payload_too_large' });
  }
  if (cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
    return res.status(400).json({ ok: false, error: 'invalid_image' });
  }

  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.length === 0) {
    return res.status(400).json({ ok: false, error: 'invalid_image' });
  }
  if (buffer.length > MAX_DECODED_BYTES) {
    return res.status(413).json({ ok: false, error: 'payload_too_large' });
  }

  const detected = detectImageType(buffer);
  if (!detected) {
    return res.status(400).json({ ok: false, error: 'unsupported_image_type' });
  }

  if (body.content_type !== undefined && body.content_type !== null) {
    if (
      typeof body.content_type !== 'string' ||
      body.content_type.trim().toLowerCase() !== detected.mime
    ) {
      return res.status(400).json({ ok: false, error: 'unsupported_image_type' });
    }
  }

  const objectPath = `${encodedUserId}/avatar.${detected.ext}`;
  let uploadResponse;
  try {
    uploadResponse = await fetch(`${supabaseUrl}/storage/v1/object/avatars/${objectPath}`, {
      method: 'POST',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': detected.mime,
        'x-upsert': 'true',
        'cache-control': '3600',
      },
      body: buffer,
    });
  } catch {
    return res.status(502).json({ ok: false, error: 'storage_upload_failed' });
  }

  if (!uploadResponse || !uploadResponse.ok) {
    if (uploadResponse && (uploadResponse.status === 400 || uploadResponse.status === 404)) {
      let errText = '';
      try {
        errText = (await uploadResponse.text()).toLowerCase();
      } catch {
        errText = '';
      }
      if (errText.includes('not found') || errText.includes('bucket')) {
        return res.status(503).json({ ok: false, error: 'avatar_storage_unconfigured' });
      }
    }
    return res.status(502).json({ ok: false, error: 'storage_upload_failed' });
  }

  const publicUrl = `${supabaseUrl}/storage/v1/object/public/avatars/${objectPath}?v=${Date.now()}`;
  const updated = await updateCustomAvatarMetadata(
    supabaseUrl,
    supabaseAnonKey,
    accessToken,
    publicUrl,
  );
  if (updated.status === 'unauthorized') {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  if (updated.status !== 'ok') {
    return res.status(502).json({ ok: false, error: 'auth_upstream_error' });
  }

  const user = buildUserPayload(updated.payload);
  if (!user.avatar_url) {
    user.avatar_url = publicUrl;
  }

  return res.status(200).json({
    ok: true,
    user,
  });
}
