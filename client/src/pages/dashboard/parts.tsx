import { useEffect, useLayoutEffect, useRef } from 'react'
import { cn } from '../../lib/utils'
import { useNow } from '../../hooks/useNow'
import type { Issue } from './useOverview'

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** A figure that counts up to its value, and from the old value to the new one when it changes */
export function CountUp({ value, decimals = 0, duration = 1100 }: { value: number; decimals?: number; duration?: number }) {
  const ref = useRef<HTMLSpanElement>(null)
  const shown = useRef(0)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (reducedMotion()) {
      shown.current = value
      el.textContent = value.toFixed(decimals)
      return
    }
    const from = shown.current
    const t0 = performance.now()
    let frame = 0
    const step = (t: number) => {
      // a frame can carry a timestamp from just before t0, which would count below the start
      const p = Math.min(1, Math.max(0, (t - t0) / duration))
      const eased = 1 - Math.pow(1 - p, 3)
      shown.current = from + (value - from) * eased
      el.textContent = shown.current.toFixed(decimals)
      if (p < 1) frame = requestAnimationFrame(step)
    }
    el.textContent = from.toFixed(decimals)
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [value, decimals, duration])

  return <span ref={ref} aria-label={value.toFixed(decimals)} />
}

const two = (n: number) => String(n).padStart(2, '0')

/** Time left until `to`, ticking every second. `short` drops the hours while under one. */
export function Countdown({ to, short = false }: { to: string; short?: boolean }) {
  const now = useNow(1000)
  const s = Math.max(0, Math.floor((new Date(to).getTime() - now) / 1000))
  if (s === 0) return <>now</>
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const clock = short && d === 0 && h === 0 ? `${two(m)}:${two(s % 60)}` : `${two(h)}:${two(m)}:${two(s % 60)}`
  return <time dateTime={to} style={{ fontVariantNumeric: 'tabular-nums' }}>{d > 0 ? `${d}d ${clock}` : clock}</time>
}

/** Leans towards the pointer. Purely a flourish, so it does nothing for people who ask for less motion. */
export function Tilt({ className, children, max = 6, style }: {
  className?: string
  children: React.ReactNode
  max?: number
  style?: React.CSSProperties
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el || reducedMotion()) return
    const onMove = (e: MouseEvent) => {
      const r = el.getBoundingClientRect()
      const x = (e.clientX - r.left) / r.width - 0.5
      const y = (e.clientY - r.top) / r.height - 0.5
      el.style.transform = `perspective(900px) rotateY(${x * max}deg) rotateX(${-y * max}deg) translateY(-4px)`
    }
    const onLeave = () => { el.style.transform = '' }
    el.addEventListener('mousemove', onMove)
    el.addEventListener('mouseleave', onLeave)
    return () => {
      el.removeEventListener('mousemove', onMove)
      el.removeEventListener('mouseleave', onLeave)
    }
  }, [max])

  return <div ref={ref} className={cn('tilt', className)} style={style}>{children}</div>
}

/** An issue as a sentence with the database's name picked out */
export function IssueText({ issue }: { issue: Issue }) {
  return <>{issue.lead}{issue.name && <b>{issue.name}</b>}{issue.tail}</>
}
