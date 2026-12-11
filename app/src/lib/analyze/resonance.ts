import type { NumArr } from '../bbl/types'

// Radix-2 FFT. Hann window, single-sided power in (°/s)² per bin.
function spectrum(signal: NumArr, start: number, size: number) {
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  for (let i = 0, j = 0; i < size; i++) {
    re[j] = signal[start + i] * (1 - Math.cos(2 * Math.PI * i / size)) / 2
    let bit = size >> 1
    while (j & bit) {
      j ^= bit
      bit >>= 1
    }
    j ^= bit
  }
  for (let width = 2; width <= size; width *= 2) {
    for (let k = 0; k < width / 2; k++) {
      const c = Math.cos(-2 * Math.PI * k / width)
      const s = Math.sin(-2 * Math.PI * k / width)
      for (let i = k; i < size; i += width) {
        const j = i + width / 2
        const x = c * re[j] - s * im[j]
        const y = s * re[j] + c * im[j]
        re[j] = re[i] - x
        im[j] = im[i] - y
        re[i] += x
        im[i] += y
      }
    }
  }
  for (let i = 0; i < size / 2; i++) re[i] = (re[i] ** 2 + im[i] ** 2) * 16 / (3 * size ** 2)
  return re
}

export interface Peak {
  hz: number
  cutoff: number
  axis: string
  hits: number
  rms: number
}

export interface SpectrumBin {
  hz: number
  roll: number
  pitch: number
  yaw: number
}

export function analyzeSpectrum(gyro: NumArr[], commands: (NumArr | null)[], time: NumArr, throttle: NumArr,
  valid: Uint8Array, rate: number): { bins: SpectrumBin[]; peaks: Peak[] | null } | null {
  if (rate < 500 || rate > 16000) return null
  const size = 2 ** Math.round(Math.log2(rate / 4))
  const windows: { start: number; gas: number }[] = []
  const stride = size * Math.max(1, Math.ceil(time.length / size / 512))
  for (let start = 0; start + size <= time.length; start += stride) {
    let gas = 0
    for (let i = start; i < start + size; i++) {
      const dt = time[i] - time[i - 1]
      if (!valid[i] || throttle[i] < 5 || (i > start && Math.abs(dt * rate / 1e6 - 1) > 0.25)) {
        gas = NaN
        break
      }
      gas += throttle[i]
    }
    if (Number.isFinite(gas)) windows.push({ start, gas: gas / size })
  }
  if (!windows.length) return null
  const durations = windows.map(({ start }) => time[start + size - 1] - time[start]).sort((a, b) => a - b)
  const step = 1e6 * (size - 1) / durations[Math.floor(durations.length / 2)] / size
  windows.sort((a, b) => a.gas - b.gas)
  const third = Math.floor(windows.length / 3)
  const enoughThrottle = third >= 4 &&
    windows[windows.length - 1 - Math.floor(third / 2)].gas - windows[Math.floor(third / 2)].gas >= 12
  const averaged: SpectrumBin[] = Array.from({
    length: Math.min(size / 2 - 1, Math.ceil(900 / step)),
  }, (_, i) => ({ hz: (i + 1) * step, roll: 0, pitch: 0, yaw: 0 }))

  const peaks: Peak[] = []
  for (const [axis, signal] of gyro.entries()) {
    const frames = windows.map(({ start }) => {
      const power = spectrum(signal, start, size)
      const key = (['roll', 'pitch', 'yaw'] as const)[axis]
      averaged.forEach((bin, i) => { bin[key] += power[i + 1] / windows.length })
      const setpoint = commands[axis]
      if (!enoughThrottle || !setpoint) return new Map<number, number>()
      const command = spectrum(setpoint, start, size)
      const bins = new Map<number, number>()
      for (let k = Math.ceil(90 / step); k <= Math.min(800 / step, size * 0.4); k++) {
        const peak = power[k]
        if (peak <= power[k - 1] || peak < power[k + 1]) continue
        const band = power[k - 1] + peak + power[k + 1]
        if (band < 4 || band < 9 * (command[k - 1] + command[k] + command[k + 1])) continue
        let floor = 0
        for (let j = 3; j <= 9; j++) floor += power[k - j] + power[k + j]
        if (peak > 12 * floor / 14) bins.set(k, band)
      }
      return bins
    })
    for (const k of new Set(frames.flatMap(frame => [...frame.keys()]))) {
      const counts = [0, 0, 0]
      let sum = 0, weighted = 0, spread = 0
      frames.forEach((frame, i) => {
        for (const bin of [k, k - 1, k + 1]) {
          const power = frame.get(bin)
          if (!power) continue
          counts[Math.min(2, Math.floor(i / third))]++
          sum += power
          weighted += bin * power
          spread += bin ** 2 * power
          break
        }
      })
      const hits = counts.reduce((a, b) => a + b)
      if (Math.min(...counts) < Math.max(3, third * 0.25) || hits < frames.length * 0.4) continue
      const hz = Math.round(step * weighted / sum)
      const deviation = step * Math.sqrt(Math.max(0, spread / sum - (weighted / sum) ** 2))
      const halfWidth = Math.max(step + 2 * deviation, hz * 0.04)
      peaks.push({ hz, cutoff: Math.round(hz - halfWidth), axis: ['Roll', 'Pitch', 'Yaw'][axis],
        hits, rms: Math.sqrt(sum / hits) })
    }
  }
  const distinct: Peak[] = []
  for (const peak of peaks.sort((a, b) => b.hits * b.rms ** 2 - a.hits * a.rms ** 2)) {
    if (distinct.every(p => Math.abs(p.hz - peak.hz) > 2 * Math.max(p.hz - p.cutoff, peak.hz - peak.cutoff))) distinct.push(peak)
  }
  return { bins: averaged, peaks: enoughThrottle && commands.every(Boolean) ? distinct : null }
}
