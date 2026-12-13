import { useEffect, useState } from 'react'
import type { ProgressDashboard } from '../domain/progressDashboard'
import { syncLabel } from '../domain/workoutSync'
import { ScreenHeader, SectionList } from './ui'
import { isProgramApiConfigured } from '../data/programApi'
import { apiFetch } from '../data/apiAuth'
import { pluralRu } from '../lib/format'
import { useBodyWeightLog } from '../hooks/useBodyWeightLog'
import { BlockSummaryCard } from './BlockSummaryCard'
import { BODY_WEIGHT_TREND_WINDOW_DAYS } from '../../shared/bodyWeight'

type ProgressScreenProps = {
  progressDashboard: ProgressDashboard
  activeUserId?: string
}

function formatKg(value: number) {
  return `${Math.round(value).toLocaleString('ru-RU')} кг`
}

// ---------------------------------------------------------------------------
// Inline SVG Sparkline
// ---------------------------------------------------------------------------

function SparklineSVG({ points, trendDirection, width = 140, height = 36 }: {
  points: Array<{ x: number; y: number }>
  trendDirection: string
  width?: number
  height?: number
}) {
  const strokeColor = trendDirection === 'up' ? 'var(--success)' : trendDirection === 'down' ? 'var(--danger)' : 'var(--text-tertiary)'

  // Single data point — show a dot in the center instead of returning null.
  // This gives visual feedback that data exists, even without a trend line.
  if (points.length === 1) {
    return (
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        preserveAspectRatio="xMidYMid meet"
        aria-hidden="true"
        style={{ display: 'block', maxWidth: '100%' }}
      >
        <circle cx={(width / 2).toFixed(1)} cy={(height / 2).toFixed(1)} r="4" fill={strokeColor} />
      </svg>
    )
  }

  if (points.length < 2) return null

  const yMin = Math.min(...points.map((p) => p.y))
  const yMax = Math.max(...points.map((p) => p.y))
  const yRange = yMax - yMin || 1
  const xStep = width / Math.max(points.length - 1, 1)

  const pathD = points
    .map((p, i) => {
      const x = i * xStep
      const y = height - ((p.y - yMin) / yRange) * (height - 4) - 2
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const last = points[points.length - 1]
  const lx = (points.length - 1) * xStep
  const ly = height - ((last.y - yMin) / yRange) * (height - 4) - 2

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      height={height}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      style={{ display: 'block', maxWidth: '100%' }}
    >
      <path d={pathD} fill="none" stroke={strokeColor} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={lx.toFixed(1)} cy={ly.toFixed(1)} r="3" fill={strokeColor} />
    </svg>
  )
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function progressHeadline(progressDashboard: ProgressDashboard) {
  const { workouts14d, exercisesGrowing, painMarks } = progressDashboard.overview
  if (workouts14d === 0) return 'Стартуем с первой тренировки'
  if (painMarks > 0) return 'Прогресс есть, но держим технику'
  if (exercisesGrowing >= 3) return 'Движение в правильную сторону'
  return 'Копим стабильную базу'
}

// Issue #176: вес только описывается. Ни советов по питанию, ни оценки
// «хорошо/плохо» — что с этим делать, решает диагностика застоя (#175).
function bodyWeightTrendText(direction: string, deltaKg: number, spanDays: number) {
  const abs = Math.abs(deltaKg).toLocaleString('ru-RU')
  // Период называем явно: «−8 кг» без указания, за сколько, читается как
  // катастрофа или как успех в зависимости от настроения.
  const span = `за ${spanDays} ${pluralRu(spanDays, 'день', 'дня', 'дней')}`
  if (direction === 'up') return `+${abs} кг ${span}`
  if (direction === 'down') return `−${abs} кг ${span}`
  if (direction === 'flat') return `держится ${span}`
  return 'нужен второй замер'
}

function rhythmLabel(workouts14d: number) {
  if (workouts14d >= 6) return 'ритм сильный'
  if (workouts14d >= 3) return 'ритм держится'
  if (workouts14d > 0) return 'разгоняемся'
  return 'пора начать'
}

function weeklyTargetText(workouts14d: number) {
  const target = 6
  return `${Math.min(workouts14d, target)}/${target}`
}

export function ProgressScreen({ progressDashboard, activeUserId }: ProgressScreenProps) {
  const volume14d = formatKg(progressDashboard.overview.totalVolume14d)
  const focusItems = progressDashboard.focus.slice(0, 3)
  const bestMovers = progressDashboard.exerciseStatuses
    .filter((item) => item.status === 'можно повысить' || item.status === 'растёт')
    .slice(0, 3)
  const recentWorkouts = progressDashboard.recentWorkouts.slice(0, 3)
  const coachDecisions = progressDashboard.coachDecisions.slice(0, 2)

  // Issue #108: fetch the latest training record's decision.changes to show
  // "what the coach changed" instead of raw analysis text (plateaus/warnings).
  // The coach now acts on analysis internally (#105-#107) — the user should
  // see results, not diagnosis.
  const [coachChanges, setCoachChanges] = useState<{
    changes: Array<{ exerciseId: string; type: string; details: string }>
    source: string
    createdAt: string
    summary: string | null
  } | null>(null)
  const [changesLoading, setChangesLoading] = useState(false)

  // Issue #176: тренд веса тела. Показываем скользящее среднее, а не
  // отдельные замеры: суточные колебания воды больше недельной динамики.
  // Вес объясняет застой (энергетический дефицит против недостаточного
  // стимула) и ничего не ограничивает — ни целей, ни рекомендаций по питанию.
  const bodyWeight = useBodyWeightLog(activeUserId)

  useEffect(() => {
    if (!activeUserId || !isProgramApiConfigured) return
    const apiBase = import.meta.env.VITE_API_BASE_URL as string | undefined
    if (!apiBase) return
    let cancelled = false
    Promise.resolve().then(() => {
      if (cancelled) return
      setChangesLoading(true)
      apiFetch(`${apiBase}/api/coach/training-records/${encodeURIComponent(activeUserId)}/latest`)
        .then((r) => r.ok ? r.json() : null)
        .then((data) => { if (!cancelled && data?.record) setCoachChanges(data.record) })
        .catch(() => {})
        .finally(() => { if (!cancelled) setChangesLoading(false) })
    })
    return () => { cancelled = true }
  }, [activeUserId])

  return (
    <section className="screen active progress-screen">
      <ScreenHeader eyebrow="Прогресс · 14 дней" title="Динамика" />
      <span className="sr-only">Панель динамики</span>

      {/* Issue #350: итог блока на разгрузочной неделе. */}
      <BlockSummaryCard userId={activeUserId} />

      {/* Issue #108: "Что изменил тренер" — shows decision.changes from the
          latest training record. Replaces the old "Анализ тренера" section
          which showed raw diagnosis (plateaus/warnings) that the coach now
          handles internally (#105-#107).
          Issue #113: filter out 'hold' (no change) — it's noise, not signal. */}
      {(coachChanges || changesLoading) && (
        <SectionList title="Что изменил тренер">
          {changesLoading && <div className="muted">Загрузка...</div>}
          {coachChanges && (() => {
            // Issue #113: only show real changes, not 'hold'
            const realChanges = coachChanges.changes.filter((c) => c.type !== 'hold')
            if (realChanges.length === 0) {
              return <div className="muted">Замечаний нет — тренер доволен прогрессом.</div>
            }
            const labels: Record<string, string> = {
              swap: 'Замена',
              weight_increase: 'Вес повышен',
              weight_decrease: 'Вес снижен',
              volume_change: 'Объём изменён',
            }
            return (
              <div className="card coach-analysis-card">
                {coachChanges.summary && (
                  <p className="muted" style={{ marginBottom: 8 }}>{coachChanges.summary}</p>
                )}
                {realChanges.map((change, i) => (
                  <details key={i} className="review-row">
                    <summary>
                      <span className={`review-row__dot ${
                        change.type === 'weight_increase' ? 'review-row__dot--low'
                        : change.type === 'weight_decrease' ? 'review-row__dot--high'
                        : change.type === 'swap' ? 'review-row__dot--medium'
                        : 'review-row__dot--low'
                      }`} aria-hidden="true" />
                      <span className="review-row__title">{change.details}</span>
                      <span className="review-row__meta">{labels[change.type] ?? change.type}</span>
                    </summary>
                    <p className="review-row__body">{change.details} ({coachChanges.source === 'llm' ? 'ИИ-тренер' : 'правила'})</p>
                  </details>
                ))}
              </div>
            )
          })()}
          {coachChanges && coachChanges.changes.length === 0 && (
            <div className="muted">Первая тренировка — тренер собирает данные.</div>
          )}
        </SectionList>
      )}

      <div className="progress-hero">
        <div className="progress-hero__left">
          <div className="progress-hero__title">{progressHeadline(progressDashboard)}</div>
          <div className="progress-hero__meta">{progressDashboard.overview.workouts14d} из {progressDashboard.overview.workouts14d < 3 ? 3 : 6} тренировок · {volume14d}</div>
        </div>
        <div className="progress-hero__orb">
          <svg width="80" height="80" viewBox="0 0 80 80" style={{ transform: 'rotate(-90deg)' }}>
            <circle cx="40" cy="40" r="34" fill="none" stroke="color-mix(in srgb, var(--hero-text) 16%, transparent)" strokeWidth="7" />
            <circle cx="40" cy="40" r="34" fill="none" stroke="var(--success)" strokeWidth="7" strokeLinecap="round" strokeDasharray="213.6" strokeDashoffset={213.6 * (1 - Math.min(progressDashboard.overview.workouts14d / 6, 1))} />
          </svg>
          <div className="progress-hero__orb-text">
            <div>
              <div className="progress-hero__orb-num">{weeklyTargetText(progressDashboard.overview.workouts14d)}</div>
              <div className="progress-hero__orb-label">{rhythmLabel(progressDashboard.overview.workouts14d)}</div>
            </div>
          </div>
        </div>
      </div>

      <SectionList title="Следующий фокус">
        {focusItems.length === 0 ? (
          <div className="progress-empty">
            <b>Сохрани первую тренировку</b>
          </div>
        ) : (
          <div className="progress-task-list">
            {focusItems.map((item, index) => {
              // Issue #124: color-coded tag based on status
              const tagClass = item.status === 'растёт' || item.status === 'можно повысить'
                ? 'focus-tag focus-tag--success'
                : item.status === 'закрепляем' || item.status === 'застой'
                  ? 'focus-tag focus-tag--warning'
                  : item.status === 'перегрузка' || item.status === 'была боль'
                    ? 'focus-tag focus-tag--danger'
                    : 'focus-tag focus-tag--neutral'
              return (
                <article className="progress-task" key={item.exerciseId}>
                  <div className="progress-task__index">{index + 1}</div>
                  <div>
                    <b>{item.exerciseName}</b>
                    <div className="muted">{item.text}</div>
                  </div>
                  <span className={tagClass}>{item.status}</span>
                </article>
              )
            })}
          </div>
        )}
      </SectionList>

      {/* Issue #124: Strength section — e1RM sparklines + delta.
          Only show exercises with >= 2 data points (need a trend).
          Clean empty state when no data. */}
      <div style={{ fontSize: 22, fontWeight: 500, color: 'var(--text-primary)', margin: '22px 0 2px' }}>Сила</div>
      <div style={{ font: '500 12px var(--font-ui)', color: 'var(--text-tertiary)', marginBottom: 10 }}>Расчётный максимум на 1 повтор, кг</div>
      {progressDashboard.e1RMHistories.filter((ex) => ex.sparkline.length >= 2).length > 0 ? (
        <div className="e1rm-sparkline-grid">
          {progressDashboard.e1RMHistories
            .filter((ex) => ex.sparkline.length >= 2)
            .map((ex) => {
                // Issue #124: compute delta from sparkline first → last
                const points = ex.sparkline
                const firstY = points[0]?.y ?? 0
                const lastY = points[points.length - 1]?.y ?? 0
                const delta = lastY - firstY
                const deltaText = delta > 0 ? `+${formatKg(delta)}` : delta < 0 ? `−${formatKg(Math.abs(delta))}` : '0'
                const deltaClass = delta > 0 ? 'e1rm-trend--up' : delta < 0 ? 'e1rm-trend--down' : 'muted'
                return (
                  <article className="e1rm-sparkline-card" key={ex.exerciseId}>
                    <div className="e1rm-sparkline-card__header">
                      <b>{ex.exerciseName}</b>
                      <span className="e1rm-sparkline-card__best">{formatKg(ex.currentBest)}</span>
                    </div>
                    <div className="e1rm-sparkline-card__chart">
                      <SparklineSVG
                        points={ex.sparkline}
                        trendDirection={ex.trendDirection}
                        width={140}
                        height={36}
                      />
                    </div>
                    <div className="e1rm-sparkline-card__footer">
                      <small className="e1rm-sparkline-card__muscle">{ex.muscleGroup}</small>
                      {ex.trendDirection !== 'insufficient_data' && (
                        <small className={deltaClass}>
                          {deltaText} кг · {ex.trendText}
                        </small>
                      )}
                    </div>
                  </article>
                )
              })}
          </div>
        ) : (
          <div className="muted" style={{ padding: '1rem 0', textAlign: 'center' }}>
            Нужно 2+ тренировки для графика силы
          </div>
		        )}
	
	      {bodyWeight.trend && (
        <div data-testid="body-weight-trend">
          <div className="ser" style={{ fontSize: 22, fontWeight: 500, color: 'var(--text-primary)', margin: '22px 0 2px' }}>Вес тела</div>
          <div style={{ font: '500 12px var(--font-ui)', color: 'var(--text-tertiary)', marginBottom: 10 }}>
            Скользящее среднее за {BODY_WEIGHT_TREND_WINDOW_DAYS} {pluralRu(BODY_WEIGHT_TREND_WINDOW_DAYS, 'день', 'дня', 'дней')}, кг
          </div>
          <article className="e1rm-sparkline-card">
            <div className="e1rm-sparkline-card__header">
              <b data-testid="body-weight-average">{bodyWeight.trend.averageKg.toLocaleString('ru-RU')} кг</b>
              <span className="e1rm-sparkline-card__best">{bodyWeight.trend.points.length} зам.</span>
            </div>
            <div className="e1rm-sparkline-card__chart">
              <SparklineSVG
                points={bodyWeight.trend.points.map((point, index) => ({ x: index, y: point.averageKg }))}
                trendDirection={bodyWeight.trend.direction}
                width={140}
                height={36}
              />
            </div>
            <div className="e1rm-sparkline-card__footer">
              <small className="e1rm-sparkline-card__muscle">последний замер {bodyWeight.trend.latestKg.toLocaleString('ru-RU')} кг</small>
              <small
                className={bodyWeight.trend.direction === 'up' ? 'e1rm-trend--up' : bodyWeight.trend.direction === 'down' ? 'e1rm-trend--down' : 'muted'}
                data-testid="body-weight-direction"
              >
                {bodyWeightTrendText(bodyWeight.trend.direction, bodyWeight.trend.deltaKg, bodyWeight.trend.spanDays)}
              </small>
            </div>
          </article>
        </div>
      )}

      {/* Secondary sections — collapsed by default (issue #47) */}
      <details className="progress-details">
        <summary>
          <span>Лучшие движения</span>
        </summary>
        <div className="progress-list">
          {bestMovers.length === 0 ? (
            <div className="muted">Пока нет явного роста.</div>
          ) : (
            <div className="progress-mover-grid">
              {bestMovers.map((item) => (
                <article className="progress-mover" key={item.exerciseId}>
                  <span>{item.status}</span>
                  <b>{item.exerciseName}</b>
                  <small>{item.lastResult} → {item.nextTarget}</small>
                </article>
              ))}
            </div>
          )}
        </div>
      </details>

      <details className="progress-details">
        <summary>
          <span>Последние тренировки</span>
        </summary>
        <div className="progress-list">
          {recentWorkouts.length === 0 ? (
            <div className="muted">История пуста.</div>
          ) : recentWorkouts.map((workout) => (
            <div className="history-line" key={workout.id}>
              <b>{workout.title}</b>
              {workout.sync && <div className="muted">{syncLabel(workout.sync)}</div>}
              <div className="muted">объём {formatKg(workout.volume)} · {workout.note}</div>
            </div>
          ))}
        </div>
      </details>

      {/* Coach decisions — collapsed by default (issue #46) */}
      {coachDecisions.length > 0 && (
        <details className="progress-details">
          <summary>
            <span>Почему так</span>
          </summary>
          <div className="progress-list">
            {coachDecisions.map((decision, index) => (
              <div className="decision" key={`${decision.title}-${index}`}>
                <b>{decision.title}</b>
                <div className="muted">{decision.body}</div>
              </div>
            ))}
          </div>
        </details>
      )}

      <details className="progress-details">
        <summary>
          <span>Все упражнения</span>
          <b>{progressDashboard.exerciseStatuses.length}</b>
        </summary>
        <div className="progress-list">
          {progressDashboard.exerciseStatuses.map((item) => (
            <div className="progress-row" key={item.exerciseId}>
              <div>
                <b>{item.exerciseName}</b>
                <div className="muted">{item.muscleGroup} · последний раз: {item.lastResult}</div>
                <div className="muted">следующая цель: {item.nextTarget}</div>
              </div>
              <span className="badge">{item.status}</span>
            </div>
          ))}
        </div>
      </details>
    </section>
  )
}
