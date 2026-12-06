import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { handleFetch } from '../../worker/index.js'

function createD1Adapter(sqliteDb: DatabaseSync) {
  function makeStatement(sql: string, boundParams: unknown[] = []) {
    return {
      bind(...params: unknown[]) {
        return makeStatement(sql, params)
      },
      async first() {
        const stmt = sqliteDb.prepare(sql)
        const row = stmt.get(...(boundParams as never[]))
        return row === undefined ? null : row
      },
      async all() {
        const stmt = sqliteDb.prepare(sql)
        const results = stmt.all(...(boundParams as never[]))
        return { results, success: true }
      },
      async run() {
        const stmt = sqliteDb.prepare(sql)
        const info = stmt.run(...(boundParams as never[]))
        return { success: true, meta: { changes: Number(info.changes ?? 0) } }
      },
    }
  }

  return {
    prepare(sql: string) {
      return makeStatement(sql)
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      const results = []
      for (const s of statements) {
        results.push(await s.run())
      }
      return results
    },
  }
}

function parseSetCookies(res: Response): Record<string, string> {
  const map: Record<string, string> = {}
  for (const header of res.headers.getSetCookie()) {
    const first = header.split(';')[0] || ''
    const idx = first.indexOf('=')
    if (idx > 0) {
      map[first.slice(0, idx)] = first.slice(idx + 1)
    }
  }
  return map
}

