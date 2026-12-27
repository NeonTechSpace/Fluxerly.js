import { createHash } from "node:crypto"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import { describe, expect, test } from "vitest"
import { apiErrorDetail, apiErrorHint } from "../../src/api-errors.js"
import { AuditLogActions } from "../../src/audit-logs.js"
import { ChannelType, type GuildChannel, type GuildPublicThreadChannel } from "../../src/channels.js"
import type { ConnectionState } from "../../src/client.js"
import { ClientClosedError } from "../../src/errors.js"
import type { VoiceState } from "../../src/events.js"
import { Permissions, type Guild, type GuildMember, type GuildRole } from "../../src/guilds.js"
import { permissionBits } from "../../src/helpers.js"
import { InputValidationFailure } from "../../src/input-validation.js"
import { MessageFlags, MessageType } from "../../src/messages.js"
import { StagePrivacyLevel } from "../../src/stages.js"
import { VoiceError } from "../../src/voice.js"
import { decodeGuildChannel } from "../../src/internal/channel-decode.js"
import { channelCreate, channelEdit } from "../../src/internal/channels.js"
import { CountOwner } from "../../src/internal/counts.js"
import { decodeVoiceServerUpdate } from "../../src/internal/decode/voice.js"
import { EventBus } from "../../src/internal/events.js"
import { routeDispatch } from "../../src/internal/gateway/dispatch-table.js"
import {
    automaticIgnoredEvents,
    automaticNeeds,
    eventDispatchTypes,
} from "../../src/internal/gateway/event-dispatches.js"
import { decodeGuild, decodeGuildLifecycleEvent, decodeVoiceState } from "../../src/internal/guilds.js"
import { instanceConfiguration, InstanceResolver, type InstanceEndpointContext } from "../../src/internal/instance.js"
import { makeLogicalScheduler } from "../../src/internal/logical-scheduler.js"
import { permissionLabel } from "../../src/internal/permission-labels.js"
import { calculatePermissions } from "../../src/internal/permissions.js"
import { IdentifyFlag } from "../../src/internal/protocol/gateway.js"
import { rateLimitParameters } from "../../src/internal/rate-limit-templates.js"
import { rateRoute } from "../../src/internal/rate-limits.js"
import { buildChannelRequest } from "../../src/internal/rest/resources.js"
import { RestRuntime } from "../../src/internal/rest/runtime.js"
import { prepareUploads } from "../../src/internal/rest/uploads.js"
import {
    decodeStageCounts,
    decodeStageCountsUpdate,
    decodeStageInstance,
    decodeStageVoiceStatesSync,
    decodeVoiceJoinQueued,
    stageInstanceCreate,
    stageInstanceDelete,
    stageInstanceEdit,
    stageInstanceFetch,
    voiceStateFetchSelf,
    voiceStateFetchUser,
    voiceStateUpdateSelf,
    voiceStateUpdateUser,
} from "../../src/internal/stages.js"
import { AttachmentTransferSource } from "../../src/internal/transfer-source.js"
import { VoiceStateCache } from "../../src/internal/voice-cache.js"
import { joinVoiceAndWait, type VoiceJoinWaitHost } from "../../src/internal/voice-workflow.js"

const allPermissions = (1n << 64n) - 1n

function wireVoiceState(overrides: Record<string, unknown> = {}) {
    return {
        guild_id: "100",
        channel_id: "200",
        user_id: "300",
        connection_id: "conn-1",
        session_id: "session-1",
        mute: false,
        deaf: false,
        self_mute: false,
        self_deaf: false,
        is_mobile: false,
        suppress: true,
        request_to_speak_timestamp: "2026-10-01T12:00:00.000Z",
        self_video: false,
        self_stream: false,
        viewer_stream_keys: [],
        e2ee_capable: false,
        p2p: false,
        version: 1,
        ...overrides,
    }
}

function makeVoiceState(overrides: Partial<VoiceState> = {}): VoiceState {
    return Object.freeze({
        guildId: "100",
        channelId: "200",
        userId: "300",
        connectionId: "conn-1",
        isMuted: false,
        isDeafened: false,
        isSelfMuted: false,
        isSelfDeafened: false,
        isMobile: false,
        isSuppressed: true,
        requestToSpeakTimestamp: null,
        isSelfVideoOn: false,
        isSelfStreaming: false,
        isE2eeCapable: false,
        isPeerToPeer: false,
        isFluxerVoice: false,
        viewerStreamKeys: Object.freeze([]),
        ...overrides,
    })
}

function wireStageInstance(overrides: Record<string, unknown> = {}) {
    return {
        id: "500",
        guild_id: "100",
        channel_id: "200",
        topic: "Release Q&A",
        privacy_level: StagePrivacyLevel.GuildOnly,
        discoverable_disabled: true,
        guild_scheduled_event_id: null,
        ...overrides,
    }
}

