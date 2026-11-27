import * as InstanceState from "@/effect/instance-state"
import { InstanceRegistry } from "@/effect/instance-registry"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { Plugin } from "@/plugin"
import { Pty } from "@opencode-ai/core/pty"
import { PtyProtocol } from "@opencode-ai/core/pty/protocol"
import { PtyID } from "@opencode-ai/core/pty/schema"
import { PtyTicket } from "@opencode-ai/core/pty/ticket"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Shell } from "@opencode-ai/core/shell"
import { CorsConfig, isAllowedRequestOrigin, type CorsOptions } from "@opencode-ai/server/cors"
import {
  PTY_CONNECT_TICKET_QUERY,
  PTY_CONNECT_TOKEN_HEADER,
  PTY_CONNECT_TOKEN_HEADER_VALUE,
} from "@/server/shared/pty-ticket"
import { Context, Effect, Layer, Option, Queue, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import * as Socket from "effect/unstable/socket/Socket"
import { InstanceHttpApi } from "../api"
import * as ApiError from "../errors"
import { CursorQuery, PtyConnectApi } from "../groups/pty"
import { WebSocketTracker } from "../websocket-tracker"

function validOrigin(request: HttpServerRequest.HttpServerRequest, opts: CorsOptions | undefined) {
  return isAllowedRequestOrigin(request.headers.origin, request.headers.host, opts)
}

const ticketScope = Effect.gen(function* () {
  const instance = yield* InstanceRef
  const workspaceID = yield* WorkspaceRef
  return { directory: instance?.directory, workspaceID }
})

class PtyGenerationClosed extends Schema.TaggedErrorClass<PtyGenerationClosed>()("PtyGenerationClosed", {}) {}

const legacyPtyAccess = Effect.gen(function* () {
  const locations = yield* LocationServiceMap.Service
  // Both legacy groups share this owner table and map in the app layer. Do not
  // invalidate a directory for a generation that never acquired its entry.
  const owners = new Map<string, InstanceRegistry.Generation>()
  const refFor = (directory: string) => Location.Ref.make({ directory: AbsolutePath.make(directory) })
  const unregister = InstanceRegistry.registerDisposer(async (generation) => {
    const { directory } = generation
    if (owners.get(directory) !== generation) return
    await Effect.runPromise(locations.invalidate(refFor(directory)))
    if (owners.get(directory) === generation) owners.delete(directory)
  })
  yield* Effect.addFinalizer(() => Effect.sync(unregister))

  return Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
    const context = yield* InstanceState.context
    const generation = InstanceRegistry.generationFor(context)
    const { directory } = generation
    return yield* InstanceRegistry.withAdmission(
      generation,
      Effect.gen(function* () {
        const owner = owners.get(directory)
        if (owner && owner !== generation) return yield* new PtyGenerationClosed()
        owners.set(directory, generation)
        return yield* effect.pipe(Effect.provide(locations.get(refFor(directory))))
      }),
      () => Effect.fail(new PtyGenerationClosed()),
    )
  })
})

class LegacyPtyAccess extends Context.Service<LegacyPtyAccess, Effect.Success<typeof legacyPtyAccess>>()(
  "@opencode/LegacyPtyAccess",
) {}

const legacyPtyLayer = Layer.effect(LegacyPtyAccess, legacyPtyAccess).pipe(Layer.provide(locationServiceMapLayer))

const ptyNotFound = (ptyID: PtyID) => new ApiError.PtyNotFoundError({ ptyID, message: `PTY session not found: ${ptyID}` })

