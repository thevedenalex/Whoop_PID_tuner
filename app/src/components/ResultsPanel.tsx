import { useMemo, useState } from 'react'
import { Copy, CheckCircle2, AlertTriangle, Activity, TerminalSquare, Info, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  ReferenceLine,
} from 'recharts'
import type { TuneResult } from '@/lib/tune/engine'
import type { LogMetrics } from '@/lib/analyze/metrics'
import { LPF_TYPES, type LogSettings } from '@/lib/bbl/settings'
import type { ParsedLog } from '@/lib/bbl/types'
import { AXIS } from '@/lib/bbl/types'
import GyroSpectrum from '@/components/GyroSpectrum'
import { goals } from '@/lib/tune/response'
import type { SharpnessProfile } from '@/lib/tune/engine'
import LogCharts from '@/components/LogCharts'
import { getField } from '@/lib/bbl/parser'

function fmt(v: number | null, suffix = '', digits = 0): string {
  if (v === null || v === undefined) return '—'
  return v.toFixed(digits) + suffix
}

function StatCard(props: { title: string; value: string; ok?: boolean | null; hint?: string }) {
  return (
    <div className="rounded-md border bg-muted/40 px-3 py-2.5">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{props.title}</div>
      <div
        className={`text-lg font-mono-data font-semibold ${
          props.ok === true ? 'text-emerald-400' : props.ok === false ? 'text-amber-400' : ''
        }`}
      >
        {props.value}
      </div>
      {props.hint && <div className="text-[11px] text-muted-foreground">{props.hint}</div>}
    </div>
  )
}

