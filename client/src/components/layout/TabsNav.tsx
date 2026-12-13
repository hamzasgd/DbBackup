import { NavLink } from 'react-router-dom'
import { LogOut } from 'lucide-react'
import { cn } from '../../lib/utils'
import { useNav } from './useNav'
import { Wordmark } from './Wordmark'

// Each tab keeps its colour wherever it sits, so a page is found by colour as well as by name
const TAB_COLOURS: { bg: string; ink?: string }[] = [
  { bg: '#2b4bff', ink: '#fff' },
  { bg: '#ffd23f' },
  { bg: '#19d3a2' },
  { bg: '#ff5a3c' },
  { bg: '#b79cff' },
]

/** Blocks' desktop navigation: coloured folder tabs standing on a thick rule */
export function TabsNav() {
  const { user, items, signOut } = useNav()
  return (
    <header className="bk-head hidden md:flex">
      <Wordmark />
      <nav className="bk-tabs" aria-label="Main">
        {items.map(({ to, icon: Icon, label }, i) => {
          const colour = TAB_COLOURS[i % TAB_COLOURS.length]
          return (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) => cn('bk-tab', isActive && 'is-active')}
              style={{ '--tab': colour.bg, '--tab-ink': colour.ink ?? '#111' } as React.CSSProperties}
            >
              <Icon aria-hidden />{label}
            </NavLink>
          )
        })}
      </nav>
      <div className="bk-acct">
        <span title={user?.email}>{user?.name}</span>
        <button onClick={signOut} title="Sign out" aria-label="Sign out"><LogOut className="h-4 w-4" /></button>
      </div>
    </header>
  )
}