// Legacy surface compatibility: before exited-session retention, sessions vanished the moment
// their process exited. These routes preserve that observable behavior — exited sessions are
// invisible here — while the canonical /api/pty surface exposes them until removal.
export const ptyHandlers = HttpApiBuilder.group(InstanceHttpApi, "pty", (handlers) =>
  Effect.gen(function* () {
    const tickets = yield* PtyTicket.Service
    const cors = yield* CorsConfig
    const plugin = yield* Plugin.Service
    const pty = yield* LegacyPtyAccess

    const shells = Effect.fn("PtyHttpApi.shells")(function* () {
      return yield* Effect.promise(() => Shell.list())
    })

    const list = Effect.fn("PtyHttpApi.list")(function* () {
      const sessions = yield* pty(Pty.Service.use((service) => service.list())).pipe(
        Effect.catchTag("PtyGenerationClosed", () => Effect.succeed([])),
      )
      return sessions.filter((info) => info.status === "running")
    })

    const create = Effect.fn("PtyHttpApi.create")(function* (ctx: { payload: typeof Pty.CreateInput.Type }) {
      const cwd = ctx.payload.cwd || (yield* InstanceState.context).directory
      const shell = yield* plugin.trigger("shell.env", { cwd }, { env: {} as Record<string, string> })
      return yield* pty(
        Pty.Service.use((service) =>
          service.create({
            ...ctx.payload,
            args: ctx.payload.args ? [...ctx.payload.args] : undefined,
            cwd,
            env: { ...ctx.payload.env, ...shell.env },
          }),
        ),
      ).pipe(Effect.catchTag("PtyGenerationClosed", () => new HttpApiError.BadRequest({})))
    })

    const get = Effect.fn("PtyHttpApi.get")(function* (ctx: { params: { ptyID: PtyID } }) {
      return yield* pty(Pty.Service.use((service) => service.get(ctx.params.ptyID))).pipe(
        Effect.catchTags({
          "Pty.NotFoundError": (error) => ptyNotFound(error.ptyID),
          PtyGenerationClosed: () => ptyNotFound(ctx.params.ptyID),
        }),
        Effect.flatMap((info) =>
          info.status === "running"
            ? Effect.succeed(info)
            : new ApiError.PtyNotFoundError({
                ptyID: ctx.params.ptyID,
                message: `PTY session not found: ${ctx.params.ptyID}`,
              }),
        ),
      )
    })

    const update = Effect.fn("PtyHttpApi.update")(function* (ctx: {
      params: { ptyID: PtyID }
      payload: typeof Pty.UpdateInput.Type
    }) {
      yield* get(ctx)
      return yield* pty(
        Pty.Service.use((service) =>
          service.update(ctx.params.ptyID, {
            ...ctx.payload,
            size: ctx.payload.size ? { ...ctx.payload.size } : undefined,
          }),
        ),
      ).pipe(
        Effect.catchTags({
          "Pty.NotFoundError": (error) => ptyNotFound(error.ptyID),
          PtyGenerationClosed: () => ptyNotFound(ctx.params.ptyID),
        }),
      )
    })

    const remove = Effect.fn("PtyHttpApi.remove")(function* (ctx: { params: { ptyID: PtyID } }) {
      yield* get(ctx)
      yield* pty(Pty.Service.use((service) => service.remove(ctx.params.ptyID))).pipe(
        Effect.catchTags({
          "Pty.NotFoundError": (error) => ptyNotFound(error.ptyID),
          PtyGenerationClosed: () => ptyNotFound(ctx.params.ptyID),
        }),
      )
      return true
    })

    const connectToken = Effect.fn("PtyHttpApi.connectToken")(function* (ctx: { params: { ptyID: PtyID } }) {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (request.headers[PTY_CONNECT_TOKEN_HEADER] !== PTY_CONNECT_TOKEN_HEADER_VALUE || !validOrigin(request, cors))
        return yield* new ApiError.PtyForbiddenError({ message: "Invalid PTY connect token request" })
      yield* get(ctx)
      return yield* tickets.issue({ ptyID: ctx.params.ptyID, ...(yield* ticketScope) })
    })

    return handlers
      .handle("shells", shells)
      .handle("list", list)
      .handle("create", create)
      .handle("get", get)
      .handle("update", update)
      .handle("remove", remove)
      .handle("connectToken", connectToken)
  }),
).pipe(Layer.provide(legacyPtyLayer))

