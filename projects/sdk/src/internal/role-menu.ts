/**
 * A menu write always replaces every section. Plan it against the server's complete menu and re-read
 * before applying. Bind a frozen plan to one client without extending either lifetime
 */
import * as Effect from "effect/Effect"
import type { AuditedRequestOptions, RequestOptions } from "#sdk/client"
import {
    GuildOperationError,
    type GuildOperationFailure,
    type SelfAssignableRolePreview,
    type SelfAssignableRoleSection,
    type SelfAssignableRoleSectionInput,
} from "#sdk/guilds"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import type { ClientOwner } from "./client.js"
import { guildFetch } from "./guilds.js"
import { inputId, inputIds, record } from "./decode/primitives.js"
import { encodeSection, setSelfAssignableRoles } from "./self-roles.js"
import { suspendInput } from "./defects.js"
import { validateRequestOptions } from "./request-options.js"

type Owner = Pick<ClientOwner, "guild" | "logical" | "defaultTimeoutMs">
const plans = new WeakMap<Owner, WeakSet<SelfAssignableRolePreview>>()
const preview = "guilds.previewSelfAssignableRoles"
const apply = "guilds.applySelfAssignableRoles"
const problem = (path: string, message: string) => inputValidationFailure(path, "relationship", message)
const refuse = (operation: typeof preview | typeof apply, failure: InputValidationFailure) =>
    Effect.fail(
        new GuildOperationError({
            operation,
            reason: "input",
            outcome: "notDispatched",
            inputValidation: failure.detail,
        }),
    )

function capture(input: unknown) {
    if (!record(input)) return problem("changes", "Supply a role menu replacement or a patch")
    const replace = Object.hasOwn(input, "replace")
    const extra = unsupportedKeyFailure(
        input,
        replace ? ["replace"] : ["upsert", "remove"],
        "changes",
        "the role menu change",
    )
    if (extra) return extra
    const entries = replace ? input.replace : input.upsert
    const removed = replace ? undefined : input.remove
    if (!replace && entries === undefined && removed === undefined) return problem("changes", "Supply upsert or remove")
    const sections = !replace && entries === undefined ? [] : entries
    if (!Array.isArray(sections) || sections.length > 10) return problem("changes", "Supply at most ten sections")
    const remove = removed === undefined ? [] : inputIds(removed, 10)
    if (!remove || new Set(remove).size !== remove.length)
        return problem("changes.remove", "Supply up to ten distinct section IDs")
    const touched = new Set(remove)
    const next: SelfAssignableRoleSectionInput[] = []
    for (let i = 0; i < sections.length; i++) {
        const section = encodeSection(sections[i], i)
        if (section instanceof InputValidationFailure) return section
        if (section.id) {
            if (touched.has(section.id)) return problem("changes", "Each section may be changed only once")
            touched.add(section.id)
        }
        next.push(
            Object.freeze({
                ...(section.id === undefined ? {} : { id: section.id }),
                content: section.content ?? "",
                roles: Object.freeze(
                    section.roles.map((role) => Object.freeze({ id: role.id, description: role.description ?? "" })),
                ),
                maxRoles: section.max_roles ?? null,
                requiredRoleIds: Object.freeze([...new Set(section.required_role_ids)]),
            }),
        )
    }
    return { replace, remove, next, touched }
}

