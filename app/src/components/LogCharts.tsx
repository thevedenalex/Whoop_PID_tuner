// Просмотр трасс загруженного blackbox-лога: гироскоп, сетпоинт, моторы, газ, напряжение.
// Исключённые из анализа участки (земля/посадка, пины моторов) подсвечены заливкой.
import { useMemo, useState } from 'react'
import {
  LineChart,
  Brush,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  ReferenceArea,
} from 'recharts'
import { AreaChart as AreaChartIcon } from 'lucide-react'
import { getVec, getField, getThrottlePct } from '@/lib/bbl/parser'
import type { ParsedLog, NumArr } from '@/lib/bbl/types'
import type { LogMetrics } from '@/lib/analyze/metrics'
import { Button } from '@/components/ui/button'

const AXIS_COLORS = ['hsl(var(--primary))', 'hsl(45 90% 55%)', 'hsl(210 80% 62%)']
const AXIS_NAMES = ['roll', 'pitch', 'yaw']
const MOTOR_COLORS = ['hsl(140 70% 50%)', 'hsl(200 85% 55%)', 'hsl(25 90% 55%)', 'hsl(330 75% 60%)']
const GRID = 'hsl(210 18% 14%)'
const TICK = 'hsl(200 10% 55%)'

interface Trace {
  name: string
  color: string
  arr: NumArr
}

type GroupId = 'gyro' | 'sp' | 'motors' | 'thr' | 'vbat'

interface TraceGroup {
  id: GroupId
  label: string
  unit: string
  traces: Trace[]
}

const MAX_POINTS = 1200

