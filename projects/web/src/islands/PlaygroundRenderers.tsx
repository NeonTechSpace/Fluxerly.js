// Pure Fluxer message, embed, log formatting helpers and memoized chat list for Playground
import { memo, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { CaretRightIcon, LightningIcon, TerminalWindowIcon } from "../lib/icons"
import { channelLabel, personaLabels } from "../lib/playground-world"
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

interface IconPartMove {
    readonly kind: string
    readonly seconds: number
    readonly x: number
    readonly y: number
    readonly turn: number
    readonly aroundX: number
    readonly aroundY: number
}

interface IconPartPiece {
    readonly src: string
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
    readonly move?: IconPartMove
}

interface IconPartSet {
    readonly shadow: string
    readonly shadowRoom: number
    readonly pieces: readonly IconPartPiece[]
}

let testingFlaskPartsCache: IconPartSet | null = null
let testingFlaskPartsPromise: Promise<IconPartSet | null> | null = null

function loadTestingFlaskParts(): Promise<IconPartSet | null> {
    if (testingFlaskPartsCache) return Promise.resolve(testingFlaskPartsCache)
    testingFlaskPartsPromise ??= import("../lib/icon-parts.json", { with: { type: "json" } })
        .then((mod) => {
            const found = (mod.default as Record<string, IconPartSet>)["testing-flask"] ?? null
            testingFlaskPartsCache = found
            return found
        })
        .catch(() => null)
    return testingFlaskPartsPromise
}

const pct = (share: number) => `${(share * 100).toFixed(3)}%`

function flaskPieceStyle(piece: IconPartPiece): CSSProperties {
    const style: Record<string, string | number> = {
        left: pct(piece.left),
        top: pct(piece.top),
        width: pct(piece.width),
        height: pct(piece.height),
    }
    const move = piece.move
    if (move) {
        const originX = (move.aroundX - piece.left) / piece.width
        const originY = (move.aroundY - piece.top) / piece.height
        style.transformOrigin = `${pct(originX)} ${pct(originY)}`
        style["--x"] = move.x
        style["--y"] = move.y
        style["--turn"] = `${move.turn}deg`
        style["--seconds"] = `${move.seconds}s`
    }
    return style as CSSProperties
}

function TestingFlaskCompanion({ still, visible = true }: { readonly still: boolean; readonly visible?: boolean }) {
    const [parts, setParts] = useState<IconPartSet | null>(() => testingFlaskPartsCache)
    const [live, setLive] = useState(false)
    const partsRef = useRef<HTMLSpanElement>(null)

    useEffect(() => {
        if (still || !visible || parts) return
        let cancelled = false
        void loadTestingFlaskParts().then((loaded) => {
            if (!cancelled && loaded) setParts(loaded)
        })
        return () => {
            cancelled = true
        }
    }, [still, visible, parts])

    useEffect(() => {
        if (still || !visible || !parts) {
            setLive(false)
            return
        }
        const container = partsRef.current
        if (!container) return
        let cancelled = false
        const imgs = Array.from(container.querySelectorAll<HTMLImageElement>("img"))
        if (imgs.length === 0) return
        const ready = imgs.map((img) => {
            if (img.complete && img.naturalWidth > 0) {
                return typeof img.decode === "function" ? img.decode().catch(() => {}) : Promise.resolve()
            }
            return new Promise<void>((resolve) => {
                const finish = () => {
                    if (typeof img.decode === "function") {
                        img.decode()
                            .catch(() => {})
                            .finally(resolve)
                    } else {
                        resolve()
                    }
                }
                img.addEventListener("load", finish, { once: true })
                img.addEventListener("error", () => resolve(), { once: true })
            })
        })
        void Promise.all(ready).then(() => {
            if (!cancelled && imgs.every((img) => img.complete && img.naturalWidth > 0)) {
                setLive(true)
            }
        })
        return () => {
            cancelled = true
        }
    }, [still, visible, parts])

    if (!visible) {
        return <div className="pg-flask-stage" aria-hidden="true" />
    }

    const shadowStyle: CSSProperties | undefined = parts
        ? {
              left: pct(-parts.shadowRoom),
              top: pct(-parts.shadowRoom),
              width: pct(1 + 2 * parts.shadowRoom),
              height: pct(1 + 2 * parts.shadowRoom),
          }
        : undefined

    return (
        <div className="pg-flask-stage" data-live={!still && live ? "true" : undefined} aria-hidden="true">
            <span className="pg-flask-float">
                <img
                    className="pg-flask-whole"
                    src="/art/icons/testing-flask-640.webp"
                    srcSet="/art/icons/testing-flask-160.webp 160w, /art/icons/testing-flask-640.webp 640w"
                    sizes="88px"
                    alt=""
                    width={88}
                    height={88}
                    decoding="async"
                />
                {!still && parts && (
                    <span ref={partsRef} className="pg-flask-parts">
                        <img
                            className="pg-flask-shadow"
                            src={parts.shadow}
                            alt=""
                            decoding="async"
                            style={shadowStyle}
                        />
                        {parts.pieces.map((piece) => (
                            <img
                                key={piece.src}
                                className="pg-flask-part"
                                src={piece.src}
                                data-move={piece.move?.kind}
                                alt=""
                                decoding="async"
                                style={flaskPieceStyle(piece)}
                            />
                        ))}
                    </span>
                )}
            </span>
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
    readonly consoleCount?: number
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

export interface PlaygroundChatListProps {
    readonly chat: readonly ChatItem[]
    readonly world?: SandboxWorld
    readonly sending: boolean
    readonly interactive: boolean
    readonly canReact?: boolean
    readonly running: boolean
    readonly still: boolean
    readonly singlePane?: boolean
    readonly channelVisible?: boolean
    readonly bootState: "loading" | "ready" | "error"
    readonly bootError: string | null
    readonly runError: SandboxErrorPayload | null
    readonly sharedPendingRun: boolean
    readonly hasCompletedRun: boolean
    readonly presetGuide: string
    readonly presetLabel?: string
    readonly presetFilename?: string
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
    world,
    sending,
    interactive,
    canReact = true,
    running,
    still,
    singlePane = false,
    channelVisible = true,
    bootState,
    bootError,
    runError,
    sharedPendingRun,
    hasCompletedRun,
    presetGuide,
    presetLabel,
    presetFilename,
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
    const showGatewayStage =
        chat.length === 0 && interactive && !running && bootState === "ready" && !bootError && !runError && !sharedPendingRun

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

    return (
        <>
            {chat.length === 0 && !showGatewayStage ? (
                bootError || runError ? (
                    <p className="pg-empty pg-empty-error">
                        Bot stopped on a code error. Inspect the error panel under the editor and click Run again
                    </p>
                ) : sharedPendingRun ? (
                    <p className="pg-empty">Shared snippet paused for review. Click Run when you are ready to connect</p>
                ) : bootState === "ready" && !running && !interactive && hasCompletedRun ? (
                    <p className="pg-empty">Script finished. Open Logs to inspect output</p>
                ) : (
                    <p className="pg-empty">Waiting for the in-memory Fluxer gateway to connect</p>
                )
            ) : (
                chat.map((item) => (
                    <div
                        key={item.id}
                        className={`pg-msg pg-msg-${item.kind}`}
                        data-deleted={item.deleted || undefined}
                        data-animate={!still && item.id >= minAnimateChatId ? "true" : undefined}
                        data-latest={
                            !still && item.kind === "bot" && latestBotReplyId !== null && item.id === latestBotReplyId
                                ? "true"
                                : undefined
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
                                {item.requestId !== undefined && (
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
                                    {item.kind === "bot" && (
                                        <span className="pg-bot-avatar" aria-hidden="true">
                                            ≈
                                        </span>
                                    )}
                                    <span className="pg-msg-author">{item.author}</span>
                                    {item.kind === "bot" && <span className="pg-bot-badge">BOT</span>}
                                    {item.edited && <span className="pg-msg-edited">(edited)</span>}
                                    {item.badge && <span className="pg-msg-ms">{item.badge}</span>}
                                    {item.requestId !== undefined && (
                                        <button
                                            type="button"
                                            className="pg-req-link"
                                            onClick={() => onJumpToRequest(item.requestId!, "rest")}
                                        >
                                            #{item.requestId}
                                        </button>
                                    )}
                                </div>
                                {item.text && (
                                    <p className="pg-msg-text">
                                        {item.kind === "bot" && !item.deleted ? renderFluxerInline(item.text, world) : item.text}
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
                                {item.reactions && item.reactions.length > 0 && (
                                    <div className="pg-reactions" role="group" aria-label="Message Reactions">
                                        {item.reactions.map((reaction) => (
                                            <ReactionPill
                                                key={reaction.emoji}
                                                item={item}
                                                reaction={reaction}
                                                active={hasPersonaReacted(reaction, persona)}
                                                disabled={!interactive || sending || running ||
                                                    (!canReact && !hasPersonaReacted(reaction, persona))}
                                                still={still}
                                                onToggleReaction={onToggleReaction}
                                            />
                                        ))}
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                ))
            )}

            {showGatewayStage && (
                <div className="pg-gateway-stage">
                    <div className="pg-stage-hero">
                        <TestingFlaskCompanion still={still} visible={channelVisible} />
                        <div className="pg-stage-copy">
                            <h2 className="pg-stage-title">{presetLabel ? `Try ${presetLabel}` : "Sandbox Ready"}</h2>
                            <p className="pg-stage-prompt">
                                {presetGuide || "Send a message below or pick a quick command"}
                            </p>
                        </div>
                    </div>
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
                                            size={15}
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
                    {presetFilename && (
                        <p className="pg-stage-tip">
                            Edit <code>{presetFilename}</code> {singlePane ? "in Code" : "on the left"} to reload live
                        </p>
                    )}
                </div>
            )}

            {sending && (
                <div className="pg-msg pg-msg-bot" role="status">
                    <span className="sr-only">Bot is replying</span>
                    <span className="pg-msg-text pg-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                    </span>
                </div>
            )}
        </>
    )
})
