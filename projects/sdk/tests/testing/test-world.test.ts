import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Cause, Effect, Exit, Fiber, Scope } from "effect"
import { describe, expect, onTestFinished, test } from "vitest"
import { ClientClosedError, ConfigurationError } from "../../src/index.js"
import {
    createTestBot as createDefaultTestBot,
    createTestClient as createDefaultTestClient,
    createTestWorld as createDefaultTestWorld,
    TestTimeoutError,
    type TestGatewayCommand,
    type TestReactOptions,
    type TestSayOptions,
    type TestWorld,
    type WireMessage,
} from "../../src/testing.js"
import {
    createTestBot as createNativeTestBot,
    createTestClient as createNativeTestClient,
    createTestWorld as createNativeTestWorld,
} from "../../src/effect-testing.js"
import { modes } from "../support/both-apis.js"

/** Unwrap an Effect's success value or throw its squashed failure/defect */
async function unwrap<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
    const exit = await Effect.runPromiseExit(effect)
    if (Exit.isSuccess(exit)) return exit.value
    throw Cause.squash(exit.cause)
}

async function expectRejection(run: () => Promise<unknown>): Promise<unknown> {
    try {
        await run()
    } catch (error) {
        return error
    }
    return expect.fail("Expected call to reject")
}

test("both testing entry points share createTestWorld", () => {
    expect(createNativeTestWorld).toBe(createDefaultTestWorld)
})

