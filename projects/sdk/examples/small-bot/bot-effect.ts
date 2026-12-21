import * as Effect from "effect/Effect"
import {
    builders,
    defineBot,
    describeError,
    format,
    guards,
    permissionBits,
    runBot,
} from "@neontechspace/fluxerly/effect"
import type { TestWorld } from "@neontechspace/fluxerly/effect/testing"

// The welcome channel is optional for a live bot
function makeBot(welcomeChannelId: string | undefined) {
    return defineBot({
        // Handler and command failures arrive here instead of stopping the bot
        onError: (report) => {
            const source = report.command ? `Command ${report.command}` : `Handler ${report.event ?? report.kind}`
            return Effect.logError(`${source} failed:\n${describeError(report.error)}`)
        },
        setup: () =>
            welcomeChannelId
                ? Effect.void
                : Effect.logInfo("WELCOME_CHANNEL_ID is not set, so the bot sends no welcome messages"),
        events: {
            guildMemberAdd: ({ event: member, client }) =>
                Effect.gen(function* () {
                    if (!welcomeChannelId || member.isBot) return
                    const channel = yield* client.channels.fetch(welcomeChannelId)
                    if (channel.guildId !== member.guildId) return
                    yield* client.messages.send(welcomeChannelId, {
                        content: `Welcome, ${format.userMention(member.userId)}!`,
                        allowedMentions: { users: [member.userId] },
                    })
                }),
        },
        commands: {
            prefix: "!",
            commands: {
                help: {
                    description: "List the commands",
                    // The first page holds up to 2,000 characters, enough for this bot's commands
                    execute: ({ help, reply }) => reply(help()[0] ?? "No commands"),
                },
                ping: {
                    description: "Check that the bot is online",
                    execute: ({ reply }) => reply("Pong!"),
                },
                greet: {
                    description: "Greet someone by name",
                    arguments: { name: { type: "text", rest: true } },
                    cooldown: { durationMs: 5_000, per: "user" },
                    execute: ({ values, reply }) => reply(`Hello, ${values.name}!`),
                },
                announce: {
                    description: "Post an announcement card",
                    arguments: { text: { type: "text", rest: true } },
                    guard: guards.requirePermissions(["ManageMessages"]),
                    execute: ({ message, values, reply }) => {
                        const card = builders
                            .embed()
                            .title("Announcement")
                            .description(values.text)
                            .color("#3b82f6")
                            .footer({ text: `Posted by ${message.author.username}` })
                        return reply({ embeds: [card] })
                    },
                },
            },
        },
    })
}

export const bot = makeBot(process.env.WELCOME_CHANNEL_ID)

// Only the offline tests and simulators use this role
export const simulateWorld = {
    enforcePermissions: true,
    botPermissions: permissionBits.from(["ViewChannel", "SendMessages", "ReadMessageHistory", "EmbedLinks"]),
}

// Offline joins always have a channel for the welcome message
export function configureSimulate({ world }: { world: TestWorld }) {
    return { bot: makeBot(world.channel.id) }
}

// Running this file starts the bot, while importing it from a test does not.
// A failure that stops the bot, such as a rejected token, is logged and sets a failing exit code
if (import.meta.main)
    await Effect.runPromiseExit(runBot({ token: process.env.FLUXER_BOT_TOKEN, processSignals: true, ...bot }))
