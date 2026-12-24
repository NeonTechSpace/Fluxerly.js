import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { errAsync, okAsync } from "neverthrow"
import { describe, expect, test } from "vitest"
import type { Client as DefaultClient } from "../../src/index.js"
import type { Client as EffectClient } from "../../src/effect.js"
import { apiErrorDetail } from "../../src/api-errors.js"
import { builders } from "../../src/builders.js"
import type { EmbedInput } from "../../src/embeds.js"
import { ApplicationError, CancelledError, ClientClosedError, ConfigurationError } from "../../src/errors.js"
import { MessageError, MessageOperationError } from "../../src/message-errors.js"
import type { Message } from "../../src/messages.js"
import {
    createEchoSuppressor,
    createReactionActionBar,
    createReactionRadio,
    reactionEchoKey,
    syncPanel,
    syncPanelEffect,
    syncReactions,
    syncReactionsEffect,
    type PanelClient,
    type PanelEffectClient,
    type ReactionEventClient,
    type ReactionSyncClient,
} from "../../src/panels.js"
import type { MessageReaction, MessageReactionBatch, ReactionEmojiInput } from "../../src/reactions.js"

const channelId = "1000"
const botUserId = "2000"
const memberUserId = "3000"

function makeMessage(id: string, overrides?: Partial<Message>): Message {
    return Object.freeze({
        id,
        channelId,
        content: "Panel body",
        embeds: Object.freeze([]),
        attachments: Object.freeze([]),
        stickers: Object.freeze([]),
        author: Object.freeze({ id: botUserId, username: "panelbot", isBot: true }),
        ...overrides,
    })
}

function makeReaction(messageId: string, emoji: MessageReaction["emoji"], userId = memberUserId): MessageReaction {
    return Object.freeze({
        id: messageId,
        channelId,
        userId,
        emoji: Object.freeze(emoji),
    })
}

