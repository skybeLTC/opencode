import { AsyncLocalStorage } from "node:async_hooks"
import { Context, Effect } from "effect"
import type { SqlClient } from "effect/sql"

/** Attach only to a locally owned database. The storage provider owns borrowed clients. */
export interface TransactionLease {
  readonly current: () => boolean
  readonly wait: () => Promise<void>
}

export const transactionLease = Effect.fnUntraced(function* (client: SqlClient.SqlClient) {
  const local = new AsyncLocalStorage<object | undefined>()
  const active = new Set<object>()
  let drained: PromiseWithResolvers<void> | undefined
  const wait = () => {
    if (!active.size) return Promise.resolve()
    drained ??= Promise.withResolvers<void>()
    return drained.promise
  }
  let closing = false
  const original = client.withTransaction
  const current = () => {
    const token = local.getStore()
    return token !== undefined && active.has(token)
  }
  const guarded: typeof original = (body) => Effect.uninterruptibleMask((restore) =>
    Effect.withFiber((fiber) => {
      if (Context.getOrUndefined(fiber.context, client.transactionService)) return restore(original(body))
      if (closing) return Effect.die(new Error("Database is closing"))
      const previous = local.getStore()
      const token = {}
      active.add(token)
      return Effect.gen(function* () {
        // Yield before entering so the fiber resumes in its own async resource, not its caller's.
        yield* Effect.yieldNow
        local.enterWith(token)
        return yield* restore(original(body))
      }).pipe(Effect.ensuring(Effect.sync(() => {
        local.enterWith(previous)
        active.delete(token)
        if (!active.size) {
          drained?.resolve()
          drained = undefined
        }
      })))
    }),
  )
  yield* Effect.addFinalizer(() => Effect.gen(function* () {
    closing = true
    if (active.size) yield* Effect.promise(wait)
    local.disable()
  }))
  return () => {
    Object.assign(client, { withTransaction: guarded })
    return { current, wait }
  }
})
