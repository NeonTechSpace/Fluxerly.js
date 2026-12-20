import { ChannelType, isThreadChannel, type GuildChannel, type PermissionOverwrite } from "./channels.js"
import type { RequestOptions } from "./client.js"
import {
    GuildOperationError,
    Permissions,
    type Guild,
    type GuildMember,
    type GuildRole,
    type MemberReference,
} from "./guilds.js"
import { InputValidationFailure, inputValidationFailure } from "./input-validation.js"
import { inputId, record } from "./internal/decode/primitives.js"

/**
 * Calculate a member's community or channel permission bits from supplied guild, member, role and channel data
 *
 * The `roles` list must include the implicit everyone role whose ID equals `guild.id` and every role in `member.roleIds`.
 * Supply `channel` with permissionOverwrites to include that channel's explicit permission overrides.
 * Omit `channel` to calculate community-level bits.
 * For a thread, supply the thread as `channel` and its parent channel, with its overwrites, as `parentChannel`
 *
 * The calculation first combines everyone and assigned-role grants.
 * It then applies channel overrides for everyone, the member's roles together, and finally the member.
 * Allows win over denies within each stage.
 * Owners and members with Administrator receive all 64 bits, including unknown bits.
 * For non-administrators in a channel whose type is supplied, inapplicable channel bits are cleared to match Fluxer:
 * Stage channels clear Speak, UseVad, PrioritySpeaker and DeafenMembers, non-stage channels other than Category clear
 * RequestToSpeak and ModerateStage, and Category channels keep every bit.
 * A thread has no overwrites of its own, so Fluxer calculates in its parent channel and then grants SendMessages
 * exactly when SendMessagesInThreads is granted there. The calculation does the same
 *
 * Duplicate, incomplete or cross-community resources fail with GuildOperationError reason input
 *
 * The calculated bits do not prove that Fluxer will allow an action.
 * The calculation does not check visibility, timeouts, role hierarchy, multi-factor authentication (MFA) or age gates.
 * In a thread it also does not check whether the member can see a private thread, which Fluxer allows only to its
 * members and to members who can manage threads, or whether the thread is archived or locked.
 * The result can become stale immediately after the input was observed
 *
 * @example
 * ```ts
 * import type { Client, PermissionInput, PermissionTarget } from "@neontechspace/fluxerly"
 *
 * export function permissionsExample(client: Client, input: PermissionInput, target: PermissionTarget) {
 *     return {
 *         local: client.permissions.calculate(input),
 *         remote: client.permissions.fetch(target),
 *     }
 * }
 * ```
 *
 * @category Roles and permissions
 */
export interface PermissionInput {
    /** Community that owns the member, roles, and optional channel */
    readonly guild: Guild
    /** Membership whose raw permissions are calculated */
    readonly member: GuildMember
    /** Complete role observations needed to resolve everyone and every member role */
    readonly roles: readonly GuildRole[]
    /** Target channel's explicit overwrites, or a thread whose permissions come from `parentChannel`. Omit for a
     * community-level calculation
     */
    readonly channel?: GuildChannel
    /**
     * Parent channel of a thread supplied as `channel`, with its permission overwrites. Required when `channel` is a
     * thread, and rejected otherwise. It must be in the same community and have the ID that the thread's `parentId`
     * names
     */
    readonly parentChannel?: GuildChannel
}

/**
 * Choose whose permission bits permissions.fetch should calculate, by default from fresh REST reads
 *
 * Supply `channelId` to include a separate target-channel read, or omit it for community-level bits.
 * The client reads guild, member, roles and optional channel in that order under one total deadline, without consulting
 * caches unless `preferCache` is set.
 * When the channel is a thread, the client also reads its parent channel under the same deadline and calculates as
 * Fluxer does for the thread.
 * Resources can change between reads. The result is not one simultaneous snapshot and does not guarantee that Fluxer will allow an action
 *
 * @category Roles and permissions
 */
export interface PermissionTarget extends MemberReference {
    /** Decimal community-channel ID for a channel-scoped calculation */
    readonly channelId?: string
}

/**
 * Settings for permissions.fetch: The shared deadline of its reads, and whether enabled caches may replace them
 *
 * @category Options
 */
