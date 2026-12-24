import { errAsync, okAsync } from "neverthrow"
import { describe, expect, test } from "vitest"
import { MessageOperationError } from "../../src/message-errors.js"
import {
    createReactionActionBar,
    createReactionRadio,
    syncReactions,
    syncReactionsEffect,
    type ReactionRadioOutcome,
} from "../../src/panels.js"
import { reactions, type MessageReaction, type ReactionEmojiInput } from "../../src/reactions.js"
import type { MessageReactionSummary } from "../../src/messages.js"
import { Effect } from "effect"

const channelId = "1000"
const messageId = "7000"
const userId = "3000"
const nameOf = (emoji: ReactionEmojiInput) => (typeof emoji === "string" ? emoji : emoji.name)
const reaction = (name: string, user = userId): MessageReaction => ({
    id: messageId,
    channelId,
    userId: user,
    emoji: { name },
})
const rejected = () =>
    new MessageOperationError({
        operation: "removeUserReaction",
        reason: "rejected",
        outcome: "rejected",
        status: 403,
    })

/**
 * One message's reactions as Fluxer stores them: Each spelling is its own reaction, and a removal that finds none
 * answers successfully without an event
 */
function reactionServer() {
    const stored = new Set<string>()
    const removals: { readonly name: string; readonly byBot: boolean }[] = []
    const remove = (name: string, byBot: boolean) => {
        if (stored.delete(name)) removals.push({ name, byBot })
    }
    return {
        stored,
        /** Take the removal events that happened since the last call, in order */
        events: () => removals.splice(0),
        remove,
        client: {
            messages: {
                removeUserReaction: (_target: unknown, emoji: ReactionEmojiInput) => {
                    remove(nameOf(emoji), true)
                    return okAsync<void, MessageOperationError>(undefined)
                },
            },
        },
    }
}

