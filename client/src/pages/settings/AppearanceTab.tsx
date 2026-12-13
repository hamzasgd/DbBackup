import { Check } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/Card'
import { THEMES, useThemeStore } from '../../store/theme.store'
import { cn } from '../../lib/utils'

/** Pick how the app looks. Applies at once and is remembered in this browser. */
export function AppearanceTab() {
  const { theme, setTheme } = useThemeStore()
  return (
    <Card className="max-w-4xl">
      <CardHeader><CardTitle>Theme</CardTitle></CardHeader>
      <CardContent>
        <p className="text-sm text-gray-600">
          The same pages and the same figures, drawn three ways. Your choice is kept in this browser, so another device can use a different one.
        </p>
        <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-3" role="radiogroup" aria-label="Theme">
          {THEMES.map((t) => {
            const on = t.id === theme
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setTheme(t.id)}
                className={cn('theme-pick', on && 'is-on')}
              >
                {/* A thumbnail in that theme's own colours, whatever theme is on now */}
                <span className={cn('theme-swatch', `theme-swatch-${t.id}`)} aria-hidden>
                  <i className="sw-nav" /><i className="sw-a" /><i className="sw-b" /><i className="sw-c" />
                </span>
                <span className="mt-3 flex items-center gap-2 text-sm font-semibold text-gray-900">
                  {t.name}
                  {on && <span className="theme-pick-tick"><Check className="h-3 w-3" strokeWidth={3} aria-hidden /></span>}
                </span>
                <span className="mt-1 block text-xs text-gray-500">{t.blurb}</span>
              </button>
            )
          })}
        </div>
      </CardContent>
    </Card>
  )
}
