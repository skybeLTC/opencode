export * as Credential from "./credential.js"

import { and, asc, desc, eq, isNull, ne, or, type SQL, sql } from "drizzle-orm"
import { Cause, Clock, Context, Duration, Effect, Equal, Fiber, Layer, Schema } from "effect"
import { Credential } from "@opencode/schema/credential"
import { CredentialLegacy } from "@opencode/schema/credential-legacy"
import { Integration } from "@opencode/schema/integration"
import type { CodexAliasNamespace } from "./integration/codex-alias-namespace.js"
import { Database } from "./database/database.js"
import { Bus } from "./bus.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { CredentialTable } from "./credential/sql.js"
import { ErrorSummary } from "./util/error-summary.js"

export const ID = Credential.ID
export type ID = Credential.ID

export const OAuth = Credential.OAuth
export type OAuth = Credential.OAuth

export const Key = Credential.Key
export type Key = Credential.Key

export const External = Credential.External
export type External = Credential.External

export const Value = Credential.Value
export type Value = Credential.Value

export const Event = Credential.Event

/** Whether an access token is due for a refresh. `expires` 0 means the issuer gave no lifetime. */
export const expiring = (value: OAuth, now: number, margin: Duration.Input = Duration.minutes(5)) =>
  value.expires !== 0 && value.expires <= now + Duration.toMillis(margin)

export class Info extends Schema.Class<Info>("Credential.Info")({
  id: ID,
  integrationID: Integration.ID,
  label: Schema.String,
  value: Value,
  codexAlias: Schema.optional(Schema.Literal(true)),
}) {}

// A durable alias and its grant live in the same row. Generic create/import cannot set this owner.
const codexAliasOwner = "opencode:codex-alias"
const ordinary = or(isNull(CredentialTable.owner_id), ne(CredentialTable.owner_id, codexAliasOwner))
type CredentialRow = typeof CredentialTable.$inferSelect
type RefreshBinding = Pick<Info, "integrationID"> & Pick<OAuth, "methodID"> & { readonly codexAlias?: true }

export class CodexAliasConflict extends Schema.TaggedError<CodexAliasConflict>()("Credential.CodexAliasConflict", {
  integrationID: Integration.ID,
}) {
  override get message() {
    return `Provider ID already in use: ${this.integrationID}`
  }
}

function boundGrant(credential: Info | undefined, binding: RefreshBinding) {
  if (
    credential?.integrationID === binding.integrationID &&
    credential.value.type === "oauth" &&
    credential.value.methodID === binding.methodID
  )
    return credential.value
}

