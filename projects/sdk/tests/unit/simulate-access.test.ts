import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { expect, test } from "vitest"
import { Permissions } from "../../src/guilds.js"
import { runSimulateCommand, type SimulateEnvironment } from "../../src/internal/simulate-command.js"
import { captureCliStreams, sdkRoot, useTempDirs } from "../support/cli-harness.js"

const temporary = useTempDirs("fluxerly-simulate-access-")

type Report = Parameters<NonNullable<SimulateEnvironment["onReport"]>>[0]

async function simulate(dir: string, lines: string[], expectedCode = 0, flags: string[] = []) {
    const streams = captureCliStreams()
    writeFileSync(join(dir, "script.sim"), lines.join("\n"))
    let received: Report | undefined
    const code = await runSimulateCommand(["--json", "--strict", "--script", "script.sim", ...flags], {
        ...streams,
        project: dir,
        env: {},
        onReport: (result) => {
            received = result
        },
    })
    expect(code, JSON.stringify(received)).toBe(expectedCode)
    expect(streams.stdout()).toBe("")
    expect(received).toBeDefined()
    return received!
}

const pingBot = `export const bot = {
    commands: { prefix:"!", commands:{ ping:{execute:({reply})=>reply("Pong!")} } },
}`

test("selects visible channels by name and ID, rejects ambiguity and checks current send permissions", async () => {
    const dir = temporary()
    writeFileSync(
        join(dir, "bot.ts"),
        `${pingBot}
export const simulateWorld={
    channels:[
        {id:"21",name:"alpha"},
        {id:"22",name:"alpha"},
        {id:"23",name:"staff"},
        {id:"24",name:"voice",type:2},
    ],
    overwrites:[{id:"@everyone",type:"role",deny:${Permissions.SendMessages}n}],
}`,
    )
    const result = await simulate(
        dir,
        [
            ":persona member",
            ":channel #alpha",
            ":channel 22",
            "!ping",
            ":channel staff",
            "!ping",
            ":channel default",
            "!ping",
            ":channel 24",
        ],
        1,
    )
    expect(result.errors.map((error) => error.line)).toEqual([2, 8, 9])
    expect(result.steps[3]?.delivered).toMatchObject([{ content: "Pong!", channelId: "22" }])
    expect(result.steps[5]?.delivered).toMatchObject([{ content: "Pong!", channelId: "23" }])
    expect(result.steps[7]?.requests).toEqual([])
    expect(result.steps[8]?.channelId).toBe(result.steps[0]?.channelId)
})

test("infers only required bot permissions through local imports and reports effects and repeated reads without credentials", async () => {
    const dir = temporary()
    const secret = "testing-value-that-must-stay-private"
    writeFileSync(
        join(dir, "bot.ts"),
        `import { execute } from "./action.mjs"
export const bot = {
    token:"${secret}",
    commands: { prefix: "!", commands: { open: { execute } } },
}`,
    )
    writeFileSync(
        join(dir, "action.mjs"),
        `export async function execute({ client, message, reply }) {
    await client.channels.fetch(message.channelId)
    await client.channels.fetch(message.channelId)
    await client.channels.create(message.guildId, { name: "support", type: 0 })
    return reply("${secret}")
}`,
    )
    const result = await simulate(dir, ["!open", ":channel support"], 0, ["--export", "open.test.ts"])
    const bits = BigInt(result.permissions!.bits!)
    expect(result.permissions).toMatchObject({ source: "inferred", complete: true })
    expect(bits & Permissions.Administrator).toBe(0n)
    expect(bits & Permissions.ManageChannels).toBe(Permissions.ManageChannels)
    expect(result.steps[0]?.operations.map((operation) => operation.outcome)).toEqual([
        "success",
        "success",
        "success",
        "success",
    ])
    expect(result.steps[0]?.effects).toMatchObject([{ kind: "channel", data: { name: "support" } }, { kind: "reply" }])
    expect(result.steps[0]?.warnings).toMatchObject([{ kind: "duplicate_get", count: 2 }])
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(readFileSync(join(dir, "open.test.ts"), "utf8")).not.toContain(secret)
})

test("reports a missing capability instead of granting the inferred permission to a restricted bot", async () => {
    const dir = temporary()
    const preflight = pathToFileURL(join(sdkRoot, "src/preflight.ts")).href
    writeFileSync(
        join(dir, "bot.ts"),
        `import {defineCapabilities} from "${preflight}"
export const caps=defineCapabilities({basePermissions:["ViewChannel","SendMessages"]})
export const bot = {
    commands:{prefix:"!",commands:{open:{execute:({client,message})=>
        client.channels.create(message.guildId,{type:0,name:"support"})
    }}},
}`,
    )
    const result = await simulate(dir, ["!open"], 1)
    expect(result.permissions, JSON.stringify(result)).toMatchObject({ source: "capabilities", complete: false })
    expect(result.permissions!.warnings).not.toHaveLength(0)
    expect(result.steps[0]?.operations).toMatchObject([{ outcome: "rejected" }])
    expect(result.steps[0]?.effects).toMatchObject([{ kind: "failure", data: { status: 403 } }])
    expect(result.steps[0]?.capabilityViolations).toMatchObject([
        {
            missingPermissions: ["ManageChannels"],
            declaredBits: String(Permissions.ViewChannel | Permissions.SendMessages),
        },
    ])
    expect(() => JSON.stringify(result)).not.toThrow()
})

