import { Effect, Exit, Fiber, Scope } from "effect"
import { err, errAsync, ok, okAsync, type Result } from "neverthrow"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { AllowedMentions, CancelledError, errors, MessageFlags } from "../../src/index.js"
import type { EmbedInput } from "../../src/embeds.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { MessageOperationError } from "../../src/message-errors.js"
import type { EditMessageInput, Message } from "../../src/messages.js"
import { syncPanel, syncPanelEffect, type PanelMessageInput, type SyncPanelResult } from "../../src/panels.js"
import { createTestClient } from "../../src/testing.js"
import { modes, type Mode } from "../support/both-apis.js"
import { seededRandom, VirtualTime } from "../support/virtual-time.js"

const lostResponse = () => new MessageOperationError({ operation: "edit", reason: "network", outcome: "unknown" })

/** Sync a panel whose edit response is lost while history shows the given message, and return the edits that were sent */
async function editsAfterLostResponse(mode: Mode, desired: PanelMessageInput, stored: Partial<Message>) {
    const edits: EditMessageInput[] = []
    const message = {
        id: "9000",
        channelId: "1000",
        content: "",
        author: { id: "2000", username: "panelbot", isBot: true },
        embeds: [],
        attachments: [],
        stickers: [],
        ...stored,
    } as unknown as Message
    const edit = (input: EditMessageInput | string) => {
        edits.push(input as EditMessageInput)
        return edits.length === 1
    }
    const options = {
        channelId: "1000",
        loadMessageId: () => "9000",
        saveMessageId: () => undefined,
        desired,
        matchUncertain: () => true,
    }
    const result: SyncPanelResult =
        mode === "default"
            ? (
                  await syncPanel(
                      {
                          messages: {
                              send: () => okAsync(message),
                              edit: (_target, input) => (edit(input) ? errAsync(lostResponse()) : okAsync(message)),
                              fetchHistory: () => okAsync([message]),
                              addReaction: () => okAsync(undefined),
                          },
                      },
                      options,
                  )
              )._unsafeUnwrap()
            : await Effect.runPromise(
                  syncPanelEffect(
                      {
                          messages: {
                              send: () => Effect.succeed(message),
                              edit: (_target, input) =>
                                  edit(input) ? Effect.fail(lostResponse()) : Effect.succeed(message),
                              fetchHistory: () => Effect.succeed([message]),
                              addReaction: () => Effect.void,
                          },
                      },
                      options,
                  ),
              )
    expect(result.action).toBe("recovered")
    return edits
}

