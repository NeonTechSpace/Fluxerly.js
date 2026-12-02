import assert from "node:assert/strict"
import { test } from "node:test"
import {
    countMatchedCodeTokens,
    evaluateCodeQuery,
    formatCodeHitChips,
    type CodeEntryMeta,
} from "../src/lib/codes-matcher.ts"

const operationReasons = ["input", "busy", "notFound", "rejected", "network", "response", "timeout", "rateLimit"]

const entries: CodeEntryMeta[] = [
    {
        id: "error-guild-reason",
        kind: "error",
        code: "guild.<reason>",
        errorClass: "GuildOperationError",
        values: operationReasons,
        allReasons: true,
        text: "guild.<reason> guildoperationerror a guild request failed",
    },
    {
        id: "error-message-reason",
        kind: "error",
        code: "message.<reason>",
        errorClass: "MessageOperationError",
        values: operationReasons,
        allReasons: true,
        text: "message.<reason> messageoperationerror a message request failed",
    },
    {
        id: "error-message-send-reason",
        kind: "error",
        code: "message.send.<reason>",
        errorClass: "MessageError",
        values: ["input", "busy", "rejected", "network", "response", "timeout", "rateLimit"],
        allReasons: false,
        text: "message.send.<reason> messageerror a message send failed",
    },
    {
        id: "error-connection-phase-reason",
        kind: "error",
        code: "connection.<phase>.<reason>",
        errorClass: "ConnectionError",
        text: "connection.<phase>.<reason> connectionerror instance discovery or gateway connection failed",
    },
    {
        id: "error-connection-timeout",
        kind: "error",
        code: "connection.timeout",
        errorClass: "ConnectionTimeoutError",
        text: "connection.timeout connectiontimeouterror connection to fluxer timed out",
    },
    {
        id: "error-supervisor-ipc-reason",
        kind: "error",
        code: "supervisor.ipc.<reason>",
        errorClass: "SupervisorIpcError",
        values: ["input", "notOwned", "notReady", "payloadTooLarge", "timeout", "disconnected", "handlerFailed"],
        allReasons: false,
        text: "supervisor.ipc.<reason> supervisoripcerror inter-process request failed",
    },
    {
        id: "error-events-overflow",
        kind: "error",
        code: "events.overflow",
        errorClass: "EventOverflowError",
        text: "events.overflow eventoverflowerror subscription queue exceeded its limit",
    },
    {
        id: "error-rest-reason",
        kind: "error",
        code: "rest.<reason>",
        errorClass: "RestRequestError",
        values: operationReasons,
        allReasons: true,
        text: "rest.<reason> restrequesterror a raw rest request failed",
    },
    {
        id: "error-supervisor-reason",
        kind: "error",
        code: "supervisor.<reason>",
        errorClass: "SupervisorError",
        values: ["closed", "spawn", "protocol", "restartLimit", "startupTimeout", "shardCount"],
        allReasons: false,
        text: "supervisor.<reason> supervisorerror the shard supervisor failed",
    },
    {
        id: "reason-busy",
        kind: "reason",
        code: "busy",
        text: "busy too many requests were already pending",
    },
    {
        id: "reason-rejected",
        kind: "reason",
        code: "rejected",
        text: "rejected fluxer refused the request",
    },
    {
        id: "reason-timeout",
        kind: "reason",
        code: "timeout",
        text: "timeout the operation did not finish within its timeoutms",
    },
    {
        id: "log-commands-failed",
        kind: "log",
        code: "commands.failed",
        text: "commands.failed debug error a command threw or failed",
    },
    {
        id: "log-events-overflow",
        kind: "log",
        code: "events.overflow",
        text: "events.overflow debug warn error subscription queue exceeded its limit",
    },
    {
        id: "log-ratelimit-queueheld",
        kind: "log",
        code: "ratelimit.queueHeld",
        text: "ratelimit.queueheld warn queued requests waited for a rate limit",
    },
    {
        id: "log-rest-busy",
        kind: "log",
        code: "rest.busy",
        text: "rest.busy warn rest queue was full",
    },
    {
        id: "log-rest-rejected",
        kind: "log",
        code: "rest.rejected",
        text: "rest.rejected warn fluxer rejected a request with http 401 or 403",
    },
    {
        id: "log-supervisor-spawn",
        kind: "log",
        code: "supervisor.spawn",
        text: "supervisor.spawn info the supervisor started a child process",
    },
    {
        id: "log-supervisor-startuptimeout",
        kind: "log",
        code: "supervisor.startupTimeout",
        text: "supervisor.startuptimeout error child did not become ready within startuptimeoutms",
    },
]

