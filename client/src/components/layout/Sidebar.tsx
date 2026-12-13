import { NavLink, useLocation } from 'react-router-dom'
import { LogOut, Menu, X } from 'lucide-react'
import { useState, useEffect } from 'react'
import { cn } from '../../lib/utils'
import { SETTINGS_ITEM } from './navItems'
import { useNav } from './useNav'
import { Wordmark } from './Wordmark'

const itemClass = ({ isActive }: { isActive: boolean }) => cn('nav-item', isActive && 'is-active')

/** The grouped list of pages plus the account footer. Used by the island and by the mobile drawer. */
function NavList({ onClose }: { onClose?: () => void }) {
  const { user, groups, signOut } = useNav()
  const SettingsIcon = SETTINGS_ITEM.icon
  return (
    <>
      <div className="flex h-16 shrink-0 items-center justify-between pl-5 pr-3">
        <Wordmark />
        {onClose && (
          <button onClick={onClose} aria-label="Close menu" className="nav-icon-btn">
            <X className="h-5 w-5" />
          </button>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto px-3 pb-4">
        {groups.map((group) => (
          <div key={group.title} className="mt-4 first:mt-1">
            <p className="nav-title">{group.title}</p>
            <div className="space-y-1">
              {group.items.map(({ to, icon: Icon, label }) => (
                <NavLink key={to} to={to} className={itemClass}>
                  <Icon aria-hidden />
                  <span className="truncate">{label}</span>
                </NavLink>
              ))}
            </div>
          </div>
        ))}
      </nav>

      <div className="shrink-0 border-t border-gray-200 px-3 pb-4 pt-3">
        <NavLink to={SETTINGS_ITEM.to} className={itemClass}>
          <SettingsIcon aria-hidden />
          <span>{SETTINGS_ITEM.label}</span>
        </NavLink>
        <div className="mt-2 flex items-center gap-2 pl-3.5">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium text-gray-900">{user?.name}</p>
            <p className="truncate text-xs text-gray-500">{user?.email}</p>
          </div>
          <button onClick={signOut} title="Sign out" aria-label="Sign out" className="nav-icon-btn">
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </>
  )
}

/** Playful's desktop navigation: a clay island floating down the left edge */
export function RailNav() {
  return (
    <aside className="pf-rail hidden md:flex">
      <NavList />
    </aside>
  )
}

/** Below the md breakpoint every theme uses this: a top bar and a slide-in drawer */
export function MobileNav() {
  const location = useLocation()
  const [open, setOpen] = useState(false)

  // Close the drawer on route change (state adjusted during render, not in an effect)
  const [prevPathname, setPrevPathname] = useState(location.pathname)
  if (prevPathname !== location.pathname) {
    setPrevPathname(location.pathname)
    setOpen(false)
  }

  // Lock body scroll while the drawer is open
  useEffect(() => {
    document.body.style.overflow = open ? 'hidden' : ''
    return () => { document.body.style.overflow = '' }
  }, [open])

  return (
    <div className="md:hidden">
      <div className="mobile-bar">
        <button onClick={() => setOpen(true)} aria-label="Open menu" className="nav-icon-btn">
          <Menu className="h-5 w-5" />
        </button>
        <Wordmark />
      </div>
      {open && <div className="fixed inset-0 z-30 bg-overlay" onClick={() => setOpen(false)} />}
      <aside className={cn('nav-drawer', open ? 'translate-x-0' : '-translate-x-full')} aria-hidden={!open} inert={!open}>
        <NavList onClose={() => setOpen(false)} />
      </aside>
    </div>
  )
}
