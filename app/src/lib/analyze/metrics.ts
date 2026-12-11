// Flight-metrics extraction from a decoded Blackbox log:
//  - step response per axis (overshoot, rise time, settle time, delay)
//  - gyro noise RMS at hover vs full throttle
//  - motor saturation time
//  - I-term load at hover

import { analyzeSpectrum, type Peak, type SpectrumBin } from './resonance'
import type { NumArr, ParsedLog } from '../bbl/types'
import { getVec, getField, getThrottlePct } from '../bbl/parser'

export interface AxisMetrics {
  tracking: {
    windows: number
    lagMs: number
    gain: number
    errorDps: number
    directPct: number
    rippleDps: number
    offsetMs: number
    leadShare: number
    lagShare: number
    excessFraction: number
    deficitFraction: number
    worstAtMs: number
  } | null
  events: number
  overshootPct: number | null
  riseMs: number | null
  settleMs: number | null
  delayMs: number | null
}

export interface StepEvent {
  axis: number
  t0Ms: number
  target: number
  /** downsampled traces relative to t0Ms: setpoint, gyro */
  trace: { t: number; sp: number; gyro: number }[]
}

export interface ExcludedSegment {
  fromMs: number
  toMs: number
  kind: 'ground' | 'crash'
}

export interface FlightInfo {
  /** доля фреймов чистого полёта, % */
  flightPct: number
  /** доля исключённого «земного» времени (стол, посадка, дизарм), % */
  groundPct: number
  /** доля исключённых пинов моторов (столкновение/застревание), % */
  crashPinPct: number
  /** число фреймов, попавших в анализ */
  frames: number
}

export interface LogMetrics {
  spectrum: SpectrumBin[]
  resonances: Peak[] | null
  axes: AxisMetrics[]
  noiseHoverDps: number | null
  noiseFullDps: number | null
  noiseRatio: number | null
  motorSatPct: number | null
  itermHover: (number | null)[]
  itermLimit: number
  latencyMs: number | null
  throttleMeanPct: number | null
  steps: StepEvent[]
  hasGyro: boolean
  hasSetpoint: boolean
  hasMotors: boolean
  notes: string[]
  flight: FlightInfo
  excluded: ExcludedSegment[]
}

const EMPTY_AXIS: AxisMetrics = {
  tracking: null,
  events: 0,
  overshootPct: null,
  riseMs: null,
  settleMs: null,
  delayMs: null,
}

