// Command conveniences selected by the second argument: event waits, typed arguments, generated help, command groups
// and selected message fields, exercised in one test-owned text channel.
// Journal `.env.test.command-conveniences-<feature>.local` records sandbox and bot identity, a unique marker and the
// test channel with its creation and cleanup phases. An existing journal is recovered instead of running the checks: the channel is
// reconciled by its marker, verified and deleted, and its absence confirmed
import { typedResult } from "./support/results.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { Cause, Effect, Exit, Scope, Stream } from "effect"
import { acquireLock, finalizeOwned, loadSandboxEnvironment, openJournal, sandboxBotId } from "./support/harness.js"
import { createOutcomeReporter, recoveredOnly } from "./support/reporting.js"
import { createDeadlineSandboxApi } from "./support/sandbox-api.js"
import { harnessWatchdogMs, pacedDeadlineMs } from "./support/watchdogs.js"
import { safeFailure } from "./upload-diagnostics.mjs"

const mode = process.argv[2]
const feature = process.argv[3]
assert.ok(mode === "default" || mode === "effect")
assert.ok(["waits", "arguments", "help", "groups", "fields"].includes(feature))
assert.equal(process.argv.length, 4)

const rawFetch = globalThis.fetch
const journalFile = openJournal(`command-conveniences-${feature}`)
const operationDeadline = new AbortController()
/** SDK reads and edits of the selected message, each one request, or two pages for iterateHistory */
const readTimeoutMs = pacedDeadlineMs(10_000, 2)
// Whole-run bounds sized from the shared pacer. The operation makes at most 28 requests, for the fields feature: 3
// identity, membership, the channel and its fallback list, discovery and 21 feature requests. Cleanup makes at most 5.
// The process watchdog in support/watchdogs.js covers both
const operationMs = pacedDeadlineMs(150_000, 28, { clients: 1 })
const cleanupMs = pacedDeadlineMs(30_000, 5)
const deadlineTimer = setTimeout(() => operationDeadline.abort(), operationMs).unref()
const watchdog = setTimeout(() => {
    console.error(
        JSON.stringify({
            mode,
            feature,
            stage,
            passed: false,
            reason: "deadline",
            ...(journal ? { journalRetained: true } : {}),
        }),
    )
    process.exit(1)
}, harnessWatchdogMs()).unref()

let stage = "configuration"
let lock
let token
let guildId
let botId
let client
let scope
let journal
let verified = false
let requestDeadline = operationDeadline.signal
const fieldPolicyObservations = []

const report = createOutcomeReporter({ mode, feature })
const save = () => journalFile.save(journal)

async function value(operation, signal) {
    if (Effect.isEffect(operation)) {
        const result = await Effect.runPromise(typedResult(Effect, operation), signal ? { signal } : undefined)
        if (result._tag === "Failure") throw result.failure
        return result.success
    }
    const result = await operation
    if (result?.isErr?.()) throw result.error
    return result?.isOk?.() ? result.value : result
}

const api = createDeadlineSandboxApi({ fetch: rawFetch, token: () => token, deadline: () => requestDeadline })

/**
 * Wait for a local condition. `requests` counts the paced requests that start during the wait, such as a handler's
 * reply, so their slots extend the 15 s deadline. A wait for gateway events alone keeps 15 s
 */
async function waitForCondition(matches, message, requests = 0) {
    const deadline = performance.now() + (requests === 0 ? 15_000 : pacedDeadlineMs(15_000, requests))
    while (!matches()) {
        assert.ok(performance.now() < deadline, message)
        await sleep(20, undefined, { signal: operationDeadline.signal })
    }
}

function assertJournal() {
    assert.equal(journal?.guildId, guildId)
    assert.equal(journal?.botId, botId)
    assert.match(journal?.marker ?? "", /^fluxerly-command-conveniences-[a-f0-9]{32}$/)
    assert.equal(journal?.channel?.name, journal.marker)
    assert.equal(journal?.channel?.type, 0)
    if (journal.channel.id !== undefined) assert.match(journal.channel.id, /^\d+$/)
}

async function findOwnedChannel() {
    const listed = await api("GET", `/guilds/${guildId}/channels`)
    assert.ok(Array.isArray(listed.data))
    const matches = listed.data.filter((channel) => channel?.type === 0 && channel?.name === journal.marker)
    assert.ok(matches.length <= 1)
    return matches[0]
}

async function createOwnedChannel() {
    assert.equal(journal.channel.phase, "planned")
    journal.channel.phase = "creating"
    save()
    let created
    try {
        created = (await api("POST", `/guilds/${guildId}/channels`, { name: journal.marker, type: 0 })).data
    } catch (error) {
        // Fluxer did not process a request it answered with 429, so the channel was never created and the journal
        // returns to planned, which recovery removes once the channel is confirmed absent
        if (error?.status === 429) {
            journal.channel.phase = "planned"
            save()
            throw error
        }
        // Durable intent and an exact unique name reconcile a lost creation response without replaying the POST
        created = await findOwnedChannel()
        assert.ok(created, "Unresolved test-channel creation")
    }
    assert.match(created?.id ?? "", /^\d+$/)
    assert.equal(created.guild_id, guildId)
    assert.equal(created.type, 0)
    assert.equal(created.name, journal.marker)
    journal.channel.id = created.id
    journal.channel.phase = "created"
    save()
    return created
}

