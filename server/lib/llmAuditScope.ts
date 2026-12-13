import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

// До сохранения ID сессии ещё нет. Для совета используем точную метку
// выполненного подхода (#165). В журнал попадает только отпечаток ключа.
export const llmAuditScope = new AsyncLocalStorage<string | undefined>()

function reference(parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function sessionRef(userId: string, sessionId?: string) {
  return userId && sessionId ? reference([userId, sessionId]) : undefined
}

export function setRef(userId: string, exerciseId: string, performedAt?: string) {
  if (!userId || !exerciseId || typeof performedAt !== 'string' || !Number.isFinite(Date.parse(performedAt))) return
  return reference([userId, exerciseId, new Date(performedAt).toISOString()])
}
