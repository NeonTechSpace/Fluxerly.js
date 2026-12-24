// Verified, runnable SDK presets executed on the real @neontechspace/fluxerly + createTestBot runtime
import { starterBots, starterTemplates, starterTests, type StarterExample, type StarterTemplate } from "../../../sdk/src/internal/starter-data.ts"
import { iconSrc, type IconName } from "../lib/art.ts"
import type { SandboxMode } from "../playground-runtime/protocol"

type CompleteBot = Exclude<StarterExample, "starter">

export interface PlaygroundQuickPrompt {
    readonly message: string
    readonly hint: string
    readonly fault?: "429" | "403"
}

export interface PlaygroundPreset {
    readonly id: string
    readonly example?: CompleteBot
    readonly template?: StarterTemplate
    readonly label: string
    readonly guide: string
    readonly mode: SandboxMode
    readonly filename: string
    readonly quickMessages: readonly string[]
    readonly quickPrompts: readonly PlaygroundQuickPrompt[]
    readonly code: string
}

export const playgroundPresets: readonly PlaygroundPreset[] = [
    {
        id: "commands",
        label: "Commands",
        guide: "Pick a command to run live on the in-memory Fluxer gateway",
        mode: "default",
        filename: "bot.ts",
        quickMessages: ["!ping", "!ban <@42> 7 spam", "!ban oops", "!help"],
        quickPrompts: [
            { message: "!ping", hint: "Reply with a live Fluxer embed" },
            { message: "!ban <@42> 7 spam", hint: "Parse typed user mention, days and reason" },
            { message: "!ban oops", hint: "See typed argument validation catch bad input" },
            { message: "!help", hint: "List every registered command automatically" },
        ],
        code: `import { builders, colors, commands, defineBot } from "@neontechspace/fluxerly"

export default defineBot({
    commands: {
        prefix: "!",
        parse: commands.parseQuoted,
        commands: {
            ping: {
                description: "Reply with a live Fluxer embed",
                execute: ({ reply }) =>
                    reply({
                        content: "Pong!",
                        embeds: [
                            builders
                                .embed()
                                .title("Fluxerly.js Sandbox")
                                .description("Running the real SDK on an in-memory Fluxer gateway")
                                .color(colors.parse("#46e3ef"))
                                .field("Transport", "createTestBot", { inline: true })
                                .field("Network", "Zero external I/O", { inline: true })
                                .build(),
                        ],
                    }),
            },
            greet: {
                description: "Greet a quoted name",
                arguments: { name: { type: "text" } },
                execute: ({ values, reply }) => reply(\`Hello, \${values.name}!\`),
            },
            ban: {
                description: "Validate typed user mention, integer range and rest text",
                arguments: {
                    user: { type: "id", mention: "user" },
                    days: { type: "integer", min: 1, max: 30, optional: true },
                    reason: { type: "text", rest: true, optional: true },
                },
                execute: ({ values, reply }) =>
                    reply(\`Banned <@\${values.user}> for \${values.days ?? 7}d: \${values.reason ?? "No reason"}\`),
            },
            help: {
                description: "List registered commands automatically",
                execute: ({ sendHelp }) => sendHelp(),
            },
        },
    },
})
`,
    },
    {
        id: "results",
        label: "Results",
        guide: "See Fluxerly return typed Result errors with recovery hints instead of crashing",
        mode: "default",
        filename: "results.ts",
        quickMessages: ["!announce Live on Fluxer", "!check"],
        quickPrompts: [
            {
                message: "!announce Live on Fluxer",
                fault: "403",
                hint: "Inject HTTP 403 and inspect the typed Result in Logs",
            },
            { message: "!announce Live on Fluxer", hint: "Deliver a clean reply and log its message ID" },
            { message: "!check", hint: "Trigger a typed 404 on an unknown channel fetch" },
        ],
        code: `import { defineBot, describeError, errors } from "@neontechspace/fluxerly"

// Choose Events, then 403, and send !announce
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            announce: {
                description: "Send a message and inspect any Fluxer rejection as a Result",
                arguments: { text: { type: "text", rest: true } },
                execute: async ({ values, reply }) => {
                    const result = await reply(values.text)
                    if (result.isErr()) {
                        console.error(describeError(result.error))
                        console.log({
                            code: result.error.code,
                            apiCode: errors.apiCode(result.error),
                            retryable: errors.isRetryable(result.error),
                            outcome: errors.outcome(result.error),
                        })
                        return
                    }
                    console.log("Delivered message id:", result.value.id)
                },
            },
            check: {
                description: "Trigger a clean 404 on an unmatched channel fetch",
                execute: async ({ client, reply }) => {
                    const fetched = await client.channels.fetch("999999999")
                    if (fetched.isErr()) {
                        console.warn(describeError(fetched.error))
                        return reply(\`Not found: \${errors.isNotFound(fetched.error)} (\${fetched.error.code})\`)
                    }
                    return reply("Found channel")
                },
            },
        },
    },
})
`,
    },
    {
        id: "resilience",
        label: "429 & Resume",
        guide: "Inject a 429 rate limit or drop the WebSocket to watch automatic recovery",
        mode: "default",
        filename: "resilience.ts",
        quickMessages: ["!ping", "!status"],
        quickPrompts: [
            {
                message: "!ping",
                fault: "429",
                hint: "Inject HTTP 429 and watch Fluxerly wait and auto-retry",
            },
            { message: "!status", hint: "Inspect live retry, rate-limit and resume counters" },
        ],
        code: `import { builders, colors, defineBot } from "@neontechspace/fluxerly"

// Choose Events, then 429. Send !ping, then !status to see live recovery counters
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: {
                description: "Send a reply (Fluxerly waits and retries automatically on HTTP 429)",
                execute: ({ reply }) => reply("Pong! Reply delivered cleanly"),
            },
            status: {
                description: "Report live SDK counters from client.diagnostics()",
                execute: ({ client, reply }) => {
                    const c = client.diagnostics().counters
                    const card = builders
                        .embed()
                        .title("Live SDK Diagnostics")
                        .color(colors.parse("#a57cff"))
                        .field("REST Retries", String(c.restRetries), { inline: true })
                        .field("Rate Limit Waits", String(c.rateLimitWaits), { inline: true })
                        .field("Reconnects", String(c.reconnects), { inline: true })
                        .field("Resumes", String(c.resumes), { inline: true })
                        .build()
                    console.log("Diagnostics counters:", c)
                    return reply({ embeds: [card] })
                },
            },
        },
    },
})
`,
    },
    {
        id: "embeds",
        label: "Builders",
        guide: "Preview validated embeds, relative timestamps and safe user mentions",
        mode: "default",
        filename: "embeds.ts",
        quickMessages: ['!release 1004.0.0 "Zero-backend browser sandbox"', "!mention <@42>"],
        quickPrompts: [
            {
                message: '!release 1004.0.0 "Zero-backend browser sandbox"',
                hint: "Render a structured EmbedBuilder release card",
            },
            { message: "!mention <@42>", hint: "Parse and re-format a typed user mention safely" },
        ],
        code: `import { builders, colors, commands, defineBot, format, TimestampStyles } from "@neontechspace/fluxerly"

export default defineBot({
    commands: {
        prefix: "!",
        parse: commands.parseQuoted,
        commands: {
            release: {
                description: "Build a structured release announcement card",
                arguments: {
                    version: { type: "text" },
                    summary: { type: "text", rest: true },
                },
                execute: ({ values, reply }) => {
                    const card = builders
                        .embed()
                        .author({ name: "Fluxerly.js Releases" })
                        .title(\`Release \${values.version}\`)
                        .description(values.summary)
                        .color(colors.parse("#46e3ef"))
                        .field("Channel", "Stable", { inline: true })
                        .field("Published", format.timestamp(new Date(), TimestampStyles.RelativeTime), { inline: true })
                        .footer({ text: "Validated by EmbedBuilder" })
                        .build()
                    return reply({ content: "New release ready", embeds: [card] })
                },
            },
            mention: {
                description: "Parse and re-format a user mention safely",
                arguments: { user: { type: "id", mention: "user" } },
                execute: ({ values, reply }) =>
                    reply(\`Parsed user ID \${values.user} -> \${format.userMention(values.user)}\`),
            },
        },
    },
})
`,
    },
    {
        id: "effect",
        label: "Effect 4",
        guide: "Run the same Fluxerly runtime on Effect 4 with typed error channels",
        mode: "effect",
        filename: "bot-effect.ts",
        quickMessages: ["!ping", '!echo "Hello Effect 4"'],
        quickPrompts: [
            { message: "!ping", fault: "403", hint: "Inject HTTP 403 and watch Effect.catch handle it" },
            { message: "!ping", hint: "Run an Effect.gen handler and send an embed" },
            { message: '!echo "Hello Effect 4"', hint: "Echo quoted text through an Effect command" },
        ],
        code: `import { Effect } from "effect"
import { builders, colors, commands, defineBot, describeError } from "@neontechspace/fluxerly/effect"

// Choose Events, then 403, and send !ping to watch Effect.catch handle the typed failure
export default defineBot({
    commands: {
        prefix: "!",
        parse: commands.parseQuoted,
        commands: {
            ping: {
                description: "Reply using Effect.gen and handle typed failures",
                execute: ({ reply }) =>
                    Effect.gen(function* () {
                        const card = builders
                            .embed()
                            .title("Effect 4 Runtime")
                            .description("Same Fluxerly engine with typed error channels and scopes")
                            .color(colors.parse("#a57cff"))
                            .build()
                        yield* reply({ content: "Effect Pong!", embeds: [card] })
                    }).pipe(
                        Effect.catch((error) =>
                            Effect.sync(() => {
                                console.error("Caught typed Effect error:")
                                console.error(describeError(error))
                            }),
                        ),
                    ),
            },
            echo: {
                description: "Echo quoted text through an Effect command handler",
                arguments: { text: { type: "text", rest: true } },
                execute: ({ values, reply }) => reply(\`Effect echoed: \${values.text}\`).pipe(Effect.asVoid),
            },
        },
    },
})
`,
    },
    {
        id: "guards",
        label: "Guards & Roles",
        guide: "Test role permissions, DM scopes and per-user cooldowns across personas",
        mode: "default",
        filename: "guards.ts",
        quickMessages: ["!mod", "!owner", "!secret", "!shout Hello"],
        quickPrompts: [
            { message: "!mod", hint: "Verify ManageMessages permission in a community" },
            { message: "!owner", hint: "Allow only the community owner (switch persona below)" },
            { message: "!secret", hint: "Allow DMs only (try switching to As: DM below)" },
            { message: "!shout Hello", hint: "Send twice to trigger the 10-second user cooldown" },
        ],
        code: `import { builders, colors, defineBot, guards } from "@neontechspace/fluxerly"

// Switch personas in the bottom-right menu (Owner, Moderator, Member, DM) to test each guard live
export default defineBot({
    commands: {
        prefix: "!",
        onReject: ({ name, reply }, rejection) => {
            if (rejection._tag === "CommandGuardRejected") {
                return reply(\`Blocked !\${name}: \${rejection.reason ?? "Access denied"}\`)
            }
            if (rejection._tag === "CommandCooldownActive") {
                const seconds = Math.max(1, Math.ceil((rejection.retryAtMs - Date.now()) / 1000))
                return reply(\`Slow down on !\${name}: Try again in \${seconds}s\`)
            }
            return reply(\`Invalid argument "\${rejection.argument}" for !\${name}\`)
        },
        commands: {
            mod: {
                description: "Require ManageMessages permission in a community",
                guard: [guards.guildOnly(), guards.requirePermissions(["ManageMessages"])],
                execute: ({ message, reply }) =>
                    reply({
                        embeds: [
                            builders
                                .embed()
                                .title("Moderation Check Passed")
                                .description(\`Authorized \${message.author.username} in guild \${message.guildId}\`)
                                .color(colors.parse("#46e3ef"))
                                .field("Required", "ManageMessages", { inline: true })
                                .field("Scope", "Community only", { inline: true })
                                .build(),
                        ],
                    }),
            },
            owner: {
                description: "Allow only the community owner",
                guard: guards.guildOwnerOnly(),
                execute: ({ message, reply }) =>
                    reply(\`Owner command accepted for \${message.author.username} in guild \${message.guildId}\`),
            },
            secret: {
                description: "Work only in direct messages",
                guard: guards.dmOnly(),
                execute: ({ message, reply }) => reply(\`Direct message received from \${message.author.username}\`),
            },
            shout: {
                description: "Echo text inside a community with a 10-second per-user cooldown",
                guard: guards.guildOnly(),
                cooldown: { durationMs: 10_000, per: "user" },
                arguments: { text: { type: "text", rest: true } },
                execute: ({ values, reply }) => reply(values.text.toUpperCase()),
            },
        },
    },
})
`,
    },
    {
        id: "collectors",
        label: "Confirm & Pages",
        guide: "Confirm actions and turn embed pages in place with clickable reactions",
        mode: "default",
        filename: "collectors.ts",
        quickMessages: ["!deploy", "!guide"],
        quickPrompts: [
            { message: "!deploy", hint: "Send a confirmation prompt with clickable reactions" },
            { message: "!guide", hint: "Browse a 3-page interactive embed with arrow reactions" },
        ],
        code: `import { builders, colors, defineBot } from "@neontechspace/fluxerly"

// Click the reaction pills below a bot message to confirm an action or turn pages in place
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            deploy: {
                description: "Ask for reaction confirmation and edit the prompt in place",
                execute: async ({ client, confirm }) => {
                    const prompt = builders
                        .embed()
                        .title("Confirm Release")
                        .description("React with ✅ to ship build 1004 or ❌ to cancel")
                        .color(colors.parse("#ecc46e"))
                        .build()
                    const outcome = await confirm({ content: "Deploy latest build?", embeds: [prompt] })
                    if (outcome.isErr()) return outcome
                    const { confirmed, reason, message } = outcome.value
                    const statusCard = builders
                        .embed()
                        .title(confirmed ? "Release Shipped" : "Release Cancelled")
                        .description(
                            confirmed
                                ? "Build 1004 passed checks and went live"
                                : \`Stopped without deploying (\${reason})\`,
                        )
                        .color(colors.parse(confirmed ? "#7fe3a6" : "#a57cff"))
                        .build()
                    return client.messages.edit(message, {
                        content: confirmed ? "Deployed cleanly" : "Deployment cancelled",
                        embeds: [statusCard],
                    })
                },
            },
            guide: {
                description: "Browse multi-page embeds with interactive arrow reactions",
                execute: ({ paginate }) => {
                    const pages = [
                        {
                            content: "Page 1 of 3",
                            embeds: [
                                builders
                                    .embed()
                                    .title("Fluxerly Collectors (1/3)")
                                    .description("Click ▶️ below to move forward or ◀️ to wrap around")
                                    .color(colors.parse("#46e3ef"))
                                    .field("Helper", "paginate(pages)", { inline: true })
                                    .field("Mode", "In-place message edits", { inline: true })
                                    .build(),
                            ],
                        },
                        {
                            content: "Page 2 of 3",
                            embeds: [
                                builders
                                    .embed()
                                    .title("Reaction Prompts (2/3)")
                                    .description("Use confirm() when destructive commands need explicit approval")
                                    .color(colors.parse("#a57cff"))
                                    .field("Approve", "✅", { inline: true })
                                    .field("Cancel", "❌", { inline: true })
                                    .build(),
                            ],
                        },
                        {
                            content: "Page 3 of 3",
                            embeds: [
                                builders
                                    .embed()
                                    .title("Clean Shutdown (3/3)")
                                    .description("Both helpers remove bot reactions once idle or finished")
                                    .color(colors.parse("#7fe3a6"))
                                    .field("Cleanup", "Automatic", { inline: true })
                                    .field("Signal", "Cancels on stop", { inline: true })
                                    .build(),
                            ],
                        },
                    ]
                    return paginate(pages)
                },
            },
        },
    },
})
`,
    },
]

