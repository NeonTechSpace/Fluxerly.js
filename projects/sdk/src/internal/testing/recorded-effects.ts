import { Permissions } from "#sdk/guilds"
import { maskDetails } from "../masking.js"
import type { WireChannel, WireMessage } from "./fixtures.js"
import type { TestRequest, TestWorld } from "./types.js"

/**
 * A bot action captured for replay by {@link recordedEffects}. The data is a JSON snapshot for assertions, with
 * created resources referenced by creation order rather than their generated IDs
 *
 * @category Testing
 */
export interface RecordedEffect {
    /** Kind of action or failed write */
    readonly kind:
        "reply" | "edit" | "delete" | "reaction" | "pin" | "poll" | "channel" | "role" | "member" | "ban" | "failure"
    /** HTTP method and destination, including the message, channel or member targeted by the action */
    readonly target: string
    /** Selected action fields and resulting world state. Includes user-authored text, so treat recordings as test data */
    readonly data: Readonly<Record<string, unknown>>
}

function messageFields(world: TestWorld, message: WireMessage, request?: TestRequest): RecordedEffect["data"] {
    const { content, flags, tts, embeds, poll } = message
    const dm = world.dmChannels.get(message.channel_id)
    const files = request?.files.map(({ filename, size, contentType }) => ({ filename, size, contentType }))
    const body = request ? bodyOf(request) : {}
    return {
        content,
        ...(dm ? { direct: { type: dm.type, recipients: dm.recipients.map((user) => user.id).sort() } } : {}),
        ...(files?.length ? { files } : {}),
        ...(body.allowed_mentions !== undefined ? { allowedMentions: body.allowed_mentions } : {}),
        ...(body.poll ? { pollSettings: body.poll } : {}),
        ...(flags ? { flags } : {}),
        ...(tts ? { tts } : {}),
        ...(embeds.length ? { embeds } : {}),
        ...(poll ? { poll } : {}),
    }
}

// Read the final state of the affected object only. A copy of the entire world would contain unrelated user
// messages, fixture timestamps, ID counters and potentially many thousands of untouched channels or members.
function viewers(world: TestWorld, channelId: string): string[] {
    return Object.keys(world.personas)
        .filter((name) => (world.permissionsFor(name, channelId) & Permissions.ViewChannel) !== 0n)
        .sort()
}

function channelFields(world: TestWorld, channel: WireChannel): RecordedEffect["data"] {
    return {
        name: channel.name,
        type: channel.type,
        parent: channel.parent_id,
        topic: channel.topic,
        nsfw: channel.nsfw,
        slowMode: channel.rate_limit_per_user,
        overwrites: channel.permission_overwrites,
        viewers: viewers(world, channel.id),
    }
}

function bodyOf(request: TestRequest): Record<string, unknown> {
    return typeof request.body === "object" && request.body !== null && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : {}
}

function messageEffect(world: TestWorld, request: TestRequest): RecordedEffect | undefined {
    const { path, method, sentMessage, editedMessage } = request
    const target = method + " " + path
    if (sentMessage) {
        return {
            kind: "reply",
            target: "POST /channels/" + sentMessage.channel_id + "/messages",
            data: messageFields(world, sentMessage, request),
        }
    }
    if (editedMessage) return { kind: "edit", target, data: messageFields(world, editedMessage, request) }
    const [, , , area, id, action] = path.split("/")
    if (area === "pins" && id) return { kind: "pin", target, data: { pinned: world.messages.get(id)?.pinned } }
    if (area === "polls" && id && action === "expire")
        return { kind: "poll", target, data: { poll: world.messages.get(id)?.poll } }
    if (area !== "messages" || !id) return undefined
    if (action === "reactions") return { kind: "reaction", target, data: { reactions: world.reactions(id) } }
    if (id === "bulk-delete") return { kind: "delete", target, data: { messageIds: bodyOf(request).message_ids } }
    if (method === "DELETE" && !action) return { kind: "delete", target, data: { removed: !world.messages.has(id) } }
    return undefined
}

function channelEffect(world: TestWorld, request: TestRequest, channelId: string): RecordedEffect {
    const { path, method } = request
    const target = method + " " + path
    for (const guildId of world.guilds.keys()) {
        const guild = world.getGuild(guildId)
        const channel = guild?.channels.get(channelId)
        if (channel) return { kind: "channel", target, data: channelFields(world, channel) }
        const thread = guild?.threads.get(channelId)
        if (thread) {
            const first = world.messages.get(thread.id)
            return {
                kind: "channel",
                target,
                data: {
                    name: thread.name,
                    parent: thread.parent_id,
                    type: thread.type,
                    viewers: viewers(world, thread.id),
                    ...(first?.channel_id === thread.id ? { post: messageFields(world, first) } : {}),
                },
            }
        }
    }
    return { kind: "channel", target, data: { absent: true } }
}

