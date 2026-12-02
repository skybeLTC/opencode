import { afterEach, describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Npm } from "@opencode-ai/core/npm"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { Agent } from "../../src/agent/agent"
import { Auth } from "@/auth"
import { Provider } from "@/provider/provider"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Session } from "@/session/session"
import type { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { TaskAdmission } from "@/session/task-admission"

import { TaskTool, type TaskPromptOps } from "../../src/tool/task"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { TaskRouterCatalog } from "@/tool/task-router-catalog"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { Runner } from "@/effect/runner"
import * as TaskRouterRuntime from "../../src/tool/task-model-router-runtime"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { NpmTest } from "../fake/npm"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

afterEach(async () => {
  await disposeAllInstances()
})

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const layer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  LayerNode.compile(
    LayerNode.group([
      Agent.node,
      Auth.node,
      Provider.node,
      BackgroundJob.node,
      EventV2Bridge.node,
      Config.node,
      CrossSpawnSpawner.node,
      Session.node,
      SessionProjector.node,
      SessionRunState.node,
      SessionStatus.node,
      Truncate.node,
      ToolRegistry.node,
      TaskRouterCatalog.node,
      Database.node,
      RuntimeFlags.node,
      Ripgrep.node,
    ]),
    [
      [Npm.node, NpmTest.noop],
      [RuntimeFlags.node, RuntimeFlags.layer(flags)],
    ],
  )

const it = testEffect(layer())
const background = testEffect(layer({ experimentalBackgroundSubagents: true }))

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const seed = Effect.fn("TaskToolTest.seed")(function* (title = "Pinned") {
  const session = yield* Session.Service
  const chat = yield* session.create({ title })
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: user.id,
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    variant: "xhigh",
    time: { created: Date.now() },
  }
  yield* session.updateMessage(assistant)
  return { chat, assistant }
})

function stubOps(opts?: {
  onPrompt?: (input: SessionPrompt.PromptInput) => void
  text?: string
  error?: NonNullable<SessionV1.Assistant["error"]>
  toolError?: string
}): TaskPromptOps {
  return {
    cancel: () => Effect.void,
    resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
    prompt: (input) =>
      Effect.sync(() => {
        opts?.onPrompt?.(input)
        return reply(input, opts?.text ?? "done", opts?.error, opts?.toolError)
      }),
  }
}

function reply(
  input: SessionPrompt.PromptInput,
  text: string,
  error?: NonNullable<SessionV1.Assistant["error"]>,
  toolError?: string,
): SessionV1.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: input.agent ?? "general",
      agent: input.agent ?? "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: input.model?.modelID ?? ref.modelID,
      providerID: input.model?.providerID ?? ref.providerID,
      time: { created: Date.now() },
      finish: "stop",
      error,
    },
    parts: [
      {
        id: PartID.ascending(),
        messageID: id,
        sessionID: input.sessionID,
        type: "text",
        text,
      },
      ...(toolError
        ? [
            {
              id: PartID.ascending(),
              messageID: id,
              sessionID: input.sessionID,
              type: "tool" as const,
              tool: "read",
              callID: "call-1",
              state: {
                status: "error" as const,
                input: { filePath: "/external" },
                error: toolError,
                time: { start: Date.now(), end: Date.now() },
              },
            },
          ]
        : []),
    ],
  }
}

