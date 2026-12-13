import type { ExercisePlan } from '../../shared/types'
import type { ExerciseLog, WorkoutHistoryEntry } from '../domain/workoutHistory'
import type { WorkoutDebrief } from '../domain/workoutDebrief'
import { mapSupabaseWorkoutRows, type SupabaseWorkoutRow } from './workoutRepository'
import { apiFetch } from './apiAuth'

const apiBaseUrl = import.meta.env.MODE === 'test' ? undefined : (import.meta.env.VITE_API_BASE_URL as string | undefined)

export const isWorkoutApiConfigured = Boolean(apiBaseUrl)

export type WorkoutDraftPayload = {
  id: string
  userId: string
  workoutDayId: string
  activeExerciseIndex: number
  logs: Record<string, ExerciseLog>
  // Issue #242: состав дня сессии (extra/replacement упражнения). Сервер
  // хранит черновик целиком в payload jsonb и разворачивает его при чтении,
  // поэтому поле доезжает без миграции и правок API.
  exercises?: ExercisePlan[]
  savedAt: string
}

export async function loadWorkoutHistoryFromApi(): Promise<WorkoutHistoryEntry[]> {
  if (!apiBaseUrl) return []
  const response = await apiFetch(`${apiBaseUrl}/api/workout-history`)
  if (!response.ok) throw new Error(`API load failed: ${response.status}`)
  const rows = (await response.json()) as SupabaseWorkoutRow[]
  return mapSupabaseWorkoutRows(rows)
}

export type CoachPlanResponse = {
  source: 'llm' | 'rules'
  summary: string
  nextWorkoutDayId: string | null
}

export type WorkoutSaveResponse = {
  coachPlan: CoachPlanResponse | null
  debrief: WorkoutDebrief | null
}

// Issue #465: код ответа нужен вызывающему, чтобы отличить «сервер отверг
// запись» (4xx) от «не дошло» (сеть/5xx). По образцу ProgramLoadError.
export class WorkoutSaveError extends Error {
  status: number

  retryAfter?: string | null

  constructor(status: number, body: string, retryAfter?: string | null) {
    super(`API save failed: ${status} ${body}`)
    this.status = status
    this.retryAfter = retryAfter
  }
}

export async function saveWorkoutEntryToApi(entry: WorkoutHistoryEntry): Promise<WorkoutSaveResponse | null> {
  if (!apiBaseUrl) return null
  const response = await apiFetch(`${apiBaseUrl}/api/workout-history`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...entry, sync: undefined }),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new WorkoutSaveError(response.status, body, response.headers?.get('Retry-After'))
  }
  // Успешный статус уже подтверждает запись. Потеря тела с итогом
  // не должна поставить подтверждённую тренировку в очередь повторно.
  const body = await response.json().catch(() => null) as Partial<WorkoutSaveResponse> | null
  return { coachPlan: body?.coachPlan ?? null, debrief: body?.debrief ?? null }
}

export async function saveWorkoutDraftToApi(draft: WorkoutDraftPayload): Promise<void> {
  if (!apiBaseUrl) return
  const response = await apiFetch(`${apiBaseUrl}/api/workout-drafts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft),
  })
  if (!response.ok) {
    const body = await response.text()
    throw new Error(`API draft save failed: ${response.status} ${body}`)
  }
}

export async function loadActiveWorkoutDraftFromApi(userId: string, day?: string): Promise<WorkoutDraftPayload | { closedAt: string } | null> {
  if (!apiBaseUrl) return null
  const params = new URLSearchParams({ userId })
  if (day) params.set('workoutDayId', day)
  const response = await apiFetch(`${apiBaseUrl}/api/workout-drafts/active?${params}`)
  if (!response.ok) throw new Error(`API draft load failed: ${response.status}`)
  const body = (await response.json()) as { draft?: WorkoutDraftPayload | null; closedAt?: string }
  if (body.closedAt) return { closedAt: body.closedAt }
  return body.draft ?? null
}

export async function clearWorkoutDraftFromApi(draftId: string, closedAt: string): Promise<void> {
  if (!apiBaseUrl) return
  const response = await apiFetch(`${apiBaseUrl}/api/workout-drafts/${encodeURIComponent(draftId)}?closedAt=${encodeURIComponent(closedAt)}`, { method: 'DELETE' })
  if (!response.ok) {
    const body = await response.text()
    throw new Error(`API draft clear failed: ${response.status} ${body}`)
  }
}
