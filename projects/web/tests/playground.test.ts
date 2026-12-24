import assert from "node:assert/strict"
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { constants as zlibConstants, crc32 as zlibCrc32 } from "node:zlib"
import { bundlePlaygroundRuntime, runtimeFileName } from "../scripts/playground-runtime.mjs"
import { playgroundPresets } from "../src/islands/playground-presets.ts"
import type { SandboxToParentMessage } from "../src/playground-runtime/protocol.ts"
import { buildZipBytes, createStarterProjectFiles, toRunnableBot } from "../src/lib/playground-export.ts"
import { decodeShareState } from "../src/lib/playground-share.ts"
import {
    clampSplit,
    defaultWideMidPct,
    defaultWideSplitPct,
    maxSplitPct,
    minSplitPct,
    parseStoredPanePref,
    parseStoredSplitPct,
    parseStoredWideSplits,
    resolveEffectivePanes,
} from "../src/lib/playground-layout.ts"
import { relative as shimRelative, resolve as shimResolve } from "../src/playground-runtime/shims/node-misc.ts"
import { startSandboxVm } from "./support/playground-vm.ts"
import { attrValue, hasClass } from "./support/html-markup.ts"
import {
    bundleIslandCjs,
    createReactHooksHarness,
    findElement,
    findElements,
    loadIslandModule,
} from "./support/island-harness.ts"

const webRoot = dirname(dirname(fileURLToPath(import.meta.url)))

test("public polls in the sandbox deliver persona vote changes to both bot APIs", async () => {
    const sandbox = await startSandboxVm(true)
    let requestId = 0
    try {
        for (const mode of ["default", "effect"]) {
            sandbox.send({
                type: "run", runId: ++requestId, mode,
                code: `import { defineBot } from "@neontechspace/fluxerly${mode === "effect" ? "/effect" : ""}"
const poll = { question: "Day?", answers: [{ text: "Friday" }, { text: "Saturday" }, { text: "Neither" }] }
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            poll: { execute: ({ reply }) => reply({ poll }) },
            private: { execute: ({ reply }) => reply({ poll: { ...poll, anonymousVoting: true } }) },
        },
    },
    events: {
        messagePollVoteAdd: ({ client, event }) => event.answerId === 3
            ? client.messages.endPoll(event)
            : client.messages.send(event.channelId, "Added " + event.answerId),
        messagePollVoteRemove: ({ client, event }) => client.messages.send(event.channelId, "Removed " + event.answerId),
    },
})`,
            })
            assert.equal((await sandbox.nextMessage("runResult")).ok, true)
            const send = async (content: string) => {
                sandbox.send({ type: "say", content, requestId: ++requestId })
                const result = await sandbox.nextMessage("sayResult")
                assert.equal(result.ok, true, JSON.stringify(result.error))
                return (result.replies as { id: string; poll: { question: { text: string }; results: object } }[])[0]!
            }
            const vote = async (messageId: string, answerIds: number[], persona = "member") => {
                sandbox.send({ type: "vote", requestId: ++requestId, messageId, answerIds, persona })
                const result = await sandbox.nextMessage("voteResult")
                return structuredClone(result) as Extract<SandboxToParentMessage, { type: "reactResult" | "voteResult" }>
            }
            const message = await send("!poll")
            assert.equal(message.poll.question.text, "Day?")
            const first = await vote(message.id, [1])
            assert.equal(first.ok, true, JSON.stringify(first.error))
            assert.equal(first.replies[0]?.content, "Added 1")
            assert.deepEqual(first.edits[0]?.poll?.votes, { member: [1] })
            await vote(message.id, [2], "moderator")
            const changed = await vote(message.id, [2])
            assert.deepEqual(changed.edits[0]?.poll?.votes, { moderator: [2], member: [2] })
            assert.deepEqual(changed.edits[0]?.poll?.results?.answer_counts, [{ id: 2, count: 2 }])
            assert.deepEqual(changed.replies.map((reply) => reply.content).sort(), ["Added 2", "Removed 1"])
            assert.equal((await vote(message.id, [])).edits[0]?.poll?.results?.total_votes, 1)
            const closed = await vote(message.id, [3])
            assert.equal(closed.edits[0]?.poll?.results?.is_finalized, true)
            assert.equal((await vote(message.id, [])).ok, false)
            const hidden = await send("!private")
            assert.equal("answer_counts" in hidden.poll.results, false)
            assert.equal((await vote(hidden.id, [1])).ok, false)
        }
    } finally {
        await sandbox.close()
    }
})

test("public poll controls replace, add or withdraw answers and lock after close", async () => {
    const source = await bundleIslandCjs(join(webRoot, "src/islands/PlaygroundPoll.tsx"))
    const { PlaygroundPoll } = loadIslandModule<typeof import("../src/islands/PlaygroundPoll")>(source)
    const actions: number[][] = []
    const render = (multiple: boolean, closed = false) => {
        const tree = PlaygroundPoll({
            poll: {
                question: { text: "Day?" },
                answers: ["Friday", "Saturday"].map((text, i) => ({ answer_id: i + 1, poll_media: { text } })),
                results: { total_votes: 1, is_finalized: closed, answer_counts: [{ id: 1, count: 1 }] },
                expiry: "2030-01-01T00:00:00Z", allow_multiselect: multiple, dm: false,
                layout_type: 1, anonymous_voting: false, moderators_see_votes: false, results_visibility: 0, votes: { member: [1] },
            },
            persona: "member", disabled: false,
            onVote: (ids) => actions.push([...ids]),
        })
        return findElements(tree, (element) => element.type === "button").map((button) => button.props!)
    }
    const [first, second] = render(false)
    assert.equal(first!["aria-pressed"], true)
    assert.equal(second!["aria-pressed"], false)
    ;(second!.onClick as () => void)()
    ;(render(true)[1]!.onClick as () => void)()
    ;(first!.onClick as () => void)()
    assert.deepEqual(actions, [[2], [1, 2], []])
    assert.ok(render(true, true).every((answer) => answer.disabled))
})

test("a default collector callback runs in the sandbox", async () => {
    const sandbox = await startSandboxVm(true)
    try {
        sandbox.send({
            type: "run",
            runId: 1,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            listen: {
                execute: ({ client, message, reply }) => {
                    client.messages.collect(message.channelId, {
                        filter: (answer) => answer.content === "go",
                        maxMessages: 1,
                        onMessage: async (answer) => { await client.messages.send(answer.channelId, "collected") },
                    })
                    return reply("listening")
                },
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)
        for (const [requestId, [content, expected]] of [
            ["!listen", "listening"],
            ["go", "collected"],
        ].entries()) {
            sandbox.send({ type: "say", requestId, content })
            const result = await sandbox.nextMessage("sayResult")
            assert.equal(result.ok, true, JSON.stringify(result.error))
            assert.equal((result.replies as { content: string }[]).map((reply) => reply.content).join(), expected)
        }
    } finally {
        await sandbox.close()
    }
})

test("real browser Fluxerly SDK runtime boots and executes every playground preset", async () => {
    // Exercise the production compiler and its private property renaming on every preset
    const sandbox = await startSandboxVm(true)
    try {
        assert.equal(sandbox.booted.type, "booted")
        assert.equal(typeof sandbox.booted.sdkVersion, "string")

        let runSeq = 1
        let reqSeq = 1
        for (const preset of playgroundPresets) {
            sandbox.send({ type: "run", runId: runSeq++, mode: preset.mode, code: preset.code })
            const runResult = await sandbox.nextMessage("runResult")
            assert.equal(runResult.ok, true, `Preset "${preset.id}" failed to run: ${JSON.stringify(runResult.error)}`)
            assert.equal(runResult.interactive, true, `Preset "${preset.id}" must connect an interactive createTestBot`)

            const firstMessage = preset.quickMessages[0]!
            sandbox.send({ type: "say", requestId: reqSeq++, content: firstMessage })
            const sayResult = await sandbox.nextMessage("sayResult")
            assert.equal(sayResult.ok, true, `Preset "${preset.id}" say("${firstMessage}") failed`)
            const replies = sayResult.replies as { content: string; embeds: { fields?: { value: string }[] }[] }[]
            assert.ok(replies.length >= 1, `Preset "${preset.id}" should reply to "${firstMessage}"`)
            if (preset.id === "embeds") {
                const published = replies[0]?.embeds?.[0]?.fields?.find((field) => field.value.includes("<t:"))
                assert.ok(
                    published && published.value.endsWith(":R>"),
                    `Expected relative timestamp tag, got: ${JSON.stringify(replies[0])}`,
                )
            }
            if (preset.id === "results") {
                sandbox.send({ type: "say", requestId: reqSeq++, content: "!check" })
                const checkResult = await sandbox.nextMessage("sayResult")
                assert.equal(checkResult.ok, true, "Results preset !check command failed")
                const checkReplies = checkResult.replies as { content: string }[]
                assert.match(checkReplies[0]?.content ?? "", /Not found: true/i)
            }
            if (preset.id === "guards") {
                const guardSay = async (content: string, persona: "owner" | "moderator" | "member" | "dm") => {
                    sandbox.send({ type: "say", requestId: reqSeq++, content, persona })
                    const res = await sandbox.nextMessage("sayResult")
                    assert.equal(res.ok, true, `Guards preset say(${content}, ${persona}) failed`)
                    return (res.replies as { content: string; embeds: { title?: string }[] }[])[0]
                }
                const modReply = await guardSay("!mod", "moderator")
                assert.equal(modReply?.embeds?.[0]?.title, "Moderation Check Passed")
                assert.match((await guardSay("!mod", "member"))?.content ?? "", /^Blocked !mod:/)
                assert.match((await guardSay("!owner", "owner"))?.content ?? "", /^Owner command accepted/)
                assert.match((await guardSay("!owner", "moderator"))?.content ?? "", /^Blocked !owner:/)
                assert.match((await guardSay("!secret", "dm"))?.content ?? "", /^Direct message received/)
                assert.match((await guardSay("!secret", "owner"))?.content ?? "", /^Blocked !secret:/)
                assert.equal((await guardSay("!shout Hello", "member"))?.content, "HELLO")
                assert.match((await guardSay("!shout Again", "member"))?.content ?? "", /^Slow down on !shout:/)
            }
            if (preset.id === "collectors") {
                const promptMsg = (
                    sayResult.replies as {
                        id: string
                        channelId?: string
                        content: string
                        reactions?: { emoji: string; byBot: boolean }[]
                    }[]
                )[0]
                assert.ok(promptMsg && promptMsg.content === "Deploy latest build?")
                assert.ok((promptMsg.reactions ?? []).some((item) => item.emoji === "✅" && item.byBot))
                sandbox.send({
                    type: "react",
                    requestId: reqSeq++,
                    messageId: promptMsg.id,
                    channelId: promptMsg.channelId,
                    emoji: "✅",
                    action: "add",
                    persona: "owner",
                })
                const confirmed = await sandbox.nextMessage("reactResult")
                assert.equal(confirmed.ok, true, "Collectors preset confirm react failed")
                const confirmEdits = confirmed.edits as { id: string; content?: string }[]
                assert.ok(
                    confirmEdits.some((edit) => edit.id === promptMsg.id && edit.content === "Deployed cleanly"),
                    `Expected confirmed deploy edit, got: ${JSON.stringify(confirmEdits)}`,
                )

                sandbox.send({ type: "say", requestId: reqSeq++, content: "!guide" })
                const guideSay = await sandbox.nextMessage("sayResult")
                assert.equal(guideSay.ok, true, "Collectors preset !guide failed")
                const guideMsg = (
                    guideSay.replies as {
                        id: string
                        channelId?: string
                        content: string
                        reactions?: { emoji: string }[]
                    }[]
                )[0]
                assert.ok(guideMsg && guideMsg.content === "Page 1 of 3")
                assert.ok((guideMsg.reactions ?? []).some((item) => item.emoji === "▶️"))
                sandbox.send({
                    type: "react",
                    requestId: reqSeq++,
                    messageId: guideMsg.id,
                    channelId: guideMsg.channelId,
                    emoji: "▶️",
                    action: "add",
                    persona: "owner",
                })
                const guideTurn = await sandbox.nextMessage("reactResult")
                assert.equal(guideTurn.ok, true, "Collectors preset paginate react failed")
                const guideEdits = guideTurn.edits as { id: string; content?: string }[]
                assert.ok(
                    guideEdits.some((edit) => edit.id === guideMsg.id && edit.content === "Page 2 of 3"),
                    `Expected Page 2 of 3 edit, got: ${JSON.stringify(guideEdits)}`,
                )
            }
        }

        // Verify newly exposed Effect 4 modules and deduplicated SDK TestWorld routes run cleanly in the browser runtime
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "effect",
            code: `import { Console, Data, DateTime, Effect, Fiber, Match, Option, Queue, Ref, Stream } from "effect"
import * as OptionSub from "effect/Option"
import { defineBot } from "@neontechspace/fluxerly/effect"

class DemoTag extends Data.TaggedClass("DemoTag")<{ readonly value: number }> {}

export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            world: {
                execute: ({ client, message, reply }) =>
                    Effect.gen(function* () {
                        const ref = yield* Ref.make(new DemoTag({ value: 3 }).value)
                        const queue = yield* Queue.bounded<number>(2)
                        yield* Queue.offer(queue, 10)
                        const taken = yield* Queue.take(queue)
                        const now = yield* DateTime.now
                        const fiber = yield* Effect.forkChild(Console.log("ts:", DateTime.formatIso(now)))
                        yield* Fiber.join(fiber)
                        const streamed = yield* Stream.runCollect(Stream.fromIterable([1, 2]))
                        const matched = Match.value(OptionSub.some(Option.getOrElse(Option.some(taken), () => 0))).pipe(
                            Match.when({ _tag: "Some" }, ({ value }) => value),
                            Match.orElse(() => 0),
                        )
                        const channels = yield* client.channels.fetchAll(message.guildId!)
                        const members = yield* client.members.fetchPage(message.guildId!)
                        const sent = yield* reply(
                            \`ok:\${yield* Ref.get(ref)}:\${matched}:\${streamed.length}:\${channels.length}:\${members.length}\`,
                        )
                        yield* client.messages.addReaction(sent, "🔥")
                        const fetched = yield* client.messages.fetch(sent)
                        yield* reply(\`fetched:\${fetched.id === sent.id}\`)
                    }),
            },
        },
    },
})`,
        })
        const worldEffectRun = await sandbox.nextMessage("runResult")
        assert.equal(
            worldEffectRun.ok,
            true,
            `Expanded Effect + TestWorld run failed: ${JSON.stringify(worldEffectRun.error)}`,
        )
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!world" })
        const worldEffectSay = await sandbox.nextMessage("sayResult")
        assert.equal(
            worldEffectSay.ok,
            true,
            `Expanded Effect + TestWorld say failed: ${JSON.stringify(worldEffectSay.error)}`,
        )
        const worldReplies = worldEffectSay.replies as { content: string }[]
        assert.equal(worldReplies[0]?.content, "ok:3:10:2:1:4")
        assert.equal(worldReplies[1]?.content, "fetched:true")

        // A matching reply is still a failed turn if its command throws after sending
        sandbox.send({
            type: "run", runId: runSeq++, mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({ onError: () => {}, commands: { prefix: "!", commands: {
    ping: { execute: async ({reply}) => { await reply("Pong!"); throw new Error("after send") } }
} } })`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const partial = await sandbox.nextMessage("sayResult")
        assert.equal((partial.replies as {content:string}[])[0]?.content, "Pong!")
        assert.equal(partial.handlerFailed, true)

        // Verify real fault injection (429 automatic retry, 403 Result error and gateway disconnect resume)
        const resilience = playgroundPresets.find((preset) => preset.id === "resilience")!
        sandbox.send({ type: "run", runId: runSeq++, mode: resilience.mode, code: resilience.code })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "429" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const after429 = await sandbox.nextMessage("sayResult")
        assert.equal(after429.ok, true)
        assert.equal((after429.replies as unknown[]).length, 1)
        const after429Telemetry = after429.telemetry as {
            counters: { rateLimitWaits: number }
            logs: { code: string; requestId?: number; hint?: string }[]
        }
        assert.equal(after429Telemetry.counters.rateLimitWaits, 1)
        const rateLimitLog = after429Telemetry.logs.find((entry) => entry.code === "ratelimit.wait")
        assert.ok(
            rateLimitLog && typeof rateLimitLog.requestId === "number",
            `Expected ratelimit.wait with requestId: ${JSON.stringify(after429Telemetry.logs)}`,
        )

        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "403" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const after403 = await sandbox.nextMessage("sayResult")
        assert.equal(after403.ok, true)
        assert.equal((after403.replies as unknown[]).length, 0)
        const after403Logs = (
            after403.telemetry as {
                logs: { code: string; errorCode?: string; errorHint?: string; errorRetryable?: boolean }[]
            }
        ).logs
        const failed403Log = after403Logs.find((entry) => entry.code === "commands.failed")
        assert.ok(failed403Log, `Expected commands.failed after 403 fault: ${JSON.stringify(after403Logs)}`)
        assert.equal(failed403Log.errorCode, "message.send.rejected")
        assert.equal(failed403Log.errorRetryable, false)
        assert.ok(typeof failed403Log.errorHint === "string" && failed403Log.errorHint.length > 0)

        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "disconnect" })
        const afterDisconnect = await sandbox.nextMessage("faultResult")
        assert.equal(afterDisconnect.ok, true)
        assert.equal((afterDisconnect.telemetry as { counters: { resumes: number } }).counters.resumes, 1)

        // Fault arming replaces any earlier armed fault instead of stacking
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "429" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "403" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const replacedFault = await sandbox.nextMessage("sayResult")
        assert.equal(replacedFault.ok, true)
        assert.equal((replacedFault.replies as unknown[]).length, 0)
        // Next message succeeds cleanly without hitting the earlier 429 responder
        const waitsBefore = (replacedFault.telemetry as { counters: { rateLimitWaits: number } }).counters
            .rateLimitWaits
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const afterClean = await sandbox.nextMessage("sayResult")
        assert.equal((afterClean.replies as unknown[]).length, 1)
        assert.equal(
            (afterClean.telemetry as { counters: { rateLimitWaits: number } }).counters.rateLimitWaits,
            waitsBefore,
        )

        // Clearing an armed fault removes the responder so the next message succeeds normally
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "403" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "clearFault", requestId: reqSeq++ })
        const cleared = await sandbox.nextMessage("faultCleared")
        assert.equal(cleared.type, "faultCleared")
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const afterDisarm = await sandbox.nextMessage("sayResult")
        assert.equal(afterDisarm.ok, true)
        assert.equal((afterDisarm.replies as unknown[]).length, 1)

        // Overlapping runs: slower Run 1 cannot overwrite faster Run 2 after Run 2 succeeds
        const slowRunId = runSeq++
        const fastRunId = runSeq++
        const started = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const finished = Promise.withResolvers<void>()
        sandbox.context.slowRun = { started: started.resolve, release: release.promise, finished: finished.resolve }
        sandbox.send({
            type: "run",
            runId: slowRunId,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
globalThis.slowRun.started()
await globalThis.slowRun.release
globalThis.slowRun.finished()
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Older reply") } } } })`,
        })
        await started.promise
        sandbox.send({
            type: "run",
            runId: fastRunId,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Newer reply") } } } })`,
        })
        const fastResult = await sandbox.nextMessage("runResult")
        assert.equal(fastResult.runId, fastRunId)
        assert.equal(fastResult.ok, true)
        release.resolve()
        await finished.promise
        await new Promise<void>((resolve) => setImmediate(resolve))
        delete sandbox.context.slowRun
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const raceReply = await sandbox.nextMessage("sayResult")
        assert.equal(raceReply.ok, true)
        assert.equal((raceReply.replies as { content: string }[])[0]?.content, "Newer reply")

        // SDK masking and error inspection work with node:util types/inspect.custom shims and console output stays bounded
        sandbox.messages.length = 0
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot, describeError } from "@neontechspace/fluxerly"
const err = new Error("failed", { cause: { token: "secret-123", boxed: new String("boxed"), wm: new WeakMap() } })
const summary = describeError(err)
for (let index = 0; index < 140; index++) console.log("line", index)
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply(summary) } } } })`,
        })
        const maskRun = await sandbox.nextMessage("runResult")
        assert.equal(maskRun.ok, true, `Masking/console test failed: ${JSON.stringify(maskRun.error)}`)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const maskReply = await sandbox.nextMessage("sayResult")
        assert.equal(maskReply.ok, true)
        const summaryText = (maskReply.replies as { content: string }[])[0]?.content ?? ""
        assert.ok(summaryText.includes("failed"), `Expected error summary, got: ${summaryText}`)
        assert.ok(!summaryText.includes("secret-123"), `Expected secret masked, got: ${summaryText}`)
        assert.ok(!summaryText.includes("isStringObject"), `Unexpected node:util shim error: ${summaryText}`)
        const consoleMessages = sandbox.messages.filter((item) => item.type === "console")
        assert.equal(consoleMessages.length, 101)
        assert.equal(consoleMessages[0]!.runId, maskRun.runId)
        assert.match(String((consoleMessages[100]!.entry as { text: string }).text), /truncated after 100 lines/i)

        // Interrupting an in-flight say (during 429 retry wait) with a new run completes cleanly without throwing
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "429" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const interruptRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: interruptRunId,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Fresh bot") } } } })`,
        })
        const interruptResult = await sandbox.nextMessage("runResult")
        assert.equal(interruptResult.runId, interruptRunId)
        assert.equal(interruptResult.ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const freshReply = await sandbox.nextMessage("sayResult")
        assert.equal(freshReply.ok, true)
        assert.equal((freshReply.replies as { content: string }[])[0]?.content, "Fresh bot")

        // Editing an Effect preset's imports back to @neontechspace/fluxerly runs as a default bot instead of locking into Effect
        const switchedToDefaultRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: switchedToDefaultRunId,
            mode: "effect",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Back to default") } } } })`,
        })
        const switchedDefault = await sandbox.nextMessage("runResult")
        assert.equal(switchedDefault.runId, switchedToDefaultRunId)
        assert.equal(switchedDefault.ok, true, `Switched default run failed: ${JSON.stringify(switchedDefault.error)}`)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const switchedDefaultReply = await sandbox.nextMessage("sayResult")
        assert.equal(switchedDefaultReply.ok, true)
        assert.equal((switchedDefaultReply.replies as { content: string }[])[0]?.content, "Back to default")

        // Importing @neontechspace/fluxerly/effect from a default preset boots as an Effect bot
        const switchedToEffectRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: switchedToEffectRunId,
            mode: "default",
            code: `import { Effect } from "effect"
import { defineBot } from "@neontechspace/fluxerly/effect"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => Effect.asVoid(reply("Switched to Effect")) } } } })`,
        })
        const switchedEffect = await sandbox.nextMessage("runResult")
        assert.equal(switchedEffect.runId, switchedToEffectRunId)
        assert.equal(switchedEffect.ok, true, `Switched Effect run failed: ${JSON.stringify(switchedEffect.error)}`)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const switchedEffectReply = await sandbox.nextMessage("sayResult")
        assert.equal(switchedEffectReply.ok, true)
        assert.equal((switchedEffectReply.replies as { content: string }[])[0]?.content, "Switched to Effect")
        // Telemetry forwards upgraded LogRecord.hint, requestId, ErrorInfo.retryable, retryAfterMs and validationErrors
        const structuredLogRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: structuredLogRunId,
            mode: "default",
            code: `import { createTestBot } from "@neontechspace/fluxerly/testing"
const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            validate: { execute: ({ reply }) => reply("Bad embed") },
            handled: {
                execute: async ({ reply }) => {
                    const res = await reply("No access")
                    if (res.isErr()) return
                },
            },
            deadline: { execute: ({ client }) => client.messages.send(bot.fixtures.ids.channel, "Slow", { timeoutMs: 120 }) },
        },
    },
})
bot.rest.respond("POST /channels/:id/messages", {
    status: 400,
    body: {
        code: "INVALID_FORM_BODY",
        message: "Invalid Form Body",
        errors: [{ path: "embeds.0.title", code: "CONTENT_EXCEEDS_MAX_LENGTH", message: "Too long" }],
    },
})
await bot.ready()
await bot.say("!validate")
bot.rest.respond("POST /channels/:id/messages", {
    status: 403,
    body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" },
})
await bot.say("!handled")
bot.rest.respond("POST /channels/:id/messages", {
    status: 429,
    headers: { "retry-after": "5" },
    body: { code: "RATE_LIMITED", message: "Slow down", retry_after: 5, global: false },
})
await bot.say("!deadline")
export default bot`,
        })
        const structuredResult = await sandbox.nextMessage("runResult")
        assert.equal(structuredResult.runId, structuredLogRunId)
        assert.equal(
            structuredResult.ok,
            true,
            `Structured telemetry run failed: ${JSON.stringify(structuredResult.error)}`,
        )
        const structuredLogs = (
            structuredResult.telemetry as {
                logs: {
                    code: string
                    hint?: string
                    requestId?: number
                    errorCode?: string
                    errorRetryable?: boolean
                    errorRetryAfterMs?: number
                    errorValidationErrors?: { path?: string; providerCode?: string; explanation: string }[]
                }[]
            }
        ).logs
        const validationLog = structuredLogs.find(
            (entry) => entry.code === "commands.failed" && (entry.errorValidationErrors?.length ?? 0) > 0,
        )
        assert.ok(
            validationLog,
            `Expected commands.failed with errorValidationErrors: ${JSON.stringify(structuredLogs)}`,
        )
        assert.equal(validationLog.errorRetryable, false)
        assert.equal(validationLog.errorValidationErrors?.[0]?.path, "embeds.0.title")
        assert.equal(validationLog.errorValidationErrors?.[0]?.providerCode, "CONTENT_EXCEEDS_MAX_LENGTH")
        const rejectedLog = structuredLogs.find((entry) => entry.code === "rest.rejected")
        assert.ok(
            rejectedLog && typeof rejectedLog.requestId === "number",
            `Expected rest.rejected with requestId: ${JSON.stringify(structuredLogs)}`,
        )
        assert.ok(
            typeof rejectedLog.hint === "string" && rejectedLog.hint.length > 0,
            `Expected rest.rejected top-level hint: ${JSON.stringify(rejectedLog)}`,
        )
        const deadlineLog = structuredLogs.find(
            (entry) => entry.code === "commands.failed" && entry.errorRetryable === true,
        )
        assert.ok(
            deadlineLog,
            `Expected retryable commands.failed on rate-limit deadline: ${JSON.stringify(structuredLogs)}`,
        )
        assert.ok(typeof deadlineLog.errorRetryAfterMs === "number" && deadlineLog.errorRetryAfterMs > 0)

        // Verify REST telemetry accuracy: faultInjected is strictly true for armed faults, false for fixture GETs,
        // HTTP status and requestId are populated, and full pretty JSON is preserved beyond 260 chars
        const longText = "Fluxerly telemetry payload verification ".repeat(12).trim()
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { builders, defineBot, guards } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            big: {
                guard: [guards.requirePermissions(["ManageMessages"])],
                execute: ({ reply }) =>
                    reply({
                        content: "Long payload",
                        embeds: [builders.embed().title("Details").description(${JSON.stringify(longText)}).build()],
                    }),
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "429" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!big" })
        const bigSay = await sandbox.nextMessage("sayResult")
        assert.equal(bigSay.ok, true)
        const bigReqs = (
            bigSay.telemetry as {
                requests: {
                    method: string
                    path: string
                    matched: boolean
                    faultInjected: boolean
                    status?: number
                    requestId?: number
                    body?: string
                    responseBody?: string
                }[]
            }
        ).requests
        const guildGet = bigReqs.find((req) => req.method === "GET" && req.path.startsWith("/guilds/"))
        assert.ok(guildGet, `Expected fixture GET /guilds/... request: ${JSON.stringify(bigReqs)}`)
        assert.equal(guildGet.matched, true)
        assert.equal(guildGet.faultInjected, false, "Normal fixture GET route must never report faultInjected=true")
        assert.equal(guildGet.status, 200)
        assert.equal(typeof guildGet.requestId, "number")
        assert.ok(guildGet.responseBody && guildGet.responseBody.includes("Fixture Guild"))

        const faultedPost = bigReqs.find((req) => req.method === "POST" && req.status === 429)
        assert.ok(faultedPost, `Expected 429 POST request: ${JSON.stringify(bigReqs)}`)
        assert.equal(faultedPost.faultInjected, true)
        assert.equal(typeof faultedPost.requestId, "number")
        assert.ok(faultedPost.responseBody && faultedPost.responseBody.includes("RATE_LIMITED"))

        const succeededPost = bigReqs.find((req) => req.method === "POST" && req.status === 200)
        assert.ok(succeededPost, `Expected retried 200 POST request: ${JSON.stringify(bigReqs)}`)
        assert.equal(succeededPost.faultInjected, false)
        assert.ok(
            succeededPost.body && succeededPost.body.length > 300 && succeededPost.body.includes(longText),
            `Expected untruncated pretty JSON body >300 chars, got length=${succeededPost.body?.length}`,
        )

        // Verify sender personas (owner, moderator, member, dm) with real SDK guards
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot, guards } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        onReject: ({ name, reply }, rejection) =>
            reply(
                \`rejected:\${name}:\${rejection._tag}:\${rejection._tag === "CommandGuardRejected" && typeof rejection.reason === "string" && rejection.reason.length > 0}\`,
            ),
        commands: {
            owner: { guard: guards.guildOwnerOnly(), execute: ({ reply }) => reply("Owner allowed") },
            mod: { guard: guards.requirePermissions(["ManageMessages"]), execute: ({ reply }) => reply("Mod allowed") },
            dm: { guard: guards.dmOnly(), execute: ({ reply }) => reply("DM allowed") },
            guild: { guard: guards.guildOnly(), execute: ({ reply }) => reply("Guild allowed") },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        const sayAs = async (content: string, persona: "owner" | "moderator" | "member" | "dm") => {
            sandbox.send({ type: "say", requestId: reqSeq++, content, persona })
            const res = await sandbox.nextMessage("sayResult")
            assert.equal(res.ok, true, `say(${content}, ${persona}) failed: ${JSON.stringify(res.error)}`)
            return (res.replies as { content: string }[])[0]?.content ?? ""
        }

        assert.equal(await sayAs("!owner", "owner"), "Owner allowed")
        assert.equal(await sayAs("!owner", "moderator"), "rejected:owner:CommandGuardRejected:true")
        assert.equal(await sayAs("!mod", "moderator"), "Mod allowed")
        assert.equal(await sayAs("!mod", "member"), "rejected:mod:CommandGuardRejected:true")
        assert.equal(await sayAs("!dm", "owner"), "rejected:dm:CommandGuardRejected:true")
        assert.equal(await sayAs("!dm", "dm"), "DM allowed")
        assert.equal(await sayAs("!guild", "dm"), "rejected:guild:CommandGuardRejected:true")
        assert.equal(await sayAs("!guild", "member"), "Guild allowed")

        // Verify interactive reactions (confirm and paginate) plus in-place message edits and deletes
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            deploy: {
                execute: async ({ client, confirm }) => {
                    const outcome = await confirm("Deploy build?")
                    if (outcome.isOk() && outcome.value.confirmed) {
                        await client.messages.edit(outcome.value.message, { content: "Deployed cleanly" })
                    }
                },
            },
            pages: {
                execute: ({ paginate }) => paginate(["Page 1", "Page 2"]),
            },
            remove: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("Temporary notice")
                    if (sent.isOk()) await client.messages.delete(sent.value)
                },
            },
            double: {
                execute: async ({ reply }) => {
                    await reply("First reply")
                    await reply("Second reply")
                },
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        // Multi-reply command tags each reply with its own originating REST requestId
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!double" })
        const doubleSay = await sandbox.nextMessage("sayResult")
        assert.equal(doubleSay.ok, true, `double say failed: ${JSON.stringify(doubleSay.error)}`)
        const doubleReplies = doubleSay.replies as { content: string; requestId?: number }[]
        assert.equal(doubleReplies.length, 2)
        assert.equal(doubleReplies[0]?.content, "First reply")
        assert.equal(doubleReplies[1]?.content, "Second reply")
        assert.equal(typeof doubleReplies[0]?.requestId, "number")
        assert.equal(typeof doubleReplies[1]?.requestId, "number")
        assert.notEqual(
            doubleReplies[0]?.requestId,
            doubleReplies[1]?.requestId,
            "Each reply must link to its own REST send request",
        )

        // Parallel out-of-order async responders must keep each request paired with its own status and #requestId
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { setTimeout as delay } from "node:timers/promises"
import { createTestBot } from "@neontechspace/fluxerly/testing"

const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            race: {
                execute: async ({ reply }) => {
                    await Promise.all([reply("Slow"), reply("Fast")])
                },
            },
        },
    },
})

bot.rest.respond("POST /channels/:id/messages", async (request) => {
    const body = request.body as { content?: string } | undefined
    const text = body?.content ?? ""
    if (text === "Slow") {
        await delay(40)
        return { status: 201, body: bot.fixtures.message({ content: "Slow" }) }
    }
    return { status: 200, body: bot.fixtures.message({ content: "Fast" }) }
})

export default bot`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!race" })
        const raceSay = await sandbox.nextMessage("sayResult")
        assert.equal(raceSay.ok, true, `race say failed: ${JSON.stringify(raceSay.error)}`)
        const raceTelemetry = raceSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const sendReqs = raceTelemetry.requests.filter(
            (req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path),
        )
        assert.equal(sendReqs.length, 2, `Expected 2 send requests: ${JSON.stringify(sendReqs)}`)
        const slowReq = sendReqs.find((req) => req.body?.includes('"Slow"'))
        const fastReq = sendReqs.find((req) => req.body?.includes('"Fast"'))
        assert.equal(slowReq?.status, 201, `Slow request status swapped: ${JSON.stringify(sendReqs)}`)
        assert.equal(fastReq?.status, 200, `Fast request status swapped: ${JSON.stringify(sendReqs)}`)
        const restLogs = raceTelemetry.logs.filter((entry) => entry.code === "rest.request")
        const slowLog = restLogs.find((entry) => entry.status === 201)
        const fastLog = restLogs.find((entry) => entry.status === 200)
        assert.ok(
            slowLog?.requestId && fastLog?.requestId,
            `Expected rest.request logs for 201 and 200: ${JSON.stringify(restLogs)}`,
        )
        assert.equal(
            slowReq?.requestId,
            slowLog.requestId,
            `Slow request linked to wrong #requestId: ${JSON.stringify({ sendReqs, restLogs })}`,
        )
        assert.equal(
            fastReq?.requestId,
            fastLog.requestId,
            `Fast request linked to wrong #requestId: ${JSON.stringify({ sendReqs, restLogs })}`,
        )

        // Streaming HTTP 200 responses whose bodies finish out of order must still keep exact #requestId pairing
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { setTimeout as delay } from "node:timers/promises"
import { createTestBot } from "@neontechspace/fluxerly/testing"

const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            streamRace: {
                execute: async ({ reply }) => {
                    await Promise.all([reply("StreamSlow"), reply("StreamFast")])
                },
            },
        },
    },
})

