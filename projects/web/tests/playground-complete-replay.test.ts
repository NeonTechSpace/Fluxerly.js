import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { createStarterProjectFiles } from "../src/lib/playground-export.ts"
import { ReplayRecorder, turnsMatch } from "../src/lib/playground-replay.ts"
import { decodeShareState, encodeShareState, parseSharePayload, type PlaygroundScenarioStep } from "../src/lib/playground-share.ts"
import type { ParentToSandboxMessage, SandboxToParentMessage } from "../src/playground-runtime/protocol.ts"
import { runDownloads } from "./support/playground-downloads.ts"
import { startSandboxVm } from "./support/playground-vm.ts"

type Run = Extract<SandboxToParentMessage, { type: "runResult" }>
type Action = Extract<ParentToSandboxMessage, { type: "say" | "emit" | "clock" | "react" | "vote" }>
type Result = Extract<SandboxToParentMessage, { type: "sayResult" | "reactResult" | "voteResult" }>

const pollBot = `import { defineBot, orThrow } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            poll: {
                description: "Vote",
                execute: ({ reply }) => reply({
                    content: "Date",
                    poll: { question: "When?", answers: [{ text: "Friday" }, { text: "Saturday" }] },
                }),
            },
            update: {
                description: "Edit a reply",
                execute: async ({ client, message }) => {
                    const sent = orThrow(await client.messages.send(message.channelId, "Before"))
                    orThrow(await client.messages.edit(sent, "After\\u2028a line\\u2029a paragraph with \\"quotes\\""))
                },
            },
        },
    },
})`

