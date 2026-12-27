/**
 * Dry-run transport wrapper for Fluxer clients: Forwards read requests (GET and HEAD) to the underlying transport while
 * intercepting every write (POST, PUT, PATCH and DELETE), recording it without credentials and returning a synthetic
 * Fluxer-shaped response so zero mutations leave the process.
 * Invariant: Only TransportOptions keys (fetch, and optional webSocket and userAgent) are enumerable on the returned
 * object, so createClient({ transport: dryRun }) passes strict transport option key validation directly.
 */
import { ConfigurationError } from "#sdk/errors"
import type { TransportOptions } from "#sdk/rest"
import { normalizeText } from "../text-normalize.js"
import { platformHttpTransport } from "../transport/index.js"
import { createFixtures, fixtureTimestamp, type Fixtures, type WireUser } from "./fixtures.js"
import type { DryRunTransport, DryRunTransportOptions, TestRequest, TestRequestFile, TestResponse } from "./types.js"
import { echoedEmbeds } from "./world-messages.js"
import { groupDmResponse } from "./world.js"

const readMethods = new Set(["GET", "HEAD"])
const nullBodyStatuses = new Set([204, 205, 304])
const threadChannelTypes = new Set([10, 11, 12])
const dryRunOptionKeys = ["fixtures", "author", "respond", "onWrite"]

function redactWebhookToken(text: string): string {
    return text.replace(/(\/webhooks\/\d+\/)[^/?#]+/g, "$1[redacted]")
}

function extractApiPath(target: URL): string {
    const match = /^\/(?:api\/)?v\d+(\/.*)$/.exec(target.pathname)
    return redactWebhookToken(match?.[1] ?? `${target.origin}${target.pathname}`)
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text) as unknown
    } catch {
        // allow-silent: A non-JSON request body stays visible in writes() as its raw text
        return text
    }
}

async function readBody(request: Request): Promise<{ body: unknown; files: TestRequestFile[] }> {
    if (request.body === null) return { body: undefined, files: [] }
    const type = request.headers.get("content-type") ?? ""
    if (type.startsWith("multipart/form-data")) {
        const form = await request.formData()
        let body: unknown
        const files: TestRequestFile[] = []
        for (const [field, value] of form) {
            if (typeof value === "string") {
                if (field === "payload_json") body = parseJson(value)
            } else {
                const raw = new Uint8Array(await value.arrayBuffer())
                files.push(
                    Object.freeze({
                        field,
                        filename: value.name,
                        contentType: value.type,
                        size: value.size,
                        bytes: () => raw.slice(),
                        text: () => new TextDecoder().decode(raw),
                    }),
                )
            }
        }
        return { body, files }
    }
    const text = await request.text()
    if (text === "") return { body: undefined, files: [] }
    return { body: type.includes("json") ? parseJson(text) : text, files: [] }
}

function toResponse(response: TestResponse): Response {
    if (response instanceof Response) return response
    if (typeof response !== "object" || response === null)
        throw new TypeError("A dry-run response handler must return a response object, a Response or undefined")
    const { status, headers, body } = response
    if (status !== undefined && (!Number.isSafeInteger(status) || status < 200 || status > 599))
        throw new ConfigurationError("configuration", "Dry-run response status must be an integer from 200 through 599")
    if (status !== undefined && nullBodyStatuses.has(status) && body !== undefined)
        throw new ConfigurationError("configuration", `Dry-run response status ${status} cannot have a body`)
    if (
        headers !== undefined &&
        (typeof headers !== "object" ||
            headers === null ||
            Object.values(headers).some((value) => typeof value !== "string"))
    )
        throw new ConfigurationError("configuration", "Dry-run response headers must be an object of strings")
    const code = status ?? (body === undefined ? 204 : 200)
    return new Response(body === undefined ? null : JSON.stringify(body), {
        status: code,
        headers: body === undefined ? { ...headers } : { "content-type": "application/json", ...headers },
    })
}

function bodyRecord(body: unknown): Record<string, unknown> {
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
}

