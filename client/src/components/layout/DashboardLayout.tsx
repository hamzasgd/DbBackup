import { Outlet, useLocation } from 'react-router-dom'
import { cn } from '../../lib/utils'
import { useTheme } from '../../store/theme.store'
import { MobileNav, RailNav } from './Sidebar'
import { DockNav } from './DockNav'
import { TabsNav } from './TabsNav'
import { ErrorBoundary } from './ErrorBoundary'

// Where the page content sits depends on where the theme puts its navigation
const FRAME = {
  playful: { main: 'md:ml-[264px]', inner: 'max-w-[1400px] md:pt-7 md:pb-12' },
  obsidian: { main: '', inner: 'max-w-[1280px] md:pt-[88px] md:pb-36' },
  blocks: { main: '', inner: 'max-w-[1360px] md:pt-7 md:pb-14' },
} as const

export function DashboardLayout() {
  const theme = useTheme()
  const frame = FRAME[theme]
  const { pathname } = useLocation()
  return (
    <div className="min-h-screen">
      <MobileNav />
      {theme === 'playful' && <RailNav />}
      {theme === 'obsidian' && <DockNav />}
      {theme === 'blocks' && <TabsNav />}
      <main className={cn('min-w-0', frame.main)}>
        <div className={cn('mx-auto px-4 pb-10 pt-16 md:px-8', frame.inner)}>
          <ErrorBoundary resetKey={pathname}>
            <Outlet />
          </ErrorBoundary>
        </div>
      </main>
    </div>
  )
}