test("world.ts and text-normalize.ts stay free of node:*, effect and Buffer references", () => {
    const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
    const worldSource = stripComments(
        readFileSync(fileURLToPath(new URL("../../src/internal/testing/world.ts", import.meta.url)), "utf8"),
    )
    const normalizeSource = stripComments(
        readFileSync(fileURLToPath(new URL("../../src/internal/text-normalize.ts", import.meta.url)), "utf8"),
    )
    for (const source of [worldSource, normalizeSource]) {
        expect(source).not.toMatch(/from\s+["']node:/)
        expect(source).not.toMatch(/from\s+["']effect(?:\/|["'])/)
        expect(source).not.toMatch(/\bBuffer\b/)
    }
})

describe.each(modes)("%s TestRequestFile.bytes() and text()", (mode) => {
    test("buffer uploaded multipart attachments once and return defensive copies and UTF-8 text", async () => {
        const payload = new TextEncoder().encode("Hello Fluxer ✨")
        const files =
            mode === "default"
                ? await (async () => {
                      await using client = createDefaultTestClient()
                      const route = client.rest.respond("POST /channels/:id/messages", {
                          body: client.fixtures.message({ content: "uploaded" }),
                      })
                      const sent = await client.client.messages.send(client.fixtures.ids.channel, {
                          content: "uploaded",
                          attachments: [{ filename: "greeting.txt", data: payload, contentType: "text/plain" }],
                      })
                      expect(sent.isOk()).toBe(true)
                      const req = await route.next()
                      return req.files
                  })()
                : await unwrap(
                      Effect.scoped(
                          Effect.gen(function* () {
                              const client = yield* createNativeTestClient()
                              const route = client.rest.respond("POST /channels/:id/messages", {
                                  body: client.fixtures.message({ content: "uploaded" }),
                              })
                              yield* client.client.messages.send(client.fixtures.ids.channel, {
                                  content: "uploaded",
                                  attachments: [{ filename: "greeting.txt", data: payload, contentType: "text/plain" }],
                              })
                              const req = yield* route.next()
                              return req.files
                          }),
                      ),
                  )

        expect(files).toHaveLength(1)
        const file = files[0]!
        expect(file.filename).toBe("greeting.txt")
        expect(file.size).toBe(payload.byteLength)
        expect(file.text()).toBe("Hello Fluxer ✨")

        const copy = file.bytes()
        expect(copy).toEqual(payload)
        copy[0] = 0
        // Defensive copy: Mutating the returned Uint8Array never alters subsequent reads
        expect(file.bytes()).toEqual(payload)
        expect(file.text()).toBe("Hello Fluxer ✨")
    })
})

describe.each(modes)("%s rest.respondOnce", (mode) => {
    test("disarms synchronously before an async responder settles so concurrent requests cannot double-match", async () => {
        const gate = Promise.withResolvers<void>()
        const run = async () => {
            if (mode === "default") {
                await using test = createDefaultTestClient()
                const fallback = test.rest.respond("GET /users/:id", {
                    body: test.fixtures.user({ username: "fallback" }),
                })
                const once = test.rest.respondOnce("GET /users/:id", async () => {
                    await gate.promise
                    return { body: test.fixtures.user({ username: "once-only" }) }
                })
                const first = test.client.users.fetch(test.fixtures.ids.user)
                const second = test.client.users.fetch(test.fixtures.ids.user)
                // The second request finishes immediately through the fallback while the first is still awaiting gate
                const secondResult = await second
                expect(secondResult.isOk() && secondResult.value.username).toBe("fallback")
                gate.resolve()
                const firstResult = await first
                expect(firstResult.isOk() && firstResult.value.username).toBe("once-only")
                expect(once.requests()).toHaveLength(1)
                expect(fallback.requests()).toHaveLength(1)
                expect((await once.next()).path).toBe(`/users/${test.fixtures.ids.user}`)
                return
            }
            await unwrap(
                Effect.scoped(
                    Effect.gen(function* () {
                        const test = yield* createNativeTestClient()
                        const fallback = test.rest.respond("GET /users/:id", {
                            body: test.fixtures.user({ username: "fallback" }),
                        })
                        const once = test.rest.respondOnce("GET /users/:id", async () => {
                            await gate.promise
                            return { body: test.fixtures.user({ username: "once-only" }) }
                        })
                        const firstFiber = yield* Effect.forkScoped(test.client.users.fetch(test.fixtures.ids.user))
                        const secondFiber = yield* Effect.forkScoped(test.client.users.fetch(test.fixtures.ids.user))
                        yield* Effect.yieldNow
                        const secondExit = yield* Fiber.await(secondFiber)
                        expect(Exit.isSuccess(secondExit) && secondExit.value.username).toBe("fallback")
                        gate.resolve()
                        const firstExit = yield* Fiber.await(firstFiber)
                        expect(Exit.isSuccess(firstExit) && firstExit.value.username).toBe("once-only")
                        expect(once.requests()).toHaveLength(1)
                        expect(fallback.requests()).toHaveLength(1)
                        const recorded = yield* once.next()
                        expect(recorded.path).toBe(`/users/${test.fixtures.ids.user}`)
                    }),
                ),
            )
        }
        await run()
    })

    test("can be removed before matching and validates matchers and responses", async () => {
        if (mode === "default") {
            await using test = createDefaultTestClient()
            test.rest.respond("GET /users/:id", { body: test.fixtures.user({ username: "base" }) })
            const once = test.rest.respondOnce("GET /users/:id", { body: test.fixtures.user({ username: "unused" }) })
            once.remove()
            const fetched = await test.client.users.fetch(test.fixtures.ids.user)
            expect(fetched.isOk() && fetched.value.username).toBe("base")
            expect(once.requests()).toEqual([])
            expect(() => test.rest.respondOnce("INVALID" as never, {})).toThrow(ConfigurationError)
            return
        }
        await unwrap(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient()
                    test.rest.respond("GET /users/:id", { body: test.fixtures.user({ username: "base" }) })
                    const once = test.rest.respondOnce("GET /users/:id", {
                        body: test.fixtures.user({ username: "unused" }),
                    })
                    once.remove()
                    const fetched = yield* test.client.users.fetch(test.fixtures.ids.user)
                    expect(fetched.username).toBe("base")
                    expect(once.requests()).toEqual([])
                    expect(() => test.rest.respondOnce("INVALID" as never, {})).toThrow(ConfigurationError)
                }),
            ),
        )
    })
})

describe.each(modes)("%s gateway.onCommand", (mode) => {
    test("answers client gateway commands on the originating shard and tracks async handlers in idle", async () => {
        const guildId = String(1n << 22n)
        const gate = Promise.withResolvers<void>()
        const observedErrors: unknown[] = []

        if (mode === "default") {
            await using test = createDefaultTestClient({ sharding: { totalShards: 2, shardIds: [1] } })
            test.client.on("gatewayError", (error) => {
                observedErrors.push(error)
            })
            const route = test.gateway.onCommand(15, async (command, controls) => {
                await gate.promise
                const data = command.d as { readonly nonce: string; readonly guild_ids: readonly string[] }
                controls.emit("GUILD_COUNTS_UPDATE", {
                    nonce: data.nonce,
                    counts: data.guild_ids.map((id) => ({ guild_id: id, member_count: 42, online_count: 7 })),
                })
                controls.emitGatewayError({ code: "VOICE_CHANNEL_FULL", message: "Full" })
            })
            await test.ready()
            const countsPromise = test.client.guilds.fetchCounts([guildId])
            const command = await route.next({ timeoutMs: 2_000 })
            expect(command).toMatchObject({ op: 15, shardId: 1 })
            expect(route.commands()).toHaveLength(1)

            // idle must wait until the async command handler finishes
            let idleSettled = false
            const idlePromise = test.idle({ timeoutMs: 2_000 }).then(() => {
                idleSettled = true
            })
            await new Promise((resolve) => setTimeout(resolve, 30))
            expect(idleSettled).toBe(false)

            gate.resolve()
            const counts = await countsPromise
            expect(counts.isOk()).toBe(true)
            if (counts.isOk()) {
                expect(counts.value.counts).toEqual([{ guildId, memberCount: 42, onlineCount: 7 }])
            }
            await idlePromise
            expect(idleSettled).toBe(true)
            expect(observedErrors).toEqual([{ shardId: 1, d: { code: "VOICE_CHANNEL_FULL", message: "Full" } }])
            return
        }

        await unwrap(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient({ sharding: { totalShards: 2, shardIds: [1] } })
                    yield* test.client.on("gatewayError", (error) =>
                        Effect.sync(() => {
                            observedErrors.push(error)
                        }),
                    )
                    const route = test.gateway.onCommand(15, async (command, controls) => {
                        await gate.promise
                        const data = command.d as { readonly nonce: string; readonly guild_ids: readonly string[] }
                        controls.emit("GUILD_COUNTS_UPDATE", {
                            nonce: data.nonce,
                            counts: data.guild_ids.map((id) => ({ guild_id: id, member_count: 42, online_count: 7 })),
                        })
                        controls.emitGatewayError({ code: "VOICE_CHANNEL_FULL", message: "Full" })
                    })
                    yield* test.ready()
                    const countsFiber = yield* Effect.forkScoped(test.client.guilds.fetchCounts([guildId]))
                    const command = yield* route.next({ timeoutMs: 2_000 })
                    expect(command).toMatchObject({ op: 15, shardId: 1 })
                    gate.resolve()
                    const counts = yield* Fiber.await(countsFiber)
                    expect(Exit.isSuccess(counts)).toBe(true)
                    if (Exit.isSuccess(counts)) {
                        expect(counts.value.counts).toEqual([{ guildId, memberCount: 42, onlineCount: 7 }])
                    }
                    yield* test.idle({ timeoutMs: 2_000 })
                    expect(observedErrors).toEqual([{ shardId: 1, d: { code: "VOICE_CHANNEL_FULL", message: "Full" } }])
                }),
            ),
        )
    })

    test("logs handler failures with testing.commandHandlerFailed, supports predicate matchers and fails next() on close", async () => {
        if (mode === "default") {
            const test = createDefaultTestClient()
            onTestFinished(() => test.shutdown())
            const older = test.gateway.onCommand(
                (command: TestGatewayCommand) => command.op === 3,
                () => {
                    throw new Error("older handler should be overridden")
                },
            )
            const newer = test.gateway.onCommand(3, async () => {
                throw new Error("simulated command handler error")
            })
            await test.ready()
            const update = await test.client.presence.set({ status: "online" })
            expect(update.isOk()).toBe(true)
            await test.idle()
            expect(older.commands()).toEqual([])
            expect(newer.commands()).toHaveLength(1)
            expect(test.logs()).toContainEqual(
                expect.objectContaining({
                    level: "error",
                    category: "gateway",
                    code: "testing.commandHandlerFailed",
                }),
            )

            // Timed out next() fails with TestTimeoutError
            const observer = test.gateway.onCommand(8)
            expect(await expectRejection(() => observer.next({ timeoutMs: 25 }))).toBeInstanceOf(TestTimeoutError)

            // Pending next() rejects with ClientClosedError on shutdown
            const pending = observer.next()
            await test.shutdown()
            expect(await expectRejection(() => pending)).toBeInstanceOf(ClientClosedError)
            expect(() => test.gateway.onCommand(-1)).toThrow(ConfigurationError)
            expect(() => test.gateway.onCommand(8, "not-a-fn" as never)).toThrow(ConfigurationError)
            return
        }

        const scope = Scope.makeUnsafe()
        const test = await unwrap(createNativeTestClient().pipe(Scope.provide(scope)))
        const newer = test.gateway.onCommand(3, async () => {
            throw new Error("simulated command handler error")
        })
        await unwrap(test.ready())
        await unwrap(test.client.presence.set({ status: "online" }))
        await unwrap(test.idle())
        expect(newer.commands()).toHaveLength(1)
        expect(test.logs()).toContainEqual(
            expect.objectContaining({
                level: "error",
                category: "gateway",
                code: "testing.commandHandlerFailed",
            }),
        )
        const observer = test.gateway.onCommand(8)
        expect(await expectRejection(() => unwrap(observer.next({ timeoutMs: 25 })))).toBeInstanceOf(TestTimeoutError)
        const pending = unwrap(observer.next())
        await unwrap(Scope.close(scope, Exit.void))
        expect(await expectRejection(() => pending)).toBeInstanceOf(ClientClosedError)
    })
})