describe.each(modes)("%s panel sync", (mode) => {
    async function connect() {
        if (mode === "default") {
            const api = createTestClient({ world: { botPermissions: 8n } })
            onTestFinished(() => api.shutdown())
            await api.ready()
            return {
                rest: api.rest,
                world: api.world!,
                sync: (options: Parameters<typeof syncPanel>[1]) =>
                    Promise.resolve(syncPanel(api.client, options)).then((result) =>
                        result.isOk() ? result.value : result.error,
                    ),
            }
        }
        const scope = Scope.makeUnsafe()
        const api = await Effect.runPromise(
            createNativeTestClient({ world: { botPermissions: 8n } }).pipe(Scope.provide(scope)),
        )
        onTestFinished(async () => {
            await Effect.runPromise(api.shutdown())
            await Effect.runPromise(Scope.close(scope, Exit.void))
        })
        await Effect.runPromise(api.ready())
        return {
            rest: api.rest,
            world: api.world!,
            sync: (options: Parameters<typeof syncPanel>[1]) =>
                Effect.runPromise(
                    Effect.match(syncPanelEffect(api.client, options), {
                        onFailure: (error): unknown => error,
                        onSuccess: (value): unknown => value,
                    }),
                ),
        }
    }

    test("a panel shows only its current text and embeds after every change of shape", async () => {
        const { world, sync } = await connect()
        const shapes: readonly { readonly content?: string | null; readonly embeds?: readonly EmbedInput[] }[] = [
            { content: "Closed" },
            { embeds: [{ title: "Open" }] },
            { content: null, embeds: [{ title: "Open" }, { title: "Rules" }] },
            { content: "Read first", embeds: [{ title: "Rules" }] },
        ]
        let id: string | undefined
        const show = async (desired: PanelMessageInput) => {
            await sync({
                channelId: world.channel.id,
                loadMessageId: () => id,
                saveMessageId: (saved) => void (id = saved),
                desired,
            })
            const stored = world.messages.get(id!)!
            return {
                content: stored.content,
                titles: (stored.embeds as readonly EmbedInput[] | undefined)?.map((embed) => embed.title) ?? [],
            }
        }
        for (const from of shapes)
            for (const to of shapes) {
                await show(from)
                expect([from, to, await show(to)]).toEqual([
                    from,
                    to,
                    { content: to.content ?? "", titles: (to.embeds ?? []).map((embed) => embed.title) },
                ])
            }
        await show(shapes[3]!)
        expect(await show("Plain text")).toEqual({ content: "Plain text", titles: [] })
    })

    test("an updated panel mentions exactly the accounts that its first send would mention", async () => {
        const { world, sync } = await connect()
        const member = world.personas.member.user.id
        for (const [allowedMentions, mentioned] of [
            [undefined, []],
            [{ users: [member] }, [member]],
        ] as const) {
            let id: string | undefined
            for (const text of ["Ask", "Please ask"]) {
                await sync({
                    channelId: world.channel.id,
                    loadMessageId: () => id,
                    saveMessageId: (saved) => void (id = saved),
                    desired: { content: `${text} <@${member}>`, ...(allowedMentions ? { allowedMentions } : {}) },
                })
                expect(world.messages.get(id!)!.mentions.map((user) => user.id)).toEqual(mentioned)
            }
        }
    })

    test("a panel deleted while it is being updated is reported and posted again by the next sync", async () => {
        const { rest, world, sync } = await connect()
        let id: string | undefined
        const options = {
            channelId: world.channel.id,
            loadMessageId: () => id,
            saveMessageId: (saved: string) => void (id = saved),
            reactions: ["🎫"],
        }
        await sync({ ...options, desired: "Panel v1", reactions: [] })
        const first = id!

        // Fluxer accepts the edit, and the message is gone by the time the first reaction arrives
        rest.respondOnce("PUT /channels/:id/messages/:id/reactions/:emoji/@me", () => {
            world.messages.delete(first)
            return { status: 404, body: { code: "UNKNOWN_MESSAGE", message: "Unknown Message" } }
        })
        const interrupted = await sync({ ...options, desired: "Panel v2" })
        expect(errors.isNotFound(interrupted, "message")).toBe(true)
        expect(id).toBe(first)

        expect(await sync({ ...options, desired: "Panel v2" })).toMatchObject({
            action: "reposted",
            reactions: { added: ["unicode:🎫"] },
        })
        expect(id).not.toBe(first)
        expect(world.messages.get(id!)?.content).toBe("Panel v2")
    })

    test("a recovered panel that already shows the desired state is not edited again", async () => {
        const link = { type: "link", url: "https://example.com/rules" }
        const rich = (title: string) => ({ type: "rich", title, color: 0 })
        const current: readonly (readonly [string, PanelMessageInput, Partial<Message>])[] = [
            ["text alone", "Closed", { content: "Closed" }],
            ["text that Fluxer trimmed", "Closed\n", { content: "Closed" }],
            ["embeds alone", { embeds: [{ title: " Open " }] }, { embeds: [rich("Open")] }],
            [
                "text whose link Fluxer previews",
                "Read https://example.com/rules",
                {
                    content: "Read https://example.com/rules",
                    embeds: [link],
                    flags: MessageFlags.EmbedsFromLinks,
                },
            ],
            [
                "flags beside Fluxer's own bits",
                { content: "Closed", flags: MessageFlags.SuppressNotifications },
                { content: "Closed", flags: MessageFlags.SuppressNotifications | MessageFlags.HasThread },
            ],
        ]
        for (const [name, desired, stored] of current)
            expect([name, (await editsAfterLostResponse(mode, desired, stored)).length]).toEqual([name, 1])
    })

    test("a recovered panel that still shows old content is edited again with that content cleared", async () => {
        const rich = { type: "rich", title: "Open", color: 0 }
        const stale: readonly (readonly [string, PanelMessageInput, Partial<Message>, EditMessageInput])[] = [
            ["an old embed", "Closed", { content: "Closed", embeds: [rich] }, { content: "Closed", embeds: [] }],
            [
                "old text",
                { embeds: [{ title: "Open" }] },
                { content: "Closed", embeds: [rich] },
                { content: "", embeds: [{ title: "Open" }] },
            ],
            [
                "embeds hidden by SuppressEmbeds",
                { embeds: [{ title: "Open" }] },
                { flags: MessageFlags.SuppressEmbeds },
                { content: "", embeds: [{ title: "Open" }] },
            ],
            [
                "an old flag",
                { content: "Closed", flags: 0 },
                { content: "Closed", flags: MessageFlags.SuppressEmbeds },
                { content: "Closed", embeds: [], flags: 0 },
            ],
        ]
        for (const [name, desired, stored, edit] of stale)
            expect([name, await editsAfterLostResponse(mode, desired, stored)]).toEqual([
                name,
                [edit, edit].map((expected) => ({ ...expected, allowedMentions: AllowedMentions.none })),
            ])
    })

    test("a flags-only input never clears the panel", async () => {
        const edits = await editsAfterLostResponse(
            mode,
            { flags: MessageFlags.SuppressEmbeds },
            { content: "Closed", flags: MessageFlags.SuppressEmbeds },
        )
        expect(edits).toEqual([{ flags: MessageFlags.SuppressEmbeds }])
    })
})

