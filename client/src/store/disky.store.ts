import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export const DISKY_COLORS = [
  { id: 'mint', name: 'Mint', swatch: '#42cfae' },
  { id: 'pink', name: 'Pink', swatch: '#f77fa6' },
  { id: 'violet', name: 'Violet', swatch: '#8f72f5' },
  { id: 'sky', name: 'Sky', swatch: '#4aa8f0' },
  { id: 'sun', name: 'Sun', swatch: '#ffb938' },
] as const
export const DISKY_HATS = [
  { id: 'none', name: 'No hat' },
  { id: 'cap', name: 'Cap' },
  { id: 'party', name: 'Party hat' },
  { id: 'crown', name: 'Crown' },
  { id: 'beanie', name: 'Beanie' },
] as const
export const DISKY_GLASSES = [
  { id: 'none', name: 'No glasses' },
  { id: 'round', name: 'Round' },
  { id: 'shades', name: 'Shades' },
] as const

export type DiskyColor = (typeof DISKY_COLORS)[number]['id']
export type DiskyHat = (typeof DISKY_HATS)[number]['id']
export type DiskyGlasses = (typeof DISKY_GLASSES)[number]['id']

export interface DiskyLook {
  color: DiskyColor
  hat: DiskyHat
  glasses: DiskyGlasses
  /** Small sounds when things finish or fail. Off unless switched on. */
  sound: boolean
}

const DEFAULT_LOOK: DiskyLook = { color: 'mint', hat: 'none', glasses: 'none', sound: false }

const oneOf = <T extends string>(list: readonly { id: T }[], v: unknown, fallback: T): T =>
  list.some((x) => x.id === v) ? (v as T) : fallback

interface DiskyState extends DiskyLook {
  set: (look: Partial<DiskyLook>) => void
}

/** How Disky is dressed and whether it makes noise. A preference of this browser, like the theme. */
export const useDiskyStore = create<DiskyState>()(
  persist(
    (set) => ({ ...DEFAULT_LOOK, set: (look) => set(look) }),
    {
      name: 'dbbackup-disky',
      // Anything unknown (an outfit that was removed, a hand-edited entry) falls back to the default
      merge: (saved, current) => {
        const s = (saved ?? {}) as Partial<DiskyLook>
        return {
          ...current,
          color: oneOf(DISKY_COLORS, s.color, DEFAULT_LOOK.color),
          hat: oneOf(DISKY_HATS, s.hat, DEFAULT_LOOK.hat),
          glasses: oneOf(DISKY_GLASSES, s.glasses, DEFAULT_LOOK.glasses),
          sound: s.sound === true,
        }
      },
    },
  ),
)
