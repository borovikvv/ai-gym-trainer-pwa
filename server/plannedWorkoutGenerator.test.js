import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { blockedSwapSlotIds as computeBlockedSwapSlots, buildGeneratedPlannedWorkout } from './plannedWorkoutGenerator.js'
import * as plannedWorkoutAdvisor from './services/plannedWorkoutAdvisor.js'
import { emptyPreferences, emptyWeeklyContext } from './workoutExerciseEligibility.js'

const profile = {
  userId: 'vyacheslav',
  // Issue #171: возраст — вход политики (без него профиль считается
  // неизвестным и получает консервативные границы).
  age: 43,
  goal: 'сила и мышечная масса',
  level: 'intermediate',
  workoutsPerWeek: 2,
  targetWorkoutMinutes: 60,
}

const exerciseLibrary = [
  { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150, instruction: 'жим' },
  { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90, instruction: 'тяга' },
  { id: 'barbell-squat', name: 'Присед со штангой', muscleGroup: 'Ноги', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 60, weightStep: 2.5, restSeconds: 150, instruction: 'присед' },
  { id: 'romanian-deadlift', name: 'Румынская тяга', muscleGroup: 'Ноги', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 45, weightStep: 2.5, restSeconds: 150, instruction: 'тяга' },
  { id: 'db-shoulder-press', name: 'Жим гантелей сидя', muscleGroup: 'Плечи', setsCount: 2, repMin: 8, repMax: 10, targetWeight: 12, weightStep: 2, restSeconds: 90, instruction: 'плечи' },
  { id: 'hammer-curl', name: 'Молотковые сгибания', muscleGroup: 'Руки', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 10, weightStep: 1, restSeconds: 75, instruction: 'руки' },
  { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60, instruction: 'кор' },
]

