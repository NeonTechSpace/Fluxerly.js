import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import { describe, expect, test } from "vitest"
import { GuildDisabledOperations } from "../../src/guilds.js"
import { decodeGuild } from "../../src/internal/guilds.js"
import { InstanceResolver, instanceConfiguration } from "../../src/internal/instance.js"
import { decodeMessageSearchPage, encodeMessageSearch } from "../../src/internal/message-search.js"
import { searchMessagePagination } from "../../src/internal/message-search-workflow.js"
import { UserFlags } from "../../src/users.js"
import type { ClientOwner } from "../../src/internal/client.js"
import type { Message } from "../../src/messages.js"
import type { MessageSearchPage, MessageSearchQuery } from "../../src/message-search.js"

describe("UserFlags and Guild.disabledOperations", () => {
    test("exports frozen UserFlags matching Fluxer UserConstants", () => {
        expect(UserFlags).toEqual({
            Staff: 1,
            Partner: 4,
            BugHunter: 8,
            FriendlyBot: 16,
            FriendlyBotManualApproval: 32,
            Spammer: 64,
            ProfileHidden: 128,
        })
        expect(Object.isFrozen(UserFlags)).toBe(true)
    })

    test("exports frozen GuildDisabledOperations and decodes Guild.disabledOperations", () => {
        expect(GuildDisabledOperations).toEqual({
            PushNotifications: 1,
            EveryoneMentions: 2,
            TypingEvents: 4,
            InstantInvites: 8,
            SendMessage: 16,
            Reactions: 32,
            MemberListUpdates: 64,
            Polls: 128,
        })
        expect(Object.isFrozen(GuildDisabledOperations)).toBe(true)

        const guild = decodeGuild({
            id: "100",
            name: "Guild",
            owner_id: "1",
            features: [],
            disabled_operations: GuildDisabledOperations.SendMessage | GuildDisabledOperations.Reactions,
        })
        expect(guild?.disabledOperations).toBe(48)

        const omitted = decodeGuild({ id: "100", name: "Guild", owner_id: "1", features: [] })
        expect(omitted).not.toHaveProperty("disabledOperations")

        expect(
            decodeGuild({ id: "100", name: "Guild", owner_id: "1", features: [], disabled_operations: -1 }),
        ).toBeUndefined()
    })
})

