import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Ref from "effect/Ref"
import { errAsync, okAsync } from "neverthrow"
import { describe, expect, test } from "vitest"
import { apiErrorDetail } from "../../src/api-errors.js"
import { AttachmentDownloadError } from "../../src/attachments.js"
import {
    AuditLogActions,
    auditLogChanges,
    type AuditLogEntry,
    type AuditLogOverwriteTargetOptions,
    type AuditLogPermissionDiffDelta,
} from "../../src/audit-logs.js"
import {
    fetchChannelsBatch,
    fetchChannelsBatchEffect,
    type ChannelsBatchClient,
    type ChannelsBatchEffectClient,
} from "../../src/bulk.js"
import { ChannelOperationError, ChannelType, type GuildChannel } from "../../src/channels.js"
import {
    createTestClient as createNativeTestClient,
    TestTimeoutError as EffectTestTimeoutError,
} from "../../src/effect-testing.js"
import { errors } from "../../src/error-tools.js"
import {
    ClientClosedError,
    ConfigurationError,
    ConnectionError,
    SdkDefect,
    ShardConnectionError,
} from "../../src/errors.js"
import { GuildOperationError, Permissions } from "../../src/guilds.js"
import { decodeAuditLogEntry } from "../../src/internal/audit-logs.js"
import { createFixtures, createModelFixtures } from "../../src/internal/testing/fixtures.js"
import { MessageError, MessageOperationError } from "../../src/message-errors.js"
import type { MessageReactionEmoji } from "../../src/messages.js"
import {
    createEchoSuppressor,
    reactionEchoKey,
    syncReactions,
    syncReactionsEffect,
    type SyncReactionFailure,
} from "../../src/panels.js"
import { reactions, type ReactionEmojiInput } from "../../src/reactions.js"

const guildId = "100"
const channelId = "200"
const botUserId = "300"

function makeTextChannel(id: string): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: ChannelType.Text,
        name: `channel-${id}`,
        permissionOverwrites: Object.freeze([]),
    })
}

