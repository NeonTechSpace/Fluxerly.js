/**
 * Declarative bot capability manifests, least-privilege invite URLs, synchronous permission preflight evaluation,
 * live guild preflight fetching and deterministic fix formatting.
 * Import from `@neontechspace/fluxerly/preflight` to audit bot permissions before running commands or moderation actions
 *
 * @packageDocumentation
 */
// Invariant: Pure evaluation and invite calculation perform no network I/O and return frozen JSON-serializable reports.
// Implements [SDK contracts: Roles and permissions](/docs/SDK-CONTRACTS.md)
import * as Effect from "effect/Effect"
import { err, errAsync, ok, ResultAsync, type Result } from "neverthrow"
import { isThreadChannel, type GuildChannel, type PermissionOverwrite } from "#sdk/channels"
import type { OperationSignal, RequestOptions } from "#sdk/client"
import { errors } from "#sdk/error-tools"
import { CancelledError, ConfigurationError } from "#sdk/errors"
import type { Guild, GuildMember, GuildRole, MemberReference } from "#sdk/guilds"
import { createInstanceLinks, links, permissionBits, type PermissionName } from "#sdk/helpers"
import { inputId, record } from "#sdk/internal/decode/primitives"
import { channelScreenLabel, permissionLabel } from "#sdk/internal/permission-labels"
import { resolveOutcome } from "#sdk/internal/resolve-outcome"
import {
    computePermissionBits,
    validatePermissionChannels,
    validatePermissionRolesList,
    type ValidatedPermissionChannel,
    type ValidatedPermissionRole,
} from "#sdk/permissions"
import { hierarchy } from "#sdk/role-hierarchy"

const defaultLockGuardPermissions: readonly PermissionName[] = Object.freeze([
    "ViewChannel",
    "SendMessages",
    "ManageRoles",
])

/**
 * Declarative permission, role and channel requirements for one bot feature inside a {@link CapabilityManifest}
 *
 * @category Roles and permissions
 */
export interface FeatureCapability {
    /** Optional short description of what this feature does */
    readonly description?: string
    /** Community-wide permissions required whenever this feature is active */
    readonly permissions: readonly PermissionName[]
    /** Channel-scoped permissions required in each channel targeted by this feature.
     * A feature that targets no channels is checked against every channel of the snapshot in `evaluatePreflight`, and in
     * `preflightGuild` and `preflightGuildEffect` only with `fetchAllChannels: true`
     */
    readonly channelPermissions?: readonly PermissionName[]
    /** Optional decimal role IDs this feature manages, requiring ManageRoles and hierarchy rank above each role */
    readonly managedRoleIds?: readonly string[]
    /** Optional decimal channel IDs statically targeted by this feature */
    readonly channelIds?: readonly string[]
    /**
     * Whether this feature denies `@everyone` permissions in channels, triggering Fluxer's non-Administrator
     * self-lockout risk check
     */
    readonly locksChannels?: boolean
    /**
     * Optional permissions denied on `@everyone` when locking channels.
     * Defaults to ViewChannel, SendMessages and ManageRoles when `locksChannels` is true
     */
    readonly lockPermissions?: readonly PermissionName[]
}

/**
 * Unfrozen input accepted by {@link defineCapabilities} to declare a bot's least-privilege permissions and features
 *
 * @category Roles and permissions
 */
export interface CapabilityManifestInput<
    F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
> {
    /** Baseline community-wide permissions required regardless of active features */
    readonly basePermissions?: readonly PermissionName[]
    /** Named bot features with their own permission, channel and managed-role requirements */
    readonly features?: F
}

/**
 * Validated, deeply frozen capability manifest returned by {@link defineCapabilities}
 *
 * @category Roles and permissions
 */
export interface CapabilityManifest<
    F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
> {
    /** Frozen deduplicated baseline community-wide permissions */
    readonly basePermissions: readonly PermissionName[]
    /** Frozen map of validated feature capability declarations */
    readonly features: Readonly<F>
}

/**
 * Options for {@link capabilitiesPermissions} and {@link capabilitiesInviteUrl}
 *
 * @category Options
 */
export interface CapabilitiesInviteUrlOptions<
    F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
> {
    /** Feature names from the manifest to include in the permission union. Defaults to all declared features */
    readonly features?: readonly (keyof F & string)[]
    /**
     * Include each selected feature's `channelPermissions` in the requested guild permission bitfield.
     * Defaults to true
     */
    readonly includeChannelPermissions?: boolean
    /** Optional validated self-hosted Fluxer web-app origin such as `https://fluxer.example` */
    readonly webapp?: string
}

/**
 * Frozen guild, member, role and optional channel snapshots passed to {@link evaluatePreflight}
 *
 * @category Roles and permissions
 */
export interface PreflightSnapshot {
    /** Community snapshot being audited */
    readonly guild: Guild
    /** Bot account's membership snapshot inside the community */
    readonly botMember: GuildMember
    /** Complete community role list including the implicit `@everyone` role whose ID equals `guild.id` */
    readonly roles: readonly GuildRole[]
    /** Optional channel snapshots covering targeted channels and parent channels of targeted threads */
    readonly channels?: readonly GuildChannel[]
    /** Feature names active in this community. Omit to evaluate every feature declared in the manifest */
    readonly activeFeatures?: readonly string[]
    /** Additional dynamic decimal role IDs that must be manageable by the bot */
    readonly managedRoleIds?: readonly string[]
    /** Additional dynamic decimal channel IDs per feature name */
    readonly channelTargets?: Readonly<Record<string, readonly string[]>>
}

/**
 * Optional overrides passed to {@link evaluatePreflight} alongside a snapshot
 *
 * @category Options
 */
export interface EvaluatePreflightOptions {
    /** Feature names active in this community, overriding `snapshot.activeFeatures` when supplied */
    readonly activeFeatures?: readonly string[]
    /** Additional decimal role IDs to verify alongside manifest and snapshot `managedRoleIds` */
    readonly managedRoleIds?: readonly string[]
    /** Additional decimal channel IDs per feature name, merged with manifest and snapshot `channelTargets` */
    readonly channelTargets?: Readonly<Record<string, readonly string[]>>
}

/**
 * Preflight problem indicating missing community-wide permissions for the base manifest or one feature
 *
 * @category Roles and permissions
 */
export interface MissingGuildPermissionsProblem {
    /** Problem discriminator */
    readonly kind: "missingGuildPermissions"
    /** Feature name that needs these permissions, or null for `basePermissions` */
    readonly feature: string | null
    /** Missing permissions in manifest declaration order */
    readonly missingPermissions: readonly PermissionName[]
}

/**
 * Preflight problem indicating missing effective permissions in one channel or thread
 *
 * @category Roles and permissions
 */