/** A channel that stores messages, whose requests take as long as the test decides */
function slowChannel(mode: Mode, wait: () => Promise<unknown>) {
    const messages = new Map<string, string>()
    let ids = 9_000
    let refusals = 0
    const message = (id: string) => ({ id, channelId: "1000", content: messages.get(id)! }) as unknown as Message
    const contentOf = (input: unknown) =>
        typeof input === "string" ? input : ((input as { readonly content?: string }).content ?? "")
    const refused = () => new MessageOperationError({ operation: "edit", reason: "rejected", outcome: "rejected" })
    const send = async (_channelId: string, input: unknown): Promise<Result<Message, MessageOperationError>> => {
        const refuse = refusals > 0 && refusals-- > 0
        await wait()
        if (refuse) return err(refused())
        const id = String(++ids)
        messages.set(id, contentOf(input))
        await wait()
        return ok(message(id))
    }
    const edit = async (
        target: { readonly id: string },
        input: unknown,
    ): Promise<Result<Message, MessageOperationError>> => {
        await wait()
        messages.set(target.id, contentOf(input))
        await wait()
        return ok(message(target.id))
    }
    const addReaction = () => okAsync<void, MessageOperationError>(undefined)
    const native = <A>(run: () => Promise<Result<A, MessageOperationError>>) =>
        Effect.flatMap(Effect.promise(run), (result) =>
            result.isOk() ? Effect.succeed(result.value) : Effect.fail(result.error),
        )
    const client = { messages: { send, edit, addReaction } }
    const nativeClient = {
        messages: {
            send: (channelId: string, input: unknown) => native(() => send(channelId, input)),
            edit: (target: { readonly id: string }, input: unknown) => native(() => edit(target, input)),
            addReaction: () => Effect.void,
        },
    }
    return {
        messages,
        refuseNextSend: () => void refusals++,
        /** Start one sync now and settle with its result or error */
        sync: async (options: Omit<Parameters<typeof syncPanel>[1], "channelId">): Promise<unknown> => {
            const complete = { channelId: "1000", ...options }
            if (mode === "native")
                return await Effect.runPromise(
                    Effect.match(syncPanelEffect(nativeClient, complete), {
                        onFailure: (error): unknown => error,
                        onSuccess: (value): unknown => value,
                    }),
                )
            const result = await syncPanel(client, complete)
            return result.isOk() ? result.value : result.error
        },
        nativeSync: (options: Omit<Parameters<typeof syncPanel>[1], "channelId">) =>
            syncPanelEffect(nativeClient, { channelId: "1000", ...options }),
    }
}

