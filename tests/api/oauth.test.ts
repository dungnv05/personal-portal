import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildUserPayload } from '../../api/auth/_helpers.js'
import { resetMemoryRateLimitStore } from '../../api/auth/_ratelimit.js'
import googleOAuthHandler from '../../api/auth/oauth/google.js'
import oauthCallbackHandler from '../../api/auth/oauth/callback.js'

type MockRequest = {
  method: string
  url?: string
  query?: Record<string, string | string[] | undefined>
  headers: Record<string, string | undefined>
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

function createMockReq(overrides: Partial<MockRequest> = {}): MockRequest {
  return {
    method: 'GET',
    headers: { host: 'yundev.space' },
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

function createFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url')
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${header}.${body}.test-signature`
}

function encodePkceCookie(verifier: string, next = '/'): string {
  return Buffer.from(JSON.stringify({ v: verifier, n: next }), 'utf8').toString('base64url')
}

describe('Google OAuth PKCE endpoints (/api/auth/oauth/*)', () => {
  const originalSupabaseUrl = process.env.SUPABASE_URL
  const originalSupabaseAnonKey = process.env.SUPABASE_ANON_KEY
  const originalGoogleClientId = process.env.GOOGLE_CLIENT_ID
  const originalGoogleClientSecret = process.env.GOOGLE_CLIENT_SECRET
  const originalVercelEnv = process.env.VERCEL_ENV
  const originalVercel = process.env.VERCEL

  beforeEach(() => {
    resetMemoryRateLimitStore()
    process.env.SUPABASE_URL = TEST_SUPABASE_URL
    process.env.SUPABASE_ANON_KEY = TEST_SUPABASE_ANON_KEY
    delete process.env.GOOGLE_CLIENT_ID
    delete process.env.GOOGLE_CLIENT_SECRET
    delete process.env.VERCEL_ENV
    delete process.env.VERCEL
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()

    if (originalSupabaseUrl === undefined) {
      delete process.env.SUPABASE_URL
    } else {
      process.env.SUPABASE_URL = originalSupabaseUrl
    }

    if (originalSupabaseAnonKey === undefined) {
      delete process.env.SUPABASE_ANON_KEY
    } else {
      process.env.SUPABASE_ANON_KEY = originalSupabaseAnonKey
    }

    if (originalGoogleClientId === undefined) {
      delete process.env.GOOGLE_CLIENT_ID
    } else {
      process.env.GOOGLE_CLIENT_ID = originalGoogleClientId
    }

    if (originalGoogleClientSecret === undefined) {
      delete process.env.GOOGLE_CLIENT_SECRET
    } else {
      process.env.GOOGLE_CLIENT_SECRET = originalGoogleClientSecret
    }

    if (originalVercelEnv === undefined) {
      delete process.env.VERCEL_ENV
    } else {
      process.env.VERCEL_ENV = originalVercelEnv
    }

    if (originalVercel === undefined) {
      delete process.env.VERCEL
    } else {
      process.env.VERCEL = originalVercel
    }
  })

  describe('GET /api/auth/oauth/google', () => {
    it('redirects to Supabase Google authorize with S256 PKCE challenge and stores verifier in HttpOnly cookie', async () => {
      const req = createMockReq({
        url: '/api/auth/oauth/google?next=https%3A%2F%2Ftinh-luong.yundev.space%2Fdashboard',
        headers: { host: 'yundev.space' },
      })
      const res = createMockRes()

      await googleOAuthHandler(req, res)

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('cache-control')).toBe('no-store, max-age=0')

      const location = String(res.getHeader('location') ?? '')
      const parsedLocation = new URL(location)
      expect(`${parsedLocation.origin}${parsedLocation.pathname}`).toBe(
        `${TEST_SUPABASE_URL}/auth/v1/authorize`,
      )
      expect(parsedLocation.searchParams.get('provider')).toBe('google')
      expect(parsedLocation.searchParams.get('redirect_to')).toBe(
        'https://yundev.space/api/auth/oauth/callback',
      )
      expect(parsedLocation.searchParams.get('code_challenge_method')).toBe('S256')

      const setCookie = String(res.getHeader('set-cookie') ?? '')
      expect(setCookie).toContain('sb_oauth_pkce=')
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('Secure')
      expect(setCookie).toContain('SameSite=Lax')
      expect(setCookie).toContain('Path=/api/auth/oauth')
      expect(setCookie).toContain('Max-Age=600')
      expect(setCookie).not.toContain('Domain=')

      const cookieValue = setCookie.split(';')[0].replace('sb_oauth_pkce=', '')
      const decoded = JSON.parse(Buffer.from(cookieValue, 'base64url').toString('utf8')) as {
        v: string
        n: string
      }
      expect(decoded.n).toBe('https://tinh-luong.yundev.space/dashboard')
      const expectedChallenge = crypto.createHash('sha256').update(decoded.v).digest('base64url')
      expect(parsedLocation.searchParams.get('code_challenge')).toBe(expectedChallenge)
    })

    it('rejects untrusted next targets (open redirect) and falls back to /', async () => {
      const req = createMockReq({
        url: '/api/auth/oauth/google?next=https%3A%2F%2Fevil.example.com%2Fphish',
        headers: { host: 'yundev.space' },
      })
      const res = createMockRes()

      await googleOAuthHandler(req, res)

      expect(res.statusCode).toBe(302)
      const setCookie = String(res.getHeader('set-cookie') ?? '')
      const cookieValue = setCookie.split(';')[0].replace('sb_oauth_pkce=', '')
      const decoded = JSON.parse(Buffer.from(cookieValue, 'base64url').toString('utf8')) as {
        n: string
      }
      expect(decoded.n).toBe('/')
    })

    it('falls back to https://yundev.space when Host header is untrusted', async () => {
      const req = createMockReq({
        url: '/api/auth/oauth/google',
        headers: { host: 'attacker.example.com' },
      })
      const res = createMockRes()

      await googleOAuthHandler(req, res)

      expect(res.statusCode).toBe(302)
      const parsedLocation = new URL(String(res.getHeader('location') ?? ''))
      expect(parsedLocation.searchParams.get('redirect_to')).toBe(
        'https://yundev.space/api/auth/oauth/callback',
      )
    })

    it('rejects unlisted wildcard subdomain old.yundev.space in both next and Host header', async () => {
      const req = createMockReq({
        url: '/api/auth/oauth/google?next=https%3A%2F%2Fold.yundev.space%2Fdashboard',
        headers: { host: 'old.yundev.space' },
      })
      const res = createMockRes()

      await googleOAuthHandler(req, res)

      expect(res.statusCode).toBe(302)
      const parsedLocation = new URL(String(res.getHeader('location') ?? ''))
      expect(parsedLocation.searchParams.get('redirect_to')).toBe(
        'https://yundev.space/api/auth/oauth/callback',
      )

      const setCookie = String(res.getHeader('set-cookie') ?? '')
      const cookieValue = setCookie.split(';')[0].replace('sb_oauth_pkce=', '')
      const decoded = JSON.parse(Buffer.from(cookieValue, 'base64url').toString('utf8')) as {
        n: string
      }
      expect(decoded.n).toBe('/')
    })

    it('rejects localhost Host header in production and falls back to https://yundev.space', async () => {
      process.env.VERCEL_ENV = 'production'
      process.env.VERCEL = '1'

      const req = createMockReq({
        url: '/api/auth/oauth/google',
        headers: { host: 'localhost:5173' },
      })
      const res = createMockRes()

      await googleOAuthHandler(req, res)

      expect(res.statusCode).toBe(302)
      const parsedLocation = new URL(String(res.getHeader('location') ?? ''))
      expect(parsedLocation.searchParams.get('redirect_to')).toBe(
        'https://yundev.space/api/auth/oauth/callback',
      )
      expect(String(res.getHeader('set-cookie') ?? '')).toContain('Secure')
    })

    it('returns 405 for non-GET methods', async () => {
      const req = createMockReq({ method: 'POST' })
      const res = createMockRes()

      await googleOAuthHandler(req, res)

      expect(res.statusCode).toBe(405)
      expect(res.getHeader('allow')).toBe('GET')
    })

    it('redirects with oauth_misconfigured when Supabase env vars are missing', async () => {
      delete process.env.SUPABASE_URL
      const req = createMockReq({ url: '/api/auth/oauth/google' })
      const res = createMockRes()

      await googleOAuthHandler(req, res)

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('location')).toBe('/?auth_error=oauth_misconfigured')
    })
  })

  describe('GET /api/auth/oauth/callback', () => {
    it('exchanges PKCE code server-side, sets shared *.yundev.space cookies, clears pkce cookie, and redirects to safe next', async () => {
      vi.useFakeTimers()
      const fixedNowMs = Date.UTC(2026, 11, 1, 12, 0, 0)
      vi.setSystemTime(fixedNowMs)

      const nowSeconds = Math.floor(fixedNowMs / 1000)
      const accessToken = createFakeJwt({
        sub: 'google-user-1',
        exp: nowSeconds + 2400,
        amr: [{ method: 'oauth', timestamp: nowSeconds }],
      })
      const refreshToken = 'google-refresh-token-xyz'
      const verifier = 'a'.repeat(43)
      const pkceCookie = encodePkceCookie(verifier, 'https://tinh-luong.yundev.space/salary')

      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            access_token: accessToken,
            refresh_token: refreshToken,
            user: { id: 'google-user-1', email: 'yun@gmail.com' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      vi.stubGlobal('fetch', fetchMock)

      const req = createMockReq({
        url: '/api/auth/oauth/callback?code=auth-code-123',
        headers: {
          host: 'yundev.space',
          cookie: `sb_oauth_pkce=${pkceCookie}`,
        },
      })
      const res = createMockRes()

      await oauthCallbackHandler(req, res)

      expect(fetchMock).toHaveBeenCalledWith(`${TEST_SUPABASE_URL}/auth/v1/token?grant_type=pkce`, {
        method: 'POST',
        headers: {
          apikey: TEST_SUPABASE_ANON_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          auth_code: 'auth-code-123',
          code_verifier: verifier,
        }),
      })

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('location')).toBe('https://tinh-luong.yundev.space/salary')

      const setCookies = res.getHeader('set-cookie')
      expect(Array.isArray(setCookies)).toBe(true)
      const cookiesList = setCookies as string[]
      expect(cookiesList).toHaveLength(4)
      expect(cookiesList[0]).toBe(
        `sb_access=${accessToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.yundev.space; Max-Age=2400`,
      )
      expect(cookiesList[1]).toBe(
        `sb_refresh=${refreshToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.yundev.space; Max-Age=2592000`,
      )
      expect(cookiesList[2]).toMatch(
        /^csrf=[0-9a-f]{64}; Secure; SameSite=Lax; Path=\/; Domain=\.yundev\.space; Max-Age=2592000$/,
      )
      expect(cookiesList[3]).toBe(
        'sb_oauth_pkce=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/oauth; Max-Age=0',
      )
    })

    it('maps access_denied to oauth_cancelled and clears pkce cookie', async () => {
      const verifier = 'b'.repeat(43)
      const pkceCookie = encodePkceCookie(verifier, 'https://brse.yundev.space/')
      const req = createMockReq({
        url: '/api/auth/oauth/callback?error=access_denied&error_description=User+denied',
        headers: {
          host: 'yundev.space',
          cookie: `sb_oauth_pkce=${pkceCookie}`,
        },
      })
      const res = createMockRes()

      await oauthCallbackHandler(req, res)

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('location')).toBe(
        '/?auth_error=oauth_cancelled&next=https%3A%2F%2Fbrse.yundev.space%2F',
      )
      expect(String(res.getHeader('set-cookie'))).toContain('sb_oauth_pkce=;')
      expect(String(res.getHeader('set-cookie'))).toContain('Max-Age=0')
    })

    it('redirects with oauth_invalid_state when pkce cookie is missing', async () => {
      const req = createMockReq({
        url: '/api/auth/oauth/callback?code=auth-code-123',
        headers: { host: 'yundev.space' },
      })
      const res = createMockRes()

      await oauthCallbackHandler(req, res)

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('location')).toBe('/?auth_error=oauth_invalid_state')
      expect(String(res.getHeader('set-cookie'))).toContain('Max-Age=0')
    })

    it('redirects with oauth_exchange_failed when Supabase token exchange fails', async () => {
      const verifier = 'c'.repeat(43)
      const pkceCookie = encodePkceCookie(verifier, '/')
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })),
      )

      const req = createMockReq({
        url: '/api/auth/oauth/callback?code=bad-code',
        headers: {
          host: 'yundev.space',
          cookie: `sb_oauth_pkce=${pkceCookie}`,
        },
      })
      const res = createMockRes()

      await oauthCallbackHandler(req, res)

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('location')).toBe('/?auth_error=oauth_exchange_failed')
      expect(String(res.getHeader('set-cookie'))).toContain('Max-Age=0')
    })

    it('redirects with oauth_exchange_failed when exchanged JWT fails absolute session cap', async () => {
      const verifier = 'e'.repeat(43)
      const pkceCookie = encodePkceCookie(verifier, 'https://brse.yundev.space/')
      const expiredJwt = createFakeJwt({
        sub: 'google-user-old',
        exp: Math.floor(Date.now() / 1000) + 3600,
        amr: [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) - 15 * 24 * 60 * 60 }],
      })
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({ access_token: expiredJwt, refresh_token: 'refresh-old' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      )

      const req = createMockReq({
        url: '/api/auth/oauth/callback?code=old-code',
        headers: {
          host: 'yundev.space',
          cookie: `sb_oauth_pkce=${pkceCookie}`,
        },
      })
      const res = createMockRes()

      await oauthCallbackHandler(req, res)

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('location')).toBe(
        '/?auth_error=oauth_exchange_failed&next=https%3A%2F%2Fbrse.yundev.space%2F',
      )
      expect(String(res.getHeader('set-cookie'))).toContain('sb_oauth_pkce=;')
      expect(String(res.getHeader('set-cookie'))).toContain('Max-Age=0')
    })
  })

  describe('Direct Google OAuth mode (GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET)', () => {
    beforeEach(() => {
      process.env.GOOGLE_CLIENT_ID = 'google-client-id.apps.googleusercontent.com'
      process.env.GOOGLE_CLIENT_SECRET = 'google-client-secret'
    })

    it('redirects directly to Google OAuth 2.0 with state, SHA-256 nonce, and S256 PKCE challenge', async () => {
      const req = createMockReq({
        url: '/api/auth/oauth/google?next=https%3A%2F%2Fbrse.yundev.space%2F',
        headers: { host: 'www.yundev.space' },
      })
      const res = createMockRes()

      await googleOAuthHandler(req, res)

      expect(res.statusCode).toBe(302)
      const parsedLocation = new URL(String(res.getHeader('location') ?? ''))
      expect(`${parsedLocation.origin}${parsedLocation.pathname}`).toBe(
        'https://accounts.google.com/o/oauth2/v2/auth',
      )
      expect(parsedLocation.searchParams.get('client_id')).toBe(
        'google-client-id.apps.googleusercontent.com',
      )
      expect(parsedLocation.searchParams.get('redirect_uri')).toBe(
        'https://www.yundev.space/api/auth/oauth/callback',
      )
      expect(parsedLocation.searchParams.get('response_type')).toBe('code')
      expect(parsedLocation.searchParams.get('scope')).toBe('openid email profile')
      expect(parsedLocation.searchParams.get('code_challenge_method')).toBe('S256')
      expect(parsedLocation.searchParams.get('prompt')).toBe('select_account')

      const setCookie = String(res.getHeader('set-cookie') ?? '')
      const cookieValue = setCookie.split(';')[0].replace('sb_oauth_pkce=', '')
      const decoded = JSON.parse(Buffer.from(cookieValue, 'base64url').toString('utf8')) as {
        m: string
        v: string
        s: string
        o: string
        n: string
      }

      expect(decoded.m).toBe('direct')
      expect(decoded.n).toBe('https://brse.yundev.space/')
      expect(parsedLocation.searchParams.get('state')).toBe(decoded.s)
      expect(parsedLocation.searchParams.get('nonce')).toBe(
        crypto.createHash('sha256').update(decoded.o).digest('hex'),
      )
      expect(parsedLocation.searchParams.get('code_challenge')).toBe(
        crypto.createHash('sha256').update(decoded.v).digest('base64url'),
      )
    })

    it('rejects callback when state mismatches in direct mode', async () => {
      const directCookie = Buffer.from(
        JSON.stringify({
          m: 'direct',
          v: 'v'.repeat(43),
          s: 'expected-state-1234567890',
          o: 'raw-nonce-1234567890',
          n: '/',
        }),
        'utf8',
      ).toString('base64url')

      const req = createMockReq({
        url: '/api/auth/oauth/callback?code=google-code&state=wrong-state-9999999999',
        headers: {
          host: 'www.yundev.space',
          cookie: `sb_oauth_pkce=${directCookie}`,
        },
      })
      const res = createMockRes()

      await oauthCallbackHandler(req, res)

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('location')).toBe('/?auth_error=oauth_invalid_state')
      expect(String(res.getHeader('set-cookie'))).toContain('Max-Age=0')
    })

    it('exchanges Google code for id_token, signs in via Supabase grant_type=id_token, and sets shared cookies', async () => {
      vi.useFakeTimers()
      const fixedNowMs = Date.UTC(2026, 11, 1, 12, 0, 0)
      vi.setSystemTime(fixedNowMs)

      const nowSeconds = Math.floor(fixedNowMs / 1000)
      const accessToken = createFakeJwt({
        sub: 'google-direct-1',
        exp: nowSeconds + 3000,
        amr: [{ method: 'oauth', timestamp: nowSeconds }],
      })
      const refreshToken = 'google-direct-refresh-token'
      const verifier = 'd'.repeat(43)
      const state = 'valid-state-1234567890'
      const rawNonce = 'valid-nonce-1234567890'

      const directCookie = Buffer.from(
        JSON.stringify({
          m: 'direct',
          v: verifier,
          s: state,
          o: rawNonce,
          n: 'https://tinh-luong.yundev.space/',
        }),
        'utf8',
      ).toString('base64url')

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === 'https://oauth2.googleapis.com/token') {
          return new Response(JSON.stringify({ id_token: 'google-oidc-id-token' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (url === `${TEST_SUPABASE_URL}/auth/v1/token?grant_type=id_token`) {
          return new Response(
            JSON.stringify({ access_token: accessToken, refresh_token: refreshToken }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response('unexpected', { status: 500 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const req = createMockReq({
        url: `/api/auth/oauth/callback?code=google-auth-code&state=${state}`,
        headers: {
          host: 'www.yundev.space',
          cookie: `sb_oauth_pkce=${directCookie}`,
        },
      })
      const res = createMockRes()

      await oauthCallbackHandler(req, res)

      expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: 'google-auth-code',
          client_id: 'google-client-id.apps.googleusercontent.com',
          client_secret: 'google-client-secret',
          redirect_uri: 'https://www.yundev.space/api/auth/oauth/callback',
          grant_type: 'authorization_code',
          code_verifier: verifier,
        }).toString(),
      })

      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        `${TEST_SUPABASE_URL}/auth/v1/token?grant_type=id_token`,
        {
          method: 'POST',
          headers: {
            apikey: TEST_SUPABASE_ANON_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            provider: 'google',
            id_token: 'google-oidc-id-token',
            nonce: rawNonce,
          }),
        },
      )

      expect(res.statusCode).toBe(302)
      expect(res.getHeader('location')).toBe('https://tinh-luong.yundev.space/')
      const cookiesList = res.getHeader('set-cookie') as string[]
      expect(cookiesList[0]).toBe(
        `sb_access=${accessToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.yundev.space; Max-Age=3000`,
      )
      expect(cookiesList[1]).toBe(
        `sb_refresh=${refreshToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.yundev.space; Max-Age=2592000`,
      )
      expect(cookiesList[3]).toContain('sb_oauth_pkce=;')
      expect(cookiesList[3]).toContain('Max-Age=0')
    })
  })

  describe('buildUserPayload custom display name precedence', () => {
    it('prefers custom_display_name over Google-synced full_name', () => {
      const user = buildUserPayload({
        id: 'user-1',
        email: 'yun@gmail.com',
        user_metadata: {
          full_name: 'Google Account Name',
          custom_display_name: 'Yun Custom',
        },
      })
      expect(user.display_name).toBe('Yun Custom')
    })

    it('falls back to full_name when custom_display_name is not set', () => {
      const user = buildUserPayload({
        id: 'user-1',
        email: 'yun@gmail.com',
        user_metadata: {
          full_name: 'Google Account Name',
        },
      })
      expect(user.display_name).toBe('Google Account Name')
    })

    it('prefers custom_avatar_url over Google avatar_url and picture, with fallback chain', () => {
      const customUser = buildUserPayload({
        id: 'user-1',
        email: 'yun@gmail.com',
        user_metadata: {
          custom_avatar_url: 'https://example.supabase.co/storage/v1/object/public/avatars/user-1/avatar.png?v=1',
          avatar_url: 'https://lh3.googleusercontent.com/avatar',
          picture: 'https://lh3.googleusercontent.com/picture',
        },
      })
      expect(customUser.avatar_url).toBe(
        'https://example.supabase.co/storage/v1/object/public/avatars/user-1/avatar.png?v=1',
      )
      expect(Object.keys(customUser).sort()).toEqual(['avatar_url', 'display_name', 'email', 'id'])

      const fallbackAvatarUrl = buildUserPayload({
        id: 'user-2',
        email: 'yun@gmail.com',
        user_metadata: {
          custom_avatar_url: null,
          avatar_url: 'https://lh3.googleusercontent.com/avatar',
          picture: 'https://lh3.googleusercontent.com/picture',
        },
      })
      expect(fallbackAvatarUrl.avatar_url).toBe('https://lh3.googleusercontent.com/avatar')

      const fallbackPicture = buildUserPayload({
        id: 'user-3',
        email: 'yun@gmail.com',
        user_metadata: {
          picture: 'https://lh3.googleusercontent.com/picture',
        },
      })
      expect(fallbackPicture.avatar_url).toBe('https://lh3.googleusercontent.com/picture')
    })
  })
})
