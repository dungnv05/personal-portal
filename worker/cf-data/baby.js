import { getHeader, parseJsonBody } from '../../api/auth/_helpers.js';
import { getClientIp } from '../../api/auth/_ratelimit.js';
import { applyBabyCors, normalizeBabyPath } from '../../api/_baby/_cors.js';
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
} from '../../api/_baby/_validators.js';
import { randomToken, sha256Hex } from '../cf-auth/crypto.js';
import { checkCloudflareRateLimit } from '../cf-ratelimit.js';
import { requireCfDataAuth } from './auth-guard.js';

const MAX_CONTENT_LENGTH_BYTES = 16384;
const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
const MAX_CO_PARENTS = 3;

const PROFILE_PATCH_COLUMNS = [
  'nickname',
  'status',
  'due_date',
  'birth_date',
  'gender',
  'birth_weight_g',
  'birth_height_cm',
];

const CRUD_CONFIG = Object.freeze({
  growth: {
    table: 'child_growth_logs',
    orderSql: 'measured_at ASC',
    validateFn: validateGrowthPayload,
    listKey: 'logs',
    itemKey: 'log',
    patchColumns: ['measured_at', 'weight_kg', 'height_cm', 'head_circumference_cm', 'note'],
  },
  vaccines: {
    table: 'child_vaccines',
    orderSql: 'CASE WHEN scheduled_date IS NULL THEN 1 ELSE 0 END ASC, scheduled_date ASC, dose_no ASC',
    validateFn: validateVaccinePayload,
    listKey: 'vaccines',
    itemKey: 'vaccine',
    patchColumns: [
      'vaccine_code',
      'custom_name',
      'category',
      'dose_no',
      'status',
      'scheduled_date',
      'done_at',
      'location',
      'note',
    ],
  },
  foods: {
    table: 'child_food_logs',
    orderSql: 'first_tried_at DESC',
    validateFn: validateFoodPayload,
    listKey: 'foods',
    itemKey: 'food',
    patchColumns: ['food_key', 'food_name', 'first_tried_at', 'reaction', 'preference', 'note'],
  },
});

function hasRequestBody(req) {
  const rawLen = getHeader(req, 'content-length').trim();
  if (rawLen.length > 0 && Number(rawLen) > 0) return true;
  return req.body !== undefined && req.body !== null && req.body !== '';
}

async function getMembership(db, childId, userId) {
  return db
    .prepare('SELECT role, member_label FROM child_members WHERE child_id = ?1 AND user_id = ?2')
    .bind(childId, userId)
    .first();
}

function buildUpdateClause(allowedColumns, patchObj, startIndex = 1) {
  const sets = [];
  const params = [];
  let idx = startIndex;
  for (const col of allowedColumns) {
    if (Object.prototype.hasOwnProperty.call(patchObj, col)) {
      sets.push(`${col} = ?${idx}`);
      params.push(patchObj[col] ?? null);
      idx += 1;
    }
  }
  return { sets, params, nextIndex: idx };
}

