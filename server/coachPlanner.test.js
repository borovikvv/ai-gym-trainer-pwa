import { describe, expect, it } from 'vitest'
import { buildCoachPrompt, buildSafeCoachPlan, clampCoachPlanToNextWorkout } from './coachPlanner.js'

const profile = {
  userId: 'vyacheslav',
  goal: 'сила и мышечная масса',
  workoutsPerWeek: 2,
  trainingDays: ['Четверг', 'Воскресенье'],
}

const workoutDays = [
  {
    id: 'vyacheslav-main-day-a',
    name: 'День A',
    label: 'Full Body A',
    sortOrder: 1,
    exercises: [
      { programExerciseId: 'pe-bench', exerciseId: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150 },
    ],
  },
  {
    id: 'vyacheslav-main-day-b',
    name: 'День B',
    label: 'Full Body B',
    sortOrder: 2,
    exercises: [
      { programExerciseId: 'pe-rdl', exerciseId: 'romanian-deadlift', name: 'Румынская тяга', muscleGroup: 'Задняя поверхность бедра', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 47.5, weightStep: 2.5, restSeconds: 150 },
      { programExerciseId: 'pe-incline', exerciseId: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 14, weightStep: 2, restSeconds: 90 },
    ],
  },
]

const completedWorkout = {
  id: 'session-1',
  userId: 'vyacheslav',
  workoutDayId: 'vyacheslav-main-day-a',
  workoutDayName: 'День A',
  completedAt: '2026-06-05T20:00:00.000Z',
  exercises: [
    {
      exerciseId: 'bench-press',
      exerciseName: 'Жим лёжа',
      pain: false,
      progressionType: 'deload',
      progressionReason: 'первый подход был на пределе, следующий раз осторожнее',
      nextRecommendedWeight: 47.5,
      sets: [
        { weight: 50, reps: 6, rpe: 10, completed: true },
        { weight: 47.5, reps: 6, rpe: 9, completed: true },
      ],
    },
  ],
}

const exerciseLibrary = [
  { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 40, weightStep: 2.5, restSeconds: 150 },
  { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 14, weightStep: 2, restSeconds: 90 },
  { id: 'hammer-curl', name: 'Молотковые сгибания', muscleGroup: 'Руки', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 10, weightStep: 1, restSeconds: 75 },
  { id: 'lateral-raise', name: 'Разведения гантелей в стороны', muscleGroup: 'Плечи', setsCount: 2, repMin: 12, repMax: 15, targetWeight: 6, weightStep: 1, restSeconds: 75 },
]

