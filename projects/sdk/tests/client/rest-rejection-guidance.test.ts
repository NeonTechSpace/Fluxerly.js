import { Effect, Exit, Scope } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import {
    createWebhookClient,
    oauth,
    type FluxerlyError,
    type LoggingOptions,
    type MessageError,
} from "../../src/index.js"
import { createWebhookClient as createNativeWebhook, oauth as nativeOAuth } from "../../src/effect.js"
import { modes, setup, type Mode } from "../support/both-apis.js"
import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { captureLogs } from "../support/log-capture.js"
import { fixtures } from "../../src/internal/testing/fixtures.js"
import { expectErr, type Operation } from "../support/settle.js"

// What a REST failure tells the reader: a suggested fix, unrecognized Fluxer codes, the failing response field, and
// the Warn records that surface configuration problems even when the application handles the Result

afterEach(() => {
    vi.unstubAllGlobals()
})

const message = { id: "10", channel_id: "20", content: "x", author: { id: "30", username: "fixture" } }

/** A webhook client for one API style, closed when the current test finishes */
async function webhookClient(mode: Mode, logging?: LoggingOptions) {
    const options = { id: "100", token: "fixture-webhook-token", ...(logging === undefined ? {} : { logging }) }
    if (mode === "default") {
        const client = createWebhookClient(options)
        onTestFinished(async () => void (await client.shutdown()))
        return client
    }
    const scope = Scope.makeUnsafe()
    const client = await Effect.runPromise(createNativeWebhook(options).pipe(Scope.provide(scope)))
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return client
}

/** An OAuth client for one API style, closed when the current test finishes */
async function oauthClient(mode: Mode, logging?: LoggingOptions) {
    const config = {
        clientId: "1",
        clientSecret: "fixture-client-secret",
        ...(logging === undefined ? {} : { logging }),
    }
    if (mode === "default") {
        const client = oauth.create(config)
        onTestFinished(async () => void (await client.shutdown()))
        return client
    }
    const scope = Scope.makeUnsafe()
    const client = await Effect.runPromise(nativeOAuth.create(config).pipe(Scope.provide(scope)))
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return client
}

const exchange = { code: "fixture-code", redirectUri: "https://example.com/callback", codeVerifier: "a".repeat(43) }

