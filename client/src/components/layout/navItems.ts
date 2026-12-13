import {
  Database, HardDrive, Clock, LayoutDashboard, Settings, ArrowLeftRight,
  History, ShieldCheck, GitCompareArrows, KeyRound, Activity, type LucideIcon,
} from 'lucide-react'

export interface NavItem { to: string; icon: LucideIcon; label: string }
export interface NavGroup { title: string; items: NavItem[] }

export const NAV_GROUPS: NavGroup[] = [
  {
    title: 'Watch',
    items: [
      { to: '/dashboard', icon: LayoutDashboard, label: 'Overview' },
      { to: '/monitors', icon: Activity, label: 'Monitors' },
      { to: '/audit', icon: History, label: 'Activity log' },
    ],
  },
  {
    title: 'Databases',
    items: [
      { to: '/connections', icon: Database, label: 'Connections' },
      { to: '/backups', icon: HardDrive, label: 'Backups' },
      { to: '/db-access', icon: KeyRound, label: 'Database access' },
    ],
  },
  {
    title: 'Jobs',
    items: [
      { to: '/schedules', icon: Clock, label: 'Schedules' },
      { to: '/migrations', icon: ArrowLeftRight, label: 'Migrations' },
      { to: '/data-sync', icon: GitCompareArrows, label: 'Compare & sync' },
      // The old trigger-based Sync is hidden (its live change capture never worked); /sync redirects here
    ],
  },
]

/** Only shown when the signed-in user has the ADMIN role. */
export const ADMIN_GROUP: NavGroup = {
  title: 'Administration',
  items: [{ to: '/admin', icon: ShieldCheck, label: 'Super admin' }],
}

export const SETTINGS_ITEM: NavItem = { to: '/settings', icon: Settings, label: 'Settings' }