// Exercise a complete path from a real in-memory server through a link and into an offline test
// Each negative case changes the observable behavior, leaving the expected conversation intact
test("private tickets, seeded role reactions, join events, time and public votes survive a download", async () => {
    const sandbox = await startSandboxVm()
    let runId = 0
    const downloads = new Map<string, Record<string, string>>()
    const changed = new Map<string, Record<string, string>>()
    try {
        for (const [example, entry] of [
            ["tickets", "bot-effect.ts"],
            ["welcome", "bot.js"],
            ["reaction-roles", "bot.ts"],
            ["moderation", "bot.ts"],
            ["poll", "bot.ts"],
        ] as const) {
            const code = example === "poll"
                ? pollBot
                : readFileSync(new URL("../../sdk/examples/" + example + "/" + entry, import.meta.url), "utf8")
            const mode = entry === "bot-effect.ts" ? "effect" : "default"
            const recorder = new ReplayRecorder()
            async function start() {
                sandbox.send({ type: "run", runId: ++runId, code, mode })
                const run = structuredClone(await sandbox.nextMessage("runResult")) as unknown as Run
                assert.ok(run.ok, run.error?.message)
                recorder.start(run)
                return run
            }
            const scenario: PlaygroundScenarioStep[] = []
            async function act(input: Action) {
                recorder.post(input)
                sandbox.send(input)
                const type = input.type === "react" || input.type === "vote" ? input.type + "Result" : "sayResult"
                const result = structuredClone(await sandbox.nextMessage(type)) as unknown as Result
                assert.ok(result.ok, result.error?.message)
                const turn = recorder.finish(result)
                if (typeof turn === "string") assert.fail(turn)
                scenario.push(turn)
                return result
            }
            const run = await start()
            const persona = "member"
            let mutate: (source: string) => string
            if (example === "tickets") {
                const opened = await act({ type: "say", persona, content: "!ticket", requestId: 1 })
                assert.deepEqual(scenario[0]!.channels?.[0]?.viewers, ["member", "moderator", "owner"])
                await act({ type: "say", persona, content: "!close", requestId: 2, channelId: opened.replies[0]!.channelId })
                assert.equal(scenario[1]?.channels?.[0]?.removed, true)
                await act({ type: "clock", ms: 60_000, requestId: 3 })
                mutate = (source) => source.replace('deny: ["ViewChannel"]', 'allow: ["ViewChannel"]')
            } else if (example === "welcome") {
                await act({ type: "emit", event: "GUILD_MEMBER_ADD", persona, requestId: 1 })
                assert.equal(scenario[0]?.replies.length, 1)
                mutate = (source) => source.replace("guildMemberAdd:", "guildMemberRemove:")
            } else if (example === "reaction-roles") {
                const messageId = run.replies![0]!.id
                await act({ type: "react", persona, messageId, emoji: "✅", action: "add", requestId: 1 })
                await act({ type: "react", persona, messageId, emoji: "✅", action: "remove", requestId: 2 })
                assert.equal(scenario[0]?.members?.[0]?.roles.length, 1)
                assert.deepEqual(scenario[1]?.members?.[0]?.roles, [])
                mutate = (source) => source.replace('name: "Notifications"', 'name: "Unrelated"')
            } else if (example === "moderation") {
                const member = run.telemetry.world!.members.find((actor) => actor.persona === persona)!
                await act({ type: "say", persona, content: "Hi", requestId: 1 })
                await act({ type: "say", persona, content: "Hello", requestId: 2 })
                await act({ type: "say", persona: "owner", content: "!clear 2", requestId: 3 })
                assert.deepEqual(scenario[2]?.deleted, ["input:1", "input:0"])
                await act({ type: "say", persona: "owner", content: "!timeout <@" + member.id + "> 1m", requestId: 4 })
                assert.equal(scenario[3]?.channels?.[0]?.writers.includes(persona), false)
                mutate = (source) => source.replace(/orThrow\(await client\.messages\.cleanup\(plan\)\)/, '{ selectedMessageIds: ["1", "2"] }')
            } else {
                const sent = await act({ type: "say", persona, content: "!poll", requestId: 1 })
                await act({ type: "vote", persona, messageId: sent.replies[0]!.id, answerIds: [2], requestId: 2 })
                assert.deepEqual(scenario[1]?.edits?.[0]?.poll?.counts, [0, 1])
                await act({ type: "say", persona: "dm", content: "!update", requestId: 3 })
                assert.equal(scenario[2]?.replies[0]?.channel, "dm")
                assert.equal(scenario[2]?.edits?.[0]?.content, "After\u2028a line\u2029a paragraph with \"quotes\"")
                mutate = (source) => source.replace("Saturday", "Sunday")
            }
            const token = await encodeShareState({ preset: example, mode, code, scenario })
            assert.ok(token)
            const decoded = await decodeShareState(token)
            assert.deepEqual(decoded?.scenario, scenario)
            await start()
            for (const [index, step] of decoded!.scenario!.entries()) {
                const request = recorder.request(step, index + 10)
                if (typeof request === "string") assert.fail(request)
                await act(request)
                assert.ok(turnsMatch(step, scenario.at(-1)!))
            }
            const filename = entry.endsWith(".js") ? "bot.js" : "bot.ts"
            const files = createStarterProjectFiles({ code, mode, scenario: decoded!.scenario, filename })
            downloads.set(example, files)
            const modified = mutate(files[filename]!)
            assert.notEqual(modified, files[filename])
            changed.set(example, { ...files, [filename]: modified })
        }
    } finally {
        await sandbox.close()
    }
    runDownloads(downloads)
    runDownloads(changed, changed.size)
})

test("links refuse unknown actions, future replies, secrets in server data and unbounded clock jumps", () => {
    const step = { version: 2, content: "!test", persona: "member", replies: [] } as const
    for (const invalid of [
        { action: { type: "emit", event: "OTHER" } },
        { action: { type: "clock", ms: 86_400_001 } },
        { action: { type: "vote", target: 0, answerIds: [1] } },
        { action: { type: "react", target: -1, emoji: "Bearer secret", action: "add" } },
        { channels: [{ name: "password=secret", viewers: [], writers: [] }] },
        { deleted: [0] },
        { deleted: ["input:1"] },
        { edits: [{ target: -1, content: "token=abc" }] },
        { members: [{ persona: "member", present: true, roles: ["secret=abc"], banned: false }] },
    ]) {
        assert.equal(parseSharePayload({ code: pollBot, scenario: [{ ...step, ...invalid }] }), null)
    }
})