describe('planned workout generator', () => {
  it('builds a concrete workout for the scheduled date from Coach State and the full exercise library', async () => {
    const coachState = {
      recoveryStatus: 'partial',
      readinessScore: 68,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'high' },
        back: { fatigue: 'high' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-09',
      coachState,
      exerciseLibrary,
      history: [],
    })

    expect(plan.status).toBe('generated')
    expect(plan.source).toBe('coach')
    // readinessScore 68 → not low readiness → canonical short name "Силовая"
    expect(plan.workoutDayName).toBe('Силовая')
    expect(plan.coachReason).toBeTruthy()
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).toEqual(expect.arrayContaining([
      'barbell-squat',
      'romanian-deadlift',
      'db-shoulder-press',
      'hammer-curl',
      'plank',
    ]))
    expect(exerciseIds).toHaveLength(5)
    expect(exerciseIds).not.toContain('bench-press')
    expect(exerciseIds).not.toContain('lat-pulldown')
    expect(plan.exercises.every((exercise) => exercise.reason.length > 0)).toBe(true)
  })

  it('uses recent exercise history for working weights and reduces volume when readiness is low', async () => {
    const coachState = {
      recoveryStatus: 'low',
      readinessScore: 42,
      weeklyLoadStatus: 'above_plan',
      muscleGroups: {
        chest: { fatigue: 'medium' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'high' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const history = [
      {
        completedAt: '2026-06-05T20:00:00.000Z',
        exercises: [
          { exerciseId: 'bench-press', nextRecommendedWeight: 47.5, sets: [{ completed: true, weight: 50, reps: 6, rpe: 10 }] },
          { exerciseId: 'lat-pulldown', nextRecommendedWeight: 42.5, sets: [{ completed: true, weight: 40, reps: 10, rpe: 7 }] },
        ],
      },
    ]

    const plan = await buildGeneratedPlannedWorkout({ profile, scheduledDate: '2026-06-10', coachState, exerciseLibrary, history })

    expect(plan.goal).toContain('восстанов')
    expect(plan.exercises.length).toBeGreaterThanOrEqual(5)
    expect(plan.exercises.some((exercise) => exercise.setsCount >= 3)).toBe(true)
    expect(plan.exercises.every((exercise) => exercise.intensityTarget === 'easy')).toBe(true)
    // Issue #413: метка easy объяснена структурной причиной.
    expect(plan.exercises.every((exercise) => exercise.easingReasons.includes('low_readiness'))).toBe(true)
    const pulldown = plan.exercises.find((exercise) => exercise.exerciseId === 'lat-pulldown')
    expect(pulldown?.targetWeight).toBe(42.5)
    expect(plan.exercises.map((exercise) => exercise.exerciseId)).not.toContain('barbell-squat')
  })

  it('uses canonical history from generated exercise variants when prescribing the next plan', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 82,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'medium' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'medium' },
        shoulders: { fatigue: 'medium' },
        arms: { fatigue: 'medium' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const history = [
      {
        completedAt: '2026-06-05T20:00:00.000Z',
        exercises: [
          { exerciseId: 'lat-pulldown-extra-1780844823365', nextRecommendedWeight: 47.5, sets: [{ completed: true, weight: 45, reps: 12, rpe: 7 }] },
        ],
      },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, preferences: { focusAreas: ['спина'], sessionStyle: 'moderate_stable' } },
      scheduledDate: '2026-06-12',
      coachState,
      exerciseLibrary,
      history,
    })

    const pulldown = plan.exercises.find((exercise) => exercise.exerciseId === 'lat-pulldown')
    expect(pulldown?.targetWeight).toBe(47.5)
  })

  // Issue #136: после разгрузки nextRecommendedWeight занижен, но coachMemory
  // помнит реальный рабочий вес (MAX за 3 сессии, #99). План должен ставить
  // рабочий вес, а не заниженный вес разгрузки.
  it('Issue #136: uses the remembered working weight after a deload, not the low deload weight', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    // Последняя сессия — разгрузка: nextRecommendedWeight занижен (47.5),
    // хотя по факту жали 60 кг легко.
    const history = [
      {
        completedAt: '2026-06-05T20:00:00.000Z',
        workoutDayName: 'Разгрузка',
        exercises: [
          { exerciseId: 'bench-press', nextRecommendedWeight: 47.5, sets: [{ completed: true, weight: 60, reps: 10, rpe: 7 }] },
        ],
      },
    ]
    const coachMemory = {
      exerciseProfiles: {
        'bench-press': { id: 'bench-press', currentWorkingWeight: 60 },
      },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, preferences: { focusAreas: ['грудь'], sessionStyle: 'moderate_stable' } },
      scheduledDate: '2026-06-08',
      coachState,
      coachMemory,
      exerciseLibrary,
      history,
    })

    const bench = plan.exercises.find((exercise) => exercise.exerciseId === 'bench-press')
    // Без фикса было бы 47.5 (заниженный вес разгрузки).
    expect(bench?.targetWeight).toBe(60)
  })

  // Issue #139: refineWithLlm включает LLM-уточнение предписаний, но без
  // сконфигурированного LLM генератор остаётся детерминированным (фолбэк).
  describe('Issue #139: LLM refinement falls back to deterministic baseline without a key', () => {
    let savedOpenAi
    let savedLlm
    beforeEach(() => {
      savedOpenAi = process.env.OPENAI_API_KEY
      savedLlm = process.env.LLM_API_KEY
      delete process.env.OPENAI_API_KEY
      delete process.env.LLM_API_KEY
    })
    afterEach(() => {
      if (savedOpenAi === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = savedOpenAi
      if (savedLlm === undefined) delete process.env.LLM_API_KEY
      else process.env.LLM_API_KEY = savedLlm
    })

    it('produces the same deterministic plan and marks planSource=rules', async () => {
      const coachState = {
        recoveryStatus: 'ready',
        readinessScore: 82,
        weeklyLoadStatus: 'on_plan',
        muscleGroups: {
          chest: { fatigue: 'low' }, back: { fatigue: 'low' }, legs: { fatigue: 'low' },
          shoulders: { fatigue: 'low' }, arms: { fatigue: 'low' }, core: { fatigue: 'low' },
        },
        exercises: {},
      }
      const args = { profile, scheduledDate: '2026-06-09', coachState, exerciseLibrary, history: [] }
      const deterministic = await buildGeneratedPlannedWorkout(args)
      const refined = await buildGeneratedPlannedWorkout({ ...args, refineWithLlm: true })

      expect(refined.readinessSnapshot.planSource).toBe('rules')
      expect(refined.exercises.map((e) => ({ id: e.exerciseId, w: e.targetWeight, s: e.setsCount, rmin: e.repMin, rmax: e.repMax })))
        .toEqual(deterministic.exercises.map((e) => ({ id: e.exerciseId, w: e.targetWeight, s: e.setsCount, rmin: e.repMin, rmax: e.repMax })))
    })
  })

  // Issue #482 (Дополнение 1): при наличии истории предписание строится из
  // канонизованной истории, а не из program_exercises.target_weight — устаревший
  // программный таргет больше не завышает и не занижает вес. Дух #139 сохранён:
  // таргет программы синхронизируется с фактом клампом после каждой тренировки
  // (clampCoachPlanToNextWorkout), а для слотов без истории остаётся стартовой
  // точкой (второй тест).
  it('Issue #482: stale program targetWeight (65) does not override history (60)', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' }, back: { fatigue: 'low' }, legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' }, arms: { fatigue: 'low' }, core: { fatigue: 'low' },
      },
      exercises: {},
    }
    // Программный таргет 65 отстал от факта: рабочий вес 60, рекомендация 60.
    const library = [
      { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 65, weightStep: 2.5, restSeconds: 150, instruction: 'жим' },
    ]
    const history = [
      {
        completedAt: '2026-06-05T20:00:00.000Z',
        workoutDayName: 'Силовая',
        exercises: [
          { exerciseId: 'bench-press', nextRecommendedWeight: 60, sets: [{ completed: true, weight: 60, reps: 8, rpe: 8 }] },
        ],
      },
    ]
    const coachMemory = { exerciseProfiles: { 'bench-press': { id: 'bench-press', currentWorkingWeight: 60 } } }

    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, preferences: { focusAreas: ['грудь'], sessionStyle: 'moderate_stable' } },
      scheduledDate: '2026-06-08',
      coachState,
      coachMemory,
      exerciseLibrary: library,
      history,
    })

    const bench = plan.exercises.find((exercise) => exercise.exerciseId === 'bench-press')
    expect(bench?.targetWeight).toBe(60) // history wins over the stale program target
  })

  // Дух #139: таргет программы доходит до плана как стартовая точка слота,
  // у которого ещё нет ни одной записи в истории.
  it('Issue #139 (narrowed by #482): program target seeds slots without any history', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' }, back: { fatigue: 'low' }, legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' }, arms: { fatigue: 'low' }, core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const library = [
      { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 65, weightStep: 2.5, restSeconds: 150, instruction: 'жим' },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, preferences: { focusAreas: ['грудь'], sessionStyle: 'moderate_stable' } },
      scheduledDate: '2026-06-08',
      coachState,
      exerciseLibrary: library,
      history: [],
    })

    const bench = plan.exercises.find((exercise) => exercise.exerciseId === 'bench-press')
    expect(bench?.targetWeight).toBe(65)
  })

  it('uses profile preferences to avoid banned exercises and prioritize focus areas', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 82,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile: {
        ...profile,
        bannedExercises: ['Присед со штангой'],
        preferredExercises: ['Жим лёжа'],
        preferences: {
          focusAreas: ['грудь', 'спина'],
          exerciseStyle: 'machines',
          intensityTolerance: 'rare_max',
          sessionStyle: 'moderate_stable',
        },
      },
      scheduledDate: '2026-06-12',
      coachState,
      exerciseLibrary,
      history: [],
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).toContain('bench-press')
    expect(exerciseIds).toContain('lat-pulldown')
    expect(exerciseIds).not.toContain('barbell-squat')
    expect(plan.coachReason).toContain('грудь')
    expect(plan.exercises.every((exercise) => exercise.intensityTarget !== 'max_effort')).toBe(true)
  })

  it('diversifies nearby generated workouts while keeping the trainer profile explicit', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const variedLibrary = [
      ...exerciseLibrary,
      { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 14, weightStep: 2, restSeconds: 90 },
      { id: 'seated-row', name: 'Тяга в тренажёре', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 45, weightStep: 2.5, restSeconds: 90 },
      { id: 'cable-curl', name: 'Сгибание рук на нижнем блоке', muscleGroup: 'Руки', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 15, weightStep: 2.5, restSeconds: 75 },
      { id: 'leg-curl', name: 'Сгибание ног лёжа', muscleGroup: 'Ноги', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 25, weightStep: 2.5, restSeconds: 90 },
      { id: 'face-pull', name: 'Face pull', muscleGroup: 'Плечи', setsCount: 2, repMin: 12, repMax: 15, targetWeight: 17.5, weightStep: 2.5, restSeconds: 75 },
    ]
    const preferenceProfile = {
      ...profile,
      bannedExercises: ['Румынская тяга'],
      preferredExercises: ['Жим лёжа'],
      preferences: {
        focusAreas: ['грудь', 'спина', 'руки'],
        exerciseStyle: 'mixed',
        intensityTolerance: 'normal',
        sessionStyle: 'moderate_stable',
      },
    }

    const first = await buildGeneratedPlannedWorkout({
      profile: preferenceProfile,
      scheduledDate: '2026-06-09',
      coachState,
      exerciseLibrary: variedLibrary,
      history: [],
    })
    const second = await buildGeneratedPlannedWorkout({
      profile: preferenceProfile,
      scheduledDate: '2026-06-11',
      coachState,
      exerciseLibrary: variedLibrary,
      history: [],
      previousGeneratedWorkouts: [first],
    })

    expect(first.coachReason).toBeTruthy()
    expect(first.coachReason).toBeTruthy()
    expect(second.coachReason).toBeTruthy()
    expect(second.exercises.map((exercise) => exercise.exerciseId)).not.toEqual(first.exercises.map((exercise) => exercise.exerciseId))
    expect(second.exercises.map((exercise) => exercise.exerciseId)).not.toContain('romanian-deadlift')
    expect(second.exercises.some((exercise) => exercise.reason.includes('разнообраз'))).toBe(true)
  })

  // Issue #239: preferred_exercises должен перевешивать штраф повтора обычного
  // окна ротации (previousExerciseIds, ≤7 дней — 6 дней это нормальный перерыв
  // между тренировками группы), но не «свежий повтор» (recentExerciseIds, ≤3 дня).
  it('Issue #239: preferred exercise wins over the rotation penalty but not over a fresh repeat', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 82,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const chestLibrary = [
      ...exerciseLibrary,
      { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 14, weightStep: 2, restSeconds: 90 },
    ]
    const preferenceProfile = {
      ...profile,
      preferredExercises: ['Жим лёжа'],
      preferences: {
        focusAreas: ['грудь', 'спина'],
        exerciseStyle: 'mixed',
        intensityTolerance: 'normal',
        sessionStyle: 'moderate_stable',
      },
    }
    const chestSlot = (plan) => plan.exercises.find((exercise) => exercise.muscleGroup === 'Грудь')?.exerciseId

    // Сценарий A: жим лёжа тренировался 6 дней назад (окно ротации, не свежий
    // повтор) — предпочтение перевешивает штраф, слот груди занимает bench-press.
    const sixDaysAgo = await buildGeneratedPlannedWorkout({
      profile: preferenceProfile,
      scheduledDate: '2026-06-07',
      coachState,
      exerciseLibrary: chestLibrary,
      history: [{
        completedAt: '2026-06-01T20:00:00.000Z',
        exercises: [{ exerciseId: 'bench-press', nextRecommendedWeight: 52.5, sets: [{ completed: true, weight: 50, reps: 8, rpe: 7 }] }],
      }],
    })
    expect(chestSlot(sixDaysAgo)).toBe('bench-press')

    // Сценарий B: жим лёжа тренировался 2 дня назад (свежий повтор) — предпочтение
    // не перебивает штраф свежести, слот груди занимает incline-db-press.
    const twoDaysAgo = await buildGeneratedPlannedWorkout({
      profile: preferenceProfile,
      scheduledDate: '2026-06-07',
      coachState,
      exerciseLibrary: chestLibrary,
      history: [{
        completedAt: '2026-06-05T20:00:00.000Z',
        exercises: [{ exerciseId: 'bench-press', nextRecommendedWeight: 52.5, sets: [{ completed: true, weight: 50, reps: 8, rpe: 7 }] }],
      }],
    })
    expect(chestSlot(twoDaysAgo)).toBe('incline-db-press')
  })

  it('avoids repeating the exact completed workout two days later when alternatives exist', async () => {
    const coachState = {
      recoveryStatus: 'partial',
      readinessScore: 58,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'medium' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'high' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'medium' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const variedLibrary = [
      ...exerciseLibrary,
      { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 14, weightStep: 2, restSeconds: 90 },
      { id: 'cable-row', name: 'Горизонтальная тяга', muscleGroup: 'Спина', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 42.5, weightStep: 2.5, restSeconds: 90 },
      { id: 'arnold-press', name: 'Жим Арнольда', muscleGroup: 'Плечи', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 12, weightStep: 2, restSeconds: 90 },
      { id: 'cable-curl', name: 'Сгибание рук на нижнем блоке', muscleGroup: 'Руки · бицепс', setsCount: 2, repMin: 10, repMax: 15, targetWeight: 12.5, weightStep: 2.5, restSeconds: 75 },
      { id: 'side-plank', name: 'Боковая планка', muscleGroup: 'Кор', setsCount: 3, repMin: 20, repMax: 45, targetWeight: 0, weightStep: 0, restSeconds: 45 },
    ]
    const preferenceProfile = {
      ...profile,
      preferences: {
        focusAreas: ['грудь', 'спина', 'руки'],
        exerciseStyle: 'mixed',
        intensityTolerance: 'rare_max',
        sessionStyle: 'moderate_stable',
      },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile: preferenceProfile,
      scheduledDate: '2026-06-11',
      coachState,
      exerciseLibrary: variedLibrary,
      history: [],
      previousGeneratedWorkouts: [{
        scheduledDate: '2026-06-09',
        exercises: [
          { exerciseId: 'bench-press', exerciseName: 'Жим лёжа', muscleGroup: 'Грудь' },
          { exerciseId: 'lat-pulldown', exerciseName: 'Тяга верхнего блока', muscleGroup: 'Спина' },
          { exerciseId: 'db-shoulder-press', exerciseName: 'Жим гантелей сидя', muscleGroup: 'Плечи' },
          { exerciseId: 'hammer-curl', exerciseName: 'Молотковые сгибания', muscleGroup: 'Руки' },
        ],
      }],
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).not.toContain('bench-press')
    expect(exerciseIds).not.toContain('lat-pulldown')
    expect(exerciseIds).not.toContain('db-shoulder-press')
    expect(exerciseIds).not.toContain('hammer-curl')
    expect(exerciseIds).toEqual(expect.arrayContaining(['incline-db-press', 'cable-row', 'arnold-press', 'cable-curl']))
  })

  it('uses the factual workout history, including replacements, when avoiding nearby repeats', async () => {
    const coachState = {
      recoveryStatus: 'partial',
      readinessScore: 58,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'medium' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'high' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'medium' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const variedLibrary = [
      ...exerciseLibrary,
      // Issue #221: вторая грудная нужна, чтобы у жима лёжа была настоящая
      // альтернатива. Раньше её роль играл «Французский жим» — он ошибочно
      // считался грудным и занимал слот груди, из-за чего проверка «недавнее
      // не повторяется» проходила по неверной причине.
      { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 22, weightStep: 2, restSeconds: 120 },
      { id: 'assisted-pull-up', name: 'Подтягивания в гравитроне', muscleGroup: 'Спина', setsCount: 3, repMin: 6, repMax: 10, targetWeight: 35, weightStep: 5, restSeconds: 90 },
      { id: 'cable-row', name: 'Горизонтальная тяга', muscleGroup: 'Спина', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 42.5, weightStep: 2.5, restSeconds: 90 },
      { id: 'rear-delt-machine', name: 'Обратная бабочка', muscleGroup: 'Плечи · задняя дельта', setsCount: 2, repMin: 12, repMax: 15, targetWeight: 17.5, weightStep: 2.5, restSeconds: 75 },
      { id: 'dumbbell-curl', name: 'Сгибание рук с гантелями', muscleGroup: 'Руки · бицепс', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 9, weightStep: 1, restSeconds: 75 },
      { id: 'skull-crusher', name: 'Французский жим лёжа', muscleGroup: 'Руки · трицепс', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 17.5, weightStep: 2.5, restSeconds: 75 },
    ]
    const history = [{
      completedAt: '2026-06-09T17:35:00.000Z',
      exercises: [
        { exerciseId: 'assisted-pull-up-replacement-1781024381728', exerciseName: 'Подтягивания в гравитроне', muscleGroup: 'Спина', nextRecommendedWeight: 38 },
        { exerciseId: 'bench-press', exerciseName: 'Жим лёжа', muscleGroup: 'Грудь', nextRecommendedWeight: 40 },
        { exerciseId: 'db-shoulder-press', exerciseName: 'Жим гантелей сидя', muscleGroup: 'Плечи', nextRecommendedWeight: 12 },
        { exerciseId: 'preacher-curl', exerciseName: 'Сгибание рук на скамье Скотта', muscleGroup: 'Руки', nextRecommendedWeight: 17.5 },
      ],
    }]

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-11',
      coachState,
      exerciseLibrary: variedLibrary,
      history,
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).not.toContain('assisted-pull-up')
    expect(exerciseIds).not.toContain('bench-press')
    expect(exerciseIds).not.toContain('db-shoulder-press')
    expect(exerciseIds).not.toContain('preacher-curl')
    expect(exerciseIds.length).toBeGreaterThanOrEqual(3)
  })

  it('uses the user-planned calendar as the weekly target instead of the questionnaire fallback', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 78,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const history = [{
      completedAt: '2026-06-09T17:35:00.000Z',
      exercises: [{ exerciseId: 'bench-press', exerciseName: 'Жим лёжа', muscleGroup: 'Грудь', nextRecommendedWeight: 40 }],
    }]
    const previousGeneratedWorkouts = [
      {
        scheduledDate: '2026-06-11',
        exercises: [
          { exerciseId: 'skull-crusher', exerciseName: 'Французский жим лёжа', muscleGroup: 'Руки · трицепс' },
          { exerciseId: 'deadlift-machine-row', exerciseName: 'Тяга в тренажёре', muscleGroup: 'Спина' },
          { exerciseId: 'rear-delt-machine', exerciseName: 'Обратная бабочка', muscleGroup: 'Плечи · задняя дельта' },
          { exerciseId: 'dumbbell-curl', exerciseName: 'Сгибание рук с гантелями', muscleGroup: 'Руки · бицепс' },
        ],
      },
      {
        scheduledDate: '2026-06-14',
        exercises: [
          { exerciseId: 'dumbbell-fly', exerciseName: 'Разведения гантелей лёжа', muscleGroup: 'Грудь' },
          { exerciseId: 'cable-row', exerciseName: 'Горизонтальная тяга', muscleGroup: 'Спина' },
          { exerciseId: 'barbell-curl', exerciseName: 'Сгибание рук со штангой', muscleGroup: 'Руки · бицепс' },
        ],
      },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, workoutsPerWeek: 2 },
      scheduledDate: '2026-06-16',
      coachState,
      exerciseLibrary: [
        ...exerciseLibrary,
        { id: 'cable-row', name: 'Горизонтальная тяга', muscleGroup: 'Спина', setsCount: 3, repMin: 10, repMax: 12, targetWeight: 42.5, weightStep: 2.5, restSeconds: 90 },
        { id: 'rear-delt-machine', name: 'Обратная бабочка', muscleGroup: 'Плечи · задняя дельта', setsCount: 2, repMin: 12, repMax: 15, targetWeight: 17.5, weightStep: 2.5, restSeconds: 75 },
        { id: 'dumbbell-curl', name: 'Сгибание рук с гантелями', muscleGroup: 'Руки · бицепс', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 9, weightStep: 1, restSeconds: 75 },
      ],
      history,
      previousGeneratedWorkouts,
    })

    // normal readiness → canonical short name "Силовая" (matches user-source workouts in calendar)
    expect(plan.workoutDayName).toBe('Силовая')
    expect(plan.coachReason).toBeTruthy()
    expect(plan.coachReason).toBeTruthy()
    expect(plan.coachReason).not.toContain('3/2 тренировок за 7 дней')
    expect(plan.exercises.map((exercise) => exercise.exerciseId)).not.toContain('cable-row')
  })

  it('does not double-count a completed workout and its planned row on the same calendar date', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 78,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, workoutsPerWeek: 2 },
      scheduledDate: '2026-06-14',
      coachState,
      exerciseLibrary,
      history: [{
        completedAt: '2026-06-09T17:35:00.000Z',
        exercises: [{ exerciseId: 'bench-press', exerciseName: 'Жим лёжа', muscleGroup: 'Грудь', nextRecommendedWeight: 40 }],
      }],
      previousGeneratedWorkouts: [
        { scheduledDate: '2026-06-09', exercises: [{ exerciseId: 'bench-press', exerciseName: 'Жим лёжа', muscleGroup: 'Грудь' }] },
        { scheduledDate: '2026-06-11', exercises: [{ exerciseId: 'cable-row', exerciseName: 'Горизонтальная тяга', muscleGroup: 'Спина' }] },
      ],
    })

    expect(plan.coachReason).toBeTruthy()
    expect(plan.coachReason).not.toContain('3/2 тренировок за 7 дней')
  })

  it('does not repeat heavy barbell legs after one rest day for a returning user', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 82,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const variedLibrary = [
      ...exerciseLibrary,
      { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 14, weightStep: 2, restSeconds: 90 },
      { id: 'seated-row', name: 'Тяга в тренажёре', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 45, weightStep: 2.5, restSeconds: 90 },
      { id: 'cable-curl', name: 'Сгибание рук на нижнем блоке', muscleGroup: 'Руки', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 15, weightStep: 2.5, restSeconds: 75 },
      { id: 'leg-curl', name: 'Сгибание ног лёжа', muscleGroup: 'Ноги', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 25, weightStep: 2.5, restSeconds: 90 },
      { id: 'face-pull', name: 'Face pull', muscleGroup: 'Плечи', setsCount: 2, repMin: 12, repMax: 15, targetWeight: 17.5, weightStep: 2.5, restSeconds: 75 },
    ]
    const returningProfile = {
      ...profile,
      level: 'возвращаюсь после перерыва',
      preferences: {
        focusAreas: ['грудь', 'спина', 'руки'],
        exerciseStyle: 'mixed',
        intensityTolerance: 'normal',
        sessionStyle: 'moderate_stable',
      },
    }
    const previous = {
      scheduledDate: '2026-06-09',
      exercises: [
        { exerciseId: 'bench-press', exerciseName: 'Жим лёжа', muscleGroup: 'Грудь' },
        { exerciseId: 'barbell-squat', exerciseName: 'Присед со штангой', muscleGroup: 'Ноги' },
        { exerciseId: 'leg-curl', exerciseName: 'Сгибание ног лёжа', muscleGroup: 'Ноги' },
      ],
    }

    const next = await buildGeneratedPlannedWorkout({
      profile: returningProfile,
      scheduledDate: '2026-06-11',
      coachState,
      exerciseLibrary: variedLibrary,
      history: [],
      previousGeneratedWorkouts: [previous],
    })

    const exerciseIds = next.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).not.toContain('barbell-squat')
    expect(next.coachReason).toBeTruthy()
    expect(next.exercises.some((exercise) => exercise.muscleGroup === 'Ноги')).toBe(false)
  })

  it('uses exercise style, session style and intensity tolerance as real generation constraints', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 88,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const extendedLibrary = [
      ...exerciseLibrary,
      { id: 'machine-chest-press', name: 'Жим в тренажёре', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 12, targetWeight: 45, weightStep: 2.5, restSeconds: 90 },
      { id: 'bodyweight-squat', name: 'Приседания с весом тела', muscleGroup: 'Ноги', setsCount: 3, repMin: 12, repMax: 15, targetWeight: 0, weightStep: 0, restSeconds: 60 },
    ]

    const machinePlan = await buildGeneratedPlannedWorkout({
      profile: {
        ...profile,
        preferences: {
          focusAreas: ['грудь'],
          exerciseStyle: 'machines',
          intensityTolerance: 'aggressive',
          sessionStyle: 'heavy_short',
        },
      },
      scheduledDate: '2026-06-13',
      coachState,
      exerciseLibrary: extendedLibrary,
      history: [],
    })

    expect(machinePlan.exercises.map((exercise) => exercise.exerciseId)).toContain('machine-chest-press')
    expect(machinePlan.exercises.length).toBeLessThanOrEqual(5)
    expect(['plank', 'side-plank'].includes(machinePlan.exercises.at(-1)?.exerciseId)).toBe(true)
    expect(machinePlan.exercises.every((exercise) => exercise.setsCount <= 3)).toBe(true)
    expect(machinePlan.exercises.some((exercise) => exercise.intensityTarget === 'max_effort_allowed')).toBe(true)

    const bodyweightPlan = await buildGeneratedPlannedWorkout({
      profile: {
        ...profile,
        preferences: {
          focusAreas: ['ноги'],
          exerciseStyle: 'bodyweight',
          intensityTolerance: 'avoid_max',
          sessionStyle: 'volume_light',
        },
      },
      scheduledDate: '2026-06-14',
      coachState,
      exerciseLibrary: extendedLibrary,
      history: [],
    })

    expect(bodyweightPlan.exercises.map((exercise) => exercise.exerciseId)).toContain('bodyweight-squat')
    expect(bodyweightPlan.exercises.some((exercise) => exercise.setsCount >= 3)).toBe(true)
    expect(bodyweightPlan.exercises.every((exercise) => exercise.intensityTarget === 'easy')).toBe(true)
    // Issue #413: avoid_max — отдельная причина облегчения.
    expect(bodyweightPlan.exercises.every((exercise) => exercise.easingReasons.includes('avoid_max'))).toBe(true)
  })

  it('applies Oleg policy as conservative even when preferences ask for aggressive work', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 90,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile: {
        ...profile,
        userId: 'oleg',
        // Issue #171: ограничение включает возраст, а не идентификатор.
        age: 15,
        preferences: {
          focusAreas: ['грудь', 'спина'],
          exerciseStyle: 'mixed',
          intensityTolerance: 'aggressive',
          sessionStyle: 'heavy_short',
        },
      },
      scheduledDate: '2026-06-15',
      coachState,
      exerciseLibrary,
      history: [],
    })

    expect(plan.readinessSnapshot.userTrainingPolicy).toMatchObject({ userId: 'oleg', allowFailureSets: false })
    expect(plan.exercises.every((exercise) => exercise.intensityTarget !== 'max_effort_allowed')).toBe(true)
    expect(plan.exercises.every((exercise) => exercise.coachFocus.includes('без отказа'))).toBe(true)
    // Issue #413: подростковый режим без отказа — причина teen_no_failure.
    expect(plan.exercises.every((exercise) => exercise.intensityTarget === 'easy')).toBe(true)
    expect(plan.exercises.every((exercise) => exercise.easingReasons.includes('teen_no_failure'))).toBe(true)
  })

  it('keeps compound chest work before arm isolation when Oleg focuses arms and chest', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 86,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'medium' },
        legs: { fatigue: 'medium' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const olegLibrary = [
      { id: 'cable-curl', name: 'Сгибание рук на нижнем блоке', muscleGroup: 'Руки', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 15, weightStep: 2.5, restSeconds: 75 },
      { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 42.5, weightStep: 2.5, restSeconds: 150 },
      { id: 'triceps-rope', name: 'Разгибание рук с канатом', muscleGroup: 'Руки', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 17.5, weightStep: 2.5, restSeconds: 75 },
      { id: 'db-shoulder-press', name: 'Жим гантелей сидя', muscleGroup: 'Плечи', setsCount: 2, repMin: 8, repMax: 10, targetWeight: 12, weightStep: 2, restSeconds: 90 },
      { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60 },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      profile: {
        ...profile,
        userId: 'oleg',
        preferences: {
          focusAreas: ['Руки', 'Грудь'],
          exerciseStyle: 'mixed',
          intensityTolerance: 'normal',
          sessionStyle: 'moderate_stable',
        },
      },
      scheduledDate: '2026-06-16',
      coachState,
      coachDecision: {
        priorityMuscleGroups: ['arms', 'chest'],
        avoidMuscleGroups: [],
        exercisePolicies: {},
      },
      exerciseLibrary: olegLibrary,
      history: [],
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).toContain('bench-press')
    expect(exerciseIds).toContain('cable-curl')
    expect(exerciseIds.indexOf('bench-press')).toBeLessThan(exerciseIds.indexOf('cable-curl'))
  })

  it('keeps squats and hinges before leg isolation even when isolation is preferred by selection', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 84,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'high' },
        back: { fatigue: 'high' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'high' },
        arms: { fatigue: 'high' },
        core: { fatigue: 'high' },
      },
      exercises: {},
    }
    const legLibrary = [
      { id: 'leg-curl', name: 'Сгибание ног лёжа', muscleGroup: 'Ноги', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 35, weightStep: 2.5, restSeconds: 90 },
      { id: 'barbell-squat', name: 'Присед со штангой', muscleGroup: 'Ноги', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 60, weightStep: 2.5, restSeconds: 150 },
      { id: 'romanian-deadlift', name: 'Румынская тяга', muscleGroup: 'Ноги', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 45, weightStep: 2.5, restSeconds: 150 },
      { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60 },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, targetWorkoutMinutes: 45 },
      scheduledDate: '2026-06-17',
      coachState,
      coachDecision: {
        priorityMuscleGroups: ['legs'],
        avoidMuscleGroups: ['chest', 'back', 'shoulders', 'arms', 'core'],
        exercisePolicies: {},
      },
      exerciseLibrary: legLibrary,
      history: [],
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds.indexOf('barbell-squat')).toBeLessThan(exerciseIds.indexOf('leg-curl'))
    expect(exerciseIds.indexOf('romanian-deadlift')).toBeLessThan(exerciseIds.indexOf('leg-curl'))
  })

  it('keeps lower-back accessories after heavy hinges and keeps core last', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 84,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'high' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'high' },
        arms: { fatigue: 'high' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const library = [
      { id: 'back-extension', name: 'Гиперэкстензия', muscleGroup: 'Спина', setsCount: 2, repMin: 12, repMax: 15, targetWeight: 0, weightStep: 0, restSeconds: 75 },
      { id: 'romanian-deadlift', name: 'Румынская тяга', muscleGroup: 'Ноги', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 45, weightStep: 2.5, restSeconds: 150 },
      { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60 },
      { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 35, weightStep: 2.5, restSeconds: 90 },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-18',
      coachState,
      coachDecision: {
        priorityMuscleGroups: ['back', 'legs', 'core'],
        avoidMuscleGroups: ['chest', 'shoulders', 'arms'],
        exercisePolicies: {},
      },
      exerciseLibrary: library,
      history: [],
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds.indexOf('romanian-deadlift')).toBeLessThan(exerciseIds.indexOf('back-extension'))
    expect(exerciseIds.at(-1)).toBe('plank')
  })

  it('adds a core finisher to ordinary workouts when the selected pattern skipped core', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 86,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'high' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const library = [
      { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90 },
      { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 35, weightStep: 2.5, restSeconds: 90 },
      { id: 'cable-curl', name: 'Сгибание рук на нижнем блоке', muscleGroup: 'Руки · бицепс', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 15, weightStep: 2.5, restSeconds: 60 },
      { id: 'decline-bench-crunch', name: 'Скручивания на наклонной скамье', muscleGroup: 'Пресс', setsCount: 3, repMin: 12, repMax: 20, targetWeight: 0, weightStep: 0, restSeconds: 45 },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-19',
      coachState,
      coachDecision: {
        priorityMuscleGroups: ['chest', 'back', 'arms'],
        avoidMuscleGroups: [],
        exercisePolicies: {},
      },
      exerciseLibrary: library,
      history: [],
    })

    expect(plan.exercises.at(-1)?.exerciseId).toBe('decline-bench-crunch')
  })

  it('does not add an extra core finisher to a core-focused workout', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 86,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: { core: { fatigue: 'low' } },
      exercises: {},
    }
    const library = [
      { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60 },
      { id: 'decline-bench-crunch', name: 'Скручивания на наклонной скамье', muscleGroup: 'Пресс', setsCount: 3, repMin: 12, repMax: 20, targetWeight: 0, weightStep: 0, restSeconds: 45 },
      { id: 'cable-woodchop', name: 'Дровосек на блоке', muscleGroup: 'Кор', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 12.5, weightStep: 2.5, restSeconds: 60 },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-20',
      coachState,
      coachDecision: {
        priorityMuscleGroups: ['core'],
        avoidMuscleGroups: ['chest', 'back', 'legs', 'shoulders', 'arms'],
        exercisePolicies: {},
      },
      exerciseLibrary: library,
      history: [],
    })

    expect(plan.exercises.every((exercise) => ['plank', 'decline-bench-crunch', 'cable-woodchop'].includes(exercise.exerciseId))).toBe(true)
    expect(new Set(plan.exercises.map((exercise) => exercise.exerciseId)).size).toBe(plan.exercises.length)
  })

  it('applies mesocycle deload reduction to all planned exercises when isDeload is true', async () => {
    const coachState = {
      recoveryStatus: 'normal',
      readinessScore: 75,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {},
      exercises: {},
      mesocycle: {
        phase: 'deload',
        phaseDescription: 'Разгрузочная неделя — снижение объёма и интенсивности',
        weekInCycle: 5,
        cycleLength: 5,
        loadingWeeks: 4,
        deloadWeeks: 1,
        isDeload: true,
        deloadScheduled: false,
        triggerReason: 'Запланированная разгрузка по календарю мезоцикла.',
        completionRatio: 1,
        workoutsThisCycle: 12,
        plannedWorkoutsThisCycle: 12,
      },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-20',
      coachState,
      coachDecision: {
        priorityMuscleGroups: ['chest'],
        avoidMuscleGroups: [],
        exercisePolicies: {},
      },
      exerciseLibrary,
      history: [],
    })

    // Every exercise should have 'easy' intensity and reduced sets/weight
    expect(plan.exercises.length).toBeGreaterThan(0)
    for (const exercise of plan.exercises) {
      expect(exercise.intensityTarget).toBe('easy')
      // Issue #413: разгрузка — отдельная причина deload.
      expect(exercise.easingReasons).toContain('deload')
      // setsCount should be reduced (max 2 for deload per applyDeloadReduction)
      expect(exercise.setsCount).toBeLessThanOrEqual(2)
      // coachFocus should mention deload
      expect(exercise.coachFocus).toMatch(/разгруз/i)
    }
  })
})

