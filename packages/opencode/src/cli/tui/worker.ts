import { Server } from "@/server/server"
import { InstanceRuntime } from "@/project/instance-runtime"
import { Rpc } from "@/util/rpc"
import { upgrade } from "@/cli/upgrade"
import { Config } from "@/config/config"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { ServerAuth } from "@/server/auth"
import { writeHeapSnapshot } from "node:v8"
import { Heap } from "@/cli/heap"
import { AppRuntime } from "@/effect/app-runtime"
import { Effect } from "effect"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { shutdownSteps } from "./shutdown"
import { InstanceStore } from "@/project/instance-store"
import { TaskRouterCatalog } from "@/tool/task-router-catalog"

Heap.start()

const onUnhandledRejection = (_error: unknown) => {}

const onUncaughtException = (_error: Error) => {}

process.on("unhandledRejection", onUnhandledRejection)
process.on("uncaughtException", onUncaughtException)

// Subscribe to global events and forward them via RPC
const forwardGlobalEvent = (event: GlobalEvent) => Rpc.emit("global.event", event)
GlobalBus.on("event", forwardGlobalEvent)

let server: Awaited<ReturnType<typeof Server.listen>> | undefined

export const rpc = {
  async fetch(input: { url: string; method: string; headers: Record<string, string>; body?: string }) {
    const headers = { ...input.headers }
    const auth = ServerAuth.header()
    if (auth && !headers["authorization"] && !headers["Authorization"]) {
      headers["Authorization"] = auth
    }
    const request = new Request(input.url, {
      method: input.method,
      headers,
      body: input.body,
    })
    const response = await Server.Default().app.fetch(request)
    const body = await response.text()
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body,
    }
  },
  snapshot() {
    const result = writeHeapSnapshot("server.heapsnapshot")
    return result
  },
  async server(input: { port: number; hostname: string; mdns?: boolean; cors?: string[] }) {
    if (server) await server.stop(true)
    server = await Server.listen(input)
    return { url: server.url.toString() }
  },
  async checkUpgrade(input: { directory: string }) {
    await InstanceRuntime.load({ directory: input.directory })
    return upgrade().catch(() => undefined)
  },
  async taskRouterReport(input: { directory: string }) {
    return AppRuntime.runPromise(Effect.gen(function* () {
      const store = yield* InstanceStore.Service
      const catalog = yield* TaskRouterCatalog.Service
      return yield* store.provide(input, catalog.current().pipe(Effect.map(TaskRouterCatalog.report)))
    })).catch(() => "Task Router report unavailable: instance initialization failed")
  },
  async reload() {
    await AppRuntime.runPromise(
      Effect.gen(function* () {
        const cfg = yield* Config.Service
        yield* cfg.invalidate()
        yield* disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true })
      }),
    )
  },
  async shutdown() {
    const failures = await shutdownSteps({
      disposeInstances: () => InstanceRuntime.disposeAllInstances(),
      stopServer: async () => {
        if (server) await server.stop(true)
      },
      removeListeners: () => {
        process.off("unhandledRejection", onUnhandledRejection)
        process.off("uncaughtException", onUncaughtException)
        GlobalBus.off("event", forwardGlobalEvent)
      },
    })
    // Rpc.listen only sends results. A thrown error would leave the caller waiting until timeout.
    for (const failure of failures) console.error(`TUI worker shutdown: ${failure.step} failed`, failure.error)
    return { failedSteps: failures.map((failure) => failure.step) }
  },
}

Rpc.listen(rpc)