interface DryRunContext {
    readonly fixtures: Fixtures
    readonly author: WireUser
    readonly knownThreadTypes: Map<string, number>
}

function isThreadReadPath(path: string): boolean {
    return (
        /^\/channels\/[^/]+$/.test(path) ||
        /^\/guilds\/[^/]+\/channels$/.test(path) ||
        /^\/guilds\/[^/]+\/threads\/active$/.test(path) ||
        /^\/channels\/[^/]+\/threads\//.test(path) ||
        /^\/channels\/[^/]+\/users\/@me\/threads\//.test(path)
    )
}

function recordObservedThread(value: unknown, knownThreadTypes: Map<string, number>): void {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return
    const entry = value as Record<string, unknown>
    if (typeof entry.id !== "string" || entry.id.length === 0) return
    if (typeof entry.type === "number" && threadChannelTypes.has(entry.type)) {
        knownThreadTypes.set(entry.id, entry.type)
        return
    }
    if (typeof entry.thread_metadata === "object" && entry.thread_metadata !== null) {
        knownThreadTypes.set(entry.id, 11)
    }
}

function observeThreadsFromPayload(value: unknown, knownThreadTypes: Map<string, number>): void {
    if (Array.isArray(value)) {
        for (const item of value) recordObservedThread(item, knownThreadTypes)
        return
    }
    if (typeof value !== "object" || value === null) return
    recordObservedThread(value, knownThreadTypes)
    const threads = (value as Record<string, unknown>).threads
    if (Array.isArray(threads)) {
        for (const item of threads) recordObservedThread(item, knownThreadTypes)
    }
}

function synthesizeMessageResponse(
    method: string,
    path: string,
    payload: Record<string, unknown>,
    { fixtures, author }: DryRunContext,
): Response | undefined {
    const sendMessage = method === "POST" ? /^\/channels\/([^/]+)\/messages$/.exec(path) : null
    const editMessage = method === "PATCH" ? /^\/channels\/([^/]+)\/messages\/([^/]+)$/.exec(path) : null
    const target = sendMessage ?? editMessage
    if (target) {
        const embeds = echoedEmbeds(payload.embeds)
        if (!embeds) return Response.json({ code: "INVALID_FORM_BODY" }, { status: 400 })
        const { guild_id: _, ...message } = fixtures.message({
            id: target[2] ?? fixtures.nextId(),
            channel_id: target[1]!,
            author,
            content: typeof payload.content === "string" ? normalizeText(payload.content) : "",
            embeds,
            flags: typeof payload.flags === "number" ? payload.flags : 0,
            tts: payload.tts === true,
            edited_timestamp: editMessage ? fixtureTimestamp : null,
        })
        return Response.json(message, { status: 200 })
    }
    const crosspostMessage = method === "POST" ? /^\/channels\/([^/]+)\/messages\/([^/]+)\/crosspost$/.exec(path) : null
    if (crosspostMessage) {
        const { guild_id: _, ...message } = fixtures.message({
            id: crosspostMessage[2]!,
            channel_id: crosspostMessage[1]!,
            author,
            content: "",
            flags: 1,
            edited_timestamp: null,
        })
        return Response.json(message, { status: 200 })
    }
    if (
        method === "POST" &&
        (/^\/channels\/[^/]+\/typing$/.test(path) || /^\/channels\/[^/]+\/messages\/bulk-delete$/.test(path))
    )
        return new Response(null, { status: 204 })
    return undefined
}

function synthesizedForumTag(id: string, payload: Record<string, unknown>) {
    return {
        id,
        name: typeof payload.name === "string" ? payload.name : "dry-run-tag",
        moderated: payload.moderated === true,
        emoji_id: typeof payload.emoji_id === "string" && payload.emoji_id !== "" ? payload.emoji_id : null,
        emoji_name: typeof payload.emoji_name === "string" && payload.emoji_name !== "" ? payload.emoji_name : null,
    }
}

