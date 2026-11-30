import { Data, Effect } from "effect"
import { defineBot, runBot } from "@neontechspace/fluxerly/effect"

// A missing or wrong setting fails setup, which stops the bot at startup with this message
class SettingError extends Data.TaggedError("SettingError")<{ readonly message: string }> {}

const requiredEnv = (name: string) =>
    Effect.suspend(() => {
        const value = process.env[name]
        return value ? Effect.succeed(value) : new SettingError({ message: `Set the ${name} environment variable` })
    })

const emoji = process.env.ROLE_EMOJI || "✅"

export const bot = defineBot({
    onError: (report) => Effect.logError(report.describe()),
    // Check the configuration once before connecting, so a missing setting or a role the bot cannot assign stops it
    // at startup
    setup: (client) =>
        Effect.gen(function* () {
            const target = {
                channelId: yield* requiredEnv("ROLE_CHANNEL_ID"),
                id: yield* requiredEnv("ROLE_MESSAGE_ID"),
            }
            const roleId = yield* requiredEnv("ROLE_ID")
            const { guildId } = yield* client.channels.fetch(target.channelId)
            if (!(yield* client.roles.fetchCanManage({ guildId, id: roleId })))
                return yield* new SettingError({ message: "ROLE_ID must name a role below the bot's highest role" })
            // The bot's own reaction shows members which emoji to use
            yield* client.messages.addReaction(target, emoji)
            // One shared subscription keeps adds and removals for the same member in arrival order
            yield* client.onMany(
                ["messageReactionAdd", "messageReactionRemove"],
                ({ event, payload }) =>
                    Effect.gen(function* () {
                        if (payload.id !== target.id || payload.emoji.name !== emoji) return
                        const self = yield* client.users.getSelf()
                        if (payload.userId === self?.id) return
                        const member = { guildId, userId: payload.userId }
                        if (event === "messageReactionAdd") yield* client.members.addRole(member, roleId)
                        else yield* client.members.removeRole(member, roleId)
                    }),
                { partition: ({ payload }) => payload.userId },
            )
        }),
})

// Running this file starts the bot, while importing it from a test does not.
// A failure that stops the bot, such as a rejected token, is logged and sets a failing exit code
if (import.meta.main)
    await Effect.runPromiseExit(runBot({ token: process.env.FLUXER_BOT_TOKEN, processSignals: true, ...bot }))
