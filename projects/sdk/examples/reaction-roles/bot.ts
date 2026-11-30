import { defineBot, orThrow, runBot } from "@neontechspace/fluxerly"

function requiredEnv(name: string) {
    const value = process.env[name]
    if (!value) throw new Error(`Set the ${name} environment variable`)
    return value
}

const emoji = process.env.ROLE_EMOJI || "✅"

export const bot = defineBot({
    onError: (report) => console.error(report.describe()),
    // Check the configuration once before connecting, so a missing setting or a role the bot cannot assign stops it
    // at startup
    setup: async (client) => {
        const target = { channelId: requiredEnv("ROLE_CHANNEL_ID"), id: requiredEnv("ROLE_MESSAGE_ID") }
        const roleId = requiredEnv("ROLE_ID")
        const { guildId } = orThrow(await client.channels.fetch(target.channelId))
        if (!orThrow(await client.roles.fetchCanManage({ guildId, id: roleId })))
            throw new Error("ROLE_ID must name a role below the bot's highest role")
        // The bot's own reaction shows members which emoji to use
        orThrow(await client.messages.addReaction(target, emoji))
        // One shared subscription keeps adds and removals for the same member in arrival order
        client.onMany(
            ["messageReactionAdd", "messageReactionRemove"],
            ({ event, payload }) => {
                if (payload.id !== target.id || payload.emoji.name !== emoji) return
                if (payload.userId === client.users.getSelf()?.id) return
                const member = { guildId, userId: payload.userId }
                return event === "messageReactionAdd"
                    ? client.members.addRole(member, roleId)
                    : client.members.removeRole(member, roleId)
            },
            { partition: ({ payload }) => payload.userId },
        )
    },
})

// Running this file starts the bot, while importing it from a test does not.
// A failure that stops the bot, such as a rejected token, is logged and sets a failing exit code
if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
