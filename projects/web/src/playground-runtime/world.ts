// The same TestWorld drives the preview, actions and assertions. Only send a small view to the UI
import { ChannelType, Permissions, permissionBits } from "../../../sdk/dist/index.js"
import { createTestWorld, type TestWorld, type TestWorldOptions } from "../../../sdk/dist/testing.js"
import { isTestWorld, testWorldOptionKeys } from "../../../sdk/dist/internal/testing/world.js"
import { computeWorldMemberPermissions } from "../../../sdk/dist/internal/testing/world-permissions.js"
import type { SandboxPersona, SandboxWorld } from "./protocol"

export const personaKeys: readonly SandboxPersona[] = ["owner", "moderator", "member", "outsider", "dm"]

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Older published SDKs default to an administrator bot and no enforcement
export function playgroundWorld(options: TestWorldOptions = {}): TestWorld {
    const { AddReactions, ViewChannel, SendMessages, ReadMessageHistory, AttachFiles, EmbedLinks, SendPolls } =
        Permissions
    return createTestWorld({
        ...options,
        botPermissions:
            options.botPermissions ??
            AddReactions | ViewChannel | SendMessages | ReadMessageHistory | AttachFiles | EmbedLinks | SendPolls,
        enforcePermissions: options.enforcePermissions ?? true,
    })
}

export async function resolvePlaygroundSetup(options: Record<string, unknown>, exports: Record<string, unknown>) {
    const configure = exports.configureSimulate
    const seed = exports.simulateWorld
    const isExample = typeof configure === "function" || seed !== undefined
    const make = (input: TestWorldOptions = {}) =>
        playgroundWorld(isExample ? { ...input, personas: { outsider: {}, ...input.personas } } : input)
    const resolve = (candidate: unknown, explicit: boolean) => {
        if (isTestWorld(candidate)) return candidate
        if (!isRecord(candidate)) return undefined
        if (!explicit && !Object.keys(candidate).some((key) => testWorldOptionKeys.includes(key))) return undefined
        return make(candidate)
    }
    const candidate = typeof seed === "function" ? await seed({ createTestWorld: make }) : (seed ?? options.world)
    let world = resolve(candidate, isExample) ?? make()
    const result: unknown =
        typeof configure === "function"
            ? await configure({ createTestWorld: make, world, preserved: false })
            : undefined
    if (isRecord(result)) {
        const nested = !isTestWorld(result) && result.world !== undefined
        world = resolve(nested ? result.world : result, nested) ?? world
    }
    return {
        options: {
            ...(isRecord(result) && isRecord(result.bot) ? result.bot : options),
            world,
        },
        clock: isExample,
        rest: isRecord(result) && typeof result.rest === "function" ? result.rest : undefined,
    }
}

export function resolvePersona(world: TestWorld, persona: SandboxPersona) {
    const actor = world.personas[persona]
    if (!actor || !personaKeys.includes(persona)) throw new Error("Choose an existing member")
    return actor
}

// Use the same permission calculation on the older hosted channel until both SDKs ship permissionsFor
function permissions(
    world: TestWorld,
    persona: SandboxPersona,
    channelId: string,
    timedOut: (until: string) => boolean,
): bigint {
    const actor = resolvePersona(world, persona)
    if (persona === "dm") {
        return channelId === world.dmChannel.id
            ? Permissions.ViewChannel | Permissions.SendMessages | Permissions.AddReactions
            : 0n
    }
    const member = world.members.get(actor.user.id)
    if (!member || world.bans.has(actor.user.id)) return 0n
    const channel = world.channels.get(channelId)
    if (!channel || !canChat(channel.type)) return 0n
    const bits =
        world.permissionsFor?.(persona, channelId) ??
        computeWorldMemberPermissions({ guild: world.guild, member, roles: world.roles, channel })
    if (member.communication_disabled_until && timedOut(member.communication_disabled_until))
        return bits & (Permissions.ViewChannel | Permissions.ReadMessageHistory)
    return bits
}

function canChat(type: number): boolean {
    return type === ChannelType.Text || type === ChannelType.Announcement
}

export function requireChannel(
    world: TestWorld,
    persona: SandboxPersona,
    channelId: string,
    action: "read" | "send" | "react",
    timedOut: (until: string) => boolean,
): void {
    const bits = permissions(world, persona, channelId, timedOut)
    if (!(bits & Permissions.ViewChannel)) throw new Error("This member cannot view that channel")
    if (action === "send" && !(bits & Permissions.SendMessages))
        throw new Error("This member cannot send messages in that channel")
    if (action === "react" && !(bits & Permissions.AddReactions))
        throw new Error("This member cannot add reactions in that channel")
}

export function snapshotWorld(
    world: TestWorld,
    clockAvailable: boolean,
    clockMs: number,
    timedOut: (until: string) => boolean,
): SandboxWorld {
    const members: SandboxWorld["members"][number][] = []
    for (const persona of personaKeys) {
        const actor = world.personas[persona]
        if (!actor || persona === "dm") continue
        const current = world.members.get(actor.user.id)
        if (!current) continue
        members.push({ persona, id: actor.user.id, name: actor.user.username, roles: [...current.roles] })
    }

    const channels: SandboxWorld["channels"][number][] = []
    for (const channel of world.channels.values()) {
        if (!canChat(channel.type)) continue
        const viewers: SandboxPersona[] = []
        const writers: SandboxPersona[] = []
        const reactors: SandboxPersona[] = []
        for (const { persona } of members) {
            const bits = permissions(world, persona, channel.id, timedOut)
            if (!(bits & Permissions.ViewChannel)) continue
            viewers.push(persona)
            if (bits & Permissions.SendMessages) writers.push(persona)
            if (bits & Permissions.AddReactions) reactors.push(persona)
        }
        channels.push({ id: channel.id, name: channel.name ?? channel.id, viewers, writers, reactors })
    }
    const bits = [world.guild.id, ...world.botMember.roles].reduce(
        (bits, id) => bits | BigInt(world.roles.get(id)?.permissions ?? 0),
        0n,
    )
    return {
        guildId: world.guild.id,
        channelId: world.channel.id,
        dmChannelId: world.dmChannel.id,
        channels,
        members,
        roles: Array.from(world.roles.values(), ({ id, name }) => ({ id, name })),
        bans: [...world.bans.keys()],
        botPermissions: permissionBits.inspect(bits).names,
        clockMs,
        clockAvailable,
        serverReplay: typeof world.permissionsFor === "function",
    }
}
