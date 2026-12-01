import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import avatarHandler from '../../api/auth/avatar.js'
import { resetMemoryRateLimitStore } from '../../api/auth/_ratelimit.js'

type MockRequest = {
  method: string
  headers: Record<string, string | undefined>
  body?: unknown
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
const VALID_ORIGIN = 'https://yundev.space'
const VALID_CSRF = 'a'.repeat(64)
const USER_ID = '11111111-1111-4111-8111-111111111111'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
])

function createMockReq(overrides: Partial<MockRequest> = {}): MockRequest {
  return {
    method: 'POST',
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
    setHeader(name: string, value: string | string[]): void {
      headers.set(name.toLowerCase(), value)
    },
    getHeader(name: string): string | string[] | undefined {
      return headers.get(name.toLowerCase())
    },
    status(code: number): MockResponse {
      res.statusCode = code
      return res
    },
    json(payload: unknown): MockResponse {
      res.body = payload
      res.ended = true
      return res
    },
    end(): MockResponse {
      res.ended = true
      return res
    },
  }

  return res
}

function makeAccessToken(offsetSec = -60): string {
  const nowSec = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url')
  const body = Buffer.from(
    JSON.stringify({
      sub: USER_ID,
      exp: nowSec + 3600,
      amr: [{ method: 'oauth', timestamp: nowSec + offsetSec }],
    }),
    'utf8',
  ).toString('base64url')
  return `${header}.${body}.test-signature`
}

