import React from 'react'
import {
  dismissAccountAnnouncement, listSiteAnnouncements, recordSiteAnnouncementEvent,
  type SiteAnnouncement, type SiteAnnouncementsResponse,
} from './accountApi'
import { useAuth } from '../auth/store'
import './AnnouncementHost.css'

function localKey(item: SiteAnnouncement): string {
  return `somnia-ann:${item.id}:${item.noticeVersion}`
}

function isLocallyDismissed(item: SiteAnnouncement, now: number): boolean {
  if (item.dismissPolicy === 'none') return false
  if (item.dismissPolicy === 'session') return sessionStorage.getItem(localKey(item)) === '1'
  if (item.dismissPolicy === 'day') {
    const raw = localStorage.getItem(localKey(item))
    return Boolean(raw) && Number(raw) > now
  }
  return localStorage.getItem(localKey(item)) === '1'
}

function storeLocalDismiss(item: SiteAnnouncement, now: number): void {
  if (item.dismissPolicy === 'none') return
  if (item.dismissPolicy === 'session') { sessionStorage.setItem(localKey(item), '1'); return }
  if (item.dismissPolicy === 'day') {
    const next = new Date(now); next.setHours(24, 0, 0, 0)
    localStorage.setItem(localKey(item), String(next.getTime())); return
  }
  localStorage.setItem(localKey(item), '1')
}

