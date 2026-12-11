// Tuning engine: base racing tunes for 65/75 mm whoops + corrections from
// AUW (components), actual rates and blackbox log metrics.

import { goals, responseScore, summarizeResponse } from './response'
import type { LogMetrics } from '../analyze/metrics'
import { ITERM_RELAX_MODES, ITERM_RELAX_TYPES, LPF_TYPES, type LogSettings } from '../bbl/settings'
import type { FrameClass, InfluenceRule } from './catalog'

export interface AxisPid {
  p: number
  i: number
  d: number
}

// Оценка групповой задержки фильтров (мс) — по текущим настройкам и относительно базы
export interface DelayEstimate {
  gyroMs: number
  dtermMs: number
  totalMs: number
  baseTotalMs: number
  // deltaMs: + — добавлено задержки ради стабильности, − — снято
  deltaMs: number
  logTotalMs: number | null // задержка фильтров, реально летавших при записи лога
}

export interface TuneResult {
  advice: { title: string; detail: string; action: string }[]
  pid: { roll: AxisPid; pitch: AxisPid; yaw: AxisPid }
  filters: { [key: string]: number }
  other: { [key: string]: number | string }
  cli: string[]
  cliAvailable: boolean
  explanations: Explanation[]
  warnings: string[]
  score: number | null
  frameClass: FrameClass
  auw: number
  delay: DelayEstimate
}

export interface Explanation {
  setting: string
  from: string
  to: string
  reason: string
}

// Профиль резкости: мягкий (плавность) / гоночный (баланс) / максимум (минимальная задержка)
export type SharpnessProfile = 'soft' | 'race' | 'sharp'

export interface TuneInput {
  frameClass: FrameClass
  auw: number // all-up weight incl. battery, grams
  motorKv: number | null
  rates: { roll: number; pitch: number; yaw: number } // max deg/s per axis
  expo: number // 0..1
  metrics: LogMetrics | null
  hasLog: boolean
  influences?: InfluenceRule[]
  profile?: SharpnessProfile
  // фактические настройки из заголовков лога (PID/фильтры) — для «сейчас → рекомендуем»
  logSettings?: LogSettings | null
  logUsable?: boolean
}

interface BaseTune {
  pid: { roll: AxisPid; pitch: AxisPid; yaw: AxisPid }
  filters: { [key: string]: number }
  other: { [key: string]: number | string }
}

const BASE_65: BaseTune = {
  pid: {
    roll: { p: 48, i: 78, d: 34 },
    pitch: { p: 50, i: 82, d: 36 },
    yaw: { p: 46, i: 72, d: 0 },
  },
  filters: {
    gyro_lpf2_static_hz: 300,
    gyro_lpf2_type: 0, // PT1
    dyn_notch_count: 3,
    dyn_notch_q: 450,
    dyn_notch_min_hz: 140,
    dyn_notch_max_hz: 400,
    dterm_lpf1_dyn_min_hz: 60,
    dterm_lpf1_dyn_max_hz: 110,
    dterm_lpf1_type: 0,
    dterm_lpf2_static_hz: 150,
    dterm_lpf2_type: 0,
  },
  other: {
    iterm_relax: 1,
    iterm_relax_type: 1,
    iterm_relax_cutoff: 10,
    anti_gravity_gain: 90,
    feedforward_transition: 0,
    feedforward_boost: 5,
  },
}

const BASE_75: BaseTune = {
  pid: {
    roll: { p: 52, i: 86, d: 38 },
    pitch: { p: 54, i: 90, d: 40 },
    yaw: { p: 48, i: 78, d: 0 },
  },
  filters: {
    gyro_lpf2_static_hz: 280,
    gyro_lpf2_type: 0,
    dyn_notch_count: 3,
    dyn_notch_q: 450,
    dyn_notch_min_hz: 120,
    dyn_notch_max_hz: 380,
    dterm_lpf1_dyn_min_hz: 55,
    dterm_lpf1_dyn_max_hz: 105,
    dterm_lpf1_type: 0,
    dterm_lpf2_static_hz: 140,
    dterm_lpf2_type: 0,
  },
  other: {
    iterm_relax: 1,
    iterm_relax_type: 1,
    iterm_relax_cutoff: 10,
    anti_gravity_gain: 95,
    feedforward_transition: 0,
    feedforward_boost: 5,
  },
}

