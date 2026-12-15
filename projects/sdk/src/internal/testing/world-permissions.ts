/**
 * Permission, role-hierarchy and capability evaluation helpers for TestWorld, powered directly by Fluxerly's real
 * permission calculation and role-hierarchy engines.
 * Invariant: Zero Node.js, Effect or Buffer imports so TestWorld stays browser-safe and shares the exact same rules
 * across Node tests, the CLI simulator and the browser playground.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { PermissionOverwrite } from "../../channels.js"
import { Permissions, type Guild, type GuildMember, type GuildRole } from "../../guilds.js"
import {
    computePermissionBits,
    type ValidatedPermissionChannel,
    type ValidatedPermissionRole,
} from "../../permissions.js"
import { evaluateMemberHierarchy, evaluateRoleManagement } from "../role-hierarchy.js"
import type { WireChannel, WireGuild, WireMember, WirePermissionOverwrite, WireRole, WireThread } from "./fixtures.js"
import type { TestWorldCapabilitiesOptions, TestWorldCapabilityViolation, TestWorldChannelOverwrite } from "./types.js"

const allPermissionBits = (1n << 64n) - 1n
const decimalBitfieldPattern = /^(0|[1-9][0-9]{0,19})$/
const orderedPermissionEntries = Object.freeze(
    (Object.entries(Permissions) as [keyof typeof Permissions, bigint][]).map(([name, bit]) =>
        Object.freeze([name, bit] as const),
    ),
)

/** Convert a permission bitfield to sorted known Fluxer permission names */
function permissionNamesForBits(bits: bigint): readonly string[] {
    const names: string[] = []
    for (const [name, bit] of orderedPermissionEntries) if ((bits & bit) === bit) names.push(name)
    return Object.freeze(names)
}

/** Parse a bigint or decimal string permission bitfield into a valid unsigned 64-bit bigint */
export function parseWorldPermissionBits(value: bigint | string | undefined, fallback: bigint): bigint {
    if (value === undefined) return fallback
    if (typeof value === "bigint") {
        if (value < 0n || value > allPermissionBits)
            throw new TypeError("Permission bitfield must be between 0n and 2^64 - 1")
        return value
    }
    if (typeof value === "string" && decimalBitfieldPattern.test(value.trim())) {
        const parsed = BigInt(value.trim())
        if (parsed <= allPermissionBits) return parsed
    }
    throw new TypeError("Permission bitfield must be a bigint or unsigned 64-bit decimal string")
}

/** Normalize a declarative or wire channel overwrite into a frozen WirePermissionOverwrite */
export function normalizeChannelOverwrite(
    input: WirePermissionOverwrite | TestWorldChannelOverwrite,
    guildId: string,
): WirePermissionOverwrite {
    if (typeof input !== "object" || input === null || Array.isArray(input))
        throw new TypeError("Channel permission overwrite must be an object")
    const rawId = input.id
    if (typeof rawId !== "string" || rawId.length === 0)
        throw new TypeError("Channel permission overwrite id must be a nonempty string")
    const id = rawId === "@everyone" ? guildId : rawId
    const rawType = input.type
    let type: 0 | 1
    if (rawType === 0 || rawType === "role") type = 0
    else if (rawType === 1 || rawType === "member") type = 1
    else throw new TypeError('Channel permission overwrite type must be 0, 1, "role" or "member"')
    const allow = parseWorldPermissionBits(input.allow, 0n).toString()
    const deny = parseWorldPermissionBits(input.deny, 0n).toString()
    return Object.freeze({ id, type, allow, deny })
}

/** Extract valid wire permission overwrites from a WireChannel */
export function readWireOverwrites(channel: WireChannel): readonly WirePermissionOverwrite[] {
    const raw = channel.permission_overwrites
    if (!Array.isArray(raw)) return []
    const result: WirePermissionOverwrite[] = []
    for (const entry of raw) {
        if (typeof entry !== "object" || entry === null) continue
        const item = entry as Partial<WirePermissionOverwrite>
        if (
            typeof item.id === "string" &&
            (item.type === 0 || item.type === 1) &&
            typeof item.allow === "string" &&
            typeof item.deny === "string"
        ) {
            result.push({ id: item.id, type: item.type, allow: item.allow, deny: item.deny })
        }
    }
    return result
}

function toDecodedGuild(guild: WireGuild): Guild {
    return {
        id: guild.id,
        name: guild.name,
        ownerId: guild.owner_id,
        features: guild.features,
        maxStageVideoChannelUsers: guild.max_stage_video_channel_users,
    }
}

function toDecodedRole(role: WireRole, guildId: string): GuildRole {
    return {
        guildId,
        id: role.id,
        name: role.name,
        color: role.color,
        position: role.position,
        hoistPosition: role.hoist_position,
        permissions: parseWorldPermissionBits(role.permissions, 0n),
        hoist: role.hoist,
        mentionable: role.mentionable,
    }
}

function toDecodedMember(member: WireMember, guildId: string): GuildMember {
    return {
        guildId,
        userId: member.user.id,
        username: member.user.username,
        isBot: member.user.bot === true,
        roleIds: member.roles.filter((roleId) => roleId !== guildId),
        joinedAt: member.joined_at,
    }
}

