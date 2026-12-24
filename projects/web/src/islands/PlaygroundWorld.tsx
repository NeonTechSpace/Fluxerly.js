import { useState } from "react"
import { iconSrc } from "../lib/art"
import type { SandboxFaultKind, SandboxPersona, SandboxWorld } from "../playground-runtime/protocol"
import { channelLabel, personaLabels, roleNames, type ServerAction } from "../lib/playground-world"
import { completeBotId, completeBotPresets, playgroundPresets, presetIcon, type PlaygroundPreset } from "./playground-presets"

const languages = [
    { id: "ts", label: "TypeScript" },
    { id: "js", label: "JavaScript" },
    { id: "effect", label: "Effect" },
] as const
type Language = (typeof languages)[number]["id"]

interface LibraryProps {
    readonly id: string
    /** The bot in the editor, or the one on its way there */
    readonly selected: string
    readonly loading: boolean
    readonly onPreset: (preset: PlaygroundPreset) => void
    /** Keeps the shelves open after a change of language, since the next press may be for another bot */
    readonly onCompleteBot: (id: string, keepLibrary?: boolean) => void
}

/** Every bot the Playground can open: The short examples, and the complete bots in three languages */
export function BotLibrary({ id, selected, loading, onPreset, onCompleteBot }: LibraryProps) {
    const complete = completeBotPresets.find((bot) => languages.some((language) => completeBotId(bot.id, language.id) === selected))
    const written = complete && languages.find((language) => completeBotId(complete.id, language.id) === selected)
    const [chosen, setChosen] = useState<Language>("ts")
    const language = written?.id ?? chosen
    return (
        <div id={id} className="pg-library-shelves" aria-busy={loading}>
            <div className="pg-presets" role="group" aria-label="SDK Examples">
                <p className="pg-shelf-name" aria-hidden="true">
                    Short Examples
                </p>
                {playgroundPresets.map((preset) => (
                    <button
                        key={preset.id}
                        type="button"
                        className="pg-preset-btn"
                        data-active={selected === preset.id || undefined}
                        aria-pressed={selected === preset.id}
                        onClick={() => onPreset(preset)}
                    >
                        <img src={iconSrc(presetIcon(preset), 160)} alt="" width={160} height={160} loading="lazy" decoding="async" />
                        <span>{preset.label}</span>
                    </button>
                ))}
            </div>
            <div className="pg-complete" role="group" aria-label="Complete Bots">
                <div className="pg-shelf-name">
                    <span aria-hidden="true">Complete Bots</span>
                    <div className="pg-languages" role="group" aria-label="Language">
                        {languages.map((entry) => (
                            <button
                                key={entry.id}
                                type="button"
                                aria-pressed={language === entry.id}
                                onClick={() => {
                                    setChosen(entry.id)
                                    // The bot in the editor changes language with the choice, the others wait to be opened
                                    if (complete && language !== entry.id) onCompleteBot(completeBotId(complete.id, entry.id), true)
                                }}
                            >
                                {entry.label}
                            </button>
                        ))}
                    </div>
                </div>
                {completeBotPresets.map((bot) => (
                    <button
                        key={bot.id}
                        type="button"
                        className="pg-complete-btn"
                        data-active={complete?.id === bot.id || undefined}
                        aria-pressed={complete?.id === bot.id}
                        onClick={() => onCompleteBot(completeBotId(bot.id, language))}
                    >
                        <img src={iconSrc(presetIcon(bot), 160)} alt="" width={160} height={160} loading="lazy" decoding="async" />
                        <span>{bot.label}</span>
                    </button>
                ))}
            </div>
        </div>
    )
}

/** The channel being watched, as the member the next message comes from sees it */
export function RoomSelect({
    world,
    channelId,
    persona,
    disabled,
    onChannel,
}: {
    readonly world: SandboxWorld
    readonly channelId?: string
    readonly persona: SandboxPersona
    readonly disabled: boolean
    readonly onChannel: (id: string) => void
}) {
    return (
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
    )
}

const skips = [
    { ms: 60_000, label: "Skip 1 Minute" },
    { ms: 600_000, label: "Skip 10 Minutes" },
    { ms: 3_600_000, label: "Skip 1 Hour" },
] as const

/** What can happen to the bot besides a message: A member joins, time passes, or Fluxer refuses and drops it */
export function EventsPanel({
    id,
    hidden,
    world,
    persona,
    disabled,
    faultsDisabled,
    armedFault,
    onAction,
    onFault,
}: {
    readonly id: string
    readonly hidden: boolean
    readonly world?: SandboxWorld
    readonly persona: SandboxPersona
    readonly disabled: boolean
    readonly faultsDisabled: boolean
    readonly armedFault: SandboxFaultKind | null
    readonly onAction: (action: ServerAction) => void
    readonly onFault: (fault: SandboxFaultKind) => void
}) {
    return (
        <div id={id} className="pg-events-panel" role="group" aria-label="Simulate Event" hidden={hidden}>
            <p className="pg-events-name">Community</p>
            <button
                type="button"
                className="pg-event-btn"
                disabled={disabled || !world || persona === "dm"}
                onClick={() => onAction({ type: "emit", event: "GUILD_MEMBER_ADD" })}
            >
                Member Joined
            </button>
            {world?.clockAvailable && (
                <>
                    <p className="pg-events-name">Bot Timers and Cooldowns</p>
                    {skips.map(({ ms, label }) => (
                        <button key={ms} type="button" className="pg-event-btn" disabled={disabled} onClick={() => onAction({ type: "clock", ms })}>
                            {label}
                        </button>
                    ))}
                </>
            )}
            <p className="pg-events-name">Faults</p>
            <button
                type="button"
                className="pg-fault-btn"
                data-armed={armedFault === "429" ? "true" : undefined}
                aria-pressed={armedFault === "429"}
                disabled={faultsDisabled}
                onClick={() => onFault("429")}
            >
                <b>429</b> Limit the Next Reply
            </button>
            <button
                type="button"
                className="pg-fault-btn"
                data-armed={armedFault === "403" ? "true" : undefined}
                aria-pressed={armedFault === "403"}
                disabled={faultsDisabled}
                onClick={() => onFault("403")}
            >
                <b>403</b> Refuse the Next Reply
            </button>
            <button type="button" className="pg-fault-btn" disabled={faultsDisabled} onClick={() => onFault("disconnect")}>
                <b>WS</b> Drop the Connection
            </button>
        </div>
    )
}

export function WorldInspector({
    world,
    id,
    persona: active,
}: {
    readonly world: SandboxWorld
    readonly id: string
    readonly persona: SandboxPersona
}) {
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