async function handleProfiles({ req, res, db, userId, parsedBody }) {
  if (req.method === 'GET') {
    const profileRes = await db
      .prepare(
        `SELECT cp.* FROM child_profiles cp
         INNER JOIN child_members cm ON cm.child_id = cp.id
         WHERE cm.user_id = ?1
         ORDER BY cp.created_at ASC`,
      )
      .bind(userId)
      .all();

    const rows = Array.isArray(profileRes?.results) ? profileRes.results : [];
    const profiles = [];

    for (const row of rows) {
      const memRes = await db
        .prepare('SELECT user_id, role, member_label FROM child_members WHERE child_id = ?1 ORDER BY joined_at ASC')
        .bind(row.id)
        .all();
      const members = Array.isArray(memRes?.results) ? memRes.results : [];
      const me = members.find((m) => m.user_id === userId);
      const updater = row.updated_by ? members.find((m) => m.user_id === row.updated_by) : null;
      profiles.push({
        ...row,
        myRole: me?.role || (row.owner_id === userId ? 'owner' : 'co_parent'),
        membersCount: members.length || 1,
        lastUpdatedByLabel: updater?.member_label || null,
      });
    }

    return res.status(200).json({ ok: true, profiles });
  }

  if (req.method === 'POST') {
    const check = validateProfileCreate(parsedBody);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });

    let consentAt = check.data.consentNd13 ? new Date().toISOString() : null;
    if (!consentAt) {
      const prior = await db
        .prepare('SELECT consent_nd13_at FROM child_profiles WHERE owner_id = ?1 ORDER BY created_at ASC LIMIT 1')
        .bind(userId)
        .first();
      if (!prior?.consent_nd13_at) {
        return res.status(400).json({ ok: false, error: 'consent_required' });
      }
      consentAt = prior.consent_nd13_at;
    }

    const profileId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    await db.batch([
      db
        .prepare(
          `INSERT INTO child_profiles (
             id, owner_id, nickname, status, due_date, birth_date,
             gender, birth_weight_g, birth_height_cm, consent_nd13_at,
             created_at, updated_at, updated_by
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?2)`,
        )
        .bind(
          profileId,
          userId,
          check.data.nickname,
          check.data.status,
          check.data.due_date ?? null,
          check.data.birth_date ?? null,
          check.data.gender,
          check.data.birth_weight_g ?? null,
          check.data.birth_height_cm ?? null,
          consentAt,
          nowIso,
        ),
      db
        .prepare(
          "INSERT INTO child_members (child_id, user_id, role, member_label, joined_at) VALUES (?1, ?2, 'owner', 'Phụ huynh', ?3)",
        )
        .bind(profileId, userId, nowIso),
    ]);

    const profile = await db
      .prepare('SELECT * FROM child_profiles WHERE id = ?1 LIMIT 1')
      .bind(profileId)
      .first();

    return res.status(201).json({
      ok: true,
      profile: {
        ...profile,
        myRole: 'owner',
        membersCount: 1,
      },
    });
  }

  if (req.method === 'PATCH') {
    const check = validateProfilePatch(parsedBody);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });

    const member = await getMembership(db, check.childId, userId);
    if (!member) return res.status(404).json({ ok: false, error: 'not_found' });

    const existing = await db
      .prepare('SELECT status, due_date, birth_date FROM child_profiles WHERE id = ?1')
      .bind(check.childId)
      .first();
    if (!existing) return res.status(404).json({ ok: false, error: 'not_found' });

    const nextStatus = check.patch.status ?? existing.status;
    const nextDue = check.patch.due_date !== undefined ? check.patch.due_date : existing.due_date;
    const nextBirth = check.patch.birth_date !== undefined ? check.patch.birth_date : existing.birth_date;
    if ((nextStatus === 'born' && !nextBirth) || (nextStatus === 'expecting' && !nextDue)) {
      return res.status(400).json({ ok: false, error: 'invalid_profile_data' });
    }

    const nowIso = new Date().toISOString();
    const { sets, params, nextIndex } = buildUpdateClause(PROFILE_PATCH_COLUMNS, check.patch, 1);
    sets.push(`updated_at = ?${nextIndex}`, `updated_by = ?${nextIndex + 1}`);
    params.push(nowIso, userId, check.childId);

    await db
      .prepare(`UPDATE child_profiles SET ${sets.join(', ')} WHERE id = ?${nextIndex + 2}`)
      .bind(...params)
      .run();

    const updated = await db
      .prepare('SELECT * FROM child_profiles WHERE id = ?1 LIMIT 1')
      .bind(check.childId)
      .first();
    return res.status(200).json({ ok: true, profile: updated });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const childId = isUuid(bodyObj.childId) ? bodyObj.childId : readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

    const rawConfirm =
      bodyObj.confirmNickname !== undefined ? bodyObj.confirmNickname : readQueryString(req, 'confirmNickname');
    const confirmNickname = readTrimmedString(rawConfirm, 1, 40);
    if (!confirmNickname) return res.status(400).json({ ok: false, error: 'confirm_nickname_required' });

    const member = await getMembership(db, childId, userId);
    if (!member) return res.status(404).json({ ok: false, error: 'not_found' });

    const existing = await db
      .prepare('SELECT id, owner_id, nickname FROM child_profiles WHERE id = ?1 LIMIT 1')
      .bind(childId)
      .first();
    if (!existing) return res.status(404).json({ ok: false, error: 'not_found' });
    if (existing.owner_id !== userId) return res.status(403).json({ ok: false, error: 'owner_only' });
    if (confirmNickname !== existing.nickname.trim()) {
      return res.status(400).json({ ok: false, error: 'confirm_nickname_mismatch' });
    }

    await db.prepare('DELETE FROM child_profiles WHERE id = ?1 AND owner_id = ?2').bind(childId, userId).run();
    return res.status(200).json({ ok: true, deletedId: childId });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