describe("Stage channels, guild/audit/message/count/instance drift", () => {
    test("decodes ChannelType.Stage (13), strips rtcP2p, and enforces stage create/edit limits", () => {
        expect(ChannelType.Stage).toBe(13)

        const decoded = decodeGuildChannel({
            id: "200",
            guild_id: "100",
            type: 13,
            name: "town-hall",
            topic: "Weekly",
            bitrate: 64_000,
            user_limit: 5_000,
            voice_connection_limit: 10,
            rtc_region: "us-east",
            rtc_p2p: true,
            last_message_id: "900",
            last_pin_timestamp: "2026-10-01T00:00:00.000Z",
            rate_limit_per_user: 5,
            permission_overwrites: [],
        })
        expect(decoded).toMatchObject({
            id: "200",
            guildId: "100",
            type: ChannelType.Stage,
            name: "town-hall",
            topic: "Weekly",
            bitrate: 64_000,
            userLimit: 5_000,
            voiceConnectionLimit: 10,
            rtcRegion: "us-east",
            lastMessageId: "900",
            lastPinTimestamp: "2026-10-01T00:00:00.000Z",
            rateLimitPerUser: 5,
        })
        expect(decoded).not.toHaveProperty("rtcP2p")
        expect(decoded).not.toHaveProperty("rawType")
        expect(decodeGuildChannel({ id: "200", guild_id: "100", type: 13, rtc_p2p: "yes" })).toBeUndefined()

        // Stage create bounds: bitrate 8,000..64,000 and userLimit 0..10,000
        const created = channelCreate("100", {
            type: ChannelType.Stage,
            name: "town-hall",
            bitrate: 64_000,
            userLimit: 10_000,
        })
        expect(created).not.toBeInstanceOf(InputValidationFailure)
        if (!(created instanceof InputValidationFailure)) {
            expect(JSON.parse(created.json!)).toMatchObject({
                type: 13,
                name: "town-hall",
                bitrate: 64_000,
                user_limit: 10_000,
            })
        }
        expect(channelCreate("100", { type: ChannelType.Stage, name: "town-hall", bitrate: 7_999 })).toBeInstanceOf(
            InputValidationFailure,
        )
        expect(channelCreate("100", { type: ChannelType.Stage, name: "town-hall", bitrate: 64_001 })).toBeInstanceOf(
            InputValidationFailure,
        )
        expect(channelCreate("100", { type: ChannelType.Stage, name: "town-hall", userLimit: 10_001 })).toBeInstanceOf(
            InputValidationFailure,
        )
        // Voice channel create still caps userLimit at 99 while edit widens to 10,000
        expect(channelCreate("100", { type: ChannelType.Voice, name: "voice", userLimit: 100 })).toBeInstanceOf(
            InputValidationFailure,
        )
        expect(channelEdit("200", { userLimit: 10_000 })).not.toBeInstanceOf(InputValidationFailure)
        expect(channelEdit("200", { userLimit: 10_001 })).toBeInstanceOf(InputValidationFailure)
    })

    test("exposes stage audit-log actions, message types/flags, guild maxStageVideoChannelUsers and voiceState timestamp", () => {
        expect(AuditLogActions.StageInstanceCreate).toBe(83)
        expect(AuditLogActions.StageInstanceUpdate).toBe(84)
        expect(AuditLogActions.StageInstanceDelete).toBe(85)

        expect(MessageType.StageStart).toBe(27)
        expect(MessageType.StageEnd).toBe(28)
        expect(MessageType.StageSpeaker).toBe(29)
        expect(MessageType.StageRaiseHand).toBe(30)
        expect(MessageType.StageTopic).toBe(31)
        expect(MessageFlags.StageEndedAutomatically).toBe(1 << 24)

        const guild = { id: "100", owner_id: "1", name: "Guild", features: ["STAGE_CHANNELS_DISABLED"] }
        expect(decodeGuild({ ...guild, max_stage_video_channel_users: 50 })?.maxStageVideoChannelUsers).toBe(50)
        expect(decodeGuild({ ...guild, max_stage_video_channel_users: 0 })?.maxStageVideoChannelUsers).toBe(0)
        expect(decodeGuild(guild)?.maxStageVideoChannelUsers).toBeUndefined()
        expect(decodeGuild({ ...guild, max_stage_video_channel_users: -1 })).toBeUndefined()

        const vs = decodeVoiceState(wireVoiceState()) as VoiceState & { requestToSpeakTimestamp: string | null }
        expect(vs.requestToSpeakTimestamp).toBe("2026-10-01T12:00:00.000Z")
        const vsOmitted = decodeVoiceState(wireVoiceState({ request_to_speak_timestamp: undefined })) as VoiceState & {
            requestToSpeakTimestamp: string | null
        }
        expect(vsOmitted.requestToSpeakTimestamp).toBeNull()
        expect(decodeVoiceState(wireVoiceState({ request_to_speak_timestamp: "not-a-timestamp" }))).toBeUndefined()
    })

    test("decodes GUILD_CREATE stage_instances and stage_counts and rejects mismatched or duplicate entries", () => {
        const base = {
            id: "100",
            properties: { id: "100", owner_id: "1", name: "Guild", features: [] },
            unavailable: false,
            stage_instances: [wireStageInstance()],
            stage_counts: [
                { channel_id: "200", listener_count: 15, speaker_count: 2, request_count: 3, video_enabled: true },
            ],
        }
        const decoded = decodeGuildLifecycleEvent("GUILD_CREATE", base) as Record<string, unknown>
        expect(decoded).toBeDefined()
        expect(decoded.stageInstances).toEqual([
            {
                id: "500",
                guildId: "100",
                channelId: "200",
                topic: "Release Q&A",
                privacyLevel: 2,
                discoverableDisabled: true,
                guildScheduledEventId: null,
            },
        ])
        expect(decoded.stageCounts).toEqual([
            { channelId: "200", listenerCount: 15, speakerCount: 2, requestCount: 3, videoEnabled: true },
        ])
        // Cross-guild stage instance or duplicate channel counts fail
        expect(
            decodeGuildLifecycleEvent("GUILD_CREATE", {
                ...base,
                stage_instances: [wireStageInstance({ guild_id: "999" })],
            }),
        ).toBeUndefined()
        expect(
            decodeGuildLifecycleEvent("GUILD_CREATE", {
                ...base,
                stage_counts: [base.stage_counts[0], base.stage_counts[0]],
            }),
        ).toBeUndefined()
    })

    test("decodes optional listener_count on channel member counts", async () => {
        const owner = new CountOwner()
        let capturedNonce = ""
        owner.attach(
            () => undefined,
            (_guildId, _channelIds, nonce) => {
                capturedNonce = nonce
                return undefined
            },
            0,
        )
        const pending = Effect.runPromise(owner.fetchChannels("100", ["200", "201"]))
        owner.receiveChannelMemberCounts({
            nonce: capturedNonce,
            counts: [
                { guild_id: "100", channel_id: "200", member_count: 50, online_count: 20, listener_count: 12 },
                { guild_id: "100", channel_id: "201", member_count: 10, online_count: 4 },
            ],
        })
        const result = await pending
        expect(result.counts).toEqual([
            { guildId: "100", channelId: "200", memberCount: 50, onlineCount: 20, listenerCount: 12 },
            { guildId: "100", channelId: "201", memberCount: 10, onlineCount: 4 },
        ])
        owner.close()
    })

    test("parses discovery version string, defaults omitted version to null, and rejects non-string version", async () => {
        const baseDoc = {
            api_code_version: 1,
            endpoints: {
                api_public: "https://api.example.test",
                gateway: "wss://gw.example.test",
                media: "https://media.example.test",
                static_cdn: "https://cdn.example.test",
                webapp: "https://app.example.test",
                invite: "https://invite.example.test",
            },
            features: { presigned_attachment_uploads: false },
        }
        const config = instanceConfiguration({ url: "https://example.test" })
        if (config instanceof Error) throw config

        const runResolve = async (doc: Record<string, unknown>) => {
            const scope = Effect.runSync(Scope.make())
            const resolver = new InstanceResolver(config, scope, {
                http: async () => Response.json(doc),
            })
            try {
                return await Effect.runPromiseExit(resolver.resolveInfo())
            } finally {
                await Effect.runPromise(resolver.shutdown())
                await Effect.runPromise(Scope.close(scope, Exit.void))
            }
        }

        const withVersion = await runResolve({ ...baseDoc, version: "2026.11.0" })
        expect(Exit.isSuccess(withVersion) && withVersion.value.version).toBe("2026.11.0")

        const withoutVersion = await runResolve(baseDoc)
        expect(Exit.isSuccess(withoutVersion) && withoutVersion.value.version).toBeNull()

        const badVersion = await runResolve({ ...baseDoc, version: 123 })
        expect(Exit.isFailure(badVersion)).toBe(true)
    })
})

