import { cn } from '../../lib/utils'
import { type ReactNode } from 'react'

interface CardProps {
  className?: string
  children: ReactNode
}

/** A panel. What it is made of (clay, glass, outlined block) comes from the theme: see .card in theme/themes.css */
export function Card({ className, children }: CardProps) {
  return (
    <div className={cn('card', className)}>
      {children}
    </div>
  )
}

export function CardHeader({ className, children }: CardProps) {
  return (
    <div className={cn('px-6 py-3 border-b border-gray-200 flex items-center justify-between gap-3', className)}>
      {children}
    </div>
  )
}

export function CardTitle({ className, children }: CardProps) {
  return <h3 className={cn('text-sm font-semibold text-gray-900', className)}>{children}</h3>
}

export function CardContent({ className, children }: CardProps) {
  return <div className={cn('px-6 py-4', className)}>{children}</div>
}