async function handleCrudRoute({ req, res, db, userId, parsedBody }, cfg) {
  if (req.method === 'GET') {
    const childId = readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

    const member = await getMembership(db, childId, userId);
    if (!member) return res.status(403).json({ ok: false, error: 'forbidden' });

    const result = await db
      .prepare(`SELECT * FROM ${cfg.table} WHERE child_id = ?1 ORDER BY ${cfg.orderSql}`)
      .bind(childId)
      .all();
    return res.status(200).json({ ok: true, [cfg.listKey]: Array.isArray(result?.results) ? result.results : [] });
  }

  if (req.method === 'POST') {
    const check = cfg.validateFn(parsedBody, false);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });

    const member = await getMembership(db, check.data.child_id, userId);
    if (!member) return res.status(403).json({ ok: false, error: 'forbidden' });

    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const insertCols = ['id', 'child_id', ...cfg.patchColumns, 'updated_at', 'updated_by'];
    const insertValues = [
      id,
      check.data.child_id,
      ...cfg.patchColumns.map((col) => check.data[col] ?? null),
      nowIso,
      userId,
    ];
    const placeholders = insertCols.map((_, i) => `?${i + 1}`).join(', ');

    await db
      .prepare(`INSERT INTO ${cfg.table} (${insertCols.join(', ')}) VALUES (${placeholders})`)
      .bind(...insertValues)
      .run();

    const row = await db.prepare(`SELECT * FROM ${cfg.table} WHERE id = ?1 LIMIT 1`).bind(id).first();
    return res.status(201).json({ ok: true, [cfg.itemKey]: row });
  }

  if (req.method === 'PATCH') {
    const check = cfg.validateFn(parsedBody, true);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });

    const existing = await db.prepare(`SELECT child_id FROM ${cfg.table} WHERE id = ?1`).bind(check.id).first();
    if (!existing) return res.status(404).json({ ok: false, error: 'not_found' });

    const member = await getMembership(db, existing.child_id, userId);
    if (!member) return res.status(404).json({ ok: false, error: 'not_found' });

    const nowIso = new Date().toISOString();
    const { sets, params, nextIndex } = buildUpdateClause(cfg.patchColumns, check.data, 1);
    sets.push(`updated_at = ?${nextIndex}`, `updated_by = ?${nextIndex + 1}`);
    params.push(nowIso, userId, check.id, existing.child_id);

    await db
      .prepare(`UPDATE ${cfg.table} SET ${sets.join(', ')} WHERE id = ?${nextIndex + 2} AND child_id = ?${nextIndex + 3}`)
      .bind(...params)
      .run();

    const row = await db.prepare(`SELECT * FROM ${cfg.table} WHERE id = ?1 LIMIT 1`).bind(check.id).first();
    return res.status(200).json({ ok: true, [cfg.itemKey]: row });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const id = isUuid(bodyObj.id) ? bodyObj.id : readQueryString(req, 'id');
    if (!isUuid(id)) return res.status(400).json({ ok: false, error: 'invalid_id' });

    const existing = await db.prepare(`SELECT child_id FROM ${cfg.table} WHERE id = ?1`).bind(id).first();
    if (!existing) return res.status(404).json({ ok: false, error: 'not_found' });

    const member = await getMembership(db, existing.child_id, userId);
    if (!member) return res.status(404).json({ ok: false, error: 'not_found' });

    await db.prepare(`DELETE FROM ${cfg.table} WHERE id = ?1 AND child_id = ?2`).bind(id, existing.child_id).run();
    return res.status(200).json({ ok: true, deletedId: id });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