export const ptyConnectHandlers = HttpApiBuilder.group(PtyConnectApi, "pty-connect", (handlers) =>
  Effect.gen(function* () {
    const tickets = yield* PtyTicket.Service
    const cors = yield* CorsConfig
    const pty = yield* LegacyPtyAccess

    return handlers.handleRaw(
      "connect",
      Effect.fn("PtyHttpApi.connect")(function* (ctx: {
        params: { ptyID: PtyID }
        request: HttpServerRequest.HttpServerRequest
      }) {
        if (!validOrigin(ctx.request, cors)) return HttpServerResponse.empty({ status: 403 })

        const ticket = new URL(ctx.request.url, "http://localhost").searchParams.get(PTY_CONNECT_TICKET_QUERY)
        if (ticket && !(yield* tickets.consume({ ticket, ptyID: ctx.params.ptyID, ...(yield* ticketScope) })))
          return HttpServerResponse.empty({ status: 403 })

        const exists = yield* pty(Pty.Service.use((service) => service.get(ctx.params.ptyID))).pipe(
          Effect.map((info) => info.status === "running"),
          Effect.catchTags({
            "Pty.NotFoundError": () => Effect.succeed(false),
            PtyGenerationClosed: () => Effect.succeed(false),
          }),
        )
        if (!exists) return HttpServerResponse.empty({ status: 404 })

        const query = Schema.decodeUnknownOption(CursorQuery)(yield* HttpServerRequest.ParsedSearchParams)
        if (Option.isNone(query)) return HttpServerResponse.empty({ status: 400 })
        const parsedCursor = query.value.cursor === undefined ? undefined : Number(query.value.cursor)
        const cursor =
          parsedCursor !== undefined && Number.isSafeInteger(parsedCursor) && parsedCursor >= -1
            ? parsedCursor
            : undefined
        const socket = yield* Effect.orDie(ctx.request.upgrade)
        const write = yield* socket.writer
        const closeAccepted = (event: Socket.CloseEvent) =>
          socket
            .runRaw(() => Effect.void, { onOpen: write(event).pipe(Effect.catch(() => Effect.void)) })
            .pipe(
              Effect.timeout("1 second"),
              Effect.catchReason("SocketError", "SocketCloseError", () => Effect.void),
              Effect.catch(() => Effect.void),
            )
        const registered = yield* WebSocketTracker.register(write(WebSocketTracker.SERVER_CLOSING_EVENT()))
        if (!registered) {
          yield* closeAccepted(WebSocketTracker.SERVER_CLOSING_EVENT())
          return HttpServerResponse.empty()
        }

        // Outbound frames flow through one queue drained by a single writer so replay, live
        // output, and the close frame keep their order.
        const outbox = yield* Queue.unbounded<string | Uint8Array | Socket.CloseEvent>()
        const attach = pty(
          Pty.Service.use((service) =>
            service.attach(ctx.params.ptyID, {
              cursor,
              onData: (chunk) => Queue.offerUnsafe(outbox, chunk),
              onEnd: () => Queue.offerUnsafe(outbox, new Socket.CloseEvent(1000)),
            }),
          ),
        ).pipe(
          Effect.catchTags({
            "Pty.NotFoundError": () =>
              closeAccepted(new Socket.CloseEvent(4404, "session not found")).pipe(Effect.as(undefined)),
            "Pty.ExitedError": () =>
              closeAccepted(new Socket.CloseEvent(4404, "session not found")).pipe(Effect.as(undefined)),
            PtyGenerationClosed: () =>
              closeAccepted(new Socket.CloseEvent(4404, "session not found")).pipe(Effect.as(undefined)),
          }),
        )
        return yield* Effect.acquireUseRelease(
          attach,
          (attachment) => Effect.gen(function* () {
            if (!attachment) return HttpServerResponse.empty()

            for (const chunk of PtyProtocol.chunks(attachment.replay)) Queue.offerUnsafe(outbox, chunk)
            Queue.offerUnsafe(outbox, PtyProtocol.metaFrame(attachment.cursor))
            attachment.activate()

            const drain = Effect.gen(function* () {
              while (true) {
                const item = yield* Queue.take(outbox)
                yield* write(item)
                if (item instanceof Socket.CloseEvent) return
              }
            })

            // The reader runs concurrently with the writer. The generation
            // lease ended at attach; detach also covers setup failures.
            yield* Effect.race(
              drain,
              socket.runRaw((message) => {
                const decoded = PtyProtocol.decodeInput(message)
                if (decoded !== undefined) attachment.write(decoded)
              }),
            ).pipe(
              Effect.catchReason("SocketError", "SocketCloseError", () => Effect.void),
              Effect.orDie,
            )
            return HttpServerResponse.empty()
          }),
          (attachment) => Effect.sync(() => attachment?.detach()),
        )
      }),
    )
  }),
).pipe(Layer.provide(legacyPtyLayer))
