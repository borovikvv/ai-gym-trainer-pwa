import type { WorkoutHistoryEntry, WorkoutSync } from '../../shared/types'

export function syncAfterFailure(status?: number, retryAfter?: string | null): WorkoutSync {
  if (status === 401) return { state: 'auth', status }
  if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return { state: 'rejected', status }
  }
  const now = Date.now()
  const delay = retryAfter?.trim()
  const until = delay && /^\d+$/.test(delay) ? now + Number(delay) * 1000 : Date.parse(delay ?? '')
  const serverDelay = Number.isFinite(until) && until > now
  return {
    state: 'pending', status,
    retryAt: serverDelay ? until : now + 60_000,
    respectDelay: serverDelay || status === 429,
  }
}

export function unconfirmed(entry: WorkoutHistoryEntry) {
  return !!entry.sync && entry.sync.state !== 'confirmed'
}

export function mergeRemoteHistory(remote: WorkoutHistoryEntry[], local: WorkoutHistoryEntry[], before = local) {
  const entries = new Map<string, WorkoutHistoryEntry>()
  const snapshot = new Set(before)
  for (const entry of local) {
    if (unconfirmed(entry) || !snapshot.has(entry)) entries.set(entry.id, entry)
  }
  for (const entry of remote) {
    // ID общий для дня (#421). Старая версия с сервера не подтверждает
    // подходы, добавленные позже на устройстве.
    const pending = entries.get(entry.id)
    if (pending && Date.parse(pending.completedAt) > Date.parse(entry.completedAt)) continue
    entries.set(entry.id, { ...entry, sync: { state: 'confirmed' } })
  }
  return [...entries.values()].sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
}

export function syncLabel(sync: WorkoutSync) {
  switch (sync.state) {
    case 'confirmed': return 'Сохранено на сервере'
    case 'pending': return 'Ожидает отправки'
    case 'auth': return 'Нужно войти снова'
    case 'rejected': return `Сервер отклонил запись (HTTP ${sync.status})`
    case 'local': return 'Только на устройстве · повторите отправку'
  }
}