// Сопоставляем изменения команды и гироскопа после компенсации сдвига.
// Отдельные окна дают равный вес коротким и длинным манёврам.
function measureTracking(command: NumArr, gyro: NumArr, time: NumArr, valid: Uint8Array, hz: number) {
  const width = Math.round(hz * 0.2)
  const maxLag = Math.round(hz * 0.04)
  const stride = Math.max(1, Math.round(hz / 500))
  const samples: { direct: number; ripple: number; offset: number; gain: number; error: number; lag: number; at: number }[] = []
  for (let start = 0; start + width + maxLag <= time.length; start += width + maxLag) {
    const end = start + width
    let clean = true
    for (let i = start; i < end + maxLag; i++) {
      const dt = time[i] - time[i - 1]
      if (!valid[i] || (i > start && (dt <= 0 || dt > 3e6 / hz))) {
        clean = false
        break
      }
    }
    if (!clean) continue
    let sum = 0
    let squares = 0
    let count = 0
    for (let i = start; i < end; i += stride) {
      sum += command[i]
      squares += command[i] ** 2
      count++
    }
    const variance = squares - sum * sum / count
    if (variance < count * 25 ** 2) continue
    let bestError = Infinity
    let bestLag = 0
    let gain = 0
    let correlation = 0
    for (let lag = 0; lag <= maxLag; lag += Math.max(1, Math.round(hz / 1000))) {
      let total = 0
      let energy = 0
      let cross = 0
      let error = 0
      for (let i = start; i < end; i += stride) {
        const actual = gyro[i + lag]
        total += actual
        energy += actual * actual
        cross += actual * command[i]
        error += (actual - command[i]) ** 2
      }
      if (error >= bestError) continue
      const covariance = cross - sum * total / count
      const gyroVariance = energy - total * total / count
      bestError = error
      bestLag = lag
      gain = covariance / variance
      correlation = gyroVariance > 0 ? covariance / Math.sqrt(variance * gyroVariance) : 0
    }
    if (correlation < 0.8 || gain < 0.4 || gain > 1.8 || bestLag === maxLag) continue
    // Сравниваем в исходном времени. Проекция ошибки на скорость изменения
    // команды даёт знак сдвига, в том числе при опережении гироскопом.
    const h = Math.max(1, Math.round(hz * 0.005))
    let direct = 0, ripple = 0, projection = 0, energy = 0, inner = 0
    for (let i = start; i < end; i += stride) {
      const error = gyro[i] - command[i]
      direct += error ** 2
      if (i - h < start || i + h >= end) continue
      const slope = 1000 * (command[i + h] - command[i - h]) / (time[i + h] - time[i - h])
      projection -= error * slope
      energy += slope ** 2
      ripple += (error - (gyro[i - h] - command[i - h] + gyro[i + h] - command[i + h]) / 2) ** 2
      inner++
    }
    if (!inner) continue
    samples.push({
      direct: 100 * Math.sqrt(direct / variance), ripple: Math.sqrt(ripple / inner),
      offset: energy ? projection / energy : 0,
      gain, error: Math.sqrt(bestError / count),
      lag: (time[start + bestLag] - time[start]) / 1000,
      at: (time[start] - time[0]) / 1000,
    })
  }
  if (!samples.length) return null
  const median = (key: 'direct' | 'ripple' | 'offset' | 'gain' | 'lag' | 'error') => {
    const values = samples.map((sample) => sample[key]).sort((a, b) => a - b)
    return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2
  }
  return {
    windows: samples.length,
    lagMs: median('lag'),
    gain: median('gain'),
    errorDps: median('error'),
    directPct: median('direct'),
    rippleDps: median('ripple'),
    offsetMs: median('offset'),
    leadShare: samples.filter(s => s.offset < -0.5).length / samples.length,
    lagShare: samples.filter(s => s.offset > 0.5).length / samples.length,
    excessFraction: samples.filter((sample) => sample.gain > 1.12).length / samples.length,
    deficitFraction: samples.filter((sample) => sample.gain < 0.88).length / samples.length,
    worstAtMs: samples.reduce((a, b) => a.error > b.error ? a : b).at,
  }
}

function movingAverage(src: NumArr, win: number): Float32Array {
  const out = new Float32Array(src.length)
  let sum = 0
  const half = Math.floor(win / 2)
  for (let i = 0; i < src.length; i++) {
    sum += src[i]
    if (i >= win) sum -= src[i - win]
    out[i] = sum / Math.min(i + 1, win)
  }
  // fix edges approximately (causal window) — good enough for detrending
  void half
  return out
}

function rms(v: number[]): number {
  if (!v.length) return 0
  let s = 0
  for (const x of v) s += x * x
  return Math.sqrt(s / v.length)
}