async function cleanup() {
    if (!verified || !journal) return
    const priorDeadline = requestDeadline
    requestDeadline = AbortSignal.timeout(cleanupMs)
    try {
        assertJournal()
        const located = await findOwnedChannel()
        if (!located) {
            if (journal.channel.phase === "planned" && journal.channel.id === undefined) {
                journalFile.remove()
                journal = undefined
                report("planned_channel_creation_not_dispatched")
                return
            }
            if (journal.channel.id === undefined)
                throw new Error("Unresolved test-channel creation retains its journal")
            assert.match(journal.channel.id ?? "", /^\d+$/, "Unresolved channel creation retains its journal")
            assert.equal((await api("GET", `/channels/${journal.channel.id}`)).status, 404)
        } else {
            assert.equal(located.guild_id, guildId)
            assert.equal(located.name, journal.marker)
            if (journal.channel.id !== undefined) assert.equal(located.id, journal.channel.id)
            else {
                journal.channel.id = located.id
                journal.channel.phase = "reconciled"
                save()
            }
            const current = await api("GET", `/channels/${located.id}`)
            assert.equal(current.status, 200)
            assert.equal(current.data?.id, located.id)
            assert.equal(current.data?.guild_id, guildId)
            assert.equal(current.data?.name, journal.marker)
            journal.channel.cleanupPhase = "dispatching"
            save()
            assert.equal((await api("DELETE", `/channels/${located.id}`)).status, 204)
            assert.equal((await api("GET", `/channels/${located.id}`)).status, 404)
            journal.channel.cleanupPhase = "verified"
            save()
        }
        const remaining = await api("GET", `/guilds/${guildId}/channels`)
        assert.ok(Array.isArray(remaining.data))
        assert.ok(!remaining.data.some((channel) => channel?.type === 0 && channel?.name === journal.marker))
        journalFile.remove()
        journal = undefined
        report("test_owned_channel_removed")
    } finally {
        requestDeadline = priorDeadline
    }
}

function testBotMessage(channelId, marker) {
    return (message) =>
        message.channelId === channelId &&
        message.author?.id === botId &&
        typeof message.content === "string" &&
        message.content === marker
}

function observeRejection(pending) {
    void Promise.resolve(pending).catch(() => undefined)
    return pending
}

async function verifyWaits(ops, channelId) {
    const marker = `${journal.marker}-waits`
    // Each wait registers before its one or two sends, so the sends' paced slots fall inside its timeout
    const options = { timeoutMs: pacedDeadlineMs(5_000, 2), maxPendingMessages: 4, maxPendingBytes: 65_536 }

    stage = "event_wait_timeout"
    await assert.rejects(
        () => ops.wait("messageCreate", { ...options, timeoutMs: 50, filter: () => false }),
        (error) => error?._tag === "EventWaitError" && error?.reason === "timeout",
    )
    report(stage)

    stage = "event_wait_filter_failure"
    const filterProbe = `${marker}-filter-probe`
    const filterFailure = observeRejection(
        ops.wait("messageCreate", {
            ...options,
            filter: (message) => {
                if (!testBotMessage(channelId, filterProbe)(message)) return false
                throw new Error("Test-owned filter failure")
            },
        }),
    )
    await ops.send({ content: filterProbe })
    await assert.rejects(
        () => filterFailure,
        (error) => error?._tag === "EventWaitError" && error?.reason === "filter",
    )
    report(stage)

    stage = mode === "default" ? "event_wait_abort_cleanup" : "event_wait_interruption_cleanup"
    const cancellation = new AbortController()
    const cancellationProbe = `${marker}-cancel-probe`
    let cancellationObserved = false
    const cancelled = observeRejection(
        ops.wait("messageCreate", {
            ...options,
            signal: cancellation.signal,
            filter: (message) => {
                if (!testBotMessage(channelId, cancellationProbe)(message)) return false
                cancellationObserved = true
                return false
            },
        }),
    )
    await ops.send({ content: cancellationProbe })
    await waitForCondition(() => cancellationObserved, "Event wait cancellation registration deadline")
    cancellation.abort()
    await ops.assertCancelled(cancelled)
    report(stage)

    stage = "event_wait_probe_barrier_and_success"
    const probe = `${marker}-probe`
    const target = `${marker}-target`
    let probeObserved = false
    const pending = observeRejection(
        ops.wait("messageCreate", {
            ...options,
            filter: (message) => {
                if (!testBotMessage(channelId, probe)(message) && !testBotMessage(channelId, target)(message))
                    return false
                if (message.content === probe) {
                    probeObserved = true
                    return false
                }
                return message.content === target
            },
        }),
    )
    await ops.send({ content: probe })
    await waitForCondition(() => probeObserved, "Event wait probe registration deadline")
    const sent = await ops.send({ content: target })
    const event = await pending
    assert.equal(event.id, sent.id)
    assert.equal(event.channelId, channelId)
    assert.equal(event.author.id, botId)
    const raw = await api("GET", `/channels/${channelId}/messages/${sent.id}`)
    assert.equal(raw.status, 200)
    assert.equal(raw.data?.id, sent.id)
    assert.equal(raw.data?.channel_id, channelId)
    assert.equal(raw.data?.author?.id, botId)
    assert.equal(raw.data?.content, target)
    report(stage)
}