export interface PermissionFetchOptions extends RequestOptions {
    /**
     * Read each observation from an enabled cache before fetching it, such as to decide for every command without a
     * request. Default false, which fetches every observation fresh.
     * The guild, member and channel come from their caches when present, and the roles when the everyone role and every
     * member role are all cached, otherwise one list read replaces all of them. A cached channel without its overwrite
     * list is fetched, and a thread's parent channel is read the same way. Only fetches count toward the deadline.
     * Cached observations reflect the last applied gateway events, so they can differ from Fluxer, and their snapshots can
     * come from different moments.
     * Cached entries stay while a shard can resume and are cleared when a new session starts, after which they are fetched.
     * Use the default right before an action where a stale grant matters. With the caches disabled, the call behaves
     * as it does by default. A value that is not a boolean fails with reason input
     */
    readonly preferCache?: boolean
}

/**
 * One entry of the permissions.fetchChannels result: A member's raw permission bits in one community channel.
 * The bits come from the same calculation as permissions.calculate, with the channel's own overwrites. They do not show
 * whether the member can view the channel or whether an action will succeed
 *
 * @category Roles and permissions
 */
export interface ChannelPermissions {
    /** The listed community channel, a frozen snapshot with its permission overwrites */
    readonly channel: GuildChannel
    /** The member's permission bits in this channel, an unsigned 64-bit bigint that preserves unknown flags */
    readonly permissions: bigint
}

/**
 * Calculate the raw community or channel permission bits granted by a role set (including the implicit everyone role)
 * without constructing a GuildMember snapshot
 *
 * The `roles` list must include the implicit everyone role whose ID equals `guild.id` and every role ID in `roleIds`.
 * Pass `roleIds: []` to calculate `@everyone` alone, without listing `guild.id` in `roleIds`.
 * Supply `channel` with permissionOverwrites to apply everyone and role overwrites (member-specific overwrites do not
 * apply because no member is supplied). For a thread, pass the thread as `channel` and its parent channel as
 * `parentChannel`
 *
 * @category Roles and permissions
 */
export interface RolePermissionInput {
    /** Community that owns the roles and optional channel (only `id` is required) */
    readonly guild: Pick<Guild, "id">
    /** Decimal role IDs to combine with the implicit everyone role. Pass an empty array for everyone alone */
    readonly roleIds: readonly string[]
    /** Complete role observations needed to resolve everyone and every role in `roleIds` */
    readonly roles: readonly GuildRole[]
    /** Target channel's explicit overwrites, or a thread whose permissions come from `parentChannel`. Omit for community-level bits */
    readonly channel?: GuildChannel
    /** Parent channel of a thread supplied as `channel`, with its permission overwrites. Required when `channel` is a thread, and rejected otherwise */
    readonly parentChannel?: GuildChannel
}

const allPermissionBits = (1n << 64n) - 1n
const administratorBit = 1n << 3n
/** Bits cleared on stage channels for non-administrators (fluxer_gateway/rust/crates/perm_core/src/flags.rs at 303b2e973f) */
const stageInapplicableBits =
    Permissions.Speak | Permissions.UseVad | Permissions.PrioritySpeaker | Permissions.DeafenMembers
/** Bits kept only on stage channels and categories for non-administrators (fluxer_gateway/rust/crates/perm_core/src/flags.rs at 303b2e973f) */
const stageOnlyBits = Permissions.RequestToSpeak | Permissions.ModerateStage

const unsigned64Bits = (value: unknown): value is bigint =>
    typeof value === "bigint" && value >= 0n && value <= allPermissionBits

/** @internal */
export interface ValidatedPermissionRole {
    readonly id: string
    readonly guildId: string
    readonly permissions: bigint
}

/** @internal */
export interface ValidatedPermissionChannel {
    readonly id: string
    readonly guildId: string
    readonly type?: number | "unknown"
    readonly permissionOverwrites: readonly PermissionOverwrite[]
}

/** @internal */
export function validatePermissionRolesList(
    value: unknown,
    guildId: string,
    requiredRoleIds: readonly string[],
): ReadonlyMap<string, ValidatedPermissionRole> | undefined {
    if (!Array.isArray(value)) return undefined
    const roles = new Map<string, ValidatedPermissionRole>()
    for (const role of value) {
        if (!record(role) || inputId(role.guildId) !== guildId) return undefined
        const id = inputId(role.id)
        const permissions = role.permissions
        if (id === undefined || !unsigned64Bits(permissions) || roles.has(id)) return undefined
        roles.set(id, { id, guildId, permissions })
    }
    if (!roles.has(guildId) || requiredRoleIds.some((roleId) => !roles.has(roleId))) return undefined
    return roles
}

function decodePermissionOverwrite(value: unknown, seen: Set<string>): PermissionOverwrite | undefined {
    if (!record(value)) return undefined
    const id = inputId(value.id)
    const type = value.type
    const allow = value.allow
    const deny = value.deny
    if (id === undefined || (type !== "role" && type !== "member") || !unsigned64Bits(allow) || !unsigned64Bits(deny))
        return undefined
    const key = `${type}:${id}`
    if (seen.has(key)) return undefined
    seen.add(key)
    return { id, type, allow, deny }
}

