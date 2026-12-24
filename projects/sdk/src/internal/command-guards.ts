/**
 * Built-in command guard rules shared by both API styles: Deny reasons, owner and permission-name validation, the
 * application owner behind ownerOnly without IDs and the private-channel confirmation behind dmOnly.
 * Invariant: Guards never allow on an unconfirmed channel kind and never retain a decision. The permission reads behind
 * requirePermissions are permissions.fetch with preferCache. The only retained read is the application owner ID, kept per
 * client after its first successful read
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { isThreadChannel, type GuildChannel } from "#sdk/channels"
import type { PrefixCommandGuardResult } from "#sdk/commands"
import { errors } from "#sdk/error-tools"
import { CancelledError, ConfigurationError, type Operation } from "#sdk/errors"
import { Permissions, type Guild, type GuildMember, type MemberReference } from "#sdk/guilds"
import type { PermissionName } from "#sdk/helpers"
import type { MessageCore } from "#sdk/messages"
import { UserOperationError } from "#sdk/users"
import { omitOwnedWorker } from "./client/ownership.js"
import { inputGatewayId, inputId, record } from "./decode/primitives.js"
import { permissionLabel } from "./permission-labels.js"
import { isUnconfirmedPermissions } from "./permissions.js"
import { omitRejectionScope } from "./rejection-scope.js"
import { suggestName, unsupportedKeyHint } from "./suggest.js"

export { getClientOwner } from "./role-hierarchy-workflow.js"

const guardArgumentName = /^[A-Za-z][A-Za-z0-9_]*$/

/** Deny reasons the built-in guards return, written for a reply to the invoking user */
export const guardDenials = Object.freeze({
    guildOnly: "This command works only in a community",
    dmOnly: "This command works only in direct messages",
    ownerOnly: "This command is restricted to the bot owner",
    guildOwnerOnly: "This command is restricted to the community owner",
    missing: (names: readonly PermissionName[]) =>
        `Using this command requires these permissions: ${names.map((name) => permissionLabel(name)).join(", ")}`,
    botMissing: (names: readonly PermissionName[]) =>
        `The bot needs these permissions for this command: ${names.map((name) => permissionLabel(name)).join(", ")}`,
    missingRoles: (mode: "any" | "all") =>
        mode === "all"
            ? "Using this command requires all of the required roles"
            : "Using this command requires one of the required roles",
    cannotManageActor: "That member ranks at or above the invoking member",
    cannotManageBot: "That member ranks at or above the bot",
    unconfirmedChannel: "This command cannot confirm this channel's permissions",
    channelOnly: "This command cannot be used in this channel",
})