describe("panels subpath", () => {
    test("createEchoSuppressor tracks TTL, reference counts and maxEntries eviction", () => {
        let now = 1_000
        const suppressor = createEchoSuppressor({ ttlMs: 500, maxEntries: 2, now: () => now })

        suppressor.expect("a", 2)
        expect(suppressor.peek("a")).toBe(2)
        expect(suppressor.consume("a")).toBe(true)
        expect(suppressor.peek("a")).toBe(1)
        expect(suppressor.consume("a")).toBe(true)
        expect(suppressor.consume("a")).toBe(false)

        // Evicts oldest key when maxEntries is exceeded
        suppressor.expect("k1")
        suppressor.expect("k2")
        suppressor.expect("k3")
        expect(suppressor.size()).toBe(2)
        expect(suppressor.consume("k1")).toBe(false)
        expect(suppressor.consume("k2")).toBe(true)

        // Expires after ttlMs
        now += 600
        expect(suppressor.consume("k3")).toBe(false)
        expect(suppressor.size()).toBe(0)

        suppressor.expect("k4")
        suppressor.clear()
        expect(suppressor.size()).toBe(0)

        expect(() => suppressor.expect("")).toThrow(ConfigurationError)
    })

    test("syncReactions normalizes Unicode/custom emojis, preserves order and removes stale bot reactions", async () => {
        const added: ReactionEmojiInput[] = []
        const removed: ReactionEmojiInput[] = []
        const suppressor = createEchoSuppressor()

        const client: ReactionSyncClient<MessageOperationError> = {
            users: { getSelf: () => ({ id: botUserId }) },
            messages: {
                fetch: () =>
                    okAsync(
                        makeMessage("5000", {
                            reactions: Object.freeze([
                                // Unicode summary from Fluxer uses id: null and no variation selector
                                { emoji: { name: "⭐", id: null }, count: 1, me: true },
                                { emoji: { name: "stale", id: "9001" }, count: 1, me: true },
                                // User-only reaction (me: false) must never be touched
                                { emoji: { name: "🎉", id: null }, count: 3, me: false },
                            ]),
                        }),
                    ),
                addReaction: (_target, emoji) => {
                    added.push(emoji)
                    return okAsync(undefined)
                },
                removeReaction: (_target, emoji) => {
                    removed.push(emoji)
                    return okAsync(undefined)
                },
            },
        }

        const res = await syncReactions(client, channelId, "5000", ["⭐\ufe0f", "🔥", "<:party:9002>"], {
            removeStale: true,
            echoSuppressor: suppressor,
        })

        expect(res.isOk()).toBe(true)
        if (res.isOk()) {
            expect(res.value.existing).toEqual(["unicode:⭐"])
            expect(res.value.added).toEqual(["unicode:🔥", "custom:9002"])
            expect(res.value.removed).toEqual(["custom:9001"])
        }
        expect(added).toEqual(["🔥", { name: "party", id: "9002", animated: false }])
        expect(removed).toEqual([{ name: "stale", id: "9001" }])
        expect(suppressor.consume(reactionEchoKey(channelId, "5000", botUserId, "🔥")!)).toBe(true)
        expect(suppressor.consume(reactionEchoKey(channelId, "5000", botUserId, "<:stale:9001>")!)).toBe(true)
    })

    test("syncReactionsEffect runs cleanly against an Effect client", async () => {
        const added: ReactionEmojiInput[] = []
        const effectClient = {
            users: { getSelf: () => Effect.succeed({ id: botUserId }) },
            messages: {
                fetch: () => okAsync(undefined) as never,
                addReaction: (_target: unknown, emoji: ReactionEmojiInput) => {
                    added.push(emoji)
                    return Effect.void
                },
            },
        }
        const res = await Effect.runPromise(
            syncReactionsEffect(effectClient, channelId, "5000", ["✅", "❌"], { existing: [] }),
        )
        expect(res.added).toEqual(["unicode:✅", "unicode:❌"])
        expect(added).toEqual(["✅", "❌"])
    })

    test("syncPanel edits existing, reposts only on confirmed UNKNOWN_MESSAGE and never duplicates unknown outcomes", async () => {
        let storedId: string | null = "5001"
        const calls: string[] = []
        let editResult: () => ReturnType<PanelClient<Message, MessageError | MessageOperationError>["messages"]["edit"]>
        let sendResult: () => ReturnType<PanelClient<Message, MessageError | MessageOperationError>["messages"]["send"]>
        let history: readonly Message[] = []

        const client: PanelClient<Message, MessageError | MessageOperationError> = {
            messages: {
                send: (_ch, _input) => {
                    calls.push("send")
                    return sendResult()
                },
                edit: (target) => {
                    calls.push(`edit:${target.id}`)
                    return editResult()
                },
                fetchHistory: () => {
                    calls.push("fetchHistory")
                    return okAsync(history)
                },
                addReaction: (_target, emoji) => {
                    calls.push(`react:${typeof emoji === "string" ? emoji : emoji.name}`)
                    return okAsync(undefined)
                },
            },
        }

        // 1. Confirmed UNKNOWN_MESSAGE 404 triggers repost and persists new ID
        editResult = () =>
            errAsync(
                new MessageOperationError({
                    operation: "edit",
                    reason: "notFound",
                    outcome: "rejected",
                    status: 404,
                    apiError: apiErrorDetail({ code: "UNKNOWN_MESSAGE" }),
                }),
            )
        sendResult = () => okAsync(makeMessage("5002", { content: "Fresh panel" }))

        const reposted = await syncPanel(client, {
            channelId,
            loadMessageId: () => storedId,
            saveMessageId: (id) => {
                storedId = id
            },
            desired: builders.message().content("Fresh panel"),
            reactions: ["👍"],
        })
        expect(reposted.isOk()).toBe(true)
        if (reposted.isOk()) {
            expect(reposted.value.action).toBe("reposted")
            expect(reposted.value.message.id).toBe("5002")
            expect(reposted.value.reactions?.added).toEqual(["unicode:👍"])
        }
        expect(storedId).toBe("5002")
        expect(calls).toEqual(["edit:5001", "send", "react:👍"])

        // 2. Unknown outcome on edit with NO match in history MUST NOT repost!
        calls.length = 0
        history = []
        editResult = () =>
            errAsync(
                new MessageOperationError({
                    operation: "edit",
                    reason: "network",
                    outcome: "unknown",
                }),
            )
        const uncertain = await syncPanel(client, {
            channelId,
            loadMessageId: () => storedId,
            saveMessageId: (id) => {
                storedId = id
            },
            desired: "Updated panel",
            matchUncertain: (msg) => msg.content === "Updated panel",
        })
        expect(uncertain.isErr()).toBe(true)
        expect(calls).toEqual(["edit:5002", "fetchHistory"])

        // 3. Unknown outcome on send recovers existing message via matchUncertain without sending again
        calls.length = 0
        storedId = null
        sendResult = () =>
            errAsync(
                new MessageError({
                    reason: "timeout",
                    outcome: "unknown",
                }),
            )
        history = [makeMessage("5003", { content: "Recovered panel" })]
        const recovered = await syncPanel(client, {
            channelId,
            loadMessageId: () => storedId,
            saveMessageId: (id) => {
                storedId = id
            },
            desired: "Recovered panel",
            matchUncertain: (msg) => msg.content === "Recovered panel",
            reactions: ["✅"],
        })
        expect(recovered.isOk()).toBe(true)
        if (recovered.isOk()) {
            expect(recovered.value.action).toBe("recovered")
            expect(recovered.value.message.id).toBe("5003")
        }
        expect(storedId).toBe("5003")
        expect(calls).toEqual(["send", "fetchHistory", "react:✅"])

        // 4. 404 UNKNOWN_CHANNEL is NOT UNKNOWN_MESSAGE and must NOT attempt to repost
        calls.length = 0
        editResult = () =>
            errAsync(
                new MessageOperationError({
                    operation: "edit",
                    reason: "notFound",
                    outcome: "rejected",
                    status: 404,
                    apiError: apiErrorDetail({ code: "UNKNOWN_CHANNEL" }),
                }),
            )
        const wrongNotFound = await syncPanel(client, {
            channelId,
            loadMessageId: () => "5003",
            saveMessageId: (id) => {
                storedId = id
            },
            desired: "Updated",
        })
        expect(wrongNotFound.isErr()).toBe(true)
        expect(calls).toEqual(["edit:5003"])
    })

    test("syncPanelEffect edits an existing panel on an Effect client", async () => {
        let savedId = "6001"
        const effectClient: PanelEffectClient<Message, MessageOperationError> = {
            messages: {
                send: () => Effect.succeed(makeMessage("6002")),
                edit: (target, input) =>
                    Effect.succeed(
                        makeMessage(target.id, {
                            content: typeof input === "string" ? input : (input.content ?? ""),
                            reactions: [],
                        }),
                    ),
                addReaction: () => Effect.void,
            },
        }
        const result = await Effect.runPromise(
            syncPanelEffect(effectClient, {
                channelId,
                loadMessageId: () => savedId,
                saveMessageId: (id) => {
                    savedId = id
                },
                desired: "Effect panel",
                reactions: ["🎯"],
            }),
        )
        expect(result.action).toBe("edited")
        expect(result.message.content).toBe("Effect panel")
        expect(result.reactions?.added).toEqual(["unicode:🎯"])
    })

    test("createReactionActionBar dispatches normalized actions, removes user reactions and suppresses self-echo", async () => {
        const order: string[] = []
        const removed: { readonly userId: string; readonly emoji: ReactionEmojiInput }[] = []
        const handlers = new Map<string, (payload: unknown) => unknown>()
        let closedCount = 0

        const client = {
            users: { getSelf: () => ({ id: botUserId }) },
            messages: {
                removeUserReaction: (_target: unknown, emoji: ReactionEmojiInput, userId: string) => {
                    order.push("remove")
                    removed.push({ userId, emoji })
                    return okAsync(undefined)
                },
            },
            on(event: string, handler: (payload: unknown) => unknown) {
                handlers.set(event, handler)
                return {
                    close() {
                        closedCount++
                    },
                }
            },
        }

        const bar = createReactionActionBar({
            client,
            channelId,
            messageId: "7001",
            actions: {
                "🔄\ufe0f": () => {
                    order.push("action:refresh")
                },
            },
        })

        // Bot's own reaction is ignored
        const ignoredBot = await bar.handle(makeReaction("7001", { name: "🔄" }, botUserId))
        expect(ignoredBot.handled).toBe(false)

        // User reaction with normalized Unicode variant triggers action, then removes user reaction with echo token
        const outcome = await bar.handle(makeReaction("7001", { name: "🔄" }, memberUserId))
        expect(outcome).toEqual({ handled: true, matchedKey: "unicode:🔄", removed: true })
        expect(order).toEqual(["action:refresh", "remove"])
        expect(removed).toEqual([{ userId: memberUserId, emoji: "🔄" }])

        // Resulting messageReactionRemove is identified as a self-echo exactly once
        expect(bar.isSelfEcho(makeReaction("7001", { name: "🔄\ufe0f" }, memberUserId))).toBe(true)
        expect(bar.isSelfEcho(makeReaction("7001", { name: "🔄" }, memberUserId))).toBe(false)

        // Attach + batch dispatch + dispose
        const handle = bar.attach(client as unknown as ReactionEventClient)
        const batch: MessageReactionBatch = {
            id: "7001",
            channelId,
            reactions: [{ userId: memberUserId, emoji: { name: "🔄" } }],
        }
        await handlers.get("messageReactionAddMany")!(batch)
        expect(order).toEqual(["action:refresh", "remove", "action:refresh", "remove"])
        handle.close()
        expect(closedCount).toBe(2)
    })

    test("createReactionRadio clears conflicting choices and enforces canSelect guard with echo suppression", async () => {
        const removed: { readonly userId: string; readonly emoji: ReactionEmojiInput }[] = []
        const selectedValues: string[] = []
        let allowSelection = true

        const radio = createReactionRadio({
            client: {
                users: { getSelf: () => ({ id: botUserId }) },
                messages: {
                    removeUserReaction: (_target, emoji, userId) => {
                        removed.push({ userId, emoji })
                        return okAsync(undefined)
                    },
                },
            },
            channelId,
            messageId: "8001",
            options: [
                { emoji: "1️⃣", value: "one" },
                { emoji: "2️⃣", value: "two" },
                { emoji: "<:three:9003>", value: "three" },
            ],
            canSelect: () => allowSelection,
            onSelect: (_reaction, choice) => {
                selectedValues.push(choice.value)
            },
        })

        // Accepted choice removes the two other options with echo tokens
        const accepted = await radio.handle(makeReaction("8001", { name: "2️⃣" }, memberUserId))
        expect(accepted.handled).toBe(true)
        expect(accepted.accepted).toBe(true)
        expect(accepted.selectedValue).toBe("two")
        expect(accepted.removedKeys).toEqual(["unicode:1️⃣".replaceAll("\ufe0f", ""), "custom:9003"])
        expect(selectedValues).toEqual(["two"])
        expect(radio.isSelfEcho(makeReaction("8001", { name: "1️⃣" }, memberUserId))).toBe(true)
        expect(radio.isSelfEcho(makeReaction("8001", { name: "three", id: "9003" }, memberUserId))).toBe(true)

        // Rejected choice by canSelect removes only the newly added reaction and does not call onSelect
        removed.length = 0
        allowSelection = false
        const denied = await radio.handle(makeReaction("8001", { name: "three", id: "9003" }, memberUserId))
        expect(denied.handled).toBe(true)
        expect(denied.accepted).toBe(false)
        expect(denied.removedKeys).toEqual(["custom:9003"])
        expect(selectedValues).toEqual(["two"])
        expect(radio.isSelfEcho(makeReaction("8001", { name: "three", id: "9003" }, memberUserId))).toBe(true)
    })

    test("createEchoSuppressor uses bounded run-length buckets and expires cleanly across backwards NTP clock jumps", () => {
        let clock = 10_000
        const suppressor = createEchoSuppressor({ ttlMs: 500, maxEntries: 4, now: () => clock })

        // Run-length storage handles large counts in O(1) and enforces per-key token cap
        suppressor.expect("bulk", 1_000_000)
        expect(suppressor.peek("bulk")).toBe(1_000_000)
        expect(suppressor.consume("bulk")).toBe(true)
        expect(suppressor.peek("bulk")).toBe(999_999)
        suppressor.expect("bulk", 500)
        expect(suppressor.peek("bulk")).toBe(1_000_000)
        suppressor.clear()

        // Per-key bucket cap evicts oldest distinct timestamp buckets
        for (let step = 0; step < 300; step++) {
            clock += 1
            suppressor.expect("manyBuckets", 1)
        }
        expect(suppressor.peek("manyBuckets")).toBe(256)
        suppressor.clear()

        // Backwards NTP jump never traps earlier buckets or stalls expiry
        clock = 50_000
        suppressor.expect("a")
        clock = 1_000
        suppressor.expect("b")
        expect(suppressor.peek("a")).toBe(1)
        expect(suppressor.peek("b")).toBe(1)
        clock = 1_600
        expect(suppressor.peek("a")).toBe(0)
        expect(suppressor.peek("b")).toBe(0)
        expect(suppressor.size()).toBe(0)
    })

    test("syncReactionsEffect and syncPanelEffect fail with typed ConfigurationError instead of dying, and null desired returns ConfigurationError", async () => {
        const effectClient: PanelEffectClient<Message, MessageOperationError> = {
            messages: {
                send: () => Effect.succeed(makeMessage("6100")),
                edit: () => Effect.succeed(makeMessage("6100")),
                addReaction: () => Effect.void,
            },
        }

        const badEmojiExit = await Effect.runPromiseExit(syncReactionsEffect(effectClient, channelId, "5000", [""]))
        expect(Exit.isFailure(badEmojiExit)).toBe(true)
        if (Exit.isFailure(badEmojiExit)) {
            expect(Cause.hasDies(badEmojiExit.cause)).toBe(false)
            expect(Cause.squash(badEmojiExit.cause)).toBeInstanceOf(ConfigurationError)
        }

        const badDesiredEffectExit = await Effect.runPromiseExit(
            syncPanelEffect(effectClient, {
                channelId,
                loadMessageId: () => null,
                saveMessageId: () => undefined,
                desired: null as never,
            }),
        )
        expect(Exit.isFailure(badDesiredEffectExit)).toBe(true)
        if (Exit.isFailure(badDesiredEffectExit)) {
            expect(Cause.hasDies(badDesiredEffectExit.cause)).toBe(false)
            expect(Cause.squash(badDesiredEffectExit.cause)).toBeInstanceOf(ConfigurationError)
        }

        const defaultClient: PanelClient<Message, MessageOperationError> = {
            messages: {
                send: () => okAsync(makeMessage("6100")),
                edit: () => okAsync(makeMessage("6100")),
                addReaction: () => okAsync(undefined),
            },
        }
        const nullDesiredRes = await syncPanel(defaultClient, {
            channelId,
            loadMessageId: () => null,
            saveMessageId: () => undefined,
            desired: null as never,
        })
        expect(nullDesiredRes.isErr() && nullDesiredRes.error instanceof ConfigurationError).toBe(true)

        const undefinedDesiredRes = await syncPanel(defaultClient, {
            channelId,
            loadMessageId: () => null,
            saveMessageId: () => undefined,
            desired: undefined as never,
        })
        expect(undefinedDesiredRes.isErr() && undefinedDesiredRes.error instanceof ConfigurationError).toBe(true)
    })

    test("reaction helpers revoke pre-registered echo tokens on definite failures and keep them on unknown outcomes", async () => {
        const rejectedErr = new MessageOperationError({
            operation: "addReaction",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
        })
        const unknownErr = new MessageOperationError({
            operation: "addReaction",
            reason: "network",
            outcome: "unknown",
        })

        // syncReactions: rejected revokes, unknown keeps
        const syncSuppressor = createEchoSuppressor()
        let failKind: "rejected" | "unknown" = "rejected"
        const syncClient: ReactionSyncClient<MessageOperationError> = {
            users: { getSelf: () => ({ id: botUserId }) },
            messages: {
                addReaction: () => errAsync(failKind === "rejected" ? rejectedErr : unknownErr),
                removeReaction: () => errAsync(failKind === "rejected" ? rejectedErr : unknownErr),
            },
        }

        const syncRejected = await syncReactions(syncClient, channelId, "5100", ["🔥"], {
            existing: [],
            echoSuppressor: syncSuppressor,
        })
        expect(syncRejected.isErr()).toBe(true)
        expect(syncSuppressor.peek(reactionEchoKey(channelId, "5100", botUserId, "🔥")!)).toBe(0)

        failKind = "unknown"
        const syncUnknown = await syncReactions(syncClient, channelId, "5100", ["🔥"], {
            existing: [],
            echoSuppressor: syncSuppressor,
        })
        expect(syncUnknown.isErr()).toBe(true)
        expect(syncSuppressor.peek(reactionEchoKey(channelId, "5100", botUserId, "🔥")!)).toBe(1)

        // syncReactionsEffect: rejected revokes
        const effectSuppressor = createEchoSuppressor()
        const effectExit = await Effect.runPromiseExit(
            syncReactionsEffect(
                {
                    users: { getSelf: () => Effect.succeed({ id: botUserId }) },
                    messages: { addReaction: () => Effect.fail(rejectedErr) },
                },
                channelId,
                "5101",
                ["🔥"],
                { existing: [], echoSuppressor: effectSuppressor },
            ),
        )
        expect(Exit.isFailure(effectExit)).toBe(true)
        expect(effectSuppressor.peek(reactionEchoKey(channelId, "5101", botUserId, "🔥")!)).toBe(0)

        // createReactionActionBar: rejected revokes, unknown keeps
        const barSuppressor = createEchoSuppressor()
        let barFail: "rejected" | "unknown" = "rejected"
        const bar = createReactionActionBar({
            client: {
                users: { getSelf: () => ({ id: botUserId }) },
                messages: {
                    removeUserReaction: () => errAsync(barFail === "rejected" ? rejectedErr : unknownErr),
                },
            },
            echoSuppressor: barSuppressor,
            actions: { "🔄": () => undefined },
        })
        await bar.handle(makeReaction("7100", { name: "🔄" }, memberUserId))
        expect(bar.isSelfEcho(makeReaction("7100", { name: "🔄" }, memberUserId))).toBe(false)

        barFail = "unknown"
        await bar.handle(makeReaction("7100", { name: "🔄" }, memberUserId))
        expect(bar.isSelfEcho(makeReaction("7100", { name: "🔄" }, memberUserId))).toBe(true)
    })

    test("createReactionRadio avoids ghost echo tokens for unselected options and revokes tokens on definite failure", async () => {
        const removed: ReactionEmojiInput[] = []
        let failNext = false
        const radio = createReactionRadio({
            client: {
                users: { getSelf: () => ({ id: botUserId }) },
                messages: {
                    removeUserReaction: (_target, emoji) => {
                        removed.push(emoji)
                        if (failNext) {
                            return errAsync(
                                new MessageOperationError({
                                    operation: "removeUserReaction",
                                    reason: "rejected",
                                    outcome: "rejected",
                                    status: 403,
                                }),
                            )
                        }
                        return okAsync(undefined)
                    },
                },
            },
            channelId,
            messageId: "8100",
            options: [
                { emoji: "1️⃣", value: "one" },
                { emoji: "2️⃣", value: "two" },
                { emoji: "3️⃣", value: "three" },
            ],
        })

        // Initial selection reconciles user state; drain its echo tokens
        await radio.handle(makeReaction("8100", { name: "1️⃣" }, memberUserId))
        radio.echoSuppressor.clear()
        removed.length = 0

        // Switching from 1️⃣ to 2️⃣ only clears 1️⃣ and never registers a ghost token for 3️⃣
        const switched = await radio.handle(makeReaction("8100", { name: "2️⃣" }, memberUserId))
        expect(switched.accepted).toBe(true)
        expect(switched.removedKeys).toEqual(["unicode:1️⃣".replaceAll("\ufe0f", "")])
        expect(removed).toHaveLength(1)
        expect(radio.isSelfEcho(makeReaction("8100", { name: "1️⃣" }, memberUserId))).toBe(true)
        expect(radio.isSelfEcho(makeReaction("8100", { name: "3️⃣" }, memberUserId))).toBe(false)

        // Definite failure while clearing 2️⃣ revokes its echo token
        failNext = true
        const failedSwitch = await radio.handle(makeReaction("8100", { name: "3️⃣" }, memberUserId))
        expect(failedSwitch.removeErrors).toHaveLength(1)
        expect(radio.isSelfEcho(makeReaction("8100", { name: "2️⃣" }, memberUserId))).toBe(false)
    })

    test("syncPanel and syncPanelEffect re-apply stale edits after uncertain recovery and wrap storage errors as ApplicationError", async () => {
        const calls: string[] = []
        let firstEdit = true

        const client: PanelClient<Message, MessageOperationError> = {
            messages: {
                send: () => okAsync(makeMessage("9100")),
                edit: (target, input) => {
                    calls.push(`edit:${target.id}`)
                    if (firstEdit) {
                        firstEdit = false
                        return errAsync(
                            new MessageOperationError({
                                operation: "edit",
                                reason: "network",
                                outcome: "unknown",
                            }),
                        )
                    }
                    return okAsync(
                        makeMessage(target.id, {
                            content: typeof input === "string" ? input : (input.content ?? ""),
                        }),
                    )
                },
                fetchHistory: () => {
                    calls.push("fetchHistory")
                    return okAsync([makeMessage("9100", { content: "Stale v1" })])
                },
                addReaction: () => okAsync(undefined),
            },
        }

        const recoveredStale = await syncPanel(client, {
            channelId,
            loadMessageId: () => "9100",
            saveMessageId: () => undefined,
            desired: "Fresh v2",
            matchUncertain: (msg) => msg.id === "9100",
        })
        expect(recoveredStale.isOk()).toBe(true)
        if (recoveredStale.isOk()) {
            expect(recoveredStale.value.action).toBe("recovered")
            expect(recoveredStale.value.message.content).toBe("Fresh v2")
        }
        expect(calls).toEqual(["edit:9100", "fetchHistory", "edit:9100"])

        // Storage failures in loadMessageId and saveMessageId become typed ApplicationError instead of rejecting
        const loadFailRes = await syncPanel(client, {
            channelId,
            loadMessageId: async () => {
                throw new Error("postgres://user:storage-secret@db.internal/panels")
            },
            saveMessageId: () => undefined,
            desired: "Panel",
        })
        expect(loadFailRes.isErr()).toBe(true)
        if (loadFailRes.isErr()) {
            expect(loadFailRes.error).toBeInstanceOf(ApplicationError)
            expect(loadFailRes.error.message).not.toContain("storage-secret")
        }

        const saveFailRes = await syncPanel(
            {
                messages: {
                    send: () => okAsync(makeMessage("9101")),
                    edit: () => okAsync(makeMessage("9101")),
                    addReaction: () => okAsync(undefined),
                },
            },
            {
                channelId,
                loadMessageId: () => null,
                saveMessageId: () => {
                    throw new Error("disk full")
                },
                desired: "Panel",
            },
        )
        expect(saveFailRes.isErr() && saveFailRes.error instanceof ApplicationError).toBe(true)

        // Effect counterpart re-applies stale edit and wraps storage failures as typed Fail(ApplicationError)
        let effectFirstEdit = true
        const effectCalls: string[] = []
        const effectClient: PanelEffectClient<Message, MessageOperationError> = {
            messages: {
                send: () => Effect.succeed(makeMessage("9200")),
                edit: (target, input) => {
                    effectCalls.push(`edit:${target.id}`)
                    if (effectFirstEdit) {
                        effectFirstEdit = false
                        return Effect.fail(
                            new MessageOperationError({
                                operation: "edit",
                                reason: "timeout",
                                outcome: "unknown",
                            }),
                        )
                    }
                    return Effect.succeed(
                        makeMessage(target.id, {
                            content: typeof input === "string" ? input : (input.content ?? ""),
                        }),
                    )
                },
                fetchHistory: () => {
                    effectCalls.push("fetchHistory")
                    return Effect.succeed([makeMessage("9200", { content: "Stale Effect v1" })])
                },
                addReaction: () => Effect.void,
            },
        }
        const effectRecovered = await Effect.runPromise(
            syncPanelEffect(effectClient, {
                channelId,
                loadMessageId: () => "9200",
                saveMessageId: () => undefined,
                desired: "Fresh Effect v2",
                matchUncertain: (msg) => msg.id === "9200",
            }),
        )
        expect(effectRecovered.action).toBe("recovered")
        expect(effectRecovered.message.content).toBe("Fresh Effect v2")
        expect(effectCalls).toEqual(["edit:9200", "fetchHistory", "edit:9200"])

        const effectLoadFailExit = await Effect.runPromiseExit(
            syncPanelEffect(effectClient, {
                channelId,
                loadMessageId: () => {
                    throw new Error("storage offline")
                },
                saveMessageId: () => undefined,
                desired: "Fresh",
            }),
        )
        expect(Exit.isFailure(effectLoadFailExit)).toBe(true)
        if (Exit.isFailure(effectLoadFailExit)) {
            expect(Cause.hasDies(effectLoadFailExit.cause)).toBe(false)
            expect(Cause.squash(effectLoadFailExit.cause)).toBeInstanceOf(ApplicationError)
        }
    })

    test("syncReactions returns errAsync(ConfigurationError) on invalid upfront inputs without throwing synchronously", async () => {
        const client: ReactionSyncClient<MessageOperationError> = {
            messages: {
                addReaction: () => okAsync(undefined),
            },
        }

        const invalidCalls = [
            () => syncReactions(client, "bad-channel", "5000", ["👍"]),
            () => syncReactions(client, channelId, "bad-message", ["👍"]),
            () => syncReactions(client, channelId, "5000", [""]),
            () => syncReactions(client, channelId, "5000", "👍" as unknown as readonly ReactionEmojiInput[]),
            () => syncReactions(client, channelId, "5000", ["👍"], { botUserId: "bad-bot" }),
            () => syncReactions(client, channelId, "5000", ["👍"], null as never),
        ]
        for (const invoke of invalidCalls) {
            const res = await invoke()
            expect(res.isErr() && res.error instanceof ConfigurationError).toBe(true)
        }
    })

    test("syncPanel and syncPanelEffect re-apply edits when recovered embeds still retain fields omitted by desired", async () => {
        const richStaleEmbed = Object.freeze({
            type: "rich",
            title: "Status",
            description: "Old description",
            url: "https://example.com/old",
            color: 0xff0000,
            timestamp: "2026-01-01T00:00:00.000Z",
            author: Object.freeze({
                name: "Old author",
                url: "https://example.com/a",
                iconUrl: "https://example.com/ai.png",
            }),
            footer: Object.freeze({ text: "Old footer", iconUrl: "https://example.com/fi.png" }),
            image: Object.freeze({ url: "https://example.com/img.png", description: "old alt", flags: 0 }),
            thumbnail: Object.freeze({ url: "https://example.com/thumb.png", description: "old thumb", flags: 0 }),
            fields: Object.freeze([Object.freeze({ name: "Old", value: "Field", inline: false })]),
        })

        const baseDesiredEmbed = {
            title: "Status",
            description: "Old description",
            url: "https://example.com/old",
            color: 0xff0000,
            timestamp: "2026-01-01T00:00:00.000Z",
            author: { name: "Old author", url: "https://example.com/a", iconUrl: "https://example.com/ai.png" },
            footer: { text: "Old footer", iconUrl: "https://example.com/fi.png" },
            image: { url: "https://example.com/img.png", description: "old alt" },
            thumbnail: { url: "https://example.com/thumb.png", description: "old thumb" },
            fields: [{ name: "Old", value: "Field", inline: false }],
        }
        const omitEmbedField = (key: keyof typeof baseDesiredEmbed): EmbedInput => {
            const copy: Record<string, unknown> = { ...baseDesiredEmbed }
            delete copy[key]
            return copy as unknown as EmbedInput
        }

        // Omitting each previously set property must trigger a re-edit on uncertain recovery
        const omittingEmbeds: readonly EmbedInput[] = [
            omitEmbedField("description"),
            omitEmbedField("url"),
            omitEmbedField("color"),
            omitEmbedField("timestamp"),
            omitEmbedField("author"),
            { ...baseDesiredEmbed, author: { name: "Old author" } },
            omitEmbedField("footer"),
            { ...baseDesiredEmbed, footer: { text: "Old footer" } },
            omitEmbedField("image"),
            omitEmbedField("thumbnail"),
            omitEmbedField("fields"),
        ]

        for (const normalizedEmbed of omittingEmbeds) {
            let editCalls = 0
            const client: PanelClient<Message, MessageOperationError> = {
                messages: {
                    send: () => okAsync(makeMessage("9300")),
                    edit: (target) => {
                        editCalls++
                        if (editCalls === 1) {
                            return errAsync(
                                new MessageOperationError({
                                    operation: "edit",
                                    reason: "network",
                                    outcome: "unknown",
                                }),
                            )
                        }
                        return okAsync(makeMessage(target.id, { content: "", embeds: Object.freeze([]) }))
                    },
                    fetchHistory: () =>
                        okAsync([makeMessage("9300", { content: "", embeds: Object.freeze([richStaleEmbed]) })]),
                    addReaction: () => okAsync(undefined),
                },
            }

            const res = await syncPanel(client, {
                channelId,
                loadMessageId: () => "9300",
                saveMessageId: () => undefined,
                desired: { content: "", embeds: [normalizedEmbed] },
                matchUncertain: (msg) => msg.id === "9300",
            })
            expect(res.isOk()).toBe(true)
            expect(editCalls).toBe(2)
        }

        // Exact symmetric match (including server-only read-only fields) skips redundant edit in syncPanelEffect too
        let effectEditCalls = 0
        const matchingEmbed = Object.freeze({
            type: "rich",
            title: "Status",
            description: "Current",
            color: 2003199,
            timestamp: "2026-01-01T00:00:00+00:00",
            image: Object.freeze({
                url: "https://example.com/img.png",
                proxyUrl: "https://media.example.com/img.png",
                flags: 0,
            }),
        })
        const effectClient: PanelEffectClient<Message, MessageOperationError> = {
            messages: {
                send: () => Effect.succeed(makeMessage("9301")),
                edit: () => {
                    effectEditCalls++
                    return Effect.fail(
                        new MessageOperationError({
                            operation: "edit",
                            reason: "network",
                            outcome: "unknown",
                        }),
                    )
                },
                fetchHistory: () =>
                    Effect.succeed([
                        makeMessage("9301", {
                            content: "",
                            embeds: Object.freeze([matchingEmbed, { type: "rich", title: "Default", color: 0 }]),
                        }),
                    ]),
                addReaction: () => Effect.void,
            },
        }
        const matched = await Effect.runPromise(
            syncPanelEffect(effectClient, {
                channelId,
                loadMessageId: () => "9301",
                saveMessageId: () => undefined,
                desired: {
                    content: "",
                    embeds: [
                        {
                            title: "Status",
                            description: "Current",
                            color: " +02003199 ",
                            timestamp: "2026-01-01T00:00:00.000Z",
                            image: { url: "https://example.com/img.png" },
                        },
                        { title: "Default" },
                    ],
                },
                matchUncertain: (msg) => msg.id === "9301",
            }),
        )
        expect(matched.action).toBe("recovered")
        expect(effectEditCalls).toBe(1)
    })

    test("createReactionRadio serializes rapid concurrent clicks per userKey and recovers cleanly from handler throws", async () => {
        const activeOnServer = new Set<string>()
        const selectedOrder: string[] = []
        let activeCalls = 0
        let maxConcurrentForSameUser = 0
        let releaseFirst!: () => void
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve
        })
        let firstStarted!: () => void
        const firstEntered = new Promise<void>((resolve) => {
            firstStarted = resolve
        })
        let shouldThrowCanSelect = false

        const radio = createReactionRadio({
            client: {
                users: { getSelf: () => ({ id: botUserId }) },
                messages: {
                    removeUserReaction: async (_target, emoji) => {
                        const key = typeof emoji === "string" ? emoji : emoji.name
                        activeOnServer.delete(key)
                        return okAsync(undefined)
                    },
                },
            },
            channelId,
            messageId: "8200",
            options: [
                { emoji: "1️⃣", value: "one" },
                { emoji: "2️⃣", value: "two" },
                { emoji: "3️⃣", value: "three" },
            ],
            canSelect: async (_reaction, choice) => {
                activeCalls++
                maxConcurrentForSameUser = Math.max(maxConcurrentForSameUser, activeCalls)
                try {
                    if (shouldThrowCanSelect) throw new Error("guard fault")
                    if (choice.value === "one") {
                        firstStarted()
                        await firstGate
                    }
                    return true
                } finally {
                    activeCalls--
                }
            },
            onSelect: (_reaction, choice) => {
                selectedOrder.push(choice.value)
            },
        })

        // Prime initial selection so activeSelections tracks 3️⃣ before rapid concurrent switching
        activeOnServer.add("3️⃣")
        await radio.handle(makeReaction("8200", { name: "3️⃣" }, memberUserId))
        selectedOrder.length = 0

        // Simulate user clicking 1️⃣ then immediately clicking 2️⃣ while 1️⃣ is still awaiting canSelect
        activeOnServer.add("1️⃣")
        const p1 = radio.handle(makeReaction("8200", { name: "1️⃣" }, memberUserId))
        await firstEntered
        activeOnServer.add("2️⃣")
        const p2 = radio.handle(makeReaction("8200", { name: "2️⃣" }, memberUserId))

        // Wait a tick and verify click 2 has not entered while click 1 is still active
        await Promise.resolve()
        expect(maxConcurrentForSameUser).toBe(1)

        releaseFirst()
        const [r1, r2] = await Promise.all([p1, p2])
        expect(maxConcurrentForSameUser).toBe(1)
        expect(r1.accepted).toBe(true)
        expect(r2.accepted).toBe(true)
        expect(selectedOrder).toEqual(["one", "two"])
        // Click 1 removes 3️⃣, then serialized Click 2 sees 1️⃣ in activeSelections and removes it so only 2️⃣ remains active
        expect(r1.removedKeys).toEqual(["unicode:3️⃣".replaceAll("\ufe0f", "")])
        expect(r2.removedKeys).toEqual(["unicode:1️⃣".replaceAll("\ufe0f", "")])
        expect([...activeOnServer]).toEqual(["2️⃣"])

        // A throwing canSelect must release the user's queue tail so later clicks proceed cleanly
        shouldThrowCanSelect = true
        await expect(radio.handle(makeReaction("8200", { name: "3️⃣" }, memberUserId))).rejects.toThrow("guard fault")
        shouldThrowCanSelect = false
        const r3 = await radio.handle(makeReaction("8200", { name: "3️⃣" }, memberUserId))
        expect(r3.accepted).toBe(true)
        expect(r3.removedKeys).toEqual(["unicode:2️⃣".replaceAll("\ufe0f", "")])
    })

    test("createReactionRadio subscribes to messageReactionRemove and prunes activeSelections on manual user un-reactions", async () => {
        const removed: ReactionEmojiInput[] = []
        const handlers = new Map<string, (payload: unknown) => unknown>()
        let openCount = 0
        let failRemove = false

        const client = {
            users: { getSelf: () => ({ id: botUserId }) },
            messages: {
                removeUserReaction: (_target: unknown, emoji: ReactionEmojiInput) => {
                    removed.push(emoji)
                    if (failRemove) {
                        return errAsync(
                            new MessageOperationError({
                                operation: "removeUserReaction",
                                reason: "rejected",
                                outcome: "rejected",
                                status: 403,
                            }),
                        )
                    }
                    return okAsync(undefined)
                },
            },
            on(event: string, handler: (payload: unknown) => unknown) {
                handlers.set(event, handler)
                openCount++
                return {
                    close() {
                        openCount--
                    },
                }
            },
        }

        const radio = createReactionRadio({
            client,
            channelId,
            messageId: "8300",
            options: [
                { emoji: "1️⃣", value: "one" },
                { emoji: "2️⃣", value: "two" },
                { emoji: "3️⃣", value: "three" },
            ],
        })

        const handle = radio.attach(client as unknown as ReactionEventClient)
        expect(handlers.has("messageReactionAdd")).toBe(true)
        expect(handlers.has("messageReactionAddMany")).toBe(true)
        expect(handlers.has("messageReactionRemove")).toBe(true)

        // 1. User selects 1️⃣, then manually un-reacts 1️⃣ via messageReactionRemove
        await handlers.get("messageReactionAdd")!(makeReaction("8300", { name: "1️⃣" }, memberUserId))
        removed.length = 0
        radio.echoSuppressor.clear()

        await handlers.get("messageReactionRemove")!(makeReaction("8300", { name: "1️⃣" }, memberUserId))

        // Selecting 2️⃣ after manual un-reaction of 1️⃣ sends zero redundant removeUserReaction calls and zero ghost echoes
        const afterUnreact = await radio.handle(makeReaction("8300", { name: "2️⃣" }, memberUserId))
        expect(afterUnreact.accepted).toBe(true)
        expect(afterUnreact.removedKeys).toEqual([])
        expect(removed).toEqual([])
        expect(radio.isSelfEcho(makeReaction("8300", { name: "1️⃣" }, memberUserId))).toBe(false)

        // 2. Partial failure leaves {2️⃣, 3️⃣} tracked; manual un-reaction of 2️⃣ prunes only 2️⃣
        failRemove = true
        await radio.handle(makeReaction("8300", { name: "3️⃣" }, memberUserId))
        failRemove = false
        removed.length = 0
        await radio.handleRemove(makeReaction("8300", { name: "2️⃣" }, memberUserId))

        const switchToOne = await radio.handle(makeReaction("8300", { name: "1️⃣" }, memberUserId))
        expect(switchToOne.removedKeys).toEqual(["unicode:3️⃣".replaceAll("\ufe0f", "")])
        // The removal names the reaction as the event spelled it
        expect(removed).toEqual(["3️⃣"])

        expect(openCount).toBeGreaterThan(0)
        handle.close()
        handle.close()
        expect(openCount).toBe(0)
    })

    test("syncReactions and syncReactionsEffect support continueOnError while aborting on cancellation or client closure", async () => {
        const forbiddenErr = new MessageOperationError({
            operation: "addReaction",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
        })
        const missingErr = new MessageOperationError({
            operation: "removeReaction",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
        })
        const suppressor = createEchoSuppressor()
        const client: ReactionSyncClient<MessageOperationError | ClientClosedError> = {
            users: { getSelf: () => ({ id: botUserId }) },
            messages: {
                addReaction: (_target, emoji) => (emoji === "❌" ? errAsync(forbiddenErr) : okAsync(undefined)),
                removeReaction: (_target, emoji) =>
                    typeof emoji !== "string" && emoji.id === "9001" ? errAsync(missingErr) : okAsync(undefined),
            },
        }

        const partial = await syncReactions(client, channelId, "5200", ["✅", "❌", "🔥"], {
            existing: [
                { emoji: { name: "stale1", id: "9001" }, count: 1, me: true },
                { emoji: { name: "stale2", id: "9002" }, count: 1, me: true },
            ],
            removeStale: true,
            continueOnError: true,
            echoSuppressor: suppressor,
        })
        expect(partial.isOk()).toBe(true)
        if (partial.isOk()) {
            expect(partial.value.added).toEqual(["unicode:✅", "unicode:🔥"])
            expect(partial.value.removed).toEqual(["custom:9002"])
            expect(partial.value.failed).toEqual([
                { key: "unicode:❌", action: "add", error: forbiddenErr },
                { key: "custom:9001", action: "remove", error: missingErr },
            ])
            expect(Object.isFrozen(partial.value.failed)).toBe(true)
        }
        expect(suppressor.peek(reactionEchoKey(channelId, "5200", botUserId, "❌")!)).toBe(0)
        expect(suppressor.peek(reactionEchoKey(channelId, "5200", botUserId, "<:stale1:9001>")!)).toBe(0)
        expect(suppressor.peek(reactionEchoKey(channelId, "5200", botUserId, "✅")!)).toBe(1)

        // ClientClosedError and CancelledError still abort immediately under continueOnError
        const closedRes = await syncReactions(
            {
                messages: {
                    addReaction: () => errAsync(new ClientClosedError()),
                },
            },
            channelId,
            "5201",
            ["✅", "🔥"],
            { existing: [], continueOnError: true },
        )
        expect(closedRes.isErr() && closedRes.error instanceof ClientClosedError).toBe(true)

        const controller = new AbortController()
        let attempts = 0
        const cancelledRes = await syncReactions(
            {
                messages: {
                    addReaction: () => {
                        attempts++
                        controller.abort()
                        return errAsync(new CancelledError())
                    },
                },
            },
            channelId,
            "5202",
            ["✅", "🔥"],
            { existing: [], continueOnError: true, signal: controller.signal },
        )
        expect(cancelledRes.isErr() && cancelledRes.error instanceof CancelledError).toBe(true)
        expect(attempts).toBe(1)

        // Effect counterpart continues on per-emoji errors and revokes definite-failure echoes
        const effectSuppressor = createEchoSuppressor()
        const effectPartial = await Effect.runPromise(
            syncReactionsEffect(
                {
                    users: { getSelf: () => Effect.succeed({ id: botUserId }) },
                    messages: {
                        addReaction: (_target, emoji) => (emoji === "❌" ? Effect.fail(forbiddenErr) : Effect.void),
                        removeReaction: () => Effect.fail(missingErr),
                    },
                },
                channelId,
                "5203",
                ["✅", "❌", "🔥"],
                {
                    existing: [{ emoji: { name: "stale", id: "9001" }, count: 1, me: true }],
                    removeStale: true,
                    continueOnError: true,
                    echoSuppressor: effectSuppressor,
                },
            ),
        )
        expect(effectPartial.added).toEqual(["unicode:✅", "unicode:🔥"])
        expect(effectPartial.removed).toEqual([])
        expect(effectPartial.failed).toEqual([
            { key: "unicode:❌", action: "add", error: forbiddenErr },
            { key: "custom:9001", action: "remove", error: missingErr },
        ])
        expect(effectSuppressor.peek(reactionEchoKey(channelId, "5203", botUserId, "❌")!)).toBe(0)
    })

    test("default and Effect SDK Client types satisfy panel client interfaces without casts", () => {
        const checkDefault = (client: DefaultClient) => {
            const r = syncReactions(client, channelId, "5000", ["👍"])
            const p = syncPanel(client, {
                channelId,
                loadMessageId: () => null,
                saveMessageId: () => undefined,
                desired: "Hello",
            })
            const bar = createReactionActionBar({ client, actions: { "🔄": () => undefined } })
            const radio = createReactionRadio({ client, options: ["1️⃣", "2️⃣"] })
            return { r, p, attachBar: () => bar.attach(client), attachRadio: () => radio.attach(client) }
        }
        const checkEffect = (client: EffectClient) => {
            const r = syncReactionsEffect(client, channelId, "5000", ["👍"])
            const p = syncPanelEffect(client, {
                channelId,
                loadMessageId: () => null,
                saveMessageId: () => undefined,
                desired: "Hello",
            })
            return { r, p }
        }
        expect(typeof checkDefault).toBe("function")
        expect(typeof checkEffect).toBe("function")
    })
})
