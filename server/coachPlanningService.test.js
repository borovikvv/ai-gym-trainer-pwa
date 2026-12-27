import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./services/programService.js', () => ({
  loadExerciseLibrary: vi.fn(),
  loadRecentHistory: vi.fn(),
  loadUserProfile: vi.fn(),
  loadUserWorkoutDays: vi.fn(),
}))

const {
  loadExerciseLibrary,
  loadRecentHistory,
  loadUserProfile,
  loadUserWorkoutDays,
} = await import('./services/programService.js')
const { planAndApplyNextWorkout } = await import('./services/coachPlanningService.js')

function llmOutcomes(logSpy) {
  return logSpy.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith('TRAINER_EVENT '))
    .map((line) => JSON.parse(line.slice('TRAINER_EVENT '.length)))
    .filter((body) => body.event === 'llm.outcome')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('coach planning service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('OPENAI_API_KEY', '')
    vi.stubEnv('LLM_API_KEY', '')

    loadUserProfile.mockResolvedValue({
      userId: 'vyacheslav',
      workoutsPerWeek: 2,
      trainingDays: ['Понедельник', 'Четверг'],
    })
    loadUserWorkoutDays.mockResolvedValue([
      {
        id: 'day-a',
        name: 'День A',
        label: 'A',
        sortOrder: 1,
        exercises: [
          { programExerciseId: 'pe-bench', exerciseId: 'bench-press', name: 'Жим лёжа', muscleGroup: 'Грудь', setsCount: 3, repMin: 6, repMax: 8, targetWeight: 50, weightStep: 2.5, restSeconds: 150 },
        ],
      },
      {
        id: 'day-b',
        name: 'День B',
        label: 'B',
        sortOrder: 2,
        exercises: [
          { programExerciseId: 'pe-row', exerciseId: 'row', name: 'Тяга', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 120 },
        ],
      },
    ])
    loadRecentHistory.mockResolvedValue([])
    loadExerciseLibrary.mockResolvedValue([
      { id: 'row', name: 'Тяга', muscleGroup: 'Спина', setsCount: 3, repMin: 8, repMax: 10, targetWeight: 40, weightStep: 2.5, restSeconds: 120 },
    ])
  })

  it('counts each pain session once, including after commit (#494)', async () => {
    const current = {
      id: 'now', userId: 'vyacheslav', workoutDayId: 'day-a', completedAt: new Date().toISOString(),
      exercises: [{ exerciseId: 'bench-press', exerciseName: 'Жим лёжа', pain: true,
        sets: [{ weight: 50, reps: 6, rpe: 8, completed: true }] }],
    }
    const previous = { ...current, id: 'prior', completedAt: new Date(Date.now() - 86400000).toISOString() }
    const plan = async rows => {
      loadRecentHistory.mockResolvedValueOnce(rows)
      const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }
      const result = await planAndApplyNextWorkout(client, current)
      const log = client.query.mock.calls.find(([, params]) => params?.[2] === 'coach_decision_log')
      const state = JSON.parse(log[1][4]).inputs.coachState
      return { count: state.actualWorkoutsLast7Days, deload: state.mesocycle.isDeload, changes: result.changes }
    }
    const once = await plan([])
    expect(once).toMatchObject({ count: 1, deload: false })
    expect(await plan([current])).toEqual(once)
    expect(await plan([current, previous, previous])).toMatchObject({ count: 2, deload: true })
  })

  it('stores a coach decision log when applying a post-workout plan', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }
    await planAndApplyNextWorkout(client, {
      id: 'session-1',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      completedAt: '2026-06-08T12:00:00.000Z',
      exercises: [
        {
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          nextRecommendedWeight: 50,
          sets: [{ weight: 50, reps: 6, rpe: 8, completed: true }],
        },
      ],
    })

    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('insert into public.recommendations'),
      expect.arrayContaining(['vyacheslav', 'session-1', 'coach_decision_log']),
    )
  })

  it('Issue #299: recommendation body has no itemized composition, names the next program day, and excludes the just-finished workout', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }
    await planAndApplyNextWorkout(client, {
      id: 'session-299',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      completedAt: '2026-06-08T12:00:00.000Z',
      exercises: [
        {
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          nextRecommendedWeight: 50,
          sets: [{ weight: 50, reps: 6, rpe: 8, completed: true }],
        },
      ],
    })

    const recommendationCall = client.query.mock.calls.find(([sql]) => String(sql).includes('insert into public.recommendations'))
    const body = recommendationCall[1][2]

    // No itemized "NxM, W кг" composition — the cascade regenerator would
    // overwrite it, so it must not be presented as a promise to the user.
    expect(body).not.toMatch(/\d+×\d+\s*[–-]\s*\d+\s*,\s*\d+(?:\.\d+)?\s*кг/)
    // The anchor names the next program day: completed='day-a' → next='day-b'.
    expect(body).toContain('День B')
    // The anchor explicitly excludes the just-finished workout from the addressed target.
    expect(body).toContain('не к той, что вы только что выполнили')
  })

  it('Issue #137: coachState считается на дату следующей тренировки, а не на момент завершения текущей', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }
    await planAndApplyNextWorkout(client, {
      id: 'session-anchor',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      completedAt: '2026-06-08T12:00:00.000Z',
      exercises: [
        {
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          nextRecommendedWeight: 50,
          sets: [{ weight: 50, reps: 6, rpe: 8, completed: true }],
        },
      ],
    })

    const logCall = client.query.mock.calls.find(([, params]) => params?.includes('coach_decision_log'))
    const { inputs } = JSON.parse(logCall[1][4])
    // Якорь на completedAt давал бы 0 — только что отработанная группа выглядела
    // бы максимально уставшей на сессию, до которой ещё несколько дней отдыха.
    expect(inputs.coachState.daysSinceLastWorkout).toBeGreaterThan(0)
    expect(inputs.coachState.muscleGroups.chest.lastTrainedDaysAgo).toBeGreaterThan(0)
  })

  it('Issue #95: falls back to rules when LLM call exceeds timeout (12s)', async () => {
    // Enable LLM path
    vi.stubEnv('OPENAI_API_KEY', 'test-key')
    vi.stubEnv('OPENAI_BASE_URL', 'https://llm.example/v1')

    // Mock fetch that never resolves within test timeframe — AbortController
    // will abort it after LLM_TIMEOUT_MS (12s). Use fake timers to avoid
    // actually waiting 12s.
    // Issue #107: planAndApplyNextWorkout now also calls analyzeProgress
    // which makes its own LLM call. Both will timeout and fall back to rules.
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockImplementation((_url, opts) => {
      // Return a promise that never resolves on its own; the abort signal
      // will reject it.
      return new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted')
          err.name = 'AbortError'
          reject(err)
        })
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }
    const planPromise = planAndApplyNextWorkout(client, {
      id: 'session-timeout',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      completedAt: '2026-06-08T12:00:00.000Z',
      exercises: [
        {
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          nextRecommendedWeight: 50,
          sets: [{ weight: 50, reps: 6, rpe: 8, completed: true }],
        },
      ],
    })

    // Issue #107/#412: advance past BOTH timeouts — analyzeProgress (smart tier,
    // 12s) and requestLlmCoachPlan (mid, 12s, see #412). They run sequentially,
    // so 25s covers both (24s) with margin.
    await vi.advanceTimersByTimeAsync(25000)
    const result = await planPromise

    // LLM was called but timed out — we should get a rules-based plan back
    expect(fetchMock).toHaveBeenCalled()
    expect(result).not.toBeNull()
    // The plan came from rules, not LLM
    expect(result.source).toBe('rules')
    // Warning was logged about the fallback (unified llmClient message format)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('coachPlanningService LLM failed'),
      expect.any(String),
    )
    // Issue #426: the outcome event explains the fallback for the self-audit.
    expect(llmOutcomes(logSpy)).toContainEqual(
      expect.objectContaining({ caller: 'coachPlanningService', outcome: 'fallback', reason: 'timeout' }),
    )

    vi.useRealTimers()
    warn.mockRestore()
  })

  it('Issue #426: logs fallback/rejected_by_clamp when the clamp rejects the whole LLM plan', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key')
    vi.stubEnv('OPENAI_BASE_URL', 'https://llm.example/v1')

    let callCount = 0
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({
              summary: 'OK',
              plateaus: [], improvements: [], warnings: [], suggestions: [],
              exerciseFlags: [],
              globalFlags: { overtraining: false, recommendedDeload: false },
            }) } }],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({
            summary: 'LLM: изменить упражнение вне следующей тренировки',
            source: 'llm',
            changes: [{
              programExerciseId: 'pe-nonexistent',
              exerciseId: 'missing-row',
              exerciseName: 'Новая тяга',
              targetWeight: 45,
              setsCount: 3,
              repMin: 8,
              repMax: 10,
              restSeconds: 120,
              coachFocus: 'LLM',
            }],
            warnings: [],
          }) } }],
        }),
      })
    }))

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }
    const result = await planAndApplyNextWorkout(client, {
      id: 'session-rejected',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      completedAt: '2026-06-08T12:00:00.000Z',
      exercises: [
        {
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          nextRecommendedWeight: 50,
          sets: [{ weight: 50, reps: 6, rpe: 8, completed: true }],
        },
      ],
    })

    expect(result.source).toBe('rules')
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('insert into public.recommendations'),
      ['vyacheslav', 'session-rejected', 'exercise_library_suggestion', 'id:missing-row',
        JSON.stringify({ exerciseId: 'missing-row', exerciseName: 'Новая тяга', reason: 'LLM', path: 'post_workout_plan' })],
    )
    expect(llmOutcomes(logSpy)).toContainEqual(
      expect.objectContaining({ caller: 'coachPlanningService', outcome: 'fallback', reason: 'rejected_by_clamp' }),
    )
  })

  it('Issue #107: LLM plan is used when valid (not replaced by rules)', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key')
    vi.stubEnv('OPENAI_BASE_URL', 'https://llm.example/v1')

    // Mock analyzeProgress to return quickly (rules-based, no LLM)
    // by stubbing fetch: first call (analyzeProgress) returns empty analysis,
    // second call (coach plan) returns a valid LLM plan.
    let callCount = 0
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        // analyzeProgress LLM call — return minimal analysis
        return Promise.resolve({
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({
              summary: 'OK',
              plateaus: [], improvements: [], warnings: [], suggestions: [],
              exerciseFlags: [],
              globalFlags: { overtraining: false, recommendedDeload: false },
            }) } }],
          }),
        })
      }
      // LLM coach plan call — return a plan with source='llm'
      return Promise.resolve({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({
            summary: 'LLM план: увеличить вес тяги',
            source: 'llm',
            changes: [{
              programExerciseId: 'pe-row',
              targetWeight: 45,
              setsCount: 3,
              repMin: 8,
              repMax: 10,
              restSeconds: 120,
              todayGoal: '45×8/45×8/45×8',
              coachFocus: 'LLM: работаем на силу',
            }],
            warnings: [],
          }) } }],
        }),
      })
    }))

    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }
    const result = await planAndApplyNextWorkout(client, {
      id: 'session-llm',
      userId: 'vyacheslav',
      workoutDayId: 'day-a',
      completedAt: '2026-06-08T12:00:00.000Z',
      exercises: [
        {
          exerciseId: 'bench-press',
          exerciseName: 'Жим лёжа',
          nextRecommendedWeight: 52.5,
          sets: [{ weight: 50, reps: 6, rpe: 8, completed: true }],
        },
      ],
    })

    // LLM plan should be used — source='llm', not 'rules'
    expect(result).not.toBeNull()
    expect(result.source).toBe('llm')
    expect(result.changes.length).toBeGreaterThan(0)
    // The LLM-specified weight should be used (after clamping)
    expect(result.changes[0].targetWeight).toBe(45)
    expect(result.changes[0].coachFocus).toContain('LLM')
  })
})