/** Validate owner IDs when the guard is created, so a misconfigured guard fails at startup rather than per message */
export function ownerIds(value: unknown): ReadonlySet<string> {
    const list = typeof value === "string" ? [value] : value
    if (!Array.isArray(list) || list.length === 0)
        throw new ConfigurationError("command", "The ownerOnly guard needs one or more owner user IDs")
    const ids = new Set<string>()
    for (const item of list) {
        // Fluxer trims a user ID it receives, so a padded owner ID is kept as its trimmed form
        const id = inputId(item)
        if (id === undefined || id === "0")
            throw new ConfigurationError(
                "command",
                "The ownerOnly guard needs each owner user ID as a decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        ids.add(id)
    }
    return ids
}

/**
 * Application owner IDs that ownerOnly without IDs has read, keyed by the public client object passed to the guard.
 * An ID stays for the client's lifetime, so an ownership transfer applies to a new client, and a failed read is never stored
 */
export const applicationOwners = new WeakMap<object, string>()

/**
 * Bot user IDs read through users.fetchSelf by requireBotPermissions when READY did not supply a complete user.
 * Keyed by public client object, and failed reads are never stored
 */
export const botSelfIds = new WeakMap<object, string>()

interface PendingDefaultLookup {
    readonly promise: Promise<string>
    readonly controller: AbortController
    waiters: number
}

interface PendingEffectLookup<E> {
    readonly deferred: Deferred.Deferred<string, E>
    readonly fiber: Fiber.Fiber<void, never>
    waiters: number
}

/** Concurrent default-API application.fetch reads coalesced per client */
export const pendingApplicationOwners = new WeakMap<object, PendingDefaultLookup>()

/** Concurrent default-API users.fetchSelf reads coalesced per client */
export const pendingBotSelfIds = new WeakMap<object, PendingDefaultLookup>()

/** Concurrent Effect-API application.fetch reads coalesced per client */
export const pendingNativeApplicationOwners = new WeakMap<object, PendingEffectLookup<unknown>>()

/** Concurrent Effect-API users.fetchSelf reads coalesced per client */
export const pendingNativeBotSelfIds = new WeakMap<object, PendingEffectLookup<unknown>>()

/** Coalesce concurrent default-API ID reads per client, cancelling the shared read only when every waiter aborts */
export function singleflightDefault(
    cache: WeakMap<object, string>,
    inFlight: WeakMap<object, PendingDefaultLookup>,
    client: object,
    signal: AbortSignal,
    operation: Operation,
    load: (sharedSignal: AbortSignal) => Promise<string>,
): Promise<string> {
    const cached = cache.get(client)
    if (cached !== undefined) return Promise.resolve(cached)
    let entry = inFlight.get(client)
    if (entry === undefined) {
        if (signal.aborted) return load(signal)
        const controller = new AbortController()
        let settled = false
        let created: PendingDefaultLookup | undefined
        const promise = Promise.resolve()
            .then(() => load(controller.signal))
            .then((value) => {
                cache.set(client, value)
                return value
            })
            .finally(() => {
                settled = true
                if (created !== undefined && inFlight.get(client) === created) inFlight.delete(client)
            })
        // allow-silent: Waiters observe the shared promise rejection, and this avoids unhandled rejections when every waiter aborts first
        promise.catch(() => undefined)
        created = { promise, controller, waiters: 0 }
        if (!settled) inFlight.set(client, created)
        entry = created
    }
    const active = entry
    if (signal.aborted) return Promise.reject(new CancelledError(operation))
    active.waiters += 1
    return new Promise<string>((resolve, reject) => {
        let done = false
        const onAbort = () => {
            if (done) return
            done = true
            signal.removeEventListener("abort", onAbort)
            active.waiters -= 1
            if (active.waiters === 0) {
                if (inFlight.get(client) === active) inFlight.delete(client)
                active.controller.abort()
            }
            reject(new CancelledError(operation))
        }
        signal.addEventListener("abort", onAbort, { once: true })
        active.promise.then(
            (value) => {
                if (done) return
                done = true
                signal.removeEventListener("abort", onAbort)
                active.waiters -= 1
                resolve(value)
            },
            (error: unknown) => {
                if (done) return
                done = true
                signal.removeEventListener("abort", onAbort)
                active.waiters -= 1
                reject(error)
            },
        )
    })
}

function fallbackGuardExit<E>(fiberExit: Exit.Exit<void>): Exit.Exit<string, E> {
    return Exit.isFailure(fiberExit) ? Exit.failCause(fiberExit.cause) : Exit.interrupt()
}

/** Coalesce concurrent Effect-API ID reads per client via an in-flight Deferred, interrupting only when every waiter leaves */
export function singleflightEffect<E>(
    cache: WeakMap<object, string>,
    inFlight: WeakMap<object, PendingEffectLookup<unknown>>,
    client: object,
    load: () => Effect.Effect<string, E>,
): Effect.Effect<string, E> {
    return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
            const cached = cache.get(client)
            if (cached !== undefined) return cached
            let entry = inFlight.get(client) as PendingEffectLookup<E> | undefined
            if (entry === undefined) {
                let settled = false
                const deferred = Deferred.makeUnsafe<string, E>()
                let created: PendingEffectLookup<E> | undefined
                const finalize = (exit: Exit.Exit<string, E>) => {
                    if (settled) return
                    settled = true
                    if (created !== undefined && inFlight.get(client) === created) inFlight.delete(client)
                    if (Exit.isSuccess(exit)) cache.set(client, exit.value)
                    Deferred.doneUnsafe(deferred, exit)
                }
                // Start uninterruptible so Effect.onExit is installed before interruption reaches the shared fiber
                const run = Effect.suspend(load).pipe(
                    Effect.interruptible,
                    Effect.onExit((exit) => Effect.sync(() => finalize(exit))),
                    // allow-silent: The deferred above retains the original exit for every waiter
                    Effect.catchCause(() => Effect.void),
                    Effect.asVoid,
                )
                const fiber = yield* Effect.forkDetach(run, { uninterruptible: true }).pipe(
                    Effect.updateContext((current: Context.Context<never>) =>
                        omitRejectionScope(omitOwnedWorker(current)),
                    ),
                )
                created = { deferred, fiber, waiters: 0 }
                if (!settled) inFlight.set(client, created as PendingEffectLookup<unknown>)
                fiber.addObserver((fiberExit) => finalize(fallbackGuardExit(fiberExit)))
                if (settled) return yield* Deferred.await(deferred)
                entry = created
            }
            const active = entry
            active.waiters += 1
            return yield* restore(Deferred.await(active.deferred)).pipe(
                Effect.onExit((exit) =>
                    Effect.suspend(() => {
                        active.waiters -= 1
                        if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && active.waiters === 0) {
                            if (inFlight.get(client) === active) inFlight.delete(client)
                            return Fiber.interrupt(active.fiber)
                        }
                        return Effect.void
                    }),
                ),
            )
        }),
    )
}