function eventId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export default function AnnouncementHost({ route }: { route: string }): JSX.Element | null {
  const token = useAuth((state) => state.token)
  const [data, setData] = React.useState<SiteAnnouncementsResponse | null>(null)
  const [now, setNow] = React.useState(() => Date.now())
  const [closedModal, setClosedModal] = React.useState<Record<string, boolean>>({})
  const announcedRef = React.useRef(new Set<string>())
  const modalRef = React.useRef<HTMLDivElement | null>(null)
  const previousFocusRef = React.useRef<Element | null>(null)

  const load = React.useCallback(async () => {
    try {
      const res = await listSiteAnnouncements()
      setData(res)
    } catch { /* 公告失败不阻断页面 */ }
  }, [token])

  React.useEffect(() => {
    void load()
    const onVisible = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    const poll = window.setInterval(() => void load(), 60_000)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
      window.clearInterval(poll)
    }
  }, [load])

  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  React.useEffect(() => {
    if (!data?.nextChangeAt) return
    const delay = Math.max(1000, Date.parse(data.nextChangeAt) - Date.now() + 500)
    const timer = window.setTimeout(() => void load(), Math.min(delay, 2_147_483_000))
    return () => window.clearTimeout(timer)
  }, [data?.nextChangeAt, load])

  const live = React.useMemo(() => {
    const items = (data?.items || []).filter((item) => {
      const start = Date.parse(item.startAt); const end = Date.parse(item.endAt)
      if (!(start <= now && now < end)) return false
      return !isLocallyDismissed(item, now)
    })
    const order = (a: SiteAnnouncement, b: SiteAnnouncement) => {
      if (a.positionKey === 'maintenance' && b.positionKey !== 'maintenance') return -1
      if (b.positionKey === 'maintenance' && a.positionKey !== 'maintenance') return 1
      if (b.priority !== a.priority) return b.priority - a.priority
      if (a.sortWeight !== b.sortWeight) return a.sortWeight - b.sortWeight
      return String(a.publishedAt || '').localeCompare(String(b.publishedAt || ''))
    }
    return [...items].sort(order)
  }, [data?.items, now])

  const banner = live.find((item) => item.positionKey === 'banner' || item.positionKey === 'maintenance') || null
  const modal = route === 'home' ? live.find((item) => item.positionKey === 'home_modal') || null : null

  React.useEffect(() => {
    if (!banner) return
    const key = `${banner.id}:${banner.version}:view`
    if (announcedRef.current.has(key)) return
    announcedRef.current.add(key)
    void recordSiteAnnouncementEvent(banner.id, { version: banner.version, kind: 'view', eventId: eventId() }).catch(() => undefined)
  }, [banner])

  React.useEffect(() => {
    if (!modal || closedModal[`${modal.id}:${modal.noticeVersion}`]) return
    const key = `${modal.id}:${modal.version}:view`
    if (!announcedRef.current.has(key)) {
      announcedRef.current.add(key)
      void recordSiteAnnouncementEvent(modal.id, { version: modal.version, kind: 'view', eventId: eventId() }).catch(() => undefined)
    }
    previousFocusRef.current = document.activeElement
    modalRef.current?.focus()
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && modal.dismissPolicy !== 'none') dismiss(modal)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      const previous = previousFocusRef.current
      if (previous && previous instanceof HTMLElement) previous.focus()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal?.id, modal?.noticeVersion, closedModal])

  const dismiss = React.useCallback((item: SiteAnnouncement) => {
    if (item.dismissPolicy === 'none') return
    const current = Date.now()
    if (!token) {
      storeLocalDismiss(item, current)
    } else {
      void dismissAccountAnnouncement(item.id, item.noticeVersion).catch(() => storeLocalDismiss(item, current))
    }
    if (item.positionKey === 'home_modal') setClosedModal((prev) => ({ ...prev, [`${item.id}:${item.noticeVersion}`]: true }))
    setData((prev) => prev ? { ...prev, items: prev.items.map((row) => row.id === item.id ? { ...row, dismissed: true } : row) } : prev)
  }, [token])

  const clickBanner = (item: SiteAnnouncement) => {
    void recordSiteAnnouncementEvent(item.id, { version: item.version, kind: 'click', eventId: eventId() }).catch(() => undefined)
  }

  const modalKey = modal ? `${modal.id}:${modal.noticeVersion}` : ''
  const showModal = Boolean(modal && !closedModal[modalKey])
  if (!banner && !showModal) return null
  return (
    <>
      {banner ? (
        <aside className={`somnia-announcement-banner somnia-announcement-banner--${banner.positionKey}`} role="region" aria-label={banner.title}>
          <div className="somnia-announcement-banner__content">
            <strong className="somnia-announcement-banner__title">{banner.title}</strong>
            <div className="somnia-announcement-banner__body" dangerouslySetInnerHTML={{ __html: banner.html }} />
          </div>
          <div className="somnia-announcement-banner__actions">
            {banner.button ? (
              <a className="somnia-announcement-banner__button" href={banner.button.url} onClick={() => clickBanner(banner)} target={banner.button.url.startsWith('https://') ? '_blank' : undefined} rel={banner.button.url.startsWith('https://') ? 'noopener noreferrer' : undefined}>{banner.button.label}</a>
            ) : null}
            {banner.dismissPolicy !== 'none' ? (
              <button type="button" className="somnia-announcement-banner__close" aria-label="关闭公告" onClick={() => dismiss(banner)}>×</button>
            ) : null}
          </div>
        </aside>
      ) : null}
      {showModal && modal ? (
        <div className="somnia-announcement-modal__overlay" role="presentation" onClick={() => modal.dismissPolicy !== 'none' && dismiss(modal)}>
          <div
            className="somnia-announcement-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`announcement-modal-title-${modal.id}`}
            tabIndex={-1}
            ref={modalRef}
            onClick={(ev) => ev.stopPropagation()}
          >
            <button
              type="button"
              className="somnia-announcement-modal__close"
              aria-label="关闭弹窗"
              disabled={modal.dismissPolicy === 'none'}
              onClick={() => dismiss(modal)}
            >×</button>
            <h2 className="somnia-announcement-modal__title" id={`announcement-modal-title-${modal.id}`}>{modal.title}</h2>
            <div className="somnia-announcement-modal__body" dangerouslySetInnerHTML={{ __html: modal.html }} />
            <div className="somnia-announcement-modal__actions">
              {modal.button ? (
                <a className="somnia-announcement-modal__button" href={modal.button.url} onClick={() => clickBanner(modal)} target={modal.button.url.startsWith('https://') ? '_blank' : undefined} rel={modal.button.url.startsWith('https://') ? 'noopener noreferrer' : undefined}>{modal.button.label}</a>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