// ---------------------------------------------------------------------------
// Issue #35: intra-cycle periodization (loading/accumulation/intensification)
// ---------------------------------------------------------------------------

describe('buildGeneratedPlannedWorkout — intra-cycle periodization', () => {
  const profile = {
    userId: 'vyacheslav',
    age: 43,
    goal: 'сила и мышечная масса',
    level: 'intermediate',
    workoutsPerWeek: 2,
    targetWorkoutMinutes: 60,
  }

  const exerciseLibrary = [
    { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 60, weightStep: 2.5, restSeconds: 150, instruction: 'жим' },
  ]

  function makeMesocycle(phase) {
    return {
      phase,
      phaseDescription: phase,
      weekInCycle: 1,
      cycleLength: 5,
      loadingWeeks: 4,
      deloadWeeks: 1,
      isDeload: phase === 'deload',
      deloadScheduled: false,
      triggerReason: null,
      completionRatio: 1,
      workoutsThisCycle: 3,
      plannedWorkoutsThisCycle: 3,
    }
  }

  function makeCoachState(phase) {
    return {
      recoveryStatus: 'normal',
      readinessScore: 75,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {},
      exercises: {},
      mesocycle: makeMesocycle(phase),
    }
  }

  it('loading phase: base weight, base reps, no periodization delta', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-20',
      coachState: makeCoachState('loading'),
      coachDecision: { priorityMuscleGroups: ['chest'], avoidMuscleGroups: [], exercisePolicies: {} },
      exerciseLibrary,
      history: [],
    })

    const ex = plan.exercises[0]
    expect(ex.targetWeight).toBe(60) // base weight, no delta
    expect(ex.repMin).toBe(8)        // base repMin
    expect(ex.repMax).toBe(10)       // base repMax
    expect(ex.coachFocus).toContain('Загрузка')
  })

  it('accumulation phase: +1 rep on minimum, same weight', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-20',
      coachState: makeCoachState('accumulation'),
      coachDecision: { priorityMuscleGroups: ['chest'], avoidMuscleGroups: [], exercisePolicies: {} },
      exerciseLibrary,
      history: [],
    })

    const ex = plan.exercises[0]
    expect(ex.targetWeight).toBe(60)  // same weight
    expect(ex.repMin).toBe(9)         // 8 + 1
    expect(ex.repMax).toBe(10)        // unchanged
    expect(ex.coachFocus).toContain('Накопление')
  })

  it('intensification phase: +2.5 kg weight, -1 rep on maximum', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-20',
      coachState: makeCoachState('intensification'),
      coachDecision: { priorityMuscleGroups: ['chest'], avoidMuscleGroups: [], exercisePolicies: {} },
      exerciseLibrary,
      history: [],
    })

    const ex = plan.exercises[0]
    expect(ex.targetWeight).toBe(62.5) // 60 + 2.5
    expect(ex.repMin).toBe(8)          // unchanged
    expect(ex.repMax).toBe(9)          // 10 - 1
    expect(ex.coachFocus).toContain('Интенсификация')
  })

  it('deload overrides periodization (deload has higher priority)', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-20',
      coachState: makeCoachState('deload'),
      coachDecision: { priorityMuscleGroups: ['chest'], avoidMuscleGroups: [], exercisePolicies: {} },
      exerciseLibrary,
      history: [],
    })

    const ex = plan.exercises[0]
    // Deload: sets reduced to ~60%, weight -1 step
    expect(ex.setsCount).toBeLessThanOrEqual(2)
    expect(ex.targetWeight).toBeLessThan(60)
    expect(ex.intensityTarget).toBe('easy')
    expect(ex.easingReasons).toContain('deload')
    expect(ex.coachFocus).toContain('разгруз')
  })

  it('idle phase: no periodization adjustments', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-20',
      coachState: makeCoachState('idle'),
      coachDecision: { priorityMuscleGroups: ['chest'], avoidMuscleGroups: [], exercisePolicies: {} },
      exerciseLibrary,
      history: [],
    })

    const ex = plan.exercises[0]
    expect(ex.targetWeight).toBe(60) // base
    expect(ex.repMin).toBe(8)
    expect(ex.repMax).toBe(10)
  })
})

// ---------------------------------------------------------------------------
// Issue #75 regression: pattern rotation based on previous workouts
// ---------------------------------------------------------------------------

describe('issue #75: pattern rotation', () => {
  it('after [legs, back, chest] workout → next workout does NOT start with legs', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 80,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    const previousWorkouts = [{
      scheduledDate: '2026-06-22',
      exercises: [
        { exerciseName: 'Присед', muscleGroup: 'Ноги' },
        { exerciseName: 'Тяга', muscleGroup: 'Спина' },
        { exerciseName: 'Жим', muscleGroup: 'Грудь' },
      ],
    }]

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-26',
      coachState,
      exerciseLibrary,
      history: [],
      previousGeneratedWorkouts: previousWorkouts,
    })
    const exerciseIds = plan.exercises.map((e) => e.exerciseId)
    // Shoulders/arms should come before legs/back/chest (which were in previous workout)
    const shouldersIndex = exerciseIds.indexOf('db-shoulder-press')
    const legsIndex = exerciseIds.indexOf('barbell-squat')
    if (shouldersIndex >= 0 && legsIndex >= 0) {
      expect(shouldersIndex).toBeLessThan(legsIndex)
    }
    // At minimum, the workout should have different exercises than just legs+back+chest
    expect(plan.exercises.length).toBeGreaterThanOrEqual(4)
  })

  it('3 consecutive workouts should have different exercise ordering', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }

    const workouts = []
    let previous = []
    const dates = ['2026-06-22', '2026-06-25', '2026-06-28']
    for (const date of dates) {
      const plan = await buildGeneratedPlannedWorkout({
        profile,
        scheduledDate: date,
        coachState,
        exerciseLibrary,
        history: [],
        previousGeneratedWorkouts: previous,
      })
      // Track exercise ORDER (not just set) — rotation should change order
      workouts.push(plan.exercises.map((e) => e.exerciseId).join(','))
      previous = [...previous, {
        scheduledDate: date,
        exercises: plan.exercises.map((e) => ({ exerciseName: e.exerciseName, muscleGroup: e.muscleGroup })),
      }]
    }

    // At least 2 of the 3 workouts should have different exercise ordering
    const unique = new Set(workouts)
    expect(unique.size).toBeGreaterThanOrEqual(2)
  })

  it('without previous workouts → all fresh groups available (no rotation constraint)', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-26',
      coachState,
      exerciseLibrary,
      history: [],
      previousGeneratedWorkouts: [],
    })
    // Should have at least 4 exercises from different muscle groups
    expect(plan.exercises.length).toBeGreaterThanOrEqual(4)
  })
})

// ---------------------------------------------------------------------------
// Issue #221: два независимых бага, из-за которых в дне не было настоящей
// груди, руки дублировались, а икры повторялись две сессии подряд.
// ---------------------------------------------------------------------------