function synthesizeForumTagResponse(
    method: string,
    path: string,
    payload: Record<string, unknown>,
    fixtures: Fixtures,
): Response | undefined {
    const createTag = method === "POST" ? /^\/channels\/([^/]+)\/tags$/.exec(path) : null
    if (createTag)
        return Response.json(
            fixtures.forumChannel({
                id: createTag[1]!,
                available_tags: [synthesizedForumTag(fixtures.nextId(), payload)],
            }),
            { status: 200 },
        )
    const editTag = method === "PUT" ? /^\/channels\/([^/]+)\/tags\/([^/]+)$/.exec(path) : null
    if (editTag)
        return Response.json(
            fixtures.forumChannel({
                id: editTag[1]!,
                available_tags: [synthesizedForumTag(editTag[2]!, payload)],
            }),
            { status: 200 },
        )
    const deleteTag = method === "DELETE" ? /^\/channels\/([^/]+)\/tags\/([^/]+)$/.exec(path) : null
    if (deleteTag)
        return Response.json(fixtures.forumChannel({ id: deleteTag[1]!, available_tags: [] }), { status: 200 })
    return undefined
}

function synthesizeChannelEditResponse(
    channelId: string,
    payload: Record<string, unknown>,
    { fixtures, knownThreadTypes }: DryRunContext,
): Response {
    const isThreadEdit =
        knownThreadTypes.has(channelId) ||
        "archived" in payload ||
        "locked" in payload ||
        "auto_archive_duration" in payload ||
        "applied_tags" in payload ||
        "invitable" in payload
    if (isThreadEdit) {
        const threadType = typeof payload.invitable === "boolean" ? 12 : (knownThreadTypes.get(channelId) ?? 11)
        return Response.json(
            fixtures.thread({
                id: channelId,
                type: threadType,
                ...(typeof payload.name === "string" ? { name: payload.name } : {}),
                ...(typeof payload.rate_limit_per_user === "number"
                    ? { rate_limit_per_user: payload.rate_limit_per_user }
                    : {}),
                ...(typeof payload.flags === "number" ? { flags: payload.flags } : {}),
                ...(Array.isArray(payload.applied_tags)
                    ? { applied_tags: payload.applied_tags.filter((id): id is string => typeof id === "string") }
                    : {}),
                thread_metadata: {
                    archived: typeof payload.archived === "boolean" ? payload.archived : false,
                    auto_archive_duration:
                        typeof payload.auto_archive_duration === "number" ? payload.auto_archive_duration : 1440,
                    archive_timestamp: fixtureTimestamp,
                    locked: typeof payload.locked === "boolean" ? payload.locked : false,
                    ...(threadType === 12
                        ? { invitable: typeof payload.invitable === "boolean" ? payload.invitable : true }
                        : {}),
                    create_timestamp: fixtureTimestamp,
                },
            }),
            { status: 200 },
        )
    }
    return Response.json(
        fixtures.channel({
            id: channelId,
            ...(typeof payload.name === "string" ? { name: payload.name } : {}),
            ...(typeof payload.topic === "string" || payload.topic === null
                ? { topic: payload.topic as string | null }
                : {}),
        }),
        { status: 200 },
    )
}

function synthesizeThreadCreateResponse(
    parentId: string,
    payload: Record<string, unknown>,
    { fixtures, author, knownThreadTypes }: DryRunContext,
): Response {
    const isForumPost =
        typeof payload.message === "object" && payload.message !== null && !Array.isArray(payload.message)
    const msgPayload = bodyRecord(payload.message)
    const embeds = echoedEmbeds(msgPayload.embeds)
    if (!embeds) return Response.json({ code: "INVALID_FORM_BODY" }, { status: 400 })
    const threadId = fixtures.nextId()
    const threadType = isForumPost
        ? 11
        : typeof payload.type === "number" && threadChannelTypes.has(payload.type)
          ? payload.type
          : 11
    knownThreadTypes.set(threadId, threadType)
    const thread = fixtures.thread({
        id: threadId,
        parent_id: parentId,
        type: threadType,
        name: typeof payload.name === "string" ? payload.name : "dry-run-thread",
        owner_id: author.id,
    })
    if (isForumPost) {
        const { guild_id: _, ...starterMessage } = fixtures.message({
            id: threadId,
            channel_id: threadId,
            author,
            content: typeof msgPayload.content === "string" ? normalizeText(msgPayload.content) : "",
            embeds,
            flags: typeof msgPayload.flags === "number" ? msgPayload.flags : 0,
            tts: false,
            edited_timestamp: null,
        })
        return Response.json({ ...thread, message: starterMessage }, { status: 201 })
    }
    return Response.json(thread, { status: 201 })
}

