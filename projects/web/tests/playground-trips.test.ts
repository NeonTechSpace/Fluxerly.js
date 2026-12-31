import assert from "node:assert/strict"
import { test } from "node:test"
import { typescriptLanguage } from "@codemirror/lang-javascript"
import { closeTrip, freshLogs, groupByTrip, openTrip, shortPath, tellingLine, tripAt } from "../src/islands/playground-trips.ts"
import { handlerSpan, refusedArgument } from "../src/lib/playground-commands.ts"
import { narrowViewportQuery, tallChannelPct, tallQuery, wideTriPaneQuery } from "../src/lib/playground-layout.ts"
import { playgroundPresets } from "../src/islands/playground-presets.ts"

const line = (time: number, level = "info", requestId?: number) => ({
    time,
    level,
    category: "rest",
    code: `code_${time}`,
    message: `line ${time}`,
    ...(requestId === undefined ? {} : { requestId }),
})

test("new log lines are counted even after the sandbox drops its oldest ones", () => {
    const lines = [1, 2, 3, 4, 5].map((time) => line(time))
    assert.equal(freshLogs([], lines), 5)
    assert.equal(freshLogs(lines, lines), 0)
    assert.equal(freshLogs(lines.slice(0, 3), lines), 2)
    // The newest three of five, after two more arrived
    assert.equal(freshLogs(lines.slice(0, 3), lines.slice(2)), 2)
    assert.equal(freshLogs([line(90)], lines), 5)
})

test("a trip claims only what came between its message and its answer", () => {
    const sent = [{ index: 4, method: "POST", path: "/channels/1/messages", matched: true, faultInjected: false }]
    let trips = openTrip([], { id: 1, label: "!ping", request: 4, log: 10, console: 2 })
    assert.equal(tripAt(trips, "requests", 3), undefined)
    assert.equal(tripAt(trips, "requests", 40)?.id, 1, "everything new belongs to a trip still under way")
    trips = closeTrip(trips, 1, { failed: false, retried: true, request: 5, log: 12, console: 2, sent, lines: [line(1), line(2, "warn"), line(3)] })
    assert.equal(trips[0]?.state, "done")
    assert.equal(trips[0]?.line?.level, "warn")
    trips = openTrip(trips, { id: 2, label: "!help", request: 7, log: 12, console: 2 })
    assert.equal(tripAt(trips, "requests", 4)?.id, 1)
    assert.equal(tripAt(trips, "requests", 5), undefined, "a request sent between two messages belongs to neither")
    assert.equal(tripAt(trips, "logs", 11)?.id, 1)
    assert.equal(tripAt(trips, "logs", 12)?.id, 2)
    assert.equal(tripAt(trips, "console", 1), undefined)
    assert.equal(tellingLine([]), undefined)
})

test("messages of one trip stand together and others stand alone", () => {
    const groups = groupByTrip([{ id: 1 }, { id: 2 }, { id: 3, trip: 1 }, { id: 4, trip: 1 }, { id: 5, trip: 2 }])
    assert.deepEqual(
        groups.map((group) => group.items.map((item) => item.id)),
        [[1], [2], [3, 4], [5]],
    )
    assert.equal(new Set(groups.map((group) => group.key)).size, groups.length)
    assert.equal(shortPath("/channels/1456074443980800002/messages/1456074443980800003?limit=2"), "/channels/…/messages/…")
    assert.equal(shortPath("/channels/1/messages/2/reactions/%E2%9C%85/@me"), "/channels/1/messages/2/reactions/…/@me")
})

