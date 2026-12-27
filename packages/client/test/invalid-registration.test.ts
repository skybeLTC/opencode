import { NodeFileSystem } from "@effect/platform-node"
import { describe, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { copyFileSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Service } from "../src/effect/service"
import { ensure, stop, type EnsureOptions, type Info, type StopOptions } from "../src/promise/service"
import { withEnsureTiming } from "../src/service-timing"
import { serviceFixture } from "./fixture/service-fixture"

const clients = {
  Promise: stop,
  Effect: (options: StopOptions) => Effect.runPromise(Service.stop(options).pipe(Effect.provide(NodeFileSystem.layer))),
}
const info = { id: "fixture-owner", pid: 2_147_483_647, url: "http://127.0.0.1:1" } satisfies Info
const unreadable = Symbol("directory at the registration path")
const invalid = [
  ["missing file", undefined],
  ["malformed JSON", "{"],
  ["unreadable file (directory)", unreadable],
  ["invalid schema (fractional PID)", JSON.stringify({ ...info, pid: info.pid - 0.5 })],
  ["invalid schema (unsafe PID)", JSON.stringify({ ...info, pid: Number.MAX_SAFE_INTEGER + 1 })],
  ["invalid schema (non-string URL)", JSON.stringify({ ...info, url: 1 })],
  ["invalid schema (non-string password)", JSON.stringify({ ...info, password: 1 })],
  ["invalid URL", JSON.stringify({ ...info, url: "not a URL" })],
  ["invalid PID", JSON.stringify({ ...info, pid: 0 })],
] as const

const ensureClients = {
  Promise: ensure,
  Effect: (options: EnsureOptions) =>
    Effect.runPromise(Service.ensure(options).pipe(Effect.provide(NodeFileSystem.layer))),
}

for (const [client, ensureService] of Object.entries(ensureClients)) {
  for (const mode of ["old", "hanging"] as const) {
    test(`${client} rechecks the ${mode} registration before stopping a successor`, async () => {
      await using first = await serviceFixture()
      await using successor = await serviceFixture()
      const old = first.spawn(mode)
      const next = successor.spawn("graceful")
      await Promise.all([first.waitForFile(), successor.waitForFile()])
      const info = await Bun.file(successor.registration).json()
      const reasons: string[] = []
      const options = withEnsureTiming(
        {
          file: first.registration,
          version: "test",
          command: [],
          onStart: (reason: string) => {
            reasons.push(reason)
            copyFileSync(successor.registration, first.registration)
          },
        },
        { requestTimeout: 200, spawnDelay: 10_000, promiseTimeout: 4_000 },
      )
      const endpoint = await ensureService(options)
      expect(endpoint.url).toBe(info.url)
      expect(reasons).toEqual([mode === "old" ? "version-mismatch" : "missing"])
      expect(old.exitCode).toBeNull()
      expect(next.exitCode).toBeNull()
      expect(await first.starts()).toEqual([])
    })
  }
  test.serial.each(invalid)(
    `${client} ensure distinguishes absence from an invalid registration: %s`,
    async (_, text) => {
      await using fixture = await stopFixture()
      if (text === unreadable) await mkdir(fixture.file)
      if (typeof text === "string") await writeFile(fixture.file, text)
      const starts: string[] = []
      const attempt = ensureService({ file: fixture.file, command: [], onStart: (reason) => starts.push(reason) })
      await expect(attempt).rejects.toThrow(text === undefined ? "Missing service command" : "service registration")
      expect(starts).toEqual(text === undefined ? ["missing"] : [])
      expect(fixture.request).not.toHaveBeenCalled()
      expect(fixture.kill).not.toHaveBeenCalled()
    },
  )
}

for (const [client, stopService] of Object.entries(clients)) {
  test.serial(`${client} stop does not escalate or unlink on an inconclusive exit probe`, async () => {
    await using fixture = await stopFixture()
    await writeFile(fixture.file, JSON.stringify(info))
    fixture.kill.mockImplementation((_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error("Probe denied"), { code: "EPERM" })
      return true
    })
    await expect(stopService({ file: fixture.file })).rejects.toThrow("Cannot verify background service exit")
    expect(fixture.kill.mock.calls).toEqual([
      [info.pid, "SIGTERM"],
      [info.pid, 0],
    ])
    expect(await readFile(fixture.file, "utf8")).toBe(JSON.stringify(info))
  })
  for (const pty of [undefined, "handoff"] as const) {
    describe(`${client} stop (${pty ?? "default clear"})`, () => {
      test.serial.each(invalid)("leaves registration and handoff untouched: %s", async (_label, text) => {
        await using fixture = await stopFixture()
        await writeFile(fixture.sidecar, fixture.previous)
        if (text === unreadable) {
          await mkdir(fixture.file)
          await writeFile(join(fixture.file, "marker"), "keep")
          await expect(readFile(fixture.file, "utf8")).rejects.toThrow()
        }
        if (typeof text === "string") await writeFile(fixture.file, text)

        await stopService({ file: fixture.file, pty })

        expect(fixture.kill).not.toHaveBeenCalled()
        expect(fixture.request).not.toHaveBeenCalled()
        expect((await readdir(fixture.dir)).sort()).toEqual(
          text === undefined ? ["service.json.pty-handoff"] : ["service.json", "service.json.pty-handoff"],
        )
        expect(await readFile(fixture.sidecar, "utf8")).toBe(fixture.previous)
        if (text === unreadable) {
          expect(await readdir(fixture.file)).toEqual(["marker"])
          expect(await readFile(join(fixture.file, "marker"), "utf8")).toBe("keep")
        }
        if (typeof text === "string") expect(await readFile(fixture.file, "utf8")).toBe(text)
      })

      test.serial("handles valid registration using only synthetic process and transport", async () => {
        await using fixture = await stopFixture()
        await writeFile(fixture.file, JSON.stringify(info))
        await writeFile(fixture.sidecar, fixture.previous)

        await stopService({ file: fixture.file, pty })

        expect(fixture.kill.mock.calls).toEqual([
          [info.pid, "SIGTERM"],
          [info.pid, 0],
        ])
        expect(await readdir(fixture.dir)).toEqual(pty === "handoff" ? ["service.json.pty-handoff"] : [])
        if (pty !== "handoff") {
          expect(fixture.request).not.toHaveBeenCalled()
          return
        }
        expect(fixture.request).toHaveBeenCalledTimes(1)
        expect(fixture.request).toHaveBeenCalledWith(
          new URL("/api/experimental/persistent-pty/handoff", info.url),
          expect.objectContaining({ method: "POST" }),
        )
        expect(JSON.parse(await readFile(fixture.sidecar, "utf8"))).toEqual({
          source: info,
          handoff: fixture.handoff,
          expiresAt: fixture.handoff.expiresAt,
        })
      })
    })
  }
}

async function stopFixture() {
  const dir = await mkdtemp(join(tmpdir(), "invalid-registration-"))
  const file = join(dir, "service.json")
  const handoff = {
    directory: dir,
    instanceID: "fixture-instance",
    ticket: "fixture-ticket",
    expiresAt: Date.now() + 60_000,
  }
  const previous = JSON.stringify({
    source: { ...info, id: "another-owner" },
    handoff: null,
    expiresAt: handoff.expiresAt,
  })
  // Keep both boundaries in-process, even if a regression reaches them on an invalid registration.
  const kill = spyOn(process, "kill").mockImplementation((_pid, signal) => {
    if (signal === 0) throw Object.assign(new Error("Synthetic process exited"), { code: "ESRCH" })
    return true
  })
  const request = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ handoff }))
  return {
    dir,
    file,
    sidecar: file + ".pty-handoff",
    previous,
    handoff,
    kill,
    request,
    async [Symbol.asyncDispose]() {
      request.mockRestore()
      kill.mockRestore()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
