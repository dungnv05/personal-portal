import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  WalletCards,
  Terminal,
  AppWindow,
  Cpu,
  Kanban,
  ShieldAlert,
  ExternalLink,
  X,
  Lock,
  UserPlus,
  Gamepad2,
  Activity,
  Baby,
  FolderGit2,
  Castle,
  Spade,
} from 'lucide-react'
import {
  confirmPasswordReset,
  getOAuthErrorMessage,
  getSessionUser,
  requestPasswordReset,
  signInWithEmail,
  signInWithGoogle,
  signUpWithEmail,
  type SessionUser,
} from './utils/sharedAuth'
import type { YunHeader, YunHeaderAuthChangeDetail } from './yun-header'
import { getNextTargetLabel, hasNextParam } from './utils/nextParam'
import { resolveNextUrl } from './utils/nextUrl'
import { assignLocation, replaceLocation } from './utils/navigation'
import {
  clearNextRedirectGuard,
  decideNextAction,
  getInitialAuthModalOpen,
  readSessionStorageSafe,
  recordNextRedirect,
} from './utils/nextAutoRedirect'
import { Turnstile } from './components/Turnstile'
import { ProfilePage } from './components/ProfilePage'
import { hasTurnstileSiteKey } from './utils/turnstile'
import './App.css'

type AuthMessage = {
  type: 'success' | 'error'
  text: string
}

type AppStatus = 'Active' | 'Beta' | 'In Dev' | 'Planned'

const STATUS_ORDER: Record<AppStatus, number> = {
  Active: 0,
  Beta: 1,
  'In Dev': 2,
  Planned: 3,
}

const STATUS_BADGE: Record<AppStatus, { className: string; label: string }> = {
  Active: { className: 'status-active', label: 'Active' },
  Beta: { className: 'status-beta', label: 'Beta' },
  'In Dev': { className: 'status-dev', label: 'Đang phát triển' },
  Planned: { className: 'status-dev', label: 'Planned' },
}

type AppCard = {
  name: string
  desc: string
  icon: ReactNode
  url: string
  status: AppStatus
  color: string
  tags: string[]
}

type TechStackItem = {
  name: string
  icon: string
}

function isProfilePathname(pathname: string): boolean {
  return pathname === '/profile' || pathname === '/profile/'
}

function isLegacyProfileSearch(pathname: string, search: string): boolean {
  if (pathname !== '/' && pathname !== '') {
    return false
  }
  return new URLSearchParams(search).get('view') === 'profile'
}

function getInitialPathname(): string {
  if (typeof window === 'undefined') {
    return '/'
  }
  if (isLegacyProfileSearch(window.location.pathname, window.location.search)) {
    return '/profile'
  }
  return window.location.pathname
}

function buildLegacyProfileCleanUrl(search: string, hash: string): string {
  const params = new URLSearchParams(search)
  params.delete('view')
  const remainingSearch = params.toString()
  return `/profile${remainingSearch ? `?${remainingSearch}` : ''}${hash}`
}