export default function ResultsPanel(props: {
  profile: SharpnessProfile
  source?: string
  tune: TuneResult
  metrics: LogMetrics | null
  hasLog: boolean
  log: ParsedLog | null
  logSettings: LogSettings | null
  tab: string
  onTab: (tab: string) => void
}) {
  const { tune, metrics, hasLog, log, logSettings } = props
  const [copiedText, setCopiedText] = useState('')
  const [chartAxis, setChartAxis] = useState(0)
  // ручные правки PID (ключ 'p_roll' и т.д., строка); null — правок нет
  const [pidDraft, setPidDraft] = useState(null as { [key: string]: string } | null)

  type Ax = 'roll' | 'pitch' | 'yaw'
  type Lt = 'p' | 'i' | 'd'
  const pidVal = (ax: Ax, l: Lt): number => {
    if (pidDraft) {
      const v = parseInt(pidDraft[l + '_' + ax] ?? '', 10)
      if (!isNaN(v)) return Math.max(0, Math.min(250, v))
    }
    return tune.pid[ax][l]
  }
  const pidText = (ax: Ax, l: Lt): string =>
    pidDraft && l + '_' + ax in pidDraft ? pidDraft[l + '_' + ax] : String(tune.pid[ax][l])
  const setCell = (ax: Ax, l: Lt, txt: string) => {
    setPidDraft({ ...(pidDraft ?? {}), [l + '_' + ax]: txt.replace(/[^\d]/g, '').slice(0, 3) })
  }
  const pidDirty = pidDraft !== null && Object.values(pidDraft).some((v) => v !== '')

  const cliLines = tune.cli.filter((line) => line !== 'save')
  const isDemo = log?.headers['Firmware revision']?.includes('(SYNTHETIC DEMO)')
  if (tune.cliAvailable && pidDirty) {
    for (const axis of AXIS) {
      for (const term of ['p', 'i', 'd'] as const) {
        const key = term + '_' + axis
        const draft = pidDraft?.[key]
        if (!draft) continue
        const index = cliLines.findIndex((line) => line.startsWith('set ' + key + ' ='))
        if (index >= 0) cliLines.splice(index, 1)
        const value = pidVal(axis, term)
        if (value !== logSettings?.pid[axis][term]) cliLines.push('set ' + key + ' = ' + value)
      }
    }
  }
  const hasCommands = cliLines.some((line) => line.startsWith('set '))
  if (hasCommands) cliLines.push('save')

  const availableAxes = AXIS.map((_, axis) => Boolean(log &&
    (getField(log, 'gyroADC[' + axis + ']') || getField(log, 'setpoint[' + axis + ']'))))
  const shownAxis = availableAxes[chartAxis] ? chartAxis : availableAxes.indexOf(true)
  const chartStep = metrics?.steps.find((step) => step.axis === shownAxis)
  const tracking = metrics?.axes[shownAxis]?.tracking
  const focusMs = tracking && tracking.windows >= 3 ? tracking.worstAtMs : null
  const chartData = useMemo(() => {
    if (chartStep) return chartStep.trace.map((point) => ({
      t: point.t, 'Сетпоинт': point.sp, 'Гироскоп': point.gyro,
    }))
    if (!log) return []
    const time = getField(log, 'time')
    const gyro = getField(log, 'gyroADC[' + shownAxis + ']')
    const setpoint = getField(log, 'setpoint[' + shownAxis + ']')
    const command = setpoint ?? gyro
    if (!time?.length || !command) return []
    const windowSize = Math.min(time.length, Math.max(100, Math.round((log.loopHz || 1000) * 1.5)))
    let peak = 0
    if (focusMs !== null) {
      const target = time[0] + (focusMs + 100) * 1000
      while (peak + 1 < time.length && time[peak] < target) peak++
    } else {
      for (let i = 1; i < time.length; i++) {
        if (Math.abs(command[i]) > Math.abs(command[peak])) peak = i
      }
    }
    const first = Math.max(0, Math.min(peak - Math.floor(windowSize / 2), time.length - windowSize))
    const rows = []
    const stride = Math.max(1, Math.ceil(windowSize / 400))
    for (let i = first; i < first + windowSize; i += stride) {
      rows.push({ t: (time[i] - time[first]) / 1000, 'Сетпоинт': setpoint?.[i], 'Гироскоп': gyro?.[i] })
    }
    return rows
  }, [shownAxis, chartStep, focusMs, log])

  const cliText = cliLines.join('\n')
  const copied = copiedText !== '' && copiedText === cliText
  const copyCli = async () => {
    try {
      await navigator.clipboard.writeText(cliText)
      setCopiedText(cliText)
      toast.success('CLI-команды скопированы')
      setTimeout(() => setCopiedText(''), 2000)
    } catch {
      toast.error('Буфер обмена недоступен. Выделите команды в поле и скопируйте вручную.')
    }
  }

  const cliBlock = (
    <section className="space-y-3 rounded-xl border border-primary/25 bg-primary/5 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{isDemo ? 'Пример CLI · демо' : hasCommands ? (hasLog ? 'Готовый CLI для Betaflight' : 'Рекомендованный стартовый тюн') :
            tune.cliAvailable ? 'Корректировки не выбраны' : 'CLI недоступен'}</h3>
          {!hasLog && <p className="text-xs text-muted-foreground">{goals[props.profile]} · {tune.frameClass} мм · {tune.auw.toFixed(1)} г</p>}
          {props.source && <p className="break-all text-xs text-muted-foreground">{props.source}</p>}
        </div>
        {hasCommands && <Button size="sm" onClick={() => void copyCli()} className="gap-2">
          {copied ? <CheckCircle2 className="size-4" /> : <Copy className="size-4" />}
          {copied ? 'Скопировано' : 'Скопировать CLI'}
        </Button>}
      </div>
      {hasCommands ? <>
        <pre className="scroll-slim overflow-auto rounded-lg bg-black/50 p-3 font-mono-data text-xs leading-relaxed max-h-72">{cliText}</pre>
        {cliLines.some(line => line.startsWith('set gyro_notch')) && (
          <p className="text-xs text-amber-400">Статические notch-фильтры гироскопа действуют во всех PID-профилях.</p>
        )}
        {!isDemo && <p className="text-xs text-muted-foreground">{hasLog
          ? 'Сохраните резервную копию. Вставьте команды в CLI активного профиля из этого лога. Команда save сохранит изменения и перезагрузит контроллер.'
          : 'Пресет рассчитан по комплектующим, весу и цели. Для точной настройки по отклику и вибрациям загрузите Blackbox. Сверьте активный PID-профиль перед применением.'}</p>}
      </> : <p className="text-sm text-muted-foreground">{tune.warnings[0] ??
        'По доступным данным нет обоснованных изменений. Исходные настройки сохранены, вставлять команды не нужно.'}</p>}
    </section>
  )
  const score = tune.score

  return (
    <Card className="min-w-0 gap-4">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <CardTitle className="text-lg flex items-center gap-2">
            <TerminalSquare className="w-4 h-4 text-primary" />
            Результаты настройки
          </CardTitle>
          {score !== null && (
            <Badge
              variant="outline"
              className={`font-mono-data text-sm px-3 py-1 ${
                score >= 80
                  ? 'border-emerald-500/50 text-emerald-400'
                  : score >= 50
                    ? 'border-amber-500/50 text-amber-400'
                    : 'border-red-500/50 text-red-400'
              }`}
            >
              Оценка записи: {score}/100
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent>
        <Tabs value={props.tab} onValueChange={props.onTab}>
          <TabsList className="mb-4 h-auto flex w-full flex-wrap justify-start gap-1 p-1 sm:w-fit">
            <TabsTrigger value="pid">PID-таблица</TabsTrigger>
            <TabsTrigger value="analysis">Анализ лога</TabsTrigger>
            <TabsTrigger value="charts" disabled={!hasLog}>
              Графики лога
            </TabsTrigger>
            <TabsTrigger value="cli">CLI diff</TabsTrigger>
            <TabsTrigger value="why">Рекомендации</TabsTrigger>
          </TabsList>

          {/* ---------------- PID table ---------------- */}
          <TabsContent value="pid" className="space-y-4">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-xs text-muted-foreground">
                {hasLog ? (tune.cliAvailable ? 'Итоговые PID по записи. Все изменения учтены в CLI.' : 'Автоматический экспорт для этой записи недоступен.') : tune.cliAvailable ? 'PID можно редактировать. Изменения попадут в CLI.' : 'Загрузите поддерживаемый лог с PID в заголовке, чтобы экспортировать изменения.'}
              </p>
              {pidDirty && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs gap-1.5 ml-auto"
                  onClick={() => setPidDraft(null)}
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Сбросить к рекомендованным
                </Button>
              )}
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Ось</TableHead>
                  <TableHead className="text-right">P</TableHead>
                  <TableHead className="text-right">I</TableHead>
                  <TableHead className="text-right">D</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {AXIS.map((ax) => (
                  <TableRow key={ax}>
                    <TableCell className="capitalize font-medium">{ax}</TableCell>
                    {(['p', 'i', 'd'] as const).map((l) => (
                      <TableCell key={l} className="text-right">
                        {hasLog ? <span className="font-mono-data">{logSettings ? tune.pid[ax][l] : '—'}</span> : <input
                          className={`w-16 bg-transparent border rounded px-1.5 py-0.5 text-right font-mono-data text-base focus:outline-none focus:border-primary ${
                            pidDirty && l + '_' + ax in (pidDraft ?? {})
                              ? 'border-amber-500/60 text-amber-300'
                              : 'border-border'
                          }`}
                          inputMode="numeric"
                          aria-label={ax + ' ' + l.toUpperCase()}
                          disabled={!tune.cliAvailable}
                          onBlur={(e) => {
                            if (e.target.value) setCell(ax, l, String(pidVal(ax, l)))
                          }}
                          value={pidText(ax as Ax, l)}
                          onChange={(e) => setCell(ax as Ax, l, e.target.value)}
                        />}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-5 gap-y-2 text-xs">
              {Object.entries(tune.filters).map(([k, v]) => (
                <div key={k} className="flex min-w-0 justify-between gap-3 border-b border-border/50 py-1.5">
                  <span className="text-muted-foreground font-mono-data truncate">{k}</span>
                  <span className="font-mono-data shrink-0">{k.endsWith('_type') ? LPF_TYPES[v] ?? v : v}</span>
                </div>
              ))}
            </div>
            {!hasLog && (
              <p className="text-xs text-muted-foreground">
                Стартовый пресет · {tune.frameClass} мм · {tune.auw.toFixed(1)} г
              </p>
            )}
          </TabsContent>

          {/* ---------------- Analysis ---------------- */}
          <TabsContent value="analysis" className="space-y-4">
            {!metrics && <p className="text-sm text-muted-foreground">Лог не загружен.</p>}
            {metrics && (
              <>
                {metrics.notes.map((n, i) => (
                  <p key={i} className="text-xs text-amber-400/90 flex gap-1.5 items-start">
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    {n}
                  </p>
                ))}
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                  <StatCard
                    title="Полёт (в анализе)"
                    value={fmt(metrics.flight.flightPct, '%', 0)}
                    hint={metrics.flight.frames.toLocaleString('ru-RU') + ' фреймов'}
                  />
                  <StatCard
                    title="Земля / посадка"
                    value={fmt(metrics.flight.groundPct, '%', 0)}
                    ok={metrics.flight.groundPct < 5}
                  />
                  <StatCard
                    title="Пины моторов"
                    value={fmt(metrics.flight.crashPinPct, '%', 0)}
                    ok={metrics.flight.crashPinPct === 0}
                  />
                  <StatCard
                    title="Исключено сегментов"
                    value={String(metrics.excluded.length)}
                    ok={metrics.excluded.length === 0}
                    hint="см. вкладку «Графики лога»"
                  />
                </div>

                <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                  Качество отклика и шум
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                  {AXIS.map((ax, a) => (
                    <div key={ax} className="rounded-md border bg-muted/40 px-3 py-2">
                      <div className="text-[11px] uppercase tracking-wide text-muted-foreground capitalize">
                        {ax} · перелёт
                      </div>
                      <div className="font-mono-data text-base">
                        {fmt(metrics.axes[a].overshootPct, '%', 0)}
                        <span className="text-xs text-muted-foreground">
                          {' '}
                          · {metrics.axes[a].events} ступ.
                        </span>
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        установление {fmt(metrics.axes[a].settleMs, ' мс')} · задержка{' '}
                        {fmt(metrics.axes[a].delayMs, ' мс')}
                      </div>
                    </div>
                  ))}
                  <StatCard
                    title="Шум на малом газе"
                    value={fmt(metrics.noiseHoverDps, ' °/с', 1)}
                  />
                  <StatCard
                    title="Шум на газе"
                    value={fmt(metrics.noiseFullDps, ' °/с', 1)}
                    ok={metrics.noiseFullDps === null ? null : metrics.noiseFullDps <= 28 && (metrics.noiseRatio ?? 0) <= 2.6}
                    hint={metrics.noiseRatio !== null ? `×${metrics.noiseRatio.toFixed(1)} к малому газу` : undefined}
                  />
                  <StatCard
                    title="Моторы в упор"
                    value={fmt(metrics.motorSatPct, '%', 1)}
                    ok={metrics.motorSatPct === null ? null : metrics.motorSatPct <= 3}
                  />
                  <StatCard
                    title="Задержка отклика"
                    value={fmt(metrics.latencyMs, ' мс')}
                    ok={metrics.latencyMs === null ? null : metrics.latencyMs <= 25}
                  />
                </div>

                {chartData.length > 0 ? (
                  <div className="rounded-md border p-3">
                    <div className="flex items-center gap-2 mb-2">
                      <Activity className="w-4 h-4 text-primary" />
                      <span className="text-sm font-medium">{chartStep ? 'Шаговый отклик' : 'Фрагмент полёта'}</span>
                      <div className="ml-auto flex gap-1">
                        {AXIS.map((ax, a) => (
                          <Button
                            key={ax}
                            size="sm"
                            variant={shownAxis === a ? 'default' : 'outline'}
                            disabled={!availableAxes[a]}
                            className="h-7 text-xs capitalize"
                            onClick={() => setChartAxis(a)}
                          >
                            {ax}
                          </Button>
                        ))}
                      </div>
                    </div>
                    <div className="h-64">
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={chartData} margin={{ top: 4, right: 8, bottom: 0, left: -18 }}>
                          <CartesianGrid stroke="hsl(210 18% 14%)" strokeDasharray="3 3" />
                          <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tick={{ fontSize: 11 }} tickFormatter={(value: number) => value.toFixed(0)} unit=" мс" stroke="hsl(200 10% 55%)" />
                          <YAxis tick={{ fontSize: 11 }} unit="°/с" stroke="hsl(200 10% 55%)" />
                          <Tooltip
                            contentStyle={{
                              background: 'hsl(210 28% 8%)',
                              border: '1px solid hsl(210 18% 18%)',
                              fontSize: 12,
                            }}
                          />
                          <Legend wrapperStyle={{ fontSize: 12 }} />
                          {chartStep && <ReferenceLine x={0} stroke="hsl(210 18% 25%)" />}
                          <Line type="stepAfter" dataKey="Сетпоинт" stroke="hsl(var(--primary))" dot={false} strokeWidth={2} isAnimationActive={false} />
                          <Line type="monotone" dataKey="Гироскоп" stroke="hsl(45 90% 55%)" dot={false} strokeWidth={1.5} isAnimationActive={false} />
                        </LineChart>
                      </ResponsiveContainer>
                    </div>
                    {!chartStep && (
                      <p className="mt-2 text-xs text-muted-foreground">
                        {focusMs !== null
                          ? 'Показан манёвр с максимальной ошибкой слежения среди отобранных участков, с ' + (focusMs / 1000).toFixed(2) + ' с записи.'
                          : 'Показан участок вокруг максимальной команды или скорости вращения.'}
                      </p>
                    )}
                  </div>
                ) : (
                  hasLog &&
                  metrics.hasGyro && (
                    <p className="text-sm text-muted-foreground">
                      Для графика нужны временные метки и данные гироскопа или сетпоинта.
                    </p>
                  )
                )}
              </>
            )}
          </TabsContent>

          {/* ---------------- Raw log charts ---------------- */}
          <TabsContent value="charts" className="space-y-4">
            {!log || !metrics ? (
              <p className="text-sm text-muted-foreground">Сначала загрузите .bbl-лог.</p>
            ) : (
              <>
                <GyroSpectrum metrics={metrics} filters={tune.filters} original={logSettings?.filters} />
                <LogCharts log={log} metrics={metrics} />
              </>
            )}
          </TabsContent>

          {/* ---------------- CLI ---------------- */}
          <TabsContent value="cli">{cliBlock}</TabsContent>

          {/* ---------------- Why ---------------- */}
          <TabsContent value="why" className="space-y-3">
            {hasLog && cliBlock}
            {hasLog && tune.warnings.slice(hasCommands ? 0 : 1).map(w => <p key={w} className="text-xs text-amber-400">{w}</p>)}
            {hasLog && tune.explanations.filter(e => !e.setting.startsWith('f_')).map(e => (
              <p key={e.setting} className="text-sm"><strong>{e.setting} {e.from} → {e.to}</strong> · {e.reason}</p>
            ))}
            {tune.advice.length > 0 && (
              <section className="space-y-3">
                <h3 className="text-sm font-semibold">Рекомендации по полёту</h3>
                {tune.advice.map(({ title, detail, action }) => (
                  <div key={title} className="rounded-lg border bg-muted/40 p-3 space-y-1.5">
                    <h4 className="text-sm font-semibold text-primary">{title}</h4>
                    <p className="text-sm leading-relaxed">{action}</p>
                    <p className="text-xs text-muted-foreground">{detail}</p>
                  </div>
                ))}
              </section>
            )}
            {logSettings && logSettings.hasPid && (
              <div className="rounded-md border bg-muted/40 px-3 py-3 space-y-2">
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
                  PID на момент записи
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {AXIS.map((ax) => (
                    <div key={ax} className="rounded border bg-background/50 px-2 py-1.5 text-center">
                      <div className="text-[10px] uppercase tracking-wide text-muted-foreground capitalize">{ax}</div>
                      <div className="font-mono-data text-sm">
                        {logSettings.pid[ax].p} / {logSettings.pid[ax].i} / {logSettings.pid[ax].d}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="rounded-md border bg-muted/40 px-3 py-3 space-y-2">
              <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
                Оценка задержки известных LPF
              </div>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
                <StatCard
                  title="Задержка гироскопа"
                  value={tune.delay.gyroMs.toFixed(1) + ' мс'}
                />
                <StatCard title="Задержка D-term" value={tune.delay.dtermMs.toFixed(1) + ' мс'} />
                <StatCard
                  title="Сумма LPF"
                  value={tune.delay.totalMs.toFixed(1) + ' мс'}
                  hint={'гоночная база: ' + tune.delay.baseTotalMs.toFixed(1) + ' мс'}
                />
                {tune.delay.logTotalMs !== null && (
                  <StatCard
                    title="Как летал (из лога)"
                    value={tune.delay.logTotalMs.toFixed(1) + ' мс'}
                    hint={
                      'рекомендация: ' +
                      (tune.delay.totalMs - tune.delay.logTotalMs).toFixed(1) +
                      ' мс относительно лога'
                    }
                    ok={tune.delay.totalMs - tune.delay.logTotalMs <= 0}
                  />
                )}
                <StatCard
                  title="Относительно базы"
                  value={(tune.delay.deltaMs > 0 ? '+' : '') + tune.delay.deltaMs.toFixed(1) + ' мс'}
                  ok={tune.delay.deltaMs <= 0}
                />
                {metrics && metrics.latencyMs !== null && (
                  <StatCard
                    title="Отклик (из лога)"
                    value={metrics.latencyMs.toFixed(0) + ' мс'}
                    ok={metrics.latencyMs < 25}
                  />
                )}
              </div>
              <p className="text-[11px] text-muted-foreground">
                Низкочастотная оценка для минимального среза динамических LPF. RPM-фильтр и нотчи в сумму не входят.
              </p>
            </div>
            {tune.explanations.length === 0 && !hasLog && (
              <p className="text-sm text-muted-foreground flex items-center gap-2">
                <Info className="w-4 h-4" />
                Автоматических корректировок нет.
              </p>
            )}
            {!hasLog && tune.explanations.map((e, i) => (
              <div key={i} className="rounded-md border bg-muted/40 px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-mono-data text-primary">{e.setting}</span>
                  <span className="text-muted-foreground line-through">{e.from}</span>
                  <span>→</span>
                  <span className="font-mono-data">{e.to}</span>
                </div>
                <p className="text-xs text-muted-foreground mt-1">{e.reason}</p>
              </div>
            ))}
            {!hasLog && tune.warnings.map((w, i) => (
              <p key={'w' + i} className="text-xs text-amber-400/90 flex gap-1.5 items-start">
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                {w}
              </p>
            ))}
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  )
}