function synthesizeChannelAndThreadResponse(
    method: string,
    path: string,
    payload: Record<string, unknown>,
    ctx: DryRunContext,
): Response | undefined {
    const { fixtures, author, knownThreadTypes } = ctx
    const createThreadFromMessage =
        method === "POST" ? /^\/channels\/([^/]+)\/messages\/([^/]+)\/threads$/.exec(path) : null
    if (createThreadFromMessage) {
        knownThreadTypes.set(createThreadFromMessage[2]!, 11)
        return Response.json(
            fixtures.thread({
                id: createThreadFromMessage[2]!,
                parent_id: createThreadFromMessage[1]!,
                name: typeof payload.name === "string" ? payload.name : "dry-run-thread",
                owner_id: author.id,
            }),
            { status: 201 },
        )
    }
    const createThread = method === "POST" ? /^\/channels\/([^/]+)\/threads$/.exec(path) : null
    if (createThread) return synthesizeThreadCreateResponse(createThread[1]!, payload, ctx)
    const createChannel = method === "POST" ? /^\/guilds\/([^/]+)\/channels$/.exec(path) : null
    if (createChannel)
        return Response.json(
            fixtures.channel({
                id: fixtures.nextId(),
                guild_id: createChannel[1]!,
                name: typeof payload.name === "string" ? payload.name : "dry-run-channel",
                type: typeof payload.type === "number" ? payload.type : 0,
                topic: typeof payload.topic === "string" ? payload.topic : null,
            }),
            { status: 200 },
        )
    if (method === "PATCH" && /^\/guilds\/[^/]+\/channels$/.test(path)) return new Response(null, { status: 204 })
    const editChannel = method === "PATCH" ? /^\/channels\/([^/]+)$/.exec(path) : null
    if (editChannel) return synthesizeChannelEditResponse(editChannel[1]!, payload, ctx)
    if (method === "POST" && path === "/users/@me/channels") {
        if (payload.recipients !== undefined) {
            const group = groupDmResponse(payload, fixtures, author.id, (id) => fixtures.user({ id }))
            return Response.json(group, { status: "code" in group ? 400 : 200 })
        }
        const recipientId = typeof payload.recipient_id === "string" ? payload.recipient_id : fixtures.ids.user
        return Response.json(
            fixtures.dmChannel({ id: fixtures.nextId(), recipients: [fixtures.user({ id: recipientId })] }),
            { status: 200 },
        )
    }
    const createInvite = method === "POST" ? /^\/channels\/([^/]+)\/invites$/.exec(path) : null
    if (createInvite)
        return Response.json(fixtures.invite({ channel: { id: createInvite[1]!, type: 0, name: "dry-run" } }), {
            status: 200,
        })
    const followChannel = method === "POST" ? /^\/channels\/([^/]+)\/followers$/.exec(path) : null
    if (followChannel)
        return Response.json({ channel_id: followChannel[1]!, webhook_id: fixtures.nextId() }, { status: 200 })
    return synthesizeForumTagResponse(method, path, payload, fixtures)
}