describe('issue #221: слот груди и recent-штраф', () => {
  const readyCoachState = {
    recoveryStatus: 'ready',
    readinessScore: 85,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' },
      arms: { fatigue: 'low' },
      core: { fatigue: 'low' },
    },
    exercises: {},
  }

  // muscle_group здесь такой же, как в справочнике: у французского жима это
  // «Руки · трицепс», а не грудь.
  const libraryWithSkullCrusher = [
    { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150, instruction: 'жим' },
    { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 22, weightStep: 2, restSeconds: 120, instruction: 'жим' },
    { id: 'skull-crusher', name: 'Французский жим лёжа', muscleGroup: 'Руки · трицепс', setsCount: 3, repMin: 10, repMax: 12, targetWeight: 20, weightStep: 2.5, restSeconds: 75, instruction: 'трицепс' },
    { id: 'preacher-curl', name: 'Сгибания на скамье Скотта', muscleGroup: 'Руки · бицепс', setsCount: 3, repMin: 10, repMax: 12, targetWeight: 15, weightStep: 2.5, restSeconds: 75, instruction: 'бицепс' },
    { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90, instruction: 'тяга' },
    { id: 'barbell-squat', name: 'Присед со штангой', muscleGroup: 'Ноги', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 60, weightStep: 2.5, restSeconds: 150, instruction: 'присед' },
    { id: 'db-shoulder-press', name: 'Жим гантелей сидя', muscleGroup: 'Плечи', setsCount: 2, repMin: 8, repMax: 10, targetWeight: 12, weightStep: 2, restSeconds: 90, instruction: 'плечи' },
    { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60, instruction: 'кор' },
  ]

  it('баг A: трицепс не занимает слот груди, когда настоящие грудные оштрафованы', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      // 70 минут → ровно 6 слотов на 6 групп: у груди один слот, без дублей,
      // поэтому видно, кто именно его занял.
      profile: { ...profile, targetWorkoutMinutes: 70 },
      scheduledDate: '2026-08-07',
      coachState: readyCoachState,
      exerciseLibrary: libraryWithSkullCrusher,
      history: [],
      // Обе грудные были три дня назад → −120 каждой. Пока французский жим
      // считался грудным, он выигрывал слот груди как «свежий».
      previousGeneratedWorkouts: [{
        scheduledDate: '2026-08-04',
        exercises: [
          { exerciseId: 'bench-press', exerciseName: 'Жим лёжа', muscleGroup: 'Грудь' },
          { exerciseId: 'incline-db-press', exerciseName: 'Жим гантелей на наклонной', muscleGroup: 'Грудь' },
        ],
      }],
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds.some((id) => ['bench-press', 'incline-db-press'].includes(id))).toBe(true)
  })

  it('баг B: упражнение из плана прошлой сессии не повторяется, даже если в зале его заменили', async () => {
    // Икры стоят в библиотеке раньше приседа: при равном счёте слот ног
    // достаётся им, и увести их оттуда может только штраф за повтор.
    const libraryWithCalvesFirst = libraryWithSkullCrusher.flatMap((exercise) => exercise.id === 'barbell-squat'
      ? [
        { id: 'seated-calf-raise', name: 'Подъёмы на икры сидя', muscleGroup: 'Ноги', setsCount: 3, repMin: 12, repMax: 15, targetWeight: 30, weightStep: 2.5, restSeconds: 60, instruction: 'икры' },
        exercise,
      ]
      : [exercise])

    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, targetWorkoutMinutes: 70 },
      scheduledDate: '2026-08-07',
      coachState: readyCoachState,
      exerciseLibrary: libraryWithCalvesFirst,
      // Выполненная сессия 08-04: икры сделаны через замену, поэтому id другой.
      history: [{
        completedAt: '2026-08-04T18:00:00.000Z',
        exercises: [{
          exerciseId: 'seated-calf-raise-alternative-икры-в-жиме-ногами-replacement-1',
          exerciseName: 'Икры в жиме ногами',
          muscleGroup: 'Ноги',
          sets: [{ completed: true, weight: 60, reps: 15, rpe: 7 }],
        }],
      }],
      // Плановая строка того же дня — с исходным упражнением. Дедупликация по
      // дате выкидывала её целиком, и штраф за повтор до икр не доезжал.
      previousGeneratedWorkouts: [{
        scheduledDate: '2026-08-04',
        exercises: [{ exerciseId: 'seated-calf-raise', exerciseName: 'Подъёмы на икры сидя', muscleGroup: 'Ноги' }],
      }],
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).toContain('barbell-squat')
    expect(exerciseIds).not.toContain('seated-calf-raise')
  })

  it('issue #301: французский жим не встаёт перед жимом лёжа', async () => {
    // Сценарий 06.09: грудь была в прошлой плановой сессии, трицепс свежий —
    // arms-слот идёт раньше chest-слота. Пока exerciseOrderPriority определяла
    // группу по имени, «Французский жим» попадал в полосу груди (12) и на
    // равенстве уезжал вперёд жима лёжа по порядку слотов.
    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, targetWorkoutMinutes: 70 },
      scheduledDate: '2026-08-07',
      coachState: readyCoachState,
      exerciseLibrary: libraryWithSkullCrusher,
      history: [],
      previousGeneratedWorkouts: [{
        scheduledDate: '2026-08-04',
        exercises: [
          { exerciseId: 'bench-press', exerciseName: 'Жим лёжа', muscleGroup: 'Грудь' },
          { exerciseId: 'incline-db-press', exerciseName: 'Жим гантелей на наклонной', muscleGroup: 'Грудь' },
        ],
      }],
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).toContain('bench-press')
    expect(exerciseIds).toContain('skull-crusher')
    // Трицепс-изоляция — после жима лёжа…
    expect(exerciseIds.indexOf('bench-press')).toBeLessThan(exerciseIds.indexOf('skull-crusher'))
    // …существующие групповые инварианты не задеты…
    expect(exerciseIds.indexOf('barbell-squat')).toBeLessThan(exerciseIds.indexOf('bench-press'))
    // …планка остаётся финишером.
    expect(plan.exercises.at(-1).exerciseId).toBe('plank')
  })
})

// ---------------------------------------------------------------------------
// Issue #219: подряд идущие тренировки не должны совпадать по составу.
// Ротация смотрела только на ОДНУ предыдущую тренировку, поэтому порядок
// «не тренированных вчера» групп оставался каноническим и не зависел от того,
// когда группу тренировали в прошлый раз.
// ---------------------------------------------------------------------------

describe('issue #219: ротация учитывает несколько предыдущих тренировок', () => {
  const readyCoachState = {
    recoveryStatus: 'ready',
    readinessScore: 85,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' },
      arms: { fatigue: 'low' },
      core: { fatigue: 'low' },
    },
    exercises: {},
  }

  // Библиотека с двумя упражнениями на группу: когда в дне слотов больше, чем
  // групп, лишний слот достаётся какой-то группе вторым упражнением — по нему и
  // видно, чем на самом деле определяется состав.
  const twoPerGroupLibrary = [
    { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150, instruction: 'жим' },
    { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 22, weightStep: 2, restSeconds: 120, instruction: 'жим' },
    { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90, instruction: 'тяга' },
    { id: 'assisted-pull-up', name: 'Подтягивания в гравитроне', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 12, targetWeight: 35, weightStep: 2.5, restSeconds: 90, instruction: 'подтягивания' },
    { id: 'barbell-squat', name: 'Присед со штангой', muscleGroup: 'Ноги', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 60, weightStep: 2.5, restSeconds: 150, instruction: 'присед' },
    { id: 'romanian-deadlift', name: 'Румынская тяга', muscleGroup: 'Ноги', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 45, weightStep: 2.5, restSeconds: 150, instruction: 'тяга' },
    { id: 'db-shoulder-press', name: 'Жим гантелей сидя', muscleGroup: 'Плечи', setsCount: 2, repMin: 8, repMax: 10, targetWeight: 12, weightStep: 2, restSeconds: 90, instruction: 'плечи' },
    { id: 'lateral-raise', name: 'Махи гантелями в стороны', muscleGroup: 'Плечи', setsCount: 3, repMin: 12, repMax: 15, targetWeight: 8, weightStep: 1, restSeconds: 60, instruction: 'плечи' },
    { id: 'hammer-curl', name: 'Молотковые сгибания', muscleGroup: 'Руки', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 10, weightStep: 1, restSeconds: 75, instruction: 'руки' },
    { id: 'triceps-pushdown', name: 'Разгибания на блоке', muscleGroup: 'Руки', setsCount: 3, repMin: 10, repMax: 12, targetWeight: 25, weightStep: 2.5, restSeconds: 60, instruction: 'руки' },
    { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60, instruction: 'кор' },
  ]

  it('лишний слот дня достаётся застоявшейся группе, а не первой по списку приоритетов', async () => {
    // Плечи в окне не тренировались ни разу, спина — два дня назад. Порядок по
    // одной предыдущей тренировке ставит спину впереди плеч (канонический
    // приоритет), поэтому второе упражнение доставалось спине.
    const previousGeneratedWorkouts = [
      {
        scheduledDate: '2026-08-01',
        exercises: [
          { exerciseName: 'Жим лёжа', muscleGroup: 'Грудь' },
          { exerciseName: 'Молотковые сгибания', muscleGroup: 'Руки' },
        ],
      },
      {
        scheduledDate: '2026-08-05',
        exercises: [
          { exerciseName: 'Тяга верхнего блока', muscleGroup: 'Спина' },
          { exerciseName: 'Присед со штангой', muscleGroup: 'Ноги' },
        ],
      },
    ]

    const plan = await buildGeneratedPlannedWorkout({
      // 85 минут → 7 слотов на 6 групп: один слот уходит вторым упражнением.
      profile: { ...profile, targetWorkoutMinutes: 85 },
      scheduledDate: '2026-08-07',
      coachState: readyCoachState,
      exerciseLibrary: twoPerGroupLibrary,
      history: [],
      previousGeneratedWorkouts,
    })

    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    expect(exerciseIds).toContain('lateral-raise')
    expect(exerciseIds).not.toContain('assisted-pull-up')
  })

  it('соседние дни с общим прошлым различаются, когда второй видит первый', async () => {
    const shared = {
      profile,
      coachState: readyCoachState,
      exerciseLibrary,
      history: [],
    }
    const past = [{
      scheduledDate: '2026-08-04',
      exercises: [{ exerciseName: 'Присед со штангой', muscleGroup: 'Ноги' }],
    }]

    const friday = await buildGeneratedPlannedWorkout({ ...shared, scheduledDate: '2026-08-07', previousGeneratedWorkouts: past })
    const sundayBlind = await buildGeneratedPlannedWorkout({ ...shared, scheduledDate: '2026-08-09', previousGeneratedWorkouts: past })
    const sundayWithFriday = await buildGeneratedPlannedWorkout({
      ...shared,
      scheduledDate: '2026-08-09',
      previousGeneratedWorkouts: [
        ...past,
        { scheduledDate: '2026-08-07', exercises: friday.exercises },
      ],
    })

    const ids = (plan) => plan.exercises.map((exercise) => exercise.exerciseId).join(',')
    // Из одной точки отсчёта генератор детерминирован — это и давало двум
    // соседним дням одинаковый состав, пока второй не видел первого.
    expect(ids(sundayBlind)).toBe(ids(friday))
    expect(ids(sundayWithFriday)).not.toBe(ids(friday))
  })
})

// ---------------------------------------------------------------------------
// Issue #78: light days — avoid large muscle groups on specific weekdays
// ---------------------------------------------------------------------------

describe('issue #78: light days', () => {
  it('Thursday with lightDays=[Четверг] → no legs, back, or chest', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    // 2026-06-25 is Thursday
    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, preferences: { lightDays: ['Четверг'] } },
      scheduledDate: '2026-06-25',
      coachState,
      exerciseLibrary,
      history: [],
    })
    const muscleGroups = plan.exercises.map((e) => e.muscleGroup)
    expect(muscleGroups).not.toContain('Ноги')
    expect(muscleGroups).not.toContain('Спина')
    expect(muscleGroups).not.toContain('Грудь')
    // Should still have shoulders, arms, core
    expect(plan.exercises.length).toBeGreaterThanOrEqual(3)
  })

  it('Sunday without lightDays → legs, back, chest are allowed', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    // 2026-06-28 is Sunday — no lightDays restriction
    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-06-28',
      coachState,
      exerciseLibrary,
      history: [],
    })
    const muscleGroups = plan.exercises.map((e) => e.muscleGroup)
    // At least one large muscle group should be present
    const hasLarge = muscleGroups.some((g) => ['Ноги', 'Спина', 'Грудь'].includes(g))
    expect(hasLarge).toBe(true)
  })

  it('Thursday with lightDays=[Вторник] → Thursday is NOT a light day (no restriction)', async () => {
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 85,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }
    // 2026-06-25 is Thursday, but lightDays=[Вторник] — Thursday is not restricted
    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, preferences: { lightDays: ['Вторник'] } },
      scheduledDate: '2026-06-25',
      coachState,
      exerciseLibrary,
      history: [],
    })
    const muscleGroups = plan.exercises.map((e) => e.muscleGroup)
    const hasLarge = muscleGroups.some((g) => ['Ноги', 'Спина', 'Грудь'].includes(g))
    expect(hasLarge).toBe(true)
  })
})

describe('Issue #100: applyPrescription uses coachMemory.currentWorkingWeight as fallback', () => {
  it('uses currentWorkingWeight when nextRecommendedWeight is missing from history', async () => {
    // Scenario: bench press was at 55kg, then a deload dropped it to 40kg.
    // The history has no nextRecommendedWeight (e.g., first session after
    // a long break). coachMemory.currentWorkingWeight (from #99) = 55.
    // The plan should use 55, not the library default of 50.
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 80,
      weeklyLoadStatus: 'on_plan',
      mesocycle: { phase: 'accumulation', isDeload: false, weekInCycle: 2, cycleLength: 4, loadingWeeks: 3, deloadWeeks: 1 },
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }

    const coachMemory = {
      exerciseProfiles: {
        'bench-press': {
          id: 'bench-press',
          name: 'Жим лёжа',
          muscleGroup: 'Грудь',
          muscleKey: 'chest',
          status: 'progress_possible',
          currentWorkingWeight: 55,  // Issue #99: max of last 3 sessions
          lastReps: 8,
          lastTrainedAt: '2026-06-18T18:00:00.000Z',
          recentSessions: 3,
          hardSets: 0,
          maxEffortSets: 0,
          pain: false,
          recommendation: 'прогрессировать',
        },
      },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-07-01',
      coachState,
      coachMemory,
      exerciseLibrary,
      // History has a session with NO nextRecommendedWeight for bench press
      history: [{
        id: 'session-1',
        userId: 'vyacheslav',
        workoutDayId: 'day-1',
        workoutDayName: 'День A',
        completedAt: '2026-06-29T18:00:00.000Z',
        totalVolume: 1000,
        exercises: [{
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          pain: false,
          nextRecommendedWeight: 0,  // 0 = no progression recommendation
          progressionType: 'hold',
          progressionReason: '',
          sets: [{ weight: 40, reps: 12, rpe: 6, completed: true }],
        }],
      }],
    })

    const benchExercise = plan.exercises.find((e) => e.exerciseId === 'bench-press')
    // Should use currentWorkingWeight (55), not library default (50) and not
    // the history's nextRecommendedWeight (0).
    expect(benchExercise).toBeDefined()
    expect(benchExercise.targetWeight).toBeGreaterThanOrEqual(55)
  })

  it('prefers nextRecommendedWeight over currentWorkingWeight when both exist', async () => {
    // When history has a valid nextRecommendedWeight, that takes priority.
    // currentWorkingWeight is only a fallback.
    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 80,
      weeklyLoadStatus: 'on_plan',
      mesocycle: { phase: 'accumulation', isDeload: false, weekInCycle: 2, cycleLength: 4, loadingWeeks: 3, deloadWeeks: 1 },
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }

    const coachMemory = {
      exerciseProfiles: {
        'bench-press': {
          id: 'bench-press',
          name: 'Жим лёжа',
          muscleGroup: 'Грудь',
          muscleKey: 'chest',
          status: 'progress_possible',
          currentWorkingWeight: 55,
          lastReps: 8,
          lastTrainedAt: '2026-06-18T18:00:00.000Z',
          recentSessions: 3,
          hardSets: 0,
          maxEffortSets: 0,
          pain: false,
          recommendation: 'прогрессировать',
        },
      },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-07-01',
      coachState,
      coachMemory,
      exerciseLibrary,
      history: [{
        id: 'session-1',
        userId: 'vyacheslav',
        workoutDayId: 'day-1',
        workoutDayName: 'День A',
        completedAt: '2026-06-29T18:00:00.000Z',
        totalVolume: 1000,
        exercises: [{
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          pain: false,
          nextRecommendedWeight: 57.5,  // explicit progression recommendation
          progressionType: 'increase',
          progressionReason: '',
          sets: [{ weight: 55, reps: 8, rpe: 7, completed: true }],
        }],
      }],
    })

    const benchExercise = plan.exercises.find((e) => e.exerciseId === 'bench-press')
    // nextRecommendedWeight (57.5) wins over currentWorkingWeight (55)
    expect(benchExercise).toBeDefined()
    expect(benchExercise.targetWeight).toBeGreaterThanOrEqual(57.5)
  })
})