describe("Message search cursor past page 400", () => {
    test("encodes cursor mutually exclusively with page and preserves non-empty response cursors", () => {
        const encoded = encodeMessageSearch({ guildId: "100" }, { limit: 10, cursor: ["1700000000", "42"] })
        expect(encoded).not.toHaveProperty("detail")
        if ("json" in encoded) {
            expect(JSON.parse(encoded.json)).toEqual({
                scope: "current",
                context_guild_id: "100",
                hits_per_page: 10,
                cursor: ["1700000000", "42"],
            })
        }

        // Combining page and cursor fails locally
        expect(encodeMessageSearch({ guildId: "100" }, { page: 2, cursor: ["a"] })).toHaveProperty(
            "detail.constraint",
            "relationship",
        )
        // Empty, oversized (>16), non-string and sparse cursors fail locally
        expect(encodeMessageSearch({ guildId: "100" }, { cursor: [] })).toHaveProperty("detail.path", "query.cursor")
        expect(encodeMessageSearch({ guildId: "100" }, { cursor: Array(17).fill("a") })).toHaveProperty(
            "detail.path",
            "query.cursor",
        )
        expect(encodeMessageSearch({ guildId: "100" }, { cursor: new Array(1) })).toHaveProperty(
            "detail.path",
            "query.cursor",
        )

        const decoded = decodeMessageSearchPage({
            messages: [],
            channels: [],
            total: 10_500,
            hits_per_page: 25,
            page: 1,
            cursor: ["1700000000", "42"],
        })
        expect(decoded && !decoded.indexing ? decoded.cursor : undefined).toEqual(["1700000000", "42"])
        expect(decoded && !decoded.indexing ? Object.isFrozen(decoded.cursor) : false).toBe(true)
    })

    function makeSearchOwner(respond: (query: MessageSearchQuery, callIndex: number) => MessageSearchPage<Message>) {
        const calls: MessageSearchQuery[] = []
        const owner = {
            subscribe: () => () => {},
            searchMessages: (_context: unknown, query: MessageSearchQuery) =>
                Effect.sync(() => {
                    calls.push(query)
                    return respond(query, calls.length)
                }),
        } as unknown as ClientOwner<Message>
        return { owner, calls }
    }

    function fakeMessage(id: string): Message {
        return Object.freeze({ id, channelId: "20", authorId: "1", content: "hi" }) as unknown as Message
    }

    test("iterates past page 400 using Elasticsearch cursor when page echoes 1", async () => {
        const { owner, calls } = makeSearchOwner((query, index) => {
            if (index <= 400) {
                return {
                    indexing: false,
                    messages: [fakeMessage(String(index))],
                    channels: [],
                    threads: [],
                    total: 402,
                    hitsPerPage: 1,
                    page: index,
                    cursor: [`sort-${index}`, String(index)],
                }
            }
            // Past page 400, Fluxer echoes page: 1 and uses cursor
            expect(query.page).toBeUndefined()
            expect(query.cursor).toEqual([`sort-${index - 1}`, String(index - 1)])
            return {
                indexing: false,
                messages: [fakeMessage(String(index))],
                channels: [],
                threads: [],
                total: 402,
                hitsPerPage: 1,
                page: 1,
                cursor: [`sort-${index}`, String(index)],
            }
        })

        const pagination = await Effect.runPromise(
            searchMessagePagination(owner, { guildId: "100" }, {}, { maxItems: 402, pageSize: 1, maxPages: 405 }),
        )
        const collected: string[] = []
        while (true) {
            const next = await Effect.runPromise(pagination.next)
            if (next === undefined) break
            collected.push(next.id)
        }
        expect(collected).toHaveLength(402)
        expect(collected[400]).toBe("401")
        expect(collected[401]).toBe("402")
        expect(calls[399]!.page).toBe(400)
        expect(calls[400]!.cursor).toEqual(["sort-400", "400"])
        expect(calls[401]!.cursor).toEqual(["sort-401", "401"])
    })

    test("fails with pageLimit past page 400 without cursor and cursorStalled when cursor repeats or returns empty", async () => {
        // Missing cursor (single-channel / Meilisearch) -> pageLimit
        const noCursor = makeSearchOwner((_query, index) => ({
            indexing: false,
            messages: [fakeMessage(String(index))],
            channels: [],
            threads: [],
            total: 405,
            hitsPerPage: 1,
            page: index,
        }))
        const p1 = await Effect.runPromise(
            searchMessagePagination(
                noCursor.owner,
                { channelId: "20" },
                {},
                { maxItems: 405, pageSize: 1, maxPages: 405 },
            ),
        )
        let exit1: Exit.Exit<Message | undefined, unknown> = Exit.succeed(undefined)
        for (let i = 0; i < 401; i++) {
            exit1 = await Effect.runPromiseExit(p1.next)
            if (Exit.isFailure(exit1)) break
        }
        expect(Exit.isFailure(exit1)).toBe(true)
        if (Exit.isFailure(exit1) && exit1.cause.reasons[0]?._tag === "Fail")
            expect(exit1.cause.reasons[0].error).toMatchObject({ _tag: "PaginationError", reason: "pageLimit" })

        // Repeated cursor -> cursorStalled
        const stalled = makeSearchOwner((_query, index) => ({
            indexing: false,
            messages: [fakeMessage(String(index))],
            channels: [],
            threads: [],
            total: 405,
            hitsPerPage: 1,
            page: index <= 400 ? index : 1,
            cursor: index <= 400 ? [`k-${index}`] : ["k-400"],
        }))
        const p2 = await Effect.runPromise(
            searchMessagePagination(
                stalled.owner,
                { guildId: "100" },
                {},
                { maxItems: 405, pageSize: 1, maxPages: 405 },
            ),
        )
        let exit2: Exit.Exit<Message | undefined, unknown> = Exit.succeed(undefined)
        for (let i = 0; i < 401; i++) {
            exit2 = await Effect.runPromiseExit(p2.next)
            if (Exit.isFailure(exit2)) break
        }
        expect(Exit.isFailure(exit2)).toBe(true)
        if (Exit.isFailure(exit2) && exit2.cause.reasons[0]?._tag === "Fail")
            expect(exit2.cause.reasons[0].error).toMatchObject({ _tag: "PaginationError", reason: "cursorStalled" })

        // Empty messages past page 400 -> cursorStalled
        const emptyPast400 = makeSearchOwner((_query, index) => ({
            indexing: false,
            messages: index <= 400 ? [fakeMessage(String(index))] : [],
            channels: [],
            threads: [],
            total: 405,
            hitsPerPage: 1,
            page: index <= 400 ? index : 1,
            cursor: [`e-${index}`],
        }))
        const p3 = await Effect.runPromise(
            searchMessagePagination(
                emptyPast400.owner,
                { guildId: "100" },
                {},
                { maxItems: 405, pageSize: 1, maxPages: 405 },
            ),
        )
        let exit3: Exit.Exit<Message | undefined, unknown> = Exit.succeed(undefined)
        for (let i = 0; i < 401; i++) {
            exit3 = await Effect.runPromiseExit(p3.next)
            if (Exit.isFailure(exit3)) break
        }
        expect(Exit.isFailure(exit3)).toBe(true)
        if (Exit.isFailure(exit3) && exit3.cause.reasons[0]?._tag === "Fail")
            expect(exit3.cause.reasons[0].error).toMatchObject({ _tag: "PaginationError", reason: "cursorStalled" })

        // Rejects cursor in filters
        const badFilter = await Effect.runPromiseExit(
            searchMessagePagination(
                stalled.owner,
                { guildId: "100" },
                { cursor: ["x"] } as unknown as Record<string, never>,
                { maxItems: 10 },
            ),
        )
        expect(Exit.isFailure(badFilter)).toBe(true)
    })
})