describe('post-workout coach planner', () => {
  it('chooses the real next scheduled workout and creates bounded changes for its exercises', () => {
    const plan = buildSafeCoachPlan({
      profile,
      workoutDays,
      completedWorkout,
      history: [completedWorkout],
      now: new Date('2026-06-05T21:00:00.000Z'),
    })

    expect(plan.source).toBe('rules')
    expect(plan.nextWorkoutDayId).toBe('vyacheslav-main-day-b')
    expect(plan.summary).toContain('День B')
    expect(plan.changes.map((change) => change.programExerciseId)).toEqual(['pe-rdl', 'pe-incline'])
    expect(plan.changes[0]).toMatchObject({ setsCount: 3, repMin: 8, repMax: 10 })
    expect(plan.changes[0].coachFocus).toContain('после')
  })

  it('matches completed workout by day key when saved history stores day-a instead of database row id', () => {
    const plan = buildSafeCoachPlan({
      profile,
      workoutDays: workoutDays.map((day, index) => ({ ...day, dayKey: index === 0 ? 'day-a' : 'day-b' })),
      completedWorkout: { ...completedWorkout, workoutDayId: 'day-a' },
      history: [completedWorkout],
      now: new Date('2026-06-05T21:00:00.000Z'),
    })

    expect(plan.nextWorkoutDayId).toBe('vyacheslav-main-day-b')
    expect(plan.changes.map((change) => change.programExerciseId)).toEqual(['pe-rdl', 'pe-incline'])
  })

  it('rejects LLM changes outside the next workout and clamps unsafe jumps', () => {
    const llmPlan = {
      source: 'llm',
      summary: 'test',
      nextWorkoutDayId: 'vyacheslav-main-day-b',
      changes: [
        { programExerciseId: 'pe-rdl', targetWeight: 100, setsCount: 8, repMin: 1, repMax: 30, restSeconds: 10, coachFocus: '' },
        { programExerciseId: 'pe-bench', targetWeight: 999, setsCount: 3, repMin: 6, repMax: 8, restSeconds: 150, coachFocus: 'wrong day' },
      ],
      warnings: [],
    }

    const safe = clampCoachPlanToNextWorkout({ plan: llmPlan, nextWorkoutDay: workoutDays[1] })

    expect(safe.changes).toHaveLength(1)
    expect(safe.changes[0].programExerciseId).toBe('pe-rdl')
    expect(safe.changes[0].targetWeight).toBeLessThanOrEqual(52.5)
    expect(safe.changes[0].setsCount).toBe(4)
    expect(safe.changes[0].repMin).toBe(6)
    expect(safe.changes[0].repMax).toBe(15)
    expect(safe.changes[0].restSeconds).toBe(45)
    expect(safe.warnings.join(' ')).toContain('отклонено')
    expect(safe.clamped).toBe(true)
  })

  it('uses Coach State and the full exercise library to replace highly fatigued muscle groups in the next workout', () => {
    const coachState = {
      recoveryStatus: 'low',
      readinessScore: 45,
      muscleGroups: {
        chest: { fatigue: 'high', recentMaxEffortSets: 2, lastTrainedDaysAgo: 1 },
        arms: { fatigue: 'low', recentMaxEffortSets: 0, lastTrainedDaysAgo: null },
        shoulders: { fatigue: 'low', recentMaxEffortSets: 0, lastTrainedDaysAgo: null },
      },
      exercises: {
        'incline-db-press': { status: 'consolidate' },
        'hammer-curl': { status: 'no_data' },
      },
    }

    const plan = buildSafeCoachPlan({
      profile,
      workoutDays,
      completedWorkout,
      history: [completedWorkout],
      now: new Date('2026-06-05T21:00:00.000Z'),
      coachState,
      exerciseLibrary,
    })

    const changedChestSlot = plan.changes.find((change) => change.programExerciseId === 'pe-incline')
    expect(changedChestSlot).toMatchObject({
      programExerciseId: 'pe-incline',
      exerciseId: 'hammer-curl',
      exerciseName: 'Молотковые сгибания',
      setsCount: 2,
      repMin: 10,
      repMax: 12,
    })
    expect(changedChestSlot.coachFocus).toContain('замена')
    expect(plan.summary).toContain('учётом восстановления')
  })

  it('puts the explicit personal-trainer profile into the LLM prompt', () => {
    const prompt = buildCoachPrompt({
      profile,
      workoutDays,
      completedWorkout,
      history: [completedWorkout],
      nextWorkoutDay: workoutDays[1],
      coachState: { recoveryStatus: 'ready', readinessScore: 80 },
      exerciseLibrary,
    })

    expect(prompt).toContain('Профиль тренера')
    expect(prompt).toContain('персональный силовой тренер')
    expect(prompt).toContain('не создавай две одинаковые ближайшие тренировки')
  })

  it('clamps LLM exercise replacements to the exercise library while still limiting changed rows to the next workout', () => {
    const llmPlan = {
      source: 'llm',
      summary: 'test',
      nextWorkoutDayId: 'vyacheslav-main-day-b',
      changes: [
        { programExerciseId: 'pe-incline', exerciseId: 'hammer-curl', targetWeight: 100, setsCount: 8, repMin: 1, repMax: 30, restSeconds: 10, coachFocus: 'replace chest' },
        { programExerciseId: 'pe-rdl', exerciseId: 'unknown-exercise', targetWeight: 10, setsCount: 2, repMin: 8, repMax: 12, restSeconds: 90, coachFocus: 'invalid library item' },
        { programExerciseId: 'pe-bench', exerciseId: 'hammer-curl', targetWeight: 10, setsCount: 2, repMin: 10, repMax: 12, restSeconds: 75, coachFocus: 'wrong day' },
      ],
      warnings: [],
    }

    const safe = clampCoachPlanToNextWorkout({ plan: llmPlan, nextWorkoutDay: workoutDays[1], exerciseLibrary })

    expect(safe.changes).toHaveLength(2)
    expect(safe.changes.find((change) => change.programExerciseId === 'pe-incline')).toMatchObject({
      exerciseId: 'hammer-curl',
      exerciseName: 'Молотковые сгибания',
      targetWeight: 18,
      setsCount: 4,
    })
    expect(safe.changes.find((change) => change.programExerciseId === 'pe-rdl')).not.toHaveProperty('exerciseId')
    expect(safe.librarySuggestions).toEqual([
      { exerciseId: 'unknown-exercise', exerciseName: null, reason: 'invalid library item', path: 'post_workout_plan' },
    ])
    expect(safe.clamped).toBe(true)
    expect(safe.warnings.join(' ')).toContain('не найдено в библиотеке')
    expect(safe.warnings.join(' ')).toContain('отклонено')
  })

  it('records a name-only missing replacement without copying an unapplied focus (#530)', () => {
    const safe = clampCoachPlanToNextWorkout({
      plan: { source: 'llm', summary: 'Меняем упражнение', changes: [
        { programExerciseId: 'pe-rdl', exerciseName: 'Новый тренажёр', coachFocus: 'Меняем упражнение' },
      ] },
      nextWorkoutDay: workoutDays[1], exerciseLibrary,
    })
    expect(safe.librarySuggestions).toEqual([
      { exerciseId: null, exerciseName: 'Новый тренажёр', reason: 'Меняем упражнение', path: 'post_workout_plan' },
    ])
    expect(safe.changes[0]).not.toHaveProperty('exerciseId')
    expect(safe.changes[0].coachFocus).not.toContain('Меняем упражнение')
    expect(safe.summary).toContain('отклонена')
  })

  // Issue #114: рассинхрон в плане — todayGoal должен выводиться из
  // склампленного targetWeight, а не из сырой строки LLM. До фикса LLM мог
  // прислать targetWeight 100 + todayGoal «100×8»: после клампа вес падал к
  // 18, а цель оставалась «100×8» — текст и число расходились ещё до старта
  // тренировки (поле ввода сидит на targetWeight, «Цель» показывала todayGoal).
  it('derives todayGoal from the clamped targetWeight, not the raw LLM string', () => {
    const llmPlan = {
      source: 'llm',
      summary: 'test',
      nextWorkoutDayId: 'vyacheslav-main-day-b',
      changes: [
        // pe-incline: база 14, шаг 2 → кламп до [10, 18]. LLM прислал 100.
        { programExerciseId: 'pe-incline', targetWeight: 100, setsCount: 3, repMin: 8, repMax: 10, restSeconds: 90, todayGoal: '100×8', coachFocus: 'гоним вес' },
      ],
      warnings: [],
    }

    const safe = clampCoachPlanToNextWorkout({ plan: llmPlan, nextWorkoutDay: workoutDays[1] })

    const change = safe.changes[0]
    expect(change.targetWeight).toBe(18)
    // Ключевая проверка: цель выведена из склампленного веса, а не из «100×8».
    expect(change.todayGoal).toBe('18×8/18×8/18×8')
    expect(change.todayGoal).not.toContain('100')
  })

  it('keeps todayGoal in sync with targetWeight for an in-range LLM weight', () => {
    const llmPlan = {
      source: 'llm',
      summary: 'test',
      nextWorkoutDayId: 'vyacheslav-main-day-b',
      changes: [
        // pe-incline: база 14, шаг 2 → кламп до [10, 18]. 15 — в пределах.
        { programExerciseId: 'pe-incline', targetWeight: 15, setsCount: 2, repMin: 9, repMax: 12, restSeconds: 90, todayGoal: 'что угодно от LLM' },
      ],
      warnings: [],
    }

    const safe = clampCoachPlanToNextWorkout({ plan: llmPlan, nextWorkoutDay: workoutDays[1] })

    const change = safe.changes[0]
    expect(change.targetWeight).toBe(15)
    expect(change.todayGoal).toBe('15×9/15×9')
    expect(safe.clamped).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Volume landmark clamping (Phase 1)
// ---------------------------------------------------------------------------

describe('buildSafeCoachPlan — volume landmark clamping', () => {
  // Helper: build a history entry with N completed sets of bench press on a
  // given date, all at rpe=7 to avoid triggering the "hard recent" branch.
  function makeHistoryWithChestVolume(totalChestSets, daysAgo = 3) {
    const completedAt = new Date(Date.now() - daysAgo * 86_400_000).toISOString()
    // Split sets across up to 8 exercises in the same session to keep array
    // sizes reasonable (each session has one bench-press entry with N sets).
    return [{
      id: 'session-volume-test',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      workoutDayName: 'День A',
      completedAt,
      totalVolume: 60 * 8 * totalChestSets,
      exercises: [{
        exerciseId: 'bench-press',
        exerciseName: 'Жим лёжа',
        muscleGroup: 'Грудь',
        pain: false,
        sets: Array.from({ length: totalChestSets }, () => ({
          weight: 60, reps: 8, rpe: 7, completed: true,
        })),
        volume: 60 * 8 * totalChestSets,
        nextRecommendedWeight: 62.5,
        progressionType: 'hold',
        progressionReason: 'удержание',
      }],
    }]
  }

  const profileAdult = {
    userId: 'vyacheslav',
    goal: 'сила',
    workoutsPerWeek: 3,
    trainingDays: ['Вторник', 'Четверг', 'Суббота'],
    age: 30,
  }

  const workoutDayWithBench = {
    id: 'day-volume-test',
    name: 'День A',
    label: 'Грудь',
    sortOrder: 1,
    exercises: [
      {
        programExerciseId: 'pe-bench-vol',
        exerciseId: 'bench-press',
        name: 'Жим лёжа',
        muscleGroup: 'Грудь',
        setsCount: 4,
        repMin: 6,
        repMax: 8,
        targetWeight: 60,
        weightStep: 2.5,
        restSeconds: 120,
      },
    ],
  }

  it('clamps setsCount to 2 when weekly chest volume is at MRV (16 sets, adult)', () => {
    // chest adult MRV = 16. With 16 sets in last 7 days, status is 'at_mrv'.
    const history = makeHistoryWithChestVolume(16)
    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history,
      coachState: null,
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    })

    const change = plan.changes[0]
    expect(change.setsCount).toBeLessThanOrEqual(2)
    // coachFocus should mention volume reduction (priority >= 3 means
    // at_mrv or above_mrv).
    expect(change.coachFocus).toMatch(/объём/i)
  })

  it('clamps setsCount to 3 when weekly chest volume is above MAV (12-15 sets)', () => {
    // chest adult MAV = 12, MRV = 16. With 14 sets, status is 'above_mav'.
    const history = makeHistoryWithChestVolume(14)
    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history,
      coachState: null,
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    })

    const change = plan.changes[0]
    expect(change.setsCount).toBeLessThanOrEqual(3)
  })

  it('does not clamp when weekly chest volume is in MEV-MAV range (6-11 sets)', () => {
    // chest adult MEV = 6, MAV = 12. With 8 sets, status is 'in_mev_mav'.
    const history = makeHistoryWithChestVolume(8)
    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history,
      coachState: null,
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    })

    const change = plan.changes[0]
    // Original setsCount from the program is 4; should not be clamped down.
    expect(change.setsCount).toBe(4)
  })

  it('does not clamp when history is empty (no volume data)', () => {
    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history: [],
      coachState: null,
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    })

    expect(plan.changes[0].setsCount).toBe(4)
  })

  it('ignores workoutQualityScore: volume clamp result is the same with or without it (issue #249)', () => {
    // Issue #249: quality_score больше не влияет на объём плана. 14 sets
    // (above MAV) триггерят клэмп по volume landmarks до 3. Если бы клэмп по
    // качеству вернули, передача workoutQualityScore: 10 дала бы 2, а не 3.
    const history = makeHistoryWithChestVolume(14)
    const base = {
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history,
      coachState: null,
      exerciseLibrary: [],
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    }
    const withQuality = buildSafeCoachPlan({ ...base, workoutQualityScore: 10 })
    const withoutQuality = buildSafeCoachPlan(base)

    expect(withQuality.changes[0].setsCount).toBe(3)
    expect(withoutQuality.changes[0].setsCount).toBe(withQuality.changes[0].setsCount)
  })
})

