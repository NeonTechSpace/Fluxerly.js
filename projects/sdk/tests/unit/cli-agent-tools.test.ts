import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"
import { Permissions } from "../../src/guilds.js"
import { checkAgentsSection, runAgentsCommand } from "../../src/internal/agents-section.js"
import { parseInitArguments, runInit } from "../../src/internal/init-command.js"
import { inspectBotPermissions, runInvite } from "../../src/internal/invite-command.js"
import { captureCliStreams, sdkRoot as sdk, useTempDirs } from "../support/cli-harness.js"

const temporary = useTempDirs("fluxerly-cli-tools-")

test("fluxerly init supports --dir, --pm and merging into an existing AGENTS.md", async () => {
    expect(parseInitArguments(["--template", "ts", "--dir", "my-bot", "--pm", "pnpm", "--no-install"])).toEqual({
        template: "ts",
        install: false,
        dir: "my-bot",
        manager: "pnpm",
    })
    expect(parseInitArguments(["--dir"])).toBe("invalid")
    expect(parseInitArguments(["--pm", "yarn"])).toBe("invalid")

    const root = temporary()
    const existingDir = join(root, "existing-bot")
    mkdirSync(existingDir)
    writeFileSync(join(existingDir, "AGENTS.md"), "# Team rules\n\nKeep code small\n")

    const streams = captureCliStreams()
    const outcome = await runInit(["--template", "ts", "--dir", "existing-bot", "--pm", "pnpm", "--no-install"], {
        ...streams,
        project: root,
        packageRoot: sdk,
        userAgent: undefined,
    })
    expect(outcome).toBe(0)
    expect(existsSync(join(existingDir, "bot.ts"))).toBe(true)
    const agents = readFileSync(join(existingDir, "AGENTS.md"), "utf8")
    expect(agents).toContain("# Team rules")
    expect(agents).toContain("<!-- fluxerly:start -->")
    expect(agents).toContain("pnpm exec fluxerly agents")
})

test("fluxerly agents supports --check, --print, --target all (all 5 files) and individual tool targets", () => {
    const project = temporary()
    expect(checkAgentsSection(project, sdk)).toBe("missing")

    const missingCheck = captureCliStreams()
    expect(runAgentsCommand(["--check"], { project, packageRoot: sdk, ...missingCheck })).toBe(1)

    const printed = captureCliStreams()
    expect(runAgentsCommand(["--print"], { project, packageRoot: sdk, ...printed })).toBe(0)
    expect(printed.stdout()).toContain("<!-- fluxerly:start -->")
    expect(existsSync(join(project, "AGENTS.md"))).toBe(false)

    const all = captureCliStreams()
    expect(runAgentsCommand(["--target", "all"], { project, packageRoot: sdk, ...all })).toBe(0)
    expect(existsSync(join(project, "AGENTS.md"))).toBe(true)
    expect(existsSync(join(project, ".agents/skills/fluxerly/SKILL.md"))).toBe(true)
    expect(readFileSync(join(project, ".cursor/rules/fluxerly.mdc"), "utf8")).toContain("alwaysApply: true")
    expect(readFileSync(join(project, "CLAUDE.md"), "utf8")).toContain("@AGENTS.md")
    expect(readFileSync(join(project, "GEMINI.md"), "utf8")).toContain("AGENTS.md")
    expect(checkAgentsSection(project, sdk)).toBe("current")

    const passCheck = captureCliStreams()
    expect(runAgentsCommand(["--check"], { project, packageRoot: sdk, ...passCheck })).toBe(0)

    const single = temporary()
    const cursor = captureCliStreams()
    expect(runAgentsCommand(["--target=cursor"], { project: single, packageRoot: sdk, ...cursor })).toBe(0)
    expect(readFileSync(join(single, ".cursor/rules/fluxerly.mdc"), "utf8")).toContain("alwaysApply: true")
    expect(existsSync(join(single, "CLAUDE.md"))).toBe(false)

    const claude = captureCliStreams()
    expect(runAgentsCommand(["--target=claude"], { project: single, packageRoot: sdk, ...claude })).toBe(0)
    expect(readFileSync(join(single, "CLAUDE.md"), "utf8")).toContain("@AGENTS.md")

    const gemini = captureCliStreams()
    expect(runAgentsCommand(["--target=gemini"], { project: single, packageRoot: sdk, ...gemini })).toBe(0)
    expect(readFileSync(join(single, "GEMINI.md"), "utf8")).toContain("AGENTS.md")

    const copilot = captureCliStreams()
    expect(runAgentsCommand(["--target=copilot"], { project: single, packageRoot: sdk, ...copilot })).toBe(0)
    expect(readFileSync(join(single, ".github/copilot-instructions.md"), "utf8")).toContain("<!-- fluxerly:start -->")
})