test("matches concrete error-family codes to their templates and surfaces shared operation reasons", () => {
    const plan = evaluateCodeQuery("guild.rejected", entries)
    assert.equal(plan.mode, "extracted")
    assert.deepEqual(plan.hits, [
        {
            entryId: "error-guild-reason",
            kind: "error",
            matchedToken: "guild.rejected",
            templateCode: "guild.<reason>",
            extractedValue: "rejected",
        },
    ])
    assert.deepEqual([...plan.visibleIds].sort(), ["error-guild-reason", "reason-rejected"])
    assert.deepEqual([...(plan.highlightedValues.get("error-guild-reason") ?? [])], ["rejected"])
})

test("extracts both log codes and nested error codes from pasted JSON log records", () => {
    const jsonLog = JSON.stringify({
        time: "2026-12-01T08:00:00.000Z",
        level: "error",
        category: "commands",
        code: "commands.failed",
        message: "Command failed",
        error: {
            name: "SupervisorIpcError",
            code: "supervisor.ipc.timeout",
            reason: "timeout",
        },
    })
    const plan = evaluateCodeQuery(jsonLog, entries)
    assert.equal(plan.mode, "extracted")
    assert.deepEqual(
        plan.hits.map((hit) => `${hit.matchedToken}->${hit.templateCode}`),
        ["commands.failed->commands.failed", "supervisor.ipc.timeout->supervisor.ipc.<reason>"],
    )
    assert.equal(plan.visibleIds.has("log-commands-failed"), true)
    assert.equal(plan.visibleIds.has("error-supervisor-ipc-reason"), true)
    assert.deepEqual([...(plan.highlightedValues.get("error-supervisor-ipc-reason") ?? [])], ["timeout"])
})

test("keeps two-segment and three-segment families distinct and ignores ordinary property chains", () => {
    const sendPlan = evaluateCodeQuery("MessageError [message.send.rateLimit]: slow down at message.content", entries)
    assert.equal(sendPlan.mode, "extracted")
    assert.deepEqual(
        sendPlan.hits.map((hit) => hit.entryId),
        ["error-message-send-reason"],
    )
    assert.equal(sendPlan.visibleIds.has("error-message-reason"), false)

    const connPlan = evaluateCodeQuery("2026-12-01 WARN [connection.gateway.closed] close 4000", entries)
    assert.equal(connPlan.mode, "extracted")
    assert.deepEqual(
        connPlan.hits.map((hit) => hit.entryId),
        ["error-connection-phase-reason"],
    )

    const exactConn = evaluateCodeQuery("connection.timeout", entries)
    assert.equal(exactConn.mode, "extracted")
    assert.deepEqual(
        exactConn.hits.map((hit) => hit.entryId),
        ["error-connection-timeout"],
    )
})

test("falls back to error class names from stack traces and keyword filtering for plain words", () => {
    const stackPlan = evaluateCodeQuery("GuildOperationError: Missing Permissions\n  at bot.ts:12:4", entries)
    assert.equal(stackPlan.mode, "extracted")
    assert.deepEqual(
        stackPlan.hits.map((hit) => hit.entryId),
        ["error-guild-reason"],
    )

    const keywordPlan = evaluateCodeQuery("rate limit", entries)
    assert.equal(keywordPlan.mode, "keyword")
    assert.deepEqual([...keywordPlan.visibleIds], ["log-ratelimit-queueheld"])

    const filteredPlan = evaluateCodeQuery("", entries, "log")
    assert.equal(filteredPlan.mode, "idle")
    assert.deepEqual([...filteredPlan.visibleIds].sort(), [
        "log-commands-failed",
        "log-events-overflow",
        "log-ratelimit-queueheld",
        "log-rest-busy",
        "log-rest-rejected",
        "log-supervisor-spawn",
        "log-supervisor-startuptimeout",
    ])
})