describe("1008.1.0 errors.isMissingPermissions and errors.inspect(Cause.die)", () => {
    test("isMissingPermissions narrows to missingPermissions, missingAccess, requiredPermissions and bare HTTP 403", () => {
        const withApiCode = (
            code:
                | "MISSING_PERMISSIONS"
                | "MISSING_ACCESS"
                | "TWO_FACTOR_REQUIRED"
                | "COMMUNICATION_DISABLED"
                | "CANNOT_SEND_MESSAGES_TO_USER"
                | "THREAD_LOCKED"
                | "BOT_IS_PRIVATE"
                | "ACCESS_DENIED",
            status = 403,
        ) =>
            new GuildOperationError({
                operation: "guilds.edit",
                reason: "rejected",
                outcome: "rejected",
                status,
                apiError: apiErrorDetail({ code }),
            })

        expect(errors.isMissingPermissions(withApiCode("MISSING_PERMISSIONS"))).toBe(true)
        expect(errors.isMissingPermissions(withApiCode("MISSING_ACCESS"))).toBe(true)
        expect(errors.isMissingPermissions(withApiCode("TWO_FACTOR_REQUIRED", 400))).toBe(false)
        expect(errors.isMissingPermissions(withApiCode("TWO_FACTOR_REQUIRED", 403))).toBe(false)
        expect(errors.isMissingPermissions(withApiCode("COMMUNICATION_DISABLED"))).toBe(false)
        expect(errors.isMissingPermissions(withApiCode("CANNOT_SEND_MESSAGES_TO_USER"))).toBe(false)
        expect(errors.isMissingPermissions(withApiCode("THREAD_LOCKED"))).toBe(false)
        expect(errors.isMissingPermissions(withApiCode("BOT_IS_PRIVATE"))).toBe(false)
        expect(errors.isMissingPermissions(withApiCode("ACCESS_DENIED"))).toBe(false)

        // Unrecognized Fluxer providerCode on 403 and AttachmentDownloadError 403 are not permission denials
        const futureCode403 = new MessageError({
            reason: "rejected",
            outcome: "rejected",
            status: 403,
            providerCode: "UNRECOGNIZED_SERVER_POLICY",
        })
        const attachment403 = new AttachmentDownloadError({ reason: "response", status: 403 })
        const bare403 = new MessageError({ reason: "rejected", outcome: "rejected", status: 403 })
        const wrappedDiscovery403 = new ShardConnectionError(0, new ConnectionError("discovery", "protocol", 403))

        expect(errors.isMissingPermissions(futureCode403)).toBe(false)
        expect(errors.isMissingPermissions(attachment403)).toBe(false)
        expect(errors.isMissingPermissions(bare403)).toBe(true)
        expect(errors.isMissingPermissions(wrappedDiscovery403)).toBe(true)
    })

    test("inspect surfaces SDK defect identity for Cause.die(sdkError) while standalone helpers continue ignoring defects", () => {
        const configErr = new ConfigurationError("token", "Missing token")
        const closedErr = new ClientClosedError({ outcome: "notDispatched" })
        const rateLimitOpErr = new GuildOperationError({
            operation: "guilds.edit",
            reason: "rateLimit",
            outcome: "rejected",
            status: 429,
            retryAfterMs: 2_500,
            apiError: apiErrorDetail({ code: "RATE_LIMITED" }),
        })
        const missingPermErr = new GuildOperationError({
            operation: "roles.edit",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
            apiError: apiErrorDetail({ code: "MISSING_PERMISSIONS" }),
        })
        const notFoundErr = new MessageOperationError({
            operation: "fetch",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
            apiError: apiErrorDetail({ code: "UNKNOWN_MESSAGE" }),
        })

        expect(errors.inspect(Cause.die(configErr))).toEqual({
            tag: "ConfigurationError",
            code: "configuration.invalid",
            reason: undefined,
            outcome: undefined,
            status: undefined,
            apiCode: undefined,
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })
        expect(errors.inspect(Cause.die(closedErr))).toEqual({
            tag: "ClientClosedError",
            code: "client.closed",
            reason: undefined,
            outcome: undefined,
            status: undefined,
            apiCode: undefined,
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })
        expect(errors.inspect(Cause.die(rateLimitOpErr))).toEqual({
            tag: "GuildOperationError",
            code: "guild.rateLimit",
            reason: "rateLimit",
            outcome: undefined,
            status: 429,
            apiCode: "rateLimited",
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })
        expect(errors.inspect(Cause.die(new Error("crash")))).toEqual({
            tag: undefined,
            code: undefined,
            reason: undefined,
            outcome: undefined,
            status: undefined,
            apiCode: undefined,
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })

        // Standalone helpers MUST continue ignoring Cause.die(sdkError)
        expect(errors.isNotFound(Cause.die(notFoundErr))).toBe(false)
        expect(errors.isMissingPermissions(Cause.die(missingPermErr))).toBe(false)
        expect(errors.isRateLimited(Cause.die(rateLimitOpErr))).toBe(false)
        expect(errors.status(Cause.die(rateLimitOpErr))).toBeUndefined()
        expect(errors.reason(Cause.die(rateLimitOpErr))).toBeUndefined()
        expect(errors.apiCode(Cause.die(rateLimitOpErr))).toBeUndefined()
        expect(errors.outcome(Cause.die(closedErr))).toBeUndefined()
        expect(errors.retryAfterMs(Cause.die(rateLimitOpErr))).toBeUndefined()
        expect(errors.requiredPermissions(Cause.die(missingPermErr))).toBeUndefined()
        expect(errors.isRetryable(Cause.die(rateLimitOpErr))).toBe(false)

        // Combined Fail(sdk) + Die(sdk) keeps Fail identity while marking isDefect: true
        const combined = Cause.fromReasons([Cause.makeFailReason(notFoundErr), Cause.makeDieReason(configErr)])
        expect(errors.inspect(combined)).toEqual({
            tag: "MessageOperationError",
            code: "message.notFound",
            reason: "notFound",
            outcome: undefined,
            status: 404,
            apiCode: "unknownResource",
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })
    })
})