describe("reaction radio", () => {
    test("tells the bot's removals from the user's in every short sequence of picks and un-reactions", async () => {
        const options = ["🔴", "🟢", "🔵"]
        const steps = options.flatMap((name) => [`+${name}`, `-${name}`])
        const sequences = steps.flatMap((a) =>
            steps.flatMap((b) => steps.flatMap((c) => steps.map((d) => [a, b, c, d]))),
        )
        for (const earlier of [undefined, "🔵"])
            for (const sequence of sequences) {
                const server = reactionServer()
                if (earlier !== undefined) server.stored.add(earlier)
                const radio = createReactionRadio({ client: server.client, options })
                const settleEvents = async () => {
                    for (const event of server.events()) {
                        await radio.handleRemove(reaction(event.name))
                        expect([sequence, event.name, radio.isSelfEcho(reaction(event.name))]).toEqual([
                            sequence,
                            event.name,
                            event.byBot,
                        ])
                    }
                }
                for (const step of sequence) {
                    const name = step.slice(1)
                    if (step.startsWith("-")) server.remove(name, false)
                    else if (!server.stored.has(name)) {
                        server.stored.add(name)
                        await radio.handle(reaction(name))
                        expect([sequence, [...server.stored]]).toEqual([sequence, [name]])
                    }
                    await settleEvents()
                }
            }
    })

    test("keeps a choice made while an earlier pick is still clearing the others", async () => {
        const server = reactionServer()
        const picked: string[] = []
        let second: Promise<ReactionRadioOutcome> | undefined
        const radio = createReactionRadio({
            client: {
                messages: {
                    removeUserReaction: (target, emoji) => {
                        // The user picks green while the first removal of the red pick is on its way
                        if (second === undefined) {
                            server.stored.add("🟢")
                            second = radio.handle(reaction("🟢"))
                        }
                        return server.client.messages.removeUserReaction(target, emoji)
                    },
                },
            },
            options: ["🔴", "🔵", "🟢"],
            onSelect: (_reaction, choice) => void picked.push(choice.key),
        })
        server.stored.add("🔴")
        await radio.handle(reaction("🔴"))
        await second
        expect([...server.stored]).toEqual(["🟢"])
        expect(picked).toEqual(["unicode:🔴", "unicode:🟢"])
    })

    test("clears each option in the spelling the message uses", async () => {
        const server = reactionServer()
        const radio = createReactionRadio({ client: server.client, options: ["✌️", "❤️", "🔴"] })
        // A panel from an earlier SDK version holds reactions without U+FE0F, from before this process started
        server.stored.add("❤").add("🔴")
        await radio.handle(reaction("🔴"))
        expect([...server.stored]).toEqual(["🔴"])

        // The user can also add the app's own spelling beside the old one, and both count as the same option
        server.stored.add("❤").add("❤️")
        await radio.handle(reaction("❤"))
        const both = await radio.handle(reaction("❤️"))
        expect(both.selectedKey).toBe("unicode:❤")
        expect([...server.stored]).toEqual(["❤", "❤️"])
        server.stored.add("✌️")
        await radio.handle(reaction("✌️"))
        expect([...server.stored]).toEqual(["✌️"])

        // Taking back one spelling leaves the other one tracked
        server.stored.add("❤").add("❤️")
        await radio.handle(reaction("❤"))
        await radio.handle(reaction("❤️"))
        server.remove("❤", false)
        await radio.handleRemove(reaction("❤"))
        server.stored.add("🔴")
        await radio.handle(reaction("🔴"))
        expect([...server.stored]).toEqual(["🔴"])
    })

    test("a failing canSelect leaves the earlier choice alone and takes back the new reaction", async () => {
        const server = reactionServer()
        const fault = new Error("database offline")
        let failing = false
        const radio = createReactionRadio({
            client: server.client,
            options: ["🔴", "🟢", "🔵"],
            canSelect: () => {
                if (failing) throw fault
                return true
            },
        })
        server.stored.add("🔴")
        await radio.handle(reaction("🔴"))
        failing = true
        server.stored.add("🟢")
        await expect(radio.handle(reaction("🟢"))).rejects.toBe(fault)
        expect([...server.stored]).toEqual(["🔴"])
        expect(radio.isSelfEcho(reaction("🟢"))).toBe(true)

        // The next working pick still leaves exactly one choice
        failing = false
        server.stored.add("🔵")
        await radio.handle(reaction("🔵"))
        expect([...server.stored]).toEqual(["🔵"])
    })
})

describe("reaction action bar", () => {
    test("takes the reaction back when its action fails, and still reports the action's error", async () => {
        const server = reactionServer()
        const fault = new Error("ticket failed")
        const bar = createReactionActionBar({
            client: server.client,
            actions: { "🎫": () => Promise.reject(fault) },
        })
        server.stored.add("🎫")
        await expect(bar.handle(reaction("🎫"))).rejects.toBe(fault)
        expect([...server.stored]).toEqual([])
        expect(bar.isSelfEcho(reaction("🎫"))).toBe(true)

        const kept = createReactionActionBar({
            client: server.client,
            actions: { "🎫": () => Promise.reject(fault) },
            removeReaction: false,
        })
        server.stored.add("🎫")
        await expect(kept.handle(reaction("🎫"))).rejects.toBe(fault)
        expect([...server.stored]).toEqual(["🎫"])
    })

    test("a failed removal after a failed action reaches onRemoveError without hiding the action's error", async () => {
        const fault = new Error("ticket failed")
        const removalErrors: unknown[] = []
        const removalError = rejected()
        const bar = createReactionActionBar({
            client: { messages: { removeUserReaction: () => errAsync(removalError) } },
            actions: { "🎫": () => Promise.reject(fault) },
            onRemoveError: (error) => void removalErrors.push(error),
        })
        await expect(bar.handle(reaction("🎫"))).rejects.toBe(fault)
        expect(removalErrors).toEqual([removalError])

        const hookFault = new Error("hook failed")
        const throwing = createReactionActionBar({
            client: { messages: { removeUserReaction: () => errAsync(removalError) } },
            actions: { "🎫": () => Promise.reject(fault) },
            onRemoveError: () => {
                throw hookFault
            },
        })
        await expect(throwing.handle(reaction("🎫"))).rejects.toMatchObject({ errors: [fault, hookFault] })
    })

    test("removes the emoji exactly as the event spells it", async () => {
        const server = reactionServer()
        const bar = createReactionActionBar({ client: server.client, actions: { "❤️": () => undefined } })
        for (const name of ["❤", "❤️"]) {
            server.stored.add(name)
            expect(await bar.handle(reaction(name))).toMatchObject({ handled: true, matchedKey: "unicode:❤" })
            expect([...server.stored]).toEqual([])
            expect(bar.isSelfEcho(reaction(name))).toBe(true)
        }
    })

    test("a failing entry does not stop the other entries of its batch", async () => {
        const handled: string[] = []
        const faults = new Map([
            ["31", new Error("first")],
            ["33", new Error("third")],
        ])
        const bar = createReactionActionBar({
            client: reactionServer().client,
            actions: {
                "🎫": (event) => {
                    handled.push(event.userId)
                    const fault = faults.get(event.userId)
                    if (fault !== undefined) throw fault
                },
            },
        })
        const batch = (users: readonly string[]) => ({
            id: messageId,
            channelId,
            reactions: users.map((user) => ({ userId: user, emoji: { name: "🎫" } })),
        })
        await expect(bar.handleBatch(batch(["31", "32"]))).rejects.toBe(faults.get("31"))
        await expect(bar.handleBatch(batch(["31", "32", "33"]))).rejects.toMatchObject({ errors: [...faults.values()] })
        expect(handled).toEqual(["31", "32", "31", "32", "33"])
    })
})

