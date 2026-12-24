import { AsyncLocalStorage } from "node:async_hooks"
import { err, errAsync, okAsync } from "neverthrow"
import { describe, expect, onTestFinished, test } from "vitest"
import { MessageOperationError } from "../../src/message-errors.js"
import {
    createReactionActionBar,
    createReactionActionBarEffect,
    createReactionRadio,
    createReactionRadioEffect,
    syncReactions,
    syncReactionsEffect,
    type ReactionRadioOutcome,
} from "../../src/panels.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { createTestClient } from "../../src/testing.js"
import { modes } from "../support/both-apis.js"
import { reactions, type MessageReaction, type ReactionEmojiInput } from "../../src/reactions.js"
import type { MessageReactionSummary } from "../../src/messages.js"
import { Cause, Context, Data, Deferred, Effect, Exit, Fiber, Scope } from "effect"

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
        /** Add a reaction as the user, returning its event */
        add(name: string) {
            stored.add(name)
            return reaction(name)
        },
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

describe("reaction radio with a client that reads reactions", () => {
    /** A server whose radio client also reads, listing every request in order */
    function readingServer() {
        const server = reactionServer()
        const calls: string[] = []
        return {
            ...server,
            calls,
            client: {
                messages: {
                    removeUserReaction: (_target: unknown, emoji: ReactionEmojiInput) => {
                        calls.push(`remove ${nameOf(emoji)}`)
                        return server.client.messages.removeUserReaction(_target, emoji)
                    },
                    fetchHasReaction: (_target: unknown, emoji: ReactionEmojiInput) => {
                        calls.push(`read ${nameOf(emoji)}`)
                        return okAsync<boolean, MessageOperationError>(server.stored.has(nameOf(emoji)))
                    },
                },
            },
        }
    }

    test("removes nothing from a user who has no other reaction, and reads each option only once", async () => {
        const server = readingServer()
        const radio = createReactionRadio({ client: server.client, options: ["🔴", "🟢", "🔵"] })
        expect(await radio.handle(server.add("🔴"))).toMatchObject({ accepted: true, removedKeys: [] })
        expect(server.calls).toEqual(["read 🟢", "read 🔵"])
        // Nothing was removed, so the user taking the reaction back is not mistaken for the radio
        expect(radio.isSelfEcho(reaction("🟢"))).toBe(false)

        server.calls.length = 0
        expect(await radio.handle(server.add("🟢"))).toMatchObject({ accepted: true, removedKeys: ["unicode:🔴"] })
        expect(server.calls).toEqual(["remove 🔴"])
    })

    test("clears only the option that a user picked before a restart", async () => {
        const server = readingServer()
        const radio = createReactionRadio({ client: server.client, options: ["🔴", "🟢", "🔵"] })
        server.stored.add("🔵")
        expect(await radio.handle(server.add("🔴"))).toMatchObject({ removedKeys: ["unicode:🔵"] })
        expect(server.calls).toEqual(["read 🟢", "read 🔵", "remove 🔵"])
        expect([...server.stored]).toEqual(["🔴"])
    })

    test("removes an option whose read fails, as it does without a reader", async () => {
        const server = readingServer()
        const radio = createReactionRadio({
            client: { messages: { ...server.client.messages, fetchHasReaction: () => errAsync(rejected()) } },
            options: ["🔴", "🟢"],
        })
        server.stored.add("🟢")
        await radio.handle(server.add("🔴"))
        expect([...server.stored]).toEqual(["🔴"])
    })

    test("a pick that the radio's own removal takes keeps the earlier choice and is reported as lost", async () => {
        const server = readingServer()
        const calls: string[] = []
        let addedAgain: Promise<ReactionRadioOutcome> | undefined
        const radio = createReactionRadio({
            client: {
                messages: {
                    ...server.client.messages,
                    removeUserReaction: (target, emoji) => {
                        // While the removal of red is on its way, the user takes red back and picks it again
                        if (nameOf(emoji) === "🔴" && addedAgain === undefined) {
                            server.remove("🔴", false)
                            void radio.handleRemove(reaction("🔴"))
                            addedAgain = radio.handle(server.add("🔴"))
                        }
                        return server.client.messages.removeUserReaction(target, emoji)
                    },
                },
            },
            options: ["🔴", "🟢"],
            onSelect: (_reaction, { key }) => void calls.push(`select ${key}`),
            onDeselect: (_reaction, { key }, reason) => void calls.push(`${reason} ${key}`),
        })
        await radio.handle(server.add("🔴"))
        await radio.handle(server.add("🟢"))
        expect(await addedAgain).toMatchObject({ handled: true, accepted: false, skipped: "lost", removedKeys: [] })
        expect([...server.stored]).toEqual(["🟢"])
        expect(calls).toEqual(["select unicode:🔴", "select unicode:🟢", "lost unicode:🔴"])
    })

    test("a choice that still counts ends as removed, also when its second pick was lost", async () => {
        const server = readingServer()
        const calls: string[] = []
        let addedAgain: Promise<ReactionRadioOutcome> | undefined
        const radio = createReactionRadio({
            client: {
                messages: {
                    ...server.client.messages,
                    removeUserReaction: (target, emoji) => {
                        // The user picks red again and takes green back while the radio clears red for green
                        if (nameOf(emoji) === "🔴" && addedAgain === undefined) {
                            server.remove("🔴", false)
                            void radio.handleRemove(reaction("🔴"))
                            addedAgain = radio.handle(server.add("🔴"))
                            server.remove("🟢", false)
                            void radio.handleRemove(reaction("🟢"))
                        }
                        return server.client.messages.removeUserReaction(target, emoji)
                    },
                },
            },
            options: ["🔴", "🟢"],
            onSelect: (_reaction, { key }) => void calls.push(`select ${key}`),
            onDeselect: (_reaction, { key }, reason) => void calls.push(`${reason} ${key}`),
        })
        await radio.handle(server.add("🔴"))
        await radio.handle(server.add("🟢"))
        expect(await addedAgain).toMatchObject({ skipped: "lost" })
        expect([...server.stored]).toEqual([])
        expect(calls).toEqual(["select unicode:🔴", "removed unicode:🔴"])
    })

    test("a pick that the user took back before its turn changes nothing", async () => {
        const server = readingServer()
        const calls: string[] = []
        const radio = createReactionRadio({
            client: server.client,
            options: ["🔴", "🟢"],
            canSelect: async (event) => {
                if (event.emoji.name === "🟢") {
                    server.remove("🟢", false)
                    await radio.handleRemove(reaction("🟢")).catch(() => undefined)
                }
                return true
            },
            onSelect: (_reaction, { key }) => void calls.push(`select ${key}`),
        })
        await radio.handle(server.add("🔴"))
        expect(await radio.handle(server.add("🟢"))).toMatchObject({ accepted: false, skipped: "withdrawn" })
        expect([...server.stored]).toEqual(["🔴"])
        expect(calls).toEqual(["select unicode:🔴"])
    })

    test("the event context tells a late removal from the one that ends the newest pick", async () => {
        const server = readingServer()
        const calls: string[] = []
        const radio = createReactionRadio({
            client: server.client,
            options: ["🔴", "🟢"],
            onSelect: () => void calls.push("select"),
            onDeselect: (_reaction, _selection, reason) => void calls.push(reason),
        })
        const { signal } = new AbortController()
        await radio.handle(server.add("🔴"), signal, { receipt: 1 })
        server.remove("🔴", false)
        await radio.handle(server.add("🔴"), signal, { receipt: 3 })
        await radio.handleRemove(reaction("🔴"), signal, { receipt: 2 })
        expect(calls).toEqual(["select", "select"])
        server.remove("🔴", false)
        await radio.handleRemove(reaction("🔴"), signal, { receipt: 4 })
        expect(calls).toEqual(["select", "select", "removed"])

        // Without a context the order of the calls counts, also when the pick had one
        await radio.handle(server.add("🔴"), signal, { receipt: 5 })
        server.remove("🔴", false)
        await radio.handleRemove(reaction("🔴"))
        expect(calls.slice(3)).toEqual(["select", "removed"])
    })

    test("onDeselect ends a choice once, also one from before a restart, and never a replaced or denied one", async () => {
        const server = readingServer()
        const calls: string[] = []
        const radio = createReactionRadio({
            client: server.client,
            options: ["🔴", "🟢", "🔵"],
            canSelect: (_reaction, { key }) => key !== "unicode:🔵",
            onSelect: (_reaction, { key }) => void calls.push(`select ${key}`),
            onDeselect: (_reaction, { key }, reason) => void calls.push(`${reason} ${key}`),
        })
        const deliverRemovals = async () => {
            for (const event of server.events()) await radio.handleRemove(reaction(event.name))
        }
        server.stored.add("🟢")
        server.remove("🟢", false)
        await deliverRemovals()
        expect(calls.splice(0)).toEqual(["removed unicode:🟢"])

        await radio.handle(server.add("🔵"))
        await deliverRemovals()
        expect(calls.splice(0)).toEqual([])

        await radio.handle(server.add("🔴"))
        await radio.handle(server.add("🟢"))
        await deliverRemovals()
        expect(calls.splice(0)).toEqual(["select unicode:🔴", "select unicode:🟢"])

        server.remove("🟢", false)
        await deliverRemovals()
        await radio.handleRemove(reaction("🟢"))
        expect(calls).toEqual(["removed unicode:🟢"])
    })
})

