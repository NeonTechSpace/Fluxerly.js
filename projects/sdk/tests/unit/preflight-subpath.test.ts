import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { errAsync, okAsync } from "neverthrow"
import { describe, expect, test } from "vitest"
import type { Client as DefaultClient } from "../../src/index.js"
import type { Client as EffectClient } from "../../src/effect.js"
import { apiErrorDetail } from "../../src/api-errors.js"
import { ChannelOperationError, ChannelType, type GuildChannel } from "../../src/channels.js"
import { ApplicationError, ConfigurationError, SdkDefect } from "../../src/errors.js"
import { GuildOperationError, Permissions, type Guild, type GuildMember, type GuildRole } from "../../src/guilds.js"
import { permissionBits } from "../../src/helpers.js"
import {
    capabilitiesInviteUrl,
    capabilitiesPermissions,
    defineCapabilities,
    evaluatePreflight,
    formatPreflightFix,
    preflightGuild,
    preflightGuildEffect,
    type PreflightClient,
    type PreflightEffectClient,
} from "../../src/preflight.js"

const guildId = "100"
const ownerId = "200"
const botId = "300"
const botRoleId = "400"
const lowerRoleId = "401"
const higherRoleId = "402"
const textChannelId = "500"
const threadChannelId = "501"

function makeGuild(overrides?: Partial<Guild>): Guild {
    return Object.freeze({
        id: guildId,
        name: "Test Community",
        ownerId,
        features: Object.freeze([]),
        ...overrides,
    })
}

function makeRole(id: string, position: number, permissions: bigint, name = `role-${id}`): GuildRole {
    return Object.freeze({
        guildId,
        id,
        name,
        color: 0,
        position,
        permissions,
        hoist: false,
        mentionable: false,
        managed: false,
    })
}

function makeBotMember(roleIds: readonly string[] = [botRoleId], userId = botId): GuildMember {
    return Object.freeze({
        guildId,
        userId,
        username: "testbot",
        isBot: true,
        roleIds: Object.freeze([...roleIds]),
        joinedAt: "2026-01-01T00:00:00.000Z",
    })
}

function makeTextChannel(
    id: string,
    permissionOverwrites: NonNullable<GuildChannel["permissionOverwrites"]> = [],
): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: ChannelType.Text,
        name: `ch-${id}`,
        permissionOverwrites: Object.freeze(permissionOverwrites),
    })
}

function makeThreadChannel(id: string, parentId: string): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: ChannelType.PublicThread,
        name: `thread-${id}`,
        parentId,
        ownerId: botId,
        archived: false,
        locked: false,
        autoArchiveMinutes: 1440,
        archiveTimestamp: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
    })
}

