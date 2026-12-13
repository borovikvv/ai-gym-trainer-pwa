import type { ReactNode } from 'react'
import type { WorkoutDay, ExercisePlan  } from '../../shared/types'
import { planWeightUnit, type PlanChange } from '../domain/planExplanation'
import { toHumanCoachText } from '../domain/coachCopy'
import {
  summarizeReadinessCheckIn,
  type ReadinessCheckIn,
  type SorenessLevel,
} from '../domain/readinessCheckIn'
import { suggestPainSafeAlternative } from '../domain/workoutReadiness'
import { exerciseGuideImageSrc } from './ExerciseGuideModal'
import { InfoHint } from './ui'
import { isTimedExercise } from '../domain/exerciseMetrics'
import { formatDayMonth, pluralRu } from '../lib/format'

const soreMuscleGroupOptions = ['Грудь', 'Спина', 'Ноги', 'Плечи', 'Руки', 'Кор']
const painAreaOptions = ['Плечо', 'Локоть/рука', 'Спина', 'Колено/нога', 'Другое']

type ReadinessMode = 'normal' | 'light' | 'very_light' | 'heavy'

type ReadinessOption = {
  mode: ReadinessMode
  label: string
  summary: string
  multiplier: number
}

type PreWorkoutPreviewProps = {
  workoutDay: WorkoutDay
  planChanges?: PlanChange[]
  readinessMode: ReadinessMode
  readinessOptions: ReadinessOption[]
  readinessCheckIn: ReadinessCheckIn
  onReadinessModeChange: (mode: ReadinessMode) => void
  onReadinessCheckInChange: (patch: Partial<ReadinessCheckIn>) => void
  onBack: () => void
  onBegin: () => void
  onRestoreSkipped?: () => void
  onOpenCalendar: () => void
  estimateWorkoutMinutes: (day: WorkoutDay) => number
  formatWeight: (weight: number) => string
  /** Issue #176: карточка веса тела, если с последнего замера прошла неделя. */
  bodyWeightCard?: ReactNode
  exerciseLibrary: ExercisePlan[]
  onReplacePreviewExercise: (exerciseId: string, replacement: ExercisePlan) => void
  onSkipPreviewExercise: (exerciseId: string) => void
}