test("explicit fixtures override inference and disclose disabled enforcement after configuration", async () => {
    const dir = temporary()
    writeFileSync(
        join(dir, "bot.ts"),
        `${pingBot}
export function configureSimulate({createTestWorld}) {
    return createTestWorld({botPermissions:0n,enforcePermissions:false})
}`,
    )
    const result = await simulate(dir, ["!ping"])
    expect(result.permissions).toMatchObject({ source: "world", complete: false, bits: "0" })
    expect(result.permissions!.warnings).not.toHaveLength(0)
})

test("strict mode reports undeclared sends that succeed through the everyone role", async () => {
    const dir = temporary()
    writeFileSync(
        join(dir, "bot.ts"),
        `${pingBot}
export const simulateWorld = {botPermissions:0n,enforceCapabilities:{permissions:0n,mode:"record"}}
`,
    )
    const result = await simulate(dir, ["!ping"], 1)
    expect(result.summary).toMatchObject({ delivered: 1, capabilityViolations: 1, unexpectedFailures: 0 })
    expect(result.steps[0]!.capabilityViolations![0]!.missingPermissions).toContain("SendMessages")
})

test("strict mode rejects an unconfirmed write even if the command discards its result", async () => {
    const dir = temporary()
    writeFileSync(
        join(dir, "bot.ts"),
        `export const bot = {
    commands:{prefix:"!",commands:{ping:{execute:async({reply})=>{await reply("Pong!")}}}},
}
export function configureSimulate(){
    return {rest(rest){rest.respondOnce("POST /channels/:id/messages",{status:200,body:{}})}}
}`,
    )
    const result = await simulate(dir, ["!ping"], 1)
    expect(result.summary).toMatchObject({ attempts: 1, delivered: 0, unconfirmedWrites: 1, unexpectedFailures: 0 })
    expect(result.steps[0]!.effects).toMatchObject([{ kind: "failure", data: { status: 200, outcome: "unknown" } }])
})

test("advancing the clock ends a member's timeout and a later timeout takes effect anew", async () => {
    const dir = temporary()
    writeFileSync(
        join(dir, "bot.ts"),
        `let member
export const bot = {
    commands:{prefix:"!",commands:{
        ping:{execute:({reply})=>reply("Pong!")},
        mute:{execute:({client})=>client.members.timeout(member, 60000)},
    }},
}
export function configureSimulate({world}) {
    member={guildId:world.guild.id,userId:world.personas.member.user.id}
}`,
    )
    const result = await simulate(
        dir,
        [
            "!mute",
            ":persona member",
            "!ping",
            ":react 100 ✅",
            ":clock +1m",
            "!ping",
            ":persona owner",
            "!mute",
            ":persona member",
            "!ping",
        ],
        1,
    )
    expect(
        result.errors.map((error) => error.line),
        JSON.stringify(result),
    ).toEqual([3, 4, 10])
    expect(result.steps[5]?.delivered).toMatchObject([{ content: "Pong!" }])
})

test("strict mode includes setup commands before the script begins", async () => {
    const dir = temporary()
    writeFileSync(
        join(dir, "bot.ts"),
        `export const simulateWorld={
    channels:[{id:"21",name:"setup"}],
    botPermissions:0n,enforceCapabilities:{permissions:0n,mode:"record"}
}
export const bot={setup:async(client)=>{await client.messages.send("21","Starting up")}}
`,
    )
    const result = await simulate(dir, [":world"], 1)
    expect(result.summary.capabilityViolations).toBe(1)
})

test("reactions require a visible existing channel and permission to add them", async () => {
    const dir = temporary()
    writeFileSync(
        join(dir, "bot.ts"),
        `export const simulateWorld={
    channels:[{id:"21",name:"temporary"}],
    overwrites:[{id:"@everyone",type:"role",deny:${Permissions.AddReactions}n}],
    botPermissions:${Permissions.ManageChannels}n,
}
export const bot = {
    commands:{prefix:"!",commands:{
        ping:{execute:({reply})=>reply("Pong!")},
        close:{execute:({client,message})=>client.channels.delete(message.channelId)},
    }},
}`,
    )
    const result = await simulate(
        dir,
        [
            ":persona member",
            "!ping",
            ":react last 👍",
            ":channel temporary",
            "!ping",
            ":react last 👍",
            "!close",
            ":react last 👍",
        ],
        1,
    )
    expect(
        result.errors.map((error) => error.line),
        JSON.stringify(result),
    ).toEqual([3, 8])
})

test("an expected server failure can still leave the outcome of a send unknown", async () => {
    const dir = temporary()
    writeFileSync(join(dir, "bot.ts"), pingBot)
    const result = await simulate(dir, [":fault 500", "!ping"], 1)
    expect(result.summary).toMatchObject({
        delivered: 0,
        expectedFailures: 1,
        unexpectedFailures: 0,
        unconfirmedWrites: 1,
    })
})