describe.each(modes)("%s TestWorld and opt-in isolation", (mode) => {
    test("keeps unmatched 404 behavior unchanged when world is omitted or false and exposes world as an own property", async () => {
        if (mode === "default") {
            await using test = createDefaultTestClient()
            expect(Object.hasOwn(test, "world")).toBe(true)
            expect(test.world).toBeUndefined()
            const res = await test.client.guilds.fetch(test.fixtures.ids.guild)
            expect(res.isErr() && res.error).toMatchObject({ status: 404 })
            expect(test.logs().some((record) => record.code === "testing.unmatchedRequest")).toBe(true)

            await using optedOut = createDefaultTestClient({ world: false })
            expect(Object.hasOwn(optedOut, "world")).toBe(true)
            expect(optedOut.world).toBeUndefined()
            return
        }
        await unwrap(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient()
                    expect(Object.hasOwn(test, "world")).toBe(true)
                    expect(test.world).toBeUndefined()
                    const exit = yield* Effect.exit(test.client.guilds.fetch(test.fixtures.ids.guild))
                    expect(Exit.isFailure(exit)).toBe(true)
                    expect(test.logs().some((record) => record.code === "testing.unmatchedRequest")).toBe(true)
                }),
            ),
        )
    })

    test("answers seeded guild, role, channel, DM, member, user, application, stateful message and reaction REST routes", async () => {
        const customWorld = createDefaultTestWorld({
            guild: { name: "Arcade Guild" },
            botUser: { username: "arcade-bot" },
            roles: [{ name: "VIP", color: 0xffaa00 }],
            channels: [{ name: "announcements", topic: "News" }],
            members: [{ nick: "Guest" }],
            messages: [{ content: "Seeded hello" }],
        })

        const verify = async (runClient: (test: { readonly world: TestWorld | undefined }) => Promise<void>) => {
            if (mode === "default") {
                await using test = createDefaultTestClient({ world: customWorld })
                await runClient(test)
                const guild = await test.client.guilds.fetch(customWorld.guild.id)
                expect(guild.isOk() && guild.value.name).toBe("Arcade Guild")
                const guildList = await test.client.guilds.fetchPage()
                expect(guildList.isOk() && guildList.value).toHaveLength(1)

                const roles = await test.client.roles.fetchAll(customWorld.guild.id)
                expect(roles.isOk() && roles.value.map((role) => role.name)).toEqual(
                    expect.arrayContaining(["@everyone", "Moderator", "Bot", "VIP"]),
                )

                const channels = await test.client.channels.fetchAll(customWorld.guild.id)
                expect(channels.isOk() && channels.value.map((channel) => channel.name)).toEqual(
                    expect.arrayContaining(["general", "announcements"]),
                )

                const dm = await test.client.directMessages.fetch(customWorld.dmChannel.id)
                expect(dm.isOk() && dm.value.id).toBe(customWorld.dmChannel.id)
                const openedDm = await test.client.directMessages.open(customWorld.personas.moderator.user.id)
                expect(openedDm.isOk() && openedDm.value.recipients[0]?.id).toBe(customWorld.personas.moderator.user.id)

                const modMember = await test.client.members.fetch({
                    guildId: customWorld.guild.id,
                    userId: customWorld.personas.moderator.user.id,
                })
                expect(modMember.isOk() && modMember.value.username).toBe("moderator")
                const selfMember = await test.client.members.fetchSelf(customWorld.guild.id)
                expect(selfMember.isOk() && selfMember.value.username).toBe("arcade-bot")
                const memberPage = await test.client.members.fetchPage(customWorld.guild.id, { limit: 2 })
                expect(memberPage.isOk() && memberPage.value).toHaveLength(2)

                const selfUser = await test.client.users.fetchSelf()
                expect(selfUser.isOk() && selfUser.value.username).toBe("arcade-bot")
                const app = await test.client.application.fetch()
                expect(app.isOk() && app.value.name).toBe("arcade-bot")

                // Stateful message send, partial PATCH edit (preserving embeds/content), history & delete
                const sent = await test.client.messages.send(customWorld.channel.id, {
                    content: "Initial",
                    embeds: [{ title: "Card" }],
                })
                expect(sent.isOk()).toBe(true)
                const sentMsg = sent._unsafeUnwrap()
                expect(customWorld.messages.get(sentMsg.id)?.content).toBe("Initial")

                const edited = await test.client.messages.edit(sentMsg, { content: "Updated" })
                expect(edited.isOk()).toBe(true)
                const editedMsg = edited._unsafeUnwrap()
                expect(editedMsg.content).toBe("Updated")
                expect(editedMsg.embeds).toHaveLength(1)
                expect(editedMsg.embeds[0]?.title).toBe("Card")

                const history = await test.client.messages.fetchHistory(customWorld.channel.id, { limit: 10 })
                expect(history.isOk() && history.value.map((m) => m.content)).toEqual(["Updated", "Seeded hello"])

                // Reactions: add by bot, record users, paginate with { items, has_more, next_after }, delete cleans up
                await test.client.messages.addReaction(sentMsg, "👍")
                customWorld.recordReaction(sentMsg.id, "👍", customWorld.personas.owner.user.id, "add")
                customWorld.recordReaction(sentMsg.id, "👍", customWorld.personas.moderator.user.id, "add")
                const page1 = await test.client.messages.fetchReactionUsers(sentMsg, "👍", { limit: 2 })
                expect(page1.isOk()).toBe(true)
                const firstPage = page1._unsafeUnwrap()
                expect(firstPage.items).toHaveLength(2)
                expect(firstPage.hasMore).toBe(true)
                expect(firstPage.nextAfter).toBe(firstPage.items[1]?.id)
                const page2 = await test.client.messages.fetchReactionUsers(sentMsg, "👍", {
                    limit: 2,
                    after: firstPage.nextAfter!,
                })
                expect(page2.isOk() && page2.value.items).toHaveLength(1)
                expect(page2.isOk() && page2.value.hasMore).toBe(false)

                const deleted = await test.client.messages.delete(sentMsg)
                expect(deleted.isOk()).toBe(true)
                expect(customWorld.messages.has(sentMsg.id)).toBe(false)
                expect(customWorld.reactions(sentMsg.id)).toEqual([])
                return
            }

            await unwrap(
                Effect.scoped(
                    Effect.gen(function* () {
                        const test = yield* createNativeTestClient({ world: customWorld })
                        yield* Effect.promise(() => runClient(test))
                        const guild = yield* test.client.guilds.fetch(customWorld.guild.id)
                        expect(guild.name).toBe("Arcade Guild")
                        const sent = yield* test.client.messages.send(customWorld.channel.id, {
                            content: "Effect msg",
                            embeds: [{ title: "Effect Card" }],
                        })
                        const edited = yield* test.client.messages.edit(sent, { content: "Effect edited" })
                        expect(edited.content).toBe("Effect edited")
                        expect(edited.embeds[0]?.title).toBe("Effect Card")
                        yield* test.client.messages.addReaction(sent, "🔥")
                        const reactions = yield* test.client.messages.fetchReactionUsers(sent, "🔥")
                        expect(reactions.items.map((user) => user.id)).toEqual([customWorld.botUser.id])
                        expect(reactions.hasMore).toBe(false)
                        yield* test.client.messages.delete(sent)
                        expect(customWorld.reactions(sent.id)).toEqual([])
                    }),
                ),
            )
        }

        await verify(async (test) => {
            expect(test.world).toBe(customWorld)
            expect(customWorld.guildCreate().properties.name).toBe("Arcade Guild")
        })
    })

    test("world.install supports statefulMessages: false, onHandled observations and uninstall cleanup", async () => {
        if (mode !== "default") return
        await using test = createDefaultTestClient()
        const world = createDefaultTestWorld({ fixtures: test.fixtures })
        const handled: { path: string; status: number; deletedMessageId?: string }[] = []
        const uninstall = world.install(test.rest, {
            statefulMessages: false,
            onHandled: (event) => {
                handled.push({
                    path: event.request.path,
                    status: event.status,
                    ...(event.deletedMessageId === undefined ? {} : { deletedMessageId: event.deletedMessageId }),
                })
            },
        })
        const guild = await test.client.guilds.fetch(world.guild.id)
        expect(guild.isOk()).toBe(true)
        // With statefulMessages: false, POST /channels/:id/messages uses automatic echo and is not stored in world.messages
        const sent = await test.client.messages.send(world.channel.id, { content: "auto echoed" })
        expect(sent.isOk()).toBe(true)
        expect(world.messages.size).toBe(0)
        const del = await test.client.messages.delete(sent._unsafeUnwrap())
        expect(del.isOk()).toBe(true)
        expect(handled).toContainEqual(
            expect.objectContaining({ status: 204, deletedMessageId: sent._unsafeUnwrap().id }),
        )

        uninstall()
        const afterUninstall = await test.client.guilds.fetch(world.guild.id)
        expect(afterUninstall.isErr() && afterUninstall.error).toMatchObject({ status: 404 })
    })

    test("rejects invalid world options with ConfigurationError", async () => {
        if (mode === "default") {
            expect(() => createDefaultTestClient({ world: "yes" as never })).toThrow(ConfigurationError)
            expect(() => createDefaultTestClient({ world: { unknownKey: 1 } as never })).toThrow(ConfigurationError)
            return
        }
        const exit = await Effect.runPromiseExit(
            Effect.scoped(createNativeTestClient({ world: { unknownKey: 1 } as never })),
        )
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(ConfigurationError)
    })

    test("PATCH content: null clears content, DELETE validates channelId and GET messages centers around", async () => {
        const world = createDefaultTestWorld({
            channels: [{ id: "200", name: "other" }],
            messages: [
                { id: "1001", content: "m1" },
                { id: "1002", content: "m2" },
                { id: "1003", content: "m3" },
                { id: "1004", content: "m4" },
                { id: "1005", content: "m5" },
                { id: "1006", content: "m6" },
                { id: "1007", content: "m7" },
            ],
        })

        if (mode === "default") {
            await using test = createDefaultTestClient({ world })

            // PATCH with content: null clears text when paired with an embed (valid Fluxer edit)
            const sent = (
                await test.client.messages.send(world.channel.id, {
                    content: "Has text",
                    embeds: [{ title: "Old" }],
                })
            )._unsafeUnwrap()
            const cleared = (
                await test.client.messages.edit(sent, { content: null, embeds: [{ title: "Keep me" }] })
            )._unsafeUnwrap()
            expect(cleared.content).toBe("")
            expect(cleared.embeds).toHaveLength(1)
            expect(cleared.embeds[0]?.title).toBe("Keep me")
            expect(world.messages.get(sent.id)?.content).toBe("")

            // PATCH with a mismatched channelId returns 404 UNKNOWN_MESSAGE without overwriting or relocating the message
            const wrongEdit = await test.client.messages.edit(
                { id: sent.id, channelId: "200" },
                { content: "Cross-channel hijack" },
            )
            expect(wrongEdit.isErr() && wrongEdit.error).toMatchObject({
                status: 404,
                apiError: { providerCode: "UNKNOWN_MESSAGE" },
            })
            expect(world.messages.get(sent.id)?.channel_id).toBe(world.channel.id)
            expect(world.messages.get(sent.id)?.content).toBe("")
            expect(world.messages.get(sent.id)?.embeds).toHaveLength(1)

            // PATCH for a nonexistent messageId returns 404 UNKNOWN_MESSAGE without inserting a phantom message
            const missingEdit = await test.client.messages.edit(
                { id: "999999", channelId: world.channel.id },
                { content: "Phantom edit" },
            )
            expect(missingEdit.isErr() && missingEdit.error).toMatchObject({
                status: 404,
                apiError: { providerCode: "UNKNOWN_MESSAGE" },
            })
            expect(world.messages.has("999999")).toBe(false)

            // DELETE with a mismatched channelId returns 404 without deleting the message or its reactions
            world.recordReaction(sent.id, "👍", world.personas.owner.user.id, "add")
            const wrongDelete = await test.client.messages.delete({ id: sent.id, channelId: "200" })
            expect(wrongDelete.isErr() && wrongDelete.error).toMatchObject({ status: 404 })
            expect(world.messages.has(sent.id)).toBe(true)
            expect(world.reactions(sent.id)).toHaveLength(1)

            // Clean up sent message before checking around pagination on seeded messages 1001..1007
            expect((await test.client.messages.delete(sent)).isOk()).toBe(true)

            const centeredOdd = (
                await test.client.messages.fetchHistory(world.channel.id, { around: "1004", limit: 3 })
            )._unsafeUnwrap()
            expect(centeredOdd.map((m) => m.id)).toEqual(["1005", "1004", "1003"])

            const centeredFive = (
                await test.client.messages.fetchHistory(world.channel.id, { around: "1004", limit: 5 })
            )._unsafeUnwrap()
            expect(centeredFive.map((m) => m.id)).toEqual(["1006", "1005", "1004", "1003", "1002"])

            const single = (
                await test.client.messages.fetchHistory(world.channel.id, { around: "1004", limit: 1 })
            )._unsafeUnwrap()
            expect(single.map((m) => m.id)).toEqual(["1004"])

            const nearStart = (
                await test.client.messages.fetchHistory(world.channel.id, { around: "1001", limit: 4 })
            )._unsafeUnwrap()
            expect(nearStart.map((m) => m.id)).toEqual(["1004", "1003", "1002", "1001"])

            const nearEnd = (
                await test.client.messages.fetchHistory(world.channel.id, { around: "1007", limit: 4 })
            )._unsafeUnwrap()
            expect(nearEnd.map((m) => m.id)).toEqual(["1007", "1006", "1005", "1004"])

            return
        }

        await unwrap(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient({ world })
                    const sent = yield* test.client.messages.send(world.channel.id, {
                        content: "Effect text",
                        embeds: [{ title: "Old Effect" }],
                    })
                    const cleared = yield* test.client.messages.edit(sent, {
                        content: null,
                        embeds: [{ title: "Keep Effect" }],
                    })
                    expect(cleared.content).toBe("")
                    expect(cleared.embeds[0]?.title).toBe("Keep Effect")

                    const wrongEdit = yield* Effect.exit(
                        test.client.messages.edit(
                            { id: sent.id, channelId: "200" },
                            { content: "Effect cross-channel hijack" },
                        ),
                    )
                    expect(Exit.isFailure(wrongEdit)).toBe(true)
                    if (Exit.isFailure(wrongEdit)) {
                        expect(Cause.squash(wrongEdit.cause)).toMatchObject({
                            status: 404,
                            apiError: { providerCode: "UNKNOWN_MESSAGE" },
                        })
                    }
                    expect(world.messages.get(sent.id)?.channel_id).toBe(world.channel.id)
                    expect(world.messages.get(sent.id)?.content).toBe("")

                    const missingEdit = yield* Effect.exit(
                        test.client.messages.edit(
                            { id: "999998", channelId: world.channel.id },
                            { content: "Effect phantom edit" },
                        ),
                    )
                    expect(Exit.isFailure(missingEdit)).toBe(true)
                    if (Exit.isFailure(missingEdit)) {
                        expect(Cause.squash(missingEdit.cause)).toMatchObject({
                            status: 404,
                            apiError: { providerCode: "UNKNOWN_MESSAGE" },
                        })
                    }
                    expect(world.messages.has("999998")).toBe(false)

                    const wrongDelete = yield* Effect.exit(
                        test.client.messages.delete({ id: sent.id, channelId: "200" }),
                    )
                    expect(Exit.isFailure(wrongDelete)).toBe(true)
                    expect(world.messages.has(sent.id)).toBe(true)
                    yield* test.client.messages.delete(sent)

                    const centered = yield* test.client.messages.fetchHistory(world.channel.id, {
                        around: "1004",
                        limit: 3,
                    })
                    expect(centered.map((m) => m.id)).toEqual(["1005", "1004", "1003"])
                }),
            ),
        )
    })
})

