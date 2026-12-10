import { GuildOperationError } from "./guilds.js"
import type { Guild, GuildMember, GuildRole } from "./guilds.js"
import {
    compareRoleDisplay,
    compareRoleHierarchy,
    evaluateHighestRole,
    evaluateMemberHierarchy,
    evaluateRoleManagement,
    isEveryoneRoleSnapshot,
    isRoleAboveInHierarchy,
    partitionRolesByManageability,
    sortRolesByHierarchy,
} from "#sdk/internal/role-hierarchy"
import { inputValidationFailure } from "./input-validation.js"

/** Check whether one community member outranks another using guild, member and role snapshots already held by the caller.
 * Supply the actor who would perform the action and the target they would act on.
 * The hierarchy.canManage function checks rank only, without fetching resources or authorizing moderation
 *
 * @category Roles and permissions
 */
export interface RoleHierarchyInput {
    /** Community that owns the actor, target, and supplied role observations */
    readonly guild: Guild
    /** Member whose hierarchy rank is being evaluated */
    readonly actor: GuildMember
    /** Member the actor would need to outrank */
    readonly target: GuildMember
    /** Role observations for every explicit role assigned to actor or target */
    readonly roles: readonly GuildRole[]
}

/** Check whether a community member's rank allows managing one role using guild, member and role snapshots already held by the caller.
 * Supply the actor who would manage the role and the role they would act on.
 * The hierarchy.canManageRole function checks rank only, without fetching resources or authorizing role changes
 *
 * @category Roles and permissions
 */
export interface RoleManagementInput {
    /** Community that owns the actor, role, and supplied role observations */
    readonly guild: Guild
    /** Member whose hierarchy rank is being evaluated */
    readonly actor: GuildMember
    /** Role the actor would need to outrank. It need not appear in `roles` */
    readonly role: GuildRole
    /** Role observations for every explicit role assigned to the actor */
    readonly roles: readonly GuildRole[]
}

/**
 * Partition target role IDs by whether an actor's hierarchy rank allows managing them,
 * using guild, actor and role snapshots already held by the caller
 *
 * @category Roles and permissions
 */
export interface RolePartitionInput {
    /** Community that owns the actor and supplied role observations */
    readonly guild: Guild
    /** Member whose hierarchy rank is being evaluated */
    readonly actor: GuildMember
    /** Decimal role IDs to classify as manageable, unmanageable or missing */
    readonly roleIds: readonly string[]
    /** Role observations covering every explicit role assigned to the actor and any roles to inspect */
    readonly roles: readonly GuildRole[]
}

/**
 * Frozen result of hierarchy.partitionManageableRoles, grouping target role IDs by manageability and presence
 *
 * @category Roles and permissions
 */
export interface RolePartitionResult {
    /** Roles from roleIds found in roles that the actor's hierarchy rank allows managing, deduplicated in first-seen order */
    readonly manageable: readonly GuildRole[]
    /** Roles from roleIds found in roles that the actor cannot manage, deduplicated in first-seen order */
    readonly unmanageable: readonly GuildRole[]
    /** Valid decimal role IDs from roleIds absent from roles, deduplicated in first-seen order */
    readonly missing: readonly string[]
}

type HierarchyOperation =
    | "hierarchy.compare"
    | "hierarchy.compareDisplay"
    | "hierarchy.isAbove"
    | "hierarchy.canManage"
    | "hierarchy.highestRole"
    | "hierarchy.canManageRole"
    | "hierarchy.sort"
    | "hierarchy.isEveryoneRole"
    | "hierarchy.partitionManageableRoles"

const inputFailure = (operation: HierarchyOperation, path: string, explanation: string) =>
    new GuildOperationError({
        operation,
        reason: "input",
        outcome: "notDispatched",
        inputValidation: inputValidationFailure(path, "format", explanation).detail,
    })

/**
 * Compare roles and members by Fluxer's role hierarchy using snapshots the caller already holds.
 * Each method returns a plain value without fetching, retaining input or authorizing an action
 *
 * @category Roles and permissions
 */