describe.each(modes)("%s overlapping panel syncs", (mode) => {
    test("each panel keeps one message with its last content, whatever the delays and failures", async () => {
        for (let seed = 1; seed <= 150; seed++) {
            const random = seededRandom(seed)
            const time = new VirtualTime()
            const wait = () => time.sleep(Math.floor(random() * 100))
            const channel = slowChannel(mode, wait)
            const saved = new Map<string, string>()
            const expected = new Map<string, string>()
            const failing: unknown[] = []
            const settled: Promise<unknown>[] = []
            const fault = new Error("storage offline")
            for (let call = 0; call < 6; call++) {
                const panel = random() < 0.6 ? "tickets" : "roles"
                const content = `${panel} ${call}`
                const broken = random() < 0.25
                if (!broken) expected.set(panel, content)
                time.at(Math.floor(random() * 60) + call * 60, () => {
                    settled.push(
                        channel
                            .sync({
                                desired: content,
                                loadMessageId: async () => {
                                    await wait()
                                    if (broken) throw fault
                                    return saved.get(panel)
                                },
                                saveMessageId: async (id) => {
                                    await wait()
                                    saved.set(panel, id)
                                },
                            })
                            .then((outcome) => {
                                if (broken) failing.push((outcome as { readonly cause?: unknown }).cause)
                                else expect(outcome).toMatchObject({ message: { id: saved.get(panel) } })
                            }),
                    )
                })
            }
            await time.finish()
            await Promise.all(settled)
            expect([seed, [...channel.messages.values()].sort()]).toEqual([seed, [...expected.values()].sort()])
            expect(failing.every((cause) => cause === fault)).toBe(true)
        }
    })

    test("a refused first post leaves the overlapping sync to post the panel", async () => {
        const time = new VirtualTime()
        const channel = slowChannel(mode, () => time.sleep(10))
        let id: string | undefined
        const options = { loadMessageId: () => id, saveMessageId: (saved: string) => void (id = saved) }
        channel.refuseNextSend()
        const both = Promise.all([
            channel.sync({ ...options, desired: "first" }),
            channel.sync({ ...options, desired: "second" }),
        ])
        await time.finish()
        const [first, second] = await both
        expect(errors.outcome(first)).toBe("rejected")
        expect(second).toMatchObject({ action: "created" })
        expect([...channel.messages.values()]).toEqual(["second"])
    })

    test("a storage callback can sync another panel of its channel, and work it starts later waits its turn again", async () => {
        const time = new VirtualTime()
        const channel = slowChannel(mode, () => time.sleep(10))
        const saved = new Map<string, string>()
        const storage = (panel: string) => ({
            loadMessageId: () => saved.get(panel),
            saveMessageId: (id: string) => void saved.set(panel, id),
        })
        let later: Promise<unknown> | undefined
        const outer = channel.sync({
            ...storage("tickets"),
            desired: "tickets",
            saveMessageId: async (id) => {
                saved.set("tickets", id)
                await channel.sync({ ...storage("overview"), desired: "overview" })
                // The timer keeps the context of this callback, but no longer runs within its turn
                time.at(1_000, () => {
                    later = Promise.all([
                        channel.sync({ ...storage("late"), desired: "late 1" }),
                        channel.sync({ ...storage("late"), desired: "late 2" }),
                    ])
                })
            },
        })
        time.at(1_000, () => void channel.sync({ ...storage("late"), desired: "late 0" }))
        await time.finish()
        expect(await outer).toMatchObject({ action: "created" })
        await later
        expect([...channel.messages.values()].sort()).toEqual(["late 2", "overview", "tickets"])
    })

    test("a storage callback that never settles holds up its channel for 30 seconds, once", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        onTestFinished(() => void vi.useRealTimers())
        const time = new VirtualTime()
        const channel = slowChannel(mode, () => time.sleep(10))
        const saved = new Map<string, string>()
        const sync = (panel: string, desired: string) =>
            channel.sync({
                desired,
                loadMessageId: () => saved.get(panel),
                saveMessageId: (id) => void saved.set(panel, id),
            })
        const never = () => new Promise<never>(() => undefined)
        for (const stuck of [
            { loadMessageId: never, saveMessageId: () => undefined },
            { loadMessageId: () => undefined, saveMessageId: never },
        ]) {
            channel.messages.clear()
            saved.clear()
            void channel.sync({ ...stuck, desired: "stuck" })
            await time.finish()
            // Without another sync, nothing keeps the process alive
            expect(vi.getTimerCount()).toBe(0)
            const waiting = Promise.all([sync("roles", "roles 1"), sync("roles", "roles 2"), sync("rules", "rules")])
            await time.finish()
            vi.advanceTimersByTime(29_999)
            await time.finish()
            expect([...channel.messages.values()].filter((content) => content !== "stuck")).toEqual([])
            vi.advanceTimersByTime(1)
            await time.finish()
            expect(await waiting).toMatchObject([{ action: "created" }, { action: "edited" }, { action: "created" }])
            expect(await Promise.all([sync("roles", "roles 3"), time.finish()])).toMatchObject([
                { action: "edited" },
                undefined,
            ])
            expect([...channel.messages.values()].filter((content) => content !== "stuck")).toEqual([
                "roles 3",
                "rules",
            ])
            expect(vi.getTimerCount()).toBe(0)
        }
    })

    test("a sync waits longer than 30 seconds while the ones before it keep finishing", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        onTestFinished(() => void vi.useRealTimers())
        const finish: (() => void)[] = []
        const channel = slowChannel(mode, async () => undefined)
        const time = new VirtualTime()
        const syncs = Promise.all(
            [1, 2, 3].map((call) =>
                channel.sync({
                    desired: `call ${call}`,
                    loadMessageId: () =>
                        new Promise<undefined>((resolve) => void finish.push(() => resolve(undefined))),
                    saveMessageId: () => undefined,
                }),
            ),
        )
        for (let call = 1; call <= 3; call++) {
            await time.finish()
            vi.advanceTimersByTime(20_000)
            await time.finish()
            expect(finish.length).toBe(call)
            finish.at(-1)!()
        }
        await syncs
        expect([...channel.messages.values()]).toEqual(["call 1", "call 2", "call 3"])
        expect(vi.getTimerCount()).toBe(0)
    })

    test("cancelling a waiting sync ends it at once and lets the later ones run", async () => {
        const time = new VirtualTime()
        const channel = slowChannel(mode, () => time.sleep(100))
        let id: string | undefined
        const options = { loadMessageId: () => id, saveMessageId: (saved: string) => void (id = saved) }
        const controller = new AbortController()
        const first = channel.sync({ ...options, desired: "first" })
        let endedAt: number | undefined
        const ended = () => void (endedAt = time.now)
        let cancelled: Promise<unknown>
        if (mode === "default") {
            cancelled = channel.sync({ ...options, desired: "cancelled", signal: controller.signal })
            time.at(50, () => controller.abort())
        } else {
            const fiber = Effect.runFork(channel.nativeSync({ ...options, desired: "cancelled" }))
            cancelled = Effect.runPromise(Fiber.await(fiber))
            time.at(50, () => void Effect.runFork(Fiber.interrupt(fiber)))
        }
        void cancelled.then(ended)
        const last = channel.sync({ ...options, desired: "last" })
        await time.finish()
        const outcome = await cancelled
        if (mode === "default") expect(outcome).toBeInstanceOf(CancelledError)
        else expect(Exit.hasInterrupts(outcome as Exit.Exit<unknown>)).toBe(true)
        expect(endedAt).toBe(50)
        expect([await first, await last]).toMatchObject([{ action: "created" }, { action: "edited" }])
        expect([...channel.messages.values()]).toEqual(["last"])
    })
})
