import { describe, expect, it, vi } from 'vitest'
import { loadExerciseLibrarySuggestions, makeLibrarySuggestion, recordExerciseLibrarySuggestions } from './services/librarySuggestions.js'

describe('exercise library suggestions (#530)', () => {
  it('deduplicates within a decision and writes structured log and durable recommendation', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }
      const suggestion = makeLibrarySuggestion('live_strategy', { exerciseId: 'missing', exerciseName: 'Новый жим', reason: 'смена нагрузки' })
      await recordExerciseLibrarySuggestions(client, 'oleg', [suggestion, suggestion])
      const inserts = client.query.mock.calls.filter(([sql]) => sql.includes('insert into public.recommendations'))
      expect(inserts).toHaveLength(1)
      expect(inserts[0][1]).toEqual(['oleg', null, 'exercise_library_suggestion', 'id:missing', JSON.stringify(suggestion)])
      const events = spy.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('TRAINER_EVENT ')).map((line) => JSON.parse(line.slice(14)))
      expect(events).toEqual([expect.objectContaining({ event: 'coach.library_suggestion', userId: 'oleg', ts: expect.any(String), ...suggestion })])
    } finally { spy.mockRestore() }
  })

  it('queries per-user aggregates and suppresses exercises now in the library', async () => {
    const date = '2026-12-27T12:00:00.000Z'
    const row = (key, exerciseId, exerciseName, count) => ({
      key, count, first_seen: date, last_seen: date,
      body: JSON.stringify({ exerciseId, exerciseName, reason: 'reason', path: 'live_strategy' }),
    })
    const client = { query: vi.fn().mockResolvedValue({ rows: [
      row('id:missing', 'missing', 'Новый жим', 3),
      row('id:known', 'known', null, 2),
      row('name:тяга', null, '  ТЯГА  ', 1),
      { key: 'malformed', body: 'not json' },
    ] }) }
    const result = await loadExerciseLibrarySuggestions(client, 'oleg', [{ id: 'known', name: 'Тяга' }])
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('where user_id = $1 and recommendation_type = $2'), ['oleg', 'exercise_library_suggestion'])
    expect(result).toEqual([expect.objectContaining({ key: 'id:missing', count: 3, firstSeen: date, lastSeen: date })])
  })
})
