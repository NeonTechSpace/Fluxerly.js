// Memoized Logs, REST and Gateway inspector panels for Playground
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react"
import { CaretDownIcon, CaretRightIcon, CheckIcon, CopyIcon, WarningCircleIcon } from "../lib/icons"
import type {
    SandboxConsoleEntry,
    SandboxLogEntry,
    SandboxRestEntry,
    SandboxTelemetry,
} from "../playground-runtime/protocol"
import {
    copyText,
    formatLogMessage,
    formatRetrySummary,
    statusToneForCode,
    type RightTab,
} from "./PlaygroundRenderers"

import { tripAt, type PlaygroundTrip } from "./playground-trips"

export type LogFilter = "info" | "all" | "warn" | "console"

export interface InspectorFilterFloor {
    readonly sdkLogs: number
    readonly consoleId: number
}

type MergedLogItem =
    | { readonly kind: "console"; readonly time: number; readonly order: number; readonly entry: SandboxConsoleEntry }
    | { readonly kind: "sdk"; readonly time: number; readonly order: number; readonly index: number; readonly record: SandboxLogEntry }

export interface InspectorFocusRequest {
    readonly requestId: number
    readonly destination: "rest" | "logs"
    readonly seq: number
}

export interface InspectorAnimateFloor {
    readonly sdkLogs: number
    readonly consoleId: number
    readonly restIndex: number
    readonly gwIndex: number
}

interface WirePayloadSection {
    readonly label?: string
    readonly content: string
}

interface WirePayloadCardProps {
    readonly rowRef?: (node: HTMLDivElement | null) => void
    readonly level: "info" | "warn" | "error"
    readonly trip?: number
    readonly animate?: boolean
    readonly isFocused?: boolean
    readonly focusSeq?: number
    readonly header: ReactNode
    readonly preview?: string
    readonly sections: readonly WirePayloadSection[]
    readonly isOpen: boolean
    readonly copyStatus: "idle" | "copied" | "failed"
    readonly onToggle: () => void
    readonly onCopy: () => void
}

function WirePayloadCard({
    rowRef,
    level,
    trip,
    animate,
    isFocused,
    focusSeq,
    header,
    preview,
    sections,
    isOpen,
    copyStatus,
    onToggle,
    onCopy,
}: WirePayloadCardProps) {
    const hasDetails = sections.length > 0
    const focusPulse = isFocused && focusSeq !== undefined ? (focusSeq % 2 === 0 ? "b" : "a") : undefined
    return (
        <div
            ref={rowRef}
            className="pg-log-row"
            data-level={level}
            data-trip={trip}
            data-animate={animate ? "true" : undefined}
            data-focused={isFocused ? "true" : undefined}
            data-focus-pulse={focusPulse}
        >
            <div className="pg-wire-head">
                {header}
                {hasDetails && (
                    <button type="button" className="pg-disclosure-btn" aria-expanded={isOpen} onClick={onToggle}>
                        <span className="pg-btn-slot pg-wire-btn-slot" data-reserve="Collapse">
                            <span className="pg-btn-content">
                                {isOpen ? (
                                    <CaretDownIcon size={14} weight="bold" aria-hidden="true" />
                                ) : (
                                    <CaretRightIcon size={14} weight="bold" aria-hidden="true" />
                                )}
                                <span>{isOpen ? "Collapse" : "Expand"}</span>
                            </span>
                        </span>
                    </button>
                )}
            </div>
            {!isOpen && preview && <pre className="pg-log-text pg-wire-preview">{preview}</pre>}
            {isOpen && hasDetails && (
                <div className="pg-wire-expanded">
                    <div className="pg-wire-toolbar">
                        <button
                            type="button"
                            className="pg-copy-json-btn"
                            data-error={copyStatus === "failed" ? "true" : undefined}
                            onClick={onCopy}
                        >
                            <span className="pg-btn-slot pg-wire-btn-slot" data-reserve="Copy Failed">
                                <span className="pg-btn-content">
                                    {copyStatus === "copied" ? (
                                        <CheckIcon size={14} weight="bold" aria-hidden="true" />
                                    ) : copyStatus === "failed" ? (
                                        <WarningCircleIcon size={14} weight="bold" aria-hidden="true" />
                                    ) : (
                                        <CopyIcon size={14} weight="bold" aria-hidden="true" />
                                    )}
                                    <span>
                                        {copyStatus === "copied"
                                            ? "Copied"
                                            : copyStatus === "failed"
                                              ? "Copy Failed"
                                              : "Copy JSON"}
                                    </span>
                                </span>
                            </span>
                        </button>
                    </div>
                    {sections.map((section, index) => (
                        <Fragment key={section.label ?? index}>
                            {section.label && <span className="pg-wire-label">{section.label}</span>}
                            <pre className="pg-log-text pg-wire-json">{section.content}</pre>
                        </Fragment>
                    ))}
                </div>
            )}
        </div>
    )
}