function validatePermissionChannel(value: unknown, guildId: string): ValidatedPermissionChannel | undefined {
    if (!record(value) || inputId(value.guildId) !== guildId) return undefined
    const id = inputId(value.id)
    if (id === undefined || !("permissionOverwrites" in value)) return undefined
    const overwrites = value.permissionOverwrites
    if (!Array.isArray(overwrites)) return undefined
    const seen = new Set<string>()
    const decoded: PermissionOverwrite[] = []
    for (const overwrite of overwrites) {
        const valid = decodePermissionOverwrite(overwrite, seen)
        if (!valid) return undefined
        decoded.push(valid)
    }
    const type = value.type
    return {
        id,
        guildId,
        ...(typeof type === "number" || type === "unknown" ? { type } : {}),
        permissionOverwrites: decoded,
    }
}

function threadParentChannelId(value: unknown, guildId: string): string | undefined {
    if (!record(value) || inputId(value.guildId) !== guildId || inputId(value.id) === undefined) return undefined
    return inputId(value.parentId)
}

/** @internal */
export function validatePermissionChannels(
    channelInput: unknown,
    parentInput: unknown,
    guildId: string,
): { readonly channel: ValidatedPermissionChannel | undefined; readonly inThread: boolean } | InputValidationFailure {
    if (channelInput === undefined || !isThreadChannel(channelInput as GuildChannel)) {
        if (parentInput !== undefined)
            return inputValidationFailure(
                "input.parentChannel",
                "relationship",
                "Permission parentChannel is supported only when channel is a thread",
            )
        if (channelInput === undefined) return { channel: undefined, inThread: false }
        const channel = validatePermissionChannel(channelInput, guildId)
        if (!channel)
            return inputValidationFailure(
                "input.channel",
                "format",
                "Permission channel must match the guild and contain unique valid role or member overwrites",
            )
        return { channel, inThread: false }
    }
    // A thread has no overwrites of its own, so Fluxer calculates its permissions in the parent channel
    const parentId = threadParentChannelId(channelInput, guildId)
    if (parentId === undefined)
        return inputValidationFailure(
            "input.channel",
            "format",
            "Permission thread must match the guild and contain decimal thread and parent channel IDs",
        )
    if (parentInput === undefined)
        return inputValidationFailure(
            "input.parentChannel",
            "required",
            "Permission parentChannel is required when channel is a thread, because a thread takes its parent's permissions",
        )
    const parent = validatePermissionChannel(parentInput, guildId)
    if (!parent)
        return inputValidationFailure(
            "input.parentChannel",
            "format",
            "Permission parentChannel must match the guild and contain unique valid role or member overwrites",
        )
    if (parent.id !== parentId)
        return inputValidationFailure(
            "input.parentChannel",
            "relationship",
            "Permission parentChannel must be the channel that the thread's parentId names",
        )
    return { channel: parent, inThread: true }
}

function applyOverwriteBits(permissions: bigint, overwrite: PermissionOverwrite): bigint {
    return (permissions & ~overwrite.deny) | overwrite.allow
}

/** Fluxer's thread rule: SendMessages in a thread follows SendMessagesInThreads in its parent, whichever way it is set */
function applyThreadPermissions(parentPermissions: bigint): bigint {
    const withoutSend = parentPermissions & ~Permissions.SendMessages
    return (parentPermissions & Permissions.SendMessagesInThreads) === Permissions.SendMessagesInThreads
        ? withoutSend | Permissions.SendMessages
        : withoutSend
}

/**
 * Shared pure Fluxer permission calculation engine used by both permissions.calculate and calculatePermissionsForRoles
 *
 * @internal
 */
