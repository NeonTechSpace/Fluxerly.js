import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import type { ParentToSandboxMessage, SandboxToParentMessage } from "../src/playground-runtime/protocol.ts"
import { startSandboxVm } from "./support/playground-vm.ts"

type Action = Extract<ParentToSandboxMessage, { requestId: number } | { runId: number }>
type Command<T = Action> = T extends Action ? Omit<T, "requestId" | "runId"> : never
type Result = Extract<SandboxToParentMessage, { ok: boolean }>

async function startCommunity() {
    const vm = await startSandboxVm(true)
    let id = 0
    const send = async (command: Command, ok = true) => {
        id++
        vm.send({ ...command, runId: id, requestId: id })
        const kind = command.type === "clock" || command.type === "emit" ? "say" : command.type
        const result = structuredClone(await vm.nextMessage(`${kind}Result`)) as unknown as Result
        assert.equal(result.ok, ok, result.error?.message ?? command.type)
        assert.equal("runId" in result ? result.runId : result.requestId, id)
        const world = result.telemetry.world
        assert.ok(world)
        const replies = "replies" in result ? (result.replies ?? []) : []
        return { result, world, replies, member: world.members.find((m) => m.persona === "member") }
    }
    return { send, close: vm.close }
}

test("Starter bots run with real channels, member permissions, setup messages, events and time jumps", async (t) => {
    const { send, close } = await startCommunity()
    t.after(close)
    for (const file of ["bot.ts", "bot.js", "bot-effect.ts"]) {
        await t.test(file, async () => {
            const run = (example: string) =>
                send({
                    type: "run",
                    mode: file === "bot-effect.ts" ? "effect" : "default",
                    code: readFileSync(new URL(`../../sdk/examples/${example}/${file}`, import.meta.url), "utf8"),
                })
            const initial = await run("tickets")
            assert.ok(initial.world.botPermissions.includes("ManageRoles"))
            assert.ok(initial.world.clockAvailable)
            const open = () => send({ type: "say", persona: "member", content: "!ticket" })
            const opened = await open()
            const channel = opened.world.channels.find((item) => item.id !== initial.world.channelId)
            assert.ok(channel)
            const privateReply = opened.replies.find((item) => item.channelId === channel.id)
            assert.ok(privateReply)
            assert.ok(
                opened.replies.some(
                    (item) => item.channelId === initial.world.channelId && item.content.includes(channel.id),
                ),
            )
            assert.ok(channel.writers.includes("member"))
            assert.ok(channel.writers.includes("moderator"))
            assert.ok(!channel.viewers.includes("outsider"))
            const action = { channelId: channel.id, persona: "outsider" } as const
            await send({ ...action, type: "say", content: "!close" }, false)
            await send({ ...action, type: "react", messageId: privateReply.id, emoji: "✅", action: "add" }, false)
            const blocked = await open()
            assert.ok(!blocked.replies.some((item) => item.content.includes(channel.id)))
            const advanced = await send({ type: "clock", ms: 61_000 })
            assert.equal(advanced.world.clockMs, 61_000)
            const existing = await open()
            assert.ok(existing.replies.some((item) => item.content.includes(channel.id)))
            const closed = await send({ type: "say", channelId: channel.id, persona: "moderator", content: "!close" })
            assert.deepEqual(closed.world.channels, initial.world.channels)

            const welcome = await run("welcome")
            assert.ok(welcome.member)
            const joined = await send({ type: "emit", event: "GUILD_MEMBER_ADD", persona: "member" })
            assert.ok(joined.replies[0] && joined.replies[0].content.includes(welcome.member.id))
            assert.ok(joined.replies[0].embeds.length > 0)

            const panel = await run("reaction-roles")
            const message = panel.replies[0]
            const reaction = message?.reactions?.find((item) => item.byBot)
            assert.ok(message && reaction)
            const react = (action: "add" | "remove") =>
                send({ type: "react", messageId: message.id, persona: "member", emoji: reaction.emoji, action })
            const assigned = await react("add")
            const role = assigned.member?.roles.find((role) => !panel.member?.roles.includes(role))
            assert.ok(role && assigned.world.roles.some(({ id }) => id === role))
            assert.deepEqual((await react("remove")).member?.roles, panel.member?.roles)

            const moderation = await run("moderation")
            assert.ok(moderation.member)
            const recent: string[] = []
            for (const content of ["first", "second", "third"]) {
                const { result } = await send({ type: "say", content, persona: "member" })
                assert.ok(result.type === "sayResult" && result.inputId)
                recent.push(result.inputId)
            }
            const cleared = await send({ type: "say", persona: "moderator", content: "!clear 3" })
            assert.ok(cleared.result.type === "sayResult")
            assert.deepEqual(cleared.result.deletedIds, recent.reverse())
            const muted = await send({ type: "say", persona: "owner", content: `!timeout ${moderation.member.id} 1m` })
            assert.ok(muted.world.channels[0]?.viewers.includes("member"))
            assert.ok(!muted.world.channels[0]?.writers.includes("member"))
            assert.ok(!muted.world.channels[0]?.reactors?.includes("member"))
            await send({ type: "say", persona: "member", content: "!ping" }, false)
            assert.ok(muted.replies[0])
            await send(
                { type: "react", messageId: muted.replies[0].id, persona: "member", emoji: "✅", action: "add" },
                false,
            )
            const expired = await send({ type: "clock", ms: 61_000 })
            assert.ok(expired.world.channels[0]?.writers.includes("member"))
            await send({ type: "say", persona: "member", content: "back" })
            const banned = await send({ type: "say", persona: "owner", content: `!ban ${moderation.member.id}` })
            assert.ok(banned.world.bans.includes(moderation.member.id))
            assert.equal(banned.member, undefined)
            await send({ type: "say", persona: "member", content: "!ping" }, false)

            await run("small-bot")
            const arrival = await send({ type: "emit", event: "GUILD_MEMBER_ADD", persona: "member" })
            assert.ok(arrival.member && arrival.replies[0]?.content.includes(arrival.member.id))
            await send({ type: "fault", fault: "429" })
            const retried = await send({ type: "say", persona: "owner", content: "!ping" })
            assert.equal(retried.replies.length, 1)
            assert.ok(retried.result.telemetry.requests.some((req) => req.status === 429))
        })
    }
})

