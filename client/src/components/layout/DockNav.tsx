import { Fragment, useEffect, useState } from 'react'
import { NavLink, useNavigate } from 'react-router-dom'
import { useIsFetching, useQuery } from '@tanstack/react-query'
import { Database, LogOut, Search } from 'lucide-react'
import { connectionsApi } from '../../services/connections.service'
import { cn, dbTypeLabel } from '../../lib/utils'
import { SETTINGS_ITEM, type NavItem } from './navItems'
import { useNav } from './useNav'
import { Wordmark } from './Wordmark'

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

interface Command { key: string; label: string; hint: string; to: string; icon: NavItem['icon'] }

/** Jump to a page or a database by typing part of its name */
function CommandPalette({ pages, onClose }: { pages: NavItem[]; onClose: () => void }) {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  // Same key as the Connections page, so this is normally already in the cache
  const { data } = useQuery({ queryKey: ['connections'], queryFn: () => connectionsApi.getAll() })

  const all: Command[] = [
    ...pages.map((p) => ({ key: p.to, label: p.label, hint: 'page', to: p.to, icon: p.icon })),
    ...(data?.data.data ?? []).map((c) => ({
      key: c.id, label: c.name, hint: dbTypeLabel(c.type), to: `/connections/${c.id}/info`, icon: Database,
    })),
  ]
  const q = query.trim().toLowerCase()
  const results = q ? all.filter((c) => c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q)) : all
  const active = Math.min(cursor, Math.max(0, results.length - 1))

  const go = (c: Command | undefined) => {
    if (!c) return
    navigate(c.to)
    onClose()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setCursor(Math.min(active + 1, results.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setCursor(Math.max(active - 1, 0)) }
    else if (e.key === 'Enter') { e.preventDefault(); go(results[active]) }
    else if (e.key === 'Escape') { e.preventDefault(); onClose() }
  }

  return (
    <div className="cmdk">
      <div className="modal-scrim absolute inset-0 bg-overlay" onClick={onClose} />
      <div className="modal-panel cmdk-panel" role="dialog" aria-modal="true" aria-label="Go to">
        <input
          autoFocus
          className="cmdk-input"
          placeholder="Go to a page or a database"
          aria-label="Search pages and databases"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setCursor(0) }}
          onKeyDown={onKeyDown}
        />
        <div className="cmdk-list" role="listbox">
          {results.length === 0 && <p className="px-3 py-6 text-center text-sm text-gray-500">Nothing is called that.</p>}
          {results.map((c, i) => (
            <button
              key={c.key}
              type="button"
              role="option"
              aria-selected={i === active}
              className={cn('cmdk-row', i === active && 'is-on')}
              onMouseEnter={() => setCursor(i)}
              onClick={() => go(c)}
            >
              <c.icon aria-hidden />
              <span className="truncate">{c.label}</span>
              <small>{c.hint}</small>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

/** Obsidian's desktop navigation: a slim bar at the top, a dock at the bottom */
export function DockNav() {
  const { user, groups, items, signOut } = useNav()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const fetching = useIsFetching() > 0

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const link = ({ to, icon: Icon, label }: NavItem) => (
    <NavLink key={to} to={to} aria-label={label} className={({ isActive }) => cn(isActive && 'is-active')}>
      {({ isActive }) => (
        <>
          <Icon aria-hidden />
          {isActive ? <span>{label}</span> : <span className="ob-tip">{label}</span>}
        </>
      )}
    </NavLink>
  )

  return (
    <>
      <header className="ob-top hidden md:flex">
        <Wordmark />
        <button type="button" className="ob-cmd" onClick={() => setPaletteOpen(true)}>
          <span className="flex items-center gap-2"><Search className="h-3.5 w-3.5" aria-hidden />Go to a page or a database</span>
          <kbd className="ob-kbd">{isMac ? '⌘K' : 'Ctrl K'}</kbd>
        </button>
        <span className={cn('ob-live', fetching && 'is-busy')} title="Figures refresh on their own while this page is open">
          <i />{fetching ? 'updating' : 'live'}
        </span>
        <span className="ob-user" title={user?.email}>{user?.name}</span>
        <button onClick={signOut} title="Sign out" aria-label="Sign out" className="nav-icon-btn">
          <LogOut className="h-4 w-4" />
        </button>
      </header>

      <nav className="ob-dock hidden md:flex" aria-label="Main">
        {groups.map((group, i) => (
          <Fragment key={group.title}>
            {i > 0 && <span className="ob-sep" aria-hidden />}
            {group.items.map(link)}
          </Fragment>
        ))}
        <span className="ob-sep" aria-hidden />
        {link(SETTINGS_ITEM)}
      </nav>

      {paletteOpen && <CommandPalette pages={items} onClose={() => setPaletteOpen(false)} />}
    </>
  )
}
