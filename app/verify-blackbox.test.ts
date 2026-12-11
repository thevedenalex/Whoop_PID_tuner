import { describe, expect, it } from 'vitest'
import { responseScore } from './src/lib/tune/response'
import { analyzeLog } from './src/lib/analyze/metrics'
import { extractLogSettings } from './src/lib/bbl/settings'
import type { ParsedLog } from './src/lib/bbl/types'
import { computeTune, type TuneInput } from './src/lib/tune/engine'

const logSettings = extractLogSettings({
  rollPID: '48,78,34',
  pitchPID: '50,82,36',
  yawPID: '46,72,0',
  gyro_lpf1_static_hz: '150',
  gyro_lpf2_type: '0',
  dterm_lpf2_type: 'PT3',
  tpa_rate: '0',
})

const input: TuneInput = {
  frameClass: '65', auw: 40, motorKv: 29000, rates: { roll: 900, pitch: 900, yaw: 600 },
  expo: 0.15, metrics: null, hasLog: true, logSettings, profile: 'sharp',
}

function fixture(continuous: boolean): ParsedLog {
  const n = 1200
  const samples = (value: (i: number) => number) => Float32Array.from({ length: n }, (_, i) => value(i))
  const command = (i: number) => i >= 200 && i < 500 && (continuous || i < 260 || i > 415) ? 250 : 0
  return {
    headers: { motorOutput: '48,2047' },
    data: {
      time: samples((i) => i * 1000),
      'setpoint[3]': samples(() => 400),
      'setpoint[0]': samples(command), 'setpoint[1]': samples(() => 0), 'setpoint[2]': samples(() => 0),
      'gyroADC[0]': samples((i) => command(i - 10)), 'gyroADC[1]': samples(() => 0), 'gyroADC[2]': samples(() => 0),
      'motor[0]': samples(() => 1980),
    },
    fieldNames: [], frameCount: n, truncated: false, stopReason: '',
    loopHz: 1000, durationMs: n - 1, motorCount: 1, gyroRes: 1, logIndex: 0, logCount: 1,
  }
}