export type HierarchyHelpers = Readonly<{
    /**
     * Find which of two roles ranks higher, for example when presenting or checking role order locally.
     * Returns `1` when left is higher, `-1` when right is higher, and `0` for the same role.
     * A larger position is higher. Tied positions use the smaller numeric role ID as higher.
     * Malformed or cross-community snapshots throw GuildOperationError hierarchy.compare/input without retaining the input.
     * This reports only which role ranks higher in the supplied data.
     * It does not evaluate permissions, multi-factor authentication (MFA), membership visibility or whether a provider endpoint accepts an action
     */
    compare(left: GuildRole, right: GuildRole): -1 | 0 | 1
    /**
     * Compare two roles by their display order in Fluxer's member list, using `hoistPosition ?? position` (larger is
     * higher) and breaking ties with `hierarchy.compare`.
     * Returns `1` when left displays higher, `-1` when right displays higher and `0` for the same role.
     * Malformed or cross-community snapshots throw GuildOperationError hierarchy.compareDisplay/input
     */
    compareDisplay(left: GuildRole, right: GuildRole): -1 | 0 | 1
    /**
     * Return a new frozen array of roles sorted highest-first by `hierarchy.compare` without mutating the input array.
     * Malformed, duplicate or cross-community snapshots throw GuildOperationError hierarchy.sort/input
     */
    sort(roles: readonly GuildRole[]): readonly GuildRole[]
    /**
     * Return whether a role snapshot is the community's implicit everyone role (`role.id === guildId` in the same
     * community).
     * Malformed role objects or invalid decimal IDs throw GuildOperationError hierarchy.isEveryoneRole/input
     */
    isEveryoneRole(role: Pick<GuildRole, "id"> & { readonly guildId?: string }, guildId: string): boolean
    /**
     * Partition a list of target role IDs into frozen `manageable`, `unmanageable` and `missing` arrays using the same
     * rank rules as `hierarchy.canManageRole`.
     * Duplicate target IDs are deduplicated in first-seen order.
     * Malformed, incomplete, duplicate or cross-community snapshots throw GuildOperationError
     * hierarchy.partitionManageableRoles/input
     */
    partitionManageableRoles(input: RolePartitionInput): RolePartitionResult
    /**
     * Check whether a supplied role outranks another role, without fetching either one.
     * Equal positions are ordered by numeric ID, with the smaller ID higher. Comparing a role with itself returns false.
     * Malformed or cross-community snapshots throw GuildOperationError hierarchy.isAbove/input without retaining the input.
     * This compares the supplied roles only. It does not check permissions or whether Fluxer will allow an action
     */
    isAbove(left: GuildRole, right: GuildRole): boolean
    /**
     * Check the rank requirement for one member to manage another from supplied snapshots.
     * The community owner and a member targeting itself pass. A non-owner cannot manage the owner.
     * For other targets, the actor's highest explicit role must outrank the target's highest explicit role.
     * An actor with no explicit roles fails. An actor with an explicit role outranks a target with none.
     * The `roles` list must include one same-community observation for every actor and target role ID.
     * The output of `roles.fetchAll` may include the implicit everyone role, which is ignored for rank comparison.
     * Members must not list everyone as an explicit role.
     * Malformed, incomplete, duplicate, cross-community or inconsistent snapshots throw
     * GuildOperationError hierarchy.canManage/input without retaining the input.
     * A true result confirms only the rank requirement and does not authorize an action.
     * It does not check permissions, multi-factor authentication (MFA), endpoint-specific requirements, current provider
     * membership or concurrent remote changes. To fetch fresh data and check in one call, use members.fetchCanManage
     */
    canManage(input: RoleHierarchyInput): boolean
    /**
     * Find the role that gives a member the highest rank, from supplied snapshots.
     * The implicit everyone role is ignored, so a member with no explicit roles gives undefined.
     * Equal positions are ordered by numeric ID, with the smaller ID higher.
     * The `roles` list must include one same-community observation for every role ID of the member and may include the
     * everyone role, as the output of `roles.fetchAll` does. The member must not list everyone as an explicit role.
     * Malformed, incomplete, duplicate or cross-community snapshots throw GuildOperationError hierarchy.highestRole/input
     * without retaining the input.
     * This reports rank only, not the member's permissions
     */
    highestRole(member: GuildMember, roles: readonly GuildRole[]): GuildRole | undefined
    /**
     * Check the rank requirement for one member to manage one role, such as to assign or edit it, from supplied snapshots.
     * The community owner passes. Any other actor passes only when the actor's highest explicit role outranks the role,
     * with equal positions ordered by numeric ID and the smaller ID higher. An actor with no explicit roles fails, and so
     * does an actor whose highest role is the role itself. Administrator does not bypass rank in Fluxer.
     * The `roles` list must include one same-community observation for every actor role ID, and the role need not be in it.
     * Members must not list everyone as an explicit role.
     * Malformed, incomplete, duplicate or cross-community snapshots throw GuildOperationError hierarchy.canManageRole/input
     * without retaining the input.
     * A true result confirms only the rank requirement and does not authorize an action.
     * Fluxer also requires the ManageRoles permission, which
     * `permissionBits.has(permissions.calculate(...), "ManageRoles")` checks. Neither check covers multi-factor
     * authentication (MFA), endpoint-specific requirements or concurrent remote changes
     */
    canManageRole(input: RoleManagementInput): boolean
}>

