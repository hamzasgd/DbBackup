import { Outlet, useLocation } from 'react-router-dom'
import { cn } from '../../lib/utils'
import { useTheme } from '../../store/theme.store'
import { MobileNav, RailNav } from './Sidebar'
import { DockNav } from './DockNav'
import { TabsNav } from './TabsNav'
import { ErrorBoundary } from './ErrorBoundary'
import { AlertsBubble } from './AlertsBubble'

// Where the page content sits depends on where the theme puts its navigation.
// The bottom padding leaves room for the alerts bubble in the corner.
const FRAME = {
  playful: { main: 'md:ml-[264px]', inner: 'max-w-[1400px] md:pt-7 md:pb-24' },
  obsidian: { main: '', inner: 'max-w-[1280px] md:pt-[88px] md:pb-36' },
  blocks: { main: '', inner: 'max-w-[1360px] md:pt-7 md:pb-24' },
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
        <div className={cn('mx-auto px-4 pb-24 pt-16 md:px-8', frame.inner)}>
          <ErrorBoundary resetKey={pathname}>
            <Outlet />
          </ErrorBoundary>
        </div>
      </main>
      <AlertsBubble />
    </div>
  )
}