test("each pick's callbacks keep the async context of their own call, also after waiting for another pick", async () => {
    const context = new AsyncLocalStorage<string>()
    const seen: string[] = []
    const server = reactionServer()
    const note = (step: string) => void seen.push(`${step} ${context.getStore()}`)
    const radio = createReactionRadio({
        client: server.client,
        options: ["🔴", "🟢"],
        canSelect: async () => {
            await Promise.resolve()
            note("ask")
            return true
        },
        onSelect: () => note("select"),
    })
    await Promise.all([
        context.run("first", () => radio.handle(server.add("🔴"))),
        context.run("second", () => radio.handle(server.add("🟢"))),
    ])
    expect(seen).toEqual(["ask first", "select first", "ask second", "select second"])
})

describe("reaction controller callbacks that return an Err result", () => {
    test("fail like a throw of its error", async () => {
        const server = reactionServer()
        const fault = new Error("role missing")
        const failing = () => err(fault) as never
        const bar = createReactionActionBar({ client: server.client, actions: { "🎫": failing } })
        await expect(bar.handle(server.add("🎫"))).rejects.toBe(fault)
        expect([...server.stored]).toEqual([])

        const options = ["🔴", "🟢"]
        const guarded = createReactionRadio({ client: server.client, options, canSelect: failing })
        await expect(guarded.handle(server.add("🔴"))).rejects.toBe(fault)
        expect([...server.stored]).toEqual([])

        const selecting = createReactionRadio({
            client: server.client,
            options,
            onSelect: failing,
            onDeselect: failing,
        })
        await expect(selecting.handle(server.add("🔴"))).rejects.toBe(fault)
        await expect(selecting.handleRemove(reaction("🔴"))).rejects.toBe(fault)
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

describe("Effect reaction controllers", () => {
    class Roles extends Context.Service<Roles, { readonly give: (value: string) => Effect.Effect<void, RoleError> }>()(
        "Roles",
    ) {}
    class RoleError extends Data.TaggedError("RoleError")<{ readonly value: string }> {}
    const effectClient = (server: ReturnType<typeof reactionServer>) => ({
        messages: {
            removeUserReaction: (_target: unknown, emoji: ReactionEmojiInput) =>
                Effect.sync(() => server.remove(nameOf(emoji), true)),
            fetchHasReaction: (_target: unknown, emoji: ReactionEmojiInput) =>
                Effect.sync(() => server.stored.has(nameOf(emoji))),
        },
    })
    const batch = (names: readonly string[]) => ({
        id: messageId,
        channelId,
        reactions: names.map((name) => ({ userId, emoji: { name } })),
    })

    test("a radio keeps typed failures and services, and still takes back an undecided pick", async () => {
        const server = reactionServer()
        const given: string[] = []
        const radio = createReactionRadioEffect({
            client: effectClient(server),
            options: [
                { emoji: "🔴", value: "red" },
                { emoji: "🟢", value: "green" },
            ],
            canSelect: (_reaction, { value }) =>
                value === "green" ? Effect.fail(new RoleError({ value })) : Effect.succeed(true),
            onSelect: (_reaction, { value }) => Roles.use((roles) => roles.give(value)),
        })
        const provide = Effect.provideService(Roles, { give: (value) => Effect.sync(() => void given.push(value)) })
        expect(await Effect.runPromise(provide(radio.handle(server.add("🔴"))))).toMatchObject({
            accepted: true,
            selectedValue: "red",
        })
        const failed = await Effect.runPromise(Effect.flip(provide(radio.handle(server.add("🟢")))))
        expect(failed).toMatchObject({ _tag: "RoleError", value: "green" })
        expect([[...server.stored], given]).toEqual([["🔴"], ["red"]])
    })

    test("a newer pick in the same batch wins, and every failed entry of a batch is reported", async () => {
        const server = reactionServer()
        const radio = createReactionRadioEffect({ client: effectClient(server), options: ["🔴", "🟢"] })
        server.add("🔴")
        server.add("🟢")
        await Effect.runPromise(radio.handleBatch(batch(["🔴", "🟢"])))
        expect([...server.stored]).toEqual(["🟢"])

        const bar = createReactionActionBarEffect({
            client: effectClient(server),
            actions: {
                "🎫": () => Effect.fail(new RoleError({ value: "ticket" })),
                "💾": () => Effect.die("disk"),
                "🔔": () => Effect.void,
            },
        })
        const exit = await Effect.runPromiseExit(bar.handleBatch(batch(["🎫", "🔔", "💾"])))
        const causes = Exit.isFailure(exit)
            ? exit.cause.reasons.map((reason) => (reason._tag === "Fail" ? reason.error.value : reason._tag))
            : []
        expect(causes).toEqual(["ticket", "Die"])
        expect(bar.isSelfEcho(reaction("🔔"))).toBe(true)
    })

    test("a failed action and its failed cleanup both stay in the Cause", async () => {
        const hook = new RoleError({ value: "hook" })
        const bar = createReactionActionBarEffect({
            client: { messages: { removeUserReaction: () => Effect.fail(rejected()) } },
            actions: { "🎫": () => Effect.fail(new RoleError({ value: "action" })) },
            onRemoveError: () => Effect.fail(hook),
        })
        const exit = await Effect.runPromiseExit(bar.handle(reaction("🎫")))
        const reasons = Exit.isFailure(exit) ? exit.cause.reasons : []
        expect(reasons.map((reason) => (reason._tag === "Fail" ? reason.error.value : reason._tag))).toEqual([
            "action",
            "hook",
        ])
    })

    test("interrupting a pick frees the user's place and sends nothing more", async () => {
        const server = reactionServer()
        const selected: string[] = []
        const program = Effect.gen(function* () {
            const started = yield* Deferred.make<void>()
            const radio = createReactionRadioEffect({
                client: effectClient(server),
                options: ["🔴", "🟢"],
                canSelect: (_reaction, { key }) =>
                    key === "unicode:🔴"
                        ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
                        : Effect.succeed(true),
                onSelect: (_reaction, { key }) => Effect.sync(() => void selected.push(key)),
            })
            const first = yield* Effect.forkChild(radio.handle(server.add("🔴")))
            yield* Deferred.await(started)
            const waiting = yield* Effect.forkChild(radio.handle(server.add("🟢")), { startImmediately: true })
            const third = yield* Effect.forkChild(radio.handle(server.add("🟢")), { startImmediately: true })
            yield* Fiber.interrupt(waiting)
            expect(server.events()).toEqual([])
            yield* Fiber.interrupt(first)
            expect(server.stored.has("🔴")).toBe(true)
            return yield* Fiber.join(third)
        })
        expect(await Effect.runPromise(program)).toMatchObject({ accepted: true })
        expect([selected, [...server.stored]]).toEqual([["unicode:🟢"], ["🟢"]])
    })

    test("a partly failed attach closes what it opened", async () => {
        const open = new Set<string>()
        const events = {
            on: (event: string) =>
                event === "messageReactionRemove"
                    ? Effect.die("registration refused")
                    : Effect.sync(() => {
                          open.add(event)
                          return { close: () => Effect.sync(() => void open.delete(event)) }
                      }),
        }
        const radio = createReactionRadioEffect({ client: effectClient(reactionServer()), options: ["🔴", "🟢"] })
        const exit = await Effect.runPromiseExit(Effect.scoped(radio.attach(events as never)))
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
        expect([...open]).toEqual([])

        const missing = await Effect.runPromiseExit(Effect.scoped(radio.attach()))
        expect(Exit.isFailure(missing) && Cause.squash(missing.cause)).toMatchObject({ _tag: "ConfigurationError" })
    })
})

describe.each(modes)("%s reaction controllers attached to a client", (mode) => {
    /** A connected client whose test world stores what users click, with a role picker and a ticket button on one message */
    async function connect() {
        const log: string[] = []
        const options = [
            { emoji: "🔴", value: "red" },
            { emoji: "🟢", value: "green" },
        ]
        const select = (_event: MessageReaction, { value }: { readonly value: string }) =>
            void log.push(`select ${value}`)
        const deselect = (_event: MessageReaction, { value }: { readonly value: string }, reason: string) =>
            void log.push(`${reason} ${value}`)
        const fault = new Error("no ticket today")
        if (mode === "default") {
            const api = createTestClient({ world: { botPermissions: 8n } })
            onTestFinished(() => api.shutdown())
            const handles = [
                createReactionRadio({
                    client: api.client,
                    options,
                    onSelect: select,
                    onDeselect: deselect,
                }).attach(),
                createReactionActionBar({
                    client: api.client,
                    actions: {
                        "🎫": () => {
                            throw fault
                        },
                    },
                }).attach(),
            ]
            await api.ready()
            return {
                log,
                fault,
                world: api.world!,
                emit: async (type: string, payload: unknown) => {
                    api.emit(type, payload)
                    await api.idle()
                },
                failures: () => api.failures(),
                requests: () => api.requests(),
                subscriptions: () => api.client.diagnostics().events.subscriptions,
                close: async () => handles.forEach((handle) => handle.close()),
            }
        }
        const scope = Scope.makeUnsafe()
        const attached = Scope.makeUnsafe()
        const api = await Effect.runPromise(
            createNativeTestClient({ world: { botPermissions: 8n } }).pipe(Scope.provide(scope)),
        )
        onTestFinished(async () => {
            await Effect.runPromise(Scope.close(attached, Exit.void))
            await Effect.runPromise(Scope.close(scope, Exit.void))
        })
        await Effect.runPromise(
            Effect.all([
                createReactionRadioEffect({
                    client: api.client,
                    options,
                    onSelect: (event, selection) => Effect.sync(() => select(event, selection)),
                    onDeselect: (event, selection, reason) => Effect.sync(() => deselect(event, selection, reason)),
                }).attach(),
                createReactionActionBarEffect({
                    client: api.client,
                    actions: { "🎫": () => Effect.fail(fault) },
                }).attach(),
            ]).pipe(Scope.provide(attached)),
        )
        await Effect.runPromise(api.ready())
        return {
            log,
            fault,
            world: api.world!,
            emit: (type: string, payload: unknown) =>
                Effect.runPromise(Effect.andThen(api.emit(type, payload), api.idle())),
            failures: () => api.failures(),
            requests: () => api.requests(),
            subscriptions: () => api.client.diagnostics().events.subscriptions,
            close: () => Effect.runPromise(Scope.close(attached, Exit.void)),
        }
    }

    test("a role picker and a button follow the clicks, report failures like handlers and close together", async () => {
        const api = await connect()
        const member = api.world.personas.member.user.id
        const change = (action: "add" | "remove", name: string) => {
            api.world.recordReaction(messageId, name, member, action)
            return api.emit(action === "add" ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE", {
                guild_id: api.world.guild.id,
                channel_id: api.world.channel.id,
                message_id: messageId,
                user_id: member,
                emoji: { name },
            })
        }
        const present = () => api.world.reactions(messageId).map((entry) => entry.emoji)

        for (const name of ["🔴", "🟢", "🔴"]) await change("add", name)
        expect(api.log.splice(0)).toEqual(["select red", "select green", "select red"])
        expect(present()).toEqual(["🔴"])
        await change("remove", "🔴")
        expect(api.log.splice(0)).toEqual(["removed red"])
        expect(api.failures()).toEqual([])

        await change("add", "🎫")
        expect(present()).toEqual([])
        expect(api.failures().map(({ event, error }) => [event, error?.stack])).toEqual([
            ["messageReactionAdd", api.fault.stack],
        ])

        await api.close()
        expect(api.subscriptions()).toBe(0)
        const before = api.requests().length
        await change("add", "🎫")
        expect([api.log, api.requests().length]).toEqual([[], before])
    })
})
