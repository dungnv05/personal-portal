import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getClientIp, resetMemoryRateLimitStore } from '../../api/auth/_ratelimit.js'
import { handleFetch } from '../../worker/index.js'

const MOCK_ENV = {
  CF_WORKERS: '1',
  NODE_ENV: 'production',
  ASSETS: {
    fetch: async (req: Request) =>
      new Response(`asset:${new URL(req.url).pathname}`, { status: 200 }),
  },
}

describe('personal-portal Cloudflare Worker', () => {
  let savedCfWorkers: string | undefined
  let savedAppEnv: string | undefined
  let savedNodeEnv: string | undefined

  beforeEach(() => {
    resetMemoryRateLimitStore()
    savedCfWorkers = process.env.CF_WORKERS
    savedAppEnv = process.env.APP_ENV
    savedNodeEnv = process.env.NODE_ENV
  })

  afterEach(() => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    restore('CF_WORKERS', savedCfWorkers)
    restore('APP_ENV', savedAppEnv)
    restore('NODE_ENV', savedNodeEnv)
  })

  it('GET /api/config returns CORS + security headers', async () => {
    const req = new Request('https://www.yundev.space/api/config', {
      headers: { Origin: 'https://www.yundev.space' },
    })
    const res = await handleFetch(req, {
      ...MOCK_ENV,
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_ANON_KEY: 'anon-key',
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://www.yundev.space')
    expect(res.headers.get('cache-control')).toBe('no-store, max-age=0')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await res.json()).toEqual({
      supabaseUrl: 'https://example.supabase.co',
      supabaseAnonKey: 'anon-key',
    })
  })

  it('GET /api/auth/me returns 200 ok:false user:null for anonymous visitors', async () => {
    const req = new Request('https://www.yundev.space/api/auth/me', {
      headers: { Origin: 'https://www.yundev.space' },
    })
    const res = await handleFetch(req, MOCK_ENV)

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(await res.json()).toEqual({ ok: false, user: null })
  })

  it('POST /api/auth/logout preserves all three Set-Cookie headers', async () => {
    const req = new Request('https://www.yundev.space/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'https://www.yundev.space',
        Cookie: 'csrf=test-csrf-token',
        'x-csrf-token': 'test-csrf-token',
      },
    })
    const res = await handleFetch(req, MOCK_ENV)

    expect(res.status).toBe(200)
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    const setCookies = res.headers.getSetCookie()
    expect(setCookies).toHaveLength(3)
    expect(setCookies.some((c) => c.startsWith('sb_access='))).toBe(true)
    expect(setCookies.some((c) => c.startsWith('sb_refresh='))).toBe(true)
    expect(setCookies.some((c) => c.startsWith('csrf='))).toBe(true)
  })

  it('GET /api/baby/profiles fails closed with 503 when shared ratelimit is unset in CF prod', async () => {
    const req = new Request('https://www.yundev.space/api/baby/profiles', {
      headers: { Origin: 'https://baby-journey.yundev.space' },
    })
    const res = await handleFetch(req, MOCK_ENV)

    expect(res.status).toBe(503)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://baby-journey.yundev.space')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(await res.json()).toEqual({ ok: false, error: 'ratelimit_unavailable' })
  })

  it('getClientIp prioritizes cf-connecting-ip over x-real-ip and x-forwarded-for', () => {
    const ip = getClientIp({
      headers: {
        'cf-connecting-ip': '203.0.113.9',
        'x-real-ip': '198.51.100.2',
        'x-forwarded-for': '192.0.2.5',
      },
    })
    expect(ip).toBe('203.0.113.9')
  })

  it('OPTIONS /api/auth/me returns 204 empty body cleanly', async () => {
    const req = new Request('https://www.yundev.space/api/auth/me', {
      method: 'OPTIONS',
      headers: { Origin: 'https://baby-journey.yundev.space' },
    })
    const res = await handleFetch(req, MOCK_ENV)

    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://baby-journey.yundev.space')
    expect(res.headers.get('access-control-allow-credentials')).toBe('true')
    expect(await res.text()).toBe('')
  })

  it('unknown /api/* routes return 404 JSON and non-API routes delegate to ASSETS', async () => {
    const apiRes = await handleFetch(new Request('https://www.yundev.space/api/nope'), MOCK_ENV)
    expect(apiRes.status).toBe(404)
    expect(await apiRes.json()).toEqual({ ok: false, error: 'not_found' })

    const assetRes = await handleFetch(new Request('https://www.yundev.space/profile'), MOCK_ENV)
    expect(assetRes.status).toBe(200)
    expect(await assetRes.text()).toBe('asset:/profile')
  })
})