const REF_AUW: { [k in FrameClass]: number } = { '65': 26, '75': 34 }

function clampPid(v: number) {
  return Math.max(0, Math.min(250, Math.round(v)))
}

// Низкочастотное приближение для известных LPF. Динамические фильтры
// оценены при минимальном срезе. Нотчи и RPM-фильтр в сумму не входят.
function pathDelayMs(f: Record<string, number>) {
  const factors = [1, Math.SQRT2, 1.2872, 1.5298]
  const lpf = (fc: number, type: number) => fc > 0 && factors[type]
    ? 1000 * factors[type] / (2 * Math.PI * fc)
    : 0
  const path = (key: string) =>
    lpf(f[key + '_lpf1_dyn_min_hz'] || f[key + '_lpf1_static_hz'], f[key + '_lpf1_type']) +
    lpf(f[key + '_lpf2_static_hz'], f[key + '_lpf2_type'])
  return { gyro: path('gyro'), dterm: path('dterm') }
}

export function computeTune(input: TuneInput): TuneResult {
  const baseTune = input.frameClass === '75' ? BASE_75 : BASE_65
  const base = baseTune.pid
  // Стартовая точка: при загруженном логе — фактические настройки из его заголовков
  // (меняем только то, что реально улучшит поведение), иначе гоночная база класса.
  const sLog = input.hasLog && input.logSettings?.hasPid ? input.logSettings : null
  const filters = { ...(sLog ? sLog.filters : baseTune.filters) }
  const other = { ...(sLog ? sLog.other : baseTune.other) }
  const cliAvailable = !input.hasLog || (sLog !== null && input.logUsable !== false)
  const expl: Explanation[] = []
  const advice: TuneResult['advice'] = []
  const warn: string[] = []
  if (input.hasLog && !cliAvailable) {
    warn.push('CLI доступен для полной записи Betaflight 4.4–4.5 с PID в заголовке. Метрики читаемой части лога доступны во вкладке «Анализ».')
  }

  const pid = sLog
    ? { roll: { ...sLog.pid.roll }, pitch: { ...sLog.pid.pitch }, yaw: { ...sLog.pid.yaw } }
    : { roll: { ...base.roll }, pitch: { ...base.pitch }, yaw: { ...base.yaw } }

  const addExpl = (setting: string, from: string, to: string, reason: string) => {
    if (from !== to) expl.push({ setting, from, to, reason })
  }

  // «Исходное» значение для объяснений: фактическое из лога, если оно прочитано, иначе база
  const cur = (ax: 'roll' | 'pitch' | 'yaw', letter: 'p' | 'i' | 'd'): string =>
    sLog ? String(sLog.pid[ax][letter]) : String(base[ax][letter])
  // ---------- weight correction ----------
  const ref = REF_AUW[input.frameClass]
  const delta = input.auw - ref
  if (!input.hasLog && Math.abs(delta) >= 5) {
    const steps = Math.trunc(delta / 5) // ±1 per 5g
    if (steps !== 0) {
      const dir = steps > 0 ? 'тяжелее' : 'легче'
      const dp = Math.max(-4, Math.min(4, steps * 2))
      const di = Math.max(-15, Math.min(20, steps * 6))
      const dd = Math.max(-4, Math.min(6, steps * 2))
      pid.roll.p = clampPid(pid.roll.p + dp)
      pid.pitch.p = clampPid(pid.pitch.p + dp)
      pid.roll.i = clampPid(pid.roll.i + di)
      pid.pitch.i = clampPid(pid.pitch.i + di)
      pid.yaw.i = clampPid(pid.yaw.i + di)
      pid.roll.d = clampPid(pid.roll.d + dd)
      pid.pitch.d = clampPid(pid.pitch.d + dd)
      addExpl(
        'P/I/D',
        sLog ? 'PID из лога' : 'база ' + input.frameClass + ' мм',
        `P ${dp >= 0 ? '+' : ''}${dp}, I ${di >= 0 ? '+' : ''}${di}, D ${dd >= 0 ? '+' : ''}${dd}`,
        `Взлётный вес ${input.auw} г — на ${Math.abs(delta)} г ${dir} референса (${ref} г): ` +
          (delta > 0
            ? 'массе нужны больше авторитет и интегральная составляющая'
            : 'лёгкой сборке хватает меньших усилий, снижаем нагрев')
      )
    }
    if (delta > 8) {
      warn.push(`Сборка сильно тяжелее референса для ${input.frameClass} мм — проверьте взлётный вес, состояние аккумулятора и запас тяги`)
    }
  }

  // ---------- component influences (beyond weight) ----------
  for (const rule of input.hasLog ? [] : input.influences ?? []) {
    const lpf2Was = filters.gyro_lpf2_static_hz
    if (rule.target === 'pAdj') {
      pid.roll.p = clampPid(pid.roll.p + rule.value)
      pid.pitch.p = clampPid(pid.pitch.p + rule.value)
    } else if (rule.target === 'dAdj') {
      pid.roll.d = clampPid(pid.roll.d + rule.value)
      pid.pitch.d = clampPid(pid.pitch.d + rule.value)
    } else if (rule.target === 'lpf2Delta') {
      // lpf2 = 0 (выкл из лога) не включаем обратно — применяем только к включённому фильтру
      if (filters.gyro_lpf2_static_hz > 0)
        filters.gyro_lpf2_static_hz = Math.max(150, Math.min(350, filters.gyro_lpf2_static_hz + rule.value))
    } else if (rule.target === 'lpf2Cap') {
      if (filters.gyro_lpf2_static_hz > 0)
        filters.gyro_lpf2_static_hz = Math.min(filters.gyro_lpf2_static_hz, rule.value)
    } else if (rule.target === 'dynNotchMin') {
      filters.dyn_notch_count = Math.max(filters.dyn_notch_count, rule.value)
    }
    const lpf2Skipped = rule.target === 'lpf2Delta' || rule.target === 'lpf2Cap'
    if (rule.desc && !(lpf2Skipped && lpf2Was === 0)) {
      addExpl('Компоненты', sLog ? 'значения из лога' : 'база', rule.desc, rule.reason)
    }
  }

  // motors KV / prop aggression
  if (!input.hasLog && input.motorKv && input.motorKv >= 24000) {
    pid.roll.d = clampPid(pid.roll.d - 2)
    pid.pitch.d = clampPid(pid.pitch.d - 2)
    addExpl('D roll/pitch', cur('roll', 'd'), String(pid.roll.d), 'Высокие KV → больше шума и нагрев D-члена, чуть снижаем D')
  }
  if (!input.hasLog && input.motorKv && input.motorKv >= 28000) {
    pid.roll.d = clampPid(pid.roll.d - 2)
    pid.pitch.d = clampPid(pid.pitch.d - 2)
    warn.push('Экстремальные KV (≥28000): моторы сильно греются — не трогайте их сразу после приземления и проверяйте нагрев после пака')
    addExpl('D roll/pitch', cur('roll', 'd'), String(pid.roll.d), 'KV ≥28000 — ещё чуть снимаем D от нагрева')
  }

  if (!input.hasLog && Math.max(input.rates.roll, input.rates.pitch) >= 800) {
    other.iterm_relax_cutoff = 12
    addExpl('iterm_relax_cutoff', '10', '12', 'Стартовое значение I-term Relax для высоких рейтов')
  }

  const prof = input.profile ?? 'race'
  const m = input.metrics
  let score: number | null = null
  const highNoise = m?.noiseFullDps != null && (m.noiseFullDps > 28 || (m.noiseRatio ?? 0) > 2.6)
  const lowNoise = m?.noiseFullDps != null && m.noiseFullDps < 18 && m.noiseRatio != null && m.noiseRatio < 1.6
  if (input.hasLog && m) {
    const stats = summarizeResponse(m)
    if (stats) score = responseScore(stats, prof)
    const hasResponse = m.axes.slice(0, 2).every((a) => a.events >= 3 && a.overshootPct !== null && a.settleMs !== null)
    for (const [index, axis] of (['roll', 'pitch', 'yaw'] as const).entries()) {
      const response = m.axes[index]
      const tracking = response.tracking
      if (!tracking || tracking.windows < 3 || (index < 2 && response.events >= 3 && (response.overshootPct ?? 0) > 15)) continue
      const { windows, lagMs, gain, errorDps, worstAtMs } = tracking
      const change = (gain - 1) * 100
      const key = 'f_' + axis
      const ff = sLog?.other[key]
      const label = ['Roll', 'Pitch', 'Yaw'][index]
      const detail = [
        'Участков по 200 мс: ' + windows,
        'отклонение амплитуды ' + (change > 0 ? '+' : '') + change.toFixed(1) + '%',
        'ошибка без сдвига ' + tracking.directPct.toFixed(1) + '%',
        'колебания ошибки ' + tracking.rippleDps.toFixed(1) + ' °/с',
        'сдвиг после подбора ' + lagMs.toFixed(1) + ' мс',
        'ошибка RMS ' + errorDps.toFixed(1) + ' °/с',
      ].join(' · ')
      let action: string
      const offset = tracking.offsetMs
      const lead = offset < -0.8 && tracking.leadShare >= 0.55
      const lag = offset > 1 && tracking.lagShare >= 0.55
      const smooth = prof === 'soft'
      const excess = change > 5 && offset <= 1
      const ripple = smooth && tracking.rippleDps > 1 && offset <= 1 && change > -4
      const reduce = (lead && change >= -5) || excess || ripple
      const raise = !smooth && lag && change < 4
      const blocked = !cliAvailable ? 'Нет полной поддерживаемой конфигурации.'
        : !m.hasGyro || !m.hasSetpoint || m.flight.frames < 100 || windows < 8 ? 'Недостаточно пригодных участков полёта.'
        : highNoise ? 'При повышенном шуме приоритет у фильтрации.'
        : m.motorSatPct === null ? 'Нельзя оценить запас моторов.'
        : m.motorSatPct > 3 ? 'Моторы часто достигают предела.'
        : ff == null ? 'В заголовке нет корректного ff_weight.'
        : ff === 0 ? 'Feedforward отключён в исходном профиле.'
        : !reduce && !raise ? 'Нет устойчивого отклонения, которое оправдывает изменение для выбранной цели.'
        : null
      if (blocked || !ff) {
        action = 'Feedforward без изменений. ' + blocked
      } else {
        const limit = smooth ? 7 : reduce ? (prof === 'sharp' ? 3 : 5) : prof === 'sharp' ? 5 : 3
        // Масштабируем шаг по выраженности отклонения, ограничивая его целью.
        const strength = lead || lag ? Math.abs(offset) / 2 : excess ? change / 8 : tracking.rippleDps / 2
        const fraction = Math.min(1, strength) * limit / 100
        const next = Math.max(1, Math.min(1000, Math.round(ff * (1 + (reduce ? -fraction : fraction)))))
        const reason = lead || lag
          ? 'Гироскоп ' + (lead ? 'опережает команду' : 'отстаёт от команды') + ' примерно на ' +
            Math.abs(offset).toFixed(1) + ' мс. Направление сдвига совпадает в ' +
            Math.round(100 * (lead ? tracking.leadShare : tracking.lagShare)) + '% участков.'
          : excess ? 'Амплитуда отклика выше команды на ' + change.toFixed(1) + '%.'
          : 'Колебания ошибки составляют ' + tracking.rippleDps.toFixed(1) + ' °/с.'
        other[key] = next
        addExpl(key, String(ff), String(next), reason)
        action = next === ff ? 'Feedforward без изменений после округления и ограничения диапазона.'
          : key + ' ' + ff + ' → ' + next + '. ' + reason
      }
      advice.push({ title: label, action, detail: detail + ' · пик ошибки ' +
        (worstAtMs / 1000).toFixed(2) + '–' + ((worstAtMs + 200) / 1000).toFixed(2) + ' с' })
    }
    if (!hasResponse && !advice.length && !m.axes.some((axis) => axis.events >= 3)) {
      warn.push(!m.hasGyro || !m.hasSetpoint
        ? 'Для сравнения отклика включите запись gyroADC и setpoint в Blackbox.'
        : 'Мало пригодных манёвров. Выберите более длинную запись с несколькими поворотами и сменами направления.')
    }
    const peaks = m.resonances
    if (!peaks?.length) {
      advice.push({
        title: 'Резонансы рамы',
        action: peaks ? 'Устойчивых узких пиков на разных уровнях газа не обнаружено.'
          : 'Недостаточно данных для подбора статического notch-фильтра.',
        detail: peaks ? 'Анализ выполнен по записанному сигналу gyroADC после фильтрации.'
          : 'Нужны непрерывные участки на разных уровнях газа, гироскоп, сетпоинт и частота записи от 500 Гц.',
      })
    } else {
      const slots = ['gyro_notch1', 'gyro_notch2']
      for (const peak of peaks) {
        const covered = slots.some(key => {
          const center = filters[key + '_hz']
          const cutoff = filters[key + '_cutoff']
          return center > cutoff && cutoff > 0 && Math.abs(center - peak.hz) <= Math.max(center - cutoff, peak.hz - peak.cutoff)
        })
        const free = slots.find(key => filters[key + '_hz'] === 0)
        let action: string
        if (!cliAvailable || !sLog) action = 'Экспорт для этой записи недоступен.'
        else if (covered) action = 'Пик уже попадает в полосу действующего notch-фильтра.'
        else if (!free) action = 'В заголовке нет подтверждённого свободного статического notch-фильтра.'
        else {
          filters[free + '_hz'] = peak.hz
          filters[free + '_cutoff'] = peak.cutoff
          action = free + ' · центр ' + peak.hz + ' Гц, нижняя граница ' + peak.cutoff + ' Гц. Настройка общая для всех профилей.'
        }
        advice.push({
          title: 'Возможный резонанс · ' + peak.hz + ' Гц',
          action,
          detail: peak.axis + ' · ' + peak.hits + ' окон на трёх уровнях газа · RMS ' + peak.rms.toFixed(1) +
            ' °/с. По гироскопу нельзя однозначно определить источник вибрации.',
        })
      }
    }
    if (m.noiseFullDps !== null && m.noiseHoverDps !== null && !highNoise) {
      advice.push({
        title: 'Фильтрация',
        detail: 'Остаточный шум на малом газе ' + m.noiseHoverDps.toFixed(1) + ' °/с, на высоком — ' +
          m.noiseFullDps.toFixed(1) + ' °/с.',
        action: 'Общий уровень шума не требует снижения частоты среза Gyro LPF2.',
      })
    }
    if (cliAvailable && m.hasGyro && m.flight.frames >= 100) {
      for (const [index, axis] of (['roll', 'pitch'] as const).entries()) {
        const response = m.axes[index]
        if (response.events < 3 || response.overshootPct === null || response.overshootPct <= 15) continue
        const current = pid[axis]
        current.p = clampPid(current.p - 2)
        if (lowNoise) current.d = clampPid(current.d + 2)
        addExpl(
          'P/D ' + axis, cur(axis, 'p') + ' / ' + cur(axis, 'd'), current.p + ' / ' + current.d,
          'Устойчивый перелёт ' + response.overshootPct.toFixed(0) + '% по сериям ступеней.'
        )
      }
      if (highNoise) {
        const before = filters.gyro_lpf2_static_hz
        if (before > 250) {
          filters.gyro_lpf2_static_hz = 250
          addExpl('Gyro LPF2', String(before), '250 Гц', 'Повышенный остаточный шум при верхнем диапазоне газа в записи.')
        }
        warn.push('Повышенный остаточный шум: проверьте пропеллеры и моторы, затем спектр гироскопа и D-term.')
      }
      if (!stats && hasResponse && m.noiseRatio !== null && m.motorSatPct !== null && m.latencyMs !== null) {
        score = 100
        for (const axis of m.axes.slice(0, 2)) {
          if ((axis.overshootPct ?? 0) > 12) score -= 20
          if ((axis.settleMs ?? 0) > 120) score -= 15
        }
        if (highNoise) score -= 15
        if (m.motorSatPct > 3) score -= 10
        if (m.latencyMs > 25) score -= 10
        score = Math.max(0, score)
      }
    }
    if (m.motorSatPct !== null && m.motorSatPct > 3) {
      warn.push('Моторы у верхнего предела ' + m.motorSatPct.toFixed(1) + '% кадров. Проверьте запас тяги, просадку напряжения и диапазон выходов.')
    }
    if (m.latencyMs !== null && m.latencyMs > 25) {
      warn.push('Отклик ' + m.latencyMs.toFixed(0) + ' мс. Общая задержка сама по себе не определяет выбор фильтра.')
    }
    if (m.itermHover.some((value) => value !== null && value > 45)) {
      warn.push('Высокая нагрузка на I-term при малом газе. Проверьте центровку и механику.')
    }
  }

  // Профиль задаёт стартовый характер базового пресета. Для лога изменения
  // применяются только по измеренным метрикам поверх записанных значений.
  if (!input.hasLog && prof !== 'race') {
    const soft = prof === 'soft'
    const pDelta = soft ? -3 : 3
    pid.roll.p = clampPid(pid.roll.p + pDelta)
    pid.pitch.p = clampPid(pid.pitch.p + pDelta)
    pid.yaw.p = clampPid(pid.yaw.p + (soft ? -2 : 4))
    if (soft) {
      pid.roll.d = clampPid(pid.roll.d - 2)
      pid.pitch.d = clampPid(pid.pitch.d - 2)
      filters.gyro_lpf2_static_hz = Math.max(150, filters.gyro_lpf2_static_hz - 30)
    }
    other.feedforward_boost = soft ? 0 : 10
    other.iterm_relax_cutoff = soft ? 8 : 15
    addExpl('Профиль', 'Гоночный', soft ? 'Мягкий' : 'Максимум',
      soft ? 'Снижены P, D, срез LPF2 и усиление Feedforward.' : 'Увеличены P и усиление Feedforward.')
  }

  // ---------- оценка задержки фильтров ----------
  const curDelay = pathDelayMs(filters)
  const baseDelay = pathDelayMs(baseTune.filters)
  const round1 = (v: number) => Math.round(v * 10) / 10
  let logTotalMs: number | null = null
  if (sLog) {
    const ld = pathDelayMs(sLog.filters)
    logTotalMs = round1(ld.gyro + ld.dterm)
  }
  const delay: DelayEstimate = {
    gyroMs: round1(curDelay.gyro),
    dtermMs: round1(curDelay.dterm),
    totalMs: round1(curDelay.gyro + curDelay.dterm),
    baseTotalMs: round1(baseDelay.gyro + baseDelay.dterm),
    deltaMs: round1(curDelay.gyro + curDelay.dterm - baseDelay.gyro - baseDelay.dterm),
    logTotalMs,
  }

  // ---------- CLI ----------
  // При загруженном логе выводим только отличия от настроек, на которых он записан
  const logVal = (k: string): number | null => {
    if (!sLog) return null
    const pidMap: { [key: string]: number } = {
      p_roll: sLog.pid.roll.p, i_roll: sLog.pid.roll.i, d_roll: sLog.pid.roll.d,
      p_pitch: sLog.pid.pitch.p, i_pitch: sLog.pid.pitch.i, d_pitch: sLog.pid.pitch.d,
      p_yaw: sLog.pid.yaw.p, i_yaw: sLog.pid.yaw.i, d_yaw: sLog.pid.yaw.d,
    }
    if (k in pidMap) return pidMap[k] ?? null
    if (k in sLog.filters) return sLog.filters[k] ?? null
    if (k in sLog.other) return sLog.other[k] ?? null
    return null
  }
  const cli: string[] = [
    sLog ? '# PID Lab — ' + goals[prof] + ' · только отличия от настроек в логе'
      : '# PID Lab — ' + input.frameClass + ' mm, AUW ' + input.auw.toFixed(1) + ' g',
  ]
  const labels: Record<string, readonly string[]> = {
    gyro_lpf2_type: LPF_TYPES,
    dterm_lpf1_type: LPF_TYPES,
    dterm_lpf2_type: LPF_TYPES,
    iterm_relax: ITERM_RELAX_MODES,
    iterm_relax_type: ITERM_RELAX_TYPES,
  }
  const pushSet = (k: string, v: number | string) => {
    if (!cliAvailable) return
    const lv = logVal(k)
    if (sLog && (lv === null || Number(v) === lv)) return
    cli.push('set ' + k + ' = ' + (labels[k]?.[Number(v)] ?? v))
  }
  pushSet('p_roll', pid.roll.p)
  pushSet('i_roll', pid.roll.i)
  pushSet('d_roll', pid.roll.d)
  pushSet('p_pitch', pid.pitch.p)
  pushSet('i_pitch', pid.pitch.i)
  pushSet('d_pitch', pid.pitch.d)
  pushSet('p_yaw', pid.yaw.p)
  pushSet('i_yaw', pid.yaw.i)
  pushSet('d_yaw', pid.yaw.d)
  for (const k of Object.keys(filters)) pushSet(k, filters[k])
  for (const k of Object.keys(other)) pushSet(k, other[k])
  if (!cliAvailable) cli.length = 0
  else if (cli.length > 1) cli.push('save')

  return {
    advice,
    pid,
    filters,
    other,
    cli,
    cliAvailable,
    explanations: expl,
    warnings: warn,
    score,
    frameClass: input.frameClass,
    auw: input.auw,
    delay,
  }
}