function App() {
  const currentSearch = typeof window !== 'undefined' ? window.location.search : ''
  const searchParams = new URLSearchParams(currentSearch)
  const authParam = searchParams.get('auth')
  const resetTokenParam = searchParams.get('token')?.trim() || ''
  const isInitialResetConfirm = authParam === 'reset' && resetTokenParam.length > 0
  const nextHintHost = getNextTargetLabel(currentSearch)
  const initialOAuthError = getOAuthErrorMessage(currentSearch)
  const captchaEnabled = hasTurnstileSiteKey()

  const headerRef = useRef<YunHeader | null>(null)
  const hasAutoRedirectedRef = useRef(false)
  const hasOpenedNextModalRef = useRef(false)
  const [currentPathname, setCurrentPathname] = useState<string>(getInitialPathname)
  const isProfileRoute = isProfilePathname(currentPathname)
  const [currentUser, setCurrentUser] = useState<SessionUser | null>(null)
  const [authResolved, setAuthResolved] = useState(false)
  const [blockedNextUrl, setBlockedNextUrl] = useState<string | null>(null)
  const [showAuthModal, setShowAuthModal] = useState(
    () => getInitialAuthModalOpen(currentSearch) || initialOAuthError !== null || isInitialResetConfirm,
  )
  const [isSignUp, setIsSignUp] = useState(() => authParam === 'signup')
  const [authView, setAuthView] = useState<'auth' | 'reset-request' | 'reset-confirm'>(
    () => (isInitialResetConfirm ? 'reset-confirm' : 'auth'),
  )
  const [resetToken, setResetToken] = useState(() => resetTokenParam)
  const [needsPasswordResetPrompt, setNeedsPasswordResetPrompt] = useState(false)

  // Auth Form State
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authLoading, setAuthLoading] = useState(false)
  const [authMessage, setAuthMessage] = useState<AuthMessage | null>(() =>
    initialOAuthError ? { type: 'error', text: initialOAuthError } : null,
  )
  const [signInCaptchaToken, setSignInCaptchaToken] = useState<string | null>(null)
  const [signUpCaptchaToken, setSignUpCaptchaToken] = useState<string | null>(null)
  const [turnstileResetKey, setTurnstileResetKey] = useState(0)

  const activeCaptchaToken = isSignUp ? signUpCaptchaToken : signInCaptchaToken
  const isSubmitDisabled =
    authLoading || (authView === 'auth' && captchaEnabled && !activeCaptchaToken)

  const openSignInModal = () => {
    setIsSignUp(false)
    setAuthView('auth')
    setNeedsPasswordResetPrompt(false)
    setAuthMessage(null)
    setSignInCaptchaToken(null)
    setSignUpCaptchaToken(null)
    setShowAuthModal(true)
  }

  const openSignUpModal = () => {
    setIsSignUp(true)
    setAuthView('auth')
    setNeedsPasswordResetPrompt(false)
    setAuthMessage(null)
    setSignInCaptchaToken(null)
    setSignUpCaptchaToken(null)
    setShowAuthModal(true)
  }

  const closeAuthModal = () => {
    setShowAuthModal(false)
    setNeedsPasswordResetPrompt(false)
    setSignInCaptchaToken(null)
    setSignUpCaptchaToken(null)
  }

  const switchAuthMode = (nextIsSignUp: boolean) => {
    setIsSignUp(nextIsSignUp)
    setAuthView('auth')
    setNeedsPasswordResetPrompt(false)
    setAuthMessage(null)
    setSignInCaptchaToken(null)
    setSignUpCaptchaToken(null)
  }

  useEffect(() => {
    let active = true

    const refreshSession = () => {
      void getSessionUser().then((user) => {
        if (active) {
          setCurrentUser(user)
          setAuthResolved(true)
        }
      })
    }

    refreshSession()

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshSession()
      }
    }

    window.addEventListener('focus', refreshSession)
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      active = false
      window.removeEventListener('focus', refreshSession)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])

  const navigateTo = useCallback((path: '/' | '/profile') => {
    if (typeof window !== 'undefined' && window.location.pathname !== path) {
      window.history.pushState(null, '', path)
    }
    setCurrentPathname(path)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }
    if (!isLegacyProfileSearch(window.location.pathname, window.location.search)) {
      return
    }
    const nextUrl = buildLegacyProfileCleanUrl(window.location.search, window.location.hash)
    window.history.replaceState(null, '', nextUrl)
    setCurrentPathname('/profile')
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }
    const handlePopState = () => {
      if (isLegacyProfileSearch(window.location.pathname, window.location.search)) {
        const nextUrl = buildLegacyProfileCleanUrl(window.location.search, window.location.hash)
        window.history.replaceState(null, '', nextUrl)
        setCurrentPathname('/profile')
        return
      }
      setCurrentPathname(window.location.pathname)
    }
    window.addEventListener('popstate', handlePopState)
    return () => {
      window.removeEventListener('popstate', handlePopState)
    }
  }, [])

  useEffect(() => {
    if (typeof window !== 'undefined' && !hasNextParam(window.location.search)) {
      clearNextRedirectGuard(readSessionStorageSafe())
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }
    const params = new URLSearchParams(window.location.search)
    if (!params.has('auth_error')) {
      return
    }
    params.delete('auth_error')
    const remainingSearch = params.toString()
    const cleanUrl = `${window.location.pathname}${remainingSearch ? `?${remainingSearch}` : ''}${window.location.hash}`
    window.history.replaceState(null, '', cleanUrl)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || hasAutoRedirectedRef.current) {
      return
    }
    const action = decideNextAction({
      search: window.location.search,
      authResolved,
      signedIn: currentUser !== null,
      currentOrigin: window.location.origin,
      storage: readSessionStorageSafe(),
      now: Date.now(),
    })

    if (action.kind === 'wait' || action.kind === 'none') {
      setBlockedNextUrl(null)
      return
    }

    if (action.kind === 'open-signin') {
      setBlockedNextUrl(null)
      if (!hasOpenedNextModalRef.current) {
        hasOpenedNextModalRef.current = true
        setShowAuthModal(true)
      }
      return
    }

    if (action.kind === 'blocked') {
      setBlockedNextUrl(action.url)
      return
    }

    const storage = readSessionStorageSafe()
    if (!recordNextRedirect(storage, action.url, Date.now())) {
      setBlockedNextUrl(action.url)
      return
    }
    hasAutoRedirectedRef.current = true
    setBlockedNextUrl(null)
    replaceLocation(action.url)
  }, [authResolved, currentUser])

  useEffect(() => {
    const headerEl = headerRef.current
    if (!headerEl) {
      return
    }

    const onSignInClick = (event: Event) => {
      event.preventDefault()
      openSignInModal()
    }

    const onSignUpClick = (event: Event) => {
      event.preventDefault()
      openSignUpModal()
    }

    const onLogout = () => {
      setCurrentUser(null)
    }

    const onAuthChange = (event: Event) => {
      const detail = (event as CustomEvent<YunHeaderAuthChangeDetail>).detail
      setAuthResolved(true)
      if (detail?.user) {
        setCurrentUser({
          id: detail.user.id,
          email: detail.user.email,
          display_name: detail.user.rawDisplayName ?? null,
          avatar_url: detail.user.avatarUrl,
        })
      } else {
        setCurrentUser(null)
      }
    }

    const onHeaderClick = (event: Event) => {
      if (!(event instanceof MouseEvent)) {
        return
      }
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return
      }
      const path = typeof event.composedPath === 'function' ? event.composedPath() : []
      const anchor = path.find(
        (node): node is HTMLAnchorElement =>
          node instanceof HTMLAnchorElement && Boolean(headerEl.shadowRoot?.contains(node)),
      )
      if (!anchor) {
        return
      }
      const hrefAttr = anchor.getAttribute('href')
      if (hrefAttr === '/profile' || hrefAttr === '/profile/') {
        event.preventDefault()
        navigateTo('/profile')
        return
      }
      if (
        typeof window !== 'undefined' &&
        (hrefAttr === '/' ||
          hrefAttr === window.location.origin ||
          hrefAttr === `${window.location.origin}/`)
      ) {
        event.preventDefault()
        navigateTo('/')
      }
    }

    headerEl.addEventListener('yh-signin-click', onSignInClick)
    headerEl.addEventListener('yh-signup-click', onSignUpClick)
    headerEl.addEventListener('yh-logout', onLogout)
    headerEl.addEventListener('yh-auth-change', onAuthChange)
    headerEl.addEventListener('click', onHeaderClick)

    return () => {
      headerEl.removeEventListener('yh-signin-click', onSignInClick)
      headerEl.removeEventListener('yh-signup-click', onSignUpClick)
      headerEl.removeEventListener('yh-logout', onLogout)
      headerEl.removeEventListener('yh-auth-change', onAuthChange)
      headerEl.removeEventListener('click', onHeaderClick)
    }
  }, [navigateTo])

  const handleGoogleSignIn = () => {
    setAuthLoading(true)
    setAuthMessage(null)
    signInWithGoogle(window.location.search)
  }

  const handleTriggerResetRequest = async () => {
    if (!authEmail.trim()) {
      setAuthView('reset-request')
      setNeedsPasswordResetPrompt(false)
      setAuthMessage(null)
      return
    }
    setAuthLoading(true)
    setAuthMessage(null)
    const { ok, error } = await requestPasswordReset(authEmail.trim())
    setAuthLoading(false)
    if (!ok && error) {
      setAuthMessage({ type: 'error', text: error.message })
      return
    }
    setNeedsPasswordResetPrompt(false)
    setAuthMessage({
      type: 'success',
      text: 'Nếu email tồn tại trong hệ thống, liên kết đặt lại mật khẩu đã được gửi.',
    })
  }

  const handleAuthSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()

    if (authView === 'reset-request') {
      setAuthLoading(true)
      setAuthMessage(null)
      const { ok, error } = await requestPasswordReset(authEmail.trim())
      setAuthLoading(false)
      if (!ok && error) {
        setAuthMessage({ type: 'error', text: error.message })
        return
      }
      setAuthMessage({
        type: 'success',
        text: 'Nếu email tồn tại trong hệ thống, liên kết đặt lại mật khẩu đã được gửi.',
      })
      return
    }

    if (authView === 'reset-confirm') {
      setAuthLoading(true)
      setAuthMessage(null)
      const { ok, error } = await confirmPasswordReset(resetToken, authPassword)
      setAuthLoading(false)
      if (!ok && error) {
        setAuthMessage({ type: 'error', text: error.message })
        return
      }
      setResetToken('')
      setAuthPassword('')
      setAuthView('auth')
      setIsSignUp(false)
      setAuthMessage({
        type: 'success',
        text: 'Đặt lại mật khẩu thành công! Vui lòng đăng nhập bằng mật khẩu mới.',
      })
      return
    }

    if (captchaEnabled && !activeCaptchaToken) {
      setAuthMessage({ type: 'error', text: 'Vui lòng hoàn tất xác minh CAPTCHA.' })
      return
    }

    setAuthLoading(true)
    setAuthMessage(null)
    setNeedsPasswordResetPrompt(false)

    try {
      if (isSignUp) {
        const { error } = await signUpWithEmail(
          authEmail,
          authPassword,
          signUpCaptchaToken ?? undefined,
        )
        if (error) throw error
        const nextTarget = resolveNextUrl(window.location.search)
        if (nextTarget !== null) {
          clearNextRedirectGuard(readSessionStorageSafe())
          assignLocation(nextTarget)
        } else {
          setAuthMessage({ type: 'success', text: 'Đăng ký thành công! Bạn có thể đăng nhập ngay.' })
          void headerRef.current?.refresh()
        }
      } else {
        const { data, error } = await signInWithEmail(
          authEmail,
          authPassword,
          signInCaptchaToken ?? undefined,
        )
        if (error) {
          if ((error as { code?: string }).code === 'password_reset_required') {
            setNeedsPasswordResetPrompt(true)
          }
          throw error
        }
        const nextTarget = resolveNextUrl(window.location.search)
        if (nextTarget !== null) {
          clearNextRedirectGuard(readSessionStorageSafe())
          assignLocation(nextTarget)
        } else {
          setCurrentUser(data.user)
          closeAuthModal()
          void headerRef.current?.refresh()
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Thao tác thất bại. Vui lòng thử lại.'
      setAuthMessage({ type: 'error', text: message })
    } finally {
      if (isSignUp) {
        setSignUpCaptchaToken(null)
      } else {
        setSignInCaptchaToken(null)
      }
      if (captchaEnabled) {
        setTurnstileResetKey((prev) => prev + 1)
      }
      setAuthLoading(false)
    }
  }

  const handleEmailChange = (e: ChangeEvent<HTMLInputElement>) => {
    setAuthEmail(e.target.value)
  }

  const handlePasswordChange = (e: ChangeEvent<HTMLInputElement>) => {
    setAuthPassword(e.target.value)
  }

  const apps: AppCard[] = [
    {
      name: 'SalaryFlow',
      desc: 'Công cụ tính lương Gross sang Net và ngược lại, cập nhật đầy đủ và chuẩn xác các chính sách bảo hiểm & thuế thu nhập cá nhân mới nhất năm 2026.',
      icon: <WalletCards />,
      url: 'https://tinh-luong.yundev.space',
      status: 'Active',
      color: '#06b6d4',
      tags: ['HTML5', 'Vanilla CSS', 'JavaScript', 'Chart.js'],
    },
    {
      name: 'Vang Vọng Sử Việt',
      desc: 'Web Game 3D Idle Gacha thẻ bài đề tài lịch sử Việt Nam. Chiêu mộ danh nhân lịch sử, dàn trận 6v6, kích hoạt Hợp Kích, Thần Khí và Linh Vật thần thoại.',
      icon: <Gamepad2 />,
      url: 'https://vang-vong-su-viet.yundev.space',
      status: 'In Dev',
      color: '#f59e0b',
      tags: ['React', 'Three.js', 'R3F', 'Zustand', 'TypeScript'],
    },
    {
      name: 'SecretVault',
      desc: 'Hệ thống ghi chú bảo mật, mã hóa dữ liệu end-to-end (E2EE) trực tiếp tại trình duyệt sử dụng Web Crypto API.',
      icon: <ShieldAlert />,
      url: 'https://vault.yundev.space',
      status: 'In Dev',
      color: '#ec4899',
      tags: ['React', 'Tailwind', 'Web Crypto API'],
    },
    {
      name: 'IVF Journey',
      desc: 'Nền tảng hỗ trợ và đồng hành cùng hành trình IVF. Theo dõi lịch trình, lưu trữ kết quả và kiến thức sinh sản.',
      icon: <Activity />,
      url: 'https://ivf-journey.yundev.space',
      status: 'Active',
      color: '#10b981',
      tags: ['React', 'Tailwind', 'Supabase'],
    },
    {
      name: 'Hành Trình Lớn Khôn',
      desc: 'Cẩm nang & sổ theo dõi nuôi dạy bé 0–12 tháng (tiêm chủng VN, WHO, mốc phát triển, ăn dặm) kết nối từ IVF Journey.',
      icon: <Baby />,
      url: 'https://baby-journey.yundev.space',
      status: 'Beta',
      color: '#2b6e5b',
      tags: ['0-12m', 'WHO', 'Tiêm chủng', 'Supabase'],
    },
    {
      name: 'PM / BrSE Track',
      desc: 'Lộ trình PM/BrSE thị trường Nhật bằng tiếng Việt: khóa học, glossary và career path.',
      icon: <Kanban />,
      url: 'https://brse.yundev.space',
      status: 'Beta',
      color: '#8b5cf6',
      tags: ['Learning', 'PM/BrSE', 'Career Path', 'Glossary'],
    },
    {
      name: 'pm-toolkit',
      desc: 'Multi-Agent Operating System & 29 AI Agent Skills mã nguồn mở (MIT, agentskills.io) cho 4 vai trò PM, BrSE, PjM, TPM trên OpenBot, Claude Code, Cursor, Codex & Antigravity.',
      icon: <FolderGit2 />,
      url: 'https://github.com/dungnv05/pm-toolkit',
      status: 'Active',
      color: '#3b82f6',
      tags: ['Multi-Agent Ops', '29 Agent Skills', 'PM / BrSE / PjM / TPM', 'MIT'],
    },
    {
      name: 'Lạc Việt Linh Thành',
      desc: 'Web Game 3D Tower Defense (WebGPU/WebGL2, VN/EN) lấy cảm hứng từ 5 trận đánh lịch sử Việt Nam: Cổ Loa, Bạch Đằng, Như Nguyệt, Chi Lăng và Ngọc Hồi – Đống Đa.',
      icon: <Castle />,
      url: 'https://lac-viet-td.yundev.space',
      status: 'Active',
      color: '#ea580c',
      tags: ['3D Tower Defense', 'WebGPU / WebGL2', 'VN / EN'],
    },
    {
      name: 'Anime Poker',
      desc: 'Poker Texas Hold’em (NLHE) phong cách Anime VIP chơi cùng bạn bè & AI Bots: 9 nhân vật biểu cảm động, 24 sticker 3 bộ, 6 Cut-In cảm xúc, đồ ném Canvas VFX và âm thanh sống động.',
      icon: <Spade />,
      url: 'https://poker.yundev.space',
      status: 'Active',
      color: '#e11d48',
      tags: ['NLHE Poker', 'Anime VIP', 'AI Bots & Friends', 'VN / EN'],
    },
  ]

  const sortedApps = [...apps].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status],
  )

  const techStack: TechStackItem[] = [
    { name: 'React 19', icon: '⚛️' },
    { name: 'Vite', icon: '⚡' },
    { name: 'JavaScript (ES6+)', icon: '💛' },
    { name: 'Vanilla CSS & Grid', icon: '🎨' },
    { name: 'Supabase Auth & DB', icon: '⚡' },
    { name: 'Git & GitHub', icon: '🐙' },
  ]

  const blockedNextHost = blockedNextUrl ? new URL(blockedNextUrl).host : null

  const handleBrandClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return
    }
    event.preventDefault()
    navigateTo('/')
  }

  return (
    <>
      <div className="portal-wrapper">
        {/* Navigation / Header */}
        <yun-header
          ref={headerRef}
          app="portal"
          auth-base={typeof window !== 'undefined' ? window.location.origin : 'https://www.yundev.space'}
          profile-url="/profile"
        >
          <a
            slot="brand"
            href="/"
            className="brand"
            style={{ textDecoration: 'none' }}
            onClick={handleBrandClick}
          >
            <div className="brand-icon">
              <Terminal />
            </div>
            <span className="brand-name">YunDev.space</span>
          </a>

          <div slot="actions" className="social-links">
            <a
              href="https://github.com/dungnv05"
              target="_blank"
              rel="noopener noreferrer"
              className="social-btn"
              aria-label="GitHub"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"></path>
              </svg>
            </a>
          </div>
        </yun-header>

        <main id="main" className="portal-main">
          {blockedNextUrl && blockedNextHost && (
            <div className="auth-next-loop-notice" role="status">
              <span>{`Bạn đã đăng nhập. Mở lại ${blockedNextHost}?`}</span>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => assignLocation(blockedNextUrl)}
              >
                {`Tiếp tục tới ${blockedNextHost}`}
              </button>
            </div>
          )}
          {isProfileRoute ? (
            <ProfilePage
              user={currentUser}
              authResolved={authResolved}
              onOpenSignIn={openSignInModal}
              onUserUpdated={setCurrentUser}
              onNavigateHome={() => navigateTo('/')}
            />
          ) : (
            <>
              {/* Hero Section */}
              <section className="hero-section">
                <div className="hero-glow" aria-hidden="true"></div>
                <span className="cyber-tag">An toàn · Đồng bộ · Cá nhân</span>
                <h1 className="hero-title">
                  Chào mừng đến với <span className="gradient-text-purple">YunDev</span> Ecosystem
                </h1>
                <p className="hero-subtitle">
                  Cổng thông tin và thư viện ứng dụng cá nhân độc lập. Tự động đồng bộ tài khoản và phiên đăng nhập trên toàn bộ tên miền phụ <code>*.yundev.space</code>.
                </p>
              </section>

              {/* Apps Grid */}
              <section className="apps-section">
                <div className="section-header">
                  <h2 className="section-title">
                    <AppWindow className="section-title-icon" /> Kho Ứng Dụng Subdomain
                  </h2>
                  <p className="section-subtitle">Mỗi ứng dụng chạy độc lập tại từng Subdomain tương ứng</p>
                </div>

                <div className="apps-grid">
                  {sortedApps.map((app) => {
                    const isLaunchable = app.status === 'Active' || app.status === 'Beta'
                    const badge = STATUS_BADGE[app.status]
                    return (
                      <div
                        key={app.name}
                        className={`cyber-card app-card${isLaunchable ? '' : ' app-card-disabled'}`}
                      >
                        <div>
                          <div className="app-card-top">
                            {/* App Icon */}
                            <div className="app-icon">
                              {app.icon}
                            </div>

                            {/* Status Tag */}
                            <span className={`app-status ${badge.className}`}>
                              {badge.label}
                            </span>
                          </div>

                          {/* App Details */}
                          <div className="app-meta">
                            <h3 className="app-name">{app.name}</h3>
                            <p className="app-desc">{app.desc}</p>
                          </div>
                        </div>

                        {/* Footer of card */}
                        <div className="app-card-footer">
                          <div className="app-tags">
                            {app.tags.map((tag, tIdx) => (
                              <span key={tIdx} className="tag-badge">{tag}</span>
                            ))}
                          </div>
                          {isLaunchable ? (
                            <a
                              href={app.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="btn btn-secondary btn-launch"
                            >
                              <span>{`Truy cập ${app.url.replace('https://', '')}`}</span>
                              <ExternalLink size={15} />
                            </a>
                          ) : (
                            <span
                              className="btn btn-secondary btn-launch btn-launch-disabled"
                              aria-disabled="true"
                            >
                              Đang phát triển
                            </span>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>

              {/* Tech Stack Pills */}
              <section className="tech-section">
                <div className="section-header">
                  <h2 className="section-title">
                    <Cpu className="section-title-icon section-title-icon-mint" /> Kiến Trúc & Công Nghệ
                  </h2>
                </div>
                <div className="tech-grid">
                  {techStack.map((tech, index) => (
                    <div key={index} className="tech-pill">
                      <span>{tech.icon}</span>
                      <span>{tech.name}</span>
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}
        </main>

        {/* Footer */}
        <footer className="portal-footer">
          <p>© 2026 YunDev.space. Tích hợp Cloudflare Workers & Multi-Subdomain SSO.</p>
        </footer>
      </div>

      {/* Auth Modal */}
      {showAuthModal && (
        <div className="auth-modal-overlay" onClick={closeAuthModal}>
          <div className="cyber-card auth-modal-card" onClick={(e: MouseEvent<HTMLDivElement>) => e.stopPropagation()}>
            <div className="auth-modal-header">
              <h3>
                {authView === 'reset-request' || authView === 'reset-confirm' ? (
                  <>
                    <Lock size={20} /> Đặt Lại Mật Khẩu
                  </>
                ) : isSignUp ? (
                  <>
                    <UserPlus size={20} /> Tạo Tài Khoản YunDev
                  </>
                ) : (
                  <>
                    <Lock size={20} /> Đăng Nhập YunDev
                  </>
                )}
              </h3>
              <button type="button" className="btn-close" onClick={closeAuthModal} aria-label="Đóng">
                <X size={18} />
              </button>
            </div>

            {authMessage && (
              <div className={`auth-alert ${authMessage.type === 'error' ? 'auth-alert-error' : 'auth-alert-success'}`}>
                {authMessage.text}
                {needsPasswordResetPrompt && (
                  <div style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="auth-switch-link"
                      disabled={authLoading}
                      onClick={() => {
                        void handleTriggerResetRequest()
                      }}
                    >
                      Gửi email đặt lại mật khẩu
                    </button>
                  </div>
                )}
              </div>
            )}

            {authView === 'auth' && !isSignUp && nextHintHost && (
              <p className="auth-next-hint" role="status">
                {`Sign in to continue to ${nextHintHost}`}
              </p>
            )}

            {authView === 'auth' && (
              <>
                <button
                  type="button"
                  className="btn btn-google"
                  onClick={handleGoogleSignIn}
                  disabled={authLoading}
                >
                  <svg className="btn-google-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                    <path
                      fill="#4285F4"
                      d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.44a5.5 5.5 0 0 1-2.39 3.61v3h3.87c2.26-2.08 3.57-5.15 3.57-8.64Z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.71-4.95H1.29v3.1A12 12 0 0 0 12 24Z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.29 14.29A7.2 7.2 0 0 1 4.91 12c0-.79.14-1.57.38-2.29v-3.1H1.29a12 12 0 0 0 0 10.78l4-3.1Z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 4.77c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.61l4 3.1c.94-2.84 3.59-4.94 6.71-4.94Z"
                    />
                  </svg>
                  <span>Tiếp tục với Google</span>
                </button>

                <div className="auth-divider" role="separator">
                  <span>hoặc</span>
                </div>
              </>
            )}

            <form onSubmit={handleAuthSubmit} className="auth-form">
              {authView !== 'reset-confirm' && (
                <div className="auth-input-group">
                  <label htmlFor="auth-email">Địa chỉ Email</label>
                  <input
                    id="auth-email"
                    type="email"
                    required
                    placeholder="name@yundev.space"
                    value={authEmail}
                    onChange={handleEmailChange}
                  />
                </div>
              )}

              {authView !== 'reset-request' && (
                <div className="auth-input-group">
                  <label htmlFor="auth-password">
                    {authView === 'reset-confirm' ? 'Mật khẩu mới (tối thiểu 8 ký tự)' : 'Mật khẩu'}
                  </label>
                  <input
                    id="auth-password"
                    type="password"
                    required
                    minLength={authView === 'reset-confirm' || isSignUp ? 8 : undefined}
                    placeholder="••••••••"
                    value={authPassword}
                    onChange={handlePasswordChange}
                  />
                </div>
              )}

              {authView === 'auth' && (
                <div id="turnstile-slot" className="turnstile-slot">
                  {isSignUp ? (
                    <Turnstile
                      key={`signup-${turnstileResetKey}`}
                      theme="dark"
                      onToken={setSignUpCaptchaToken}
                    />
                  ) : (
                    <Turnstile
                      key={`signin-${turnstileResetKey}`}
                      theme="dark"
                      onToken={setSignInCaptchaToken}
                    />
                  )}
                </div>
              )}

              <button type="submit" className="btn btn-primary btn-launch btn-auth-submit" disabled={isSubmitDisabled}>
                {authLoading
                  ? 'Đang xử lý...'
                  : authView === 'reset-request'
                    ? 'Gửi liên kết đặt lại'
                    : authView === 'reset-confirm'
                      ? 'Cập nhật mật khẩu mới'
                      : isSignUp
                        ? 'Đăng ký ngay'
                        : 'Đăng nhập'}
              </button>
            </form>

            <div className="auth-modal-footer">
              {authView === 'reset-request' || authView === 'reset-confirm' ? (
                <span>
                  <button type="button" className="auth-switch-link" onClick={() => switchAuthMode(false)}>
                    Quay lại đăng nhập
                  </button>
                </span>
              ) : isSignUp ? (
                <span>
                  Đã có tài khoản?{' '}
                  <button type="button" className="auth-switch-link" onClick={() => switchAuthMode(false)}>
                    Đăng nhập ngay
                  </button>
                </span>
              ) : (
                <span>
                  Chưa có tài khoản?{' '}
                  <button type="button" className="auth-switch-link" onClick={() => switchAuthMode(true)}>
                    Đăng ký tài khoản
                  </button>
                  {' · '}
                  <button
                    type="button"
                    className="auth-switch-link"
                    onClick={() => {
                      setAuthView('reset-request')
                      setNeedsPasswordResetPrompt(false)
                      setAuthMessage(null)
                    }}
                  >
                    Quên mật khẩu?
                  </button>
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}

export default App
