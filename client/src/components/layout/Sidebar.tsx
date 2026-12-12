import { NavLink, useNavigate, useLocation } from 'react-router-dom'
import {
  Database, HardDrive, Clock, LayoutDashboard,
  LogOut, Settings, ChevronRight, ArrowLeftRight, Menu, X, History, ShieldCheck, GitCompareArrows, KeyRound, Activity,
} from 'lucide-react'
import { useState, useEffect } from 'react'
import { useAuthStore } from '../../store/auth.store'
import { authApi } from '../../services/auth.service'
import { toast } from '../../store/toast.store'
import { cn } from '../../lib/utils'
import { queryClient } from '../../lib/queryClient'

const navGroups: { title: string; items: { to: string; icon: React.ElementType; label: string }[] }[] = [
  {
    title: 'Overview',
    items: [
      { to: '/dashboard', icon: LayoutDashboard, label: 'Dashboard' },
      { to: '/monitors', icon: Activity, label: 'Monitors' },
      { to: '/audit', icon: History, label: 'Activity Logs' },
    ],
  },
  {
    title: 'Data',
    items: [
      { to: '/connections', icon: Database, label: 'Connections' },
      { to: '/backups', icon: HardDrive, label: 'Backups' },
      { to: '/db-access', icon: KeyRound, label: 'Database access' },
    ],
  },
  {
    title: 'Automation',
    items: [
      { to: '/schedules', icon: Clock, label: 'Schedules' },
      { to: '/migrations', icon: ArrowLeftRight, label: 'Migrations' },
      { to: '/data-sync', icon: GitCompareArrows, label: 'Compare & Sync' },
      // The old trigger-based Sync is hidden (its live change capture never worked); /sync redirects here
    ],
  },
  {
    title: 'Account',
    items: [
      { to: '/settings', icon: Settings, label: 'Settings' },
    ],
  },
]

// Only shown when the signed-in user has the ADMIN role.
const adminGroup = {
  title: 'Administration',
  items: [
    { to: '/admin', icon: ShieldCheck, label: 'Super Admin' },
  ],
}

export function Sidebar() {
  const { user, logout } = useAuthStore()
  const navigate = useNavigate()
  const location = useLocation()
  const [mobileOpen, setMobileOpen] = useState(false)
  const isAdmin = user?.role === 'ADMIN'

  // Close mobile sidebar on route change (state adjusted during render, not in an effect)
  const [prevPathname, setPrevPathname] = useState(location.pathname)
  if (prevPathname !== location.pathname) {
    setPrevPathname(location.pathname)
    setMobileOpen(false)
  }

  // Lock body scroll when mobile sidebar is open
  useEffect(() => {
    if (mobileOpen) document.body.style.overflow = 'hidden'
    else document.body.style.overflow = ''
    return () => { document.body.style.overflow = '' }
  }, [mobileOpen])

  const handleLogout = async () => {
    try {
      await authApi.logout()
    } catch { /* ignore */ }
    queryClient.clear()
    logout()
    navigate('/login')
    toast.success('Logged out successfully')
  }

  const sidebarContent = (
    <>
      {/* Logo */}
      <div className="px-6 py-5 border-b border-gray-800">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="bg-blue-600 rounded-lg p-1.5">
              <HardDrive className="h-5 w-5 text-white" />
            </div>
            <span className="text-white font-bold text-lg tracking-tight">DbBackup</span>
          </div>
          <button
            onClick={() => setMobileOpen(false)}
            className="md:hidden p-1.5 text-gray-400 hover:text-white hover:bg-gray-800 rounded-lg transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* Nav */}
      <nav className="flex-1 px-3 py-4 space-y-0.5 overflow-y-auto">
        {(isAdmin ? [...navGroups, adminGroup] : navGroups).map((group) => (
          <div key={group.title} className="mb-3 last:mb-0">
            <p className="px-3 mb-1 text-[10px] font-semibold uppercase tracking-widest text-gray-600">{group.title}</p>
            <div className="space-y-0.5">
        {group.items.map(({ to, icon: Icon, label }) => (
          <NavLink
            key={to}
            to={to}
            className={({ isActive }) =>
              cn(
                'flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors group',
                isActive
                  ? 'bg-blue-600 text-white'
                  : 'text-gray-400 hover:text-white hover:bg-gray-800'
              )
            }
          >
            {({ isActive }) => (
              <>
                <Icon className="h-4 w-4 shrink-0" />
                <span className="flex-1">{label}</span>
                {isActive && <ChevronRight className="h-3 w-3" />}
              </>
            )}
          </NavLink>
        ))}
            </div>
          </div>
        ))}
      </nav>

      {/* User */}
      <div className="px-3 pb-4 border-t border-gray-800 pt-4">
        <div className="flex items-center gap-3 px-3 py-2 mb-1">
          <div className="bg-gray-700 rounded-full w-8 h-8 flex items-center justify-center shrink-0">
            <span className="text-gray-200 text-xs font-semibold">
              {user?.name?.charAt(0).toUpperCase()}
            </span>
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-white text-sm font-medium truncate">{user?.name}</p>
            <p className="text-gray-400 text-xs truncate">{user?.email}</p>
          </div>
        </div>
        <button
          onClick={handleLogout}
          className="w-full flex items-center gap-3 px-3 py-2 text-gray-400 hover:text-white hover:bg-gray-800 rounded-lg text-sm transition-colors"
        >
          <LogOut className="h-4 w-4" />
          <span>Log out</span>
        </button>
      </div>
    </>
  )

  return (
    <>
      {/* Mobile hamburger button */}
      <button
        onClick={() => setMobileOpen(true)}
        className="md:hidden fixed top-4 left-4 z-20 p-2 bg-gray-900 text-white rounded-lg shadow-lg hover:bg-gray-800 transition-colors"
        aria-label="Open menu"
      >
        <Menu className="h-5 w-5" />
      </button>

      {/* Mobile overlay */}
      {mobileOpen && (
        <div
          className="md:hidden fixed inset-0 z-30 bg-black/50 backdrop-blur-sm"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Mobile sidebar */}
      <aside
        className={cn(
          'md:hidden fixed left-0 top-0 h-full w-64 bg-gray-900 flex flex-col z-40 transition-transform duration-300 ease-in-out',
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        )}
      >
        {sidebarContent}
      </aside>

      {/* Desktop sidebar */}
      <aside className="hidden md:flex fixed left-0 top-0 h-full w-64 bg-gray-900 flex-col z-10">
        {sidebarContent}
      </aside>
    </>
  )
}