test("a refused word leads to its argument, in code the visitor changed too", () => {
    const code = `export default defineBot({ commands: { prefix: "!", commands: {
        warn: { arguments: { days: { type: "integer" }, reason: { type: "string", rest: true } }, execute: () => {} },
        ping: { execute: () => {} },
    } } })`
    const parts = (message: string, reply: string) => {
        const refused = refusedArgument(code, message, reply)
        return refused && [code.slice(refused.code.from, refused.code.to), refused.word && message.slice(refused.word.from, refused.word.to)]
    }
    assert.deepEqual(parts("!warn oops now", "Invalid days. Expected a whole number"), ["days", "oops"])
    assert.deepEqual(parts("!warn 2 be kind", "Invalid reason. Usage: !warn <days> <reason...>"), ["reason", "be kind"])
    assert.deepEqual(parts("!warn", "Missing days. Usage: !warn <days> <reason...>"), ["days", undefined])
    assert.equal(parts("!warn oops", "Warned"), undefined)
    assert.equal(parts("!ping oops", "Invalid days"), undefined)
    assert.equal(parts("warn oops", "Invalid days"), undefined)
})

test("a command is found where the code answers it, and nothing else is", () => {
    const preset = playgroundPresets[0]!
    const ping = handlerSpan(preset.code, { message: "!ping" })
    assert.ok(ping)
    assert.match(preset.code.slice(ping.from, ping.to), /^ping: \{[\s\S]*Pong![\s\S]*\}$/)
    const ban = handlerSpan(preset.code, { message: "!ban <@42> 7 spam" }, typescriptLanguage.parser.parse(preset.code).topNode)
    assert.ok(ban && preset.code.slice(ban.from).startsWith("ban:"))
    assert.equal(handlerSpan(preset.code, { message: "!missing" }), undefined)
    assert.equal(handlerSpan(preset.code, { message: "ping" }), undefined)
    assert.equal(handlerSpan("const unfinished = {", { message: "!ping" }), undefined)
    const events = 'export default defineBot({ events: { guildMemberAdd: () => {}, messageCreate: ({ reply }) => reply("Hi") } })'
    const joined = handlerSpan(events, { event: "guildMemberAdd" })
    assert.ok(joined && events.slice(joined.from, joined.to).startsWith("guildMemberAdd"))
    const heard = handlerSpan(events, { message: "hello" })
    assert.ok(heard && events.slice(heard.from, heard.to).startsWith("messageCreate"))
})

test("every screen gets at most one of the narrow and the tall layout, and two views side by side only with room for them", () => {
    const matches = (query: string, width: number, height: number) =>
        query.split(",").some((part) =>
            part.split(" and ").every((feature) => {
                const [, bound, name, value] = /\((min|max)-([a-z-]+): ([^)]+)\)/.exec(feature)!
                const [top, bottom = "1"] = value!.replace("px", "").split("/")
                const actual = name === "width" ? width : name === "height" ? height : width / height
                const limit = Number(top) / Number(bottom)
                return bound === "min" ? actual >= limit : actual <= limit
            }),
        )
    for (let width = 320; width <= 2600; width += 19) {
        for (let height = 300; height <= 2600; height += 23) {
            const narrow = matches(narrowViewportQuery, width, height)
            const tall = matches(tallQuery, width, height)
            assert.ok(!(narrow && tall), `${width}x${height} is both narrow and tall`)
            if (width < 740 || (width <= 1080 && height < 560)) assert.ok(narrow || tall, `${width}x${height} has no room for two views side by side`)
            if (narrow) assert.ok(!matches(wideTriPaneQuery, width, height), `${width}x${height} is narrow with three views`)
        }
    }
    // The inner screens of foldables show two views, held either way
    for (const [width, height] of [[640, 820], [690, 829], [701, 841], [768, 1076], [884, 1104]] as const) assert.ok(matches(tallQuery, width, height), `${width}x${height} stacks its two views`)
    for (const [width, height] of [[829, 690], [841, 701], [859, 800], [904, 580]] as const) assert.ok(!matches(tallQuery, width, height) && !matches(narrowViewportQuery, width, height), `${width}x${height} shows two views side by side`)
    assert.ok(matches(tallQuery, 820, 1180) && matches(narrowViewportQuery, 390, 844) && matches(wideTriPaneQuery, 1920, 1080))
    assert.equal(tallChannelPct(40, 30), 50)
})