export function computePermissionBits(input: {
    readonly guildId: string
    readonly isOwner?: boolean
    readonly memberUserId?: string
    readonly roleIds: readonly string[]
    readonly roles: ReadonlyMap<string, ValidatedPermissionRole>
    readonly channel: ValidatedPermissionChannel | undefined
    readonly inThread: boolean
}): bigint {
    const { guildId, isOwner = false, memberUserId, roleIds, roles, channel, inThread } = input
    if (isOwner) return allPermissionBits

    let permissions = roles.get(guildId)!.permissions
    for (const roleId of roleIds) permissions |= roles.get(roleId)!.permissions
    if ((permissions & administratorBit) === administratorBit) return allPermissionBits
    if (!channel) return permissions

    const overwrites = channel.permissionOverwrites
    if (overwrites.length > 0) {
        for (const overwrite of overwrites)
            if (overwrite.type === "role" && overwrite.id === guildId)
                permissions = applyOverwriteBits(permissions, overwrite)

        if (roleIds.length > 0) {
            let roleAllow = 0n
            let roleDeny = 0n
            const assignedRoles = roleIds.length > 2 ? new Set(roleIds) : undefined
            for (const overwrite of overwrites)
                if (
                    overwrite.type === "role" &&
                    (assignedRoles !== undefined ? assignedRoles.has(overwrite.id) : roleIds.includes(overwrite.id))
                ) {
                    roleAllow |= overwrite.allow
                    roleDeny |= overwrite.deny
                }
            permissions = (permissions & ~roleDeny) | roleAllow
        }

        if (memberUserId !== undefined)
            for (const overwrite of overwrites)
                if (overwrite.type === "member" && overwrite.id === memberUserId)
                    permissions = applyOverwriteBits(permissions, overwrite)
    }

    if (inThread) permissions = applyThreadPermissions(permissions)

    // Channel applicability mask (fluxer_gateway/rust/crates/perm_core/src/channels.rs:63-69 and
    // fluxer_gateway/rust/crates/perm_core/src/flags.rs at 303b2e973f):
    // Stage channels strip Speak, UseVad, PrioritySpeaker and DeafenMembers, Category keeps all bits, and every other
    // typed channel (including threads) strips RequestToSpeak and ModerateStage. Minimal fixtures that omit type stay
    // unmasked
    if (channel.type === ChannelType.Stage) permissions &= ~stageInapplicableBits
    else if (inThread || (channel.type !== undefined && channel.type !== ChannelType.Category))
        permissions &= ~stageOnlyBits

    return permissions
}

/** @internal Validate RolePermissionInput and return normalized inputs or InputValidationFailure */
export function validateRolePermissionInput(value: unknown):
    | {
          readonly guildId: string
          readonly roleIds: readonly string[]
          readonly roles: ReadonlyMap<string, ValidatedPermissionRole>
          readonly channel: ValidatedPermissionChannel | undefined
          readonly inThread: boolean
      }
    | InputValidationFailure {
    if (!record(value)) return inputValidationFailure("input", "type", "Permission input must be an object")
    const guildInput = value.guild
    if (!record(guildInput)) return inputValidationFailure("input.guild", "type", "Permission guild must be an object")
    const guildId = inputId(guildInput.id)
    if (guildId === undefined)
        return inputValidationFailure(
            "input.guild.id",
            "format",
            "Permission guild ID must be a decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const rawRoleIds = value.roleIds
    if (!Array.isArray(rawRoleIds))
        return inputValidationFailure(
            "input.roleIds",
            "type",
            "Permission roleIds must be an array of decimal role IDs",
        )
    const roleIds: string[] = []
    const seenRoleIds = new Set<string>()
    for (const rawRoleId of rawRoleIds) {
        const roleId = inputId(rawRoleId)
        if (roleId === undefined || roleId === guildId || seenRoleIds.has(roleId))
            return inputValidationFailure(
                "input.roleIds[]",
                "format",
                "Permission roleIds must contain unique non-default decimal role IDs",
            )
        seenRoleIds.add(roleId)
        roleIds.push(roleId)
    }
    const roles = validatePermissionRolesList(value.roles, guildId, roleIds)
    if (!roles)
        return inputValidationFailure(
            "input.roles[]",
            "format",
            "Permission roles must be unique same-guild roles with unsigned 64-bit permissions and cover everyone and roleIds",
        )
    const channels = validatePermissionChannels(value.channel, value.parentChannel, guildId)
    if (channels instanceof InputValidationFailure) return channels
    return { guildId, roleIds, roles, ...channels }
}

/**
 * Calculate community or channel permission bits for a set of role IDs (always starting from the implicit everyone
 * role) without constructing a GuildMember snapshot.
 * Uses the same Fluxer permission engine, overwrite precedence, thread rule and channel-type applicability masks as
 * `client.permissions.calculate`, omitting member-specific overwrites and owner overrides.
 * Throws GuildOperationError permissions.calculateForRoles/input for malformed, duplicate, missing or cross-community
 * inputs
 *
 * @category Roles and permissions
 */
export function calculatePermissionsForRoles(input: RolePermissionInput): bigint {
    const validated = validateRolePermissionInput(input)
    if (validated instanceof InputValidationFailure)
        throw new GuildOperationError({
            operation: "permissions.calculateForRoles",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: validated.detail,
        })
    return computePermissionBits(validated)
}