describe("1008.1.0 ReactionEmojiInput compatibility with MessageReactionEmoji", () => {
    test("accepts MessageReactionEmoji nullable fields across parse, matches, key and encode", () => {
        const unicodeNullId: MessageReactionEmoji = { name: "⭐", id: null }
        const unicodeNullAnim: MessageReactionEmoji = { name: "⭐\ufe0f", id: null, animated: null }
        const unicodeFalseAnim: MessageReactionEmoji = { name: "⭐", id: null, animated: false }
        const customNullAnim: MessageReactionEmoji = { name: "party", id: "50", animated: null }
        const inputs: readonly ReactionEmojiInput[] = [
            unicodeNullId,
            unicodeNullAnim,
            unicodeFalseAnim,
            customNullAnim,
            { name: "party", id: "50", animated: undefined },
            { name: "👍", id: undefined, animated: undefined },
        ]

        expect(inputs.map((item) => reactions.parse(item))).toEqual([
            { kind: "unicode", name: "⭐" },
            { kind: "unicode", name: "⭐" },
            { kind: "unicode", name: "⭐" },
            { kind: "custom", name: "party", id: "50", animated: false },
            { kind: "custom", name: "party", id: "50", animated: false },
            { kind: "unicode", name: "👍" },
        ])
        expect(reactions.key(unicodeNullId)).toBe("unicode:⭐")
        expect(reactions.key(unicodeNullAnim)).toBe("unicode:⭐")
        expect(reactions.key(unicodeFalseAnim)).toBe("unicode:⭐")
        expect(reactions.key(customNullAnim)).toBe("custom:50")
        expect(reactions.matches(unicodeNullId, unicodeNullAnim)).toBe(true)
        expect(reactions.matches(unicodeFalseAnim, "⭐")).toBe(true)
        expect(reactions.matches(customNullAnim, "<a:other:50>")).toBe(true)
        expect(reactions.encode(unicodeNullId)).toBe(encodeURIComponent("⭐"))
        expect(reactions.encode(customNullAnim)).toBe(encodeURIComponent("party:50"))

        // Still rejects invalid Unicode animated: true, non-boolean animated and fake GuildEmoji with null id
        expect(reactions.parse({ name: "⭐", id: null, animated: true })).toBeUndefined()
        expect(reactions.parse({ name: "⭐", animated: true })).toBeUndefined()
        expect(reactions.parse({ name: "⭐", id: null, animated: "yes" as never })).toBeUndefined()
        expect(reactions.parse({ name: "party", id: "50", animated: "yes" as never })).toBeUndefined()
        expect(reactions.parse({ guildId: "100", name: "⭐", id: null, animated: false } as never)).toBeUndefined()
    })
})

