import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type MouseEvent,
} from 'react'
import { prepareAvatarUpload } from '../utils/avatarImage'
import {
  isCustomAvatarUrl,
  removeCustomAvatar,
  updateDisplayName,
  uploadAvatar,
  type SessionUser,
} from '../utils/sharedAuth'
import type { YunHeader } from '../yun-header'

export type ProfilePageProps = {
  user: SessionUser | null
  authResolved?: boolean
  onOpenSignIn: () => void
  onUserUpdated?: (user: SessionUser) => void
  onNavigateHome?: () => void
}

type SaveStatus = {
  target: 'profile' | 'avatar'
  type: 'success' | 'error'
  text: string
}

function resolveDisplayName(user: SessionUser): string {
  const explicit = typeof user.display_name === 'string' ? user.display_name.trim() : ''
  if (explicit.length > 0) {
    return explicit
  }
  const emailLocal = user.email?.split('@')[0]?.trim() ?? ''
  return emailLocal.length > 0 ? emailLocal : 'User'
}

function computeInitials(label: string): string {
  const words = label.trim().split(/\s+/).filter(Boolean).slice(0, 2)
  if (words.length === 0) {
    return 'U'
  }
  return words
    .map((word) => Array.from(word)[0] ?? '')
    .join('')
    .toUpperCase()
}

function refreshYunHeader(): void {
  const headerEl = document.querySelector<YunHeader>('yun-header')
  if (headerEl && typeof headerEl.refresh === 'function') {
    void headerEl.refresh()
  }
}

function renderFeedback(status: SaveStatus | null, target: SaveStatus['target']) {
  if (!status || status.target !== target) {
    return null
  }
  if (status.type === 'success') {
    return (
      <p className="profile-feedback profile-feedback-success" role="status">
        {status.text}
      </p>
    )
  }
  return (
    <p className="profile-feedback profile-feedback-error" role="alert">
      {status.text}
    </p>
  )
}

