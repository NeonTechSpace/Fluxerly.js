// Pure Fluxer message, embed, log formatting helpers and memoized chat list for Playground
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { iconAvifSet, iconSrc, lampOf, lightSet, lightSrc, litPart, partFile, shownSizes, supportsAvif, type IconName, type IconPartSet } from "../lib/art"
import { CaretRightIcon, LightningIcon, TerminalWindowIcon } from "../lib/icons"
import { channelLabel, personaLabels } from "../lib/playground-world"
import { groupByTrip, shortPath, type PlaygroundTrip } from "./playground-trips"
import type { PlaygroundQuickPrompt } from "./playground-presets"
import { PlaygroundPoll } from "./PlaygroundPoll"
import type {
    SandboxEmbed,
    SandboxErrorPayload,
    SandboxLogEntry,
    SandboxPersona,
    SandboxPoll,
    SandboxReaction,
    SandboxWorld,
} from "../playground-runtime/protocol"

let iconParts: Promise<Partial<Record<string, IconPartSet>>> | undefined

// The widest the object stands on stage, in CSS pixels
const objectWidth = 260

const pct = (share: number) => `${(share * 100).toFixed(3)}%`

function pieceStyle(piece: IconPartSet["pieces"][number]): CSSProperties {
    const style: Record<string, string | number> = {
        left: pct(piece.left),
        top: pct(piece.top),
        width: pct(piece.width),
        height: pct(piece.height),
    }
    const move = piece.move
    if (move) {
        style.transformOrigin = `${pct((move.aroundX - piece.left) / piece.width)} ${pct((move.aroundY - piece.top) / piece.height)}`
        style["--x"] = move.x
        style["--y"] = move.y
        style["--turn"] = `${move.turn}deg`
        style["--tall"] = 1 + move.tall
        style["--seconds"] = `${move.seconds}s`
    }
    return style as CSSProperties
}

/** A set whose pieces already have the files this screen takes, with the light of each that changes as the lamp comes on */
interface StageParts extends Pick<IconPartSet, "shadow" | "shadowRoom"> {
    readonly pieces: readonly (IconPartSet["pieces"][number] & { readonly light?: string })[]
}