bot.rest.respond("POST /channels/:id/messages", (request) => {
    const body = request.body as { content?: string } | undefined
    const text = body?.content ?? ""
    const payload = JSON.stringify(bot.fixtures.message({ content: text }))
    const bytes = new TextEncoder().encode(payload)
    if (text === "StreamSlow") {
        const stream = new ReadableStream({
            async start(controller) {
                await delay(45)
                controller.enqueue(bytes)
                controller.close()
            },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(payload, { status: 200, headers: { "content-type": "application/json" } })
})

export default bot`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!streamRace" })
        const streamSay = await sandbox.nextMessage("sayResult")
        assert.equal(streamSay.ok, true, `streamRace say failed: ${JSON.stringify(streamSay.error)}`)
        const streamTelemetry = streamSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const streamSendReqs = streamTelemetry.requests.filter(
            (req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path),
        )
        assert.equal(streamSendReqs.length, 2)
        const streamSlowReq = streamSendReqs.find((req) => req.body?.includes('"StreamSlow"'))
        const streamFastReq = streamSendReqs.find((req) => req.body?.includes('"StreamFast"'))
        const streamRestLogs = streamTelemetry.logs.filter((entry) => entry.code === "rest.request")
        assert.equal(streamRestLogs.length, 2, `Expected 2 rest.request logs: ${JSON.stringify(streamRestLogs)}`)
        // Fast body finished first -> first log belongs to StreamFast; Slow body finished second -> second log belongs to StreamSlow
        assert.equal(
            streamFastReq?.requestId,
            streamRestLogs[0]?.requestId,
            `StreamFast swapped #requestId: ${JSON.stringify({ streamSendReqs, streamRestLogs })}`,
        )
        assert.equal(
            streamSlowReq?.requestId,
            streamRestLogs[1]?.requestId,
            `StreamSlow swapped #requestId: ${JSON.stringify({ streamSendReqs, streamRestLogs })}`,
        )

        // Registered static Response objects and delayed cancellation of oversized responses must not swap #requestId
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { setTimeout as delay } from "node:timers/promises"
import { createTestBot } from "@neontechspace/fluxerly/testing"

const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            staticRace: {
                execute: async ({ client, reply }) => {
                    await Promise.all([reply("SlowFirst"), client.messages.send(bot.fixtures.ids.channel, { content: "StaticSecond" })])
                },
            },
            cancelRace: {
                execute: async ({ client, reply }) => {
                    await Promise.all([
                        reply("OversizedSlowCancel"),
                        client.messages.send(bot.fixtures.ids.channel, { content: "QuickOk" }),
                    ])
                },
            },
            unreadBodies: {
                execute: async ({ client, reply }) => {
                    await client.messages.delete({
                        channelId: bot.fixtures.ids.channel,
                        id: bot.fixtures.nextId(),
                    })
                    await reply("BadGatewayFirst")
                    await reply("BrokenStreamSecond")
                    await reply("HealthyThird")
                },
            },
        },
    },
})

bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "SlowFirst",
    async () => {
        await delay(40)
        return new Response(JSON.stringify(bot.fixtures.message({ content: "SlowFirst" })), {
            status: 200,
            headers: { "content-type": "application/json" },
        })
    },
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "StaticSecond",
    new Response(JSON.stringify(bot.fixtures.message({ content: "StaticSecond" })), {
        status: 200,
        headers: { "content-type": "application/json" },
    }),
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "OversizedSlowCancel",
    () => {
        const oversizeChunk = new TextEncoder().encode("x".repeat(16 * 1024 * 1024 + 1))
        let sent = false
        const stream = new ReadableStream({
            pull(controller) {
                if (!sent) {
                    sent = true
                    controller.enqueue(oversizeChunk)
                    return
                }
                return new Promise(() => {})
            },
            async cancel() {
                await delay(50)
            },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
    },
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "QuickOk",
    async () => {
        await delay(15)
        return new Response(JSON.stringify(bot.fixtures.message({ content: "QuickOk" })), {
            status: 200,
            headers: { "content-type": "application/json" },
        })
    },
)
bot.rest.respond("DELETE /channels/:channel/messages/:message", {
    status: 200,
    body: { deleted: true },
})
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "BadGatewayFirst",
    new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } }),
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "BrokenStreamSecond",
    new Response(
        new ReadableStream({
            pull() {
                throw new Error("stream pull failed")
            },
        }),
        { status: 502, headers: { "content-type": "application/json" } },
    ),
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "HealthyThird",
    new Response(JSON.stringify(bot.fixtures.message({ content: "HealthyThird" })), {
        status: 200,
        headers: { "content-type": "application/json" },
    }),
)

export default bot`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!staticRace" })
        const staticSay = await sandbox.nextMessage("sayResult")
        assert.equal(staticSay.ok, true, `staticRace say failed: ${JSON.stringify(staticSay.error)}`)
        const staticTel = staticSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const staticReqs = staticTel.requests.filter(
            (req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path),
        )
        const slowFirstReq = staticReqs.find((req) => req.body?.includes('"SlowFirst"'))
        const staticSecondReq = staticReqs.find((req) => req.body?.includes('"StaticSecond"'))
        const staticRestLogs = staticTel.logs.filter((entry) => entry.code === "rest.request")
        assert.equal(staticRestLogs.length, 2)
        // StaticSecond finished immediately -> first log belongs to StaticSecond; SlowFirst finished second -> second log
        assert.equal(staticSecondReq?.requestId, staticRestLogs[0]?.requestId)
        assert.equal(slowFirstReq?.requestId, staticRestLogs[1]?.requestId)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!cancelRace" })
        const cancelSay = await sandbox.nextMessage("sayResult")
        assert.equal(cancelSay.ok, true, `cancelRace say failed: ${JSON.stringify(cancelSay.error)}`)
        const cancelTel = cancelSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const cancelReqs = cancelTel.requests.filter(
            (req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path),
        )
        const oversizedReq = cancelReqs.find((req) => req.body?.includes('"OversizedSlowCancel"'))
        const quickOkReq = cancelReqs.find((req) => req.body?.includes('"QuickOk"'))
        const cancelRestLogs = cancelTel.logs.filter((entry) => entry.code === "rest.request").slice(-2)
        assert.equal(cancelRestLogs.length, 2)
        // QuickOk finishes at ~15 ms while OversizedSlowCancel waits ~50 ms in reader.cancel() before logging
        assert.equal(
            quickOkReq?.status,
            200,
            `cancelRace mismatch: ${JSON.stringify({ cancelReqs, cancelRestLogs, allLogs: cancelTel.logs })}`,
        )
        assert.equal(
            oversizedReq?.status,
            200,
            `cancelRace mismatch: ${JSON.stringify({ cancelReqs, cancelRestLogs, allLogs: cancelTel.logs })}`,
        )
        assert.equal(
            quickOkReq?.requestId,
            cancelRestLogs[0]?.requestId,
            `cancelRace id mismatch: ${JSON.stringify({ cancelReqs, cancelRestLogs })}`,
        )
        assert.equal(
            oversizedReq?.requestId,
            cancelRestLogs[1]?.requestId,
            `cancelRace id mismatch: ${JSON.stringify({ cancelReqs, cancelRestLogs })}`,
        )

        // Unread response bodies (static 200 JSON on DELETE, non-JSON 502 followed by 200) must keep exact #requestId
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!unreadBodies" })
        const unreadSay = await sandbox.nextMessage("sayResult")
        assert.equal(unreadSay.ok, true, `unreadBodies say failed: ${JSON.stringify(unreadSay.error)}`)
        const unreadTel = unreadSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const deleteReq = unreadTel.requests.find((req) => req.method === "DELETE")
        const badGatewayReq = unreadTel.requests.find((req) => req.body?.includes('"BadGatewayFirst"'))
        const brokenStreamReq = unreadTel.requests.find((req) => req.body?.includes('"BrokenStreamSecond"'))
        const healthyReq = unreadTel.requests.find((req) => req.body?.includes('"HealthyThird"'))
        const unreadLogs = unreadTel.logs.filter((entry) => entry.code === "rest.request").slice(-4)
        assert.equal(unreadLogs.length, 4)
        assert.equal(deleteReq?.status, 200, `deleteReq status mismatch: ${JSON.stringify({ deleteReq, unreadLogs })}`)
        assert.equal(
            deleteReq?.requestId,
            unreadLogs[0]?.requestId,
            `deleteReq lost #requestId: ${JSON.stringify({ deleteReq, unreadLogs })}`,
        )
        assert.equal(
            badGatewayReq?.status,
            502,
            `badGatewayReq status mismatch: ${JSON.stringify({ badGatewayReq, unreadLogs })}`,
        )
        assert.equal(
            badGatewayReq?.requestId,
            unreadLogs[1]?.requestId,
            `badGatewayReq swapped #requestId: ${JSON.stringify({ badGatewayReq, brokenStreamReq, healthyReq, unreadLogs })}`,
        )
        assert.equal(
            brokenStreamReq?.status,
            502,
            `brokenStreamReq lost HTTP 502: ${JSON.stringify({ brokenStreamReq, unreadLogs })}`,
        )
        assert.equal(
            brokenStreamReq?.requestId,
            unreadLogs[2]?.requestId,
            `brokenStreamReq lost #requestId: ${JSON.stringify({ brokenStreamReq, unreadLogs })}`,
        )
        assert.equal(
            healthyReq?.status,
            200,
            `healthyReq status mismatch: ${JSON.stringify({ healthyReq, unreadLogs })}`,
        )
        assert.equal(
            healthyReq?.requestId,
            unreadLogs[3]?.requestId,
            `healthyReq lost #requestId: ${JSON.stringify({ badGatewayReq, brokenStreamReq, healthyReq, unreadLogs })}`,
        )

        // Re-load the interactive reaction/edit/delete bot for confirm/paginate tests
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            deploy: {
                execute: async ({ client, confirm }) => {
                    const outcome = await confirm("Deploy build?")
                    if (outcome.isOk() && outcome.value.confirmed) {
                        await client.messages.edit(outcome.value.message, { content: "Deployed cleanly" })
                    }
                },
            },
            pages: {
                execute: ({ paginate }) => paginate(["Page 1", "Page 2"]),
            },
            remove: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("Temporary notice")
                    if (sent.isOk()) await client.messages.delete(sent.value)
                },
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        // confirm(): say settles promptly with prompt message and ✅/❌ bot reactions
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!deploy" })
        const deploySay = await sandbox.nextMessage("sayResult")
        assert.equal(deploySay.ok, true, `confirm say failed: ${JSON.stringify(deploySay.error)}`)
        const deployPrompt = (
            deploySay.replies as {
                id: string
                channelId?: string
                content: string
                reactions?: { emoji: string; byBot: boolean }[]
            }[]
        )[0]
        assert.ok(deployPrompt && deployPrompt.content === "Deploy build?")
        const promptReactions = deployPrompt.reactions ?? []
        assert.ok(
            promptReactions.some((item) => item.emoji === "✅" && item.byBot),
            `Expected ✅ bot reaction: ${JSON.stringify(promptReactions)}`,
        )
        assert.ok(
            promptReactions.some((item) => item.emoji === "❌" && item.byBot),
            `Expected ❌ bot reaction: ${JSON.stringify(promptReactions)}`,
        )

        // Reacting with ✅ completes confirm(), cleans up bot reactions and returns the in-place edit
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: deployPrompt.id,
            channelId: deployPrompt.channelId,
            emoji: "✅",
            action: "add",
            persona: "owner",
        })
        const deployReact = await sandbox.nextMessage("reactResult")
        assert.equal(deployReact.ok, true, `confirm react failed: ${JSON.stringify(deployReact.error)}`)
        const deployEdits = deployReact.edits as { id: string; content?: string }[]
        assert.ok(
            deployEdits.some((edit) => edit.id === deployPrompt.id && edit.content === "Deployed cleanly"),
            `Expected in-place edit: ${JSON.stringify(deployEdits)}`,
        )

        // paginate(): say settles with Page 1 and ◀️/▶️ reactions, clicking ▶️ edits message to Page 2
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!pages" })
        const pageSay = await sandbox.nextMessage("sayResult")
        assert.equal(pageSay.ok, true)
        const pageMsg = (
            pageSay.replies as { id: string; channelId?: string; content: string; reactions?: { emoji: string }[] }[]
        )[0]
        assert.ok(pageMsg && pageMsg.content === "Page 1")
        assert.ok((pageMsg.reactions ?? []).some((item) => item.emoji === "▶️"))

        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: pageMsg.id,
            channelId: pageMsg.channelId,
            emoji: "▶️",
            action: "add",
            persona: "owner",
        })
        const pageReact = await sandbox.nextMessage("reactResult")
        assert.equal(pageReact.ok, true)
        const pageEdits = pageReact.edits as { id: string; content?: string }[]
        assert.ok(
            pageEdits.some((edit) => edit.id === pageMsg.id && edit.content === "Page 2"),
            `Expected Page 2 edit: ${JSON.stringify(pageEdits)}`,
        )

        // Message delete populates deletedIds and clears tracked reactions, clearReactions emits an empty list,
        // multi-persona reactions track actors per persona, armed faults survive non-command turns, and #requestId works past 80 requests
        sandbox.messages.length = 0
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!remove" })
        const removeSay = await sandbox.nextMessage("sayResult")
        assert.equal(removeSay.ok, true)
        const removedMsg = (removeSay.replies as { id: string }[])[0]
        assert.ok(removedMsg)
        assert.ok((removeSay.deletedIds as string[]).includes(removedMsg.id))

        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot, permissionBits } from "@neontechspace/fluxerly"
