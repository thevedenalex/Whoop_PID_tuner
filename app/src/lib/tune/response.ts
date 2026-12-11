import type { LogMetrics } from '../analyze/metrics'
import type { SharpnessProfile } from './engine'

export const goals = { sharp: 'Точность и резкость', race: 'Гоночный баланс', soft: 'Плавность' }

export function summarizeResponse(m: LogMetrics) {
  const [r, p] = m.axes.map(a => a.tracking)
  if (!r || !p || Math.min(r.windows, p.windows) < 8) return null
  return {
    error: (r.directPct + p.directPct) / 2,
    ripple: (r.rippleDps + p.rippleDps) / 2,
    shift: (Math.abs(r.offsetMs) + Math.abs(p.offsetMs)) / 2,
    gainError: 50 * (Math.abs(r.gain - 1) + Math.abs(p.gain - 1)),
    windows: r.windows + '/' + p.windows,
  }
}

export type ResponseStats = NonNullable<ReturnType<typeof summarizeResponse>>

// Relative weights and scales are heuristics, not firmware limits.
export function responseScore(s: ResponseStats, profile: SharpnessProfile) {
  const [error, shift, ripple, gain] = {
    sharp: [0.5, 0.3, 0.05, 0.15],
    race: [0.4, 0.2, 0.2, 0.2],
    soft: [0.2, 0.05, 0.6, 0.15],
  }[profile]
  const loss = error * s.error / 30 + shift * s.shift / 6 + ripple * s.ripple / 6 + gain * s.gainError / 12
  return Math.round(1000 / (1 + loss)) / 10
}