function synthesizeWebhookAndStageResponse(
    method: string,
    path: string,
    payload: Record<string, unknown>,
    { fixtures, author }: DryRunContext,
): Response | undefined {
    const createWebhook = method === "POST" ? /^\/channels\/([^/]+)\/webhooks$/.exec(path) : null
    if (createWebhook)
        return Response.json(
            {
                id: fixtures.nextId(),
                type: 1,
                guild_id: fixtures.ids.guild,
                channel_id: createWebhook[1]!,
                name: typeof payload.name === "string" ? payload.name : "dry-run-webhook",
                avatar: null,
                token: "dry-run-webhook-token",
                user: author,
            },
            { status: 200 },
        )
    const editWebhook = method === "PATCH" ? /^\/webhooks\/([^/]+)$/.exec(path) : null
    if (editWebhook)
        return Response.json(
            {
                id: editWebhook[1]!,
                type: 1,
                guild_id: fixtures.ids.guild,
                channel_id: typeof payload.channel_id === "string" ? payload.channel_id : fixtures.ids.channel,
                name: typeof payload.name === "string" ? payload.name : "dry-run-webhook",
                avatar: null,
                user: author,
            },
            { status: 200 },
        )
    if (method === "POST" && path === "/stage-instances")
        return Response.json(
            fixtures.stageInstance({
                id: fixtures.nextId(),
                channel_id: typeof payload.channel_id === "string" ? payload.channel_id : fixtures.ids.channel,
                topic: typeof payload.topic === "string" ? payload.topic : "Dry-run stage",
                privacy_level: typeof payload.privacy_level === "number" ? payload.privacy_level : 2,
                guild_scheduled_event_id:
                    typeof payload.guild_scheduled_event_id === "string" ? payload.guild_scheduled_event_id : null,
            }),
            { status: 200 },
        )
    const editStage = method === "PATCH" ? /^\/stage-instances\/([^/]+)$/.exec(path) : null
    if (editStage)
        return Response.json(
            fixtures.stageInstance({
                id: fixtures.nextId(),
                channel_id: editStage[1]!,
                ...(typeof payload.topic === "string" ? { topic: payload.topic } : {}),
                ...(typeof payload.privacy_level === "number" ? { privacy_level: payload.privacy_level } : {}),
            }),
            { status: 200 },
        )
    return undefined
}

function optionalClearedString(value: unknown): string | null | undefined {
    if (value === null || value === "") return null
    return typeof value === "string" ? value : undefined
}

function synthesizedGuildPatch(guildId: string, payload: Record<string, unknown>, fixtures: Fixtures): Response {
    const systemChannelId = optionalClearedString(payload.system_channel_id)
    const afkChannelId = optionalClearedString(payload.afk_channel_id)
    const cutoff = optionalClearedString(payload.message_history_cutoff)
    return Response.json(
        fixtures.guild({
            id: guildId,
            ...(typeof payload.name === "string" ? { name: normalizeText(payload.name) } : {}),
            ...(systemChannelId === undefined ? {} : { system_channel_id: systemChannelId }),
            ...(typeof payload.system_channel_flags === "number"
                ? { system_channel_flags: payload.system_channel_flags }
                : {}),
            ...(afkChannelId === undefined ? {} : { afk_channel_id: afkChannelId }),
            ...(typeof payload.afk_timeout === "number" ? { afk_timeout: payload.afk_timeout } : {}),
            ...(typeof payload.default_message_notifications === "number"
                ? { default_message_notifications: payload.default_message_notifications }
                : {}),
            ...(typeof payload.verification_level === "number"
                ? { verification_level: payload.verification_level }
                : {}),
            ...(typeof payload.nsfw === "boolean" ? { nsfw: payload.nsfw } : {}),
            ...(typeof payload.content_warning_level === "number"
                ? { content_warning_level: payload.content_warning_level }
                : {}),
            ...(typeof payload.content_warning_text === "string" || payload.content_warning_text === null
                ? { content_warning_text: payload.content_warning_text as string | null }
                : {}),
            ...(typeof payload.explicit_content_filter === "number"
                ? { explicit_content_filter: payload.explicit_content_filter }
                : {}),
            ...(typeof payload.splash_card_alignment === "number"
                ? { splash_card_alignment: payload.splash_card_alignment }
                : {}),
            ...(Array.isArray(payload.features)
                ? { features: payload.features.filter((feature): feature is string => typeof feature === "string") }
                : {}),
            ...(cutoff === undefined ? {} : { message_history_cutoff: cutoff }),
        }),
        { status: 200 },
    )
}