export function analyzeLog(log: ParsedLog): LogMetrics {
  const notes: string[] = []
  const gyro = getVec(log, 'gyroADC', 3)
  const sp = getVec(log, 'setpoint', 3)
  const hasSetpoint = sp.every((x) => x !== null)
  const hasGyro = gyro.every((x) => x !== null)
  const motors = getVec(log, 'motor', log.motorCount || 4)
  const hasMotors = motors.length > 0 && motors.every((x) => x !== null) && log.motorCount > 0
  const throttleRaw = getThrottlePct(log)
  const [motorLow, motorHigh] = (log.headers['motorOutput'] ?? '').split(',').map(Number)
  const motorRange = motorHigh - motorLow
  const axisI = getVec(log, 'axisI', 3)
  const time = getField(log, 'time')
  const n = time ? time.length : 0

  const metrics: LogMetrics = {
    axes: [0, 1, 2].map(() => ({ ...EMPTY_AXIS })),
    spectrum: [],
    resonances: null,
    noiseHoverDps: null,
    noiseFullDps: null,
    noiseRatio: null,
    motorSatPct: null,
    itermHover: [null, null, null],
    itermLimit: 500,
    latencyMs: null,
    throttleMeanPct: null,
    steps: [],
    hasGyro,
    hasSetpoint,
    hasMotors,
    notes,
    flight: { flightPct: 0, groundPct: 0, crashPinPct: 0, frames: 0 },
    excluded: [],
  }

  if (!time || n < 100 || !log.loopHz) {
    notes.push('Слишком мало фреймов для анализа')
    return metrics
  }
  const hz = log.loopHz
  const dtMs = 1000 / hz
  const t0 = time[0]
  const ms = (i: number) => (time[i] - t0) / 1000

  // ---------- маска «чистого полёта» ----------
  // Исключаем нештатные участки: стоянку на столе/земле (газ на минимуме, гироскоп тихий),
  // посадку/дизарм, а также пин всех моторов в упор без ввода стиков (столкновение, застревание).
  const mask = new Uint8Array(n).fill(1)
  const crashMark = new Uint8Array(n)
  let hasFlightSignal = false
  {
    // модуль угловой скорости по гироскопу
    const gyroMag = hasGyro ? new Float32Array(n) : null
    if (gyroMag) {
      for (let i = 0; i < n; i++) {
        let m = 0
        for (let a = 0; a < 3; a++) {
          const v = Math.abs((gyro[a] as NumArr)[i])
          if (v > m) m = v
        }
        gyroMag[i] = m
      }
    }
    if (throttleRaw || gyroMag) {
      hasFlightSignal = true
      for (let i = 0; i < n; i++) {
        const flying =
          (throttleRaw !== null && throttleRaw[i] > 3) || (gyroMag !== null && gyroMag[i] > 25)
        mask[i] = flying ? 1 : 0
      }
    }
    // пины моторов: все моторы у упора без движения стиков дольше ~1.2 с
    if (hasMotors && hasSetpoint && motorRange > 0) {
      const stickMag = new Float32Array(n)
      for (let i = 0; i < n; i++) {
        let m = 0
        for (let a = 0; a < 3; a++) {
          const v = Math.abs((sp[a] as NumArr)[i])
          if (v > m) m = v
        }
        stickMag[i] = m
      }
      const mm = motors as NumArr[]
      const pinLimit = motorHigh - 0.05 * motorRange
      const minRun = Math.round(1200 / dtMs)
      const pad = Math.round(300 / dtMs)
      let runStart = -1
      for (let i = 0; i <= n; i++) {
        let minM = Infinity
        if (i < n) for (const arr of mm) if (arr[i] < minM) minM = arr[i]
        const pinned = i < n && minM >= pinLimit && stickMag[i] < 60
        if (pinned && runStart < 0) runStart = i
        if ((!pinned || i === n) && runStart >= 0) {
          const runEnd = i
          if (runEnd - runStart >= minRun) {
            for (let k = Math.max(0, runStart - pad); k < Math.min(n, runEnd + pad); k++) {
              mask[k] = 0
              crashMark[k] = 1
            }
          }
          runStart = -1
        }
      }
    }
  }
  {
    let flightCount = 0
    let crashCount = 0
    for (let i = 0; i < n; i++) {
      if (crashMark[i]) crashCount++
      else if (mask[i]) flightCount++
    }
    metrics.flight = {
      flightPct: (flightCount / n) * 100,
      groundPct: ((n - flightCount - crashCount) / n) * 100,
      crashPinPct: (crashCount / n) * 100,
      frames: flightCount,
    }
    // сегменты-исключения для графиков: земля/посадка дольше 0.3 с + пины
    const minSeg = Math.round(300 / dtMs)
    let segStart = -1
    for (let i = 0; i <= n; i++) {
      const grounded = i < n && !mask[i] && !crashMark[i]
      if (grounded && segStart < 0) segStart = i
      if ((!grounded || i === n) && segStart >= 0) {
        if (i - segStart >= minSeg) {
          metrics.excluded.push({
            fromMs: Math.round(ms(segStart)),
            toMs: Math.round(ms(Math.min(i, n - 1))),
            kind: 'ground',
          })
        }
        segStart = -1
      }
    }
    // пины моторов (столкновение/застревание) — красные зоны для графиков
    segStart = -1
    for (let i = 0; i <= n; i++) {
      const crashed = i < n && crashMark[i] === 1
      if (crashed && segStart < 0) segStart = i
      if ((!crashed || i === n) && segStart >= 0) {
        if (i - segStart >= minSeg) {
          metrics.excluded.push({
            fromMs: Math.round(ms(segStart)),
            toMs: Math.round(ms(Math.min(i, n - 1))),
            kind: 'crash',
          })
        }
        segStart = -1
      }
    }
  }
  if (hasFlightSignal && (metrics.flight.groundPct > 5 || metrics.flight.crashPinPct > 0)) {
    notes.push(
      'Анализ по чистому полёту: ' +
        metrics.flight.flightPct.toFixed(0) +
        '% лога. Исключено: ' +
        metrics.flight.groundPct.toFixed(0) +
        '% земля/посадка' +
        (metrics.flight.crashPinPct > 0
          ? ', ' + metrics.flight.crashPinPct.toFixed(0) + '% пины моторов (столкновение)'
          : '') +
        '.'
    )
  }

  // ---------- throttle & noise ----------
  if (throttleRaw && metrics.flight.frames) {
    let thSum = 0
    for (let i = 0; i < n; i++) if (mask[i]) thSum += throttleRaw[i]
    metrics.throttleMeanPct = thSum / metrics.flight.frames
  }

  if (throttleRaw && hasGyro && hasSetpoint && metrics.flight.frames) {
    const sorted: number[] = []
    for (let i = 0; i < n; i++) if (mask[i]) sorted.push(throttleRaw[i])
    sorted.sort((a, b) => a - b)
    const p40 = sorted[Math.floor(sorted.length * 0.4)]
    const p90 = sorted[Math.floor(sorted.length * 0.9)]
    const win = Math.max(5, Math.round(hz * 0.025))
    // exclude manoeuvre frames from noise estimates: any notable stick input or fast rotation
    const maWin = Math.max(5, Math.round(hz * 0.1))
    const quiet = new Uint8Array(n)
    for (let i = maWin; i < n; i++) {
      if (!mask[i]) continue
      let busy = false
      for (let a = 0; a < 3; a++) {
        const spArr = sp[a]
        if (spArr && Math.abs(spArr[i]) > 30) busy = true
      }
      if (!busy) {
        for (let a = 0; a < 3; a++) {
          const g = gyro[a]
          if (g && Math.abs(g[i] - g[i - maWin]) > 60) busy = true
        }
      }
      quiet[i] = busy ? 0 : 1
    }
    const hoverNoise: number[] = []
    const fullNoise: number[] = []
    for (let a = 0; a < 3; a++) {
      if (!gyro[a]) continue
      const ma = movingAverage(gyro[a] as NumArr, win)
      for (let i = Math.max(win, maWin); i < n; i++) {
        if (!quiet[i]) continue
        const hp = (gyro[a] as NumArr)[i] - ma[i]
        if (throttleRaw[i] <= p40 && throttleRaw[i] < p90) hoverNoise.push(hp)
        else if (throttleRaw[i] >= p90 && throttleRaw[i] >= 60) fullNoise.push(hp)
      }
    }
    if (hoverNoise.length > 100) metrics.noiseHoverDps = rms(hoverNoise)
    if (fullNoise.length > 100) metrics.noiseFullDps = rms(fullNoise)
    if (metrics.noiseHoverDps !== null && metrics.noiseFullDps !== null) {
      metrics.noiseRatio = metrics.noiseFullDps / Math.max(metrics.noiseHoverDps, 0.1)
    }
  }

  // ---------- motor saturation ----------
  if (hasMotors && motorRange > 0 && metrics.flight.frames) {
    const mm = motors as NumArr[]
    let satCount = 0
    const limit = motorHigh - 0.02 * motorRange
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue
      if (mm.some((motor) => motor[i] >= limit)) satCount++
    }
    metrics.motorSatPct = (satCount / metrics.flight.frames) * 100
  }

  // ---------- I-term at hover ----------
  if (axisI.every((x) => x !== null)) {
    if (throttleRaw) {
      const sorted: number[] = []
      for (let i = 0; i < n; i++) if (mask[i]) sorted.push(throttleRaw[i])
      sorted.sort((x, y) => x - y)
      const lo = sorted[Math.floor(sorted.length * 0.2)]
      const hi = sorted[Math.floor(sorted.length * 0.45)]
      for (let a = 0; a < 3; a++) {
        const arr = axisI[a] as NumArr
        let s = 0
        let c = 0
        for (let i = 0; i < n; i++) {
          if (!mask[i]) continue
          if (throttleRaw[i] >= lo && throttleRaw[i] <= hi) {
            s += Math.abs(arr[i])
            c++
          }
        }
        metrics.itermHover[a] = c > 100 ? s / c : null
      }
    }
  }

  if (hz >= 100 && hasGyro) {
    const valid = mask.slice()
    if (hasMotors && motorRange > 0) {
      const limit = motorHigh - 0.02 * motorRange
      for (const motor of motors) {
        if (!motor) continue
        for (let i = 0; i < n; i++) if (motor[i] >= limit) valid[i] = 0
      }
    }
    if (throttleRaw) {
      const spectrum = analyzeSpectrum(gyro as NumArr[], sp, time, throttleRaw, valid, hz)
      metrics.spectrum = spectrum?.bins ?? []
      metrics.resonances = spectrum?.peaks ?? null
    }
    for (let a = 0; hasSetpoint && a < 3; a++) {
      metrics.axes[a].tracking = measureTracking(sp[a] as NumArr, gyro[a] as NumArr, time, valid, hz)
    }
  }

  // ---------- step response ----------
  if (hasGyro && hasSetpoint && hz >= 100) {
    const preMs = 40
    const postMs = 260
    const preN = Math.round(preMs / dtMs)
    const postN = Math.round(postMs / dtMs)
    const stepThresh = 120 // deg/s
    const quietThresh = 40
    const transitionN = Math.max(1, Math.round(25 / dtMs))

    const allDelays: number[] = []
    for (let a = 0; a < 3; a++) {
      const spArr = sp[a] as NumArr
      const gArr = gyro[a] as NumArr
      const events: { idx: number; target: number }[] = []
      let i = preN
      while (i < n - postN && events.length < 60) {
        if (!mask[i]) {
          i++
          continue
        }
        const v = Math.abs(spArr[i])
        if (v > stepThresh && Math.abs(spArr[i - 1]) <= stepThresh) {
          const start = i - preN
          const end = i + postN - 1
          const target = spArr[end]
          let steady = Math.abs(target) > stepThresh && Math.sign(target) === Math.sign(spArr[i])
          for (let k = start; steady && k <= end; k++) {
            if (!mask[k] || (k > start && (time[k] <= time[k - 1] || time[k] - time[k - 1] > dtMs * 3000))) {
              steady = false
            } else if (k < i) {
              steady = Math.abs(spArr[k]) <= quietThresh && Math.abs(gArr[k]) <= quietThresh
            } else if (k >= i + transitionN) {
              steady = Math.abs(spArr[k] - target) <= Math.abs(target) * 0.12
            }
          }
          if (steady) {
            events.push({ idx: i, target })
            i += postN
            continue
          }
        }
        i++
      }

      const overshoots: number[] = []
      const rises: number[] = []
      const settles: number[] = []
      const delays: number[] = []

      for (const [eventIndex, ev] of events.entries()) {
        const tgt = ev.target
        const s0 = spArr[ev.idx - 1]
        const step = tgt - s0
        if (Math.abs(step) < 100) continue
        const win0 = ev.idx - preN
        const win1 = ev.idx + postN
        // gyro relative start
        const g0 = gArr[ev.idx - 1]
        // delay: time between setpoint crossing 10% and gyro crossing 10%
        const t10sp = (idx: number) => {
          for (let k = idx; k < win1; k++) {
            if (Math.abs(spArr[k]) >= Math.abs(step) * 0.1 && Math.sign(spArr[k]) === Math.sign(step)) return k
          }
          return -1
        }
        const t10g = (idx: number) => {
          for (let k = idx; k < win1; k++) {
            if ((gArr[k] - g0) * Math.sign(step) >= Math.abs(step) * 0.1) return k
          }
          return -1
        }
        const isp = t10sp(ev.idx)
        const ig = t10g(ev.idx)
        if (isp >= 0 && ig >= 0) {
          const d = ms(ig) - ms(isp)
          delays.push(d)
          allDelays.push(d)
        }
        // overshoot
        let peak = 0
        for (let k = ev.idx; k < win1; k++) {
          const rel = (gArr[k] - tgt) * Math.sign(step)
          if (rel > peak) peak = rel
        }
        overshoots.push(peak / Math.abs(step) * 100)
        // rise 10-90 (on gyro)
        let t10 = -1
        let t90 = -1
        for (let k = ev.idx; k < win1; k++) {
          const rel = (gArr[k] - g0) * Math.sign(step)
          if (t10 < 0 && rel >= Math.abs(step) * 0.1) t10 = k
          if (t10 >= 0 && rel >= Math.abs(step) * 0.9) {
            t90 = k
            break
          }
        }
        if (t10 >= 0 && t90 >= t10) rises.push(ms(t90) - ms(t10))
        // settle: last sample outside ±15% of step
        let settleIdx = ev.idx
        for (let k = win1 - 1; k >= ev.idx; k--) {
          if (Math.abs(gArr[k] - tgt) > Math.abs(step) * 0.15) {
            settleIdx = k + 1
            break
          }
        }
        if (settleIdx < win1) settles.push(ms(settleIdx) - ms(ev.idx))

        // Keep up to four traces per plotted axis.
        if (a < 2 && eventIndex < 4) {
          const trace: { t: number; sp: number; gyro: number }[] = []
          const stride = Math.max(1, Math.round((win1 - win0) / 140))
          for (let k = win0; k < win1; k += stride) {
            trace.push({ t: Math.round((ms(k) - ms(ev.idx)) * 10) / 10, sp: spArr[k], gyro: Math.round(gArr[k]) })
          }
          metrics.steps.push({ axis: a, t0Ms: Math.round(ms(ev.idx)), target: Math.round(tgt), trace })
        }
      }

      const med = (v: number[]) => (v.length ? v.sort((x, y) => x - y)[Math.floor(v.length / 2)] : null)
      const m = metrics.axes[a]
      m.events = events.length
      m.overshootPct = med(overshoots)
      m.riseMs = med(rises)
      m.settleMs = med(settles)
      m.delayMs = med(delays)
    }
    metrics.latencyMs = (() => {
      if (!allDelays.length) return null
      allDelays.sort((x, y) => x - y)
      return allDelays[Math.floor(allDelays.length / 2)]
    })()
  }

  if (!hasGyro) notes.push('В логе нет поля gyroADC — анализ отклика невозможен')
  if (!hasSetpoint) notes.push('В логе нет setpoint — анализ отклика недоступен')
  return metrics
}
