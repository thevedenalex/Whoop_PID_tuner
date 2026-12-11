import { useEffect, useMemo, useState } from 'react'
import { ArrowDown, ArrowUpRight, LockKeyhole, Radio, SlidersHorizontal } from 'lucide-react'
import LogSection, { type LoadedLog } from '@/components/LogSection'
import RatesPanel, { clampAxisRates, DEFAULT_RATES, type AxisRates, type RatesState } from '@/components/RatesPanel'
import SettingsIO from '@/components/SettingsIO'
import BuildPanel, { computeBuild } from '@/components/BuildPanel'
import ResponseComparison, { snapshot, type Snapshot } from '@/components/ResponseComparison'
import ResultsPanel from '@/components/ResultsPanel'
import { computeTune } from '@/lib/tune/engine'
import type { SharpnessProfile } from '@/lib/tune/engine'
import { parseBbl } from '@/lib/bbl/parser'
import { extractLogSettings } from '@/lib/bbl/settings'
import { analyzeLog } from '@/lib/analyze/metrics'
import { DEFAULT_SELECTION } from '@/lib/tune/catalog'
import type { ParsedLog } from '@/lib/bbl/types'
import type { LogMetrics } from '@/lib/analyze/metrics'

function prefillRatesFromLog(log: ParsedLog | null): { rates: RatesState; fromLog: boolean } {
  if (!log) return { rates: DEFAULT_RATES, fromLog: false }
  const parseArr = (name: string): number[] | null => {
    const s = log.headers[name]
    if (!s) return null
    const arr = s.split(',').map((x) => x.trim() ? Number(x) : NaN)
    return arr.length === 3 && arr.every(Number.isFinite) ? arr : null
  }
  // Betaflight хранит Actual-рейты так: rc_rates = центр/10 (°/с), rates = макс/10 (°/с), rc_expo = экспо %
  const rcRates = parseArr('rc_rates')
  const ratesArr = parseArr('rates')
  const rcExpo = parseArr('rc_expo')
  const ratesType = log.headers['rates_type']?.toUpperCase()
  if ((ratesType !== '3' && ratesType !== 'ACTUAL') || !rcRates || !ratesArr || !rcExpo) {
    return { rates: DEFAULT_RATES, fromLog: false }
  }
  const mk = (i: number): AxisRates =>
    clampAxisRates({ center: rcRates[i] * 10, max: ratesArr[i] * 10, expo: rcExpo[i] })
  return { rates: { roll: mk(0), pitch: mk(1), yaw: mk(2) }, fromLog: true }
}