/** Rows of one trip stand under the number and the message they belong to, the same number the channel shows */
function TripHead({ trip, previous }: { readonly trip: PlaygroundTrip | undefined; readonly previous: PlaygroundTrip | undefined }) {
    if (!trip || trip.id === previous?.id) return null
    return (
        <p className="pg-trip-head" data-trip={trip.id}>
            <span className="pg-msg-number">{String(trip.id).padStart(2, "0")}</span>
            <span>{trip.label}</span>
        </p>
    )
}

export interface PlaygroundInspectorProps {
    readonly baseId: string
    readonly rightTab: RightTab
    readonly still: boolean
    readonly consoleEntries: readonly SandboxConsoleEntry[]
    readonly telemetry: SandboxTelemetry
    readonly trips?: readonly PlaygroundTrip[]
    /** How many log lines came before the first one shown here */
    readonly logBase?: number
    readonly runResetSeq: number
    readonly minAnimate: InspectorAnimateFloor
    readonly logFilter: LogFilter
    readonly filterFloor: InspectorFilterFloor
    readonly expandedRest: Readonly<Record<number, boolean>>
    readonly expandedGateway: Readonly<Record<number, boolean>>
    readonly focusRequest: InspectorFocusRequest | null
    readonly activeFocusPulseSeq: number | null
    readonly scrolledFocusSeqRef: RefObject<number>
    readonly scrollTopsRef: RefObject<Record<"logs" | "rest" | "gateway", number>>
    readonly onSelectLogFilter: (filter: LogFilter) => void
    readonly onToggleRestRow: (index: number) => void
    readonly onToggleGatewayRow: (index: number) => void
    readonly onJumpToRequest: (requestId: number, destination: "rest" | "logs") => void
    readonly onStatusAnnounce: (message: string) => void
}

