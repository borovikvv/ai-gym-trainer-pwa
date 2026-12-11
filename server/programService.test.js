import { describe, expect, it, vi } from 'vitest'
import { computeCoachState } from './coachState.js'
import {
  loadProgramData,
  loadPullUpEligibility,
  loadRecentHistory,
  updateProgramExercise,
} from './services/programService.js'
import { dateToDateOnly, endOfWeek, startOfWeek } from './utils.js'
import { buildWeeklyMuscleFacts, buildWeeklyVolumeStatus } from './weeklyVolumeTargets.js'
import { orderPatternByWeeklyDeficit } from './workoutPatternRotation.js'

describe('loadPullUpEligibility (#486)', () => {
  const assisted = (hasZero) => ({ exercise_id: 'assisted-pull-up', has_zero: hasZero })
  const pullUp = { exercise_id: 'pull-up-extra-42', has_zero: true }
  const replaced = { exercise_id: 'assisted-pull-up-replacement-42-heavy', has_zero: true }

  it.each([
    ['старый ноль с суффиксом замены', [replaced], true, true],
    ['возврат к помощи после нуля', [assisted(false), replaced], true, false],
    ['только подтягивания со своим весом', [pullUp], true, false],
    ['гравитрон без нулевого подхода', [assisted(false)], false, false],
    ['похожий ID другого упражнения', [{ exercise_id: 'pull-up-machine', has_zero: true }], false, false],
    ['нет истории', [], false, false],
  ])('%s', async (_, rows, hasPullUpBaseline, assistedGraduated) => {
    const client = { query: vi.fn().mockResolvedValue({ rows, rowCount: rows.length }) }

    await expect(loadPullUpEligibility(client, 'athlete')).resolves.toEqual({
      hasPullUpBaseline,
      assistedGraduated,
    })
  })

  it('читает подходы одного пользователя одним запросом', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }

    await loadPullUpEligibility(client, 'athlete')

    expect(client.query).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('where s.user_id = $1'),
      ['athlete', ['assisted-pull-up', 'pull-up'], ['assisted-pull-up-%', 'pull-up-%']],
    )
    const [[sql]] = client.query.mock.calls
    expect(sql).toContain('w.user_id = s.user_id')
  })
})

describe('loadRecentHistory — группы упражнений для недельного объёма (#484)', () => {
  it('французский жим с суффиксом замены идёт в руки, грудь остаётся в первых пяти слотах', async () => {
    const userId = 'athlete'
    const now = endOfWeek(new Date())
    const session = (id, daysAgo) => ({
      id,
      user_id: userId,
      completed_at: new Date(now.getTime() - daysAgo * 86_400_000),
      total_volume: 0,
    })
    const sessions = [session('newer', 3), session('older', 5)]
    const skullCrusherId = 'skull-crusher-replacement-42-heavy'
    const completedSets = (sessionId, id, name, count) => Array.from({ length: count }, (_, index) => ({
      session_id: sessionId,
      exercise_id: id,
      exercise_name: name,
      set_index: index + 1,
      weight: 20,
      reps: 8,
      rpe: 7,
      completed: true,
    }))
    const sets = [
      ...completedSets('older', 'bench-press', 'Жим лёжа', 3),
      ...completedSets('older', skullCrusherId, 'Французский жим лёжа', 3),
      ...completedSets('newer', 'push-up', 'Отжимания', 2),
      ...completedSets('newer', 'custom-pulldown', 'Тяга верхнего блока', 1),
    ]
    const library = [
      { id: 'bench-press', muscle_group: 'Грудь' },
      { id: 'push-up', muscle_group: 'Грудь' },
      { id: 'skull-crusher', muscle_group: 'Руки · трицепс' },
    ]
    const result = (rows) => ({ rows, rowCount: rows.length })
    const client = {
      query: vi.fn(async (sql, params) => {
        if (sql.includes('from public.workout_sessions')) return result(sessions)
        if (sql.includes('from public.workout_sets')) return result(sets)
        if (sql.includes('from public.exercise_library')) return result(library.filter((row) => params[0].includes(row.id)))
        return result([])
      }),
    }

    const history = await loadRecentHistory(client, userId)
    const facts = buildWeeklyMuscleFacts(history, dateToDateOnly(startOfWeek(now)), dateToDateOnly(now))
    const volume = buildWeeklyVolumeStatus({ chest: { targetSets: 8 } }, facts)

    expect(volume.chest).toMatchObject({ actualSets: 5, remainingSets: 3 })
    expect(facts.arms.sets).toBe(3)
    expect(facts.back.sets).toBe(1)
    expect(computeCoachState({ history, now }).volumeSnapshots.chest.weeklySets).toBe(5)
    const pattern = orderPatternByWeeklyDeficit(['chest', 'legs', 'back', 'arms', 'shoulders', 'core'], volume)
    expect(pattern.slice(0, 5)).toContain('chest')
    expect(history[1].exercises).toContainEqual(expect.objectContaining({
      exerciseId: skullCrusherId,
      muscleGroup: 'Руки · трицепс',
    }))
    expect(client.query.mock.calls.filter(([sql]) => sql.includes('from public.exercise_library'))).toHaveLength(1)
  })
})

