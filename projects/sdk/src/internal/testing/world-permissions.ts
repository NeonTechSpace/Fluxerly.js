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
import type {
    TestWorld,
    TestWorldCapabilitiesOptions,
    TestWorldCapabilityViolation,
    TestWorldChannelOverwrite,
} from "./types.js"

export const allPermissionBits = (1n << 64n) - 1n
/** Bits Fluxer stores. It silently drops any other bit a caller sends */
const knownPermissionBits = Object.values(Permissions).reduce((mask, bit) => mask | bit, 0n)
const decimalBitfieldPattern = /^(0|[1-9][0-9]{0,19})$/
const parsedPermissionBitsCache = new Map<string, bigint>()
const maxParsedPermissionBitsCache = 512
const cachedPermissionChannels = new WeakMap<
    WireChannel,
    {
        readonly overwritesRef: unknown
        readonly guildId: string | undefined
        readonly type: number
        readonly value: ValidatedPermissionChannel
    }
>()
const orderedPermissionEntries = Object.freeze(
    (Object.entries(Permissions) as [keyof typeof Permissions, bigint][]).map(([name, bit]) =>
        Object.freeze([name, bit] as const),
    ),
)

/** A refusal in Fluxer's error shape. A route throws it at the check that failed, and the world answers with it */
export class WorldRefusal extends Error {
    /** The capability violation behind a refused write, when a declaration was missing */
    violation: TestWorldCapabilityViolation | undefined
    /** The limit a refusal applied, under the name Fluxer gives it in the answer */
    limit: Readonly<Record<string, number>> | undefined

    constructor(
        readonly status: 400 | 403 | 404,
        readonly code: string,
        readonly errors?: readonly { readonly path: string; readonly code: string; readonly message: string }[],
    ) {
        super(code)
    }

