import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type ThemeId = 'playful' | 'obsidian' | 'blocks'

export const THEMES: { id: ThemeId; name: string; blurb: string }[] = [
  { id: 'playful', name: 'Playful', blurb: 'Soft clay panels, a rounded typeface, and Disky keeping an eye on things.' },
  { id: 'obsidian', name: 'Dark premium', blurb: 'Dark glass over slow coloured light, with a dock at the bottom of the screen.' },
  { id: 'blocks', name: 'Rangeen', blurb: 'Thick outlines, hard shadows and loud colour, with folder tabs across the top.' },
]

export const DEFAULT_THEME: ThemeId = 'playful'

const isTheme = (v: unknown): v is ThemeId => THEMES.some((t) => t.id === v)

interface ThemeState {
  theme: ThemeId
  setTheme: (theme: ThemeId) => void
}

/** The look of the app. A preference of this browser, not of the account. */
export const useThemeStore = create<ThemeState>()(
  persist(
    (set) => ({
      theme: DEFAULT_THEME,
      setTheme: (theme) => set({ theme }),
    }),
    {
      name: 'dbbackup-theme',
      // An unknown value (a theme that was removed, a hand-edited entry) falls back to the default
      merge: (saved, current) => {
        const theme = (saved as Partial<ThemeState> | undefined)?.theme
        return { ...current, theme: isTheme(theme) ? theme : DEFAULT_THEME }
      },
    },
  ),
)

export const useTheme = () => useThemeStore((s) => s.theme)

/** Keep <html data-theme> in step with the store. Called once, before the first render. */
export function bindThemeToDocument() {
  const apply = (theme: ThemeId) => { document.documentElement.dataset.theme = theme }
  apply(useThemeStore.getState().theme)
  useThemeStore.subscribe((s) => apply(s.theme))
}