describe('Blackbox and CLI regressions', () => {
  it('exports persistent peaks, protects existing notches and rejects moving motor tones', () => {
    const log = fixture(true)
    const n = 9000
    log.frameCount = n
    log.durationMs = n - 1
    const gas = (i: number) => 25 + 50 * i / n
    for (const field of Object.keys(log.data)) log.data[field] = new Float32Array(n)
    log.data.time = Float64Array.from({ length: n }, (_, i) => i * 1000)
    log.data['setpoint[3]'] = Float32Array.from(log.data.time, (_, i) => gas(i) * 10)
    log.data['motor[0]'].fill(1200)
    const tone = (hz: number, i: number) => Math.sin(2 * Math.PI * hz * i / 1000)
    log.data['gyroADC[0]'] = Float32Array.from(log.data.time, (_, i) => 14 * tone(183, i) + 8 * tone(290, i))
    const headers = { rollPID: '48,78,34', pitchPID: '50,82,36', yawPID: '46,72,0',
      gyro_notch_hz: '0,0', gyro_notch_cutoff: '0,0' }
    const metrics = analyzeLog(log)
    const tune = (h: typeof headers) => computeTune({ ...input, metrics, logSettings: extractLogSettings(h) })
    const result = tune(headers)
    expect(metrics.resonances).toHaveLength(2)
    const strongest = metrics.spectrum.reduce((a, b) => a.roll > b.roll ? a : b)
    expect(Math.abs(strongest.hz - 183)).toBeLessThan(3)
    expect(Math.abs(result.filters.gyro_notch1_hz - 183)).toBeLessThan(3)
    expect(Math.abs(result.filters.gyro_notch2_hz - 290)).toBeLessThan(3)
    expect(result.cli.filter(l => l.includes('gyro_notch'))).toHaveLength(4)
    expect(result.filters.gyro_notch1_cutoff).toBeLessThan(result.filters.gyro_notch1_hz)
    const occupied = tune({ ...headers, gyro_notch_hz: '185,0', gyro_notch_cutoff: '170,0' })
    expect(occupied.cli.join(' ')).not.toContain('gyro_notch1')
    expect(occupied.filters.gyro_notch2_hz).toBe(result.filters.gyro_notch2_hz)
    expect(computeTune({ ...input, metrics }).cli.join(' ')).not.toContain('gyro_notch')
    log.data['gyroADC[0]'] = Float32Array.from(log.data.time, (_, i) => 12 * tone(130 + i * 100 / n, i))
    expect(analyzeLog(log).resonances).toEqual([])
    log.data['setpoint[3]'].fill(400)
    const fixedThrottle = analyzeLog(log)
    expect(fixedThrottle.resonances).toBeNull()
    expect(fixedThrottle.spectrum.length).toBeGreaterThan(0)
  })

  it('assesses continuous turns without treating them as steps', () => {
    const log = fixture(true)
    const turn = (i: number) => 180 * Math.sin(i * Math.PI / 100)
    log.data['setpoint[0]'] = Float32Array.from(log.data.time, (_, i) => turn(i))
    log.data['gyroADC[0]'] = Float32Array.from(log.data.time, (_, i) => turn(i - 8))
    const metrics = analyzeLog(log)
    expect(metrics.axes[0].events).toBe(0)
    expect(metrics.axes[0].tracking?.lagMs).toBeCloseTo(8)
    expect(metrics.axes[0].tracking?.gain).toBeCloseTo(1)
    const tune = computeTune({ ...input, metrics })
    expect(tune.advice.some((item) => item.title === 'Roll')).toBe(true)
    expect(tune.pid).toEqual(logSettings?.pid)
    log.data['motor[0]'].fill(2047)
    expect(analyzeLog(log).axes[0].tracking).toBeNull()
  })

  it('ranks precision and smoothness independently', () => {
    const fast = { error: 10, shift: 1, ripple: 5, gainError: 2, windows: '20/20' }
    const smooth = { ...fast, error: 18, shift: 4, ripple: 1 }
    expect(responseScore(fast, 'sharp')).toBeGreaterThan(responseScore(smooth, 'sharp'))
    expect(responseScore(fast, 'soft')).toBeLessThan(responseScore(smooth, 'soft'))
  })

  it('selects logged axis FF automatically and respects missing data and saturation', () => {
    const headers = { rollPID: '48,78,34', pitchPID: '50,82,36', yawPID: '46,72,0', ff_weight: '100,200,100' }
    const settings = extractLogSettings(headers)
    const metrics = analyzeLog(fixture(true))
    metrics.motorSatPct = 0
    const tracking = { windows: 18, gain: 1, errorDps: 4, directPct: 12, rippleDps: 2, offsetMs: -2, leadShare: 0.8, lagShare: 0.1,
      excessFraction: 0, deficitFraction: 0, lagMs: 0, worstAtMs: 0 }
    metrics.axes[0].tracking = tracking
    metrics.axes[1].tracking = { ...tracking, offsetMs: 3, lagShare: 0.85, leadShare: 0.05 }
    const data = { ...input, metrics, logSettings: settings }
    const sharp = computeTune(data)
    expect(sharp.score).not.toBeNull()
    expect(sharp.cli).toEqual(['set f_roll = 97', 'set f_pitch = 210', 'save'])
    expect(computeTune({ ...data, profile: 'soft' }).cli).toEqual(['set f_roll = 93', 'save'])
    expect(computeTune({ ...data, logUsable: false }).cli).toEqual([])
    expect(computeTune({ ...data, logSettings }).cli).toEqual([])
    expect(computeTune({ ...data, metrics: { ...metrics, motorSatPct: 5 } }).cli).toEqual([])
    expect(extractLogSettings({ ...headers, ff_weight: '100,,100' })?.other.f_roll).toBeUndefined()
    expect(settings?.other.f_roll).toBe(100)
    metrics.axes[2].tracking = { ...tracking, offsetMs: 4, lagShare: 0.9, leadShare: 0.05 }
    expect(computeTune(data).cli).toContain('set f_yaw = 105')
    metrics.axes[2].tracking.lagShare = 0.51
    expect(computeTune(data).cli.join(' ')).not.toContain('f_yaw')
    expect(extractLogSettings({ ...headers, ff_weight: '1001,200,100' })?.other.f_roll).toBeUndefined()
  })

  it('keeps logged settings and excludes unknown CLI parameters', () => {
    expect(logSettings?.filters.gyro_lpf2_type).toBe(0)
    expect(logSettings?.filters.dterm_lpf2_type).toBe(3)
    expect(logSettings?.filters.gyro_lpf2_static_hz).toBeUndefined()
    const metrics = { ...analyzeLog(fixture(true)), motorSatPct: 20 }
    const tune = computeTune({ ...input, metrics })
    expect(tune.pid).toEqual(logSettings?.pid)
    expect(tune.filters).toEqual(logSettings?.filters)
    expect(tune.cli.some((line) => /^(set |save)/.test(line))).toBe(false)
    expect(tune.warnings.some((warning) => warning.includes('20.0%'))).toBe(true)
    expect(tune.score).toBeNull()
  })

  it('uses Betaflight lookup names and blocks CLI when the log has no baseline', () => {
    const cli = computeTune({ ...input, hasLog: false, logSettings: null }).cli
    expect(cli).toContain('set gyro_lpf2_type = PT1')
    expect(cli).toContain('set iterm_relax = RP')
    expect(cli).toContain('set iterm_relax_type = SETPOINT')
    expect(computeTune({ ...input, logSettings: null }).cli).toEqual([])
    expect(computeTune({ ...input, logUsable: false }).cli).toEqual([])
  })

  it('measures throttle and motor output on their native scales', () => {
    const result = analyzeLog(fixture(true))
    expect(result.throttleMeanPct).toBe(40)
    expect(result.motorSatPct).toBe(0)
    expect(result.noiseFullDps).toBeNull()
  })

  it('measures a stable step and rejects interrupted commands', () => {
    const result = analyzeLog(fixture(true))
    expect(result.axes[0]).toMatchObject({ events: 1, overshootPct: 0, settleMs: 10, delayMs: 10 })
    expect(analyzeLog(fixture(false)).axes[0].events).toBe(0)
  })
})