function cookieHeader(map: Record<string, string>): string {
  return Object.entries(map)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

function validSave(gold = 5000) {
  return {
    schemaVersion: 1,
    gold,
    currentStageIndex: 3,
    maxUnlockedStage: 5,
    towerFloor: 12,
    maxTowerFloor: 15,
    worldBossTotalDamage: 123456,
    pvpRank: 8,
    pvpScore: 1250,
    rankLevel: 4,
    battleSpeed: 2,
    lastIdleClaimTime: Date.now() - 1000,
    isMuted: false,
    activeBeastId: 'beast_kim_quy',
    heroes: [
      {
        id: 'hero_1',
        name: 'Lê Lợi',
        level: 10,
        stars: 3,
        slotIndex: 0,
        equippedItemIds: ['item_sword_1'],
      },
    ],
    shards: { 'Lê Lợi': 15 },
  }
}

const JWT_SECRET = 'test-cloudflare-jwt-secret-key-min-32-chars'

describe('Cloudflare D1 Data Layer (save, pregnancy, baby, leaderboard + IDOR)', () => {
  let sqlite: DatabaseSync
  let db: ReturnType<typeof createD1Adapter>

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON;')
    const migrationSql = fs.readFileSync(
      path.resolve(process.cwd(), 'd1/migrations/0001_init.sql'),
      'utf8',
    )
    sqlite.exec(migrationSql)
    db = createD1Adapter(sqlite)
  })

  afterEach(() => {
    sqlite.close()
  })

  function makeEnv() {
    return {
      CF_WORKERS: '1',
      NODE_ENV: 'production',
      AUTH_BACKEND: 'cloudflare',
      AUTH_JWT_SECRET: JWT_SECRET,
      CLOUD_SAVE_ENABLED: 'true',
      IVF_DUE_DATE_SYNC_ENABLED: 'true',
      DB: db,
      RL_AUTH: { async limit() { return { success: true } } },
      RL_API: { async limit() { return { success: true } } },
      ASSETS: { async fetch() { return new Response('ok', { status: 200 }) } },
    }
  }

  async function registerUser(env: ReturnType<typeof makeEnv>, email: string) {
    const res = await handleFetch(
      new Request('https://www.yundev.space/api/auth/register', {
        method: 'POST',
        headers: { Origin: 'https://www.yundev.space', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'StrongPassword123!' }),
      }),
      env,
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { user: { id: string } }
    return { userId: json.user.id, cookies: parseSetCookies(res) }
  }

  it('/api/save supports CRUD, optimistic lock 409, legacy import, and user isolation', async () => {
    const env = makeEnv()
    const userA = await registerUser(env, 'save-a@yundev.space')
    const userB = await registerUser(env, 'save-b@yundev.space')

    const emptyGet = await handleFetch(
      new Request('https://www.yundev.space/api/save?game=vang-vong&slot=0', {
        headers: { Origin: 'https://vang-vong-su-viet.yundev.space', Cookie: cookieHeader(userA.cookies) },
      }),
      env,
    )
    expect(emptyGet.status).toBe(200)
    expect(await emptyGet.json()).toEqual({ ok: true, save: null, legacy_available: false })

    // Create initial save v1
    const put1 = await handleFetch(
      new Request('https://www.yundev.space/api/save?game=vang-vong&slot=0', {
        method: 'PUT',
        headers: {
          Origin: 'https://vang-vong-su-viet.yundev.space',
          'Content-Type': 'application/json',
          Cookie: cookieHeader(userA.cookies),
          'x-csrf-token': userA.cookies.csrf,
        },
        body: JSON.stringify({ baseVersion: 0, data: validSave(5000) }),
      }),
      env,
    )
    expect(put1.status).toBe(200)
    expect(((await put1.json()) as { version: number }).version).toBe(1)

    // Stale baseVersion 0 -> 409 version_conflict
    const conflictPut = await handleFetch(
      new Request('https://www.yundev.space/api/save?game=vang-vong&slot=0', {
        method: 'PUT',
        headers: {
          Origin: 'https://vang-vong-su-viet.yundev.space',
          'Content-Type': 'application/json',
          Cookie: cookieHeader(userA.cookies),
          'x-csrf-token': userA.cookies.csrf,
        },
        body: JSON.stringify({ baseVersion: 0, data: validSave(6000) }),
      }),
      env,
    )
    expect(conflictPut.status).toBe(409)

    // Update baseVersion 1 -> version 2
    const put2 = await handleFetch(
      new Request('https://www.yundev.space/api/save?game=vang-vong&slot=0', {
        method: 'PUT',
        headers: {
          Origin: 'https://vang-vong-su-viet.yundev.space',
          'Content-Type': 'application/json',
          Cookie: cookieHeader(userA.cookies),
          'x-csrf-token': userA.cookies.csrf,
        },
        body: JSON.stringify({ baseVersion: 1, data: validSave(9000) }),
      }),
      env,
    )
    expect(put2.status).toBe(200)
    expect(((await put2.json()) as { version: number }).version).toBe(2)

    // User B cannot see User A's slot 0, and can import own legacy state
    sqlite
      .prepare('INSERT INTO player_profiles (id, player_name, full_state_json) VALUES (?1, ?2, ?3)')
      .run(
        userB.userId,
        'Player B',
        JSON.stringify({
          gold: 7777,
          maxUnlockedStage: 9,
          heroes: [{ id: 'h1', name: 'Lê Lợi', level: 5, stars: 2, slotIndex: 0, equippedItemIds: [] }],
          shards: {},
        }),
      )

    const bGet = await handleFetch(
      new Request('https://www.yundev.space/api/save?game=vang-vong&slot=0', {
        headers: { Origin: 'https://vang-vong-su-viet.yundev.space', Cookie: cookieHeader(userB.cookies) },
      }),
      env,
    )
    expect(bGet.status).toBe(200)
    expect(await bGet.json()).toEqual({ ok: true, save: null, legacy_available: true })

    const bImport = await handleFetch(
      new Request('https://www.yundev.space/api/save?game=vang-vong&slot=0&action=import', {
        method: 'POST',
        headers: {
          Origin: 'https://vang-vong-su-viet.yundev.space',
          Cookie: cookieHeader(userB.cookies),
          'x-csrf-token': userB.cookies.csrf,
        },
      }),
      env,
    )
    expect(bImport.status).toBe(200)
    const impJson = (await bImport.json()) as { ok: boolean; imported: boolean; version: number }
    expect(impJson.ok).toBe(true)
    expect(impJson.imported).toBe(true)
    expect(impJson.version).toBe(1)
  })

  it('/api/pregnancy syncs due_date per user and isolates users', async () => {
    const env = makeEnv()
    const userA = await registerUser(env, 'preg-a@yundev.space')
    const userB = await registerUser(env, 'preg-b@yundev.space')

    const putBody = JSON.stringify({ dueDate: '2027-06-15' })
    const putA = await handleFetch(
      new Request('https://www.yundev.space/api/pregnancy', {
        method: 'PUT',
        headers: {
          Origin: 'https://ivf-journey.yundev.space',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(putBody)),
          Cookie: cookieHeader(userA.cookies),
          'x-csrf-token': userA.cookies.csrf,
        },
        body: putBody,
      }),
      env,
    )
    expect(putA.status).toBe(200)
    expect(((await putA.json()) as { dueDate: string }).dueDate).toBe('2027-06-15')

    const getB = await handleFetch(
      new Request('https://www.yundev.space/api/pregnancy', {
        headers: { Origin: 'https://ivf-journey.yundev.space', Cookie: cookieHeader(userB.cookies) },
      }),
      env,
    )
    expect(getB.status).toBe(200)
    expect(await getB.json()).toEqual({ ok: true, dueDate: null, updatedAt: null })

    const clearBody = JSON.stringify({ dueDate: null })
    const clearA = await handleFetch(
      new Request('https://www.yundev.space/api/pregnancy', {
        method: 'PUT',
        headers: {
          Origin: 'https://baby-journey.yundev.space',
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(clearBody)),
          Cookie: cookieHeader(userA.cookies),
          'x-csrf-token': userA.cookies.csrf,
        },
        body: clearBody,
      }),
      env,
    )
    expect(clearA.status).toBe(200)
    expect(await clearA.json()).toEqual({ ok: true, dueDate: null, updatedAt: null })
  })

  it('/api/baby enforces membership, invite redeem, co-parent bounds, and IDOR isolation', async () => {
    const env = makeEnv()
    const owner = await registerUser(env, 'baby-owner@yundev.space')
    const coParent = await registerUser(env, 'baby-coparent@yundev.space')
    const outsider = await registerUser(env, 'baby-outsider@yundev.space')

    async function apiCall(
      user: { cookies: Record<string, string> },
      subPath: string,
      method: string,
      bodyObj?: unknown,
    ) {
      const headers: Record<string, string> = {
        Origin: 'https://baby-journey.yundev.space',
        Cookie: cookieHeader(user.cookies),
      }
      let body: string | undefined
      if (method !== 'GET') {
        headers['x-csrf-token'] = user.cookies.csrf
      }
      if (bodyObj !== undefined) {
        body = JSON.stringify(bodyObj)
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = String(Buffer.byteLength(body))
      }
      return handleFetch(
        new Request(`https://www.yundev.space/api/baby/${subPath}`, { method, headers, body }),
        env,
      )
    }

    // Create child profile
    const createRes = await apiCall(owner, 'profiles', 'POST', {
      nickname: 'Mochi',
      status: 'born',
      birthDate: '2026-01-10',
      gender: 'female',
      consentNd13: true,
    })
    expect(createRes.status).toBe(201)
    const childId = ((await createRes.json()) as { profile: { id: string } }).profile.id

    // Growth, Vaccine, Milestone, Food CRUD by Owner
    const growthRes = await apiCall(owner, 'growth', 'POST', {
      childId,
      measuredAt: '2026-06-01',
      weightKg: 7.4,
      heightCm: 66.5,
    })
    expect(growthRes.status).toBe(201)
    const growthId = ((await growthRes.json()) as { log: { id: string } }).log.id

    const vacRes = await apiCall(owner, 'vaccines', 'POST', {
      childId,
      vaccineCode: 'bcg',
      category: 'tcmr',
      doseNo: 1,
      status: 'done',
      doneAt: '2026-01-12',
    })
    expect(vacRes.status).toBe(201)

    const mileRes = await apiCall(owner, 'milestones', 'PUT', {
      childId,
      ageBand: '0-12m',
      milestoneKey: 'roll_over',
      status: 'achieved',
      achievedAt: '2026-05-01',
    })
    expect(mileRes.status).toBe(200)

    const foodRes = await apiCall(owner, 'foods', 'POST', {
      childId,
      foodName: 'Bơ nghiền',
      firstTriedAt: '2026-07-01',
      reaction: 'ok',
      preference: 'love',
    })
    expect(foodRes.status).toBe(201)

    // Outsider IDOR checks
    expect((await apiCall(outsider, `growth?childId=${childId}`, 'GET')).status).toBe(403)
    expect((await apiCall(outsider, 'growth', 'PATCH', { id: growthId, weightKg: 9.9 })).status).toBe(404)
    expect((await apiCall(outsider, `growth?id=${growthId}`, 'DELETE')).status).toBe(404)
    expect((await apiCall(outsider, `export?childId=${childId}`, 'GET')).status).toBe(404)
    expect((await apiCall(outsider, 'invites', 'POST', { childId })).status).toBe(403)

    // Invite + Co-Parent redeem (single-use)
    const inviteRes = await apiCall(owner, 'invites', 'POST', { childId })
    expect(inviteRes.status).toBe(201)
    const inviteToken = ((await inviteRes.json()) as { token: string }).token

    const redeemRes = await apiCall(coParent, 'invites/redeem', 'POST', { token: inviteToken })
    expect(redeemRes.status).toBe(200)
    // Token cannot be redeemed by outsider afterwards
    expect((await apiCall(outsider, 'invites/redeem', 'POST', { token: inviteToken })).status).toBe(400)

    // Co-parent can read export, cannot create invites, cannot delete profile
    const exportRes = await apiCall(coParent, `export?childId=${childId}`, 'GET')
    expect(exportRes.status).toBe(200)
    const expJson = (await exportRes.json()) as { growthLogs: unknown[]; vaccines: unknown[]; foodLogs: unknown[] }
    expect(expJson.growthLogs).toHaveLength(1)
    expect(expJson.vaccines).toHaveLength(1)
    expect(expJson.foodLogs).toHaveLength(1)
    expect((await apiCall(coParent, 'invites', 'POST', { childId })).status).toBe(403)
    expect(
      (await apiCall(coParent, 'profiles', 'DELETE', { childId, confirmNickname: 'Mochi' })).status,
    ).toBe(403)

    // Owner removes co-parent -> access immediately revoked
    const remRes = await apiCall(owner, 'members', 'DELETE', { childId, targetUserId: coParent.userId })
    expect(remRes.status).toBe(200)
    expect((await apiCall(coParent, `growth?childId=${childId}`, 'GET')).status).toBe(403)
  })

  it('/api/leaderboard returns ranked public entries without leaking state or ids', async () => {
    const env = makeEnv()
    sqlite
      .prepare(
        'INSERT INTO player_profiles (id, player_name, max_unlocked_stage, pvp_score, full_state_json) VALUES (?1, ?2, ?3, ?4, ?5)',
      )
      .run('secret-id-1', 'Tướng Một', 12, 1500, '{"secret":true}')
    sqlite
      .prepare(
        'INSERT INTO player_profiles (id, player_name, max_unlocked_stage, pvp_score, full_state_json) VALUES (?1, ?2, ?3, ?4, ?5)',
      )
      .run('secret-id-2', 'Tướng Hai', 20, 1400, '{"secret":true}')

    const res = await handleFetch(
      new Request('https://www.yundev.space/api/leaderboard?game=vang-vong&limit=10', {
        headers: { Origin: 'https://vang-vong-su-viet.yundev.space' },
      }),
      env,
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean; entries: Array<Record<string, unknown>> }
    expect(json.ok).toBe(true)
    expect(json.entries).toEqual([
      { rank: 1, display_name: 'Tướng Hai', max_unlocked_stage: 20, pvp_score: 1400 },
      { rank: 2, display_name: 'Tướng Một', max_unlocked_stage: 12, pvp_score: 1500 },
    ])
  })

  it('redirects apex yundev.space to www.yundev.space with 308 and serves CF config', async () => {
    const env = makeEnv()
    const apexRes = await handleFetch(
      new Request('https://yundev.space/profile?a=1'),
      env,
    )
    expect(apexRes.status).toBe(308)
    expect(apexRes.headers.get('location')).toBe('https://www.yundev.space/profile?a=1')

    const cfgRes = await handleFetch(
      new Request('https://www.yundev.space/api/config', {
        headers: { Origin: 'https://www.yundev.space' },
      }),
      env,
    )
    expect(cfgRes.status).toBe(200)
    expect(await cfgRes.json()).toEqual({
      supabaseUrl: '',
      supabaseAnonKey: '',
      authBackend: 'cloudflare',
    })
  })
})