describe("Permissions.RequestToSpeak, Permissions.ModerateStage and perm_core channel applicability", () => {
    const guild: Guild = { id: "100", ownerId: "1", name: "Guild", features: [] }
    const member: GuildMember = {
        guildId: "100",
        userId: "2",
        username: "member",
        isBot: false,
        roleIds: [],
        joinedAt: "2026-01-01T00:00:00.000Z",
    }
    const stageOnly = Permissions.RequestToSpeak | Permissions.ModerateStage
    const baseBits =
        Permissions.ViewChannel |
        Permissions.Connect |
        Permissions.Speak |
        Permissions.UseVad |
        Permissions.PrioritySpeaker |
        Permissions.DeafenMembers |
        Permissions.RequestToSpeak |
        Permissions.ModerateStage |
        Permissions.MuteMembers
    const roles: readonly GuildRole[] = [
        {
            id: "100",
            guildId: "100",
            name: "@everyone",
            permissions: baseBits,
            position: 0,
            color: 0,
            hoist: false,
            mentionable: false,
            managed: false,
        },
    ]

    test("defines RequestToSpeak at bit 32 and ModerateStage at bit 55 with Fluxer's English labels and permissionBits support", () => {
        expect(Permissions.RequestToSpeak).toBe(1n << 32n)
        expect(permissionLabel("RequestToSpeak")).toBe("Request to speak")
        expect(Permissions.ModerateStage).toBe(1n << 55n)
        expect(Permissions.ModerateStage).toBe(36_028_797_018_963_968n)
        expect(permissionLabel("ModerateStage")).toBe("Moderate stage")
        expect(permissionBits.label("ModerateStage")).toBe("Moderate stage")
        expect(permissionBits.from(["ModerateStage"])).toBe(1n << 55n)
        expect(permissionBits.has(Permissions.ModerateStage, "ModerateStage")).toBe(true)
        expect(permissionBits.inspect(Permissions.ModerateStage)).toEqual({
            names: ["ModerateStage"],
            unknownBits: 0n,
        })
    })

    test("applies perm_core channel mask for non-admins and leaves owners/admins/untyped channels unmasked", () => {
        const calc = (
            channel?: GuildChannel,
            overrides: { owner?: boolean; admin?: boolean; parentChannel?: GuildChannel } = {},
        ) =>
            Effect.runSync(
                calculatePermissions({
                    guild: overrides.owner ? { ...guild, ownerId: "2" } : guild,
                    member,
                    roles: overrides.admin
                        ? [{ ...roles[0]!, permissions: baseBits | Permissions.Administrator }]
                        : roles,
                    ...(channel === undefined ? {} : { channel }),
                    ...(overrides.parentChannel === undefined ? {} : { parentChannel: overrides.parentChannel }),
                }),
            )

        const stage: GuildChannel = { id: "200", guildId: "100", type: ChannelType.Stage, permissionOverwrites: [] }
        const text: GuildChannel = { id: "201", guildId: "100", type: ChannelType.Text, permissionOverwrites: [] }
        const voice: GuildChannel = { id: "202", guildId: "100", type: ChannelType.Voice, permissionOverwrites: [] }
        const category: GuildChannel = {
            id: "203",
            guildId: "100",
            type: ChannelType.Category,
            permissionOverwrites: [],
        }
        const announcement: GuildChannel = {
            id: "205",
            guildId: "100",
            type: ChannelType.Announcement,
            permissionOverwrites: [],
        }
        const forum: GuildChannel = { id: "206", guildId: "100", type: ChannelType.Forum, permissionOverwrites: [] }
        const thread: GuildPublicThreadChannel = {
            id: "207",
            guildId: "100",
            parentId: "201",
            ownerId: "1",
            name: "thread",
            archived: false,
            locked: false,
            autoArchiveMinutes: 4320,
            archiveTimestamp: "2026-10-01T00:00:00.000Z",
            createdAt: "2026-10-01T00:00:00.000Z",
            type: ChannelType.PublicThread,
        }

        // Guild-level calculation keeps everything
        expect(calc()).toBe(baseBits)
        // Stage strips Speak, UseVad, PrioritySpeaker, DeafenMembers and keeps RequestToSpeak and ModerateStage
        const stageResult = calc(stage)
        expect(stageResult & Permissions.RequestToSpeak).toBe(Permissions.RequestToSpeak)
        expect(stageResult & Permissions.ModerateStage).toBe(Permissions.ModerateStage)
        expect(stageResult & Permissions.MuteMembers).toBe(Permissions.MuteMembers)
        expect(stageResult & Permissions.Speak).toBe(0n)
        expect(stageResult & Permissions.UseVad).toBe(0n)
        expect(stageResult & Permissions.PrioritySpeaker).toBe(0n)
        expect(stageResult & Permissions.DeafenMembers).toBe(0n)

        // Text, Voice, Announcement, Forum and Threads strip RequestToSpeak and ModerateStage
        expect(calc(text)).toBe(baseBits & ~stageOnly)
        expect(calc(voice)).toBe(baseBits & ~stageOnly)
        expect(calc(announcement)).toBe(baseBits & ~stageOnly)
        expect(calc(forum)).toBe(baseBits & ~stageOnly)
        expect(calc(thread, { parentChannel: text })).toBe(baseBits & ~stageOnly & ~Permissions.SendMessages)
        // Category keeps all bits including RequestToSpeak and ModerateStage
        expect(calc(category)).toBe(baseBits)
        // Owner and Administrator stay unmasked even in Stage/Text
        expect(calc(stage, { owner: true })).toBe(allPermissions)
        expect(calc(stage, { admin: true })).toBe(allPermissions)
        expect(calc(text, { admin: true })).toBe(allPermissions)
        // Minimal untyped fixture preserves legacy unmasked behavior
        const untyped = { id: "204", guildId: "100", permissionOverwrites: [] } as unknown as GuildChannel
        expect(calc(untyped)).toBe(baseBits)
    })
})