test("matches all duplicate exact codes and surfaces template error entries alongside exact log codes", () => {
    const overflowPlan = evaluateCodeQuery("events.overflow", entries)
    assert.equal(overflowPlan.mode, "extracted")
    assert.deepEqual(
        overflowPlan.hits.map((hit) => hit.entryId),
        ["error-events-overflow", "log-events-overflow"],
    )
    assert.deepEqual([...overflowPlan.visibleIds].sort(), ["error-events-overflow", "log-events-overflow"])

    const restRejected = evaluateCodeQuery("rest.rejected", entries)
    assert.equal(restRejected.mode, "extracted")
    assert.deepEqual(
        restRejected.hits.map((hit) => `${hit.entryId}:${hit.templateCode}`),
        ["log-rest-rejected:rest.rejected", "error-rest-reason:rest.<reason>"],
    )
    assert.deepEqual([...restRejected.visibleIds].sort(), ["error-rest-reason", "log-rest-rejected", "reason-rejected"])
    assert.deepEqual([...(restRejected.highlightedValues.get("error-rest-reason") ?? [])], ["rejected"])

    const restBusy = evaluateCodeQuery("rest.busy", entries)
    assert.equal(restBusy.mode, "extracted")
    assert.deepEqual([...restBusy.visibleIds].sort(), ["error-rest-reason", "log-rest-busy", "reason-busy"])

    const supervisorSpawn = evaluateCodeQuery("supervisor.spawn", entries)
    assert.equal(supervisorSpawn.mode, "extracted")
    assert.deepEqual([...supervisorSpawn.visibleIds].sort(), ["error-supervisor-reason", "log-supervisor-spawn"])
    assert.deepEqual([...(supervisorSpawn.highlightedValues.get("error-supervisor-reason") ?? [])], ["spawn"])

    const supervisorTimeout = evaluateCodeQuery("supervisor.startupTimeout", entries)
    assert.equal(supervisorTimeout.mode, "extracted")
    assert.deepEqual(
        [...supervisorTimeout.visibleIds].sort(),
        ["error-supervisor-reason", "log-supervisor-startuptimeout"],
    )
    assert.deepEqual([...(supervisorTimeout.highlightedValues.get("error-supervisor-reason") ?? [])], ["startupTimeout"])
})

test("respects active kindFilter so matched hits never link to hidden entries", () => {
    const logOnlyGuild = evaluateCodeQuery("guild.rejected", entries, "log")
    assert.equal(logOnlyGuild.mode, "keyword")
    assert.deepEqual(logOnlyGuild.hits, [])
    assert.equal(logOnlyGuild.visibleIds.size, 0)

    const reasonOnlyGuild = evaluateCodeQuery("guild.rejected", entries, "reason")
    assert.equal(reasonOnlyGuild.mode, "extracted")
    assert.deepEqual(reasonOnlyGuild.hits, [
        {
            entryId: "reason-rejected",
            kind: "reason",
            matchedToken: "guild.rejected",
            templateCode: "rejected",
            extractedValue: "rejected",
        },
    ])
    assert.deepEqual([...reasonOnlyGuild.visibleIds], ["reason-rejected"])
    for (const hit of reasonOnlyGuild.hits) {
        assert.equal(reasonOnlyGuild.visibleIds.has(hit.entryId), true)
    }

    const logOnlyOverflow = evaluateCodeQuery("events.overflow", entries, "log")
    assert.equal(logOnlyOverflow.mode, "extracted")
    assert.deepEqual(
        logOnlyOverflow.hits.map((hit) => hit.entryId),
        ["log-events-overflow"],
    )
    assert.deepEqual([...logOnlyOverflow.visibleIds], ["log-events-overflow"])

    const logOnlyStack = evaluateCodeQuery("GuildOperationError: Missing Permissions", entries, "log")
    assert.equal(logOnlyStack.mode, "keyword")
    assert.deepEqual(logOnlyStack.hits, [])
    assert.equal(logOnlyStack.visibleIds.size, 0)
})