/** The painted object of the bot on stage. It moves part by part once its parts are here, and stands whole in the Still mode */
function StageObject({ name, still, visible }: { readonly name: IconName; readonly still: boolean; readonly visible: boolean }) {
    const [parts, setParts] = useState<StageParts | null>(null)
    const [live, setLive] = useState(false)
    const partsRef = useRef<HTMLSpanElement>(null)

    useEffect(() => {
        if (still || !visible || parts) return
        let gone = false
        iconParts ??= import("../lib/icon-parts.json").then(
            (mod) => mod.default as Partial<Record<string, IconPartSet>>,
        )
        Promise.all([iconParts, supportsAvif()]).then(
            ([all, avif]) => {
                const set = all[name]
                if (gone || !set) return
                const covers = objectWidth * window.devicePixelRatio
                const fileOf = (src: string) => (avif ? partFile(src, set, covers) : src)
                setParts({ ...set, pieces: set.pieces.map((piece) => ({ ...piece, src: fileOf(piece.src), ...(piece.lit && { light: fileOf(litPart(piece.src)) }) })) })
            },
            (error: unknown) => {
                iconParts = undefined
                console.warn("The painted object stays whole:", error)
            },
        )
        return () => {
            gone = true
        }
    }, [name, still, visible, parts])

    useEffect(() => {
        const pictures = [...(partsRef.current?.querySelectorAll("img") ?? [])]
        if (still || !visible || !parts || pictures.length === 0) return
        let gone = false
        Promise.all(pictures.map((picture) => picture.decode())).then(
            () => {
                if (!gone) setLive(true)
            },
            (error: unknown) => console.warn("The painted object stays whole:", error),
        )
        return () => {
            gone = true
            setLive(false)
        }
    }, [still, visible, parts])

    return (
        <div className="pg-object" data-live={!still && live ? "true" : undefined} aria-hidden="true">
            {visible && (
                <span className="pg-object-float">
                    <picture>
                        <source type="image/avif" srcSet={iconAvifSet(name, objectWidth)} sizes={shownSizes(objectWidth, "130px")} />
                        <img className="pg-object-whole" src={iconSrc(name, 640)} alt="" width={640} height={640} loading="lazy" decoding="async" />
                    </picture>
                    {!still && parts && (
                        <span ref={partsRef} className="pg-object-parts">
                            <img
                                src={parts.shadow}
                                alt=""
                                decoding="async"
                                style={{
                                    left: pct(-parts.shadowRoom),
                                    top: pct(-parts.shadowRoom),
                                    width: pct(1 + 2 * parts.shadowRoom),
                                    height: pct(1 + 2 * parts.shadowRoom),
                                }}
                            />
                            {parts.pieces.map((piece) => (
                                <span key={piece.src} className="pg-object-part" data-move={piece.move?.kind} style={pieceStyle(piece)}>
                                    <img src={piece.src} alt="" decoding="async" />
                                    {piece.light && <img className="lamp" data-burns={lampOf[name]} data-lit="" src={piece.light} alt="" decoding="async" />}
                                </span>
                            ))}
                        </span>
                    )}
                    {lampOf[name] && <img className="lamp" data-burns={lampOf[name]} data-lit="" src={lightSrc(name, 640)} srcSet={lightSet(name, objectWidth)} sizes={shownSizes(objectWidth, "130px")} alt="" width={640} height={640} loading="lazy" decoding="async" />}
                </span>
            )}
        </div>
    )
}

export type RightTab = "channel" | "logs" | "rest" | "gateway"

export interface ChatItem {
    readonly id: number
    readonly messageId?: string
    readonly channelId?: string
    readonly kind: "user" | "bot" | "system" | "error" | "console-link"
    readonly author?: string
    readonly text: string
    readonly embeds?: readonly SandboxEmbed[]
    readonly badge?: string
    readonly requestId?: number
    readonly edited?: boolean
    readonly deleted?: boolean
    readonly poll?: SandboxPoll
    readonly reactions?: readonly SandboxReaction[]
    readonly reactionSlots?: readonly SandboxReaction[]
    readonly consoleCount?: number
    /** The trip this item belongs to, see playground-trips.ts */
    readonly trip?: number
}

export async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text)
            return true
        }
    } catch {
        // Fall through to legacy textarea copy when served over non-localhost HTTP
    }
    try {
        const area = document.createElement("textarea")
        area.value = text
        area.setAttribute("readonly", "")
        area.style.position = "fixed"
        area.style.opacity = "0"
        document.body.append(area)
        area.select()
        const ok = document.execCommand("copy")
        area.remove()
        return ok
    } catch {
        return false
    }
}

export function hasPersonaReacted(reaction: SandboxReaction, persona: SandboxPersona): boolean {
    return reaction.actors ? reaction.actors.includes(persona) : reaction.byUser
}

function colorHex(color: number | undefined): string {
    if (typeof color !== "number" || !Number.isFinite(color)) return "#46e3ef"
    return `#${Math.max(0, Math.min(0xffffff, Math.round(color))).toString(16).padStart(6, "0")}`
}

function safeExternalUrl(raw: string | undefined): string | undefined {
    if (!raw) return undefined
    return /^https?:\/\//i.test(raw) ? raw : undefined
}

let cachedRtf: Intl.RelativeTimeFormat | undefined
const cachedDtf = new Map<string, Intl.DateTimeFormat>()