describe("Stage REST builders, decoders, gateway dispatches and VoiceStateCache.replaceChannel", () => {
    test("builds and validates stage instance and guild voice-state REST requests", () => {
        const createReq = stageInstanceCreate({
            channelId: "200",
            topic: "Weekly Town Hall",
            privacyLevel: StagePrivacyLevel.GuildOnly,
            sendStartNotification: true,
            guildScheduledEventId: null,
        })
        expect(createReq).not.toBeInstanceOf(InputValidationFailure)
        if (!(createReq instanceof InputValidationFailure)) {
            expect(createReq.method).toBe("POST")
            expect(createReq.path).toBe("/stage-instances")
            expect(createReq.audited).toBe(true)
            expect(JSON.parse(createReq.json!)).toEqual({
                channel_id: "200",
                topic: "Weekly Town Hall",
                privacy_level: 2,
                send_start_notification: true,
                guild_scheduled_event_id: null,
            })
            expect(createReq.decode(wireStageInstance())).toMatchObject({ id: "500", channelId: "200" })
            expect(createReq.decode(wireStageInstance({ channel_id: "999" }))).toBeUndefined()
        }
        expect(stageInstanceCreate({ channelId: "200", topic: "   " })).toBeInstanceOf(InputValidationFailure)
        expect(stageInstanceEdit("200", {})).toBeInstanceOf(InputValidationFailure)

        const fetchReq = stageInstanceFetch("200")
        expect(fetchReq).not.toBeInstanceOf(InputValidationFailure)
        if (!(fetchReq instanceof InputValidationFailure)) {
            expect(fetchReq.path).toBe("/stage-instances/200")
            expect(fetchReq.bucket).toBe("stage_instance:read")
        }

        const editReq = stageInstanceEdit("200", { topic: "Updated topic" })
        expect(editReq).not.toBeInstanceOf(InputValidationFailure)
        if (!(editReq instanceof InputValidationFailure)) {
            expect(editReq.method).toBe("PATCH")
            expect(editReq.path).toBe("/stage-instances/200")
            expect(editReq.audited).toBe(true)
        }

        const delReq = stageInstanceDelete("200", { disconnectAll: true })
        expect(delReq).not.toBeInstanceOf(InputValidationFailure)
        if (!(delReq instanceof InputValidationFailure)) {
            expect(delReq.method).toBe("DELETE")
            expect(delReq.path).toBe("/stage-instances/200?disconnect_all=true")
            expect(delReq.status).toBe(204)
        }
        // buildChannelRequest accepts disconnectAll for stage delete
        const builtDelete = buildChannelRequest(() => stageInstanceDelete("200", { disconnectAll: true }), {
            disconnectAll: true,
            auditReason: "Stage ended",
        } as Record<string, unknown>)
        expect("optionKeys" in builtDelete && builtDelete.optionKeys).toContain("disconnectAll")
        expect("optionKeys" in builtDelete && builtDelete.optionKeys).toContain("auditReason")

        const selfGet = voiceStateFetchSelf("100")
        expect(selfGet).not.toBeInstanceOf(InputValidationFailure)
        if (!(selfGet instanceof InputValidationFailure)) {
            expect(selfGet.path).toBe("/guilds/100/voice-states/@me")
            expect(selfGet.decode(wireVoiceState())).toMatchObject({ guildId: "100", userId: "300" })
        }

        const userGet = voiceStateFetchUser({ guildId: "100", userId: "300" })
        expect(userGet).not.toBeInstanceOf(InputValidationFailure)
        if (!(userGet instanceof InputValidationFailure)) {
            expect(userGet.path).toBe("/guilds/100/voice-states/300")
            expect(userGet.decode(wireVoiceState({ user_id: "999" }))).toBeUndefined()
        }

        const selfPatch = voiceStateUpdateSelf("100", {
            channelId: "200",
            suppress: false,
            requestToSpeakTimestamp: "2026-10-01T24:00:00.000Z",
        })
        expect(selfPatch).not.toBeInstanceOf(InputValidationFailure)
        if (!(selfPatch instanceof InputValidationFailure)) {
            expect(selfPatch.path).toBe("/guilds/100/voice-states/@me")
            expect(selfPatch.status).toBe(204)
            expect(JSON.parse(selfPatch.json!)).toEqual({
                channel_id: "200",
                suppress: false,
                request_to_speak_timestamp: "2026-10-02T00:00:00.000Z",
            })
        }

        const userPatch = voiceStateUpdateUser({ guildId: "100", userId: "300" }, { channelId: "200", suppress: true })
        expect(userPatch).not.toBeInstanceOf(InputValidationFailure)
        if (!(userPatch instanceof InputValidationFailure)) {
            expect(userPatch.path).toBe("/guilds/100/voice-states/300")
            expect(JSON.parse(userPatch.json!)).toEqual({ channel_id: "200", suppress: true })
        }
    })

    test("decodes and routes all 6 stage/voice-join dispatches and updates VOICE_SERVER_UPDATE room/shard", () => {
        expect(decodeStageInstance(wireStageInstance())).toMatchObject({ id: "500", topic: "Release Q&A" })
        expect(
            decodeStageCounts({
                channel_id: "200",
                listener_count: 10,
                speaker_count: 2,
                request_count: 1,
                video_enabled: false,
            }),
        ).toEqual({ channelId: "200", listenerCount: 10, speakerCount: 2, requestCount: 1, videoEnabled: false })
        expect(
            decodeStageCountsUpdate({
                guild_id: "100",
                channel_id: "200",
                listener_count: 10,
                speaker_count: 2,
                request_count: 1,
                video_enabled: true,
            }),
        ).toEqual({
            guildId: "100",
            channelId: "200",
            listenerCount: 10,
            speakerCount: 2,
            requestCount: 1,
            videoEnabled: true,
        })
        expect(
            decodeStageVoiceStatesSync({
                guild_id: "100",
                channel_id: "200",
                voice_states: [wireVoiceState()],
            }),
        ).toMatchObject({ guildId: "100", channelId: "200", voiceStates: [{ userId: "300" }] })
        // Rejects mismatched channel_id or duplicate connection_id
        expect(
            decodeStageVoiceStatesSync({
                guild_id: "100",
                channel_id: "200",
                voice_states: [wireVoiceState({ channel_id: "201" })],
            }),
        ).toBeUndefined()
        expect(decodeVoiceJoinQueued({ guild_id: "100", channel_id: "200", retry_after_ms: 1_500 })).toEqual({
            guildId: "100",
            channelId: "200",
            retryAfterMs: 1_500,
        })

        // VOICE_SERVER_UPDATE room & shard
        const grant = decodeVoiceServerUpdate({
            connection_id: "c1",
            channel_id: "200",
            guild_id: "100",
            endpoint: "wss://rtc.example.test",
            token: "tok",
            room: "stage-200-s1",
            shard: 1,
        })
        expect(grant).toMatchObject({ room: "stage-200-s1", shard: 1 })
        const grantDefault = decodeVoiceServerUpdate({ connection_id: "c1", channel_id: "200" })
        expect(grantDefault).toMatchObject({ room: null, shard: null })
        expect(decodeVoiceServerUpdate({ connection_id: "c1", channel_id: "200", shard: -1 })).toBeUndefined()

        // Dispatch table routing
        const emitted: Array<{ event: string; value: unknown }> = []
        const sinks = {
            emit: (event: string, value: unknown) => void emitted.push({ event, value }),
            bytes: 128,
        }
        const ctx = { messageDecoder: () => undefined, inviteBase: "https://fluxer.gg" }
        const cases: Array<[string, unknown, string]> = [
            ["STAGE_INSTANCE_CREATE", wireStageInstance(), "stageInstanceCreate"],
            ["STAGE_INSTANCE_UPDATE", wireStageInstance({ topic: "New" }), "stageInstanceUpdate"],
            ["STAGE_INSTANCE_DELETE", wireStageInstance(), "stageInstanceDelete"],
            [
                "STAGE_COUNTS_UPDATE",
                {
                    guild_id: "100",
                    channel_id: "200",
                    listener_count: 5,
                    speaker_count: 1,
                    request_count: 0,
                    video_enabled: true,
                },
                "stageCountsUpdate",
            ],
            [
                "STAGE_VOICE_STATES_SYNC",
                { guild_id: "100", channel_id: "200", voice_states: [wireVoiceState()] },
                "stageVoiceStatesSync",
            ],
            ["VOICE_JOIN_QUEUED", { guild_id: "100", channel_id: "200", retry_after_ms: 500 }, "voiceJoinQueued"],
        ]
        for (const [type, body, expectedEvent] of cases) {
            const res = routeDispatch(type, body, ctx as never, sinks as never)
            expect(res.kind).toBe("delivered")
            expect(emitted.at(-1)?.event).toBe(expectedEvent)
        }

        // Event filter defaults: VOICE_JOIN_QUEUED is always needed, STAGE_VOICE_STATES_SYNC kept when voiceStates cache enabled
        expect(eventDispatchTypes.stageInstanceCreate).toEqual(["STAGE_INSTANCE_CREATE"])
        expect(eventDispatchTypes.voiceJoinQueued).toEqual(["VOICE_JOIN_QUEUED"])
        expect(automaticIgnoredEvents(new Set(), automaticNeeds([]))).not.toContain("VOICE_JOIN_QUEUED")
        expect(automaticIgnoredEvents(new Set(), automaticNeeds([]))).toContain("STAGE_VOICE_STATES_SYNC")
        expect(automaticIgnoredEvents(new Set(), automaticNeeds(["voiceStates"]))).not.toContain(
            "STAGE_VOICE_STATES_SYNC",
        )
    })

    test("VoiceStateCache.replaceChannel preserves self connection and leaves other channels untouched", () => {
        const cache = new VoiceStateCache({ maxEntries: 100, maxBytes: 1_000_000, maxAgeMs: 60_000 }, () => 1_000)
        const botSelf = makeVoiceState({ userId: "1", connectionId: "self-conn", channelId: "200" })
        const oldSpeaker = makeVoiceState({
            userId: "2",
            connectionId: "old-spk",
            channelId: "200",
            isSuppressed: false,
        })
        const otherChannel = makeVoiceState({ userId: "3", connectionId: "other-ch", channelId: "201" })
        cache.replaceGuild("100", [botSelf, oldSpeaker, otherChannel])

        const newSpeaker = makeVoiceState({
            userId: "4",
            connectionId: "new-spk",
            channelId: "200",
            isSuppressed: false,
        })
        cache.replaceChannel("100", "200", [newSpeaker], "1")

        expect(cache.get("100", "self-conn")).toEqual(botSelf)
        expect(cache.get("100", "old-spk")).toBeUndefined()
        expect(cache.get("100", "new-spk")).toEqual(newSpeaker)
        expect(cache.get("100", "other-ch")).toEqual(otherChannel)

        // Empty sync removes non-self entries in channel 200 while keeping self and other channels
        cache.replaceChannel("100", "200", [], "1")
        expect(cache.getChannel("100", "200")).toEqual([botSelf])
        expect(cache.getChannel("100", "201")).toEqual([otherChannel])
        cache.close()
    })

    test("joinVoiceAndWait refuses immediately on STAGE_* opcode 12 errors", async () => {
        for (const code of ["STAGE_FULL", "STAGE_CLIENT_UNSUPPORTED", "STAGE_CHANNELS_UNAVAILABLE"]) {
            const events = new EventBus()
            const host: VoiceJoinWaitHost = {
                state: {
                    closingOrClosed: () => false,
                    plan: { totalShards: 1 },
                    shards: new Map([
                        [
                            0,
                            {
                                state: "Connected" as ConnectionState,
                                submit: (_op, _d, sent) =>
                                    Effect.sync(() => {
                                        sent?.()
                                        queueMicrotask(() => {
                                            events.offer(
                                                "gatewayError",
                                                Object.freeze({
                                                    shardId: 0,
                                                    d: Object.freeze({ code, message: code }),
                                                }),
                                                64,
                                                0,
                                            )
                                        })
                                    }),
                            },
                        ],
                    ]),
                    subscribeGateway: () => () => undefined,
                },
                events,
            }
            const exit = await Effect.runPromiseExit(
                joinVoiceAndWait(host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const fail = exit.cause.reasons.find((r) => r._tag === "Fail")
                expect(fail?._tag === "Fail" && fail.error).toBeInstanceOf(VoiceError)
                if (fail?._tag === "Fail" && fail.error instanceof VoiceError) {
                    expect(fail.error.reason).toBe("refused")
                    expect(fail.error.gatewayErrorCode).toBe(code)
                }
            }
            events.stop()
        }
    })
})

describe("API error codes, rate-limit templates, IdentifyFlag and multipart upload abort", () => {
    test("recognizes all 15 stage/channel API error codes, 2 validation codes, 5 rate-limit templates and IdentifyFlag.stageChannels", () => {
        const providerCodes = [
            ["CHANNEL_MUST_BE_STAGE", "stageChannelRequired"],
            ["STAGE_ALREADY_OPEN", "stageAlreadyOpen"],
            ["UNKNOWN_STAGE_INSTANCE", "unknownStageInstance"],
            ["UNKNOWN_VOICE_STATE", "unknownVoiceState"],
            ["USER_NOT_IN_STAGE", "userNotInStage"],
            ["STAGE_SPEAKERS_FULL", "stageSpeakersFull"],
            ["STAGE_REQUEST_QUEUE_FULL", "stageRequestQueueFull"],
            ["STAGE_FULL", "stageFull"],
            ["STAGE_PRIVACY_LEVEL_UNSUPPORTED", "stagePrivacyLevelUnsupported"],
            ["UNKNOWN_GUILD_SCHEDULED_EVENT", "unknownGuildScheduledEvent"],
            ["REQUEST_TO_SPEAK_TIMESTAMP_INVALID", "requestToSpeakTimestampInvalid"],
            ["CANNOT_CHANGE_CHANNEL_TYPE", "cannotChangeChannelType"],
            ["STAGE_CHANNELS_UNAVAILABLE", "stageChannelsUnavailable"],
            ["STAGE_CLIENT_UNSUPPORTED", "stageClientUnsupported"],
            ["STAGE_UNAVAILABLE", "stageUnavailable"],
        ] as const

        for (const [providerCode, code] of providerCodes) {
            const detail = apiErrorDetail({ code: providerCode })
            expect(detail).toMatchObject({ providerCode, code })
            expect(apiErrorHint(detail, 400)).toBeTruthy()
        }

        const validation = apiErrorDetail({
            code: "INVALID_FORM_BODY",
            errors: [
                { code: "STAGE_CHANNEL_CANNOT_BE_PEER_TO_PEER", path: "rtc_p2p" },
                { code: "UPLOADED_PARTS_MISSING", path: "uploads" },
            ],
        })
        expect(validation?.validationErrors).toEqual([
            {
                providerCode: "STAGE_CHANNEL_CANNOT_BE_PEER_TO_PEER",
                explanation: "A stage channel cannot use peer-to-peer voice",
                path: "rtc_p2p",
            },
            {
                providerCode: "UPLOADED_PARTS_MISSING",
                explanation: "One or more multipart attachment upload parts are missing",
                path: "uploads",
            },
        ])

        const templates = [
            ["guild:voice_state:get::guild_id", ["guild_id"]],
            ["guild:voice_state:update::guild_id", ["guild_id"]],
            ["guild:voice_state:update_self::guild_id", ["guild_id"]],
            ["stage_instance::channel_id", ["channel_id"]],
            ["stage_instance:read::channel_id", ["channel_id"]],
        ] as const
        for (const [template, params] of templates) {
            const hash = createHash("sha256").update(template).digest("hex").slice(0, 16)
            expect(rateLimitParameters.get(hash)).toEqual(params)
        }
        expect(rateRoute("PATCH", "/stage-instances/200", "200").parameters.channel_id).toBe("200")
        expect(IdentifyFlag.stageChannels).toBe(1 << 4)
    })

    test("sends best-effort multipart abort on PUT or complete failure without masking errors, and skips on 429 or closure", async () => {
        const instance: InstanceEndpointContext = {
            apiPublic: "https://api.example.test",
            gateway: "wss://gw.example.test",
            media: "https://media.example.test",
            staticCdn: "https://cdn.example.test",
            webapp: "https://app.example.test",
            invite: "https://invite.example.test",
            presignedAttachmentUploads: true,
            proxyAttachmentsThroughApi: false,
            allowInsecure: false,
        }

        const runMultipart = async (scenario: "putFail" | "completeFail" | "complete429" | "closeDuringPut") => {
            const scope = Effect.runSync(Scope.make())
            const logical = await Effect.runPromise(makeLogicalScheduler(scope))
            const aborts: unknown[] = []
            const runtime = new RestRuntime({
                uploadMaxBytes: 50_000_000,
                resolveInstance: () => Effect.succeed(instance),
                decodeMessage: () => undefined,
                logical,
                http: async (url, init) => {
                    if (url.endsWith("/attachments")) {
                        return Response.json({
                            attachments: [
                                {
                                    id: 0,
                                    filename: "big.bin",
                                    file_size: 4,
                                    content_type: "application/octet-stream",
                                    upload_filename: "up-key-1",
                                    upload_mode: "multipart",
                                    upload_id: "uid-1",
                                    part_size: 4,
                                    parts: [{ part_number: 1, upload_url: "https://uploads.example.test/p1" }],
                                },
                            ],
                        })
                    }
                    if (url.startsWith("https://uploads.example.test/")) {
                        if (scenario === "putFail") return new Response(null, { status: 500 })
                        if (scenario === "closeDuringPut") {
                            runtime.closed = true
                            throw new ClientClosedError()
                        }
                        if (init?.body instanceof ReadableStream) {
                            const reader = init.body.getReader()
                            while (!(await reader.read()).done) {}
                            reader.releaseLock()
                        }
                        return new Response(null, { status: 200 })
                    }
                    if (url.endsWith("/attachments/complete")) {
                        if (scenario === "completeFail")
                            return Response.json({ code: "INVALID_FORM_BODY" }, { status: 400 })
                        if (scenario === "complete429")
                            return Response.json(
                                { code: "RATE_LIMITED", retry_after: 10 },
                                { status: 429, headers: { "retry-after": "10" } },
                            )
                    }
                    if (url.endsWith("/attachments/abort")) {
                        aborts.push(JSON.parse(String(init?.body)))
                        // Failing the abort response must never mask the original upload error
                        return new Response(null, { status: 503 })
                    }
                    return new Response(null, { status: 404 })
                },
            })
            const bytes = new Uint8Array([1, 2, 3, 4])
            const file = {
                id: 0,
                filename: "big.bin",
                contentType: "application/octet-stream",
                size: 4,
                source: { kind: "bytes" as const, data: bytes },
            }
            const source = new AttachmentTransferSource(file)
            const body = {
                json: JSON.stringify({ attachments: [{ id: 0 }] }),
                files: [file],
            }
            const exit = await Effect.runPromiseExit(
                prepareUploads({
                    runtime,
                    token: Redacted.make("fixture-token"),
                    body,
                    sources: [source],
                    channel: "200",
                    instance,
                    progress: { outcome: "notDispatched" },
                    generation: 0,
                    deadline: logical.now() + 2_000,
                    stringifyPayload: JSON.stringify,
                }),
            )
            await Effect.runPromise(Scope.close(scope, Exit.void))
            return { exit, aborts }
        }

        const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
            Exit.isFailure(exit) ? exit.cause.reasons.find((r) => r._tag === "Fail") : undefined

        const putRes = await runMultipart("putFail")
        expect(failureOf(putRes.exit)).toMatchObject({ _tag: "Fail", error: { status: 500 } })
        expect(putRes.aborts).toEqual([{ uploads: [{ upload_filename: "up-key-1", upload_id: "uid-1" }] }])

        const completeRes = await runMultipart("completeFail")
        expect(failureOf(completeRes.exit)).toMatchObject({ _tag: "Fail", error: { status: 400 } })
        expect(completeRes.aborts).toEqual([{ uploads: [{ upload_filename: "up-key-1", upload_id: "uid-1" }] }])

        const limitedRes = await runMultipart("complete429")
        expect(failureOf(limitedRes.exit)).toMatchObject({ _tag: "Fail", error: { reason: "rateLimit" } })
        expect(limitedRes.aborts).toEqual([])

        const closedRes = await runMultipart("closeDuringPut")
        expect(failureOf(closedRes.exit)).toMatchObject({ _tag: "Fail", error: expect.any(ClientClosedError) })
        expect(closedRes.aborts).toEqual([])
    })
})
