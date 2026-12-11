import type { LoadedLog } from './LogSection'
import type { SharpnessProfile } from '@/lib/tune/engine'
import { goals, responseScore, summarizeResponse } from '@/lib/tune/response'

export function snapshot({ log, metrics, fileName, buf }: LoadedLog) {
  const stats = summarizeResponse(metrics)
  if (!stats || log.truncated || log.headers['Firmware revision']?.includes('(SYNTHETIC DEMO)')) return null
  const label = fileName + ' · №' + (log.logIndex + 1)
  const id = [label, buf.length, log.durationMs, log.headers.ff_weight, stats.error].join('|')
  return { id, label, stats }
}

export type Snapshot = NonNullable<ReturnType<typeof snapshot>>

export default function ResponseComparison({ rows, current, profile, onProfile, onReset }: {
  rows: Snapshot[]
  current: Snapshot | null
  profile: SharpnessProfile
  onProfile: (value: SharpnessProfile) => void
  onReset: () => void
}) {
  const ranked = rows.map(row => ({ ...row, score: responseScore(row.stats, profile) }))
    .sort((a, b) => b.score - a.score)
  return (
    <div className="mb-4 space-y-3 rounded-2xl border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">Цель отклика</h3>
        <div className="flex flex-wrap gap-1 rounded-xl bg-muted p-1 text-xs">
          {(Object.keys(goals) as SharpnessProfile[]).map(goal => (
            <button type="button" key={goal} aria-pressed={profile === goal} onClick={() => onProfile(goal)}
              className="rounded-lg px-3 py-2 text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-primary">
              {goals[goal]}
            </button>
          ))}
        </div>
      </div>
      <p className="text-sm">{profile === 'soft' ? 'Приоритет — меньше быстрых колебаний ошибки в поворотах.'
        : profile === 'sharp' ? 'Приоритет — точное следование сетпоинту с минимальным сдвигом.'
        : 'Баланс точности, плавности, сдвига и амплитуды отклика.'}</p>
      {ranked.length > 1 && <details className="space-y-3">
        <summary className="cursor-pointer text-xs text-primary">Сравнение пресетов · {ranked.length}</summary>
      {!current && <p className="text-xs text-muted-foreground">Текущий лог вне рейтинга. Нужна полная запись с 8 пригодными участками на каждой оси Roll и Pitch.</p>}
      {ranked.length > 0 && <div className="overflow-x-auto">
        <table className="w-full whitespace-nowrap text-right text-xs tabular-nums">
          <thead className="text-muted-foreground"><tr>
            {['Запись', 'Балл ↑', 'Ошибка ↓', 'Сдвиг ↓', 'Колебания ↓', 'Амплитуда Δ ↓', 'Участки R/P'].map(h =>
              <th className="p-2 font-normal first:text-left" key={h}>{h}</th>)}
          </tr></thead>
          <tbody>{ranked.map(({ id, label, stats, score }) => (
            <tr key={id} className={'border-t ' + (current?.id === id ? 'bg-primary/10' : '')}>
              <td className="p-2 text-left">{label}{current?.id === id && <span className="ml-2 text-primary">открыт</span>}</td>
              <td className="p-2 font-semibold text-primary">{score.toFixed(1)}</td>
              <td className="p-2">{stats.error.toFixed(1)}%</td>
              <td className="p-2">{stats.shift.toFixed(1)} мс</td>
              <td className="p-2">{stats.ripple.toFixed(1)} °/с</td>
              <td className="p-2">{stats.gainError.toFixed(1)}%</td>
              <td className="p-2">{stats.windows}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span>{ranked[0].score === ranked[1].score ? 'Лучший балл делят несколько записей' : 'Лидер по цели — ' + ranked[0].label}</span>
        <button type="button" className="text-primary hover:underline" onClick={onReset}>Сбросить сравнение</button>
      </div>
      <details className="text-xs leading-relaxed text-muted-foreground">
        <summary className="cursor-pointer">Как читать баллы и сравнивать полёты</summary>
        Балл из 100 — ориентир по выбранным поворотам Roll и Pitch. Сравнивайте одну сборку на похожих манёврах и газе.
        Ошибка — RMS без сдвига относительно разброса команды. Сдвиг — оценка опережения или задержки по модулю.
        Колебания показывают быстрые изменения ошибки за ±5 мс. Амплитуда Δ — отклонение усиления от единицы.
        Небольшой разрыв стоит проверить повторным полётом. Нагрев и запас тяги в балл не входят.
      </details>
      </details>}
    </div>
  )
}
