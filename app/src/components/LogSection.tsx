import { useCallback, useRef, useState } from 'react'
import { Upload, Loader2, Play, AudioLines } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { parseBbl, listLogStarts } from '@/lib/bbl/parser'
import { analyzeLog } from '@/lib/analyze/metrics'
import LogInfoBar from '@/components/LogInfoBar'
import type { ParsedLog } from '@/lib/bbl/types'
import type { LogMetrics } from '@/lib/analyze/metrics'

export interface LoadedLog {
  log: ParsedLog
  metrics: LogMetrics
  fileName: string
  buf: Uint8Array // буфер файла — для переключения между логами
  sizes: number[] // размер каждого лога в байтах
}

export default function LogSection(props: {
  onLoaded: (l: LoadedLog) => void
  log: ParsedLog | null
  fileName: string | null
  sizes: number[] | null
  switching: boolean
  error: string | null
  onSelectLog: (index: number) => void
  onClear: () => void
}) {
  const inputRef = useRef(null as HTMLInputElement | null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)

  const handleFile = useCallback(
    async (file: File | null, fromDemo: boolean) => {
      setBusy(true)
      setLocalError(null)
      setProgress('Чтение файла…')
      try {
        let buf: Uint8Array
        let name: string
        if (fromDemo) {
          const resp = await fetch(import.meta.env.BASE_URL + 'demo.bbl')
          if (!resp.ok) throw new Error('демо-лог не найден (demo.bbl)')
          buf = new Uint8Array(await resp.arrayBuffer())
          name = 'demo.bbl (синтетический)'
        } else {
          if (!file) return
          buf = new Uint8Array(await file.arrayBuffer())
          name = file.name
        }
        setProgress('Разбор заголовков…')
        // Проверяем крупные записи первыми, пропуская пустые и нечитаемые.
        const starts = listLogStarts(buf)
        const sizes = starts.map((s, i) => (i + 1 < starts.length ? starts[i + 1] : buf.length) - s)
        const order = sizes.map((_, i) => i).sort((a, b) => sizes[b] - sizes[a])
        let log: ParsedLog | undefined
        let lastError: unknown
        for (const index of order) {
          try {
            const candidate = await parseBbl(buf, index, (frames) => setProgress('Кадров прочитано: ' + frames.toLocaleString('ru-RU')))
            if (candidate.frameCount > 0) log ??= candidate
            if (!candidate.truncated && candidate.frameCount >= 100 &&
              ['gyroADC[0]', 'gyroADC[1]', 'gyroADC[2]'].every((field) => candidate.data[field])) {
              log = candidate
              break
            }
          } catch (error) {
            lastError = error
          }
        }
        if (!log) throw lastError ?? new Error('В файле нет читаемых записей Blackbox')
        setProgress('Анализ полёта…')
        await new Promise((r) => setTimeout(r, 10))
        const metrics = analyzeLog(log)
        props.onLoaded({ log, metrics, fileName: name, buf, sizes })
        setProgress(null)
      } catch (e) {
        setLocalError(e instanceof Error ? e.message : String(e))
        setProgress(null)
      } finally {
        setBusy(false)
      }
    },
    [props]
  )

  return (
    <Card className="gap-0 py-0">
      <div className="log-panel-row">
        <CardHeader className="flex flex-row items-center gap-3 p-0">
          <span className="panel-icon"><AudioLines size={21} /></span>
          <div>
            <CardTitle className="text-lg">Blackbox-лог</CardTitle>
            <p className="text-sm text-muted-foreground mt-1.5">Запись полёта Betaflight</p>
          </div>
        </CardHeader>
        <button
          type="button"
          disabled={busy || props.switching}
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragOver(false)
            const f = e.dataTransfer.files?.[0]
            if (f && !busy && !props.switching) void handleFile(f, false)
          }}
          className={`log-drop ${
            dragOver ? 'border-primary bg-accent' : 'border-border hover:border-muted-foreground/50'
          } ${busy ? 'opacity-50 pointer-events-none' : ''}`}
        >
          {busy ? (
            <>
              <Loader2 className="w-5 h-5 text-primary animate-spin" />
              <p className="text-sm text-muted-foreground">{progress ?? 'Обработка…'}</p>
            </>
          ) : (
            <>
              <Upload className="w-5 h-5 text-primary shrink-0" />
              <span><strong>{props.log ? 'Заменить файл' : 'Выбрать файл'}</strong> <span>или перетащить сюда</span></span>
              <span className="log-format">.BBL</span>
            </>
          )}
        </button>
        <input
          ref={inputRef}
          type="file"
          accept=".bbl,.BFL,.txt"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void handleFile(f, false)
            e.target.value = ''
          }}
        />
        <Button
          variant="outline"
          disabled={busy || props.switching}
          onClick={() => void handleFile(null, true)}
          className="gap-2"
        >
          <Play className="w-4 h-4" />
          Открыть демо
        </Button>
      </div>
      <span className="sr-only" role="status">{progress}</span>
      {(props.log || props.error || localError) && (
        <CardContent className="log-panel-details">
          {localError && (
            <p role="alert" className="text-sm text-destructive bg-destructive/10 rounded-md px-3 py-2">{localError}</p>
          )}
          <LogInfoBar
            log={props.log}
            fileName={props.fileName}
            sizes={props.sizes}
            switching={props.switching}
            error={props.error}
            onSelectLog={props.onSelectLog}
          />
          {props.log && (
            <Button variant="ghost" size="sm" onClick={props.onClear} disabled={busy || props.switching}>
              Закрыть лог
            </Button>
          )}
        </CardContent>
      )}
    </Card>
  )
}
