import { useEffect, useRef, useState } from 'react'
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
  /** a backup is being put back into a database */
  | 'restoring'
  /** nothing to do and it is night */
  | 'sleeping'
  /** a backup failed, or the page itself fell over */
  | 'dizzy'
  /** a backup just went through */
  | 'cheering'

// Moods where the eyes are shut or drawn over, so there is no pupil to steer
const EYES_BUSY: Mood[] = ['sleeping', 'dizzy', 'cheering']

/*
 * Small things Disky does on its own between long stretches of its usual
 * idle motion: a hop, a wink, a look around. Each mood has its own set, so a
 * worried Disky fidgets and a happy one shows off. They are played one at a
 * time, in random order, with a pause in between.
 */
type Act =
  | 'wave' | 'hop' | 'spin' | 'tilt' | 'wink' | 'glance' | 'stretch'
  | 'shiver' | 'wipe' | 'startle' | 'think' | 'nod' | 'twitch' | 'mumble' | 'sway' | 'pump' | 'unspin'

/** How long each one takes, in milliseconds. Must match the animation in nav.css. */
const ACT_MS: Record<Act, number> = {
  wave: 2000, hop: 800, spin: 900, tilt: 1400, wink: 600, glance: 1600, stretch: 1000,
  shiver: 800, wipe: 1600, startle: 600, think: 2400, nod: 1000, twitch: 600, mumble: 1600, sway: 1800, pump: 1200, unspin: 1000,
}

const ACTS: Record<Mood, Act[]> = {
  happy: ['wave', 'hop', 'spin', 'tilt', 'wink', 'glance', 'stretch'],
  worried: ['glance', 'shiver', 'wipe', 'tilt'],
  alarmed: ['startle', 'glance', 'shiver'],
  working: ['think', 'nod', 'wipe', 'glance'],
  restoring: ['unspin', 'nod', 'glance', 'think'],
  sleeping: ['twitch', 'mumble', 'sway'],
  dizzy: ['shiver', 'sway', 'tilt'],
  cheering: ['spin', 'pump', 'stretch'],
}

// Shortest and longest rest between two acts
const REST_MIN = 2200
const REST_MAX = 6000

/**
 * The act Disky is in the middle of, if any. `greet` makes the first one a
 * wave, soon after it appears. Nothing plays while the tab is hidden or when
 * the person has asked for reduced motion.
 */
function useAct(mood: Mood, lively: boolean, greet: boolean): Act | null {
  const [state, setState] = useState<{ mood: Mood; act: Act | null }>({ mood, act: null })

  useEffect(() => {
    if (!lively || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const acts = ACTS[mood]
    let timer = 0
    let last: Act | null = null
    let first = greet && mood === 'happy'

    const rest = () => {
      timer = window.setTimeout(play, first ? 500 : REST_MIN + Math.random() * (REST_MAX - REST_MIN))
    }
    const play = () => {
      if (document.hidden) return rest()
      // never the same one twice in a row
      const choices = acts.filter((a) => a !== last)
      const act = first ? 'wave' : choices[Math.floor(Math.random() * choices.length)]
      first = false
      last = act
      setState({ mood, act })
      timer = window.setTimeout(() => {
        setState({ mood, act: null })
        rest()
      }, ACT_MS[act])
    }
    rest()
    return () => window.clearTimeout(timer)
  }, [mood, lively, greet])

  // An act left over from the previous mood is dropped at once, not when its timer ends
  return state.mood === mood ? state.act : null
}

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
  // The tiny Disky in the wordmark keeps still; it is a logo there, not a character
  const lively = size >= 80
  const act = useAct(mood, lively, wave)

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
      className={cn('disky', `disky-${mood}`, color !== 'mint' && `disky-c-${color}`, !lively && wave && mood === 'happy' && 'disky-wave', act && `disky-act-${act}`, className)}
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
      {(mood === 'working' || mood === 'restoring') && <div className="disky-led" />}
      {mood === 'restoring' && <div className="disky-rewind"><i /><i /></div>}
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