/**
 * Compare roles and members by Fluxer's role hierarchy from snapshots already held, returning plain values.
 * Invalid snapshots throw GuildOperationError with reason input
 * @example
 * ```ts
 * import { hierarchy, type Client } from "@neontechspace/fluxerly"
 * export async function hierarchyExample(client: Client, guildId: string, actorUserId: string, targetUserId: string) {
 *     const [guild, actor, target, roles] = await Promise.all([
 *         client.guilds.fetch(guildId),
 *         client.members.fetch({ guildId, userId: actorUserId }),
 *         client.members.fetch({ guildId, userId: targetUserId }),
 *         client.roles.fetchAll(guildId),
 *     ])
 *     if (guild.isErr()) return guild
 *     if (actor.isErr()) return actor
 *     if (target.isErr()) return target
 *     if (roles.isErr()) return roles
 *     return hierarchy.canManage({ guild: guild.value, actor: actor.value, target: target.value, roles: roles.value })
 * }
 * ```
 *
 * @category Roles and permissions
 */
export const hierarchy: HierarchyHelpers = Object.freeze({
    compare(left: GuildRole, right: GuildRole): -1 | 0 | 1 {
        const comparison = compareRoleHierarchy(left, right)
        if (comparison === undefined)
            throw inputFailure(
                "hierarchy.compare",
                "roles",
                "Role snapshots must contain same-community decimal IDs and nonnegative 32-bit integer positions",
            )
        return comparison
    },
    compareDisplay(left: GuildRole, right: GuildRole): -1 | 0 | 1 {
        const comparison = compareRoleDisplay(left, right)
        if (comparison === undefined)
            throw inputFailure(
                "hierarchy.compareDisplay",
                "roles",
                "Role snapshots must contain same-community decimal IDs, nonnegative 32-bit positions and optional signed 32-bit hoistPosition values",
            )
        return comparison
    },
    sort(roles: readonly GuildRole[]): readonly GuildRole[] {
        const sorted = sortRolesByHierarchy(roles)
        if (sorted === undefined)
            throw inputFailure(
                "hierarchy.sort",
                "roles",
                "Roles must be an array of unique same-community role snapshots with valid decimal IDs and positions",
            )
        return sorted
    },
    isEveryoneRole(role: Pick<GuildRole, "id"> & { readonly guildId?: string }, guildId: string): boolean {
        const result = isEveryoneRoleSnapshot(role, guildId)
        if (result === undefined)
            throw inputFailure(
                "hierarchy.isEveryoneRole",
                "role",
                "Role snapshot and guildId must contain valid decimal IDs",
            )
        return result
    },
    partitionManageableRoles(input: RolePartitionInput): RolePartitionResult {
        const result = partitionRolesByManageability(input)
        if (result === undefined)
            throw inputFailure(
                "hierarchy.partitionManageableRoles",
                "input",
                "Hierarchy partition input must contain consistent guild, actor, decimal roleIds and unique role snapshots covering the actor",
            )
        return result
    },
    isAbove(left: GuildRole, right: GuildRole): boolean {
        const above = isRoleAboveInHierarchy(left, right)
        if (above === undefined)
            throw inputFailure(
                "hierarchy.isAbove",
                "roles",
                "Role snapshots must contain same-community decimal IDs and nonnegative 32-bit integer positions",
            )
        return above
    },
    canManage(input: RoleHierarchyInput): boolean {
        const manageable = evaluateMemberHierarchy(input)
        if (manageable === undefined)
            throw inputFailure(
                "hierarchy.canManage",
                "input",
                "Hierarchy input must contain consistent guild, member, and unique role snapshots covering both members",
            )
        return manageable
    },
    highestRole(member: GuildMember, roles: readonly GuildRole[]): GuildRole | undefined {
        const highest = evaluateHighestRole(member, roles)
        if (highest === undefined)
            throw inputFailure(
                "hierarchy.highestRole",
                "input",
                "Hierarchy input must contain a member and unique role snapshots of its community that cover the member's roles",
            )
        return highest.role
    },
    canManageRole(input: RoleManagementInput): boolean {
        const manageable = evaluateRoleManagement(input)
        if (manageable === undefined)
            throw inputFailure(
                "hierarchy.canManageRole",
                "input",
                "Hierarchy input must contain consistent guild, actor, role and unique role snapshots covering the actor",
            )
        return manageable
    },
})
