import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { getGoogleSignInUrl, getOAuthErrorMessage } from '../src/utils/sharedAuth'

type JsdomHandle = {
  reconfigure: (settings: { url: string }) => void
}

function setTestUrl(url: string): void {
  const dom = (globalThis as { jsdom?: JsdomHandle }).jsdom
  if (!dom) {
    throw new Error('Expected Vitest jsdom instance on globalThis.jsdom')
  }
  dom.reconfigure({ url })
}

describe('Google OAuth helpers', () => {
  it('builds /api/auth/oauth/google without next when search has no valid next', () => {
    expect(getGoogleSignInUrl('')).toBe('/api/auth/oauth/google')
    expect(getGoogleSignInUrl('?next=https://evil.com/steal')).toBe('/api/auth/oauth/google')
  })

  it('forwards validated *.yundev.space next target in Google sign-in URL', () => {
    expect(getGoogleSignInUrl('?next=https%3A%2F%2Ftinh-luong.yundev.space%2F')).toBe(
      '/api/auth/oauth/google?next=https%3A%2F%2Ftinh-luong.yundev.space%2F',
    )
  })

  it('maps known auth_error codes to Vietnamese messages and ignores unknown raw text', () => {
    expect(getOAuthErrorMessage('')).toBeNull()
    expect(getOAuthErrorMessage('?auth_error=oauth_cancelled')).toBe(
      'Bạn đã hủy đăng nhập bằng Google.',
    )
    expect(getOAuthErrorMessage('?auth_error=oauth_invalid_state')).toContain('hết hạn')
    expect(getOAuthErrorMessage('?auth_error=oauth_exchange_failed')).toContain('Không thể xác thực')
    expect(getOAuthErrorMessage('?auth_error=oauth_misconfigured')).toContain('chưa được cấu hình')
    expect(getOAuthErrorMessage('?auth_error=<script>alert(1)</script>')).toBe(
      'Đăng nhập bằng Google thất bại. Vui lòng thử lại.',
    )
  })
})

describe('Google OAuth UI in App', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 401 })),
    )
  })

  afterEach(() => {
    cleanup()
    setTestUrl('https://yundev.space/')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders the Google login button inside the Auth Modal', async () => {
    setTestUrl('https://yundev.space/?auth=signin')
    const { default: App } = await import('../src/App')
    render(<App />)

    const googleButton = screen.getByRole('button', { name: /Tiếp tục với Google/i })
    expect(googleButton).toBeInTheDocument()
    expect(googleButton).not.toBeDisabled()
  })

  it('auto-opens the Auth Modal with an error message when ?auth_error=oauth_cancelled is present and cleans the URL', async () => {
    setTestUrl('https://yundev.space/?auth_error=oauth_cancelled&next=https%3A%2F%2Fbrse.yundev.space%2F')
    const { default: App } = await import('../src/App')
    render(<App />)

    expect(screen.getByText('Bạn đã hủy đăng nhập bằng Google.')).toBeInTheDocument()
    expect(window.location.search).toBe('?next=https%3A%2F%2Fbrse.yundev.space%2F')
  })
})