export default function LogCharts(props: { log: ParsedLog; metrics: LogMetrics }) {
  const { log, metrics } = props
  const [selection, setSelection] = useState<GroupId[] | null>(null)
  const [range, setRange] = useState<{ startIndex: number; endIndex: number } | null>(null)

  const time = getField(log, 'time')
  const groups = useMemo(() => {
    if (!time) return []
    const out: TraceGroup[] = []
    const gyro = getVec(log, 'gyroADC', 3)
    const spMain = getVec(log, 'setpoint', 3)
    const spFallback = getVec(log, 'rcCommand', 3)
    const motors = getVec(log, 'motor', log.motorCount || 4)
    const thrSp = getField(log, 'setpoint[3]')
    const throttle = getThrottlePct(log)
    const vbat = getField(log, 'vbatLatest')

    const gyroTr: Trace[] = []
    for (let a = 0; a < 3; a++) if (gyro[a]) gyroTr.push({ name: AXIS_NAMES[a], color: AXIS_COLORS[a], arr: gyro[a] as NumArr })
    if (gyroTr.length) out.push({ id: 'gyro', label: 'Гироскоп', unit: '°/с', traces: gyroTr })

    const useFallback = !spMain.every((x) => x !== null) && spFallback.every((x) => x !== null)
    const spSrc = useFallback ? spFallback : spMain
    const spTr: Trace[] = []
    for (let a = 0; a < 3; a++) if (spSrc[a]) spTr.push({ name: AXIS_NAMES[a], color: AXIS_COLORS[a], arr: spSrc[a] as NumArr })
    if (spTr.length) {
      out.push({
        id: 'sp',
        label: useFallback ? 'Команды стиков' : 'Сетпоинт',
        unit: useFallback ? '' : '°/с',
        traces: spTr,
      })
    }

    const motTr: Trace[] = []
    for (let m = 0; m < motors.length; m++) {
      if (motors[m]) motTr.push({ name: 'M' + (m + 1), color: MOTOR_COLORS[m % 4], arr: motors[m] as NumArr })
    }
    if (motTr.length) out.push({ id: 'motors', label: 'Выходы моторов', unit: '', traces: motTr })

    if (throttle) out.push({ id: 'thr', label: thrSp ? 'Газ (миксер)' : 'Газ (rcCommand)', unit: '%',
      traces: [{ name: 'throttle', color: 'hsl(var(--primary))', arr: throttle }] })
    if (vbat) out.push({ id: 'vbat', label: 'Напряжение', unit: 'В',
      traces: [{ name: 'vbat', color: 'hsl(55 90% 55%)', arr: Float32Array.from(vbat, (value) => value / 100) }] })
    return out
  }, [log, time])

  const active: GroupId[] = selection ?? (groups.some((g) => g.id === 'gyro' || g.id === 'sp')
    ? ['gyro', 'sp'] : groups.slice(0, 1).map((g) => g.id))
  const visible = groups.filter((g) => active.includes(g.id))
  const scaleFor = (g: TraceGroup) => g.unit === '°/с' ? 'angular' : g.id
  const scales = [...new Map(visible.map((g) => [scaleFor(g), g])).values()]
  const mainScale = scales[0] ? scaleFor(scales[0]) : undefined
  const overviewTrace = (groups.find((g) => g.id === 'gyro') ?? groups[0])?.traces[0]
  const overview = useMemo(() => {
    if (!time?.length || !overviewTrace) return []
    const count = Math.min(time.length, 800)
    return Array.from({ length: count }, (_, i) => {
      const frame = Math.round(i * (time.length - 1) / Math.max(1, count - 1))
      return { frame, t: (time[frame] - time[0]) / 1e6, value: overviewTrace.arr[frame] }
    })
  }, [overviewTrace, time])

  const last = Math.max(0, overview.length - 1)
  const startIndex = range?.startIndex ?? 0
  const endIndex = range?.endIndex ?? last
  const firstFrame = overview[startIndex]?.frame ?? 0
  const lastFrame = overview[endIndex]?.frame ?? firstFrame
  const from = overview[startIndex]?.t ?? 0
  const to = overview[endIndex]?.t ?? from
  const span = endIndex - startIndex
  const zoom = (factor: number) => {
    const nextSpan = Math.min(last, Math.max(1, Math.round(span * factor)))
    const start = Math.max(0, Math.min(last - nextSpan, Math.round((startIndex + endIndex - nextSpan) / 2)))
    setRange({ startIndex: start, endIndex: start + nextSpan })
  }

  const rows = useMemo(() => {
    if (!time?.length) return []
    const stride = Math.max(1, Math.ceil((lastFrame - firstFrame + 1) / MAX_POINTS))
    const sample = (i: number) => {
      const row: Record<string, number> = { t: (time[i] - time[0]) / 1e6 }
      for (const g of groups) {
        for (const trace of g.traces) row[g.id + '-' + trace.name] = trace.arr[i]
      }
      return row
    }
    const data = []
    for (let i = firstFrame; i <= lastFrame; i += stride) data.push(sample(i))
    if ((lastFrame - firstFrame) % stride !== 0) data.push(sample(lastFrame))
    return data
  }, [firstFrame, groups, lastFrame, time])

  const excluded = metrics.excluded || []
  const nGround = excluded.filter((s) => s.kind === 'ground').length
  const nCrash = excluded.filter((s) => s.kind === 'crash').length

  if (!time || groups.length === 0) {
    return <p className="text-sm text-muted-foreground">В логе нет временной оси — графики недоступны.</p>
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2 flex-wrap">
        <AreaChartIcon className="w-4 h-4 text-primary mt-1.5 shrink-0" />
        <div className="flex-1 space-y-2">
          <p className="text-sm text-muted-foreground">
            Осциллограммы по всему логу. Серые и красные зоны — участки, исключённые из анализа
            (стоянка на столе/посадка, пины моторов при столкновении).
          </p>
          <div className="flex gap-1 flex-wrap">
            {groups.map((g) => (
              <Button
                key={g.id}
                size="sm"
                variant={active.includes(g.id) ? 'default' : 'outline'}
                className="h-7 text-xs"
                aria-pressed={active.includes(g.id)}
                onClick={() => setSelection(active.includes(g.id)
                  ? active.filter((id) => id !== g.id)
                  : [...active, g.id])}
              >
                {g.label}
              </Button>
            ))}
          </div>
          <div className="flex gap-4 text-[11px] text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <span className="inline-block w-3 h-3 rounded-sm" style={{ background: 'hsl(210 15% 45%)', opacity: 0.45 }} />
              земля/посадка ({nGround})
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block w-3 h-3 rounded-sm" style={{ background: 'hsl(0 80% 55%)', opacity: 0.45 }} />
              пины/столкновение ({nCrash})
            </span>
          </div>
        </div>
      </div>

      {visible.length ? (
        <div className="rounded-md border p-3">
          <p className="mb-2 text-xs text-muted-foreground">
            Сигналы совмещены по времени. Сетпоинт показан пунктиром.
            {scales.length > 1 && ' Для разных единиц используются отдельные шкалы, значения доступны при наведении.'}
          </p>
          {last > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => zoom(0.5)} disabled={span <= 1}>Приблизить</Button>
              <Button size="sm" variant="outline" onClick={() => zoom(2)} disabled={span === last}>Отдалить</Button>
              <Button size="sm" variant="ghost" onClick={() => setRange(null)} disabled={span === last}>Весь лог</Button>
              <output className="text-xs text-muted-foreground">{from.toFixed(2)}–{to.toFixed(2)} с</output>
            </div>
          )}
          <div className="h-[380px]">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={rows} margin={{ top: 4, right: 12, bottom: 0, left: -8 }}>
                <CartesianGrid stroke={GRID} strokeDasharray="3 3" />
                <XAxis dataKey="t" tick={{ fontSize: 11 }} unit=" с" stroke={TICK}
                  domain={[from, Math.max(to, from + 0.001)]} allowDataOverflow type="number" />
                {scales.map((g) => (
                  <YAxis key={scaleFor(g)} yAxisId={scaleFor(g)} unit={g.unit ? ' ' + g.unit : ''}
                    hide={scaleFor(g) !== mainScale} tick={{ fontSize: 11 }} stroke={TICK} />
                ))}
                <Tooltip
                  labelFormatter={(value: number) => value.toFixed(3) + ' с'}
                  formatter={(value: number, name: string, entry) =>
                    [value.toFixed(2) + (entry.unit ?? ''), name]}
                  contentStyle={{ background: 'hsl(var(--popover))', border: '1px solid hsl(var(--border))', fontSize: 12 }}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                {excluded.filter((s) => s.fromMs < to * 1000 && s.toMs > from * 1000).map((s, i) => (
                  <ReferenceArea key={i} yAxisId={mainScale} x1={Math.max(from, s.fromMs / 1000)} x2={Math.min(to, s.toMs / 1000)}
                    fill={s.kind === 'crash' ? 'hsl(0 80% 55%)' : 'hsl(210 15% 45%)'}
                    fillOpacity={0.18} stroke="none" />
                ))}
                {visible.flatMap((g) => g.traces.map((trace) => {
                  const key = g.id + '-' + trace.name
                  const name = g.traces.length > 1 ? g.label + ' ' + trace.name : g.label
                  return <Line key={key} type="linear" dataKey={key} name={name}
                    yAxisId={scaleFor(g)} unit={g.unit ? ' ' + g.unit : ''} stroke={trace.color}
                    strokeDasharray={g.id === 'sp' ? '5 3' : undefined}
                    dot={false} strokeWidth={1.3} isAnimationActive={false} />
                }))}
              </LineChart>
            </ResponsiveContainer>
          </div>
          {last > 0 && (
            <>
              <p className="my-2 text-xs text-muted-foreground">Перетащите границы или весь интервал на шкале обзора.</p>
              <div className="h-14">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={overview}>
                    <Brush dataKey="t" height={46} travellerWidth={12} startIndex={startIndex} endIndex={endIndex}
                      stroke="hsl(var(--primary))" fill="hsl(var(--card))"
                      tickFormatter={(value: number) => value.toFixed(2) + ' с'}
                      onChange={({ startIndex, endIndex }) => {
                        if (startIndex !== undefined && endIndex !== undefined && endIndex > startIndex) {
                          setRange({ startIndex, endIndex })
                        }
                      }}>
                      <LineChart>
                        <Line dataKey="value" stroke="hsl(var(--primary))" strokeOpacity={0.55}
                          dot={false} isAnimationActive={false} />
                      </LineChart>
                    </Brush>
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </>
          )}
        </div>
      ) : <p className="text-sm text-muted-foreground">Выберите сигналы для графика.</p>}
    </div>
  )
}