describe.each(modes)("%s persona-aware bot.say and bot.react", (mode) => {
    interface BotDriver {
        readonly world: TestWorld | undefined
        ready(): Promise<void>
        say(content: string, options?: TestSayOptions): Promise<readonly WireMessage[]>
        react(
            target: string | WireMessage | { readonly id: string; readonly channelId?: string },
            emoji: string,
            options?: TestReactOptions,
        ): Promise<readonly WireMessage[]>
        fetchReactions(message: WireMessage, emoji: string): Promise<readonly string[]>
    }

    async function openWorldBot(withWorld: boolean): Promise<BotDriver> {
        if (mode === "default") {
            const bot = createDefaultTestBot({
                ...(withWorld ? { world: true } : {}),
                commands: {
                    prefix: "!",
                    commands: {
                        whoami: {
                            execute: ({ message, reply }) =>
                                reply(
                                    `${message.author.username}|${message.guildId ?? "dm"}|roles:${message.member?.roleIds.length ?? 0}`,
                                ),
                        },
                        poll: {
                            execute: ({ reply }) => reply("Vote now"),
                        },
                    },
                },
                events: {
                    messageReactionAdd: ({ event, client }) =>
                        client.messages.send(event.channelId, {
                            content: `added:${event.emoji.name}:${event.emoji.id ?? "unicode"}:${event.emoji.animated === true ? "anim" : "static"}:${event.userId}:${event.guildId ?? "dm"}`,
                        }),
                    messageReactionRemove: ({ event, client }) =>
                        client.messages.send(event.channelId, {
                            content: `removed:${event.emoji.name}:${event.userId}`,
                        }),
                },
            })
            onTestFinished(() => bot.shutdown())
            return {
                world: bot.world,
                ready: () => bot.ready(),
                say: (content, options) => bot.say(content, options),
                react: (target, emoji, options) => bot.react(target, emoji, options),
                fetchReactions: async (message, emoji) => {
                    const page = await bot.client.messages.fetchReactionUsers(
                        { id: message.id, channelId: message.channel_id },
                        emoji,
                    )
                    return page.isOk() ? page.value.items.map((user) => user.id) : []
                },
            }
        }
        const scope = Scope.makeUnsafe()
        onTestFinished(() => unwrap(Scope.close(scope, Exit.void)))
        const bot = await unwrap(
            createNativeTestBot({
                ...(withWorld ? { world: true } : {}),
                commands: {
                    prefix: "!",
                    commands: {
                        whoami: {
                            execute: ({ message, reply }) =>
                                reply(
                                    `${message.author.username}|${message.guildId ?? "dm"}|roles:${message.member?.roleIds.length ?? 0}`,
                                ),
                        },
                        poll: {
                            execute: ({ reply }) => reply("Vote now"),
                        },
                    },
                },
                events: {
                    messageReactionAdd: ({ event, client }) =>
                        client.messages.send(event.channelId, {
                            content: `added:${event.emoji.name}:${event.emoji.id ?? "unicode"}:${event.emoji.animated === true ? "anim" : "static"}:${event.userId}:${event.guildId ?? "dm"}`,
                        }),
                    messageReactionRemove: ({ event, client }) =>
                        client.messages.send(event.channelId, {
                            content: `removed:${event.emoji.name}:${event.userId}`,
                        }),
                },
            }).pipe(Scope.provide(scope)),
        )
        return {
            world: bot.world,
            ready: () => unwrap(bot.ready()),
            say: (content, options) => unwrap(bot.say(content, options)),
            react: (target, emoji, options) => unwrap(bot.react(target, emoji, options)),
            fetchReactions: async (message, emoji) => {
                const page = await unwrap(
                    bot.client.messages.fetchReactionUsers({ id: message.id, channelId: message.channel_id }, emoji),
                )
                return page.items.map((user) => user.id)
            },
        }
    }

    test("speaks as owner, moderator, member and dm personas and rejects persona without a world", async () => {
        const bot = await openWorldBot(true)
        await bot.ready()
        const world = bot.world!
        const [ownerReply] = await bot.say("!whoami", { persona: "owner" })
        const [modReply] = await bot.say("!whoami", { persona: "moderator" })
        const [memberReply] = await bot.say("!whoami", { persona: "member" })
        const [dmReply] = await bot.say("!whoami", { persona: "dm" })
        expect(ownerReply?.content).toBe(`owner|${world.guild.id}|roles:0`)
        expect(modReply?.content).toBe(`moderator|${world.guild.id}|roles:1`)
        expect(memberReply?.content).toBe(`member|${world.guild.id}|roles:0`)
        expect(dmReply?.content).toBe("owner|dm|roles:0")

        const noWorld = await openWorldBot(false)
        await noWorld.ready()
        expect(await expectRejection(() => noWorld.say("!whoami", { persona: "owner" }))).toBeInstanceOf(
            ConfigurationError,
        )
        expect(await expectRejection(() => noWorld.react("12345", "👍", { persona: "owner" }))).toBeInstanceOf(
            ConfigurationError,
        )
    })

    test("handles Unicode, name:id, <:name:id>, <a:name:id>, add/remove and syncs world reaction state", async () => {
        const bot = await openWorldBot(true)
        await bot.ready()
        const world = bot.world!

        const [poll] = await bot.say("!poll")
        expect(poll).toBeDefined()
        // Returned reply ID matches world.messages so string ID target infers channel cleanly
        expect(world.messages.get(poll!.id)?.content).toBe("Vote now")

        const [unicodeReply] = await bot.react(poll!, "👍", { persona: "moderator" })
        expect(unicodeReply?.content).toBe(
            `added:👍:unicode:static:${world.personas.moderator.user.id}:${world.guild.id}`,
        )
        expect(world.reactions(poll!.id)).toEqual([
            { emoji: "👍", count: 1, byBot: false, userIds: [world.personas.moderator.user.id] },
        ])
        expect(await bot.fetchReactions(poll!, "👍")).toEqual([world.personas.moderator.user.id])

        const [colonReply] = await bot.react(poll!.id, "fire:1001", { persona: "owner" })
        expect(colonReply?.content).toBe(`added:fire:1001:static:${world.personas.owner.user.id}:${world.guild.id}`)

        const [markupReply] = await bot.react({ id: poll!.id, channelId: poll!.channel_id }, "<:fire:1001>", {
            persona: "member",
        })
        expect(markupReply?.content).toBe(`added:fire:1001:static:${world.personas.member.user.id}:${world.guild.id}`)
        // Both "fire:1001" and "<:fire:1001>" merge into the same canonical reaction bucket
        expect(world.reactions(poll!.id).find((entry) => entry.emoji === "fire:1001")?.count).toBe(2)

        const [animReply] = await bot.react(poll!, "<a:party:2002>", { persona: "owner" })
        expect(animReply?.content).toBe(`added:party:2002:anim:${world.personas.owner.user.id}:${world.guild.id}`)

        const [removeReply] = await bot.react(poll!, "👍", { action: "remove", persona: "moderator" })
        expect(removeReply?.content).toBe(`removed:👍:${world.personas.moderator.user.id}`)
        expect(world.reactions(poll!.id).find((entry) => entry.emoji === "👍")).toBeUndefined()

        // Reacting to a DM reply omits guildId automatically
        const [dmPoll] = await bot.say("!poll", { persona: "dm" })
        const [dmReactReply] = await bot.react(dmPoll!, "👍", { persona: "dm" })
        expect(dmReactReply?.content).toBe(`added:👍:unicode:static:${world.personas.dm.user.id}:dm`)

        // Invalid emoji and target fail with ConfigurationError
        expect(await expectRejection(() => bot.react(poll!, "<:bad>"))).toBeInstanceOf(ConfigurationError)
        expect(await expectRejection(() => bot.react("not-an-id", "👍"))).toBeInstanceOf(ConfigurationError)
    })
})