function toPermissionRolesMap(
    roles: ReadonlyMap<string, WireRole>,
    guildId: string,
): ReadonlyMap<string, ValidatedPermissionRole> {
    const map = new Map<string, ValidatedPermissionRole>()
    for (const role of roles.values()) {
        map.set(role.id, {
            id: role.id,
            guildId,
            permissions: parseWorldPermissionBits(role.permissions, 0n),
        })
    }
    if (!map.has(guildId)) map.set(guildId, { id: guildId, guildId, permissions: 0n })
    return map
}

function toPermissionChannel(channel: WireChannel): ValidatedPermissionChannel {
    const overwrites: PermissionOverwrite[] = readWireOverwrites(channel).map((entry) => ({
        id: entry.id,
        type: entry.type === 0 ? "role" : "member",
        allow: parseWorldPermissionBits(entry.allow, 0n),
        deny: parseWorldPermissionBits(entry.deny, 0n),
    }))
    return {
        id: channel.id,
        guildId: channel.guild_id,
        type: channel.type,
        permissionOverwrites: overwrites,
    }
}

/** Compute effective guild, channel or thread permissions for a member using Fluxerly's real permission engine */
export function computeWorldMemberPermissions(input: {
    readonly guild: WireGuild
    readonly member: WireMember
    readonly roles: ReadonlyMap<string, WireRole>
    readonly channel?: WireChannel | undefined
    readonly thread?: WireThread | undefined
    readonly parentChannel?: WireChannel | undefined
}): bigint {
    const { guild, member, roles, channel, thread, parentChannel } = input
    const permRoles = toPermissionRolesMap(roles, guild.id)
    const roleIds = member.roles.filter((roleId) => roleId !== guild.id && permRoles.has(roleId))
    const targetChannel = thread !== undefined ? parentChannel : channel
    return computePermissionBits({
        guildId: guild.id,
        isOwner: member.user.id === guild.owner_id,
        memberUserId: member.user.id,
        roleIds,
        roles: permRoles,
        channel: targetChannel === undefined ? undefined : toPermissionChannel(targetChannel),
        inThread: thread !== undefined,
    })
}

/** Whether actor has all required permission bits (Administrator and owner have every bit) */
export function hasAllPermissions(effective: bigint, required: bigint): boolean {
    return (effective & Permissions.Administrator) === Permissions.Administrator || (effective & required) === required
}

/** Check Fluxer member moderation hierarchy (owner, self, highest explicit role) using Fluxerly's real hierarchy rules */
export function canModerateWorldMember(input: {
    readonly guild: WireGuild
    readonly actor: WireMember
    readonly target: WireMember
    readonly roles: ReadonlyMap<string, WireRole>
    readonly allowSelf?: boolean
}): boolean {
    const { guild, actor, target, roles, allowSelf = false } = input
    if (actor.user.id === target.user.id) return allowSelf
    if (target.user.id === guild.owner_id) return false
    if (actor.user.id === guild.owner_id) return true
    const decodedRoles = [...roles.values()].map((role) => toDecodedRole(role, guild.id))
    const decodedActor = toDecodedMember(actor, guild.id)
    const decodedTarget = toDecodedMember(target, guild.id)
    // Filter member roleIds to roles currently present in the guild so deleted stale roles do not yield undefined
    const knownRoleIds = new Set(roles.keys())
    const cleanActor: GuildMember = {
        ...decodedActor,
        roleIds: decodedActor.roleIds.filter((id) => knownRoleIds.has(id)),
    }
    const cleanTarget: GuildMember = {
        ...decodedTarget,
        roleIds: decodedTarget.roleIds.filter((id) => knownRoleIds.has(id)),
    }
    return (
        evaluateMemberHierarchy({
            guild: toDecodedGuild(guild),
            actor: cleanActor,
            target: cleanTarget,
            roles: decodedRoles,
        }) === true
    )
}

/** Check Fluxer role-management hierarchy using Fluxerly's real role-hierarchy rules */
export function canManageWorldRole(input: {
    readonly guild: WireGuild
    readonly actor: WireMember
    readonly role: WireRole
    readonly roles: ReadonlyMap<string, WireRole>
}): boolean {
    const { guild, actor, role, roles } = input
    if (actor.user.id === guild.owner_id) return true
    const decodedRoles = [...roles.values()].map((entry) => toDecodedRole(entry, guild.id))
    const decodedActor = toDecodedMember(actor, guild.id)
    const knownRoleIds = new Set(roles.keys())
    const cleanActor: GuildMember = {
        ...decodedActor,
        roleIds: decodedActor.roleIds.filter((id) => knownRoleIds.has(id)),
    }
    return (
        evaluateRoleManagement({
            guild: toDecodedGuild(guild),
            actor: cleanActor,
            role: toDecodedRole(role, guild.id),
            roles: decodedRoles,
        }) === true
    )
}

/** Check whether a REST write's required permission bits are declared in enforceCapabilities */
export function checkCapabilityDeclaration(input: {
    readonly capabilities: TestWorldCapabilitiesOptions | undefined
    readonly method: string
    readonly path: string
    readonly requiredBits: bigint
}): TestWorldCapabilityViolation | undefined {
    const { capabilities, method, path, requiredBits } = input
    if (capabilities === undefined || requiredBits === 0n) return undefined
    const declaredBits = capabilities.permissions
    if (hasAllPermissions(declaredBits, requiredBits)) return undefined
    const missingBits = requiredBits & ~declaredBits
    return Object.freeze({
        method,
        path,
        requiredPermissions: permissionNamesForBits(requiredBits),
        missingPermissions: permissionNamesForBits(missingBits),
        requiredBits,
        declaredBits,
    })
}
