export * as CodexAliasNamespace from "./codex-alias-namespace.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Scope, Semaphore } from "effect"

type Occupied = (id: string, aliases: ReadonlySet<string>) => boolean
type Names = { readonly revision: () => number; readonly occupied: Occupied }

/** Wrap just the write, after authorization and before publishing. */
export type Admission<E> = <A, Failure, R>(write: Effect.Effect<A, Failure, R>) => Effect.Effect<A, E | Failure, R>

export class Service extends Context.Service<Service, {
  readonly track: (names: Names) => Effect.Effect<void, never, Scope.Scope>
  readonly occupied: Occupied
  readonly beginCommit: Effect.Effect<void, never, Scope.Scope>
  readonly dispatchFence: Effect.Effect<() => boolean>
  readonly read: <A, E, R>(read: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly project: <A, E, R, B>(read: Effect.Effect<A, E, R>, apply: (value: A) => B) => Effect.Effect<B, E, R>
}>()("@opencode/CodexAliasNamespace") {}

export const node = makeGlobalNode({
  service: Service,
  deps: [],
  layer: Layer.effect(Service, Effect.sync(() => {
    const readers = new Set<Names>()
    const lock = Semaphore.makeUnsafe(1)
    let revision = 0
    // Registrations can continue during SQL. A read may fold the catalog only with a current alias inventory.
    // Never hold the permit while reading SQLite: the writer acquires SQLite before the permit.
    const project = <A, E, R, B>(read: Effect.Effect<A, E, R>, apply: (value: A) => B) => Effect.gen(function* () {
      while (true) {
        const before = yield* lock.withPermit(Effect.sync(() => revision))
        const value = yield* read
        if (before === revision) return apply(value)
      }
    })
    return Service.of({
      track: (names) => Effect.acquireRelease(
        Effect.sync(() => { readers.add(names) }),
        () => Effect.sync(() => { readers.delete(names) }),
      ),
      occupied: (id, aliases) => {
        const live = Array.from(readers)
        while (true) {
          const revisions = live.map((names) => names.revision())
          if (live.some((names) => names.occupied(id, aliases))) return true
          // Folding a later catalog can disable a plugin and expose an earlier catalog's hidden entry.
          if (live.every((names, index) => names.revision() === revisions[index])) return false
        }
      },
      beginCommit: Effect.acquireRelease(
        lock.take(1).pipe(Effect.tap(() => Effect.sync(() => { revision++ }))),
        () => lock.release(1),
      ).pipe(Effect.asVoid),
      // Pin the revision before reading the owner. The final synchronous check never holds a permit across HTTP.
      dispatchFence: lock.withPermit(Effect.sync(() => {
        const before = revision
        return () => before === revision
      })),
      read: (read) => project(read, (value) => value),
      project,
    })
  })),
})