test("extracts codes followed by sentence punctuation and uppercase code tokens", () => {
    const sentenceEnd = evaluateCodeQuery("Failed with guild.rejected.", entries)
    assert.equal(sentenceEnd.mode, "extracted")
    assert.deepEqual(
        sentenceEnd.hits.map((hit) => hit.entryId),
        ["error-guild-reason"],
    )
    assert.deepEqual([...sentenceEnd.visibleIds].sort(), ["error-guild-reason", "reason-rejected"])

    const sentenceMid = evaluateCodeQuery("Failed with guild.rejected. Check permissions next", entries)
    assert.equal(sentenceMid.mode, "extracted")
    assert.deepEqual(
        sentenceMid.hits.map((hit) => hit.entryId),
        ["error-guild-reason"],
    )

    const uppercasePlain = evaluateCodeQuery("GUILD.REJECTED", entries)
    assert.equal(uppercasePlain.mode, "extracted")
    assert.deepEqual(uppercasePlain.hits, [
        {
            entryId: "error-guild-reason",
            kind: "error",
            matchedToken: "GUILD.REJECTED",
            templateCode: "guild.<reason>",
            extractedValue: "rejected",
        },
    ])
    assert.deepEqual([...uppercasePlain.visibleIds].sort(), ["error-guild-reason", "reason-rejected"])

    const uppercaseBracketed = evaluateCodeQuery("ERROR [REST.REJECTED] HTTP 403", entries)
    assert.equal(uppercaseBracketed.mode, "extracted")
    assert.deepEqual(
        uppercaseBracketed.hits.map((hit) => hit.entryId),
        ["log-rest-rejected", "error-rest-reason"],
    )
    assert.deepEqual(
        [...uppercaseBracketed.visibleIds].sort(),
        ["error-rest-reason", "log-rest-rejected", "reason-rejected"],
    )
})

test("extracts angle-bracketed concrete codes without breaking template tokens and disambiguates duplicate chips", () => {
    const angleConcrete = evaluateCodeQuery("Error <guild.rejected> while loading guild", entries)
    assert.equal(angleConcrete.mode, "extracted")
    assert.deepEqual(angleConcrete.hits, [
        {
            entryId: "error-guild-reason",
            kind: "error",
            matchedToken: "guild.rejected",
            templateCode: "guild.<reason>",
            extractedValue: "rejected",
        },
    ])
    assert.deepEqual([...angleConcrete.visibleIds].sort(), ["error-guild-reason", "reason-rejected"])

    const templateToken = evaluateCodeQuery("guild.<reason>", entries)
    assert.equal(templateToken.mode, "extracted")
    assert.deepEqual(
        templateToken.hits.map((hit) => hit.entryId),
        ["error-guild-reason"],
    )

    const multiTemplate = evaluateCodeQuery("connection.<phase>.<reason>", entries)
    assert.equal(multiTemplate.mode, "extracted")
    assert.deepEqual(
        multiTemplate.hits.map((hit) => hit.entryId),
        ["error-connection-phase-reason"],
    )

    const overflowPlan = evaluateCodeQuery("events.overflow", entries)
    assert.equal(countMatchedCodeTokens(overflowPlan.hits), 1)
    assert.deepEqual(formatCodeHitChips(overflowPlan.hits), [
        {
            entryId: "error-events-overflow",
            label: "events.overflow (error)",
            ariaLabel: "events.overflow (error) entry",
        },
        {
            entryId: "log-events-overflow",
            label: "events.overflow (log)",
            ariaLabel: "events.overflow (log) entry",
        },
    ])

    const restPlan = evaluateCodeQuery("rest.rejected", entries)
    assert.equal(countMatchedCodeTokens(restPlan.hits), 1)
    assert.deepEqual(formatCodeHitChips(restPlan.hits), [
        {
            entryId: "log-rest-rejected",
            label: "rest.rejected",
            ariaLabel: "rest.rejected",
        },
        {
            entryId: "error-rest-reason",
            label: "rest.rejected -> rest.<reason>",
            ariaLabel: "rest.rejected -> rest.<reason>",
        },
    ])
})