/** The community and expression ID that a create or edit request answers with */
function expressionWrite(
    method: string,
    path: string,
    kind: "emojis" | "stickers" | "soundboard-sounds",
    fixtures: DryRunContext["fixtures"],
): { readonly guildId: string; readonly id: string } | undefined {
    const [, guilds, guildId, resource, id, ...rest] = path.split("/")
    if (guilds !== "guilds" || !guildId || resource !== kind || rest.length > 0) return undefined
    if (method === "POST" && id === undefined) return { guildId, id: fixtures.nextId() }
    return method === "PATCH" && id ? { guildId, id } : undefined
}

function synthesizeGuildAndExpressionResponse(
    method: string,
    path: string,
    payload: Record<string, unknown>,
    { fixtures }: DryRunContext,
): Response | undefined {
    const editGuild = method === "PATCH" ? /^\/guilds\/([^/]+)$/.exec(path) : null
    if (editGuild) return synthesizedGuildPatch(editGuild[1]!, payload, fixtures)
    if (method === "PATCH" && /^\/guilds\/[^/]+\/vanity-url$/.test(path)) {
        const rawCode = payload.code
        const normalized =
            rawCode === null || rawCode === ""
                ? null
                : typeof rawCode === "string"
                  ? normalizeText(rawCode).toLowerCase().replace(/\s+/g, "-").replace(/-{2,}/g, "-")
                  : null
        return Response.json({ code: normalized === "" ? null : normalized, uses: 0 }, { status: 200 })
    }
    const emoji = expressionWrite(method, path, "emojis", fixtures)
    if (emoji)
        return Response.json(
            {
                id: emoji.id,
                name: typeof payload.name === "string" ? payload.name : "dry_run_emoji",
                animated: false,
                nsfw: false,
            },
            { status: 200 },
        )
    const sticker = expressionWrite(method, path, "stickers", fixtures)
    if (sticker)
        return Response.json(
            {
                id: sticker.id,
                name: typeof payload.name === "string" ? payload.name : "dry-run-sticker",
                animated: false,
                nsfw: false,
                description: typeof payload.description === "string" ? payload.description : "",
                tags: Array.isArray(payload.tags)
                    ? payload.tags.filter((tag): tag is string => typeof tag === "string").slice(0, 10)
                    : [],
            },
            { status: 200 },
        )
    const sound = expressionWrite(method, path, "soundboard-sounds", fixtures)
    if (sound)
        return Response.json(
            {
                sound_id: sound.id,
                name: typeof payload.name === "string" ? payload.name : "dry_run_sound",
                volume: typeof payload.volume === "number" ? payload.volume : 1,
                emoji_id: typeof payload.emoji_id === "string" ? payload.emoji_id : null,
                emoji_name: typeof payload.emoji_name === "string" ? payload.emoji_name : null,
                guild_id: sound.guildId,
                available: true,
            },
            { status: 200 },
        )
    if (
        (method === "PATCH" && /^\/guilds\/[^/]+\/voice-states\/[^/]+$/.test(path)) ||
        (method === "POST" && /^\/channels\/[^/]+\/send-soundboard-sound$/.test(path))
    )
        return new Response(null, { status: 204 })
    return undefined
}