describe("tool.task", () => {
  it.instance("an already aborted invocation creates no Child", () => Effect.gen(function* () {
    const { chat, assistant } = yield* seed()
    const sessions = yield* Session.Service
    const tool = yield* TaskTool
    const def = yield* tool.init()
    const abort = new AbortController()
    abort.abort()
    const result = yield* Effect.exit(def.execute({ description: "closed", prompt: "do not start", subagent_type: "general" }, {
      sessionID: chat.id, messageID: assistant.id, agent: "build", abort: abort.signal,
      extra: { promptOps: stubOps() }, messages: [], metadata: () => Effect.void, ask: () => Effect.void,
    }))
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* sessions.children(chat.id)).toEqual([])
  }))

  it.instance(
    "description sorts subagents by name and is stable across calls",
    () =>
      Effect.gen(function* () {
        const agent = yield* Agent.Service
        const build = yield* agent.get("build")
        const registry = yield* ToolRegistry.Service
        const get = Effect.fnUntraced(function* () {
          const tools = yield* registry.tools({ ...ref, agent: build })
          return tools.find((tool) => tool.id === TaskTool.id)?.description ?? ""
        })
        const first = yield* get()
        const second = yield* get()

        expect(first).toBe(second)

        const alpha = first.indexOf("- alpha: Alpha agent")
        const explore = first.indexOf("- explore:")
        const general = first.indexOf("- general:")
        const zebra = first.indexOf("- zebra: Zebra agent")

        expect(alpha).toBeGreaterThan(-1)
        expect(explore).toBeGreaterThan(alpha)
        expect(general).toBeGreaterThan(explore)
        expect(zebra).toBeGreaterThan(general)
      }),
    {
      config: {
        agent: {
          zebra: {
            description: "Zebra agent",
            mode: "subagent",
          },
          alpha: {
            description: "Alpha agent",
            mode: "subagent",
          },
        },
      },
    },
  )

  it.instance(
    "description hides denied subagents for the caller",
    () =>
      Effect.gen(function* () {
        const agent = yield* Agent.Service
        const build = yield* agent.get("build")
        const registry = yield* ToolRegistry.Service
        const description =
          (yield* registry.tools({ ...ref, agent: build })).find((tool) => tool.id === TaskTool.id)?.description ?? ""

        expect(description).toContain("- alpha: Alpha agent")
        expect(description).not.toContain("- zebra: Zebra agent")
      }),
    {
      config: {
        permission: {
          task: {
            "*": "allow",
            zebra: "deny",
          },
        },
        agent: {
          zebra: {
            description: "Zebra agent",
            mode: "subagent",
          },
          alpha: {
            description: "Alpha agent",
            mode: "subagent",
          },
        },
      },
    },
  )

  it.instance("execute resumes an existing task session from task_id", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "Existing child" })
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let seen: SessionPrompt.PromptInput | undefined
      const promptOps = stubOps({ text: "resumed", onPrompt: (input) => (seen = input) })

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          task_id: child.id,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const kids = yield* sessions.children(chat.id)
      expect(kids).toHaveLength(1)
      expect(kids[0]?.id).toBe(child.id)
      expect(result.metadata.sessionId).toBe(child.id)
      expect(result.output).toContain(`<task id="${child.id}" state="completed">`)
      expect(seen?.sessionID).toBe(child.id)
      expect(seen?.variant).toBe("xhigh")
    }),
  )

  it.instance("execute surfaces child errors with a resumable task_id", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const exit = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {
              promptOps: stubOps({
                text: "",
                error: new SessionV1.APIError({ message: "Network connection lost", isRetryable: false }).toObject(),
              }),
            },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isSuccess(exit)) throw new Error("expected task failure")
      const child = (yield* sessions.children(chat.id))[0]
      expect(child).toBeDefined()
      const failure = Cause.squash(exit.cause)
      expect(failure).toBeInstanceOf(Error)
      if (!(failure instanceof Error)) throw new Error("expected Error defect")
      expect(failure.message).toBe(`Subagent failed (task_id: ${child?.id}): Network connection lost`)
    }),
  )

  it.instance("execute surfaces terminal child tool errors with a resumable task_id", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const exit = yield* def
        .execute(
          {
            description: "inspect external directory",
            prompt: "read the external directory",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {
              promptOps: stubOps({
                text: "I will inspect the directory.",
                toolError: "The user rejected permission to use this specific tool call.",
              }),
            },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isSuccess(exit)) throw new Error("expected task failure")
      const child = (yield* sessions.children(chat.id))[0]
      const failure = Cause.squash(exit.cause)
      expect(failure).toBeInstanceOf(Error)
      if (!(failure instanceof Error)) throw new Error("expected Error defect")
      expect(failure.message).toBe(
        `Subagent failed (task_id: ${child?.id}): The user rejected permission to use this specific tool call.`,
      )
    }),
  )

  it.instance("execute asks by default and skips checks when bypassed", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const calls: unknown[] = []
      const promptOps = stubOps()

      const exec = (extra?: Record<string, any>) =>
        def.execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps, ...extra },
            messages: [],
            metadata: () => Effect.void,
            ask: (input) =>
              Effect.sync(() => {
                calls.push(input)
              }),
          },
        )

      yield* exec()
      yield* exec({ bypassAgentCheck: true })

      expect(calls).toHaveLength(1)
      expect(calls[0]).toEqual({
        permission: "task",
        patterns: ["general"],
        always: ["*"],
        metadata: {
          description: "inspect bug",
          subagent_type: "general",
        },
      })
    }),
  )

  it.instance("execute cancels child session when abort signal fires", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const ready = defer<SessionPrompt.PromptInput>()
      const cancelled = defer<SessionID>()
      const abort = new AbortController()
      const promptOps: TaskPromptOps = {
        cancel: (sessionID) =>
          Effect.sync(() => {
            cancelled.resolve(sessionID)
          }),
        resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
        prompt: (input) =>
          Effect.promise(() => {
            ready.resolve(input)
            return cancelled.promise
          }).pipe(Effect.as(reply(input, "cancelled"))),
      }

      const fiber = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: abort.signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.forkChild)

      const input = yield* Effect.promise(() => ready.promise)
      abort.abort()
      expect(yield* Effect.promise(() => cancelled.promise)).toBe(input.sessionID)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
    }),
  )

  it.instance("soft abort and explicit cancel share one failed runner cleanup", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const jobs = yield* BackgroundJob.Service
      const ready = yield* Deferred.make<SessionID>()
      const stopping = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const abort = new AbortController()
      const listening = defer<void>()
      const register = abort.signal.addEventListener.bind(abort.signal)
      abort.signal.addEventListener = (...args: Parameters<typeof register>) => {
        register(...args)
        if (args[0] === "abort") listening.resolve(undefined)
      }
      const failure = new Error("controlled shared runner cleanup failure")
      let stops = 0
      const promptOps: TaskPromptOps = {
        cancel: () => Effect.gen(function* () {
          stops++
          yield* Deferred.succeed(stopping, undefined)
          yield* Deferred.await(release)
          return yield* Effect.die(failure)
        }),
        resolvePromptParts: (text) => Effect.succeed([{ type: "text" as const, text }]),
        prompt: (input) => Deferred.succeed(ready, input.sessionID).pipe(Effect.andThen(Effect.never)),
      }
      const foreground = yield* Effect.forkChild(def.execute(
        { description: "inspect bug", prompt: "look into the cache key path", subagent_type: "general" },
        {
          sessionID: chat.id, messageID: assistant.id, agent: "build", abort: abort.signal,
          extra: { promptOps }, messages: [], metadata: () => Effect.void, ask: () => Effect.void,
        },
      ))
      const child = yield* Deferred.await(ready).pipe(Effect.timeout("3 seconds"))
      yield* Effect.promise(() => listening.promise).pipe(Effect.timeout("3 seconds"))
      abort.abort()
      const cancelled = yield* Effect.gen(function* () {
        yield* Deferred.await(stopping).pipe(Effect.timeout("3 seconds"))
        const watcher = yield* Effect.forkChild(Effect.exit(jobs.cancel(child)), { startImmediately: true })
        expect((yield* jobs.get(child))?.status).toBe("cancelled")
        return watcher
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      const outcome = yield* Fiber.join(cancelled).pipe(Effect.timeout("3 seconds"))
      expect(stops).toBe(1)
      expect(Exit.isFailure(outcome)).toBe(true)
      if (Exit.isFailure(outcome)) {
        const error = Cause.squash(outcome.cause)
        expect(error).toBeInstanceOf(AggregateError)
        if (error instanceof AggregateError) expect(error.errors.map(String).join("\n")).toContain(failure.message)
      }
      expect(Exit.isFailure(yield* Fiber.await(foreground).pipe(Effect.timeout("3 seconds")))).toBe(true)
    }),
  )

  it.instance("fences a late TaskTool admission on the cancelling parent run without locking the next run", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const jobs = yield* BackgroundJob.Service
      const state = yield* SessionRunState.Service
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const parentEntered = yield* Deferred.make<void>()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const allowLate = yield* Deferred.make<void>()
      const bodyFinished = yield* Deferred.make<void>()
      const rejected = yield* Deferred.make<Exit.Exit<unknown, unknown>>()
      let prompts = 0
      const lateTask = def.execute({ description: "late test child", prompt: "inspect test", subagent_type: "general" }, {
        sessionID: chat.id, messageID: assistant.id, agent: "build", abort: new AbortController().signal,
        extra: { promptOps: stubOps({ text: "new run", onPrompt: () => { prompts++ } }) },
        messages: [], metadata: () => Effect.void, ask: () => Effect.void,
      })
      const parentResult = Effect.succeed({ info: assistant, parts: [] })
      const parentRun = yield* Effect.forkChild(state.ensureRunning(chat.id, parentResult, Effect.gen(function* () {
        yield* Deferred.succeed(parentEntered, undefined)
        yield* Deferred.await(allowLate)
        yield* Deferred.succeed(rejected, yield* Effect.exit(lateTask))
        yield* Deferred.await(bodyFinished)
        return yield* parentResult
      })))
      yield* Deferred.await(parentEntered).pipe(Effect.timeout("3 seconds"))
      yield* jobs.start({
        id: "q2-descendant-initial", type: "probe", metadata: { parentSessionId: chat.id },
        run: Effect.never,
        onCleanup: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      })
      const cancel = yield* Effect.forkChild(state.cancelTask(chat.id), { startImmediately: true })
      yield* Effect.gen(function* () {
        yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
        yield* Deferred.succeed(allowLate, undefined)
        const result = yield* Deferred.await(rejected).pipe(Effect.timeout("3 seconds"))
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("new descendant work is closed")
        expect(prompts).toBe(0)
        expect((yield* jobs.list()).map(job => job.id)).toEqual(["q2-descendant-initial"])
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      yield* Fiber.join(cancel).pipe(Effect.timeout("3 seconds"))
      yield* Fiber.await(parentRun).pipe(Effect.timeout("3 seconds"))
      expect((yield* jobs.get("q2-descendant-initial"))?.status).toBe("cancelled")
      yield* state.ensureRunning(chat.id, parentResult, lateTask.pipe(Effect.andThen(parentResult))).pipe(Effect.timeout("3 seconds"))
      expect(prompts).toBe(1)
    }),
  )

  it.instance("parent cancellation observes cleanup failure of an already-cancelled descendant", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const state = yield* SessionRunState.Service
      const child = yield* sessions.create({ parentID: chat.id, title: "cleanup probe child" })
      const entered = yield* Deferred.make<TaskAdmission.Admission>()
      const parentResult = Effect.succeed({ info: assistant, parts: [] })
      const parentRun = yield* Effect.forkChild(state.ensureRunning(chat.id, parentResult, Effect.gen(function* () {
        const admission = yield* TaskAdmission.Current
        if (!admission) return yield* Effect.die("test parent has no admission")
        yield* Deferred.succeed(entered, admission)
        return yield* Effect.never
      })))
      const admission = yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
      const submission = yield* TaskAdmission.submission(child.id, admission)
      const failure = new Error("R14_DESCENDANT_CLEANUP_FAILURE")
      let cleanupCalls = 0
      yield* admission.admit(jobs.start({
        id: child.id, type: "task", metadata: { parentSessionId: chat.id, sessionId: child.id },
        onRegistered: submission.register,
        run: Effect.never,
        onCleanup: () => Effect.sync(() => { cleanupCalls++ }).pipe(Effect.andThen(Effect.die(failure))),
      }))
      const explicit = yield* Effect.exit(jobs.cancel(child.id))
      expect(Exit.isFailure(explicit)).toBe(true)
      if (Exit.isFailure(explicit)) expect(Cause.pretty(explicit.cause)).toContain(failure.message)
      expect((yield* jobs.get(child.id))?.status).toBe("cancelled")
      const parent = yield* Effect.exit(state.cancelTask(chat.id))
      yield* Fiber.await(parentRun).pipe(Effect.timeout("3 seconds"))
      expect(cleanupCalls).toBe(1)
      expect(Exit.isFailure(parent)).toBe(true)
      if (Exit.isFailure(parent)) expect(Cause.pretty(parent.cause)).toContain(failure.message)
    }),
  )

  it.instance("public cancel still stops the runner and reaches other work after a cleanup failure", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const jobs = yield* BackgroundJob.Service
      const state = yield* SessionRunState.Service
      const ready = yield* Deferred.make<void>()
      const parentResult = Effect.succeed({ info: assistant, parts: [] })
      const parent = yield* Effect.forkChild(state.ensureRunning(chat.id, parentResult,
        Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))))
      yield* Deferred.await(ready).pipe(Effect.timeout("3 seconds"))
      yield* jobs.start({ id: "cleanup-failing-branch", type: "probe", metadata: { parentSessionId: chat.id },
        run: Effect.never, onCleanup: () => Effect.die(new Error("PUBLIC_CANCEL_CLEANUP_FAILURE")),
      })
      yield* jobs.start({ id: "cleanup-sibling", type: "probe", metadata: { parentSessionId: chat.id }, run: Effect.never })
      yield* jobs.start({ id: "cleanup-leaf", type: "probe", metadata: { parentSessionId: "cleanup-failing-branch" }, run: Effect.never })
      const cancelled = yield* Effect.exit(state.cancel(chat.id))
      expect(Exit.isFailure(cancelled)).toBe(true)
      if (Exit.isFailure(cancelled)) expect(Cause.pretty(cancelled.cause)).toContain("PUBLIC_CANCEL_CLEANUP_FAILURE")
      expect((yield* jobs.get("cleanup-sibling"))?.status).toBe("cancelled")
      expect((yield* jobs.get("cleanup-leaf"))?.status).toBe("cancelled")
      yield* Fiber.await(parent).pipe(Effect.timeout("3 seconds"))
    }),
  )

  it.instance("parent cancellation reaches a live descendant through a completed intermediary", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const state = yield* SessionRunState.Service
      const entered = yield* Deferred.make<TaskAdmission.Admission>()
      const middle = yield* sessions.create({ parentID: chat.id, title: "intermediary" })
      const leaf = yield* sessions.create({ parentID: middle.id, title: "live leaf" })
      const parentResult = Effect.succeed({ info: assistant, parts: [] })
      const parent = yield* Effect.forkChild(state.ensureRunning(chat.id, parentResult, Effect.gen(function* () {
        const admission = yield* TaskAdmission.Current
        if (!admission) return yield* Effect.die("parent did not acquire admission")
        yield* Deferred.succeed(entered, admission)
        return yield* Effect.never
      })))
      const parentAdmission = yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
      const ownedMiddle = yield* TaskAdmission.submission(middle.id, parentAdmission)
      const middleRegistration = yield* Deferred.make<BackgroundJob.Registration>()
      yield* parentAdmission.admit(jobs.start({
        id: middle.id, type: "probe", metadata: { parentSessionId: chat.id, sessionId: middle.id },
        onRegistered: (registration) => {
          ownedMiddle.register(registration)
          Deferred.doneUnsafe(middleRegistration, Exit.succeed(registration))
        },
        run: state.ensureRunning(middle.id, parentResult, Effect.gen(function* () {
          const admission = yield* TaskAdmission.Current
          if (!admission) return yield* Effect.die("middle did not acquire admission")
          const ownedLeaf = yield* TaskAdmission.submission(leaf.id, admission)
          yield* admission.admit(jobs.start({ id: leaf.id, type: "probe", metadata: { parentSessionId: middle.id },
            run: Effect.never, onRegistered: ownedLeaf.register,
          })).pipe(Effect.orDie)
          return yield* parentResult
        })).pipe(Effect.provideService(TaskAdmission.OwnedPrompt, ownedMiddle), Effect.as("completed")),
      }))
      const completed = yield* jobs.wait({ id: middle.id, timeout: 3000 })
      expect(completed.info?.status).toBe("completed")
      expect((yield* jobs.get(leaf.id))?.status).toBe("running")
      yield* ownedMiddle.observe(yield* Deferred.await(middleRegistration)).pipe(Effect.timeout("3 seconds"))
      // The active-ID fallback can no longer recover the middle's old edge.
      yield* jobs.start({ id: middle.id, type: "unrelated replacement", run: Effect.never })
      yield* state.cancelTask(chat.id).pipe(Effect.timeout("3 seconds"))
      yield* Fiber.await(parent).pipe(Effect.timeout("3 seconds"))
      expect((yield* jobs.get(leaf.id))?.status).toBe("cancelled")
      expect((yield* jobs.get(middle.id))?.status).toBe("running")
      yield* jobs.cancel(middle.id)
    }),
  )

  it.instance("public cancellation reaches a live leaf after the parent and intermediary have completed", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const state = yield* SessionRunState.Service
      const scope = yield* Scope.Scope
      const entered = yield* Deferred.make<TaskAdmission.Admission>()
      const finishParent = yield* Deferred.make<void>()
      const middle = yield* sessions.create({ parentID: chat.id, title: "intermediary" })
      const leaf = yield* sessions.create({ parentID: middle.id, title: "live leaf" })
      const parentResult = Effect.succeed({ info: assistant, parts: [] })
      const parent = yield* Effect.forkChild(state.ensureRunning(chat.id, parentResult, Effect.gen(function* () {
        const admission = yield* TaskAdmission.Current
        if (!admission) return yield* Effect.die("parent did not acquire admission")
        yield* Deferred.succeed(entered, admission)
        yield* Deferred.await(finishParent)
        return yield* parentResult
      })))
      const parentAdmission = yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
      const ownedMiddle = yield* TaskAdmission.submission(middle.id, parentAdmission)
      const middleRegistration = yield* Deferred.make<BackgroundJob.Registration>()
      yield* parentAdmission.admit(jobs.start({
        id: middle.id, type: "probe", metadata: { parentSessionId: chat.id, sessionId: middle.id },
        onRegistered: (registration) => {
          ownedMiddle.register(registration)
          Deferred.doneUnsafe(middleRegistration, Exit.succeed(registration))
        },
        run: state.ensureRunning(middle.id, parentResult, Effect.gen(function* () {
          const admission = yield* TaskAdmission.Current
          if (!admission) return yield* Effect.die("middle did not acquire admission")
          const ownedLeaf = yield* TaskAdmission.submission(leaf.id, admission)
          const leafRegistration = yield* Deferred.make<BackgroundJob.Registration>()
          yield* admission.admit(jobs.start({ id: leaf.id, type: "probe", metadata: { parentSessionId: middle.id },
            run: Effect.never, onRegistered: (registration) => {
              ownedLeaf.register(registration)
              Deferred.doneUnsafe(leafRegistration, Exit.succeed(registration))
            },
          })).pipe(Effect.orDie)
          yield* ownedLeaf.observe(yield* Deferred.await(leafRegistration)).pipe(Effect.forkIn(scope))
          return yield* parentResult
        })).pipe(Effect.provideService(TaskAdmission.OwnedPrompt, ownedMiddle), Effect.as("completed")),
      }))
      const completed = yield* jobs.wait({ id: middle.id, timeout: 3000 })
      expect(completed.info?.status).toBe("completed")
      expect((yield* jobs.get(leaf.id))?.status).toBe("running")
      yield* ownedMiddle.observe(yield* Deferred.await(middleRegistration)).pipe(Effect.timeout("3 seconds"))
      const historical = yield* sessions.create({ parentID: chat.id, title: "settled failure" })
      const old = yield* TaskAdmission.submission(historical.id, parentAdmission)
      const oldRegistration = yield* Deferred.make<BackgroundJob.Registration>()
      yield* parentAdmission.admit(jobs.start({
        id: historical.id, type: "probe", metadata: { parentSessionId: chat.id }, run: Effect.never,
        onRegistered: (registration) => { old.register(registration); Deferred.doneUnsafe(oldRegistration, Exit.succeed(registration)) },
        onCleanup: () => Effect.die("historical failure must not be rethrown by retired traversal"),
      }))
      expect(Exit.isFailure(yield* Effect.exit(jobs.cancel(historical.id)))).toBe(true)
      yield* old.observe(yield* Deferred.await(oldRegistration))
      yield* Deferred.succeed(finishParent, undefined)
      yield* Fiber.join(parent).pipe(Effect.timeout("3 seconds"))
      // No active parent admission remains, and the old middle edge is replaced.
      yield* jobs.start({ id: middle.id, type: "unrelated replacement", run: Effect.never })
      yield* state.cancel(chat.id).pipe(Effect.timeout("3 seconds"))
      const leafStatus = (yield* jobs.get(leaf.id))?.status
      const replacementStatus = (yield* jobs.get(middle.id))?.status
      // Release fixture-owned jobs even when the observation is RED.
      yield* jobs.cancel(leaf.id)
      yield* jobs.cancel(middle.id)
      expect(leafStatus).toBe("cancelled")
      expect(replacementStatus).toBe("running")
      yield* Effect.gen(function* () {
        while (!parentAdmission.live.empty) yield* Effect.yieldNow
      }).pipe(Effect.timeout("3 seconds"))
    }),
  )

  it.instance("rechecks the TaskTool lease after permission returns to a sealed parent run", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const jobs = yield* BackgroundJob.Service
      const state = yield* SessionRunState.Service
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const askEntered = yield* Deferred.make<void>()
      const allowAsk = yield* Deferred.make<void>()
      const cleanupEntered = yield* Deferred.make<void>()
      const allowCleanup = yield* Deferred.make<void>()
      const result = yield* Deferred.make<Exit.Exit<unknown, unknown>>()
      const parentResult = Effect.succeed({ info: assistant, parts: [] })
      let prompts = 0
      const task = def.execute({ description: "after permission", prompt: "inspect test", subagent_type: "general" }, {
        sessionID: chat.id, messageID: assistant.id, agent: "build", abort: new AbortController().signal,
        extra: { promptOps: stubOps({ onPrompt: () => { prompts++ } }) },
        messages: [], metadata: () => Effect.void,
        ask: () => Deferred.succeed(askEntered, undefined).pipe(Effect.andThen(Deferred.await(allowAsk))),
      })
      yield* jobs.start({
        id: "probe-before-permission-released", type: "probe", metadata: { parentSessionId: chat.id }, run: Effect.never,
        onCleanup: () => Deferred.succeed(cleanupEntered, undefined).pipe(Effect.andThen(Deferred.await(allowCleanup))),
      })
      const parent = yield* Effect.forkChild(state.ensureRunning(chat.id, parentResult, Effect.gen(function* () {
        yield* Deferred.succeed(result, yield* Effect.exit(task))
        return yield* Effect.never
      })))
      yield* Deferred.await(askEntered).pipe(Effect.timeout("3 seconds"))
      const cancel = yield* Effect.forkChild(state.cancelTask(chat.id), { startImmediately: true })
      yield* Effect.gen(function* () {
        yield* Deferred.await(cleanupEntered).pipe(Effect.timeout("3 seconds"))
        yield* Deferred.succeed(allowAsk, undefined)
        const exit = yield* Deferred.await(result).pipe(Effect.timeout("3 seconds"))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("TaskAdmissionClosed")
        expect((yield* jobs.list()).map(job => job.id)).toEqual(["probe-before-permission-released"])
        expect(prompts).toBe(0)
      }).pipe(Effect.ensuring(Deferred.succeed(allowCleanup, undefined)))
      yield* Fiber.join(cancel).pipe(Effect.timeout("3 seconds"))
      yield* Fiber.await(parent).pipe(Effect.timeout("3 seconds"))
    }),
  )

  for (const exiting of [false, true]) {
    it.instance(`includes a leased registration in cancellation${exiting ? " while the parent is draining on exit" : ""}`, () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const jobs = yield* BackgroundJob.Service
        const state = yield* SessionRunState.Service
        const owned = yield* Deferred.make<TaskAdmission.Admission>()
        const finishParent = yield* Deferred.make<void>()
        const leased = yield* Deferred.make<void>()
        const allowRegister = yield* Deferred.make<void>()
        const parentResult = Effect.succeed({ info: assistant, parts: [] })
        const childID = "probe-held-registration"
        const parent = yield* Effect.forkChild(state.ensureRunning(chat.id, parentResult, Effect.gen(function* () {
          const admission = yield* TaskAdmission.Current
          if (!admission) throw new Error("test parent has no run admission")
          yield* Deferred.succeed(owned, admission)
          yield* Deferred.await(finishParent)
          return yield* parentResult
        })))
        const admission = yield* Deferred.await(owned).pipe(Effect.timeout("3 seconds"))
        // Like the tool callback's captured reference, this lease is not a
        // structured child of the runner work that can exit independently.
        const registered = yield* Effect.forkChild(admission.admit(Effect.gen(function* () {
          yield* Deferred.succeed(leased, undefined)
          yield* Deferred.await(allowRegister)
          return yield* jobs.start({ id: childID, type: "probe", metadata: { parentSessionId: chat.id }, run: Effect.never })
        })))
        yield* Deferred.await(leased).pipe(Effect.timeout("3 seconds"))
        const closed = Effect.gen(function* () {
          while (Exit.isSuccess(yield* Effect.exit(admission.check))) yield* Effect.yieldNow
        }).pipe(Effect.timeout("3 seconds"))
        if (exiting) {
          yield* Deferred.succeed(finishParent, undefined)
          yield* closed
        }
        const cancel = yield* Effect.forkChild(state.cancelTask(chat.id), { startImmediately: true })
        yield* Effect.gen(function* () {
          yield* closed
          expect(yield* jobs.get(childID)).toBeUndefined()
        }).pipe(Effect.ensuring(Deferred.succeed(allowRegister, undefined)))
        yield* Fiber.join(registered).pipe(Effect.timeout("3 seconds"))
        yield* Fiber.join(cancel).pipe(Effect.timeout("3 seconds"))
        yield* Fiber.await(parent).pipe(Effect.timeout("3 seconds"))
        expect((yield* jobs.get(childID))?.status).toBe("cancelled")
      }),
    )
  }

  it.instance("retains an explicit Runner teardown failure in the owning Job cleanup", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const scope = yield* Scope.Scope
      const entered = yield* Deferred.make<void>()
      const failure = new Error("runner-owned idle cleanup failed")
      const runner = Runner.make<string>(scope, { onIdle: Effect.die(failure) })
      const job = yield* jobs.start({
        type: "test runner cleanup",
        run: runner.ensureRunning(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))),
        onCleanup: () => runner.cancel,
      })
      yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
      const cancel = yield* Effect.exit(jobs.cancel(job.id).pipe(Effect.timeout("3 seconds")))
      expect(Exit.isFailure(cancel)).toBe(true)
      if (Exit.isFailure(cancel)) {
        const error = Cause.squash(cancel.cause)
        expect(error).toBeInstanceOf(AggregateError)
        if (error instanceof AggregateError) expect(error.errors.map(String)).toContain(String(failure))
      }
      const restarted = yield* Effect.exit(jobs.start({ id: job.id, type: "test runner cleanup", run: Effect.succeed("wrong") }))
      expect(Exit.isFailure(restarted)).toBe(true)
      if (Exit.isFailure(restarted)) expect(Cause.pretty(restarted.cause)).toContain("restart is blocked")
    }),
  )

  it.instance("execute creates a child when task_id does not exist", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let seen: SessionPrompt.PromptInput | undefined
      const promptOps = stubOps({ text: "created", onPrompt: (input) => (seen = input) })

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          task_id: "ses_missing",
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const kids = yield* sessions.children(chat.id)
      expect(kids).toHaveLength(1)
      expect(kids[0]?.id).toBe(result.metadata.sessionId)
      expect(result.metadata.sessionId).not.toBe("ses_missing")
      expect(result.output).toContain(`<task id="${result.metadata.sessionId}" state="completed">`)
      expect(seen?.sessionID).toBe(result.metadata.sessionId)
    }),
  )

  it.instance("prevents subagents from launching subagents by default", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "child" })
      const nestedAssistant = yield* sessions.updateMessage({
        ...assistant,
        id: MessageID.ascending(),
        parentID: MessageID.ascending(),
        sessionID: child.id,
      })
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let asked = false

      const exit = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: child.id,
            messageID: nestedAssistant.id,
            agent: "general",
            abort: new AbortController().signal,
            extra: { promptOps: stubOps() },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.sync(() => (asked = true)),
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      expect(asked).toBe(false)
      expect(yield* sessions.children(child.id)).toHaveLength(0)
    }),
  )

  it.instance(
    "allows nested subagents up to the configured depth",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { chat, assistant } = yield* seed()
        const child = yield* sessions.create({ parentID: chat.id, title: "child" })
        const nestedAssistant = yield* sessions.updateMessage({
          ...assistant,
          id: MessageID.ascending(),
          parentID: MessageID.ascending(),
          sessionID: child.id,
        })
        const tool = yield* TaskTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: child.id,
            messageID: nestedAssistant.id,
            agent: "general",
            abort: new AbortController().signal,
            extra: { promptOps: stubOps() },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect((yield* sessions.get(result.metadata.sessionId)).parentID).toBe(child.id)
      }),
    { config: { subagent_depth: 2 } },
  )

  it.instance(
    "execute shapes child permissions for task, todowrite, and primary tools",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { chat, assistant } = yield* seed()
        const tool = yield* TaskTool
        const def = yield* tool.init()
        let seen: SessionPrompt.PromptInput | undefined
        const promptOps = stubOps({ onPrompt: (input) => (seen = input) })

        const result = yield* def.execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "reviewer",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        const child = yield* sessions.get(result.metadata.sessionId)
        expect(child.parentID).toBe(chat.id)
        expect(child.agent).toBe("reviewer")
        expect(child.permission).toEqual([
          {
            permission: "todowrite",
            pattern: "*",
            action: "deny",
          },
          {
            permission: "bash",
            pattern: "*",
            action: "deny",
          },
          {
            permission: "read",
            pattern: "*",
            action: "deny",
          },
        ])
        expect(seen?.tools).toBeUndefined()
      }),
    {
      config: {
        agent: {
          reviewer: {
            mode: "subagent",
            permission: {
              task: "allow",
            },
          },
        },
        experimental: {
          primary_tools: ["bash", "read"],
        },
      },
    },
  )

  it.instance("rejects background execution when the experiment is disabled", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const exit = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
            background: true,
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps: stubOps() },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  it.instance("promotes a running foreground task without restarting it", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const ready = yield* Deferred.make<void>()
      const done = yield* Deferred.make<void>()
      const injected = yield* Deferred.make<SessionPrompt.PromptInput>()
      let runs = 0
      const promptOps: TaskPromptOps = {
        cancel: () => Effect.void,
        resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
        prompt: (input) => {
          if (input.sessionID === chat.id) {
            return Deferred.succeed(injected, input).pipe(Effect.as(reply(input, "injected")))
          }
          return Effect.gen(function* () {
            runs += 1
            yield* Deferred.succeed(ready, undefined)
            yield* Deferred.await(done)
            return reply(input, "background done")
          })
        },
      }

      const fiber = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(ready)
      const job = (yield* jobs.list())[0]
      expect(job).toBeDefined()
      if (!job) throw new Error("task job not found")
      expect(job.metadata?.parentSessionId).toBe(chat.id)
      yield* jobs.promote(job.id)

      const result = yield* Fiber.join(fiber)
      expect(result.metadata.background).toBe(true)
      expect(result.output).toContain(`state="running"`)
      expect((yield* jobs.get(result.metadata.sessionId))?.status).toBe("running")
      expect(runs).toBe(1)

      yield* Deferred.succeed(done, undefined)
      expect((yield* jobs.wait({ id: result.metadata.sessionId })).info?.output).toBe("background done")
      expect((yield* Deferred.await(injected)).parts[0]?.type).toBe("text")
      expect(runs).toBe(1)
    }),
  )

  background.instance("execute launches background tasks without waiting for completion", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const job = yield* jobs.get(result.metadata.sessionId)
      expect(result.metadata.background).toBe(true)
      expect(result.output).toContain(`state="running"`)
      expect(job?.status).toBe("running")
    }),
  )

  background.instance("background task completion waits for running updates", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const first = defer<void>()
      const second = defer<void>()
      const updated = defer<SessionPrompt.PromptInput>()
      const injected = defer<SessionPrompt.PromptInput>()
      let prompts = 0
      const promptOps: TaskPromptOps = {
        ...stubOps(),
        prompt: (input) => {
          if (input.sessionID === chat.id) {
            injected.resolve(input)
            return Effect.succeed(reply(input, "done"))
          }
          prompts++
          if (prompts === 1) return Effect.promise(() => first.promise).pipe(Effect.as(reply(input, "first done")))
          updated.resolve(input)
          return Effect.promise(() => second.promise).pipe(Effect.as(reply(input, "second done")))
        },
      }
      const context = {
        sessionID: chat.id,
        messageID: assistant.id,
        agent: "build",
        abort: new AbortController().signal,
        extra: { promptOps },
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }

      const started = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        context,
      )
      const result = yield* def.execute(
        {
          description: "add investigation scope",
          prompt: "also inspect cancellation",
          subagent_type: "general",
          task_id: started.metadata.sessionId,
        },
        context,
      )

      expect(result.metadata.sessionId).toBe(started.metadata.sessionId)
      expect(result.metadata.background).toBe(true)
      expect(result.output).toContain("Background task updated")
      first.resolve()
      expect((yield* jobs.get(started.metadata.sessionId))?.status).toBe("running")
      expect((yield* Effect.promise(() => updated.promise)).parts).toEqual([
        { type: "text", text: "also inspect cancellation" },
      ])

      second.resolve()
      const waited = yield* jobs.wait({ id: started.metadata.sessionId, timeout: 1_000 })
      expect(waited.info?.status).toBe("completed")
      expect(waited.info?.output).toBe("second done")
      const notification = yield* Effect.promise(() => injected.promise)
      expect(notification.variant).toBe("xhigh")
      expect(notification.parts[0]?.type).toBe("text")
      if (notification.parts[0]?.type === "text") expect(notification.parts[0].text).toContain("second done")
    }),
  )

  background.instance("background tasks complete through the background job service", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps: stubOps({ text: "background done" }) },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("completed")
      expect(waited.info?.output).toBe("background done")
    }),
  )

  background.instance("background task completion does not wait for the parent async prompt", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps({ text: "background done" }),
              prompt: (input) =>
                input.sessionID === chat.id ? Effect.never : Effect.succeed(reply(input, "background done")),
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("completed")
    }),
  )

  background.instance("removing the parent session cancels running background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* sessions.remove(chat.id)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  background.instance("removing the child task session cancels its running background task", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* sessions.remove(result.metadata.sessionId)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  background.instance("cancelling the parent run cancels running background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* runState.cancel(chat.id)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  it.instance("cancelling a child run cancels its own pre-runner task job", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const sessions = yield* Session.Service
      const { chat } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "child" })

      yield* jobs.start({
        id: child.id,
        type: "task",
        metadata: { parentSessionId: chat.id, sessionId: child.id },
        run: Effect.never,
      })

      yield* runState.cancel(child.id)

      expect((yield* jobs.get(child.id))?.status).toBe("cancelled")
    }),
  )

  it.instance("cancelling a parent run recursively cancels descendant background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const sessions = yield* Session.Service
      const { chat } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "child" })
      const grandchild = yield* sessions.create({ parentID: child.id, title: "grandchild" })

      yield* jobs.start({
        id: child.id,
        type: "task",
        metadata: { parentSessionId: chat.id, sessionId: child.id },
        run: Effect.never,
      })
      yield* jobs.start({
        id: grandchild.id,
        type: "task",
        metadata: { parentSessionId: child.id, sessionId: grandchild.id },
        run: Effect.never,
      })

      yield* runState.cancel(chat.id)

      expect((yield* jobs.get(child.id))?.status).toBe("cancelled")
      expect((yield* jobs.get(grandchild.id))?.status).toBe("cancelled")
    }),
  )

  for (const excludeSubagents of [undefined, [], ["excluded-worker"], ["excluded-worker*"]]) {
    it.instance(
      `routes new tasks, pins the model on resume, and rejects an invalid Jev choice (exclude_subagents=${JSON.stringify(excludeSubagents)})`,
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const { chat, assistant } = yield* seed()
          const tool = yield* TaskTool
          let promptInput: SessionPrompt.PromptInput | undefined
          const lastPrompt = () => promptInput
          const promptOps = stubOps({ onPrompt: (input) => (promptInput = input) })
          const originalFetch = globalThis.fetch
          const originalAuthContent = process.env.OPENCODE_AUTH_CONTENT
          let expectedRole = "general"
          let calls = 0
          let selection = "openai-llm/router-test-model:high"

          process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({
            "decision-llm": { type: "api", key: "synthetic-test-key" },
            "openai-llm": { type: "api", key: "synthetic-test-key" },
          })

          try {
            const def = yield* tool.init()
            globalThis.fetch = (async (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]): Promise<Response> => {
              calls++
              expect(String(url)).toBe("https://router-test.invalid/v1/systemone")
              expect(options?.method).toBe("POST")
              expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer synthetic-test-key")
              const body = JSON.parse(String(options?.body))
              expect(body.model).toBe("jev-latest")
              expect(body.state.subagent_role).toBe(expectedRole)
              expect(body.state).not.toHaveProperty("candidates")
              expect(body.questions.model_route.criteria["openai-llm/router-test-model:high"]).toContain("75,80,70")
              expect(Object.keys(body.questions.model_route.criteria)).toContain("openai-llm/router-test-model:high")
              return new Response(JSON.stringify({
                answers: { model_route: { type: "choice", choice: selection } },
              }), { status: 200, headers: { "Content-Type": "application/json" } })
            }) as typeof fetch
            const run = (taskId?: string, role = "general") => def.execute(
              {
                description: "inspect synthetic source",
                prompt: "Read a synthetic module without changing files",
                subagent_type: role,
                ...(taskId ? { task_id: taskId } : {}),
              },
              {
                sessionID: chat.id,
                messageID: assistant.id,
                agent: "build",
                abort: new AbortController().signal,
                extra: { promptOps },
                messages: [],
                metadata: () => Effect.void,
                ask: () => Effect.void,
              },
            )

            const first = yield* run()
            expect(calls).toBe(1)
            expect(first.metadata.routerBackend).toBe("jev")
            expect(first.metadata.variant).toBe("high")
            expect(lastPrompt()?.model).toEqual({
              providerID: ProviderV2.ID.make("openai-llm"),
              modelID: ModelV2.ID.make("router-test-model"),
            })
            expect(lastPrompt()?.variant).toBe("high")
            const child = (yield* sessions.children(chat.id))[0]
            expect(child?.id).toBe(first.metadata.sessionId)
            expect(child?.model).toMatchObject({
              providerID: "openai-llm",
              id: "router-test-model",
              variant: "high",
            })
            expect(child?.metadata?.task_model_router).toBe(true)

            const generation = yield* InstanceState.generation
            const routerConfig = { enabled: true }
            TaskRouterRuntime.set(generation, routerConfig, false)
            try {
              // A marked routed session stays pinned while routing is turned off.
              yield* run(child!.id)
              expect(calls).toBe(1)
              expect(lastPrompt()?.variant).toBe("high")

              // Sessions created before the marker existed retain their saved model
              // without being misreported as newly routed sessions.
              const legacy = yield* sessions.create({
                parentID: chat.id, agent: "general",
                model: { providerID: ProviderV2.ID.make("openai-llm"), id: ModelV2.ID.make("router-test-model"), variant: "high" },
              })
              const resumedLegacy = yield* run(legacy.id)
              expect(resumedLegacy.metadata).not.toHaveProperty("routerBackend")
              expect(lastPrompt()?.variant).toBe("high")
              expect(calls).toBe(1)
              yield* sessions.remove(legacy.id)
            } finally {
              TaskRouterRuntime.reset(generation, routerConfig)
            }
            yield* run(child!.id)
            expect(calls).toBe(1)
            expect((yield* sessions.children(chat.id))).toHaveLength(1)

            // Router is enabled, but an unmarked pre-router child is not retroactively routed.
            const unmarked = yield* sessions.create({
              parentID: chat.id,
              agent: "general",
              model: {
                providerID: ProviderV2.ID.make("openai-llm"),
                id: ModelV2.ID.make("router-test-model"),
                variant: "high",
              },
            })
            const resumedUnmarked = yield* run(unmarked.id)
            expect(resumedUnmarked.metadata).not.toHaveProperty("routerBackend")
            expect(lastPrompt()?.variant).toBe("high")
            expect(calls).toBe(1)
            yield* sessions.remove(unmarked.id)

            selection = "openai-llm/unapproved-model:high"
            const failed = yield* run().pipe(Effect.exit)
            expect(Exit.isFailure(failed)).toBe(true)
            expect(calls).toBe(2)
            expect((yield* sessions.children(chat.id))).toHaveLength(1)

            selection = "no_qualified_candidate"
            promptInput = undefined
            const refusal = yield* run().pipe(Effect.exit)
            expect(Exit.isFailure(refusal)).toBe(true)
            if (Exit.isFailure(refusal)) {
              expect(Cause.pretty(refusal.cause)).toContain("Task router found no qualified candidate; task not started")
            }
            expect(calls).toBe(3)
            expect(promptInput).toBeUndefined()
            expect((yield* sessions.children(chat.id))).toHaveLength(1)

            // A matching parent/role alone must not authorize a disallowed resume model.
            const disallowed = yield* sessions.create({
              parentID: chat.id,
              agent: "general",
              model: {
                providerID: ProviderV2.ID.make("openai-llm"),
                id: ModelV2.ID.make("unapproved-model"),
                variant: "high",
              },
              metadata: { task_model_router: true },
            })
            const rejected = yield* run(disallowed.id).pipe(Effect.exit)
            expect(Exit.isFailure(rejected)).toBe(true)
            expect(calls).toBe(3)

            selection = "openai-llm/router-test-model:high"
            expectedRole = "custom-worker"
            const custom = yield* run(undefined, expectedRole)
            expect(calls).toBe(4)
            expect(custom.metadata.routerBackend).toBe("jev")
            expect(lastPrompt()?.agent).toBe(expectedRole)
            expect(lastPrompt()?.variant).toBe("high")
            yield* run(custom.metadata.sessionId, expectedRole)
            expect(calls).toBe(4)
            expect(lastPrompt()?.variant).toBe("high")

            expectedRole = "excluded-worker"
            const excluded = yield* run(undefined, expectedRole)
            const isExcluded = excludeSubagents?.includes(expectedRole) === true
            expect(calls).toBe(isExcluded ? 4 : 5)
            if (isExcluded) {
              expect(excluded.metadata).not.toHaveProperty("routerBackend")
              expect(lastPrompt()?.model).toMatchObject({ providerID: "openai-llm", modelID: "router-test-model" })
              expect((yield* sessions.get(excluded.metadata.sessionId)).metadata?.task_model_router).not.toBe(true)
            } else expect(excluded.metadata.routerBackend).toBe("jev")

            // A marked session remains pinned even if its role is now excluded.
            const pinned = yield* sessions.create({
              parentID: chat.id, agent: expectedRole,
              model: { providerID: ProviderV2.ID.make("openai-llm"), id: ModelV2.ID.make("router-test-model"), variant: "high" },
              metadata: { task_model_router: true },
            })
            const beforeResume = calls
            const resumed = yield* run(pinned.id, expectedRole)
            expect(calls).toBe(beforeResume)
            expect(resumed.metadata.routerBackend).toBe("jev")
            expect(lastPrompt()?.variant).toBe("high")

            TaskRouterRuntime.set(generation, routerConfig, false)
            try {
              const fixed = yield* run(undefined, "excluded-worker")
              expect(calls).toBe(beforeResume)
              expect(fixed.metadata).not.toHaveProperty("routerBackend")
              expect(lastPrompt()?.model).toMatchObject({ providerID: "openai-llm", modelID: "router-test-model" })
            } finally {
              TaskRouterRuntime.reset(generation, routerConfig)
            }

            const primary = yield* run(undefined, "primary-worker")
            expect(calls).toBe(beforeResume)
            expect(primary.metadata).not.toHaveProperty("routerBackend")
          } finally {
            globalThis.fetch = originalFetch
            if (originalAuthContent === undefined) delete process.env.OPENCODE_AUTH_CONTENT
            else process.env.OPENCODE_AUTH_CONTENT = originalAuthContent
          }
        }),
      {
        config: {
          agent: {
            "custom-worker": { mode: "subagent" },
            "excluded-worker": { mode: "all", model: "openai-llm/router-test-model" },
            "primary-worker": { mode: "primary", model: "openai-llm/router-test-model" },
          },
          provider: {
            "decision-llm": {
              name: "Synthetic Jev provider",
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL: "https://router-test.invalid/v1" },
              models: {
                "jev-latest": {
                  name: "Synthetic Jev Decision Model",
                  tool_call: false,
                  modalities: { input: ["text"], output: ["text"] },
                  limit: { context: 32768, output: 1024 },
                },
              },
            },
            "openai-llm": {
              name: "Synthetic router test provider",
              npm: "@ai-sdk/openai-compatible",
              models: {
                "router-test-model": {
                  name: "Synthetic router test model",
                  tool_call: true,
                  modalities: { input: ["text"], output: ["text"] },
                  limit: { context: 16384, output: 1024 },
                  variants: { high: {} },
                },
              },
            },
          },
          experimental: {
            task_model_router: {
              backend: "jev",
              model: "decision-llm/jev-latest",
              allow: ["openai-llm/router-test-model:high"],
              exclude: [],
              ...(excludeSubagents === undefined ? {} : { exclude_subagents: excludeSubagents }),
              minimum_quality_model: "openai-llm/router-reference-model:max",
              quality_dimensions: ["coding", "reasoning", "agentic"],
              metadata_file: new URL("../fixture/router-synthetic-metadata.json", import.meta.url).pathname,
            },
          },
        },
      },
    )
  }
})