function getDtf(style: string): Intl.DateTimeFormat {
    let fmt = cachedDtf.get(style)
    if (!fmt) {
        const options: Intl.DateTimeFormatOptions =
            style === "t"
                ? { timeStyle: "short" }
                : style === "T"
                  ? { timeStyle: "medium" }
                  : style === "d"
                    ? { dateStyle: "short" }
                    : style === "D"
                      ? { dateStyle: "long" }
                      : style === "F"
                        ? { dateStyle: "full", timeStyle: "short" }
                        : { dateStyle: "medium", timeStyle: "short" }
        fmt = new Intl.DateTimeFormat("en", options)
        cachedDtf.set(style, fmt)
    }
    return fmt
}

function formatFluxerTimestamp(unixSeconds: number, style?: string): { readonly label: string; readonly iso: string } {
    const date = new Date(unixSeconds * 1000)
    if (!Number.isFinite(date.getTime())) {
        return { label: `<t:${unixSeconds}${style ? `:${style}` : ""}>`, iso: "" }
    }
    const iso = date.toISOString()
    try {
        if (style === "R") {
            const diffSec = Math.round((date.getTime() - Date.now()) / 1000)
            const abs = Math.abs(diffSec)
            if (abs < 5) return { label: "just now", iso }
            cachedRtf ??= new Intl.RelativeTimeFormat("en", { numeric: "auto" })
            if (abs < 60) return { label: cachedRtf.format(diffSec, "second"), iso }
            if (abs < 3600) return { label: cachedRtf.format(Math.round(diffSec / 60), "minute"), iso }
            if (abs < 86400) return { label: cachedRtf.format(Math.round(diffSec / 3600), "hour"), iso }
            return { label: cachedRtf.format(Math.round(diffSec / 86400), "day"), iso }
        }
        return { label: getDtf(style ?? "f").format(date), iso }
    } catch {
        return { label: iso, iso }
    }
}

function formatIsoTimestamp(iso: string): string {
    const parsed = Date.parse(iso)
    if (!Number.isFinite(parsed)) return iso
    try {
        return getDtf("f").format(new Date(parsed))
    } catch {
        return iso
    }
}

