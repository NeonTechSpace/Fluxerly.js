import { expect, test } from "vitest"
import { Permissions } from "../../src/index.js"
import { eachEntry, operationTable } from "../../src/internal/binding/operations.js"
import {
    permissionRequirement,
    permissionRequirements,
    refusablePermissions,
    requiredPermissionsHint,
} from "../../src/internal/permission-requirements.js"

test("every permission requirement belongs to a client operation and names known permissions", () => {
    const operations = new Set<string>()
    eachEntry(operationTable(), (_entry, id) => operations.add(id))
    const entries = Object.entries(permissionRequirements)
    expect(entries.length).toBeGreaterThan(0)
    for (const [operation, requirement] of entries) {
        expect(operations, operation).toContain(operation)
        expect(requirement.permissions.length, operation).toBeGreaterThan(0)
        for (const name of requirement.permissions)
            expect(Object.hasOwn(Permissions, name), `${operation} ${name}`).toBe(true)
    }
})

test("missing-permission hints reflect current Fluxer rules for sends, reactions and single-ban reads", () => {
    const send = requiredPermissionsHint(permissionRequirement("send")!)
    expect(send).not.toContain("age-restricted")
    const reaction = requiredPermissionsHint(permissionRequirement("addReaction")!)
    expect(reaction).not.toContain("age-restricted")
    expect(reaction).toContain("Adding to an existing reaction needs no")
    expect(permissionRequirement("members.fetchBan")).toEqual({ scope: "guild", permissions: ["BanMembers"] })
    const messageGetOrFetch = permissionRequirement("messages.getOrFetch")!
    expect(messageGetOrFetch).toMatchObject({ scope: "channel", permissions: ["ViewChannel", "ReadMessageHistory"] })
    expect(requiredPermissionsHint(messageGetOrFetch)).toContain("Read message history")
})

// Fails on the old code: No message operation listed the history permission that Fluxer checks
// (fluxer_api/src/api/channel/services/interaction/MessageInteractionGuards.ts:17-28 at dceea4e2)
test("operations on existing messages need Read Message History", () => {
    for (const operation of [
        "fetch",
        "messages.getOrFetch",
        "fetchHistory",
        "fetchPins",
        "addReaction",
        "removeReaction",
        "removeUserReaction",
        "clearReaction",
        "clearReactions",
        "fetchReactionUsers",
        "fetchHasReaction",
        "fetchPollVoters",
        "endPoll",
    ])
        expect(permissionRequirement(operation)?.permissions, operation).toContain("ReadMessageHistory")
})

// Fails on the old code: A refused send suggested View channel, which Fluxer never answers with MISSING_PERMISSIONS there
test("a refusal names a hidden permission only when the operation needs nothing else", () => {
    for (const [operation, requirement] of Object.entries(permissionRequirements)) {
        const named = refusablePermissions(requirement)
        const hidden = requirement.hidden ?? []
        expect(requirement.permissions, operation).toEqual(expect.arrayContaining([...hidden]))
        if (hidden.length < requirement.permissions.length)
            for (const name of hidden) expect(named, operation).not.toContain(name)
        else expect(named, operation).toEqual(requirement.permissions)
        if (requirement.permissions.includes("ViewChannel") && !hidden.includes("ViewChannel"))
            // Only an operation on one webhook ID checks View Channel without looking the channel up first
            expect(operation).toMatch(/^webhooks\.(?:fetch|fetchCredentials|edit|delete)$/)
    }
})

test("voice and stage permission requirements match Fluxer rules and conditional notes", () => {
    const userVoice = permissionRequirement("voice.updateUserState")!
    expect(userVoice.scope).toBe("channel")
    expect(userVoice.permissions).toEqual(["MuteMembers"])
    expect(requiredPermissionsHint(userVoice)).toContain("Mute members")
    expect(requiredPermissionsHint(userVoice)).toContain("Moderate stage")

    const selfVoice = permissionRequirement("voice.updateSelfState")!
    expect(selfVoice.scope).toBe("channel")
    expect(selfVoice.permissions).toEqual(["RequestToSpeak"])
    expect(requiredPermissionsHint(selfVoice)).toContain("Mute members")
    expect(requiredPermissionsHint(selfVoice)).toContain("Moderate stage")
    expect(requiredPermissionsHint(selfVoice)).toContain("suppress")

    for (const op of ["stages.create", "stages.edit", "stages.delete"] as const) {
        const requirement = permissionRequirement(op)!
        expect(requirement.scope, op).toBe("channel")
        expect(requirement.permissions, op).toEqual(["ViewChannel", "ModerateStage"])
        const hint = requiredPermissionsHint(requirement)
        expect(hint, op).toContain("Moderate stage")
        expect(hint, op).toContain("Manage channels")
        expect(hint, op).toContain("Mute members")
        expect(hint, op).toContain("Move members")
    }
    const stageCreateHint = requiredPermissionsHint(permissionRequirement("stages.create")!)
    expect(stageCreateHint).toContain("Use @everyone/@here and @roles")
    expect(stageCreateHint).toContain("sendStartNotification")
})

test("channel-scoped webhook management operations use channel scope while guild listing and follow keep guild checks", () => {
    for (const op of [
        "webhooks.create",
        "webhooks.fetchForChannel",
        "webhooks.fetch",
        "webhooks.fetchCredentials",
        "webhooks.edit",
        "webhooks.delete",
    ] as const) {
        const requirement = permissionRequirement(op)!
        expect(requirement.scope, op).toBe("channel")
        expect(requirement.permissions, op).toEqual(["ViewChannel", "ManageWebhooks"])
        const hint = requiredPermissionsHint(requirement)
        expect(hint, op).toContain("or the channel's permission overrides")
        expect(hint, op).not.toContain("do not deny")
    }
    expect(permissionRequirement("webhooks.fetchForGuild")).toEqual({
        scope: "guild",
        permissions: ["ManageWebhooks"],
    })
    expect(permissionRequirement("channels.follow")?.scope).toBe("guildAndChannel")
})

test("every missing-permission hint stays concise at or under 60 words", () => {
    for (const [operation, requirement] of Object.entries(permissionRequirements)) {
        const hint = requiredPermissionsHint(requirement)
        const words = hint.trim().split(/\s+/).length
        expect(words, `${operation} (${words} words): ${hint}`).toBeLessThanOrEqual(60)
    }
})