function guildEffect(world: TestWorld, request: TestRequest): RecordedEffect | undefined {
    const { path, method } = request
    const target = method + " " + path
    const [, , guildId, resource, id] = path.split("/")
    if (!guildId) return undefined
    const guild = world.getGuild(guildId)
    if (resource === "channels" && request.responseId) return channelEffect(world, request, request.responseId)
    if (resource === "members" && id) {
        const member = guild?.members.get(id === "@me" ? world.botUser.id : id)
        return {
            kind: "member",
            target,
            data: member
                ? {
                      roles: [...member.roles].sort(),
                      timedOut: member.communication_disabled_until != null,
                      nickname: member.nick,
                      muted: member.mute,
                      deafened: member.deaf,
                  }
                : { absent: true },
        }
    }
    if (resource === "bans" && id)
        return { kind: "ban", target, data: { banned: guild?.bans.has(id), member: guild?.members.has(id) } }
    if (resource === "roles") {
        const roleId = id ?? request.responseId
        const role = roleId && guild?.roles.get(roleId)
        return {
            kind: "role",
            target,
            data: role ? { name: role.name, permissions: role.permissions, position: role.position } : { absent: true },
        }
    }
    return undefined
}

function writeEffect(world: TestWorld, request: TestRequest): RecordedEffect | undefined {
    const { method, path, responseStatus: status, outcome } = request
    if (method === "GET" || (path !== "/users/@me/channels" && !/^\/(channels|guilds)\/\d+(?:\/|$)/.test(path)))
        return undefined
    const target = method + " " + path
    if (status === undefined || status < 200 || status >= 300 || outcome !== "success")
        return { kind: "failure", target, data: { status: status ?? null, outcome: outcome ?? "unknown" } }
    // Opening an existing DM may be a cache hit on replay. The actual send includes its recipients.
    if (path === "/users/@me/channels") return undefined
    if (path.endsWith("/threads") && request.responseId) return channelEffect(world, request, request.responseId)
    if (path.startsWith("/guilds/")) return guildEffect(world, request)
    const [, , id, area] = path.split("/")
    if (id && (!area || area === "permissions")) return channelEffect(world, request, id)
    return messageEffect(world, request)
}

function aliasesFor(
    previous: readonly Pick<TestRequest, "method" | "path" | "responseId">[],
    current: readonly TestRequest[],
) {
    const aliases = new Map<string, string>()
    let channels = 0,
        threads = 0,
        direct = 0,
        roles = 0,
        messages = 0
    for (const group of [previous, current]) {
        for (const request of group) {
            const { method, responseId, path } = request
            if (method !== "POST" || !responseId || aliases.has(responseId)) continue
            if (/^\/channels\/\d+\/messages$/.test(path)) aliases.set(responseId, "$message" + ++messages)
            else if (path.endsWith("/threads")) aliases.set(responseId, "$thread" + ++threads)
            else if (path === "/users/@me/channels") aliases.set(responseId, "$dm" + ++direct)
            else if (/^\/guilds\/\d+\/channels$/.test(path)) aliases.set(responseId, "$channel" + ++channels)
            else if (/^\/guilds\/\d+\/roles$/.test(path)) aliases.set(responseId, "$role" + ++roles)
        }
    }
    return aliases
}

/**
 * Capture message deliveries and supported writes for an offline regression test, once the bot has settled.
 * Pass the bot's world, the requests made during this step, optionally the delivered replies, and optionally
 * the earlier requests for stable references across steps. Calls are synchronous and do not send requests.
 *
 * @remarks
 * Reports message content, direct recipients, file metadata, cards, poll settings, edits, deletions, reactions,
 * pins, member and role changes, bans, channels and permission overwrites. Channel visibility uses the world's
 * personas. Failed writes include the response status and outcome when known. Current world state is read at capture time, so record
 * each step before running the next. A custom REST response can bypass world mutations. Review the observed
 * actions before accepting them as expected. The SDK masks known credential formats. Use synthetic data
 *
 * @category Testing
 */
export function recordedEffects(
    world: TestWorld,
    requests: readonly TestRequest[],
    replies?: readonly WireMessage[],
    options: {
        /** Earlier requests in the same session, used to identify created resources across steps */
        readonly previousRequests?: readonly Pick<TestRequest, "method" | "path" | "responseId">[]
        /** Additional strings of six or more characters to mask in the recording */
        readonly secrets?: readonly string[]
    } = {},
): readonly RecordedEffect[] {
    const aliases = aliasesFor(options.previousRequests ?? [], requests)
    const effects: RecordedEffect[] = []
    const included = new Set<string>()
    for (const request of requests) {
        const effect = writeEffect(world, request)
        if (effect) effects.push(effect)
        if (request.sentMessage) included.add(request.sentMessage.id)
    }
    for (const message of replies ?? []) {
        if (!included.has(message.id))
            effects.push({
                kind: "reply",
                target: "POST /channels/" + message.channel_id + "/messages",
                data: messageFields(world, message),
            })
    }

    const masked = maskDetails({ effects }, options.secrets).effects as readonly RecordedEffect[]
    if (aliases.size === 0) return masked

    // Resolve only exact references and mentions in the masked JSON snapshot. Keep unrelated numbers intact.
    function resolve(value: unknown, key: string): unknown {
        if (Array.isArray(value)) return value.map((item) => resolve(item, key))
        if (typeof value === "object" && value !== null)
            return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, resolve(item, field)]))
        if (typeof value !== "string") return value
        if (key === "target")
            return value
                .split("/")
                .map((part) => aliases.get(part) ?? part)
                .join("/")
        if (key === "id" || key === "parent" || key === "roles" || key === "messageIds")
            return aliases.get(value) ?? value
        return value.replace(/<(#|@&)(\d+)>/g, (original, prefix: string, id: string) =>
            aliases.has(id) ? "<" + prefix + aliases.get(id) + ">" : original,
        )
    }

    return resolve(masked, "") as readonly RecordedEffect[]
}