/** Validate permission names when the guard is created */
export function permissionNames(
    value: unknown,
    guardName: "requirePermissions" | "requireBotPermissions" = "requirePermissions",
): readonly PermissionName[] {
    if (!Array.isArray(value) || value.length === 0)
        throw new ConfigurationError("command", `The ${guardName} guard needs one or more permission names`)
    const knownPermissions = Object.keys(Permissions)
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index))
            throw new ConfigurationError("command", `The ${guardName} guard needs permission names as strings`)
        const name: unknown = value[index]
        if (typeof name !== "string" || !Object.hasOwn(Permissions, name)) {
            const suggestion =
                typeof name === "string" && name.length <= 64 ? suggestName(name, knownPermissions) : undefined
            throw new ConfigurationError(
                "command",
                typeof name === "string" && name.length <= 64
                    ? `The ${guardName} guard got an unknown permission name ${JSON.stringify(name)}`
                    : `The ${guardName} guard needs permission names as strings`,
                {
                    hint:
                        suggestion === undefined
                            ? "Use names from Permissions, such as ManageMessages or BanMembers"
                            : `Did you mean ${JSON.stringify(suggestion)}? Use names from Permissions, such as ManageMessages or BanMembers`,
                },
            )
        }
    }
    return Object.freeze([...(value as PermissionName[])])
}

/** Validate required role IDs when the requireRoles guard is created */
export function requiredRoleIds(value: unknown): readonly string[] {
    if (!Array.isArray(value) || value.length === 0)
        throw new ConfigurationError("command", "The requireRoles guard needs one or more role IDs in an array")
    const ids: string[] = []
    const seen = new Set<string>()
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index))
            throw new ConfigurationError("command", "The requireRoles guard role IDs cannot be sparse")
        const id = inputGatewayId(value[index])
        if (id === undefined)
            throw new ConfigurationError(
                "command",
                "The requireRoles guard needs each role ID as a positive decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        if (!seen.has(id)) {
            seen.add(id)
            ids.push(id)
        }
    }
    return Object.freeze(ids)
}

/** Validate role IDs returned by a dynamic requireRoles resolver (allows empty array to fail closed) */
function dynamicRequiredRoleIds(value: unknown): readonly string[] {
    if (!Array.isArray(value))
        throw new ConfigurationError("command", "The requireRoles guard resolver must return an array of role IDs")
    const ids: string[] = []
    const seen = new Set<string>()
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index))
            throw new ConfigurationError("command", "The requireRoles guard role IDs cannot be sparse")
        const id = inputGatewayId(value[index])
        if (id === undefined)
            throw new ConfigurationError(
                "command",
                "The requireRoles guard needs each role ID as a positive decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        if (!seen.has(id)) {
            seen.add(id)
            ids.push(id)
        }
    }
    return Object.freeze(ids)
}

/** Validate optional cache settings shared by guards */
export function guardCacheOptions(
    value: unknown,
    guardName: "requirePermissions" | "requireBotPermissions" | "guildOwnerOnly",
): { readonly preferCache: boolean } {
    if (value === undefined) return { preferCache: true }
    if (!record(value)) throw new ConfigurationError("command", `The ${guardName} guard options must be an object`)
    for (const key of Reflect.ownKeys(value))
        if (key !== "preferCache")
            throw new ConfigurationError(
                "command",
                typeof key === "string"
                    ? `Unsupported ${guardName} guard option ${JSON.stringify(key)}`
                    : `The ${guardName} guard options must not have symbol keys`,
                { hint: unsupportedKeyHint(typeof key === "string" ? key : "", ["preferCache"]) },
            )
    const preferCache = value.preferCache
    if (preferCache !== undefined && typeof preferCache !== "boolean")
        throw new ConfigurationError("command", `The ${guardName} guard option "preferCache" must be a boolean`)
    return { preferCache: preferCache ?? true }
}

/** Validate optional mode and cache settings for requireRoles */
export function requireRolesOptions(value: unknown): { readonly mode: "any" | "all"; readonly preferCache: boolean } {
    if (value === undefined) return { mode: "any", preferCache: true }
    if (!record(value)) throw new ConfigurationError("command", "The requireRoles guard options must be an object")
    const supported = ["mode", "preferCache"]
    for (const key of Reflect.ownKeys(value))
        if (typeof key !== "string" || !supported.includes(key))
            throw new ConfigurationError(
                "command",
                typeof key === "string"
                    ? `Unsupported requireRoles guard option ${JSON.stringify(key)}`
                    : "The requireRoles guard options must not have symbol keys",
                { hint: unsupportedKeyHint(typeof key === "string" ? key : "", supported) },
            )
    const { mode, preferCache } = value
    if (mode !== undefined && mode !== "any" && mode !== "all")
        throw new ConfigurationError("command", 'The requireRoles guard option "mode" must be "any" or "all"')
    if (preferCache !== undefined && typeof preferCache !== "boolean")
        throw new ConfigurationError("command", 'The requireRoles guard option "preferCache" must be a boolean')
    return { mode: mode ?? "any", preferCache: preferCache ?? true }
}

/** Validate the member argument name passed to guards.canManage when the guard is created */
export function canManageArgumentName(value: unknown): string {
    if (typeof value !== "string" || !guardArgumentName.test(value))
        throw new ConfigurationError(
            "command",
            "The canManage guard argument name must begin with a letter and contain only letters, numbers or `_`",
            {
                hint: 'Pass the name of a member argument from the command\'s arguments, such as guards.canManage("member")',
            },
        )
    return value
}