// ---------------------------------------------------------------------------
// Mesocycle deload integration (Phase 2)
// ---------------------------------------------------------------------------

describe('buildSafeCoachPlan — mesocycle deload integration', () => {
  const profileAdult = {
    userId: 'vyacheslav',
    goal: 'сила',
    workoutsPerWeek: 3,
    trainingDays: ['Вторник', 'Четверг', 'Суббота'],
    age: 30,
  }

  const workoutDayWithBench = {
    id: 'day-deload-test',
    name: 'День A',
    label: 'Грудь',
    sortOrder: 1,
    exercises: [
      {
        programExerciseId: 'pe-bench-deload',
        exerciseId: 'bench-press',
        name: 'Жим лёжа',
        muscleGroup: 'Грудь',
        setsCount: 4,
        repMin: 8,
        repMax: 10,
        targetWeight: 60,
        weightStep: 2.5,
        restSeconds: 120,
      },
    ],
  }

  function makeMesocycleDeload() {
    return {
      phase: 'deload',
      phaseDescription: 'Разгрузочная неделя',
      weekInCycle: 5,
      cycleLength: 5,
      loadingWeeks: 4,
      deloadWeeks: 1,
      isDeload: true,
      deloadScheduled: false,
      triggerReason: 'Запланированная разгрузка',
      completionRatio: 1,
      workoutsThisCycle: 12,
      plannedWorkoutsThisCycle: 12,
    }
  }

  it('applies deload reduction when coachState.mesocycle.isDeload is true', () => {
    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history: [],
      coachState: { mesocycle: makeMesocycleDeload() },
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    })

    const change = plan.changes[0]
    // applyDeloadReduction: setsCount = max(2, round(4 * 0.6)) = max(2, 2) = 2
    expect(change.setsCount).toBe(2)
    // targetWeight = 60 - 2.5 = 57.5
    expect(change.targetWeight).toBe(57.5)
    // repMin = max(6, 8) = 8 ; repMax = max(8+2, 10) = 10
    expect(change.repMin).toBe(8)
    expect(change.repMax).toBe(10)
    // intensityTarget should be 'easy'
    expect(change.intensityTarget).toBe('easy')
    // coachFocus should mention 'разгрузка'
    expect(change.coachFocus).toMatch(/разгруз/i)
  })

  it('does not apply deload when mesocycle.isDeload is false', () => {
    const mesocycle = { ...makeMesocycleDeload(), isDeload: false, phase: 'loading', weekInCycle: 1 }
    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history: [],
      coachState: { mesocycle },
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    })

    const change = plan.changes[0]
    expect(change.setsCount).toBe(4) // original, not reduced
    expect(change.targetWeight).toBe(60) // original
    expect(change.intensityTarget).toBeUndefined()
  })

  it('handles null mesocycle gracefully (no deload)', () => {
    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history: [],
      coachState: { mesocycle: null },
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    })

    const change = plan.changes[0]
    expect(change.setsCount).toBe(4)
    expect(change.targetWeight).toBe(60)
    expect(change.intensityTarget).toBeUndefined()
  })

  it('handles null coachState gracefully (no deload, no crash)', () => {
    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history: [],
      coachState: null,
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'), // Monday — not a training day (trainingDays: Tue/Thu/Sat)
    })

    expect(plan.changes[0].setsCount).toBe(4)
  })
})