export const simulateWorld = {
    botPermissions: permissionBits.from(["ViewChannel", "SendMessages", "ReadMessageHistory", "AddReactions", "ManageMessages"]),
}
let tracked: { id: string; channelId: string } | undefined
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Pong!") },
            seed: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("React here")
                    if (sent.isOk()) {
                        tracked = sent.value
                        await client.messages.addReaction(sent.value, "👍")
                    }
                },
            },
            wipe: {
                execute: async ({ client }) => {
                    if (tracked) await client.messages.clearReactions(tracked)
                },
            },
            deleteReacted: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("Delete me")
                    if (sent.isOk()) {
                        await client.messages.addReaction(sent.value, "✅")
                        await client.messages.delete(sent.value)
                    }
                },
            },
            burst: {
                execute: async ({ client, reply }) => {
                    for (let index = 0; index < 82; index++) {
                        await client.users.fetchSelf()
                    }
                    return reply("Burst complete")
                },
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        // Multi-persona reactions: switching from Owner to Moderator lets Moderator add a separate reaction
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!seed" })
        const seedSay = await sandbox.nextMessage("sayResult")
        assert.equal(seedSay.ok, true)
        const seedMsg = (seedSay.replies as { id: string; channelId?: string }[])[0]!
        assert.ok(seedMsg)
        const seedReactions =
            (
                seedSay.reactions as Record<
                    string,
                    { emoji: string; count: number; byBot: boolean; actors?: string[] }[]
                >
            )[seedMsg.id] ?? []
        assert.equal(seedReactions[0]?.actors?.length, 0)
        assert.equal(seedReactions[0]?.count, 1)

        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: seedMsg.id,
            channelId: seedMsg.channelId,
            emoji: "👍",
            action: "add",
            persona: "owner",
        })
        const ownerReact = await sandbox.nextMessage("reactResult")
        assert.equal(ownerReact.ok, true)
        const afterOwner = (
            ownerReact.reactions as Record<string, { emoji: string; count: number; actors?: string[] }[]>
        )[seedMsg.id]![0]!
        assert.equal(afterOwner.count, 2)
        assert.ok(afterOwner.actors?.includes("owner"))
        assert.ok(!afterOwner.actors?.includes("dm"))
        assert.ok(!afterOwner.actors?.includes("moderator"))

        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: seedMsg.id,
            channelId: seedMsg.channelId,
            emoji: "👍",
            action: "add",
            persona: "moderator",
        })
        const modReact = await sandbox.nextMessage("reactResult")
        assert.equal(modReact.ok, true)
        const afterMod = (modReact.reactions as Record<string, { emoji: string; count: number; actors?: string[] }[]>)[
            seedMsg.id
        ]![0]!
        assert.equal(afterMod.count, 3)
        assert.ok(afterMod.actors?.includes("owner"))
        assert.ok(afterMod.actors?.includes("moderator"))

        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: seedMsg.id,
            channelId: seedMsg.channelId,
            emoji: "👍",
            action: "remove",
            persona: "moderator",
        })
        const modUnreact = await sandbox.nextMessage("reactResult")
        assert.equal(modUnreact.ok, true)
        const afterModRemove = (
            modUnreact.reactions as Record<string, { emoji: string; count: number; actors?: string[] }[]>
        )[seedMsg.id]![0]!
        assert.equal(afterModRemove.count, 2)
        assert.ok(afterModRemove.actors?.includes("owner"))
        assert.ok(!afterModRemove.actors?.includes("moderator"))

        // clearReactions() preserves an empty array entry so the UI clears reactions
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!wipe" })
        const wipeSay = await sandbox.nextMessage("sayResult")
        assert.equal(wipeSay.ok, true)
        const wipeReactions = wipeSay.reactions as Record<string, unknown[]>
        assert.equal(Object.hasOwn(wipeReactions, seedMsg.id), true)
        assert.equal(wipeReactions[seedMsg.id]?.length, 0)

        // Deleting a message removes its reactions map entry so later turns never resurrect reactions
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!deleteReacted" })
        const deleteReactedSay = await sandbox.nextMessage("sayResult")
        assert.equal(deleteReactedSay.ok, true)
        const deletedReactedMsg = (deleteReactedSay.replies as { id: string }[])[0]!
        assert.ok((deleteReactedSay.deletedIds as string[]).includes(deletedReactedMsg.id))
        assert.equal(Object.hasOwn(deleteReactedSay.reactions as Record<string, unknown>, deletedReactedMsg.id), false)

        // Armed fault stays armed after a non-command message and reaction, and clears once consumed
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "403" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "plain chat without prefix" })
        const nonCommandSay = await sandbox.nextMessage("sayResult")
        assert.equal(nonCommandSay.ok, true)
        assert.equal(nonCommandSay.armedFault, "403")
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: seedMsg.id,
            channelId: seedMsg.channelId,
            emoji: "✨",
            action: "add",
            persona: "member",
        })
        const nonTriggerReact = await sandbox.nextMessage("reactResult")
        assert.equal(nonTriggerReact.ok, true)
        assert.equal(nonTriggerReact.armedFault, "403")
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const consumedFaultSay = await sandbox.nextMessage("sayResult")
        assert.equal(consumedFaultSay.ok, true)
        assert.equal(consumedFaultSay.armedFault, null)
        assert.equal((consumedFaultSay.replies as unknown[]).length, 0)

        // Request index tracking keeps finding new #requestId entries past the 80-request telemetry window
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!burst" })
        const burstSay = await sandbox.nextMessage("sayResult")
        assert.equal(burstSay.ok, true)
        const burstReqs = (burstSay.telemetry as { requests: { index: number; requestId?: number; method: string }[] })
            .requests
        assert.equal(burstReqs.length, 80)
        const beforeLastReqIndex = burstReqs.at(-1)!.index
        assert.ok(beforeLastReqIndex >= 82, `Expected monotonic request index >= 82, got ${beforeLastReqIndex}`)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const postBurstSay = await sandbox.nextMessage("sayResult")
        assert.equal(postBurstSay.ok, true)
        const postBurstReqs = (
            postBurstSay.telemetry as { requests: { index: number; requestId?: number; method: string }[] }
        ).requests
        assert.equal(postBurstReqs.length, 80)
        const newAfterBurst = postBurstReqs.filter((req) => req.index > beforeLastReqIndex)
        assert.ok(newAfterBurst.length >= 1, "Expected new requests after 80-request cap using req.index")
        assert.equal(typeof newAfterBurst.at(-1)?.requestId, "number")

        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `console.log("timestamp check")`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)
        const stampedConsole = sandbox.messages.find((item) => item.type === "console")
        assert.ok(stampedConsole)
        assert.equal(typeof (stampedConsole.entry as { at?: unknown }).at, "number")
        assert.ok(Number.isFinite((stampedConsole.entry as { at: number }).at))

        // Verify persona messages attach member for owner/moderator/member (omitted in DM), guild reactions
        // preserve guild_id/member, failed react emits do not mutate world reactions, and
        // createTestBot({ world: true }) works without double-installing TestWorld routes
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({
    events: {
        messageReactionAdd: ({ event }) => {
            console.log(
                "reaction",
                JSON.stringify({
                    channelId: event.channelId,
                    guildId: event.guildId ?? null,
                    hasMember: Boolean(event.member),
                }),
            )
        },
    },
    commands: {
        prefix: "!",
        commands: {
            whoami: {
                execute: ({ message, reply }) =>
                    reply(
                        JSON.stringify({
                            guildId: message.guildId ?? null,
                            hasMember: Boolean(message.member),
                            roles: message.member?.roleIds.length ?? -1,
                        }),
                    ),
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        const whoami = async (persona: "owner" | "moderator" | "member" | "dm") => {
            sandbox.send({ type: "say", requestId: reqSeq++, content: "!whoami", persona })
            const res = await sandbox.nextMessage("sayResult")
            assert.equal(res.ok, true, `whoami(${persona}) failed: ${JSON.stringify(res.error)}`)
            const reply = (res.replies as { id: string; channelId?: string; content: string }[])[0]!
            return {
                id: reply.id,
                channelId: reply.channelId,
                data: JSON.parse(reply.content) as { guildId: string | null; hasMember: boolean; roles: number },
            }
        }
        const ownerInfo = await whoami("owner")
        const modInfo = await whoami("moderator")
        const memberInfo = await whoami("member")
        const dmInfo = await whoami("dm")
        assert.equal(ownerInfo.data.hasMember, true)
        assert.equal(modInfo.data.hasMember, true)
        assert.equal(modInfo.data.roles, 1)
        assert.equal(memberInfo.data.hasMember, true)
        assert.equal(dmInfo.data.guildId, null)
        assert.equal(dmInfo.data.hasMember, false)

        // The DM persona has no guild membership. Switching back to a guild member enables reactions
        sandbox.messages.length = 0
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: ownerInfo.id,
            channelId: ownerInfo.channelId,
            emoji: "🔥",
            action: "add",
            persona: "dm",
        })
        const dmOnGuildReact = await sandbox.nextMessage("reactResult")
        assert.equal(dmOnGuildReact.ok, false)
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: ownerInfo.id,
            channelId: ownerInfo.channelId,
            emoji: "🔥",
            action: "add",
            persona: "owner",
        })
        assert.equal((await sandbox.nextMessage("reactResult")).ok, true)
        const reactConsole = sandbox.messages.find(
            (item) => item.type === "console" && String((item.entry as { text?: string }).text).startsWith("reaction "),
        )
        assert.ok(reactConsole, "Expected reaction console output")
        const reactPayload = JSON.parse(
            String((reactConsole.entry as { text: string }).text).slice("reaction ".length),
        ) as { guildId: string | null; hasMember: boolean }
        assert.ok(reactPayload.guildId)
        assert.equal(reactPayload.hasMember, true)

        // Failed react emit must not mutate world reaction state
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { createTestBot } from "@neontechspace/fluxerly/testing"
const bot = createTestBot({ world: true })
await bot.ready()
export default Object.create(bot, {
    emit: {
        value: () => {
            throw new Error("Simulated emit failure")
        },
        enumerable: true,
    },
})`,
        })
        const failedReactRun = await sandbox.nextMessage("runResult")
        assert.equal(failedReactRun.ok, true, `Failed react setup run error: ${JSON.stringify(failedReactRun.error)}`)
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: "123456",
            emoji: "✅",
            action: "add",
            persona: "owner",
        })
        const failedReact = await sandbox.nextMessage("reactResult")
        assert.equal(failedReact.ok, false)
        assert.match(String((failedReact.error as { message?: string } | undefined)?.message ?? ""), /Simulated emit failure/)
        assert.deepEqual(
            JSON.parse(JSON.stringify(failedReact.reactions)),
            {},
            "Failed react emit must not commit reaction state to world",
        )

        // createTestBot({ world }) does not double-install TestWorld routes and still handles chat, edits,
        // reaction replies, failed 404 deletes and full REST response bodies
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"
let installCalls = 0
const rawWorld = createTestWorld()
const trackedWorld = Object.create(rawWorld, {
    install: {
        value: (...args: Parameters<typeof rawWorld.install>) => {
            installCalls += 1
            return rawWorld.install(...args)
        },
        enumerable: true,
    },
})
const bot = createTestBot({
    world: trackedWorld,
    events: {
        messageReactionAdd: async ({ client, event }) => {
            if (event.emoji.name === "✅") {
                await client.messages.send(event.channelId, \`Reacted:\${event.id}\`)
            }
        },
    },
    commands: {
        prefix: "!",
        commands: {
            ping: {
                execute: async ({ client, message, reply }) => {
                    const guild = await client.guilds.fetch(message.guildId!)
                    if (guild.isErr()) return reply("err")
                    const sent = await reply(\`World:\${installCalls}:\${guild.value.name}\`)
                    if (sent.isOk()) {
                        await client.messages.edit(sent.value, { content: "World:Edited" })
                        await client.messages.addReaction(sent.value, "👍")
                    }
                },
            },
            badDelete: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("Keep me")
                    if (sent.isOk()) {
                        await client.messages.delete({ id: sent.value.id, channelId: "999999999999999999" })
                        await client.messages.delete({ id: sent.value.id, channelId: rawWorld.dmChannel.id })
                    }
                },
            },
        },
    },
})
export default bot`,
        })
        const worldBotRun = await sandbox.nextMessage("runResult")
        assert.equal(worldBotRun.ok, true, `world: trackedWorld bot failed: ${JSON.stringify(worldBotRun.error)}`)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping", persona: "moderator" })
        const worldBotSay = await sandbox.nextMessage("sayResult")
        assert.equal(worldBotSay.ok, true, `world: trackedWorld say failed: ${JSON.stringify(worldBotSay.error)}`)
        const worldBotReplies = worldBotSay.replies as { id: string; channelId?: string; content: string }[]
        assert.equal(worldBotReplies.length, 1)
        assert.match(worldBotReplies[0]!.content, /^World:1:/, `Expected TestWorld.install once, got: ${worldBotReplies[0]!.content}`)
        const worldBotEdits = worldBotSay.edits as { id: string; content: string }[]
        assert.equal(worldBotEdits[0]?.content, "World:Edited")
        const worldBotReactions = worldBotSay.reactions as Record<string, { emoji: string }[]>
        assert.equal(worldBotReactions[worldBotReplies[0]!.id]?.[0]?.emoji, "👍")

        // Reaction on a world-backed bot must return real HTTP 200 bot replies and full responseBody in REST telemetry
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: worldBotReplies[0]!.id,
            channelId: worldBotReplies[0]!.channelId,
            emoji: "✅",
            action: "add",
            persona: "owner",
        })
        const worldBotReact = await sandbox.nextMessage("reactResult")
        assert.equal(worldBotReact.ok, true, `world: trackedWorld react failed: ${JSON.stringify(worldBotReact.error)}`)
        const reactReplies = worldBotReact.replies as { id: string; content: string; requestId?: number }[]
        assert.equal(reactReplies.length, 1, `Expected reaction reply on world bot, got: ${JSON.stringify(reactReplies)}`)
        assert.equal(reactReplies[0]!.content, `Reacted:${worldBotReplies[0]!.id}`)
        assert.equal(typeof reactReplies[0]!.requestId, "number")
        const reactReqs = (
            worldBotReact.telemetry as {
                requests: { method: string; path: string; status?: number; responseBody?: string }[]
            }
        ).requests
        const reactSendReq = reactReqs.findLast((req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path))
        assert.equal(reactSendReq?.status, 200)
        assert.ok(
            reactSendReq?.responseBody?.includes(`Reacted:${worldBotReplies[0]!.id}`),
            `Expected full responseBody on world reaction POST, got: ${JSON.stringify(reactSendReq)}`,
        )

        // Failed HTTP 404 DELETE on a world-backed bot must NOT appear in deletedIds and must preserve 404 responseBody
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!badDelete", persona: "owner" })
        const badDeleteSay = await sandbox.nextMessage("sayResult")
        assert.equal(badDeleteSay.ok, true, `badDelete failed: ${JSON.stringify(badDeleteSay.error)}`)
        const keptMsg = (badDeleteSay.replies as { id: string; content: string }[])[0]
        assert.equal(keptMsg?.content, "Keep me")
        assert.equal(
            (badDeleteSay.deletedIds as string[]).length,
            0,
            `Failed 404 DELETE must not be reported in deletedIds: ${JSON.stringify(badDeleteSay.deletedIds)}`,
        )
        const badDeleteReqs = (
            badDeleteSay.telemetry as {
                requests: { method: string; path: string; status?: number; responseBody?: string }[]
            }
        ).requests
        const [unknownChannel, failedDeleteReq] = badDeleteReqs.filter((req) => req.method === "DELETE").slice(-2)
        assert.equal(unknownChannel?.status, 404)
        assert.ok(unknownChannel?.responseBody?.includes("UNKNOWN_CHANNEL"))
        assert.equal(failedDeleteReq?.status, 404, `Expected 404 DELETE status, got: ${JSON.stringify(failedDeleteReq)}`)
        assert.ok(
            failedDeleteReq?.responseBody?.includes("UNKNOWN_MESSAGE"),
            `Expected UNKNOWN_MESSAGE responseBody on 404 DELETE, got: ${JSON.stringify(failedDeleteReq)}`,
        )

        // createTestBot({ world: true }) boolean shorthand also keeps reaction replies and responseBody intact
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { createTestBot } from "@neontechspace/fluxerly/testing"
export default createTestBot({
    world: true,
    events: {
        messageReactionAdd: ({ client, event }) => client.messages.send(event.channelId, \`BoolWorld:\${event.emoji.name}\`),
    },
    commands: {
        prefix: "!",
        commands: {
            seed: { execute: ({ reply }) => reply("Seeded") },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!seed" })
        const boolSeed = await sandbox.nextMessage("sayResult")
        assert.equal(boolSeed.ok, true)
        const boolSeedMsg = (boolSeed.replies as { id: string; channelId?: string }[])[0]!
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: boolSeedMsg.id,
            channelId: boolSeedMsg.channelId,
            emoji: "🔥",
            action: "add",
            persona: "owner",
        })
        const boolReact = await sandbox.nextMessage("reactResult")
        assert.equal(boolReact.ok, true)
        assert.equal((boolReact.replies as { content: string }[])[0]?.content, "BoolWorld:🔥")

        // Gateway disconnect on a world-backed bot must wait until client.state === "Connected"
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "disconnect" })
        const worldDisconnect = await sandbox.nextMessage("faultResult")
        assert.equal(worldDisconnect.ok, true)
        assert.equal((worldDisconnect.telemetry as { counters: { resumes: number } }).counters.resumes, 1)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!seed" })
        const afterWorldDisconnect = await sandbox.nextMessage("sayResult")
        assert.equal(afterWorldDisconnect.ok, true)
        assert.equal((afterWorldDisconnect.replies as { content: string }[])[0]?.content, "Seeded")

        // createTestBot({ world: true }) bot.say() / bot.react() must preserve exact TestWorld-assigned message IDs
        // so bot.world.messages.has(reply.id), client.messages.fetch(reply) and client.messages.edit(reply, ...) succeed
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot } from "@neontechspace/fluxerly/testing"

test("world: true preserves exact world-assigned message IDs for fetch, edit and react", async () => {
    await using bot = createTestBot({
        world: true,
        events: {
            messageReactionAdd: async ({ client, event }) => {
                if (event.emoji.name === "✅") {
                    await client.messages.send(event.channelId, \`WorldReact:\${event.id}\`)
                }
            },
        },
        commands: {
            prefix: "!",
            commands: {
                ping: { execute: ({ reply }) => reply("Pong!") },
            },
        },
    })
    await bot.ready()

    const [reply] = await bot.say("!ping")
    assert.ok(reply, "Expected bot.say reply")
    assert.equal(bot.world?.messages.has(reply.id), true, \`Reply ID \${reply.id} missing from bot.world.messages\`)

    const target = { id: reply.id, channelId: reply.channel_id }
    const fetched = await bot.client.messages.fetch(target)
    assert.equal(fetched.isOk(), true, \`Expected fetch(reply) to succeed: \${fetched.isErr() ? fetched.error.message : ""}\`)
    if (fetched.isOk()) {
        assert.equal(fetched.value.id, reply.id)
        assert.equal(fetched.value.content, "Pong!")
    }

    const edited = await bot.client.messages.edit(target, { content: "Pong edited!" })
    assert.equal(edited.isOk(), true, \`Expected edit(reply) to succeed: \${edited.isErr() ? edited.error.message : ""}\`)
    assert.equal(bot.world?.messages.get(reply.id)?.content, "Pong edited!")

    const reactReplies = await bot.react(reply, "✅", { persona: "owner" })
    assert.equal(reactReplies.length, 1)
    assert.equal(reactReplies[0]?.content, \`WorldReact:\${reply.id}\`)
    assert.equal(bot.world?.messages.has(reactReplies[0]!.id), true)
    assert.deepEqual(bot.failures(), [])
})`,
        })
        const worldIdRun = await sandbox.nextMessage("runResult")
        assert.equal(
            worldIdRun.ok,
            true,
            `world: true message ID regression test failed: ${JSON.stringify(worldIdRun.error)}`,
        )

        // Gateway inspector labels Op 14 and Op 28 outbound commands as LAZY_REQUEST and FORUM_UNREADS
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { createTestBot } from "@neontechspace/fluxerly/testing"

const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            gatewayOps: {
                execute: async ({ client, reply }) => {
                    const sub = await client.gateway.updateSubscriptions({
                        [bot.fixtures.ids.guild]: { active: true, threads: true },
                    })
                    const unreads = await client.gateway.requestForumUnreads({
                        guildId: bot.fixtures.ids.guild,
                        channelId: bot.fixtures.ids.channel,
                        threads: [{ threadId: "900000000000000001" }],
                    })
                    await reply(\`ops:\${sub.isOk()}:\${unreads.isOk()}\`)
                },
            },
        },
    },
})

export default bot`,
        })
        const gatewayOpsRun = await sandbox.nextMessage("runResult")
        assert.equal(gatewayOpsRun.ok, true, `Gateway opcode label run failed: ${JSON.stringify(gatewayOpsRun.error)}`)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!gatewayOps" })
        const gatewayOpsSay = await sandbox.nextMessage("sayResult")
        assert.equal(gatewayOpsSay.ok, true, `Gateway opcode label say failed: ${JSON.stringify(gatewayOpsSay.error)}`)
        assert.equal((gatewayOpsSay.replies as { content: string }[])[0]?.content, "ops:true:true")
        const gatewayEntries = (gatewayOpsSay.telemetry as { gateway: { op: number; opName: string }[] }).gateway
        const lazyEntry = gatewayEntries.find((entry) => entry.op === 14)
        const forumUnreadsEntry = gatewayEntries.find((entry) => entry.op === 28)
        assert.equal(
            lazyEntry?.opName,
            "LAZY_REQUEST",
            `Expected LAZY_REQUEST for Op 14: ${JSON.stringify(gatewayEntries)}`,
        )
        assert.equal(
            forumUnreadsEntry?.opName,
            "FORUM_UNREADS",
            `Expected FORUM_UNREADS for Op 28: ${JSON.stringify(gatewayEntries)}`,
        )
    } finally {
        await sandbox.close()
    }
})

