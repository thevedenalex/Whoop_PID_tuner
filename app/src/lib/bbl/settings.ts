// Извлечение фактических настроек PID/фильтров из H-заголовков blackbox-лога.
// Betaflight пишет их при начале записи (rollPID/pitchPID/yawPID, фильтры, TPA, FF и т.д.),
// поэтому по логу можно восстановить конфигурацию, на которой он был записан.
import type { BblHeaders } from './types'

export interface AxisPidVals {
  p: number
  i: number
  d: number
}

export interface LogSettings {
  hasPid: boolean
  pid: { roll: AxisPidVals; pitch: AxisPidVals; yaw: AxisPidVals }
  filters: { [key: string]: number }
  other: { [key: string]: number }
}

export const LPF_TYPES = ['PT1', 'BIQUAD', 'PT2', 'PT3'] as const
export const ITERM_RELAX_MODES = ['OFF', 'RP', 'RPY', 'RP_INC', 'RPY_INC'] as const
export const ITERM_RELAX_TYPES = ['GYRO', 'SETPOINT'] as const

function parseNum(value: string | undefined): number {
  return value?.trim() ? Number(value) : NaN
}

export function extractLogSettings(h: BblHeaders): LogSettings | null {
  const pidValues = ['rollPID', 'pitchPID', 'yawPID'].map((key) => (h[key] ?? '').split(',').map(parseNum))
  if (!pidValues.every((axis) => axis.length >= 3 && axis.slice(0, 3).every(
    (v) => Number.isInteger(v) && v >= 0 && v <= 250,
  ))) return null

  const filters: Record<string, number> = {}
  const other: Record<string, number> = {}
  const read = (target: Record<string, number>, key: string, value = h[key], labels?: readonly string[]) => {
    const index = labels?.indexOf(value?.trim().toUpperCase() ?? '') ?? -1
    const n = index >= 0 ? index : parseNum(value)
    if (Number.isInteger(n) && n >= 0 && (!labels || n < labels.length)) target[key] = n
  }
  for (const prefix of ['gyro', 'dterm']) {
    for (const stage of [1, 2]) {
      read(filters, prefix + '_lpf' + stage + '_type', undefined, LPF_TYPES)
      read(filters, prefix + '_lpf' + stage + '_static_hz')
    }
    const key = prefix + '_lpf1_dyn'
    const [min, max] = (h[key + '_hz'] ?? '').split(',')
    read(filters, key + '_min_hz', min)
    read(filters, key + '_max_hz', max)
  }
  for (const key of ['dyn_notch_count', 'dyn_notch_q', 'dyn_notch_min_hz', 'dyn_notch_max_hz', 'yaw_lowpass_hz']) {
    read(filters, key)
  }
  for (const key of ['tpa_rate', 'tpa_breakpoint', 'iterm_relax_cutoff', 'anti_gravity_gain',
    'feedforward_boost', 'feedforward_transition', 'motor_output_limit']) {
    read(other, key)
  }
  const centers = (h.gyro_notch_hz ?? '').split(',').map(parseNum)
  const cutoffs = (h.gyro_notch_cutoff ?? '').split(',').map(parseNum)
  if (centers.length === 2 && cutoffs.length === 2 &&
    [...centers, ...cutoffs].every(v => Number.isInteger(v) && v >= 0)) {
    centers.forEach((center, i) => {
      filters['gyro_notch' + (i + 1) + '_hz'] = center
      filters['gyro_notch' + (i + 1) + '_cutoff'] = cutoffs[i]
    })
  }
  const ff = (h.ff_weight ?? '').split(',').map(parseNum)
  if (ff.length === 3 && ff.every(v => Number.isInteger(v) && v >= 0 && v <= 1000)) {
    other.f_roll = ff[0]
    other.f_pitch = ff[1]
    other.f_yaw = ff[2]
  }
  read(other, 'iterm_relax', undefined, ITERM_RELAX_MODES)
  read(other, 'iterm_relax_type', undefined, ITERM_RELAX_TYPES)

  const [roll, pitch, yaw] = pidValues.map(([p, i, d]) => ({ p, i, d }))
  return { hasPid: true, pid: { roll, pitch, yaw }, filters, other }
}
