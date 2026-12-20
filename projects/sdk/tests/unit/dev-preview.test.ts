import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { expect, test } from "vitest"
import { runDevCommand, type DevServerInfo, type DevStateSnapshot } from "../../src/internal/dev-command.js"
import { captureCliStreams, sdkRoot, useTempDirs } from "../support/cli-harness.js"
import { fixtureHost } from "../support/loopback.js"

const temporaryDir = useTempDirs("fluxerly-dev-preview-")
const sdkSource = pathToFileURL(join(sdkRoot, "src/index.ts")).href

async function preview(project: string, entry = "bot.ts") {
    const streams = captureCliStreams()
    const ready = Promise.withResolvers<DevServerInfo>()
    const running = runDevCommand([entry, "--port", "0", "--no-open"], {
        ...streams,
        project,
        host: await fixtureHost(),
        onReady: ready.resolve,
        watchDebounceMs: 30,
        testingImportSpecifier: pathToFileURL(join(sdkRoot, "src/testing.ts")).href,
    })
    const info = await Promise.race([ready.promise, running])
    if (typeof info !== "object") throw new Error(streams.stderr())
    const request = (path: string, body?: unknown) =>
        fetch(
            info.url + "/api/" + path,
            body === undefined
                ? {}
                : {
                      method: "POST",
                      headers: { "content-type": "application/json", "x-fluxerly-dev-token": info.token },
                      body: JSON.stringify(body),
                  },
        )
    return {
        async action(path: string, body: unknown = {}) {
            const response = await request(path, body)
            const data = (await response.json()) as { state: DevStateSnapshot; error?: string; replyCount?: number }
            expect(response.status, data.error).toBe(200)
            return data
        },
        request,
        async state() {
            return (await (await request("state")).json()) as DevStateSnapshot
        },
        async replay() {
            const { source } = (await (await request("export")).json()) as { source: string }
            // Run the exported assertions against the current SDK sources, without requiring dist.
            const entry = join(project, "replay.ts")
            writeFileSync(
                entry,
                source.replace(
                    'import { test } from "node:test"',
                    "let replay; function test(_, run) { replay = run }",
                ) + "\nawait replay()\n",
            )
            await import(pathToFileURL(entry).href)
        },
        async [Symbol.asyncDispose]() {
            await info.close()
            await running
        },
    }
}

async function previewExample(name: string) {
    const dir = temporaryDir()
    writeFileSync(
        join(dir, "bot.ts"),
        readFileSync(join(sdkRoot, "examples", name, "bot.ts"), "utf8").replace(
            '"@neontechspace/fluxerly"',
            JSON.stringify(sdkSource),
        ),
    )
    return preview(dir)
}

test("the reaction roles starter grants and removes a role from the member in the preview", async () => {
    await using dev = await previewExample("reaction-roles")
    const { state: before } = await dev.action("persona", { persona: "member" })
    const message = before.messages.find((item) => item.kind === "bot")!
    expect(message?.reactions).toMatchObject([{ mine: false, byBot: true }])
    const target = { messageId: message.id, emoji: message.reactions[0]!.emoji }
    const roles = (state: DevStateSnapshot) => state.personas.find((p) => p.name === "member")!.roles
    const { state: granted } = await dev.action("react", target)
    expect(roles(granted)).toHaveLength(roles(before).length + 1)
    const { state: removed } = await dev.action("react", { ...target, action: "remove" })
    expect(roles(removed)).toEqual(roles(before))
    expect(removed.messages[0]?.reactions).toMatchObject([{ mine: false, byBot: true }])
    await dev.replay()
})

test("a private ticket appears only to intended personas, accepts replies, closes and replays", async () => {
    await using dev = await previewExample("tickets")
    const home = (await dev.action("persona", { persona: "member" })).state
    expect(home.world.botPermissions).toContain("ManageChannels")
    const { state: opened } = await dev.action("say", { content: "!ticket" })
    const ticket = opened.world.channels.find((c) => c.name.startsWith("ticket-"))
    expect(ticket, JSON.stringify(opened.failures)).toBeDefined()
    const channelId = ticket!.id
    expect(opened.replyChannels).toEqual([channelId])
    const { state: inside } = await dev.action("channel", { channelId })
    expect(inside.channelId).toBe(channelId)
    expect(inside.messages).toMatchObject([{ kind: "bot", channelId }])
    expect(inside.personas.find((p) => p.name === "outsider")?.canView).toBe(false)
    expect(inside.personas.find((p) => p.name === "moderator")?.canView).toBe(true)
    const { state: outside } = await dev.action("persona", { persona: "outsider" })
    expect(outside.world.channels.some((c) => c.id === channelId)).toBe(false)
    expect(outside.messages.some((m) => m.channelId === channelId)).toBe(false)
    expect((await dev.request("channel", { channelId })).status).toBe(400)
    expect((await dev.request("say", { channelId, content: "!close" })).status).toBe(400)
    await dev.action("persona", { persona: "member" })
    await dev.action("channel", { channelId })
    await dev.action("reload")
    const { state: closed } = await dev.action("say", { content: "!close" })
    expect(closed.channelId).toBe(home.channelId)
    expect(closed.world.channels.some((c) => c.id === channelId)).toBe(false)
    await dev.replay()
})

