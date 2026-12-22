import { expect } from "bun:test"
import { CodexAliasNamespace } from "@opencode/core/integration/codex-alias-namespace"
import { State } from "@opencode/core/state"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(CodexAliasNamespace.node))

it.effect("never projects an inventory read before a concurrent alias commit", () =>
  Effect.gen(function* () {
    const namespace = yield* CodexAliasNamespace.Service
    const firstRead = yield* Deferred.make<void>()
    const finishFirstRead = yield* Deferred.make<void>()
    const commitScope = yield* Scope.fork(yield* Scope.Scope)
    let reads = 0
    const projected: string[] = []
    const read = namespace.project(Effect.suspend(() => {
      if (++reads > 1) return Effect.succeed("committed")
      return Deferred.succeed(firstRead, undefined).pipe(
        Effect.andThen(Deferred.await(finishFirstRead)),
        Effect.as("stale"),
      )
    }), (value) => {
      projected.push(value)
      return value
    })
    const reader = yield* read.pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(firstRead)
    yield* namespace.beginCommit.pipe(Scope.provide(commitScope))
    yield* Deferred.succeed(finishFirstRead, undefined)
    yield* Scope.close(commitScope, Exit.void)
    expect(yield* Fiber.join(reader)).toBe("committed")
    expect(reads).toBe(2)
    expect(projected).toEqual(["committed"])
  }),
)

it.effect("rechecks earlier names when a catalog fold exposes an ordinary entry", () =>
  Effect.gen(function* () {
    const namespace = yield* CodexAliasNamespace.Service
    const first = State.create({ initial: () => new Set<string>(), editor: (names) => names })
    const second = State.create({ initial: () => new Set<string>(), editor: (names) => names })
    const name = "fixture-provider"
    for (const state of [first, second]) {
      yield* namespace.track({ revision: state.revision, occupied: (id) => state.get().has(id) })
    }
    yield* first.transform((names) => names.add(name))
    let failed = false
    let reports = 0
    yield* State.group(() => { reports++ })(Effect.gen(function* () {
      yield* first.transform((names) => names.delete(name))
      yield* second.transform((names) => {
        if (failed) throw new Error("Fixture transform failed")
        names.add(name)
      })
    }))
    expect(first.get().has(name)).toBe(false)
    expect(second.get().has(name)).toBe(true)
    yield* State.batch(Effect.gen(function* () {
      failed = true
      yield* second.reload()
      expect(namespace.occupied(name, new Set())).toBe(true)
      expect(first.get().has(name)).toBe(true)
      expect(second.get().has(name)).toBe(false)
    }))
    expect(reports).toBe(1)
  }),
)
