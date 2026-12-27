import { expect, test } from "bun:test"
import { OwnedFetch } from "../src/internal/fetch"

for (const action of ["read", "pull failure", "cancel", "abort"]) {
  test(`response reader releases on ${action}`, async () => {
    const cause = new Error(action)
    const abort = new AbortController()
    const reasons: unknown[] = []
    const source = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (action === "pull failure") throw cause
          if (action === "read") controller.close()
        },
        cancel(reason) {
          reasons.push(reason)
        },
      }),
    )
    const owner = OwnedFetch.make(
      async () => source,
      async () => {},
    )
    const response = await owner.fetch("http://localhost/", { signal: abort.signal })
    if (action === "abort") abort.abort(cause)
    if (action === "cancel") await response.body!.cancel(cause)
    if (action === "read") expect(await response.text()).toBe("")
    if (action === "pull failure") await expect(response.body!.getReader().read()).rejects.toBe(cause)
    await owner.close()
    expect(source.body!.locked).toBe(false)
    expect(reasons).toEqual(action === "abort" || action === "cancel" ? [cause] : [])
  })
}

test("shutdown waits for failed construction cleanup, even if cancellation and release throw", async () => {
  const failure = new Error("bad status")
  const resume = Promise.withResolvers<void>()
  const events: string[] = []
  const source = new Response(
    new ReadableStream({
      async cancel() {
        events.push("cancel")
        await resume.promise
        throw new Error("failed cancel")
      },
    }),
  )
  const reader = source.body!.getReader()
  const release = reader.releaseLock.bind(reader)
  reader.releaseLock = () => {
    release()
    events.push("released")
    throw new Error("failed release")
  }
  Object.defineProperty(source.body!, "getReader", { value: () => reader })
  Object.defineProperty(source, "status", {
    get() {
      throw failure
    },
  })
  const owner = OwnedFetch.make(
    async () => source,
    async () => {
      events.push("disposed")
    },
  )
  await expect(owner.fetch("http://localhost/")).rejects.toBe(failure)
  const close = owner.close()
  expect(owner.close()).toBe(close)
  await Promise.resolve()
  expect(events).toEqual(["cancel"])
  resume.resolve()
  await close
  expect(events).toEqual(["cancel", "released", "disposed"])
})

test("a response delivered after caller abort is cancelled before disposal", async () => {
  const abort = new AbortController()
  const late = Promise.withResolvers<Response>()
  const events: unknown[] = []
  const owner = OwnedFetch.make(
    () => late.promise,
    async () => {
      events.push("disposed")
    },
  )
  const result = owner.fetch("http://localhost/", { signal: abort.signal })
  abort.abort(new Error("caller left"))
  await expect(result).rejects.toBe(abort.signal.reason)
  const close = owner.close()
  late.resolve(
    new Response(
      new ReadableStream({
        cancel(reason) {
          events.push(reason)
        },
      }),
    ),
  )
  await close
  expect(events).toEqual([abort.signal.reason, "disposed"])
})

test("a locked body does not strand shutdown or take another reader's lock", async () => {
  const source = new Response(
    new ReadableStream({
      start(controller) {
        controller.close()
      },
    }),
  )
  const reader = source.body!.getReader()
  let disposed = 0
  const owner = OwnedFetch.make(
    async () => source,
    async () => {
      disposed++
    },
  )
  try {
    await expect(owner.fetch("http://localhost/")).rejects.toBeInstanceOf(TypeError)
    expect(source.body!.locked).toBe(true)
    const closing = owner.close()
    expect(owner.close()).toBe(closing)
    await closing
    expect(disposed).toBe(1)
  } finally {
    reader.releaseLock()
  }
})

test("response construction failure preserves the error and releases the acquired reader", async () => {
  const failure = new Error("invalid metadata")
  const reasons: unknown[] = []
  const source = new Response(
    new ReadableStream({
      cancel(reason) {
        reasons.push(reason)
      },
    }),
  )
  Object.defineProperty(source, "status", {
    get() {
      throw failure
    },
  })
  const owner = OwnedFetch.make(
    async () => source,
    async () => {},
  )
  await expect(owner.fetch("http://localhost/")).rejects.toBe(failure)
  await owner.close()
  expect(reasons).toEqual([failure])
  expect(source.body!.locked).toBe(false)
})