function synthesizeRoleAndMemberResponse(
    method: string,
    path: string,
    payload: Record<string, unknown>,
    { fixtures, author }: DryRunContext,
): Response | undefined {
    const createRole = method === "POST" ? /^\/guilds\/([^/]+)\/roles$/.exec(path) : null
    if (createRole)
        return Response.json(
            fixtures.role({
                id: fixtures.nextId(),
                name: typeof payload.name === "string" ? payload.name : "dry-run-role",
                permissions: typeof payload.permissions === "string" ? payload.permissions : "0",
                color: typeof payload.color === "number" ? payload.color : 0,
                hoist: payload.hoist === true,
                mentionable: payload.mentionable === true,
            }),
            { status: 200 },
        )
    if (
        method === "PATCH" &&
        (/^\/guilds\/[^/]+\/roles$/.test(path) || /^\/guilds\/[^/]+\/roles\/hoist-positions$/.test(path))
    )
        return new Response(null, { status: 204 })
    const editRole = method === "PATCH" ? /^\/guilds\/([^/]+)\/roles\/([^/]+)$/.exec(path) : null
    if (editRole)
        return Response.json(
            fixtures.role({
                id: editRole[2]!,
                ...(typeof payload.name === "string" ? { name: payload.name } : {}),
                ...(typeof payload.permissions === "string" ? { permissions: payload.permissions } : {}),
                ...(typeof payload.color === "number" ? { color: payload.color } : {}),
                ...(typeof payload.hoist === "boolean" ? { hoist: payload.hoist } : {}),
                ...(typeof payload.mentionable === "boolean" ? { mentionable: payload.mentionable } : {}),
            }),
            { status: 200 },
        )
    const editMember = method === "PATCH" ? /^\/guilds\/([^/]+)\/members\/([^/]+)$/.exec(path) : null
    if (editMember) {
        const userId = editMember[2] === "@me" ? author.id : editMember[2]!
        return Response.json(
            fixtures.member({
                guild_id: editMember[1]!,
                user: fixtures.user({ id: userId }),
                ...(typeof payload.nick === "string" || payload.nick === null
                    ? { nick: payload.nick as string | null }
                    : {}),
                ...(Array.isArray(payload.roles)
                    ? { roles: payload.roles.filter((id): id is string => typeof id === "string") }
                    : {}),
                ...(typeof payload.mute === "boolean" ? { mute: payload.mute } : {}),
                ...(typeof payload.deaf === "boolean" ? { deaf: payload.deaf } : {}),
                ...(typeof payload.communication_disabled_until === "string" ||
                payload.communication_disabled_until === null
                    ? { communication_disabled_until: payload.communication_disabled_until as string | null }
                    : {}),
            }),
            { status: 200 },
        )
    }
    return undefined
}

/** Synthesize a plausible Fluxer wire response for an intercepted write when no custom responder answered it */
function synthesizeWriteResponse(request: TestRequest, ctx: DryRunContext): Response {
    const { method, path } = request
    const payload = bodyRecord(request.body)
    return (
        synthesizeMessageResponse(method, path, payload, ctx) ??
        synthesizeChannelAndThreadResponse(method, path, payload, ctx) ??
        synthesizeWebhookAndStageResponse(method, path, payload, ctx) ??
        synthesizeGuildAndExpressionResponse(method, path, payload, ctx) ??
        synthesizeRoleAndMemberResponse(method, path, payload, ctx) ??
        (method === "DELETE" || method === "PUT"
            ? new Response(null, { status: 204 })
            : Response.json({}, { status: 200 }))
    )
}

function validateDryRunArguments(
    baseTransport: TransportOptions | undefined,
    options: DryRunTransportOptions | undefined,
): void {
    if (
        baseTransport !== undefined &&
        (typeof baseTransport !== "object" || baseTransport === null || Array.isArray(baseTransport))
    )
        throw new ConfigurationError("transport", "Dry-run base transport must be a TransportOptions object")
    if (baseTransport?.fetch !== undefined && typeof baseTransport.fetch !== "function")
        throw new ConfigurationError("transport", "Dry-run base transport fetch must be a function")
    if (options === undefined) return
    if (typeof options !== "object" || options === null || Array.isArray(options))
        throw new ConfigurationError("configuration", "Dry-run transport options must be an object")
    const unsupported = Object.keys(options).find((key) => !dryRunOptionKeys.includes(key))
    if (unsupported !== undefined)
        throw new ConfigurationError(
            "configuration",
            `Unsupported dry-run transport option ${JSON.stringify(unsupported)}`,
        )
    if (options.respond !== undefined && typeof options.respond !== "function")
        throw new ConfigurationError("configuration", "Dry-run respond option must be a function")
    if (options.onWrite !== undefined && typeof options.onWrite !== "function")
        throw new ConfigurationError("configuration", "Dry-run onWrite option must be a function")
}

