import { CartesianGrid, Legend, Line, LineChart, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { LogMetrics } from '@/lib/analyze/metrics'

const axes = [
  { key: 'roll', name: 'Roll', color: '#b983ff' },
  { key: 'pitch', name: 'Pitch', color: '#f5bc54' },
  { key: 'yaw', name: 'Yaw', color: '#69baff' },
] as const

export default function GyroSpectrum({ metrics, filters, original }: {
  metrics: LogMetrics
  filters: Record<string, number>
  original?: Record<string, number>
}) {
  const bands = [1, 2].flatMap(slot => {
    const key = 'gyro_notch' + slot
    const center = filters[key + '_hz']
    const cutoff = filters[key + '_cutoff']
    return original?.[key + '_hz'] === 0 && center > cutoff && cutoff > 0
      ? [{ slot, center, cutoff, upper: Math.round(center ** 2 / cutoff) }]
      : []
  })
  const peaks = metrics.resonances ?? []
  const data = metrics.spectrum.map(bin => ({
    hz: Math.round(bin.hz * 10) / 10,
    roll: Math.sqrt(bin.roll),
    pitch: Math.sqrt(bin.pitch),
    yaw: Math.sqrt(bin.yaw),
  }))
  return (
    <section className="space-y-3 rounded-lg border p-3 sm:p-4">
      <h3 className="text-sm font-semibold">Спектр гироскопа</h3>
      {data.length ? <>
        <p className="text-xs text-muted-foreground">Средний спектр по участкам полёта. Пунктир отмечает устойчивые пики. Заливка показывает примерную полосу подавления рекомендованного notch-фильтра.</p>
        <div className="h-72 min-w-0">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={{ top: 16, right: 12, bottom: 8, left: 0 }}>
              <CartesianGrid stroke="#ffffff16" />
              <XAxis dataKey="hz" type="number" domain={[0, 'dataMax']} tick={{ fontSize: 11 }}
                tickFormatter={hz => Math.round(hz) + ' Гц'} />
              <YAxis width={48} tick={{ fontSize: 11 }} unit="°/с" />
              <Tooltip labelFormatter={hz => hz + ' Гц'} formatter={(value: number) => value.toFixed(2) + ' °/с'}
                contentStyle={{ background: '#181322', borderColor: '#584a6a', color: '#f0eaf8' }} />
              <Legend />
              {bands.map(band => <ReferenceArea key={band.slot} x1={band.cutoff} x2={band.upper}
                fill="#41ddb0" fillOpacity={0.24} stroke="#41ddb0" ifOverflow="hidden" />)}
              {axes.map(axis => <Line key={axis.key} dataKey={axis.key} name={axis.name} stroke={axis.color}
                dot={false} isAnimationActive={false} />)}
              {peaks.map(peak => <ReferenceLine key={peak.hz} x={peak.hz} stroke="#d7cced" strokeDasharray="4 4" />)}
            </LineChart>
          </ResponsiveContainer>
        </div>
        <p className="text-xs text-muted-foreground">{peaks.length
          ? 'Устойчивые пики · ' + peaks.map(p => p.hz + ' Гц (' + p.axis + ')').join(', ')
          : metrics.resonances ? 'Устойчивых пиков не обнаружено.' : 'Для проверки устойчивости пиков нужны участки на разных уровнях газа и записанный сетпоинт.'}</p>
        {bands.map(band => <p key={band.slot} className="text-xs text-emerald-300">
          Notch {band.slot} · центр {band.center} Гц · полоса ≈ {band.cutoff}–{band.upper} Гц
        </p>)}
      </> : <p className="text-xs text-muted-foreground">Для спектра нужны непрерывные участки полёта с записью гироскопа и газа от 500 Гц.</p>}
    </section>
  )
}