/** Validate optional hierarchy-check and cache settings for guards.canManage */
export function canManageGuardOptions(value: unknown): {
    readonly checkBot: boolean
    readonly checkActor: boolean
    readonly preferCache: boolean
} {
    if (value === undefined) return { checkBot: true, checkActor: true, preferCache: true }
    if (!record(value)) throw new ConfigurationError("command", "The canManage guard options must be an object")
    const supported = ["checkBot", "checkActor", "preferCache"]
    for (const key of Reflect.ownKeys(value))
        if (typeof key !== "string" || !supported.includes(key))
            throw new ConfigurationError(
                "command",
                typeof key === "string"
                    ? `Unsupported canManage guard option ${JSON.stringify(key)}`
                    : "The canManage guard options must not have symbol keys",
                { hint: unsupportedKeyHint(typeof key === "string" ? key : "", supported) },
            )
    const { checkBot, checkActor, preferCache } = value
    if (checkBot !== undefined && typeof checkBot !== "boolean")
        throw new ConfigurationError("command", 'The canManage guard option "checkBot" must be a boolean')
    if (checkActor !== undefined && typeof checkActor !== "boolean")
        throw new ConfigurationError("command", 'The canManage guard option "checkActor" must be a boolean')
    if (preferCache !== undefined && typeof preferCache !== "boolean")
        throw new ConfigurationError("command", 'The canManage guard option "preferCache" must be a boolean')
    const resolvedCheckBot = checkBot ?? true
    const resolvedCheckActor = checkActor ?? true
    if (!resolvedCheckBot && !resolvedCheckActor)
        throw new ConfigurationError(
            "command",
            'The canManage guard needs at least one of "checkBot" or "checkActor" to be true',
        )
    return {
        checkBot: resolvedCheckBot,
        checkActor: resolvedCheckActor,
        preferCache: preferCache ?? true,
    }
}

/** Read and validate the converted member reference for guards.canManage from a post-parse command context */
function canManageTarget(
    context: unknown,
    argumentName: string,
):
    | { readonly _tag: "GuildOnly" }
    | { readonly _tag: "Skip" }
    | { readonly _tag: "Target"; readonly member: MemberReference } {
    const values: unknown = record(context) ? context.values : undefined
    if (!record(values))
        throw new ConfigurationError(
            "command",
            `The canManage guard for ${JSON.stringify(argumentName)} must be used in afterParse, after arguments are converted`,
            { hint: `Pass guards.canManage(${JSON.stringify(argumentName)}) in the command's afterParse option` },
        )
    const message = (context as { readonly message: MessageCore }).message
    if (!inGuild(message)) return { _tag: "GuildOnly" }
    if (!Object.hasOwn(values, argumentName))
        throw new ConfigurationError(
            "command",
            `The canManage guard argument ${JSON.stringify(argumentName)} was not found in the command's converted values`,
            { hint: `Add a member argument named ${JSON.stringify(argumentName)} to the command's arguments` },
        )
    const candidate: unknown = values[argumentName]
    if (candidate === undefined) return { _tag: "Skip" }
    if (
        !record(candidate) ||
        typeof candidate.guildId !== "string" ||
        candidate.guildId.length === 0 ||
        typeof candidate.userId !== "string" ||
        candidate.userId.length === 0
    )
        throw new ConfigurationError(
            "command",
            `The canManage guard argument ${JSON.stringify(argumentName)} must convert to a MemberReference`,
            { hint: `Declare ${JSON.stringify(argumentName)} with { type: "member" } in the command's arguments` },
        )
    return { _tag: "Target", member: candidate as unknown as MemberReference }
}

/** Whether a member's held role IDs satisfy the required role list under mode */
function hasRequiredRoles(memberRoleIds: readonly string[], required: readonly string[], mode: "any" | "all"): boolean {
    const held = new Set(memberRoleIds)
    return mode === "all" ? required.every((id) => held.has(id)) : required.some((id) => held.has(id))
}

/** Permission names absent from calculated bits, in the order they were required */
function missingPermissions(bits: bigint, names: readonly PermissionName[]): readonly PermissionName[] {
    return names.filter((name) => (bits & Permissions[name]) !== Permissions[name])
}

/** Whether a gateway message came from a guild. Gateway messages carry their guild ID, unlike HTTP message responses */
const inGuild = (message: MessageCore): message is MessageCore & { readonly guildId: string } =>
    typeof message.guildId === "string"

/**
 * Whether a failed private-channel read proved that the channel is not a private conversation.
 * Fluxer answered, but not with a one-to-one or group conversation, for example with a guild channel.
 * Other failures, such as network errors, timeouts or rejections, leave the channel unconfirmed and fail the command
 */
const notPrivateChannel = (error: unknown): boolean =>
    error instanceof UserOperationError && error.reason === "response"