async function verifyArguments(ops, channelId) {
    const marker = `${journal.marker}-arguments`
    const commandName = `typed-${marker.slice(-8)}`
    const invalidInput = `!${commandName} not-an-integer fast`
    const validInput = `!${commandName} 7 fast`
    const executions = []
    const rejections = []
    const replies = []
    const claims = []
    const cooldown = await ops.cooldowns(claims)
    let router = await ops.create({ prefix: "!", ignoreBots: false })
    router = router.registerMany({
        [commandName]: {
            description: "Live typed command arguments",
            arguments: {
                count: { type: "integer" },
                mode: { type: "choice", choices: ["fast", "slow"] },
                note: { type: "text", optional: true },
            },
            guard: ops.guard((message) => message.channelId === channelId && message.author.id === botId),
            cooldown: { store: cooldown.store, durationMs: 60_000 },
            onReject:
                mode === "default"
                    ? async (context, rejection) => {
                          const message = context.message
                          if (message.channelId !== channelId || message.author.id !== botId) return
                          rejections.push({ id: message.id, hasValues: "values" in context, rejection })
                          replies.push(
                              await value(context.reply({ content: `${marker} rejected`, allowedMentions: {} })),
                          )
                      }
                    : (context, rejection) =>
                          Effect.gen(function* () {
                              const message = context.message
                              if (message.channelId !== channelId || message.author.id !== botId) return
                              rejections.push({ id: message.id, hasValues: "values" in context, rejection })
                              replies.push(yield* context.reply({ content: `${marker} rejected`, allowedMentions: {} }))
                          }),
            execute:
                mode === "default"
                    ? async ({ message, args, rawArgs, values, reply }) => {
                          executions.push({
                              id: message.id,
                              args,
                              rawArgs,
                              values,
                              frozen: Object.isFrozen(values),
                          })
                          replies.push(await value(reply({ content: `${marker} accepted`, allowedMentions: {} })))
                      }
                    : ({ message, args, rawArgs, values, reply }) =>
                          Effect.gen(function* () {
                              executions.push({
                                  id: message.id,
                                  args,
                                  rawArgs,
                                  values,
                                  frozen: Object.isFrozen(values),
                              })
                              replies.push(yield* reply({ content: `${marker} accepted`, allowedMentions: {} }))
                          }),
        },
    })
    assert.deepEqual(router.commands[0]?.arguments, [
        { name: "count", type: "integer", optional: false, rest: false },
        { name: "mode", type: "choice", optional: false, rest: false, choices: ["fast", "slow"] },
        { name: "note", type: "text", optional: true, rest: false },
    ])
    const subscription = await ops.attach(router)
    try {
        stage = "typed_arguments_invalid_rejection"
        const invalid = await ops.send({ content: invalidInput, allowedMentions: {} })
        await waitForCondition(
            () => rejections.length === 1 && replies.length === 1,
            "Argument rejection and feedback deadline",
            1,
        )
        assert.deepEqual(rejections, [
            {
                id: invalid.id,
                hasValues: false,
                rejection: { _tag: "CommandArgumentRejected", argument: "count", reason: "Invalid" },
            },
        ])
        assert.deepEqual(executions, [])
        assert.deepEqual(claims, [])
        report(stage)

        stage = "typed_arguments_valid_retry"
        const valid = await ops.send({ content: validInput, allowedMentions: {} })
        await waitForCondition(
            () => executions.length === 1 && replies.length === 2,
            "Argument execution and reply deadline",
            1,
        )
        assert.deepEqual(executions, [
            {
                id: valid.id,
                args: ["7", "fast"],
                rawArgs: "7 fast",
                values: { count: 7, mode: "fast", note: undefined },
                frozen: true,
            },
        ])
        assert.equal(claims.length, 1)
        const accepted = replies.at(-1)
        assert.ok(accepted)
        const raw = await api("GET", `/channels/${channelId}/messages/${accepted.id}`)
        assert.equal(raw.status, 200)
        assert.equal(raw.data?.channel_id, channelId)
        assert.equal(raw.data?.content, `${marker} accepted`)
        assert.equal(raw.data?.message_reference?.message_id, valid.id)
        assert.equal(raw.data?.mention_everyone, false)
        assert.deepEqual(raw.data?.mentions, [])
        report(stage)
    } finally {
        await ops.close(subscription)
    }
}

async function verifyHelp(ops, channelId) {
    const marker = `${journal.marker}-help`
    const suffix = marker.slice(-8)
    const primary = {
        name: `help-${suffix}`,
        aliases: [`h-${suffix}`],
        description: `Generated primary help entry ${marker}`,
        arguments: {
            count: { type: "integer" },
            note: { type: "text", optional: true },
            tail: { type: "text", rest: true, optional: true },
        },
    }
    const legacy = {
        name: `legacy-${suffix}`,
        description: `Generated explicit usage entry ${marker}`,
        usage: "<provided>",
        arguments: { ignored: { type: "text" } },
    }
    const more = {
        name: `more-${suffix}`,
        description: `Generated pagination entry ${marker} with enough copied metadata to require a second bounded page`,
        arguments: { enabled: { type: "boolean" } },
    }
    const hidden = {
        name: `hidden-${suffix}`,
        description: `Generated hidden entry ${marker}`,
        arguments: { value: { type: "id" } },
    }
    const guards = []
    const executions = []
    const claims = []
    const included = []
    const cooldown = await ops.cooldowns(claims)
    const command = (definition) => ({
        ...definition,
        guard: ops.guard(() => {
            guards.push(definition.name)
            return true
        }),
        cooldown: { store: cooldown.store, durationMs: 60_000 },
        execute: ops.execute(async () => {
            executions.push(definition.name)
        }),
    })
    let router = await ops.create({ prefix: "?", ignoreBots: false })
    for (const definition of [primary, legacy, more, hidden]) router = await ops.register(router, command(definition))

    stage = "generated_help_visibility_and_pagination"
    const pages = await ops.help(router, {
        prefix: "!",
        maxLength: 180,
        include: (metadata) => {
            included.push(metadata.name)
            return metadata.name !== hidden.name
        },
    })
    const expected = [
        `!${primary.name} <count> [note] [tail...] (Aliases: !${primary.aliases[0]})\n${primary.description}`,
        `!${legacy.name} ${legacy.usage}\n${legacy.description}`,
        `!${more.name} <enabled>\n${more.description}`,
    ].join("\n\n")
    assert.deepEqual(included, [primary.name, legacy.name, more.name, hidden.name])
    assert.ok(pages.length > 1)
    assert.ok(pages.every((page) => page.length <= 180))
    const full = await ops.help(router, {
        prefix: "!",
        maxLength: 10_000,
        include: (metadata) => metadata.name !== hidden.name,
    })
    assert.deepEqual(full, [expected])
    assert.ok(pages.every((page) => page.length > 0 && page === page.trim()))
    // This fixture's page boundaries fall on whitespace, not inside words
    assert.equal(pages.join(" ").replace(/\s+/g, " "), expected.replace(/\s+/g, " "))
    assert.ok(!pages.join("").includes(hidden.name))
    assert.deepEqual(guards, [])
    assert.deepEqual(executions, [])
    assert.deepEqual(claims, [])
    const before = await api("GET", `/channels/${channelId}/messages?limit=100`)
    assert.equal(before.status, 200)
    assert.ok(Array.isArray(before.data))
    assert.ok(!before.data.some((message) => message?.author?.id === botId && pages.includes(message?.content)))
    report(stage)

    stage = "generated_help_explicit_page_delivery"
    const sent = []
    for (const page of pages) sent.push(await ops.send({ content: page, allowedMentions: {} }))
    for (const [index, message] of sent.entries()) {
        const raw = await api("GET", `/channels/${channelId}/messages/${message.id}`)
        stage = "generated_help_page_identity"
        assert.equal(raw.status, 200)
        assert.equal(raw.data?.channel_id, channelId)
        assert.equal(raw.data?.author?.id, botId)
        stage = "generated_help_page_content"
        assert.equal(raw.data?.content, pages[index])
        assert.equal(raw.data?.content, message.content)
        stage = "generated_help_page_mentions"
        assert.equal(raw.data?.mention_everyone, false)
        assert.deepEqual(raw.data?.mentions, [])
    }
    report("generated_help_explicit_page_delivery")
}