// ---------------------------------------------------------------------------
// Adaptive volume landmark overrides integration (Phase 3 issue #6)
// ---------------------------------------------------------------------------

describe('buildSafeCoachPlan — adaptive volume landmark overrides', () => {
  const profileAdult = {
    userId: 'vyacheslav',
    goal: 'сила',
    workoutsPerWeek: 3,
    trainingDays: ['Вторник', 'Четверг', 'Суббота'],
    age: 30,
  }

  const workoutDayWithBench = {
    id: 'day-override-test',
    name: 'День A',
    label: 'Грудь',
    sortOrder: 1,
    exercises: [
      {
        programExerciseId: 'pe-bench-override',
        exerciseId: 'bench-press',
        name: 'Жим лёжа',
        muscleGroup: 'Грудь',
        setsCount: 4,
        repMin: 8,
        repMax: 10,
        targetWeight: 60,
        weightStep: 2.5,
        restSeconds: 120,
      },
    ],
  }

  it('uses override MRV instead of base MRV when coachState provides overrides', () => {
    // Base chest adult MRV = 16. Override to 12 (lower ceiling).
    // With 13 sets in last 7 days, base MRV=16 → 'above_mav' (clamp to 3).
    // But override MRV=12 → 13 >= 12 → 'at_mrv' → clamp setsCount to 2.
    const history = [{
      id: 'session-override-test',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      workoutDayName: 'День A',
      completedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      totalVolume: 60 * 8 * 13,
      exercises: [{
        exerciseId: 'bench-press',
        exerciseName: 'Жим лёжа',
        muscleGroup: 'Грудь',
        pain: false,
        sets: Array.from({ length: 13 }, () => ({ weight: 60, reps: 8, rpe: 7, completed: true })),
        volume: 60 * 8 * 13,
        nextRecommendedWeight: 62.5,
        progressionType: 'hold',
        progressionReason: 'удержание',
      }],
    }]

    const coachState = {
      volumeLandmarkOverrides: {
        chest: { mev: 6, mav: 12, mrv: 12 },
      },
    }

    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history,
      coachState,
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'),
    })

    const change = plan.changes[0]
    expect(change.setsCount).toBeLessThanOrEqual(2)
  })

  it('ignores overrides for unrelated muscle groups', () => {
    const history = [{
      id: 'session-unrelated-override',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      workoutDayName: 'День A',
      completedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      totalVolume: 60 * 8 * 8,
      exercises: [{
        exerciseId: 'bench-press',
        exerciseName: 'Жим лёжа',
        muscleGroup: 'Грудь',
        pain: false,
        sets: Array.from({ length: 8 }, () => ({ weight: 60, reps: 8, rpe: 7, completed: true })),
        volume: 60 * 8 * 8,
        nextRecommendedWeight: 62.5,
        progressionType: 'hold',
        progressionReason: 'удержание',
      }],
    }]

    const coachState = {
      volumeLandmarkOverrides: {
        back: { mev: 8, mav: 14, mrv: 18 },
      },
    }

    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history,
      coachState,
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'),
    })

    expect(plan.changes[0].setsCount).toBe(4)
  })

  it('falls back to base landmarks when coachState is null', () => {
    const history = [{
      id: 'session-null-coachstate',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      workoutDayName: 'День A',
      completedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      totalVolume: 60 * 8 * 8,
      exercises: [{
        exerciseId: 'bench-press',
        exerciseName: 'Жим лёжа',
        muscleGroup: 'Грудь',
        pain: false,
        sets: Array.from({ length: 8 }, () => ({ weight: 60, reps: 8, rpe: 7, completed: true })),
        volume: 60 * 8 * 8,
        nextRecommendedWeight: 62.5,
        progressionType: 'hold',
        progressionReason: 'удержание',
      }],
    }]

    const plan = buildSafeCoachPlan({
      profile: profileAdult,
      workoutDays: [workoutDayWithBench],
      completedWorkout: null,
      history,
      coachState: null,
      exerciseLibrary: [],
      workoutQualityScore: 80,
      now: new Date('2026-06-22T12:00:00.000Z'),
    })

    expect(plan.changes[0].setsCount).toBe(4)
  })
})