export function ProfilePage({
  user,
  authResolved = true,
  onOpenSignIn,
  onUserUpdated,
  onNavigateHome,
}: ProfilePageProps) {
  const [displayNameInput, setDisplayNameInput] = useState(() =>
    user ? (user.display_name?.trim() ?? '') : '',
  )
  const [saving, setSaving] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarError, setAvatarError] = useState(false)
  const [status, setStatus] = useState<SaveStatus | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const userId = user?.id ?? null
  const syncedDisplayName = user?.display_name?.trim() ?? ''
  const avatarUrl = user?.avatar_url ?? null

  useEffect(() => {
    setDisplayNameInput(userId ? syncedDisplayName : '')
  }, [userId, syncedDisplayName])

  useEffect(() => {
    setAvatarError(false)
  }, [avatarUrl])

  const handleHomeClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      !onNavigateHome ||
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
    onNavigateHome()
  }

  const backNav = (
    <div className="profile-page-nav">
      <a href="/" className="profile-back-link" onClick={handleHomeClick}>
        ← Về trang chủ
      </a>
    </div>
  )

  if (!authResolved && !user) {
    return (
      <div className="profile-page">
        {backNav}
        <section className="cyber-card profile-card" aria-labelledby="profile-heading">
          <h2 id="profile-heading" className="section-title">Hồ sơ</h2>
          <p className="profile-note" role="status">Đang tải hồ sơ…</p>
        </section>
      </div>
    )
  }

  if (!user) {
    return (
      <div className="profile-page">
        {backNav}
        <section className="cyber-card profile-card" aria-labelledby="profile-heading">
          <h2 id="profile-heading" className="section-title">Hồ sơ</h2>
          <div className="profile-signed-out">
            <p className="profile-note">Vui lòng đăng nhập để xem hồ sơ của bạn.</p>
            <button type="button" className="btn btn-primary" onClick={onOpenSignIn}>
              Đăng nhập
            </button>
          </div>
        </section>
      </div>
    )
  }

  const resolvedName = resolveDisplayName(user)
  const initials = computeInitials(resolvedName)
  const emailLocal = user.email?.split('@')[0]?.trim() ?? ''
  const showAvatarImage = Boolean(user.avatar_url && !avatarError)
  const hasCustomAvatar = isCustomAvatarUrl(user.avatar_url)
  const controlsDisabled = saving || avatarBusy

  const handleNameChange = (event: ChangeEvent<HTMLInputElement>) => {
    setDisplayNameInput(event.target.value)
    if (status) {
      setStatus(null)
    }
  }

  const handleAvatarFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) {
      return
    }

    setAvatarBusy(true)
    setStatus(null)

    try {
      let prepared: { base64: string; contentType: 'image/webp' | 'image/png' | 'image/jpeg' }
      try {
        prepared = await prepareAvatarUpload(file)
      } catch (err: unknown) {
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Không tải ảnh lên được, thử lại.'
        setStatus({ target: 'avatar', type: 'error', text: message })
        return
      }

      const { user: updatedUser, error } = await uploadAvatar(
        prepared.base64,
        prepared.contentType,
      )
      if (error || !updatedUser) {
        setStatus({ target: 'avatar', type: 'error', text: 'Không tải ảnh lên được, thử lại.' })
        return
      }

      setAvatarError(false)
      setStatus({ target: 'avatar', type: 'success', text: 'Đã cập nhật ảnh đại diện.' })
      onUserUpdated?.(updatedUser)
      refreshYunHeader()
    } finally {
      setAvatarBusy(false)
    }
  }

  const handleResetAvatar = async () => {
    setAvatarBusy(true)
    setStatus(null)

    try {
      const { user: updatedUser, error } = await removeCustomAvatar()
      if (error || !updatedUser) {
        setStatus({ target: 'avatar', type: 'error', text: 'Không tải ảnh lên được, thử lại.' })
        return
      }

      setAvatarError(false)
      setStatus({ target: 'avatar', type: 'success', text: 'Đã khôi phục ảnh mặc định.' })
      onUserUpdated?.(updatedUser)
      refreshYunHeader()
    } finally {
      setAvatarBusy(false)
    }
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = displayNameInput.trim()
    if (trimmed.length === 0 || trimmed.length > 50) {
      setStatus({ target: 'profile', type: 'error', text: 'Không lưu được, thử lại.' })
      return
    }

    setSaving(true)
    setStatus(null)

    try {
      const { user: updatedUser, error } = await updateDisplayName(trimmed)
      if (error || !updatedUser) {
        setStatus({ target: 'profile', type: 'error', text: 'Không lưu được, thử lại.' })
        return
      }

      setStatus({ target: 'profile', type: 'success', text: 'Đã lưu.' })
      onUserUpdated?.(updatedUser)
      refreshYunHeader()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="profile-page">
      {backNav}
      <section className="cyber-card profile-card" aria-labelledby="profile-heading">
        <h2 id="profile-heading" className="section-title">Hồ sơ</h2>

        <div className="profile-identity">
          <div className="profile-avatar" aria-hidden={showAvatarImage ? undefined : true}>
            {showAvatarImage ? (
              <img
                src={user.avatar_url!}
                alt="Ảnh đại diện"
                className="profile-avatar-img"
                referrerPolicy="no-referrer"
                decoding="async"
                onError={() => setAvatarError(true)}
              />
            ) : (
              initials
            )}
          </div>
          <div className="profile-meta">
            <p className="profile-name">{resolvedName}</p>
            {user.email && <p className="profile-email">{user.email}</p>}
          </div>
        </div>

        <div className="profile-avatar-actions">
          <input
            ref={fileInputRef}
            id="profile-avatar-input"
            data-testid="avatar-file-input"
            className="profile-file-input"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={handleAvatarFileChange}
            disabled={controlsDisabled}
          />
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => fileInputRef.current?.click()}
            disabled={controlsDisabled}
          >
            {avatarBusy ? 'Đang xử lý ảnh…' : 'Đổi ảnh đại diện'}
          </button>
          {hasCustomAvatar && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleResetAvatar}
              disabled={controlsDisabled}
            >
              Khôi phục ảnh mặc định
            </button>
          )}
          <p className="profile-avatar-hint">Hỗ trợ PNG, JPG, WebP (tối đa 5MB).</p>
          {renderFeedback(status, 'avatar')}
        </div>

        <form className="profile-form" onSubmit={handleSubmit}>
          <div className="auth-input-group profile-field">
            <label htmlFor="profile-display-name">Tên hiển thị</label>
            <input
              id="profile-display-name"
              type="text"
              value={displayNameInput}
              onChange={handleNameChange}
              maxLength={50}
              required
              disabled={controlsDisabled}
              placeholder={emailLocal.length > 0 ? emailLocal : 'Nhập tên hiển thị'}
            />
          </div>

          <div className="profile-actions">
            <button type="submit" className="btn btn-primary" disabled={controlsDisabled}>
              Lưu
            </button>
            {renderFeedback(status, 'profile')}
          </div>
        </form>
      </section>
    </div>
  )
}
