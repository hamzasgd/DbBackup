import { create } from 'zustand'
import { persist } from 'zustand/middleware'

interface AlertsState {
  /** When the alerts were last opened, as a timestamp. Anything newer counts as new. */
  seenAt: number | null
  markSeen: (at: number) => void
}

/** Which alerts have been looked at. Kept per browser, like the theme. */
export const useAlertsStore = create<AlertsState>()(
  persist(
    (set) => ({ seenAt: null, markSeen: (seenAt) => set({ seenAt }) }),
    {
      name: 'dbbackup-alerts',
      merge: (saved, current) => {
        const at = (saved as Partial<AlertsState> | undefined)?.seenAt
        return { ...current, seenAt: typeof at === 'number' && Number.isFinite(at) ? at : null }
      },
    },
  ),
)