test("toRunnableBot converts Default, Effect and named defineBot configs with import.meta.main guards", () => {
    const defaultPreset = playgroundPresets.find((preset) => preset.id === "commands")!
    const runnableDefault = toRunnableBot(defaultPreset.code, "default")
    assert.match(runnableDefault, /import \{[^}]*\brunBot\b[^}]*\} from "@neontechspace\/fluxerly"/)
    assert.match(runnableDefault, /export const bot = defineBot\(/)
    assert.match(
        runnableDefault,
        /if \(import\.meta\.main\) \{\s*await runBot\(\{\s*\.\.\.bot,\s*token: process\.env\.FLUXER_BOT_TOKEN,\s*\}\)\s*\}/,
    )
    assert.doesNotMatch(runnableDefault, /export default defineBot/)

    const effectPreset = playgroundPresets.find((preset) => preset.id === "effect")!
    const runnableEffect = toRunnableBot(effectPreset.code, "effect")
    assert.match(runnableEffect, /import \{[^}]*\brunBot\b[^}]*\} from "@neontechspace\/fluxerly\/effect"/)
    assert.match(runnableEffect, /export const bot = defineBot\(/)
    assert.match(
        runnableEffect,
        /if \(import\.meta\.main\) \{\s*await Effect\.runPromiseExit\(\s*runBot\(\{\s*\.\.\.bot,\s*token: process\.env\.FLUXER_BOT_TOKEN,\s*processSignals: true,\s*\}\),\s*\)\s*\}/,
    )

    // Already-named `export const bot = defineBot(...)` and custom named exports keep their declaration and add the main guard
    const namedBot = `import { defineBot } from "@neontechspace/fluxerly"\nexport const bot = defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } } })\n`
    const runnableNamed = toRunnableBot(namedBot, "default")
    assert.match(runnableNamed, /import \{ defineBot, runBot \} from "@neontechspace\/fluxerly"/)
    assert.equal(runnableNamed.match(/export const bot = defineBot\(/g)?.length, 1)
    assert.match(runnableNamed, /if \(import\.meta\.main\) \{\s*await runBot\(\{\s*\.\.\.bot,/)

    const namedCustom = `import { defineBot } from "@neontechspace/fluxerly"\nexport const customBot = defineBot({ commands: { prefix: "!", commands: {} } })\n`
    const runnableCustom = toRunnableBot(namedCustom, "default")
    assert.match(runnableCustom, /export const customBot = defineBot\(/)
    assert.match(runnableCustom, /if \(import\.meta\.main\) \{\s*await runBot\(\{\s*\.\.\.customBot,/)

    // Aliased Effect import does not bind local `Effect`, so export adds `Effect` alongside the alias
    const aliasedEffect = `import { Effect as E } from "effect"\nimport { defineBot } from "@neontechspace/fluxerly/effect"\nexport default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => E.asVoid(reply("Pong!")) } } } })\n`
    const runnableAliased = toRunnableBot(aliasedEffect, "effect")
    assert.match(runnableAliased, /import \{ Effect, Effect as E \} from "effect"/)
    assert.match(runnableAliased, /if \(import\.meta\.main\) \{\s*await Effect\.runPromiseExit\(/)

    // Namespace import from effect/Effect already binds local `Effect`
    const nsEffect = `import * as Effect from "effect/Effect"\nimport { defineBot } from "@neontechspace/fluxerly/effect"\nexport default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => Effect.asVoid(reply("Pong!")) } } } })\n`
    const runnableNs = toRunnableBot(nsEffect, "effect")
    assert.doesNotMatch(runnableNs, /import \{ Effect \} from "effect"/)
    assert.match(runnableNs, /if \(import\.meta\.main\) \{\s*await Effect\.runPromiseExit\(/)

    const plainObject = `export default {\n    commands: { prefix: "!", commands: {} },\n}\n`
    const runnablePlain = toRunnableBot(plainObject, "default")
    assert.match(runnablePlain, /import \{ runBot \} from "@neontechspace\/fluxerly"/)
    assert.match(runnablePlain, /export const bot = \{/)
    assert.match(runnablePlain, /if \(import\.meta\.main\) \{\s*await runBot\(/)

    const alreadyRunnable = `import { runBot } from "@neontechspace/fluxerly"\nawait runBot({ token: process.env.FLUXER_BOT_TOKEN })\n`
    assert.equal(toRunnableBot(alreadyRunnable, "default"), alreadyRunnable)

    const testScript = `import { createTestBot } from "@neontechspace/fluxerly/testing"\nconst bot = createTestBot({})\n`
    assert.equal(toRunnableBot(testScript, "default"), testScript)

    // User code that already declares `bot` (or `fluxerlyBot`) receives a fresh unused binding instead of duplicate const
    const existingBot = `import { defineBot } from "@neontechspace/fluxerly"\nconst bot = { name: "helper" }\nexport default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply(bot.name) } } } })\n`
    const runnableExistingBot = toRunnableBot(existingBot, "default")
    assert.match(runnableExistingBot, /const bot = \{ name: "helper" \}/)
    assert.match(runnableExistingBot, /export const fluxerlyBot = defineBot\(/)
    assert.match(
        runnableExistingBot,
        /if \(import\.meta\.main\) \{\s*await runBot\(\{\s*\.\.\.fluxerlyBot,\s*token: process\.env\.FLUXER_BOT_TOKEN,\s*\}\)\s*\}/,
    )

    const existingBoth = `import { defineBot } from "@neontechspace/fluxerly"\nconst bot = 1\nconst fluxerlyBot = 2\nexport default defineBot({ commands: { prefix: "!", commands: {} } })\n`
    const runnableExistingBoth = toRunnableBot(existingBoth, "default")
    assert.match(runnableExistingBoth, /export const fluxerlyBot2 = defineBot\(/)
    assert.match(runnableExistingBoth, /\.\.\.fluxerlyBot2,/)

    // Confirm & Pages preset mentions "bot" in comments and strings only, so export keeps clean `export const bot`
    const collectorsPreset = playgroundPresets.find((preset) => preset.id === "collectors")!
    const runnableCollectors = toRunnableBot(collectorsPreset.code, "default")
    assert.match(runnableCollectors, /export const bot = defineBot\(/)
    assert.doesNotMatch(runnableCollectors, /fluxerlyBot/)
    assert.match(runnableCollectors, /if \(import\.meta\.main\) \{\s*await runBot\(\{\s*\.\.\.bot,/)

    // Comments or strings mentioning runBot() or node:test must not skip standalone transformation
    const commentedRunBot = `import { defineBot } from "@neontechspace/fluxerly"
// Export uses runBot() locally and tests import from "node:test"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            info: { execute: ({ reply }) => reply("Call runBot() or createTestBot() locally") },
        },
    },
})
`
    const runnableCommented = toRunnableBot(commentedRunBot, "default")
    assert.match(runnableCommented, /export const bot = defineBot\(/)
    assert.match(runnableCommented, /if \(import\.meta\.main\) \{\s*await runBot\(/)

    // Multiline imports with // comments stay valid JS/TS when inserting runBot
    const commentedImport = `import {
    // core factory
    defineBot // keep trailing comment
} from "@neontechspace/fluxerly"

export default defineBot({ commands: { prefix: "!", commands: {} } })
`
    const runnableCommentedImport = toRunnableBot(commentedImport, "default")
    assert.match(
        runnableCommentedImport,
        /import \{\s*\/\/ core factory\s*defineBot, \/\/ keep trailing comment\s*runBot,\s*\} from "@neontechspace\/fluxerly"/,
    )
    assert.doesNotMatch(runnableCommentedImport, /\/\/ keep trailing comment.*runBot.*\}/)

    // Block comments, multiline template literals, regex literals with quotes, template ${...} expressions and
    // postfix ++/-- before division (n++ / 2) must never corrupt imports, mode detection or export rewriting
    const trickySource = `import { defineBot } from "@neontechspace/fluxerly"
/*
export default defineBot({ commented: true })
import { Effect } from "effect"
*/
let n = 4
const half = n++ / 2; const dec = n-- / 2; const fakeEffect = "from \\"effect\\""
const quoteRegex = /["'\`]/g
const templateDoc = \`
import { test } from "node:test"
import { Effect } from "effect"
import { defineBot, runBot } from "@neontechspace/fluxerly"
export default defineBot({ insideTemplate: true })
\${n > 0 ? \`nested \${n++ / 2} \${quoteRegex.source}\` : ""}
\`
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            info: { execute: ({ reply }) => reply(\`\${half}:\${dec}:\${templateDoc.length}:\${fakeEffect.length}\`) },
        },
    },
})
`
    const runnableTricky = toRunnableBot(trickySource, "default")
    assert.match(runnableTricky, /^import \{ defineBot, runBot \} from "@neontechspace\/fluxerly"/m)
    assert.doesNotMatch(runnableTricky, /Effect\.runPromiseExit/, "Template/string effect mentions must not force Effect mode")
    assert.match(runnableTricky, /\/\*[\s\S]*export default defineBot\(\{ commented: true \}\)[\s\S]*\*\//)
    assert.match(runnableTricky, /export default defineBot\(\{ insideTemplate: true \}\)/)
    assert.match(runnableTricky, /export const bot = defineBot\(\{\n    commands:/)
    assert.match(runnableTricky, /if \(import\.meta\.main\) \{\s*await runBot\(\{\s*\.\.\.bot,/)

    // Type-only effect imports must not flip a Default bot into Effect mode and must never emit duplicate Effect bindings
    const defaultWithTypeEffect = `import type { Effect } from "effect"
import { defineBot } from "@neontechspace/fluxerly"
export type Sample = Effect.Effect<void>
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } } })
`
    const runnableDefaultTypeEffect = toRunnableBot(defaultWithTypeEffect, "default")
    assert.match(runnableDefaultTypeEffect, /^import type \{ Effect \} from "effect"/m)
    assert.match(runnableDefaultTypeEffect, /^import \{ defineBot, runBot \} from "@neontechspace\/fluxerly"/m)
    assert.doesNotMatch(runnableDefaultTypeEffect, /Effect\.runPromiseExit/)
    assert.match(runnableDefaultTypeEffect, /if \(import\.meta\.main\) \{\s*await runBot\(/)
    const defaultTypePkg = JSON.parse(
        createStarterProjectFiles({ code: defaultWithTypeEffect, mode: "default" })["package.json"]!,
    ) as { dependencies: Record<string, string> }
    assert.equal(defaultTypePkg.dependencies.effect, undefined)

    const defaultWithInlineTypeEffect = `import { type Effect } from "effect"
import { defineBot } from "@neontechspace/fluxerly"
export type Sample = Effect.Effect<void>
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } } })
`
    const runnableDefaultInlineTypeEffect = toRunnableBot(defaultWithInlineTypeEffect, "default")
    assert.match(runnableDefaultInlineTypeEffect, /^import \{ type Effect \} from "effect"/m)
    assert.match(runnableDefaultInlineTypeEffect, /^import \{ defineBot, runBot \} from "@neontechspace\/fluxerly"/m)
    assert.doesNotMatch(runnableDefaultInlineTypeEffect, /Effect\.runPromiseExit/)
    assert.match(runnableDefaultInlineTypeEffect, /if \(import\.meta\.main\) \{\s*await runBot\(/)
    const defaultInlineTypePkg = JSON.parse(
        createStarterProjectFiles({ code: defaultWithInlineTypeEffect, mode: "default" })["package.json"]!,
    ) as { dependencies: Record<string, string> }
    assert.equal(defaultInlineTypePkg.dependencies.effect, undefined)

    const effectWithTypeImport = `import type { Effect } from "effect"
import { defineBot } from "@neontechspace/fluxerly/effect"
export default defineBot({ commands: { prefix: "!", commands: {} } })
`
    const runnableEffectTypeImport = toRunnableBot(effectWithTypeImport, "effect")
    assert.match(runnableEffectTypeImport, /^import \{ Effect \} from "effect"/m)
    assert.doesNotMatch(runnableEffectTypeImport, /import type \{ Effect \} from "effect"/)
    assert.equal(runnableEffectTypeImport.match(/\bEffect\b/g)?.length, 2) // import + Effect.runPromiseExit

    const effectWithMultiTypeImport = `import type { Cause, Effect } from "effect"
import { defineBot } from "@neontechspace/fluxerly/effect"
export default defineBot({ commands: { prefix: "!", commands: {} } })
`
    const runnableEffectMultiType = toRunnableBot(effectWithMultiTypeImport, "effect")
    assert.match(runnableEffectMultiType, /^import \{ Effect, type Cause \} from "effect"/m)
    assert.doesNotMatch(runnableEffectMultiType, /import \{ Effect, type Effect \}/)

    const effectWithInlineType = `import { type Effect } from "effect"
import { defineBot } from "@neontechspace/fluxerly/effect"
export default defineBot({ commands: { prefix: "!", commands: {} } })
`
    const runnableEffectInlineType = toRunnableBot(effectWithInlineType, "effect")
    assert.match(runnableEffectInlineType, /^import \{ Effect \} from "effect"/m)
    assert.doesNotMatch(runnableEffectInlineType, /import \{ Effect, type Effect \}/)

    const effectWithMixedInlineType = `import { type Effect, Console } from "effect"
import { defineBot } from "@neontechspace/fluxerly/effect"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: () => Console.log("ok") } } } })
`
    const runnableEffectMixedInline = toRunnableBot(effectWithMixedInlineType, "effect")
    assert.match(runnableEffectMixedInline, /^import \{ Effect, Console \} from "effect"/m)
    assert.doesNotMatch(runnableEffectMixedInline, /type Effect/)

    // Property access before division (stats.return / 2) and regex right after `for await (...)` must lex cleanly
    const lexerEdgeCases = `import { defineBot } from "@neontechspace/fluxerly"
const stats = { return: 8 }
const ratio = stats.return / 2
const sep = "/"
async function scan(xs: AsyncIterable<string>) {
    for await (const x of xs) /["'\`]/.test(x)
}
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            info: { execute: ({ reply }) => reply(\`\${ratio}:\${sep}:\${typeof scan}\`) },
        },
    },
})
`
    const runnableLexerEdges = toRunnableBot(lexerEdgeCases, "default")
    assert.match(runnableLexerEdges, /^import \{ defineBot, runBot \} from "@neontechspace\/fluxerly"/m)
    assert.match(runnableLexerEdges, /export const bot = defineBot\(/)
    assert.match(runnableLexerEdges, /if \(import\.meta\.main\) \{\s*await runBot\(\{\s*\.\.\.bot,/)
    assert.doesNotMatch(runnableLexerEdges, /Effect\.runPromiseExit/)
})

test("playground node-misc path shim normalizes dot segments and later absolute roots", () => {
    assert.equal(shimResolve("/a/b", "/c"), "/c")
    assert.equal(shimResolve("/a/b", "../c"), "/a/c")
    assert.equal(shimResolve("/a/b", "../../../../c"), "/c")
    assert.equal(shimResolve("/a/b/./c/../d/"), "/a/b/d")
    assert.equal(shimRelative("/a/b/.", "/a/b/file.json"), "file.json")
    assert.equal(shimRelative("/a/b/c", "/a/d"), "../../d")
    assert.equal(shimRelative("/a/b", "/a/b"), "")
})

test("a standalone script with no importable bot never ships a substitute test", () => {
    const code =
        'import { createTestClient } from "@neontechspace/fluxerly/testing"\nawait using client = createTestClient()\n'
    const files = createStarterProjectFiles({ code, mode: "default" })
    assert.equal(files["bot.ts"], code)
    assert.equal(files["bot.test.ts"], undefined)
    assert.equal(JSON.parse(files["package.json"]!).scripts.test, undefined)
})

test("Quick Test Messages follow the edited bot and ignore comments, strings and hidden commands", async () => {
    const harness = mountPlaygroundHarness(await bundlePlaygroundCjs())
    try {
        await harness.settle()
        const editor = findElement(harness.getTree(), (el) => typeof el.props?.onRunShortcut === "function")
        const change = editor?.props?.onChange as (code: string) => void
        const messages = () =>
            findElements(harness.getTree(), (el) => el.props?.className === "pg-quick-chip").map(
                (el) => el.props?.children,
            )
        assert.deepEqual(messages(), playgroundPresets[0]!.quickMessages)
        change(`import { runBot } from "@neontechspace/fluxerly"
// await runBot({ commands: { prefix: "!", commands: { ping: {} } } })
await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    commands: { prefix: "?", commands: {
        schedule: { execute: ({ reply }) => reply("ping: {}") },
        admin: { hidden: true, execute: ({ reply }) => reply("hidden") },
    } },
})`)
        await harness.settle()
        assert.deepEqual(messages(), ["?schedule"])
        const chat = findElement(harness.getTree(), (el) => Array.isArray(el.props?.quickPrompts))
        const prompts = chat?.props?.quickPrompts as { message: string }[]
        assert.deepEqual(
            Array.from(prompts, (prompt) => prompt.message),
            messages(),
        )
        change(playgroundPresets[0]!.code)
        await harness.settle()
        assert.deepEqual(messages(), playgroundPresets[0]!.quickMessages)
    } finally {
        harness.unmount()
    }
})

test("buildZipBytes and createStarterProjectFiles emit valid store-mode ZIP archives and canonical starter files", () => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()

    const defaultPreset = playgroundPresets.find((preset) => preset.id === "commands")!
    const tsFiles = createStarterProjectFiles({
        code: defaultPreset.code,
        mode: "default",
        filename: defaultPreset.filename,
        sdkVersion: "1004.0.0",
    })
    assert.deepEqual(Object.keys(tsFiles).sort(), [
        ".env.example",
        ".gitignore",
        "AGENTS.md",
        "README.md",
        "bot.test.ts",
        "bot.ts",
        "package.json",
        "tsconfig.json",
    ])
    const tsPkg = JSON.parse(tsFiles["package.json"]!) as {
        private: boolean
        type: string
        scripts: Record<string, string>
        dependencies: Record<string, string>
        devDependencies: Record<string, string>
    }
    assert.equal(tsPkg.private, true)
    assert.equal(tsPkg.type, "module")
    assert.equal(tsPkg.scripts.start, "node --env-file-if-exists=.env bot.ts")
    assert.equal(tsPkg.scripts.dev, "node --watch --env-file-if-exists=.env bot.ts")
    assert.equal(tsPkg.scripts.playground, "fluxerly dev")
    assert.equal(tsPkg.scripts.simulate, "fluxerly simulate")
    assert.equal(tsPkg.scripts.test, "node --test --test-timeout=30000 --test-force-exit")
    assert.equal(tsPkg.scripts.check, "tsc")
    assert.equal(tsPkg.dependencies["@neontechspace/fluxerly"], "1004.0.0")
    assert.equal(tsPkg.dependencies.effect, undefined)
    assert.equal(tsPkg.devDependencies["@types/node"], "^26.0.0")
    assert.equal(tsPkg.devDependencies.typescript, "^7.0.0")
    const tsConfig = JSON.parse(tsFiles["tsconfig.json"]!) as { compilerOptions: Record<string, unknown> }
    assert.equal(tsConfig.compilerOptions.target, "ES2024")
    assert.equal(tsConfig.compilerOptions.module, "NodeNext")
    assert.equal(tsConfig.compilerOptions.allowImportingTsExtensions, true)
    assert.equal(tsConfig.compilerOptions.verbatimModuleSyntax, true)
    assert.equal(tsConfig.compilerOptions.erasableSyntaxOnly, true)
    assert.match(tsFiles["bot.ts"]!, /export const bot = defineBot\(/)
    assert.match(tsFiles["bot.ts"]!, /if \(import\.meta\.main\)/)
    assert.match(tsFiles["bot.test.ts"]!, /import \{ bot \} from "\.\/bot\.ts"/)
    assert.equal(tsFiles[".env.example"], "FLUXER_BOT_TOKEN=\n")
    assert.equal(tsFiles[".gitignore"], "node_modules\n.env\n")

    // Effect template adds effect peer dependency, pins prerelease SDK versions exactly and emits Effect.scoped test
    const effectPreset = playgroundPresets.find((preset) => preset.id === "effect")!
    const effectFiles = createStarterProjectFiles({
        code: effectPreset.code,
        mode: "effect",
        filename: effectPreset.filename,
        sdkVersion: "1004.0.1-nightly.20261202.1",
        effectVersion: "4.1.5",
    })
    const effectPkg = JSON.parse(effectFiles["package.json"]!) as { dependencies: Record<string, string> }
    assert.equal(effectPkg.dependencies["@neontechspace/fluxerly"], "1004.0.1-nightly.20261202.1")
    assert.equal(effectPkg.dependencies.effect, "^4.1.5")
    assert.match(effectFiles["bot.test.ts"]!, /from "@neontechspace\/fluxerly\/effect\/testing"/)
    assert.match(effectFiles["bot.test.ts"]!, /Effect\.scoped/)

    // JS filename emits bot.js and bot.test.js with no tsconfig.json or check script
    const jsFiles = createStarterProjectFiles({
        code: `import { defineBot } from "@neontechspace/fluxerly"\nexport const myBot = defineBot({ commands: { prefix: "!", commands: {} } })\n`,
        mode: "default",
        filename: "bot.js",
        sdkVersion: "1004.0.0",
    })
    assert.deepEqual(Object.keys(jsFiles).sort(), [".env.example", ".gitignore", "AGENTS.md", "README.md", "bot.js", "bot.test.js", "package.json"])
    const jsPkg = JSON.parse(jsFiles["package.json"]!) as {
        scripts: Record<string, string>
        devDependencies?: Record<string, string>
    }
    assert.equal(jsPkg.scripts.start, "node --env-file-if-exists=.env bot.js")
    assert.equal(jsPkg.scripts.check, undefined)
    assert.equal(jsPkg.devDependencies, undefined)
    assert.match(jsFiles["bot.test.js"]!, /import \{ myBot as bot \} from "\.\/bot\.js"/)

    // Verify ZIP binary format, local headers, central directory, EOCD and IEEE CRC-32 (including UTF-8 emoji content)
    const sampleFiles: Record<string, string> = {
        ...tsFiles,
        "notes/emoji.txt": "Deployed ✅ and flipped ▶️\n",
    }
    const zip = buildZipBytes(sampleFiles)
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)

    // End of central directory sits in the final 22 bytes (zero-length archive comment)
    const eocdOffset = zip.byteLength - 22
    assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, "Expected EOCD signature")
    const entryCount = view.getUint16(eocdOffset + 8, true)
    assert.equal(entryCount, Object.keys(sampleFiles).length)
    assert.equal(view.getUint16(eocdOffset + 10, true), entryCount)
    const cdSize = view.getUint32(eocdOffset + 12, true)
    const cdOffset = view.getUint32(eocdOffset + 16, true)
    assert.equal(cdOffset + cdSize, eocdOffset)

    const extracted: Record<string, string> = {}
    let cdCursor = cdOffset
    for (let index = 0; index < entryCount; index += 1) {
        assert.equal(view.getUint32(cdCursor, true), 0x02014b50, "Expected Central Directory signature")
        assert.equal(view.getUint16(cdCursor + 8, true), 0x0800, "Expected UTF-8 flag in central directory")
        assert.equal(view.getUint16(cdCursor + 10, true), 0, "Expected store method 0")
        const cdCrc = view.getUint32(cdCursor + 16, true)
        const cdCompSize = view.getUint32(cdCursor + 20, true)
        const cdUncompSize = view.getUint32(cdCursor + 24, true)
        assert.equal(cdCompSize, cdUncompSize)
        const cdNameLen = view.getUint16(cdCursor + 28, true)
        const localOffset = view.getUint32(cdCursor + 42, true)
        const cdName = decoder.decode(zip.subarray(cdCursor + 46, cdCursor + 46 + cdNameLen))
        cdCursor += 46 + cdNameLen

        assert.equal(view.getUint32(localOffset, true), 0x04034b50, "Expected Local File Header signature")
        assert.equal(view.getUint16(localOffset + 6, true), 0x0800, "Expected UTF-8 flag in local header")
        assert.equal(view.getUint16(localOffset + 8, true), 0, "Expected store method 0 in local header")
        const localCrc = view.getUint32(localOffset + 14, true)
        const localSize = view.getUint32(localOffset + 18, true)
        const localNameLen = view.getUint16(localOffset + 26, true)
        const localName = decoder.decode(zip.subarray(localOffset + 30, localOffset + 30 + localNameLen))
        assert.equal(localName, cdName)
        assert.equal(localCrc, cdCrc)
        assert.equal(localSize, cdCompSize)

        const dataStart = localOffset + 30 + localNameLen
        const dataSlice = zip.subarray(dataStart, dataStart + localSize)
        const expectedCrc = zlibCrc32(encoder.encode(sampleFiles[cdName]!)) >>> 0
        assert.equal(localCrc, expectedCrc, `CRC-32 mismatch for ${cdName}`)
        extracted[cdName] = decoder.decode(dataSlice)
    }
    assert.equal(cdCursor, eocdOffset)
    assert.deepEqual(extracted, sampleFiles)

    // ZIP path normalization rejects path traversal segments while permitting dots inside filenames
    assert.throws(() => buildZipBytes({ "../escape.txt": "nope" }), /traversal|\.\./i)
    assert.throws(() => buildZipBytes({ "sub/../../escape.txt": "nope" }), /traversal|\.\./i)
    assert.throws(() => buildZipBytes({ "sub\\..\\escape.txt": "nope" }), /traversal|\.\./i)
    assert.doesNotThrow(() => buildZipBytes({ "notes..v2.txt": "ok", "./bot.ts": "ok" }))
})

test("playground browser shims validate hash algorithms and expose zstd windowLog constants", async () => {
    const define = {
        __FLUXERLY_SDK_VERSION__: JSON.stringify("0.1.0"),
        __FLUXERLY_SDK_HOMEPAGE__: JSON.stringify("https://example.test/"),
    }
    const shimGlobals = { TextEncoder, TextDecoder, crypto, performance }
    const cryptoMod = loadIslandModule<{
        createHash(algorithm: string): { update(data: string): { digest(encoding?: string): string | Uint8Array } }
    }>(await bundleIslandCjs(join(webRoot, "src/playground-runtime/shims/node-crypto.ts"), { define }), {
        resolveFrom: import.meta.url,
        globals: shimGlobals,
    })
    const miscMod = loadIslandModule<{ constants: Readonly<Record<string, number>> }>(
        await bundleIslandCjs(join(webRoot, "src/playground-runtime/shims/node-misc.ts"), { define }),
        { resolveFrom: import.meta.url, globals: shimGlobals },
    )

    const lowerHex = cryptoMod.createHash("sha256").update("fluxerly").digest("hex")
    const upperHex = cryptoMod.createHash("SHA-256").update("fluxerly").digest("hex")
    assert.equal(lowerHex, upperHex)
    assert.equal(typeof lowerHex, "string")
    assert.equal((lowerHex as string).length, 64)
    assert.throws(() => cryptoMod.createHash("md5"), /unsupported.*sha256/i)
    assert.throws(() => cryptoMod.createHash("sha512"), /unsupported.*sha256/i)

    assert.equal(miscMod.constants.ZSTD_c_windowLog, zlibConstants.ZSTD_c_windowLog)
    assert.equal(miscMod.constants.ZSTD_d_windowLogMax, zlibConstants.ZSTD_d_windowLogMax)
})

test("built playground and homepage markup keep valid ARIA roles, labels and focusable regions", () => {
    const playgroundPath = new URL("../dist/playground/index.html", import.meta.url)
    assert.ok(existsSync(playgroundPath), "Build the site first: the check reads dist/playground/index.html")
    const pgHtml = readFileSync(playgroundPath, "utf8")

    const pgButtons = [...pgHtml.matchAll(/<button\b[^>]*>/g)].map((match) => match[0])
    const pgDivs = [...pgHtml.matchAll(/<div\b[^>]*>/g)].map((match) => match[0])
    const pgSpans = [...pgHtml.matchAll(/<span\b[^>]*>/g)].map((match) => match[0])

    // Preset buttons expose pressed state
    const presetButtons = pgButtons.filter((tag) => hasClass(tag, "pg-preset-btn"))
    assert.equal(presetButtons.length, playgroundPresets.length)
    for (const button of presetButtons) assert.match(attrValue(button, "aria-pressed") ?? "", /^(?:true|false)$/)
    assert.equal(presetButtons.filter((button) => attrValue(button, "aria-pressed") === "true").length, 1)

    // Share button accessible name includes its visible text and a polite status region is mounted
    const shareMatch = /<button\b[^>]*\bclass="[^"]*\bpg-btn-share\b[^"]*"[^>]*>([\s\S]*?)<\/button>/.exec(pgHtml)
    assert.ok(shareMatch, "Expected Share button in dist/playground/index.html")
    const shareAria = attrValue(shareMatch[0], "aria-label")
    const shareVisible = shareMatch[1]!.replace(/<[^>]+>/g, "").trim()
    assert.ok(shareVisible.length > 0, "Expected non-empty visible label on Share button")
    assert.ok(
        !shareAria || shareAria.toLowerCase().includes(shareVisible.toLowerCase()),
        `Share aria-label must include "${shareVisible}": ${shareMatch[0]}`,
    )
    const statusRegion = pgSpans.find(
        (tag) =>
            hasClass(tag, "sr-only") && attrValue(tag, "role") === "status" && attrValue(tag, "aria-live") === "polite",
    )
    assert.ok(statusRegion, "Expected polite sr-only status region in dist/playground/index.html")

    // Quick messages row carries a named group role
    const quickRow = pgDivs.find((tag) => hasClass(tag, "pg-quick-row"))
    assert.ok(quickRow, "Expected .pg-quick-row in dist/playground/index.html")
    assert.equal(attrValue(quickRow, "role"), "group")
    assert.ok(
        (attrValue(quickRow, "aria-label") ?? "").trim().length > 0,
        "Expected non-empty aria-label on .pg-quick-row",
    )

    // Scrollable chat log and inspector tabpanels are keyboard-focusable with accessible names
    const chatLog = pgDivs.find((tag) => hasClass(tag, "pg-chat-log"))
    assert.ok(chatLog, "Expected .pg-chat-log in dist/playground/index.html")
    assert.equal(attrValue(chatLog, "role"), "region")
    assert.ok(
        (attrValue(chatLog, "aria-label") ?? "").trim().length > 0,
        "Expected non-empty aria-label on .pg-chat-log",
    )
    assert.equal(attrValue(chatLog, "tabindex"), "0")

    const inspectorPanels = pgDivs.filter((tag) => hasClass(tag, "pg-inspector-body"))
    assert.equal(inspectorPanels.length, 3, `Expected 3 inspector tabpanels, got ${inspectorPanels.length}`)
    for (const panelName of ["panel-logs", "panel-rest", "panel-gateway"]) {
        const panel = inspectorPanels.find((tag) => (attrValue(tag, "id") ?? "").endsWith(`-${panelName}`))
        assert.ok(panel, `Expected .pg-inspector-body for ${panelName}`)
        assert.equal(attrValue(panel, "role"), "tabpanel")
        assert.equal(attrValue(panel, "tabindex"), "0")
    }

    // Homepage AlreadyThere log entries use a named group container instead of aria-label on generic <p> elements
    const homePath = new URL("../dist/index.html", import.meta.url)
    assert.ok(existsSync(homePath), "Build the site first: the check reads dist/index.html")
    const homeHtml = readFileSync(homePath, "utf8")
    // The full footer links every feature from the Playground, even before hydration
    const footerFeatures = (html: string) => {
        const footer = html.match(/<footer\b[^>]*>[\s\S]*?<\/footer>/)?.[0]
        assert.ok(footer)
        const nav = footer.match(/<nav\b[^>]*aria-label="Features"[^>]*>([\s\S]*?)<\/nav>/)?.[1]
        assert.ok(nav)
        return [...nav.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map((match) => match[1])
    }
    const homeFeatures = footerFeatures(homeHtml)
    assert.ok(homeFeatures.length > 0)
    assert.deepEqual(footerFeatures(pgHtml), homeFeatures)
    const homeLogParagraphs = [...homeHtml.matchAll(/<p\b[^>]*>/g)]
        .map((match) => match[0])
        .filter((tag) => hasClass(tag, "log"))
    for (const paragraph of homeLogParagraphs) {
        assert.equal(
            attrValue(paragraph, "aria-label"),
            undefined,
            "AlreadyThere log element must not put aria-label on <p>",
        )
    }
    const homeLogDivs = [...homeHtml.matchAll(/<div\b[^>]*>/g)]
        .map((match) => match[0])
        .filter((tag) => hasClass(tag, "log"))
    assert.ok(homeLogDivs.length > 0, "Expected .log container elements in dist/index.html")
    for (const logDiv of homeLogDivs) {
        assert.equal(attrValue(logDiv, "role"), "group")
        assert.ok(
            (attrValue(logDiv, "aria-label") ?? "").trim().length > 0,
            "Expected non-empty aria-label on .log group",
        )
    }
})

function bundlePlaygroundCjs(): Promise<string> {
    return bundleIslandCjs(join(webRoot, "src/islands/Playground.tsx"), {
        external: ["./CodeEditor", "./ts-client"],
        define: { "import.meta.env": "{}", "import.meta.glob": "exampleFiles" },
    })
}

interface PlaygroundHarnessOptions {
    readonly hash?: string
    readonly beforeExampleLoad?: Promise<void>
    readonly download?: (blob: Blob) => void
    readonly timeout?: (milliseconds: number) => AbortSignal
    readonly fetch?: (
        url: string,
        init?: unknown,
    ) => Promise<{ ok: boolean; status?: number; text: () => Promise<string> }>
    readonly narrowMatches?: boolean
    readonly wideMatches?: boolean
    readonly storage?: Map<string, string>
}

function mountPlaygroundHarness(
    cjsSource: string,
    props: {
        stableVersion?: string
        nightlyVersion?: string
        stableRuntimeUrl?: string
        nightlyRuntimeUrl?: string
    } = {},
    options: PlaygroundHarnessOptions = {},
) {
    const hooks = createReactHooksHarness({ id: "pg-test" })
    const narrowListeners = new Set<() => void>()
    const narrowMedia = {
        matches: options.narrowMatches ?? true,
        addEventListener: (event: string, listener: () => void) => {
            if (event === "change") narrowListeners.add(listener)
        },
        removeEventListener: (event: string, listener: () => void) => {
            if (event === "change") narrowListeners.delete(listener)
        },
    }
    const wideListeners = new Set<() => void>()
    const wideMedia = {
        matches: options.wideMatches ?? false,
        addEventListener: (event: string, listener: () => void) => {
            if (event === "change") wideListeners.add(listener)
        },
        removeEventListener: (event: string, listener: () => void) => {
            if (event === "change") wideListeners.delete(listener)
        },
    }
    const storage = options.storage ?? new Map<string, string>()
    const windowListeners = new Map<string, Set<(event: unknown) => void>>()
    const postedToSandbox: Record<string, unknown>[] = []
    const fetchedUrls: string[] = []
    const sandboxWindow = {
        postMessage(message: Record<string, unknown>) {
            postedToSandbox.push(message)
        },
    }
    const timers = new Map<number, { readonly callback: () => void; readonly delay: number }>()
    let timerId = 1
    const location = { hash: options.hash ?? "", origin: "https://fluxerly.dev", pathname: "/playground" }
    const mockWindow = {
        location,
        history: { replaceState(_state: unknown, _title: string, hash: string) { location.hash = hash } },
        localStorage: {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => {
                storage.set(key, value)
            },
        },
        matchMedia: (query: string) =>
            query === "(max-width: 1080px)"
                ? narrowMedia
                : query.includes("1840px")
                  ? wideMedia
                  : { matches: false, addEventListener() {}, removeEventListener() {} },
        addEventListener: (event: string, listener: (event: unknown) => void) => {
            let set = windowListeners.get(event)
            if (!set) {
                set = new Set()
                windowListeners.set(event, set)
            }
            set.add(listener)
        },
        removeEventListener: (event: string, listener: (event: unknown) => void) => {
            windowListeners.get(event)?.delete(listener)
        },
        dispatchEvent() {
            return true
        },
        setTimeout: (callback: () => void, delay = 0) => {
            const id = timerId++
            timers.set(id, { callback, delay })
            return id
        },
        clearTimeout: (id: number) => {
            timers.delete(id)
        },
    }
    const mockDocument = {
        createElement: () => ({ style: {}, click() {}, remove() {} }),
        body: { append() {} },
        documentElement: {
            dataset: {} as Record<string, string | undefined>,
            hasAttribute: () => false,
            toggleAttribute: () => false,
        },
        activeElement: null,
        addEventListener() {},
        removeEventListener() {},
    }

    const mockFetch = (url: string, init?: unknown) => {
        fetchedUrls.push(url)
        if (options.fetch) return options.fetch(url, init)
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(`// mock runtime ${url}`) })
    }

    const mod = loadIslandModule<{ default: (p: { stableVersion?: string; nightlyVersion?: string }) => unknown }>(
        cjsSource,
        {
            resolveFrom: import.meta.url,
            mocks: {
                react: hooks.react,
                "./CodeEditor": { default: () => null },
                "./ts-client": {
                    playgroundTsClient: {
                        subscribeStatus: () => () => {},
                        setChannel: () => Promise.resolve(),
                    },
                },
            },
            globals: {
                window: mockWindow,
                document: mockDocument,
                // Vite normally turns the examples into lazy raw imports
                exampleFiles: (pattern: string) => {
                    const cwd = join(webRoot, "src/islands")
                    return Object.fromEntries(globSync(pattern, { cwd }).map((path) => [
                        path.replaceAll("\\", "/"),
                        async () => {
                            await options.beforeExampleLoad
                            return readFileSync(join(cwd, path), "utf8")
                        },
                    ]))
                },
                URL: class extends URL {
                    static override createObjectURL(blob: Blob) {
                        options.download?.(blob)
                        return "blob:test"
                    }
                },
                Blob,
                TextEncoder,
                TextDecoder,
                atob,
                btoa,
                navigator: { platform: "Linux", userAgent: "Node" },
                CustomEvent,
                fetch: mockFetch,
                AbortSignal: options.timeout ? { timeout: options.timeout } : AbortSignal,
            },
        },
    )

    const Playground = mod.default
    let tree: unknown

    const chatLogNode = { scrollTop: 0, scrollHeight: 480 }

    const attachDomRefs = (rendered: unknown) => {
        const iframe = findElement(rendered, (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame")
        const iframeRef = (iframe?.props?.ref ?? iframe?.ref) as { current: unknown } | undefined
        if (iframeRef && typeof iframeRef === "object" && !iframeRef.current) {
            iframeRef.current = { contentWindow: sandboxWindow }
        }
        const chatLog = findElement(rendered, (el) => el.type === "div" && el.props?.className === "pg-chat-log")
        const chatLogRef = (chatLog?.props?.ref ?? chatLog?.ref) as { current: unknown } | undefined
        if (chatLogRef && typeof chatLogRef === "object" && !chatLogRef.current) {
            chatLogRef.current = chatLogNode
        }
    }

    const settle = async () => {
        tree = await hooks.settle(() => Playground(props), attachDomRefs)
        return tree
    }

    const emitSandboxMessage = async (data: Record<string, unknown>) => {
        for (const listener of Array.from(windowListeners.get("message") ?? [])) {
            listener({ source: sandboxWindow, data })
        }
        return settle()
    }

    const setNarrow = async (matches: boolean) => {
        narrowMedia.matches = matches
        for (const listener of Array.from(narrowListeners)) listener()
        return settle()
    }

    const setWide = async (matches: boolean) => {
        wideMedia.matches = matches
        for (const listener of Array.from(wideListeners)) listener()
        return settle()
    }

    const fireTimers = async (delay?: number) => {
        for (const [id, entry] of Array.from(timers)) {
            if (delay !== undefined && entry.delay !== delay) continue
            timers.delete(id)
            entry.callback()
        }
        return settle()
    }

    return {
        settle,
        emitSandboxMessage,
        setNarrow,
        setWide,
        fireTimers,
        location,
        postedToSandbox,
        fetchedUrls,
        storage,
        chatLogNode,
        getTree: () => tree,
        unmount: hooks.unmount,
    }
}

test("the first run waits for a linked bot when its source arrives after the sandbox", async () => {
    const source = Promise.withResolvers<void>()
    const harness = mountPlaygroundHarness(await bundlePlaygroundCjs(), {}, {
        hash: "#tickets-effect",
        beforeExampleLoad: source.promise,
    })
    try {
        await harness.settle()
        await harness.emitSandboxMessage({ type: "booted", bootMs: 1, sdkVersion: "1.0.0" })
        await harness.fireTimers(360)
        const runs = () => harness.postedToSandbox.filter((msg) => msg.type === "run")
        assert.equal(runs().length, 0)
        source.resolve()
        await harness.settle()
        await harness.fireTimers(360)
        assert.equal(runs().length, 1)
        assert.equal(runs()[0]?.mode, "effect")
        assert.equal(runs()[0]?.code, readFileSync(join(webRoot, "../sdk/examples/tickets/bot-effect.ts"), "utf8"))
    } finally {
        harness.unmount()
    }
})

test("Playground keeps links paused across SDK switches, even after enabling auto-run", async () => {
    const source = await bundlePlaygroundCjs()
    const step = { content: "!hello", persona: "member", replies: [] }
    for (const scenario of [undefined, [step], [{ ...step, persona: "unsupported" }]]) {
        const code = "export default { commands: {} }"
        const hash = `#s=r.${Buffer.from(JSON.stringify({ code, scenario })).toString("base64url")}`
        const harness = mountPlaygroundHarness(source, { nightlyVersion: "1.0.0-nightly.1" }, { hash })
        try {
            await harness.settle()
            const boot = { type: "booted", bootMs: 1, sdkVersion: "1.0.0" }
            await harness.emitSandboxMessage(boot)
            const auto = findElement(harness.getTree(), (el) => el.props?.className === "pg-autorun")
            const checkbox = findElement(auto, (el) => el.type === "input")!
            assert.equal(checkbox.props!.checked, false)
            ;(checkbox.props!.onChange as (event: unknown) => void)({ target: { checked: true } })
            await harness.settle()
            await harness.fireTimers(360)
            const nightly = findElement(harness.getTree(), (el) =>
                el.props?.className === "pg-channel-btn" && el.props["aria-disabled"] === false,
            )!
            ;(nightly.props!.onClick as () => void)()
            await harness.settle()
            await harness.emitSandboxMessage(boot)
            await harness.fireTimers(360)
            assert.deepEqual(harness.postedToSandbox, [])
        } finally {
            harness.unmount()
        }
    }
})

test("Playground shares the conversation only on request, pauses shared code, and replays one message at a time", async () => {
    const source = await bundlePlaygroundCjs()
    const telemetry = { logs: [], requests: [], gateway: [], counters: { rateLimitWaits: 0, resumes: 0 } }
    const boot = { type: "booted", bootMs: 1, sdkVersion: "1.2.3" }
    const started = { type: "runResult", ok: true, interactive: true, compileMs: 1, runMs: 1, telemetry }
    const sent = { type: "sayResult", ok: true, durationMs: 1, armedFault: null, telemetry }
    const reply = {
        id: "local", channelId: "1456074443980800002", author: "bot", content: "same",
        embeds: [{ title: "Expected", description: "One", fields: [] }],
    }
    const downloads: Blob[] = []
    let harness = mountPlaygroundHarness(source)
    const click = async (label: string) => {
        const button = findElement(harness.getTree(), (el) => {
            if (el.type !== "button") return false
            const text = el.props?.children
            return text === label || (Array.isArray(text) && text.includes(label)) || el.props?.["aria-label"] === label
        })
        assert.ok(button && !button.props?.disabled, label)
        ;(button.props!.onClick as () => void)()
        await harness.settle()
    }
    const last = () => harness.postedToSandbox.at(-1)!
    const start = async () => {
        await harness.emitSandboxMessage(boot)
        assert.equal(last().type, "run")
        await harness.emitSandboxMessage({ ...started, runId: last().runId })
    }
    const getLink = () => decodeShareState(harness.location.hash.slice(3))
    try {
        await harness.settle()
        await start()
        await harness.emitSandboxMessage({ type: "console", entry: { id: 1, level: "log", text: "private" } })
        for (const [persona, content] of [["member", "!ping"], ["moderator", "!help"]]) {
            const select = findElement(harness.getTree(), (el) => el.props?.className === "pg-persona-select")!
            ;(select.props!.onChange as (event: unknown) => void)({ target: { value: persona } })
            await harness.settle()
            const chip = findElement(harness.getTree(), (el) =>
                el.props?.className === "pg-quick-chip" && el.props.children === content,
            )!
            ;(chip.props!.onClick as (event: unknown) => void)({})
            await harness.settle()
            await harness.emitSandboxMessage({ ...sent, requestId: last().requestId, replies: [reply] })
        }
        assert.equal(harness.location.hash, "")
        await click("Share and Replay")
        const editor = findElement(harness.getTree(), (el) => typeof el.props?.onRunShortcut === "function")!
        const change = editor.props!.onChange as (code: string) => void
        const shareButton = () => findElement(harness.getTree(), (el) => el.props?.["aria-label"] === "Share Conversation")!
        change(playgroundPresets[0]!.code + "\n// new code")
        await harness.settle()
        assert.equal(shareButton().props?.disabled, true)
        change(playgroundPresets[0]!.code)
        await harness.settle()
        assert.equal(shareButton().props?.disabled, false)
        await click("Copy Code Link")
        const plain = await getLink()
        assert.ok(plain && !plain.scenario)
        await click("Share Conversation")
        const shared = await getLink()
        assert.deepEqual(shared?.scenario?.map(({ persona, content }) => [persona, content]), [
            ["member", "!ping"], ["moderator", "!help"],
        ])
        assert.ok(!JSON.stringify(shared).includes("private"))
        const hash = harness.location.hash
        harness.unmount()
        harness = mountPlaygroundHarness(source, {}, { hash, download: (blob) => downloads.push(blob) })
        await harness.settle()
        await harness.emitSandboxMessage(boot)
        await harness.fireTimers(360)
        await click("Download Tests")
        assert.equal(harness.postedToSandbox.length, 0)
        assert.equal(downloads.length, 1)
        const expectedZip = buildZipBytes(createStarterProjectFiles({
            code: plain.code, mode: "default", scenario: shared!.scenario, sdkVersion: boot.sdkVersion,
        }))
        assert.deepEqual(new Uint8Array(await downloads[0]!.arrayBuffer()), expectedZip)

        await click("Replay")
        assert.equal(last().type, "restart")
        await start()
        const first = last()
        assert.equal(first.type, "say")
        assert.equal(first.persona, "member")
        assert.equal(first.content, "!ping")
        await harness.emitSandboxMessage({ ...sent, requestId: 999, replies: [] })
        assert.equal(last(), first)
        await harness.emitSandboxMessage({ ...sent, requestId: first.requestId, replies: [reply] })
        assert.equal(last().persona, "moderator")
        assert.equal(last().content, "!help")
        await harness.emitSandboxMessage({ ...sent, requestId: last().requestId, replies: [reply] })
        const status = () => findElement(harness.getTree(), (el) => el.type === "div" && el.props?.role === "status")
        assert.ok(status() && !status()?.props?.["data-failed"])
        await click("Replay")
        await start()
        await harness.emitSandboxMessage({ ...sent, requestId: last().requestId, replies: [reply], handlerFailed: true })
        assert.ok(status()?.props?.["data-failed"])
        await click("Replay")
        await start()
        const changed = { ...reply, embeds: [{ ...reply.embeds[0], title: "Changed" }] }
        const beforeMismatch = harness.postedToSandbox.length
        await harness.emitSandboxMessage({ ...sent, requestId: last().requestId, replies: [changed] })
        assert.equal(harness.postedToSandbox.length, beforeMismatch)
        assert.ok(status()?.props?.["data-failed"])
        const diff = findElements(status(), (el) => Array.isArray(el.props?.replies))
        assert.deepEqual(diff.map((el) => (el.props!.replies as typeof reply[])[0]!.embeds[0]!.title), ["Expected", "Changed"])
        await click("Replay")
        await start()
        await harness.fireTimers(8000)
        assert.equal(last().type, "terminate")
        assert.ok(status()?.props?.["data-failed"])
    } finally {
        harness.unmount()
    }
})

test("Playground updates reactions on reaction-only, error and 403 turns, reconciles narrow tabs on resize, and clears armed fault on channel switch", async () => {
    const harness = mountPlaygroundHarness(await bundlePlaygroundCjs(), {
        stableVersion: "0.1.0",
        nightlyVersion: "0.1.0-nightly.1",
    })
    try {
        await harness.settle()

        // Editor header exposes the compact Download Starter (.zip) button alongside Copy and Download
        const starterZipBtn = findElement(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.["aria-label"] === "Download Starter (.zip)",
        )
        assert.ok(starterZipBtn, "Expected Download Starter (.zip) button in editor header")
        assert.equal(starterZipBtn.props?.className, "pg-head-btn")

        // Boot sandbox and complete initial run
        await harness.emitSandboxMessage({ type: "booted", bootMs: 12, sdkVersion: "0.1.0" })
        const initialRun = harness.postedToSandbox.find((msg) => msg.type === "run")
        assert.ok(initialRun && typeof initialRun.runId === "number")
        const emptyTel = { logs: [], requests: [], gateway: [], counters: { rateLimitWaits: 0, resumes: 0 } }
        await harness.emitSandboxMessage({
            type: "runResult",
            runId: initialRun.runId,
            ok: true,
            compileMs: 1,
            runMs: 2,
            interactive: true,
            botName: "fluxerly-bot",
            telemetry: emptyTel,
        })

        const getChat = () => {
            const chatList = findElement(
                harness.getTree(),
                (el) => typeof el.type === "function" && Array.isArray(el.props?.chat),
            )
            assert.ok(chatList, "Expected PlaygroundChatList element with chat prop")
            return {
                chat: chatList.props!.chat as {
                    kind: string
                    messageId?: string
                    text: string
                    reactions?: { emoji: string; count: number; byBot: boolean; byUser: boolean; actors?: string[] }[]
                }[],
                onToggleReaction: chatList.props!.onToggleReaction as (item: unknown, reaction: unknown) => void,
            }
        }

        const sendMessage = async (text: string) => {
            const input = findElement(
                harness.getTree(),
                (el) => el.type === "input" && el.props?.className === "pg-input",
            )
            assert.ok(input, "Expected .pg-input")
            ;(input.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value: text } })
            await harness.settle()
            const form = findElement(
                harness.getTree(),
                (el) => el.type === "form" && el.props?.className === "pg-composer",
            )
            assert.ok(form, "Expected .pg-composer form")
            ;(form.props!.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
            await harness.settle()
            const say = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "say")
            assert.ok(say && typeof say.requestId === "number")
            return say.requestId
        }

        // 1. Seed a bot message with a reaction, then clear it via a reaction-only say turn
        const seedReqId = await sendMessage("!seed")
        const seedRequests = [
            {
                index: 1,
                method: "POST",
                path: "/channels/c1/messages",
                matched: true,
                faultInjected: false,
                status: 200,
                requestId: 10,
            },
            {
                index: 2,
                method: "PUT",
                path: "/channels/c1/messages/m1/reactions/%F0%9F%91%8D/@me",
                matched: true,
                faultInjected: false,
                status: 204,
                requestId: 11,
            },
        ]
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: seedReqId,
            ok: true,
            durationMs: 4,
            replies: [
                {
                    id: "m1",
                    channelId: "c1",
                    author: "fluxerly-bot",
                    content: "React here",
                    embeds: [],
                    reactions: [{ emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] }],
                },
            ],
            edits: [],
            deletedIds: [],
            reactions: { m1: [{ emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] }] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: seedRequests },
        })
        assert.equal(getChat().chat.find((item) => item.messageId === "m1")?.reactions?.length, 1)
        const systemCountBeforeReactionOnly = getChat().chat.filter((item) => item.kind === "system").length

        const wipeReqId = await sendMessage("!wipe")
        const wipeRequests = [
            ...seedRequests,
            {
                index: 3,
                method: "DELETE",
                path: "/channels/c1/messages/m1/reactions",
                matched: true,
                faultInjected: false,
                status: 204,
                requestId: 12,
            },
        ]
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: wipeReqId,
            ok: true,
            durationMs: 3,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: { m1: [] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: wipeRequests },
        })
        assert.deepEqual(getChat().chat.find((item) => item.messageId === "m1")?.reactions, [])
        assert.equal(
            getChat().chat.filter((item) => item.kind === "system").length,
            systemCountBeforeReactionOnly,
            "Reaction-only say turn must not append a system message",
        )

        // Reaction-only addReaction turn updates existing message reactions without appending a system message
        const starReqId = await sendMessage("!star")
        const starRequests = [
            ...wipeRequests,
            {
                index: 4,
                method: "PUT",
                path: "/channels/c1/messages/m1/reactions/%E2%AD%90/@me",
                matched: true,
                faultInjected: false,
                status: 204,
                requestId: 13,
            },
        ]
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: starReqId,
            ok: true,
            durationMs: 3,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: { m1: [{ emoji: "⭐", count: 1, byBot: true, byUser: false, actors: [] }] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: starRequests },
        })
        assert.equal(getChat().chat.find((item) => item.messageId === "m1")?.reactions?.[0]?.emoji, "⭐")
        assert.equal(
            getChat().chat.filter((item) => item.kind === "system").length,
            systemCountBeforeReactionOnly,
            "Reaction-only addReaction turn must not append a system message",
        )

        // Armed 403 sayResult still applies reaction updates alongside the 403 error message
        const fault403Btn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-fault-btn",
        ).find((btn) => btn.props?.children === "403")
        assert.ok(fault403Btn, "Expected 403 fault button")
        ;(fault403Btn.props!.onClick as () => void)()
        await harness.settle()
        const fault403Msg = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "fault")
        assert.ok(fault403Msg && typeof fault403Msg.requestId === "number")
        await harness.emitSandboxMessage({
            type: "faultResult",
            requestId: fault403Msg.requestId,
            ok: true,
            fault: "403",
            note: "Armed HTTP 403",
            telemetry: { ...emptyTel, requests: starRequests },
        })
        assert.ok(findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"))

        const faultedSayId = await sendMessage("!reactAndFail")
        const faultedRequests = [
            ...starRequests,
            {
                index: 5,
                method: "PUT",
                path: "/channels/c1/messages/m1/reactions/%F0%9F%94%A5/@me",
                matched: true,
                faultInjected: false,
                status: 204,
                requestId: 14,
            },
            {
                index: 6,
                method: "POST",
                path: "/channels/c1/messages",
                matched: true,
                faultInjected: true,
                status: 403,
                requestId: 15,
            },
        ]
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: faultedSayId,
            ok: true,
            durationMs: 5,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: { m1: [{ emoji: "🔥", count: 1, byBot: true, byUser: false, actors: [] }] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: faultedRequests },
        })
        assert.equal(getChat().chat.find((item) => item.messageId === "m1")?.reactions?.[0]?.emoji, "🔥")
        assert.ok(getChat().chat.some((item) => item.kind === "error" && item.text.includes("HTTP 403")))

        // Failed sayResult (!data.ok) and failed reactResult (!data.ok) both apply data.reactions
        const errSayId = await sendMessage("!boom")
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: errSayId,
            ok: false,
            durationMs: 2,
            replies: [],
            reactions: { m1: [] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: faultedRequests },
            error: { name: "Error", message: "Handler crashed" },
        })
        assert.deepEqual(getChat().chat.find((item) => item.messageId === "m1")?.reactions, [])
        assert.ok(getChat().chat.some((item) => item.kind === "error" && item.text === "Handler crashed"))

        const currentM1 = getChat().chat.find((item) => item.messageId === "m1")!
        getChat().onToggleReaction(currentM1, { emoji: "🎉", count: 1, byBot: false, byUser: false, actors: [] })
        await harness.settle()
        const reactMsg = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "react")
        assert.ok(reactMsg && typeof reactMsg.requestId === "number")
        await harness.emitSandboxMessage({
            type: "reactResult",
            requestId: reactMsg.requestId,
            ok: false,
            durationMs: 2,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: { m1: [{ emoji: "🎉", count: 1, byBot: false, byUser: true, actors: ["owner"] }] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: faultedRequests },
            error: { name: "Error", message: "Reaction handler failed" },
        })
        assert.equal(getChat().chat.find((item) => item.messageId === "m1")?.reactions?.[0]?.emoji, "🎉")
        assert.ok(getChat().chat.some((item) => item.kind === "error" && item.text === "Reaction handler failed"))

        // 2. Resizing across 1080px reconciles mobilePane and rightTab so active tab stays visible and focusable
        const getMobileButtons = () =>
            findElements(harness.getTree(), (el) => el.type === "button" && el.props?.className === "pg-mobile-seg")
        const getTab = (suffix: string) =>
            findElement(
                harness.getTree(),
                (el) => el.type === "button" && el.props?.role === "tab" && el.props?.id === `pg-test-tab-${suffix}`,
            )!
        const getMobilePane = () =>
            findElement(harness.getTree(), (el) => el.props?.className === "pg-split")?.props?.["data-mobile-pane"]

        // Narrow -> select Channel -> resize wide -> select Logs -> resize narrow: must reconcile to inspector
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(getMobilePane(), "channel")
        await harness.setNarrow(false)
        ;(getTab("logs").props!.onClick as () => void)()
        await harness.settle()
        await harness.setNarrow(true)
        assert.equal(getMobilePane(), "inspector")
        assert.equal(getTab("logs").props?.["aria-selected"], true)
        assert.equal(getTab("logs").props?.tabIndex, 0)

        // Reverse: narrow Inspector -> resize wide -> select Channel -> resize narrow: must reconcile to channel
        await harness.setNarrow(false)
        ;(getTab("channel").props!.onClick as () => void)()
        await harness.settle()
        await harness.setNarrow(true)
        assert.equal(getMobilePane(), "channel")
        assert.equal(getTab("channel"), undefined)
        assert.ok(findElement(harness.getTree(), (el) => el.props?.className === "pg-channel-heading"))
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-channel-view")?.props?.hidden,
            false,
        )

        // Code pane remains selected across resize even if desktop tab changes
        ;(getMobileButtons()[0]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(getMobilePane(), "code")
        await harness.setNarrow(false)
        ;(getTab("rest").props!.onClick as () => void)()
        await harness.settle()
        await harness.setNarrow(true)
        assert.equal(getMobilePane(), "code")

        // 3. Switching SDK release channel clears any stale armedFault banner immediately
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        const fault429Btn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-fault-btn",
        ).find((btn) => Array.isArray(btn.props?.children) && (btn.props!.children as unknown[]).includes("429"))
        assert.ok(fault429Btn, "Expected 429 fault button")
        ;(fault429Btn.props!.onClick as () => void)()
        await harness.settle()
        const fault429Msg = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "fault")
        assert.ok(fault429Msg && typeof fault429Msg.requestId === "number")
        await harness.emitSandboxMessage({
            type: "faultResult",
            requestId: fault429Msg.requestId,
            ok: true,
            fault: "429",
            note: "Armed HTTP 429",
            telemetry: { ...emptyTel, requests: faultedRequests },
        })
        assert.ok(findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"))

        const nightlyBtn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
        )[1]
        assert.ok(nightlyBtn, "Expected Nightly channel button")
        ;(nightlyBtn.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"),
            undefined,
            "Switching SDK release channel must clear the armedFault banner",
        )
    } finally {
        harness.unmount()
    }
})

test("Playground Reset after a failed Nightly runtime load retries Nightly instead of remounting Stable", async () => {
    let nightlyAttempts = 0
    const harness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        { stableVersion: "0.1.0", nightlyVersion: "0.1.0-nightly.1" },
        {
            fetch: (url) => {
                if (url === "/playground/runtime.js") {
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        text: () => Promise.resolve("// stable-runtime-marker"),
                    })
                }
                if (url === "/playground/runtime-nightly.js") {
                    nightlyAttempts += 1
                    if (nightlyAttempts === 1) {
                        return Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve("") })
                    }
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        text: () => Promise.resolve("// nightly-runtime-marker"),
                    })
                }
                return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve("") })
            },
        },
    )
    try {
        await harness.settle()
        const stableFrame = findElement(
            harness.getTree(),
            (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame",
        )
        assert.ok(stableFrame, "Expected initial Stable sandbox iframe")
        assert.ok(String(stableFrame.props?.srcDoc).includes("// stable-runtime-marker"))
        assert.deepEqual(harness.fetchedUrls, ["/playground/runtime.js"])

        // Switch to Nightly while its first runtime fetch fails: previous Stable iframe must unmount
        const nightlyBtn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
        )[1]
        assert.ok(nightlyBtn, "Expected Nightly channel button")
        ;(nightlyBtn.props!.onClick as () => void)()
        await harness.settle()

        assert.deepEqual(harness.fetchedUrls, ["/playground/runtime.js", "/playground/runtime-nightly.js"])
        const statusPill = findElement(harness.getTree(), (el) => el.props?.className === "pg-status-pill")
        assert.equal(statusPill?.props?.["data-tone"], "error")
        assert.equal(
            findElement(harness.getTree(), (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame"),
            undefined,
            "Failed Nightly load must clear the prior Stable iframeSrcDoc",
        )

        // Clicking Reset must retry fetching Nightly rather than remounting Stable
        const resetBtn = findElement(
            harness.getTree(),
            (el) =>
                el.type === "button" &&
                typeof el.props?.className === "string" &&
                el.props.className.includes("pg-btn-reset"),
        )
        assert.ok(resetBtn, "Expected Reset button")
        ;(resetBtn.props!.onClick as () => void)()
        await harness.settle()

        assert.deepEqual(harness.fetchedUrls, [
            "/playground/runtime.js",
            "/playground/runtime-nightly.js",
            "/playground/runtime-nightly.js",
        ])
        const nightlyFrame = findElement(
            harness.getTree(),
            (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame",
        )
        assert.ok(nightlyFrame, "Expected Nightly sandbox iframe after Reset retry succeeds")
        assert.ok(
            String(nightlyFrame.props?.srcDoc).includes("// nightly-runtime-marker"),
            "Reset after failed Nightly load must mount the retried Nightly runtime",
        )
        assert.equal(
            String(nightlyFrame.props?.srcDoc).includes("// stable-runtime-marker"),
            false,
            "Reset after failed Nightly load must not remount the prior Stable runtime",
        )
    } finally {
        harness.unmount()
    }
})

test("Playground ignores stale sayResult and reactResult from a previous channel without mutating chat or re-arming faults", async () => {
    const harness = mountPlaygroundHarness(await bundlePlaygroundCjs(), {
        stableVersion: "0.1.0",
        nightlyVersion: "0.1.0-nightly.1",
    })
    const emptyTel = { logs: [], requests: [], gateway: [], counters: { rateLimitWaits: 0, resumes: 0 } }
    try {
        await harness.settle()

        const bootAndConnect = async (sdkVersion: string) => {
            await harness.emitSandboxMessage({ type: "booted", bootMs: 10, sdkVersion })
            const latestRun = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "run")
            assert.ok(latestRun && typeof latestRun.runId === "number")
            await harness.emitSandboxMessage({
                type: "runResult",
                runId: latestRun.runId,
                ok: true,
                compileMs: 1,
                runMs: 2,
                interactive: true,
                botName: "fluxerly-bot",
                telemetry: emptyTel,
            })
        }

        const getChatState = () => {
            const chatList = findElement(
                harness.getTree(),
                (el) => typeof el.type === "function" && Array.isArray(el.props?.chat),
            )
            assert.ok(chatList, "Expected PlaygroundChatList element")
            return {
                chat: chatList.props!.chat as {
                    kind: string
                    messageId?: string
                    text: string
                    reactions?: { emoji: string; count: number; byBot: boolean; byUser: boolean; actors?: string[] }[]
                }[],
                sending: chatList.props!.sending as boolean,
                onToggleReaction: chatList.props!.onToggleReaction as (item: unknown, reaction: unknown) => void,
            }
        }

        const sendMessage = async (text: string) => {
            const input = findElement(
                harness.getTree(),
                (el) => el.type === "input" && el.props?.className === "pg-input",
            )
            assert.ok(input, "Expected .pg-input")
            ;(input.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value: text } })
            await harness.settle()
            const form = findElement(
                harness.getTree(),
                (el) => el.type === "form" && el.props?.className === "pg-composer",
            )
            assert.ok(form, "Expected .pg-composer form")
            ;(form.props!.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
            await harness.settle()
            const say = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "say")
            assert.ok(say && typeof say.requestId === "number")
            return say.requestId
        }

        const clickChannel = async (index: 0 | 1) => {
            const button = findElements(
                harness.getTree(),
                (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
            )[index]
            assert.ok(button, `Expected channel button ${index}`)
            ;(button.props!.onClick as () => void)()
            await harness.settle()
        }

        // 1. Start an in-flight say on Stable, switch to Nightly before sayResult arrives, then emit the stale sayResult
        await bootAndConnect("0.1.0")
        const staleSayId = await sendMessage("!slow")
        assert.equal(getChatState().sending, true)

        await clickChannel(1)
        assert.equal(getChatState().sending, false, "Channel switch must reset sending state immediately")
        const chatAfterSaySwitch = structuredClone(getChatState().chat)

        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: staleSayId,
            ok: true,
            durationMs: 15,
            replies: [
                {
                    id: "stale-say-msg",
                    channelId: "c1",
                    author: "fluxerly-bot",
                    content: "Stale Stable reply",
                    embeds: [],
                },
            ],
            edits: [],
            deletedIds: [],
            reactions: {},
            armedFault: "403",
            telemetry: emptyTel,
        })
        assert.deepEqual(
            structuredClone(getChatState().chat),
            chatAfterSaySwitch,
            "Stale sayResult from prior channel must not mutate chat",
        )
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"),
            undefined,
            "Stale sayResult from prior channel must not re-arm armedFault",
        )

        // 2. Boot Nightly, verify multi-reply turns keep each reply's own REST requestId, then test stale reactResult
        await bootAndConnect("0.1.0-nightly.1")
        const seedId = await sendMessage("!seed")
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: seedId,
            ok: true,
            durationMs: 4,
            replies: [
                {
                    id: "m-nightly",
                    channelId: "c1",
                    requestId: 11,
                    author: "fluxerly-bot",
                    content: "Nightly message",
                    embeds: [],
                    reactions: [{ emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] }],
                },
                {
                    id: "m-nightly-2",
                    channelId: "c1",
                    requestId: 12,
                    author: "fluxerly-bot",
                    content: "Second Nightly message",
                    embeds: [],
                },
            ],
            edits: [],
            deletedIds: [],
            reactions: { "m-nightly": [{ emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] }] },
            armedFault: null,
            telemetry: {
                ...emptyTel,
                requests: [
                    {
                        index: 1,
                        method: "POST",
                        path: "/channels/c1/messages",
                        matched: true,
                        faultInjected: false,
                        status: 200,
                        requestId: 11,
                    },
                    {
                        index: 2,
                        method: "POST",
                        path: "/channels/c1/messages",
                        matched: true,
                        faultInjected: false,
                        status: 200,
                        requestId: 12,
                    },
                ],
            },
        })
        const seededMsg = getChatState().chat.find((item) => item.messageId === "m-nightly")
        const secondSeededMsg = getChatState().chat.find((item) => item.messageId === "m-nightly-2")
        assert.ok(seededMsg, "Expected seeded Nightly bot message")
        assert.equal((seededMsg as { requestId?: number }).requestId, 11, "First reply must link to REST request #11")
        assert.equal(
            (secondSeededMsg as { requestId?: number } | undefined)?.requestId,
            12,
            "Second reply must link to REST request #12",
        )

        getChatState().onToggleReaction(seededMsg, { emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] })
        await harness.settle()
        const staleReact = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "react")
        assert.ok(staleReact && typeof staleReact.requestId === "number")
        assert.equal(getChatState().sending, true)

        await clickChannel(0)
        assert.equal(
            getChatState().sending,
            false,
            "Channel switch must reset sending state after an in-flight reaction",
        )
        const chatAfterReactSwitch = structuredClone(getChatState().chat)

        await harness.emitSandboxMessage({
            type: "reactResult",
            requestId: staleReact.requestId,
            ok: true,
            durationMs: 9,
            replies: [
                {
                    id: "stale-react-msg",
                    channelId: "c1",
                    author: "fluxerly-bot",
                    content: "Stale Nightly react reply",
                    embeds: [],
                },
            ],
            edits: [{ id: "m-nightly", content: "Mutated by stale react" }],
            deletedIds: [],
            reactions: { "m-nightly": [{ emoji: "🔥", count: 2, byBot: true, byUser: true, actors: ["owner"] }] },
            armedFault: "429",
            telemetry: emptyTel,
        })
        assert.deepEqual(
            structuredClone(getChatState().chat),
            chatAfterReactSwitch,
            "Stale reactResult from prior channel must not mutate chat",
        )
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"),
            undefined,
            "Stale reactResult from prior channel must not re-arm armedFault",
        )
    } finally {
        harness.unmount()
    }
})