describe("ResolvedInstance.limits discovery decoding", () => {
    function baseDiscovery(extra: Record<string, unknown> = {}) {
        return {
            api_code_version: 1,
            endpoints: {
                api_public: "https://api.instance.example",
                gateway: "wss://gateway.instance.example",
                media: "https://media.instance.example",
                static_cdn: "https://cdn.instance.example",
                webapp: "https://app.instance.example",
                invite: "https://invite.instance.example",
            },
            features: { presigned_attachment_uploads: false },
            ...extra,
        }
    }

    async function resolveWith(doc: Record<string, unknown>) {
        const scope = Scope.makeUnsafe()
        const config = instanceConfiguration({ url: "https://instance.example" })
        if (config instanceof Error) throw config
        const resolver = new InstanceResolver(config, scope, {
            http: async () => Response.json(doc),
        })
        try {
            return await Effect.runPromiseExit(resolver.resolveInfo())
        } finally {
            await Effect.runPromise(resolver.shutdown())
            await Effect.runPromise(Scope.close(scope, Exit.void))
        }
    }

    test("returns limits: null when omitted and deep-freezes valid limits", async () => {
        const withoutLimits = await resolveWith(baseDiscovery())
        expect(Exit.isSuccess(withoutLimits)).toBe(true)
        if (Exit.isSuccess(withoutLimits)) expect(withoutLimits.value.limits).toBeNull()

        const withLimits = await resolveWith(
            baseDiscovery({
                limits: {
                    version: 2,
                    traitDefinitions: ["premium", "verified"],
                    rules: [
                        {
                            id: "rule-premium",
                            filters: { traits: ["premium"], guildFeatures: ["DISCOVERABLE"] },
                            overrides: { max_message_length: 4000, max_attachments: 20 },
                        },
                    ],
                    defaultsHash: "abc123",
                },
            }),
        )
        expect(Exit.isSuccess(withLimits)).toBe(true)
        if (Exit.isSuccess(withLimits)) {
            const { limits } = withLimits.value
            expect(limits).toEqual({
                version: 2,
                traitDefinitions: ["premium", "verified"],
                rules: [
                    {
                        id: "rule-premium",
                        filters: { traits: ["premium"], guildFeatures: ["DISCOVERABLE"] },
                        overrides: { max_message_length: 4000, max_attachments: 20 },
                    },
                ],
                defaultsHash: "abc123",
            })
            expect(Object.isFrozen(limits)).toBe(true)
            expect(Object.isFrozen(limits!.traitDefinitions)).toBe(true)
            expect(Object.isFrozen(limits!.rules)).toBe(true)
            expect(Object.isFrozen(limits!.rules[0])).toBe(true)
            expect(Object.isFrozen(limits!.rules[0]!.filters)).toBe(true)
            expect(Object.isFrozen(limits!.rules[0]!.overrides)).toBe(true)
        }
    })

    test("rejects malformed limits as an invalid discovery document", async () => {
        for (const badLimits of [
            "not-an-object",
            { version: -1, traitDefinitions: [], rules: [], defaultsHash: "x" },
            { version: 2, traitDefinitions: [1], rules: [], defaultsHash: "x" },
            { version: 2, traitDefinitions: [], rules: [{ id: "r", overrides: { a: "bad" } }], defaultsHash: "x" },
            {
                version: 2,
                traitDefinitions: [],
                rules: [{ id: "r", filters: { traits: "bad" }, overrides: {} }],
                defaultsHash: "x",
            },
        ]) {
            const exit = await resolveWith(baseDiscovery({ limits: badLimits }))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail")
                expect(exit.cause.reasons[0].error).toMatchObject({ _tag: "ConnectionError", reason: "protocol" })
        }
    })
})