export interface MissingChannelPermissionsProblem {
    /** Problem discriminator */
    readonly kind: "missingChannelPermissions"
    /** Feature name that targets the channel */
    readonly feature: string
    /** Decimal channel or thread ID */
    readonly channelId: string
    /** Decimal parent channel ID when `channelId` is a thread */
    readonly parentChannelId?: string
    /** Missing channel permissions in manifest declaration order */
    readonly missingPermissions: readonly PermissionName[]
}

/**
 * Preflight problem indicating a target role the bot cannot manage due to role hierarchy or missing ManageRoles
 *
 * @category Roles and permissions
 */
export interface UnmanageableRoleProblem {
    /** Problem discriminator */
    readonly kind: "unmanageableRole"
    /** Feature name that declared the role, or null when supplied via top-level `managedRoleIds` */
    readonly feature: string | null
    /** Decimal ID of the unmanageable role */
    readonly roleId: string
    /** Display name of the role when known from the role list */
    readonly roleName?: string
    /** Whether the bot's highest role is not strictly above this role in hierarchy rank */
    readonly hierarchyBlocked: boolean
    /** Whether the bot also lacks the community-wide ManageRoles permission */
    readonly missingManageRoles: boolean
}

/**
 * Preflight problem indicating a configured managed role ID was not found in the community role list
 *
 * @category Roles and permissions
 */
export interface MissingRoleProblem {
    /** Problem discriminator */
    readonly kind: "missingRole"
    /** Feature name that declared the role, or null when supplied via top-level `managedRoleIds` */
    readonly feature: string | null
    /** Decimal ID of the missing role */
    readonly roleId: string
}

/**
 * Preflight problem indicating a targeted channel or thread parent channel was absent from the evaluated channels
 *
 * @category Roles and permissions
 */
export interface MissingChannelProblem {
    /** Problem discriminator */
    readonly kind: "missingChannel"
    /** Feature name that targeted the channel */
    readonly feature: string
    /** Decimal ID of the missing channel or missing thread parent */
    readonly channelId: string
    /** Decimal thread ID when `channelId` is the missing parent of a thread */
    readonly parentOfThreadId?: string
}

/**
 * Preflight problem warning about Fluxer's `@everyone`-deny self-lockout trap when locking channels without
 * Administrator
 *
 * @category Roles and permissions
 */
export interface SelfLockoutRiskProblem {
    /** Problem discriminator */
    readonly kind: "selfLockoutRisk"
    /** Feature name that locks channels */
    readonly feature: string
    /** Decimal channel ID when evaluated against a specific channel, or absent for a community-wide warning */
    readonly channelId?: string
    /** Permissions that denying `@everyone` without a prior bot allow overwrite would strip from the bot */
    readonly atRiskPermissions: readonly PermissionName[]
}

/**
 * One actionable configuration or permission defect discovered during preflight evaluation
 *
 * @category Roles and permissions
 */
export type PreflightProblem =
    | MissingGuildPermissionsProblem
    | MissingChannelPermissionsProblem
    | UnmanageableRoleProblem
    | MissingRoleProblem
    | MissingChannelProblem
    | SelfLockoutRiskProblem

/**
 * Frozen, JSON-serializable report returned by {@link evaluatePreflight} and {@link preflightGuild}
 *
 * @category Roles and permissions
 */
export interface PreflightReport {
    /** True when zero problems were found */
    readonly ok: boolean
    /** Decimal community ID that was audited */
    readonly guildId: string
    /** Every detected permission, hierarchy, missing-resource or self-lockout problem in deterministic order */
    readonly problems: readonly PreflightProblem[]
    /** Deduplicated union of every missing permission name across community and channel checks */
    readonly missingPermissions: readonly PermissionName[]
    /** Deduplicated decimal IDs of every role the bot cannot manage */
    readonly unmanageableRoleIds: readonly string[]
}

/**
 * Formatting options for {@link formatPreflightFix}
 *
 * @category Options
 */
export interface FormatPreflightFixOptions {
    /**
     * Use Fluxer mention syntax such as `<@&123>` and `<#456>` for roles and channels.
     * Set to false for plain-text logs or CLI output. Defaults to true
     */
    readonly useMentions?: boolean
}

/**
 * Async call return accepted from a Fluxerly default client or a plain structural adapter.
 * A client call rejected with `SdkDefect` rejects the preflight check with the same defect
 *
 * @category Roles and permissions
 */
export type PreflightAsyncOutcome<T, E = unknown> =
    ResultAsync<T, E> | PromiseLike<Result<T, E>> | Result<T, E> | PromiseLike<T> | T

/**
 * Minimal structural client interface accepted by {@link preflightGuild}, satisfied by Fluxerly's default Client and
 * lightweight test or custom adapters
 *
 * @category Roles and permissions
 */