test("Playground clears sandboxTimedOut and runError on channel switch so Run stays disabled while iframeSrcDoc is null", async () => {
    let resolveNightly: ((value: { ok: boolean; status?: number; text: () => Promise<string> }) => void) | undefined
    const harness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        { stableVersion: "0.1.0", nightlyVersion: "0.1.0-nightly.1" },
        {
            fetch: (url) => {
                if (url === "/playground/runtime.js") {
                    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("// stable-runtime") })
                }
                if (url === "/playground/runtime-nightly.js") {
                    return new Promise((resolve) => {
                        resolveNightly = resolve
                    })
                }
                return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve("") })
            },
        },
    )
    try {
        await harness.settle()
        await harness.emitSandboxMessage({ type: "booted", bootMs: 10, sdkVersion: "0.1.0" })

        // Trigger the 8 s run watchdog timeout on Stable
        await harness.fireTimers(8_000)

        const runBtnAfterTimeout = findElement(
            harness.getTree(),
            (el) =>
                el.type === "button" &&
                typeof el.props?.className === "string" &&
                el.props.className.includes("pg-btn-primary"),
        )
        assert.ok(runBtnAfterTimeout, "Expected Run button")
        assert.equal(
            runBtnAfterTimeout.props?.disabled,
            false,
            "Run button should allow restarting a timed-out sandbox",
        )
        assert.ok(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-error-drawer"),
            "Expected TimeoutError drawer after run timeout",
        )

        // Switch to Nightly while its runtime fetch is still pending (iframeSrcDoc === null)
        const nightlyBtn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
        )[1]
        assert.ok(nightlyBtn, "Expected Nightly channel button")
        ;(nightlyBtn.props!.onClick as () => void)()
        await harness.settle()

        assert.equal(
            findElement(harness.getTree(), (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame"),
            undefined,
            "Iframe must unmount while loading Nightly runtime",
        )
        const runBtnWhileLoading = findElement(
            harness.getTree(),
            (el) =>
                el.type === "button" &&
                typeof el.props?.className === "string" &&
                el.props.className.includes("pg-btn-primary"),
        )
        assert.equal(
            runBtnWhileLoading?.props?.disabled,
            true,
            "Run button must be disabled while Nightly runtime is loading and iframeSrcDoc is null",
        )
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-error-drawer"),
            undefined,
            "Stale TimeoutError drawer must clear when switching channels",
        )
        const loadingPill = findElement(harness.getTree(), (el) => el.props?.className === "pg-status-pill")
        assert.equal(loadingPill?.props?.["data-tone"], "busy")
        const versionBadgeWhileLoading = findElement(harness.getTree(), (el) => el.props?.className === "pg-sdk-tag")
        assert.equal(
            [versionBadgeWhileLoading?.props?.children].flat().join(""),
            "v0.1.0-nightly.1",
            "Version badge must reflect the target Nightly channel immediately while loading",
        )

        // Even if Nightly runtime load fails, Run must remain disabled while iframeSrcDoc is null
        assert.ok(resolveNightly, "Expected pending Nightly runtime fetch")
        resolveNightly({ ok: false, status: 503, text: () => Promise.resolve("") })
        await harness.settle()

        const runBtnOnBootError = findElement(
            harness.getTree(),
            (el) =>
                el.type === "button" &&
                typeof el.props?.className === "string" &&
                el.props.className.includes("pg-btn-primary"),
        )
        assert.equal(
            runBtnOnBootError?.props?.disabled,
            true,
            "Run button must stay disabled when channel runtime load fails and iframeSrcDoc is null",
        )
    } finally {
        harness.unmount()
    }
})