/** Validate channel IDs when the channelOnly guard is created */
export function channelIds(value: unknown): ReadonlySet<string> {
    const list = typeof value === "string" ? [value] : value
    if (!Array.isArray(list) || list.length === 0)
        throw new ConfigurationError("command", "The channelOnly guard needs one or more channel IDs")
    const ids = new Set<string>()
    for (let index = 0; index < list.length; index += 1) {
        if (!Object.hasOwn(list, index))
            throw new ConfigurationError("command", "The channelOnly guard channel IDs cannot be sparse")
        const id = inputGatewayId(list[index])
        if (id === undefined)
            throw new ConfigurationError(
                "command",
                "The channelOnly guard needs each channel ID as a positive decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        ids.add(id)
    }
    return ids
}

/** Validate channel IDs returned by a dynamic channelOnly resolver (allows empty array to fail closed) */
function dynamicChannelIds(value: unknown): ReadonlySet<string> {
    const list = typeof value === "string" ? [value] : value
    if (!Array.isArray(list))
        throw new ConfigurationError(
            "command",
            "The channelOnly guard resolver must return a channel ID or array of channel IDs",
        )
    const ids = new Set<string>()
    for (let index = 0; index < list.length; index += 1) {
        if (!Object.hasOwn(list, index))
            throw new ConfigurationError("command", "The channelOnly guard channel IDs cannot be sparse")
        const id = inputGatewayId(list[index])
        if (id === undefined)
            throw new ConfigurationError(
                "command",
                "The channelOnly guard needs each channel ID as a positive decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        ids.add(id)
    }
    return ids
}

/** Validate optional thread-matching and cache settings for channelOnly */
export function channelOnlyOptions(value: unknown): {
    readonly includeThreads: boolean
    readonly preferCache: boolean
} {
    if (value === undefined) return { includeThreads: false, preferCache: true }
    if (!record(value)) throw new ConfigurationError("command", "The channelOnly guard options must be an object")
    const supported = ["includeThreads", "preferCache"]
    for (const key of Reflect.ownKeys(value))
        if (typeof key !== "string" || !supported.includes(key))
            throw new ConfigurationError(
                "command",
                typeof key === "string"
                    ? `Unsupported channelOnly guard option ${JSON.stringify(key)}`
                    : "The channelOnly guard options must not have symbol keys",
                { hint: unsupportedKeyHint(typeof key === "string" ? key : "", supported) },
            )
    const { includeThreads, preferCache } = value
    if (includeThreads !== undefined && typeof includeThreads !== "boolean")
        throw new ConfigurationError("command", 'The channelOnly guard option "includeThreads" must be a boolean')
    if (preferCache !== undefined && typeof preferCache !== "boolean")
        throw new ConfigurationError("command", 'The channelOnly guard option "preferCache" must be a boolean')
    return { includeThreads: includeThreads ?? false, preferCache: preferCache ?? true }
}

/** Validate a non-empty dense array of guard functions for guards.all and guards.any */
export function guardList<T extends (...args: never[]) => unknown>(
    value: unknown,
    guardName: "all" | "any",
): readonly T[] {
    if (!Array.isArray(value) || value.length === 0)
        throw new ConfigurationError("command", `The ${guardName} guard needs a non-empty array of guard functions`)
    const list: T[] = []
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index) || typeof value[index] !== "function")
            throw new ConfigurationError("command", `The ${guardName} guard needs every entry to be a function`)
        list.push(value[index] as T)
    }
    return Object.freeze(list)
}

/** Validate a single guard function for guards.not */
export function singleGuard<T extends (...args: never[]) => unknown>(value: unknown): T {
    if (typeof value !== "function") throw new ConfigurationError("command", "The not guard needs a guard function")
    return value as T
}

/** Validate optional combinator denial settings for guards.any and guards.not */
export function combinatorOptions(value: unknown, guardName: "any" | "not"): { readonly deny: string | undefined } {
    if (value === undefined) return { deny: undefined }
    if (!record(value)) throw new ConfigurationError("command", `The ${guardName} guard options must be an object`)
    for (const key of Reflect.ownKeys(value))
        if (key !== "deny")
            throw new ConfigurationError(
                "command",
                typeof key === "string"
                    ? `Unsupported ${guardName} guard option ${JSON.stringify(key)}`
                    : `The ${guardName} guard options must not have symbol keys`,
                { hint: unsupportedKeyHint(typeof key === "string" ? key : "", ["deny"]) },
            )
    const deny = value.deny
    if (deny !== undefined && (typeof deny !== "string" || deny.trim().length === 0))
        throw new ConfigurationError("command", `The ${guardName} guard option "deny" must be a non-empty string`)
    return { deny }
}