// Keep the full projects separate from short demos. Vite emits a lazy source chunk per file.
// The tests load only when a project is downloaded, and neither file is imported as executable code.
export const completeBotPresets = [
    { id: "small-bot", label: "Small Bot" },
    { id: "tickets", label: "Tickets" },
    { id: "welcome", label: "Welcome" },
    { id: "reaction-roles", label: "Reaction Roles" },
    { id: "moderation", label: "Moderation" },
] as const satisfies readonly { id: CompleteBot; label: string }[]

// The painted object each bot goes by, in the library, on the empty stage and beside its replies
const presetIcons: Readonly<Record<string, IconName>> = {
    commands: "commands-key",
    results: "results-signpost",
    resilience: "retry-loop",
    embeds: "announce-megaphone",
    effect: "effect-plug",
    guards: "guard-shield",
    collectors: "events-bell",
    "small-bot": "neonflux-bot",
    tickets: "support-lifebuoy",
    welcome: "messages-plane",
    "reaction-roles": "star-drop",
    moderation: "errors-beacon",
}

export const presetIcon = (preset: { readonly id: string; readonly example?: string }): IconName =>
    presetIcons[preset.example ?? preset.id] ?? "testing-flask"

// The objects of the homepage's sky are cut at 320 pixels as well, the others at 160 and 640 only
const midSized: ReadonlySet<IconName> = new Set(["announce-megaphone", "commands-key", "events-bell", "messages-plane", "star-drop"])

