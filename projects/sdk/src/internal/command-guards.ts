/**
 * Built-in command guard rules shared by both API styles: Deny reasons, owner and permission-name validation, the
 * application owner behind ownerOnly without IDs and the private-channel confirmation behind dmOnly.
 * Invariant: Guards never allow on an unconfirmed channel kind and never retain a decision. The permission reads behind
 * requirePermissions are permissions.fetch with preferCache. The only retained read is the application owner ID, kept per
 * client after its first successful read
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { ConfigurationError } from "#sdk/errors"
import { Permissions, type MemberReference } from "#sdk/guilds"
import type { PermissionName } from "#sdk/helpers"
import type { MessageCore } from "#sdk/messages"
import { UserOperationError } from "#sdk/users"
import { inputGatewayId, inputId, record } from "./decode/primitives.js"
import { permissionLabel } from "./permission-labels.js"
import { suggestName, unsupportedKeyHint } from "./suggest.js"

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
export function canManageTarget(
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
export function hasRequiredRoles(
    memberRoleIds: readonly string[],
    required: readonly string[],
    mode: "any" | "all",
): boolean {
    const held = new Set(memberRoleIds)
    return mode === "all" ? required.every((id) => held.has(id)) : required.some((id) => held.has(id))
}

/** Permission names absent from calculated bits, in the order they were required */
export function missingPermissions(bits: bigint, names: readonly PermissionName[]): readonly PermissionName[] {
    return names.filter((name) => (bits & Permissions[name]) !== Permissions[name])
}

/** Whether a gateway message came from a guild. Gateway messages carry their guild ID, unlike HTTP message responses */
export const inGuild = (message: MessageCore): message is MessageCore & { readonly guildId: string } =>
    typeof message.guildId === "string"

/**
 * Whether a failed private-channel read proved that the channel is not a private conversation.
 * Fluxer answered, but not with a one-to-one or group conversation, for example with a guild channel.
 * Other failures, such as network errors, timeouts or rejections, leave the channel unconfirmed and fail the command
 */
export const notPrivateChannel = (error: unknown): boolean =>
    error instanceof UserOperationError && error.reason === "response"
