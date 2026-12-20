import { ChannelType, defineBot, format, guards, orThrow, permissionBits, runBot } from "@neontechspace/fluxerly"
import type { TestWorld } from "@neontechspace/fluxerly/testing"

const access = permissionBits.from(["ViewChannel", "SendMessages", "ReadMessageHistory"])

function makeBot(settings: NodeJS.ProcessEnv) {
    function requiredEnv(name: string) {
        const value = settings[name]
        if (!value) throw new Error(`Set the ${name} environment variable`)
        return value
    }

    return defineBot({
        onError: (report) => console.error(report.describe()),
        // Setup runs before the bot connects, returning typed state for commands and stopping the bot if a setting is missing
        setup: () => ({
            categoryId: requiredEnv("TICKET_CATEGORY_ID"),
            staffRoleId: requiredEnv("TICKET_STAFF_ROLE_ID"),
        }),
        commands: {
            prefix: "!",
            commands: {
                ticket: {
                    description: "Open a private channel with the staff",
                    guard: guards.guildOnly(),
                    // One attempt per member per minute, and the name check below keeps one open ticket per member
                    cooldown: { durationMs: 60_000, per: "user" },
                    execute: async ({ client, message, reply, state }) => {
                        const { guildId } = message
                        const name = `ticket-${message.author.id}`
                        const channels = orThrow(await client.channels.fetchAll(guildId))
                        const open = channels.find(
                            (channel) => channel.parentId === state.categoryId && channel.name === name,
                        )
                        if (open) return reply(`A ticket is already open: ${format.channelMention(open.id)}`)
                        // The bot's own account, as Fluxer reported it when the bot connected, read without a request
                        const bot = client.users.getSelf()
                        if (bot === undefined) return reply("The bot's own account is not known yet. Try again later")

                        const channel = orThrow(
                            await client.channels.create(guildId, {
                                type: ChannelType.Text,
                                name,
                                parentId: state.categoryId,
                                // Hide the channel from other members. The member, the staff role and the bot can see it, as can the owner and Administrators
                                permissionOverwrites: [
                                    permissionBits.overwrite({ id: guildId, type: "role", deny: ["ViewChannel"] }),
                                    permissionBits.overwrite({ id: state.staffRoleId, type: "role", allow: access }),
                                    permissionBits.overwrite({ id: message.author.id, type: "member", allow: access }),
                                    permissionBits.overwrite({ id: bot.id, type: "member", allow: access }),
                                ],
                            }),
                        )
                        orThrow(
                            await client.messages.send(channel.id, {
                                content: `${format.userMention(message.author.id)} Describe the problem here. Send !close when it is solved`,
                                allowedMentions: { users: [message.author.id] },
                            }),
                        )
                        return reply(`Ticket opened: ${format.channelMention(channel.id)}`)
                    },
                },
                close: {
                    description: "Delete this ticket channel",
                    guard: guards.guildOnly(),
                    execute: async ({ client, message, reply, state }) => {
                        const channel = orThrow(await client.channels.fetch(message.channelId))
                        // Only channels in the ticket category that follow the ticket naming can be deleted
                        if (channel.parentId !== state.categoryId || !channel.name?.startsWith("ticket-"))
                            return reply("Send !close inside a ticket channel")
                        return client.channels.delete(channel.id)
                    },
                },
            },
        },
    })
}

export const bot = makeBot(process.env)

// Only the offline tests and simulators use this role
export const simulateWorld = {
    enforcePermissions: true,
    botPermissions: permissionBits.from([
        "ViewChannel",
        "SendMessages",
        "ReadMessageHistory",
        "ManageChannels",
        "ManageRoles",
    ]),
    personas: { outsider: {} },
}

// Only the offline simulator and its exported tests use these fixtures
export function configureSimulate({ world }: { world: TestWorld }) {
    const category = world.fixtures.channel({ id: "100", name: "Tickets", type: ChannelType.Category })
    world.channels.set(category.id, category)
    const staffRoleId = world.personas.moderator.member?.roles[0]
    return { bot: makeBot({ TICKET_CATEGORY_ID: category.id, TICKET_STAFF_ROLE_ID: staffRoleId }) }
}

// Running this file starts the bot, while importing it from a test does not.
// A failure that stops the bot, such as a rejected token, is logged and sets a failing exit code
if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