export function PreWorkoutPreview({
  workoutDay,
  planChanges = [],
  readinessMode,
  readinessOptions,
  readinessCheckIn,
  onReadinessModeChange,
  onReadinessCheckInChange,
  onBack,
  onBegin,
  onRestoreSkipped,
  onOpenCalendar,
  estimateWorkoutMinutes,
  formatWeight,
  bodyWeightCard,
  exerciseLibrary,
  onReplacePreviewExercise,
  onSkipPreviewExercise,
}: PreWorkoutPreviewProps) {
  const empty = workoutDay.exercises.length === 0
  const painAreas = readinessCheckIn.painAreas
  const soreMuscleGroups = readinessCheckIn.soreMuscleGroups ?? []
  const togglePainArea = (area: string) => {
    onReadinessCheckInChange({
      painAreas: painAreas.includes(area)
        ? painAreas.filter((item) => item !== area)
        : [...painAreas, area],
    })
  }
  const toggleSoreMuscleGroup = (group: string) => {
    const nextGroups = soreMuscleGroups.includes(group)
      ? soreMuscleGroups.filter((item) => item !== group)
      : [...soreMuscleGroups, group]
    onReadinessCheckInChange({
      soreness: nextGroups.length > 0 ? 'medium' : 'light',
      soreMuscleGroups: nextGroups,
    })
  }
  const toggleSoreness = (level: SorenessLevel) => {
    onReadinessCheckInChange({
      soreness: readinessCheckIn.soreness === level ? 'light' : level,
      soreMuscleGroups: readinessCheckIn.soreness === level ? [] : soreMuscleGroups,
    })
  }

  const humanDescription = toHumanCoachText(workoutDay.description) || 'Я подберу нагрузку под твоё состояние и историю тренировок.'
  const checkinSummary = summarizeReadinessCheckIn(readinessCheckIn)
  const readinessModeOption = readinessOptions.find((option) => option.mode === readinessMode)
  const readinessModeStatus = readinessMode !== 'normal' && readinessModeOption
    ? `${readinessModeOption.summary}.`
    : null

  return (
    <section className="screen active preview-screen">
      <button className="back" onClick={onBack}>← Тренер</button>
      <div className="top">
        <div>
          <div className="kicker">Перед тренировкой</div>
          <div className="title">План на сегодня</div>
        </div>
        {!empty && <span className="badge">~{estimateWorkoutMinutes(workoutDay)} мин</span>}
      </div>

      <div className="coach preworkout-hero">
        <div className="label">Сегодня</div>
        <h1>
          <InfoHint hint={humanDescription} />
          {formatDayMonth(workoutDay.label)}{!empty && `: ${workoutDay.exercises.length} упражнений, ~${estimateWorkoutMinutes(workoutDay)} минут.`}
        </h1>
      </div>

      <div className="card top-gap">
        <h3>
          <InfoHint
            hint="Выбери самочувствие — я подстрою вес, объём и отдых."
            dynamicStatus={checkinSummary}
          />
          Как тренируемся сегодня?
        </h3>
        <div className="checkin-panel top-gap">
          <div className="checkin-grid" role="group" aria-label="Быстрая проверка готовности">
            <button
              className={readinessCheckIn.sleepQuality <= 2 ? 'active' : ''}
              onClick={() => onReadinessCheckInChange({ sleepQuality: readinessCheckIn.sleepQuality <= 2 ? 3 : 2 })}
              aria-label="Мало спал"
            >
              Мало спал
            </button>
            <button
              className={readinessCheckIn.energy <= 2 ? 'active' : ''}
              onClick={() => onReadinessCheckInChange({ energy: readinessCheckIn.energy <= 2 ? 3 : 2 })}
              aria-label="Мало энергии"
            >
              Мало энергии
            </button>
            <button
              className={readinessCheckIn.stress >= 4 ? 'active' : ''}
              onClick={() => onReadinessCheckInChange({ stress: readinessCheckIn.stress >= 4 ? 3 : 4 })}
              aria-label="Высокий стресс"
            >
              Высокий стресс
            </button>
            <button
              className={readinessCheckIn.soreness === 'medium' || readinessCheckIn.soreness === 'high' ? 'active' : ''}
              onClick={() => toggleSoreness('medium')}
              aria-label="Забиты мышцы"
            >
              Забиты мышцы
            </button>
            <button
              className={painAreas.length > 0 ? 'active danger' : 'danger'}
              onClick={() => onReadinessCheckInChange({ painAreas: painAreas.length > 0 ? [] : ['Плечо'] })}
              aria-label="Есть боль"
            >
              Есть боль
            </button>
            <button
              className={readinessCheckIn.availableMinutes === 35 ? 'active' : ''}
              onClick={() => onReadinessCheckInChange({ availableMinutes: readinessCheckIn.availableMinutes === 35 ? 60 : 35 })}
              aria-label="Есть только 35 минут"
            >
              Мало времени
            </button>
          </div>
          {(readinessCheckIn.soreness === 'medium' || readinessCheckIn.soreness === 'high') && (
            <div className="checkin-choice-row top-gap" role="group" aria-label="Какие мышцы забиты">
              {soreMuscleGroupOptions.map((group) => (
                <button
                  key={group}
                  type="button"
                  className={soreMuscleGroups.includes(group) ? 'active' : ''}
                  onClick={() => toggleSoreMuscleGroup(group)}
                  aria-label={`Забиты мышцы: ${group}`}
                >
                  {group}
                </button>
              ))}
            </div>
          )}
          {painAreas.length > 0 && (
            <div className="checkin-choice-row pain top-gap" role="group" aria-label="Где есть боль">
              {painAreaOptions.map((area) => (
                <button
                  key={area}
                  type="button"
                  className={painAreas.includes(area) ? 'active danger' : ''}
                  onClick={() => togglePainArea(area)}
                  aria-label={`Боль: ${area}`}
                >
                  {area}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="readiness-grid top-gap" role="group" aria-label="Самочувствие перед тренировкой">
          {readinessOptions.map((option) => (
            <button
              key={option.mode}
              className={readinessMode === option.mode ? 'active' : ''}
              onClick={() => onReadinessModeChange(option.mode)}
              aria-label={option.label}
            >
              <b>{option.label}</b>
              <span>{option.summary}</span>
            </button>
          ))}
        </div>
        {readinessModeStatus && (
          <div className="info-hint-row top-gap">
            <InfoHint hint="Как выбранный режим влияет на тренировку." dynamicStatus={readinessModeStatus} />
          </div>
        )}
      </div>

      {!empty && planChanges.length > 0 && <PlanExplanation changes={planChanges} />}

      {bodyWeightCard}

      <div className="card top-gap">
        <div className="set-head">
          <div>
            <h3>
              <InfoHint hint="Нажми на упражнение во время тренировки, чтобы открыть технику и подсказки." />
              План тренировки
            </h3>
          </div>
          <span className="badge">{workoutDay.exercises.length} упр.</span>
        </div>
        <div className="preview-exercise-list top-gap" data-testid="preview-exercise-list">
          {workoutDay.exercises.map((exercise, index) => {
            const load = isTimedExercise(exercise) ? ' сек'
              : exercise.equipment === 'bodyweight' && exercise.targetWeight === 0 ? ' · вес тела'
              : ` · ${formatWeight(exercise.targetWeight)} ${planWeightUnit(exercise)}`
            const painSuggestion = suggestPainSafeAlternative(exercise, painAreas, exerciseLibrary)
            return (
              <div className="preview-exercise" key={`${exercise.id}-${index}`}>
                <img src={exerciseGuideImageSrc(exercise.id.replace(/-(light|very_light|heavy)$/u, ''))} alt="" />
                <div>
                  <b>{index + 1}. {exercise.name}</b>
                  <div className="muted">{exercise.muscleGroup} · {exercise.setsCount}×{exercise.repMin}–{exercise.repMax}{load}</div>
                  <div className="muted">{toHumanCoachText(exercise.coachFocus)}</div>
                  {painSuggestion?.type === 'replace' && (
                    <div className="preview-pain-suggestion" data-testid="preview-pain-suggestion">
                      <span className="muted">Похоже, безопаснее заменить: {painSuggestion.alternative.name}</span>
                      <button
                        type="button"
                        className="secondary compact"
                        aria-label={`Заменить ${exercise.name} на ${painSuggestion.alternative.name}`}
                        onClick={() => onReplacePreviewExercise(exercise.id, painSuggestion.replacement)}
                      >
                        заменить
                      </button>
                    </div>
                  )}
                  {painSuggestion?.type === 'skip' && (
                    <div className="preview-pain-suggestion" data-testid="preview-pain-suggestion">
                      <span className="muted">Безопасной замены нет — можно пропустить сегодня</span>
                      <button
                        type="button"
                        className="secondary compact"
                        aria-label={`Пропустить ${exercise.name}`}
                        onClick={() => onSkipPreviewExercise(exercise.id)}
                      >
                        пропустить
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {empty && (
        <div className="card top-gap">
          <p role="status">{onRestoreSkipped
            ? 'Все упражнения пропущены. Можно пересмотреть выбор или выбрать другой день.'
            : 'На этот день нет упражнений. Выбери другую тренировку в календаре.'}</p>
          {onRestoreSkipped && (
            <button type="button" className="secondary" data-testid="restore-skipped" onClick={onRestoreSkipped}>
              Отменить пропуски
            </button>
          )}
          <button type="button" className="secondary" data-testid="empty-plan-calendar" onClick={onOpenCalendar}>
            Открыть календарь
          </button>
        </div>
      )}
      <button className="primary" aria-label="Начать тренировку" disabled={empty} onClick={onBegin}>Начать тренировку</button>
    </section>
  )
}

function PlanExplanation({ changes }: { changes: PlanChange[] }) {
  const remaining = changes.length - 2
  const rows = changes.map(({ title, reason, basis, values }, index) => (
    <div className="plan-change" key={index}>
      <strong>{title}</strong>
      <span className="plan-change-reason">{reason}</span>
      <span className="plan-change-basis">{basis}</span>
      {values.map(value => <span key={value}>{value}</span>)}
    </div>
  ))
  return (
    <section className="card top-gap plan-explanation" data-testid="plan-explanation" aria-labelledby="plan-explanation-title">
      <h3 id="plan-explanation-title">Почему сегодня такой план</h3>
      {rows.slice(0, 2)}
      {remaining > 0 && (
        <details>
          <summary>Ещё {remaining} {pluralRu(remaining, 'изменение', 'изменения', 'изменений')}</summary>
          {rows.slice(2)}
        </details>
      )}
    </section>
  )
}