test("fluxerly invite builds installation URLs from permission names, decimal bits and --instance origins", () => {
    const plain = captureCliStreams()
    expect(runInvite(["123456789012345678"], plain)).toBe(0)
    expect(plain.stdout().trim()).toBe("https://fluxer.com/oauth2/authorize?client_id=123456789012345678&scope=bot")

    const named = captureCliStreams()
    expect(runInvite(["123456789012345678", "--permissions", "ViewChannel,SendMessages"], named)).toBe(0)
    expect(named.stdout().trim()).toBe(
        "https://fluxer.com/oauth2/authorize?client_id=123456789012345678&scope=bot&permissions=3072",
    )

    const instance = captureCliStreams()
    expect(
        runInvite(
            ["123456789012345678", "--instance", "https://chat.example.com/", "--permissions=ViewChannel,SendMessages"],
            instance,
        ),
    ).toBe(0)
    expect(instance.stdout().trim()).toBe(
        "https://chat.example.com/oauth2/authorize?client_id=123456789012345678&scope=bot&permissions=3072",
    )

    for (const badInstance of [
        "not-a-url",
        "ftp://chat.example.com",
        "https://chat.example.com/oauth2/authorize",
        "https://user:pass@chat.example.com",
        "https://chat.example.com?extra=1",
    ]) {
        const res = captureCliStreams()
        expect(runInvite(["123456789012345678", "--instance", badInstance], res), badInstance).toBe(1)
        expect(res.stdout(), badInstance).toBe("")
        expect(res.stderr(), badInstance).toContain("--instance")
    }

    const bad = captureCliStreams()
    expect(runInvite(["123456789012345678", "--permissions", "NotARealPermission"], bad)).toBe(1)
    expect(bad.stderr()).toContain("NotARealPermission")
    expect(bad.stderr()).toContain("--permissions")

    const typo = captureCliStreams()
    expect(runInvite(["123456789012345678", "--permissions", "SendMesages"], typo)).toBe(1)
    expect(typo.stderr()).toContain("SendMesages")
    expect(typo.stderr()).toContain('Closest match: "SendMessages".')
    expect(typo.stderr()).not.toContain("Did you mean")

    const multiTypo = captureCliStreams()
    expect(runInvite(["123456789012345678", "--permissions", "ViewChanel,SendMesages"], multiTypo)).toBe(1)
    expect(multiTypo.stderr()).toContain(
        'Closest matches: "ViewChannel" for "ViewChanel", "SendMessages" for "SendMesages".',
    )
    expect(multiTypo.stderr()).not.toContain("Did you mean")

    const emptyPerms = captureCliStreams()
    expect(runInvite(["123456789012345678", "--permissions", "   "], emptyPerms)).toBe(1)
    expect(emptyPerms.stderr()).toContain("--permissions")

    const missingId = captureCliStreams()
    expect(runInvite([], missingId)).toBe("usage")
    expect(missingId.stderr()).toContain("<applicationId>")

    const badId = captureCliStreams()
    expect(runInvite(["not-a-snowflake"], badId)).toBe(1)
    expect(badId.stderr()).toContain("links.installation")
})

test("fluxerly invite --from computes least-privilege permission bits from capabilities, guards and SDK calls", () => {
    const dir = temporary()
    const capBot = join(dir, "cap-bot.ts")
    writeFileSync(
        capBot,
        `export const bot = defineBot({
    capabilities: ["ViewChannel", "SendMessages", "EmbedLinks"],
    // capabilities: ["Administrator"]
})\n`,
    )
    const capResult = inspectBotPermissions(capBot)
    expect("permissions" in capResult && capResult.source).toBe("capabilities")
    expect("permissions" in capResult && capResult.permissions).toEqual(["ViewChannel", "SendMessages", "EmbedLinks"])

    const capStreams = captureCliStreams()
    expect(runInvite(["123456789012345678", "--from", "cap-bot.ts"], { ...capStreams, project: dir })).toBe(0)
    expect(capStreams.stderr()).toBe("")
    expect(capStreams.stdout().trim()).toBe(
        `https://fluxer.com/oauth2/authorize?client_id=123456789012345678&scope=bot&permissions=${"bits" in capResult ? capResult.bits : 0n}`,
    )

    const guardBot = join(dir, "guard-bot.ts")
    writeFileSync(
        guardBot,
        `export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            kick: {
                guard: guards.requireBotPermissions(["KickMembers"]),
                execute: ({ reply }) => reply("Kicked"),
            },
        },
    },
})\n`,
    )
    const guardResult = inspectBotPermissions(guardBot)
    expect("permissions" in guardResult && guardResult.source).toBe("guards")
    expect("permissions" in guardResult && guardResult.permissions).toEqual([
        "ViewChannel",
        "SendMessages",
        "KickMembers",
        "ReadMessageHistory",
    ])

    // Combining --from with --permissions unions both bitfields
    const combined = captureCliStreams()
    expect(
        runInvite(["123456789012345678", "--from=guard-bot.ts", "--permissions=BanMembers"], {
            ...combined,
            project: dir,
        }),
    ).toBe(0)
    expect(combined.stdout().trim()).toContain("permissions=68614")

    // Starter/moderation fallback inference without explicit capabilities or requireBotPermissions
    const modResult = inspectBotPermissions(join(sdk, "examples/moderation/bot.ts"))
    expect("permissions" in modResult && modResult.source).toBe("inferred")
    expect("permissions" in modResult && modResult.permissions).toEqual(
        expect.arrayContaining([
            "ViewChannel",
            "SendMessages",
            "ReadMessageHistory",
            "KickMembers",
            "BanMembers",
            "ModerateMembers",
            "ManageMessages",
        ]),
    )

    const missing = captureCliStreams()
    expect(runInvite(["123456789012345678", "--from", "does-not-exist.ts"], { ...missing, project: dir })).toBe(1)
    expect(missing.stderr()).toContain("Bot file not found")
})