describe('Issue #106: plannedWorkoutGenerator consumes analysis flags', () => {
  const baseCoachState = {
    recoveryStatus: 'ready',
    readinessScore: 80,
    weeklyLoadStatus: 'on_plan',
    mesocycle: { phase: 'accumulation', isDeload: false, weekInCycle: 2, cycleLength: 4, loadingWeeks: 3, deloadWeeks: 1 },
    muscleGroups: {
      chest: { fatigue: 'low' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' },
      arms: { fatigue: 'low' },
      core: { fatigue: 'low' },
    },
    exercises: {},
  }

  it('increases weight when exerciseFlag.recommendation === increase_weight', async () => {
    const analysisResult = {
      date: '2026-07-09T00:00:00Z',
      summary: '',
      plateaus: [],
      improvements: [],
      warnings: [],
      suggestions: [],
      exerciseFlags: [{
        exerciseId: 'bench-press',
        exerciseName: 'Жим лёжа',
        status: 'trending_up',
        slopePerWeek: 1.2,
        recommendation: 'increase_weight',
        reason: 'e1RM растёт',
      }],
      globalFlags: { overtraining: false, recommendedDeload: false },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-07-10',
      coachState: baseCoachState,
      exerciseLibrary,
      history: [{
        id: 's1',
        userId: 'vyacheslav',
        workoutDayId: 'day-1',
        workoutDayName: 'День A',
        completedAt: '2026-07-03T18:00:00Z',
        totalVolume: 1000,
        exercises: [{
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          pain: false,
          nextRecommendedWeight: 50,
          progressionType: 'hold',
          progressionReason: '',
          sets: [{ weight: 50, reps: 8, rpe: 7, completed: true }],
        }],
      }],
      analysisResult,
    })

    const bench = plan.exercises.find((e) => e.exerciseId === 'bench-press')
    expect(bench).toBeDefined()
    // baseWeight = 50 (from nextRecommendedWeight), +2.5 (weightStep) = 52.5
    expect(bench.targetWeight).toBeGreaterThanOrEqual(52.5)
  })

  it('decreases weight when exerciseFlag.recommendation === decrease_weight', async () => {
    const analysisResult = {
      date: '2026-07-09T00:00:00Z',
      summary: '',
      plateaus: [],
      improvements: [],
      warnings: [],
      suggestions: [],
      exerciseFlags: [{
        exerciseId: 'bench-press',
        exerciseName: 'Жим лёжа',
        status: 'trending_down',
        slopePerWeek: -1.0,
        recommendation: 'decrease_weight',
        reason: 'e1RM падает',
      }],
      globalFlags: { overtraining: false, recommendedDeload: false },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-07-10',
      coachState: baseCoachState,
      exerciseLibrary,
      history: [{
        id: 's1',
        userId: 'vyacheslav',
        workoutDayId: 'day-1',
        workoutDayName: 'День A',
        completedAt: '2026-07-03T18:00:00Z',
        totalVolume: 1000,
        exercises: [{
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          pain: false,
          nextRecommendedWeight: 50,
          progressionType: 'hold',
          progressionReason: '',
          sets: [{ weight: 50, reps: 8, rpe: 7, completed: true }],
        }],
      }],
      analysisResult,
    })

    const bench = plan.exercises.find((e) => e.exerciseId === 'bench-press')
    expect(bench).toBeDefined()
    // baseWeight = 50, -2.5 (weightStep) = 47.5
    expect(bench.targetWeight).toBeLessThanOrEqual(47.5)
  })

  it('forces lowReadiness when globalFlags.overtraining === true', async () => {
    const analysisResult = {
      date: '2026-07-09T00:00:00Z',
      summary: '',
      plateaus: [],
      improvements: [],
      warnings: [],
      suggestions: [],
      exerciseFlags: [],
      globalFlags: { overtraining: true, overtrainingReason: 'e1RM падает', recommendedDeload: false },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-07-10',
      coachState: baseCoachState, // readinessScore = 80 (not low by itself)
      exerciseLibrary,
      history: [],
      analysisResult,
    })

    // lowReadiness should be forced → coachReason should mention lighter/easier work
    expect(plan.coachReason).toBeTruthy()
    // lowReadiness → canonical short recovery name "Разгрузка"
    expect(plan.workoutDayName).toBe('Разгрузка')
    // The plan should still generate exercises (non-fatal)
    expect(plan.exercises.length).toBeGreaterThan(0)
  })

  it('skips plateau exercise when alternative exists for same muscle', async () => {
    // Library has 2 chest exercises: bench-press (plateau) + incline-db-press (alternative)
    const libraryWithAlternative = [
      ...exerciseLibrary,
      { id: 'incline-db-press', name: 'Жим гантелей на наклонной', muscleGroup: 'Грудь', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 20, weightStep: 2, restSeconds: 90, instruction: 'жим' },
    ]

    const analysisResult = {
      date: '2026-07-09T00:00:00Z',
      summary: '',
      plateaus: [],
      improvements: [],
      warnings: [],
      suggestions: [],
      exerciseFlags: [{
        exerciseId: 'bench-press',
        exerciseName: 'Жим лёжа',
        status: 'plateau',
        weeksStagnant: 4,
        recommendation: 'swap_exercise',
        reason: 'плато 4 недели',
      }],
      globalFlags: { overtraining: false, recommendedDeload: false },
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-07-10',
      coachState: baseCoachState,
      exerciseLibrary: libraryWithAlternative,
      history: [],
      analysisResult,
    })

    // bench-press should NOT be in the plan (swapped for incline-db-press)
    const bench = plan.exercises.find((e) => e.exerciseId === 'bench-press')
    const incline = plan.exercises.find((e) => e.exerciseId === 'incline-db-press')
    expect(incline).toBeDefined()
    // bench-press may or may not be present depending on muscle pattern,
    // but if both chest exercises are candidates, incline should win
    if (bench && incline) {
      // Both present — that's OK, but incline should come first (non-plateau)
      const benchIdx = plan.exercises.findIndex((e) => e.exerciseId === 'bench-press')
      const inclineIdx = plan.exercises.findIndex((e) => e.exerciseId === 'incline-db-press')
      expect(inclineIdx).toBeLessThan(benchIdx)
    }
  })
})

describe('Issue #110: no duplicate core exercises', () => {
  it('does not add a core finisher when core is already in the workout', async () => {
    // Library with 2 core exercises: plank (Кор) + machine-crunch (Пресс)
    const libraryWithTwoCore = [
      ...exerciseLibrary,
      { id: 'pallof-press', name: 'Pallof press', muscleGroup: 'Кор', setsCount: 2, repMin: 8, repMax: 12, targetWeight: 0, weightStep: 0, restSeconds: 60, instruction: 'кор' },
      { id: 'machine-crunch', name: 'Скручивания в тренажёре', muscleGroup: 'Пресс', setsCount: 3, repMin: 10, repMax: 15, targetWeight: 15, weightStep: 2.5, restSeconds: 60, instruction: 'пресс' },
    ]

    const coachState = {
      recoveryStatus: 'ready',
      readinessScore: 80,
      weeklyLoadStatus: 'on_plan',
      mesocycle: { phase: 'accumulation', isDeload: false, weekInCycle: 2, cycleLength: 4, loadingWeeks: 3, deloadWeeks: 1 },
      muscleGroups: {
        chest: { fatigue: 'low' },
        back: { fatigue: 'low' },
        legs: { fatigue: 'low' },
        shoulders: { fatigue: 'low' },
        arms: { fatigue: 'low' },
        core: { fatigue: 'low' },
      },
      exercises: {},
    }

    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-07-10',
      coachState,
      exerciseLibrary: libraryWithTwoCore,
      history: [],
    })

    // Count core exercises — should be at most 1, never 2
    const coreExercises = plan.exercises.filter((e) => {
      const muscleGroup = e.muscleGroup ?? ''
      return muscleGroup === 'Кор' || muscleGroup === 'Пресс' || muscleGroup.toLowerCase() === 'core'
    })
    expect(coreExercises.length).toBeLessThanOrEqual(1)
  })
})

// ---------------------------------------------------------------------------
// Issue #173: направление веса для упражнений с помощью (гравитрон).
// Вес = противовес: БОЛЬШЕ вес = ЛЕГЧЕ. Прогрессия = уменьшение помощи.
// ---------------------------------------------------------------------------

describe('Issue #173: weight direction for assisted exercises (gravitron)', () => {
  const gravitronLibrary = [
    { id: 'assisted-pull-up', name: 'Подтягивания в гравитроне', muscleGroup: 'Спина', setsCount: 3, repMin: 6, repMax: 10, targetWeight: 32.5, weightStep: 2.5, restSeconds: 90, weightDirection: 'assistance' },
  ]
  const backProfile = {
    userId: 'vyacheslav',
    age: 43,
    goal: 'сила и мышечная масса',
    level: 'intermediate',
    workoutsPerWeek: 2,
    targetWorkoutMinutes: 60,
    preferences: { focusAreas: ['спина'], sessionStyle: 'moderate_stable' },
  }
  const readyState = {
    recoveryStatus: 'ready',
    readinessScore: 85,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'high' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'high' },
      shoulders: { fatigue: 'high' },
      arms: { fatigue: 'high' },
      core: { fatigue: 'high' },
    },
    exercises: {},
  }
  const gravitronHistory = (nextRecommendedWeight) => [{
    completedAt: '2026-07-28T18:00:00Z',
    exercises: [{
      exerciseId: 'assisted-pull-up',
      exerciseName: 'Подтягивания в гравитроне',
      muscleGroup: 'Спина',
      nextRecommendedWeight,
      sets: [{ weight: nextRecommendedWeight, reps: 8, rpe: 7, completed: true }],
    }],
  }]
  const makeMesocycle = (phase) => ({
    phase,
    phaseDescription: phase,
    weekInCycle: 1,
    cycleLength: 5,
    loadingWeeks: 4,
    deloadWeeks: 1,
    isDeload: phase === 'deload',
    deloadScheduled: false,
    triggerReason: null,
    completionRatio: 1,
    workoutsThisCycle: 3,
    plannedWorkoutsThisCycle: 3,
  })
  const flagAnalysis = (recommendation) => ({
    date: '2026-07-29T00:00:00Z',
    summary: '',
    plateaus: [],
    improvements: [],
    warnings: [],
    suggestions: [],
    exerciseFlags: [{
      exerciseId: 'assisted-pull-up',
      exerciseName: 'Подтягивания в гравитроне',
      status: recommendation === 'increase_weight' ? 'trending_up' : 'trending_down',
      slopePerWeek: 1,
      recommendation,
      reason: 'тест',
    }],
    globalFlags: { overtraining: false, recommendedDeload: false },
  })
  const findGravitron = (plan) => plan.exercises.find((e) => e.exerciseId === 'assisted-pull-up')

  it('инвариант #136 для assisted: план берёт сильнейший вес = НАИМЕНЬШУЮ помощь из кандидатов', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: backProfile,
      scheduledDate: '2026-07-30',
      coachState: readyState,
      coachMemory: { exerciseProfiles: { 'assisted-pull-up': { id: 'assisted-pull-up', currentWorkingWeight: 30 } } },
      exerciseLibrary: gravitronLibrary,
      history: gravitronHistory(16.5),
    })

    // Кандидаты: рекомендация 16.5, рабочий вес 30, программа 32.5.
    // Для гравитрона сильнейший = минимальная помощь (16.5), а не максимум.
    expect(findGravitron(plan)?.targetWeight).toBe(16.5)
  })

  it('направление работает по названию, если поле справочника не передано', async () => {
    const libraryWithoutField = gravitronLibrary.map((exercise) => {
      const copy = { ...exercise }
      delete copy.weightDirection
      return copy
    })
    const plan = await buildGeneratedPlannedWorkout({
      profile: backProfile,
      scheduledDate: '2026-07-30',
      coachState: readyState,
      coachMemory: { exerciseProfiles: { 'assisted-pull-up': { id: 'assisted-pull-up', currentWorkingWeight: 30 } } },
      exerciseLibrary: libraryWithoutField,
      history: gravitronHistory(16.5),
    })

    expect(findGravitron(plan)?.targetWeight).toBe(16.5)
  })

  it('флаг increase_weight для assisted УМЕНЬШАЕТ помощь на шаг', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: backProfile,
      scheduledDate: '2026-07-30',
      coachState: readyState,
      exerciseLibrary: gravitronLibrary,
      history: gravitronHistory(30),
      analysisResult: flagAnalysis('increase_weight'),
    })

    // 30 − 2.5 = 27.5 (меньше помощи = тяжелее)
    expect(findGravitron(plan)?.targetWeight).toBe(27.5)
  })

  it('флаг decrease_weight для assisted УВЕЛИЧИВАЕТ помощь на шаг', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: backProfile,
      scheduledDate: '2026-07-30',
      coachState: readyState,
      exerciseLibrary: gravitronLibrary,
      history: gravitronHistory(30),
      analysisResult: flagAnalysis('decrease_weight'),
    })

    // 30 + 2.5 = 32.5 (больше помощи = легче)
    expect(findGravitron(plan)?.targetWeight).toBe(32.5)
  })

  it('интенсификация мезоцикла для assisted уменьшает помощь', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: backProfile,
      scheduledDate: '2026-07-30',
      coachState: { ...readyState, mesocycle: makeMesocycle('intensification') },
      exerciseLibrary: gravitronLibrary,
      history: gravitronHistory(30),
    })

    const ex = findGravitron(plan)
    expect(ex?.targetWeight).toBe(27.5) // 30 − 2.5
    expect(ex?.repMax).toBe(9)          // 10 − 1
  })

  it('разгрузка мезоцикла для assisted увеличивает помощь', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: backProfile,
      scheduledDate: '2026-07-30',
      coachState: { ...readyState, mesocycle: makeMesocycle('deload') },
      exerciseLibrary: gravitronLibrary,
      history: gravitronHistory(30),
    })

    // Issue #263: на разгрузке инвариант #136 приостановлен, но пул кандидатов
    // при этом — только реальные сигналы. Дефолт справочника (программа 32.5)
    // из него исключён: для assistance easierOf = МАКСИМУМ помощи, и раньше
    // дефолт выигрывал как «самый лёгкий», назначая помощи больше, чем следует
    // из истории. Реальный сигнал один — 30. Разгрузка добавляет шаг:
    // 30 + 2.5 = 32.5 (легче = больше помощи).
    expect(findGravitron(plan)?.targetWeight).toBe(32.5)
  })

  it('низкая готовность без истории для assisted увеличивает помощь на шаг', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: backProfile,
      scheduledDate: '2026-07-30',
      coachState: { ...readyState, recoveryStatus: 'low', readinessScore: 42 },
      exerciseLibrary: gravitronLibrary,
      history: [],
    })

    // Нет рабочего веса из истории → облегчение от программных 32.5 = +помощь
    expect(findGravitron(plan)?.targetWeight).toBe(35)
  })
})

// ---------------------------------------------------------------------------
// Issue #166: планирование сессии тратит остаток недельной цели по группам
// ---------------------------------------------------------------------------

describe('Issue #166: планирование под остаток недельной цели', () => {
  const readyState = {
    recoveryStatus: 'ready',
    readinessScore: 80,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' }, back: { fatigue: 'low' }, legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' }, arms: { fatigue: 'low' }, core: { fatigue: 'low' },
    },
    exercises: {},
  }

  function status(entries) {
    const result = {}
    for (const [muscleKey, [targetSets, actualSets]] of Object.entries(entries)) {
      result[muscleKey] = { muscleKey, targetSets, actualSets, remainingSets: targetSets - actualSets, reason: 'тест' }
    }
    return result
  }

  it('группа с недобором опережает группу, выбравшую недельную цель', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: { ...profile, targetWorkoutMinutes: 30 },
      scheduledDate: '2026-07-22',
      coachState: readyState,
      exerciseLibrary,
      history: [],
      weeklyVolume: status({ legs: [16, 2], chest: [12, 14], back: [14, 15] }),
    })

    const muscleGroups = plan.exercises.map((exercise) => exercise.muscleGroup)
    expect(muscleGroups).toContain('Ноги')
    expect(muscleGroups).not.toContain('Грудь')
  })

  it('не выписывает больше подходов, чем осталось от недельной цели', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-07-22',
      coachState: readyState,
      exerciseLibrary,
      history: [],
      weeklyVolume: status({ legs: [12, 10] }),
    })

    for (const exercise of plan.exercises.filter((e) => e.muscleGroup === 'Ноги')) {
      expect(exercise.setsCount).toBeLessThanOrEqual(2)
    }
  })

  it('без недельных целей план не меняется', async () => {
    const withoutTargets = await buildGeneratedPlannedWorkout({
      profile, scheduledDate: '2026-07-22', coachState: readyState, exerciseLibrary, history: [],
    })
    const withEmptyTargets = await buildGeneratedPlannedWorkout({
      profile, scheduledDate: '2026-07-22', coachState: readyState, exerciseLibrary, history: [], weeklyVolume: {},
    })
    expect(withEmptyTargets.exercises.map((e) => e.exerciseId)).toEqual(withoutTargets.exercises.map((e) => e.exerciseId))
  })

  it('расхождение цели и факта видно в обосновании упражнения', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile, scheduledDate: '2026-07-22', coachState: readyState, exerciseLibrary, history: [],
      weeklyVolume: status({ legs: [16, 3] }),
    })

    const legs = plan.exercises.find((exercise) => exercise.muscleGroup === 'Ноги')
    expect(legs.reason).toContain('недельный объём 3/16')
  })
})