describe("1008.1.0 auditLogChanges and decodeAuditLogEntry polish", () => {
    test("permissionDiff supports partial diff objects on permissions and permissions_diff plus separate deny delta", () => {
        const addedOnly = auditLogChanges.permissionDiff([
            { key: "permissions_diff", newValue: { added: ["MANAGE_GUILD"] } as never },
        ])
        expect(addedOnly).toEqual({
            added: ["ManageGuild"],
            removed: [],
            addedBits: Permissions.ManageGuild,
            removedBits: 0n,
        })
        expect(Object.hasOwn(addedOnly, "denied")).toBe(false)

        const removedOnlyOnPermissions = auditLogChanges.permissionDiff([
            { key: "permissions", newValue: { removed: ["KICK_MEMBERS", "BanMembers"] } as never },
        ])
        expect(removedOnlyOnPermissions).toEqual({
            added: [],
            removed: ["KickMembers", "BanMembers"],
            addedBits: 0n,
            removedBits: Permissions.KickMembers | Permissions.BanMembers,
        })
        expect(Object.hasOwn(removedOnlyOnPermissions, "denied")).toBe(false)

        const denyOnly = auditLogChanges.permissionDiff([
            { key: "deny", oldValue: "0", newValue: (Permissions.SendMessages | Permissions.AddReactions).toString() },
        ])
        const expectedDenied: AuditLogPermissionDiffDelta = {
            added: ["AddReactions", "SendMessages"],
            removed: [],
            addedBits: Permissions.SendMessages | Permissions.AddReactions,
            removedBits: 0n,
        }
        expect(denyOnly).toEqual({
            added: [],
            removed: [],
            addedBits: 0n,
            removedBits: 0n,
            denied: expectedDenied,
        })
        expect(Object.isFrozen(denyOnly.denied)).toBe(true)
        expect(Object.isFrozen(denyOnly.denied?.added)).toBe(true)
    })

    test("overwriteTarget normalizes case/whitespace, applies defaultType only when omitted, and decodeAuditLogEntry preserves role/member while ignoring empty strings", () => {
        const optsRole: AuditLogOverwriteTargetOptions = { defaultType: "role" }
        const makeOverwriteEntry = (extra: Partial<AuditLogEntry>): AuditLogEntry => ({
            id: "1",
            actionType: AuditLogActions.ChannelOverwriteUpdate,
            targetId: "500",
            ...extra,
        })

        expect(
            auditLogChanges.overwriteTarget(makeOverwriteEntry({ changes: [{ key: "type", newValue: "  ROLE  " }] })),
        ).toEqual({ id: "500", type: "role" })
        expect(
            auditLogChanges.overwriteTarget(makeOverwriteEntry({ changes: [{ key: "type", oldValue: "MEMBER" }] })),
        ).toEqual({ id: "500", type: "member" })
        expect(
            auditLogChanges.overwriteTarget(makeOverwriteEntry({ changes: [{ key: "type", newValue: " 1 " }] })),
        ).toEqual({ id: "500", type: "member" })
        expect(auditLogChanges.overwriteTarget(makeOverwriteEntry({}), optsRole)).toEqual({ id: "500", type: "role" })
        expect(
            auditLogChanges.overwriteTarget(
                makeOverwriteEntry({ changes: [{ key: "type", newValue: "1" }] }),
                optsRole,
            ),
        ).toEqual({ id: "500", type: "member" })
        // Explicit unrecognized type does not silently fall back to defaultType
        expect(auditLogChanges.overwriteTarget(makeOverwriteEntry({ options: { type: 9 } }), optsRole)).toBeUndefined()

        // decodeAuditLogEntry guards "" (never turns into 0) and maps "role"/"member" strings instead of dropping via NaN
        const emptyTypeDecoded = decodeAuditLogEntry({
            id: "10",
            action_type: AuditLogActions.ChannelOverwriteCreate,
            target_id: "500",
            options: { id: "500", type: "   ", count: "" },
        })
        expect(emptyTypeDecoded?.options).toEqual({ id: "500", count: 0 })
        expect(auditLogChanges.overwriteTarget(emptyTypeDecoded!)).toBeUndefined()
        expect(auditLogChanges.overwriteTarget(emptyTypeDecoded!, { defaultType: "member" })).toEqual({
            id: "500",
            type: "member",
        })

        const roleTypeDecoded = decodeAuditLogEntry({
            id: "11",
            action_type: AuditLogActions.ChannelOverwriteCreate,
            target_id: "500",
            options: { id: "500", type: "ROLE" },
        })
        expect(roleTypeDecoded?.options).toEqual({ id: "500", type: 0 })
        expect(auditLogChanges.overwriteTarget(roleTypeDecoded!)).toEqual({ id: "500", type: "role" })

        const memberTypeDecoded = decodeAuditLogEntry({
            id: "12",
            action_type: AuditLogActions.ChannelOverwriteCreate,
            target_id: "501",
            options: { id: "501", type: " member " },
        })
        expect(memberTypeDecoded?.options).toEqual({ id: "501", type: 1 })
        expect(auditLogChanges.overwriteTarget(memberTypeDecoded!)).toEqual({ id: "501", type: "member" })

        // Partial permission diff objects decode on wire entries while untrusted objects still fail
        const partialDecoded = decodeAuditLogEntry({
            id: "13",
            action_type: AuditLogActions.RoleUpdate,
            changes: [{ key: "permissions", new_value: { added: ["MANAGE_ROLES"] } }],
        })
        expect(partialDecoded?.changes).toEqual([
            { key: "permissions", newValue: { added: ["MANAGE_ROLES"], removed: [] } },
        ])
        expect(
            decodeAuditLogEntry({
                id: "14",
                action_type: AuditLogActions.RoleUpdate,
                changes: [{ key: "permissions", new_value: { untrusted: true } }],
            }),
        ).toBeUndefined()
        // Huge digit strings on options.type clamp to -1 instead of overflowing to Infinity
        const hugeTypeDecoded = decodeAuditLogEntry({
            id: "15",
            action_type: AuditLogActions.ChannelOverwriteCreate,
            target_id: "502",
            options: { id: "502", type: "9".repeat(400) },
        })
        expect(hugeTypeDecoded?.options).toEqual({ id: "502", type: -1 })
        expect(auditLogChanges.overwriteTarget(hugeTypeDecoded!, { defaultType: "role" })).toBeUndefined()
    })
})