async function verifyGroups(ops, channelId) {
    const marker = `${journal.marker}-groups`
    const probeName = `probe-${marker.slice(-8)}`
    const probes = []
    const executions = []
    const rejections = []
    const unmatched = []
    const replies = []
    const guards = []
    const claims = []
    const cooldown = await ops.cooldowns(claims)
    let router = await ops.create({
        prefix: "!",
        ignoreBots: false,
        parse: ops.parseQuoted,
        onUnmatched: ops.unmatched(async ({ message }, outcome) => {
            if (message.channelId === channelId && message.author.id === botId)
                unmatched.push({ id: message.id, outcome })
        }),
    })
    router = await ops.register(router, {
        name: probeName,
        execute: ops.execute(async ({ message }) => {
            if (testBotMessage(channelId, `!${probeName}`)(message)) probes.push(message.id)
        }),
    })
    router = await ops.registerGroup(router, { name: "admin", aliases: ["a"], description: "Administrative namespace" })
    router = await ops.registerGroup(
        router,
        { name: "users", aliases: ["u"], description: "User namespace" },
        { group: ["admin"] },
    )
    router = await ops.registerGroup(router, { name: "public", description: "Public namespace" })
    router = await ops.registerGroup(router, { name: "empty", description: "Empty namespace" })
    const leaf = {
        name: "inspect",
        aliases: ["i"],
        description: "Inspect typed values",
        arguments: { count: { type: "integer" }, note: { type: "text", optional: true } },
        guard: ops.guard((message) => {
            guards.push(message.id)
            return message.channelId === channelId && message.author.id === botId
        }),
        cooldown: { store: cooldown.store, durationMs: 60_000 },
        onReject: ops.reject(async ({ message }, rejection) => {
            if (message.channelId === channelId && message.author.id === botId)
                rejections.push({ id: message.id, rejection })
        }),
        execute: ops.execute(async ({ message, name, path, args, rawArgs, values }) => {
            executions.push({
                id: message.id,
                name,
                path,
                args,
                rawArgs,
                values,
                frozenPath: Object.isFrozen(path),
                frozenValues: Object.isFrozen(values),
            })
            replies.push(
                await ops.reply(message, { content: `${marker} accepted ${path.join("/")}`, allowedMentions: {} }),
            )
        }),
    }
    router = await ops.register(router, leaf, { group: ["admin", "users"] })
    router = await ops.register(router, leaf, { group: ["public"] })

    stage = "group_immediate_help_and_ancestor_visibility"
    const rootHelp = await ops.help(router, { prefix: "!", maxLength: 2_000 })
    assert.deepEqual(rootHelp, [
        [
            `!${probeName}`,
            "!admin (Group) (Aliases: !a)\nAdministrative namespace",
            "!public (Group)\nPublic namespace",
            "!empty (Group)\nEmpty namespace",
        ].join("\n\n"),
    ])
    assert.deepEqual(await ops.help(router, { prefix: "!", maxLength: 2_000, group: ["admin"] }), [
        "!admin (Group) (Aliases: !a)\nAdministrative namespace\n\n!admin users (Group) (Aliases: !admin u)\nUser namespace",
    ])
    const nestedHelp = await ops.help(router, { prefix: "!", maxLength: 2_000, group: ["admin", "users"] })
    assert.deepEqual(nestedHelp, [
        "!admin users (Group) (Aliases: !admin u)\nUser namespace\n\n!admin users inspect <count> [note] (Aliases: !admin users i)\nInspect typed values",
    ])
    assert.deepEqual(await ops.help(router, { prefix: "!", maxLength: 2_000, group: ["empty"] }), [
        "!empty (Group)\nEmpty namespace",
    ])
    const included = []
    assert.deepEqual(
        await ops.help(router, {
            prefix: "!",
            maxLength: 2_000,
            group: ["admin", "users"],
            include: (entry) => {
                included.push(entry.name)
                return entry.name !== "admin"
            },
        }),
        [],
    )
    assert.deepEqual(included, ["admin"])
    assert.deepEqual([guards, executions, claims, replies, unmatched], [[], [], [], [], []])
    report(stage)

    const subscription = await ops.attach(router)
    try {
        stage = "group_observed_registration_barrier"
        const probe = await ops.send({ content: `!${probeName}`, allowedMentions: {} })
        await waitForCondition(() => probes.includes(probe.id), "Group router registration deadline")
        report(stage)

        stage = "group_missing_subcommand_without_automatic_reply"
        const missing = await ops.send({ content: "!a u", allowedMentions: {} })
        await waitForCondition(
            () => unmatched.some((entry) => entry.id === missing.id),
            "Missing subcommand feedback deadline",
        )
        assert.deepEqual(unmatched, [
            { id: missing.id, outcome: { _tag: "CommandMissingSubcommand", path: ["admin", "users"] } },
        ])
        assert.deepEqual([guards, executions, claims, replies], [[], [], [], []])
        const before = await api("GET", `/channels/${channelId}/messages?limit=100`)
        assert.equal(before.status, 200)
        assert.ok(Array.isArray(before.data))
        assert.deepEqual(before.data.map((message) => message.id).sort(), [probe.id, missing.id].sort())
        report(stage)

        stage = "group_alias_routing_and_canonical_arguments"
        const nested = await ops.send({ content: '!a u i 7 "two words"', allowedMentions: {} })
        await waitForCondition(
            () => executions.length === 1 && replies.length === 1,
            "Nested alias execution deadline",
            1,
        )
        assert.deepEqual(executions[0], {
            id: nested.id,
            name: "inspect",
            path: ["admin", "users", "inspect"],
            args: ["7", "two words"],
            rawArgs: '7 "two words"',
            values: { count: 7, note: "two words" },
            frozenPath: true,
            frozenValues: true,
        })
        report(stage)

        stage = "group_leaf_cooldown_namespaces"
        const repeated = await ops.send({ content: "!admin users inspect 9", allowedMentions: {} })
        await waitForCondition(
            () => rejections.some((entry) => entry.id === repeated.id),
            "Grouped cooldown rejection deadline",
        )
        assert.equal(rejections.length, 1)
        assert.equal(rejections[0].rejection._tag, "CommandCooldownActive")
        const separate = await ops.send({ content: '!public inspect 11 "another note"', allowedMentions: {} })
        await waitForCondition(
            () => executions.length === 2 && replies.length === 2,
            "Independent grouped leaf deadline",
            1,
        )
        assert.deepEqual(executions[1], {
            id: separate.id,
            name: "inspect",
            path: ["public", "inspect"],
            args: ["11", "another note"],
            rawArgs: '11 "another note"',
            values: { count: 11, note: "another note" },
            frozenPath: true,
            frozenValues: true,
        })
        assert.deepEqual(
            claims.map((claim) => claim._tag),
            ["CooldownAcquired", "CooldownActive", "CooldownAcquired"],
        )
        for (const [index, reply] of replies.entries()) {
            const raw = await api("GET", `/channels/${channelId}/messages/${reply.id}`)
            assert.equal(raw.status, 200)
            assert.equal(raw.data?.channel_id, channelId)
            assert.equal(raw.data?.author?.id, botId)
            assert.equal(raw.data?.content, `${marker} accepted ${executions[index].path.join("/")}`)
            assert.equal(raw.data?.message_reference?.message_id, executions[index].id)
            assert.equal(raw.data?.mention_everyone, false)
            assert.deepEqual(raw.data?.mentions, [])
        }
        report(stage)
    } finally {
        await ops.close(subscription)
    }
    stage = "group_explicit_help_delivery"
    for (const page of nestedHelp) {
        const sent = await ops.send({ content: page, allowedMentions: {} })
        const raw = await api("GET", `/channels/${channelId}/messages/${sent.id}`)
        assert.equal(raw.status, 200)
        assert.equal(raw.data?.channel_id, channelId)
        assert.equal(raw.data?.author?.id, botId)
        assert.equal(raw.data?.content, page)
        assert.equal(raw.data?.mention_everyone, false)
        assert.deepEqual(raw.data?.mentions, [])
    }
    report(stage)
}

