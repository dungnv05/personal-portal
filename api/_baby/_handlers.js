import crypto from 'node:crypto';
import {
  isPlainObject,
  isUuid,
  readQueryString,
  readTrimmedString,
  validateFoodPayload,
  validateGrowthPayload,
  validateInviteToken,
  validateMilestonePut,
  validateProfileCreate,
  validateProfilePatch,
  validateVaccinePayload,
} from './_validators.js';

const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
const MAX_CO_PARENTS = 3;

function buildHeaders(supabaseAnonKey, accessToken, extra = {}) {
  return {
    apikey: supabaseAnonKey,
    Authorization: `Bearer ${accessToken}`,
    ...extra,
  };
}

async function pgRequest(ctx, pathWithQuery, init = {}) {
  const { supabaseUrl, supabaseAnonKey, accessToken } = ctx;
  let response;
  try {
    response = await fetch(`${supabaseUrl}/rest/v1/${pathWithQuery}`, {
      ...init,
      headers: buildHeaders(supabaseAnonKey, accessToken, init.headers),
    });
  } catch {
    console.warn('[baby] PostgREST network error');
    return { ok: false, status: 502, error: 'storage_error' };
  }

  if (!response.ok) {
    let errBody = null;
    try {
      errBody = await response.json();
    } catch {
      // ignore
    }
    console.warn('[baby] PostgREST error', { status: response.status, code: errBody?.code || null });
    return { ok: false, status: response.status, error: 'storage_error', detail: errBody };
  }

  if (response.status === 204 || init.headers?.Prefer?.includes('return=minimal')) {
    return { ok: true, data: null };
  }

  try {
    const data = await response.json();
    return { ok: true, data };
  } catch {
    return { ok: false, status: 502, error: 'storage_error' };
  }
}

function enrichProfile(row, userId) {
  const members = Array.isArray(row.child_members) ? row.child_members : [];
  const me = members.find((m) => m.user_id === userId);
  const updater = row.updated_by ? members.find((m) => m.user_id === row.updated_by) : null;
  const { child_members: _omit, ...profile } = row;
  return {
    ...profile,
    myRole: me?.role || (row.owner_id === userId ? 'owner' : 'co_parent'),
    membersCount: members.length || 1,
    lastUpdatedByLabel: updater?.member_label || null,
  };
}