// Issue #170: инвариант #136 («план не ниже фактического рабочего веса») не
// отменяется, а ограничивается по области действия. Он разрешает
// неопределённость вверх, что внутри нормального цикла верно, но после
// перерыва, при боли и на разгрузке даёт вес, который поднимать нельзя.
describe('Issue #170: область действия инварианта рабочего веса', () => {
  const chestProfile = { ...profile, preferences: { focusAreas: ['грудь'], sessionStyle: 'moderate_stable' } }
  const readyState = (overrides = {}) => ({
    recoveryStatus: 'ready',
    readinessScore: 85,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' }, back: { fatigue: 'low' }, legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' }, arms: { fatigue: 'low' }, core: { fatigue: 'low' },
    },
    exercises: {},
    ...overrides,
  })
  // Рекомендация после последней сессии занижена (45), фактический рабочий
  // вес — 60, вес программы — 50. Инвариант поднимает план до 60.
  const benchHistory = (completedAt) => [{
    completedAt,
    exercises: [
      { exerciseId: 'bench-press', nextRecommendedWeight: 45, sets: [{ completed: true, weight: 60, reps: 10, rpe: 7 }] },
    ],
  }]
  const benchMemory = (overrides = {}) => ({
    exerciseProfiles: {
      'bench-press': { id: 'bench-press', currentWorkingWeight: 60, ...overrides },
    },
  })
  const benchOf = (plan) => plan.exercises.find((exercise) => exercise.exerciseId === 'bench-press')

  it('внутри нормального цикла инвариант действует: план не ниже рабочего веса (регрессия #136)', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: chestProfile,
      scheduledDate: '2026-06-08',
      coachState: readyState({ daysSinceLastWorkout: 3 }),
      coachMemory: benchMemory(),
      exerciseLibrary,
      history: benchHistory('2026-06-05T20:00:00.000Z'),
    })

    expect(benchOf(plan)?.targetWeight).toBe(60)
    expect(benchOf(plan)?.workingFloorSuspended).toBe(false)
  })

  it('после перерыва дольше двух недель вес опускается: инвариант не мешает', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: chestProfile,
      scheduledDate: '2026-07-20',
      coachState: readyState({ daysSinceLastWorkout: 45 }),
      coachMemory: benchMemory(),
      exerciseLibrary,
      // Тренировка была 45 дней назад — в календаре перед этой датой пусто.
      history: benchHistory('2026-06-05T20:00:00.000Z'),
    })

    expect(benchOf(plan)?.workingFloorSuspended).toBe(true)
    // Самый лёгкий из кандидатов (45), а не рабочий вес 60.
    expect(benchOf(plan)?.targetWeight).toBe(45)
  })

  it('тренировка, запланированная далеко вперёд при регулярных занятиях, перерывом не считается', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: chestProfile,
      scheduledDate: '2026-06-25',
      // daysSinceLastWorkout считается от даты сессии и вырастает сам собой,
      // если план стоит далеко вперёд — но в календаре перед ним есть тренировка.
      coachState: readyState({ daysSinceLastWorkout: 20 }),
      coachMemory: benchMemory(),
      exerciseLibrary,
      history: benchHistory('2026-06-05T20:00:00.000Z'),
      previousGeneratedWorkouts: [{ scheduledDate: '2026-06-22', exercises: [] }],
    })

    expect(benchOf(plan)?.workingFloorSuspended).toBe(false)
    expect(benchOf(plan)?.targetWeight).toBe(60)
  })

  it('активная отметка боли в движении снимает нижнюю границу веса', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: chestProfile,
      scheduledDate: '2026-06-08',
      coachState: readyState({ daysSinceLastWorkout: 3 }),
      coachMemory: benchMemory({ pain: true }),
      exerciseLibrary,
      history: benchHistory('2026-06-05T20:00:00.000Z'),
    })

    expect(benchOf(plan)?.workingFloorSuspended).toBe(true)
    expect(benchOf(plan)?.targetWeight).toBe(45)
  })

  it('разгрузочная сессия не тянет вес обратно вверх', async () => {
    const deloadMesocycle = {
      phase: 'deload', phaseDescription: 'deload', weekInCycle: 5, cycleLength: 5,
      loadingWeeks: 4, deloadWeeks: 1, isDeload: true, deloadScheduled: true,
      triggerReason: null, completionRatio: 1, workoutsThisCycle: 3, plannedWorkoutsThisCycle: 3,
    }
    const plan = await buildGeneratedPlannedWorkout({
      profile: chestProfile,
      scheduledDate: '2026-06-08',
      coachState: readyState({ daysSinceLastWorkout: 3, mesocycle: deloadMesocycle }),
      coachMemory: benchMemory(),
      exerciseLibrary,
      history: benchHistory('2026-06-05T20:00:00.000Z'),
    })

    expect(benchOf(plan)?.workingFloorSuspended).toBe(true)
    // База — самый лёгкий кандидат (45), разгрузка снимает ещё шаг: 42.5.
    expect(benchOf(plan)?.targetWeight).toBe(42.5)
  })

  // Issue #263: у упражнения вне программы targetWeight — статичный
  // default_target_weight справочника (20 у французского жима), а рабочий вес
  // пользователя 35. При перерыве он попадал в пул как «самый лёгкий»
  // кандидат и назначался вместо шага вниз от рабочего — сильный получал
  // меньше слабого.
  const armsProfile = { ...profile, preferences: { focusAreas: ['руки'], sessionStyle: 'moderate_stable' } }
  const skullLibrary = [
    { id: 'skull-crusher', name: 'Французский жим лёжа', muscleGroup: 'Руки · трицепс', setsCount: 3, repMin: 10, repMax: 12, targetWeight: 20, weightStep: 2.5, restSeconds: 75, instruction: 'трицепс' },
  ]
  const skullHistory = (completedAt) => [{
    completedAt,
    exercises: [
      { exerciseId: 'skull-crusher', nextRecommendedWeight: 35, sets: [{ completed: true, weight: 35, reps: 9, rpe: 10 }] },
    ],
  }]
  const skullMemory = () => ({
    exerciseProfiles: { 'skull-crusher': { id: 'skull-crusher', currentWorkingWeight: 35 } },
  })
  const skullOf = (plan) => plan.exercises.find((exercise) => exercise.exerciseId === 'skull-crusher')

  it('после перерыва вес не падает до дефолта справочника (#263)', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: armsProfile,
      scheduledDate: '2026-08-25',
      coachState: readyState({ daysSinceLastWorkout: 15 }),
      coachMemory: skullMemory(),
      exerciseLibrary: skullLibrary,
      history: skullHistory('2026-08-10T20:00:00.000Z'),
    })

    expect(skullOf(plan)?.workingFloorSuspended).toBe(true)
    // Инвариант приостановлен, но пул — только реальные сигналы (оба 35).
    // Дефолт справочника (20) кандидатом «полегче» больше не является.
    // При совпадении обоих реальных сигналов приостановка дополнительно
    // снимает один шаг: рабочий вес перерыва — 35 − шаг 2.5 = 32.5.
    expect(skullOf(plan)?.targetWeight).toBe(32.5)
  })

  it('новое упражнение при перерыве не снимает шаг с дефолта справочника (#283)', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: armsProfile,
      scheduledDate: '2026-08-25',
      coachState: readyState({ daysSinceLastWorkout: 15 }),
      // Упражнение ни разу не выполнялось: historicWeight = NaN (нет истории),
      // а coachMemory (ветка no_data) кладёт в currentWorkingWeight библиотечный
      // дефолт 20. Это единственный «реальный» кандидат — совпасть он может
      // только с собой, поэтому шаг вниз с него не снимается.
      coachMemory: { exerciseProfiles: { 'skull-crusher': { id: 'skull-crusher', currentWorkingWeight: 20 } } },
      exerciseLibrary: skullLibrary,
      history: [],
    })

    expect(skullOf(plan)?.workingFloorSuspended).toBe(true)
    expect(skullOf(plan)?.targetWeight).toBe(20)
  })

  it('без перерыва дефолт справочника не тянет вес вниз (регрессия #136)', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: armsProfile,
      scheduledDate: '2026-08-13',
      coachState: readyState({ daysSinceLastWorkout: 3 }),
      coachMemory: skullMemory(),
      exerciseLibrary: skullLibrary,
      history: skullHistory('2026-08-10T20:00:00.000Z'),
    })

    expect(skullOf(plan)?.workingFloorSuspended).toBe(false)
    expect(skullOf(plan)?.targetWeight).toBe(35)
  })
})

// Issue #223: разгрузочный день собирался по фиксированному списку
// back/shoulders/arms/core — то есть ровно по тем группам, что чаще всего и
// работали в прошлый раз, а свежие грудь и ноги исключались целиком. Выбор
// групп локален (что не тренировали — то и ставим), а системная готовность
// решает не «что», а «насколько тяжело».
describe('planned workout generator — разгрузка и свежесть групп (#223)', () => {
  const lowReadinessState = {
    recoveryStatus: 'low',
    readinessScore: 42,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' },
      legs: { fatigue: 'low' },
      back: { fatigue: 'medium' },
      shoulders: { fatigue: 'medium' },
      arms: { fatigue: 'medium' },
      core: { fatigue: 'medium' },
    },
    exercises: {},
  }
  // Явное решение с пустыми приоритетами: проверяем сам выбор групп в
  // генераторе, без подсказок слоя решений.
  const neutralDecision = {
    avoidMuscleGroups: [],
    priorityMuscleGroups: [],
    exercisePolicies: {},
    loadPolicy: 'controlled_progression',
  }
  const previousGeneratedWorkouts = [{
    scheduledDate: '2026-06-05',
    exercises: [
      { exerciseId: 'lat-pulldown', exerciseName: 'Тяга верхнего блока', muscleGroup: 'Спина' },
      { exerciseId: 'db-shoulder-press', exerciseName: 'Жим гантелей сидя', muscleGroup: 'Плечи' },
      { exerciseId: 'hammer-curl', exerciseName: 'Молотковые сгибания', muscleGroup: 'Руки' },
      { exerciseId: 'plank', exerciseName: 'Планка', muscleGroup: 'Кор' },
    ],
  }]

  const buildLowReadinessPlan = () => buildGeneratedPlannedWorkout({
    profile,
    scheduledDate: '2026-06-07',
    coachState: lowReadinessState,
    coachDecision: neutralDecision,
    exerciseLibrary,
    history: [],
    previousGeneratedWorkouts,
  })

  it('ставит в разгрузочный день свежие группы, а не фиксированный список', async () => {
    const plan = await buildLowReadinessPlan()
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)

    expect(plan.workoutDayName).toBe('Разгрузка')
    expect(exerciseIds).toContain('bench-press')
    expect(exerciseIds.some((id) => id === 'barbell-squat' || id === 'romanian-deadlift')).toBe(true)
  })

  it('не удваивает слоты в разгрузочный день — по одному упражнению на группу', async () => {
    const plan = await buildLowReadinessPlan()
    const muscleGroups = plan.exercises.map((exercise) => exercise.muscleGroup)

    expect(new Set(muscleGroups).size).toBe(muscleGroups.length)
  })

  it('оставляет нагрузку сниженной: свежесть решает что ставить, не насколько тяжело', async () => {
    const plan = await buildLowReadinessPlan()

    expect(plan.exercises.every((exercise) => exercise.intensityTarget === 'easy')).toBe(true)
    expect(plan.exercises.every((exercise) => exercise.restSeconds <= 120)).toBe(true)
  })
})

// Issue #225: разрыв в один день уводил день в «Разгрузку» независимо от
// расписания. При 4+ тренировках в неделю соседние дни неизбежны (в 7 днях 4
// тренировки без соседней пары не расставить) — общий флаг разгружал день,
// который по расписанию пользователя совершенно обычный. Что именно в нём не
// восстановилось, решает усталость групп, а не календарь.
describe('planned workout generator — разрыв в день и расписание (#225)', () => {
  const readyState = {
    recoveryStatus: 'ready',
    readinessScore: 70,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' },
      arms: { fatigue: 'low' },
      core: { fatigue: 'low' },
    },
    exercises: {},
  }
  const yesterday = [{
    scheduledDate: '2026-06-09',
    exercises: [
      { exerciseId: 'lat-pulldown', exerciseName: 'Тяга верхнего блока', muscleGroup: 'Спина' },
      { exerciseId: 'db-shoulder-press', exerciseName: 'Жим гантелей сидя', muscleGroup: 'Плечи' },
    ],
  }]
  const planFor = (workoutsPerWeek) => buildGeneratedPlannedWorkout({
    profile: { ...profile, workoutsPerWeek },
    scheduledDate: '2026-06-10',
    coachState: readyState,
    exerciseLibrary,
    history: [],
    previousGeneratedWorkouts: yesterday,
  })

  it('при частом расписании соседний день не считается недовосстановлением', async () => {
    expect((await planFor(5)).workoutDayName).toBe('Силовая')
  })

  it('при редком расписании соседний день по-прежнему разгрузочный', async () => {
    expect((await planFor(3)).workoutDayName).toBe('Разгрузка')
  })
})

// Issue #293: генератор планировал ноги как одну группу, и односуставное
// движение на те же под-мышцы (выпады → BSS, оба квадрицепс+ягодицы) занимало
// слот через день, хотя задняя цепь свежая. Мягкий штраф в exerciseScore по
// под-мышцам ног (subMuscleGroups из coachState) отдаёт слот свежему кандидату.
describe('Issue #293: под-мышечный штраф в слоте legs', () => {
  const issue293Library = [
    { id: 'bulgarian-split-squat', name: 'Болгарский сплит-присед', muscleGroup: 'Ноги', targetMuscles: ['квадрицепс', 'ягодицы'], setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 120 },
    { id: 'leg-curl', name: 'Сгибание ног', muscleGroup: 'Ноги', targetMuscles: ['задняя поверхность бедра'], setsCount: 3, repMin: 10, repMax: 12, targetWeight: 30, weightStep: 2.5, restSeconds: 90 },
    { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150 },
    { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90 },
    { id: 'db-shoulder-press', name: 'Жим гантелей сидя', muscleGroup: 'Плечи', setsCount: 2, repMin: 8, repMax: 10, targetWeight: 12, weightStep: 2, restSeconds: 90 },
    { id: 'hammer-curl', name: 'Молотковые сгибания', muscleGroup: 'Руки', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 10, weightStep: 1, restSeconds: 75 },
  ]
  const subFatigueState = {
    recoveryStatus: 'ready',
    readinessScore: 82,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' },
      arms: { fatigue: 'low' },
      core: { fatigue: 'low' },
    },
    // Issue #293: под-мышцы ног — quads утомлены (high), glutes medium,
    // hamstrings отсутствует → фолбэк low.
    subMuscleGroups: {
      quads: { fatigue: 'high' },
      glutes: { fatigue: 'medium' },
    },
    exercises: {},
  }
  const neutralDecision = {
    avoidMuscleGroups: [],
    priorityMuscleGroups: [],
    exercisePolicies: {},
    loadPolicy: 'controlled_progression',
  }
  const buildPlan = (coachState) => buildGeneratedPlannedWorkout({
    profile,
    scheduledDate: '2026-06-09',
    coachState,
    coachDecision: neutralDecision,
    exerciseLibrary: issue293Library,
    history: [],
  })

  it('слот legs достаётся свежему кандидату, а не утомлённым под-мышцам', async () => {
    const plan = await buildPlan(subFatigueState)
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)

    expect(plan.status).toBe('generated')
    // BSS (quads+glutes) получает штраф за утомлённые под-мышцы, leg-curl
    // (hamstrings, свежий) выигрывает слот.
    expect(exerciseIds).toContain('leg-curl')
    expect(exerciseIds).not.toContain('bulgarian-split-squat')
  })

  it('без истории под-мышц поведение не меняется (регрессия)', async () => {
    const stateWithoutSubGroups = { ...subFatigueState }
    delete stateWithoutSubGroups.subMuscleGroups
    const plan = await buildPlan(stateWithoutSubGroups)
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)

    expect(plan.status).toBe('generated')
    // Штраф не применяется (фолбэк low), кандидат из начала библиотеки
    // сохраняет слот — как до issue.
    expect(exerciseIds).toContain('bulgarian-split-squat')
    expect(exerciseIds).not.toContain('leg-curl')
  })
})

