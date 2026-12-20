/** Shared placement, access and permission diagnostics for simulate and the local Playground */
import { ChannelType } from "#sdk/channels"
import { Permissions } from "#sdk/guilds"
import { inspectBotPermissions } from "./invite-command.js"
import type { TestWorld } from "./testing/types.js"
import { hasAllPermissions, isWorldPersonaTimedOut } from "./testing/world-permissions.js"

export interface SimulationPermissions {
    readonly source: "world" | "capabilities" | "guards" | "inferred" | "default"
    readonly bits: string | null
    readonly complete: boolean
    readonly enforced: boolean
    readonly warnings: readonly string[]
}

/** A scanner warning is evidence of incomplete coverage. Never substitute administrator rights */
export function simulationPermissions(entryPath?: string, targetDir?: string): SimulationPermissions {
    if (!entryPath) return { source: "default", bits: null, enforced: true, complete: false, warnings: [] }
    const result = inspectBotPermissions(entryPath, targetDir)
    if ("error" in result) {
        return { source: "default", bits: null, enforced: true, complete: false, warnings: [result.error] }
    }
    return {
        source: result.source,
        bits: String(result.bits),
        enforced: true,
        complete: result.ok,
        warnings: result.warnings,
    }
}

/** Report the assigned role mask, before the guild's base permissions and channel-specific overwrites */
export function configuredPermissions(world: TestWorld): SimulationPermissions {
    const bits = world.botMember.roles.reduce((mask, id) => mask | BigInt(world.roles.get(id)?.permissions ?? 0), 0n)
    return {
        source: "world",
        bits: String(bits),
        complete: world.enforcePermissions,
        enforced: world.enforcePermissions,
        warnings: world.enforcePermissions ? [] : ["Permission enforcement is disabled in this world"],
    }
}

function simulationPersona(world: TestWorld, name: string) {
    const actor = Object.hasOwn(world.personas, name) ? world.personas[name] : undefined
    if (!actor) throw new Error(`Unknown persona "${name}"`)
    return actor
}

export function simulationChannels(world: TestWorld, persona: string): readonly { id: string; name: string }[] {
    const actor = simulationPersona(world, persona)
    if (actor.guildId === undefined) {
        return simulationCanView(world, persona, actor.channelId) ? [{ id: actor.channelId, name: "DM" }] : []
    }
    const guild = world.getGuild(actor.guildId)
    if (!guild) return []
    const visible: { id: string; name: string }[] = []
    for (const { id, name, type } of guild.channels.values()) {
        if (type !== ChannelType.Text && type !== ChannelType.Announcement) continue
        if (hasAllPermissions(world.permissionsFor(persona, id), Permissions.ViewChannel)) {
            visible.push({ id, name: name ?? id })
        }
    }
    return visible
}

export function resolveSimulationChannel(
    world: TestWorld,
    persona: string,
    selector: string,
): string | { error: string } {
    const visible = simulationChannels(world, persona)
    const target = selector.trim()
    const exact = target === "default" ? simulationPersona(world, persona).channelId : target
    const id = target === "last" ? visible.at(-1)?.id : visible.find((channel) => channel.id === exact)?.id
    if (id !== undefined) return id
    const name = target.replace(/^#/, "")
    const matching = target === "default" || target === "last" ? [] : visible.filter((channel) => channel.name === name)
    if (matching.length > 1) return { error: `Several channels have the name "${name}". Select a channel ID` }
    if (matching[0]) return matching[0].id
    return { error: `Channel "${target}" is unavailable to ${persona}` }
}

/** Always recheck access. Roles and overwrites can change between selecting a channel and posting */
function channelPermissions(world: TestWorld, persona: string, id: string): bigint {
    const actor = simulationPersona(world, persona)
    if (actor.guildId === undefined) {
        if (id !== actor.channelId || !world.dmChannels.has(id)) return 0n
    } else {
        const channel = world.getGuild(actor.guildId)?.channels.get(id)
        if (channel?.type !== ChannelType.Text && channel?.type !== ChannelType.Announcement) return 0n
    }
    return world.permissionsFor(persona, id)
}

export function simulationCanView(world: TestWorld, persona: string, id: string) {
    return hasAllPermissions(channelPermissions(world, persona, id), Permissions.ViewChannel)
}

export function simulationMessageOptions(
    world: TestWorld,
    persona: string,
    selected: string | undefined,
    nowMs: number,
) {
    const id = selected ?? simulationPersona(world, persona).channelId
    if (
        isWorldPersonaTimedOut(world, persona, nowMs) ||
        !hasAllPermissions(channelPermissions(world, persona, id), Permissions.ViewChannel | Permissions.SendMessages)
    ) {
        throw new Error(`The ${persona} persona cannot send messages in channel ${id}`)
    }
    return { persona, message: { channel_id: id } }
}

/** Literal message IDs can refer to externally configured fixtures. For stored messages, check actual access */
export function checkSimulationReaction(
    world: TestWorld,
    { persona, action }: { persona: string; action: "add" | "remove" },
    messageId: string,
    nowMs: number,
): void {
    if (isWorldPersonaTimedOut(world, persona, nowMs))
        throw new Error(`The ${persona} persona cannot react during a timeout`)
    const channelId = world.messages.get(messageId)?.channel_id
    if (!channelId) return
    const required =
        Permissions.ViewChannel | Permissions.ReadMessageHistory | (action === "add" ? Permissions.AddReactions : 0n)
    if (!hasAllPermissions(channelPermissions(world, persona, channelId), required)) {
        throw new Error(`The ${persona} persona cannot ${action} this reaction`)
    }
}