export default function Home() {
  const [loaded, setLoaded] = useState(null as LoadedLog | null)
  const [rates, setRates] = useState(DEFAULT_RATES)
  const [fromLog, setFromLog] = useState(false)
  const [build, setBuild] = useState(() => computeBuild(DEFAULT_SELECTION, 0))
  const [switching, setSwitching] = useState(false)
  const [logError, setLogError] = useState(null as string | null)
  const [profile, setProfile] = useState('race' as SharpnessProfile)
  const [resultsTab, setResultsTab] = useState('cli')

  const [rows, setRows] = useState<Snapshot[]>([])
  const current = loaded ? snapshot(loaded) : null
  useEffect(() => {
    if (loaded) document.getElementById('results')?.scrollIntoView({ block: 'start' })
  }, [loaded])

  const handleLoaded = (l: LoadedLog) => {
    const row = snapshot(l)
    if (row) setRows(prev => [...prev.filter(r => r.id !== row.id), row])
    setResultsTab('why')
    setLoaded(l)
    setLogError(null)
    const pre = prefillRatesFromLog(l.log)
    if (pre.fromLog) setRates(pre.rates)
    setFromLog(pre.fromLog)
  }

  const handleSelectLog = async (index: number) => {
    if (!loaded || index === loaded.log.logIndex || switching) return
    setSwitching(true)
    setLogError(null)
    try {
      const log = await parseBbl(loaded.buf, index)
      if (!log.frameCount) throw new Error('В выбранной записи нет кадров.')
      const metrics = analyzeLog(log)
      handleLoaded({ ...loaded, log, metrics })
    } catch (e) {
      setLogError(e instanceof Error ? e.message : String(e))
    } finally {
      setSwitching(false)
    }
  }

  // фактические PID/фильтры, на которых был записан лог (из H-заголовков)
  const logSettings = useMemo(
    () => (loaded ? extractLogSettings(loaded.log.headers) : null),
    [loaded],
  )

  const tune = useMemo(() => {
    return computeTune({
      frameClass: build.frameClass,
      auw: build.auw,
      motorKv: build.motorKv,
      rates: { roll: rates.roll.max, pitch: rates.pitch.max, yaw: rates.yaw.max },
      expo: (rates.roll.expo + rates.pitch.expo + rates.yaw.expo) / 300,
      metrics: loaded?.metrics ?? null,
      hasLog: loaded !== null,
      influences: build.influences,
      profile,
      logSettings,
      logUsable: loaded ? !loaded.log.truncated &&
        (/^Betaflight\s+4\.[45]\.\d+\b/.test(loaded.log.headers['Firmware revision'] ?? '') ||
          ((loaded.log.headers['Firmware type'] ?? '').trim() === 'Betaflight' &&
            /^4\.[45]\.\d+\b/.test(loaded.log.headers['Firmware revision'] ?? ''))) : undefined,
    })
  }, [build, rates, loaded, profile, logSettings])

  const log: ParsedLog | null = loaded?.log ?? null
  const metrics: LogMetrics | null = loaded?.metrics ?? null

  return (
    <div className="min-h-dvh" id="top">
      <header className="site-header">
        <div className="workspace header-inner">
          <a className="wordmark" href="#top">
            <img className="brand-icon" src={import.meta.env.BASE_URL + 'icon.webp'} alt="" width="36" height="36" />
            <span>TinyWhoop <strong>PID Tuner</strong></span>
          </a>
          <nav aria-label="Рабочая область" className="header-nav">
            <a href="#blackbox">Blackbox</a>
            <a href="#setup">Конфигурация</a>
            <a href="#results" onClick={() => setResultsTab('cli')}>Результаты</a>
          </nav>
          <SettingsIO
            rates={rates}
            build={build}
            profile={profile}
            onRates={(r) => {
              setRates(r)
              setFromLog(false)
            }}
            onProfile={setProfile}
            onBuild={setBuild}
          />
        </div>
      </header>

      <main className="workspace main-workspace">
        <section className="flight-hero" aria-labelledby="page-title">
          <div className="hero-visual">
            <img className="hero-image" src={import.meta.env.BASE_URL + 'hummingbird-racespec-v2-cutout.webp'} alt="NewBeeDrone Hummingbird RaceSpec V2" width="1000" height="1000" fetchPriority="high" />
          </div>
          <div className="hero-copy">
            <p className="hero-meta"><Radio size={15} /> Betaflight 4.4–4.5 <span aria-hidden="true">/</span> 65–75 мм</p>
            <h1 id="page-title">Настройка PID <em>для тинивупов</em></h1>
            <p className="hero-description">Анализируйте Blackbox, подбирайте настройки под свою сборку и экспортируйте изменения в CLI.</p>
            <div className="hero-actions">
              <a className="action-primary" href="#blackbox">Загрузить лог <ArrowDown size={17} /></a>
              <a className="action-secondary" href="#setup">Настроить сборку <ArrowUpRight size={17} /></a>
            </div>
          </div>
        </section>

        <section id="blackbox" aria-label="Blackbox">
          <LogSection
            onLoaded={handleLoaded}
            log={log}
            fileName={loaded?.fileName ?? null}
            sizes={loaded?.sizes ?? null}
            switching={switching}
            error={logError}
            onSelectLog={(i) => void handleSelectLog(i)}
            onClear={() => {
              setLoaded(null)
              setLogError(null)
              setFromLog(false)
              setResultsTab('pid')
            }}
          />
        </section>

        <section id="setup" aria-labelledby="setup-title">
          <h2 className="workspace-heading" id="setup-title"><SlidersHorizontal size={19} /> Конфигурация</h2>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
            <BuildPanel build={build} onChange={setBuild} />
            <RatesPanel rates={rates} onChange={(value) => {
              setRates(value)
              setFromLog(false)
            }} fromLog={fromLog} profile={profile} onProfile={setProfile} hasLog={log !== null} />
          </div>
        </section>

        <section id="results" aria-label="Результаты">
          {loaded && !log?.headers['Firmware revision']?.includes('(SYNTHETIC DEMO)') && (
            <ResponseComparison rows={rows} current={current} profile={profile} onProfile={setProfile}
              onReset={() => setRows(current ? [current] : [])} />
          )}
          <ResultsPanel profile={profile} source={loaded ? loaded.fileName + ' · №' + (loaded.log.logIndex + 1) : undefined} key={current?.id ?? (loaded ? loaded.fileName + ':' + log?.logIndex : 'preset')} tune={tune} metrics={metrics} hasLog={loaded !== null} log={log} logSettings={logSettings} tab={resultsTab} onTab={setResultsTab} />
        </section>

        <footer className="workspace-footer">
          <span>TinyWhoop PID Tuner</span>
          <span><LockKeyhole size={13} /> Локальная обработка в браузере</span>
        </footer>
      </main>
    </div>
  )
}