// Issue #316: GET /program-data отдавал программы и профили всех пользователей
// без фильтра. Теперь сервис принимает allowlist и передаёт его во все
// пользовательские запросы; exercise_library остаётся общим каталогом.
describe('loadProgramData — фильтрация по allowlist (#316)', () => {
  it('передаёт allowedUserIds первым bind-параметром во все 4 пользовательских запроса', async () => {
    const allowedUserIds = ['vyacheslav', 'oleg']
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }

    await loadProgramData(client, allowedUserIds)

    const calls = client.query.mock.calls
    const appUsers = calls.find(([text]) => text.includes('from public.app_users'))
    const userProfiles = calls.find(([text]) => text.includes('from public.user_profiles'))
    const programDays = calls.find(([text]) => text.includes('from public.program_days'))
    const programExercises = calls.find(([text]) => text.includes('from public.program_exercises'))
    const exerciseLibrary = calls.find(([text]) => text.includes('from public.exercise_library'))

    expect(appUsers).toBeDefined()
    expect(appUsers[1]).toEqual([allowedUserIds])

    expect(userProfiles).toBeDefined()
    expect(userProfiles[1]).toEqual([allowedUserIds])

    expect(programDays).toBeDefined()
    expect(programDays[1]).toEqual([allowedUserIds])

    expect(programExercises).toBeDefined()
    expect(programExercises[1]).toEqual([allowedUserIds])

    expect(exerciseLibrary).toBeDefined()
    expect(exerciseLibrary[1]).toBeUndefined()
  })
})

