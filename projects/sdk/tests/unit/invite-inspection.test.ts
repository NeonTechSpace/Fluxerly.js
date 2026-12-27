import { existsSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"
import { Permissions } from "../../src/guilds.js"
import { permissionBits } from "../../src/helpers.js"
import { starterSettings, starterBots } from "../../src/internal/starter-data.js"
import { inspectBotPermissions, runInvite } from "../../src/internal/invite-command.js"
import { captureCliStreams, sdkRoot, useTempDirs } from "../support/cli-harness.js"

const temporary = useTempDirs("fluxerly-invite-")
const base = Permissions.ViewChannel | Permissions.SendMessages | Permissions.ReadMessageHistory

function invite(project: string, ...args: string[]) {
    const io = captureCliStreams()
    const code = runInvite(args, { ...io, project })
    return { code, output: io.stdout(), error: io.stderr() }
}

test("all starters pass the offline check with only the permissions their actions require", () => {
    for (const [name, settings] of Object.entries(starterSettings)) {
        const bits = permissionBits.from(settings.permissions)
        for (const file of Object.values(starterBots)) {
            const from = join("examples", name, file)
            const result = invite(sdkRoot, "--from", from, "--check", "--json")
            expect(JSON.parse(result.output), from).toMatchObject({
                ok: true,
                bits: String(bits),
                warnings: [],
                optional: name === "welcome" ? { WELCOME_ROLE_ID: ["ManageRoles"] } : {},
            })
            expect(result.code, from).toBe(0)
        }
    }
})

// The temporary and home folders of macOS are often reached through links
test("a bot in a linked folder is inspected with its imports, while a link out of the project stays refused", () => {
    const real = temporary()
    const linked = join(temporary(), "linked")
    symlinkSync(real, linked, "junction")
    writeFileSync(join(real, "bot.ts"), 'import "./helper.js"')
    writeFileSync(join(real, "helper.ts"), "client.members.ban(member)")
    const expected = { ok: true, bits: base | Permissions.BanMembers, filesScanned: ["bot.ts", "helper.ts"] }
    expect(inspectBotPermissions(join(linked, "bot.ts"))).toMatchObject(expected)
    expect(inspectBotPermissions(join(linked, "bot.ts"), linked)).toMatchObject(expected)
    const outside = temporary()
    writeFileSync(join(outside, "bot.ts"), "client.members.ban(member)")
    symlinkSync(outside, join(real, "outside"), "junction")
    expect(inspectBotPermissions(join(linked, "outside/bot.ts"), linked)).toHaveProperty("error")
})

test("inspection follows local imports, cycles, re-exports and aliases without running the bot", () => {
    const root = temporary()
    const flag = join(root, "started")
    writeFileSync(join(root, "package.json"), JSON.stringify({ imports: { "#handlers/*": { import: "./*.js" } } }))
    writeFileSync(
        join(root, "bot.ts"),
        `
        import { writeFileSync } from "node:fs"
        import "third-party"
        import type { A } from "./unrelated.js"
        import { type B } from "./unrelated.js"
        export { type C } from "./unrelated.js"
        export * from "./barrel.js"
        writeFileSync(${JSON.stringify(flag)}, "started")
    `,
    )
    writeFileSync(join(root, "unrelated.ts"), "client.members.ban(member)")
    writeFileSync(join(root, "barrel.ts"), 'export { command } from "#handlers/greet"')
    writeFileSync(
        join(root, "greet.ts"),
        `
        import "./bot.js"
        export const command = () => import("./ask.mjs")
        const { members: users } = client
        const { kick: expel } = users
        expel(member)
    `,
    )
    writeFileSync(
        join(root, "ask.mts"),
        `
        const messages = client.messages
        const poll = messages.send
        poll(ch, {poll: options})
    `,
    )
    const { output, code, error } = invite(root, "--from", "bot.ts", "--json", "--check")
    expect(JSON.parse(output)).toMatchObject({
        schemaVersion: 1,
        source: "inferred",
        ok: true,
        url: null,
        bits: String(base | Permissions.KickMembers | Permissions.SendPolls),
        filesScanned: ["bot.ts", "barrel.ts", "greet.ts", "ask.mts"],
        reasons: { KickMembers: [expect.stringContaining("greet.ts")] },
    })
    expect(code).toBe(0)
    expect(error).toBe("")
    expect(existsSync(flag)).toBe(false)
})

test("member edits require only the permissions for the changed fields including false and null", () => {
    const file = join(temporary(), "bot.ts")
    for (const [field, bit] of Object.entries({
        "nickname: null": Permissions.ManageNicknames,
        "roleIds: []": Permissions.ManageRoles,
        "muted: false": Permissions.MuteMembers,
        "deafened: false": Permissions.DeafenMembers,
        "channelId: null": Permissions.MoveMembers,
        'channelId: ""': Permissions.MoveMembers,
        'channelId: "123"': Permissions.MoveMembers | Permissions.Connect,
        "communicationDisabledUntil: null": Permissions.ModerateMembers,
        "nickname: undefined": 0n,
    })) {
        writeFileSync(
            file,
            `
          const metadata = { files: [], embeds: [], poll: {}, capabilities: ["Administrator"] }
          metadata.members.ban(member)
          cache.roles.delete(id)
          client.messages.edit(message, {embeds:[], attachments: []})
          const channelStore = metadata.channels
          channelStore.delete(id)
          const m = client.members
          m.edit(select(a,b), { ${field} })
        `,
        )
        expect(inspectBotPermissions(file), field).toMatchObject({ ok: true, bits: base | bit })
    }
})

test.each(["emojis", "stickers", "soundboard"])("changing %s of other authors asks for a check", (resource) => {
    const file = join(temporary(), "bot.ts")
    for (const method of ["edit", "delete"]) {
        writeFileSync(file, `client.${resource}.${method}(target)`)
        expect(inspectBotPermissions(file)).toMatchObject({
            warnings: [expect.stringContaining(`Check permissions for ${resource}.${method}`)],
        })
    }
})

test("the fields of message builders and static objects apply only to the sent payload", () => {
    const file = join(temporary(), "bot.ts")
    writeFileSync(
        file,
        `
      const unrelated = builders.message().poll(poll)
      const msg = {embeds:[card]}
      client.threads.createPost(channel, {name, message:msg})
      const c = client
      const {send} = c.messages
      send(channel, builders.message().attachment(file).build())
      client.threads.create(channel, {type:ChannelType.PrivateThread, name})
    `,
    )
    expect(inspectBotPermissions(file)).toMatchObject({
        ok: true,
        bits: base | Permissions.EmbedLinks | Permissions.AttachFiles | Permissions.CreatePrivateThreads,
    })
})

test("explicit capabilities take priority and checks fail rather than expanding an invite on a mismatch", () => {
    const dir = temporary()
    const id = "123456789012345678"
    writeFileSync(
        join(dir, "bot.ts"),
        `
        export const caps = defineCapabilities({
          basePermissions: ["ViewChannel","SendMessages"],
          features: {announce:{channelPermissions:["EmbedLinks"]}},
        })
        import "./handler.js"
    `,
    )
    writeFileSync(join(dir, "handler.js"), "client.members.ban(member)")
    const bits = Permissions.ViewChannel | Permissions.SendMessages | Permissions.EmbedLinks
    const checked = invite(dir, id, "--from", "bot.ts", "--json", "--check")
    expect(checked.code).toBe(1)
    expect(JSON.parse(checked.output)).toMatchObject({
        ok: false,
        url: null,
        bits: String(bits),
        missingFromDeclared: ["BanMembers"],
        inferred: ["BanMembers"],
    })
    const normal = invite(dir, id, "--from", "bot.ts")
    expect(normal.code).toBe(0)
    expect(new URL(normal.output.trim()).searchParams.get("permissions")).toBe(String(bits))
    expect(normal.error).toContain("BanMembers")
})

test("unresolved imports, computed methods, dynamic payloads and excluded trees fail checks without granting permissions", () => {
    const dir = temporary()
    const dependency = join(dir, "node_modules")
    mkdirSync(dependency)
    writeFileSync(join(dependency, "hidden.ts"), "client.members.ban(user)")
    for (const source of [
        'import "./missing.js"',
        'import "./node_modules/hidden.ts"',
        'import "#unknown"',
        "import(unknownModule)",
        "client.members[method](member)",
        "client.members.edit(member, changes)",
        "client.messages.send(channel, buildPayload())",
        "client.members.ban(",
        "defineCapabilities({basePermissions: names})",
        "client.channels.edit(ch, {...changes})",
        "client.rest.request(route)",
    ]) {
        writeFileSync(join(dir, "bot.ts"), source)
        const result = invite(dir, "--from", "bot.ts", "--check", "--json")
        expect(result.code, source).toBe(1)
        expect(JSON.parse(result.output), source).toMatchObject({
            ok: false,
            filesScanned: ["bot.ts"],
            warnings: [expect.any(String)],
        })
    }
})

test("oversized input halts inspection and never produces a clean check", () => {
    const dir = temporary()
    const file = join(dir, "bot.ts")
    const large = join(dir, "oversize.ts")
    writeFileSync(file, 'import "./oversize.ts"')
    writeFileSync(large, "client.members.ban(user)")
    truncateSync(large, 2 * 1024 * 1024 + 1)
    expect(inspectBotPermissions(file, dir)).toMatchObject({ ok: false, filesScanned: ["bot.ts"], bits: base })
    expect(inspectBotPermissions(large, dir)).toHaveProperty("error")
    writeFileSync(file, 'import "./bot.ts"\n'.repeat(1001))
    expect(inspectBotPermissions(file, dir)).toMatchObject({ ok: false, filesScanned: ["bot.ts"] })
})

test("imports and entry points cannot leave the project through symlinks", () => {
    const dir = temporary()
    const outside = temporary()
    writeFileSync(join(outside, "danger.ts"), "client.members.ban(member)")
    symlinkSync(outside, join(dir, "external"), "junction")
    writeFileSync(join(dir, "bot.ts"), 'import "./external/danger.ts"')
    expect(inspectBotPermissions(join(dir, "bot.ts"), dir)).toMatchObject({
        ok: false,
        filesScanned: ["bot.ts"],
        bits: base,
    })
    expect(inspectBotPermissions(join(dir, "external", "danger.ts"), dir)).toHaveProperty("error")
})

test("optional permissions are explicitly requested and manual bits retain decimal precision", () => {
    const from = join("examples", "welcome", "bot.js")
    const manual = (1n << 62n) | Permissions.ManageRoles
    const result = invite(sdkRoot, "--from", from, "--check", "--json", "--permissions", String(manual))
    expect(result.code).toBe(0)
    expect(JSON.parse(result.output)).toMatchObject({
        ok: true,
        bits: String(manual | base | Permissions.EmbedLinks),
        permissions: expect.arrayContaining(["ManageRoles"]),
    })
})

test("invalid machine-readable options emit one error document and no invite", () => {
    const dir = temporary()
    for (const args of [["--check"], ["--from"], ["--check=yes"], ["--from", "missing.ts"], ["bad-id"]]) {
        const result = invite(dir, "--json", ...args)
        expect(result.code).toBe(1)
        expect(JSON.parse(result.output)).toMatchObject({ schemaVersion: 1, ok: false, error: expect.any(String) })
        expect(result.error).toBe("")
    }
})