async function handleMilestones({ req, res, db, userId, parsedBody }) {
  if (req.method === 'GET') {
    const childId = readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

    const member = await getMembership(db, childId, userId);
    if (!member) return res.status(403).json({ ok: false, error: 'forbidden' });

    const result = await db
      .prepare('SELECT * FROM child_milestones WHERE child_id = ?1')
      .bind(childId)
      .all();
    return res.status(200).json({ ok: true, milestones: Array.isArray(result?.results) ? result.results : [] });
  }

  if (req.method === 'PUT' || req.method === 'POST') {
    const check = validateMilestonePut(parsedBody);
    if (!check.ok) return res.status(400).json({ ok: false, error: check.error });

    const member = await getMembership(db, check.data.child_id, userId);
    if (!member) return res.status(403).json({ ok: false, error: 'forbidden' });

    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO child_milestones (
           id, child_id, age_band, milestone_key, status, achieved_at, note, updated_at, updated_by
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(child_id, milestone_key) DO UPDATE SET
           age_band = excluded.age_band,
           status = excluded.status,
           achieved_at = excluded.achieved_at,
           note = excluded.note,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .bind(
        crypto.randomUUID(),
        check.data.child_id,
        check.data.age_band,
        check.data.milestone_key,
        check.data.status,
        check.data.achieved_at ?? null,
        check.data.note ?? null,
        nowIso,
        userId,
      )
      .run();

    const row = await db
      .prepare('SELECT * FROM child_milestones WHERE child_id = ?1 AND milestone_key = ?2 LIMIT 1')
      .bind(check.data.child_id, check.data.milestone_key)
      .first();
    return res.status(200).json({ ok: true, milestone: row });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const id = isUuid(bodyObj.id) ? bodyObj.id : readQueryString(req, 'id');
    if (!isUuid(id)) return res.status(400).json({ ok: false, error: 'invalid_id' });

    const existing = await db.prepare('SELECT child_id FROM child_milestones WHERE id = ?1').bind(id).first();
    if (!existing) return res.status(404).json({ ok: false, error: 'not_found' });

    const member = await getMembership(db, existing.child_id, userId);
    if (!member) return res.status(404).json({ ok: false, error: 'not_found' });

    await db.prepare('DELETE FROM child_milestones WHERE id = ?1 AND child_id = ?2').bind(id, existing.child_id).run();
    return res.status(200).json({ ok: true, deletedId: id });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

async function handleMembers({ req, res, db, userId, parsedBody }) {
  if (req.method === 'GET') {
    const childId = readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

    const me = await getMembership(db, childId, userId);
    if (!me) return res.status(403).json({ ok: false, error: 'forbidden' });

    const membersRes = await db
      .prepare(
        'SELECT child_id, user_id, role, member_label, joined_at FROM child_members WHERE child_id = ?1 ORDER BY joined_at ASC',
      )
      .bind(childId)
      .all();
    const members = Array.isArray(membersRes?.results) ? membersRes.results : [];

    let activeInvite = null;
    if (me.role === 'owner') {
      const nowIso = new Date().toISOString();
      activeInvite = await db
        .prepare(
          `SELECT id, expires_at, created_at FROM child_invites
           WHERE child_id = ?1 AND revoked_at IS NULL AND used_at IS NULL AND expires_at > ?2
           ORDER BY created_at DESC LIMIT 1`,
        )
        .bind(childId, nowIso)
        .first();
    }

    return res.status(200).json({
      ok: true,
      members: members.map((m) => ({
        userId: m.user_id,
        role: m.role,
        label: m.member_label,
        joinedAt: m.joined_at,
        isSelf: m.user_id === userId,
      })),
      activeInvite: activeInvite || null,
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

    const me = await getMembership(db, childId, userId);
    if (!me || (me.role !== 'owner' && targetUserId !== userId)) {
      return res.status(403).json({ ok: false, error: 'cannot_remove_member' });
    }

    const del = await db
      .prepare("DELETE FROM child_members WHERE child_id = ?1 AND user_id = ?2 AND role = 'co_parent'")
      .bind(childId, targetUserId)
      .run();

    if ((del?.meta?.changes ?? 0) === 0) {
      return res.status(403).json({ ok: false, error: 'cannot_remove_member' });
    }
    return res.status(200).json({ ok: true, removedUserId: targetUserId });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

async function handleInvites({ req, res, db, userId, parsedBody }) {
  if (req.method === 'POST') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    if (!isUuid(bodyObj.childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });
    const childId = bodyObj.childId;

    const membersRes = await db
      .prepare('SELECT user_id, role FROM child_members WHERE child_id = ?1')
      .bind(childId)
      .all();
    const members = Array.isArray(membersRes?.results) ? membersRes.results : [];
    const me = members.find((m) => m.user_id === userId);
    if (!me || me.role !== 'owner') {
      return res.status(403).json({ ok: false, error: 'owner_only' });
    }

    const coParentCount = members.filter((m) => m.role === 'co_parent').length;
    if (coParentCount >= MAX_CO_PARENTS) {
      return res.status(400).json({ ok: false, error: 'co_parent_limit_reached' });
    }

    const nowIso = new Date().toISOString();
    const rawToken = randomToken(24);
    const tokenHash = await sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
    const inviteId = crypto.randomUUID();

    await db.batch([
      db
        .prepare('UPDATE child_invites SET revoked_at = ?1 WHERE child_id = ?2 AND revoked_at IS NULL AND used_at IS NULL')
        .bind(nowIso, childId),
      db
        .prepare(
          'INSERT INTO child_invites (id, child_id, token_hash, created_by, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
        )
        .bind(inviteId, childId, tokenHash, userId, expiresAt, nowIso),
    ]);

    return res.status(201).json({
      ok: true,
      token: rawToken,
      expiresAt,
    });
  }

  if (req.method === 'DELETE') {
    const bodyObj = isPlainObject(parsedBody) ? parsedBody : {};
    const childId = isUuid(bodyObj.childId) ? bodyObj.childId : readQueryString(req, 'childId');
    if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

    const me = await getMembership(db, childId, userId);
    if (!me || me.role !== 'owner') {
      return res.status(403).json({ ok: false, error: 'owner_only' });
    }

    await db
      .prepare('UPDATE child_invites SET revoked_at = ?1 WHERE child_id = ?2 AND revoked_at IS NULL AND used_at IS NULL')
      .bind(new Date().toISOString(), childId)
      .run();
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}

async function handleInviteRedeem({ req, res, db, userId, parsedBody }) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });

  const token = validateInviteToken(parsedBody);
  if (!token) return res.status(400).json({ ok: false, error: 'invite_invalid_or_expired' });

  const tokenHash = await sha256Hex(token);
  const nowIso = new Date().toISOString();
  const invite = await db
    .prepare('SELECT id, child_id, expires_at, revoked_at, used_at FROM child_invites WHERE token_hash = ?1 LIMIT 1')
    .bind(tokenHash)
    .first();

  if (!invite || invite.revoked_at !== null || invite.used_at !== null || invite.expires_at <= nowIso) {
    return res.status(400).json({ ok: false, error: 'invite_invalid_or_expired' });
  }

  const existingMember = await getMembership(db, invite.child_id, userId);
  if (existingMember) {
    return res.status(200).json({ ok: true, childId: invite.child_id });
  }

  const coParents = await db
    .prepare("SELECT COUNT(*) AS cnt FROM child_members WHERE child_id = ?1 AND role = 'co_parent'")
    .bind(invite.child_id)
    .first();
  if (Number(coParents?.cnt || 0) >= MAX_CO_PARENTS) {
    return res.status(400).json({ ok: false, error: 'co_parent_limit_reached' });
  }

  const consume = await db
    .prepare(
      'UPDATE child_invites SET used_by = ?1, used_at = ?2 WHERE id = ?3 AND used_at IS NULL AND revoked_at IS NULL',
    )
    .bind(userId, nowIso, invite.id)
    .run();

  if ((consume?.meta?.changes ?? 0) === 0) {
    return res.status(400).json({ ok: false, error: 'invite_invalid_or_expired' });
  }

  await db
    .prepare(
      "INSERT OR IGNORE INTO child_members (child_id, user_id, role, member_label, joined_at) VALUES (?1, ?2, 'co_parent', 'Phụ huynh', ?3)",
    )
    .bind(invite.child_id, userId, nowIso)
    .run();

  return res.status(200).json({ ok: true, childId: invite.child_id });
}

async function handleExport({ req, res, db, userId }) {
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'method_not_allowed' });

  const childId = readQueryString(req, 'childId');
  if (!isUuid(childId)) return res.status(400).json({ ok: false, error: 'invalid_child_id' });

  const member = await getMembership(db, childId, userId);
  if (!member) return res.status(404).json({ ok: false, error: 'not_found' });

  const profile = await db.prepare('SELECT * FROM child_profiles WHERE id = ?1 LIMIT 1').bind(childId).first();
  if (!profile) return res.status(404).json({ ok: false, error: 'not_found' });

  const [membersRes, growthRes, vaccinesRes, milestonesRes, foodsRes] = await Promise.all([
    db.prepare('SELECT role, member_label, joined_at FROM child_members WHERE child_id = ?1 ORDER BY joined_at ASC').bind(childId).all(),
    db.prepare('SELECT * FROM child_growth_logs WHERE child_id = ?1 ORDER BY measured_at ASC').bind(childId).all(),
    db
      .prepare(
        'SELECT * FROM child_vaccines WHERE child_id = ?1 ORDER BY CASE WHEN scheduled_date IS NULL THEN 1 ELSE 0 END ASC, scheduled_date ASC, dose_no ASC',
      )
      .bind(childId)
      .all(),
    db.prepare('SELECT * FROM child_milestones WHERE child_id = ?1').bind(childId).all(),
    db.prepare('SELECT * FROM child_food_logs WHERE child_id = ?1 ORDER BY first_tried_at DESC').bind(childId).all(),
  ]);

  return res.status(200).json({
    ok: true,
    exportedAt: new Date().toISOString(),
    profile,
    members: Array.isArray(membersRes?.results) ? membersRes.results : [],
    growthLogs: Array.isArray(growthRes?.results) ? growthRes.results : [],
    vaccines: Array.isArray(vaccinesRes?.results) ? vaccinesRes.results : [],
    milestones: Array.isArray(milestonesRes?.results) ? milestonesRes.results : [],
    foodLogs: Array.isArray(foodsRes?.results) ? foodsRes.results : [],
  });
}

export async function handleCfBaby(req, res, env) {
  if (applyBabyCors(req, res)) {
    return;
  }

  const routePath = normalizeBabyPath(req);
  const validRoutes = new Set([
    'profiles',
    'growth',
    'vaccines',
    'milestones',
    'foods',
    'members',
    'invites',
    'invites/redeem',
    'export',
  ]);
  if (!validRoutes.has(routePath)) {
    return res.status(404).json({ ok: false, error: 'not_found' });
  }

  const auth = await requireCfDataAuth(req, res, env, {
    ipBucket: 'baby-ip',
    userBucket: req.method === 'GET' ? 'baby-get' : 'baby-write',
    requireCsrf: req.method !== 'GET',
  });
  if (!auth.ok) return;

  const userId = auth.userId;
  if (routePath === 'invites/redeem') {
    const ipRedeemRl = await checkCloudflareRateLimit(env.RL_API, `baby-redeem-ip:${getClientIp(req)}`);
    if (ipRedeemRl.configured && !ipRedeemRl.allowed) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ ok: false, error: 'rate_limited' });
    }
    const userRedeemRl = await checkCloudflareRateLimit(env.RL_API, `baby-redeem-user:${userId}`);
    if (userRedeemRl.configured && !userRedeemRl.allowed) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ ok: false, error: 'rate_limited' });
    }
  }

  let parsedBody = null;
  if (req.method !== 'GET') {
    const bodyRequired = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
    if (bodyRequired || hasRequestBody(req)) {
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
      parsedBody = parseJsonBody(req.body);
      if (!parsedBody) {
        return res.status(400).json({ ok: false, error: 'invalid_body' });
      }
    }
  }

  const ctx = { req, res, db: env.DB, userId, parsedBody };

  try {
    if (routePath === 'profiles') return await handleProfiles(ctx);
    if (routePath === 'growth') return await handleCrudRoute(ctx, CRUD_CONFIG.growth);
    if (routePath === 'vaccines') return await handleCrudRoute(ctx, CRUD_CONFIG.vaccines);
    if (routePath === 'foods') return await handleCrudRoute(ctx, CRUD_CONFIG.foods);
    if (routePath === 'milestones') return await handleMilestones(ctx);
    if (routePath === 'members') return await handleMembers(ctx);
    if (routePath === 'invites') return await handleInvites(ctx);
    if (routePath === 'invites/redeem') return await handleInviteRedeem(ctx);
    if (routePath === 'export') return await handleExport(ctx);
  } catch {
    return res.status(502).json({ ok: false, error: 'storage_error' });
  }
}