// Safely tokenizes Fluxer timestamps, user mentions, inline code and bold text without HTML injection
const fluxerInlineRegex = /<t:(-?\d+)(?::([tTdDfFR]))?>|<@!?(\d+)>|`([^`\n]+)`|\*\*([^*\n]+)\*\*|<#(\d+)>/g

export function renderFluxerInline(text: string, world?: SandboxWorld): ReactNode {
    if (!text) return null
    const parts: ReactNode[] = []
    let cursor = 0
    let keySeq = 0
    fluxerInlineRegex.lastIndex = 0
    for (const match of text.matchAll(fluxerInlineRegex)) {
        const index = match.index ?? 0
        if (index > cursor) parts.push(text.slice(cursor, index))
        if (match[1] !== undefined) {
            const { label, iso } = formatFluxerTimestamp(Number(match[1]), match[2])
            parts.push(
                <time key={`t-${keySeq++}`} className="pg-fx-time" dateTime={iso || undefined}>
                    {label}
                </time>,
            )
        } else if (match[3] !== undefined) {
            const member = world?.members.find(({ id }) => id === match[3])
            parts.push(
                <span key={`m-${keySeq++}`} className="pg-fx-mention">
                    @{member ? personaLabels[member.persona] : match[3]}
                </span>,
            )
        } else if (match[4] !== undefined) {
            parts.push(
                <code key={`c-${keySeq++}`} className="pg-fx-code">
                    {match[4]}
                </code>,
            )
        } else if (match[5] !== undefined) {
            parts.push(<strong key={`b-${keySeq++}`}>{match[5]}</strong>)
        } else if (match[6] !== undefined) {
            const channel = world?.channels.find(({ id }) => id === match[6])
            parts.push(
                <span key={`r-${keySeq++}`} className="pg-fx-mention">
                    #{world && channel ? channelLabel(world, channel.name) : match[6]}
                </span>,
            )
        }
        cursor = index + match[0].length
    }
    if (cursor === 0) return text
    if (cursor < text.length) parts.push(text.slice(cursor))
    return parts
}

export function formatLogMessage(record: SandboxLogEntry): string {
    const raw = record.message
    const errMsg = record.errorMessage
    if (!errMsg) return raw
    const suffix = `: ${errMsg}`
    if (raw.length > suffix.length && raw.endsWith(suffix)) return raw.slice(0, -suffix.length)
    const index = raw.indexOf(`${suffix} (`)
    if (index > 0) return `${raw.slice(0, index)}${raw.slice(index + suffix.length)}`
    return raw
}

export function formatRetrySummary(record: SandboxLogEntry): string | null {
    if (record.errorRetryable === undefined) return null
    if (record.errorRetryable) {
        return record.errorRetryAfterMs !== undefined ? `Safe to retry after ${record.errorRetryAfterMs} ms` : "Safe to retry"
    }
    return "Do not retry unchanged"
}

export function statusToneForCode(status: number | undefined): "ok" | "warn" | "err" | "neutral" {
    if (status === undefined) return "neutral"
    if (status >= 200 && status < 300) return "ok"
    if (status === 429) return "warn"
    if (status >= 400) return "err"
    return "neutral"
}

export function isErrorLogLevel(level: string): boolean {
    return level === "error" || level === "fatal"
}

function EmbedPreview({ embed }: { readonly embed: SandboxEmbed }) {
    const titleUrl = safeExternalUrl(embed.url)
    const timestampLabel = embed.timestamp ? formatIsoTimestamp(embed.timestamp) : undefined
    return (
        <div className="pg-embed-card" style={{ borderLeftColor: colorHex(embed.color) }}>
            {embed.authorName && <div className="pg-embed-author">{embed.authorName}</div>}
            {embed.title && (
                <div className="pg-embed-title">
                    {titleUrl ? (
                        <a className="pg-embed-title-link" href={titleUrl} target="_blank" rel="noopener noreferrer">
                            {embed.title}
                        </a>
                    ) : (
                        embed.title
                    )}
                </div>
            )}
            {embed.description && <div className="pg-embed-desc">{renderFluxerInline(embed.description)}</div>}
            {embed.fields.length > 0 && (
                <div className="pg-embed-fields">
                    {embed.fields.map((field, index) => (
                        <div key={index} className="pg-embed-field" data-inline={field.inline || undefined}>
                            <span className="pg-embed-fname">{field.name}</span>
                            <span className="pg-embed-fval">{renderFluxerInline(field.value)}</span>
                        </div>
                    ))}
                </div>
            )}
            {(embed.footerText || timestampLabel) && (
                <div className="pg-embed-footer">
                    {embed.footerText}
                    {embed.footerText && timestampLabel ? " · " : ""}
                    {timestampLabel}
                </div>
            )}
        </div>
    )
}

interface ReactionPillProps {
    readonly item: ChatItem
    readonly reaction: SandboxReaction
    readonly active: boolean
    readonly disabled: boolean
    readonly still: boolean
    readonly onToggleReaction: (item: ChatItem, reaction: SandboxReaction) => void
}

function ReactionPill({ item, reaction, active, disabled, still, onToggleReaction }: ReactionPillProps) {
    const [popSeq, setPopSeq] = useState(0)
    const prevCountRef = useRef(reaction.count)

    useEffect(() => {
        if (still) setPopSeq(0)
    }, [still])

    useEffect(() => {
        if (prevCountRef.current !== reaction.count) {
            prevCountRef.current = reaction.count
            if (!still) setPopSeq((seq) => seq + 1)
        }
    }, [reaction.count, still])

    const popPhase = popSeq === 0 || still ? undefined : popSeq % 2 === 1 ? "a" : "b"

    return (
        <button
            type="button"
            className="pg-reaction-pill"
            data-active={active ? "true" : undefined}
            data-pop={popPhase}
            aria-pressed={active}
            disabled={disabled}
            onAnimationEnd={() => setPopSeq(0)}
            onClick={() => onToggleReaction(item, reaction)}
        >
            <span>{reaction.emoji}</span>
            <span>{reaction.count}</span>
        </button>
    )
}

// What a trip did between the message and the reply. Each request leads to its row in the inspector
const maxShownRequests = 3

function TripRequests({ trip, onJump }: { readonly trip: PlaygroundTrip; readonly onJump: PlaygroundChatListProps["onJumpToRequest"] }) {
    const shown = trip.sent.slice(0, maxShownRequests)
    const more = trip.sent.length - shown.length
    return (
        <>
            {shown.map((request, index) => {
                const { requestId, status } = request
                const line = (
                    <>
                        <span className="pg-stop-kind">{request.method}</span>
                        <span className="pg-stop-text">{shortPath(request.path)}</span>
                        {status !== undefined && (
                            <span className="pg-stop-status" data-status-tone={statusToneForCode(status)}>
                                {status}
                            </span>
                        )}
                        {index === shown.length - 1 && more > 0 && <span className="pg-stop-more">and {more} more</span>}
                    </>
                )
                return requestId === undefined ? (
                    <div className="pg-stop" key={request.index}>{line}</div>
                ) : (
                    <button
                        className="pg-stop"
                        key={request.index}
                        type="button"
                        aria-label={`Request ${request.method} ${shortPath(request.path)}, ${status ?? "no"} status. Show in REST`}
                        onClick={() => onJump(requestId, "rest")}
                    >
                        {line}
                    </button>
                )
            })}
        </>
    )
}

function TripLine({ trip, onJump }: { readonly trip: PlaygroundTrip; readonly onJump: PlaygroundChatListProps["onJumpToRequest"] }) {
    if (!trip.line) return null
    const { level, requestId } = trip.line
    const line = (
        <>
            <span className="pg-stop-kind">log</span>
            <span className="pg-stop-text">{formatLogMessage(trip.line)}</span>
        </>
    )
    return requestId === undefined ? (
        <div className="pg-stop pg-stop-log" data-level={level}>{line}</div>
    ) : (
        <button
            className="pg-stop pg-stop-log"
            data-level={level}
            type="button"
            aria-label={`Log line: ${formatLogMessage(trip.line)}. Show in Logs`}
            onClick={() => onJump(requestId, "logs")}
        >
            {line}
        </button>
    )
}

/** The word of a message that a command refused, which leads to its argument in the code */
export interface RefusedWord {
    readonly chatId: number
    readonly name: string
    readonly from: number
    readonly to: number
}

export interface PlaygroundChatListProps {
    readonly chat: readonly ChatItem[]
    readonly refused?: RefusedWord
    readonly onJumpToArgument?: () => void
    readonly world?: SandboxWorld
    readonly sending: boolean
    readonly interactive: boolean
    readonly canReact?: boolean
    readonly running: boolean
    readonly still: boolean
    readonly channelVisible?: boolean
    readonly bootState: "loading" | "ready" | "error"
    readonly bootError: string | null
    readonly runError: SandboxErrorPayload | null
    readonly sharedPendingRun: boolean
    readonly hasCompletedRun: boolean
    /** What to do in a bot whose commands to try don't say it */
    readonly presetGuide: string | undefined
    readonly presetLabel?: string
    readonly presetIcon?: IconName
    readonly trips?: readonly PlaygroundTrip[]
    readonly onJoin?: () => void
    readonly quickPrompts?: readonly PlaygroundQuickPrompt[]
    readonly tryCascadeSeq?: number | null
    readonly persona: SandboxPersona
    readonly latestBotReplyId: number | null
    readonly minAnimateChatId: number
    readonly onOpenConsoleLogs: () => void
    readonly onJumpToRequest: (requestId: number, destination: "rest" | "logs") => void
    readonly onToggleReaction: (item: ChatItem, reaction: SandboxReaction) => void
    readonly onVote: (item: ChatItem, answerIds: readonly number[]) => void
    readonly onTryPrompt?: (prompt: PlaygroundQuickPrompt) => void
    readonly onTryCascadeEnd?: (seq: number) => void
}

export const PlaygroundChatList = memo(function PlaygroundChatList({
    chat,
    refused,
    onJumpToArgument,
    world,
    sending,
    interactive,
    canReact = true,
    running,
    still,
    channelVisible = true,
    bootState,
    bootError,
    runError,
    sharedPendingRun,
    hasCompletedRun,
    presetGuide,
    presetLabel,
    presetIcon = "testing-flask",
    trips,
    onJoin,
    quickPrompts,
    tryCascadeSeq = null,
    persona,
    latestBotReplyId,
    minAnimateChatId,
    onOpenConsoleLogs,
    onJumpToRequest,
    onToggleReaction,
    onVote,
    onTryPrompt,
    onTryCascadeEnd,
}: PlaygroundChatListProps) {
    const finishedTryCardsRef = useRef<{ seq: number; indices: Set<number> }>({ seq: 0, indices: new Set() })
    const tryGridRef = useRef<HTMLDivElement>(null)
    const tryAnimate = !still && tryCascadeSeq !== null
    const groups = useMemo(() => groupByTrip(chat), [chat])
    const newestTrip = trips?.at(-1)?.id
    // The stage stands from the first paint, its commands waiting for the bot, so nothing jumps in once that is ready
    const scriptEnded = bootState === "ready" && !running && !interactive && hasCompletedRun
    const showGatewayStage = chat.length === 0 && !bootError && !runError && !sharedPendingRun && !scriptEnded

    useEffect(() => {
        const grid = tryGridRef.current
        if (!grid || !tryAnimate || tryCascadeSeq === null || !onTryCascadeEnd) return
        const onCancel = (event: AnimationEvent) => {
            if (event.animationName !== "pg-try-in") return
            onTryCascadeEnd(tryCascadeSeq)
        }
        grid.addEventListener("animationcancel", onCancel)
        return () => grid.removeEventListener("animationcancel", onCancel)
    }, [tryAnimate, tryCascadeSeq, onTryCascadeEnd, showGatewayStage, presetLabel])

    const waiting = (
        <div className="pg-msg pg-msg-wait" role="status">
            <span className="sr-only">Bot is replying</span>
            <span className="pg-dots" aria-hidden="true">
                <i />
                <i />
                <i />
            </span>
        </div>
    )
    const renderReactions = (item: ChatItem) => {
        if (item.deleted || !item.reactions) return null
        const current = item.reactions
        const pair = item.reactionSlots
        const slots = pair && current.every((reaction) => pair.some((slot) => slot.emoji === reaction.emoji)) ? pair : current
        if (!slots.length) return null
        return (
            <div className="pg-reactions" role="group" aria-label="Message Reactions">
                {slots.map((slot) => {
                    const reaction = current.find((candidate) => candidate.emoji === slot.emoji)
                    if (!reaction) return <span key={slot.emoji} className="pg-reaction-space" aria-hidden="true"><span>{slot.emoji}</span>{slot.count}</span>
                    const active = hasPersonaReacted(reaction, persona)
                    return (
                        <ReactionPill
                            key={reaction.emoji}
                            item={item}
                            reaction={reaction}
                            active={active}
                            disabled={!interactive || sending || running || (!canReact && !active)}
                            still={still}
                            onToggleReaction={onToggleReaction}
                        />
                    )
                })}
            </div>
        )
    }

    const renderItem = (item: ChatItem) => (
        <div
            key={item.id}
            className={`pg-msg pg-msg-${item.kind}`}
            data-deleted={item.deleted || undefined}
            data-animate={!still && item.id >= minAnimateChatId ? "true" : undefined}
            data-latest={
                !still && item.kind === "bot" && latestBotReplyId !== null && item.id === latestBotReplyId ? "true" : undefined
            }
        >
            {item.kind === "console-link" ? (
                <button type="button" className="pg-console-link" onClick={onOpenConsoleLogs}>
                    <TerminalWindowIcon size={15} weight="bold" aria-hidden="true" />
                    <span>{item.text}</span>
                </button>
            ) : item.kind === "system" || item.kind === "error" ? (
                <div className="pg-sys-line">
                    <span>{item.text}</span>
                    {item.requestId !== undefined && item.trip === undefined && (
                        <button
                            type="button"
                            className="pg-req-link"
                            onClick={() => onJumpToRequest(item.requestId!, item.kind === "error" ? "logs" : "rest")}
                        >
                            #{item.requestId}
                        </button>
                    )}
                </div>
            ) : (
                <>
                    <div className="pg-msg-meta">
                        {item.kind === "bot" ? (
                            <img className="pg-bot-avatar" src={iconSrc(presetIcon, 160)} alt="" width={160} height={160} decoding="async" />
                        ) : (
                            <span className="pg-msg-number" aria-hidden="true">
                                {item.trip === undefined ? "" : String(item.trip).padStart(2, "0")}
                            </span>
                        )}
                        <span className="pg-msg-author">{item.author}</span>
                        {item.kind === "bot" && <span className="pg-bot-badge">BOT</span>}
                        {(item.edited || item.reactions?.length) ? (
                            <span className="pg-msg-edited" data-empty={!item.edited || undefined}>(edited)</span>
                        ) : null}
                        {item.badge && <span className="pg-msg-ms">{item.badge}</span>}
                        {item.requestId !== undefined && item.trip === undefined && (
                            <button type="button" className="pg-req-link" onClick={() => onJumpToRequest(item.requestId!, "rest")}>
                                #{item.requestId}
                            </button>
                        )}
                    </div>
                    {item.text && (
                        <p className="pg-msg-text">
                            {refused && item.id === refused.chatId && !item.deleted ? (
                                <>
                                    {item.text.slice(0, refused.from)}
                                    <button
                                        type="button"
                                        className="pg-refused"
                                        onClick={onJumpToArgument}
                                        aria-label={`${item.text.slice(refused.from, refused.to)}, show the ${refused.name} argument in the code`}
                                    >
                                        {item.text.slice(refused.from, refused.to)}
                                    </button>
                                    {item.text.slice(refused.to)}
                                </>
                            ) : item.kind === "bot" && !item.deleted ? renderFluxerInline(item.text, world) : item.text}
                        </p>
                    )}
                    {item.embeds?.map((embed, index) => <EmbedPreview key={index} embed={embed} />)}
                    {item.poll && !item.deleted && (
                        <PlaygroundPoll
                            poll={item.poll}
                            persona={persona}
                            disabled={!interactive || sending || running}
                            onVote={(ids) => onVote(item, ids)}
                        />
                    )}
                    {renderReactions(item)}
                </>
            )}
        </div>
    )
    const tripWaits = trips?.at(-1)?.state === "open" && groups.some((group) => group.trip === newestTrip)

    return (
        <>
            {chat.length === 0 && !showGatewayStage ? (
                bootError || runError ? (
                    <p className="pg-empty pg-empty-error">
                        Bot stopped on a code error. Inspect the error panel under the editor and click Run again
                    </p>
                ) : sharedPendingRun ? (
                    <p className="pg-empty">Shared snippet paused for review. Click Run when you are ready to connect</p>
                ) : (
                    <p className="pg-empty">Script finished. Open Logs to inspect output</p>
                )
            ) : (
                groups.map((group) => {
                    const trip = group.trip === undefined ? undefined : trips?.find((entry) => entry.id === group.trip)
                    if (!trip) return group.items.map(renderItem)
                    // The requests stand between the message and what they brought back
                    const asked = group.items[0]?.kind === "user" ? 1 : 0
                    const failed = trip.state === "failed" || group.items.some((item) => item.kind === "error")
                    return (
                        <div
                            key={group.key}
                            className="pg-trip"
                            data-trip={trip.id}
                            data-tone={failed ? "failed" : trip.retried ? "retried" : undefined}
                            data-open={trip.state === "open" || undefined}
                            data-fresh={(!still && trip.id === newestTrip) || undefined}
                        >
                            {group.items.slice(0, asked).map(renderItem)}
                            <TripRequests trip={trip} onJump={onJumpToRequest} />
                            {group.items.slice(asked).map(renderItem)}
                            <TripLine trip={trip} onJump={onJumpToRequest} />
                            {sending && trip.state === "open" && waiting}
                        </div>
                    )
                })
            )}

            {showGatewayStage && (
                <div className="pg-gateway-stage">
                    <StageObject key={presetIcon} name={presetIcon} still={still} visible={channelVisible} />
                    <div className="pg-stage-copy">
                        <h2 className="pg-stage-title">{presetLabel ?? "Sandbox Ready"}</h2>
                        {presetGuide && <p className="pg-stage-prompt">{presetGuide}</p>}
                    </div>
                    {onJoin && (
                        <button type="button" className="pg-try-card pg-try-join" disabled={!interactive || sending || running || persona === "dm"} onClick={onJoin}>
                            <span className="pg-try-top">
                                <span className="pg-try-cmd">Member Joined</span>
                                <CaretRightIcon size={18} weight="bold" className="pg-try-arrow" aria-hidden="true" />
                            </span>
                        </button>
                    )}
                    {quickPrompts && quickPrompts.length > 0 && onTryPrompt && (
                        <div
                            key={presetLabel ?? "try"}
                            ref={tryGridRef}
                            className="pg-try-grid"
                            data-animate={tryAnimate ? "true" : undefined}
                            role="group"
                            aria-label="Try Commands"
                        >
                            {quickPrompts.map((prompt, index) => (
                                <button
                                    key={`${prompt.fault ?? "ok"}-${prompt.message}`}
                                    type="button"
                                    className="pg-try-card"
                                    data-fault={prompt.fault || undefined}
                                    style={{ "--i": index } as CSSProperties}
                                    disabled={!interactive || sending || running}
                                    onAnimationEnd={(event) => {
                                        if (
                                            event.animationName !== "pg-try-in" ||
                                            still ||
                                            tryCascadeSeq === null ||
                                            !onTryCascadeEnd
                                        ) {
                                            return
                                        }
                                        if (finishedTryCardsRef.current.seq !== tryCascadeSeq) {
                                            finishedTryCardsRef.current = { seq: tryCascadeSeq, indices: new Set() }
                                        }
                                        finishedTryCardsRef.current.indices.add(index)
                                        if (finishedTryCardsRef.current.indices.size >= quickPrompts.length) {
                                            onTryCascadeEnd(tryCascadeSeq)
                                        }
                                    }}
                                    onClick={() => onTryPrompt(prompt)}
                                >
                                    <span className="pg-try-top">
                                        <code className="pg-try-cmd">{prompt.message}</code>
                                        {prompt.fault && (
                                            <span className="pg-try-fault">
                                                <LightningIcon size={13} weight="fill" aria-hidden="true" />
                                                {prompt.fault}
                                            </span>
                                        )}
                                        <CaretRightIcon
                                            size={18}
                                            weight="bold"
                                            className="pg-try-arrow"
                                            aria-hidden="true"
                                        />
                                    </span>
                                    <span className="pg-try-hint">{prompt.hint}</span>
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {sending && !tripWaits && waiting}
        </>
    )
})
