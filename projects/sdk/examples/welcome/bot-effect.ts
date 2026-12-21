import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { builders, defineBot, format, permissionBits, runBot } from "@neontechspace/fluxerly/effect"
import type { TestWorld } from "@neontechspace/fluxerly/effect/testing"

// A missing or wrong setting fails setup, which stops the bot at startup with this message
class SettingError extends Data.TaggedError("SettingError")<{ readonly message: string }> {}

function makeBot(settings: NodeJS.ProcessEnv) {
    const requiredEnv = (name: string) =>
        Effect.suspend(() => {
            const value = settings[name]
            return value ? Effect.succeed(value) : new SettingError({ message: `Set the ${name} environment variable` })
        })

    return defineBot({
        onError: (report) => Effect.logError(report.describe()),
        // Setup runs before the bot connects, returning typed state for handlers and stopping the bot on a missing or wrong channel ID
        setup: (client) =>
            Effect.gen(function* () {
                const channelId = yield* requiredEnv("WELCOME_CHANNEL_ID")
                const { guildId } = yield* client.channels.fetch(channelId)
                return { channelId, guildId, roleId: settings.WELCOME_ROLE_ID || undefined }
            }),
        events: {
            guildMemberAdd: ({ event: member, client, state }) =>
                Effect.gen(function* () {
                    if (member.guildId !== state.guildId || member.isBot) return
                    const embed = builders
                        .embed()
                        .title("Welcome!")
                        .description("Read the rules, pick a nickname and say hello")
                        .color(0x8b7cf8)
                    yield* client.messages.send(state.channelId, {
                        content: `Welcome, ${format.userMention(member.userId)}!`,
                        embeds: [embed],
                        // Mentions notify nobody unless allowed explicitly
                        allowedMentions: { users: [member.userId] },
                    })
                    if (state.roleId === undefined) return
                    // A failed role grant fails the handler, which reports it to onError
                    yield* client.members.addRole({ guildId: state.guildId, userId: member.userId }, state.roleId)
                }),
        },
    })
}

export const bot = makeBot(process.env)

// The invite scanner leaves role assignment off unless the invite includes --permissions ManageRoles
export const optionalBotPermissions = { WELCOME_ROLE_ID: ["ManageRoles"] }

// Only the offline tests and simulators use this role
export const simulateWorld = {
    enforcePermissions: true,
    botPermissions: permissionBits.from(["ViewChannel", "SendMessages", "ReadMessageHistory", "EmbedLinks"]),
}

// Only the offline simulator and its exported tests use these fixtures
export function configureSimulate({ world, starterRoleId }: { world: TestWorld; starterRoleId?: string | undefined }) {
    return { bot: makeBot({ WELCOME_CHANNEL_ID: world.channel.id, WELCOME_ROLE_ID: starterRoleId }) }
}

// Running this file starts the bot, while importing it from a test does not.
// A failure that stops the bot, such as a rejected token, is logged and sets a failing exit code
if (import.meta.main)
    await Effect.runPromiseExit(runBot({ token: process.env.FLUXER_BOT_TOKEN, processSignals: true, ...bot }))