/** Validate a guard verdict: `true` allows, `false` denies without a reason and `{ deny }` denies with one */
export function guardVerdict(value: unknown): true | { readonly reason?: string } {
    if (value === true) return true
    if (value === false) return {}
    if (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { deny?: unknown }).deny === "string" &&
        (value as { deny: string }).deny.length > 0
    )
        return { reason: (value as { deny: string }).deny }
    throw new ConfigurationError(
        "command",
        "A command guard must return a boolean or an object with a non-empty deny string",
        { hint: 'Return true to allow, false to deny silently, or { deny: "Reason" } to deny with a message' },
    )
}

/** Minimal client and callback adapter allowing both default and Effect public guards to share one core implementation */
export interface GuardClientAdapter<out R = unknown> {
    readonly getDirectMessage: (channelId: string) => Effect.Effect<unknown>
    readonly fetchDirectMessage: (channelId: string) => Effect.Effect<unknown, unknown>
    readonly getChannel: (channelId: string) => Effect.Effect<GuildChannel | undefined>
    readonly fetchChannel: (channelId: string) => Effect.Effect<GuildChannel, unknown>
    readonly fetchApplicationOwnerId: () => Effect.Effect<string, unknown>
    readonly getSelfUserId: () => Effect.Effect<string | undefined>
    readonly fetchSelfUserId: () => Effect.Effect<string, unknown>
    readonly fetchPermissions: (
        target: { readonly guildId: string; readonly userId: string; readonly channelId: string },
        preferCache: boolean,
    ) => Effect.Effect<bigint, unknown>
    readonly getMember: (target: MemberReference) => Effect.Effect<GuildMember | undefined>
    readonly fetchMember: (target: MemberReference) => Effect.Effect<GuildMember, unknown>
    readonly getGuild: (guildId: string) => Effect.Effect<Guild | undefined>
    readonly fetchGuild: (guildId: string) => Effect.Effect<Guild, unknown>
    readonly fetchCanManage: (
        target: MemberReference,
        options: { readonly actorUserId?: string; readonly preferCache: boolean },
    ) => Effect.Effect<boolean, unknown>
    readonly fetchCanManageBoth: (
        target: MemberReference,
        actorUserId: string,
        preferCache: boolean,
    ) => Effect.Effect<{ readonly actorCanManage: boolean; readonly botCanManage: boolean }, unknown>
    /** Run one child guard in a combinator (`all`, `any`, `not`) */
    readonly runGuard: (guard: (context: unknown) => unknown, context: unknown) => Effect.Effect<unknown, unknown, R>
    /** Run one dynamic ID resolver function for `channelOnly` or `requireRoles` */
    readonly runResolver: (
        resolver: (context: unknown) => unknown,
        context: unknown,
    ) => Effect.Effect<unknown, unknown, R>
    /** Whether the default-API invocation AbortSignal has already aborted */
    readonly isAborted?: () => boolean
}

/** Shared synchronous evaluation for `guards.guildOnly` */
export const evalGuildOnly = (message: MessageCore): PrefixCommandGuardResult =>
    inGuild(message) || { deny: guardDenials.guildOnly }

/** Shared Effect core for `guards.dmOnly` */
export function evalDmOnly(
    message: MessageCore,
    adapter: GuardClientAdapter,
): Effect.Effect<PrefixCommandGuardResult, unknown> {
    return Effect.gen(function* () {
        const denied: PrefixCommandGuardResult = { deny: guardDenials.dmOnly }
        if (inGuild(message)) return denied
        if ((yield* adapter.getDirectMessage(message.channelId)) !== undefined) return true
        if ((yield* adapter.getChannel(message.channelId)) !== undefined) return denied
        return yield* adapter.fetchDirectMessage(message.channelId).pipe(
            Effect.as<PrefixCommandGuardResult>(true),
            Effect.catchIf(notPrivateChannel, () => Effect.succeed(denied)),
        )
    })
}

/** Shared Effect core for `guards.ownerOnly` */
export function evalOwnerOnly(
    message: MessageCore,
    staticOwners: ReadonlySet<string> | undefined,
    adapter: GuardClientAdapter,
): Effect.Effect<PrefixCommandGuardResult, unknown> {
    const denied: PrefixCommandGuardResult = { deny: guardDenials.ownerOnly }
    if (staticOwners !== undefined) return Effect.succeed(staticOwners.has(message.author.id) || denied)
    return Effect.map(adapter.fetchApplicationOwnerId(), (ownerId) => ownerId === message.author.id || denied)
}

/** Shared Effect core for `guards.requirePermissions` */
export function evalRequirePermissions(
    message: MessageCore,
    required: readonly PermissionName[],
    preferCache: boolean,
    adapter: GuardClientAdapter,
): Effect.Effect<PrefixCommandGuardResult, unknown> {
    if (!inGuild(message)) return Effect.succeed({ deny: guardDenials.guildOnly })
    return adapter
        .fetchPermissions(
            { guildId: message.guildId, userId: message.author.id, channelId: message.channelId },
            preferCache,
        )
        .pipe(
            Effect.map((bits): PrefixCommandGuardResult => {
                const missing = missingPermissions(bits, required)
                return missing.length === 0 || { deny: guardDenials.missing(missing) }
            }),
            Effect.catchIf(isUnconfirmedPermissions, () =>
                Effect.succeed<PrefixCommandGuardResult>({ deny: guardDenials.unconfirmedChannel }),
            ),
        )
}

