import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionUser } from '../src/utils/sharedAuth'

const {
  mockGetSessionUser,
  mockSignInWithEmail,
  mockSignUpWithEmail,
  mockUpdateDisplayName,
  mockUploadAvatar,
  mockRemoveCustomAvatar,
  mockIsCustomAvatarUrl,
  mockLogout,
  mockReplaceLocation,
  mockAssignLocation,
} = vi.hoisted(() => ({
  mockGetSessionUser: vi.fn<() => Promise<SessionUser | null>>(),
  mockSignInWithEmail: vi.fn(),
  mockSignUpWithEmail: vi.fn(),
  mockUpdateDisplayName: vi.fn(),
  mockUploadAvatar: vi.fn(),
  mockRemoveCustomAvatar: vi.fn(),
  mockIsCustomAvatarUrl: vi.fn((url?: string | null) =>
    Boolean(url && url.includes('/storage/v1/object/public/avatars/')),
  ),
  mockLogout: vi.fn(),
  mockReplaceLocation: vi.fn<(url: string) => void>(),
  mockAssignLocation: vi.fn<(url: string) => void>(),
}))

vi.mock('../src/utils/sharedAuth', () => ({
  getOAuthErrorMessage: () => null,
  getSessionUser: mockGetSessionUser,
  isCustomAvatarUrl: mockIsCustomAvatarUrl,
  logout: mockLogout,
  removeCustomAvatar: mockRemoveCustomAvatar,
  signInWithEmail: mockSignInWithEmail,
  signInWithGoogle: vi.fn(),
  signUpWithEmail: mockSignUpWithEmail,
  updateDisplayName: mockUpdateDisplayName,
  uploadAvatar: mockUploadAvatar,
}))

vi.mock('../src/utils/navigation', () => ({
  replaceLocation: mockReplaceLocation,
  assignLocation: mockAssignLocation,
}))

import App from '../src/App'

const SAMPLE_USER: SessionUser = {
  id: 'user-1',
  email: 'yun@yundev.space',
  display_name: 'Yun',
  avatar_url: null,
}

describe('App /profile routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState({}, '', '/')
    mockGetSessionUser.mockResolvedValue(SAMPLE_USER)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    window.history.replaceState({}, '', '/')
  })

  it('renders Home Hero and Apps Grid on / and does not render ProfilePage', async () => {
    window.history.replaceState({}, '', '/')

    const { container } = render(<App />)

    await waitFor(() => {
      expect(mockGetSessionUser).toHaveBeenCalledTimes(1)
    })

    expect(container.querySelector('.hero-section')).toBeInTheDocument()
    expect(container.querySelector('.apps-grid')).toBeInTheDocument()
    expect(screen.getByText(/Kho Ứng Dụng Subdomain/i)).toBeInTheDocument()

    expect(container.querySelector('.profile-page')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Hồ sơ' })).toBeNull()
    expect(screen.queryByRole('link', { name: '← Về trang chủ' })).toBeNull()
  })

  it('renders ProfilePage only on /profile and does not render Home Hero or Apps Grid', async () => {
    window.history.replaceState({}, '', '/profile')

    const { container } = render(<App />)

    expect(await screen.findByLabelText('Tên hiển thị')).toBeInTheDocument()
    expect(container.querySelector('.profile-page')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Hồ sơ' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '← Về trang chủ' })).toBeInTheDocument()

    expect(container.querySelector('.hero-section')).toBeNull()
    expect(container.querySelector('.apps-grid')).toBeNull()
    expect(screen.queryByText(/Kho Ứng Dụng Subdomain/i)).toBeNull()
  })

  it('rewrites legacy /?view=profile to /profile via history.replaceState and renders ProfilePage only', async () => {
    window.history.replaceState({}, '', '/?view=profile')
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState')

    const { container } = render(<App />)

    expect(await screen.findByLabelText('Tên hiển thị')).toBeInTheDocument()
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '/profile')
    expect(window.location.pathname).toBe('/profile')
    expect(window.location.search).toBe('')

    expect(container.querySelector('.profile-page')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Hồ sơ' })).toBeInTheDocument()
    expect(container.querySelector('.hero-section')).toBeNull()
    expect(container.querySelector('.apps-grid')).toBeNull()
  })

  it('navigates back to / and renders Home content when clicking the back link', async () => {
    window.history.replaceState({}, '', '/profile')

    const { container } = render(<App />)

    expect(await screen.findByLabelText('Tên hiển thị')).toBeInTheDocument()
    const backLink = screen.getByRole('link', { name: '← Về trang chủ' })
    fireEvent.click(backLink)

    expect(window.location.pathname).toBe('/')
    expect(container.querySelector('.hero-section')).toBeInTheDocument()
    expect(container.querySelector('.apps-grid')).toBeInTheDocument()
    expect(screen.getByText(/Kho Ứng Dụng Subdomain/i)).toBeInTheDocument()
    expect(container.querySelector('.profile-page')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Hồ sơ' })).toBeNull()
  })
})