test("invite --from adds ManageRoles for ticket overwrites and for edits that clear them", () => {
    const starter = Permissions.ViewChannel | Permissions.SendMessages | Permissions.ReadMessageHistory
    const ticket = inspectBotPermissions(join(sdk, "examples/tickets/bot.ts"))
    expect(ticket).toMatchObject({ bits: starter | Permissions.ManageChannels | Permissions.ManageRoles })
    const file = join(temporary(), "channels.ts")
    writeFileSync(file, 'client.channels.edit(channel.id, { "permissionOverwrites": [] })')
    expect(inspectBotPermissions(file)).toMatchObject({
        bits: starter | Permissions.ManageChannels | Permissions.ManageRoles,
    })
    writeFileSync(
        file,
        `
        const snapshot = { permissionOverwrites: channel.permissionOverwrites }
        client.channels.create(guild, { name: "open", permissionOverwrites: [] })
        client.channels.edit(channel.id, { name: format(snapshot, { permissionOverwrites: list }) })
    `,
    )
    expect(inspectBotPermissions(file)).toMatchObject({ bits: starter | Permissions.ManageChannels })
})

test("invite --from adds SendPolls only for poll payloads on sends and replies", () => {
    const file = join(temporary(), "poll.ts")
    const guarded = Permissions.ViewChannel | Permissions.SendMessages | Permissions.PinMessages
    // Fluxer treats the message a reply names as unknown without Read Message History
    for (const [call, history] of [
        ["client.messages.send(pick(a, b), { poll: { question, answers, durationHours: 24 } })", 0n],
        ['client.messages.reply(message, { "poll": vote })', Permissions.ReadMessageHistory],
        ["reply({ poll })", Permissions.ReadMessageHistory],
        ["client.messages.send(channel, builders.message().poll(vote))", 0n],
        ["reply(new MessageBuilder().content(label).poll(vote).build())", Permissions.ReadMessageHistory],
    ] as const) {
        writeFileSync(file, `guards.requireBotPermissions(["PinMessages"])\n${call}`)
        expect(inspectBotPermissions(file), call).toMatchObject({ bits: guarded | Permissions.SendPolls | history })
    }
    writeFileSync(
        file,
        `
        guards.requireBotPermissions(["PinMessages"])
        const pending = { poll: message.poll }
        client.messages.endPoll(message)
        client.messages.reply({ ...message, poll: pending.poll }, { content: "done" })
        client.messages.send(channel, { content: "poll: here", poll: null })
        client.messages.send(channel, builders.message().content(queue.poll()))
        client.directMessages.send(user, { poll: vote })
        // reply({ poll })
    `,
    )
    // Ending a poll reads the message, which Fluxer hides from a bot without Read Message History
    expect(inspectBotPermissions(file)).toMatchObject({ bits: guarded | Permissions.ReadMessageHistory })
})