/** Every width an object is cut at, so a screen takes the smallest file that is sharp on it */
export const iconSrcset = (name: IconName): string =>
    ([160, 320, 640] as const)
        .filter((width) => width !== 320 || midSized.has(name))
        .map((width) => `${iconSrc(name, width)} ${width}w`)
        .join(", ")

const guides: Record<CompleteBot, string> = {
    "small-bot": "Try !greet twice to see the cooldown, then switch to a moderator for !announce",
    tickets: "Send !ticket as a member, switch to the new channel and send !close",
    welcome: "Simulate a member joining to see their welcome card",
    "reaction-roles": "React with ✅ to get the Notifications role, then remove the reaction to give it back",
    moderation: "Try a command as a moderator and then as a member to compare permissions",
}

const prompts: Record<CompleteBot, readonly PlaygroundQuickPrompt[]> = {
    "small-bot": [
        { message: "!ping", hint: "Check that the bot is online" },
        { message: "!greet Alex", hint: "Greet Alex once every five seconds" },
        { message: "!announce Game night", hint: "Post an announcement as a moderator" },
        { message: "!help", hint: "List all commands" },
    ],
    tickets: [
        { message: "!ticket", hint: "Open a private support channel" },
        { message: "!close", hint: "Close a ticket from inside its channel" },
    ],
    welcome: [],
    "reaction-roles": [],
    moderation: [{ message: "!clear 3", hint: "Delete up to three recent messages" }],
}

