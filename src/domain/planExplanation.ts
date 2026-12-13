import type { ExercisePlan, ReadinessCheckIn, WorkoutDay, WorkoutHistoryEntry, WorkoutSet } from '../../shared/types'
import { resolveWeightDirection } from '../../shared/weightDirection'
import { formatDayMonth, formatWeight, pluralRu } from '../lib/format'
import { getCanonicalExerciseId } from './exerciseIdentity'
import { isTimedExercise } from './exerciseMetrics'
import { timeBudgetMinutes } from './readinessCheckIn'
import { readinessOptions, targetedReadinessState, type ReadinessMode } from './workoutReadiness'

export type PlanChange = {
  title: string
  reason: string
  basis: string
  values: string[]
}

const easingLabels = new Map([
  ['deload', 'Разгрузочная неделя'],
  ['low_readiness', 'Низкая готовность при составлении плана'],
  ['consolidate', 'Закрепление нагрузки'],
  ['teen_no_failure', 'Работа без отказа'],
  ['avoid_max', 'Без максимальных нагрузок'],
])

function previousWork(exercise: ExercisePlan, history: WorkoutHistoryEntry[]) {
  const id = getCanonicalExerciseId(exercise)
  if (!id) return
  let latest: { time: number; date: string; sets: WorkoutSet[] } | undefined
  for (const session of history) {
    const time = Date.parse(session.completedAt)
    if (!Number.isFinite(time) || (latest && time <= latest.time)) continue
    const sets = session.exercises
      .filter(item => getCanonicalExerciseId(item) === id)
      .flatMap(item => item.sets)
      .filter(set => set.completed && !set.isWarmup && set.reps > 0)
    if (sets.length) latest = { time, date: session.completedAt, sets }
  }
  return latest
}

function setCount(n: number) {
  return `${n} ${pluralRu(n, 'подход', 'подхода', 'подходов')}`
}

function total(day: WorkoutDay) {
  return day.exercises.reduce((sum, exercise) => sum + exercise.setsCount, 0)
}

export function planWeightUnit(exercise: ExercisePlan) {
  return resolveWeightDirection(exercise) === 'assistance' ? 'кг помощи' : 'кг'
}

function changesFrom(plan: ExercisePlan, weight: number, sets: number, reps?: number) {
  const values: string[] = []
  const timed = isTimedExercise(plan)
  const hasWeight = !timed && plan.equipment !== 'bodyweight'
  if (hasWeight && Number.isFinite(weight) && Number.isFinite(plan.targetWeight) && weight !== plan.targetWeight) {
    const unit = planWeightUnit(plan)
    values.push(`${formatWeight(weight)} ${unit} → ${formatWeight(plan.targetWeight)} ${unit}`)
  }
  if (reps !== undefined && (reps < plan.repMin || reps > plan.repMax)) {
    const unit = timed ? 'сек' : 'повт.'
    const range = plan.repMin === plan.repMax ? plan.repMin : `${plan.repMin}–${plan.repMax}`
    values.push(`${reps} ${unit} → ${range} ${unit}`)
  }
  if (sets !== plan.setsCount) values.push(`Всего ${setCount(sets)} → ${setCount(plan.setsCount)}`)
  return values
}

// Сравниваем реальные этапы предпросмотра, без повторного расчёта весов и округлений.
export function explainWorkoutPlan({ base, beforeTimeLimit, preview, history, mode, checkIn }: {
  base: WorkoutDay
  beforeTimeLimit: WorkoutDay
  preview: WorkoutDay
  history: WorkoutHistoryEntry[]
  mode: ReadinessMode
  checkIn: ReadinessCheckIn
}): PlanChange[] {
  const changes: PlanChange[] = []
  const minutes = timeBudgetMinutes(checkIn)
  const limit = `Лимит ${minutes} мин`
  const before = total(beforeTimeLimit)
  const after = total(preview)
  const option = readinessOptions.find(item => item.mode === mode)
  if (minutes && before > after) {
    changes.push({
      title: 'Вся тренировка', reason: limit, basis: 'Без лимита → с лимитом',
      values: [`${setCount(before)} → ${setCount(after)}`],
    })
  }
  for (const today of preview.exercises) {
    const planned = base.exercises.find(item => item.id === today.id)
    const ready = beforeTimeLimit.exercises.find(item => item.id === today.id)
    if (!planned || !ready) continue
    const local = changesFrom(today, planned.targetWeight, planned.setsCount)
    const reasons: string[] = []
    if (planned.targetWeight !== ready.targetWeight || planned.setsCount !== ready.setsCount) {
      const target = targetedReadinessState(planned, checkIn)
      if (target === 'pain') reasons.push('Отмечена боль')
      if (target === 'sore') reasons.push('Забиты мышцы')
      // При боли или забитости адаптация отменяет прибавку тяжёлого режима.
      if (option && mode !== 'normal' && (mode !== 'heavy' || target === 'none')) {
        reasons.push(`Режим «${option.label}»`)
      }
    }
    if (minutes && ready.setsCount !== today.setsCount) reasons.push(limit)
    if (local.length && reasons.length) {
      changes.push({ title: today.name, reason: reasons.join(' · '), basis: 'Исходный план → сегодня', values: local })
    }

    // Не выводим причину из подсказки тренера или разницы с рекомендацией.
    const reason = planned.easingReasons?.map(code => easingLabels.get(code)).filter(Boolean).join(' · ')
    if (!reason) continue
    const last = previousWork(planned, history)
    if (!last) continue
    const first = last.sets[0]
    const values = changesFrom(planned, first.weight, last.sets.length, first.reps)
    if (values.length) {
      const onlyVolume = values.length === 1 && last.sets.length !== planned.setsCount
      const source = onlyVolume ? 'Тренировка' : '1-й рабочий подход'
      const basis = `${source} ${formatDayMonth(last.date)} → ${local.length ? 'исходный план' : 'сегодня'}`
      changes.push({ title: planned.name, reason, basis, values })
    }
  }
  return changes
}