describe("preflight subpath", () => {
    test("defineCapabilities validates, deduplicates and freezes capability manifests", () => {
        const manifest = defineCapabilities({
            basePermissions: ["ViewChannel", "ViewChannel", "SendMessages"],
            features: {
                moderation: {
                    description: "Timeout and purge messages",
                    permissions: ["ManageMessages", "ModerateMembers", "ManageMessages"],
                    channelPermissions: ["ViewChannel", "SendMessages"],
                    managedRoleIds: [lowerRoleId, lowerRoleId],
                    channelIds: [textChannelId, textChannelId],
                    locksChannels: true,
                },
            },
        })
        expect(Object.isFrozen(manifest)).toBe(true)
        expect(Object.isFrozen(manifest.basePermissions)).toBe(true)
        expect(Object.isFrozen(manifest.features)).toBe(true)
        expect(Object.isFrozen(manifest.features.moderation)).toBe(true)
        expect(manifest.basePermissions).toEqual(["ViewChannel", "SendMessages"])
        expect(manifest.features.moderation.permissions).toEqual(["ManageMessages", "ModerateMembers"])
        expect(manifest.features.moderation.managedRoleIds).toEqual([lowerRoleId])
        expect(manifest.features.moderation.channelIds).toEqual([textChannelId])

        expect(() =>
            defineCapabilities({
                basePermissions: ["NotAPermission" as never],
            }),
        ).toThrow(ConfigurationError)
        expect(() =>
            defineCapabilities({
                features: { bad: { permissions: [], channelIds: ["not-a-snowflake"] } },
            }),
        ).toThrow(ConfigurationError)
    })

    test("capabilitiesInviteUrl computes exact least-privilege permissions across base and selected features", () => {
        const manifest = defineCapabilities({
            basePermissions: ["ViewChannel"],
            features: {
                panels: {
                    permissions: ["ReadMessageHistory"],
                    channelPermissions: ["SendMessages", "AddReactions"],
                },
                roles: {
                    permissions: ["EmbedLinks"],
                    managedRoleIds: [lowerRoleId],
                },
            },
        })

        const fullBits = capabilitiesPermissions(manifest)
        expect(fullBits).toBe(
            permissionBits.from([
                "ViewChannel",
                "ReadMessageHistory",
                "SendMessages",
                "AddReactions",
                "EmbedLinks",
                "ManageRoles",
            ]),
        )

        const panelsOnlyUrl = capabilitiesInviteUrl("999001", manifest, { features: ["panels"] })
        const expectedPanelsBits = permissionBits.from([
            "ViewChannel",
            "ReadMessageHistory",
            "SendMessages",
            "AddReactions",
        ])
        expect(panelsOnlyUrl).toBe(
            `https://fluxer.com/oauth2/authorize?client_id=999001&scope=bot&permissions=${expectedPanelsBits.toString()}`,
        )

        const customOriginUrl = capabilitiesInviteUrl("999001", manifest, {
            features: ["panels"],
            includeChannelPermissions: false,
            webapp: "https://chat.example.org/",
        })
        const expectedNoChannelBits = permissionBits.from(["ViewChannel", "ReadMessageHistory"])
        expect(customOriginUrl).toBe(
            `https://chat.example.org/oauth2/authorize?client_id=999001&scope=bot&permissions=${expectedNoChannelBits.toString()}`,
        )

        expect(() => capabilitiesInviteUrl("999001", manifest, { features: ["missing" as never] })).toThrow(
            ConfigurationError,
        )
    })

    test("evaluatePreflight detects guild, channel, thread-parent, hierarchy and self-lockout problems", () => {
        const manifest = defineCapabilities({
            basePermissions: ["ViewChannel"],
            features: {
                announcements: {
                    permissions: ["ReadMessageHistory"],
                    channelPermissions: ["SendMessages", "EmbedLinks"],
                    channelIds: [textChannelId, threadChannelId],
                },
                roles: {
                    permissions: ["ManageRoles"],
                    managedRoleIds: [lowerRoleId, higherRoleId, "499"],
                },
                lockdown: {
                    permissions: ["ManageRoles"],
                    channelPermissions: ["ViewChannel", "SendMessages"],
                    channelIds: [textChannelId],
                    locksChannels: true,
                    lockPermissions: ["SendMessages"],
                },
            },
        })

        const roles = [
            makeRole(guildId, 0, Permissions.ViewChannel | Permissions.SendMessages, "@everyone"),
            makeRole(botRoleId, 5, Permissions.ReadMessageHistory | Permissions.ManageRoles, "Bot"),
            makeRole(lowerRoleId, 3, 0n, "Member"),
            makeRole(higherRoleId, 10, 0n, "Admin"),
        ]
        // Parent text channel denies SendMessagesInThreads and EmbedLinks to @everyone, so the thread loses SendMessages
        const textChannel = makeTextChannel(textChannelId, [
            {
                id: guildId,
                type: "role",
                allow: 0n,
                deny: Permissions.EmbedLinks | Permissions.SendMessagesInThreads,
            },
        ])
        const threadChannel = makeThreadChannel(threadChannelId, textChannelId)

        const report = evaluatePreflight(
            {
                guild: makeGuild(),
                botMember: makeBotMember(),
                roles,
                channels: [textChannel, threadChannel],
            },
            manifest,
        )

        expect(report.ok).toBe(false)
        expect(report.guildId).toBe(guildId)
        expect(Object.isFrozen(report)).toBe(true)
        // Serializable report: JSON.stringify must succeed with zero bigint values
        expect(() => JSON.stringify(report)).not.toThrow()

        // Text channel misses EmbedLinks
        expect(report.problems).toContainEqual({
            kind: "missingChannelPermissions",
            feature: "announcements",
            channelId: textChannelId,
            missingPermissions: ["EmbedLinks"],
        })
        // Thread channel evaluates against parent and applies SendMessagesInThreads -> SendMessages
        expect(report.problems).toContainEqual({
            kind: "missingChannelPermissions",
            feature: "announcements",
            channelId: threadChannelId,
            parentChannelId: textChannelId,
            missingPermissions: ["SendMessages", "EmbedLinks"],
        })
        // Higher role is unmanageable due to hierarchy while lower role passes; missing role 499 is reported
        expect(report.unmanageableRoleIds).toEqual([higherRoleId])
        expect(report.problems).toContainEqual({
            kind: "unmanageableRole",
            feature: "roles",
            roleId: higherRoleId,
            roleName: "Admin",
            hierarchyBlocked: true,
            missingManageRoles: false,
        })
        expect(report.problems).toContainEqual({
            kind: "missingRole",
            feature: "roles",
            roleId: "499",
        })
        // Self-lockout risk detected because denying @everyone SendMessages strips bot's SendMessages without an allow overwrite
        expect(report.problems).toContainEqual({
            kind: "selfLockoutRisk",
            feature: "lockdown",
            channelId: textChannelId,
            atRiskPermissions: ["SendMessages"],
        })
        expect(report.missingPermissions).toEqual(["EmbedLinks", "SendMessages"])
    })

    test("evaluatePreflight clears self-lockout risk when bot has Administrator or explicit bot allow overwrite", () => {
        const manifest = defineCapabilities({
            features: {
                lockdown: {
                    permissions: ["ManageRoles"],
                    channelPermissions: ["ViewChannel", "SendMessages"],
                    channelIds: [textChannelId],
                    locksChannels: true,
                    lockPermissions: ["SendMessages"],
                },
            },
        })

        // Case 1: Non-Admin bot WITH explicit member allow overwrite for SendMessages
        const protectedChannel = makeTextChannel(textChannelId, [
            { id: botId, type: "member", allow: Permissions.SendMessages | Permissions.ViewChannel, deny: 0n },
        ])
        const protectedReport = evaluatePreflight(
            {
                guild: makeGuild(),
                botMember: makeBotMember(),
                roles: [
                    makeRole(guildId, 0, Permissions.ViewChannel | Permissions.SendMessages, "@everyone"),
                    makeRole(botRoleId, 5, Permissions.ManageRoles, "Bot"),
                ],
                channels: [protectedChannel],
            },
            manifest,
        )
        expect(protectedReport.ok).toBe(true)
        expect(protectedReport.problems).toEqual([])

        // Case 2: Bot with Administrator has zero self-lockout risk even without member overwrites
        const adminReport = evaluatePreflight(
            {
                guild: makeGuild(),
                botMember: makeBotMember(),
                roles: [
                    makeRole(guildId, 0, 0n, "@everyone"),
                    makeRole(botRoleId, 5, Permissions.Administrator, "Bot"),
                ],
                channels: [makeTextChannel(textChannelId)],
            },
            manifest,
        )
        expect(adminReport.ok).toBe(true)
        expect(adminReport.problems).toEqual([])
    })

    test("formatPreflightFix produces crisp, period-free fixes for every problem kind", () => {
        const fixes = [
            formatPreflightFix({
                kind: "missingGuildPermissions",
                feature: null,
                missingPermissions: ["ViewChannel", "SendMessages"],
            }),
            formatPreflightFix({
                kind: "missingChannelPermissions",
                feature: "panels",
                channelId: textChannelId,
                parentChannelId: "499",
                missingPermissions: ["ManageRoles"],
            }),
            formatPreflightFix({
                kind: "unmanageableRole",
                feature: "roles",
                roleId: higherRoleId,
                roleName: "Admin",
                hierarchyBlocked: true,
                missingManageRoles: true,
            }),
            formatPreflightFix(
                {
                    kind: "unmanageableRole",
                    feature: "roles",
                    roleId: higherRoleId,
                    roleName: "Admin",
                    hierarchyBlocked: true,
                    missingManageRoles: false,
                },
                { useMentions: false },
            ),
            formatPreflightFix({
                kind: "unmanageableRole",
                feature: "roles",
                roleId: lowerRoleId,
                roleName: "Member",
                hierarchyBlocked: false,
                missingManageRoles: true,
            }),
            formatPreflightFix({ kind: "missingRole", feature: "roles", roleId: "499" }),
            formatPreflightFix({ kind: "missingChannel", feature: "panels", channelId: "599" }),
            formatPreflightFix({
                kind: "missingChannel",
                feature: "panels",
                channelId: textChannelId,
                parentOfThreadId: threadChannelId,
            }),
            formatPreflightFix({
                kind: "selfLockoutRisk",
                feature: "lockdown",
                channelId: textChannelId,
                atRiskPermissions: ["ViewChannel", "SendMessages"],
            }),
        ]

        expect(fixes[0]).toBe("Grant View channel and Send messages to the bot role")
        expect(fixes[1]).toBe("Grant Manage permissions to the bot in <#500> via parent <#499> for feature panels")
        expect(fixes[2]).toBe("Grant Manage roles to the bot role and move it above <@&402>")
        expect(fixes[3]).toBe('Move the bot role above role "Admin" (402)')
        expect(fixes[4]).toBe("Grant Manage roles to the bot role to manage <@&401>")
        for (const fix of fixes) {
            expect(fix.endsWith(".")).toBe(false)
            expect(fix).not.toContain(";")
            expect(fix).not.toContain("\u2014")
        }
    })

    test("preflightGuild fetches guild, roles, bot member, targeted channels and thread parents via default client", async () => {
        const manifest = defineCapabilities({
            basePermissions: ["ViewChannel"],
            features: {
                threads: {
                    permissions: [],
                    channelPermissions: ["SendMessages"],
                    channelIds: [threadChannelId, "999"],
                },
            },
        })
        const roles = [
            makeRole(guildId, 0, Permissions.ViewChannel | Permissions.SendMessagesInThreads, "@everyone"),
            makeRole(botRoleId, 5, Permissions.ViewChannel, "Bot"),
        ]
        const fetchedIds: string[] = []
        const client: PreflightClient<GuildOperationError | ChannelOperationError> = {
            guilds: { fetch: () => okAsync(makeGuild()) },
            roles: { fetchAll: () => okAsync(roles) },
            members: { fetchSelf: () => okAsync(makeBotMember()) },
            channels: {
                fetch: (id) => {
                    fetchedIds.push(id)
                    if (id === threadChannelId) return okAsync(makeThreadChannel(threadChannelId, textChannelId))
                    if (id === textChannelId) return okAsync(makeTextChannel(textChannelId))
                    return errAsync(
                        new ChannelOperationError({
                            operation: "channels.fetch",
                            reason: "notFound",
                            outcome: "rejected",
                            status: 404,
                            apiError: apiErrorDetail({ code: "UNKNOWN_CHANNEL" }),
                        }),
                    )
                },
            },
        }

        const res = await preflightGuild(client, guildId, manifest)
        expect(res.isOk()).toBe(true)
        if (res.isOk()) {
            // Thread parent was fetched automatically; missing channel 999 became a missingChannel problem
            expect(fetchedIds).toEqual([threadChannelId, "999", textChannelId])
            expect(res.value.ok).toBe(false)
            expect(res.value.problems).toEqual([{ kind: "missingChannel", feature: "threads", channelId: "999" }])
        }
    })

    test("preflightGuildEffect evaluates live snapshots on an Effect client", async () => {
        const manifest = defineCapabilities({
            basePermissions: ["ViewChannel", "SendMessages"],
        })
        const effectClient: PreflightEffectClient<GuildOperationError> = {
            guilds: { fetch: () => Effect.succeed(makeGuild()) },
            roles: {
                fetchAll: () =>
                    Effect.succeed([
                        makeRole(guildId, 0, Permissions.ViewChannel, "@everyone"),
                        makeRole(botRoleId, 5, Permissions.SendMessages, "Bot"),
                    ]),
            },
            members: { fetchSelf: () => Effect.succeed(makeBotMember()) },
        }

        const report = await Effect.runPromise(preflightGuildEffect(effectClient, guildId, manifest))
        expect(report.ok).toBe(true)
        expect(report.guildId).toBe(guildId)
    })

    // Fails on the old code: A feature without channels was checked in whatever channels other features made the SDK fetch
    test.each(["default", "effect"] as const)(
        "%s live preflight checks a feature without channels only when every channel was requested",
        async (api) => {
            const all = ["500", "501", "502"].map((id) => makeTextChannel(id))
            const roles = [
                makeRole(guildId, 0, Permissions.ViewChannel, "@everyone"),
                makeRole(botRoleId, 5, Permissions.SendMessages, "Bot"),
            ]
            const run = async (channelIds: readonly string[], fetchAllChannels: boolean) => {
                const manifest = defineCapabilities({
                    features: {
                        purge: { permissions: [], channelPermissions: ["ManageMessages"] },
                        lockdown: { permissions: [], locksChannels: true },
                        welcome: { permissions: [], channelPermissions: ["SendMessages"], channelIds },
                    },
                })
                const options = { fetchAllChannels }
                const report =
                    api === "default"
                        ? (
                              await preflightGuild(
                                  {
                                      guilds: { fetch: () => okAsync(makeGuild()) },
                                      roles: { fetchAll: () => okAsync(roles) },
                                      members: { fetchSelf: () => okAsync(makeBotMember()) },
                                      channels: {
                                          fetch: (id) => okAsync(all.find((channel) => channel.id === id)!),
                                          fetchAll: () => okAsync(all),
                                      },
                                  },
                                  guildId,
                                  manifest,
                                  options,
                              )
                          )._unsafeUnwrap()
                        : await Effect.runPromise(
                              preflightGuildEffect(
                                  {
                                      guilds: { fetch: () => Effect.succeed(makeGuild()) },
                                      roles: { fetchAll: () => Effect.succeed(roles) },
                                      members: { fetchSelf: () => Effect.succeed(makeBotMember()) },
                                      channels: {
                                          fetch: (id) => Effect.succeed(all.find((channel) => channel.id === id)!),
                                          fetchAll: () => Effect.succeed(all),
                                      },
                                  },
                                  guildId,
                                  manifest,
                                  options,
                              ),
                          )
                return report.problems.map((problem) => [
                    "feature" in problem ? problem.feature : null,
                    problem.kind,
                    "channelId" in problem ? problem.channelId : undefined,
                ])
            }
            for (const named of [[], ["500"], ["500", "501"]])
                expect(await run(named, false), named.join()).toEqual([["lockdown", "selfLockoutRisk", undefined]])
            const everywhere = await run(["500"], true)
            for (const feature of ["purge", "lockdown"])
                expect(everywhere.filter(([name]) => name === feature).map(([, , id]) => id)).toEqual([
                    "500",
                    "501",
                    "502",
                ])
        },
    )

    test("defineCapabilities rejects prototype-polluting feature names and capabilitiesInviteUrl strictly validates https webapp origins", () => {
        for (const reserved of ["__proto__", "constructor", "prototype"]) {
            const features: Record<string, { readonly permissions: readonly [] }> = {}
            Object.defineProperty(features, reserved, {
                value: { permissions: [] },
                enumerable: true,
                configurable: true,
            })
            expect(() => defineCapabilities({ features })).toThrow(ConfigurationError)
        }

        const manifest = defineCapabilities({ basePermissions: ["ViewChannel"] })
        expect(capabilitiesInviteUrl("999001", manifest, { webapp: "https://chat.example.org:8443" })).toBe(
            "https://chat.example.org:8443/oauth2/authorize?client_id=999001&scope=bot&permissions=1024",
        )

        const badOrigins = [
            "http://chat.example.org",
            "https://user:pass@chat.example.org",
            "https://chat.example.org/?extra=1",
            "https://chat.example.org/#frag",
            "https://chat.example.org?",
            "https://chat.example.org#",
            "https://chat.example.org/subpath",
            "javascript:alert(1)",
            "not-a-url",
        ]
        for (const webapp of badOrigins) {
            expect(() => capabilitiesInviteUrl("999001", manifest, { webapp })).toThrow(ConfigurationError)
        }
    })

    test("preflightGuild and preflightGuildEffect validate managedRoleIds up front and return ConfigurationError as typed failure", async () => {
        const manifest = defineCapabilities({ basePermissions: ["ViewChannel"] })
        let defaultFetchCalls = 0
        const defaultClient: PreflightClient<GuildOperationError> = {
            guilds: {
                fetch: () => {
                    defaultFetchCalls++
                    return okAsync(makeGuild())
                },
            },
            // Intentionally omit @everyone so evaluatePreflight fails with ConfigurationError post-fetch
            roles: { fetchAll: () => okAsync([makeRole(botRoleId, 5, Permissions.ViewChannel, "Bot")]) },
            members: { fetchSelf: () => okAsync(makeBotMember()) },
        }

        // Up-front managedRoleIds validation fails before touching client
        const badRoleRes = await preflightGuild(defaultClient, guildId, manifest, {
            managedRoleIds: ["not-a-snowflake"],
        })
        expect(badRoleRes.isErr() && badRoleRes.error instanceof ConfigurationError).toBe(true)
        expect(defaultFetchCalls).toBe(0)

        // Post-fetch evaluatePreflight ConfigurationError returns Err instead of rejecting ResultAsync
        const badSnapshotRes = await preflightGuild(defaultClient, guildId, manifest)
        expect(badSnapshotRes.isErr() && badSnapshotRes.error instanceof ConfigurationError).toBe(true)
        expect(defaultFetchCalls).toBe(1)

        // Effect counterpart returns typed Fail(ConfigurationError), never Die
        let effectFetchCalls = 0
        const effectClient: PreflightEffectClient<GuildOperationError> = {
            guilds: {
                fetch: () => {
                    effectFetchCalls++
                    return Effect.succeed(makeGuild())
                },
            },
            roles: { fetchAll: () => Effect.succeed([makeRole(botRoleId, 5, Permissions.ViewChannel, "Bot")]) },
            members: { fetchSelf: () => Effect.succeed(makeBotMember()) },
        }

        const effectBadManifest = await Effect.runPromiseExit(
            preflightGuildEffect(effectClient, guildId, { basePermissions: ["Bogus" as never] } as never),
        )
        expect(Exit.isFailure(effectBadManifest)).toBe(true)
        if (Exit.isFailure(effectBadManifest)) {
            expect(Cause.hasDies(effectBadManifest.cause)).toBe(false)
            expect(Cause.squash(effectBadManifest.cause)).toBeInstanceOf(ConfigurationError)
        }

        const effectBadManagedRole = await Effect.runPromiseExit(
            preflightGuildEffect(effectClient, guildId, manifest, { managedRoleIds: ["invalid"] }),
        )
        expect(Exit.isFailure(effectBadManagedRole)).toBe(true)
        if (Exit.isFailure(effectBadManagedRole)) {
            expect(Cause.hasDies(effectBadManagedRole.cause)).toBe(false)
            expect(Cause.squash(effectBadManagedRole.cause)).toBeInstanceOf(ConfigurationError)
        }
        expect(effectFetchCalls).toBe(0)

        const effectPostFetchBad = await Effect.runPromiseExit(preflightGuildEffect(effectClient, guildId, manifest))
        expect(Exit.isFailure(effectPostFetchBad)).toBe(true)
        if (Exit.isFailure(effectPostFetchBad)) {
            expect(Cause.hasDies(effectPostFetchBad.cause)).toBe(false)
            expect(Cause.squash(effectPostFetchBad.cause)).toBeInstanceOf(ConfigurationError)
        }
        expect(effectFetchCalls).toBe(1)
    })

    test("preflightGuild preserves rejected SDK defects and returns expected adapter failures", async () => {
        const manifest = defineCapabilities({ basePermissions: ["ViewChannel"] })
        const run = (error: unknown) =>
            preflightGuild(
                {
                    guilds: { fetch: () => Promise.reject(error) },
                    roles: { fetchAll: () => [] },
                    members: { fetchSelf: () => makeBotMember() },
                },
                guildId,
                manifest,
            )
        const defect = new SdkDefect("guilds.fetch")
        await expect(run(defect)).rejects.toBe(defect)
        const fault = new Error("adapter failure")
        await expect(run(fault)).rejects.toBe(fault)
        const expected = new ApplicationError("fetch", fault)
        const result = await run(expected)
        expect(result.isErr() && result.error).toBe(expected)
    })

    test("preflightGuild deduplicates missing thread parent fetches and propagates non-channel 404 errors", async () => {
        const threadOne = "511"
        const threadTwo = "512"
        const sharedParent = "510"
        const manifest = defineCapabilities({
            features: {
                threads: {
                    permissions: [],
                    channelPermissions: ["SendMessages"],
                    channelIds: [threadOne, threadTwo],
                },
            },
        })
        const roles = [
            makeRole(guildId, 0, Permissions.ViewChannel | Permissions.SendMessagesInThreads, "@everyone"),
            makeRole(botRoleId, 5, Permissions.ViewChannel, "Bot"),
        ]
        const fetchedIds: string[] = []
        const unknownChannelErr = new ChannelOperationError({
            operation: "channels.fetch",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
            apiError: apiErrorDetail({ code: "UNKNOWN_CHANNEL" }),
        })
        const client: PreflightClient<GuildOperationError | ChannelOperationError> = {
            guilds: { fetch: () => okAsync(makeGuild()) },
            roles: { fetchAll: () => okAsync(roles) },
            members: { fetchSelf: () => okAsync(makeBotMember()) },
            channels: {
                fetch: (id) => {
                    fetchedIds.push(id)
                    if (id === threadOne) return okAsync(makeThreadChannel(threadOne, sharedParent))
                    if (id === threadTwo) return okAsync(makeThreadChannel(threadTwo, sharedParent))
                    return errAsync(unknownChannelErr)
                },
            },
        }

        const res = await preflightGuild(client, guildId, manifest)
        expect(res.isOk()).toBe(true)
        expect(fetchedIds).toEqual([threadOne, threadTwo, sharedParent])

        // Non-UNKNOWN_CHANNEL 404 is NOT treated as missingChannel
        const wrongResource404 = new ChannelOperationError({
            operation: "channels.fetch",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
            apiError: apiErrorDetail({ code: "UNKNOWN_GUILD" }),
        })
        const nonChannelClient: PreflightClient<GuildOperationError | ChannelOperationError> = {
            guilds: { fetch: () => okAsync(makeGuild()) },
            roles: { fetchAll: () => okAsync(roles) },
            members: { fetchSelf: () => okAsync(makeBotMember()) },
            channels: {
                fetch: () => errAsync(wrongResource404),
            },
        }
        const wrongRes = await preflightGuild(nonChannelClient, guildId, manifest)
        expect(wrongRes.isErr()).toBe(true)
        if (wrongRes.isErr()) expect(wrongRes.error).toBe(wrongResource404)
    })

    test("default and Effect SDK Client types satisfy preflight client interfaces without casts", () => {
        const manifest = defineCapabilities({ basePermissions: ["ViewChannel"] })
        const checkDefault = (client: DefaultClient) => preflightGuild(client, guildId, manifest)
        const checkEffect = (client: EffectClient) => preflightGuildEffect(client, guildId, manifest)
        expect(typeof checkDefault).toBe("function")
        expect(typeof checkEffect).toBe("function")
    })
})
