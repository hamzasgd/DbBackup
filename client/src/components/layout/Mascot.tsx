import { useEffect, useRef } from 'react'
import { cn } from '../../lib/utils'
import { useDiskyStore } from '../../store/disky.store'

export type Mood =
  | 'happy'
  /** something wants a look */
  | 'worried'
  /** a database is unreachable */
  | 'alarmed'
  /** a backup is being written right now */
  | 'working'
  /** nothing to do and it is night */
  | 'sleeping'
  /** a backup failed, or the page itself fell over */
  | 'dizzy'
  /** a backup just went through */
  | 'cheering'

// Moods where the eyes are shut or drawn over, so there is no pupil to steer
const EYES_BUSY: Mood[] = ['sleeping', 'dizzy', 'cheering']

/**
 * Disky, a floppy disk with opinions. Its eyes follow the pointer and its face
 * says how the backups are doing, so the mood is information, not decoration.
 * What it wears is the person's choice in Settings and means nothing.
 */
export function Mascot({ size = 260, mood = 'happy', wave = false, className }: {
  /** Width in pixels; everything else scales with it */
  size?: number
  mood?: Mood
  wave?: boolean
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const color = useDiskyStore((s) => s.color)
  const hat = useDiskyStore((s) => s.hat)
  const glasses = useDiskyStore((s) => s.glasses)
  const tracking = !EYES_BUSY.includes(mood)

  useEffect(() => {
    const pupils = () => ref.current?.querySelectorAll<HTMLElement>('.disky-pupil') ?? []
    if (!tracking) {
      pupils().forEach((pupil) => { pupil.style.transform = '' })
      return
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let frame = 0
    const onMove = (e: MouseEvent) => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        pupils().forEach((pupil) => {
          const r = pupil.parentElement!.getBoundingClientRect()
          const angle = Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2))
          pupil.style.transform = `translate(${Math.cos(angle) * 0.5}em, ${Math.sin(angle) * 0.6}em)`
        })
      })
    }
    window.addEventListener('mousemove', onMove, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('mousemove', onMove)
    }
  }, [tracking])

  return (
    <div
      ref={ref}
      className={cn('disky', `disky-${mood}`, color !== 'mint' && `disky-c-${color}`, wave && mood === 'happy' && 'disky-wave', className)}
      style={{ fontSize: size / 13 }}
      aria-hidden
    >
      <div className="disky-shadow" />
      {mood === 'cheering' && (
        <div className="disky-confetti">{Array.from({ length: 10 }, (_, i) => <i key={i} />)}</div>
      )}
      <div className="disky-arm l" />
      <div className="disky-arm r" />
      <div className="disky-body" />
      <div className="disky-slot" />
      {mood === 'working' && <div className="disky-led" />}
      <div className="disky-eye l"><i className="disky-pupil" /></div>
      <div className="disky-eye r"><i className="disky-pupil" /></div>
      <div className="disky-cheek l" />
      <div className="disky-cheek r" />
      <div className="disky-mouth" />
      {glasses !== 'none' && <div className={`disky-specs disky-specs-${glasses}`} />}
      {hat !== 'none' && <div className={`disky-hat disky-hat-${hat}`} />}
      <div className="disky-drop" />
      {mood === 'sleeping' && <div className="disky-zzz"><b>z</b><b>z</b><b>z</b></div>}
      {mood === 'dizzy' && <div className="disky-stars"><i /><i /><i /></div>}
    </div>
  )
}