test("Playground exposes dual 3-pane resizers with clamped bounds, persistence and preserved Inspector state", async () => {
    const storage = new Map<string, string>()
    const harness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        { stableVersion: "0.1.0" },
        { narrowMatches: false, wideMatches: true, storage },
    )
    const emptyTel = { logs: [], requests: [], gateway: [], counters: { rateLimitWaits: 0, resumes: 0 } }
    try {
        await harness.settle()

        // Normal interactive boot keeps chat empty and surfaces the active preset guide in the empty stage
        await harness.emitSandboxMessage({ type: "booted", bootMs: 12, sdkVersion: "0.1.0" })
        const initialRun = harness.postedToSandbox.find((msg) => msg.type === "run")
        assert.ok(initialRun && typeof initialRun.runId === "number")
        await harness.emitSandboxMessage({
            type: "runResult",
            runId: initialRun.runId,
            ok: true,
            compileMs: 5,
            runMs: 12,
            interactive: true,
            botName: "fluxerly-bot",
            telemetry: {
                ...emptyTel,
                logs: [
                    { level: "info", category: "gateway", code: "ready", message: "Connected", time: 1 },
                    { level: "warn", category: "rest", code: "rate_limit", message: "Waiting", time: 2 },
                ],
                requests: [
                    {
                        index: 1,
                        method: "POST",
                        path: "/channels/c1/messages",
                        matched: true,
                        faultInjected: false,
                        status: 200,
                        requestId: 7,
                        body: '{"content":"Pong!"}',
                    },
                ],
                gateway: [{ index: 1, op: 0, opName: "DISPATCH", shardId: 0, summary: "READY", payload: '{"op":0}' }],
            },
        })
        const chatList = findElement(
            harness.getTree(),
            (el) => typeof el.type === "function" && Array.isArray(el.props?.chat),
        )
        assert.ok(chatList, "Expected PlaygroundChatList element")
        assert.equal((chatList.props!.chat as unknown[]).length, 0, "Normal interactive boot must keep chat empty")
        assert.equal(
            chatList.props!.presetGuide,
            playgroundPresets[0]!.guide,
            "Empty channel stage must receive the active preset guide",
        )

        // 3-pane mode exposes both vertical separators with keyboard resizing, clamping, End bound and aria-controls
        const getSeparators = () =>
            findElements(harness.getTree(), (el) => el.props?.role === "separator")
        const [editorSep, inspectorSep] = getSeparators()
        assert.ok(editorSep && inspectorSep, "Expected two separators in 3-pane wide mode")
        assert.equal(inspectorSep.props?.["aria-orientation"], "vertical")
        assert.equal(inspectorSep.props?.tabIndex, 0)
        assert.ok(
            typeof editorSep.props?.["aria-controls"] === "string" &&
                String(editorSep.props["aria-controls"]).split(" ").length === 2,
            "Editor separator must declare aria-controls for both adjacent panes",
        )
        assert.ok(
            typeof inspectorSep.props?.["aria-controls"] === "string" &&
                String(inspectorSep.props["aria-controls"]).split(" ").length === 2,
            "Inspector separator must declare aria-controls for both adjacent panes",
        )
        assert.equal(editorSep.props?.["aria-valuenow"], 40)
        assert.equal(inspectorSep.props?.["aria-valuenow"], 32)

        const key = (k: string) => ({ key: k, preventDefault() {} })
        ;(inspectorSep.props!.onKeyDown as (event: { key: string; preventDefault(): void }) => void)(key("ArrowLeft"))
        await harness.settle()
        assert.equal(getSeparators()[1]!.props?.["aria-valuenow"], 28)
        assert.equal(storage.get("fluxerly.playground.split-wide-ins.v1"), "28")

        // Clamp Channel pane at >= 22% when pressing ArrowLeft repeatedly
        for (let step = 0; step < 5; step += 1) {
            ;(getSeparators()[1]!.props!.onKeyDown as (event: { key: string; preventDefault(): void }) => void)(
                key("ArrowLeft"),
            )
            await harness.settle()
        }
        assert.equal(getSeparators()[1]!.props?.["aria-valuenow"], 22)

        // End jumps to the upper clamped bound (76 - 40 = 36%)
        ;(getSeparators()[1]!.props!.onKeyDown as (event: { key: string; preventDefault(): void }) => void)(key("End"))
        await harness.settle()
        assert.equal(getSeparators()[1]!.props?.["aria-valuenow"], 36)

        // Home resets Channel/Inspector handle cleanly to 32%
        ;(getSeparators()[1]!.props!.onKeyDown as (event: { key: string; preventDefault(): void }) => void)(key("Home"))
        await harness.settle()
        assert.equal(getSeparators()[1]!.props?.["aria-valuenow"], 32)
        assert.equal(storage.get("fluxerly.playground.split-wide-ins.v1"), "32")

        // Switching 3 Panes -> 2 Panes -> 1 Pane -> 2 Panes -> 3 Panes preserves Inspector log filter and expanded wire rows
        const getInspector = () =>
            findElement(harness.getTree(), (el) => typeof el.props?.onSelectLogFilter === "function")
        const getWorkbench = () => findElement(harness.getTree(), (el) => el.props?.className === "pg-workbench")
        const getSplit = () => findElement(harness.getTree(), (el) => el.props?.className === "pg-split")
        const getMobileButtons = () =>
            findElements(harness.getTree(), (el) => el.type === "button" && el.props?.className === "pg-mobile-seg")
        assert.ok(getInspector(), "Expected PlaygroundInspector element")
        ;(getInspector()!.props!.onSelectLogFilter as (next: string) => void)("warn")
        ;(getInspector()!.props!.onToggleRestRow as (index: number) => void)(1)
        ;(getInspector()!.props!.onToggleGatewayRow as (index: number) => void)(1)
        await harness.settle()
        assert.equal(getInspector()!.props!.logFilter, "warn")
        assert.equal((getInspector()!.props!.expandedRest as Record<number, boolean>)[1], true)
        assert.equal((getInspector()!.props!.expandedGateway as Record<number, boolean>)[1], true)

        // Wide-screen users can switch 3 -> 2 -> 1 -> 2 -> 3, persist choices, and keep Inspector state intact
        const findLayoutButtons = () => {
            const group = findElement(harness.getTree(), (el) => el.props?.["aria-label"] === "Workspace Layout")
            return group ? findElements(group, (el) => el.type === "button") : []
        }
        const [oneBtn, twoBtn, threeBtn] = findLayoutButtons()
        assert.ok(oneBtn && twoBtn && threeBtn, "Wide viewports must expose 1 Pane / 2 Panes / 3 Panes layout switcher")
        assert.equal(oneBtn.props?.["aria-pressed"], false)
        assert.equal(twoBtn.props?.["aria-pressed"], false)
        assert.equal(threeBtn.props?.["aria-pressed"], true)
        assert.equal(getWorkbench()?.props?.["data-layout"], "tri")
        assert.equal(getSplit()?.props?.["data-layout"], "tri")

        // 3 -> 2
        ;(twoBtn.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(storage.get("fluxerly.playground.layout.v1"), "2")
        assert.equal(getSeparators().length, 1, "Choosing 2 Panes on wide screen must collapse to one separator")
        assert.equal(getWorkbench()?.props?.["data-layout"], undefined)
        assert.equal(getSplit()?.props?.["data-layout"], undefined)
        assert.equal(getInspector()!.props!.logFilter, "warn", "Switching to 2 Panes must keep log filter")
        assert.deepEqual(
            structuredClone(getInspector()!.props!.minAnimate),
            { sdkLogs: 2, consoleId: 1, restIndex: 2, gwIndex: 2 },
            "Switching to 2 Panes must snap Inspector animation floors past existing entries",
        )
        assert.equal(
            (getInspector()!.props!.expandedRest as Record<number, boolean>)[1],
            true,
            "Switching to 2 Panes must keep expanded REST rows",
        )
        assert.equal(
            (getInspector()!.props!.expandedGateway as Record<number, boolean>)[1],
            true,
            "Switching to 2 Panes must keep expanded Gateway rows",
        )
        const [oneBtnAfterTwo, twoBtnAfterTwo, threeBtnAfterTwo] = findLayoutButtons()
        assert.equal(oneBtnAfterTwo!.props?.["aria-pressed"], false)
        assert.equal(twoBtnAfterTwo!.props?.["aria-pressed"], true)
        assert.equal(threeBtnAfterTwo!.props?.["aria-pressed"], false)

        // 2 -> 1
        ;(oneBtnAfterTwo!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(storage.get("fluxerly.playground.layout.v1"), "1")
        assert.equal(getSeparators().length, 0, "Choosing 1 Pane must remove all split separators")
        assert.equal(getWorkbench()?.props?.["data-layout"], "single")
        assert.equal(getSplit()?.props?.["data-layout"], "single")
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-mobile-switcher")?.props?.["aria-label"],
            "Workspace Panes",
        )
        const [oneBtnAfterOne, twoBtnAfterOne, threeBtnAfterOne] = findLayoutButtons()
        assert.equal(oneBtnAfterOne!.props?.["aria-pressed"], true)
        assert.equal(twoBtnAfterOne!.props?.["aria-pressed"], false)
        assert.equal(threeBtnAfterOne!.props?.["aria-pressed"], false)
        assert.equal(getInspector()!.props!.logFilter, "warn", "Switching to 1 Pane must keep log filter")
        assert.equal((getInspector()!.props!.expandedRest as Record<number, boolean>)[1], true)
        assert.equal((getInspector()!.props!.expandedGateway as Record<number, boolean>)[1], true)

        // Desktop 1-pane supports Code / Channel / Inspector switching and jumpToRequest targeting Inspector
        assert.equal(getSplit()?.props?.["data-mobile-pane"], "code")
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(getSplit()?.props?.["data-mobile-pane"], "channel")
        ;(getMobileButtons()[2]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(getSplit()?.props?.["data-mobile-pane"], "inspector")
        assert.equal(getInspector()!.props!.logFilter, "warn")
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(getSplit()?.props?.["data-mobile-pane"], "channel")
        const chatInSingle = findElement(
            harness.getTree(),
            (el) => typeof el.type === "function" && Array.isArray(el.props?.chat),
        )
        assert.ok(chatInSingle, "Expected PlaygroundChatList in desktop 1-pane mode")
        ;(chatInSingle.props!.onJumpToRequest as (requestId: number, destination: "rest" | "logs") => void)(7, "rest")
        await harness.settle()
        assert.equal(
            getSplit()?.props?.["data-mobile-pane"],
            "inspector",
            "jumpToRequest in desktop 1-pane must switch to the Inspector pane",
        )
        assert.equal(getInspector()!.props!.rightTab, "rest")
        ;(getMobileButtons()[0]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(getSplit()?.props?.["data-mobile-pane"], "code")

        // 1 -> 2
        ;(twoBtnAfterOne!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(storage.get("fluxerly.playground.layout.v1"), "2")
        assert.equal(getSeparators().length, 1, "Returning from 1 Pane to 2 Panes must restore one separator")
        assert.equal(getWorkbench()?.props?.["data-layout"], undefined)
        assert.equal(getSplit()?.props?.["data-layout"], undefined)
        assert.equal(getInspector()!.props!.logFilter, "warn")
        assert.equal((getInspector()!.props!.expandedRest as Record<number, boolean>)[1], true)
        assert.equal((getInspector()!.props!.expandedGateway as Record<number, boolean>)[1], true)

        // 2 -> 3
        const [, , threeBtnBack] = findLayoutButtons()
        ;(threeBtnBack!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(storage.get("fluxerly.playground.layout.v1"), "3")
        assert.equal(getSeparators().length, 2, "Choosing 3 Panes must restore both separators")
        assert.equal(getWorkbench()?.props?.["data-layout"], "tri")
        assert.equal(getSplit()?.props?.["data-layout"], "tri")
        assert.equal(getInspector()!.props!.logFilter, "warn", "Switching back to 3 Panes must keep log filter")
        assert.equal((getInspector()!.props!.expandedRest as Record<number, boolean>)[1], true)
        assert.equal((getInspector()!.props!.expandedGateway as Record<number, boolean>)[1], true)

        // Medium desktop viewport (!narrow && !wide) shows 1 Pane / 2 Panes, defaults 3 -> 2, and keeps 54% Home reset
        await harness.setWide(false)
        const mediumButtons = findLayoutButtons()
        assert.equal(mediumButtons.length, 2, "Medium desktop viewports must expose 1 Pane and 2 Panes")
        assert.equal(mediumButtons[0]!.props?.["aria-pressed"], false)
        assert.equal(mediumButtons[1]!.props?.["aria-pressed"], true)
        assert.equal(getSeparators().length, 1, "2-pane mode must render exactly one separator")
        // Explicitly clicking 2 Panes on medium desktop persists "2" cleanly without disturbing the 2-pane split
        ;(mediumButtons[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(storage.get("fluxerly.playground.layout.v1"), "2")
        assert.equal(getSeparators().length, 1)
        // Medium desktop can also switch to 1 Pane and back to 2 Panes
        ;(findLayoutButtons()[0]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(storage.get("fluxerly.playground.layout.v1"), "1")
        assert.equal(getSeparators().length, 0)
        ;(findLayoutButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(storage.get("fluxerly.playground.layout.v1"), "2")
        const twoPaneSeps = getSeparators()
        assert.equal(twoPaneSeps.length, 1, "2-pane mode must render exactly one separator")
        ;(twoPaneSeps[0]!.props!.onKeyDown as (event: { key: string; preventDefault(): void }) => void)(
            key("ArrowRight"),
        )
        await harness.settle()
        assert.equal(getSeparators()[0]!.props?.["aria-valuenow"], 58)
        ;(getSeparators()[0]!.props!.onKeyDown as (event: { key: string; preventDefault(): void }) => void)(key("Home"))
        await harness.settle()
        assert.equal(getSeparators()[0]!.props?.["aria-valuenow"], 54)

        // Narrow mobile viewport hides the layout toggle and collapses to single-pane without separators
        await harness.setNarrow(true)
        assert.equal(findLayoutButtons().length, 0, "Narrow viewports must hide the layout switcher")
        assert.equal(getSeparators().length, 0, "Narrow viewports must not mount split separators")
        assert.equal(getSplit()?.props?.["data-layout"], "single")
    } finally {
        harness.unmount()
    }
})

test("Playground restores saved 1-pane and 2-pane preferences and ignores invalid stored layout/split values", async () => {
    const savedOne = new Map<string, string>([["fluxerly.playground.layout.v1", "1"]])
    const oneHarness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        { stableVersion: "0.1.0" },
        { narrowMatches: false, wideMatches: false, storage: savedOne },
    )
    try {
        await oneHarness.settle()
        const separators = findElements(oneHarness.getTree(), (el) => el.props?.role === "separator")
        assert.equal(separators.length, 0, "Saved 1-pane preference must mount with zero separators")
        assert.equal(
            findElement(oneHarness.getTree(), (el) => el.props?.className === "pg-workbench")?.props?.["data-layout"],
            "single",
        )
        assert.equal(
            findElement(oneHarness.getTree(), (el) => el.props?.className === "pg-split")?.props?.["data-layout"],
            "single",
        )
        const group = findElement(oneHarness.getTree(), (el) => el.props?.["aria-label"] === "Workspace Layout")
        const [oneBtn, twoBtn] = group ? findElements(group, (el) => el.type === "button") : []
        assert.equal(oneBtn?.props?.["aria-pressed"], true)
        assert.equal(twoBtn?.props?.["aria-pressed"], false)
    } finally {
        oneHarness.unmount()
    }

    const savedTwo = new Map<string, string>([["fluxerly.playground.layout.v1", "2"]])
    const harness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        { stableVersion: "0.1.0" },
        { narrowMatches: false, wideMatches: true, storage: savedTwo },
    )
    try {
        await harness.settle()
        const separators = findElements(harness.getTree(), (el) => el.props?.role === "separator")
        assert.equal(separators.length, 1, "Saved 2-pane preference must mount with one separator")
        const group = findElement(harness.getTree(), (el) => el.props?.["aria-label"] === "Workspace Layout")
        const [oneBtn, twoBtn, threeBtn] = group ? findElements(group, (el) => el.type === "button") : []
        assert.equal(oneBtn?.props?.["aria-pressed"], false)
        assert.equal(twoBtn?.props?.["aria-pressed"], true)
        assert.equal(threeBtn?.props?.["aria-pressed"], false)
    } finally {
        harness.unmount()
    }

    const corruptStorage = new Map<string, string>([
        ["fluxerly.playground.layout.v1", "4"],
        ["fluxerly.playground.split-wide.v1", "abc"],
        ["fluxerly.playground.split-wide-ins.v1", "99"],
    ])
    const corruptHarness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        { stableVersion: "0.1.0" },
        { narrowMatches: false, wideMatches: true, storage: corruptStorage },
    )
    try {
        await corruptHarness.settle()
        const separators = findElements(corruptHarness.getTree(), (el) => el.props?.role === "separator")
        assert.equal(separators.length, 2, "Invalid stored layout value must fall back to 3-pane default")
        assert.equal(separators[0]!.props?.["aria-valuenow"], 40, "Invalid wide split must fall back to 40%")
        assert.equal(separators[1]!.props?.["aria-valuenow"], 32, "Out-of-range mid split must fall back to 32%")
    } finally {
        corruptHarness.unmount()
    }
})

test("Playground uses non-interactive 1-pane Channel heading, accurate directional copy, and restores chat scrollTop across pane and tab switches", async () => {
    const storage = new Map<string, string>([["fluxerly.playground.layout.v1", "1"]])
    const [playgroundCjs, renderersCjs] = await Promise.all([
        bundlePlaygroundCjs(),
        bundleIslandCjs(join(webRoot, "src/islands/PlaygroundRenderers.tsx")),
    ])
    const harness = mountPlaygroundHarness(
        playgroundCjs,
        { stableVersion: "0.1.0" },
        { narrowMatches: false, wideMatches: false, storage },
    )
    const emptyTel = { logs: [], requests: [], gateway: [], counters: { rateLimitWaits: 0, resumes: 0 } }

    const extractText = (node: unknown): string => {
        if (typeof node === "string" || typeof node === "number") return String(node)
        if (Array.isArray(node)) return node.map(extractText).join("")
        if (node && typeof node === "object" && "props" in node) {
            return extractText((node as { props?: { children?: unknown } }).props?.children)
        }
        return ""
    }

    const renderChatListStageTip = (chatListProps: Record<string, unknown>) => {
        const listHooks = createReactHooksHarness({ id: "pg-chat-list", runEffects: false })
        const renderersMod = loadIslandModule<{ PlaygroundChatList: (p: Record<string, unknown>) => unknown }>(
            renderersCjs,
            {
                resolveFrom: import.meta.url,
                mocks: { react: listHooks.react },
            },
        )
        const rendered = listHooks.render(() => renderersMod.PlaygroundChatList(chatListProps))
        const tip = findElement(rendered, (el) => el.type === "p" && el.props?.className === "pg-stage-tip")
        assert.ok(tip, "Expected .pg-stage-tip in empty PlaygroundChatList stage")
        return extractText(tip)
    }

    try {
        await harness.settle()
        await harness.emitSandboxMessage({ type: "booted", bootMs: 10, sdkVersion: "0.1.0" })
        const initialRun = harness.postedToSandbox.find((msg) => msg.type === "run")
        assert.ok(initialRun && typeof initialRun.runId === "number")
        await harness.emitSandboxMessage({
            type: "runResult",
            runId: initialRun.runId,
            ok: true,
            compileMs: 1,
            runMs: 2,
            interactive: true,
            botName: "fluxerly-bot",
            telemetry: emptyTel,
        })

        const getMobileButtons = () =>
            findElements(harness.getTree(), (el) => el.type === "button" && el.props?.className === "pg-mobile-seg")
        const getLayoutButtons = () => {
            const group = findElement(harness.getTree(), (el) => el.props?.["aria-label"] === "Workspace Layout")
            return group ? findElements(group, (el) => el.type === "button") : []
        }
        const getRightHead = () =>
            findElement(harness.getTree(), (el) => el.type === "header" && el.props?.className === "pg-pane-head pg-right-head")!
        const getRightHeadTabs = () => findElements(getRightHead(), (el) => el.props?.role === "tab")
        const getChatList = () =>
            findElement(harness.getTree(), (el) => typeof el.type === "function" && Array.isArray(el.props?.chat))!
        const getChatLog = () =>
            findElement(harness.getTree(), (el) => el.type === "div" && el.props?.className === "pg-chat-log")!
        const getChannelView = () =>
            findElement(harness.getTree(), (el) => el.type === "div" && el.props?.className === "pg-channel-view")!

        // 1-Pane Channel: non-interactive # Channel heading, no tablist/lone tab, and "in Code" empty-stage copy
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        const singleChannelHeading = findElement(getRightHead(), (el) => el.props?.className === "pg-channel-heading")
        assert.ok(singleChannelHeading, "1-Pane Channel header must render non-interactive .pg-channel-heading")
        assert.equal(extractText(singleChannelHeading), "#Channel")
        assert.equal(getRightHeadTabs().length, 0, "1-Pane Channel header must not render a lone role=tab")
        assert.equal(
            findElement(getRightHead(), (el) => el.props?.role === "tablist"),
            undefined,
            "1-Pane Channel header must not render an inert role=tablist",
        )
        assert.equal(getChannelView().props?.role, undefined, "1-Pane Channel view must not carry a dangling tabpanel role")
        assert.equal(getChannelView().props?.["aria-labelledby"], undefined)
        assert.equal(getChatList().props!.singlePane, true)
        const singlePaneTip = renderChatListStageTip(getChatList().props!)
        assert.match(singlePaneTip, /\bin Code\b/)
        assert.doesNotMatch(singlePaneTip, /\bon the left\b/)

        // 1-Pane Inspector: keeps interactive Logs / REST / WS tablist without a hidden Channel tab
        ;(getMobileButtons()[2]!.props!.onClick as () => void)()
        await harness.settle()
        const singleInspectorTabs = getRightHeadTabs()
        assert.deepEqual(
            singleInspectorTabs.map((tab) => tab.props?.id),
            ["pg-test-tab-logs", "pg-test-tab-rest", "pg-test-tab-gateway"],
        )

        // Return to 1-Pane Channel, send a message, scroll up, and verify scrollTop restores after Code and Inspector round-trips
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        const sendAndReply = async (content: string, replyId: string, nextScrollHeight: number) => {
            const input = findElement(harness.getTree(), (el) => el.type === "input" && el.props?.className === "pg-input")!
            ;(input.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value: content } })
            await harness.settle()
            const form = findElement(harness.getTree(), (el) => el.type === "form" && el.props?.className === "pg-composer")!
            ;(form.props!.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
            await harness.settle()
            const say = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "say")
            assert.ok(say && typeof say.requestId === "number")
            harness.chatLogNode.scrollHeight = nextScrollHeight
            await harness.emitSandboxMessage({
                type: "sayResult",
                requestId: say.requestId,
                ok: true,
                durationMs: 3,
                replies: [
                    {
                        id: replyId,
                        channelId: "c1",
                        author: "fluxerly-bot",
                        content: `Reply to ${content}`,
                        embeds: [],
                        reactions: [],
                    },
                ],
                edits: [],
                deletedIds: [],
                reactions: {},
                armedFault: null,
                telemetry: emptyTel,
            })
        }

        await sendAndReply("!ping", "m1", 480)
        assert.equal(harness.chatLogNode.scrollTop, 480, "New bot reply must auto-scroll to the bottom")

        // User scrolls up to 140 while visible
        harness.chatLogNode.scrollTop = 140
        ;(getChatLog().props!.onScroll as (event: { currentTarget: { scrollTop: number } }) => void)({
            currentTarget: harness.chatLogNode,
        })

        // 1-Pane Channel -> Code -> Channel (simulating browser display:none scrollTop reset to 0)
        ;(getMobileButtons()[0]!.props!.onClick as () => void)()
        await harness.settle()
        harness.chatLogNode.scrollTop = 0
        ;(getChatLog().props!.onScroll as (event: { currentTarget: { scrollTop: number } }) => void)({
            currentTarget: harness.chatLogNode,
        })
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(
            harness.chatLogNode.scrollTop,
            140,
            "1-Pane Channel -> Code -> Channel must restore saved chat scrollTop",
        )

        // 1-Pane Channel -> Inspector -> Channel
        harness.chatLogNode.scrollTop = 210
        ;(getChatLog().props!.onScroll as (event: { currentTarget: { scrollTop: number } }) => void)({
            currentTarget: harness.chatLogNode,
        })
        ;(getMobileButtons()[2]!.props!.onClick as () => void)()
        await harness.settle()
        harness.chatLogNode.scrollTop = 0
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(
            harness.chatLogNode.scrollTop,
            210,
            "1-Pane Channel -> Inspector -> Channel must restore saved chat scrollTop",
        )

        // New bot reply arriving while hidden in 1-Pane Code scrolls to the bottom when returning to Channel
        const input = findElement(harness.getTree(), (el) => el.type === "input" && el.props?.className === "pg-input")!
        ;(input.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value: "!late" } })
        await harness.settle()
        const form = findElement(harness.getTree(), (el) => el.type === "form" && el.props?.className === "pg-composer")!
        ;(form.props!.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
        await harness.settle()
        const lateSay = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "say")
        assert.ok(lateSay && typeof lateSay.requestId === "number")
        ;(getMobileButtons()[0]!.props!.onClick as () => void)()
        await harness.settle()
        harness.chatLogNode.scrollTop = 0
        harness.chatLogNode.scrollHeight = 640
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: lateSay.requestId,
            ok: true,
            durationMs: 3,
            replies: [
                {
                    id: "m-late",
                    channelId: "c1",
                    author: "fluxerly-bot",
                    content: "Reply while hidden",
                    embeds: [],
                    reactions: [],
                },
            ],
            edits: [],
            deletedIds: [],
            reactions: {},
            armedFault: null,
            telemetry: emptyTel,
        })
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(
            harness.chatLogNode.scrollTop,
            640,
            "Returning to Channel after a new reply arrived while hidden must scroll to the bottom",
        )

        // Switch to 2-Pane mode: interactive 4-tab bar with # Channel tab and "on the left" empty-stage copy
        const [, twoBtn] = getLayoutButtons()
        ;(twoBtn!.props!.onClick as () => void)()
        await harness.settle()
        assert.deepEqual(
            getRightHeadTabs().map((tab) => tab.props?.id),
            ["pg-test-tab-channel", "pg-test-tab-logs", "pg-test-tab-rest", "pg-test-tab-gateway"],
        )
        assert.equal(getRightHeadTabs()[0]!.props?.["aria-selected"], true)
        assert.equal(getRightHeadTabs()[0]!.props?.tabIndex, 0)
        assert.equal(getChannelView().props?.role, "tabpanel")
        assert.equal(getChannelView().props?.["aria-labelledby"], "pg-test-tab-channel")
        assert.equal(getChatList().props!.singlePane, false)
        const twoPaneTip = renderChatListStageTip({ ...getChatList().props!, chat: [] })
        assert.match(twoPaneTip, /\bon the left\b/)
        assert.doesNotMatch(twoPaneTip, /\bin Code\b/)

        // 2-Pane Channel -> Logs -> Channel restores chat scrollTop
        harness.chatLogNode.scrollTop = 175
        ;(getChatLog().props!.onScroll as (event: { currentTarget: { scrollTop: number } }) => void)({
            currentTarget: harness.chatLogNode,
        })
        ;(getRightHeadTabs()[1]!.props!.onClick as () => void)()
        await harness.settle()
        harness.chatLogNode.scrollTop = 0
        ;(getChatLog().props!.onScroll as (event: { currentTarget: { scrollTop: number } }) => void)({
            currentTarget: harness.chatLogNode,
        })
        ;(getRightHeadTabs()[0]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(
            harness.chatLogNode.scrollTop,
            175,
            "2-Pane Channel -> Logs -> Channel must restore saved chat scrollTop",
        )

        // Clear Chat resets stored scrollTop so a subsequent reply round-trip restores bottom instead of stale 175
        const clearBtn = findElement(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.["aria-label"] === "Clear Chat",
        )
        assert.ok(clearBtn, "Expected Clear Chat button")
        ;(clearBtn.props!.onClick as () => void)()
        await harness.settle()
        await sendAndReply("!ping", "m2", 520)
        assert.equal(harness.chatLogNode.scrollTop, 520)
        ;(getRightHeadTabs()[1]!.props!.onClick as () => void)()
        await harness.settle()
        harness.chatLogNode.scrollTop = 0
        ;(getRightHeadTabs()[0]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(
            harness.chatLogNode.scrollTop,
            520,
            "Returning after Clear Chat + new message without manual scroll must restore the bottom offset",
        )
    } finally {
        harness.unmount()
    }
})

test("built playground emits hashed runtime asset, WebApplication JSON-LD without dangling @ids, and visible SSR guide", async () => {
    const playgroundPath = new URL("../dist/playground/index.html", import.meta.url)
    assert.ok(existsSync(playgroundPath), "Build the site first: the check reads dist/playground/index.html")
    const pgHtml = readFileSync(playgroundPath, "utf8")

    // Meta description stays between 135 and 155 characters with no em dash, semicolon or trailing period
    const descMatch = /<meta\s+name="description"\s+content="([^"]+)"/.exec(pgHtml)
    assert.ok(descMatch, "Expected meta description in dist/playground/index.html")
    const desc = descMatch[1]!
    assert.ok(desc.length >= 135 && desc.length <= 155, `Expected description 135-155 chars, got ${desc.length}`)
    assert.doesNotMatch(desc, /[\u2014;]|\.$/)

    // JSON-LD emits a WebApplication node and resolves every @id reference within @graph
    const ldMatch = /<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(pgHtml)
    assert.ok(ldMatch, "Expected JSON-LD script in dist/playground/index.html")
    const ld = JSON.parse(ldMatch[1]!) as { "@graph": Record<string, unknown>[] }
    assert.ok(Array.isArray(ld["@graph"]), "Expected JSON-LD @graph array")
    const webApp = ld["@graph"].find((node) => node["@type"] === "WebApplication")
    assert.ok(webApp, "Expected WebApplication node in playground JSON-LD")
    const definedIds = new Set(
        ld["@graph"].map((node) => node["@id"]).filter((id): id is string => typeof id === "string"),
    )
    const collectIdRefs = (value: unknown, refs: string[] = []): string[] => {
        if (Array.isArray(value)) {
            for (const item of value) collectIdRefs(item, refs)
        } else if (value && typeof value === "object") {
            const keys = Object.keys(value)
            if (keys.length === 1 && keys[0] === "@id" && typeof (value as { "@id": unknown })["@id"] === "string") {
                refs.push((value as { "@id": string })["@id"])
            } else {
                for (const nested of Object.values(value)) collectIdRefs(nested, refs)
            }
        }
        return refs
    }
    const danglingIds = collectIdRefs(ld["@graph"]).filter((id) => !definedIds.has(id))
    assert.deepEqual(danglingIds, [], `Unexpected dangling JSON-LD @id references: ${danglingIds.join(", ")}`)

    // Visible SSR guide section lives outside <noscript> with an <h2> and 350-500 words
    const htmlWithoutNoscript = pgHtml.replace(/<noscript>[\s\S]*?<\/noscript>/gi, "")
    const guideMatch = /<section\b[^>]*class="[^"]*\bplayground-guide\b[^"]*"[^>]*>([\s\S]*?)<\/section>/.exec(
        htmlWithoutNoscript,
    )
    assert.ok(guideMatch, "Expected visible .playground-guide section outside <noscript>")
    assert.match(guideMatch[1]!, /<h2\b[^>]*>[\s\S]*?<\/h2>/, "Expected visible <h2> inside .playground-guide")
    const guideWords = guideMatch[1]!
        .replace(/<[^>]+>/g, " ")
        .replace(/&amp;/g, "&")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
    assert.ok(
        guideWords.length >= 350 && guideWords.length <= 500,
        `Expected 350-500 words in .playground-guide, got ${guideWords.length}`,
    )

    // Playground island hydrates on idle and references the emitted content-hashed runtime file
    assert.match(pgHtml, /<astro-island\b[^>]*\bclient="idle"/)
    const hashedRuntimeMatch = /\/playground\/(runtime-[a-f0-9]{8}\.js)/.exec(pgHtml)
    assert.ok(hashedRuntimeMatch, "Expected content-hashed /playground/runtime-<8-hex>.js URL in built HTML")
    const expectedBundle = await bundlePlaygroundRuntime({ minify: true })
    assert.equal(hashedRuntimeMatch[1], runtimeFileName(expectedBundle, "stable"))
    const assets = new URL("../dist/playground/", import.meta.url)
    const emitted = readFileSync(new URL(hashedRuntimeMatch[1]!, assets))
    assert.ok(emitted.byteLength < 2_000_000)
    assert.equal(emitted.toString("utf8"), expectedBundle)
    assert.deepEqual(readdirSync(assets).filter((file) => /^runtime-.*\.bin$/.test(file)), [])
    assert.equal(
        existsSync(new URL("../dist/playground/runtime.js", import.meta.url)),
        false,
        "Built dist/playground/ must not emit unhashed runtime.js",
    )
})

