export * as Integration from "./integration.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { FetchHttpClient } from "effect/http"
import { EffectFlock } from "@opencode/util/effect-flock"
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Equal,
  Exit,
  Fiber,
  Layer,
  Queue,
  Schema,
  Scope,
  Stream,
  SynchronizedRef,
  Types,
} from "effect"
import { Integration } from "@opencode/schema/integration"
import type { Provider } from "@opencode/schema/provider"
import { Credential } from "./credential.js"
import { Database } from "./database/database.js"
import { State } from "./state.js"
import { Bus } from "./bus.js"
import { IntegrationConnection } from "./integration/connection.js"
import { CodexResponses } from "./integration/codex-responses.js"
import { CodexQuota } from "./integration/codex-quota.js"
import { CodexAliasNamespace } from "./integration/codex-alias-namespace.js"
import { ManagedPolicy } from "./managed-policy.js"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { Form } from "./form.js"
import type { ManagedOAuth } from "@opencode/plugin/managed-oauth"
import type { PluginManagedOAuth } from "./plugin/managed-oauth.js"
import type { ManagedModelCatalog } from "./plugin/managed-oauth-catalog.js"
import { NativeOAuthAdmission } from "./integration/native-oauth-admission.js"

export const ID = Integration.ID
export type ID = Integration.ID

export const MethodID = Integration.MethodID
export type MethodID = Integration.MethodID

export const AttemptID = Integration.AttemptID
export type AttemptID = typeof AttemptID.Type

export const OAuthMethod = Integration.OAuthMethod
export type OAuthMethod = Integration.OAuthMethod

export const CommandMethod = Integration.CommandMethod
export type CommandMethod = Integration.CommandMethod

export const KeyMethod = Integration.KeyMethod
export type KeyMethod = Integration.KeyMethod

export const ExternalMethod = Integration.ExternalMethod
export type ExternalMethod = Integration.ExternalMethod

export const EnvMethod = Integration.EnvMethod
export type EnvMethod = Integration.EnvMethod

export const Method = Integration.Method
export type Method = Integration.Method

export const Info = Integration.Info
export type Info = Integration.Info

export type OAuthAuthorization = {
  readonly url: string
  readonly instructions: string
  readonly expiresAt?: number
} & (
  | {
      readonly mode: "auto"
      readonly callback: Effect.Effect<Credential.OAuth, unknown>
      /** Hands `callback` the redirect URL a user pasted, for when the browser cannot reach this machine. */
      readonly submit?: (redirect: string) => Effect.Effect<void, unknown>
    }
  | {
      readonly mode: "code"
      readonly callback: (code: string) => Effect.Effect<Credential.OAuth, unknown>
    }
)

export interface OAuthImplementation {
  readonly integrationID: ID
  readonly method: OAuthMethod
  readonly authorize: (answer: Form.Answer) => Effect.Effect<OAuthAuthorization, unknown, Scope.Scope>
  readonly refresh?: (credential: Credential.OAuth) => Effect.Effect<Credential.OAuth, unknown>
  /** Signs the credential out remotely before it is removed; a failure is logged and removal continues. */
  readonly revoke?: (credential: Credential.OAuth) => Effect.Effect<void, unknown>
  readonly label?: (credential: Credential.OAuth) => string | undefined
}

export interface KeyImplementation {
  readonly integrationID: ID
  readonly method: KeyMethod
}

export interface ExternalImplementation {
  readonly integrationID: ID
  readonly method: ExternalMethod
}

export interface CommandImplementation {
  readonly integrationID: ID
  readonly method: CommandMethod
}

export interface EnvImplementation {
  readonly integrationID: ID
  readonly method: EnvMethod
}

export type Implementation =
  | OAuthImplementation
  | CommandImplementation
  | KeyImplementation
  | ExternalImplementation
  | EnvImplementation

export const Attempt = Integration.Attempt
export type Attempt = Integration.Attempt

export const AttemptStatus = Integration.AttemptStatus
export type AttemptStatus = typeof AttemptStatus.Type

export const CommandAttempt = Integration.CommandAttempt
export type CommandAttempt = Integration.CommandAttempt

export const CommandAttemptStatus = Integration.CommandAttemptStatus
export type CommandAttemptStatus = Integration.CommandAttemptStatus

export class CodeRequiredError extends Schema.TaggedError<CodeRequiredError>()("Integration.CodeRequired", {
  attemptID: AttemptID,
}) {}

export class AuthorizationError extends Schema.TaggedError<AuthorizationError>()("Integration.Authorization", {
  cause: Schema.Defect(),
}) {
  override get message() {
    const cause = this.cause
    if (cause instanceof Error && cause.message) return cause.message
    return "Authorization failed"
  }
}

export class AttemptNotFoundError extends Schema.TaggedError<AttemptNotFoundError>()("Integration.AttemptNotFound", {
  integrationID: ID,
  attemptID: AttemptID,
}) {}

export type Error = CodeRequiredError | AuthorizationError | AttemptNotFoundError

export { Event } from "@opencode/schema/integration"

export const Ref = Integration.Ref
export type Ref = Integration.Ref

type Entry = {
  ref: Types.DeepMutable<Ref>
  methods: Method[]
  implementations: Map<MethodID, OAuthImplementation>
  nativeOAuth: Map<MethodID, OAuthImplementation>
  aliasOAuth: Map<MethodID, CodexAliasOAuth>
}

type Data = {
  integrations: Map<ID, Entry>
}

type CodexAlias = {
  readonly providerID: Provider.ID
  readonly integrationID: ID
}

export type AliasPolicy = {
  /** Checks current policy before login and at the write, including the policy account once known. */
  readonly check: (target: ID, account: string | undefined, operation: "login" | "rename") => Effect.Effect<void, AuthorizationError>
  /** Checks use policy without applying connect-only restrictions to an existing login. */
  readonly allowsUse: (target: ID, account: string) => Effect.Effect<boolean>
}

type CodexAliasOAuth = AliasPolicy & {
  readonly native: OAuthImplementation
  readonly label: string
  readonly accountClaim: ManagedOAuth["accountClaim"]
  readonly allowsRefresh: (metadata: Readonly<Record<string, unknown>> | undefined) => boolean
  readonly transport: CodexResponses.TransportPolicy
  readonly guard: PluginManagedOAuth.Guard
  readonly catalog?: Effect.Effect<ManagedModelCatalog>
}

type UsableAlias = {
  readonly credentialID: Credential.ID
  readonly catalog?: ManagedModelCatalog
  readonly current: () => boolean
}

const openai = ID.make("openai")
const isManagedMethod = (integrationID: ID, methodID: MethodID) =>
  integrationID === openai && CodexResponses.isManagedSlot(methodID)
