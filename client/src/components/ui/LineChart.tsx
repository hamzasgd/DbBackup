import { useState } from 'react'
import { cn } from '../../lib/utils'

export interface ChartPoint { at: string; value: number | null; min?: number | null; max?: number | null }

/** A small line with no axes, for tables and cards */
export function Sparkline({ points, warnAt, critAt, className }: {
  points: ChartPoint[]; warnAt?: number | null; critAt?: number | null; className?: string
}) {
  const vals = points.map((p) => p.value).filter((v): v is number => v !== null)
  if (vals.length < 2) return <div className={cn('h-6 w-24', className)} />
  const w = 96
  const h = 24
  const top = Math.max(...vals, 1)
  const path = linePath(points, (i) => (i / (points.length - 1)) * w, (v) => h - 2 - (v / top) * (h - 4))
  const last = vals[vals.length - 1]
  const stroke = critAt != null && last >= critAt ? 'var(--color-red-500)' : warnAt != null && last >= warnAt ? 'var(--color-amber-500)' : 'var(--color-brand-600)'
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={cn('h-6 w-24', className)} preserveAspectRatio="none" aria-hidden>
      <path d={path} fill="none" stroke={stroke} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function linePath(points: ChartPoint[], x: (i: number) => number, y: (v: number) => number): string {
  let d = ''
  let pen = false
  points.forEach((p, i) => {
    if (p.value === null) { pen = false; return }
    d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`
    pen = true
  })
  return d
}

/** A line over time with the warning and critical levels drawn across, and the value under the pointer */
export function LineChart({ points, warnAt, critAt, format, height = 220 }: {
  points: ChartPoint[]
  warnAt?: number | null
  critAt?: number | null
  format: (v: number | null) => string
  height?: number
}) {
  const [hover, setHover] = useState<number | null>(null)
  const w = 720
  const h = height
  const pad = { l: 48, r: 12, t: 12, b: 24 }
  const vals = points.flatMap((p) => [p.value, p.max ?? null]).filter((v): v is number => v !== null)
  if (!vals.length) {
    return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>No readings in this range yet</div>
  }
  const top = Math.max(...vals, warnAt ?? 0, critAt ?? 0) * 1.1 || 1
  const x = (i: number) => pad.l + (points.length > 1 ? (i / (points.length - 1)) * (w - pad.l - pad.r) : (w - pad.l - pad.r) / 2)
  const y = (v: number) => pad.t + (1 - v / top) * (h - pad.t - pad.b)
  const ticks = [0, top / 2, top]
  const first = new Date(points[0].at)
  const last = new Date(points[points.length - 1].at)
  const sameDay = last.getTime() - first.getTime() < 86_400_000
  const when = (d: Date) => (sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString())
  const band = points.some((p) => p.min != null && p.max != null && p.min !== p.max)
    ? points.map((p, i) => (p.max != null ? `${i === 0 ? 'M' : 'L'}${x(i)},${y(p.max)}` : '')).join('')
      + [...points].reverse().map((p, j) => (p.min != null ? `L${x(points.length - 1 - j)},${y(p.min)}` : '')).join('') + 'Z'
    : null
  const hp = hover !== null ? points[hover] : null

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="w-full"
        style={{ height }}
        preserveAspectRatio="none"
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          const px = ((e.clientX - r.left) / r.width) * w
          const i = Math.round(((px - pad.l) / (w - pad.l - pad.r)) * (points.length - 1))
          setHover(Math.max(0, Math.min(points.length - 1, i)))
        }}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={w - pad.r} y1={y(t)} y2={y(t)} stroke="var(--color-gray-100)" />
            <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" fontSize={10} fill="var(--color-gray-500)">{format(t)}</text>
          </g>
        ))}
        {warnAt != null && warnAt <= top && (
          <line x1={pad.l} x2={w - pad.r} y1={y(warnAt)} y2={y(warnAt)} stroke="var(--color-amber-500)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
        )}
        {critAt != null && critAt <= top && (
          <line x1={pad.l} x2={w - pad.r} y1={y(critAt)} y2={y(critAt)} stroke="var(--color-red-500)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
        )}
        {band && <path d={band} fill="var(--color-brand-600)" opacity={0.08} />}
        <path d={linePath(points, x, y)} fill="none" stroke="var(--color-brand-600)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        {hp && hp.value !== null && (
          <>
            <line x1={x(hover!)} x2={x(hover!)} y1={pad.t} y2={h - pad.b} stroke="var(--color-gray-300)" vectorEffect="non-scaling-stroke" />
            <circle cx={x(hover!)} cy={y(hp.value)} r={3} fill="var(--color-brand-600)" />
          </>
        )}
        <text x={pad.l} y={h - 6} fontSize={10} fill="var(--color-gray-500)">{when(first)}</text>
        <text x={w - pad.r} y={h - 6} fontSize={10} fill="var(--color-gray-500)" textAnchor="end">{when(last)}</text>
      </svg>
      {hp && (
        <div className="absolute top-1 right-2 rounded-md border border-gray-200 bg-surface-solid px-2 py-1 text-xs text-gray-700 figure">
          <span className="font-medium">{format(hp.value)}</span>
          {hp.max != null && hp.min != null && hp.max !== hp.min && <span className="text-gray-400"> ({format(hp.min)}–{format(hp.max)})</span>}
          <span className="ml-2 text-gray-400">{new Date(hp.at).toLocaleString()}</span>
        </div>
      )}
    </div>
  )
}
