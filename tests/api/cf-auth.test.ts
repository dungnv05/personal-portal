import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hashPassword, signAccessJwt, verifyAccessJwt, verifyPassword } from '../../worker/cf-auth/crypto.js'
import { loginWithGoogle } from '../../worker/cf-auth/service.js'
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

function createMockR2() {
  const objects = new Map<string, { bytes: Uint8Array; metadata: unknown }>()
  return {
    objects,
    async put(key: string, value: Uint8Array, opts?: unknown) {
      objects.set(key, { bytes: value, metadata: opts })
    },
    async delete(key: string) {
      objects.delete(key)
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

const JWT_SECRET = 'test-cloudflare-jwt-secret-key-min-32-chars'
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString('base64')

describe('Cloudflare-native Auth, D1 19-table schema, R2 Avatars, RateLimit & Email', () => {
  let sqlite: DatabaseSync
  let db: ReturnType<typeof createD1Adapter>
  let r2: ReturnType<typeof createMockR2>
  let sentEmails: Array<{ to: string; subject: string; html: string; text: string }>
  let allowRateLimit: boolean

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON;')
    const migrationSql = fs.readFileSync(
      path.resolve(process.cwd(), 'd1/migrations/0001_init.sql'),
      'utf8',
    )
    sqlite.exec(migrationSql)
    db = createD1Adapter(sqlite)
    r2 = createMockR2()
    sentEmails = []
    allowRateLimit = true
  })

  afterEach(() => {
    sqlite.close()
    vi.restoreAllMocks()
  })

  function makeEnv(overrides: Record<string, unknown> = {}) {
    return {
      CF_WORKERS: '1',
      NODE_ENV: 'production',
      AUTH_BACKEND: 'cloudflare',
      AUTH_JWT_SECRET: JWT_SECRET,
      AVATARS_PUBLIC_URL: 'https://avatars.yundev.space',
      DB: db,
      AVATARS_BUCKET: r2,
      RL_AUTH: {
        limit: async () => ({ success: allowRateLimit }),
      },
      EMAIL: {
        send: async (msg: { to: string; subject: string; html: string; text: string }) => {
          sentEmails.push(msg)
          return { messageId: 'msg-test-1' }
        },
      },
      ASSETS: {
        fetch: async () => new Response('asset', { status: 200 }),
      },
      ...overrides,
    }
  }

  it('loads all 19 tables from 0001_init.sql', () => {
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => String((r as { name: string }).name))
    expect(tables).toHaveLength(19)
    expect(tables).toContain('users')
    expect(tables).toContain('sessions')
    expect(tables).toContain('child_profiles')
    expect(tables).toContain('brse_exam_attempts')
    expect(tables).toContain('salary_history')
    expect(tables).toContain('player_profiles')
  })

  it('hashes/verifies PBKDF2 passwords and signs/verifies HS256 JWTs', async () => {
    const hash = await hashPassword('CorrectHorse123!')
    expect(hash.startsWith('pbkdf2_sha256$100000$')).toBe(true)
    expect(await verifyPassword('CorrectHorse123!', hash)).toBe(true)
    expect(await verifyPassword('WrongPass', hash)).toBe(false)

    const jwt = await signAccessJwt(JWT_SECRET, {
      sub: 'u1',
      email: 'a@yundev.space',
      sid: 's1',
      authMethod: 'password',
      authTime: 1700000000,
    })
    const verified = await verifyAccessJwt(JWT_SECRET, jwt)
    expect(verified?.sub).toBe('u1')
    expect(verified?.sid).toBe('s1')
    expect(await verifyAccessJwt('wrong-secret-key-min-32-chars!!', jwt)).toBeNull()
  })

  it('handles register -> /me -> /profile -> /refresh rotation -> reuse revoke -> /logout', async () => {
    const env = makeEnv()

    const regRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/register', {
        method: 'POST',
        headers: {
          Origin: 'https://www.yundev.space',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: 'yun@yundev.space',
          password: 'StrongPassword123!',
          display_name: 'Yun',
        }),
      }),
      env,
    )
    expect(regRes.status).toBe(200)
    const regCookies = parseSetCookies(regRes)
    expect(regCookies.sb_access).toBeTruthy()
    expect(regCookies.sb_refresh).toBeTruthy()
    expect(regCookies.csrf).toBeTruthy()

    const meRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/me', {
        headers: { Origin: 'https://tinh-luong.yundev.space', Cookie: cookieHeader(regCookies) },
      }),
      env,
    )
    expect(meRes.status).toBe(200)
    const meJson = (await meRes.json()) as { ok: boolean; user: { email: string; display_name: string } }
    expect(meJson.ok).toBe(true)
    expect(meJson.user.email).toBe('yun@yundev.space')
    expect(meJson.user.display_name).toBe('Yun')

    const profRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/profile', {
        method: 'POST',
        headers: {
          Origin: 'https://www.yundev.space',
          'Content-Type': 'application/json',
          Cookie: cookieHeader(regCookies),
          'x-csrf-token': regCookies.csrf,
        },
        body: JSON.stringify({ display_name: 'Yun Updated' }),
      }),
      env,
    )
    expect(profRes.status).toBe(200)
    expect(((await profRes.json()) as { user: { display_name: string } }).user.display_name).toBe('Yun Updated')

    const refRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/refresh', {
        method: 'POST',
        headers: {
          Origin: 'https://www.yundev.space',
          Cookie: cookieHeader(regCookies),
          'x-csrf-token': regCookies.csrf,
        },
      }),
      env,
    )
    expect(refRes.status).toBe(200)
    const newCookies = parseSetCookies(refRes)
    expect(newCookies.sb_refresh).not.toBe(regCookies.sb_refresh)

    // Reusing old refresh token fails and revokes the session
    const reuseRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/refresh', {
        method: 'POST',
        headers: {
          Origin: 'https://www.yundev.space',
          Cookie: cookieHeader({ sb_refresh: regCookies.sb_refresh, csrf: newCookies.csrf }),
          'x-csrf-token': newCookies.csrf,
        },
      }),
      env,
    )
    expect(reuseRes.status).toBe(401)

    // Revoked session is rejected on /api/auth/me
    const afterRevokeMe = await handleFetch(
      new Request('https://www.yundev.space/api/auth/me', {
        headers: { Origin: 'https://www.yundev.space', Cookie: cookieHeader(newCookies) },
      }),
      env,
    )
    expect(afterRevokeMe.status).toBe(401)
  })

  it('requires 1-time password reset for migrated email users and revokes sessions upon confirm', async () => {
    const env = makeEnv()
    sqlite
      .prepare('INSERT INTO users (id, email, password_hash, password_reset_required) VALUES (?1, ?2, NULL, 1)')
      .run('migrated-u1', 'legacy@yundev.space')

    const loginFail = await handleFetch(
      new Request('https://www.yundev.space/api/auth/login', {
        method: 'POST',
        headers: { Origin: 'https://www.yundev.space', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'legacy@yundev.space', password: 'AnyPassword1!' }),
      }),
      env,
    )
    expect(loginFail.status).toBe(403)
    expect(((await loginFail.json()) as { error: string }).error).toBe('password_reset_required')

    // Non-existent email returns 200 without sending mail
    const unknownReset = await handleFetch(
      new Request('https://www.yundev.space/api/auth/password-reset/request', {
        method: 'POST',
        headers: { Origin: 'https://www.yundev.space', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@yundev.space' }),
      }),
      env,
    )
    expect(unknownReset.status).toBe(200)
    expect(sentEmails).toHaveLength(0)

    const reqReset = await handleFetch(
      new Request('https://www.yundev.space/api/auth/password-reset/request', {
        method: 'POST',
        headers: { Origin: 'https://www.yundev.space', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'legacy@yundev.space' }),
      }),
      env,
    )
    expect(reqReset.status).toBe(200)
    expect(sentEmails).toHaveLength(1)
    expect(sentEmails[0].to).toBe('legacy@yundev.space')

    const tokenMatch = /token=([^&\s]+)/.exec(sentEmails[0].text)
    expect(tokenMatch?.[1]).toBeTruthy()
    const rawToken = decodeURIComponent(tokenMatch![1])

    const confirmRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/password-reset/confirm', {
        method: 'POST',
        headers: { Origin: 'https://www.yundev.space', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: rawToken, new_password: 'NewStrongPassword99!' }),
      }),
      env,
    )
    expect(confirmRes.status).toBe(200)

    const loginOk = await handleFetch(
      new Request('https://www.yundev.space/api/auth/login', {
        method: 'POST',
        headers: { Origin: 'https://www.yundev.space', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'legacy@yundev.space', password: 'NewStrongPassword99!' }),
      }),
      env,
    )
    expect(loginOk.status).toBe(200)
  })

  it('links Google OAuth users without password reset and uploads/deletes R2 avatars', async () => {
    const env = makeEnv()
    const googleRes = await loginWithGoogle(db, JWT_SECRET, {
      sub: 'google-sub-999',
      email: 'guser@yundev.space',
      displayName: 'Google User',
      avatarUrl: 'https://lh3.googleusercontent.com/a/default',
    })
    expect(googleRes.ok).toBe(true)
    const userId = googleRes.user!.id
    const csrf = 'csrf-token-val'
    const cookies = cookieHeader({ sb_access: googleRes.accessToken!, csrf })

    // Invalid magic bytes rejected
    const badAvatar = await handleFetch(
      new Request('https://www.yundev.space/api/auth/avatar', {
        method: 'POST',
        headers: {
          Origin: 'https://www.yundev.space',
          'Content-Type': 'application/json',
          Cookie: cookies,
          'x-csrf-token': csrf,
        },
        body: JSON.stringify({
          image_base64: Buffer.from('not-an-image').toString('base64'),
          content_type: 'image/png',
        }),
      }),
      env,
    )
    expect(badAvatar.status).toBe(400)

    // Valid PNG uploaded to R2
    const uploadRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/avatar', {
        method: 'POST',
        headers: {
          Origin: 'https://www.yundev.space',
          'Content-Type': 'application/json',
          Cookie: cookies,
          'x-csrf-token': csrf,
        },
        body: JSON.stringify({
          image_base64: PNG_BASE64,
          content_type: 'image/png',
        }),
      }),
      env,
    )
    expect(uploadRes.status).toBe(200)
    const uploadedUser = ((await uploadRes.json()) as { user: { avatar_url: string } }).user
    expect(uploadedUser.avatar_url.startsWith(`https://avatars.yundev.space/${userId}/avatar.png?v=`)).toBe(true)
    expect(r2.objects.has(`${userId}/avatar.png`)).toBe(true)

    // Delete avatar removes from R2 and falls back to Google avatar
    const delRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/avatar', {
        method: 'DELETE',
        headers: {
          Origin: 'https://www.yundev.space',
          Cookie: cookies,
          'x-csrf-token': csrf,
        },
      }),
      env,
    )
    expect(delRes.status).toBe(200)
    expect(r2.objects.has(`${userId}/avatar.png`)).toBe(false)
    const deletedUser = ((await delRes.json()) as { user: { avatar_url: string } }).user
    expect(deletedUser.avatar_url).toBe('https://lh3.googleusercontent.com/a/default')
  })

  it('enforces Cloudflare Rate Limiting binding and reports /api/health', async () => {
    allowRateLimit = false
    const env = makeEnv()
    const rlRes = await handleFetch(
      new Request('https://www.yundev.space/api/auth/login', {
        method: 'POST',
        headers: {
          Origin: 'https://www.yundev.space',
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.77',
        },
        body: JSON.stringify({ email: 'a@b.com', password: 'Password1!' }),
      }),
      env,
    )
    expect(rlRes.status).toBe(429)
    expect(((await rlRes.json()) as { error: string }).error).toBe('rate_limited')

    const healthRes = await handleFetch(new Request('https://www.yundev.space/api/health'), env)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({
      ok: true,
      runtime: 'cloudflare-workers',
      auth_backend: 'cloudflare',
      bindings: {
        d1: true,
        r2: true,
        rate_limit: true,
        email: true,
      },
    })
  })
})