describe('POST / DELETE /api/auth/avatar', () => {
  const originalSupabaseUrl = process.env.SUPABASE_URL
  const originalSupabaseAnonKey = process.env.SUPABASE_ANON_KEY
  const originalVercelEnv = process.env.VERCEL_ENV
  const originalVercel = process.env.VERCEL

  beforeEach(() => {
    resetMemoryRateLimitStore()
    process.env.SUPABASE_URL = TEST_SUPABASE_URL
    process.env.SUPABASE_ANON_KEY = TEST_SUPABASE_ANON_KEY
    delete process.env.VERCEL_ENV
    delete process.env.VERCEL
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()

    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL
    else process.env.SUPABASE_URL = originalSupabaseUrl

    if (originalSupabaseAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY
    else process.env.SUPABASE_ANON_KEY = originalSupabaseAnonKey

    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV
    else process.env.VERCEL_ENV = originalVercelEnv

    if (originalVercel === undefined) delete process.env.VERCEL
    else process.env.VERCEL = originalVercel
  })

  it('handles OPTIONS preflight and rejects unsupported HTTP methods with 405', async () => {
    const optRes = createMockRes()
    await avatarHandler(
      createMockReq({ method: 'OPTIONS', headers: { origin: VALID_ORIGIN } }),
      optRes,
    )
    expect(optRes.statusCode).toBe(204)
    expect(optRes.getHeader('access-control-allow-methods')).toBe('POST, DELETE, OPTIONS')
    expect(optRes.getHeader('access-control-allow-origin')).toBe(VALID_ORIGIN)

    const getRes = createMockRes()
    await avatarHandler(
      createMockReq({ method: 'GET', headers: { origin: VALID_ORIGIN } }),
      getRes,
    )
    expect(getRes.statusCode).toBe(405)
    expect(getRes.getHeader('allow')).toBe('POST, DELETE, OPTIONS')
    expect(getRes.body).toEqual({ ok: false, error: 'method_not_allowed' })
  })

  it('enforces Origin, CSRF, and Auth checks before any upload', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const token = makeAccessToken()

    // Missing origin -> 403
    const noOriginRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: PNG_BYTES.toString('base64') },
      }),
      noOriginRes,
    )
    expect(noOriginRes.statusCode).toBe(403)
    expect(noOriginRes.body).toEqual({ ok: false, error: 'origin_not_allowed' })

    // Disallowed origin -> 403
    const badOriginRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: PNG_BYTES.toString('base64') },
      }),
      badOriginRes,
    )
    expect(badOriginRes.statusCode).toBe(403)
    expect(badOriginRes.body).toEqual({ ok: false, error: 'origin_not_allowed' })

    // Missing/mismatched CSRF -> 403
    const badCsrfRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': 'b'.repeat(64),
        },
        body: { image_base64: PNG_BYTES.toString('base64') },
      }),
      badCsrfRes,
    )
    expect(badCsrfRes.statusCode).toBe(403)
    expect(badCsrfRes.body).toEqual({ ok: false, error: 'csrf_mismatch' })

    // Missing sb_access -> 401
    const noAuthRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: PNG_BYTES.toString('base64') },
      }),
      noAuthRes,
    )
    expect(noAuthRes.statusCode).toBe(401)
    expect(noAuthRes.body).toEqual({ ok: false, error: 'unauthorized' })

    // Past 14-day cap -> 401 without hitting Supabase
    const expiredToken = makeAccessToken(-15 * 24 * 60 * 60)
    const expiredRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `sb_access=${expiredToken}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: PNG_BYTES.toString('base64') },
      }),
      expiredRes,
    )
    expect(expiredRes.statusCode).toBe(401)
    expect(expiredRes.body).toEqual({ ok: false, error: 'unauthorized' })
    expect(fetchMock).not.toHaveBeenCalled()

    // Supabase rejects access token -> 401
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Invalid' }), { status: 401 }))
    const invalidAuthRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: PNG_BYTES.toString('base64') },
      }),
      invalidAuthRes,
    )
    expect(invalidAuthRes.statusCode).toBe(401)
    expect(invalidAuthRes.body).toEqual({ ok: false, error: 'unauthorized' })
  })

  it.each([
    { label: 'PNG', bytes: PNG_BYTES, mime: 'image/png', ext: 'png' },
    { label: 'JPEG', bytes: JPEG_BYTES, mime: 'image/jpeg', ext: 'jpg' },
    { label: 'WebP', bytes: WEBP_BYTES, mime: 'image/webp', ext: 'webp' },
  ])('uploads valid $label avatar to Storage and updates user metadata', async ({ bytes, mime, ext }) => {
    vi.useFakeTimers()
    const fixedNowMs = Date.UTC(2026, 11, 1, 15, 0, 0)
    vi.setSystemTime(fixedNowMs)

    const token = makeAccessToken()
    const expectedUrl = `${TEST_SUPABASE_URL}/storage/v1/object/public/avatars/${USER_ID}/avatar.${ext}?v=${fixedNowMs}`

    let uploadedBody: unknown = null
    let uploadedHeaders: Record<string, string> | undefined
    let putMetadataBody: Record<string, unknown> | null = null

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === `${TEST_SUPABASE_URL}/auth/v1/user` && init?.method === 'GET') {
        return new Response(
          JSON.stringify({ id: USER_ID, email: 'yun@yundev.space', user_metadata: { full_name: 'Yun' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === `${TEST_SUPABASE_URL}/storage/v1/object/avatars/${USER_ID}/avatar.${ext}`) {
        uploadedBody = init?.body
        uploadedHeaders = init?.headers as Record<string, string>
        return new Response(JSON.stringify({ Key: `avatars/${USER_ID}/avatar.${ext}` }), { status: 200 })
      }
      if (url === `${TEST_SUPABASE_URL}/auth/v1/user` && init?.method === 'PUT') {
        putMetadataBody = JSON.parse(String(init.body))
        return new Response(
          JSON.stringify({
            id: USER_ID,
            email: 'yun@yundev.space',
            user_metadata: {
              full_name: 'Yun',
              avatar_url: 'https://lh3.googleusercontent.com/google-old',
              custom_avatar_url: expectedUrl,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch: ${url} (${init?.method})`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: {
          image_base64: bytes.toString('base64'),
          content_type: mime,
        },
      }),
      res,
    )

    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      ok: true,
      user: {
        id: USER_ID,
        email: 'yun@yundev.space',
        display_name: 'Yun',
        avatar_url: expectedUrl,
      },
    })
    expect(Buffer.isBuffer(uploadedBody)).toBe(true)
    expect(Buffer.compare(uploadedBody as Buffer, bytes)).toBe(0)
    expect(uploadedHeaders).toEqual({
      apikey: TEST_SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': mime,
      'x-upsert': 'true',
      'cache-control': '3600',
    })
    expect(putMetadataBody).toEqual({
      data: {
        custom_avatar_url: expectedUrl,
      },
    })
  })

  it('rejects SVG, HTML, GIF, and mismatched content_type with 400 unsupported_image_type', async () => {
    const token = makeAccessToken()
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === `${TEST_SUPABASE_URL}/auth/v1/user` && init?.method === 'GET') {
        return new Response(JSON.stringify({ id: USER_ID, email: 'yun@yundev.space' }), { status: 200 })
      }
      throw new Error(`Storage/PUT must not be called for invalid image: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const badPayloads = [
      {
        image_base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString(
          'base64',
        ),
        content_type: 'image/svg+xml',
      },
      {
        image_base64: Buffer.from('<html><body><script>alert(1)</script></body></html>').toString('base64'),
      },
      {
        image_base64: Buffer.from('GIF89a\x01\x00\x01\x00', 'binary').toString('base64'),
      },
      {
        // PNG magic bytes but claims image/jpeg
        image_base64: PNG_BYTES.toString('base64'),
        content_type: 'image/jpeg',
      },
    ]

    for (const body of badPayloads) {
      const res = createMockRes()
      await avatarHandler(
        createMockReq({
          method: 'POST',
          headers: {
            origin: VALID_ORIGIN,
            'content-type': 'application/json',
            cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
            'x-csrf-token': VALID_CSRF,
          },
          body,
        }),
        res,
      )
      expect(res.statusCode).toBe(400)
      expect(res.body).toEqual({ ok: false, error: 'unsupported_image_type' })
    }
  })

  it('rejects oversized content-length, base64, and decoded image with 413 payload_too_large', async () => {
    const token = makeAccessToken()
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: USER_ID, email: 'yun@yundev.space' }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    // 1. content-length > 800000
    const headerLargeRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          'content-length': '800001',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: PNG_BYTES.toString('base64') },
      }),
      headerLargeRes,
    )
    expect(headerLargeRes.statusCode).toBe(413)
    expect(headerLargeRes.body).toEqual({ ok: false, error: 'payload_too_large' })

    // 2. base64 string > 700000 chars
    const base64LargeRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: 'A'.repeat(700004) },
      }),
      base64LargeRes,
    )
    expect(base64LargeRes.statusCode).toBe(413)
    expect(base64LargeRes.body).toEqual({ ok: false, error: 'payload_too_large' })

    // 3. decoded bytes > 524288 (524289 bytes encodes to 699052 base64 chars <= 700000)
    const oversizedPng = Buffer.concat([PNG_BYTES, Buffer.alloc(524289 - PNG_BYTES.length)])
    const decodedLargeRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: oversizedPng.toString('base64') },
      }),
      decodedLargeRes,
    )
    expect(decodedLargeRes.statusCode).toBe(413)
    expect(decodedLargeRes.body).toEqual({ ok: false, error: 'payload_too_large' })
  })

  it('rejects non-JSON content-type with 415 and malformed base64 with 400 invalid_image', async () => {
    const token = makeAccessToken()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ id: USER_ID, email: 'yun@yundev.space' }), { status: 200 })),
    )

    const wrongCtRes = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'image/png',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: PNG_BYTES,
      }),
      wrongCtRes,
    )
    expect(wrongCtRes.statusCode).toBe(415)
    expect(wrongCtRes.body).toEqual({ ok: false, error: 'unsupported_media_type' })

    const badB64Res = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: '!!!not-valid-base64!!!' },
      }),
      badB64Res,
    )
    expect(badB64Res.statusCode).toBe(400)
    expect(badB64Res.body).toEqual({ ok: false, error: 'invalid_image' })
  })

  it('returns 503 avatar_storage_unconfigured when avatars bucket is missing', async () => {
    const token = makeAccessToken()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/auth/v1/user')) {
          return new Response(JSON.stringify({ id: USER_ID, email: 'yun@yundev.space' }), { status: 200 })
        }
        if (url.includes('/storage/v1/object/avatars/')) {
          return new Response(JSON.stringify({ error: 'Bucket not found' }), { status: 404 })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      }),
    )

    const res = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'POST',
        headers: {
          origin: VALID_ORIGIN,
          'content-type': 'application/json',
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
        body: { image_base64: PNG_BYTES.toString('base64') },
      }),
      res,
    )
    expect(res.statusCode).toBe(503)
    expect(res.body).toEqual({ ok: false, error: 'avatar_storage_unconfigured' })
  })

  it('DELETE removes custom avatar objects best-effort, clears custom_avatar_url, and falls back to Google avatar', async () => {
    const token = makeAccessToken()
    const deletedUrls: string[] = []
    let putBody: Record<string, unknown> | null = null

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === `${TEST_SUPABASE_URL}/auth/v1/user` && init?.method === 'GET') {
        return new Response(JSON.stringify({ id: USER_ID, email: 'yun@yundev.space' }), { status: 200 })
      }
      if (url.startsWith(`${TEST_SUPABASE_URL}/storage/v1/object/avatars/`) && init?.method === 'DELETE') {
        deletedUrls.push(url)
        if (url.endsWith('.jpg')) {
          throw new TypeError('network blip')
        }
        return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 })
      }
      if (url === `${TEST_SUPABASE_URL}/auth/v1/user` && init?.method === 'PUT') {
        putBody = JSON.parse(String(init.body))
        return new Response(
          JSON.stringify({
            id: USER_ID,
            email: 'yun@yundev.space',
            user_metadata: {
              full_name: 'Yun',
              custom_avatar_url: null,
              picture: 'https://lh3.googleusercontent.com/google-pic',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch: ${url} (${init?.method})`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = createMockRes()
    await avatarHandler(
      createMockReq({
        method: 'DELETE',
        headers: {
          origin: VALID_ORIGIN,
          cookie: `sb_access=${token}; csrf=${VALID_CSRF}`,
          'x-csrf-token': VALID_CSRF,
        },
      }),
      res,
    )

    expect(deletedUrls.sort()).toEqual([
      `${TEST_SUPABASE_URL}/storage/v1/object/avatars/${USER_ID}/avatar.jpg`,
      `${TEST_SUPABASE_URL}/storage/v1/object/avatars/${USER_ID}/avatar.png`,
      `${TEST_SUPABASE_URL}/storage/v1/object/avatars/${USER_ID}/avatar.webp`,
    ])
    expect(putBody).toEqual({ data: { custom_avatar_url: null } })
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      ok: true,
      user: {
        id: USER_ID,
        email: 'yun@yundev.space',
        display_name: 'Yun',
        avatar_url: 'https://lh3.googleusercontent.com/google-pic',
      },
    })
  })
})