/**
 * Wrap a TransportOptions object (or platform fetch) so GET and HEAD requests pass through to the underlying transport
 * while every POST, PUT, PATCH and DELETE request is intercepted, recorded into writes() without credentials and
 * answered with a synthetic Fluxer-shaped response. Zero write requests reach Fluxer.
 * Synthetic message replies return decimal embed colors as numbers and reject invalid colors with HTTP 400.
 * Group DM creation returns the configured author as owner and fixture users for the other recipients.
 * Later reads still use the underlying transport
 *
 * @category Testing
 */
export function createDryRunTransport(
    baseTransport?: TransportOptions,
    options?: DryRunTransportOptions,
): DryRunTransport {
    validateDryRunArguments(baseTransport, options)

    const baseFetch: (url: string, init: RequestInit) => Promise<Response> =
        baseTransport?.fetch ?? platformHttpTransport
    const fixtures = options?.fixtures ?? createFixtures()
    const author = options?.author ?? fixtures.botUser()
    const recordedWrites: TestRequest[] = []
    const knownThreadTypes = new Map<string, number>()

    const dryRunFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
        const method = (init.method ?? "GET").toUpperCase()
        if (readMethods.has(method)) {
            const response = await baseFetch(url, init)
            if (method === "GET" && response.ok) {
                try {
                    if (isThreadReadPath(extractApiPath(new URL(url)))) {
                        observeThreadsFromPayload(await response.clone().json(), knownThreadTypes)
                    }
                } catch {
                    // allow-silent: Non-JSON or unreadable pass-through GET responses are returned unchanged
                }
            }
            return response
        }
        if (init.signal?.aborted) throw init.signal.reason
        const request = new Request(url, init)
        const { body, files } = await readBody(request)
        if (init.signal?.aborted) throw init.signal.reason
        const target = new URL(url)
        const headers: Record<string, string> = {}
        request.headers.forEach((value, name) => {
            if (name !== "authorization") headers[name] = value
        })
        const recorded: TestRequest = Object.freeze({
            method,
            url: redactWebhookToken(url),
            path: extractApiPath(target),
            query: Object.freeze(Object.fromEntries(target.searchParams)),
            headers: Object.freeze(headers),
            body,
            files: Object.freeze(files),
            matched: true,
        })
        recordedWrites.push(recorded)
        options?.onWrite?.(recorded)
        if (options?.respond !== undefined) {
            const custom = await options.respond(recorded)
            if (custom !== undefined) return toResponse(custom)
        }
        return synthesizeWriteResponse(recorded, { fixtures, author, knownThreadTypes })
    }

    const transportFields = {
        fetch: dryRunFetch,
        ...(baseTransport?.webSocket === undefined ? {} : { webSocket: baseTransport.webSocket }),
        ...(baseTransport?.userAgent === undefined ? {} : { userAgent: baseTransport.userAgent }),
    }
    const cleanTransport: TransportOptions = Object.freeze({ ...transportFields })
    // Expose only TransportOptions keys as enumerable own properties so createClient's strict transport key check passes
    const wrapper: Record<string, unknown> = { ...transportFields }
    Object.defineProperties(wrapper, {
        transport: { value: cleanTransport, enumerable: false },
        writes: {
            value: (): readonly TestRequest[] => Object.freeze([...recordedWrites]),
            enumerable: false,
        },
        clearWrites: {
            value: () => {
                recordedWrites.length = 0
            },
            enumerable: false,
        },
    })
    return Object.freeze(wrapper) as unknown as DryRunTransport
}