export interface Interface {
  /** Non-secret login identity at model selection, including an explicitly owned alias. */
  readonly selectionOwners?: () => Effect.Effect<ReadonlyMap<string, { id: ID; owner: string | null; updated: number }>>
  /** Returns every stored credential. */
  readonly all: () => Effect.Effect<Info[]>
  /** Returns stored credentials belonging to one integration. */
  readonly list: (integrationID: Integration.ID) => Effect.Effect<Info[]>
  /** Returns one stored credential by ID. */
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  /**
   * Refreshes a stored OAuth credential and saves the result. Every process and Location sharing the database
   * refreshes a credential one at a time. Callers for the same integration and method share the running refresh,
   * including its failure. If `stale` is false, the stored grant wins. A concurrent change during refresh
   * returns the stored grant for ordinary logins, but no send authority for a bound subscription.
   * Resolves undefined if the row is missing or no longer belongs to the selected integration and OAuth method.
   */
  readonly refresh: (
    id: ID,
    input: {
      readonly binding: RefreshBinding
      readonly stale: (current: OAuth, now: number) => boolean
      readonly refresh: (current: OAuth) => Effect.Effect<OAuth, unknown>
    },
  ) => Effect.Effect<OAuth | undefined, unknown>
  /**
   * Creates a credential for an integration and returns the new record. The new credential becomes the
   * integration's selection unless `activate` is false and the integration already has a credential.
   * A subscription alias reserves its integration ID against ordinary credentials.
   */
  readonly create: (input: {
    readonly id?: ID
    readonly integrationID: Integration.ID
    readonly value: Value
    readonly label?: string
    readonly activate?: boolean
  }) => Effect.Effect<Info, CodexAliasConflict>
  /** Selects a stored credential for its integration. */
  readonly activate: (id: ID) => Effect.Effect<void>
  /** Updates the label or secret value of a stored credential. */
  readonly update: (id: ID, updates: Partial<Pick<Info, "label" | "value">>) => Effect.Effect<void>
  /** Removes a stored credential. */
  readonly remove: (id: ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Credential") {}

// Rows written before v2.1 may carry the old key credential shape.
const decode = Schema.decodeUnknownSync(CredentialLegacy.Value)
const stored = (row: CredentialRow) => {
  if (!row.integration_id) return
  return new Info({
    id: row.id,
    integrationID: row.integration_id,
    label: row.label,
    value: decode(row.value),
    ...(row.owner_id === codexAliasOwner ? { codexAlias: true } : {}),
  })
}

const aliasByID = (id: Integration.ID) =>
  and(eq(CredentialTable.integration_id, id), eq(CredentialTable.owner_id, codexAliasOwner))

const aliasHandlePrefix = "codex-alias:"
const aliasHandle = (id: ID) => ID.make(aliasHandlePrefix + id)
const aliasInventory = { id: CredentialTable.id, integrationID: CredentialTable.integration_id }
const aliasPolicyString = (path: "$.methodID" | "$.metadata.accountID" | "$.metadata.orgID") => sql<string | null>`
  CASE WHEN json_type(${CredentialTable.value}, ${path}) = 'text' THEN json_extract(${CredentialTable.value}, ${path}) END
`
const refreshLockKey = (id: ID) => `credential-refresh:${id}`
const aliasDestinationFree = (integrationID: Integration.ID, id: ID) => sql`
  NOT EXISTS (SELECT 1 FROM ${CredentialTable} WHERE ${CredentialTable.integration_id} = ${integrationID})
  AND NOT EXISTS (SELECT 1 FROM ${CredentialTable} WHERE ${CredentialTable.id} = ${aliasHandle(id)})
`

type CodexAliasInput = Pick<Info, "integrationID" | "label"> & { readonly value: OAuth }

const aliasWrite = Effect.fnUntraced(function* <A, E, AdmissionError>(
  db: Database.Interface["db"],
  write: Effect.Effect<A, E>,
  admit?: CodexAliasNamespace.Admission<AdmissionError>,
) {
  if ((yield* Effect.serviceOption(db.$client.transactionService))._tag === "Some")
    return yield* Effect.fail(new Error("The OpenAI subscription write must own its transaction"))
  return yield* (admit ? admit(write) : write)
})

const insertCodexAlias = Effect.fnUntraced(function* (db: Database.Interface["db"], input: CodexAliasInput, now: number) {
  const { integrationID, value, label } = input
  const id = ID.create()
  // Refuse an existing login of any owner in the same statement that creates the alias.
  const added = yield* db.get<{ id: ID }>(sql`
    INSERT INTO ${CredentialTable} (id, integration_id, label, value, owner_id, active, time_created, time_updated)
    SELECT ${id}, ${integrationID}, ${label}, ${JSON.stringify(value)}, ${codexAliasOwner}, 0, ${now}, ${now}
    WHERE ${aliasDestinationFree(integrationID, id)}
    RETURNING id
  `).pipe(Effect.mapError(() => new Error("Could not store the OpenAI subscription login")))
  if (!added) return yield* new CodexAliasConflict({ integrationID })
  return new Info({ id, integrationID, value, label, codexAlias: true })
})

const publishCodexAlias = (bus: Bus.Interface, alias: Info) =>
  bus.publish(Event.Updated, { integrationID: alias.integrationID, credentialID: alias.id }, { global: true })

/** A legacy row can exist without a projectable integration. */
export const exists = Effect.fn("Credential.exists")(function* (id: ID) {
  const { db } = yield* Database.Service
  const row = yield* db.select({ id: CredentialTable.id }).from(CredentialTable).where(eq(CredentialTable.id, id)).get()
    .pipe(Effect.orDie)
  return row !== undefined
})

/** Private login-owned aliases. Inventory does not read the grant or editable label. */
export const codexAliases = {
  // Keep alias-only removal intent even if the ordinary import API reuses an old database ID.
  handle: aliasHandle,
  fromHandle: (handle: ID) => handle.startsWith(aliasHandlePrefix) ? ID.make(handle.slice(aliasHandlePrefix.length)) : undefined,
   list: Effect.fn("Credential.codexAliases.list")(function* () {
    const { db } = yield* Database.Service
    const aliases = yield* db
      .select(aliasInventory)
      .from(CredentialTable)
      .where(eq(CredentialTable.owner_id, codexAliasOwner))
      .all()
      .pipe(Effect.orDie)
    return aliases.flatMap((alias) =>
      alias.integrationID === null ? [] : [{ id: alias.id, integrationID: alias.integrationID }],
    )
   }),
   /** Catalog policy needs scalar account metadata, never the grant. */
   policyInventory: Effect.fn("Credential.codexAliases.policyInventory")(function* () {
     const { db } = yield* Database.Service
     const rows = yield* db.select({
       ...aliasInventory,
       method: aliasPolicyString("$.methodID"),
       accountID: aliasPolicyString("$.metadata.accountID"),
       orgID: aliasPolicyString("$.metadata.orgID"),
     }).from(CredentialTable).where(eq(CredentialTable.owner_id, codexAliasOwner)).all().pipe(Effect.orDie)
     return rows.flatMap((row) => row.integrationID === null ? [] : [{ ...row, integrationID: row.integrationID }])
   }),
  find: Effect.fn("Credential.codexAliases.find")(function* (integrationID: Integration.ID) {
    const { db } = yield* Database.Service
    return yield* db.select({ id: CredentialTable.id }).from(CredentialTable).where(aliasByID(integrationID)).get()
      .pipe(Effect.orDie)
  }),
  get: Effect.fn("Credential.codexAliases.get")(function* (integrationID: Integration.ID) {
    const { db } = yield* Database.Service
    const row = yield* db.select().from(CredentialTable).where(aliasByID(integrationID)).get().pipe(Effect.orDie)
    return row ? stored(row) : undefined
  }),
   create: Effect.fn("Credential.codexAliases.create")(function* <E = never>(
     input: CodexAliasInput,
     admit?: CodexAliasNamespace.Admission<E>,
   ) {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
     const alias = yield* aliasWrite(db, insertCodexAlias(db, input, yield* Clock.currentTimeMillis), admit)
    yield* publishCodexAlias(bus, alias)
    return alias
  }),
   rename: Effect.fn("Credential.codexAliases.rename")(function* <E, R, AdmissionError = never>(input: {
    readonly id: ID
    readonly from: Integration.ID
    readonly to: Integration.ID
     readonly check: (value: OAuth) => Effect.Effect<void, E, R>
     readonly admit?: CodexAliasNamespace.Admission<AdmissionError>
  }) {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
    const flock = yield* EffectFlock.Service
    const id = ID.create()
    const source = and(eq(CredentialTable.id, input.id), aliasByID(input.from))
    // Finish any refresh first so an issuer-rotated grant is not lost. Change the local ID (not the grant)
    // with the name so a previous connection handle cannot act on the renamed alias.
    const renamed = yield* Effect.gen(function* () {
      const row = yield* db.select().from(CredentialTable).where(source).get().pipe(Effect.orDie)
      const value = row && stored(row)?.value
      if (value?.type !== "oauth") return false
      yield* input.check(value)
      const now = yield* Clock.currentTimeMillis
       const updated = yield* aliasWrite(db, db.update(CredentialTable)
        .set({ id, integration_id: input.to, label: input.to, time_updated: now })
        .where(and(source, aliasDestinationFree(input.to, id)))
        .returning({ id: CredentialTable.id }).get()
         .pipe(Effect.mapError(() => new Error("Could not rename the OpenAI subscription login"))), input.admit)
      return updated !== undefined
    }).pipe(flock.withLock(refreshLockKey(input.id)))
    if (renamed) yield* bus.publish(Event.Updated, { integrationID: input.to, credentialID: id }, { global: true })
    return renamed
  }),
   remove: Effect.fn("Credential.codexAliases.remove")(function* <E = never>(
     id: ID,
     admit?: CodexAliasNamespace.Admission<E>,
   ) {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
     const removed = yield* aliasWrite(db, db.delete(CredentialTable)
      .where(and(eq(CredentialTable.id, id), eq(CredentialTable.owner_id, codexAliasOwner)))
      .returning({ integrationID: CredentialTable.integration_id })
       .get().pipe(Effect.mapError(() => new Error("Could not remove the OpenAI subscription login"))), admit).pipe(
         Effect.orDie,
       )
    if (removed?.integrationID)
      yield* bus.publish(Event.Updated, { integrationID: removed.integrationID, credentialID: id }, { global: true })
  }),
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const flock = yield* EffectFlock.Service
    const scope = yield* Effect.scope
    const pending = new Map<ID, { binding: RefreshBinding; fiber: Fiber.Fiber<OAuth | undefined, unknown> }>()
    const storedRows = (rows: ReadonlyArray<CredentialRow>) =>
      rows.flatMap((row) => {
        const credential = stored(row)
        return credential ? [credential] : []
      })
    const rows = (where?: SQL) =>
      db
        .select()
        .from(CredentialTable)
        .where(and(ordinary, where))
        .orderBy(asc(CredentialTable.active), asc(CredentialTable.time_created), asc(CredentialTable.id))
        .all()
        .pipe(Effect.orDie, Effect.map(storedRows))
    type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
    const rowByID = (id: ID) => db.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get().pipe(Effect.orDie)
    const grantFor = (row: CredentialRow | undefined, binding: RefreshBinding) => {
      if (!row || (row.owner_id === codexAliasOwner) !== (binding.codexAlias === true)) return
      return boundGrant(stored(row), binding)
    }
    const currentActive = (tx: Transaction, integrationID: Integration.ID) =>
      tx
        .select({ id: CredentialTable.id, active: CredentialTable.active })
        .from(CredentialTable)
        .where(and(ordinary, eq(CredentialTable.integration_id, integrationID)))
        .orderBy(desc(CredentialTable.active), desc(CredentialTable.time_created), desc(CredentialTable.id))
        .get()
    const deactivateAll = (tx: Transaction, integrationID: Integration.ID) =>
      tx
        .update(CredentialTable)
        .set({ active: false })
        .where(and(ordinary, eq(CredentialTable.integration_id, integrationID)))
        .run()
    const switchActive = (tx: Transaction, integrationID: Integration.ID, id: ID) =>
      Effect.gen(function* () {
        yield* deactivateAll(tx, integrationID)
        yield* tx.update(CredentialTable).set({ active: true }).where(eq(CredentialTable.id, id)).run()
      })
    const logFailure =
      (message: string, fields: Record<string, unknown>) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.onError((cause) =>
            Effect.logError(message, { ...fields, errors: ErrorSummary.from(Cause.squash(cause)) }),
          ),
          Effect.orDie,
        )

    const lock = (
      id: ID,
      binding: RefreshBinding,
      operation: Effect.Effect<OAuth | undefined, unknown>,
    ): Effect.Effect<OAuth | undefined, unknown> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const current = pending.get(id)
          if (current) {
            if (
              current.binding.integrationID === binding.integrationID &&
              current.binding.methodID === binding.methodID &&
              current.binding.codexAlias === binding.codexAlias
            )
              return yield* restore(Fiber.join(current.fiber))
            // A replacement grant can use this ID, but must not inherit the old refresh's result or failure.
            return yield* restore(
              Effect.gen(function* () {
                if (!grantFor(yield* rowByID(id), binding)) return undefined
                yield* Fiber.await(current.fiber)
                return yield* lock(id, binding, operation)
              }),
            )
          }
          // The global scope owns the operation, not the first Session or Location waiting for it.
          // The file lock extends this to other processes sharing the database.
          const fiber = yield* operation.pipe(
             flock.withLock(refreshLockKey(id)),
            Effect.ensuring(Effect.sync(() => pending.delete(id))),
            Effect.forkIn(scope),
          )
          pending.set(id, { binding, fiber })
          return yield* restore(Fiber.join(fiber))
        }),
      )

    const service: Interface = Service.of({
      refresh: Effect.fn("Credential.refresh")((id, input) =>
        lock(
          id,
          input.binding,
          Effect.gen(function* () {
            const original = yield* rowByID(id)
            const current = grantFor(original, input.binding)
            if (!current) return undefined
            if (!input.stale(current, yield* Clock.currentTimeMillis)) {
              yield* Effect.logInfo("credential refresh skipped", { credentialID: id, reason: "already_refreshed" })
              return current
            }
            const value = yield* input.refresh(current).pipe(Effect.timeout("30 seconds"))
            if (value.methodID !== input.binding.methodID)
              return yield* Effect.fail(new Error("Credential refresh returned a different OAuth method"))
            // The issuer call ran outside SQL. Compare the full grant and write under one short transaction.
            const result = yield* db
              .transaction((tx) =>
                Effect.gen(function* () {
                  const row = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
                   const latest = grantFor(row, input.binding)
                  if (!latest || !Equal.equals(current, latest) ||
                    (input.binding.codexAlias && (row?.time_created !== original?.time_created ||
                      row?.time_updated !== original?.time_updated)))
                    return { value: latest, written: false }
                  if (input.binding.codexAlias && row) {
                    const updated = Math.max(row.time_updated + 1, yield* Clock.currentTimeMillis)
                    yield* tx.update(CredentialTable).set({ value, time_updated: updated }).where(eq(CredentialTable.id, id)).run()
                  } else {
                    yield* tx.update(CredentialTable).set({ value }).where(eq(CredentialTable.id, id)).run()
                  }
                  return { value, written: true }
                }),
              )
              .pipe(
                logFailure("credential refresh save failed", {
                  credentialID: id,
                  integrationID: input.binding.integrationID,
                }),
              )
            if (!result.written) {
              yield* Effect.logWarning("credential refresh discarded", {
                credentialID: id,
                reason: "changed_meanwhile",
              })
              // A discarded alias rotation cannot authorize this request with either the old
              // still-live access token or the replacement grant that won the race.
              return input.binding.codexAlias ? undefined : result.value
            }
            yield* bus.publish(
              Event.Updated,
              { integrationID: input.binding.integrationID, credentialID: id },
              { global: true },
            )
            return result.value
          }),
        ),
      ),
      // Match currentActive's ordering without reading or retaining any credential value.
      selectionOwners: Effect.fn("Credential.selectionOwners")(function* () {
        const owners = new Map<string, { id: ID; owner: string | null; updated: number }>()
        const entries = yield* db.select({
          ...aliasInventory, owner: CredentialTable.owner_id, updated: CredentialTable.time_updated,
        }).from(CredentialTable)
          .orderBy(asc(CredentialTable.active), asc(CredentialTable.time_created), asc(CredentialTable.id))
          .all().pipe(Effect.orDie)
        for (const entry of entries) {
          if (entry.integrationID) owners.set(entry.integrationID, { id: entry.id, owner: entry.owner, updated: entry.updated })
        }
        return owners
      }),
      all: () => rows(),
      list: Effect.fn("Credential.list")((integrationID) => rows(eq(CredentialTable.integration_id, integrationID))),
      get: Effect.fn("Credential.get")(function* (id) {
        const row = yield* rowByID(id)
        return row ? stored(row) : undefined
      }),
      create: Effect.fn("Credential.create")(function* (input) {
        if (input.id && codexAliases.fromHandle(input.id) !== undefined)
          return yield* Effect.die(new Error("Reserved alias credential identifier"))
        const credential = new Info({
          id: input.id ?? ID.create(),
          integrationID: input.integrationID,
          label: input.label ?? "default",
          value: input.value,
        })
        const activated = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              // Order this check with alias creation and rename before changing any active selection.
              const alias = yield* tx
                .select({ id: CredentialTable.id })
                .from(CredentialTable)
                .where(aliasByID(credential.integrationID))
                .get()
              if (alias) return yield* new CodexAliasConflict({ integrationID: credential.integrationID })
              const current = yield* currentActive(tx, credential.integrationID)
              const activate = input.activate !== false || !current
              if (activate) yield* deactivateAll(tx, credential.integrationID)
              // Legacy rows have no active flag and the newest one is selected, so pin it before inserting a newer row.
              if (!activate && current && !current.active)
                yield* tx.update(CredentialTable).set({ active: true }).where(eq(CredentialTable.id, current.id)).run()
              yield* tx
                .insert(CredentialTable)
                .values({
                  id: credential.id,
                  integration_id: credential.integrationID,
                  label: credential.label,
                  value: credential.value,
                  active: activate,
                })
                .run()
              return activate
            }),
            { behavior: "immediate" },
          )
          .pipe(
            Effect.catch((error) => {
              if (error instanceof CodexAliasConflict) return Effect.fail(error)
              return Effect.fail(error).pipe(logFailure("credential create failed", {
                credentialID: credential.id,
                integrationID: credential.integrationID,
              }))
            }),
          )
        yield* Effect.logInfo("credential created", {
          credentialID: credential.id,
          integrationID: credential.integrationID,
          type: credential.value.type,
          active: activated,
        })
        yield* bus.publish(
          Event.Updated,
          { integrationID: credential.integrationID, credentialID: credential.id },
          { global: true },
        )
        if (activated)
          yield* bus.publish(
            Event.Switched,
            { integrationID: credential.integrationID, credentialID: credential.id },
            { global: true },
          )
        return credential
      }),
      activate: Effect.fn("Credential.activate")(function* (id) {
        const integrationID = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const credential = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
              if (!credential?.integration_id || credential.owner_id === codexAliasOwner) return
              const active = yield* currentActive(tx, credential.integration_id)
              if (active?.id === id) return
              yield* switchActive(tx, credential.integration_id, id)
              return credential.integration_id
            }),
          )
          .pipe(logFailure("credential activate failed", { credentialID: id }))
        if (integrationID) {
          yield* Effect.logInfo("credential activated", { integrationID, credentialID: id })
          yield* bus.publish(Event.Switched, { integrationID, credentialID: id }, { global: true })
        }
      }),
      update: Effect.fn("Credential.update")(function* (id, updates) {
        if (updates.label === undefined && updates.value === undefined) return
        const credential = yield* db
          .select({ integrationID: CredentialTable.integration_id, label: CredentialTable.label })
          .from(CredentialTable)
          .where(and(eq(CredentialTable.id, id), updates.value === undefined ? undefined : ordinary))
          .get()
          .pipe(logFailure("credential update lookup failed", { credentialID: id }))
        if (!credential?.integrationID) {
          yield* Effect.logWarning("credential update skipped", { credentialID: id, reason: "credential_missing" })
          return
        }
        if (updates.label === credential.label && updates.value === undefined) return
        const updated = yield* db
          .update(CredentialTable)
          .set({ label: updates.label, value: updates.value })
          .where(and(eq(CredentialTable.id, id), updates.value === undefined ? undefined : ordinary))
          .returning({ id: CredentialTable.id })
          .get()
          .pipe(logFailure("credential update failed", { credentialID: id, integrationID: credential.integrationID }))
        if (!updated) {
          yield* Effect.logWarning("credential update skipped", { credentialID: id, reason: "credential_removed" })
          return
        }
        yield* Effect.logInfo("credential updated", {
          credentialID: id,
          integrationID: credential.integrationID,
          valueChanged: updates.value !== undefined,
          labelChanged: updates.label !== undefined && updates.label !== credential.label,
        })
        if (updates.label !== undefined && updates.label !== credential.label)
          yield* bus.publish(
            Event.Updated,
            { integrationID: credential.integrationID, credentialID: id },
            { global: true },
          )
      }),
      remove: Effect.fn("Credential.remove")(function* (id) {
        const removed = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const credential = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
              if (!credential) return
              if (credential.owner_id === codexAliasOwner) {
                yield* tx.delete(CredentialTable).where(eq(CredentialTable.id, id)).run()
                return { switched: false as const, integrationID: credential.integration_id }
              }
              const active = credential.integration_id ? yield* currentActive(tx, credential.integration_id) : undefined
              yield* tx.delete(CredentialTable).where(eq(CredentialTable.id, id)).run()
              if (!credential.integration_id || active?.id !== id)
                return { switched: false as const, integrationID: credential.integration_id }
              const replacement = yield* tx
                .select({ id: CredentialTable.id })
                .from(CredentialTable)
                .where(and(ordinary, eq(CredentialTable.integration_id, credential.integration_id)))
                .orderBy(desc(CredentialTable.time_created), desc(CredentialTable.id))
                .get()
              if (replacement) yield* switchActive(tx, credential.integration_id, replacement.id)
              return {
                switched: true as const,
                integrationID: credential.integration_id,
                credentialID: replacement?.id ?? null,
              }
            }),
          )
          .pipe(logFailure("credential remove failed", { credentialID: id }))
        if (!removed) return
        yield* Effect.logInfo("credential removed", {
          credentialID: id,
          integrationID: removed.integrationID,
          active: removed.switched,
          ...(removed.switched ? { replacementID: removed.credentialID } : {}),
        })
        if (removed.integrationID)
          yield* bus.publish(
            Event.Updated,
            { integrationID: removed.integrationID, credentialID: id },
            { global: true },
          )
        if (removed.switched)
          yield* bus.publish(
            Event.Switched,
            { integrationID: removed.integrationID, credentialID: removed.credentialID },
            { global: true },
          )
      }),
    })
    return service
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node, EffectFlock.node] })