// Issue #192: у упражнений с весом тела рычаг прогрессии — диапазон повторов.
// Проверяем цель в числах, а не формулировку тренера.
describe('прогрессия без веса', () => {
  const bodyweightDay = ({ exerciseId = 'push-up', name = 'Отжимания', repMin, repMax }) => ({
    id: 'day-bw',
    name: 'День C',
    label: 'Свой вес',
    sortOrder: 1,
    exercises: [{
      programExerciseId: 'pe-bw',
      exerciseId,
      name,
      muscleGroup: exerciseId === 'plank' ? 'Кор' : 'Грудь',
      setsCount: 3,
      repMin,
      repMax,
      targetWeight: 0,
      weightStep: 0,
      restSeconds: 60,
      alternatives: [{ name: 'Жим лёжа', reason: 'если нужен прогресс по весу' }],
    }],
  })

  const bodyweightSession = ({ exerciseId = 'push-up', name = 'Отжимания', reps }) => ({
    id: `session-${exerciseId}-${reps}`,
    userId: 'vyacheslav',
    workoutDayId: 'day-bw',
    workoutDayName: 'День C',
    completedAt: '2026-06-05T20:00:00.000Z',
    totalVolume: 0,
    exercises: [{
      exerciseId,
      exerciseName: name,
      muscleGroup: exerciseId === 'plank' ? 'Кор' : 'Грудь',
      pain: false,
      volume: 0,
      nextRecommendedWeight: 0,
      progressionType: 'increase',
      progressionReason: 'все подходы на верхней границе',
      sets: Array.from({ length: 3 }, () => ({ weight: 0, reps, rpe: 7, completed: true })),
    }],
  })

  const planFor = (day, session) => buildSafeCoachPlan({
    profile,
    workoutDays: [day],
    completedWorkout: null,
    history: [session],
    exerciseLibrary,
    now: new Date('2026-06-05T21:00:00.000Z'),
  })

  it('верхняя граница взята — диапазон повторов растёт, вес остаётся нулевым', () => {
    const plan = planFor(bodyweightDay({ repMin: 8, repMax: 15 }), bodyweightSession({ reps: 15 }))

    expect(plan.changes[0]).toMatchObject({ repMin: 9, repMax: 16, targetWeight: 0 })
  })

  it('два таких сценария подряд — диапазон вырос дважды', () => {
    const first = planFor(bodyweightDay({ repMin: 8, repMax: 15 }), bodyweightSession({ reps: 15 }))
    // Между сессиями план записывается в программу (applyPlanAndLog), поэтому
    // вторая сессия стартует уже с нового диапазона.
    const second = planFor(
      bodyweightDay({ repMin: first.changes[0].repMin, repMax: first.changes[0].repMax }),
      bodyweightSession({ reps: first.changes[0].repMax }),
    )

    expect(second.changes[0]).toMatchObject({ repMin: 10, repMax: 17 })
  })

  it('без новой сессии на верхней границе цель не двигается второй раз', () => {
    // Та же история, но программа уже сдвинута: 15 повторов не достают до 16.
    const plan = planFor(bodyweightDay({ repMin: 9, repMax: 16 }), bodyweightSession({ reps: 15 }))

    expect(plan.changes[0]).toMatchObject({ repMin: 9, repMax: 16 })
  })

  it('у потолка диапазон стоит, а тренер зовёт на вариант из справочника', () => {
    const plan = planFor(bodyweightDay({ repMin: 18, repMax: 20 }), bodyweightSession({ reps: 20 }))

    expect(plan.changes[0]).toMatchObject({ repMin: 18, repMax: 20 })
    expect(plan.changes[0].coachFocus).toContain('Жим лёжа')
  })

  it('планка растёт секундами и своим шагом', () => {
    const plan = planFor(
      bodyweightDay({ exerciseId: 'plank', name: 'Планка', repMin: 40, repMax: 60 }),
      bodyweightSession({ exerciseId: 'plank', name: 'Планка', reps: 60 }),
    )

    expect(plan.changes[0]).toMatchObject({ repMin: 45, repMax: 65 })
  })

  it('клэмп LLM-плана не срезает выросший диапазон и секунды планки', () => {
    const day = bodyweightDay({ repMin: 9, repMax: 16 })
    const safe = clampCoachPlanToNextWorkout({
      plan: { source: 'llm', changes: [{ programExerciseId: 'pe-bw', targetWeight: 0, setsCount: 3, repMin: 10, repMax: 17, restSeconds: 60, coachFocus: '' }] },
      nextWorkoutDay: day,
    })

    expect(safe.changes[0]).toMatchObject({ repMin: 10, repMax: 17 })

    const plankDay = bodyweightDay({ exerciseId: 'plank', name: 'Планка', repMin: 40, repMax: 60 })
    const safePlank = clampCoachPlanToNextWorkout({
      plan: { source: 'llm', changes: [{ programExerciseId: 'pe-bw', targetWeight: 0, setsCount: 3, repMin: 45, repMax: 65, restSeconds: 60, coachFocus: '' }] },
      nextWorkoutDay: plankDay,
    })

    expect(safePlank.changes[0]).toMatchObject({ repMin: 45, repMax: 65 })
  })

  it('пол клэмпа не раздувает упражнение, у которого диапазон ниже пола', () => {
    // «Дед баг» считается упражнением на время, но в справочнике у него 8–12,
    // а не секунды планки. Кламп обязан ограничивать, а не назначать.
    const deadBugDay = bodyweightDay({ exerciseId: 'dead-bug', name: 'Dead bug', repMin: 8, repMax: 12 })
    const safe = clampCoachPlanToNextWorkout({
      plan: { source: 'llm', changes: [{ programExerciseId: 'pe-bw', targetWeight: 0, setsCount: 2, repMin: 10, repMax: 12, restSeconds: 60, coachFocus: '' }] },
      nextWorkoutDay: deadBugDay,
    })

    expect(safe.changes[0]).toMatchObject({ repMin: 10, repMax: 12 })
  })
})