/** Shared Effect core for `guards.requireBotPermissions` */
export function evalRequireBotPermissions(
    message: MessageCore,
    required: readonly PermissionName[],
    preferCache: boolean,
    adapter: GuardClientAdapter,
): Effect.Effect<PrefixCommandGuardResult, unknown> {
    if (!inGuild(message)) return Effect.succeed({ deny: guardDenials.guildOnly })
    return Effect.gen(function* () {
        const botId = (yield* adapter.getSelfUserId()) ?? (yield* adapter.fetchSelfUserId())
        return yield* adapter
            .fetchPermissions({ guildId: message.guildId, userId: botId, channelId: message.channelId }, preferCache)
            .pipe(
                Effect.map((bits): PrefixCommandGuardResult => {
                    const missing = missingPermissions(bits, required)
                    return missing.length === 0 || { deny: guardDenials.botMissing(missing) }
                }),
                Effect.catchIf(isUnconfirmedPermissions, () =>
                    Effect.succeed<PrefixCommandGuardResult>({ deny: guardDenials.unconfirmedChannel }),
                ),
            )
    })
}

/** Shared Effect core for `guards.requireRoles` (static array or dynamic resolver) */
export function evalRequireRoles<R = unknown>(
    context: unknown,
    message: MessageCore,
    roleSource: readonly string[] | ((context: unknown) => unknown),
    mode: "any" | "all",
    preferCache: boolean,
    adapter: GuardClientAdapter<R>,
): Effect.Effect<PrefixCommandGuardResult, unknown, R> {
    if (!inGuild(message)) return Effect.succeed({ deny: guardDenials.guildOnly })
    const denied: PrefixCommandGuardResult = { deny: guardDenials.missingRoles(mode) }
    return Effect.gen(function* () {
        let required: readonly string[]
        if (typeof roleSource === "function") {
            const rawIds = yield* adapter.runResolver(roleSource, context)
            required = yield* Effect.sync(() => dynamicRequiredRoleIds(rawIds))
            if (required.length === 0) return denied
        } else {
            required = roleSource
        }
        const target = { guildId: message.guildId, userId: message.author.id }
        const cached = preferCache ? yield* adapter.getMember(target) : undefined
        const member = cached ?? (yield* adapter.fetchMember(target))
        return hasRequiredRoles(member.roleIds, required, mode) || denied
    })
}

/** Shared Effect core for `guards.guildOwnerOnly` */
export function evalGuildOwnerOnly(
    message: MessageCore,
    preferCache: boolean,
    adapter: GuardClientAdapter,
): Effect.Effect<PrefixCommandGuardResult, unknown> {
    if (!inGuild(message)) return Effect.succeed({ deny: guardDenials.guildOnly })
    const denied: PrefixCommandGuardResult = { deny: guardDenials.guildOwnerOnly }
    return Effect.gen(function* () {
        const cached = preferCache ? yield* adapter.getGuild(message.guildId) : undefined
        const guild = cached ?? (yield* adapter.fetchGuild(message.guildId))
        return guild.ownerId === message.author.id || denied
    })
}

/** Shared Effect core for `guards.canManage` */
export function evalCanManage(
    context: unknown,
    message: MessageCore,
    argumentName: string,
    checkBot: boolean,
    checkActor: boolean,
    preferCache: boolean,
    adapter: GuardClientAdapter,
): Effect.Effect<PrefixCommandGuardResult, unknown> {
    return Effect.gen(function* () {
        const target = yield* Effect.sync(() => canManageTarget(context, argumentName))
        if (target._tag === "GuildOnly") return { deny: guardDenials.guildOnly }
        if (target._tag === "Skip") return true
        const actorUserId = checkActor ? message.author.id : undefined
        return yield* memberRankVerdict(target.member, actorUserId, checkBot, preferCache, adapter).pipe(
            Effect.catchIf(isMissingMember, (failure) =>
                absentTargetVerdict(target.member, actorUserId, failure, adapter),
            ),
        )
    })
}

/** Compare the ranks of the checked members with the target's. A missing target, actor or bot member fails */
function memberRankVerdict(
    target: MemberReference,
    actorUserId: string | undefined,
    checkBot: boolean,
    preferCache: boolean,
    adapter: GuardClientAdapter,
): Effect.Effect<PrefixCommandGuardResult, unknown> {
    if (actorUserId === undefined)
        return Effect.map(
            adapter.fetchCanManage(target, { preferCache }),
            (allowed) => allowed || { deny: guardDenials.cannotManageBot },
        )
    if (!checkBot)
        return Effect.map(
            adapter.fetchCanManage(target, { actorUserId, preferCache }),
            (allowed) => allowed || { deny: guardDenials.cannotManageActor },
        )
    return Effect.map(adapter.fetchCanManageBoth(target, actorUserId, preferCache), (both) => {
        if (!both.actorCanManage) return { deny: guardDenials.cannotManageActor }
        return both.botCanManage || { deny: guardDenials.cannotManageBot }
    })
}

