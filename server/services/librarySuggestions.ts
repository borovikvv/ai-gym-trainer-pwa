import type { ExerciseRef } from '../../shared/types.js'
import type { LibrarySuggestion, LibrarySuggestionPath, LibrarySuggestionSummary } from '../../shared/librarySuggestions.js'
import { logActivity } from '../activityLog.js'
import { nonFatal, type DbClient } from '../dbClient.js'

const TYPE = 'exercise_library_suggestion'
const clean = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : ''
const normalize = (value: string) => value.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim()

export function isLibraryName(name: unknown, library: ExerciseRef[]): boolean {
  const key = normalize(clean(name, 160))
  return !!key && library.some((exercise) => normalize(exercise.name ?? '') === key)
}

export function makeLibrarySuggestion(path: LibrarySuggestionPath, raw: {
  exerciseId?: unknown; exerciseName?: unknown; reason?: unknown
}): LibrarySuggestion | null {
  const exerciseId = clean(raw.exerciseId, 160) || null
  const exerciseName = clean(raw.exerciseName, 160) || null
  if (!exerciseId && !exerciseName) return null
  return { exerciseId, exerciseName, reason: clean(raw.reason, 240), path }
}

function suggestionKey(suggestion: LibrarySuggestion): string {
  return suggestion.exerciseId ? `id:${normalize(suggestion.exerciseId)}` : `name:${normalize(suggestion.exerciseName ?? '')}`
}

// Both LLM paths use the same event and persisted recommendation. Count a
// repeated proposal once per decision, not once for every duplicate action.
export async function recordExerciseLibrarySuggestions(
  client: DbClient, userId: string, suggestions: LibrarySuggestion[], sessionId: string | null = null,
): Promise<void> {
  const unique = new Map(suggestions.map((suggestion) => [suggestionKey(suggestion), suggestion]))
  if (!unique.size) return
  for (const suggestion of unique.values()) logActivity('coach.library_suggestion', { userId, ...suggestion })
  await nonFatal(client, 'librarySuggestions', async () => {
    for (const [key, suggestion] of unique) {
      await client.query(
        `insert into public.recommendations (user_id, session_id, recommendation_type, title, body, source)
         values ($1,$2,$3,$4,$5,'llm')`,
        [userId, sessionId, TYPE, key, JSON.stringify(suggestion)],
      )
    }
  }, undefined)
}

export async function loadExerciseLibrarySuggestions(
  client: DbClient, userId: string, library: ExerciseRef[],
): Promise<LibrarySuggestionSummary[]> {
  const result = await client.query(
    `select title as key, count(*)::int as count, min(created_at) as first_seen, max(created_at) as last_seen,
            (array_agg(body order by created_at desc, id desc))[1] as body
     from public.recommendations
     where user_id = $1 and recommendation_type = $2
     group by title
     order by count(*) desc, max(created_at) desc`,
    [userId, TYPE],
  )
  const summaries: LibrarySuggestionSummary[] = []
  for (const row of result.rows) {
    try {
      const raw = JSON.parse(String(row.body))
      if (raw.path !== 'live_strategy' && raw.path !== 'post_workout_plan') continue
      const suggestion = makeLibrarySuggestion(raw.path, raw)
      if (!suggestion || library.some((exercise) => exercise.id === suggestion.exerciseId) ||
          isLibraryName(suggestion.exerciseName, library)) continue
      const count = Number(row.count)
      if (!Number.isInteger(count) || count < 1) continue
      summaries.push({
        ...suggestion, key: String(row.key), count,
        firstSeen: new Date(String(row.first_seen)).toISOString(),
        lastSeen: new Date(String(row.last_seen)).toISOString(),
      })
    } catch { /* Skip malformed legacy rows without hiding valid suggestions. */ }
    if (summaries.length === 20) break
  }
  return summaries
}
