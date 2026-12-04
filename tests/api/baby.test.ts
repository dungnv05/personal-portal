import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import babyHandler from '../../api/baby.js'
import { resetMemoryRateLimitStore } from '../../api/auth/_ratelimit.js'

type MockRequest = {
  method: string
  headers: Record<string, string | undefined>
  body?: unknown
  query?: Record<string, string | string[] | undefined>
  url?: string
}

type MockResponse = {
  statusCode: number
  body: unknown
  ended: boolean
  setHeader: (name: string, value: string | string[]) => void
  getHeader: (name: string) => string | string[] | undefined
  status: (code: number) => MockResponse
  json: (payload: unknown) => MockResponse
  end: () => MockResponse
}

const TEST_SUPABASE_URL = 'https://example.supabase.co'
const TEST_SUPABASE_ANON_KEY = 'test-anon-key'
const ORIGIN = 'https://baby-journey.yundev.space'
const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const CHILD_ID = '33333333-3333-4333-8333-333333333333'
const LOG_ID = '44444444-4444-4444-8444-444444444444'
const VALID_CSRF = 'e'.repeat(64)

function createMockReq(overrides: Partial<MockRequest> = {}): MockRequest {
  return {
    method: 'GET',
    headers: {},
    ...overrides,
  }
}

function createMockRes(): MockResponse {
  const headers = new Map<string, string | string[]>()
  const res: MockResponse = {
    statusCode: 200,
    body: undefined,
    ended: false,
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value)
    },
    getHeader(name) {
      return headers.get(name.toLowerCase())
    },
    status(code) {
      res.statusCode = code
      return res
    },
    json(payload) {
      res.body = payload
      res.ended = true
      return res
    },
    end() {
      res.ended = true
      return res
    },
  }
  return res
}

function createFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url')
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${header}.${body}.test-sig`
}

function makeAccessCookie(sub = USER_A): string {
  const nowSec = Math.floor(Date.now() / 1000)
  return createFakeJwt({
    sub,
    iat: nowSec - 60,
    exp: nowSec + 3600,
    amr: [{ method: 'password', timestamp: nowSec - 60 }],
  })
}

function jsonHeaders(extra: Record<string, string> = {}, bodyObj?: unknown): Record<string, string> {
  const bodyStr = bodyObj !== undefined ? JSON.stringify(bodyObj) : ''
  return {
    origin: ORIGIN,
    cookie: `sb_access=${makeAccessCookie()}; csrf=${VALID_CSRF}`,
    'x-csrf-token': VALID_CSRF,
    ...(bodyObj !== undefined
      ? {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(bodyStr, 'utf8')),
        }
      : {}),
    ...extra,
  }
}

describe('/api/baby handler', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    resetMemoryRateLimitStore()
    process.env = {
      ...originalEnv,
      SUPABASE_URL: TEST_SUPABASE_URL,
      SUPABASE_ANON_KEY: TEST_SUPABASE_ANON_KEY,
      VERCEL: undefined,
      VERCEL_ENV: 'development',
      NODE_ENV: 'test',
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    process.env = { ...originalEnv }
  })

  it('allows OPTIONS for baby-journey origin and rejects evil origin', async () => {
    const okRes = createMockRes()
    await babyHandler(createMockReq({ method: 'OPTIONS', headers: { origin: ORIGIN } }), okRes)
    expect(okRes.statusCode).toBe(204)
    expect(okRes.getHeader('access-control-allow-origin')).toBe(ORIGIN)

    const badRes = createMockRes()
    await babyHandler(
      createMockReq({ method: 'OPTIONS', headers: { origin: 'https://baby-journey.yundev.space.evil.com' } }),
      badRes,
    )
    expect(badRes.statusCode).toBe(403)
  })

  it('returns 503 ratelimit_unavailable in prod when Upstash is missing', async () => {
    process.env.VERCEL = '1'
    process.env.VERCEL_ENV = 'production'
    process.env.NODE_ENV = 'production'
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.KV_REST_API_URL

    const res = createMockRes()
    await babyHandler(
      createMockReq({ method: 'GET', headers: { origin: ORIGIN }, query: { path: 'profiles' } }),
      res,
    )
    expect(res.statusCode).toBe(503)
    expect(res.body).toEqual({ ok: false, error: 'ratelimit_unavailable' })
  })

  it('returns 401 when sb_access cookie is missing and 403 on CSRF mismatch', async () => {
    const unauthRes = createMockRes()
    await babyHandler(
      createMockReq({ method: 'GET', headers: { origin: ORIGIN }, query: { path: 'profiles' } }),
      unauthRes,
    )
    expect(unauthRes.statusCode).toBe(401)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ id: USER_A }), { status: 200 })),
    )
    const body = { nickname: 'Bắp', status: 'born', birthDate: '2026-06-25', consentNd13: true }
    const csrfRes = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'POST',
        headers: jsonHeaders({ 'x-csrf-token': 'wrong' }, body),
        query: { path: 'profiles' },
        body,
      }),
      csrfRes,
    )
    expect(csrfRes.statusCode).toBe(403)
    expect(csrfRes.body).toEqual({ ok: false, error: 'csrf_mismatch' })
  })

  it('GET /api/baby/profiles enriches myRole and lastUpdatedByLabel', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: USER_A }), { status: 200 })
      }
      return new Response(
        JSON.stringify([
          {
            id: CHILD_ID,
            owner_id: USER_A,
            nickname: 'Bắp',
            status: 'born',
            birth_date: '2026-06-25',
            updated_by: USER_B,
            child_members: [
              { user_id: USER_A, role: 'owner', member_label: 'Mẹ Minh', joined_at: '2026-12-01T00:00:00Z' },
              { user_id: USER_B, role: 'co_parent', member_label: 'Bố Tuấn', joined_at: '2026-12-02T00:00:00Z' },
            ],
          },
        ]),
        { status: 200 },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'GET',
        headers: { origin: ORIGIN, cookie: `sb_access=${makeAccessCookie()}` },
        query: { path: 'profiles' },
      }),
      res,
    )
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      ok: true,
      profiles: [
        expect.objectContaining({
          id: CHILD_ID,
          nickname: 'Bắp',
          myRole: 'owner',
          membersCount: 2,
          lastUpdatedByLabel: 'Bố Tuấn',
        }),
      ],
    })
  })

  it('POST /api/baby/profiles enforces consent_nd13 on first child and reuses prior consent on 2nd child', async () => {
    let hasExisting = false
    let lastCreated: Record<string, unknown> | null = null
    let postCall: { url: string; prefer?: string } | null = null
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: USER_A }), { status: 200 })
      }
      if (url.includes('select=consent_nd13_at')) {
        return new Response(
          JSON.stringify(hasExisting ? [{ consent_nd13_at: '2026-12-01T10:00:00Z' }] : []),
          { status: 200 },
        )
      }
      if (url.endsWith('/rest/v1/child_profiles') && init?.method === 'POST') {
        const headers = init.headers as Record<string, string> | undefined
        postCall = { url, prefer: headers?.Prefer }
        const payload = JSON.parse(String(init.body)) as Record<string, unknown>
        expect(typeof payload.id).toBe('string')
        expect(payload.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
        lastCreated = payload
        return new Response(null, { status: 201 })
      }
      if (lastCreated && url.includes(`child_profiles?id=eq.${encodeURIComponent(String(lastCreated.id))}&select=*&limit=1`)) {
        return new Response(JSON.stringify([lastCreated]), { status: 200 })
      }
      return new Response('[]', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const bodyNoConsent = { nickname: 'Bắp', status: 'born', birthDate: '2026-06-25' }
    const res1 = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'POST',
        headers: jsonHeaders({}, bodyNoConsent),
        query: { path: 'profiles' },
        body: bodyNoConsent,
      }),
      res1,
    )
    expect(res1.statusCode).toBe(400)
    expect(res1.body).toEqual({ ok: false, error: 'consent_required' })

    hasExisting = true
    const res2 = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'POST',
        headers: jsonHeaders({}, bodyNoConsent),
        query: { path: 'profiles' },
        body: bodyNoConsent,
      }),
      res2,
    )
    expect(postCall).toEqual({
      url: `${TEST_SUPABASE_URL}/rest/v1/child_profiles`,
      prefer: 'return=minimal',
    })
    expect(res2.statusCode).toBe(201)
    expect(res2.body).toEqual({
      ok: true,
      profile: expect.objectContaining({
        id: lastCreated?.id,
        myRole: 'owner',
        membersCount: 1,
        consent_nd13_at: '2026-12-01T10:00:00Z',
      }),
    })
  })

  it('DELETE /api/baby/profiles enforces owner-only and exact confirmNickname', async () => {
    let ownerId = USER_B
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: USER_A }), { status: 200 })
      }
      if (url.includes('select=id,owner_id,nickname')) {
        return new Response(JSON.stringify([{ id: CHILD_ID, owner_id: ownerId, nickname: 'Bắp' }]), {
          status: 200,
        })
      }
      if (init?.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      return new Response('[]', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const delNonOwnerBody = { childId: CHILD_ID, confirmNickname: 'Bắp' }
    const resOwner = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'DELETE',
        headers: jsonHeaders({}, delNonOwnerBody),
        query: { path: 'profiles' },
        body: delNonOwnerBody,
      }),
      resOwner,
    )
    expect(resOwner.statusCode).toBe(403)

    ownerId = USER_A
    const badConfirmBody = { childId: CHILD_ID, confirmNickname: 'bap' }
    const resMismatch = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'DELETE',
        headers: jsonHeaders({}, badConfirmBody),
        query: { path: 'profiles' },
        body: badConfirmBody,
      }),
      resMismatch,
    )
    expect(resMismatch.statusCode).toBe(400)
    expect(resMismatch.body).toEqual({ ok: false, error: 'confirm_nickname_mismatch' })

    const okRes = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'DELETE',
        headers: jsonHeaders({}, delNonOwnerBody),
        query: { path: 'profiles' },
        body: delNonOwnerBody,
      }),
      okRes,
    )
    expect(okRes.statusCode).toBe(200)
    expect(okRes.body).toEqual({ ok: true, deletedId: CHILD_ID })
  })

  it('POST /api/baby/invites hashes token >=128-bit and POST invites/redeem handles array path', async () => {
    let storedHash = ''
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: USER_A }), { status: 200 })
      }
      if (url.includes('child_members?child_id=')) {
        return new Response(JSON.stringify([{ user_id: USER_A, role: 'owner' }]), { status: 200 })
      }
      if (url.includes('child_invites?') && init?.method === 'PATCH') {
        return new Response(null, { status: 204 })
      }
      if (url.includes('child_invites?select=id,expires_at') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        storedHash = body.token_hash
        return new Response(
          JSON.stringify([{ id: LOG_ID, expires_at: body.expires_at }]),
          { status: 201 },
        )
      }
      if (url.endsWith('/rest/v1/rpc/redeem_child_invite')) {
        const body = JSON.parse(String(init?.body))
        if (body.p_token_hash === storedHash) {
          return new Response(JSON.stringify(CHILD_ID), { status: 200 })
        }
        return new Response(JSON.stringify({ message: 'invite_invalid_or_expired' }), { status: 400 })
      }
      return new Response('[]', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const createBody = { childId: CHILD_ID }
    const createRes = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'POST',
        headers: jsonHeaders({}, createBody),
        query: { path: 'invites' },
        body: createBody,
      }),
      createRes,
    )
    expect(createRes.statusCode).toBe(201)
    const token = (createRes.body as { token: string }).token
    expect(token.length).toBeGreaterThanOrEqual(32)
    expect(storedHash).toBe(crypto.createHash('sha256').update(token, 'utf8').digest('hex'))

    const redeemBody = { token }
    const redeemRes = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'POST',
        headers: jsonHeaders({}, redeemBody),
        query: { path: ['invites', 'redeem'] },
        body: redeemBody,
      }),
      redeemRes,
    )
    expect(redeemRes.statusCode).toBe(200)
    expect(redeemRes.body).toEqual({ ok: true, childId: CHILD_ID })

    const badRedeemBody = { token: 'invalid_token_12345678' }
    const badRedeemRes = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'POST',
        headers: jsonHeaders({}, badRedeemBody),
        query: { path: ['invites', 'redeem'] },
        body: badRedeemBody,
      }),
      badRedeemRes,
    )
    expect(badRedeemRes.statusCode).toBe(400)
    expect(badRedeemRes.body).toEqual({ ok: false, error: 'invite_invalid_or_expired' })
  })

  it('GET /api/baby/export returns consolidated JSON bundle', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: USER_A }), { status: 200 })
      }
      if (url.includes('child_profiles?id=')) {
        return new Response(JSON.stringify([{ id: CHILD_ID, nickname: 'Bắp' }]), { status: 200 })
      }
      return new Response('[]', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'GET',
        headers: { origin: ORIGIN, cookie: `sb_access=${makeAccessCookie()}` },
        query: { path: 'export', childId: CHILD_ID },
      }),
      res,
    )
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        profile: expect.objectContaining({ id: CHILD_ID }),
        growthLogs: [],
        vaccines: [],
        milestones: [],
        foodLogs: [],
      }),
    )
  })

  it('DELETE /api/baby/growth?id=... supports bodyless DELETE with CSRF', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: USER_A }), { status: 200 })
      }
      if (url.includes(`child_growth_logs?id=eq.${LOG_ID}`) && init?.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      return new Response('[]', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = createMockRes()
    await babyHandler(
      createMockReq({
        method: 'DELETE',
        headers: jsonHeaders(),
        query: { path: 'growth', id: LOG_ID },
      }),
      res,
    )
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: true, deletedId: LOG_ID })
  })
})