async function verifyFields(ops, channelId) {
    const marker = `${journal.marker}-fields`
    const probeMarker = `${marker}-probe`
    const richMarker = `${marker}-rich`
    const embedTitle = "Selected embed"
    const allowedKeys = new Set([
        "id",
        "channelId",
        "content",
        "author",
        "type",
        "guildId",
        "embeds",
        "messageReference",
        "pinned",
    ])
    const assertSelected = (message, id, content, rich = true) => {
        assert.equal(message?.id, id)
        assert.equal(message.channelId, channelId)
        assert.equal(message.author.id, botId)
        assert.equal(message.content, content)
        assert.ok(Object.isFrozen(message))
        assert.ok(Object.keys(message).every((key) => allowedKeys.has(key)))
        assert.ok(!Object.hasOwn(message, "attachments"))
        assert.ok(!Object.hasOwn(message, "stickers"))
        assert.ok(Array.isArray(message.embeds) && Object.isFrozen(message.embeds))
        if (rich) {
            assert.equal(message.embeds[0]?.title, embedTitle)
            assert.ok(Object.isFrozen(message.embeds[0]))
        }
    }
    const observed = new Map()
    let collectorProbeObserved = false
    const subscription = await ops.observe((message) => {
        if (
            message.channelId === channelId &&
            message.author.id === botId &&
            [probeMarker, richMarker].includes(message.content)
        )
            observed.set(message.id, message)
    })
    let collector
    let sent
    try {
        collector = await ops.collect({
            guildId,
            // The collector ends at its one message, and this guard covers the probe and rich sends, with an upload
            timeoutMs: pacedDeadlineMs(15_000, 4),
            maxMessages: 1,
            maxBytes: 65_536,
            filter: (message) => {
                if (testBotMessage(channelId, probeMarker)(message)) {
                    collectorProbeObserved = true
                    return false
                }
                return testBotMessage(channelId, richMarker)(message)
            },
        })
        stage = "selected_fields_observed_gateway_registration"
        const probe = await ops.send({ content: probeMarker, allowedMentions: {} })
        await waitForCondition(
            () => observed.has(probe.id) && collectorProbeObserved,
            "Selected gateway registration deadline",
        )
        assertSelected(observed.get(probe.id), probe.id, probeMarker, false)
        report(stage)

        stage = "selected_fields_send_raw_and_gateway_projection"
        sent = await ops.send({
            content: richMarker,
            embeds: [{ title: embedTitle, description: marker }],
            attachments: [
                {
                    filename: "projection.txt",
                    contentType: "text/plain",
                    data: new TextEncoder().encode("Test-owned projection attachment"),
                },
            ],
            allowedMentions: {},
        })
        const raw = await api("GET", `/channels/${channelId}/messages/${sent.id}`)
        assert.equal(raw.status, 200)
        assert.equal(raw.data?.id, sent.id)
        assert.equal(raw.data?.channel_id, channelId)
        assert.equal(raw.data?.author?.id, botId)
        assert.equal(raw.data?.content, richMarker)
        assert.equal(raw.data?.embeds?.[0]?.title, embedTitle)
        assert.equal(raw.data?.attachments?.length, 1)
        assert.equal(raw.data?.attachments?.[0]?.filename, "projection.txt")
        assert.ok(raw.data?.attachments?.[0]?.size > 0)
        assertSelected(sent, sent.id, richMarker)
        await waitForCondition(() => observed.has(sent.id), "Selected message gateway deadline")
        assertSelected(observed.get(sent.id), sent.id, richMarker)
        const collected = await collector.wait()
        assert.equal(collected.reason, "limit")
        assert.equal(collected.messages.length, 1)
        assertSelected(collected.messages[0], sent.id, richMarker)
        report(stage)
    } finally {
        try {
            if (collector) await collector.close()
        } finally {
            await ops.close(subscription)
        }
    }

    stage = "selected_fields_fetch_history_cache_and_policy"
    assertSelected(await ops.fetch(sent), sent.id, richMarker)
    assertSelected(
        (await ops.history()).find((message) => message.id === sent.id),
        sent.id,
        richMarker,
    )
    assertSelected(
        (await ops.iterateHistory()).find((message) => message.id === sent.id),
        sent.id,
        richMarker,
    )
    // The other lane can delete a channel of its own just now. Without a channel cache the client then drops this community's
    // messages, since it can't tell which of them were in a thread of that channel. A second read has to bring this one back
    if ((await ops.get(sent)) === undefined) await ops.fetch(sent)
    assertSelected(await ops.get(sent), sent.id, richMarker)
    const policy = fieldPolicyObservations.filter((observation) => observation.id === sent.id)
    assert.ok(policy.length > 0)
    assert.ok(
        policy.every(
            (observation) =>
                observation.frozen &&
                observation.keys.includes("embeds") &&
                observation.keys.every((key) => allowedKeys.has(key)),
        ),
    )
    report(stage)

    stage = "selected_fields_reply_reference_and_edit"
    const replyContent = `${marker}-reply`
    const reply = await ops.reply(sent, { content: replyContent, allowedMentions: {} })
    assertSelected(reply, reply.id, replyContent, false)
    assert.equal(reply.messageReference?.id, sent.id)
    const rawReply = await api("GET", `/channels/${channelId}/messages/${reply.id}`)
    assert.equal(rawReply.status, 200)
    assert.equal(rawReply.data?.channel_id, channelId)
    assert.equal(rawReply.data?.author?.id, botId)
    assert.equal(rawReply.data?.content, replyContent)
    assert.equal(rawReply.data?.message_reference?.message_id, sent.id)
    assert.equal(rawReply.data?.mention_everyone, false)
    assert.deepEqual(rawReply.data?.mentions, [])
    const editedContent = `${marker}-edited`
    assertSelected(await ops.edit(sent, { content: editedContent }), sent.id, editedContent)
    const rawEdited = await api("GET", `/channels/${channelId}/messages/${sent.id}`)
    assert.equal(rawEdited.status, 200)
    assert.equal(rawEdited.data?.content, editedContent)
    assert.equal(rawEdited.data?.attachments?.length, 1)
    assert.equal(rawEdited.data?.embeds?.[0]?.title, embedTitle)
    assertSelected(await ops.fetch(sent), sent.id, editedContent)
    report(stage)

    stage = "selected_fields_pin_fetch_and_iteration"
    try {
        await ops.pin(sent)
        const rawPinned = await api("GET", `/channels/${channelId}/messages/${sent.id}`)
        assert.equal(rawPinned.status, 200)
        assert.equal(rawPinned.data?.pinned, true)
        const fetched = await ops.fetch(sent)
        assertSelected(fetched, sent.id, editedContent)
        assert.equal(fetched.pinned, true)
        const page = await ops.pins()
        const listed = page.items.find((item) => item.message.id === sent.id)?.message
        assertSelected(listed, sent.id, editedContent)
        assert.equal(listed.pinned, true)
        const iterated = (await ops.iteratePins()).find((item) => item.message.id === sent.id)?.message
        assertSelected(iterated, sent.id, editedContent)
        assert.equal(iterated.pinned, true)
        report(stage)
    } finally {
        await ops.unpin(sent)
        const rawUnpinned = await api("GET", `/channels/${channelId}/messages/${sent.id}`)
        assert.equal(rawUnpinned.status, 200)
        assert.equal(rawUnpinned.data?.pinned, false)
    }
}

