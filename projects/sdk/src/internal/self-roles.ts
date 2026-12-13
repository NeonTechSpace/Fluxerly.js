import type { SelfAssignableRoleSection } from "#sdk/guilds"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import type { GuildRequest } from "./guilds.js"
import { identifier, inputId, inputIds, record } from "./decode/primitives.js"
import { normalizedText } from "./field-text.js"

export function decodeSections(value: unknown): readonly SelfAssignableRoleSection[] | undefined {
    if (!Array.isArray(value) || value.length > 10) return undefined
    const sections: SelfAssignableRoleSection[] = []
    for (const entry of value) {
        if (
            !record(entry) ||
            !identifier(entry.id) ||
            typeof entry.content !== "string" ||
            !Array.isArray(entry.roles) ||
            entry.roles.length > 25 ||
            !Array.isArray(entry.required_role_ids) ||
            entry.required_role_ids.length > 25 ||
            !entry.required_role_ids.every(identifier) ||
            !(
                entry.max_roles === null ||
                (typeof entry.max_roles === "number" && Number.isSafeInteger(entry.max_roles))
            )
        )
            return undefined
        const roles = []
        for (const role of entry.roles) {
            if (!record(role) || !identifier(role.id) || typeof role.description !== "string") return undefined
            roles.push(Object.freeze({ id: role.id, description: role.description }))
        }
        sections.push(
            Object.freeze({
                id: entry.id,
                content: entry.content,
                roles: Object.freeze(roles),
                maxRoles: entry.max_roles,
                requiredRoleIds: Object.freeze([...entry.required_role_ids]),
            }),
        )
    }
    return Object.freeze(sections)
}

function encodeRole(role: unknown, path: string) {
    if (!record(role)) return inputValidationFailure(path, "type", "A role must be an object")
    const extra = unsupportedKeyFailure(role, ["id", "description"], path, "the role choice")
    if (extra) return extra
    const id = inputId(role.id)
    const description = role.description
    if (!id) return inputValidationFailure(path + ".id", "format", "Role IDs must be decimal strings")
    if (description !== undefined && !normalizedText(description, 0, 100))
        return inputValidationFailure(path + ".description", "length", "Role descriptions accept up to 100 characters")
    return { id, description }
}

export function encodeSection(entry: unknown, index: number) {
    const path = "sections[" + index + "]"
    if (!record(entry)) return inputValidationFailure(path, "type", "A section must be an object")
    const extra = unsupportedKeyFailure(
        entry,
        ["id", "content", "roles", "maxRoles", "requiredRoleIds"],
        path,
        "the role section",
    )
    if (extra) return extra
    const { id, content, roles, maxRoles, requiredRoleIds } = entry
    const sectionId = inputId(id)
    if (id !== undefined && !sectionId)
        return inputValidationFailure(path + ".id", "format", "Section IDs must be decimal strings")
    if (content !== undefined && !normalizedText(content, 0, 1000))
        return inputValidationFailure(path + ".content", "length", "Section content accepts up to 1000 characters")
    if (
        maxRoles != null &&
        (typeof maxRoles !== "number" || !Number.isInteger(maxRoles) || maxRoles < 1 || maxRoles > 25)
    )
        return inputValidationFailure(path + ".maxRoles", "range", "A role limit must be from 1 through 25 or null")
    const required = inputIds(requiredRoleIds, 25)
    if (requiredRoleIds !== undefined && !required)
        return inputValidationFailure(
            path + ".requiredRoleIds",
            "format",
            "A section accepts up to 25 required role IDs",
        )
    if (!Array.isArray(roles) || !roles.length || roles.length > 25)
        return inputValidationFailure(path + ".roles", "length", "A section needs 1 through 25 roles")
    const choices = []
    for (let i = 0; i < roles.length; i++) {
        const role = encodeRole(roles[i], path + ".roles[" + i + "]")
        if (role instanceof InputValidationFailure) return role
        choices.push(role)
    }
    return { id: sectionId, content, roles: choices, max_roles: maxRoles, required_role_ids: required }
}

export function setSelfAssignableRoles(
    rawGuildId: string,
    input: unknown,
): GuildRequest<readonly SelfAssignableRoleSection[]> | InputValidationFailure {
    const guildId = inputId(rawGuildId)
    if (!guildId) return inputValidationFailure("guildId", "format", "Guild IDs must be decimal strings")
    if (!Array.isArray(input) || input.length > 10)
        return inputValidationFailure("sections", "length", "Supply at most ten role sections")
    const sections = []
    for (let i = 0; i < input.length; i++) {
        const section = encodeSection(input[i], i)
        if (section instanceof InputValidationFailure) return section
        sections.push(section)
    }
    return {
        guildId,
        bucket: "guild:self_assignable_roles:update",
        path: `/guilds/${guildId}/self-assignable-roles`,
        method: "PUT",
        audited: true,
        cache: { selection: { kind: "guilds", guildId }, mutation: true, evictOnly: true },
        status: 200,
        json: JSON.stringify({ sections }),
        decode: decodeSections,
    }
}

export function selfRole(
    rawGuildId: string,
    rawRoleId: string,
    add: boolean,
): GuildRequest<void> | InputValidationFailure {
    const guildId = inputId(rawGuildId)
    const roleId = inputId(rawRoleId)
    if (!guildId) return inputValidationFailure("guildId", "format", "Guild IDs must be decimal strings")
    if (!roleId || roleId === guildId)
        return inputValidationFailure("roleId", "format", "Provide a decimal role ID other than the default role")
    return {
        guildId,
        bucket: "guild:member:self_role:update",
        path: `/guilds/${guildId}/members/@me/roles/${roleId}`,
        method: add ? "PUT" : "DELETE",
        audited: true,
        cache: { selection: { kind: "members", guildId }, mutation: true },
        status: 204,
        decode: () => undefined,
    }
}