export const PlaygroundInspector = memo(function PlaygroundInspector({
    baseId,
    rightTab,
    still,
    consoleEntries,
    telemetry,
    trips = [],
    logBase = 0,
    runResetSeq,
    minAnimate,
    logFilter,
    filterFloor,
    expandedRest,
    expandedGateway,
    focusRequest,
    activeFocusPulseSeq,
    scrolledFocusSeqRef,
    scrollTopsRef,
    onSelectLogFilter,
    onToggleRestRow,
    onToggleGatewayRow,
    onJumpToRequest,
    onStatusAnnounce,
}: PlaygroundInspectorProps) {
    const [cardCopyState, setCardCopyState] = useState<{ readonly key: string; readonly status: "copied" | "failed" } | null>(null)
    const copiedCardTimerRef = useRef<number | undefined>(undefined)
    const restRowRefs = useRef<Map<number, HTMLDivElement>>(new Map())
    const logRowRefs = useRef<Map<number, HTMLDivElement>>(new Map())
    const logsPanelRef = useRef<HTMLDivElement>(null)
    const restPanelRef = useRef<HTMLDivElement>(null)
    const gatewayPanelRef = useRef<HTMLDivElement>(null)
    const restoringScrollRef = useRef<Record<"logs" | "rest" | "gateway", number | null>>({
        logs: null,
        rest: null,
        gateway: null,
    })
    const lastResetSeqRef = useRef(runResetSeq)

    const handlePanelScroll = useCallback(
        (tab: "logs" | "rest" | "gateway", scrollTop: number) => {
            if (rightTab !== tab) return
            const restoredTarget = restoringScrollRef.current[tab]
            if (restoredTarget !== null) {
                restoringScrollRef.current[tab] = null
                // Ignore the programmatic scroll event from clamping in a wider 2-pane layout so returning to 3-pane restores the full position
                if (Math.abs(Math.round(scrollTop) - restoredTarget) <= 2) return
            }
            scrollTopsRef.current[tab] = scrollTop
        },
        [rightTab, scrollTopsRef],
    )

    useEffect(() => {
        if (rightTab === "channel") return
        const panel =
            rightTab === "logs"
                ? logsPanelRef.current
                : rightTab === "rest"
                  ? restPanelRef.current
                  : gatewayPanelRef.current
        const saved = scrollTopsRef.current[rightTab]
        if (!panel || saved <= 0) return
        const maxScroll = Math.max(0, panel.scrollHeight - panel.clientHeight)
        const target = Math.min(saved, maxScroll)
        if (Math.abs(panel.scrollTop - target) > 1) {
            restoringScrollRef.current[rightTab] = Math.round(target)
            panel.scrollTop = target
        }
    }, [rightTab, scrollTopsRef])

    useEffect(
        () => () => {
            if (copiedCardTimerRef.current !== undefined) window.clearTimeout(copiedCardTimerRef.current)
        },
        [],
    )

    useEffect(() => {
        if (runResetSeq === lastResetSeqRef.current) return
        lastResetSeqRef.current = runResetSeq
        setCardCopyState(null)
    }, [runResetSeq])

    const focusedRequestId = focusRequest?.requestId ?? null

    // Scroll highlighted #requestId row into view once per focus request (never replays on 2/3-pane layout toggle)
    useEffect(() => {
        if (!focusRequest || focusRequest.seq === scrolledFocusSeqRef.current) return
        const targetMap = rightTab === "rest" ? restRowRefs.current : rightTab === "logs" ? logRowRefs.current : null
        const node = targetMap?.get(focusRequest.requestId)
        if (node) {
            scrolledFocusSeqRef.current = focusRequest.seq
            node.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "nearest" })
        }
    }, [focusRequest, rightTab, still, logFilter, scrolledFocusSeqRef])

    const copyCardJson = useCallback(
        async (key: string, payload: string) => {
            if (copiedCardTimerRef.current !== undefined) window.clearTimeout(copiedCardTimerRef.current)
            const ok = await copyText(payload)
            setCardCopyState({ key, status: ok ? "copied" : "failed" })
            onStatusAnnounce(ok ? "JSON copied to clipboard" : "Could not copy JSON to clipboard")
            copiedCardTimerRef.current = window.setTimeout(() => setCardCopyState(null), 1800)
        },
        [onStatusAnnounce],
    )

    const mergedLogs = useMemo<readonly MergedLogItem[]>(() => {
        if (rightTab !== "logs") return []
        const items: MergedLogItem[] = []
        let seq = 0
        for (const entry of consoleEntries) {
            items.push({ kind: "console", time: entry.at, order: seq++, entry })
        }
        for (let index = 0; index < telemetry.logs.length; index += 1) {
            const record = telemetry.logs[index]!
            items.push({ kind: "sdk", time: record.time, order: seq++, index, record })
        }
        items.sort((a, b) => a.time - b.time || a.order - b.order)
        return items
    }, [consoleEntries, rightTab, telemetry.logs])

    const visibleLogs = useMemo(() => {
        return mergedLogs.filter((item) => {
            if (logFilter === "all") return true
            if (logFilter === "console") return item.kind === "console"
            if (logFilter === "warn") {
                if (item.kind === "console") return item.entry.level === "warn" || item.entry.level === "error"
                return item.record.level === "warn" || item.record.level === "error" || item.record.level === "fatal"
            }
            // "info" hides noisy SDK debug and trace frames while keeping info, warn, error, fatal and console.*
            if (item.kind === "console") return true
            return item.record.level !== "debug" && item.record.level !== "trace"
        })
    }, [mergedLogs, logFilter])

    const tripOfLog = (item: MergedLogItem) =>
        item.kind === "console" ? tripAt(trips, "console", item.entry.id) : tripAt(trips, "logs", logBase + item.index)

    return (
        <>
            <div
                ref={logsPanelRef}
                className="pg-inspector-body"
                role="tabpanel"
                id={`${baseId}-panel-logs`}
                aria-labelledby={`${baseId}-tab-logs`}
                tabIndex={0}
                hidden={rightTab !== "logs"}
                onScroll={(event) => handlePanelScroll("logs", event.currentTarget.scrollTop)}
            >
                {rightTab === "logs" && (
                    <>
                        <div className="pg-logs-filter-bar" role="group" aria-label="Log Level Filters">
                            {(
                                [
                                    ["all", "All"],
                                    ["info", "Info+"],
                                    ["warn", "Warn & Error"],
                                    ["console", "Console"],
                                ] as const
                            ).map(([value, label]) => (
                                <button
                                    key={value}
                                    type="button"
                                    className="pg-filter-btn"
                                    aria-pressed={logFilter === value}
                                    data-active={logFilter === value ? "true" : undefined}
                                    onClick={() => onSelectLogFilter(value)}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                        <div className="pg-log-list">
                            {visibleLogs.map((item, position) => {
                                const trip = tripOfLog(item)
                                const head = <TripHead trip={trip} previous={position > 0 ? tripOfLog(visibleLogs[position - 1]!) : undefined} />
                                const sdkAnimateFloor = Math.max(minAnimate.sdkLogs, filterFloor.sdkLogs)
                                const consoleAnimateFloor = Math.max(minAnimate.consoleId, filterFloor.consoleId)
                                if (item.kind === "console") {
                                    const entry = item.entry
                                    return (
                                        <Fragment key={`c-${entry.id}`}>
                                        {head}
                                        <div
                                            className="pg-log-row"
                                            data-level={entry.level}
                                            data-trip={trip?.id}
                                            data-animate={!still && entry.id >= consoleAnimateFloor ? "true" : undefined}
                                        >
                                            <span className="pg-log-tag">console.{entry.level}</span>
                                            <pre className="pg-log-text">{entry.text}</pre>
                                        </div>
                                        </Fragment>
                                    )
                                }
                                const { record, index } = item
                                const retrySummary = formatRetrySummary(record)
                                const isFocused = focusedRequestId !== null && record.requestId === focusedRequestId
                                return (
                                    <Fragment key={`l-${index}`}>
                                    {head}
                                    <div
                                        ref={(node) => {
                                            if (record.requestId !== undefined) {
                                                if (node) logRowRefs.current.set(record.requestId, node)
                                                else logRowRefs.current.delete(record.requestId)
                                            }
                                        }}
                                        className="pg-log-row"
                                        data-level={record.level}
                                        data-trip={trip?.id}
                                        data-animate={!still && index >= sdkAnimateFloor ? "true" : undefined}
                                        data-focused={isFocused ? "true" : undefined}
                                        data-focus-pulse={
                                            isFocused && activeFocusPulseSeq !== null
                                                ? activeFocusPulseSeq % 2 === 0
                                                    ? "b"
                                                    : "a"
                                                : undefined
                                        }
                                    >
                                        <span className="pg-log-tag">
                                            {record.level} · {record.category}
                                        </span>
                                        <div className="pg-log-detail">
                                            <span className="pg-log-code">[{record.code}]</span> {formatLogMessage(record)}
                                            {record.requestId !== undefined && (
                                                <button
                                                    type="button"
                                                    className="pg-req-link"
                                                    onClick={() => onJumpToRequest(record.requestId!, "rest")}
                                                >
                                                    #{record.requestId}
                                                </button>
                                            )}
                                            {record.status !== undefined && <span className="pg-log-kv"> status={record.status}</span>}
                                            {record.delayMs !== undefined && <span className="pg-log-kv"> delay={record.delayMs}ms</span>}
                                            {record.hint && record.hint !== record.errorHint && (
                                                <div className="pg-log-hint">Hint: {record.hint}</div>
                                            )}
                                            {record.errorMessage && (
                                                <div className="pg-log-err">
                                                    {record.errorName}
                                                    {record.errorCode ? ` [${record.errorCode}]` : ""}: {record.errorMessage}
                                                </div>
                                            )}
                                            {record.errorHint && <div className="pg-log-hint">Hint: {record.errorHint}</div>}
                                            {retrySummary && (
                                                <div className="pg-log-retry" data-retryable={record.errorRetryable || undefined}>
                                                    Retry: {retrySummary}
                                                </div>
                                            )}
                                            {record.errorValidationErrors && record.errorValidationErrors.length > 0 && (
                                                <div className="pg-log-validation">
                                                    <div className="pg-log-validation-label">Validation:</div>
                                                    {record.errorValidationErrors.map((issue, issueIndex) => (
                                                        <div key={issueIndex} className="pg-log-validation-item">
                                                            {issue.path ?? ""}
                                                            {issue.providerCode ? `${issue.path ? " " : ""}[${issue.providerCode}]` : ""}
                                                            {issue.path || issue.providerCode ? ": " : ""}
                                                            {issue.explanation}
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                    </Fragment>
                                )
                            })}
                            {visibleLogs.length === 0 && (
                                <p className="pg-empty">
                                    {mergedLogs.length === 0 ? "No console output or SDK logs yet" : "No log entries match this filter"}
                                </p>
                            )}
                        </div>
                    </>
                )}
            </div>

            <div
                ref={restPanelRef}
                className="pg-inspector-body"
                role="tabpanel"
                id={`${baseId}-panel-rest`}
                aria-labelledby={`${baseId}-tab-rest`}
                tabIndex={0}
                hidden={rightTab !== "rest"}
                onScroll={(event) => handlePanelScroll("rest", event.currentTarget.scrollTop)}
            >
                {rightTab === "rest" && (
                    <div className="pg-log-list">
                        {telemetry.requests.length === 0 ? (
                            <p className="pg-empty">No REST requests sent yet. Send a command in # Channel</p>
                        ) : (
                            telemetry.requests.map((req: SandboxRestEntry, position) => {
                                const trip = tripAt(trips, "requests", req.index)
                                const before = telemetry.requests[position - 1]
                                const tone = statusToneForCode(req.status)
                                const cardKey = `rest-${req.index}`
                                const sections: WirePayloadSection[] = []
                                if (req.body) sections.push({ label: "Request Body", content: req.body })
                                if (req.responseBody) sections.push({ label: "Response Body", content: req.responseBody })
                                const copyPayload =
                                    req.responseBody && req.body
                                        ? `// Request\n${req.body}\n\n// Response\n${req.responseBody}`
                                        : (req.body ?? req.responseBody ?? "")
                                return (
                                    <Fragment key={req.index}>
                                    <TripHead trip={trip} previous={before && tripAt(trips, "requests", before.index)} />
                                    <WirePayloadCard
                                        trip={trip?.id}
                                        rowRef={(node) => {
                                            if (req.requestId !== undefined) {
                                                if (node) restRowRefs.current.set(req.requestId, node)
                                                else restRowRefs.current.delete(req.requestId)
                                            }
                                        }}
                                        level={req.faultInjected || tone === "warn" ? "warn" : tone === "err" ? "error" : "info"}
                                        animate={!still && req.index >= minAnimate.restIndex}
                                        isFocused={focusedRequestId !== null && req.requestId === focusedRequestId}
                                        focusSeq={
                                            focusedRequestId !== null &&
                                            req.requestId === focusedRequestId &&
                                            activeFocusPulseSeq !== null
                                                ? activeFocusPulseSeq
                                                : undefined
                                        }
                                        header={
                                            <>
                                                {req.requestId !== undefined ? (
                                                    <button
                                                        type="button"
                                                        className="pg-req-link"
                                                        aria-label={`Inspect Logs for Request #${req.requestId}`}
                                                        onClick={() => onJumpToRequest(req.requestId!, "logs")}
                                                    >
                                                        #{req.requestId}
                                                    </button>
                                                ) : (
                                                    <span className="pg-log-tag">#{req.index}</span>
                                                )}
                                                <span className="pg-log-tag">{req.method}</span>
                                                {req.status !== undefined && (
                                                    <span className="pg-http-badge" data-status-tone={tone}>
                                                        {req.status}
                                                    </span>
                                                )}
                                                <span className="pg-log-code">{req.path}</span>
                                                {req.faultInjected && <span className="pg-log-kv">(fault responder)</span>}
                                            </>
                                        }
                                        preview={req.bodyPreview}
                                        sections={sections}
                                        isOpen={Boolean(expandedRest[req.index])}
                                        copyStatus={cardCopyState?.key === cardKey ? cardCopyState.status : "idle"}
                                        onToggle={() => onToggleRestRow(req.index)}
                                        onCopy={() => void copyCardJson(cardKey, copyPayload)}
                                    />
                                    </Fragment>
                                )
                            })
                        )}
                    </div>
                )}
            </div>

            <div
                ref={gatewayPanelRef}
                className="pg-inspector-body"
                role="tabpanel"
                id={`${baseId}-panel-gateway`}
                aria-labelledby={`${baseId}-tab-gateway`}
                tabIndex={0}
                hidden={rightTab !== "gateway"}
                onScroll={(event) => handlePanelScroll("gateway", event.currentTarget.scrollTop)}
            >
                {rightTab === "gateway" && (
                    <div className="pg-log-list">
                        {telemetry.gateway.length === 0 ? (
                            <p className="pg-empty">No gateway frames recorded yet</p>
                        ) : (
                            telemetry.gateway.map((frame) => {
                                const cardKey = `gw-${frame.index}`
                                return (
                                    <WirePayloadCard
                                        key={frame.index}
                                        level="info"
                                        animate={!still && frame.index >= minAnimate.gwIndex}
                                        header={
                                            <>
                                                <span className="pg-log-tag">
                                                    OP {frame.op} · {frame.opName}
                                                </span>
                                                {frame.shardId !== null && <span className="pg-log-kv">shard={frame.shardId}</span>}
                                            </>
                                        }
                                        preview={frame.summary}
                                        sections={frame.payload ? [{ content: frame.payload }] : []}
                                        isOpen={Boolean(expandedGateway[frame.index])}
                                        copyStatus={cardCopyState?.key === cardKey ? cardCopyState.status : "idle"}
                                        onToggle={() => onToggleGatewayRow(frame.index)}
                                        onCopy={() => void copyCardJson(cardKey, frame.payload ?? "")}
                                    />
                                )
                            })
                        )}
                    </div>
                )}
            </div>
        </>
    )
})
