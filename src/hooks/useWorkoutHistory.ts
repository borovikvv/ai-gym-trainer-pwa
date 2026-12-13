import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkoutHistoryEntry, WorkoutSync } from '../../shared/types'
import { isWorkoutApiConfigured, loadWorkoutHistoryFromApi, saveWorkoutEntryToApi, WorkoutSaveError } from '../data/workoutApi'
import { loadWorkoutHistoryFromSupabase } from '../data/workoutRepository'
import { mergeRemoteHistory, syncAfterFailure, unconfirmed } from '../domain/workoutSync'
import { enqueueRequest, loadQueuedWorkouts, removeQueuedWorkout } from '../lib/offlineQueue'
import { isSupabaseConfigured, getSupabaseClient } from '../lib/supabaseClient'

export const WORKOUT_HISTORY_STORAGE_KEY = 'ai-gym-trainer:v0.1:history'
type History = WorkoutHistoryEntry[]

export function loadHistory(): History {
  try {
    const raw = window.localStorage.getItem(WORKOUT_HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function saveHistory(history: History) {
  window.localStorage.setItem(WORKOUT_HISTORY_STORAGE_KEY, JSON.stringify(history))
}

export function failureStatus(error: unknown): WorkoutSync {
  return error instanceof WorkoutSaveError ? syncAfterFailure(error.status, error.retryAfter) : syncAfterFailure()
}

export async function queueWorkout(entry: WorkoutHistoryEntry, sync: WorkoutSync): Promise<WorkoutHistoryEntry> {
  try {
    await enqueueRequest({ ...entry, sync })
    return { ...entry, sync }
  } catch {
    return { ...entry, sync: { ...sync, state: 'local' } }
  }
}

export function useWorkoutHistory(notify: (message: string) => void) {
  const [history, setHistory] = useState(loadHistory)
  const current = useRef(history)
  const inFlight = useRef(new Set<string>())
  const [ready, setReady] = useState(false)
  const [online, setOnline] = useState(navigator.onLine)

  // Обновляем последний снимок, даже если между отправкой и ответом
  // успела сохраниться другая тренировка. Побочные эффекты вне React updater.
  const updateHistory = useCallback((update: (previous: History) => History, requireStorage = false) => {
    const previous = current.current
    const next = update(previous)
    try { saveHistory(next) } catch {
      if (requireStorage) return false
    }
    current.current = next
    setHistory(next)
    const confirmed = new Set(next.filter(item => item.sync?.state === 'confirmed').map(item => item.id))
    for (const entry of previous) {
      if (unconfirmed(entry) && confirmed.has(entry.id)) void removeQueuedWorkout(entry.id).catch(() => undefined)
    }
    return true
  }, [])

  const retryWorkout = useCallback(async (id: string, manual = true) => {
    const entry = current.current.find(item => item.id === id)
    if (!entry?.sync || !unconfirmed(entry) || inFlight.current.has(id)) return
    if (!isWorkoutApiConfigured) {
      if (manual) notify('Сервер не настроен. Тренировка осталась на устройстве.')
      return
    }
    if (!navigator.onLine) {
      if (manual) notify('Нет связи. Тренировка осталась на устройстве.')
      return
    }
    const { state, retryAt, respectDelay } = entry.sync
    if (!manual && state !== 'pending' && state !== 'auth') return
    if (respectDelay && retryAt && Date.now() < retryAt) {
      if (manual) notify(`Повторная отправка доступна с ${new Date(retryAt).toLocaleTimeString('ru-RU')}.`)
      return
    }
    inFlight.current.add(id)
    try {
      let result: WorkoutHistoryEntry
      try {
        const response = await saveWorkoutEntryToApi(entry)
        result = { ...entry, debrief: response?.debrief ?? entry.debrief, sync: { state: 'confirmed' } }
      } catch (error) {
        if (!current.current.includes(entry)) return
        result = await queueWorkout(entry, failureStatus(error))
      }
      if (!current.current.includes(entry)) return
      updateHistory(items => items.map(item => item === entry ? result : item))
      if (result.sync?.state === 'confirmed') notify('Тренировка сохранена на сервере')
    } finally {
      inFlight.current.delete(id)
    }
  }, [notify, updateHistory])

  useEffect(() => {
    let cancelled = false
    async function load() {
      if (!isWorkoutApiConfigured) {
        if (!isSupabaseConfigured) return
        const client = await getSupabaseClient()
        if (!client) throw new Error('Supabase client unavailable')
        const rows = await loadWorkoutHistoryFromSupabase(client)
        if (!cancelled) updateHistory(() => rows)
        return
      }
      const queued = await loadQueuedWorkouts().catch(() => [])
      if (cancelled) return
      if (queued.length) {
        updateHistory(items => {
          const byId = new Map(items.map(item => [item.id, item]))
          for (const entry of queued) {
            const local = byId.get(entry.id)
            if (!local?.sync || Date.parse(entry.completedAt) > Date.parse(local.completedAt)) {
              byId.set(entry.id, entry)
            }
          }
          return [...byId.values()].sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
        })
      }
      // Сначала проверяем, не принял ли сервер POST с потерянным ответом.
      if (navigator.onLine) {
        const before = current.current
        const remote = await loadWorkoutHistoryFromApi()
        if (!cancelled) updateHistory(items => mergeRemoteHistory(remote, items, before))
      }
    }
    void load().catch(() => {
      if (!cancelled) notify('База недоступна, работаем локально')
    }).finally(() => {
      if (!cancelled && isWorkoutApiConfigured) setReady(true)
    })
    return () => { cancelled = true }
  }, [notify, updateHistory])

  useEffect(() => {
    if (!ready) return
    const replay = (event?: Event) => {
      setOnline(navigator.onLine)
      for (const entry of current.current) {
        if (event?.type === 'focus' && entry.sync?.state !== 'auth') continue
        if (unconfirmed(entry)) void retryWorkout(entry.id, false)
      }
    }
    const offline = () => setOnline(false)
    replay()
    window.addEventListener('online', replay)
    window.addEventListener('offline', offline)
    window.addEventListener('focus', replay)
    return () => {
      window.removeEventListener('online', replay)
      window.removeEventListener('offline', offline)
      window.removeEventListener('focus', replay)
    }
  }, [ready, retryWorkout])

  useEffect(() => {
    if (!ready || !online) return
    const pending = history.filter(entry => entry.sync?.state === 'pending' && entry.sync.retryAt)
    if (!pending.length) return
    const next = Math.min(...pending.map(entry => entry.sync?.retryAt ?? 0))
    // Старый таймер не должен перезапускать уже отклонённую запись или 401.
    let timer: number
    function schedule() {
      timer = window.setTimeout(() => {
        if (Date.now() < next) return schedule()
        for (const entry of pending) {
          if (current.current.includes(entry) && (entry.sync?.retryAt ?? 0) <= Date.now()) {
            void retryWorkout(entry.id, false)
          }
        }
      }, Math.min(2_147_483_647, Math.max(0, next - Date.now())))
    }
    schedule()
    return () => window.clearTimeout(timer)
  }, [history, online, ready, retryWorkout])

  return { history, updateHistory, retryWorkout }
}