describe.each(modes)("%s REST rejection guidance", (mode) => {
    async function sendHint(status: number, body: object): Promise<string | undefined> {
        stubFetchWithHostedDiscovery(async () => Response.json(body, { status }))
        const client = await setup(mode)
        return ((await expectErr(client.messages.send("20", { content: "x" }))) as FluxerlyError).hint
    }

    test.each([401, 403, 404])(
        "a send rejected with HTTP %i and no Fluxer code carries a suggested fix",
        async (status) => {
            expect(await sendHint(status, {})).toEqual(expect.any(String))
        },
    )

    test.each([
        { status: 403, body: { code: "MISSING_PERMISSIONS" } },
        { status: 403, body: { code: "MISSING_ACCESS" } },
        { status: 403, body: { code: "TWO_FACTOR_REQUIRED" } },
        {
            status: 400,
            body: { code: "INVALID_FORM_BODY", errors: [{ path: "content", code: "BASE_TYPE_MAX_LENGTH" }] },
        },
    ])("a send rejected with HTTP $status $body.code carries a fix specific to that code", async ({ status, body }) => {
        const specific = await sendHint(status, body)
        expect(specific).toEqual(expect.any(String))
        expect(specific).not.toBe(await sendHint(status, {}))
    })

    type AnyClient = Awaited<ReturnType<typeof setup>>
    const rejectMissingPermissions = () =>
        stubFetchWithHostedDiscovery(async () => Response.json({ code: "MISSING_PERMISSIONS" }, { status: 403 }))

    test.each<{
        operation: string
        call: (client: AnyClient) => Operation<unknown, unknown>
        permissions: string[]
        labels: string[]
    }>([
        {
            operation: "channels.edit",
            call: (client: AnyClient) => client.channels.edit("20", { name: "renamed" }),
            permissions: ["ManageChannels"],
            labels: ["Manage channels"],
        },
        {
            operation: "channels.setPermissionOverwrite",
            call: (client: AnyClient) =>
                client.channels.setPermissionOverwrite("20", { id: "50", type: "role", allow: 1n, deny: 0n }),
            permissions: ["ManageRoles"],
            // A channel's permission overrides show this permission under another title, so the hint names both
            labels: ["Manage roles", "Manage permissions"],
        },
        {
            operation: "channels.edit",
            call: (client: AnyClient) =>
                client.channels.edit("20", { permissionOverwrites: [{ id: "50", type: "role", allow: 1n, deny: 0n }] }),
            permissions: ["ManageChannels"],
            labels: ["Manage channels", "Manage roles", "Manage permissions"],
        },
        {
            operation: "channels.reorder",
            call: (client: AnyClient) =>
                client.channels.reorder("30", [{ id: "20", position: 1, syncPermissionsOnMove: true }]),
            permissions: ["ManageChannels"],
            labels: ["syncPermissionsOnMove", "Manage roles", "Manage permissions"],
        },
        {
            operation: "send",
            call: (client: AnyClient) => client.messages.send("20", "x"),
            permissions: ["SendMessages"],
            labels: ["Send messages"],
        },
        {
            operation: "pin",
            call: (client: AnyClient) => client.messages.pin({ id: "10", channelId: "20" }),
            permissions: ["PinMessages"],
            labels: ["Pin messages"],
        },
        {
            operation: "webhooks.create",
            call: (client: AnyClient) => client.webhooks.create("20", { name: "Relay" }),
            permissions: ["ManageWebhooks"],
            labels: ["Manage webhooks"],
        },
        {
            operation: "invites.fetchForGuild",
            call: (client: AnyClient) => client.invites.fetchForGuild("30"),
            permissions: ["ManageGuild"],
            labels: ["Manage community"],
        },
        {
            operation: "roles.create",
            call: (client: AnyClient) => client.roles.create("30", { name: "Helpers" }),
            permissions: ["ManageRoles"],
            labels: ["Manage roles"],
        },
        {
            operation: "members.ban",
            call: (client: AnyClient) => client.members.ban({ guildId: "30", userId: "40" }),
            permissions: ["BanMembers"],
            labels: ["Ban members"],
        },
    ])(
        "a missing-permission rejection of $operation names the permissions it needs",
        async ({ operation, call, permissions, labels }) => {
            rejectMissingPermissions()
            const error = (await expectErr(call(await setup(mode)))) as FluxerlyError
            expect(error.details).toMatchObject({
                operation,
                apiError: "MISSING_PERMISSIONS",
                requiredPermissions: permissions,
            })
            expect(Object.isFrozen(error.details.requiredPermissions)).toBe(true)
            for (const label of labels) expect(error.hint).toContain(label)
            // Fluxer answers a channel the bot cannot view with UNKNOWN_CHANNEL, so that cannot be the cause here
            // (fluxer_api/src/api/channel/services/BaseChannelAuthService.ts:368 at dceea4e2)
            expect(error.hint).not.toContain("View channel")
        },
    )

    // Fluxer hides messages from a bot without Read Message History behind the answer for a deleted one
    // (fluxer_api/src/api/channel/services/interaction/MessageInteractionGuards.ts:17-28 at dceea4e2)
    // Fails on the old code: The hint named only deleted IDs and hidden channels
    test.each([
        ["reply", (client: AnyClient) => client.messages.reply({ id: "10", channelId: "20" }, "x")],
        ["fetch", (client: AnyClient) => client.messages.fetch({ id: "10", channelId: "20" })],
        ["addReaction", (client: AnyClient) => client.messages.addReaction({ id: "10", channelId: "20" }, "👍")],
    ] as const)("an unknown message on %s names the history permission", async (_name, call) => {
        stubFetchWithHostedDiscovery(async () =>
            Response.json({ code: "UNKNOWN_MESSAGE", message: "x" }, { status: 404 }),
        )
        const error = (await expectErr(call(await setup(mode)) as Operation<unknown, unknown>)) as FluxerlyError
        expect(error.hint).toContain("Read message history")
        expect(error.details).not.toHaveProperty("requiredPermissions")
    })

    // Fluxer checks the caller's address on every route except discovery, and only user sessions can be exempt
    // (fluxer_api/src/api/middleware/IpBanMiddleware.ts:401-418, NetworkBlockExemptionMiddleware.ts:12-28 at dceea4e2)
    // Fails on the old code: The codes were unrecognized, and the hint blamed the bot's permissions
    test.each(["GLOBAL_IP_BANNED", "GLOBAL_IP_TEMPORARILY_BANNED", "GLOBAL_NETWORK_NOT_ALLOWED"])(
        "%s blames the host's network rather than the bot",
        async (code) => {
            stubFetchWithHostedDiscovery(async () => Response.json({ code, message: "x" }, { status: 403 }))
            const client = await setup(mode)
            const error = (await expectErr(client.messages.send("20", "x"))) as MessageError
            expect(error).toMatchObject({ apiError: { code: "networkBlocked", providerCode: code } })
            expect(error.hint).toContain("IP address")
            const automatic = await setup(mode, { sharding: { totalShards: "auto" } })
            const startup = (await expectErr(automatic.connect())) as FluxerlyError
            expect(startup).toMatchObject({ _tag: "ConnectionError", status: 403 })
            expect(startup.message).toContain(error.apiError!.explanation)
            expect(startup.message).not.toContain("community count")
            expect(startup.hint).toBe(error.hint)
        },
    )

    test("a missing-permission rejection of an operation without a known requirement keeps the general hint", async () => {
        rejectMissingPermissions()
        const client = await setup(mode)
        // Fluxer checks a different permission for an emoji or sticker that the bot created itself
        const emoji = (await expectErr(
            client.emojis.edit({ guildId: "30", id: "50" }, { name: "renamed" }),
        )) as FluxerlyError
        const sticker = (await expectErr(client.stickers.delete({ guildId: "30", id: "50" }))) as FluxerlyError
        const known = (await expectErr(client.roles.create("30", { name: "Helpers" }))) as FluxerlyError
        for (const error of [emoji, sticker]) expect(error.details).not.toHaveProperty("requiredPermissions")
        expect(emoji.hint).toEqual(expect.any(String))
        expect(emoji.hint).toBe(sticker.hint)
        expect(emoji.hint).not.toBe(known.hint)
    })

    test("other rejections of an operation with a known requirement list no permissions", async () => {
        stubFetchWithHostedDiscovery(async () => Response.json({ code: "MISSING_ACCESS" }, { status: 403 }))
        const error = (await expectErr((await setup(mode)).channels.edit("20", { name: "renamed" }))) as FluxerlyError
        expect(error.details).not.toHaveProperty("requiredPermissions")
        expect(error.hint).not.toContain("Manage channels")
    })

    test("an unrecognized Fluxer code is kept in details and the message instead of being dropped", async () => {
        stubFetchWithHostedDiscovery(async () =>
            Response.json({ code: "SOMETHING_NEW", message: "private" }, { status: 403 }),
        )
        const client = await setup(mode)
        const error = await expectErr(client.messages.send("20", { content: "x" }))
        expect(error).toMatchObject({ apiError: null, details: { providerCode: "SOMETHING_NEW" } })
        expect((error as FluxerlyError).message).toContain("SOMETHING_NEW")
        expect((error as FluxerlyError).message).not.toContain("private")
    })

    test("a rejected credential gets the fix for the credential the request sent", async () => {
        let body: unknown = {}
        stubFetchWithHostedDiscovery(async () => Response.json(body, { status: 401 }))
        const bot = (await expectErr((await setup(mode)).messages.send("20", "x"))) as FluxerlyError
        const webhook = (await expectErr((await webhookClient(mode)).send("x"))) as FluxerlyError
        const client = await oauthClient(mode)
        const user = (await expectErr(client.fetchIdentity("fixture-access-token"))) as FluxerlyError
        const exchanged = (await expectErr(client.exchangeCode(exchange))) as FluxerlyError
        // An RFC invalid_client answer names the client credentials even on a call that sent the user's token
        body = { error: "invalid_client" }
        const invalidClient = (await expectErr(client.fetchIdentity("fixture-access-token"))) as FluxerlyError
        for (const error of [bot, webhook, user, exchanged, invalidClient])
            expect(error.hint).toEqual(expect.stringMatching(/\S/))
        expect(new Set([bot.hint, webhook.hint, user.hint, exchanged.hint]).size).toBe(4)
        expect(invalidClient.hint).toBe(exchanged.hint)
    })

    test("OAuth and cleanup errors keep an unrecognized Fluxer code and the failing response field", async () => {
        stubFetchWithHostedDiscovery(async () =>
            Response.json({ code: "SOMETHING_NEW", message: "private" }, { status: 400 }),
        )
        const identity = (await expectErr(
            (await oauthClient(mode)).fetchIdentity("fixture-access-token"),
        )) as FluxerlyError
        expect(identity).toMatchObject({ apiError: null, details: { providerCode: "SOMETHING_NEW" } })
        expect(identity.message).toContain("SOMETHING_NEW")
        expect(identity.message).not.toContain("private")
        const client = await setup(mode)
        const selection = { authorId: "30", maxScanned: 10, maxSelected: 1 }
        const rejected = (await expectErr(client.messages.previewCleanup("20", selection))) as FluxerlyError
        expect(rejected).toMatchObject({
            reason: "rejected",
            details: { providerCode: "SOMETHING_NEW" },
            cause: { details: { providerCode: "SOMETHING_NEW" } },
        })
        expect(rejected.message).toContain("SOMETHING_NEW")
        stubFetchWithHostedDiscovery(async () => Response.json([{ ...message, channel_id: "21" }]))
        const unusable = (await expectErr(client.messages.previewCleanup("20", selection))) as FluxerlyError
        expect(unusable).toMatchObject({ reason: "response", details: { responseField: expect.any(String) } })
        expect((unusable.cause as FluxerlyError).details.responseField).toBe(unusable.details.responseField)
    })

    test("an unrecognized validation code keeps its field path, and an empty validation list adds no empty text", async () => {
        stubFetchWithHostedDiscovery(async (url) =>
            Response.json(
                String(url).includes("/messages/10")
                    ? { code: "INVALID_FORM_BODY", errors: [] }
                    : { code: "INVALID_FORM_BODY", errors: [{ path: "content", code: "BASE_TYPE_MAX_LENGTH" }] },
                { status: 400 },
            ),
        )
        const client = await setup(mode)
        const sent = (await expectErr(client.messages.send("20", { content: "x" }))) as FluxerlyError & {
            apiError: { validationErrors: readonly { providerCode: string; path?: string }[] }
        }
        expect(sent.apiError.validationErrors).toEqual([
            expect.objectContaining({ providerCode: "BASE_TYPE_MAX_LENGTH", path: "content" }),
        ])
        expect(sent.message).toContain("content")
        const edited = (await expectErr(
            client.messages.edit({ id: "10", channelId: "20" }, { content: "x" }),
        )) as FluxerlyError
        // No separator is left without text between it and the next separator
        expect(edited.message).not.toMatch(/[.;,:]\s*[.;,]/)
    })

    test("a response with an unexpected shape names the failing field and logs one Warn", async () => {
        stubFetchWithHostedDiscovery(async (url) =>
            Response.json(
                String(url).includes("/messages/10") ? { ...message, channel_id: "21" } : { id: "20", type: "weird" },
            ),
        )
        const logs = captureLogs()
        const client = await setup(mode, { logging: logs.logging })
        const channel = await expectErr(client.channels.fetch("20"))
        expect(channel).toMatchObject({ reason: "response", details: { responseField: expect.any(String) } })
        // A failing field path is named in the message, not only in details
        expect((channel as FluxerlyError).message).toContain(String((channel as FluxerlyError).details.responseField))
        const fetched = await expectErr(client.messages.fetch({ id: "10", channelId: "20" }))
        expect(fetched).toMatchObject({ reason: "response", details: { responseField: "channelMismatch" } })
        const warnings = logs.withCode("rest.responseRejected")
        expect(warnings.map((record) => [record.level, record.fields?.field])).toEqual([
            ["warn", (channel as FluxerlyError).details.responseField],
            ["warn", "channelMismatch"],
        ])
    })

    test("a success status other than the expected one names the status check in the error and its Warn", async () => {
        stubFetchWithHostedDiscovery(async () => new Response(null, { status: 204 }))
        const logs = captureLogs()
        const client = await setup(mode, { logging: logs.logging })
        const fetched = await expectErr(client.messages.fetch({ id: "10", channelId: "20" }))
        expect(fetched).toMatchObject({ reason: "response", status: 204, details: { responseField: "status" } })
        // A named check is described, not reported as a missing field called status
        expect((fetched as FluxerlyError).message).not.toContain("Field status")
        expect(logs.withCode("rest.responseRejected").map((record) => record.fields?.field)).toEqual(["status"])
    })

    test("a well-formed answer for a different resource names that check, not the last field read", async () => {
        const member = { user: { id: "31", username: "other" }, roles: [], joined_at: "2026-01-01T00:00:00.000Z" }
        stubFetchWithHostedDiscovery(async (url) =>
            Response.json(
                String(url).includes("/profile")
                    ? {
                          user: {
                              ...member.user,
                              discriminator: "0001",
                              global_name: null,
                              avatar: null,
                              avatar_color: null,
                              flags: 0,
                          },
                          user_profile: { bio: null, pronouns: null, banner: null, accent_color: null },
                      }
                    : { ...member, nick: null, avatar: null, banner: null, mute: false, deaf: false },
            ),
        )
        const client = await setup(mode)
        for (const failed of [
            await expectErr(client.members.fetch({ guildId: "20", userId: "30" })),
            await expectErr(client.users.fetchProfile("30")),
        ]) {
            expect(failed).toMatchObject({ reason: "response", details: { responseField: "targetMismatch" } })
            expect((failed as FluxerlyError).message).not.toContain("Field")
        }
    })

    test("a well-formed resource for another ID names the target check", async () => {
        // Each body is valid for its own ID, so the only fault is that it describes a different resource
        const invite = {
            code: "FixtureCode",
            type: 0,
            channel: { id: "21", type: 0, name: null },
            guild: { id: "20", name: "Guild" },
            presence_count: 1,
            max_age: 86400,
            member_count: 2,
            temporary: false,
            created_at: "2026-09-09T00:00:00.000Z",
            expires_at: null,
            uses: 0,
            max_uses: 0,
        }
        const bodies: Record<string, unknown> = {
            "GET /users/30": fixtures.user({ id: "31" }),
            "GET /guilds/20": fixtures.guild({ id: "21" }),
            "GET /channels/20": fixtures.channel({ id: "21", guild_id: "20" }),
            "POST /users/@me/channels": { id: "50", type: 1, recipients: [fixtures.user({ id: "31" })] },
            "PATCH /guilds/20": fixtures.guild({ id: "21" }),
            "PATCH /channels/20": fixtures.channel({ id: "21", guild_id: "20" }),
            "PATCH /channels/40": fixtures.thread({ id: "41", guild_id: "20" }),
            "GET /guilds/20/threads/active": { threads: [fixtures.thread({ id: "40", guild_id: "21" })], members: [] },
            "POST /channels/20/invites": invite,
        }
        const requested: string[] = []
        stubFetchWithHostedDiscovery(async (url, init) => {
            const key = `${init.method ?? "GET"} ${new URL(url).pathname.replace(/^\/api\/v1/, "")}`
            requested.push(key)
            return Response.json(bodies[key])
        })
        const client = await setup(mode)
        for (const failed of [
            await expectErr(client.users.fetch("30")),
            await expectErr(client.guilds.fetch("20")),
            await expectErr(client.channels.fetch("20")),
            await expectErr(client.directMessages.open("30")),
            await expectErr(client.guilds.edit("20", { name: "fixture" })),
            await expectErr(client.channels.edit("20", { name: "fixture" })),
            await expectErr(client.threads.edit("40", { name: "fixture" })),
            await expectErr(client.threads.fetchActive("20")),
            await expectErr(client.invites.create("20")),
        ]) {
            expect(failed).toMatchObject({ reason: "response", details: { responseField: "targetMismatch" } })
        }
        // Every case reached the response it was written for
        expect(requested).toEqual(Object.keys(bodies))
    })

    test("a hierarchy check keeps the failing step's unrecognized code, response field and error", async () => {
        let body: unknown = { code: "SOMETHING_NEW" }
        let status = 403
        stubFetchWithHostedDiscovery(async () => Response.json(body, { status }))
        const client = await setup(mode)
        const member = { guildId: "20", userId: "30" }
        const rejected = (await expectErr(client.members.fetchCanManage(member))) as FluxerlyError
        expect(rejected).toMatchObject({
            operation: "members.fetchCanManage",
            reason: "rejected",
            details: { providerCode: "SOMETHING_NEW", read: true },
            cause: { details: { providerCode: "SOMETHING_NEW" } },
        })
        expect(rejected.message).toContain("SOMETHING_NEW")
        body = { id: "20", type: "weird" }
        status = 200
        const unusable = (await expectErr(client.members.fetchCanManage(member))) as FluxerlyError
        expect(unusable).toMatchObject({ reason: "response", details: { responseField: expect.any(String) } })
        expect((unusable.cause as FluxerlyError).details.responseField).toBe(unusable.details.responseField)
    })

    test("401 and 403 rejections log one deduplicated Warn with the Fluxer code even when the Result is handled", async () => {
        stubFetchWithHostedDiscovery(async () => Response.json({ code: "MISSING_PERMISSIONS" }, { status: 403 }))
        const logs = captureLogs()
        const client = await setup(mode, { logging: { ...logs.logging, categories: { rest: "debug" } } })
        for (let attempt = 0; attempt < 3; attempt++) await expectErr(client.messages.send("20", { content: "x" }))
        const warnings = logs.withCode("rest.rejected")
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toMatchObject({
            level: "warn",
            status: 403,
            route: "/channels/:id/messages",
            fields: { apiError: "MISSING_PERMISSIONS", hint: expect.any(String) },
        })
        // Debug request records carry the Fluxer code too
        expect(logs.withCode("rest.request").map((record) => record.fields?.apiError)).toEqual([
            "MISSING_PERMISSIONS",
            "MISSING_PERMISSIONS",
            "MISSING_PERMISSIONS",
        ])
    })

    test("a refused permission overwrite logs its overwrite-specific hint and permissionBits.refusedGrants", async () => {
        stubFetchWithHostedDiscovery(async () => Response.json({ code: "MISSING_PERMISSIONS" }, { status: 403 }))
        const setLogs = captureLogs()
        const setClient = await setup(mode, { logging: setLogs.logging })
        const setErr = (await expectErr(
            setClient.channels.setPermissionOverwrite("20", { id: "50", type: "role", allow: 1n, deny: 0n }),
        )) as FluxerlyError
        const removeLogs = captureLogs()
        const removeClient = await setup(mode, { logging: removeLogs.logging })
        const removeErr = (await expectErr(
            removeClient.channels.removePermissionOverwrite("20", "50"),
        )) as FluxerlyError
        const genericRoleErr = (await expectErr(
            (await setup(mode)).roles.create("30", { name: "Helpers" }),
        )) as FluxerlyError

        for (const [logs, method, err] of [
            [setLogs, "PUT", setErr],
            [removeLogs, "DELETE", removeErr],
        ] as const) {
            const logged = logs.withCode("rest.rejected")
            expect(logged).toEqual([
                expect.objectContaining({
                    level: "warn",
                    status: 403,
                    route: "/channels/:id/permissions/:id",
                    fields: expect.objectContaining({
                        method,
                        hint: expect.stringContaining("permissionBits.refusedGrants"),
                    }),
                }),
            ])
            const loggedHint = String(logged[0]!.fields?.hint)
            expect(loggedHint).toContain("Manage roles")
            expect(err.hint).toContain("Manage roles")
            expect(err.hint).toContain("permissionBits.refusedGrants")
            expect(err.hint).not.toBe(genericRoleErr.hint)
        }
        expect(setErr.hint).not.toBe(removeErr.hint)
        expect(setLogs.withCode("rest.rejected")[0]!.fields?.hint).not.toBe(
            removeLogs.withCode("rest.rejected")[0]!.fields?.hint,
        )
    })

    test("refused operations log the permission advice their operation error gives, and ban guidance differs from unban", async () => {
        rejectMissingPermissions()
        const sendLogs = captureLogs()
        const sendErr = (await expectErr(
            (await setup(mode, { logging: sendLogs.logging })).messages.send("20", "x"),
        )) as FluxerlyError
        const sendLoggedHint = sendLogs.withCode("rest.rejected")[0]?.fields?.hint
        expect(sendErr.hint).toContain("Send messages in threads")
        expect(sendLoggedHint).toContain("Send messages in threads")

        const banLogs = captureLogs()
        const banErr = (await expectErr(
            (await setup(mode, { logging: banLogs.logging })).members.ban({ guildId: "30", userId: "40" }),
        )) as FluxerlyError
        const unbanLogs = captureLogs()
        const unbanErr = (await expectErr(
            (await setup(mode, { logging: unbanLogs.logging })).members.unban({ guildId: "30", userId: "40" }),
        )) as FluxerlyError
        const banLoggedHint = banLogs.withCode("rest.rejected")[0]?.fields?.hint
        const unbanLoggedHint = unbanLogs.withCode("rest.rejected")[0]?.fields?.hint
        expect(banErr.hint).toContain("Ban members")
        expect(banLoggedHint).toEqual(expect.stringMatching(/\S/))
        expect(unbanErr.hint).toContain("Ban members")
        expect(unbanLoggedHint).toContain("Ban members")
        // Fluxer checks role hierarchy for bans but not unbans, so the two operations give distinct guidance
        expect(banErr.hint).not.toBe(unbanErr.hint)
        expect(banLoggedHint).not.toBe(unbanLoggedHint)
    })

    test("a webhook refused a message it did not send logs a webhook-specific hint distinct from bot permission hints", async () => {
        rejectMissingPermissions()
        const logs = captureLogs()
        const webhook = await webhookClient(mode, logs.logging)
        const error = (await expectErr(webhook.fetchMessage("10"))) as FluxerlyError
        const botError = (await expectErr(
            (await setup(mode)).messages.fetch({ id: "10", channelId: "20" }),
        )) as FluxerlyError
        expect(error.hint).toEqual(expect.stringMatching(/\S/))
        expect(error.hint).not.toBe(botError.hint)
        expect(error.details).not.toHaveProperty("requiredPermissions")
        expect(logs.withCode("rest.rejected")).toEqual([
            expect.objectContaining({
                fields: expect.objectContaining({ hint: error.hint }),
            }),
        ])
    })

    test("webhook and OAuth clients log a rejected credential once through their logging option", async () => {
        let body: unknown = {}
        stubFetchWithHostedDiscovery(async () => Response.json(body, { status: 401 }))
        const webhookLogs = captureLogs()
        const webhook = await webhookClient(mode, webhookLogs.logging)
        let webhookFailure: FluxerlyError | undefined
        for (let attempt = 0; attempt < 2; attempt++)
            webhookFailure = (await expectErr(webhook.send("x"))) as FluxerlyError
        expect(webhookFailure?.hint).toEqual(expect.stringMatching(/\S/))
        expect(webhookLogs.withCode("rest.rejected")).toEqual([
            expect.objectContaining({
                level: "warn",
                status: 401,
                fields: expect.objectContaining({ hint: webhookFailure!.hint }),
            }),
        ])
        const oauthLogs = captureLogs()
        const client = await oauthClient(mode, oauthLogs.logging)
        // A rejected user access token concerns one user, so it is only returned
        await expectErr(client.fetchIdentity("fixture-access-token"))
        expect(oauthLogs.withCode("rest.rejected")).toEqual([])
        let exchangeFailure: FluxerlyError | undefined
        for (let attempt = 0; attempt < 2; attempt++)
            exchangeFailure = (await expectErr(client.exchangeCode(exchange))) as FluxerlyError
        body = { error: "invalid_client" }
        const invalidClientFailure = (await expectErr(client.fetchIdentity("fixture-access-token"))) as FluxerlyError
        expect(exchangeFailure?.hint).toEqual(expect.stringMatching(/\S/))
        expect(invalidClientFailure.hint).toBe(exchangeFailure?.hint)
        expect(oauthLogs.withCode("rest.rejected")).toEqual(
            ["oauth.exchangeCode", "oauth.fetchIdentity"].map((operation) =>
                expect.objectContaining({
                    level: "warn",
                    status: 401,
                    fields: expect.objectContaining({
                        operation,
                        hint: exchangeFailure!.hint,
                    }),
                }),
            ),
        )
        // The client secret never appears in a record
        expect(JSON.stringify(oauthLogs.records)).not.toContain("fixture-client-secret")
    })

    // Fluxer answers a wrong or deleted webhook token with UNKNOWN_WEBHOOK and HTTP 404, not 401
    test("a webhook token refused with UNKNOWN_WEBHOOK logs one Warn with the token fix", async () => {
        stubFetchWithHostedDiscovery(async () => Response.json({ code: "UNKNOWN_WEBHOOK" }, { status: 404 }))
        const logs = captureLogs()
        const webhook = await webhookClient(mode, logs.logging)
        let failure: FluxerlyError | undefined
        for (let attempt = 0; attempt < 2; attempt++) failure = (await expectErr(webhook.send("x"))) as FluxerlyError
        expect(failure?.hint).toEqual(expect.stringMatching(/\S/))
        expect(logs.withCode("rest.rejected")).toEqual([
            expect.objectContaining({
                level: "warn",
                status: 404,
                fields: expect.objectContaining({
                    apiError: "UNKNOWN_WEBHOOK",
                    hint: failure!.hint,
                }),
            }),
        ])
        // A bot-authenticated lookup of a missing webhook is an ordinary missing resource
        const botLogs = captureLogs()
        const client = await setup(mode, { logging: botLogs.logging })
        const botFailure = (await expectErr(client.webhooks.fetch("100"))) as FluxerlyError
        expect(failure!.hint).not.toBe(botFailure.hint)
        expect(botLogs.records.filter((record) => record.category === "rest")).toEqual([])
    })

    test("other client rejections stay at Debug", async () => {
        stubFetchWithHostedDiscovery(async () => Response.json({ code: "UNKNOWN_CHANNEL" }, { status: 404 }))
        const logs = captureLogs()
        const client = await setup(mode, { logging: logs.logging })
        await expectErr(client.messages.send("20", { content: "x" }))
        expect(logs.records.filter((record) => record.category === "rest")).toEqual([])
    })
})
