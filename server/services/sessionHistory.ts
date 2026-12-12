import type { WorkoutHistoryEntry } from '../../shared/types.js'

// История на момент выполнения. После COMMIT текущая сессия уже может быть
// в БД, а при поздней синхронизации там бывают и более поздние сессии.
export function historyAtCompletion(current: WorkoutHistoryEntry, rows: WorkoutHistoryEntry[]) {
  const cutoff = Date.parse(current.completedAt)
  const seen = new Set([current.id])
  const prior = rows.filter(row => {
    if (seen.has(row.id) || !(Date.parse(row.completedAt) < cutoff)) return false
    seen.add(row.id)
    return true
  }).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
  return [current, ...prior]
}
