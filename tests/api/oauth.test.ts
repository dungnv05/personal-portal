import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

  beforeEach(() => {
    process.env.SUPABASE_URL = TEST_SUPABASE_URL
    process.env.SUPABASE_ANON_KEY = TEST_SUPABASE_ANON_KEY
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
      const accessToken = createFakeJwt({ sub: 'google-user-1', exp: nowSeconds + 2400 })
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
  })
})