test("Default bot permissions and configured responders cannot invent successful deliveries", async (t) => {
    const { send, close } = await startCommunity()
    t.after(close)
    const bot = `import { defineBot } from "@neontechspace/fluxerly"
export const bot = defineBot({
    commands: { prefix: "!", commands: {
        open: { execute: ({ client, message }) => client.channels.create(message.guildId, { name: "test", type: 0 }) },
        ping: { execute: ({ reply }) => reply("hello") },
    } },
})`
    const initial = await send({ type: "run", mode: "default", code: bot })
    const refused = await send({ type: "say", content: "!open" })
    assert.deepEqual(refused.world.channels, initial.world.channels)
    assert.ok(refused.result.telemetry.requests.some((req) => req.status === 403))
    await send({ type: "clock", ms: 1 }, false)

    await send({
        type: "run",
        mode: "default",
        code:
            bot +
            `
export const simulateWorld = ({ createTestWorld }) => createTestWorld()
export const configureSimulate = ({ world }) => ({
    world,
    rest: (rest) => rest.respondOnce("POST /channels/:id/messages", { status: 200, body: { id: "123" } }),
})`,
    })
    const invalid = await send({ type: "say", content: "!ping" })
    assert.deepEqual(invalid.replies, [])
    const accepted = await send({ type: "say", content: "!ping" })
    assert.equal(accepted.replies.length, 1)
    assert.equal(accepted.replies[0]?.channelId, accepted.world.channelId)
})

test("Code that starts a process supervisor learns that the browser sandbox has none", async (t) => {
    const vm = await startSandboxVm(true)
    t.after(vm.close)
    for (const [mode, code] of [
        ["default", 'import { supervisor } from "@neontechspace/fluxerly"\nsupervisor.create({ entry: "./worker.js", totalShards: 1 })'],
        [
            "effect",
            'import { supervisor } from "@neontechspace/fluxerly/effect"\nimport { Effect } from "effect"\nawait Effect.runPromise(Effect.scoped(supervisor.create({ entry: "./worker.js", totalShards: 1 })))',
        ],
    ] as const) {
        vm.send({ type: "run", mode, code, runId: 1 })
        const result = structuredClone(await vm.nextMessage("runResult")) as unknown as Result
        assert.equal(result.ok, false)
        assert.match(result.error?.message ?? "", /supervisor is unavailable/)
    }
})