test("fluxerly invite --from ignores strings, templates and regexes while handling control-flow regexes and regexes inside defineCapabilities", () => {
    const dir = temporary()

    // Fake capabilities, guards and SDK calls inside strings, templates and regexes must never inflate permissions
    const noisyBot = join(dir, "noisy-bot.ts")
    writeFileSync(
        noisyBot,
        `const docs = 'defineCapabilities(["Administrator"]) capabilities: ["Administrator"] requireBotPermissions(["BanMembers"])'
const tpl = \`
defineCapabilities(["ManageGuild"])
capabilities: ["Administrator"]
requireBotPermissions(["KickMembers"])
client.members.ban(member)
client.members.kick(member)
new EmbedBuilder()
embeds: []
files: []
attachments: []
\`
const re1 = /\\.members\\.ban\\(/
const re2 = /capabilities:\\s*\\["Administrator"\\]/
export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply(docs + tpl + re1.source + re2.source) },
        },
    },
})
`,
        "utf8",
    )
    const noisyResult = inspectBotPermissions(noisyBot)
    expect("permissions" in noisyResult && noisyResult.source).toBe("inferred")
    expect("permissions" in noisyResult && noisyResult.permissions).toEqual([
        "ViewChannel",
        "SendMessages",
        "ReadMessageHistory",
    ])

    // Regex after control-flow `)` (e.g. `if (x) /https?:\/\//`) must not swallow following code as a comment,
    // and real SDK calls inside template `${...}` interpolations must still be detected
    const controlRegexBot = join(dir, "control-regex-bot.ts")
    writeFileSync(
        controlRegexBot,
        `export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            moderate: {
                execute: async ({ client, message, reply }) => {
                    if (message.content) /https?:\\/\\//.test(message.content)
                    for (const part of message.content.split(" ")) /https?:\\/\\//.test(part)
                    const label = \`pinned:\${await client.messages.pin(message)}\`
                    await client.members.kick(message.guildId!, message.author.id)
                    return reply(label)
                },
            },
        },
    },
})
`,
        "utf8",
    )
    const controlRegexResult = inspectBotPermissions(controlRegexBot)
    expect("permissions" in controlRegexResult && controlRegexResult.source).toBe("inferred")
    expect("permissions" in controlRegexResult && controlRegexResult.permissions).toEqual(
        expect.arrayContaining(["ViewChannel", "SendMessages", "ReadMessageHistory", "KickMembers", "PinMessages"]),
    )

    // Regex literals containing quotes or closing delimiters inside defineCapabilities({ ... }) must never break parsing
    const regexInCapBot = join(dir, "regex-in-cap-bot.ts")
    writeFileSync(
        regexInCapBot,
        `export const bot = defineBot({
    capabilities: defineCapabilities({
        pattern: /['")]/,
        permissions: ["SendMessages", Permissions.EmbedLinks],
    }),
})
`,
        "utf8",
    )
    const regexInCapResult = inspectBotPermissions(regexInCapBot)
    expect("permissions" in regexInCapResult && regexInCapResult.source).toBe("capabilities")
    expect("permissions" in regexInCapResult && regexInCapResult.permissions).toEqual(["SendMessages", "EmbedLinks"])
})

test("fluxerly agents reports specific usage errors, marker repair steps and lockfile-scoped refresh commands", () => {
    const project = temporary()
    writeFileSync(join(project, "pnpm-lock.yaml"), "")

    const conflict = captureCliStreams()
    expect(runAgentsCommand(["--check", "--print"], { project, packageRoot: sdk, ...conflict })).toBe("usage")
    expect(conflict.stderr()).toContain("--check")
    expect(conflict.stderr()).toContain("--print")

    const badTarget = captureCliStreams()
    expect(runAgentsCommand(["--target", "bad"], { project, packageRoot: sdk, ...badTarget })).toBe("usage")
    expect(badTarget.stderr()).toContain("--target")
    expect(badTarget.stderr()).toContain("bad")

    const missingCheck = captureCliStreams()
    expect(runAgentsCommand(["--check"], { project, packageRoot: sdk, ...missingCheck })).toBe(1)
    expect(missingCheck.stderr()).toContain("pnpm exec fluxerly agents")

    const brokenContent = "# Team\n<!-- fluxerly:start -->\nbroken\n"
    writeFileSync(join(project, "AGENTS.md"), brokenContent)
    const brokenCheck = captureCliStreams()
    expect(runAgentsCommand(["--check"], { project, packageRoot: sdk, ...brokenCheck })).toBe(1)
    expect(brokenCheck.stderr()).toContain("<!-- fluxerly:start -->")
    expect(brokenCheck.stderr()).toContain("<!-- fluxerly:end -->")
    expect(brokenCheck.stderr()).toContain("pnpm exec fluxerly agents")

    const brokenWrite = captureCliStreams()
    expect(runAgentsCommand([], { project, packageRoot: sdk, ...brokenWrite })).toBe(1)
    expect(readFileSync(join(project, "AGENTS.md"), "utf8")).toBe(brokenContent)
    expect(brokenWrite.stderr()).toContain("pnpm exec fluxerly agents")

    // --print stays pure markdown with zero ANSI even on a truecolor TTY
    const ttyPrint = captureCliStreams({ isTTY: true, columns: 80, rows: 24, depth: 24 })
    expect(runAgentsCommand(["--print"], { project, packageRoot: sdk, env: {}, platform: "linux", ...ttyPrint })).toBe(
        0,
    )
    expect(ttyPrint.stdout()).not.toContain("\x1b[")
})