async function createOps(sdk, channelId) {
    const clientOptions =
        feature === "fields"
            ? {
                  token,
                  messageFields: Object.freeze(["embeds", "messageReference", "pinned"]),
                  cache: {
                      messages: {
                          maxEntries: 16,
                          maxBytes: 65_536,
                          maxAgeMs: (message) => {
                              if (message.channelId === channelId && message.author.id === botId)
                                  fieldPolicyObservations.push({
                                      id: message.id,
                                      keys: Object.keys(message),
                                      frozen: Object.isFrozen(message),
                                  })
                              return null
                          },
                      },
                  },
              }
            : { token }
    if (mode === "default") {
        client = sdk.createClient(clientOptions)
        return {
            connect: () => value(client.connect()),
            send: (input) => value(client.messages.send(channelId, input)),
            wait: (event, options) => value(client.waitFor(event, options)),
            create: async (options) => sdk.commands.create(options),
            register: async (router, command, options) => router.register(command, options),
            registerGroup: async (router, group, options) => router.registerGroup(group, options),
            parseQuoted: sdk.commands.parseQuoted,
            help: async (router, options) => router.help(options),
            attach: async (router) => router.attach(client),
            close: async (subscription) => {
                subscription.close()
                await value(subscription.waitForClose())
            },
            guard:
                (predicate) =>
                ({ message }) =>
                    predicate(message),
            execute: (handler) => (context) => handler(context),
            reject: (handler) => (context, rejection) => handler(context, rejection),
            unmatched: (handler) => (context, outcome) => handler(context, outcome),
            reply: (message, input) => value(client.messages.reply(message, input)),
            observe: async (handler) => client.on("messageCreate", handler),
            fetch: (message) =>
                value(client.messages.fetch(message, { timeoutMs: readTimeoutMs, signal: operationDeadline.signal })),
            get: async (message) => client.messages.get(message),
            history: () =>
                value(
                    client.messages.fetchHistory(
                        channelId,
                        { limit: 10 },
                        { timeoutMs: readTimeoutMs, signal: operationDeadline.signal },
                    ),
                ),
            iterateHistory: async () => {
                const messages = []
                for await (const result of client.messages.iterateHistory(
                    channelId,
                    { maxItems: 10, pageSize: 10, maxPages: 2 },
                    { timeoutMs: readTimeoutMs, signal: operationDeadline.signal },
                ))
                    messages.push(await value(Promise.resolve(result)))
                return messages
            },
            edit: (message, input) =>
                value(
                    client.messages.edit(message, input, {
                        timeoutMs: readTimeoutMs,
                        signal: operationDeadline.signal,
                    }),
                ),
            pin: (message) =>
                value(client.messages.pin(message, { timeoutMs: readTimeoutMs, signal: operationDeadline.signal })),
            unpin: (message) =>
                value(client.messages.unpin(message, { timeoutMs: readTimeoutMs, signal: operationDeadline.signal })),
            pins: () =>
                value(
                    client.messages.fetchPins(
                        channelId,
                        { limit: 10 },
                        { timeoutMs: readTimeoutMs, signal: operationDeadline.signal },
                    ),
                ),
            iteratePins: async () => {
                const pins = []
                for await (const result of client.messages.iteratePins(
                    channelId,
                    { maxItems: 10, pageSize: 10, maxPages: 1 },
                    { timeoutMs: readTimeoutMs, signal: operationDeadline.signal },
                ))
                    pins.push(await value(Promise.resolve(result)))
                return pins
            },
            collect: async (options) => {
                const collector = client.messages.collect(channelId, options)
                return {
                    wait: () => value(collector.result()),
                    close: async () => {
                        collector.close()
                        await value(collector.result())
                    },
                }
            },
            cooldowns: async (claims) => {
                const store = sdk.commands.memoryCooldowns({ maxEntries: 4 })
                return {
                    store: {
                        claim(input) {
                            const claim = store.claim(input)
                            claims.push(claim)
                            return claim
                        },
                    },
                }
            },
            assertCancelled: (pending) =>
                assert.rejects(
                    () => pending,
                    (error) => error?._tag === "CancelledError",
                ),
        }
    }
    scope = Scope.makeUnsafe()
    client = await Effect.runPromise(sdk.createClient(clientOptions).pipe(Scope.provide(scope)))
    return {
        connect: () => value(client.connect()),
        send: (input) => value(client.messages.send(channelId, input)),
        wait: (event, options) => {
            const { signal, ...nativeOptions } = options
            const operation = client.waitFor(event, nativeOptions)
            return signal === undefined ? value(operation) : Effect.runPromiseExit(operation, { signal })
        },
        create: async (options) => sdk.commands.create(options),
        register: async (router, command, options) => router.register(command, options),
        registerGroup: async (router, group, options) => router.registerGroup(group, options),
        parseQuoted: sdk.commands.parseQuoted,
        help: async (router, options) => router.help(options),
        attach: (router) => value(router.attach(client).pipe(Scope.provide(scope))),
        close: (subscription) =>
            value(
                Effect.gen(function* () {
                    yield* subscription.close()
                    yield* subscription.waitForClose()
                }),
            ),
        guard:
            (predicate) =>
            ({ message }) =>
                Effect.sync(() => predicate(message)),
        execute: (handler) => (context) => Effect.promise(() => handler(context)),
        reject: (handler) => (context, rejection) => Effect.promise(() => handler(context, rejection)),
        unmatched: (handler) => (context, outcome) => Effect.promise(() => handler(context, outcome)),
        reply: (message, input) => value(client.messages.reply(message, input)),
        observe: (handler) =>
            value(
                client.on("messageCreate", (message) => Effect.sync(() => handler(message))).pipe(Scope.provide(scope)),
            ),
        fetch: (message) =>
            value(client.messages.fetch(message, { timeoutMs: readTimeoutMs }), operationDeadline.signal),
        get: (message) => value(client.messages.get(message)),
        history: () =>
            value(
                client.messages.fetchHistory(channelId, { limit: 10 }, { timeoutMs: readTimeoutMs }),
                operationDeadline.signal,
            ),
        iterateHistory: () =>
            value(
                client.messages
                    .iterateHistory(
                        channelId,
                        { maxItems: 10, pageSize: 10, maxPages: 2 },
                        { timeoutMs: readTimeoutMs },
                    )
                    .pipe(Stream.runCollect),
                operationDeadline.signal,
            ),
        edit: (message, input) =>
            value(client.messages.edit(message, input, { timeoutMs: readTimeoutMs }), operationDeadline.signal),
        pin: (message) => value(client.messages.pin(message, { timeoutMs: readTimeoutMs }), operationDeadline.signal),
        unpin: (message) =>
            value(client.messages.unpin(message, { timeoutMs: readTimeoutMs }), operationDeadline.signal),
        pins: () =>
            value(
                client.messages.fetchPins(channelId, { limit: 10 }, { timeoutMs: readTimeoutMs }),
                operationDeadline.signal,
            ),
        iteratePins: () =>
            value(
                client.messages
                    .iteratePins(channelId, { maxItems: 10, pageSize: 10, maxPages: 1 }, { timeoutMs: readTimeoutMs })
                    .pipe(Stream.runCollect),
                operationDeadline.signal,
            ),
        collect: async (options) => {
            const collector = await value(client.messages.collect(channelId, options).pipe(Scope.provide(scope)))
            return {
                wait: () => value(collector.result()),
                close: () => value(collector.close().pipe(Effect.andThen(collector.result()))),
            }
        },
        cooldowns: async (claims) => {
            const store = sdk.commands.memoryCooldowns({ maxEntries: 4 })
            return {
                store: {
                    claim: (input) =>
                        store.claim(input).pipe(Effect.tap((claim) => Effect.sync(() => claims.push(claim)))),
                },
            }
        },
        assertCancelled: async (pending) => {
            const exit = await pending
            assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        },
    }
}