    /** An invalid field of a request, which Fluxer reports as INVALID_FORM_BODY with the reason on the field */
    static field(path: string, code: string): WorldRefusal {
        return new WorldRefusal(400, "INVALID_FORM_BODY", [{ path, code, message: code }])
    }
}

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
    if (typeof value === "string") {
        const cached = parsedPermissionBitsCache.get(value)
        if (cached !== undefined) return cached
        const trimmed = value.trim()
        if (decimalBitfieldPattern.test(trimmed)) {
            const parsed = BigInt(trimmed)
            if (parsed <= allPermissionBits) {
                if (parsedPermissionBitsCache.size < maxParsedPermissionBitsCache)
                    parsedPermissionBitsCache.set(trimmed, parsed)
                return parsed
            }
        }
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

/** Read permission bits from a request body as Fluxer stores them */
export function requestedBits(value: unknown): bigint {
    const bits = typeof value === "string" || typeof value === "bigint" ? parseWorldPermissionBits(value, 0n) : 0n
    return bits & knownPermissionBits
}

/**
 * Read one overwrite of a channel request. The community ID always names its everyone role, and an entry whose kind
 * does not match its target is refused unless the channel already holds it
 */
export function readRequestedOverwrite(
    input: { readonly id: string; readonly type: unknown; readonly allow: unknown; readonly deny: unknown },
    target: {
        readonly guildId: string
        readonly roles: ReadonlyMap<string, WireRole>
        readonly path: string
        /** The entry stored for this target. Leave it out when creating a channel, where only a member entry is checked */
        readonly existing?: WirePermissionOverwrite | undefined
        readonly creating?: boolean
    },
): WirePermissionOverwrite {
    const { guildId, roles, path, existing, creating = false } = target
    const type: 0 | 1 = input.id === guildId || input.type !== 1 ? 0 : 1
    const allowed = existing?.type === type || (creating && type === 0)
    if (!allowed && !overwriteApplies({ id: input.id, type }, roles)) throw WorldRefusal.field(path, "INVALID_ROLE_ID")
    return Object.freeze({
        id: input.id,
        type,
        allow: requestedBits(input.allow).toString(),
        deny: requestedBits(input.deny).toString(),
    })
}

/** Whether a role entry names a current role, or a member entry names something else */
function overwriteApplies(entry: Pick<WirePermissionOverwrite, "id" | "type">, roles: ReadonlyMap<string, WireRole>) {
    return (entry.type === 0) === roles.has(entry.id)
}

/**
 * Permission bits a change of overwrites newly gives someone: Bits it starts to allow and bits it stops denying.
 * Fluxer refuses the change when the actor lacks any of them in the channel, whichever route makes it
 */
export function overwriteGrants(
    before: readonly WirePermissionOverwrite[],
    after: readonly WirePermissionOverwrite[],
    roles: ReadonlyMap<string, WireRole>,
): bigint {
    let granted = 0n
    for (const id of new Set([...before, ...after].map((entry) => entry.id))) {
        const old = before.find((entry) => entry.id === id)
        const next = after.find((entry) => entry.id === id)
        const [oldAllow, oldDeny] = [requestedBits(old?.allow), requestedBits(old?.deny)]
        const [allow, deny] = [requestedBits(next?.allow), requestedBits(next?.deny)]
        granted |=
            old && next && old.type !== next.type
                ? allow | (overwriteApplies(old, roles) ? oldDeny : 0n)
                : (allow & ~oldAllow) | (oldDeny & ~deny)
    }
    return granted
}

export function sameOverwrites(
    left: readonly WirePermissionOverwrite[],
    right: readonly WirePermissionOverwrite[],
): boolean {
    return (
        left.length === right.length &&
        left.every((entry) =>
            right.some(
                (other) =>
                    other.id === entry.id &&
                    other.type === entry.type &&
                    other.allow === entry.allow &&
                    other.deny === entry.deny,
            ),
        )
    )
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
        managed: role.managed,
        ...(role.tags === undefined ? {} : { tags: role.tags.bot_id ? { botId: role.tags.bot_id } : {} }),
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

function toPermissionChannel(channel: WireChannel): ValidatedPermissionChannel {
    const raw = channel.permission_overwrites
    const canCache = raw === undefined || Object.isFrozen(raw)
    if (canCache) {
        const cached = cachedPermissionChannels.get(channel)
        if (
            cached !== undefined &&
            cached.overwritesRef === raw &&
            cached.guildId === channel.guild_id &&
            cached.type === channel.type
        ) {
            return cached.value
        }
    }
    const overwrites: PermissionOverwrite[] =
        raw === undefined || (Array.isArray(raw) && raw.length === 0)
            ? []
            : readWireOverwrites(channel).map((entry) => ({
                  id: entry.id,
                  type: entry.type === 0 ? "role" : "member",
                  allow: parseWorldPermissionBits(entry.allow, 0n),
                  deny: parseWorldPermissionBits(entry.deny, 0n),
              }))
    const value: ValidatedPermissionChannel = {
        id: channel.id,
        guildId: channel.guild_id,
        type: channel.type,
        permissionOverwrites: overwrites,
    }
    // Fixture authors can freeze the list while keeping individual rules editable
    if (canCache && (raw === undefined || (Array.isArray(raw) && raw.every(Object.isFrozen)))) {
        cachedPermissionChannels.set(channel, {
            overwritesRef: raw,
            guildId: channel.guild_id,
            type: channel.type,
            value,
        })
    }
    return value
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
    if (member.user.id === guild.owner_id) return allPermissionBits

    const guildId = guild.id
    const permRoles = new Map<string, ValidatedPermissionRole>()
    const everyone = roles.get(guildId)
    permRoles.set(guildId, {
        id: guildId,
        guildId,
        permissions: everyone === undefined ? 0n : parseWorldPermissionBits(everyone.permissions, 0n),
    })
    const roleIds: string[] = []
    for (const roleId of member.roles) {
        if (roleId === guildId) continue
        const role = roles.get(roleId)
        if (role === undefined) continue
        roleIds.push(roleId)
        if (!permRoles.has(roleId)) {
            permRoles.set(roleId, {
                id: roleId,
                guildId,
                permissions: parseWorldPermissionBits(role.permissions, 0n),
            })
        }
    }
    const targetChannel = thread !== undefined ? parentChannel : channel
    return computePermissionBits({
        guildId,
        isOwner: false,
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

/** Timeouts block chat in the persona's community separately from permission bits and end at the exact expiry */
export function isWorldPersonaTimedOut(world: TestWorld, persona: string, nowMs: number): boolean {
    const actor = Object.hasOwn(world.personas, persona) ? world.personas[persona] : undefined
    if (!actor?.guildId) return false
    const until = world.getGuild(actor.guildId)?.members.get(actor.user.id)?.communication_disabled_until
    return until != null && Date.parse(until) > nowMs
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
