import { Check, Volume2 } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/Card'
import { THEMES, useThemeStore } from '../../store/theme.store'
import { DISKY_COLORS, DISKY_GLASSES, DISKY_HATS, useDiskyStore } from '../../store/disky.store'
import { Mascot } from '../../components/layout/Mascot'
import { Button } from '../../components/ui/Button'
import { playSound } from '../../lib/sounds'
import { cn } from '../../lib/utils'

const CHIP = 'px-3 py-1.5 rounded-full text-xs font-medium border transition-colors'
const chip = (on: boolean) => cn(CHIP, on ? 'bg-ink text-on-ink border-ink' : 'bg-surface text-gray-600 border-gray-200 hover:border-gray-300')

/** Pick how the app looks. Applies at once and is remembered in this browser. */
export function AppearanceTab() {
  const { theme, setTheme } = useThemeStore()
  const disky = useDiskyStore()
  return (
    <div className="max-w-4xl space-y-6">
    <Card>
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

    <Card>
      <CardHeader><CardTitle>Disky</CardTitle></CardHeader>
      <CardContent>
        <p className="text-sm text-gray-600">
          Dress up the little disk that watches your backups. It only changes how Disky looks, never what its face is telling you.
          {theme !== 'playful' && ' Disky lives in the Playful theme, so you will see this there.'}
        </p>
        <div className="mt-5 flex flex-wrap items-center gap-x-10 gap-y-6">
          <div className="grid w-[190px] flex-none place-items-center pt-10">
            <Mascot size={150} wave />
          </div>
          <div className="min-w-0 flex-1 basis-72 space-y-5">
            <div>
              <p className="text-sm font-medium text-gray-700">Colour</p>
              <div className="mt-2 flex flex-wrap gap-2.5" role="radiogroup" aria-label="Disky's colour">
                {DISKY_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="radio"
                    aria-checked={disky.color === c.id}
                    aria-label={c.name}
                    title={c.name}
                    onClick={() => disky.set({ color: c.id })}
                    className={cn('disky-color', disky.color === c.id && 'is-on')}
                    style={{ background: c.swatch }}
                  />
                ))}
              </div>
            </div>
            <div>
              <p className="text-sm font-medium text-gray-700">Hat</p>
              <div className="mt-2 flex flex-wrap gap-2" role="radiogroup" aria-label="Disky's hat">
                {DISKY_HATS.map((h) => (
                  <button key={h.id} type="button" role="radio" aria-checked={disky.hat === h.id} onClick={() => disky.set({ hat: h.id })} className={chip(disky.hat === h.id)}>{h.name}</button>
                ))}
              </div>
            </div>
            <div>
              <p className="text-sm font-medium text-gray-700">Glasses</p>
              <div className="mt-2 flex flex-wrap gap-2" role="radiogroup" aria-label="Disky's glasses">
                {DISKY_GLASSES.map((g) => (
                  <button key={g.id} type="button" role="radio" aria-checked={disky.glasses === g.id} onClick={() => disky.set({ glasses: g.id })} className={chip(disky.glasses === g.id)}>{g.name}</button>
                ))}
              </div>
            </div>
            <div className="border-t pt-4">
              <label className="flex cursor-pointer items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1 rounded"
                  checked={disky.sound}
                  onChange={(e) => {
                    disky.set({ sound: e.target.checked })
                    if (e.target.checked) playSound('pop', true)
                  }}
                />
                <span>
                  <span className="block text-sm font-medium text-gray-700">Sounds</span>
                  <span className="block text-sm text-gray-600">A small pop when something goes through, a soft boop when it does not, and a little tune when a backup lands. Playful theme only. Off unless you switch it on.</span>
                </span>
              </label>
              <Button variant="outline" size="sm" className="mt-3" onClick={() => playSound('cheer', true)}>
                <Volume2 className="h-4 w-4" />Play a sample
              </Button>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
    </div>
  )
}