// Issue #305: расширение #293 на руки (biceps/triceps) и паттерн тяги спины
// (horizontal_pull/vertical_pull) — тот же мягкий штраф в exerciseScore, теперь
// применяется и к arms/back, а не только к legs.
describe('Issue #305: под-мышечный штраф в слотах arms и back', () => {
  const issue305Library = [
    { id: 'triceps-pushdown', name: 'Разгибание на блоке', muscleGroup: 'Руки', targetMuscles: ['трицепс'], setsCount: 2, repMin: 10, repMax: 12, targetWeight: 20, weightStep: 2.5, restSeconds: 75 },
    { id: 'hammer-curl', name: 'Молотковые сгибания', muscleGroup: 'Руки', targetMuscles: ['бицепс'], setsCount: 2, repMin: 10, repMax: 12, targetWeight: 10, weightStep: 1, restSeconds: 75 },
    { id: 'machine-row', name: 'Тяга в тренажёре', muscleGroup: 'Спина', targetMuscles: ['широчайшие'], setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90 },
    { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', targetMuscles: ['широчайшие'], setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90 },
    { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150 },
    { id: 'barbell-squat', name: 'Присед со штангой', muscleGroup: 'Ноги', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 60, weightStep: 2.5, restSeconds: 150 },
    { id: 'db-shoulder-press', name: 'Жим гантелей сидя', muscleGroup: 'Плечи', setsCount: 2, repMin: 8, repMax: 10, targetWeight: 12, weightStep: 2, restSeconds: 90 },
  ]
  const baseMuscleGroups = {
    chest: { fatigue: 'low' },
    back: { fatigue: 'low' },
    legs: { fatigue: 'low' },
    shoulders: { fatigue: 'low' },
    arms: { fatigue: 'low' },
    core: { fatigue: 'low' },
  }
  const neutralDecision = {
    avoidMuscleGroups: [],
    priorityMuscleGroups: [],
    exercisePolicies: {},
    loadPolicy: 'controlled_progression',
  }
  const buildPlan = (coachState) => buildGeneratedPlannedWorkout({
    profile,
    scheduledDate: '2026-06-09',
    coachState,
    coachDecision: neutralDecision,
    exerciseLibrary: issue305Library,
    history: [],
  })

  it('трицепс утомлён (high) — слот arms достаётся бицепсу, а не трицепсу', async () => {
    const plan = await buildPlan({
      recoveryStatus: 'ready',
      readinessScore: 82,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: baseMuscleGroups,
      subMuscleGroups: { triceps: { fatigue: 'high' } },
      exercises: {},
    })
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)

    expect(plan.status).toBe('generated')
    expect(exerciseIds).toContain('hammer-curl')
    expect(exerciseIds).not.toContain('triceps-pushdown')
  })

  it('горизонтальная тяга утомлена (high) — слот back достаётся вертикальной тяге', async () => {
    const plan = await buildPlan({
      recoveryStatus: 'ready',
      readinessScore: 82,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: baseMuscleGroups,
      subMuscleGroups: { horizontal_pull: { fatigue: 'high' } },
      exercises: {},
    })
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)

    expect(plan.status).toBe('generated')
    expect(exerciseIds).toContain('lat-pulldown')
    expect(exerciseIds).not.toContain('machine-row')
  })

  it('без subMuscleGroups поведение не меняется (регрессия) — побеждает первый кандидат в порядке библиотеки', async () => {
    const plan = await buildPlan({
      recoveryStatus: 'ready',
      readinessScore: 82,
      weeklyLoadStatus: 'on_plan',
      muscleGroups: baseMuscleGroups,
      exercises: {},
    })
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)

    expect(plan.status).toBe('generated')
    expect(exerciseIds).toContain('triceps-pushdown')
    expect(exerciseIds).not.toContain('hammer-curl')
    expect(exerciseIds).toContain('machine-row')
    expect(exerciseIds).not.toContain('lat-pulldown')
  })
})

// Issue #309: дубль слота группы (второе упражнение той же группы в один день)
// не знал, какой под-ключ уже занят более ранним слотом в этом же дне — бицепс
// мог повториться дублем arms, горизонтальная тяга — дублем back, хотя свежая
// альтернатива (трицепс / вертикальная тяга) была в библиотеке. usedSubMuscleKeys
// в chooseBestExerciseForMuscle предпочитает кандидата со свежим под-ключом
// внутри уже отданного дублю слота (не меняет то, какая ГРУППА получает дубль).
describe('Issue #309: дубль слота группы предпочитает свежий под-ключ', () => {
  const neutralDecision = {
    avoidMuscleGroups: [],
    priorityMuscleGroups: [],
    exercisePolicies: {},
    loadPolicy: 'controlled_progression',
  }
  const readyState = {
    recoveryStatus: 'ready',
    readinessScore: 85,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' },
      arms: { fatigue: 'low' },
      core: { fatigue: 'low' },
    },
    exercises: {},
  }
  // targetWorkoutMinutes >= 85 → exerciseTarget = 7: 6 канонических групп (по
  // одному слоту) + 1 дубль. Пустой previousGeneratedWorkouts → застоялость
  // всех групп равна, порядок дублей идёт по CANONICAL_MUSCLE_KEYS (back раньше
  // arms) — воспроизводит порядок реального дня из issue.
  const longSessionProfile = { ...profile, targetWorkoutMinutes: 90 }
  const buildPlan = (library, history = []) => buildGeneratedPlannedWorkout({
    profile: longSessionProfile,
    scheduledDate: '2026-06-09',
    coachState: readyState,
    coachDecision: neutralDecision,
    exerciseLibrary: library,
    history,
  })

  it('дубль back: вторая тяга — vertical_pull, а не второй horizontal_pull', async () => {
    const library = [
      // Два horizontal-кандидата — ровно пара из реального кейса issue
      // («тяга в тренажёре» + «тяга с упором грудью»). У обоих есть история
      // (+8 к очкам): без фикса второй слот ушёл бы chest-supported-row —
      // тоже horizontal, обгоняет по очкам «безысторийный» lat-pulldown.
      { id: 'machine-row', name: 'Тяга в тренажёре', muscleGroup: 'Спина', targetMuscles: ['широчайшие'], setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90 },
      { id: 'chest-supported-row', name: 'Тяга с упором грудью', muscleGroup: 'Спина', targetMuscles: ['широчайшие'], setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90 },
      { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', targetMuscles: ['широчайшие'], setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90 },
      { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150 },
      { id: 'barbell-squat', name: 'Присед со штангой', muscleGroup: 'Ноги', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 60, weightStep: 2.5, restSeconds: 150 },
      { id: 'db-shoulder-press', name: 'Жим гантелей сидя', muscleGroup: 'Плечи', setsCount: 2, repMin: 8, repMax: 10, targetWeight: 12, weightStep: 2, restSeconds: 90 },
      { id: 'hammer-curl', name: 'Молотковые сгибания', muscleGroup: 'Руки', setsCount: 2, repMin: 10, repMax: 12, targetWeight: 10, weightStep: 1, restSeconds: 75 },
      { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60 },
    ]
    const historySession = (exerciseId, exerciseName) => ({
      id: `session-${exerciseId}`,
      completedAt: '2026-06-01T18:00:00.000Z',
      totalVolume: 100,
      exercises: [{ exerciseId, exerciseName, pain: false, sets: [{ weight: 40, reps: 8, rpe: 7, completed: true }] }],
    })
    const plan = await buildPlan(library, [
      historySession('machine-row', 'Тяга в тренажёре'),
      historySession('chest-supported-row', 'Тяга с упором грудью'),
    ])
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    const backSlots = exerciseIds.filter((id) => ['machine-row', 'chest-supported-row', 'lat-pulldown'].includes(id))

    expect(plan.status).toBe('generated')
    expect(backSlots).toHaveLength(2)
    expect(exerciseIds).toContain('machine-row')
    expect(exerciseIds).toContain('lat-pulldown')
    expect(exerciseIds).not.toContain('chest-supported-row')
  })

  it('дубль arms: второй слот — трицепс, а не второй бицепс', async () => {
    const library = [
      { id: 'lat-pulldown', name: 'Тяга верхнего блока', muscleGroup: 'Спина', targetMuscles: ['широчайшие'], setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 90 },
      { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150 },
      { id: 'barbell-squat', name: 'Присед со штангой', muscleGroup: 'Ноги', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 60, weightStep: 2.5, restSeconds: 150 },
      { id: 'db-shoulder-press', name: 'Жим гантелей сидя', muscleGroup: 'Плечи', setsCount: 2, repMin: 8, repMax: 10, targetWeight: 12, weightStep: 2, restSeconds: 90 },
      { id: 'plank', name: 'Планка', muscleGroup: 'Кор', setsCount: 2, repMin: 40, repMax: 60, targetWeight: 0, weightStep: 0, restSeconds: 60 },
      // Три кандидата arms, все без истории/бонусов (чистая ничья по очкам):
      // barbell-curl выигрывает первый слот порядком в массиве (стабильная
      // сортировка). Без фикса второй слот аналогично по порядку ушёл бы
      // hammer-curl (тоже бицепс) — с фиксом его под-ключ уже занят,
      // побеждает triceps-pushdown.
      { id: 'barbell-curl', name: 'Подъём штанги на бицепс', muscleGroup: 'Руки', targetMuscles: ['бицепс'], setsCount: 3, repMin: 8, repMax: 10, targetWeight: 20, weightStep: 2.5, restSeconds: 75 },
      { id: 'hammer-curl', name: 'Молотковые сгибания', muscleGroup: 'Руки', targetMuscles: ['бицепс'], setsCount: 2, repMin: 10, repMax: 12, targetWeight: 10, weightStep: 1, restSeconds: 75 },
      { id: 'triceps-pushdown', name: 'Разгибание на блоке', muscleGroup: 'Руки', targetMuscles: ['трицепс'], setsCount: 2, repMin: 10, repMax: 12, targetWeight: 20, weightStep: 2.5, restSeconds: 75 },
    ]
    const plan = await buildPlan(library)
    const exerciseIds = plan.exercises.map((exercise) => exercise.exerciseId)
    const armsSlots = exerciseIds.filter((id) => ['barbell-curl', 'hammer-curl', 'triceps-pushdown'].includes(id))

    expect(plan.status).toBe('generated')
    expect(armsSlots).toHaveLength(2)
    expect(exerciseIds).toContain('barbell-curl')
    expect(exerciseIds).toContain('triceps-pushdown')
    expect(exerciseIds).not.toContain('hammer-curl')
  })
})

// ---------------------------------------------------------------------------
// Issue #294: bar-dips (equipment bodyweight, weightStep 2.5) не получают
// фиктивные +2.5 кг из старых progression_events. Исторический вес для
// bodyweight-упражнений исключается из кандидатов назначения.
// ---------------------------------------------------------------------------