const isMissingMember = (error: unknown): boolean => errors.isNotFound(error, "member")

/**
 * Decide after a rank check that found no member. That failure does not say which of the members was missing, so the
 * target is read on its own. Fluxer compares ranks only while the target is a member, which lets a moderator ban someone
 * who left (fluxer_api/src/api/guild/services/GuildModerationService.ts:88-92), and it refuses to kick, time out or
 * change the roles of anyone else with UNKNOWN_MEMBER (GuildMemberService.ts:48-49, 171-172, 368-369). Someone who
 * joins again starts without roles (member/GuildMemberOperationsService.ts:550-566), so no earlier rank is skipped.
 * The invoking member must still be one, and any other failure of these reads fails the command
 */
function absentTargetVerdict(
    target: MemberReference,
    actorUserId: string | undefined,
    failure: unknown,
    adapter: GuardClientAdapter,
): Effect.Effect<PrefixCommandGuardResult, unknown> {
    return Effect.gen(function* () {
        const absent = yield* adapter.fetchMember(target).pipe(
            Effect.as(false),
            Effect.catchIf(isMissingMember, () => Effect.succeed(true)),
        )
        if (!absent) return yield* Effect.fail(failure)
        if (actorUserId !== undefined) yield* adapter.fetchMember({ guildId: target.guildId, userId: actorUserId })
        return true
    })
}

/** Shared Effect core for `guards.channelOnly` (static IDs or dynamic resolver, with optional thread parent resolution) */
export function evalChannelOnly<R = unknown>(
    context: unknown,
    message: MessageCore,
    channelSource: ReadonlySet<string> | ((context: unknown) => unknown),
    includeThreads: boolean,
    preferCache: boolean,
    adapter: GuardClientAdapter<R>,
): Effect.Effect<PrefixCommandGuardResult, unknown, R> {
    const denied: PrefixCommandGuardResult = { deny: guardDenials.channelOnly }
    return Effect.gen(function* () {
        let allowed: ReadonlySet<string>
        if (typeof channelSource === "function") {
            const rawIds = yield* adapter.runResolver(channelSource, context)
            allowed = yield* Effect.sync(() => dynamicChannelIds(rawIds))
            if (allowed.size === 0) return denied
        } else {
            allowed = channelSource
        }
        if (allowed.has(message.channelId)) return true
        if (includeThreads && inGuild(message)) {
            const cached = preferCache ? yield* adapter.getChannel(message.channelId) : undefined
            const channel = cached ?? (yield* adapter.fetchChannel(message.channelId))
            if (isThreadChannel(channel) && allowed.has(channel.parentId)) return true
        }
        return denied
    })
}

/** Shared Effect core for `guards.all` */
export function evalAllGuards<R = unknown>(
    checks: readonly ((context: unknown) => unknown)[],
    context: unknown,
    adapter: GuardClientAdapter<R>,
): Effect.Effect<PrefixCommandGuardResult, unknown, R> {
    return Effect.gen(function* () {
        for (const check of checks) {
            if (adapter.isAborted?.()) return false
            const raw = yield* adapter.runGuard(check, context)
            if (adapter.isAborted?.()) return false
            const verdict = yield* Effect.sync(() => guardVerdict(raw))
            if (verdict !== true) return verdict.reason === undefined ? false : { deny: verdict.reason }
        }
        return true
    })
}

/** Shared Effect core for `guards.any` */
export function evalAnyGuards<R = unknown>(
    checks: readonly ((context: unknown) => unknown)[],
    deny: string | undefined,
    context: unknown,
    adapter: GuardClientAdapter<R>,
): Effect.Effect<PrefixCommandGuardResult, unknown, R> {
    return Effect.gen(function* () {
        let firstReason: string | undefined
        for (const check of checks) {
            if (adapter.isAborted?.()) return false
            const raw = yield* adapter.runGuard(check, context)
            if (adapter.isAborted?.()) return false
            const verdict = yield* Effect.sync(() => guardVerdict(raw))
            if (verdict === true) return true
            if (firstReason === undefined && verdict.reason !== undefined) firstReason = verdict.reason
        }
        if (deny !== undefined) return { deny }
        return firstReason === undefined ? false : { deny: firstReason }
    })
}

/** Shared Effect core for `guards.not` */
export function evalNotGuard<R = unknown>(
    check: (context: unknown) => unknown,
    denied: PrefixCommandGuardResult,
    context: unknown,
    adapter: GuardClientAdapter<R>,
): Effect.Effect<PrefixCommandGuardResult, unknown, R> {
    return Effect.gen(function* () {
        if (adapter.isAborted?.()) return false
        const raw = yield* adapter.runGuard(check, context)
        if (adapter.isAborted?.()) return false
        const verdict = yield* Effect.sync(() => guardVerdict(raw))
        return verdict === true ? denied : true
    })
}