describe("1008.1.0 syncReactions continueOnError and fetchChannelsBatch fallbackToIndividual", () => {
    test("syncReactions and syncReactionsEffect attach failed only when continueOnError is true and honor fetch/abort failures", async () => {
        const unknownErr = new MessageOperationError({
            operation: "addReaction",
            reason: "network",
            outcome: "unknown",
        })
        const fetchErr = new MessageOperationError({
            operation: "fetch",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
        })

        // Without continueOnError, failed property is omitted
        const plain = await syncReactions(
            { messages: { addReaction: () => okAsync(undefined) } },
            channelId,
            "600",
            ["👍"],
            { existing: [] },
        )
        expect(plain.isOk()).toBe(true)
        if (plain.isOk()) expect(Object.hasOwn(plain.value, "failed")).toBe(false)

        // With continueOnError: true and zero failures, failed is a frozen empty array
        const cleanContinue = await syncReactions(
            { messages: { addReaction: () => okAsync(undefined) } },
            channelId,
            "600",
            ["👍"],
            { existing: [], continueOnError: true },
        )
        expect(cleanContinue.isOk()).toBe(true)
        if (cleanContinue.isOk()) {
            expect(cleanContinue.value.failed).toEqual([])
            expect(Object.isFrozen(cleanContinue.value.failed)).toBe(true)
        }

        // Unknown outcome failure preserves echo token while continuing under continueOnError
        const suppressor = createEchoSuppressor()
        const unknownContinue = await syncReactions(
            {
                users: { getSelf: () => ({ id: botUserId }) },
                messages: {
                    addReaction: (_target, emoji) => (emoji === "🔥" ? errAsync(unknownErr) : okAsync(undefined)),
                },
            },
            channelId,
            "601",
            ["🔥", "✅"],
            { existing: [], continueOnError: true, echoSuppressor: suppressor },
        )
        expect(unknownContinue.isOk()).toBe(true)
        if (unknownContinue.isOk()) {
            const failures: readonly SyncReactionFailure<MessageOperationError>[] = unknownContinue.value.failed ?? []
            expect(failures).toEqual([{ key: "unicode:🔥", action: "add", error: unknownErr }])
            expect(unknownContinue.value.added).toEqual(["unicode:✅"])
        }
        expect(suppressor.peek(reactionEchoKey(channelId, "601", botUserId, "🔥")!)).toBe(1)

        // Initial messages.fetch failure still aborts immediately even with continueOnError: true
        const fetchFail = await syncReactions(
            {
                messages: {
                    fetch: () => errAsync(fetchErr),
                    addReaction: () => okAsync(undefined),
                },
            },
            channelId,
            "602",
            ["✅"],
            { continueOnError: true },
        )
        expect(fetchFail.isErr() && fetchFail.error === fetchErr).toBe(true)

        // Effect interruption aborts immediately under continueOnError: true
        const effectCalls: string[] = []
        const interruptExit = await Effect.runPromiseExit(
            syncReactionsEffect(
                {
                    messages: {
                        addReaction: (_target, emoji) =>
                            Effect.suspend(() => {
                                effectCalls.push(String(emoji))
                                return Effect.interrupt
                            }),
                    },
                },
                channelId,
                "603",
                ["✅", "🔥"],
                { existing: [], continueOnError: true },
            ),
        )
        expect(Exit.isFailure(interruptExit) && Cause.hasInterruptsOnly(interruptExit.cause)).toBe(true)
        expect(effectCalls).toEqual(["✅"])

        // Invalid continueOnError returns ConfigurationError
        const badOpt = await syncReactions(
            { messages: { addReaction: () => okAsync(undefined) } },
            channelId,
            "604",
            ["✅"],
            { existing: [], continueOnError: "yes" as never },
        )
        expect(badOpt.isErr() && badOpt.error instanceof ConfigurationError).toBe(true)

        // SdkDefect aborts immediately even when continueOnError is true (both returned Err and rejected Promise)
        const defectCalls: string[] = []
        const defectErr = new SdkDefect("addReaction")
        const defectRes = await syncReactions(
            {
                messages: {
                    addReaction: (_target, emoji) => {
                        defectCalls.push(String(emoji))
                        return Promise.reject(defectErr)
                    },
                },
            },
            channelId,
            "605",
            ["🔥", "✅"],
            { existing: [], continueOnError: true },
        )
        expect(defectRes.isErr() && Object.is(defectRes.error, defectErr)).toBe(true)
        expect(defectCalls).toEqual(["🔥"])

        // Rate-limit (429) aborts immediately even when continueOnError is true
        const rateLimitCalls: string[] = []
        const rateLimitedReaction = new MessageOperationError({
            operation: "addReaction",
            reason: "rateLimit",
            outcome: "rejected",
            status: 429,
            retryAfterMs: 1_000,
        })
        const rlReactionRes = await syncReactions(
            {
                messages: {
                    addReaction: (_target, emoji) => {
                        rateLimitCalls.push(String(emoji))
                        return errAsync(rateLimitedReaction)
                    },
                },
            },
            channelId,
            "606",
            ["🔥", "✅"],
            { existing: [], continueOnError: true },
        )
        expect(rlReactionRes.isErr() && rlReactionRes.error === rateLimitedReaction).toBe(true)
        expect(rateLimitCalls).toEqual(["🔥"])
    })

    test("fetchChannelsBatch and fetchChannelsBatchEffect validate fallbackToIndividual and abort on Effect interruption", async () => {
        const client: ChannelsBatchClient<ChannelOperationError> = {
            channels: {
                fetchAll: () => okAsync([]),
                fetch: (id) => okAsync(makeTextChannel(id)),
            },
        }
        const badDefault = await fetchChannelsBatch(client, guildId, ["301", "302"], {
            fallbackToIndividual: "no" as never,
        })
        expect(badDefault.isErr() && badDefault.error instanceof ConfigurationError).toBe(true)

        const effectClient: ChannelsBatchEffectClient<ChannelOperationError> = {
            channels: {
                fetchAll: () => Effect.interrupt,
                fetch: () => Effect.die(new Error("must not run fallback on interruption")),
            },
        }
        const interrupted = await Effect.runPromiseExit(fetchChannelsBatchEffect(effectClient, guildId, ["301", "302"]))
        expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true)

        const badEffect = await Effect.runPromiseExit(
            fetchChannelsBatchEffect(
                {
                    channels: {
                        fetchAll: () => Effect.succeed([]),
                        fetch: (id) => Effect.succeed(makeTextChannel(id)),
                    },
                },
                guildId,
                ["301", "302"],
                { fallbackToIndividual: 1 as never },
            ),
        )
        expect(Exit.isFailure(badEffect)).toBe(true)
        if (Exit.isFailure(badEffect)) {
            expect(Cause.hasDies(badEffect.cause)).toBe(false)
            expect(Cause.squash(badEffect.cause)).toBeInstanceOf(ConfigurationError)
        }

        // Rate-limit (429) and SdkDefect on fetchAll abort immediately instead of fanning out per-ID fetches
        let rateLimitFallbackCalls = 0
        const rateLimited = new ChannelOperationError({
            operation: "channels.fetchAll",
            reason: "rateLimit",
            outcome: "rejected",
            status: 429,
            retryAfterMs: 1_000,
        })
        const rlDefault = await fetchChannelsBatch(
            {
                channels: {
                    fetchAll: () => errAsync(rateLimited),
                    fetch: (id) => {
                        rateLimitFallbackCalls += 1
                        return okAsync(makeTextChannel(id))
                    },
                },
            },
            guildId,
            ["301", "302", "303"],
        )
        expect(rlDefault.isErr() && rlDefault.error === rateLimited).toBe(true)
        expect(rateLimitFallbackCalls).toBe(0)

        const rlEffect = await Effect.runPromiseExit(
            fetchChannelsBatchEffect(
                {
                    channels: {
                        fetchAll: () => Effect.fail(rateLimited),
                        fetch: () => Effect.die(new Error("must not fan out after 429")),
                    },
                },
                guildId,
                ["301", "302", "303"],
            ),
        )
        expect(Exit.isFailure(rlEffect) && Cause.squash(rlEffect.cause) === rateLimited).toBe(true)

        const batchDefect = new SdkDefect("channels.fetchAll")
        const defectDefault = await fetchChannelsBatch(
            {
                channels: {
                    fetchAll: () => Promise.reject(batchDefect),
                    fetch: () => {
                        rateLimitFallbackCalls += 1
                        return okAsync(makeTextChannel("301"))
                    },
                },
            },
            guildId,
            ["301", "302"],
        )
        expect(defectDefault.isErr() && Object.is(defectDefault.error, batchDefect)).toBe(true)
        expect(rateLimitFallbackCalls).toBe(0)
    })
})