export function completeBotId(id: string, template: StarterTemplate): string {
    return template === "ts" ? id : `${id}-${template}`
}

// Only known combinations can reach the source loader, including when restoring untrusted links
const completeBots = new Map(
    completeBotPresets.flatMap(({ id, label }) =>
        starterTemplates.map((template) => [completeBotId(id, template), { example: id, label, template }] as const),
    ),
)
const loaded = new Map<string, PlaygroundPreset>()

export function isCompleteBotPreset(id: string): boolean {
    return completeBots.has(id)
}

function completeBot(id: string) {
    const preset = completeBots.get(id)
    if (!preset) throw new Error("Unknown bot example")
    return preset
}

function readSource(file: string): Promise<string> {
    const sources = import.meta.glob<string>("../../../sdk/examples/{small-bot,tickets,welcome,reaction-roles,moderation}/bot*.{js,ts}", {
        import: "default",
        query: "?raw",
    })
    const read = sources[`../../../sdk/examples/${file}`]
    if (!read) throw new Error(`The example file ${file} is missing`)
    return read()
}

export async function loadCompleteBotPreset(id: string, read = readSource): Promise<PlaygroundPreset> {
    const { example, label, template } = completeBot(id)
    const code = await read(`${example}/${starterBots[template]}`)
    const quickPrompts = prompts[example]
    const preset: PlaygroundPreset = {
        id,
        example,
        template,
        label,
        code,
        filename: template === "js" ? "bot.js" : "bot.ts",
        mode: template === "effect" ? "effect" : "default",
        guide: guides[example],
        quickPrompts,
        quickMessages: quickPrompts.map((prompt) => prompt.message),
    }
    loaded.set(id, preset)
    return preset
}

export async function loadCompleteBotTest(id: string, read = readSource): Promise<string> {
    const { example, template } = completeBot(id)
    return read(`${example}/${starterTests[template]}`)
}

export function getPreset(id: string | undefined): PlaygroundPreset {
    return loaded.get(id ?? "") ?? playgroundPresets.find((preset) => preset.id === id) ?? playgroundPresets[0]!
}
