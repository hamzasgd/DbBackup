import { useNavigate } from 'react-router-dom'
import { useAuthStore } from '../../store/auth.store'
import { authApi } from '../../services/auth.service'
import { toast } from '../../store/toast.store'
import { queryClient } from '../../lib/queryClient'
import { ADMIN_GROUP, NAV_GROUPS, SETTINGS_ITEM, type NavGroup, type NavItem } from './navItems'

/** What every navigation layout needs: the groups this user may see, and signing out. */
export function useNav() {
  const { user, logout } = useAuthStore()
  const navigate = useNavigate()

  const groups: NavGroup[] = user?.role === 'ADMIN' ? [...NAV_GROUPS, ADMIN_GROUP] : NAV_GROUPS
  const items: NavItem[] = [...groups.flatMap((g) => g.items), SETTINGS_ITEM]

  const signOut = async () => {
    try {
      await authApi.logout()
    } catch { /* ignore */ }
    queryClient.clear()
    logout()
    navigate('/login')
    toast.success('Signed out')
  }

  return { user, groups, items, signOut }
}