try {
    stage = "sandbox_lock"
    lock = acquireLock()

    const sandbox = loadSandboxEnvironment()
    token = sandbox.token
    guildId = sandbox.guildId

    stage = "sandbox_identity"
    botId = await sandboxBotId(async (path) => (await api("GET", path)).data, sandbox)
    const membership = await api("GET", `/guilds/${guildId}/members/${botId}`)
    assert.equal(membership.status, 200)
    assert.equal(membership.data?.user?.id, botId)
    verified = true
    report(stage)

    stage = "recover_prior_test_channel"
    if (journalFile.exists()) {
        journal = journalFile.read()
        await cleanup()
        recoveredOnly()
        report("recovery_only")
    } else {
        const marker = `fluxerly-command-conveniences-${randomUUID().replaceAll("-", "")}`
        journal = {
            guildId,
            botId,
            marker,
            channel: { name: marker, type: 0, phase: "planned" },
        }
        journalFile.create(journal)
        stage = "create_test_owned_channel"
        const channel = await createOwnedChannel()
        report(stage)
        const sdk = await import(mode === "default" ? "@neontechspace/fluxerly" : "@neontechspace/fluxerly/effect")
        const ops = await createOps(sdk, channel.id)
        await ops.connect()
        if (feature === "waits") {
            await verifyWaits(ops, channel.id)
            report("waits_complete")
        } else if (feature === "arguments") {
            await verifyArguments(ops, channel.id)
            report("arguments_complete")
        } else if (feature === "groups") {
            await verifyGroups(ops, channel.id)
            report("groups_complete")
        } else if (feature === "fields") {
            await verifyFields(ops, channel.id)
            report("fields_complete")
        } else {
            await verifyHelp(ops, channel.id)
            report("help_complete")
        }
    }
} catch (error) {
    // Never print assertions, configured identities, message bodies, raw failures or credentials
    console.error(
        JSON.stringify({
            mode,
            feature,
            stage,
            passed: false,
            tag: error?._tag ?? error?.name ?? "Error",
            ...safeFailure(error),
            ...(typeof error?.reason === "string" ? { reason: error.reason } : {}),
            ...(journal ? { journalRetained: true } : {}),
        }),
    )
    process.exitCode = 1
} finally {
    const failedStages = {
        client_shutdown: "client_cleanup",
        scope_close: "scope_cleanup",
        cleanup: "resource_cleanup",
        sandbox_lock: "lock_cleanup",
    }
    // Keep the journal, lock and deadlines if a failed owned finalizer may have left a writer alive
    const quiescent = await finalizeOwned({
        writers: [
            client && ["client_shutdown", () => value(client.shutdown())],
            scope && ["scope_close", () => Effect.runPromise(Scope.close(scope, Exit.void))],
        ],
        cleanup,
        lock,
        watchdog,
        onFailure: (finalizer) => {
            console.error(
                JSON.stringify({
                    mode,
                    feature,
                    stage: failedStages[finalizer],
                    passed: false,
                    ...(finalizer === "cleanup" ? { journalRetained: true } : {}),
                }),
            )
            process.exitCode = 1
        },
    })
    if (quiescent) clearTimeout(deadlineTimer)
}
