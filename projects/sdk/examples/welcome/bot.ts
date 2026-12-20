import { builders, defineBot, format, orThrow, permissionBits, runBot } from "@neontechspace/fluxerly"
import type { TestWorld } from "@neontechspace/fluxerly/testing"

function makeBot(settings: NodeJS.ProcessEnv) {
    function requiredEnv(name: string) {
        const value = settings[name]
        if (!value) throw new Error(`Set the ${name} environment variable`)
        return value
    }

    return defineBot({
        onError: (report) => console.error(report.describe()),
        // Setup runs before the bot connects, returning typed state for handlers and stopping the bot on a missing or wrong channel ID
        setup: async (client) => {
            const channelId = requiredEnv("WELCOME_CHANNEL_ID")
            const { guildId } = orThrow(await client.channels.fetch(channelId))
            return { channelId, guildId, roleId: settings.WELCOME_ROLE_ID || undefined }
        },
        events: {
            guildMemberAdd: async ({ event: member, client, state }) => {
                if (member.guildId !== state.guildId || member.isBot) return
                const embed = builders
                    .embed()
                    .title("Welcome!")
                    .description("Read the rules, pick a nickname and say hello")
                    .color(0x8b7cf8)
                orThrow(
                    await client.messages.send(state.channelId, {
                        content: `Welcome, ${format.userMention(member.userId)}!`,
                        embeds: [embed],
                        // Mentions notify nobody unless allowed explicitly
                        allowedMentions: { users: [member.userId] },
                    }),
                )
                if (state.roleId === undefined) return
                // Returning the Result reports a failed role grant to onError
                return client.members.addRole({ guildId: state.guildId, userId: member.userId }, state.roleId)
            },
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
if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
