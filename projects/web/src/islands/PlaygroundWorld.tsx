import type { SandboxPersona, SandboxWorld } from "../playground-runtime/protocol"
import { channelLabel, personaLabels, roleNames, type ServerAction } from "../lib/playground-world"
import { completeBotId, completeBotPresets } from "./playground-presets"

const languages = [
    { id: "ts", label: "TypeScript", short: "TS" },
    { id: "js", label: "JavaScript", short: "JS" },
    { id: "effect", label: "Effect", short: "Effect" },
] as const

export function CompleteBotPicker({
    selected,
    loading,
    onSelect,
}: {
    readonly selected: string
    readonly loading: boolean
    readonly onSelect: (id: string) => void
}) {
    return (
        <select
            className="pg-bots-picker pg-world-select"
            aria-label="Complete Bots"
            value={selected}
            onChange={(event) => onSelect(event.target.value)}
            aria-busy={loading}
            data-active={Boolean(selected) || undefined}
        >
            <option value="" disabled>
                Complete Bots
            </option>
            {languages.map((language) => (
                <optgroup key={language.id} label={language.label}>
                    {completeBotPresets.map((preset) => (
                        <option key={preset.id} value={completeBotId(preset.id, language.id)}>
                            {preset.label} · {language.short}
                        </option>
                    ))}
                </optgroup>
            ))}
        </select>
    )
}

interface WorldBarProps {
    readonly id: string
    readonly world: SandboxWorld
    readonly open: boolean
    readonly channelId?: string
    readonly persona: SandboxPersona
    readonly disabled: boolean
    readonly onChannel: (id: string) => void
    readonly onAction: (action: ServerAction) => void
    readonly onToggle: () => void
}

export function WorldBar({
    id,
    world,
    open,
    channelId,
    persona,
    disabled,
    onChannel,
    onAction,
    onToggle,
}: WorldBarProps) {
    return (
        <div className="pg-world-bar" role="group" aria-label="Simulated Server">
            <select
                className="pg-world-select pg-world-room"
                value={channelId ?? ""}
                onChange={(event) => onChannel(event.target.value)}
                disabled={disabled || persona === "dm" || !world.channels.length}
                aria-label="Simulated Channel"
            >
                {persona === "dm" ? (
                    <option value={world.dmChannelId}>Direct Message</option>
                ) : (
                    <>
                        {!channelId && <option value="">Select Channel</option>}
                        {world.channels.map((channel) => (
                            <option key={channel.id} value={channel.id} disabled={!channel.viewers.includes(persona)}>
                                #{channelLabel(world, channel.name)}
                            </option>
                        ))}
                    </>
                )}
            </select>
            <select
                className="pg-world-select pg-world-event"
                aria-label="Simulate Event"
                disabled={disabled || (persona === "dm" && !world.clockAvailable)}
                value=""
                onChange={(event) => {
                    const value = event.target.value
                    onAction(
                        value === "member-joined"
                            ? { type: "emit", event: "GUILD_MEMBER_ADD" }
                            : { type: "clock", ms: Number(value) },
                    )
                }}
            >
                <option value="" disabled>
                    Events
                </option>
                <option value="member-joined" disabled={persona === "dm"}>
                    Member Joined
                </option>
                {world.clockAvailable && (
                    <optgroup label="Bot Timers and Cooldowns">
                        <option value="60000">Skip 1 Minute</option>
                        <option value="600000">Skip 10 Minutes</option>
                        <option value="3600000">Skip 1 Hour</option>
                    </optgroup>
                )}
            </select>
            <button
                type="button"
                className="pg-world-btn"
                aria-label={open ? "Back to Chat" : "World, Channel Access, Roles and Bot Permissions"}
                aria-expanded={open}
                aria-controls={open ? id : undefined}
                onClick={onToggle}
            >
                {open ? "Chat" : "World"}
            </button>
        </div>
    )
}

export function WorldInspector({ world, id, persona: active }: Pick<WorldBarProps, "world" | "id" | "persona">) {
    return (
        <section id={id} className="pg-world-panel" aria-label="World" tabIndex={0}>
            <h2>Channel Access</h2>
            <dl>
                {world.channels.map(({ id, name, viewers, writers }) => (
                    <div key={id}>
                        <dt>#{channelLabel(world, name)}</dt>
                        <dd>
                            {viewers.map((viewer) => (
                                <span key={viewer} data-current={viewer === active || undefined}>
                                    {personaLabels[viewer]}
                                    {!writers.includes(viewer) && " · Read Only"}
                                </span>
                            ))}
                            {!viewers.length && "No members can view this channel"}
                        </dd>
                    </div>
                ))}
            </dl>
            <h2>Members and Roles</h2>
            <dl>
                {world.members.map(({ id, persona, roles }) => (
                    <div key={id}>
                        <dt>
                            {personaLabels[persona]}
                            {persona === active && " · Selected"}
                        </dt>
                        <dd>
                            {world.bans.includes(id)
                                ? "Banned"
                                : roles.length
                                  ? roleNames(world, roles).map((role, index) => <span key={roles[index]}>{role}</span>)
                                  : "No assigned roles"}
                        </dd>
                    </div>
                ))}
            </dl>
            {world.bans.length > 0 && (
                <>
                    <h2>Banned Members</h2>
                    <div className="pg-world-rights">
                        {world.bans.map((id) => (
                            <span key={id}>{id}</span>
                        ))}
                    </div>
                </>
            )}
            <h2>Bot Permissions</h2>
            <div className="pg-world-rights">
                {world.botPermissions.map((permission) => (
                    <span key={permission}>{permission.replace(/([a-z])([A-Z])/g, "$1 $2")}</span>
                ))}
                {!world.botPermissions.length && "None"}
            </div>
            {world.clockAvailable && <p>Bot timers advanced · {Math.round(world.clockMs / 1000)} s</p>}
        </section>
    )
}