// Issue #316: PATCH /program-exercises/:id уже проверял владельца в сервисе —
// здесь тесты закрывают этот пробел.
describe('updateProgramExercise — владелец строки (#316)', () => {
  const fields = { setsCount: 3, repMin: 8, repMax: 10, targetWeight: 50, weightStep: 2.5, restSeconds: 90 }

  it('возвращает null, когда упражнение не существует', async () => {
    const client = {
      query: vi.fn().mockImplementation(async (text) => {
        if (text.includes('where pe.id = $1')) return { rows: [], rowCount: 0 }
        return { rows: [], rowCount: 0 }
      }),
    }

    const result = await updateProgramExercise(client, { id: 'missing', ...fields })

    expect(result).toBeNull()
  })

  it('rejects с 403, когда владелец упражнения вне allowlist, update не вызывается', async () => {
    const client = {
      query: vi.fn().mockImplementation(async (text) => {
        if (text.includes('where pe.id = $1')) return { rows: [{ user_id: 'hacker' }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }),
    }

    await expect(updateProgramExercise(client, { id: 'pe-1', ...fields })).rejects.toMatchObject({ statusCode: 403 })
    expect(client.query.mock.calls.some(([text]) => text.includes('update public.program_exercises'))).toBe(false)
  })

  it('обновляет и возвращает id, когда владелец в allowlist', async () => {
    const client = {
      query: vi.fn().mockImplementation(async (text) => {
        if (text.includes('where pe.id = $1')) return { rows: [{ user_id: 'oleg' }], rowCount: 1 }
        if (text.includes('update public.program_exercises')) return { rows: [{ id: 'pe-1' }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }),
    }

    const result = await updateProgramExercise(client, { id: 'pe-1', ...fields })

    expect(result).toEqual({ id: 'pe-1' })
    const updateCall = client.query.mock.calls.find(([text]) => text.includes('update public.program_exercises'))
    expect(updateCall[1][0]).toBe('pe-1')
  })
})

// Issue #420: applyAdjustVolumeChange/revertProgramChangeAction вызывают
// updateProgramExercise только с { id, setsCount }. Без coalesce UPDATE писал
// бы NULL в not null rep_min/rep_max и ронял весь недельный обзор на реальной
// Postgres-схеме. Тест идёт через настоящую функцию, а не мок.
describe('updateProgramExercise — частичное обновление не затирает NOT NULL колонки (#420)', () => {
  it('с одними id/setsCount UPDATE использует coalesce для остальных колонок', async () => {
    const client = {
      query: vi.fn().mockImplementation(async (text) => {
        if (text.includes('where pe.id = $1')) return { rows: [{ user_id: 'oleg' }], rowCount: 1 }
        if (text.includes('update public.program_exercises')) return { rows: [{ id: 'pe-1' }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }),
    }

    const result = await updateProgramExercise(client, { id: 'pe-1', setsCount: 4 })

    expect(result).toEqual({ id: 'pe-1' })
    const [sql, params] = client.query.mock.calls.find(([text]) => text.includes('update public.program_exercises'))
    for (const column of ['sets_count', 'rep_min', 'rep_max', 'target_weight', 'weight_step', 'rest_seconds', 'coach_focus']) {
      expect(sql).toMatch(new RegExp(`${column}\\s*=\\s*coalesce\\(`, 'i'))
    }
    expect(params[0]).toBe('pe-1')
    expect(params[1]).toBe(4)
  })
})

// Issue #442: swap_exercise меняет само упражнение слота и цель дня. Новые
// колонки тоже идут через coalesce — старые вызовы (adjust_volume) их не
// передают и не затирают.
describe('updateProgramExercise — замена упражнения (#442)', () => {
  it('с exerciseId и todayGoal UPDATE пишет exercise_id и today_goal, остальное coalesce', async () => {
    const client = {
      query: vi.fn().mockImplementation(async (text) => {
        if (text.includes('where pe.id = $1')) return { rows: [{ user_id: 'oleg' }], rowCount: 1 }
        if (text.includes('update public.program_exercises')) return { rows: [{ id: 'pe-1' }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }),
    }

    const result = await updateProgramExercise(client, {
      id: 'pe-1',
      exerciseId: 'bench-dumbbell',
      setsCount: 3,
      repMin: 8,
      repMax: 12,
      targetWeight: 30,
      weightStep: 2.5,
      restSeconds: 90,
      todayGoal: '30×8/30×8/30×8',
    })

    expect(result).toEqual({ id: 'pe-1' })
    const [sql, params] = client.query.mock.calls.find(([text]) => text.includes('update public.program_exercises'))
    for (const column of ['exercise_id', 'today_goal']) {
      expect(sql).toMatch(new RegExp(`${column}\\s*=\\s*coalesce\\(`, 'i'))
    }
    expect(params[0]).toBe('pe-1')
    expect(params[8]).toBe('bench-dumbbell')
    expect(params[9]).toBe('30×8/30×8/30×8')
  })
})