test("Playground fetches content-hashed runtime URLs without cache bypass so immutable caching applies", async () => {
    const fetchCalls: { readonly url: string; readonly cache?: RequestCache }[] = []
    const hashedStable = "/playground/runtime-a1b2c3d4.js"
    const hashedNightly = "/playground/runtime-nightly-12345678.js"
    const harness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        {
            stableVersion: "0.1.0",
            nightlyVersion: "0.1.0-nightly.1",
            stableRuntimeUrl: hashedStable,
            nightlyRuntimeUrl: hashedNightly,
        },
        {
            fetch: (url, init) => {
                fetchCalls.push({ url, cache: (init as RequestInit)?.cache })
                return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(`// mock ${url}`) })
            },
        },
    )
    try {
        await harness.settle()
        assert.deepEqual(fetchCalls, [{ url: hashedStable, cache: "default" }])

        const nightlyBtn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
        )[1]
        assert.ok(nightlyBtn, "Expected Nightly channel button")
        ;(nightlyBtn.props!.onClick as () => void)()
        await harness.settle()

        assert.deepEqual(fetchCalls, [
            { url: hashedStable, cache: "default" },
            { url: hashedNightly, cache: "default" },
        ])
    } finally {
        harness.unmount()
    }
})

test("Both runtime channels enforce the decoded byte limit before hashing", () => {
    const belowLimit = "é".repeat(999_999)
    for (const channel of ["stable", "nightly"] as const) {
        assert.doesNotThrow(() => runtimeFileName(belowLimit + "a", channel))
        assert.throws(() => runtimeFileName(belowLimit + "é", channel), /2 MB/)
    }
})