// Issue #343: шаг веса непропорционален рабочему весу (+2.5 кг к 10 кг — это
// +25%) — рост по повторам, пока диапазон не упрётся в потолок.
describe('шаг веса непропорционален весу', () => {
  const lightIsolationDay = {
    id: 'day-lateral',
    name: 'День C',
    label: 'Плечи',
    sortOrder: 1,
    exercises: [{
      programExerciseId: 'pe-lateral',
      exerciseId: 'lateral-raise',
      name: 'Разведение гантелей в стороны',
      muscleGroup: 'Плечи',
      setsCount: 3,
      repMin: 10,
      repMax: 12,
      targetWeight: 10,
      weightStep: 2.5,
      restSeconds: 75,
    }],
  }

  const lightIsolationSession = {
    id: 'session-lateral-12',
    userId: 'vyacheslav',
    workoutDayId: 'day-lateral',
    workoutDayName: 'День C',
    completedAt: '2026-06-05T20:00:00.000Z',
    totalVolume: 360,
    exercises: [{
      exerciseId: 'lateral-raise',
      exerciseName: 'Разведение гантелей в стороны',
      muscleGroup: 'Плечи',
      pain: false,
      volume: 360,
      nextRecommendedWeight: 10,
      progressionType: 'increase',
      progressionReason: 'все подходы на верхней границе',
      sets: Array.from({ length: 3 }, () => ({ weight: 10, reps: 12, rpe: 7, completed: true })),
    }],
  }

  it('диапазон повторов растёт, вес остаётся прежним', () => {
    const plan = buildSafeCoachPlan({
      profile,
      workoutDays: [lightIsolationDay],
      completedWorkout: null,
      history: [lightIsolationSession],
      exerciseLibrary,
      now: new Date('2026-06-05T21:00:00.000Z'),
    })

    expect(plan.changes[0]).toMatchObject({ repMin: 11, repMax: 13, targetWeight: 10 })
  })
})

it.each([
  { name: 'Тяга', weightDirection: 'assistance' },
  { name: 'Подтягивания в гравитроне' },
])('при разгрузке увеличивает противовес на один шаг (#493) — $name', props => {
  const exercise = { ...workoutDays[1].exercises[0], ...props, targetWeight: 40 }
  const plan = buildSafeCoachPlan({
    profile: { ...profile, trainingDays: [] }, completedWorkout, history: [],
    workoutDays: [{ ...workoutDays[1], exercises: [exercise] }],
    coachState: { mesocycle: { phase: 'deload', isDeload: true } },
  })
  expect(plan.changes[0].targetWeight).toBe(42.5)
})
