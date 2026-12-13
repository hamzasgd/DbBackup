import { useDiskyStore } from '../store/disky.store'
import { useThemeStore } from '../store/theme.store'

/*
 * Disky's sounds, made on the spot with Web Audio so there are no files to
 * ship. They are short and quiet on purpose, and play only in the Playful
 * theme with the sound setting switched on.
 */

export type SoundId = 'pop' | 'boop' | 'cheer'

let ctx: AudioContext | null = null

/** One note that glides from one pitch to another and fades out */
function note(ac: AudioContext, from: number, to: number, at: number, length: number, volume = 0.09) {
  const osc = ac.createOscillator()
  const gain = ac.createGain()
  const t = ac.currentTime + at
  osc.type = 'sine'
  osc.frequency.setValueAtTime(from, t)
  osc.frequency.exponentialRampToValueAtTime(to, t + length)
  gain.gain.setValueAtTime(0.0001, t)
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.012)
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length)
  osc.connect(gain).connect(ac.destination)
  osc.start(t)
  osc.stop(t + length + 0.02)
}

const SCORES: Record<SoundId, (ac: AudioContext) => void> = {
  // something went through: a quick upward pop
  pop: (ac) => note(ac, 520, 900, 0, 0.1),
  // something went wrong: a soft downward boop, never a buzzer
  boop: (ac) => note(ac, 300, 170, 0, 0.24, 0.1),
  // a backup landed: three rising notes
  cheer: (ac) => { note(ac, 523, 523, 0, 0.11); note(ac, 659, 659, 0.1, 0.11); note(ac, 784, 1046, 0.2, 0.2) },
}

/**
 * Play one of Disky's sounds. Does nothing unless the sound setting is on and
 * the Playful theme is showing; `force` is for the sample button in Settings.
 */
export function playSound(id: SoundId, force = false) {
  if (!force && !(useDiskyStore.getState().sound && useThemeStore.getState().theme === 'playful')) return
  try {
    ctx ??= new AudioContext()
    // A browser keeps audio suspended until the person has interacted with the page
    if (ctx.state === 'suspended') void ctx.resume()
    SCORES[id](ctx)
  } catch {
    // No audio device, or the browser refused: a missing sound is not an error worth showing
  }
}