const aliasForm = [
  { type: "string", key: "providerID", title: "Provider ID", required: true, pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" },
] as const satisfies readonly Form.Field[]

const aliasAccount = (registration: CodexAliasOAuth, value: Credential.OAuth) => {
  const account = value.metadata?.accountID
  if (typeof account !== "string" || !/^[A-Za-z0-9_-]+$/.test(account)) return
  const claim = registration.accountClaim(CodexResponses.bearerClaims(value.access) ?? {})
  if (claim === undefined || claim === account) return account
}

export type Editor = {
  list: () => readonly Types.DeepMutable<Ref>[]
  get: (id: ID) => Types.DeepMutable<Ref> | undefined
  update: (id: ID, update: (integration: Types.DeepMutable<Ref>) => void) => void
  remove: (id: ID) => void
  method: {
    list: (integrationID: ID) => readonly Method[]
    update: (implementation: Implementation) => void
    remove: (integrationID: ID, method: Method) => void
  }
}

type RegistryEditor = Editor & {
  registerNativeOAuth: (implementation: OAuthImplementation) => void
  registerCodexAliasOAuth: (registration: CodexAliasOAuth) => void
}

export interface Interface extends State.Transformable<Editor> {
  /** Revision of integration definitions; credential values remain owned by Credential. */
  readonly revision: () => number
  /** Registers a scoped transform over the integration registry. */
  /** Returns one integration with its methods and current connections. */
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  /** Returns all integrations with their methods and current connections. */
  readonly list: () => Effect.Effect<Info[]>
  /** @internal A single alias inventory for both the Provider fold and Integration connection projection. */
  readonly directory: (options?: { readonly catalog: true }) => Effect.Effect<{
    readonly entries: Info[]
    readonly aliases: ReadonlyMap<ID, Credential.ID>
    readonly usableAliases: ReadonlyMap<ID, UsableAlias>
  }>
  /** @internal Built-ins register native OAuth separately from the editor exposed to third-party plugins. */
  readonly registerNativeOAuth: (implementation: OAuthImplementation) => Effect.Effect<State.Registration, never, Scope.Scope>
  readonly nativeOAuth: (integrationID: ID, methodID: MethodID) => Effect.Effect<OAuthImplementation | undefined>
  /** @internal Installs a scoped delegation with a guard held by its exact activation. */
  readonly delegateNativeOAuth: (
    input: ManagedOAuth,
    guard: PluginManagedOAuth.Guard,
    policy: AliasPolicy,
    catalog?: Effect.Effect<ManagedModelCatalog>,
  ) => Effect.Effect<State.Registration, AuthorizationError, Scope.Scope>
  /** @internal Renames one local subscription alias without exchanging or revoking its grant. */
  readonly renameCodexAlias: (input: {
    readonly from: ID
    readonly to: ID
    readonly connectionID: Credential.ID
  }) => Effect.Effect<void, AuthorizationError>
  /** @internal Request capability, not a credential read. Ordinary providers have no binding. */
  readonly codexResponses: (
    alias: CodexAlias & {
      readonly purpose?: CodexResponses.Purpose
      readonly aliasOrigin?: Credential.ID
      readonly catalogCurrent: boolean
      readonly recheckCatalog?: Effect.Effect<boolean>
    },
  ) => Effect.Effect<CodexResponses.Binding | undefined, AuthorizationError>
  /** @internal Bound to one reader activation and this Location, never an HTTP credential resolver. */
  readonly subscriptionQuota: (reader: CodexQuota.Reader) => Effect.Effect<CodexQuota.Read>
  readonly connection: {
    /** Returns the active connection for one integration. */
    readonly active: (id: ID) => Effect.Effect<IntegrationConnection.Info | undefined>
    /** Resolves a connection into credential material or an external credential-source reference. */
    readonly resolve: (
      connection: IntegrationConnection.Info,
    ) => Effect.Effect<Credential.Value | undefined, AuthorizationError>
    /** Runs a key method and stores the resulting credential. */
    readonly key: (input: {
      /** Integration receiving the credential. */
      readonly integrationID: ID
      /** Secret entered by the user. */
      readonly key: string
      /** Values collected from the method's form fields. */
      readonly answer?: Form.Answer
      /** User-facing label for the stored credential. */
      readonly label?: string
    }) => Effect.Effect<void, AuthorizationError>
    /** Runs an external method and stores a reference configured by its form answers. */
    readonly external: (input: {
      /** Integration receiving the credential. */
      readonly integrationID: ID
      /** External method that defines the form and credential source. */
      readonly methodID: MethodID
      /** Values collected from the method's form fields. */
      readonly answer?: Form.Answer
      /** User-facing label for the stored credential. */
      readonly label?: string
    }) => Effect.Effect<void, AuthorizationError>
    /** Selects a stored credential as the active integration connection. */
    readonly activate: (credentialID: Credential.ID) => Effect.Effect<void>
    /** Updates a stored credential exposed as a connection. */
    readonly update: (
      credentialID: Credential.ID,
      updates: Partial<Pick<Credential.Info, "label">>,
    ) => Effect.Effect<void>
    /** Removes a stored credential connection. */
    readonly remove: (credentialID: Credential.ID) => Effect.Effect<void>
    /** Reports or clears a runtime problem with a connection; `get` and `list` project it onto the connection. */
    readonly status: (input: {
      readonly integrationID: ID
      readonly connection: IntegrationConnection.Info
      readonly status: IntegrationConnection.Status | undefined
    }) => Effect.Effect<void>
  }
  readonly oauth: {
    /** Starts a stateful OAuth attempt. */
    readonly connect: (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly answer?: Form.Answer
      readonly label?: string
    }) => Effect.Effect<Attempt, AuthorizationError>
    /** Returns the current state of an OAuth attempt. */
    readonly status: (input: {
      readonly integrationID: ID
      readonly attemptID: AttemptID
    }) => Effect.Effect<AttemptStatus, AttemptNotFoundError>
    /** Completes the attempt and stores its credential. */
    readonly complete: (input: {
      readonly integrationID: ID
      readonly attemptID: AttemptID
      readonly code?: string
    }) => Effect.Effect<void, CodeRequiredError | AuthorizationError | AttemptNotFoundError>
    /** Cancels an attempt and releases its resources. */
    readonly cancel: (input: { readonly integrationID: ID; readonly attemptID: AttemptID }) => Effect.Effect<void>
  }
  readonly command: {
    readonly connect: (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly label?: string
    }) => Effect.Effect<CommandAttempt, AuthorizationError>
    readonly status: (input: {
      readonly integrationID: ID
      readonly attemptID: AttemptID
    }) => Effect.Effect<CommandAttemptStatus, AttemptNotFoundError>
    readonly cancel: (input: { readonly integrationID: ID; readonly attemptID: AttemptID }) => Effect.Effect<void>
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Integration") {}

const attemptLifetime = Duration.toMillis(Duration.minutes(10))
const terminalRetention = Duration.toMillis(Duration.minutes(1))
const scrubInterval = Duration.seconds(30)

type AttemptTime = { created: number; expires: number }
type AliasAttempt = { readonly target: ID; readonly registration: CodexAliasOAuth }
type PendingAttempt = {
  status: "pending"
  completing: boolean
  persisting: boolean
  authorization: OAuthAuthorization
  integrationID: ID
  methodID: MethodID
  label?: string
  alias?: AliasAttempt
  scope: Scope.Closeable
  time: AttemptTime
}
type TerminalAttempt = {
  status: "complete" | "failed" | "expired"
  integrationID: ID
  message?: string
  removeAt: number
  time: AttemptTime
}
type AttemptEntry = PendingAttempt | TerminalAttempt

type PendingCommandAttempt = {
  status: "pending"
  integrationID: ID
  label?: string
  message?: string
  persisting: boolean
  scope: Scope.Closeable
  time: AttemptTime
}
type CommandAttemptEntry = PendingCommandAttempt | TerminalAttempt

type AttemptRef<Pending> = SynchronizedRef.SynchronizedRef<Map<AttemptID, Pending | TerminalAttempt>>

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const outbound = yield* FetchHttpClient.Fetch
    const bus = yield* Bus.Service
    const database = yield* Database.Service
    const flock = yield* EffectFlock.Service
    const namespace = yield* CodexAliasNamespace.Service
    const aliasList = Credential.codexAliases.list().pipe(Effect.provideService(Database.Service, database))
    const aliasPolicyInventory = Credential.codexAliases.policyInventory().pipe(Effect.provideService(Database.Service, database))
    const findAlias = (id: ID) =>
      Credential.codexAliases.find(id).pipe(Effect.provideService(Database.Service, database))
    const readAlias = (id: ID) =>
      Credential.codexAliases.get(id).pipe(Effect.provideService(Database.Service, database))
    const removeAlias = (id: Credential.ID) =>
      Credential.codexAliases.remove(id, commitAlias).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(Bus.Service, bus),
      )
    const processes = yield* AppProcess.Service
    const scope = yield* Scope.Scope
    const attempts = SynchronizedRef.makeUnsafe(new Map<AttemptID, AttemptEntry>())
    const commandAttempts = SynchronizedRef.makeUnsafe(new Map<AttemptID, CommandAttemptEntry>())
    // Runtime-only: statuses describe the current process's view of a connection and are not persisted.
    const statuses = new Map<string, IntegrationConnection.Status>()
    const statusKey = (integrationID: ID, connection: IntegrationConnection.Info) =>
      `${integrationID}:${IntegrationConnection.key(connection)}`
    const state = State.create<Data, RegistryEditor>({
      name: "integration",
      initial: () => ({ integrations: new Map() }),
      editor: (editor) => {
        const ensure = (id: ID): Entry => {
          const current = editor.integrations.get(id) ?? {
            ref: { id, name: id },
            methods: [],
            implementations: new Map(),
            nativeOAuth: new Map(),
            aliasOAuth: new Map(),
          }
          if (!editor.integrations.has(id)) editor.integrations.set(id, current)
          return current
        }
        return {
          list: () => Array.from(editor.integrations.values(), (entry) => entry.ref),
          get: (id) => editor.integrations.get(id)?.ref,
          update: (id, update) => {
            const current = ensure(id)
            update(current.ref)
            current.ref.id = id
          },
          remove: (id) => editor.integrations.delete(id),
          registerNativeOAuth: (implementation) => {
            const current = ensure(implementation.integrationID)
            const id = implementation.method.id
            if (isManagedMethod(implementation.integrationID, id) || current.nativeOAuth.has(id))
              throw new Error("Invalid or duplicate native OAuth method")
            current.nativeOAuth.set(id, implementation)
            updateMethod(implementation)
          },
          registerCodexAliasOAuth: (registration) => {
            const methodID = CodexResponses.managedSlot(registration.native.method.id)
            if (registration.native.integrationID !== openai || !methodID)
              throw new Error("Managed OAuth is not bound to an eligible native method")
            const current = ensure(openai)
            if (current.aliasOAuth.has(methodID)) throw new Error("Alias OAuth method already registered")
            current.aliasOAuth.set(methodID, registration)
            current.methods.push({
              id: methodID,
              type: "oauth",
              label: registration.label,
              form: aliasForm,
            })
          },
          method: {
            list: (integrationID) => editor.integrations.get(integrationID)?.methods ?? [],
            update: updateMethod,
            remove: (integrationID, method) => {
              if ("id" in method && isManagedMethod(integrationID, method.id)) return
              const current = editor.integrations.get(integrationID)
              if (!current) return
              const index = current.methods.findIndex((candidate) => sameMethod(candidate, method))
              if (index !== -1) current.methods.splice(index, 1)
              if (method.type === "oauth") current.implementations.delete(method.id)
            },
          },
        }

        function updateMethod(implementation: Implementation) {
          if ("id" in implementation.method && isManagedMethod(implementation.integrationID, implementation.method.id))
            return
          const current = ensure(implementation.integrationID)
          const index = current.methods.findIndex((method) => sameMethod(method, implementation.method))
          if (index === -1) current.methods.push(implementation.method)
          else current.methods[index] = implementation.method
          if ("authorize" in implementation) current.implementations.set(implementation.method.id, implementation)
        }
      },
      notify: State.changes(
        (data) =>
          Array.from(data.integrations.values(), (entry) => project(entry, resolveConnections(entry, []))).toSorted(
            (a, b) => a.name.localeCompare(b.name),
          ),
        () => bus.publish(Integration.Event.Updated, {}).pipe(Effect.asVoid),
      ),
    })
    yield* namespace.track({ revision: state.revision, occupied: (id) => state.get().integrations.has(ID.make(id)) })

    const sorted = new WeakMap<Map<ID, Entry>, Entry[]>()
    const sortedEntries = () => {
      const integrations = state.get().integrations
      const cached = sorted.get(integrations)
      if (cached) return cached
      const entries = Array.from(integrations.values()).toSorted((a, b) => a.ref.name.localeCompare(b.ref.name))
      sorted.set(integrations, entries)
      return entries
    }

    const createCredential = Effect.fnUntraced(function* (input: Parameters<Credential.Interface["create"]>[0]) {
      yield* requireOrdinaryTarget(input.integrationID)
      let label = input.label
      if (label === undefined) {
        const name = state.get().integrations.get(input.integrationID)?.ref.name ?? input.integrationID
        const labels = new Set((yield* credentials.list(input.integrationID)).map((credential) => credential.label))
        label =
          Array.from({ length: labels.size + 1 }, (_, index) => (index === 0 ? name : `${name} ${index + 1}`)).find(
            (candidate) => !labels.has(candidate),
          ) ?? name
      }
      return yield* authorize(credentials.create({ ...input, label }))
    })

    const resolveConnections = (entry: Entry | undefined, saved: readonly Credential.Info[]) => {
      const credentials = saved
        .map((credential) => ({
          type: "credential" as const,
          id: credential.id,
          label: credential.label,
          method: credential.value.type,
        }))
        .toReversed()
      const env = (entry?.methods ?? [])
        .filter((method) => method.type === "env")
        .flatMap((method) => method.names.filter((name) => process.env[name]))
        .map((name) => ({ type: "env" as const, name }))
      return [...credentials, ...env]
    }

    const aliasAuthorization = (message: string) => new AuthorizationError({ cause: new Error(message) })
    const idInUse = (id: ID) => aliasAuthorization(`Provider ID already in use: ${id}`)
    const aliasNames = aliasList.pipe(Effect.map((rows) => new Set<string>(rows.map((row) => row.integrationID))))
    const requireOrdinaryTarget = Effect.fnUntraced(function* (id: ID) {
      if (yield* namespace.read(findAlias(id)))
        return yield* aliasAuthorization("This Provider ID belongs to an OpenAI subscription login")
    })
    const occupied = (target: ID, aliases: ReadonlySet<string>) =>
      target === openai || aliases.has(target) || namespace.occupied(target, aliases)
    const checkAliasTarget = Effect.fnUntraced(function* (target: ID) {
      const inventory = Effect.gen(function* () {
        const alreadySaved = (yield* credentials.list(target)).length > 0
        return { alreadySaved, aliases: yield* aliasNames }
      })
      if (yield* namespace.project(inventory, ({ alreadySaved, aliases }) => alreadySaved || occupied(target, aliases)))
        return yield* idInUse(target)
    })
    const commitAlias: CodexAliasNamespace.Admission<AuthorizationError> = (write) =>
      Effect.scoped(Effect.gen(function* () {
        const commitScope = yield* Scope.Scope
        // Acquire SQLite first; hold the catalog barrier until COMMIT or ROLLBACK, not just the last statement.
        return yield* database.db.transaction(() => Effect.gen(function* () {
          yield* namespace.beginCommit.pipe(Scope.provide(commitScope))
          return yield* write
        }), { behavior: "immediate" }).pipe(
          Effect.mapError((cause) => cause instanceof AuthorizationError ? cause : new AuthorizationError({ cause })),
        )
      }))
    const admitAlias = (
      target: ID,
      current: () => boolean,
      check: Effect.Effect<void, AuthorizationError>,
    ): CodexAliasNamespace.Admission<AuthorizationError> =>
      (write) => commitAlias(Effect.gen(function* () {
        const aliases = yield* aliasNames
        if (!current()) return yield* aliasAuthorization("OpenAI subscription login is no longer available")
        yield* check
        if (occupied(target, aliases)) return yield* idInUse(target)
        // A cross-domain fold can also disable the trusted registration.
        if (!current()) return yield* aliasAuthorization("OpenAI subscription login is no longer available")
        return yield* write
      }))
    const bindCodexResponses = Effect.fn("Integration.codexResponses")(function* (
      input: Parameters<Interface["codexResponses"]>[0],
    ) {
      const providerID = ID.make(input.providerID)
      if (input.aliasOrigin !== undefined) {
        if (!input.purpose || providerID !== input.integrationID || !input.catalogCurrent)
          return yield* aliasAuthorization("OpenAI subscription aliases require their current catalog and a supported text request")
        const id = input.aliasOrigin
        const selected = yield* readAlias(providerID)
        if (selected?.id !== id || selected.value.type !== "oauth")
          return yield* aliasAuthorization("OpenAI subscription login changed before credential selection")
        const methodID = selected.value.methodID
        const registration = registeredAliasMethod(methodID)
        if (!registration) return yield* aliasAuthorization("OpenAI subscription login is not available")
        const implementation = () => registeredAliasMethod(methodID) === registration ? registration.native : undefined
        const active = () => readAlias(providerID).pipe(Effect.map((row) => row?.id === id ? row : undefined))
        const { value, admission } = yield* selectCodex(
          providerID, active, selected, implementation, registration, input.recheckCatalog,
        )
        const binding = CodexResponses.bind(
          value, admission, registration.transport,
          input.purpose === "session-primary" || input.purpose === "session-review",
        )
        if (!binding) return yield* aliasAuthorization("Bound Codex Responses credential is unavailable")
        return binding
      }
      if (yield* namespace.read(Effect.gen(function* () {
        return (yield* findAlias(providerID)) || (providerID !== input.integrationID && (yield* findAlias(input.integrationID)))
      })))
        return yield* aliasAuthorization("OpenAI subscription alias has no bound model definition")
      return undefined
    })

    const activeAliasMethod = (entry: Entry | undefined, slot: MethodID) => {
      const registration = entry?.aliasOAuth.get(slot)
      if (!registration) return
      if (registration.guard.current() && entry?.nativeOAuth.get(registration.native.method.id) === registration.native)
        return registration
    }
    const registeredAliasMethod = (methodID: MethodID) => {
      const slot = CodexResponses.managedSlot(methodID)
      return slot === undefined ? undefined : activeAliasMethod(state.get().integrations.get(openai), slot)
    }

    const selectCodex = Effect.fnUntraced(function* (
      owner: ID,
      active: () => Effect.Effect<Credential.Info | undefined>,
      selected: Credential.Info,
      implementation: (methodID: MethodID) => OAuthImplementation | undefined,
       aliasRegistration: CodexAliasOAuth,
      recheckCatalog?: Effect.Effect<boolean>,
    ) {
      const initial = selected.value
      const unavailable = aliasAuthorization("Bound Codex Responses credential is unavailable")
      if (initial.type !== "oauth" || !CodexResponses.isMethod(initial.methodID)) return yield* unavailable
      const method = implementation(initial.methodID)
      if (!method) return yield* unavailable
       const refresh = method.refresh
       const account = initial.metadata?.accountID
      if (typeof account !== "string" || account.length === 0)
        return yield* unavailable
       const policyAccount = ManagedPolicy.account(initial)
       const allowed = policyAccount
        ? aliasRegistration.guard.recheck.pipe(
            Effect.flatMap((current) => current ? aliasRegistration.allowsUse(owner, policyAccount) : Effect.succeed(false)),
          )
        : Effect.succeed(false)
       const sameAccount = (value: Credential.OAuth) => {
           return account === aliasAccount(aliasRegistration, value) &&
           ManagedPolicy.account(value) === policyAccount
       }
       if (!sameAccount(initial)) return yield* unavailable
       if (!(yield* allowed)) return yield* aliasAuthorization("Using this OpenAI subscription is blocked by policy")
      const value =
        Credential.expiring(initial, yield* Clock.currentTimeMillis) && refresh
          ? yield* credentials
              .refresh(selected.id, {
                 binding: { integrationID: owner, methodID: initial.methodID, codexAlias: true },
                stale: (stored, now) => sameAccount(stored) && Credential.expiring(stored, now),
                 refresh: (stored) => Effect.gen(function* () {
                      if (!(yield* allowed) || implementation(initial.methodID) !== method ||
                        !aliasRegistration.allowsRefresh(stored.metadata)) return yield* unavailable
                    const exchange = refresh(stored).pipe(Effect.provideService(NativeOAuthAdmission, {
                      check: allowed,
                      current: () => implementation(initial.methodID) === method,
                    }))
                    return yield* exchange.pipe(
                      Effect.flatMap((next) =>
                        sameAccount(next) && next.methodID === initial.methodID
                          ? Effect.succeed(next)
                          : Effect.fail(unavailable),
                      ),
                    )
                }),
              })
              .pipe(Effect.mapError(() => unavailable))
          : initial
      if (!value || !sameAccount(value) || Credential.expiring(value, yield* Clock.currentTimeMillis, 0) ||
        implementation(value.methodID) !== method)
        return yield* unavailable

      const admission = Effect.gen(function* () {
        if (recheckCatalog && !(yield* recheckCatalog)) return
        const fence = yield* namespace.dispatchFence
        const latest = yield* active()
        if (latest?.id !== selected.id || latest.integrationID !== owner || !Equal.equals(latest.value, value)) return
        if (!(yield* allowed)) return
        return yield* Clock.clockWith((clock) => Effect.succeed(() =>
          fence() && implementation(value.methodID) === method && !Credential.expiring(value, clock.currentTimeMillisUnsafe(), 0),
        ))
      })
      return { value, admission }
    })

    const subscriptionQuota: Interface["subscriptionQuota"] = (reader) =>
      Effect.sync(() => CodexQuota.make(outbound, reader, namespace.read(aliasList), (owner, id, current) => Effect.gen(function* () {
        const active = () => readAlias(owner)
        const selected = yield* active()
        if (selected?.id !== id || selected.value.type !== "oauth") return
        const registration = registeredAliasMethod(selected.value.methodID)
        if (!registration) return
        const implementation = (method: MethodID) =>
          current() && registeredAliasMethod(method) === registration ? registration.native : undefined
        const guard = {
          current: () => current() && registration.guard.current(),
          recheck: reader.recheck.pipe(Effect.flatMap((ok) => ok && current() ? registration.guard.recheck : Effect.succeed(false))),
        }
        return yield* selectCodex(owner, active, selected, implementation, { ...registration, guard })
      }).pipe(Effect.orElseSucceed(() => undefined))))

    const project = (entry: Entry, connections: IntegrationConnection.Info[]): Info =>
      Info.make({
        id: entry.ref.id,
        name: entry.ref.name,
        ...(entry.ref.metadata === undefined ? {} : { metadata: entry.ref.metadata }),
        methods: entry.methods.filter((method) =>
          !("id" in method) || !isManagedMethod(entry.ref.id, method.id) || activeAliasMethod(entry, method.id) !== undefined,
        ),
        connections: connections.map((connection) => {
          const status = statuses.get(statusKey(entry.ref.id, connection))
          return status ? { ...connection, status } : connection
        }),
      })

    const projectAlias = (integrationID: ID, id: Credential.ID) =>
      Info.make({
        id: integrationID,
        name: integrationID,
        methods: [],
        connections: [{ type: "credential", id: Credential.codexAliases.handle(id), label: integrationID, method: "oauth" }],
      })

    const directory = Effect.fn("Integration.directory")((options?: { readonly catalog: true }) => namespace.read(Effect.gen(function* () {
      const saved = Map.groupBy(yield* credentials.all(), (credential) => credential.integrationID)
      const inventory = options?.catalog ? yield* aliasPolicyInventory : undefined
      const aliases = new Map((inventory ?? (yield* aliasList)).map(({ id, integrationID }) => [integrationID, id]))
      const usableAliases = new Map<ID, UsableAlias>()
      for (const row of inventory ?? []) {
        const account = ManagedPolicy.account({ metadata: { accountID: row.accountID, orgID: row.orgID } })
        const registration = typeof row.method === "string" ? registeredAliasMethod(MethodID.make(row.method)) : undefined
        if (!account || !registration || !(yield* registration.allowsUse(row.integrationID, account))) continue
        const catalog = registration.catalog ? yield* registration.catalog : undefined
        const current = () => registeredAliasMethod(registration.native.method.id) === registration
        if (current()) usableAliases.set(row.integrationID, {
          credentialID: row.id,
          catalog,
          current,
        })
      }
      const entries = sortedEntries().flatMap((entry) =>
        aliases.has(entry.ref.id) ? [] : [project(entry, resolveConnections(entry, saved.get(entry.ref.id) ?? []))],
      )
      if (aliases.size > 0) {
        for (const [integrationID, id] of aliases) entries.push(projectAlias(integrationID, id))
        entries.sort((a, b) => a.name.localeCompare(b.name))
      }
      return { entries, aliases, usableAliases }
    })))

    const authorize = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new AuthorizationError({ cause })))

    const aliasMethodCurrent = (input: Pick<PendingAttempt, "integrationID" | "methodID">, registration: CodexAliasOAuth) =>
      activeAliasMethod(state.get().integrations.get(input.integrationID), input.methodID) === registration

    const authorizeCurrent = <A, E, R>(
      input: Pick<PendingAttempt, "integrationID" | "methodID">,
      registration: CodexAliasOAuth | undefined,
      run: () => Effect.Effect<A, E, R>,
    ) => Effect.gen(function* () {
      if (!registration) return yield* authorize(run())
      const current = () => aliasMethodCurrent(input, registration)
      const check = registration.guard.recheck.pipe(Effect.map((active) => active && current()))
      if (!(yield* check)) return yield* aliasAuthorization("OpenAI subscription login is no longer available")
      return yield* authorize(run()).pipe(Effect.provideService(NativeOAuthAdmission, { check, current }))
    })

    const renameCodexAlias = Effect.fn("Integration.renameCodexAlias")(function* (
      input: Parameters<Interface["renameCodexAlias"]>[0],
    ) {
      const invalid = answerError(aliasForm, { providerID: input.to })
      if (invalid) return yield* aliasAuthorization(invalid)
      const id = Credential.codexAliases.fromHandle(input.connectionID)
      if (!id) return yield* aliasAuthorization("Select the current OpenAI subscription login to rename")
      let checked: { registration: CodexAliasOAuth; methodID: MethodID; account: string } | undefined
      const renamed = yield* Credential.codexAliases.rename({
        id,
        from: input.from,
        to: input.to,
        check: (value) => Effect.gen(function* () {
          const account = ManagedPolicy.account(value)
          const registration = registeredAliasMethod(value.methodID)
           if (!registration || !aliasAccount(registration, value) || !account)
            return yield* aliasAuthorization("OpenAI subscription login is not available")
          checked = { registration, methodID: value.methodID, account }
        }),
        admit: admitAlias(
          input.to,
          () => checked !== undefined && registeredAliasMethod(checked.methodID) === checked.registration,
          Effect.suspend(() => checked
            ? checked.registration.check(input.to, checked.account, "rename")
            : Effect.fail(aliasAuthorization("OpenAI subscription login is not available"))),
        ),
      }).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(Bus.Service, bus),
        Effect.provideService(EffectFlock.Service, flock),
        Effect.mapError((cause) => cause instanceof AuthorizationError ? cause : new AuthorizationError({ cause })),
      )
      if (!renamed) return yield* aliasAuthorization("The OpenAI subscription login or destination changed")
    })

    const close = (attemptScope: Scope.Closeable) =>
      Scope.close(attemptScope, Exit.void).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)

    const message = (cause: Cause.Cause<unknown>) => {
      const error = Cause.squash(cause)
      return error instanceof Error ? error.message : String(error)
    }

    // Claims a pending attempt for settlement. A failed exit records the failure and closes the attempt.
    const claim = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      attemptID: AttemptID,
      exit: Exit.Exit<unknown, unknown>,
    ) {
      const now = yield* Clock.currentTimeMillis
      const attempt = yield* SynchronizedRef.modify(ref, (current) => {
        const match = current.get(attemptID)
        if (!match || match.status !== "pending" || match.persisting) return [undefined, current]
        if ("alias" in match && match.alias && match.time.expires <= now) {
          const expired: TerminalAttempt = {
            status: "expired",
            integrationID: match.integrationID,
            time: match.time,
            removeAt: now + terminalRetention,
          }
          return [match, new Map(current).set(attemptID, expired)]
        }
        const next: Pending | TerminalAttempt = Exit.isSuccess(exit)
          ? { ...match, persisting: true }
          : {
              status: "failed",
              integrationID: match.integrationID,
              message: message(exit.cause),
              time: match.time,
              removeAt: now + terminalRetention,
            }
        return [match, new Map(current).set(attemptID, next)]
      })
      if (attempt && "alias" in attempt && attempt.alias && attempt.time.expires <= now) {
        yield* close(attempt.scope)
        return undefined
      }
      if (attempt && Exit.isFailure(exit)) yield* close(attempt.scope)
      return attempt
    })

    const record = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      attemptID: AttemptID,
      attempt: Pending,
      persistence: Exit.Exit<void, unknown>,
    ) {
      const settledAt = yield* Clock.currentTimeMillis
      const terminal: TerminalAttempt = Exit.isSuccess(persistence)
        ? {
            status: "complete",
            integrationID: attempt.integrationID,
            time: attempt.time,
            removeAt: settledAt + terminalRetention,
          }
        : {
            status: "failed",
            integrationID: attempt.integrationID,
            message: message(persistence.cause),
            time: attempt.time,
            removeAt: settledAt + terminalRetention,
          }
      yield* SynchronizedRef.update(ref, (current) => new Map(current).set(attemptID, terminal))
    })

    const persistAlias = Effect.fnUntraced(function* (
      attempt: PendingAttempt,
      alias: AliasAttempt,
      value: Credential.OAuth,
    ) {
      const account = ManagedPolicy.account(value)
       if (value.methodID !== alias.registration.native.method.id || !aliasAccount(alias.registration, value) || !account)
        return yield* aliasAuthorization("OpenAI subscription login did not identify an account")
      yield* Credential.codexAliases.create(
        { integrationID: alias.target, label: alias.target, value },
        admitAlias(
          alias.target,
          () => aliasMethodCurrent(attempt, alias.registration),
          alias.registration.check(alias.target, account, "login"),
        ),
      ).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(Bus.Service, bus),
        Effect.mapError((cause) => cause instanceof AuthorizationError ? cause : new AuthorizationError({ cause })),
      )
    })

    const settle = Effect.fnUntraced(function* (attemptID: AttemptID, exit: Exit.Exit<Credential.OAuth, unknown>) {
      const attempt = yield* claim(attempts, attemptID, exit)
      if (!attempt || Exit.isFailure(exit)) return
      yield* Effect.gen(function* () {
        const persistence = yield* Effect.suspend(() => {
          if (attempt.alias) return persistAlias(attempt, attempt.alias, exit.value).pipe(Effect.asVoid)
          const implementation = state
            .get()
            .integrations.get(attempt.integrationID)
            ?.implementations.get(attempt.methodID)
          return createCredential({
            integrationID: attempt.integrationID,
            label: attempt.label ?? implementation?.label?.(exit.value),
            value: exit.value,
          }).pipe(Effect.asVoid)
        }).pipe(Effect.asVoid, Effect.exit)
        // Persisting attempts cannot be cancelled, expired, or claimed again.
        yield* record(attempts, attemptID, attempt, persistence)
        yield* persistence
      }).pipe(Effect.ensuring(close(attempt.scope)))
    }, Effect.uninterruptible)

    const settleCommand = Effect.fnUntraced(function* (attemptID: AttemptID, exit: Exit.Exit<string, unknown>) {
      const attempt = yield* claim(commandAttempts, attemptID, exit)
      if (!attempt || Exit.isFailure(exit)) return
      const persistence = yield* createCredential({
        integrationID: attempt.integrationID,
        label: attempt.label,
        value: Credential.Key.make({ type: "key", key: exit.value }),
      }).pipe(Effect.asVoid, Effect.exit)
      yield* record(commandAttempts, attemptID, attempt, persistence)
      yield* close(attempt.scope)
    }, Effect.uninterruptible)

    const scrub = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      expire: (attemptID: AttemptID, attempt: Pending) => Effect.Effect<void>,
    ) {
      const now = yield* Clock.currentTimeMillis
      const expired = yield* SynchronizedRef.modify(ref, (current) => {
        const next = new Map(current)
        const closed: [AttemptID, Pending][] = []
        for (const [id, attempt] of current) {
          if (attempt.status === "pending" && !attempt.persisting && attempt.time.expires <= now) {
            closed.push([id, attempt])
            next.set(id, {
              status: "expired",
              integrationID: attempt.integrationID,
              time: attempt.time,
              removeAt: now + terminalRetention,
            })
            continue
          }
          if (attempt.status !== "pending" && attempt.removeAt <= now) next.delete(id)
        }
        return [closed, next]
      })
      yield* Effect.forEach(expired, ([id, attempt]) => expire(id, attempt), { discard: true })
    })

    const cancel = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      input: { readonly integrationID: ID; readonly attemptID: AttemptID },
      before: Effect.Effect<void> = Effect.void,
    ) {
      const attempt = yield* SynchronizedRef.modify(ref, (current) => {
        const match = current.get(input.attemptID)
        if (!match || match.integrationID !== input.integrationID || match.status !== "pending" || match.persisting)
          return [undefined, current]
        const next = new Map(current)
        next.delete(input.attemptID)
        return [match, next]
      })
      if (!attempt) return
      yield* before
      yield* Scope.close(attempt.scope, Exit.void)
    })

    // Arm each scrubber timer only while its map has entries so idle Locations keep no timers pending.
    const startScrubber = Effect.fnUntraced(function* <Pending extends PendingAttempt | PendingCommandAttempt>(
      ref: AttemptRef<Pending>,
      expire: (attemptID: AttemptID, attempt: Pending) => Effect.Effect<void>,
    ) {
      const wake = yield* Queue.sliding<void>(1)
      yield* Effect.gen(function* () {
        while (true) {
          yield* Queue.clear(wake)
          if ((yield* SynchronizedRef.get(ref)).size === 0) {
            yield* Queue.take(wake)
            continue
          }
          yield* Effect.sleep(scrubInterval)
          yield* scrub(ref, expire)
        }
      }).pipe(Effect.forkIn(scope, { startImmediately: true }))
      return () => Queue.offerUnsafe(wake, undefined)
    })

    const wakeOAuth = yield* startScrubber(attempts, (attemptID, attempt) =>
      Effect.logInfo("integration oauth attempt closed", {
        integrationID: attempt.integrationID,
        attemptID,
        reason: "expired",
      }).pipe(Effect.andThen(close(attempt.scope))),
    )
    const wakeCommand = yield* startScrubber(commandAttempts, (_, attempt) => close(attempt.scope))

    const connectOAuth = Effect.fn("Integration.oauth.connect")(function* (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly answer?: Form.Answer
      readonly label?: string
    }) {
      yield* requireOrdinaryTarget(input.integrationID)
      const entry = state.get().integrations.get(input.integrationID)
      const registration = activeAliasMethod(entry, input.methodID)
      if (isManagedMethod(input.integrationID, input.methodID) && !registration)
        return yield* aliasAuthorization("OpenAI subscription login is not available")
      const method = registration?.native ?? entry?.implementations.get(input.methodID)
      if (!method) {
        return yield* Effect.die(new Error(`OAuth method not found: ${input.integrationID}/${input.methodID}`))
      }
      const answer = input.answer ?? {}
      const invalid = answerError(registration ? aliasForm : method.method.form, answer)
       if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
      const target = registration && typeof answer.providerID === "string" ? ID.make(answer.providerID) : undefined
      if (registration && !target) return yield* aliasAuthorization("Missing Provider ID")
      if (registration && target) {
        yield* checkAliasTarget(target)
         yield* registration.check(target, undefined, "login")
      }
       const attemptScope = yield* Scope.fork(scope)
      const authorization = yield* authorizeCurrent(input, registration, () => method.authorize(registration ? {} : answer)).pipe(
        Effect.tap(() => registration ? authorizeCurrent(input, registration, () => Effect.void) : Effect.void),
        Scope.provide(attemptScope),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(attemptScope, exit) : Effect.void)),
      )
      const id = AttemptID.create()
      const created = yield* Clock.currentTimeMillis
      const time = { created, expires: authorization.expiresAt ?? created + attemptLifetime }
      yield* SynchronizedRef.update(attempts, (current) =>
        new Map(current).set(id, {
          status: "pending",
          completing: authorization.mode === "auto",
          persisting: false,
          authorization,
          integrationID: input.integrationID,
          methodID: input.methodID,
           label: input.label,
          ...(registration && target ? { alias: { target, registration } } : {}),
          scope: attemptScope,
          time,
        }),
      )
      wakeOAuth()
      if (authorization.mode === "auto") {
        const callback = registration
          ? authorizeCurrent(input, registration, () => authorization.callback)
          : authorization.callback
        yield* callback.pipe(
          Effect.exit,
          Effect.flatMap((exit) => settle(id, exit)),
          Effect.forkIn(attemptScope, { startImmediately: true }),
        )
      }
      return new Attempt({
        attemptID: id,
        url: authorization.url,
        instructions: authorization.instructions,
        mode: authorization.mode,
        ...(authorization.mode === "auto" && authorization.submit ? { paste: true } : {}),
        time,
      })
    })

    const connectCommand = Effect.fn("Integration.command.connect")(function* (input: {
      readonly integrationID: ID
      readonly methodID: MethodID
      readonly label?: string
    }) {
      yield* requireOrdinaryTarget(input.integrationID)
      const method = state
        .get()
        .integrations.get(input.integrationID)
        ?.methods.find((method) => method.type === "command" && method.id === input.methodID)
      if (!method || method.type !== "command" || !method.command[0]) {
        return yield* Effect.die(new Error(`Command method not found: ${input.integrationID}/${input.methodID}`))
      }

      const attemptScope = yield* Scope.fork(scope)
      const attemptID = AttemptID.create()
      const created = yield* Clock.currentTimeMillis
      const time = { created, expires: created + attemptLifetime }
      yield* SynchronizedRef.update(commandAttempts, (current) =>
        new Map(current).set(attemptID, {
          status: "pending",
          integrationID: input.integrationID,
          label: input.label,
          persisting: false,
          scope: attemptScope,
          time,
        }),
      )
      wakeCommand()

      yield* Effect.gen(function* () {
        const handle = yield* processes.spawn(
          ChildProcess.make(method.command[0], method.command.slice(1), {
            extendEnv: true,
            stdin: "ignore",
          }),
        )
        const stdout = yield* AppProcess.collectStream(handle.stdout, undefined).pipe(Effect.forkScoped)
        yield* handle.stderr.pipe(
          Stream.decodeText,
          Stream.tap((chunk) =>
            SynchronizedRef.update(commandAttempts, (current) => {
              const attempt = current.get(attemptID)
              if (!attempt || attempt.status !== "pending") return current
              const message = (attempt.message ?? "") + chunk
              return new Map(current).set(attemptID, { ...attempt, message })
            }),
          ),
          Stream.runDrain,
        )
        const exitCode = yield* handle.exitCode
        if (exitCode !== 0) {
          const attempt = (yield* SynchronizedRef.get(commandAttempts)).get(attemptID)
          return yield* Effect.fail(new Error(attempt?.message?.trim() || `Authentication command exited ${exitCode}`))
        }
        const credential = (yield* Fiber.join(stdout)).buffer.toString("utf8").trim()
        if (!credential) return yield* Effect.fail(new Error("Authentication command returned no credential"))
        return credential
      }).pipe(
        Scope.provide(attemptScope),
        Effect.exit,
        Effect.flatMap((exit) => settleCommand(attemptID, exit)),
        Effect.forkIn(attemptScope, { startImmediately: true }),
      )

      return CommandAttempt.make({ attemptID, time })
    })

    return Service.of({
      transform: state.transform,
      registerNativeOAuth: (implementation) => state.transform((editor) => editor.registerNativeOAuth(implementation)),
      nativeOAuth: (integrationID, methodID) =>
        Effect.sync(() => state.get().integrations.get(integrationID)?.nativeOAuth.get(methodID)),
      delegateNativeOAuth: Effect.fn("Integration.delegateNativeOAuth")(function* (input, guard, policy, catalog) {
        const method = MethodID.make(input.method)
        const native = state.get().integrations.get(openai)?.nativeOAuth.get(method)
        if (input.integration !== openai || !native || !CodexResponses.isMethod(method))
          return yield* aliasAuthorization("Managed OAuth requires an eligible host-native method")
        const registration: CodexAliasOAuth = {
          ...policy,
          native,
          label: input.label,
          accountClaim: input.accountClaim,
          allowsRefresh: (metadata) => {
            const orgID = metadata?.orgID
            return !(typeof orgID === "string" && orgID) &&
              input.allowsRefresh(typeof orgID === "string" ? { orgID } : {})
          },
          transport: input,
          guard,
          catalog,
          check: (target, account, operation) => Effect.gen(function* () {
            if (!(yield* guard.recheck)) return yield* aliasAuthorization("OpenAI subscription login is no longer available")
            yield* policy.check(target, account, operation)
          }),
        }
        return yield* state.transform((editor) => editor.registerCodexAliasOAuth(registration))
      }),
      renameCodexAlias,
      reload: state.reload,
      revision: state.revision,
      get: Effect.fn("Integration.get")((id) => namespace.read(Effect.gen(function* () {
        const alias = yield* findAlias(id)
        if (alias) return projectAlias(id, alias.id)
        const entry = state.get().integrations.get(id)
        if (!entry) return undefined
        return project(entry, resolveConnections(entry, yield* credentials.list(id)))
      }))),
      list: () => directory().pipe(Effect.map((value) => value.entries)),
      directory,
      codexResponses: bindCodexResponses,
      subscriptionQuota,
      connection: {
        active: Effect.fn("Integration.connection.active")((id) => namespace.read(Effect.gen(function* () {
          const alias = yield* findAlias(id)
          if (alias) return projectAlias(id, alias.id).connections[0]
          const entry = state.get().integrations.get(id)
          return resolveConnections(entry, yield* credentials.list(id))[0]
        }))),
        resolve: Effect.fn("Integration.connection.resolve")(function* (connection) {
          if (connection.type === "env") {
            const key = process.env[connection.name]
            return key ? Credential.Key.make({ type: "key", key }) : undefined
          }
          const credential = yield* credentials.get(connection.id)
          if (!credential) {
            if (Credential.codexAliases.fromHandle(connection.id) !== undefined)
              return yield* aliasAuthorization("Codex Responses alias credentials require a bound request")
            return undefined
          }
          if (
            credential.codexAlias ||
            (yield* findAlias(credential.integrationID)) ||
            (credential.integrationID !== "openai" &&
              credential.value.type === "oauth" &&
              CodexResponses.isMethod(credential.value.methodID))
          )
            return yield* aliasAuthorization("Codex Responses alias credentials require a bound request")
          if (credential.value.type !== "oauth") return credential.value
          const refresh = state
            .get()
            .integrations.get(credential.integrationID)
            ?.implementations.get(credential.value.methodID)?.refresh
          if (!refresh || !Credential.expiring(credential.value, yield* Clock.currentTimeMillis))
            return credential.value
          return yield* authorize(
            credentials.refresh(credential.id, {
              binding: { integrationID: credential.integrationID, methodID: credential.value.methodID },
              stale: Credential.expiring,
              refresh,
            }),
          )
        }),
        key: Effect.fn("Integration.connection.key")(function* (input) {
          yield* requireOrdinaryTarget(input.integrationID)
          const method = state
            .get()
            .integrations.get(input.integrationID)
            ?.methods.find((method) => method.type === "key")
          if (!method) return yield* Effect.die(new Error(`Key method not found: ${input.integrationID}`))
          const answer = input.answer ?? {}
          const invalid = answerError(method.form, answer, "Key")
          if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
          yield* createCredential({
            integrationID: input.integrationID,
            label: input.label,
            value: Credential.Key.make({
              type: "key",
              key: input.key,
              ...(Object.keys(answer).length > 0 ? { metadata: answer } : {}),
            }),
          })
        }),
        external: Effect.fn("Integration.connection.external")(function* (input) {
          yield* requireOrdinaryTarget(input.integrationID)
          const method = state
            .get()
            .integrations.get(input.integrationID)
            ?.methods.find((method) => method.type === "external" && method.id === input.methodID)
          if (method?.type !== "external")
            return yield* new AuthorizationError({ cause: new Error(`External method not found: ${input.methodID}`) })
          const answer = input.answer ?? {}
          const invalid = answerError(method.form, answer, "External")
          if (invalid) return yield* new AuthorizationError({ cause: new Error(invalid) })
          yield* createCredential({
            integrationID: input.integrationID,
            label: input.label,
            value: Credential.External.make({
              type: "external",
              methodID: method.id,
              ...(Object.keys(answer).length > 0 ? { metadata: answer } : {}),
            }),
          })
        }),
        activate: Effect.fn("Integration.connection.activate")((credentialID) => credentials.activate(credentialID)),
        update: Effect.fn("Integration.connection.update")((credentialID, updates) =>
          credentials.update(credentialID, updates),
        ),
        remove: Effect.fn("Integration.connection.remove")(function* (credentialID) {
          const credential = yield* credentials.get(credentialID)
          if (!credential) {
            const aliasID = Credential.codexAliases.fromHandle(credentialID)
            if (aliasID !== undefined && !(yield* Credential.exists(credentialID).pipe(Effect.provideService(Database.Service, database))))
              return yield* removeAlias(aliasID)
            return yield* credentials.remove(credentialID)
          }
          // Alias logout is local-only. No same-name plugin may handle or revoke this grant.
          if (credential.codexAlias) return yield* removeAlias(credentialID)
          const value = credential?.value
          const revoke =
            credential && value?.type === "oauth"
              ? state.get().integrations.get(credential.integrationID)?.implementations.get(value.methodID)?.revoke
              : undefined
          if (credential && value?.type === "oauth" && revoke)
            yield* revoke(value).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("remote sign-out was not confirmed; removing the local credential", {
                  integrationID: credential.integrationID,
                  cause,
                }),
              ),
            )
          yield* credentials.remove(credentialID)
        }),
        status: Effect.fn("Integration.connection.status")(function* (input) {
          const key = statusKey(input.integrationID, input.connection)
          if (Equal.equals(statuses.get(key), input.status)) return
          if (input.status) statuses.set(key, input.status)
          if (!input.status) statuses.delete(key)
          yield* bus.publish(Integration.Event.Updated, {})
        }),
      },
      oauth: {
        connect: connectOAuth,
        status: Effect.fn("Integration.oauth.status")(function* (input) {
          const attempt = (yield* SynchronizedRef.get(attempts)).get(input.attemptID)
          if (!attempt || attempt.integrationID !== input.integrationID) return yield* new AttemptNotFoundError(input)
          if (attempt.status === "failed") {
            return { status: attempt.status, message: attempt.message ?? "Authorization failed", time: attempt.time }
          }
          return { status: attempt.status, time: attempt.time }
        }),
        complete: Effect.fn("Integration.oauth.complete")(function* (input) {
          const attempt = yield* SynchronizedRef.modify(attempts, (current) => {
            const match = current.get(input.attemptID)
            if (!match || match.integrationID !== input.integrationID) return [undefined, current]
            if (match.status !== "pending" || match.completing) return [match, current]
            if (match.authorization.mode === "code" && input.code === undefined) return [match, current]
            return [match, new Map(current).set(input.attemptID, { ...match, completing: true })]
          })
          if (!attempt) return yield* new AttemptNotFoundError(input)
          if (attempt.status !== "pending") return
          // The attempt still settles through its callback; clients keep polling status for the result.
          if (attempt.authorization.mode === "auto" && attempt.authorization.submit && input.code !== undefined) {
            const submit = attempt.authorization.submit
            const code = input.code
            return yield* authorizeCurrent(attempt, attempt.alias?.registration, () => submit(code))
          }
          if (attempt.authorization.mode === "code" && input.code === undefined) {
            return yield* new CodeRequiredError({ attemptID: input.attemptID })
          }
          if (attempt.completing)
            return yield* Effect.die(new Error(`OAuth attempt already completing: ${input.attemptID}`))
          const callback = () =>
            attempt.authorization.mode === "auto"
              ? attempt.authorization.callback
              : attempt.authorization.callback(input.code as string)
          const exit = yield* authorizeCurrent(attempt, attempt.alias?.registration, callback).pipe(Effect.exit)
          yield* settle(input.attemptID, exit)
          if (Exit.isFailure(exit)) yield* exit
        }),
        cancel: Effect.fn("Integration.oauth.cancel")((input) =>
          cancel(
            attempts,
            input,
            Effect.logInfo("integration oauth attempt closed", {
              integrationID: input.integrationID,
              attemptID: input.attemptID,
              reason: "cancelled",
            }),
          ),
        ),
      },
      command: {
        connect: connectCommand,
        status: Effect.fn("Integration.command.status")(function* (input) {
          const attempt = (yield* SynchronizedRef.get(commandAttempts)).get(input.attemptID)
          if (!attempt || attempt.integrationID !== input.integrationID) return yield* new AttemptNotFoundError(input)
          if (attempt.status === "pending") {
            return {
              status: attempt.status,
              ...(attempt.message ? { message: attempt.message } : {}),
              time: attempt.time,
            }
          }
          if (attempt.status === "failed") {
            return { status: attempt.status, message: attempt.message ?? "Authentication failed", time: attempt.time }
          }
          return { status: attempt.status, time: attempt.time }
        }),
        cancel: Effect.fn("Integration.command.cancel")((input) => cancel(commandAttempts, input)),
      },
    })
  }),
)

const sameMethod = (a: Method, b: Method) => a.type === b.type && (!("id" in a) || !("id" in b) || a.id === b.id)

// Methods without a form reject answers when named; OAuth ignores answers it has no form for.
const answerError = (form: ReadonlyArray<Form.Field> | undefined, answer: Form.Answer, method?: string) => {
  if (form) return Form.validateFields(form) ?? Form.validateAnswer(form, answer)
  if (method && Object.keys(answer).length > 0) return `${method} method does not accept a form answer`
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Credential.node, Database.node, Bus.node, AppProcess.node, EffectFlock.node, CodexAliasNamespace.node, LayerNodePlatform.httpFetch],
})