export interface PreflightClient<EGuild = unknown, EChannel = EGuild> {
    /** Community reader */
    readonly guilds: {
        /** Fetch the target community snapshot */
        fetch(
            guildId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PreflightAsyncOutcome<Guild, EGuild>
    }
    /** Role reader */
    readonly roles: {
        /** Fetch the complete role list for the community */
        fetchAll(
            guildId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PreflightAsyncOutcome<readonly GuildRole[], EGuild>
    }
    /** Member reader */
    readonly members: {
        /** Fetch the bot's own membership in the community */
        fetchSelf(
            guildId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PreflightAsyncOutcome<GuildMember, EGuild>
        /** Optional per-user member reader used when `botUserId` is explicitly provided */
        fetch?(
            member: MemberReference,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PreflightAsyncOutcome<GuildMember, EGuild>
    }
    /** Optional channel reader used when features declare channel targets or channel permissions */
    readonly channels?: {
        /** Fetch one channel or thread by decimal ID */
        fetch(
            channelId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PreflightAsyncOutcome<GuildChannel, EChannel>
        /** Optional bulk community channel reader */
        fetchAll?(
            guildId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PreflightAsyncOutcome<readonly GuildChannel[], EChannel>
    }
}

/**
 * Minimal structural Effect client interface accepted by {@link preflightGuildEffect}, satisfied by Fluxerly's Effect
 * Client
 *
 * @category Roles and permissions
 */
export interface PreflightEffectClient<EGuild = unknown, EChannel = EGuild> {
    /** Community reader */
    readonly guilds: {
        /** Fetch the target community snapshot */
        fetch(guildId: string, options?: RequestOptions): Effect.Effect<Guild, EGuild>
    }
    /** Role reader */
    readonly roles: {
        /** Fetch the complete role list for the community */
        fetchAll(guildId: string, options?: RequestOptions): Effect.Effect<readonly GuildRole[], EGuild>
    }
    /** Member reader */
    readonly members: {
        /** Fetch the bot's own membership in the community */
        fetchSelf(guildId: string, options?: RequestOptions): Effect.Effect<GuildMember, EGuild>
        /** Optional per-user member reader used when `botUserId` is explicitly provided */
        fetch?(member: MemberReference, options?: RequestOptions): Effect.Effect<GuildMember, EGuild>
    }
    /** Optional channel reader used when features declare channel targets or channel permissions */
    readonly channels?: {
        /** Fetch one channel or thread by decimal ID */
        fetch(channelId: string, options?: RequestOptions): Effect.Effect<GuildChannel, EChannel>
        /** Optional bulk community channel reader */
        fetchAll?(guildId: string, options?: RequestOptions): Effect.Effect<readonly GuildChannel[], EChannel>
    }
}

/**
 * Options for {@link preflightGuild} and {@link preflightGuildEffect}
 *
 * @category Options
 */
export interface PreflightGuildOptions extends EvaluatePreflightOptions, RequestOptions {
    /** Optional explicit bot user ID to fetch via `members.fetch` instead of `members.fetchSelf` */
    readonly botUserId?: string
    /**
     * Fetch all visible guild channels via `channels.fetchAll`, and check features that require channel permissions
     * without targeting any channel in each of them. Defaults to false, which leaves the channel permissions of such a
     * feature unchecked, whatever channels other features target
     */
    readonly fetchAllChannels?: boolean
    /** Optional cancellation signal for default-API fetches */
    readonly signal?: OperationSignal
}

const featureCapabilityKeys = new Set([
    "description",
    "permissions",
    "channelPermissions",
    "managedRoleIds",
    "channelIds",
    "locksChannels",
    "lockPermissions",
])
const forbiddenFeatureNames = new Set(["__proto__", "constructor", "prototype"])

function validatePermissionList(value: unknown, fieldLabel: string): readonly PermissionName[] {
    if (!Array.isArray(value))
        throw new ConfigurationError("configuration", `${fieldLabel} must be an array of Permissions names`)
    const result: PermissionName[] = []
    const seen = new Set<PermissionName>()
    for (const entry of value) {
        if (!permissionBits.isName(entry))
            throw new ConfigurationError("configuration", `${fieldLabel} must contain only valid Permissions names`)
        if (!seen.has(entry)) {
            seen.add(entry)
            result.push(entry)
        }
    }
    return Object.freeze(result)
}

function validateIdList(value: unknown, field: "configuration" | "channelId", fieldLabel: string): readonly string[] {
    if (!Array.isArray(value)) throw new ConfigurationError(field, `${fieldLabel} must be an array of decimal IDs`)
    const result: string[] = []
    const seen = new Set<string>()
    for (const entry of value) {
        const id = inputId(entry)
        if (id === undefined) throw new ConfigurationError(field, `${fieldLabel} must contain valid decimal IDs`)
        if (!seen.has(id)) {
            seen.add(id)
            result.push(id)
        }
    }
    return Object.freeze(result)
}

function validateFeatureCapability(name: string, value: unknown): FeatureCapability {
    if (name.trim().length === 0)
        throw new ConfigurationError("configuration", "Feature capability names must be non-empty strings")
    if (forbiddenFeatureNames.has(name))
        throw new ConfigurationError("configuration", `Feature capability name "${name}" is reserved`)
    if (!record(value)) throw new ConfigurationError("configuration", `Feature capability "${name}" must be an object`)
    for (const key of Object.keys(value)) {
        if (!featureCapabilityKeys.has(key))
            throw new ConfigurationError(
                "configuration",
                `Unsupported property "${key}" on feature capability "${name}"`,
            )
    }
    const permissions = validatePermissionList(value.permissions, `Feature "${name}" permissions`)
    if (value.description !== undefined && typeof value.description !== "string")
        throw new ConfigurationError("configuration", `Feature "${name}" description must be a string`)
    if (value.locksChannels !== undefined && typeof value.locksChannels !== "boolean")
        throw new ConfigurationError("configuration", `Feature "${name}" locksChannels must be a boolean`)
    const channelPermissions =
        value.channelPermissions === undefined
            ? undefined
            : validatePermissionList(value.channelPermissions, `Feature "${name}" channelPermissions`)
    const managedRoleIds =
        value.managedRoleIds === undefined
            ? undefined
            : validateIdList(value.managedRoleIds, "configuration", `Feature "${name}" managedRoleIds`)
    const channelIds =
        value.channelIds === undefined
            ? undefined
            : validateIdList(value.channelIds, "channelId", `Feature "${name}" channelIds`)
    const lockPermissions =
        value.lockPermissions === undefined
            ? undefined
            : validatePermissionList(value.lockPermissions, `Feature "${name}" lockPermissions`)
    return Object.freeze({
        permissions,
        ...(value.description === undefined ? {} : { description: value.description }),
        ...(channelPermissions === undefined ? {} : { channelPermissions }),
        ...(managedRoleIds === undefined ? {} : { managedRoleIds }),
        ...(channelIds === undefined ? {} : { channelIds }),
        ...(value.locksChannels === undefined ? {} : { locksChannels: value.locksChannels }),
        ...(lockPermissions === undefined ? {} : { lockPermissions }),
    })
}

/**
 * Validate and deeply freeze a declarative bot capability manifest.
 * Throws ConfigurationError for unknown permission names, malformed IDs or unsupported properties
 *
 * @category Roles and permissions
 */
export function defineCapabilities<
    const F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
>(manifest: CapabilityManifestInput<F>): CapabilityManifest<F> {
    if (!record(manifest)) throw new ConfigurationError("configuration", "Capability manifest must be an object")
    for (const key of Object.keys(manifest)) {
        if (key !== "basePermissions" && key !== "features")
            throw new ConfigurationError("configuration", `Unsupported capability manifest property "${key}"`)
    }
    const basePermissions =
        manifest.basePermissions === undefined
            ? Object.freeze([])
            : validatePermissionList(manifest.basePermissions, "Capability manifest basePermissions")
    const featuresRecord: Record<string, FeatureCapability> = {}
    if (manifest.features !== undefined) {
        if (!record(manifest.features))
            throw new ConfigurationError("configuration", "Capability manifest features must be an object")
        for (const [name, feature] of Object.entries(manifest.features)) {
            Object.defineProperty(featuresRecord, name, {
                value: validateFeatureCapability(name, feature),
                enumerable: true,
                configurable: true,
                writable: false,
            })
        }
    }
    return Object.freeze({
        basePermissions,
        features: Object.freeze(featuresRecord) as Readonly<F>,
    })
}

function resolveSelectedFeatureNames<F extends Readonly<Record<string, FeatureCapability>>>(
    manifest: CapabilityManifest<F>,
    requested: readonly string[] | undefined,
): readonly string[] {
    const allNames = Object.keys(manifest.features)
    if (requested === undefined) return allNames
    if (!Array.isArray(requested))
        throw new ConfigurationError("configuration", "Selected feature names must be an array of strings")
    const selected: string[] = []
    const seen = new Set<string>()
    for (const name of requested) {
        if (typeof name !== "string")
            throw new ConfigurationError("configuration", "Selected feature names must be strings")
        if (!Object.hasOwn(manifest.features, name))
            throw new ConfigurationError("configuration", `Unknown capability feature "${name}"`)
        if (!seen.has(name)) {
            seen.add(name)
            selected.push(name)
        }
    }
    return selected
}

/**
 * Compute the exact least-privilege permission bitfield required by a manifest's baseline permissions and selected
 * features
 *
 * @category Roles and permissions
 */
export function capabilitiesPermissions<
    F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
>(manifest: CapabilityManifest<F>, options?: CapabilitiesInviteUrlOptions<F>): bigint {
    const normalized = defineCapabilities(manifest)
    const featureNames = resolveSelectedFeatureNames(normalized, options?.features)
    const includeChannel = options?.includeChannelPermissions !== false
    const names: PermissionName[] = [...normalized.basePermissions]
    for (const featureName of featureNames) {
        const feature = normalized.features[featureName]
        if (!feature) continue
        names.push(...feature.permissions)
        if (includeChannel && feature.channelPermissions !== undefined) names.push(...feature.channelPermissions)
        if (feature.managedRoleIds !== undefined && feature.managedRoleIds.length > 0) names.push("ManageRoles")
    }
    return permissionBits.from(names)
}

function parseWebappOrigin(raw: unknown): string {
    const message = "The webapp option must be a valid https: origin without credentials, path, query or fragment"
    if (typeof raw !== "string" || raw.includes("?") || raw.includes("#"))
        throw new ConfigurationError("configuration", message)
    let parsed: URL
    try {
        parsed = new URL(raw)
    } catch {
        // allow-silent: Malformed webapp URL is rejected locally as ConfigurationError
        throw new ConfigurationError("configuration", message)
    }
    if (
        parsed.protocol !== "https:" ||
        parsed.origin === "null" ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.search !== "" ||
        parsed.hash !== "" ||
        parsed.pathname !== "/"
    )
        throw new ConfigurationError("configuration", message)
    return parsed.origin
}

/**
 * Build a least-privilege Fluxer bot installation URL from an application ID and declarative capability manifest
 *
 * @category Roles and permissions
 */
export function capabilitiesInviteUrl<
    F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
>(applicationId: string, manifest: CapabilityManifest<F>, options?: CapabilitiesInviteUrlOptions<F>): string {
    const permissions = capabilitiesPermissions(manifest, options)
    if (options?.webapp !== undefined) {
        return createInstanceLinks(parseWebappOrigin(options.webapp)).installation(applicationId, { permissions })
    }
    return links.installation(applicationId, { permissions })
}

function mergeChannelTargets(
    first: Readonly<Record<string, readonly string[]>> | undefined,
    second: Readonly<Record<string, readonly string[]>> | undefined,
): Map<string, readonly string[]> {
    const merged = new Map<string, string[]>()
    const addMap = (source: Readonly<Record<string, readonly string[]>> | undefined) => {
        if (source === undefined) return
        if (!record(source))
            throw new ConfigurationError("configuration", "The channelTargets option must be an object")
        for (const [featureName, rawIds] of Object.entries(source)) {
            const ids = validateIdList(rawIds, "channelId", `channelTargets.${featureName}`)
            const existing = merged.get(featureName) ?? []
            for (const id of ids) if (!existing.includes(id)) existing.push(id)
            merged.set(featureName, existing)
        }
    }
    addMap(first)
    addMap(second)
    return merged
}

function collectFeatureChannelIds(
    featureName: string,
    feature: FeatureCapability,
    extraTargets: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
    const ids: string[] = []
    const seen = new Set<string>()
    for (const id of feature.channelIds ?? []) {
        if (!seen.has(id)) {
            seen.add(id)
            ids.push(id)
        }
    }
    for (const id of extraTargets.get(featureName) ?? []) {
        if (!seen.has(id)) {
            seen.add(id)
            ids.push(id)
        }
    }
    return ids
}

function simulateEveryoneDenySelfLockout(input: {
    readonly guildId: string
    readonly botMember: GuildMember
    readonly roles: ReadonlyMap<string, ValidatedPermissionRole>
    readonly channel: ValidatedPermissionChannel
    readonly inThread: boolean
    readonly guardedPermissions: readonly PermissionName[]
}): readonly PermissionName[] {
    const { guildId, botMember, roles, channel, inThread, guardedPermissions } = input
    const denyMask = permissionBits.from(guardedPermissions)
    const nextOverwrites: PermissionOverwrite[] = []
    let sawEveryone = false
    for (const overwrite of channel.permissionOverwrites) {
        if (overwrite.type === "role" && overwrite.id === guildId) {
            sawEveryone = true
            nextOverwrites.push({
                id: guildId,
                type: "role",
                allow: overwrite.allow & ~denyMask,
                deny: overwrite.deny | denyMask,
            })
        } else {
            nextOverwrites.push(overwrite)
        }
    }
    if (!sawEveryone) nextOverwrites.push({ id: guildId, type: "role", allow: 0n, deny: denyMask })
    const simulatedBits = computePermissionBits({
        guildId,
        isOwner: false,
        memberUserId: botMember.userId,
        roleIds: botMember.roleIds,
        roles,
        channel: { ...channel, permissionOverwrites: nextOverwrites },
        inThread,
    })
    const atRisk: PermissionName[] = []
    for (const permission of guardedPermissions) {
        if (!permissionBits.has(simulatedBits, permission)) atRisk.push(permission)
    }
    return Object.freeze(atRisk)
}

interface ChannelAuditContext {
    readonly guild: Guild
    readonly botMember: GuildMember
    readonly validatedRoles: ReadonlyMap<string, ValidatedPermissionRole>
    readonly isOwnerOrAdmin: boolean
    readonly channelsById: ReadonlyMap<string, GuildChannel>
    /** Channels that stand in for the targets of a feature that names none, empty when they were not asked for */
    readonly everyChannel: readonly GuildChannel[]
    readonly problems: PreflightProblem[]
    readonly allMissing: Set<PermissionName>
}

function evaluateFeatureChannel(
    ctx: ChannelAuditContext,
    featureName: string,
    feature: FeatureCapability,
    channel: GuildChannel,
): void {
    const parentChannel = isThreadChannel(channel) ? ctx.channelsById.get(channel.parentId) : undefined
    if (isThreadChannel(channel) && parentChannel === undefined) {
        ctx.problems.push(
            Object.freeze({
                kind: "missingChannel" as const,
                feature: featureName,
                channelId: channel.parentId,
                parentOfThreadId: channel.id,
            }),
        )
        return
    }
    const validated = validatePermissionChannels(channel, parentChannel, ctx.guild.id)
    if (!("channel" in validated) || validated.channel === undefined) return
    if (feature.channelPermissions !== undefined && feature.channelPermissions.length > 0) {
        const effective = computePermissionBits({
            guildId: ctx.guild.id,
            isOwner: ctx.guild.ownerId === ctx.botMember.userId,
            memberUserId: ctx.botMember.userId,
            roleIds: ctx.botMember.roleIds,
            roles: ctx.validatedRoles,
            channel: validated.channel,
            inThread: validated.inThread,
        })
        const missing = permissionBits.missing(effective, feature.channelPermissions)
        if (missing.length > 0) {
            for (const name of missing) ctx.allMissing.add(name)
            ctx.problems.push(
                Object.freeze({
                    kind: "missingChannelPermissions" as const,
                    feature: featureName,
                    channelId: channel.id,
                    ...(parentChannel === undefined ? {} : { parentChannelId: parentChannel.id }),
                    missingPermissions: missing,
                }),
            )
        }
    }
    const checksLockout =
        feature.locksChannels === true || (feature.lockPermissions !== undefined && feature.lockPermissions.length > 0)
    if (checksLockout && !ctx.isOwnerOrAdmin) {
        const guarded =
            feature.lockPermissions !== undefined && feature.lockPermissions.length > 0
                ? feature.lockPermissions
                : defaultLockGuardPermissions
        const atRisk = simulateEveryoneDenySelfLockout({
            guildId: ctx.guild.id,
            botMember: ctx.botMember,
            roles: ctx.validatedRoles,
            channel: validated.channel,
            inThread: validated.inThread,
            guardedPermissions: guarded,
        })
        if (atRisk.length > 0) {
            ctx.problems.push(
                Object.freeze({
                    kind: "selfLockoutRisk" as const,
                    feature: featureName,
                    channelId: channel.id,
                    atRiskPermissions: atRisk,
                }),
            )
        }
    }
}

function evaluateManagedRoles(input: {
    readonly guild: Guild
    readonly botMember: GuildMember
    readonly roles: readonly GuildRole[]
    readonly rolesById: ReadonlyMap<string, GuildRole>
    readonly hasManageRoles: boolean
    readonly entries: readonly { readonly feature: string | null; readonly roleId: string }[]
    readonly problems: PreflightProblem[]
    readonly allMissing: Set<PermissionName>
    readonly unmanageableRoleIds: Set<string>
}): void {
    const { guild, botMember, roles, rolesById, hasManageRoles, entries, problems, allMissing, unmanageableRoleIds } =
        input
    const seenPairs = new Set<string>()
    for (const { feature, roleId } of entries) {
        const dedupeKey = `${feature ?? ""}:${roleId}`
        if (seenPairs.has(dedupeKey)) continue
        seenPairs.add(dedupeKey)
        const role = rolesById.get(roleId)
        if (role === undefined) {
            problems.push(Object.freeze({ kind: "missingRole" as const, feature, roleId }))
            continue
        }
        const canManageRank = hierarchy.canManageRole({ guild, actor: botMember, role, roles })
        if (!canManageRank || !hasManageRoles) {
            if (!hasManageRoles) allMissing.add("ManageRoles")
            unmanageableRoleIds.add(roleId)
            problems.push(
                Object.freeze({
                    kind: "unmanageableRole" as const,
                    feature,
                    roleId,
                    roleName: role.name,
                    hierarchyBlocked: !canManageRank,
                    missingManageRoles: !hasManageRoles,
                }),
            )
        }
    }
}

function evaluateActiveFeature(input: {
    readonly featureName: string
    readonly feature: FeatureCapability
    readonly guildId: string
    readonly guildBits: bigint
    readonly isOwnerOrAdmin: boolean
    readonly extraTargets: ReadonlyMap<string, readonly string[]>
    readonly channelCtx: ChannelAuditContext
    readonly managedRoleEntries: { readonly feature: string | null; readonly roleId: string }[]
}): void {
    const { featureName, feature, guildId, guildBits, isOwnerOrAdmin, extraTargets, channelCtx, managedRoleEntries } =
        input
    if (feature.permissions.length > 0) {
        const missingFeature = permissionBits.missing(guildBits, feature.permissions)
        if (missingFeature.length > 0) {
            for (const name of missingFeature) channelCtx.allMissing.add(name)
            channelCtx.problems.push(
                Object.freeze({
                    kind: "missingGuildPermissions" as const,
                    feature: featureName,
                    missingPermissions: missingFeature,
                }),
            )
        }
    }
    for (const roleId of feature.managedRoleIds ?? []) {
        managedRoleEntries.push({ feature: featureName, roleId })
    }

    const targetedIds = collectFeatureChannelIds(featureName, feature, extraTargets)
    const checksLockout =
        feature.locksChannels === true || (feature.lockPermissions !== undefined && feature.lockPermissions.length > 0)
    const hasChannelPerms = feature.channelPermissions !== undefined && feature.channelPermissions.length > 0
    if (!hasChannelPerms && !checksLockout) return

    if (targetedIds.length > 0) {
        for (const channelId of targetedIds) {
            const channel = channelCtx.channelsById.get(channelId)
            if (channel === undefined) {
                channelCtx.problems.push(
                    Object.freeze({ kind: "missingChannel" as const, feature: featureName, channelId }),
                )
                continue
            }
            evaluateFeatureChannel(channelCtx, featureName, feature, channel)
        }
        return
    }
    if (channelCtx.everyChannel.length > 0) {
        for (const channel of channelCtx.everyChannel) {
            if (channel.guildId === guildId) evaluateFeatureChannel(channelCtx, featureName, feature, channel)
        }
        return
    }
    if (checksLockout && !isOwnerOrAdmin) {
        const guarded =
            feature.lockPermissions !== undefined && feature.lockPermissions.length > 0
                ? feature.lockPermissions
                : defaultLockGuardPermissions
        channelCtx.problems.push(
            Object.freeze({
                kind: "selfLockoutRisk" as const,
                feature: featureName,
                atRiskPermissions: Object.freeze([...guarded]),
            }),
        )
    }
}

/**
 * Synchronously evaluate a community's guild, member, role and channel snapshots against a capability manifest.
 * Checks missing guild permissions, missing channel or thread-parent permissions, unmanageable roles and Fluxer's
 * `@everyone`-deny self-lockout trap when locking channels without Administrator.
 * Returns a frozen JSON-serializable {@link PreflightReport}
 *
 * @category Roles and permissions
 */
export function evaluatePreflight<
    F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
>(snapshot: PreflightSnapshot, manifest: CapabilityManifest<F>, options?: EvaluatePreflightOptions): PreflightReport {
    return evaluateSnapshot(snapshot, manifest, options, true)
}

/** Without checkEveryChannel, the snapshot holds only channels that features target, so a feature without targets skips them */
function evaluateSnapshot<F extends Readonly<Record<string, FeatureCapability>>>(
    snapshot: PreflightSnapshot,
    manifest: CapabilityManifest<F>,
    options: EvaluatePreflightOptions | undefined,
    checkEveryChannel: boolean,
): PreflightReport {
    const normalized = defineCapabilities(manifest)
    if (!record(snapshot)) throw new ConfigurationError("configuration", "Preflight snapshot must be an object")
    const { guild, botMember, roles } = snapshot
    const guildId = inputId(guild?.id)
    if (guildId === undefined)
        throw new ConfigurationError("guildId", "Preflight snapshot guild.id must be a valid decimal ID")
    if (!record(botMember) || inputId(botMember.userId) === undefined || inputId(botMember.guildId) !== guildId)
        throw new ConfigurationError("configuration", "Preflight snapshot botMember must match guild.id")
    const validatedRoles = validatePermissionRolesList(roles, guildId, botMember.roleIds)
    if (validatedRoles === undefined)
        throw new ConfigurationError(
            "configuration",
            "Preflight snapshot roles must contain unique same-guild roles covering @everyone and botMember.roleIds",
        )

    const activeFeatures = resolveSelectedFeatureNames(normalized, options?.activeFeatures ?? snapshot.activeFeatures)
    const extraTargets = mergeChannelTargets(snapshot.channelTargets, options?.channelTargets)
    const extraManagedRoleIds = [
        ...(snapshot.managedRoleIds === undefined
            ? []
            : validateIdList(snapshot.managedRoleIds, "configuration", "snapshot.managedRoleIds")),
        ...(options?.managedRoleIds === undefined
            ? []
            : validateIdList(options.managedRoleIds, "configuration", "options.managedRoleIds")),
    ]

    const rolesById = new Map<string, GuildRole>()
    for (const role of roles) rolesById.set(role.id, role)

    const allChannels = snapshot.channels ?? []
    const channelsById = new Map<string, GuildChannel>()
    for (const channel of allChannels) {
        if (channel.guildId === guildId) channelsById.set(channel.id, channel)
    }

    const isOwner = guild.ownerId === botMember.userId
    const guildBits = computePermissionBits({
        guildId,
        isOwner,
        memberUserId: botMember.userId,
        roleIds: botMember.roleIds,
        roles: validatedRoles,
        channel: undefined,
        inThread: false,
    })
    const isOwnerOrAdmin = isOwner || permissionBits.has(guildBits, "Administrator")
    const hasManageRoles = permissionBits.has(guildBits, "ManageRoles")

    const problems: PreflightProblem[] = []
    const allMissing = new Set<PermissionName>()
    const unmanageableRoleIds = new Set<string>()

    if (normalized.basePermissions.length > 0) {
        const missingBase = permissionBits.missing(guildBits, normalized.basePermissions)
        if (missingBase.length > 0) {
            for (const name of missingBase) allMissing.add(name)
            problems.push(
                Object.freeze({
                    kind: "missingGuildPermissions" as const,
                    feature: null,
                    missingPermissions: missingBase,
                }),
            )
        }
    }

    const managedRoleEntries: { readonly feature: string | null; readonly roleId: string }[] = extraManagedRoleIds.map(
        (roleId) => ({ feature: null, roleId }),
    )

    const channelCtx: ChannelAuditContext = {
        guild,
        botMember,
        validatedRoles,
        isOwnerOrAdmin,
        channelsById,
        everyChannel: checkEveryChannel ? allChannels : [],
        problems,
        allMissing,
    }

    for (const featureName of activeFeatures) {
        const feature = normalized.features[featureName]
        if (!feature) continue
        evaluateActiveFeature({
            featureName,
            feature,
            guildId,
            guildBits,
            isOwnerOrAdmin,
            extraTargets,
            channelCtx,
            managedRoleEntries,
        })
    }

    evaluateManagedRoles({
        guild,
        botMember,
        roles,
        rolesById,
        hasManageRoles,
        entries: managedRoleEntries,
        problems,
        allMissing,
        unmanageableRoleIds,
    })

    return Object.freeze({
        ok: problems.length === 0,
        guildId,
        problems: Object.freeze(problems),
        missingPermissions: Object.freeze([...allMissing]),
        unmanageableRoleIds: Object.freeze([...unmanageableRoleIds]),
    })
}

function collectRequiredChannelIds<F extends Readonly<Record<string, FeatureCapability>>>(
    manifest: CapabilityManifest<F>,
    activeFeatures: readonly string[],
    extraTargets: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
    const ids: string[] = []
    const seen = new Set<string>()
    for (const featureName of activeFeatures) {
        const feature = manifest.features[featureName]
        if (!feature) continue
        for (const id of collectFeatureChannelIds(featureName, feature, extraTargets)) {
            if (!seen.has(id)) {
                seen.add(id)
                ids.push(id)
            }
        }
    }
    return ids
}

function isNotFoundChannelError(error: unknown): boolean {
    return errors.isNotFound(error, "channel")
}

async function fetchPreflightChannels<EChannel>(input: {
    readonly channels: NonNullable<PreflightClient<unknown, EChannel>["channels"]>
    readonly guildId: string
    readonly targetChannelIds: readonly string[]
    readonly fetchAllChannels: boolean
    readonly requestOptions: RequestOptions & { readonly signal?: OperationSignal }
}): Promise<Result<Map<string, GuildChannel>, EChannel | CancelledError>> {
    const { channels, guildId, targetChannelIds, fetchAllChannels, requestOptions } = input
    const fetched = new Map<string, GuildChannel>()
    const shouldFetchAll = fetchAllChannels || (targetChannelIds.length > 1 && channels.fetchAll !== undefined)
    if (shouldFetchAll && channels.fetchAll !== undefined) {
        const allRes = await resolveOutcome(channels.fetchAll(guildId, requestOptions))
        if (allRes.isErr()) return err(allRes.error)
        for (const ch of allRes.value) fetched.set(ch.id, ch)
    }
    const fetchOne = async (id: string): Promise<Result<void, EChannel | CancelledError>> => {
        if (fetched.has(id)) return ok(undefined)
        if (requestOptions.signal?.aborted) return err(new CancelledError())
        const res = await resolveOutcome(channels.fetch(id, requestOptions))
        if (res.isErr()) return isNotFoundChannelError(res.error) ? ok(undefined) : err(res.error)
        fetched.set(res.value.id, res.value)
        return ok(undefined)
    }
    for (const channelId of targetChannelIds) {
        const res = await fetchOne(channelId)
        if (res.isErr()) return err(res.error)
    }
    const parentIds = new Set<string>()
    for (const ch of fetched.values()) {
        if (isThreadChannel(ch) && !fetched.has(ch.parentId)) parentIds.add(ch.parentId)
    }
    for (const parentId of parentIds) {
        const res = await fetchOne(parentId)
        if (res.isErr()) return err(res.error)
    }
    return ok(fetched)
}

function fetchPreflightChannelsEffect<EChannel>(input: {
    readonly channels: NonNullable<PreflightEffectClient<unknown, EChannel>["channels"]>
    readonly guildId: string
    readonly targetChannelIds: readonly string[]
    readonly fetchAllChannels: boolean
    readonly requestOptions: RequestOptions
}): Effect.Effect<Map<string, GuildChannel>, EChannel> {
    const { channels, guildId, targetChannelIds, fetchAllChannels, requestOptions } = input
    return Effect.gen(function* () {
        const fetched = new Map<string, GuildChannel>()
        const shouldFetchAll = fetchAllChannels || (targetChannelIds.length > 1 && channels.fetchAll !== undefined)
        if (shouldFetchAll && channels.fetchAll !== undefined) {
            const all = yield* channels.fetchAll(guildId, requestOptions)
            for (const ch of all) fetched.set(ch.id, ch)
        }
        const fetchOne = (id: string) =>
            Effect.gen(function* () {
                if (fetched.has(id)) return
                const outcome = yield* Effect.result(channels.fetch(id, requestOptions))
                if (outcome._tag === "Failure") {
                    if (isNotFoundChannelError(outcome.failure)) return
                    return yield* Effect.fail(outcome.failure)
                }
                fetched.set(outcome.success.id, outcome.success)
            })
        for (const channelId of targetChannelIds) yield* fetchOne(channelId)
        const parentIds = new Set<string>()
        for (const ch of fetched.values()) {
            if (isThreadChannel(ch) && !fetched.has(ch.parentId)) parentIds.add(ch.parentId)
        }
        for (const parentId of parentIds) yield* fetchOne(parentId)
        return fetched
    })
}

interface PreparedPreflightGuild<F extends Readonly<Record<string, FeatureCapability>>> {
    readonly normalized: CapabilityManifest<F>
    readonly validGuildId: string
    readonly activeFeatures: readonly string[]
    readonly targetChannelIds: readonly string[]
    readonly managedRoleIds: readonly string[] | undefined
}

function preparePreflightGuildInputs<F extends Readonly<Record<string, FeatureCapability>>>(
    guildId: string,
    manifest: CapabilityManifest<F>,
    options?: Omit<PreflightGuildOptions, "signal">,
): PreparedPreflightGuild<F> {
    if (options !== undefined && !record(options))
        throw new ConfigurationError("configuration", "Preflight guild options must be an object")
    const normalized = defineCapabilities(manifest)
    const validGuildId = inputId(guildId)
    if (validGuildId === undefined)
        throw new ConfigurationError("guildId", "The guildId must be a valid decimal string")
    if (options?.botUserId !== undefined && inputId(options.botUserId) === undefined)
        throw new ConfigurationError("configuration", "The botUserId option must be a valid decimal string")
    const activeFeatures = resolveSelectedFeatureNames(normalized, options?.activeFeatures)
    const extraTargets = mergeChannelTargets(undefined, options?.channelTargets)
    const managedRoleIds =
        options?.managedRoleIds === undefined
            ? undefined
            : validateIdList(options.managedRoleIds, "configuration", "options.managedRoleIds")
    const targetChannelIds = collectRequiredChannelIds(normalized, activeFeatures, extraTargets)
    return { normalized, validGuildId, activeFeatures, targetChannelIds, managedRoleIds }
}

/**
 * Fetch live guild, role, bot membership and targeted channel snapshots using a Fluxerly default Client or minimal
 * structural adapter, then evaluate them with {@link evaluatePreflight}
 *
 * @category Roles and permissions
 */
export function preflightGuild<
    F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
    EGuild = unknown,
    EChannel = EGuild,
>(
    client: PreflightClient<EGuild, EChannel>,
    guildId: string,
    manifest: CapabilityManifest<F>,
    options?: PreflightGuildOptions,
): ResultAsync<PreflightReport, EGuild | EChannel | CancelledError | ConfigurationError> {
    let prepared: PreparedPreflightGuild<F>
    try {
        prepared = preparePreflightGuildInputs(guildId, manifest, options)
    } catch (error) {
        if (error instanceof ConfigurationError) return errAsync(error)
        throw error
    }
    const { normalized, validGuildId, activeFeatures, targetChannelIds, managedRoleIds } = prepared

    const requestOptions: RequestOptions & { readonly signal?: OperationSignal } = {
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
    }

    return new ResultAsync(
        (async (): Promise<Result<PreflightReport, EGuild | EChannel | CancelledError | ConfigurationError>> => {
            if (options?.signal?.aborted) return err(new CancelledError())
            const botMemberPromise =
                options?.botUserId !== undefined && client.members.fetch !== undefined
                    ? resolveOutcome(
                          client.members.fetch({ guildId: validGuildId, userId: options.botUserId }, requestOptions),
                      )
                    : resolveOutcome(client.members.fetchSelf(validGuildId, requestOptions))

            const [guildRes, rolesRes, botMemberRes] = await Promise.all([
                resolveOutcome(client.guilds.fetch(validGuildId, requestOptions)),
                resolveOutcome(client.roles.fetchAll(validGuildId, requestOptions)),
                botMemberPromise,
            ])
            if (guildRes.isErr()) return err(guildRes.error)
            if (rolesRes.isErr()) return err(rolesRes.error)
            if (botMemberRes.isErr()) return err(botMemberRes.error)

            let fetchedChannels = new Map<string, GuildChannel>()
            if (client.channels !== undefined) {
                const channelsRes = await fetchPreflightChannels({
                    channels: client.channels,
                    guildId: validGuildId,
                    targetChannelIds,
                    fetchAllChannels: options?.fetchAllChannels === true,
                    requestOptions,
                })
                if (channelsRes.isErr()) return err(channelsRes.error)
                fetchedChannels = channelsRes.value
            }

            try {
                const report = evaluateSnapshot(
                    {
                        guild: guildRes.value,
                        botMember: botMemberRes.value,
                        roles: rolesRes.value,
                        ...(fetchedChannels.size > 0 ? { channels: [...fetchedChannels.values()] } : {}),
                    },
                    normalized,
                    {
                        activeFeatures,
                        ...(managedRoleIds === undefined ? {} : { managedRoleIds }),
                        ...(options?.channelTargets === undefined ? {} : { channelTargets: options.channelTargets }),
                    },
                    options?.fetchAllChannels === true && client.channels?.fetchAll !== undefined,
                )
                return ok(report)
            } catch (error) {
                if (error instanceof ConfigurationError) return err(error)
                throw error
            }
        })(),
    )
}

/**
 * Fetch live guild, role, bot membership and targeted channel snapshots using a Fluxerly Effect Client, then evaluate
 * them with {@link evaluatePreflight}
 *
 * @category Roles and permissions
 */
export function preflightGuildEffect<
    F extends Readonly<Record<string, FeatureCapability>> = Readonly<Record<string, FeatureCapability>>,
    EGuild = unknown,
    EChannel = EGuild,
>(
    client: PreflightEffectClient<EGuild, EChannel>,
    guildId: string,
    manifest: CapabilityManifest<F>,
    options?: Omit<PreflightGuildOptions, "signal">,
): Effect.Effect<PreflightReport, EGuild | EChannel | ConfigurationError> {
    return Effect.gen(function* () {
        let prepared: PreparedPreflightGuild<F>
        try {
            prepared = preparePreflightGuildInputs(guildId, manifest, options)
        } catch (error) {
            if (error instanceof ConfigurationError) return yield* Effect.fail(error)
            throw error
        }
        const { normalized, validGuildId, activeFeatures, targetChannelIds, managedRoleIds } = prepared
        const requestOptions: RequestOptions = options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }

        const botMemberEffect =
            options?.botUserId !== undefined && client.members.fetch !== undefined
                ? client.members.fetch({ guildId: validGuildId, userId: options.botUserId }, requestOptions)
                : client.members.fetchSelf(validGuildId, requestOptions)

        const [guild, roles, botMember] = yield* Effect.all(
            [
                client.guilds.fetch(validGuildId, requestOptions),
                client.roles.fetchAll(validGuildId, requestOptions),
                botMemberEffect,
            ],
            { concurrency: "unbounded" },
        )

        const fetchedChannels =
            client.channels === undefined
                ? new Map<string, GuildChannel>()
                : yield* fetchPreflightChannelsEffect({
                      channels: client.channels,
                      guildId: validGuildId,
                      targetChannelIds,
                      fetchAllChannels: options?.fetchAllChannels === true,
                      requestOptions,
                  })

        try {
            return evaluateSnapshot(
                {
                    guild,
                    botMember,
                    roles,
                    ...(fetchedChannels.size > 0 ? { channels: [...fetchedChannels.values()] } : {}),
                },
                normalized,
                {
                    activeFeatures,
                    ...(managedRoleIds === undefined ? {} : { managedRoleIds }),
                    ...(options?.channelTargets === undefined ? {} : { channelTargets: options.channelTargets }),
                },
                options?.fetchAllChannels === true && client.channels?.fetchAll !== undefined,
            )
        } catch (error) {
            if (error instanceof ConfigurationError) return yield* Effect.fail(error)
            throw error
        }
    })
}

function joinLabels(labels: readonly string[]): string {
    if (labels.length === 0) return ""
    if (labels.length === 1) return labels[0]!
    if (labels.length === 2) return `${labels[0]} and ${labels[1]}`
    return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`
}

function formatPermissionNames(names: readonly PermissionName[], channelScope: boolean): string {
    return joinLabels(
        names.map((name) =>
            channelScope ? (channelScreenLabel(name) ?? permissionLabel(name)) : permissionLabel(name),
        ),
    )
}

/**
 * Format one {@link PreflightProblem} as a deterministic plain-English fix instruction without a trailing period
 *
 * @category Roles and permissions
 */
export function formatPreflightFix(problem: PreflightProblem, options?: FormatPreflightFixOptions): string {
    const useMentions = options?.useMentions !== false
    switch (problem.kind) {
        case "missingGuildPermissions": {
            const labels = formatPermissionNames(problem.missingPermissions, false)
            return problem.feature === null
                ? `Grant ${labels} to the bot role`
                : `Grant ${labels} to the bot role for feature ${problem.feature}`
        }
        case "missingChannelPermissions": {
            const labels = formatPermissionNames(problem.missingPermissions, true)
            const target = useMentions ? `<#${problem.channelId}>` : `channel ${problem.channelId}`
            const parentNote =
                problem.parentChannelId === undefined
                    ? ""
                    : ` via parent ${useMentions ? `<#${problem.parentChannelId}>` : `channel ${problem.parentChannelId}`}`
            return `Grant ${labels} to the bot in ${target}${parentNote} for feature ${problem.feature}`
        }
        case "unmanageableRole": {
            const roleRef = useMentions
                ? `<@&${problem.roleId}>`
                : problem.roleName !== undefined
                  ? `role "${problem.roleName}" (${problem.roleId})`
                  : `role ${problem.roleId}`
            if (problem.missingManageRoles && problem.hierarchyBlocked)
                return `Grant ${permissionLabel("ManageRoles")} to the bot role and move it above ${roleRef}`
            if (problem.hierarchyBlocked) return `Move the bot role above ${roleRef}`
            return `Grant ${permissionLabel("ManageRoles")} to the bot role to manage ${roleRef}`
        }
        case "missingRole": {
            const roleRef = useMentions ? `<@&${problem.roleId}>` : `role ${problem.roleId}`
            return problem.feature === null
                ? `Recreate or remove missing managed ${roleRef} from bot configuration`
                : `Recreate or remove missing managed ${roleRef} from feature ${problem.feature}`
        }
        case "missingChannel": {
            const channelRef = useMentions ? `<#${problem.channelId}>` : `channel ${problem.channelId}`
            if (problem.parentOfThreadId !== undefined) {
                const threadRef = useMentions ? `<#${problem.parentOfThreadId}>` : `thread ${problem.parentOfThreadId}`
                return `Restore bot access to parent ${channelRef} for ${threadRef} in feature ${problem.feature}`
            }
            return `Restore bot access to or reconfigure missing ${channelRef} for feature ${problem.feature}`
        }
        case "selfLockoutRisk": {
            const labels = formatPermissionNames(problem.atRiskPermissions, true)
            if (problem.channelId !== undefined) {
                const target = useMentions ? `<#${problem.channelId}>` : `channel ${problem.channelId}`
                return `Grant ${permissionLabel("Administrator")} to the bot role or pre-grant a bot allow overwrite for ${labels} in ${target} before denying @everyone`
            }
            return `Grant ${permissionLabel("Administrator")} to the bot role or pre-grant a bot allow overwrite for ${labels} before denying @everyone for feature ${problem.feature}`
        }
    }
}
