import type { SandboxPersona, SandboxWorld } from "../playground-runtime/protocol"

export const personaLabels: Readonly<Record<SandboxPersona, string>> = {
    owner: "Owner",
    moderator: "Moderator",
    member: "Member",
    outsider: "Other Member",
    dm: "DM",
}

export type ServerAction =
    { readonly type: "emit"; readonly event: "GUILD_MEMBER_ADD" } | { readonly type: "clock"; readonly ms: number }

export function channelView(world: SandboxWorld | undefined, selected: string | undefined, persona: SandboxPersona) {
    if (!world) return { id: undefined, readable: true, writable: true, canReact: true }
    if (persona === "dm") return { id: world.dmChannelId, readable: true, writable: true, canReact: true }
    const selectedChannel = world.channels.find((channel) => channel.id === selected)
    const channel = selectedChannel ?? world.channels.find((channel) => channel.id === world.channelId)
    const readable = channel?.viewers.includes(persona) ?? false
    return {
        id: channel?.id,
        readable,
        writable: readable && Boolean(channel?.writers.includes(persona)),
        canReact: readable && (channel?.reactors?.includes(persona) ?? true),
    }
}

export function roleNames(world: SandboxWorld, ids: readonly string[]): string[] {
    return ids.map((id) => world.roles.find((role) => role.id === id)?.name ?? id)
}

// Display the same short name in chat and World. Recordings, code and requests keep the original IDs
export function channelLabel(world: SandboxWorld, name: string): string {
    const member = world.members.find(({ id }) => name === `ticket-${id}`)
    return member ? `ticket-${personaLabels[member.persona].toLowerCase().replaceAll(" ", "-")}` : name
}

// Surface successful changes even if the command has no reply, such as a ticket being closed
export function describeWorldChanges(before?: SandboxWorld, after?: SandboxWorld): string[] {
    if (!before || !after || before.guildId !== after.guildId) return []
    const changes: string[] = []
    const oldIds = new Set(before.channels.map(({ id }) => id))
    const newIds = new Set(after.channels.map(({ id }) => id))
    for (const channel of after.channels) {
        if (!oldIds.has(channel.id))
            changes.push(`Opened #${channelLabel(after, channel.name)}. Select it above to enter`)
    }
    for (const channel of before.channels) {
        if (!newIds.has(channel.id)) changes.push(`Closed #${channelLabel(before, channel.name)}`)
    }
    for (const member of before.members) {
        if (after.members.some(({ id }) => id === member.id)) continue
        const action = after.bans.includes(member.id) ? "banned" : "removed"
        changes.push(`${personaLabels[member.persona]} was ${action}`)
    }
    for (const member of after.members) {
        const previous = before.members.find(({ id }) => id === member.id)
        if (!previous) continue
        const added = member.roles.filter((id) => !previous.roles.includes(id))
        const removed = previous.roles.filter((id) => !member.roles.includes(id))
        const name = personaLabels[member.persona]
        if (added.length) changes.push(`${name} received ${roleNames(after, added).join(", ")}`)
        if (removed.length) changes.push(`${name} lost ${roleNames(before, removed).join(", ")}`)
    }
    return changes
}