describe("1008.1.0 /effect/testing waitForHandled and fixture nextId preservation", () => {
    test("waitForHandled dies with ConfigurationError on bad event/options and ClientClosedError on shutdown", async () => {
        const exits = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient()
                    yield* test.ready()

                    // Invalid event name or options die when executed without throwing synchronously on build
                    const badEventEffect = test.waitForHandled("notARealEvent" as never)
                    const badFilterEffect = test.waitForHandled("messageCreate", { filter: 42 as never })
                    const badTimeoutEffect = test.waitForHandled("messageCreate", { timeoutMs: 0 })

                    const badEventExit = yield* Effect.exit(badEventEffect)
                    const badFilterExit = yield* Effect.exit(badFilterEffect)
                    const badTimeoutExit = yield* Effect.exit(badTimeoutEffect)

                    // Timeout fails with typed TestTimeoutError and allows re-execution afterward
                    const reusable = test.waitForHandled("messageCreate", {
                        filter: (message) => message.content === "second-try",
                        timeoutMs: 150,
                    })
                    const timedOutExit = yield* Effect.exit(reusable)
                    const retryFiber = yield* Effect.forkScoped(reusable)
                    yield* Effect.yieldNow
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "second-try" }))
                    const retryMatched = yield* Fiber.join(retryFiber)

                    // Shutdown kills pending waiter fiber with ClientClosedError
                    const pendingWait = test.waitForHandled("messageCreate")
                    const pendingFiber = yield* Effect.forkScoped(pendingWait)
                    const unusedWait = test.waitForHandled("messageCreate")
                    yield* test.shutdown()
                    const pendingExit = yield* Effect.exit(Fiber.join(pendingFiber))
                    const unusedAfterShutdownExit = yield* Effect.exit(unusedWait)

                    return {
                        badEventExit,
                        badFilterExit,
                        badTimeoutExit,
                        timedOutExit,
                        retryContent: retryMatched.content,
                        pendingExit,
                        unusedAfterShutdownExit,
                    }
                }),
            ),
        )

        for (const bad of [exits.badEventExit, exits.badFilterExit, exits.badTimeoutExit]) {
            expect(Exit.isFailure(bad)).toBe(true)
            if (Exit.isFailure(bad)) expect(Cause.squash(bad.cause)).toBeInstanceOf(ConfigurationError)
        }
        expect(Exit.isFailure(exits.timedOutExit)).toBe(true)
        if (Exit.isFailure(exits.timedOutExit)) {
            expect(Cause.squash(exits.timedOutExit.cause)).toBeInstanceOf(EffectTestTimeoutError)
        }
        expect(exits.retryContent).toBe("second-try")
        for (const closed of [exits.pendingExit, exits.unusedAfterShutdownExit]) {
            expect(Exit.isFailure(closed)).toBe(true)
            if (Exit.isFailure(closed)) expect(Cause.squash(closed.cause)).toBeInstanceOf(ClientClosedError)
        }
    })

    test("waitForHandled settles only after slow handlers finish in sequential emit-then-yield flow", async () => {
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const completed = yield* Ref.make(false)
                    const test = yield* createNativeTestClient()
                    yield* test.client.on("messageCreate", () =>
                        Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25))).pipe(
                            Effect.andThen(Ref.set(completed, true)),
                        ),
                    )
                    yield* test.ready()
                    const wait = test.waitForHandled("messageCreate")
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "sequential" }))
                    const msg = yield* wait
                    return { content: msg.content, done: yield* Ref.get(completed) }
                }),
            ),
        )
        expect(result).toEqual({ content: "sequential", done: true })
    })

    test("waitForHandled handles >256 event bursts without eviction, overflow drops or sync filter leaks", async () => {
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient()
                    yield* test.ready()

                    const afterBurst = test.waitForHandled("messageCreate", {
                        filter: (message) => message.content === "target-first",
                        timeoutMs: 200,
                    })
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "target-first" }))
                    for (let index = 0; index < 300; index += 1) {
                        yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: `post-noise-${index}` }))
                    }
                    const first = yield* afterBurst

                    const beforeBurst = test.waitForHandled("messageCreate", {
                        filter: (message) => message.content === "target-last",
                        timeoutMs: 200,
                    })
                    for (let index = 0; index < 300; index += 1) {
                        yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: `pre-noise-${index}` }))
                    }
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "target-last" }))
                    const last = yield* beforeBurst

                    const throwing = test.waitForHandled("messageCreate", {
                        filter: () => {
                            throw new Error("filter boom")
                        },
                        timeoutMs: 200,
                    })
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "trigger-throw" }))
                    const throwExit = yield* Effect.exit(throwing)
                    const diagnostics = test.client.diagnostics()

                    return {
                        first: first.content,
                        last: last.content,
                        throwMessage: Exit.isFailure(throwExit)
                            ? (Cause.squash(throwExit.cause) as Error).message
                            : undefined,
                        subscriptions: diagnostics.events.subscriptions,
                        overflowDrops: diagnostics.counters.eventsDropped.overflow,
                    }
                }),
            ),
        )
        expect(result).toEqual({
            first: "target-first",
            last: "target-last",
            throwMessage: "filter boom",
            subscriptions: 0,
            overflowDrops: 0,
        })
    })

    test("wire and model fixtures do not consume nextId when explicit IDs are passed, and attachment URLs use resolved id", () => {
        const baseline = createFixtures()
        const firstGenerated = baseline.nextId()

        const wireSet = createFixtures()
        expect(wireSet.thread({ id: "1001" }).id).toBe("1001")
        expect(wireSet.forumChannel({ id: "1002" }).id).toBe("1002")
        expect(wireSet.role({ id: "1003" }).id).toBe("1003")
        expect(wireSet.message({ id: "1004" }).id).toBe("1004")
        expect(wireSet.dmChannel({ id: "1005" }).id).toBe("1005")
        expect(wireSet.auditLogEntry({ id: "1006" }).id).toBe("1006")
        expect(wireSet.stageInstance({ id: "1007" }).id).toBe("1007")
        const explicitAttachment = wireSet.attachment({ id: "1008" })
        expect(explicitAttachment.id).toBe("1008")
        expect(explicitAttachment.url).toBe(
            `https://fluxerusercontent.com/attachments/${wireSet.ids.channel}/1008/fixture.txt`,
        )
        expect(explicitAttachment.proxy_url).toBe(
            `https://fluxerusercontent.com/attachments/${wireSet.ids.channel}/1008/fixture.txt`,
        )
        expect(wireSet.reactionAdd({ message_id: "1009" }).message_id).toBe("1009")
        expect(wireSet.guildCreate().id).toBe(wireSet.ids.guild)
        // None of the explicit-ID calls above should have consumed nextId()
        expect(wireSet.nextId()).toBe(firstGenerated)

        // Model fixtures also preserve nextId() when id is supplied
        const models = createModelFixtures()
        expect(models.thread({ id: "2001" }).id).toBe("2001")
        expect(models.thread({ type: 12, id: "2002" }).id).toBe("2002")
        expect(models.role({ id: "2003" }).id).toBe("2003")
        expect(models.message({ id: "2004" }).id).toBe("2004")
        expect(models.nextId()).toBe(firstGenerated)
    })
})
