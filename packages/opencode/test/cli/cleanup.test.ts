import { expect, test } from "bun:test"
import { CliError } from "@/cli/effect-cmd"
import { FormatError } from "@/cli/error"
import { withInstanceCleanup } from "@/cli/instance-cleanup"
import { shutdownSteps } from "@/cli/tui/shutdown"

test("instance cleanup preserves the handler error and reports a secondary failure", async () => {
  const primary = new CliError({ message: "command failed", exitCode: 23 })
  const secondary = new Error("disposal failed")
  const reported: unknown[] = []
  const result = await withInstanceCleanup(
    () => Promise.reject(primary),
    () => Promise.reject(secondary),
    (failure) => reported.push(failure),
  ).catch((error) => error)

  expect(result).toBe(primary)
  expect(reported).toEqual([secondary])
  const previous = process.exitCode
  try {
    expect(FormatError(result)).toBe("command failed")
    expect(process.exitCode).toBe(23)
  } finally {
    process.exitCode = previous ?? 0
  }
})

test("instance cleanup propagates whichever step failed alone", async () => {
  const primary = new Error("handler failed")
  const secondary = new Error("disposal failed")
  await expect(withInstanceCleanup(() => Promise.resolve(42), () => Promise.reject(secondary))).rejects.toBe(secondary)
  await expect(withInstanceCleanup(() => Promise.reject(primary), () => Promise.resolve())).rejects.toBe(primary)
  await expect(withInstanceCleanup(() => Promise.resolve(42), () => Promise.resolve())).resolves.toBe(42)
})

test("TUI teardown still stops the server and removes listeners after earlier failures", async () => {
  const steps: string[] = []
  const disposal = new Error("dispose failed")
  const stop = new Error("stop failed")
  const failures = await shutdownSteps({
    disposeInstances: async () => {
      steps.push("dispose")
      throw disposal
    },
    stopServer: async () => {
      steps.push("stop")
      throw stop
    },
    removeListeners: () => { steps.push("listeners") },
  })

  expect(steps).toEqual(["dispose", "stop", "listeners"])
  expect(failures).toEqual([
    { step: "disposeInstances", error: disposal },
    { step: "stopServer", error: stop },
  ])
})