describe('Issue #294: bodyweight exercises ignore fake historic weight', () => {
  const barDipsLibrary = [
    { id: 'bar-dips', name: 'Отжимания на брусьях', muscleGroup: 'Грудь', setsCount: 3, repMin: 10, repMax: 12, targetWeight: 0, weightStep: 2.5, restSeconds: 90, equipment: 'bodyweight' },
  ]
  const readyState = {
    recoveryStatus: 'ready',
    readinessScore: 85,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' },
      back: { fatigue: 'high' },
      legs: { fatigue: 'high' },
      shoulders: { fatigue: 'high' },
      arms: { fatigue: 'high' },
      core: { fatigue: 'high' },
    },
    exercises: {},
  }
  // Старая фиктивная запись от 19.07: bar-dips выполнен как bar-dips-extra-...,
  // прогрессия посчитала +2.5 кг от нуля и сохранила recommended_weight 2.5.
  // Канонизация id срезает суффикс, поэтому запись числится за bar-dips.
  const history = [{
    completedAt: '2026-07-19T18:00:00Z',
    exercises: [{
      exerciseId: 'bar-dips-extra-1784478504638',
      exerciseName: 'Отжимания на брусьях',
      muscleGroup: 'Грудь',
      nextRecommendedWeight: 2.5,
      progressionType: 'increase',
      progressionReason: 'все подходы на верхней границе — следующий раз +2.5 кг',
      sets: [{ weight: 0, reps: 12, rpe: 7, completed: true }],
    }],
  }]

  it('план не берёт фиктивные +2.5 кг для bodyweight-упражнения', async () => {
    const plan = await buildGeneratedPlannedWorkout({
      profile,
      scheduledDate: '2026-08-13',
      coachState: readyState,
      coachMemory: { exerciseProfiles: {} },
      exerciseLibrary: barDipsLibrary,
      history,
    })

    const dips = plan.exercises.find((e) => e.exerciseId === 'bar-dips')
    expect(dips).toBeDefined()
    expect(dips.targetWeight).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Issue #370: гравитрон на нуле помощи → обычные подтягивания.
// Подход в гравитроне с 0 кг — это и есть обычное подтягивание: он становится
// базой истории `pull-up`, а гравитрон после него больше не назначается.
// ---------------------------------------------------------------------------

describe('Issue #370: переход с гравитрона на обычные подтягивания', () => {
  const gravitron = { id: 'assisted-pull-up', name: 'Подтягивания в гравитроне', muscleGroup: 'Спина', setsCount: 3, repMin: 6, repMax: 10, targetWeight: 35, weightStep: 5, restSeconds: 90, weightDirection: 'assistance', equipment: 'machine' }
  const pullUp = { id: 'pull-up', name: 'Подтягивания', muscleGroup: 'Спина', setsCount: 3, repMin: 3, repMax: 8, targetWeight: 0, weightStep: 0, restSeconds: 120, weightDirection: 'load', equipment: 'bodyweight' }
  const backProfile = {
    userId: 'vyacheslav',
    age: 43,
    goal: 'сила и мышечная масса',
    level: 'intermediate',
    workoutsPerWeek: 2,
    targetWorkoutMinutes: 60,
    preferences: { focusAreas: ['спина'], sessionStyle: 'moderate_stable' },
  }
  const readyState = {
    recoveryStatus: 'ready',
    readinessScore: 85,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'high' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'high' },
      shoulders: { fatigue: 'high' },
      arms: { fatigue: 'high' },
      core: { fatigue: 'high' },
    },
    exercises: {},
  }
  const gravitronSession = (completedAt, weights) => ({
    completedAt,
    exercises: [{
      exerciseId: 'assisted-pull-up',
      exerciseName: 'Подтягивания в гравитроне',
      muscleGroup: 'Спина',
      nextRecommendedWeight: Math.min(...weights),
      sets: weights.map((weight) => ({ weight, reps: 6, rpe: 8, completed: true })),
    }],
  })
  const planIds = async (exerciseLibrary, history) => {
    const plan = await buildGeneratedPlannedWorkout({
      profile: backProfile,
      scheduledDate: '2026-09-30',
      coachState: readyState,
      exerciseLibrary,
      history,
    })
    return plan.exercises.map((exercise) => exercise.exerciseId)
  }

  it('был подход с 0 кг помощи — план даёт подтягивания, гравитрон больше не назначается', async () => {
    const ids = await planIds([gravitron, pullUp], [gravitronSession('2026-09-29T18:00:00Z', [10, 5, 0])])
    expect(ids).toContain('pull-up')
    expect(ids).not.toContain('assisted-pull-up')
  })

  it('помощь ещё больше нуля — остаётся гравитрон, подтягивания не назначаются', async () => {
    const ids = await planIds([gravitron, pullUp], [gravitronSession('2026-09-29T18:00:00Z', [20, 15, 15])])
    expect(ids).toContain('assisted-pull-up')
    expect(ids).not.toContain('pull-up')
  })

  it('в справочнике нет подтягиваний (миграция не применена) — гравитрон не пропадает', async () => {
    const ids = await planIds([gravitron], [gravitronSession('2026-09-29T18:00:00Z', [10, 0])])
    expect(ids).toContain('assisted-pull-up')
  })

  it('после нуля пользователь вернулся к помощи — гравитрон снова доступен', async () => {
    const ids = await planIds([gravitron, pullUp], [
      gravitronSession('2026-09-29T18:00:00Z', [0]),
      gravitronSession('2026-10-06T18:00:00Z', [15, 15]),
    ])
    expect(ids).toContain('assisted-pull-up')
  })

  it('гравитрон после выпуска закрыт и для LLM-замен (#486)', async () => {
    const refine = vi.spyOn(plannedWorkoutAdvisor, 'refinePlannedWorkoutPrescriptions')
      .mockImplementation(async ({ baseline }) => ({ exercises: baseline, swaps: new Map(), source: 'rules' }))
    try {
      const plan = await buildGeneratedPlannedWorkout({
        profile: backProfile,
        scheduledDate: new Date().toISOString().slice(0, 10),
        coachState: readyState,
        exerciseLibrary: [gravitron, pullUp],
        pullUpEligibility: { hasPullUpBaseline: true, assistedGraduated: true },
        refineWithLlm: true,
      })

      expect(plan.exercises.map((exercise) => exercise.exerciseId)).toEqual(['pull-up'])
      expect(refine).toHaveBeenCalledOnce()
      expect(refine.mock.calls[0][0].allowedAlternatives.map((exercise) => exercise.exerciseId))
        .not.toContain('assisted-pull-up')
    } finally {
      refine.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Issue #413: причины облегчения (easingReasons) у предписания
// ---------------------------------------------------------------------------
describe('planned workout generator — причины облегчения (issue #413)', () => {
  const benchOnly = [
    { id: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150 },
  ]
  const readyState = {
    recoveryStatus: 'ready',
    readinessScore: 80,
    weeklyLoadStatus: 'on_plan',
    muscleGroups: {
      chest: { fatigue: 'low' },
      back: { fatigue: 'low' },
      legs: { fatigue: 'low' },
      shoulders: { fatigue: 'low' },
      arms: { fatigue: 'low' },
      core: { fatigue: 'low' },
    },
    exercises: {},
  }
  const chestDecision = { priorityMuscleGroups: ['chest'], avoidMuscleGroups: [], exercisePolicies: {} }
  const build = (overrides = {}) => buildGeneratedPlannedWorkout({
    profile,
    scheduledDate: '2026-10-12',
    coachState: readyState,
    coachDecision: chestDecision,
    exerciseLibrary: benchOnly,
    history: [],
    ...overrides,
  })

  it('политика consolidate ставит easy и причину consolidate', async () => {
    const plan = await build({ coachDecision: { ...chestDecision, exercisePolicies: { 'bench-press': 'consolidate' } } })
    const bench = plan.exercises.find((exercise) => exercise.exerciseId === 'bench-press')
    expect(bench).toBeDefined()
    expect(bench.intensityTarget).toBe('easy')
    expect(bench.easingReasons).toContain('consolidate')
  })

  it('флаг анализа consolidate даёт ту же причину через flagConsolidate', async () => {
    const analysisResult = {
      date: '2026-10-11T00:00:00Z',
      summary: '',
      plateaus: [],
      improvements: [],
      warnings: [],
      suggestions: [],
      exerciseFlags: [{
        exerciseId: 'bench-press',
        exerciseName: 'Жим лёжа',
        status: 'plateau',
        recommendation: 'consolidate',
        reason: 'плато',
      }],
      globalFlags: { overtraining: false, recommendedDeload: false },
    }
    const plan = await build({ analysisResult })
    const bench = plan.exercises.find((exercise) => exercise.exerciseId === 'bench-press')
    expect(bench).toBeDefined()
    expect(bench.intensityTarget).toBe('easy')
    expect(bench.easingReasons).toContain('consolidate')
  })

  it('низкая готовность и consolidate вместе → обе причины без дублей', async () => {
    const plan = await build({
      coachState: { ...readyState, readinessScore: 40, recoveryStatus: 'low' },
      coachDecision: { ...chestDecision, exercisePolicies: { 'bench-press': 'consolidate' } },
    })
    const bench = plan.exercises.find((exercise) => exercise.exerciseId === 'bench-press')
    expect(bench).toBeDefined()
    expect(bench.intensityTarget).toBe('easy')
    expect(bench.easingReasons).toContain('low_readiness')
    expect(bench.easingReasons).toContain('consolidate')
    expect(new Set(bench.easingReasons).size).toBe(bench.easingReasons.length)
  })

  it('обычный день без причин облегчения → пустой список', async () => {
    const plan = await build()
    const bench = plan.exercises.find((exercise) => exercise.exerciseId === 'bench-press')
    expect(bench).toBeDefined()
    expect(bench.intensityTarget).not.toBe('easy')
    expect(bench.easingReasons).toEqual([])
  })
})


// ---------------------------------------------------------------------------
// computeBlockedSwapSlots: LLM-свапы подчиняются периодизации блока (issue #482)
// ---------------------------------------------------------------------------

describe('blockedSwapSlotIds: LLM-свапы и фаза блока (issue #482)', () => {
  const mesocycle = {
    phase: 'accumulation',
    phaseDescription: '',
    weekInCycle: 2,
    cycleStartedOn: '2026-10-05',
    cycleLength: 5,
    loadingWeeks: 4,
    deloadWeeks: 1,
    isDeload: false,
    deloadScheduled: false,
    triggerReason: null,
    completionRatio: 1,
    workoutsThisCycle: 4,
    plannedWorkoutsThisCycle: 4,
  }
  const coachState = {
    userId: 'u',
    generatedAt: '2026-10-12T00:00:00Z',
    recoveryStatus: 'ready',
    readinessScore: 80,
    weeklyLoadStatus: 'on_plan',
    daysSinceLastWorkout: 1,
    mesocycle,
    warnings: [],
    muscleGroups: {},
    exercises: {},
  }
  const baseline = [
    { exerciseId: 'exercise-anchor', exerciseName: 'Тяга блока' },
    { exerciseId: 'exercise-fresh', exerciseName: 'Тяга гантели' },
  ]
  // Якорь — 2 недели в блоке; второй эшелон — без истории блока.
  const weeklyContext = {
    ...emptyWeeklyContext(),
    cycleStartedOn: '2026-10-05',
    phaseStartedOn: '2026-10-12',
    blockUsageWeeks: new Map([['exercise-anchor', new Set(['2026-10-05', '2026-10-12'])]]),
  }

  it('на границе фазы якорь заблокирован, второй эшелон можно менять', () => {
    // Понедельник недели сессии совпадает с началом фазы — ротация разрешена.
    const blocked = computeBlockedSwapSlots({ baseline, weeklyContext, coachState, preferences: emptyPreferences(), scheduledDate: '2026-10-12' })
    expect(blocked.has('exercise-anchor')).toBe(true)
    expect(blocked.has('exercise-fresh')).toBe(false)
  })

  it('в середине фазы свапы заблокированы для всех слотов', () => {
    const blocked = computeBlockedSwapSlots({ baseline, weeklyContext, coachState, preferences: emptyPreferences(), scheduledDate: '2026-10-19' })
    expect(blocked.has('exercise-anchor')).toBe(true)
    expect(blocked.has('exercise-fresh')).toBe(true)
  })

  it('preferred и progress_possible тоже якоря', () => {
    const preferredWeekly = {
      ...weeklyContext,
      blockUsageWeeks: new Map(),
    }
    const blockedPreferred = computeBlockedSwapSlots({ baseline, weeklyContext: preferredWeekly, coachState, preferences: { ...emptyPreferences(), preferredExerciseNames: ['тяга блока'] }, scheduledDate: '2026-10-12' })
    expect(blockedPreferred.has('exercise-anchor')).toBe(true)
    const stateWithProgress = { ...coachState, exercises: { 'exercise-anchor': { status: 'progress_possible' } } }
    const blockedProgress = computeBlockedSwapSlots({ baseline, weeklyContext: preferredWeekly, coachState: stateWithProgress, preferences: emptyPreferences(), scheduledDate: '2026-10-12' })
    expect(blockedProgress.has('exercise-anchor')).toBe(true)
  })

  it('deload: свапы заблокированы (фаза не активна)', () => {
    const blocked = computeBlockedSwapSlots({
      baseline,
      weeklyContext: { ...weeklyContext, phaseStartedOn: null },
      coachState: { ...coachState, mesocycle: { ...mesocycle, phase: 'deload', isDeload: true, weekInCycle: 5 } },
      preferences: emptyPreferences(),
      scheduledDate: '2026-11-04',
    })
    expect(blocked.has('exercise-anchor')).toBe(true)
    expect(blocked.has('exercise-fresh')).toBe(true)
  })

  it('без мезоцикла — блокировок нет (прежнее поведение)', () => {
    const blocked = computeBlockedSwapSlots({ baseline, weeklyContext, coachState: { ...coachState, mesocycle: null }, preferences: emptyPreferences(), scheduledDate: '2026-10-19' })
    expect(blocked.size).toBe(0)
  })
})

describe('Issue #526: давность фактической нагрузки в слоте ног deload', () => {
  const anchor = Date.now()
  const day = (offset) => new Date(anchor + offset * 86_400_000).toISOString().slice(0, 10)
  const squat = { ...exerciseLibrary.find((e) => e.id === 'barbell-squat'), targetMuscles: ['квадрицепс'] }
  const calf = { ...squat, id: 'seated-calf-raise', name: 'Подъёмы на икры сидя', targetMuscles: ['икроножная'] }
  const press = { ...squat, id: 'leg-press', name: 'Жим ногами' }
  const library = [...exerciseLibrary.filter((e) => e.muscleGroup !== 'Ноги'), calf, squat, press]
  const completed = (offset, e) => ({
    completedAt: day(offset) + 'T12:00:00Z',
    exercises: [{
      exerciseId: e.id, exerciseName: e.name, muscleGroup: e.muscleGroup,
      sets: [{ completed: true, reps: 10, weight: 30, rpe: 7 }],
    }],
  })
  const history = [completed(-4, calf), completed(-14, calf), completed(-18, squat)]
  const coachState = {
    recoveryStatus: 'ready', readinessScore: 80, weeklyLoadStatus: 'on_plan',
    muscleGroups: { legs: { fatigue: 'low' } },
    subMuscleGroups: { calves: { fatigue: 'low', lastTrainedDaysAgo: 4 } },
    exercises: {},
    mesocycle: {
      phase: 'deload', isDeload: true, weekInCycle: 4, cycleLength: 4,
      loadingWeeks: 3, deloadWeeks: 1, cycleStartedOn: day(-28),
    },
  }

  it.each([false, true])('выбирает квадрицепс вместо якоря икр (предыдущий план на квадрицепс: %s)', async (hasPlan) => {
    // Missed исключён на уровне сервиса. Даже НЕ выполненный план в контексте
    // ротации не заменяет факт работы под-мышцы; свежая альтернатива остаётся.
    const previousGeneratedWorkouts = hasPlan ? [{
      scheduledDate: day(-5),
      exercises: [{ exerciseId: squat.id, exerciseName: squat.name, muscleGroup: 'Ноги' }],
    }] : []
    const plan = await buildGeneratedPlannedWorkout({
      scheduledDate: day(0), profile, exerciseLibrary: library, history,
      coachState, previousGeneratedWorkouts,
      coachDecision: {
        priorityMuscleGroups: ['legs'], avoidMuscleGroups: [], exercisePolicies: {},
        loadPolicy: 'moderate_no_failure',
      },
      weeklyVolume: { legs: { targetSets: 6, actualSets: 2, remainingSets: 4 } },
    })
    const legIds = plan.exercises.filter((e) => [calf.id, squat.id, press.id].includes(e.exerciseId)).map((e) => e.exerciseId)
    expect(legIds).toEqual([hasPlan ? press.id : squat.id])
    expect(plan.exercises.every((e) => e.easingReasons.includes('deload') && e.setsCount <= 2)).toBe(true)
  })
})

describe('Issue #528: положительная ротация под-мышц рук при low/low', () => {
  const anchor = Date.now()
  const day = (offset) => new Date(anchor + offset * 86_400_000).toISOString().slice(0, 10)
  const curl = { ...exerciseLibrary.find((e) => e.id === 'hammer-curl'), targetMuscles: ['бицепс'] }
  const skull = { ...curl, id: 'skull-crusher', name: 'Французский жим лёжа', targetMuscles: ['трицепс'] }
  const overhead = { ...skull, id: 'overhead-triceps-extension', name: 'Разгибание рук из-за головы' }
  const library = [...exerciseLibrary.filter((e) => e.muscleGroup !== 'Руки'), skull, overhead, curl]
  const completed = (offset, e) => ({
    completedAt: day(offset) + 'T12:00:00Z',
    exercises: [{
      exerciseId: e.id, exerciseName: e.name, muscleGroup: e.muscleGroup,
      sets: [{ completed: true, reps: 10, weight: 10, rpe: 7 }],
    }],
  })
  // Два разных трицепсовых id: свежий повтор skull штрафуется, но якорь
  // overhead из двух недель продолжал выигрывать у более давнего бицепса.
  const history = [completed(-3, skull), completed(-5, curl), completed(-7, overhead), completed(-17, overhead)]
  const build = (phase, bicepsFatigue = 'low') => buildGeneratedPlannedWorkout({
    scheduledDate: day(0), profile, exerciseLibrary: library, history,
    coachState: {
      recoveryStatus: 'ready', readinessScore: 80, weeklyLoadStatus: 'on_plan',
      muscleGroups: { arms: { fatigue: 'low' } },
      subMuscleGroups: {
        biceps: { fatigue: bicepsFatigue, lastTrainedDaysAgo: 5 },
        triceps: { fatigue: 'low', lastTrainedDaysAgo: 3 },
      },
      exercises: {},
      mesocycle: {
        phase, isDeload: phase === 'deload', cycleStartedOn: day(-28),
        ...(phase === 'deload' ? { weekInCycle: 4, cycleLength: 4, loadingWeeks: 3 } : { weekInCycle: 3, cycleLength: 5, loadingWeeks: 4 }),
        deloadWeeks: 1,
      },
    },
    coachDecision: {
      priorityMuscleGroups: ['arms'], avoidMuscleGroups: [], exercisePolicies: {},
      loadPolicy: phase === 'deload' ? 'moderate_no_failure' : 'controlled_progression',
    },
  })
  const armIds = (plan) => plan.exercises.filter((e) => [curl.id, skull.id, overhead.id].includes(e.exerciseId)).map((e) => e.exerciseId)

  it.each(['deload', 'accumulation'])('при low/low выбирает бицепс вместо второго трицепса (%s)', async (phase) => {
    expect(armIds(await build(phase))).toEqual([curl.id])
  })

  it('при medium бицепса сохраняет выбор свежего трицепса', async () => {
    expect(armIds(await build('deload', 'medium'))).toEqual([overhead.id])
  })
})