type Edit = Exclude<ReturnType<typeof capture>, InputValidationFailure>
function plan(
    guildId: string,
    before: readonly SelfAssignableRoleSection[],
    edit: Edit,
): SelfAssignableRolePreview | InputValidationFailure {
    for (const id of edit.touched)
        if (!before.some((s) => s.id === id))
            return problem("changes", "A section has disappeared or belongs to another community")
    const after = edit.replace
        ? edit.next
        : [
              ...before
                  .filter((s) => !edit.remove.includes(s.id))
                  .map((s) => edit.next.find((n) => n.id === s.id) ?? s),
              ...edit.next.filter((s) => s.id === undefined),
          ]
    if (after.length > 10) return problem("changes", "The result would have more than ten sections")
    const oldRoles = new Set(before.flatMap((s) => s.roles.map((r) => r.id)))
    const roles = new Set<string>()
    const changed: string[] = []
    const empty: string[] = []
    for (const section of after) {
        for (const role of section.roles) {
            if (roles.has(role.id)) return problem("changes", "A role may appear only once in the menu")
            roles.add(role.id)
        }
        if (!section.id) continue
        if (section.roles.length === 0) empty.push(section.id)
        const prior = before.find((s) => s.id === section.id)!
        const required = section.requiredRoleIds ?? []
        if (
            prior.requiredRoleIds.length !== required.length ||
            prior.requiredRoleIds.some((id) => !required.includes(id))
        )
            changed.push(section.id)
    }
    return Object.freeze({
        guildId,
        before,
        after: Object.freeze(after),
        removedSectionIds: Object.freeze(before.filter((s) => !after.some((n) => n.id === s.id)).map((s) => s.id)),
        removedRoleIds: Object.freeze([...oldRoles].filter((id) => !roles.has(id))),
        addedRoleIds: Object.freeze([...roles].filter((id) => !oldRoles.has(id))),
        changedRequirementSectionIds: Object.freeze(changed),
        emptySectionIds: Object.freeze(empty),
    })
}

export function previewSelfAssignableRoles(owner: Owner, rawId: string, changes: unknown, options?: RequestOptions) {
    return suspendInput((): Effect.Effect<SelfAssignableRolePreview, GuildOperationFailure> => {
        const guildId = inputId(rawId)
        if (!guildId) return refuse(preview, problem("guildId", "Guild IDs must be decimal strings"))
        const captured = capture(changes)
        if (captured instanceof InputValidationFailure) return refuse(preview, captured)
        return owner
            .guild(preview, () => guildFetch(guildId), options)
            .pipe(
                Effect.flatMap((guild) => {
                    if (!guild.selfAssignableRoleSections)
                        return refuse(preview, problem("guildId", "This server did not supply the current menu"))
                    const result = plan(guildId, guild.selfAssignableRoleSections, captured)
                    if (result instanceof InputValidationFailure) return refuse(preview, result)
                    let owned = plans.get(owner)
                    if (!owned) plans.set(owner, (owned = new WeakSet()))
                    owned.add(result)
                    return Effect.succeed(result)
                }),
            )
    })
}

export function applySelfAssignableRoles(
    owner: Owner,
    menu: SelfAssignableRolePreview,
    options?: AuditedRequestOptions,
) {
    return suspendInput((): Effect.Effect<readonly SelfAssignableRoleSection[], GuildOperationFailure> => {
        if (!plans.get(owner)?.delete(menu))
            return refuse(apply, problem("preview", "Supply an unused preview from this client"))
        if (menu.emptySectionIds.length)
            return refuse(apply, problem("preview", "Fill or remove empty sections before applying the menu"))
        const validated = validateRequestOptions(options, {
            keys: ["timeoutMs", "signal", "auditReason"],
            validateAuditReason: true,
        })
        if (validated instanceof InputValidationFailure) return refuse(apply, validated)
        const timeoutMs = validated.timeoutMs ?? owner.defaultTimeoutMs
        const deadline = owner.logical.now() + timeoutMs
        return owner
            .guild("guilds.fetch", () => guildFetch(menu.guildId), { timeoutMs })
            .pipe(
                Effect.flatMap((guild) => {
                    if (JSON.stringify(guild.selfAssignableRoleSections) !== JSON.stringify(menu.before))
                        return refuse(apply, problem("preview", "The role menu changed, so review a fresh preview"))
                    const left = Math.floor(deadline - owner.logical.now())
                    if (left <= 0)
                        return Effect.fail(
                            new GuildOperationError({ operation: apply, reason: "timeout", outcome: "notDispatched" }),
                        )
                    return owner.guild(apply, () => setSelfAssignableRoles(menu.guildId, menu.after), {
                        ...validated,
                        timeoutMs: left,
                    })
                }),
            )
    })
}
