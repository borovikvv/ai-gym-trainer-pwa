import { describe, expect, it } from 'vitest'
import { buildBlockUsageWeeks, buildLegSubMuscleLastTrainedDays, chooseBestExerciseForMuscle, exerciseScore } from './workoutExerciseSelection.js'
import { emptyPreferences, emptyWeeklyContext } from './workoutExerciseEligibility.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** История: выполненная тренировка с упражнениями (id — как лежит в БД). */
function workout(completedAt, exerciseIds) {
  return {
    completedAt,
    exercises: exerciseIds.map((exerciseId) => ({ exerciseId })),
  }
}

/** Кандидат библиотеки. */
function libraryExercise(overrides = {}) {
  return {
    id: 'exercise-x',
    name: 'Упражнение X',
    muscleGroup: 'Спина',
    muscleKey: 'back',
    setsCount: 3,
    repMin: 8,
    repMax: 12,
    targetWeight: 20,
    weightStep: 2.5,
    restSeconds: 90,
    weightDirection: null,
    equipment: null,
    exerciseType: null,
    movementPattern: null,
    subMuscleKeys: [],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// buildBlockUsageWeeks
// ---------------------------------------------------------------------------

describe('buildBlockUsageWeeks (issue #482)', () => {
  const history = [
    workout('2026-10-06T12:00:00Z', ['lat-pulldown']),
    workout('2026-10-08T12:00:00Z', ['lat-pulldown-replacement-1793727753875', 'cable-row']),
    workout('2026-10-14T12:00:00Z', ['lat-pulldown']),
    workout('2026-09-30T12:00:00Z', ['lat-pulldown']),
    workout(null, ['lat-pulldown']),
  ]

  it('считает недели использования внутри блока, канонизируя id замен', () => {
    const usage = buildBlockUsageWeeks(history, '2026-10-05')
    // 06.10 и 08.10 — одна ISO-неделя (пн 05.10), 14.10 — вторая (пн 12.10);
    // подход под суффиксным id замены канонизируется в lat-pulldown.
    expect(usage.get('lat-pulldown')).toEqual(new Set(['2026-10-05', '2026-10-12']))
    expect(usage.get('cable-row')).toEqual(new Set(['2026-10-05']))
  })

  it('использование до блока не учитывается', () => {
    const usage = buildBlockUsageWeeks(history, '2026-10-05')
    expect(usage.get('lat-pulldown')?.has('2026-09-28')).toBe(false)
  })

  it('без cycleStartedOn — пустая карта', () => {
    expect(buildBlockUsageWeeks(history, null).size).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// exerciseScore: якорная механика блока (issue #482)
// ---------------------------------------------------------------------------

describe('exerciseScore: якоря и фаза блока (issue #482)', () => {
  const coachState = { muscleGroups: { back: { fatigue: 'low' } }, exercises: {} }
  // Планируемая неделя: пн 2026-10-19; фаза accumulation началась пн 2026-10-12.
  const blockContext = (overrides = {}) => ({
    ...emptyWeeklyContext(),
    cycleStartedOn: '2026-10-05',
    phaseStartedOn: '2026-10-12',
    blockUsageWeeks: new Map(),
    previousMuscleCounts: new Map(),
    recentMuscleCounts: new Map(),
    ...overrides,
  })

  const anchor = libraryExercise({ id: 'exercise-anchor', name: 'Тяга блока', targetWeight: 20 })
  const fresh = libraryExercise({ id: 'exercise-fresh', name: 'Тяга гантели', targetWeight: 20 })
  // Якорь поднимался в двух неделях блока, последний раз 4 дня назад (≤7, >3).
  const anchorHistory = [
    workout('2026-10-07T12:00:00Z', ['exercise-anchor']),
    workout('2026-10-15T12:00:00Z', ['exercise-anchor']),
  ]
  const anchorUsedTwoWeeks = new Map([['exercise-anchor', new Set(['2026-10-05', '2026-10-12'])]])

  it('якорь (≥2 недели в блоке) держит слот: обходит свежего кандидата', () => {
    const weeklyContext = blockContext({
      previousExerciseIds: new Set(['exercise-anchor']),
      blockUsageWeeks: anchorUsedTwoWeeks,
    })
    const anchorScore = exerciseScore(anchor, coachState, anchorHistory, false, emptyPreferences(), weeklyContext)
    const freshScore = exerciseScore(fresh, coachState, [], false, emptyPreferences(), weeklyContext)
    expect(anchorScore).toBeGreaterThan(freshScore)
  })

  it('без блочного контекста — прежнее поведение: свежий кандидат выигрывает', () => {
    const weeklyContext = blockContext({
      previousExerciseIds: new Set(['exercise-anchor']),
      cycleStartedOn: null,
      phaseStartedOn: null,
    })
    const anchorScore = exerciseScore(anchor, coachState, anchorHistory, false, emptyPreferences(), weeklyContext)
    const freshScore = exerciseScore(fresh, coachState, [], false, emptyPreferences(), weeklyContext)
    expect(freshScore).toBeGreaterThan(anchorScore)
  })

  it('свежий повтор ≤3 дней не ослабляется даже якорю', () => {
    const weeklyContext = blockContext({
      recentExerciseIds: new Set(['exercise-anchor']),
      previousExerciseIds: new Set(['exercise-anchor']),
      blockUsageWeeks: anchorUsedTwoWeeks,
    })
    const anchorScore = exerciseScore(anchor, coachState, anchorHistory, false, emptyPreferences(), weeklyContext)
    const freshScore = exerciseScore(fresh, coachState, [], false, emptyPreferences(), weeklyContext)
    expect(freshScore).toBeGreaterThan(anchorScore)
  })

  it('второй эшелон из текущей фазы удерживает слот', () => {
    const weeklyContext = blockContext({
      previousExerciseIds: new Set(['exercise-anchor']),
      blockUsageWeeks: new Map([['exercise-anchor', new Set(['2026-10-12'])]]),
    })
    const anchorScore = exerciseScore(anchor, coachState, [workout('2026-10-15T12:00:00Z', ['exercise-anchor'])], false, emptyPreferences(), weeklyContext)
    const freshScore = exerciseScore(fresh, coachState, [], false, emptyPreferences(), weeklyContext)
    expect(anchorScore).toBeGreaterThan(freshScore)
  })

  it('второй эшелон из предыдущей фазы (граница) ротируется', () => {
    // Граница фазы: сессия в неделю 12.10, occupant — из недели 05.10 (loading).
    const weeklyContext = blockContext({
      previousExerciseIds: new Set(['exercise-anchor']),
      blockUsageWeeks: new Map([['exercise-anchor', new Set(['2026-10-05'])]]),
    })
    const anchorScore = exerciseScore(anchor, coachState, [workout('2026-10-08T12:00:00Z', ['exercise-anchor'])], false, emptyPreferences(), weeklyContext)
    const freshScore = exerciseScore(fresh, coachState, [], false, emptyPreferences(), weeklyContext)
    expect(freshScore).toBeGreaterThan(anchorScore)
  })

  it('progress_possible — якорь и с одной неделей в блоке', () => {
    const stateWithProgress = { ...coachState, exercises: { 'exercise-anchor': { status: 'progress_possible' } } }
    const weeklyContext = blockContext({
      previousExerciseIds: new Set(['exercise-anchor']),
      blockUsageWeeks: new Map([['exercise-anchor', new Set(['2026-10-12'])]]),
    })
    const anchorScore = exerciseScore(anchor, stateWithProgress, [workout('2026-10-15T12:00:00Z', ['exercise-anchor'])], false, emptyPreferences(), weeklyContext)
    const freshScore = exerciseScore(fresh, coachState, [], false, emptyPreferences(), weeklyContext)
    expect(anchorScore).toBeGreaterThan(freshScore)
  })

  it('preferred — якорь и с одной неделей в блоке', () => {
    const preferences = { ...emptyPreferences(), preferredExerciseNames: ['тяга блока'] }
    const weeklyContext = blockContext({
      previousExerciseIds: new Set(['exercise-anchor']),
      blockUsageWeeks: new Map([['exercise-anchor', new Set(['2026-10-12'])]]),
    })
    const anchorScore = exerciseScore(anchor, coachState, [workout('2026-10-15T12:00:00Z', ['exercise-anchor'])], false, preferences, weeklyContext)
    const freshScore = exerciseScore(fresh, coachState, [], false, emptyPreferences(), weeklyContext)
    expect(anchorScore).toBeGreaterThan(freshScore)
  })
})

// ---------------------------------------------------------------------------
// chooseBestExerciseForMuscle: ротация второго эшелона по под-ключам (issue #482)
// ---------------------------------------------------------------------------

describe('chooseBestExerciseForMuscle: смена региона стимула на границе фазы (issue #482)', () => {
  const coachState = { muscleGroups: { legs: { fatigue: 'low' } }, exercises: {} }
  const library = [
    libraryExercise({ id: 'hack-squat', name: 'Наклонный жим ногами', muscleKey: 'legs', muscleGroup: 'Ноги', subMuscleKeys: ['quads'] }),
    libraryExercise({ id: 'leg-curl', name: 'Сгибание ног', muscleKey: 'legs', muscleGroup: 'Ноги', subMuscleKeys: ['hamstrings'] }),
    libraryExercise({ id: 'leg-press', name: 'Жим ногами в тренажере', muscleKey: 'legs', muscleGroup: 'Ноги', subMuscleKeys: ['quads'] }),
  ]

  const choose = ({ weeklyContext, history = [] }) => chooseBestExerciseForMuscle({
    muscleKey: 'legs',
    library,
    coachState,
    coachMemory: null,
    coachDecision: null,
    history,
    usedExerciseIds: new Set(),
    usedSubMuscleKeys: new Set(),
    lowReadiness: false,
    preferences: emptyPreferences(),
    weeklyContext,
  })

  it('на границе фазы новый кандидат выбирается с другим под-ключом', () => {
    // occupant leg-press (quads) — из недели loading; на границе accumulation
    // слот отходит leg-curl (hamstrings), а не соседу по quadriceps.
    const weeklyContext = {
      ...emptyWeeklyContext(),
      cycleStartedOn: '2026-10-05',
      phaseStartedOn: '2026-10-12',
      blockUsageWeeks: new Map([['leg-press', new Set(['2026-10-05'])]]),
      previousExerciseIds: new Set(['leg-press']),
    }
    const history = [workout('2026-10-08T12:00:00Z', ['leg-press'])]
    expect(choose({ weeklyContext, history })?.id).toBe('leg-curl')
  })

  it('внутри фазы occupant удерживает слот', () => {
    const weeklyContext = {
      ...emptyWeeklyContext(),
      cycleStartedOn: '2026-10-05',
      phaseStartedOn: '2026-10-12',
      blockUsageWeeks: new Map([['leg-press', new Set(['2026-10-12'])]]),
      previousExerciseIds: new Set(['leg-press']),
    }
    const history = [workout('2026-10-15T12:00:00Z', ['leg-press'])]
    expect(choose({ weeklyContext, history })?.id).toBe('leg-press')
  })

  it('без кандидата с другим под-ключом — фолбэк на лучшего доступного', () => {
    const weeklyContext = {
      ...emptyWeeklyContext(),
      cycleStartedOn: '2026-10-05',
      phaseStartedOn: '2026-10-12',
      blockUsageWeeks: new Map([['leg-press', new Set(['2026-10-05'])]]),
      previousExerciseIds: new Set(['leg-press']),
    }
    const history = [workout('2026-10-08T12:00:00Z', ['leg-press'])]
    const result = chooseBestExerciseForMuscle({
      muscleKey: 'legs',
      library: [library.filter((e) => e.id !== 'leg-curl')[0], library.filter((e) => e.id !== 'leg-curl')[1]],
      coachState,
      coachMemory: null,
      coachDecision: null,
      history,
      usedExerciseIds: new Set(),
      usedSubMuscleKeys: new Set(),
      lowReadiness: false,
      preferences: emptyPreferences(),
      weeklyContext,
    })
    expect(result?.id).toBe('hack-squat')
  })
})

describe('Issue #526: давность фактической нагрузки под-мышц ног', () => {
  const anchor = Date.now()
  const day = (offset) => new Date(anchor + offset * 86_400_000).toISOString().slice(0, 10)
  const calf = libraryExercise({ id: 'seated-calf-raise', muscleKey: 'legs', muscleGroup: 'Ноги', subMuscleKeys: ['calves'] })
  const squat = libraryExercise({ id: 'barbell-squat', muscleKey: 'legs', muscleGroup: 'Ноги', subMuscleKeys: ['quads'] })
  const multi = libraryExercise({ id: 'split-squat', muscleKey: 'legs', muscleGroup: 'Ноги', subMuscleKeys: ['quads', 'glutes'] })
  const library = [calf, squat, multi]
  const validSet = { completed: true, reps: 10 }
  const session = (offset, id, sets = [validSet]) => ({
    completedAt: day(offset) + 'T12:00:00Z',
    exercises: [{ exerciseId: id, sets }],
  })
  const history = [session(-14, calf.id), session(-4, calf.id), session(-18, squat.id)]

  it('считает ближайший факт по каноническим id, включая все под-ключи, но не планы/разминку/невыполненное', () => {
    const actual = buildLegSubMuscleLastTrainedDays([
      ...history,
      session(-12, multi.id + '-replacement-1234567890'),
      session(-2, multi.id, [{ completed: false, reps: 10 }, { ...validSet, isWarmup: true }, { completed: true, reps: 0 }]),
      session(0, multi.id), session(1, multi.id), session(-2, 'unknown-exercise'),
      { ...session(-2, calf.id), completedAt: 'invalid' },
    ], library, day(0))
    expect(actual).toEqual(new Map([['calves', 4], ['quads', 12], ['glutes', 12]]))
    expect(buildLegSubMuscleLastTrainedDays([], library, day(0)).size).toBe(0)
  })

  const coachState = {
    muscleGroups: { legs: { fatigue: 'low' } },
    subMuscleGroups: { calves: { fatigue: 'low' } },
    mesocycle: { phase: 'deload', isDeload: true },
    exercises: {},
  }
  const context = {
    ...emptyWeeklyContext(),
    cycleStartedOn: day(-28),
    blockUsageWeeks: buildBlockUsageWeeks(history, day(-28)),
    previousExerciseIds: new Set([calf.id]),
    legSubMuscleLastTrainedDays: buildLegSubMuscleLastTrainedDays(history, library, day(0)),
    weeklyVolume: { legs: { remainingSets: 4 } },
  }
  const choose = (overrides = {}) => chooseBestExerciseForMuscle({
    muscleKey: 'legs', library: [calf, squat], coachState, history,
    coachMemory: null, coachDecision: null, usedExerciseIds: new Set(),
    lowReadiness: true, preferences: emptyPreferences(), weeklyContext: context, ...overrides,
  })?.id
  const score = (exercise, weeklyContext = context, state = coachState, memory = null) =>
    exerciseScore(exercise, state, history, true, emptyPreferences(), weeklyContext, memory)

  it('отдаёт слот застоявшимся quads вместо икр-якоря из двух недель', () => {
    expect(context.blockUsageWeeks.get(calf.id).size).toBe(2)
    expect(choose()).toBe(squat.id)
  })
  it.each([
    [{ phase: 'loading', isDeload: false }],
    [{ phase: 'accumulation', isDeload: false }],
    [{ phase: 'idle', isDeload: false }],
    [null],
  ])('не меняет удержание якоря вне deload (%j)', (mesocycle) => {
    expect(choose({ coachState: { ...coachState, mesocycle } })).toBe(calf.id)
  })
  it.each([
    [new Map()],
    [new Map([['calves', 4]])],
    [new Map([['calves', 4], ['quads', 13]])],
    [new Map([['calves', 10], ['quads', 14]])],
    [new Map([['calves', 14], ['quads', 26]])],
  ])('без доказанного перепада давности сохраняет прежний выбор (%j)', (legSubMuscleLastTrainedDays) => {
    expect(choose({ weeklyContext: { ...context, legSubMuscleLastTrainedDays } })).toBe(calf.id)
  })
  it.each(['medium', 'high'])('не даёт бонус при усталости целевой под-мышцы (%s)', (fatigue) => {
    expect(choose({ coachState: {
      ...coachState, subMuscleGroups: { ...coachState.subMuscleGroups, quads: { fatigue } },
    } })).toBe(calf.id)
  })
  it('не ослабляет свежий повтор или ограничения боли', () => {
    const recent = { ...context, recentExerciseIds: new Set([squat.id]) }
    const painState = { ...coachState, exercises: { [squat.id]: { status: 'pain' } } }
    expect(choose({ weeklyContext: recent })).toBe(calf.id)
    expect(choose({ coachState: painState })).toBe(calf.id)
    const memory = { exerciseProfiles: { [squat.id]: { pain: true } } }
    expect(score(squat, context, coachState, memory)).toBe(score(squat, { ...context, legSubMuscleLastTrainedDays: new Map() }, coachState, memory))
  })
  it('соблюдает бан-лист, фолбэк и запрет группы', () => {
    expect(choose({ preferences: { ...emptyPreferences(), bannedExerciseNames: [squat.id] } })).toBe(calf.id)
    expect(choose({ library: [calf] })).toBe(calf.id)
    expect(choose({ coachDecision: { avoidMuscleGroups: ['legs'] } })).toBeUndefined()
  })
  it('предпочитает более старый регион при прочих равных, ограничивая бонус и не суммируя под-ключи', () => {
    const empty = { ...context, legSubMuscleLastTrainedDays: new Map() }
    const withAges = (glutes) => ({ ...context, legSubMuscleLastTrainedDays: new Map([['calves', 4], ['quads', 18], ['glutes', glutes]]) })
    expect(score(multi, withAges(18)) - score(multi, empty)).toBe(31)
    expect(score(multi, withAges(22))).toBeGreaterThan(score(multi, withAges(18)))
    expect(score(multi, withAges(100)) - score(multi, empty)).toBe(40)
  })
})

describe('Issue #528: приоритет давней под-мышцы рук', () => {
  const bicep = libraryExercise({ id: 'hammer-curl', muscleKey: 'arms', muscleGroup: 'Руки', subMuscleKeys: ['biceps'] })
  const tricep = libraryExercise({ id: 'overhead-triceps-extension', muscleKey: 'arms', muscleGroup: 'Руки', subMuscleKeys: ['triceps'] })
  const altBicep = { ...bicep, id: 'dumbbell-curl' }
  const anchor = Date.now()
  const day = (offset) => new Date(anchor + offset * 86_400_000).toISOString().slice(0, 10)
  const history = [workout(day(-5) + 'T12:00:00Z', [bicep.id]), workout(day(-7) + 'T12:00:00Z', [tricep.id]), workout(day(-17) + 'T12:00:00Z', [tricep.id])]
  const context = {
    ...emptyWeeklyContext(),
    cycleStartedOn: day(-28),
    blockUsageWeeks: buildBlockUsageWeeks(history, day(-28)),
    previousExerciseIds: new Set([bicep.id, tricep.id]),
  }
  const state = (biceps = { fatigue: 'low', lastTrainedDaysAgo: 5 }, triceps = { fatigue: 'low', lastTrainedDaysAgo: 3 }) => ({
    muscleGroups: { arms: { fatigue: 'low' } },
    subMuscleGroups: { biceps, triceps },
    exercises: {},
  })
  const ready = state()
  const noAges = state({ fatigue: 'low' }, { fatigue: 'low' })
  const choose = (overrides = {}) => chooseBestExerciseForMuscle({
    muscleKey: 'arms', library: [tricep, bicep], coachState: ready, history,
    coachMemory: null, coachDecision: null, usedExerciseIds: new Set(),
    lowReadiness: true, preferences: emptyPreferences(), weeklyContext: context, ...overrides,
  })?.id
  const score = (exercise, coachState = ready, weeklyContext = context, memory = null) =>
    exerciseScore(exercise, coachState, history, true, emptyPreferences(), weeklyContext, memory)

  it('при 5/3 отдаёт слот бицепсу даже при более высоком score якоря трицепса', () => {
    expect(context.blockUsageWeeks.get(tricep.id).size).toBe(2)
    expect(score(bicep)).toBeLessThan(score(tricep))
    expect(choose()).toBe(bicep.id)
  })
  it('даёт положительный ограниченный бонус симметрично: не только бицепсу', () => {
    expect(score(bicep) - score(bicep, noAges)).toBe(24)
    expect(score(tricep)).toBe(score(tricep, noAges))
    const reverse = state({ fatigue: 'low', lastTrainedDaysAgo: 3 }, { fatigue: 'low', lastTrainedDaysAgo: 5 })
    expect(score(tricep, reverse) - score(tricep, noAges)).toBe(24)
    expect(score(bicep, reverse)).toBe(score(bicep, noAges))
    expect(choose({ coachState: reverse })).toBe(tricep.id)
    expect(score(bicep, state({ fatigue: 'low', lastTrainedDaysAgo: 100 })) - score(bicep, noAges)).toBe(40)
  })
  it.each([4, 3, 0, null, undefined, NaN, Infinity, -1])('не меняет выбор при недостаточной или невалидной давности (%s)', (lastTrainedDaysAgo) => {
    expect(choose({ coachState: state({ fatigue: 'low', lastTrainedDaysAgo }) })).toBe(tricep.id)
  })
  it('при разрыве в один день либо неизвестной другой под-мышце сохраняет выбор', () => {
    expect(choose({ coachState: state(undefined, { fatigue: 'low', lastTrainedDaysAgo: 4 }) })).toBe(tricep.id)
    expect(choose({ coachState: state(undefined, null) })).toBe(tricep.id)
    expect(choose({ coachState: { muscleGroups: ready.muscleGroups, exercises: {} } })).toBe(tricep.id)
  })
  it.each(['medium', 'high', 'unknown'])('не даёт бонус, если любая сторона не low (%s)', (fatigue) => {
    expect(choose({ coachState: state({ fatigue, lastTrainedDaysAgo: 5 }) })).toBe(tricep.id)
    const otherFatigued = state(undefined, { fatigue, lastTrainedDaysAgo: 3 })
    expect(score(bicep, otherFatigued)).toBe(score(bicep, noAges))
  })
  it('не даёт бонус при общей усталости рук', () => {
    const medium = { ...ready, muscleGroups: { arms: { fatigue: 'medium' } } }
    expect(choose({ coachState: medium })).toBe(tricep.id)
  })
  it('сначала соблюдает ограничения, не повторяет недавний id, сохраняет fallback', () => {
    expect(choose({ preferences: { ...emptyPreferences(), bannedExerciseNames: [bicep.id] } })).toBe(tricep.id)
    expect(choose({ coachDecision: { exercisePolicies: { [bicep.id]: 'avoid_today' } } })).toBe(tricep.id)
    expect(choose({ exerciseFlags: [{ exerciseId: bicep.id, recommendation: 'swap_exercise' }] })).toBe(tricep.id)
    expect(choose({ weeklyContext: { ...context, recentExerciseIds: new Set([bicep.id]) } })).toBe(tricep.id)
    expect(choose({ coachState: { ...ready, exercises: { [bicep.id]: { status: 'pain' } } } })).toBe(tricep.id)
    expect(choose({ coachMemory: { exerciseProfiles: { [bicep.id]: { pain: true } } } })).toBe(tricep.id)
    expect(choose({ library: [tricep] })).toBe(tricep.id)
    expect(choose({ usedSubMuscleKeys: new Set(['biceps']) })).toBe(tricep.id)
    expect(choose({ usedExerciseIds: new Set([bicep.id]) })).toBe(tricep.id)
    expect(choose({ coachDecision: { avoidMuscleGroups: ['arms'] } })).toBeUndefined()
  })
  it('выбирает лучшее допустимое упражнение внутри давнего региона', () => {
    expect(choose({ library: [tricep, bicep, altBicep] })).toBe(altBicep.id)
    expect(choose({ library: [tricep, bicep, altBicep], usedExerciseIds: new Set([altBicep.id]) })).toBe(bicep.id)
    // На границе фазы приоритет накопленного простоя сохраняется для arms.
    expect(choose({ weeklyContext: { ...context, phaseStartedOn: day(0) } })).toBe(bicep.id)
  })
  it('не награждает смешанные/неразмеченные упражнения и другие группы', () => {
    for (const exercise of [
      { ...bicep, subMuscleKeys: ['biceps', 'triceps'] },
      { ...bicep, subMuscleKeys: [] },
      { ...bicep, subMuscleKeys: ['horizontal_pull'], muscleKey: 'back' },
      { ...bicep, subMuscleKeys: ['quads'], muscleKey: 'legs' },
    ]) expect(score(exercise)).toBe(score(exercise, noAges))
  })
})
