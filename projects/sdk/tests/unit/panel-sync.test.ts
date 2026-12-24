import { Effect, Exit, Scope } from "effect"
import { errAsync, okAsync } from "neverthrow"
import { describe, expect, onTestFinished, test } from "vitest"
import { AllowedMentions, errors, MessageFlags } from "../../src/index.js"
import type { EmbedInput } from "../../src/embeds.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { MessageOperationError } from "../../src/message-errors.js"
import type { EditMessageInput, Message } from "../../src/messages.js"
import { syncPanel, syncPanelEffect, type PanelMessageInput, type SyncPanelResult } from "../../src/panels.js"
import { createTestClient } from "../../src/testing.js"
import { modes, type Mode } from "../support/both-apis.js"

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