describe.each(["default", "native"] as const)("%s reaction synchronization by spelling", (mode) => {
    async function sync(existing: readonly MessageReactionSummary[], desired: readonly string[]) {
        const calls: string[] = []
        const record = (action: string, emoji: ReactionEmojiInput) => void calls.push(`${action} ${nameOf(emoji)}`)
        const options = { existing, removeStale: true }
        if (mode === "default") {
            const result = await syncReactions(
                {
                    messages: {
                        addReaction: (_target, emoji) => okAsync(record("add", emoji)),
                        removeReaction: (_target, emoji) => okAsync(record("remove", emoji)),
                    },
                },
                channelId,
                messageId,
                desired,
                options,
            )
            return { calls, result: result._unsafeUnwrap() }
        }
        const result = await Effect.runPromise(
            syncReactionsEffect(
                {
                    messages: {
                        addReaction: (_target, emoji) => Effect.sync(() => record("add", emoji)),
                        removeReaction: (_target, emoji) => Effect.sync(() => record("remove", emoji)),
                    },
                },
                channelId,
                messageId,
                desired,
                options,
            ),
        )
        return { calls, result }
    }
    const summary = (name: string, me: boolean): MessageReactionSummary => ({ emoji: { name }, count: 1, me })

    test("a panel that has the emoji in either spelling gets no second reaction", async () => {
        for (const name of ["❤", "❤️"]) {
            const { calls, result } = await sync([summary(name, true)], ["❤️"])
            expect(calls).toEqual([])
            expect(result.existing).toEqual(["unicode:❤"])
        }
        // The bot joins a reaction that only other people hold instead of starting the other spelling
        expect((await sync([summary("❤", false)], ["❤️"])).calls).toEqual(["add ❤"])
    })

    test("a stale emoji is removed in every spelling the bot used", async () => {
        const { calls, result } = await sync(
            [summary("❤", true), summary("✌️", false), summary("❤️", true), summary("🔴", true)],
            ["🔴"],
        )
        expect(calls).toEqual(["remove ❤", "remove ❤️"])
        expect(result.removed).toEqual(["unicode:❤"])
    })

    test("an added emoji keeps the spelling that reaction requests use", async () => {
        const parsed = reactions.parse("❤️")
        expect((await sync([], ["❤️"])).calls).toEqual([`add ${parsed?.name}`])
    })
})
