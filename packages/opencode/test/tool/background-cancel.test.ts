/** Isolated BackgroundJob cancellation and same-ID recovery.
 * The only permitted external activity is none; every fetch is blocked.
 * This does not make a claim about Child SessionPrompt cancellation.
 */
import { afterEach, expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BackgroundJob } from "@/background/job"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const check = testEffect(LayerNode.compile(BackgroundJob.node))

afterEach(async () => {
  await disposeAllInstances()
})

check.instance("BackgroundJob cancellation, idempotence, and same-ID recovery", () =>
  Effect.gen(function* () {
    const originalFetch = globalThis.fetch
    let networkAttempts = 0
    const denyFetch = new Proxy(originalFetch, {
      apply() {
        networkAttempts += 1
        return Promise.reject(new Error("R864D2_NETWORK_BLOCKED"))
      },
      get(target, property, receiver) {
        if (property === "preconnect") {
          return () => {
            networkAttempts += 1
            throw new Error("R864D2_NETWORK_BLOCKED")
          }
        }
        return Reflect.get(target, property, receiver)
      },
    })
    globalThis.fetch = denyFetch
    try {
      const jobs = yield* BackgroundJob.Service
      const id = "r864d2-cancel-reuse"
      const first = yield* jobs.start({ id, type: "task", run: Effect.never })
      expect(first.status).toBe("running")
      const pending = yield* jobs.wait({ id, timeout: 0 })
      expect(pending.timedOut).toBe(true)
      expect(pending.info?.status).toBe("running")
      console.log("R864D2_PENDING_BEFORE_CANCEL: PASS")

      const cancelled = yield* jobs.cancel(id).pipe(Effect.timeout("5 seconds"))
      expect(cancelled?.status).toBe("cancelled")
      const afterCancel = yield* jobs.wait({ id, timeout: 1_000 })
      expect(afterCancel.timedOut).toBe(false)
      expect(afterCancel.info?.status).toBe("cancelled")
      const cancelledAgain = yield* jobs.cancel(id)
      expect(cancelledAgain?.status).toBe("cancelled")
      console.log("R864D2_CANCEL_SETTLED_IDEMPOTENT: PASS")

      yield* jobs.start({ id, type: "task", run: Effect.succeed("R864D2_RECOVERED") })
      const recovered = yield* jobs.wait({ id, timeout: 2_000 })
      expect(recovered.timedOut).toBe(false)
      expect(recovered.info?.status).toBe("completed")
      expect(recovered.info?.output).toBe("R864D2_RECOVERED")
      expect((yield* jobs.get(id))?.status).toBe("completed")
      expect((yield* jobs.list()).filter((item) => item.id === id)).toHaveLength(1)
      console.log("R864D2_SAME_ID_RECOVERY: PASS")
      expect(networkAttempts).toBe(0)
      console.log("R864D2_NETWORK_ATTEMPTS: 0")
      console.log("R864D2_OFFLINE_CANCEL_RESULT: PASS")
    } finally {
      globalThis.fetch = originalFetch
    }
  }),
  20_000,
)
