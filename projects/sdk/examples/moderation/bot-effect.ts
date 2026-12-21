// In a server that requires two-factor authentication for moderation, Fluxer refuses these commands with
// HTTP 400 unless the account that owns the bot's application has two-factor authentication enabled
import * as Effect from "effect/Effect"
import { defineBot, describeError, format, guards, permissionBits, runBot } from "@neontechspace/fluxerly/effect"

export const bot = defineBot({
    onError: (report) => Effect.logError(report.describe()),
    commands: {
        prefix: "!",
        use: [
            // Tell the moderator when a command fails, without showing error details in the channel.
            // The router still reports the full error to onError
            ({ reply }, next) =>
                next.pipe(
                    Effect.tapError(() =>
                        reply("That command failed. The error was reported").pipe(
                            Effect.catch((error) => Effect.logError(describeError(error))),
                        ),
                    ),
                ),
        ],
        commands: {
            timeout: {
                description: "Stop a member from talking for a while",
                guard: guards.requirePermissions(["ModerateMembers"]),
                arguments: {
                    member: { type: "member" },
                    duration: { type: "duration", min: 60_000, max: 7 * 24 * 60 * 60_000 },
                    reason: { type: "text", rest: true, optional: true },
                },
                // Both the moderator and the bot must outrank the target member before the action runs
                afterParse: guards.canManage("member"),
                execute: ({ client, values, reply }) =>
                    Effect.gen(function* () {
                        yield* client.members.timeout(values.member, values.duration, {
                            timeoutReason: values.reason ?? null,
                        })
                        return yield* reply(`Timed out ${format.userMention(values.member.userId)}`)
                    }),
            },
            kick: {
                description: "Remove a member from the server",
                guard: guards.requirePermissions(["KickMembers"]),
                arguments: { member: { type: "member" }, reason: { type: "text", rest: true, optional: true } },
                afterParse: guards.canManage("member"),
                execute: ({ client, values, reply }) =>
                    Effect.gen(function* () {
                        const options = values.reason === undefined ? {} : { auditReason: values.reason }
                        yield* client.members.kick(values.member, options)
                        return yield* reply(`Kicked ${format.userMention(values.member.userId)}`)
                    }),
            },
            ban: {
                description: "Ban a member permanently",
                guard: guards.requirePermissions(["BanMembers"]),
                arguments: { member: { type: "member" }, reason: { type: "text", rest: true, optional: true } },
                afterParse: guards.canManage("member"),
                execute: ({ client, values, reply }) =>
                    Effect.gen(function* () {
                        const ban = values.reason === undefined ? {} : { reason: values.reason }
                        yield* client.members.ban(values.member, ban)
                        return yield* reply(`Banned ${format.userMention(values.member.userId)}`)
                    }),
            },
            // A separate command keeps the duration required, so a reason word is never read as a duration
            tempban: {
                description: "Ban a member for a while, such as 7d",
                guard: guards.requirePermissions(["BanMembers"]),
                arguments: {
                    member: { type: "member" },
                    // Fluxer takes ban durations in whole seconds, from one minute up to two years
                    duration: { type: "duration", wholeSeconds: true, min: 60_000, max: 63_072_000_000 },
                    reason: { type: "text", rest: true, optional: true },
                },
                afterParse: guards.canManage("member"),
                execute: ({ client, values, reply }) =>
                    Effect.gen(function* () {
                        // Ban durations are milliseconds, so the bounded duration argument passes through unchanged
                        const ban = {
                            durationMs: values.duration,
                            ...(values.reason === undefined ? {} : { reason: values.reason }),
                        }
                        yield* client.members.ban(values.member, ban)
                        return yield* reply(`Banned ${format.userMention(values.member.userId)} for a while`)
                    }),
            },
            clear: {
                description: "Delete recent messages in this channel",
                guard: guards.requirePermissions(["ManageMessages"]),
                cooldown: { durationMs: 10_000, per: "channel" },
                arguments: { count: { type: "integer", min: 1, max: 100, default: 10 } },
                execute: ({ client, message, values, reply }) =>
                    Effect.gen(function* () {
                        // The preview lists the exact messages first, and cleanup deletes only those
                        const plan = yield* client.messages.previewCleanup(message.channelId, {
                            filter: (candidate) => candidate.id !== message.id,
                            maxScanned: values.count + 1,
                            maxSelected: values.count,
                        })
                        const report = yield* client.messages.cleanup(plan)
                        return yield* reply(`Requested deletion of ${report.selectedMessageIds.length} messages`)
                    }),
            },
        },
    },
})

// Only the offline tests and simulators use this role
export const simulateWorld = {
    enforcePermissions: true,
    botPermissions: permissionBits.from([
        "ViewChannel",
        "SendMessages",
        "ReadMessageHistory",
        "KickMembers",
        "BanMembers",
        "ModerateMembers",
        "ManageMessages",
    ]),
}

// Running this file starts the bot, while importing it from a test does not.
// A failure that stops the bot, such as a rejected token, is logged and sets a failing exit code
if (import.meta.main)
    await Effect.runPromiseExit(runBot({ token: process.env.FLUXER_BOT_TOKEN, processSignals: true, ...bot }))