export async function handleProfiles(ctx) {
  const { req, res, userId, parsedBody } = ctx;

  if (req.method === 'GET') {
    const q = 'child_profiles?select=*,child_members(user_id,role,member_label,joined_at)&order=created_at.asc';
    const result = await pgRequest(ctx, q);
    if (!result.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    const profiles = (Array.isArray(result.data) ? result.data : []).map((row) => enrichProfile(row, userId));
    return res.status(200).json({ ok: true, profiles });
  }

  if (req.method === 'POST') {
    const check = validateProfileCreate(parsedBody);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });

    let consentAt = check.data.consentNd13 ? new Date().toISOString() : null;
    if (!consentAt) {
      const existing = await pgRequest(
        ctx,
        `child_profiles?select=consent_nd13_at&owner_id=eq.${encodeURIComponent(userId)}&order=created_at.asc&limit=1`,
      );
      if (!existing.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
      const priorConsent = Array.isArray(existing.data) ? existing.data[0]?.consent_nd13_at : null;
      if (!priorConsent) {
        return res.status(400).json({ ok: false, error: 'consent_required' });
      }
      consentAt = priorConsent;
    }

    const profileId = crypto.randomUUID();
    const insertPayload = {
      id: profileId,
      owner_id: userId,
      nickname: check.data.nickname,
      status: check.data.status,
      due_date: check.data.due_date,
      birth_date: check.data.birth_date,
      gender: check.data.gender,
      birth_weight_g: check.data.birth_weight_g,
      birth_height_cm: check.data.birth_height_cm,
      consent_nd13_at: consentAt,
    };

    const inserted = await pgRequest(ctx, 'child_profiles', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      },
      body: JSON.stringify(insertPayload),
    });

    if (!inserted.ok) {
      return res.status(inserted.status === 400 ? 400 : 502).json({
        ok: false,
        error: inserted.status === 400 ? 'invalid_profile_data' : 'storage_error',
      });
    }

    const fetched = await pgRequest(
      ctx,
      `child_profiles?id=eq.${encodeURIComponent(profileId)}&select=*&limit=1`,
    );
    if (!fetched.ok || !Array.isArray(fetched.data) || fetched.data.length === 0) {
      return res.status(502).json({ ok: false, error: 'storage_error' });
    }

    return res.status(201).json({
      ok: true,
      profile: {
        ...fetched.data[0],
        myRole: 'owner',
        membersCount: 1,
      },
    });
  }

  if (req.method === 'PATCH') {
    const check = validateProfilePatch(parsedBody);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });

    const updated = await pgRequest(
      ctx,
      `child_profiles?id=eq.${encodeURIComponent(check.childId)}&select=*`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: JSON.stringify(check.patch),
      },
    );
    if (!updated.ok) {
      return res.status(updated.status === 400 ? 400 : 502).json({
        ok: false,
        error: updated.status === 400 ? 'invalid_profile_data' : 'storage_error',
      });
    }
    if (!Array.isArray(updated.data) || updated.data.length === 0) {
      return res.status(404).json({ ok: false, error: 'not_found' });
    }
    return res.status(200).json({ ok: true, profile: updated.data[0] });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const childId = isUuid(bodyObj.childId) ? bodyObj.childId : readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

    const rawConfirm = bodyObj.confirmNickname !== undefined ? bodyObj.confirmNickname : readQueryString(req, 'confirmNickname');
    const confirmNickname = readTrimmedString(rawConfirm, 1, 40);
    if (!confirmNickname) return res.status(400).json({ ok: false, error: 'confirm_nickname_required' });

    const existing = await pgRequest(
      ctx,
      `child_profiles?id=eq.${encodeURIComponent(childId)}&select=id,owner_id,nickname&limit=1`,
    );
    if (!existing.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    if (!Array.isArray(existing.data) || existing.data.length === 0) {
      return res.status(404).json({ ok: false, error: 'not_found' });
    }

    const row = existing.data[0];
    if (row.owner_id !== userId) {
      return res.status(403).json({ ok: false, error: 'owner_only' });
    }
    if (confirmNickname !== row.nickname.trim()) {
      return res.status(400).json({ ok: false, error: 'confirm_nickname_mismatch' });
    }

    const deleted = await pgRequest(ctx, `child_profiles?id=eq.${encodeURIComponent(childId)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    });
    if (!deleted.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    return res.status(200).json({ ok: true, deletedId: childId });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

async function handleStandardCrud(ctx, { table, orderBy, validateFn, listKey, itemKey }) {
  const { req, res, parsedBody } = ctx;

  if (req.method === 'GET') {
    const childId = readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });
    const result = await pgRequest(
      ctx,
      `${table}?child_id=eq.${encodeURIComponent(childId)}&select=*&order=${orderBy}`,
    );
    if (!result.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    return res.status(200).json({ ok: true, [listKey]: Array.isArray(result.data) ? result.data : [] });
  }

  if (req.method === 'POST') {
    const check = validateFn(parsedBody, false);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });
    const inserted = await pgRequest(ctx, `${table}?select=*`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(check.data),
    });
    if (!inserted.ok || !Array.isArray(inserted.data) || inserted.data.length === 0) {
      return res.status(inserted.status === 403 ? 403 : 502).json({
        ok: false,
        error: inserted.status === 403 ? 'forbidden' : 'storage_error',
      });
    }
    return res.status(201).json({ ok: true, [itemKey]: inserted.data[0] });
  }

  if (req.method === 'PATCH') {
    const check = validateFn(parsedBody, true);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });
    const updated = await pgRequest(ctx, `${table}?id=eq.${encodeURIComponent(check.id)}&select=*`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(check.data),
    });
    if (!updated.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    if (!Array.isArray(updated.data) || updated.data.length === 0) {
      return res.status(404).json({ ok: false, error: 'not_found' });
    }
    return res.status(200).json({ ok: true, [itemKey]: updated.data[0] });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const id = isUuid(bodyObj.id) ? bodyObj.id : readQueryString(req, 'id');
    if (!isUuid(id)) return res.status(400).json({ ok: false, error: 'invalid_id' });
    const deleted = await pgRequest(ctx, `${table}?id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    });
    if (!deleted.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    return res.status(200).json({ ok: true, deletedId: id });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

export function handleGrowth(ctx) {
  return handleStandardCrud(ctx, {
    table: 'child_growth_logs',
    orderBy: 'measured_at.asc',
    validateFn: validateGrowthPayload,
    listKey: 'logs',
    itemKey: 'log',
  });
}

export function handleVaccines(ctx) {
  return handleStandardCrud(ctx, {
    table: 'child_vaccines',
    orderBy: 'scheduled_date.asc.nullslast,dose_no.asc',
    validateFn: validateVaccinePayload,
    listKey: 'vaccines',
    itemKey: 'vaccine',
  });
}

export function handleFoods(ctx) {
  return handleStandardCrud(ctx, {
    table: 'child_food_logs',
    orderBy: 'first_tried_at.desc',
    validateFn: validateFoodPayload,
    listKey: 'foods',
    itemKey: 'food',
  });
}

export async function handleMilestones(ctx) {
  const { req, res, parsedBody } = ctx;

  if (req.method === 'GET') {
    const childId = readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });
    const result = await pgRequest(
      ctx,
      `child_milestones?child_id=eq.${encodeURIComponent(childId)}&select=*`,
    );
    if (!result.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    return res.status(200).json({ ok: true, milestones: Array.isArray(result.data) ? result.data : [] });
  }

  if (req.method === 'PUT' || req.method === 'POST') {
    const check = validateMilestonePut(parsedBody);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });
    const upserted = await pgRequest(
      ctx,
      'child_milestones?on_conflict=child_id,milestone_key&select=*',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=representation',
        },
        body: JSON.stringify(check.data),
      },
    );
    if (!upserted.ok || !Array.isArray(upserted.data) || upserted.data.length === 0) {
      return res.status(upserted.status === 403 ? 403 : 502).json({
        ok: false,
        error: upserted.status === 403 ? 'forbidden' : 'storage_error',
      });
    }
    return res.status(200).json({ ok: true, milestone: upserted.data[0] });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const id = isUuid(bodyObj.id) ? bodyObj.id : readQueryString(req, 'id');
    if (!isUuid(id)) return res.status(400).json({ ok: false, error: 'invalid_id' });
    const deleted = await pgRequest(ctx, `child_milestones?id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    });
    if (!deleted.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    return res.status(200).json({ ok: true, deletedId: id });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

export async function handleMembers(ctx) {
  const { req, res, userId, parsedBody } = ctx;

  if (req.method === 'GET') {
    const childId = readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });
    const [membersRes, invitesRes] = await Promise.all([
      pgRequest(
        ctx,
        `child_members?child_id=eq.${encodeURIComponent(childId)}&select=child_id,user_id,role,member_label,joined_at&order=joined_at.asc`,
      ),
      pgRequest(
        ctx,
        `child_invites?child_id=eq.${encodeURIComponent(childId)}&revoked_at=is.null&used_at=is.null&select=id,expires_at,created_at&order=created_at.desc&limit=1`,
      ),
    ]);
    if (!membersRes.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    const members = Array.isArray(membersRes.data) ? membersRes.data : [];
    const me = members.find((m) => m.user_id === userId);
    const activeInvite =
      me?.role === 'owner' && invitesRes.ok && Array.isArray(invitesRes.data) && invitesRes.data[0]
        ? invitesRes.data[0]
        : null;

    return res.status(200).json({
      ok: true,
      members: members.map((m) => ({
        userId: m.user_id,
        role: m.role,
        label: m.member_label,
        joinedAt: m.joined_at,
        isSelf: m.user_id === userId,
      })),
      activeInvite,
    });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const childId = isUuid(bodyObj.childId) ? bodyObj.childId : readQueryString(req, 'childId');
    const targetUserId = isUuid(bodyObj.targetUserId)
      ? bodyObj.targetUserId
      : readQueryString(req, 'userId') || userId;
    if (!isUuid(childId) || !isUuid(targetUserId)) {
      return res.status(400).json({ ok: false, error: 'invalid_params' });
    }
    const deleted = await pgRequest(
      ctx,
      `child_members?child_id=eq.${encodeURIComponent(childId)}&user_id=eq.${encodeURIComponent(targetUserId)}&role=eq.co_parent`,
      {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' },
      },
    );
    if (!deleted.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    if (!Array.isArray(deleted.data) || deleted.data.length === 0) {
      return res.status(403).json({ ok: false, error: 'cannot_remove_member' });
    }
    return res.status(200).json({ ok: true, removedUserId: targetUserId });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

export async function handleInvites(ctx) {
  const { req, res, userId, parsedBody } = ctx;

  if (req.method === 'POST') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    if (!isUuid(bodyObj.childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });
    const childId = bodyObj.childId;

    const membersRes = await pgRequest(
      ctx,
      `child_members?child_id=eq.${encodeURIComponent(childId)}&select=user_id,role`,
    );
    if (!membersRes.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    const members = Array.isArray(membersRes.data) ? membersRes.data : [];
    const me = members.find((m) => m.user_id === userId);
    if (!me || me.role !== 'owner') {
      return res.status(403).json({ ok: false, error: 'owner_only' });
    }

    const coParentCount = members.filter((m) => m.role === 'co_parent').length;
    if (coParentCount >= MAX_CO_PARENTS) {
      return res.status(400).json({ ok: false, error: 'co_parent_limit_reached' });
    }

    const nowIso = new Date().toISOString();
    const revokeRes = await pgRequest(
      ctx,
      `child_invites?child_id=eq.${encodeURIComponent(childId)}&revoked_at=is.null&used_at=is.null`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ revoked_at: nowIso }),
      },
    );
    if (!revokeRes.ok) return res.status(502).json({ ok: false, error: 'storage_error' });

    const rawToken = crypto.randomBytes(24).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();

    const insertRes = await pgRequest(ctx, 'child_invites?select=id,expires_at', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({
        child_id: childId,
        token_hash: tokenHash,
        created_by: userId,
        expires_at: expiresAt,
      }),
    });
    if (!insertRes.ok || !Array.isArray(insertRes.data) || insertRes.data.length === 0) {
      return res.status(502).json({ ok: false, error: 'storage_error' });
    }

    return res.status(201).json({
      ok: true,
      token: rawToken,
      expiresAt: insertRes.data[0].expires_at,
    });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const childId = isUuid(bodyObj.childId) ? bodyObj.childId : readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

    const revokeRes = await pgRequest(
      ctx,
      `child_invites?child_id=eq.${encodeURIComponent(childId)}&revoked_at=is.null&used_at=is.null`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ revoked_at: new Date().toISOString() }),
      },
    );
    if (!revokeRes.ok) return res.status(502).json({ ok: false, error: 'storage_error' });
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

export async function handleInviteRedeem(ctx) {
  const { req, res, parsedBody } = ctx;
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });

  const token = validateInviteToken(parsedBody);
  if (!token) return res.status(400).json({ ok: false, error: 'invite_invalid_or_expired' });

  const tokenHash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  const rpcRes = await pgRequest(ctx, 'rpc/redeem_child_invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_token_hash: tokenHash }),
  });

  if (!rpcRes.ok) {
    const msg = rpcRes.detail?.message || '';
    if (rpcRes.status === 400 || rpcRes.status === 404 || msg.includes('invite_invalid_or_expired')) {
      return res.status(400).json({ ok: false, error: 'invite_invalid_or_expired' });
    }
    return res.status(502).json({ ok: false, error: 'storage_error' });
  }

  return res.status(200).json({ ok: true, childId: rpcRes.data });
}

export async function handleExport(ctx) {
  const { req, res } = ctx;
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'method_not_allowed' });

  const childId = readQueryString(req, 'childId');
  if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

  const encoded = encodeURIComponent(childId);
  const [profileRes, membersRes, growthRes, vaccinesRes, milestonesRes, foodsRes] = await Promise.all([
    pgRequest(ctx, `child_profiles?id=eq.${encoded}&select=*&limit=1`),
    pgRequest(ctx, `child_members?child_id=eq.${encoded}&select=role,member_label,joined_at`),
    pgRequest(ctx, `child_growth_logs?child_id=eq.${encoded}&select=*&order=measured_at.asc`),
    pgRequest(ctx, `child_vaccines?child_id=eq.${encoded}&select=*&order=scheduled_date.asc.nullslast,dose_no.asc`),
    pgRequest(ctx, `child_milestones?child_id=eq.${encoded}&select=*`),
    pgRequest(ctx, `child_food_logs?child_id=eq.${encoded}&select=*&order=first_tried_at.desc`),
  ]);

  if (!profileRes.ok || !membersRes.ok || !growthRes.ok || !vaccinesRes.ok || !milestonesRes.ok || !foodsRes.ok) {
    return res.status(502).json({ ok: false, error: 'storage_error' });
  }

  const profile = Array.isArray(profileRes.data) ? profileRes.data[0] : null;
  if (!profile) return res.status(404).json({ ok: false, error: 'not_found' });

  return res.status(200).json({
    ok: true,
    exportedAt: new Date().toISOString(),
    profile,
    members: Array.isArray(membersRes.data) ? membersRes.data : [],
    growthLogs: Array.isArray(growthRes.data) ? growthRes.data : [],
    vaccines: Array.isArray(vaccinesRes.data) ? vaccinesRes.data : [],
    milestones: Array.isArray(milestonesRes.data) ? milestonesRes.data : [],
    foodLogs: Array.isArray(foodsRes.data) ? foodsRes.data : [],
  });
}
