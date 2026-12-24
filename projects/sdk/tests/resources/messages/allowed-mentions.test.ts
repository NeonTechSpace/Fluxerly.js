import { Effect, Exit, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { AllowedMentions, createWebhookClient } from "../../../src/index.js"
import { createWebhookClient as createNativeWebhook } from "../../../src/effect.js"
import { validateMessageInput } from "../../../src/core.js"
import { createEdgeWebhookClient } from "../../../src/edge.js"
import { InputValidationFailure } from "../../../src/input-validation.js"
import { encodeEdit, encodeMessage } from "../../../src/internal/message.js"
import { modes, setup } from "../../support/both-apis.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"
import { settle } from "../../support/settle.js"

afterEach(() => void vi.unstubAllGlobals())

interface WireMentions {
    readonly parse?: readonly string[]
    readonly users?: readonly string[]
    readonly roles?: readonly string[]
}

/** Which of user 30, user 31, role 40, role 41 and everyone Fluxer lets through, or refused for a mixed request
 * (applyAllowedMentions in fluxer_api/src/api/channel/services/message/MessageMentionService.ts:205-275 at dceea4e2)
 */
function fluxerAllows(wire: WireMentions): readonly string[] | "refused" {
    const parse = wire.parse ?? (wire.users || wire.roles ? [] : ["users", "roles", "everyone"])
    const { users = [], roles = [] } = wire
    if (wire.parse !== undefined && parse.length > 0 && (users.length > 0 || roles.length > 0)) return "refused"
    return [
        ...["30", "31"].filter((id) => parse.includes("users") || users.includes(id)),
        ...["40", "41"].filter((id) => parse.includes("roles") || roles.includes(id)),
        ...(parse.includes("everyone") ? ["everyone"] : []),
    ]
}

/** What the caller asked for in the same terms */
const asked = (mentions: AllowedMentions): readonly string[] => [
    ...(mentions.users === "all" ? ["30", "31"] : (mentions.users ?? [])),
    ...(mentions.roles === "all" ? ["40", "41"] : (mentions.roles ?? [])),
    ...(mentions.everyone === true ? ["everyone"] : []),
]

const combinations: AllowedMentions[] = []
for (const users of [undefined, [], ["30"], "all"] as const)
    for (const roles of [undefined, [], ["40"], "all"] as const)
        for (const everyone of [undefined, false, true] as const)
            combinations.push({
                ...(users === undefined ? {} : { users }),
                ...(roles === undefined ? {} : { roles }),
                ...(everyone === undefined ? {} : { everyone }),
            })

// Fails on the old code: "all" was refused, so a bot could not allow every user or role in the text
test("every mix of listed and whole categories is sent as asked, or refused exactly where Fluxer refuses it", async () => {
    let edgeBody: { allowed_mentions?: WireMentions } | undefined
    const edge = createEdgeWebhookClient({
        id: "100",
        token: "tok_abc",
        fetch: async (_url, init) => {
            edgeBody = JSON.parse(String(init.body))
            return new Response(null, { status: 204 })
        },
    })
    let refusals = 0
    for (const allowedMentions of combinations) {
        const label = JSON.stringify(allowedMentions)
        const input = { content: "<@30> <@31> <@&40> <@&41> @everyone", allowedMentions }
        // Only embeds means Fluxer never reads the setting, so this request always shows how it would be encoded
        const encoded = encodeMessage("20", { embeds: [{ title: "x" }], allowedMentions }, "nonce")
        if (!("json" in encoded)) throw new Error(`An embed-only send was refused: ${label}`)
        const outcome = fluxerAllows((JSON.parse(encoded.json) as { allowed_mentions: WireMentions }).allowed_mentions)
        const refused = outcome === "refused"
        if (refused) refusals += 1
        else expect(outcome, label).toEqual(asked(allowedMentions))

        expect("json" in encodeMessage("20", input, "nonce"), label).toBe(!refused)
        expect(encodeEdit(input) instanceof InputValidationFailure, label).toBe(refused)
        expect(validateMessageInput(input).length > 0, label).toBe(refused)
        edgeBody = undefined
        expect((await edge.send(input, { wait: false })).ok, label).toBe(!refused)
        expect(edgeBody === undefined, label).toBe(refused)
        if (edgeBody !== undefined)
            expect(fluxerAllows((edgeBody as { allowed_mentions: WireMentions }).allowed_mentions), label).toEqual(
                asked(allowedMentions),
            )
    }
    // 7 mixes list IDs next to everyone, and 4 more list one kind next to all of the other kind
    expect(refusals).toBe(11)
    for (const wrong of [{ users: "everyone" }, { roles: "ALL" }])
        expect(encodeEdit({ content: "x", allowedMentions: wrong })).toBeInstanceOf(InputValidationFailure)
})

// Fluxer recomputes the stored mentions whenever allowed_mentions is present
// (fluxer_api/src/api/channel/services/message/MessageEditService.ts:198-214 at dceea4e2)
// Fails on the old code: Every edit sent an empty setting, which removed the stored mentions
test.each(modes)("%s edits send allowed_mentions only when the caller supplies it", async (mode) => {
    const bodies: Record<string, unknown>[] = []
    stubFetchWithHostedDiscovery(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)))
        return Response.json({
            id: "10",
            channel_id: "20",
            content: "x",
            webhook_id: "100",
            author: { id: "100", username: "fixture" },
        })
    })
    const target = { id: "10", channelId: "20" }
    const inputs = [
        { flags: 4 },
        { content: "<@30> moved" },
        { content: "<@30> moved", allowedMentions: undefined },
        { content: "<@30> moved", allowedMentions: AllowedMentions.none },
        { flags: 0, allowedMentions: { users: ["30"] } },
    ] as const
    const client = await setup(mode)
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    const credentials = { id: "100", token: "s".repeat(64) }
    const webhook =
        mode === "default"
            ? createWebhookClient(credentials)
            : await Effect.runPromise(createNativeWebhook(credentials).pipe(Scope.provide(scope)))
    onTestFinished(async () => void (await settle(webhook.shutdown() as never)))
    const edge = createEdgeWebhookClient({
        id: "100",
        token: "tok_abc",
        fetch: async (_url, init) => {
            bodies.push(JSON.parse(String(init.body)))
            return Response.json({ id: "10", channel_id: "20", content: "x" })
        },
    })
    const none = { parse: [], users: [], roles: [], replied_user: false }
    for (const edit of [
        (input: (typeof inputs)[number]) => settle(client.messages.edit(target, input as never) as never),
        (input: (typeof inputs)[number]) => settle(webhook.editMessage("10", input as never) as never),
        (input: (typeof inputs)[number]) => edge.editMessage("10", input as never),
    ]) {
        bodies.length = 0
        for (const input of inputs) await edit(input)
        expect(bodies).toEqual([
            { flags: 4 },
            { content: "<@30> moved" },
            { content: "<@30> moved" },
            { content: "<@30> moved", allowed_mentions: none },
            { flags: 0, allowed_mentions: { ...none, users: ["30"] } },
        ])
    }
})