test("The sandbox makes one bounded JavaScript request and stops on a failed or rate-limited response", async () => {
    const source = await bundlePlaygroundCjs()
    const stableRuntimeUrl = "/playground/runtime-a1b2c3d4.js"
    for (const status of [404, 429]) {
        const controller = new AbortController()
        const deadlines: number[] = []
        let signal: AbortSignal | null | undefined
        const harness = mountPlaygroundHarness(source, { stableRuntimeUrl }, {
            timeout: (ms) => {
                deadlines.push(ms)
                return controller.signal
            },
            fetch: async (_url, init) => {
                signal = (init as RequestInit).signal
                return new Response("", { status })
            },
        })
        try {
            const tree = await harness.settle()
            assert.deepEqual(deadlines, [20_000])
            assert.equal(signal, controller.signal)
            assert.deepEqual(harness.fetchedUrls, [stableRuntimeUrl])
            assert.equal(findElement(tree, (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame"), undefined)
            assert.equal(findElement(tree, (el) => el.props?.className === "pg-status-pill")?.props?.["data-tone"], "error")
        } finally {
            harness.unmount()
        }
    }
})

test("playground-layout helpers parse, clamp and resolve stored pane preferences consistently", () => {
    assert.equal(parseStoredPanePref("1"), "1")
    assert.equal(parseStoredPanePref("2"), "2")
    assert.equal(parseStoredPanePref("3"), "3")
    for (const invalid of [null, "", "0", "4", " 1 ", "single"]) {
        assert.equal(parseStoredPanePref(invalid), null)
    }

    assert.equal(parseStoredSplitPct("54"), 54)
    assert.equal(parseStoredSplitPct("34"), 34)
    assert.equal(parseStoredSplitPct("66"), 66)
    assert.equal(parseStoredSplitPct(" 62.34 "), 62.3)
    assert.equal(clampSplit(10), minSplitPct)
    assert.equal(clampSplit(90), maxSplitPct)
    for (const invalid of [null, "", "   ", "33.9", "66.1", "abc", "NaN", "Infinity"]) {
        assert.equal(parseStoredSplitPct(invalid), null)
    }

    assert.equal(parseStoredWideSplits(null, null), null)
    assert.deepEqual(parseStoredWideSplits("34", "28"), { wideSplitPct: 34, wideMidPct: 28 })
    assert.deepEqual(parseStoredWideSplits("50", "40"), { wideSplitPct: 50, wideMidPct: 26 })
    assert.deepEqual(parseStoredWideSplits("abc", "99"), {
        wideSplitPct: defaultWideSplitPct,
        wideMidPct: defaultWideMidPct,
    })

    assert.equal(resolveEffectivePanes("1", true, false), 1)
    assert.equal(resolveEffectivePanes("2", true, true), 1)
    assert.equal(resolveEffectivePanes("3", true, true), 1)
    assert.equal(resolveEffectivePanes("1", false, false), 1)
    assert.equal(resolveEffectivePanes("2", false, false), 2)
    assert.equal(resolveEffectivePanes("3", false, false), 2)
    assert.equal(resolveEffectivePanes("1", false, true), 1)
    assert.equal(resolveEffectivePanes("2", false, true), 2)
    assert.equal(resolveEffectivePanes("3", false, true), 3)
})
