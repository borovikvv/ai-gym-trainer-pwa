import type { ActiveWorkoutDraft } from '../hooks/useProgramData'

const activeKey = 'ai-gym-trainer:v0.1:active-draft'
const byUser = (user: string) => `${activeKey}:user:${user}`
const byId = (id: string) => `${activeKey}:session:${id}`
export const draftId = (draft: ActiveWorkoutDraft) => `${draft.userId}:${draft.workoutDayId}`

function read(key: string) {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const draft = JSON.parse(raw) as ActiveWorkoutDraft
    if (!draft.userId || !draft.workoutDayId || !draft.logs) return null
    return {
      ...draft,
      activeExerciseIndex: Number(draft.activeExerciseIndex) || 0,
      exercises: Array.isArray(draft.exercises) ? draft.exercises : undefined,
      savedAt: draft.savedAt ?? new Date(0).toISOString(),
    }
  } catch {
    return null
  }
}

export function closedAt(id: string) {
  try { return Number(localStorage.getItem(`${byId(id)}:closed`)) || 0 } catch { return 0 }
}

export function loadActiveWorkoutDraft(user?: string, day?: string): ActiveWorkoutDraft | null {
  try {
    const id = user && day ? `${user}:${day}` : user && localStorage.getItem(byUser(user))
    // Старый общий ключ остаётся читаемым при обновлении приложения.
    const draft = (id && read(byId(id))) || read(activeKey)
    if (!draft || (user && draft.userId !== user) || (day && draft.workoutDayId !== day)) return null
    const closed = closedAt(draftId(draft))
    return closed && Date.parse(draft.savedAt) <= closed ? null : draft
  } catch {
    return null
  }
}

export function saveActiveWorkoutDraft(draft: ActiveWorkoutDraft & { id?: string }) {
  const id = draftId(draft)
  const raw = JSON.stringify(draft)
  localStorage.setItem(byId(id), raw)
  localStorage.setItem(byUser(draft.userId), id)
  localStorage.setItem(activeKey, raw)
}

export function clearLocalActiveWorkoutDraft(id: string, at: number) {
  const active = read(activeKey)
  const draft = read(byId(id)) ?? active
  localStorage.setItem(`${byId(id)}:closed`, String(Math.max(closedAt(id), at)))
  localStorage.removeItem(byId(id))
  if (active && draftId(active) === id) localStorage.removeItem(activeKey)
  if (draft && localStorage.getItem(byUser(draft.userId)) === id) localStorage.removeItem(byUser(draft.userId))
}
