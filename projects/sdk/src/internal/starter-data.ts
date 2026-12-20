/** Pure starter settings shared by the CLI and the Playground's browser-side ZIP generator */
export const starterTemplates = ["js", "ts", "effect"] as const
export type StarterTemplate = (typeof starterTemplates)[number]

export const starterExamples = ["starter", "small-bot", "moderation", "reaction-roles", "tickets", "welcome"] as const
export type StarterExample = (typeof starterExamples)[number]

export const starterBots = { js: "bot.js", ts: "bot.ts", effect: "bot-effect.ts" } as const
export const starterTests = { js: "bot.test.js", ts: "bot.test.ts", effect: "bot-effect.test.ts" } as const

const token = "FLUXER_BOT_TOKEN"
const chat = ["ViewChannel", "SendMessages", "ReadMessageHistory"] as const

// Every example runs as a standalone file after download. The scaffold matrix compares its actual world
// to this list so that copying a starter never depends on importing this private module
export const starterSettings = {
    starter: { required: [token], optional: [], permissions: chat },
    "small-bot": { required: [token], optional: ["WELCOME_CHANNEL_ID"], permissions: [...chat, "EmbedLinks"] },
    moderation: {
        required: [token],
        optional: [],
        permissions: [...chat, "KickMembers", "BanMembers", "ModerateMembers", "ManageMessages"],
    },
    "reaction-roles": {
        required: [token, "ROLE_CHANNEL_ID", "ROLE_MESSAGE_ID", "ROLE_ID"],
        optional: ["ROLE_EMOJI"],
        permissions: [...chat, "ManageRoles", "AddReactions"],
    },
    tickets: {
        required: [token, "TICKET_CATEGORY_ID", "TICKET_STAFF_ROLE_ID"],
        optional: [],
        permissions: [...chat, "ManageChannels", "ManageRoles"],
    },
    welcome: {
        required: [token, "WELCOME_CHANNEL_ID"],
        optional: ["WELCOME_ROLE_ID"],
        permissions: [...chat, "EmbedLinks"],
    },
} as const

export function starterEnvTemplate(example: StarterExample): string {
    const { required, optional } = starterSettings[example]
    const lines = [
        ...required.map((name) => `${name}=`),
        ...optional.map((name) => `# ${name}=${name === "ROLE_EMOJI" ? "✅" : ""}`),
    ]
    return `${lines.join("\n")}\n`
}

// Node runs .ts files directly. The check script separately checks their types. Only start and dev load
// the live settings. A test timeout also needs a forced exit if bot code leaves open handles
export function starterScripts(botFile: string) {
    return {
        test: "node --test --test-timeout=30000 --test-force-exit",
        simulate: "fluxerly simulate",
        playground: "fluxerly dev",
        ...(botFile.endsWith(".ts") ? { check: "tsc" } : {}),
        start: `node --env-file-if-exists=.env ${botFile}`,
        dev: `node --watch --env-file-if-exists=.env ${botFile}`,
    }
}

export function starterTestSource(source: string, template: StarterTemplate): string {
    return template === "effect" ? source.replace(/(["'])\.\/bot-effect\.ts\1/g, "$1./bot.ts$1") : source
}

// TypeScript only checks the code, for editors and the check script. The last three settings keep it in a form Node.js
// can run directly
export const starterTsconfig = `${JSON.stringify(
    {
        compilerOptions: {
            target: "ES2024",
            module: "NodeNext",
            types: ["node"],
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            erasableSyntaxOnly: true,
        },
    },
    null,
    4,
)}\n`