test("live chat shows edited replies and polls, omits deleted messages and still replays the original deliveries", async () => {
    const dir = temporaryDir()
    writeFileSync(
        join(dir, "bot.ts"),
        `
        export const simulateWorld = {channels:[{id:"20",name:"welcome"}]}
        export const bot = {
            events:{guildMemberAdd: async ({client,event}) => {
                const greeting = await client.messages.send("20", "Joining")
                if(greeting.isErr()) return greeting
                await client.messages.edit(greeting.value, "Welcome")
                const temporary = await client.messages.send("20", "Temporary")
                if (temporary.isErr()) return temporary
                await client.messages.delete(temporary.value)
                return client.messages.send("20",{poll:{question:"Choose a day",answers:[{text:"Friday"},{text:"Saturday"}]}})
            }},
        }
    `,
    )
    await using dev = await preview(dir)
    await dev.action("channel", { channelId: "20" })
    const { state } = await dev.action("emit", { type: "GUILD_MEMBER_ADD" })
    expect(state.messages, JSON.stringify(state.failures)).toMatchObject([
        { content: "Welcome", kind: "bot" },
        {
            poll: {
                question: "Choose a day",
                answers: [
                    { text: "Friday", count: 0 },
                    { text: "Saturday", count: 0 },
                ],
            },
        },
    ])
    expect(state.requests.map((r) => [r.method, r.responseStatus])).toEqual([
        ["POST", 200],
        ["PATCH", 200],
        ["POST", 200],
        ["DELETE", 204],
        ["POST", 200],
    ])
    const reaction = { messageId: state.messages[0]!.id, emoji: "👍" }
    const { state: added } = await dev.action("react", reaction)
    expect(added.messages[0]?.reactions).toMatchObject([{ count: 1, mine: true }])
    const { state: removed } = await dev.action("react", { ...reaction, action: "remove" })
    expect(removed.messages[0]?.reactions).toEqual([])
    await dev.replay()
})

test("watching a sibling helper updates the bot and refreshes changed fixture data", async () => {
    const dir = temporaryDir()
    // Vitest hands this entry to Node's native ESM resolver.
    mkdirSync(join(dir, "node_modules"))
    const entry = "node_modules/bot.mjs"
    writeFileSync(
        join(dir, entry),
        `import { label, guild } from "../helper.mjs"
        export const simulateWorld = {guild:{name:guild}}
        export const bot = {commands:{prefix:"!",commands:{ping:{execute:({reply})=>reply(label)}}}}`,
    )
    const write = (label: string, guild: string) =>
        writeFileSync(join(dir, "helper.mjs"), 'export const label="' + label + '", guild="' + guild + '"')
    write("first", "Old")
    await using dev = await preview(dir, entry)
    await dev.action("say", { content: "!ping" })
    write("second", "Old")
    await expect.poll(async () => (await dev.state()).reloadCount, { timeout: 3000 }).toBeGreaterThan(0)
    const { state: preserved } = await dev.action("say", { content: "!ping" })
    expect(preserved.messages.filter((m) => m.kind === "bot").map((m) => m.content)).toEqual(["first", "second"])
    write("third", "New")
    await expect.poll(async () => (await dev.state()).world.guildName, { timeout: 3000 }).toBe("New")
    const fresh = await dev.state()
    expect(fresh.messages.some((m) => m.kind === "bot")).toBe(false)
    expect(fresh.profiler.totalTurns).toBe(0)
    write("fourth", "Newest")
    const { state: reset } = await dev.action("reset")
    expect(reset.world.guildName).toBe("Newest")
    expect(reset.messages).toEqual([])
})

test("handled failures remain visible even after a successful reply", async () => {
    const dir = temporaryDir()
    writeFileSync(
        join(dir, "bot.ts"),
        `
        export const bot = {
            onError: () => undefined,
            commands:{prefix:"!",commands:{ping:{execute:async ({reply})=>{
                await reply("Pong")
                throw new Error("After delivery")
            }}}}
        }
    `,
    )
    await using dev = await preview(dir)
    const { state } = await dev.action("say", { content: "!ping" })
    expect(state.messages).toMatchObject([{ content: "!ping" }, { content: "Pong" }])
    expect(state.failures).toMatchObject([{ message: expect.stringContaining("After delivery") }])
    await expect(dev.replay()).rejects.toThrow(/After delivery/)
})

test("rejected sends show status and replay as a single injected failure", async () => {
    const dir = temporaryDir()
    writeFileSync(
        join(dir, "bot.ts"),
        `
        export const bot = { commands:{prefix:"!",commands:{ping:{execute:({reply})=>reply("Pong")}}} }
    `,
    )
    await using dev = await preview(dir)
    await dev.action("fault", { action: "403" })
    const { state, replyCount } = await dev.action("say", { content: "!ping" })
    expect(replyCount).toBe(0)
    expect(state.requests).toMatchObject([{ method: "POST", responseStatus: 403 }])
    expect(state.messages.some((m) => m.kind === "bot")).toBe(false)
    await dev.replay()
})
test("a timeout blocks messages and reactions until the simulated deadline", async () => {
    const dir = temporaryDir()
    writeFileSync(
        join(dir, "bot.ts"),
        `
        export const simulateWorld = {personas:{visitor:{member:{communication_disabled_until:new Date(5000).toISOString()}}}}
        export const bot = { commands:{prefix:"!",commands:{ping:{execute:({reply})=>reply("Pong")}}} }
    `,
    )
    await using dev = await preview(dir)
    const { state: initial } = await dev.action("say", { content: "!ping" })
    const target = initial.messages.find((m) => m.kind === "bot")!
    const { state: paused } = await dev.action("persona", { persona: "visitor" })
    expect(paused.canSend).toBe(false)
    expect(paused.canAddReaction).toBe(false)
    expect((await dev.request("say", { content: "!ping" })).status).toBe(400)
    expect((await dev.request("react", { messageId: target.id, emoji: "👍" })).status).toBe(400)
    const { state: resumed } = await dev.action("clock", { duration: "+5s" })
    expect(resumed.canSend).toBe(true)
    expect(resumed.canAddReaction).toBe(true)
    const { replyCount } = await dev.action("say", { content: "!ping" })
    expect(replyCount).toBe(1)
})
