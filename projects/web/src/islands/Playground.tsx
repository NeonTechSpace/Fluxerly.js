// Zero-backend, isolated browser SDK sandbox running the real @neontechspace/fluxerly SDK + createTestBot
// inside a sandbox="allow-scripts" iframe (opaque origin, connect-src 'none') communicating strictly via postMessage
import {
    useCallback,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent as ReactKeyboardEvent,
    type PointerEvent as ReactPointerEvent,
} from "react"
import {
    ArrowClockwiseIcon,
    CheckIcon,
    CopyIcon,
    DownloadSimpleIcon,
    EraserIcon,
    FileZipIcon,
    InfoIcon,
    LightningIcon,
    PaperPlaneTiltIcon,
    PlayIcon,
    PlugsIcon,
    ShareNetworkIcon,
    SlidersHorizontalIcon,
    TerminalWindowIcon,
    TextAlignLeftIcon,
    WarningCircleIcon,
    XIcon,
} from "@phosphor-icons/react"
import { getExperience, subscribeExperience } from "../lib/experience"
import {
    createStarterProjectFiles,
    downloadStarterFile,
    downloadStarterZip,
    toRunnableBot,
} from "../lib/playground-export"
import { decodeShareState, encodeShareState } from "../lib/playground-share"
import type {
    ParentToSandboxMessage,
    SandboxBotReply,
    SandboxConsoleEntry,
    SandboxErrorPayload,
    SandboxFaultKind,
    SandboxMessageEdit,
    SandboxMode,
    SandboxPersona,
    SandboxReaction,
    SandboxTelemetry,
    SandboxToParentMessage,
} from "../playground-runtime/protocol"
import CodeEditor, { type CodeEditorJumpTarget } from "./CodeEditor"
import type { TsChannel, TsDiagnostic } from "../playground-ts/protocol"
import { playgroundTsClient, type TsClientStatus } from "./ts-client"
import { getPreset, playgroundPresets, type PlaygroundPreset } from "./playground-presets"
import { PlaygroundInspector, type InspectorFocusRequest } from "./PlaygroundInspector"
import {
    copyText,
    hasPersonaReacted,
    isErrorLogLevel,
    PlaygroundChatList,
    type ChatItem,
    type RightTab,
} from "./PlaygroundRenderers"
import "./playground.css"

type InspectorTab = Exclude<RightTab, "channel">
type MobilePane = "code" | "channel" | "inspector"
type ArmedFaultKind = Exclude<SandboxFaultKind, "disconnect">

const rightTabs: readonly RightTab[] = ["channel", "logs", "rest", "gateway"]
const inspectorTabs: readonly RightTab[] = ["logs", "rest", "gateway"]
const channelOnlyTabs: readonly RightTab[] = ["channel"]
const splitStorageKey = "fluxerly.playground.split.v1"
const defaultSplitPct = 54
const minSplitPct = 34
const maxSplitPct = 66

const emptyTelemetry: SandboxTelemetry = {
    logs: [],
    requests: [],
    gateway: [],
    counters: {
        rateLimitWaits: 0,
        resumes: 0,
    },
}

const runtimeScriptPromises = new Map<string, Promise<string>>()
const maxChatItems = 120
const runTimeoutMs = 8_000
const maxHistoryItems = 40

const personaLabels: Readonly<Record<SandboxPersona, string>> = {
    owner: "Owner",
    moderator: "Moderator",
    member: "Member",
    dm: "DM",
}

function toArmedFault(fault: SandboxFaultKind | null | undefined): ArmedFaultKind | null {
    return fault && fault !== "disconnect" ? fault : null
}

function reconcileMobilePane(current: MobilePane, tab: RightTab): MobilePane {
    if (current === "code") return current
    return tab === "channel" ? "channel" : "inspector"
}

function runtimeUrlForChannel(channel: TsChannel): string {
    return channel === "nightly" ? "/playground/runtime-nightly.js" : "/playground/runtime.js"
}

function loadRuntimeScript(channel: TsChannel): Promise<string> {
    const url = runtimeUrlForChannel(channel)
    let pending = runtimeScriptPromises.get(url)
    if (!pending) {
        pending = fetch(url, { cache: "no-cache" })
            .then(async (response) => {
                if (!response.ok) throw new Error(`Could not load playground runtime (HTTP ${response.status})`)
                return response.text()
            })
            .catch((error: unknown) => {
                runtimeScriptPromises.delete(url)
                throw error
            })
        runtimeScriptPromises.set(url, pending)
    }
    return pending
}

function buildSandboxSrcDoc(runtimeScript: string): string {
    // Run the bundled SDK runtime inside a dedicated blob Web Worker owned by the opaque-origin srcdoc iframe.
    // The Worker inherits the opaque null origin and connect-src 'none' CSP while keeping synchronous infinite loops
    // off the main UI thread so the timeout watchdog and Reset button remain responsive and can terminate execution
    const encodedRuntime = JSON.stringify(runtimeScript).replace(/</g, "\\u003c")
    const bootstrap = [
        `(function(){`,
        `var runtimeCode=${encodedRuntime};`,
        `var workerUrl=URL.createObjectURL(new Blob([runtimeCode],{type:"text/javascript"}));`,
        `var worker=null;`,
        `var activeRunId=0;`,
        `var emptyTelemetry={logs:[],requests:[],gateway:[],counters:{rateLimitWaits:0,resumes:0}};`,
        `function spawnWorker(){`,
        `if(worker){worker.terminate();worker=null;}`,
        `worker=new Worker(workerUrl);`,
        `worker.onmessage=function(event){window.parent.postMessage(event.data,"*");};`,
        `worker.onerror=function(event){`,
        `window.parent.postMessage({type:"runResult",runId:activeRunId,ok:false,compileMs:0,runMs:0,interactive:false,botName:"fluxerly-bot",telemetry:emptyTelemetry,error:{name:"WorkerError",message:(event&&event.message)||"Sandbox worker stopped unexpectedly"}},"*");`,
        `};`,
        `}`,
        `spawnWorker();`,
        `window.addEventListener("message",function(event){`,
        `if(event.source!==window.parent)return;`,
        `var data=event.data;`,
        `if(!data||typeof data!=="object")return;`,
        `if(data.type==="terminate"){if(worker){worker.terminate();worker=null;}return;}`,
        `if(data.type==="restart"){spawnWorker();return;}`,
        `if(data.type==="run"&&typeof data.runId==="number"){activeRunId=data.runId;}`,
        `if(!worker)spawnWorker();`,
        `worker.postMessage(data);`,
        `});`,
        `})();`,
    ].join("")
    return [
        "<!doctype html>",
        '<html lang="en"><head><meta charset="utf-8">',
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; form-action 'none';\">",
        "</head><body>",
        `<script>${bootstrap}</script>`,
        "</body></html>",
    ].join("")
}

function clampSplit(value: number): number {
    return Math.round(Math.max(minSplitPct, Math.min(maxSplitPct, value)) * 10) / 10
}

function offsetToLineCol(source: string, offset: number): { readonly line: number; readonly column: number } {
    const clamped = Math.max(0, Math.min(offset, source.length))
    let line = 1
    let lastBreak = -1
    for (let index = 0; index < clamped; index += 1) {
        if (source.charCodeAt(index) === 10) {
            line += 1
            lastBreak = index
        }
    }
    return { line, column: clamped - lastBreak }
}

export interface PlaygroundProps {
    readonly stableVersion?: string
    readonly nightlyVersion?: string
}

export default function Playground({ stableVersion = "", nightlyVersion }: PlaygroundProps = {}) {
    const baseId = useId()
    const [still, setStill] = useState(false)
    const [mac, setMac] = useState(false)
    const [narrowViewport, setNarrowViewport] = useState(false)
    const [sdkChannel, setSdkChannel] = useState<TsChannel>("stable")
    const [runtimeReloadSeq, setRuntimeReloadSeq] = useState(0)
    const [nightlyInfoOpen, setNightlyInfoOpen] = useState(false)
    const [nightlyInfoDismissed, setNightlyInfoDismissed] = useState(false)
    const channelSwitchRef = useRef<HTMLDivElement>(null)
    const nightlyWrapRef = useRef<HTMLSpanElement>(null)

    const [presetId, setPresetId] = useState<string>(playgroundPresets[0]!.id)
    const [mode, setMode] = useState<SandboxMode>(playgroundPresets[0]!.mode)
    const [code, setCode] = useState<string>(playgroundPresets[0]!.code)
    const [autoRun, setAutoRun] = useState(true)
    const [wordWrap, setWordWrap] = useState(false)
    const [splitPct, setSplitPct] = useState(defaultSplitPct)
    const [resizingSplit, setResizingSplit] = useState(false)
    const [mobilePane, setMobilePane] = useState<MobilePane>("code")
    const [mobileUnread, setMobileUnread] = useState<{ channel: boolean; inspector: boolean }>({
        channel: false,
        inspector: false,
    })
    const splitRef = useRef<HTMLDivElement>(null)

    const [iframeSrcDoc, setIframeSrcDoc] = useState<string | null>(null)
    const [iframeKey, setIframeKey] = useState(0)
    const [bootState, setBootState] = useState<"loading" | "ready" | "error">("loading")
    const [bootError, setBootError] = useState<string | null>(null)
    const [bootMs, setBootMs] = useState<number | null>(null)
    const [sdkVersion, setSdkVersion] = useState<string>("")

    const [running, setRunning] = useState(false)
    const [interactive, setInteractive] = useState(false)
    const [sharedPendingRun, setSharedPendingRun] = useState(false)
    const [hashSettled, setHashSettled] = useState(false)
    const [sandboxTimedOut, setSandboxTimedOut] = useState(false)
    const [compileMs, setCompileMs] = useState<number | null>(null)
    const [runMs, setRunMs] = useState<number | null>(null)
    const [runError, setRunError] = useState<SandboxErrorPayload | null>(null)
    const [lastRan, setLastRan] = useState<{ readonly code: string; readonly mode: SandboxMode } | null>(null)

    const [chat, setChat] = useState<ChatItem[]>([])
    const [draft, setDraft] = useState("")
    const [persona, setPersona] = useState<SandboxPersona>("owner")
    const [sending, setSending] = useState(false)
    const [armedFault, setArmedFault] = useState<ArmedFaultKind | null>(null)
    const [faultMenuOpen, setFaultMenuOpen] = useState(false)
    const [guideExpanded, setGuideExpanded] = useState(true)
    const faultMenuRef = useRef<HTMLDivElement>(null)
    const faultTriggerRef = useRef<HTMLButtonElement>(null)

    const [rightTab, setRightTab] = useState<RightTab>("channel")
    const [consoleEntries, setConsoleEntries] = useState<SandboxConsoleEntry[]>([])
    const [telemetry, setTelemetry] = useState<SandboxTelemetry>(emptyTelemetry)
    const [tabPulse, setTabPulse] = useState<{ logs: number; rest: number; gateway: number }>({
        logs: 0,
        rest: 0,
        gateway: 0,
    })
    const [unseenLogErrors, setUnseenLogErrors] = useState(0)
    const [runResetSeq, setRunResetSeq] = useState(0)
    const [focusRequest, setFocusRequest] = useState<InspectorFocusRequest | null>(null)
    const [consoleFocusSeq, setConsoleFocusSeq] = useState(0)
    const focusSeqRef = useRef(0)

    const prevCountsRef = useRef<{ logs: number; rest: number; gateway: number; logErrors: number }>({
        logs: 0,
        rest: 0,
        gateway: 0,
        logErrors: 0,
    })
    const bootSettledRef = useRef(false)
    const lastInspectorTabRef = useRef<InspectorTab>("logs")

    const [shareStatus, setShareStatus] = useState<"idle" | "copied" | "ready" | "too-large">("idle")
    const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle")
    const [downloadStatus, setDownloadStatus] = useState<"idle" | "downloaded" | "failed">("idle")
    const [zipStatus, setZipStatus] = useState<"idle" | "downloaded" | "failed">("idle")
    const [statusAnnouncement, setStatusAnnouncement] = useState("")
    const [confirmReset, setConfirmReset] = useState(false)
    const shareTimerRef = useRef<number | undefined>(undefined)
    const copyCodeTimerRef = useRef<number | undefined>(undefined)
    const downloadTimerRef = useRef<number | undefined>(undefined)
    const zipTimerRef = useRef<number | undefined>(undefined)
    const announceTimerRef = useRef<number | undefined>(undefined)
    const confirmResetTimerRef = useRef<number | undefined>(undefined)

    const [tsDiagnostics, setTsDiagnostics] = useState<readonly TsDiagnostic[]>([])
    const [problemsOpen, setProblemsOpen] = useState(false)
    const [tsStatus, setTsStatus] = useState<TsClientStatus>({ state: "idle" })
    const [tsErrorDismissed, setTsErrorDismissed] = useState(false)
    const [jumpTarget, setJumpTarget] = useState<CodeEditorJumpTarget | null>(null)
    const jumpSeqRef = useRef(1)

    const iframeRef = useRef<HTMLIFrameElement>(null)
    const runSeqRef = useRef(0)
    const reqSeqRef = useRef(0)
    const activeSayIdRef = useRef(0)
    const activeReactIdRef = useRef(0)
    const activeFaultIdRef = useRef(0)
    const runTimeoutRef = useRef<number | undefined>(undefined)
    const pendingRestartRunRef = useRef<{ readonly code: string; readonly mode: SandboxMode } | null>(null)
    const lastRanRef = useRef<{ readonly code: string; readonly mode: SandboxMode } | null>(null)
    const chatSeqRef = useRef(1)
    const chatLogRef = useRef<HTMLDivElement>(null)
    const chatInputRef = useRef<HTMLInputElement>(null)
    const lastScrolledChatIdRef = useRef(0)
    const tabRefs = useRef<Partial<Record<RightTab, HTMLButtonElement | null>>>({})
    const sentHistoryRef = useRef<string[]>([])
    const historyIndexRef = useRef(-1)
    const savedDraftRef = useRef("")

    const latestCodeRef = useRef(code)
    const latestModeRef = useRef(mode)
    const sharedPendingRunRef = useRef(sharedPendingRun)
    const hashSettledRef = useRef(hashSettled)
    const rightTabRef = useRef(rightTab)
    const mobilePaneRef = useRef(mobilePane)
    const narrowViewportRef = useRef(narrowViewport)
    const lastReqIndexRef = useRef(0)
    const pendingSayRef = useRef<{
        readonly beforeWaits: number
        readonly beforeLastReqIndex: number
        readonly faultWas: ArmedFaultKind | null
    }>({
        beforeWaits: 0,
        beforeLastReqIndex: 0,
        faultWas: null,
    })
    const pendingReactRef = useRef<{ readonly beforeLastReqIndex: number }>({
        beforeLastReqIndex: 0,
    })

    latestCodeRef.current = code
    latestModeRef.current = mode
    sharedPendingRunRef.current = sharedPendingRun
    hashSettledRef.current = hashSettled
    rightTabRef.current = rightTab
    mobilePaneRef.current = mobilePane
    narrowViewportRef.current = narrowViewport
    lastReqIndexRef.current = telemetry.requests.at(-1)?.index ?? 0

    const clearRunWatchdog = useCallback(() => {
        if (runTimeoutRef.current !== undefined) {
            window.clearTimeout(runTimeoutRef.current)
            runTimeoutRef.current = undefined
        }
    }, [])

    const announceStatus = useCallback((message: string) => {
        if (announceTimerRef.current !== undefined) window.clearTimeout(announceTimerRef.current)
        setStatusAnnouncement(message)
        announceTimerRef.current = window.setTimeout(() => setStatusAnnouncement(""), 2500)
    }, [])

    const appendChat = useCallback((items: readonly ChatItem[]) => {
        setChat((previous) => [...previous, ...items].slice(-maxChatItems))
    }, [])

    const closeFaultMenu = useCallback((restoreFocus = false) => {
        const focusInside = Boolean(faultMenuRef.current?.contains(document.activeElement))
        setFaultMenuOpen(false)
        if (restoreFocus && focusInside) {
            faultTriggerRef.current?.focus()
        }
    }, [])

    const activePreset: PlaygroundPreset = getPreset(presetId)
    const hasEditsFromPreset = code !== activePreset.code
    const isDirty = lastRan !== null && (lastRan.code !== code || lastRan.mode !== mode)
    const hasUserMessage = useMemo(() => chat.some((item) => item.kind === "user"), [chat])
    const logsVisible = rightTab === "logs" && (!narrowViewport || mobilePane === "inspector")

    useEffect(() => {
        const update = () => setStill(getExperience() === "still")
        update()
        return subscribeExperience(update)
    }, [])

    useEffect(() => {
        setMac(/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent))
        const media = window.matchMedia("(max-width: 1080px)")
        const syncViewport = () => {
            setNarrowViewport(media.matches)
            if (media.matches) {
                setMobilePane((current) => reconcileMobilePane(current, rightTabRef.current))
            }
        }
        syncViewport()
        media.addEventListener("change", syncViewport)
        try {
            const saved = Number(window.localStorage.getItem(splitStorageKey))
            if (Number.isFinite(saved) && saved >= minSplitPct && saved <= maxSplitPct) {
                setSplitPct(clampSplit(saved))
            }
        } catch {
            // Ignore blocked storage
        }
        return () => media.removeEventListener("change", syncViewport)
    }, [])

    useEffect(() => {
        return playgroundTsClient.subscribeStatus((status) => {
            setTsStatus(status)
            if (status.state !== "error") setTsErrorDismissed(false)
        })
    }, [])

    useEffect(() => {
        if (tsDiagnostics.length === 0) setProblemsOpen(false)
    }, [tsDiagnostics.length])

    useEffect(() => {
        if (!hasEditsFromPreset && confirmReset) {
            setConfirmReset(false)
        }
    }, [confirmReset, hasEditsFromPreset])

    useEffect(() => {
        if (!faultMenuOpen) return
        const onPointerDown = (event: PointerEvent) => {
            if (!faultMenuRef.current?.contains(event.target as Node)) setFaultMenuOpen(false)
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") closeFaultMenu(true)
        }
        document.addEventListener("pointerdown", onPointerDown)
        document.addEventListener("keydown", onKeyDown)
        return () => {
            document.removeEventListener("pointerdown", onPointerDown)
            document.removeEventListener("keydown", onKeyDown)
        }
    }, [closeFaultMenu, faultMenuOpen])

    const logsCount = consoleEntries.length + telemetry.logs.length
    const restCount = telemetry.requests.length
    const gatewayCount = telemetry.gateway.length
    const totalLogErrors =
        consoleEntries.filter((entry) => entry.level === "error").length +
        telemetry.logs.filter((entry) => isErrorLogLevel(entry.level)).length

    useEffect(() => {
        const prev = prevCountsRef.current
        const next = { logs: logsCount, rest: restCount, gateway: gatewayCount, logErrors: totalLogErrors }
        prevCountsRef.current = next
        if (!bootSettledRef.current) {
            if (hashSettled && bootState === "ready" && !running && (lastRanRef.current !== null || sharedPendingRun)) {
                bootSettledRef.current = true
            }
            return
        }
        const inspectorShowing = !narrowViewport || mobilePane === "inspector"
        const isLogsVisible = rightTab === "logs" && inspectorShowing
        const isRestVisible = rightTab === "rest" && inspectorShowing
        const isGatewayVisible = rightTab === "gateway" && inspectorShowing
        const bumpLogs = !isLogsVisible && next.logs > prev.logs
        const bumpRest = !isRestVisible && next.rest > prev.rest
        const bumpGateway = !isGatewayVisible && next.gateway > prev.gateway
        if (bumpLogs || bumpRest || bumpGateway) {
            setTabPulse((current) => ({
                logs: bumpLogs ? current.logs + 1 : current.logs,
                rest: bumpRest ? current.rest + 1 : current.rest,
                gateway: bumpGateway ? current.gateway + 1 : current.gateway,
            }))
        }
        if (!isLogsVisible && next.logErrors > prev.logErrors) {
            setUnseenLogErrors((count) => count + (next.logErrors - prev.logErrors))
        }
        if (
            narrowViewport &&
            mobilePane !== "inspector" &&
            (next.logs > prev.logs || next.rest > prev.rest || next.gateway > prev.gateway)
        ) {
            setMobileUnread((current) => (current.inspector ? current : { ...current, inspector: true }))
        }
    }, [
        logsCount,
        restCount,
        gatewayCount,
        totalLogErrors,
        rightTab,
        mobilePane,
        narrowViewport,
        bootState,
        running,
        hashSettled,
        sharedPendingRun,
    ])

    // Restore shared code from URL hash (#s=...) or preset hash (#results, #effect, etc.) on mount.
    // Shared snippets (#s=...) never execute automatically on arrival; the visitor reviews and clicks Run explicitly
    useEffect(() => {
        let active = true
        const hash = window.location.hash
        if (hash.startsWith("#s=")) {
            void decodeShareState(hash.slice(3)).then((decoded) => {
                if (!active) return
                if (decoded !== null) {
                    const matchedPreset = decoded.preset ? getPreset(decoded.preset) : undefined
                    if (matchedPreset) {
                        setPresetId(matchedPreset.id)
                    }
                    if (decoded.mode === "default" || decoded.mode === "effect") {
                        setMode(decoded.mode)
                        latestModeRef.current = decoded.mode
                    }
                    const targetChannel: TsChannel =
                        decoded.sdkChannel === "nightly" && nightlyVersion ? "nightly" : "stable"
                    if (targetChannel !== "stable") {
                        setSdkChannel(targetChannel)
                        void playgroundTsClient.setChannel(
                            targetChannel,
                            (matchedPreset ?? playgroundPresets[0]!).filename,
                            decoded.code,
                        )
                    }
                    setCode(decoded.code)
                    latestCodeRef.current = decoded.code
                    setDraft("")
                    setAutoRun(false)
                    setSharedPendingRun(true)
                    sharedPendingRunRef.current = true
                    setInteractive(false)
                    setChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "system",
                            text: "Shared snippet loaded from link. Review the code and click Run to execute it",
                        },
                    ])
                }
                hashSettledRef.current = true
                setHashSettled(true)
            })
        } else {
            if (hash.length > 1) {
                const matched = playgroundPresets.find((item) => item.id === hash.slice(1))
                if (matched) {
                    setPresetId(matched.id)
                    setMode(matched.mode)
                    setCode(matched.code)
                    latestModeRef.current = matched.mode
                    latestCodeRef.current = matched.code
                }
            }
            hashSettledRef.current = true
            setHashSettled(true)
        }
        return () => {
            active = false
        }
    }, [nightlyVersion])

    // Lazily fetch only the selected channel's pre-bundled browser SDK runtime (Stable by default, Nightly only on click)
    useEffect(() => {
        let cancelled = false
        activeSayIdRef.current = 0
        activeReactIdRef.current = 0
        activeFaultIdRef.current = 0
        setIframeSrcDoc(null)
        setBootState("loading")
        setBootError(null)
        setSdkVersion("")
        setSandboxTimedOut(false)
        setRunError(null)
        setInteractive(false)
        setRunning(false)
        setSending(false)
        setArmedFault(null)
        setFaultMenuOpen(false)
        loadRuntimeScript(sdkChannel)
            .then((script) => {
                if (!cancelled) {
                    setIframeSrcDoc(buildSandboxSrcDoc(script))
                    setIframeKey((key) => key + 1)
                }
            })
            .catch((error: unknown) => {
                if (!cancelled) {
                    setBootState("error")
                    setBootError(error instanceof Error ? error.message : String(error))
                }
            })
        return () => {
            cancelled = true
        }
    }, [sdkChannel, runtimeReloadSeq])

    useEffect(() => {
        if (!nightlyInfoOpen) return
        const onPointerDown = (event: PointerEvent) => {
            if (!channelSwitchRef.current?.contains(event.target as Node)) setNightlyInfoOpen(false)
        }
        document.addEventListener("pointerdown", onPointerDown)
        return () => {
            document.removeEventListener("pointerdown", onPointerDown)
        }
    }, [nightlyInfoOpen])

    useEffect(() => {
        if (nightlyVersion) return
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return
            const wrap = nightlyWrapRef.current
            if (nightlyInfoOpen || wrap?.matches(":hover, :focus-within")) {
                setNightlyInfoOpen(false)
                setNightlyInfoDismissed(true)
            }
        }
        document.addEventListener("keydown", onKeyDown)
        return () => {
            document.removeEventListener("keydown", onKeyDown)
        }
    }, [nightlyInfoOpen, nightlyVersion])

    const selectSdkChannel = useCallback(
        (next: TsChannel) => {
            if (next === "nightly" && !nightlyVersion) {
                setNightlyInfoDismissed(false)
                setNightlyInfoOpen((open) => !open)
                return
            }
            setNightlyInfoOpen(false)
            setNightlyInfoDismissed(false)
            if (next === sdkChannel) return
            clearRunWatchdog()
            runSeqRef.current += 1
            pendingRestartRunRef.current = null
            setSdkChannel(next)
            void playgroundTsClient.setChannel(next, activePreset.filename, latestCodeRef.current)
        },
        [activePreset.filename, clearRunWatchdog, nightlyVersion, sdkChannel],
    )

    useEffect(
        () => () => {
            clearRunWatchdog()
            if (shareTimerRef.current !== undefined) window.clearTimeout(shareTimerRef.current)
            if (copyCodeTimerRef.current !== undefined) window.clearTimeout(copyCodeTimerRef.current)
            if (downloadTimerRef.current !== undefined) window.clearTimeout(downloadTimerRef.current)
            if (zipTimerRef.current !== undefined) window.clearTimeout(zipTimerRef.current)
            if (announceTimerRef.current !== undefined) window.clearTimeout(announceTimerRef.current)
            if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
        },
        [clearRunWatchdog],
    )

    const postToSandbox = useCallback((message: ParentToSandboxMessage) => {
        iframeRef.current?.contentWindow?.postMessage(message, "*")
    }, [])

    const selectRightTab = useCallback((next: RightTab) => {
        rightTabRef.current = next
        setRightTab(next)
        setMobilePane((current) => reconcileMobilePane(current, next))
        if (next !== "channel") {
            lastInspectorTabRef.current = next
            setMobileUnread((current) => (current.inspector ? { ...current, inspector: false } : current))
        } else {
            setMobileUnread((current) => (current.channel ? { ...current, channel: false } : current))
        }
        if (next === "logs") {
            setUnseenLogErrors(0)
        }
    }, [])

    const selectMobilePane = useCallback(
        (pane: MobilePane) => {
            setMobilePane(pane)
            if (pane === "channel") {
                selectRightTab("channel")
            } else if (pane === "inspector") {
                selectRightTab(rightTabRef.current === "channel" ? lastInspectorTabRef.current : rightTabRef.current)
            }
        },
        [selectRightTab],
    )

    const applyChatTurnUpdates = useCallback(
        (
            replies: readonly SandboxBotReply[],
            edits: readonly SandboxMessageEdit[] | undefined,
            deletedIds: readonly string[] | undefined,
            reactions: Readonly<Record<string, readonly SandboxReaction[]>> | undefined,
            meta: { readonly durationMs: number; readonly retried?: boolean; readonly requestId?: number },
        ) => {
            const editMap = new Map<string, SandboxMessageEdit>()
            if (edits) {
                for (const edit of edits) editMap.set(edit.id, edit)
            }
            const deletedSet = new Set(deletedIds ?? [])

            setChat((previous) => {
                const updated = previous.map((item) => {
                    if (!item.messageId) return item
                    let nextItem = item
                    const edit = editMap.get(item.messageId)
                    if (edit) {
                        nextItem = {
                            ...nextItem,
                            ...(edit.content !== undefined ? { text: edit.content } : {}),
                            ...(edit.embeds !== undefined ? { embeds: edit.embeds } : {}),
                            edited: true,
                        }
                    }
                    if (deletedSet.has(item.messageId)) {
                        nextItem = {
                            ...nextItem,
                            text: "Message deleted",
                            embeds: [],
                            reactions: [],
                            deleted: true,
                        }
                    }
                    if (!nextItem.deleted && reactions && Object.hasOwn(reactions, item.messageId)) {
                        nextItem = {
                            ...nextItem,
                            reactions: reactions[item.messageId],
                        }
                    }
                    return nextItem
                })

                const additions: ChatItem[] = replies.map((reply) => {
                    const edit = editMap.get(reply.id)
                    const isDeleted = deletedSet.has(reply.id)
                    const currentReactions =
                        reactions && Object.hasOwn(reactions, reply.id) ? reactions[reply.id] : reply.reactions
                    const replyRequestId = reply.requestId ?? meta.requestId
                    return {
                        id: chatSeqRef.current++,
                        messageId: reply.id,
                        channelId: reply.channelId,
                        kind: "bot",
                        author: reply.author,
                        text: isDeleted ? "Message deleted" : (edit?.content ?? reply.content),
                        embeds: isDeleted ? [] : (edit?.embeds ?? reply.embeds),
                        badge: meta.retried ? `Retried after 429 (${meta.durationMs} ms)` : `${meta.durationMs} ms`,
                        ...(replyRequestId !== undefined ? { requestId: replyRequestId } : {}),
                        ...(edit ? { edited: true } : {}),
                        ...(isDeleted ? { deleted: true } : {}),
                        ...(currentReactions && currentReactions.length > 0 && !isDeleted
                            ? { reactions: currentReactions }
                            : {}),
                    }
                })

                return [...updated, ...additions].slice(-maxChatItems)
            })
        },
        [],
    )

    const startRun = useCallback(
        (targetCode: string, targetMode: SandboxMode) => {
            clearRunWatchdog()
            const runId = ++runSeqRef.current
            activeSayIdRef.current = 0
            activeReactIdRef.current = 0
            activeFaultIdRef.current = 0
            const snapshot = { code: targetCode, mode: targetMode }
            lastRanRef.current = snapshot
            setLastRan(snapshot)
            setSharedPendingRun(false)
            sharedPendingRunRef.current = false
            setSandboxTimedOut(false)
            setSending(false)
            setRunning(true)
            setRunError(null)
            setArmedFault(null)
            setFaultMenuOpen(false)
            setConsoleEntries([])
            setChat([])
            setRunResetSeq((seq) => seq + 1)
            setFocusRequest(null)
            setUnseenLogErrors(0)
            setGuideExpanded(true)
            postToSandbox({ type: "run", runId, code: targetCode, mode: targetMode })
            runTimeoutRef.current = window.setTimeout(() => {
                if (runSeqRef.current !== runId) return
                runSeqRef.current += 1
                postToSandbox({ type: "terminate" })
                setRunning(false)
                setInteractive(false)
                setSending(false)
                setSandboxTimedOut(true)
                setRunError({
                    name: "TimeoutError",
                    message: `Run timed out after ${runTimeoutMs / 1000} s. Click Reset or Run to restart the isolated sandbox`,
                })
            }, runTimeoutMs)
        },
        [clearRunWatchdog, postToSandbox],
    )

    const triggerRun = useCallback(
        (nextCode?: string, nextMode?: SandboxMode) => {
            const targetCode = nextCode ?? latestCodeRef.current
            const targetMode = nextMode ?? latestModeRef.current
            if (sandboxTimedOut || running) {
                clearRunWatchdog()
                runSeqRef.current += 1
                pendingRestartRunRef.current = { code: targetCode, mode: targetMode }
                setSandboxTimedOut(false)
                setRunning(false)
                setInteractive(false)
                setBootState("loading")
                setRunError(null)
                setSending(false)
                postToSandbox({ type: "restart" })
                return
            }
            if (bootState !== "ready") {
                if (pendingRestartRunRef.current !== null) {
                    pendingRestartRunRef.current = { code: targetCode, mode: targetMode }
                }
                return
            }
            startRun(targetCode, targetMode)
        },
        [bootState, clearRunWatchdog, postToSandbox, running, sandboxTimedOut, startRun],
    )

    // Listen to postMessage events coming exclusively from our own sandbox iframe window
    useEffect(() => {
        const onMessage = (event: MessageEvent<SandboxToParentMessage>) => {
            if (event.source !== iframeRef.current?.contentWindow) return
            const data = event.data
            if (!data || typeof data !== "object") return

            if (data.type === "booted") {
                clearRunWatchdog()
                setBootState("ready")
                setBootError(null)
                setBootMs(data.bootMs)
                setSdkVersion(data.sdkVersion)
                setSending(false)
                activeSayIdRef.current = 0
                activeReactIdRef.current = 0
                activeFaultIdRef.current = 0
                const pendingRestart = pendingRestartRunRef.current
                pendingRestartRunRef.current = null
                if (pendingRestart) {
                    startRun(pendingRestart.code, pendingRestart.mode)
                    return
                }
                if (hashSettledRef.current && !sharedPendingRunRef.current) {
                    startRun(latestCodeRef.current, latestModeRef.current)
                }
                return
            }

            if (data.type === "console") {
                if (data.runId !== undefined && data.runId !== runSeqRef.current) return
                setConsoleEntries((previous) => [...previous.slice(-119), data.entry])
                // Keep chat clean by collapsing consecutive console.* lines into one clickable Logs chip
                setChat((previous) => {
                    const last = previous.at(-1)
                    if (last && last.kind === "console-link") {
                        const nextCount = (last.consoleCount ?? 1) + 1
                        return [
                            ...previous.slice(0, -1),
                            {
                                ...last,
                                consoleCount: nextCount,
                                text: `Console output logged (${nextCount} lines): Open Logs`,
                            },
                        ]
                    }
                    return [
                        ...previous,
                        {
                            id: chatSeqRef.current++,
                            kind: "console-link" as const,
                            consoleCount: 1,
                            text: "Console output logged (1 line): Open Logs",
                        },
                    ].slice(-maxChatItems)
                })
                return
            }

            if (data.type === "runResult") {
                if (data.runId !== runSeqRef.current) return
                clearRunWatchdog()
                setRunning(false)
                setSandboxTimedOut(false)
                setCompileMs(data.compileMs)
                setRunMs(data.runMs)
                setInteractive(data.interactive)
                setTelemetry(data.telemetry)
                setRunError(data.error ?? null)
                if (data.ok) {
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "system",
                            text: data.interactive
                                ? `Connected ${data.botName} on in-memory Fluxer gateway (${data.compileMs} ms compile, ${data.runMs} ms boot)`
                                : `Script finished (${data.compileMs} ms compile, ${data.runMs} ms run)`,
                        },
                    ])
                }
                return
            }

            if (data.type === "sayResult") {
                if (data.requestId !== activeSayIdRef.current) return
                setSending(false)
                setTelemetry(data.telemetry)
                const pending = pendingSayRef.current
                const retried = data.telemetry.counters.rateLimitWaits > pending.beforeWaits
                const nextArmedFault = toArmedFault(data.armedFault)
                setArmedFault(nextArmedFault)

                const newRequests = data.telemetry.requests.filter((req) => req.index > pending.beforeLastReqIndex)
                const latestRequestId = [...newRequests].reverse().find((req) => req.requestId !== undefined)?.requestId
                const hasReactionMutation = newRequests.some(
                    (req) =>
                        (req.method === "PUT" || req.method === "DELETE") && /\/reactions(?:\/|\?|$)/.test(req.path),
                )
                const hasReactions = Boolean(data.reactions && Object.keys(data.reactions).length > 0)

                if (!data.ok && data.error) {
                    if (hasReactions) {
                        applyChatTurnUpdates([], undefined, undefined, data.reactions, {
                            durationMs: data.durationMs,
                            retried,
                            requestId: latestRequestId,
                        })
                    }
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "error",
                            text: data.error.message,
                            ...(latestRequestId !== undefined ? { requestId: latestRequestId } : {}),
                        },
                    ])
                } else if (
                    data.replies.length > 0 ||
                    (data.edits && data.edits.length > 0) ||
                    (data.deletedIds && data.deletedIds.length > 0)
                ) {
                    applyChatTurnUpdates(data.replies, data.edits, data.deletedIds, data.reactions, {
                        durationMs: data.durationMs,
                        retried,
                        requestId: latestRequestId,
                    })
                } else if (pending.faultWas === "403" && nextArmedFault !== "403") {
                    if (hasReactions) {
                        applyChatTurnUpdates([], undefined, undefined, data.reactions, {
                            durationMs: data.durationMs,
                            retried,
                            requestId: latestRequestId,
                        })
                    }
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "error",
                            text: "Delivery rejected with HTTP 403. Open Logs or REST to inspect details",
                            ...(latestRequestId !== undefined ? { requestId: latestRequestId } : {}),
                        },
                    ])
                } else if (hasReactionMutation) {
                    applyChatTurnUpdates(data.replies, data.edits, data.deletedIds, data.reactions, {
                        durationMs: data.durationMs,
                        retried,
                        requestId: latestRequestId,
                    })
                } else {
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "system",
                            text: `No reply sent (${data.durationMs} ms)`,
                            ...(latestRequestId !== undefined ? { requestId: latestRequestId } : {}),
                        },
                    ])
                }
                if (narrowViewportRef.current && mobilePaneRef.current !== "channel") {
                    setMobileUnread((current) => (current.channel ? current : { ...current, channel: true }))
                }
                return
            }

            if (data.type === "reactResult") {
                if (data.requestId !== activeReactIdRef.current) return
                setSending(false)
                setTelemetry(data.telemetry)
                setArmedFault(toArmedFault(data.armedFault))
                const newRequests = data.telemetry.requests.filter(
                    (req) => req.index > pendingReactRef.current.beforeLastReqIndex,
                )
                const latestRequestId = [...newRequests].reverse().find((req) => req.requestId !== undefined)?.requestId
                if (!data.ok && data.error) {
                    if (Object.keys(data.reactions).length > 0) {
                        applyChatTurnUpdates([], undefined, undefined, data.reactions, {
                            durationMs: data.durationMs,
                            requestId: latestRequestId,
                        })
                    }
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "error",
                            text: data.error.message,
                            ...(latestRequestId !== undefined ? { requestId: latestRequestId } : {}),
                        },
                    ])
                    if (narrowViewportRef.current && mobilePaneRef.current !== "channel") {
                        setMobileUnread((current) => (current.channel ? current : { ...current, channel: true }))
                    }
                    return
                }
                applyChatTurnUpdates(data.replies, data.edits, data.deletedIds, data.reactions, {
                    durationMs: data.durationMs,
                    requestId: latestRequestId,
                })
                if (narrowViewportRef.current && mobilePaneRef.current !== "channel") {
                    setMobileUnread((current) => (current.channel ? current : { ...current, channel: true }))
                }
                return
            }

            if (data.type === "faultResult") {
                if (data.requestId !== activeFaultIdRef.current) return
                setTelemetry(data.telemetry)
                if (data.ok && data.fault !== "disconnect") {
                    setArmedFault(data.fault)
                }
                appendChat([
                    {
                        id: chatSeqRef.current++,
                        kind: data.ok ? "system" : "error",
                        text: data.note,
                    },
                ])
                return
            }

            if (data.type === "faultCleared") {
                if (data.requestId !== activeFaultIdRef.current) return
                setTelemetry(data.telemetry)
                setArmedFault(null)
                appendChat([
                    {
                        id: chatSeqRef.current++,
                        kind: "system",
                        text: data.note,
                    },
                ])
            }
        }

        window.addEventListener("message", onMessage)
        return () => window.removeEventListener("message", onMessage)
    }, [appendChat, applyChatTurnUpdates, clearRunWatchdog, startRun])

    // Run once after mount if sandbox booted before URL hash check settled (and no shared snippet awaits explicit Run)
    useEffect(() => {
        if (!hashSettled || bootState !== "ready" || sharedPendingRun || lastRanRef.current !== null) return
        startRun(latestCodeRef.current, latestModeRef.current)
    }, [bootState, hashSettled, sharedPendingRun, startRun])

    // Debounced auto-run when user edits code (360ms quiet period so typing stays zero-jank)
    useEffect(() => {
        if (!autoRun || !hashSettled || sharedPendingRun || bootState !== "ready") return
        if (lastRanRef.current?.code === code && lastRanRef.current?.mode === mode) return
        const timer = window.setTimeout(() => {
            triggerRun(code, mode)
        }, 360)
        return () => window.clearTimeout(timer)
    }, [code, mode, autoRun, bootState, hashSettled, sharedPendingRun, triggerRun])

    useEffect(() => {
        if (chat.length === 0 && !sending) {
            lastScrolledChatIdRef.current = 0
            return
        }
        if (rightTab !== "channel") return
        const latestId = chat.at(-1)?.id ?? 0
        if (!sending && latestId === lastScrolledChatIdRef.current) return
        lastScrolledChatIdRef.current = latestId
        const log = chatLogRef.current
        if (log) log.scrollTop = log.scrollHeight
    }, [chat, rightTab, sending])

    const jumpToRequest = useCallback(
        (requestId: number, destination: "rest" | "logs") => {
            setFocusRequest({ requestId, destination, seq: ++focusSeqRef.current })
            if (narrowViewportRef.current) setMobilePane("inspector")
            selectRightTab(destination)
        },
        [selectRightTab],
    )

    const openConsoleLogs = useCallback(() => {
        setConsoleFocusSeq((seq) => seq + 1)
        if (narrowViewportRef.current) setMobilePane("inspector")
        selectRightTab("logs")
    }, [selectRightTab])

    const clearChat = useCallback(() => {
        setChat([])
        chatInputRef.current?.focus()
    }, [])

    const onTabKeyDown = (event: { key: string; preventDefault(): void }, current: RightTab) => {
        const visibleTabs = narrowViewport ? (mobilePane === "inspector" ? inspectorTabs : channelOnlyTabs) : rightTabs
        if (visibleTabs.length <= 1) return
        const index = visibleTabs.indexOf(current)
        if (index < 0) return
        let nextIndex = -1
        if (event.key === "ArrowRight") nextIndex = (index + 1) % visibleTabs.length
        else if (event.key === "ArrowLeft") nextIndex = (index - 1 + visibleTabs.length) % visibleTabs.length
        else if (event.key === "Home") nextIndex = 0
        else if (event.key === "End") nextIndex = visibleTabs.length - 1
        if (nextIndex < 0) return
        event.preventDefault()
        const next = visibleTabs[nextIndex]!
        selectRightTab(next)
        tabRefs.current[next]?.focus()
    }

    const saveSplit = useCallback((nextPct: number) => {
        const clamped = clampSplit(nextPct)
        setSplitPct(clamped)
        try {
            window.localStorage.setItem(splitStorageKey, String(clamped))
        } catch {
            // Ignore blocked storage
        }
    }, [])

    const onSplitPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return
        const container = splitRef.current
        if (!container) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        setResizingSplit(true)
        const rect = container.getBoundingClientRect()
        const updateFromX = (clientX: number) => {
            if (rect.width <= 0) return
            saveSplit(((clientX - rect.left) / rect.width) * 100)
        }
        updateFromX(event.clientX)
        const onMove = (moveEvent: PointerEvent) => updateFromX(moveEvent.clientX)
        const onStop = () => {
            setResizingSplit(false)
            window.removeEventListener("pointermove", onMove)
            window.removeEventListener("pointerup", onStop)
            window.removeEventListener("pointercancel", onStop)
        }
        window.addEventListener("pointermove", onMove)
        window.addEventListener("pointerup", onStop)
        window.addEventListener("pointercancel", onStop)
    }

    const onSplitKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === "ArrowLeft") {
            event.preventDefault()
            saveSplit(splitPct - 4)
        } else if (event.key === "ArrowRight") {
            event.preventDefault()
            saveSplit(splitPct + 4)
        } else if (event.key === "Home") {
            event.preventDefault()
            saveSplit(defaultSplitPct)
        }
    }

    const selectPreset = (preset: PlaygroundPreset) => {
        if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
        setConfirmReset(false)
        setPresetId(preset.id)
        setMode(preset.mode)
        setCode(preset.code)
        setDraft("")
        setSharedPendingRun(false)
        sharedPendingRunRef.current = false
        setArmedFault(null)
        setFaultMenuOpen(false)
        setSending(false)
        setGuideExpanded(true)
        activeSayIdRef.current = 0
        activeReactIdRef.current = 0
        activeFaultIdRef.current = 0
        window.history.replaceState(null, "", `#${preset.id}`)
        triggerRun(preset.code, preset.mode)
    }

    const resetSandbox = () => {
        clearRunWatchdog()
        const preset = getPreset(presetId)
        setMode(preset.mode)
        setCode(preset.code)
        setDraft("")
        setSharedPendingRun(false)
        sharedPendingRunRef.current = false
        setSandboxTimedOut(false)
        setRunning(false)
        setInteractive(false)
        setSending(false)
        setRunError(null)
        setBootError(null)
        setArmedFault(null)
        setFaultMenuOpen(false)
        setGuideExpanded(true)
        setUnseenLogErrors(0)
        setFocusRequest(null)
        activeSayIdRef.current = 0
        activeReactIdRef.current = 0
        activeFaultIdRef.current = 0
        lastRanRef.current = null
        setLastRan(null)
        pendingRestartRunRef.current = { code: preset.code, mode: preset.mode }
        setBootState("loading")
        if (!iframeSrcDoc) {
            setRuntimeReloadSeq((previous) => previous + 1)
        } else {
            setIframeKey((previous) => previous + 1)
        }
    }

    const onResetClick = () => {
        if (hasEditsFromPreset && !confirmReset) {
            setConfirmReset(true)
            if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
            confirmResetTimerRef.current = window.setTimeout(() => setConfirmReset(false), 3000)
            return
        }
        if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
        setConfirmReset(false)
        resetSandbox()
    }

    const copyCurrentCode = async () => {
        if (copyCodeTimerRef.current !== undefined) window.clearTimeout(copyCodeTimerRef.current)
        const ok = await copyText(code)
        setCopyStatus(ok ? "copied" : "failed")
        announceStatus(ok ? "Code copied to clipboard" : "Could not copy code to clipboard")
        copyCodeTimerRef.current = window.setTimeout(() => setCopyStatus("idle"), 2000)
    }

    const downloadCurrentBot = () => {
        if (downloadTimerRef.current !== undefined) window.clearTimeout(downloadTimerRef.current)
        const runnable = toRunnableBot(code, mode)
        const ok = downloadStarterFile(activePreset.filename, runnable)
        setDownloadStatus(ok ? "downloaded" : "failed")
        announceStatus(ok ? `Downloaded ${activePreset.filename}` : `Could not download ${activePreset.filename}`)
        downloadTimerRef.current = window.setTimeout(() => setDownloadStatus("idle"), 2000)
    }

    const downloadCurrentStarterZip = () => {
        if (zipTimerRef.current !== undefined) window.clearTimeout(zipTimerRef.current)
        const activeSdkVersion = sdkVersion || (sdkChannel === "nightly" ? nightlyVersion : stableVersion) || undefined
        const files = createStarterProjectFiles({
            code,
            mode,
            filename: activePreset.filename,
            sdkVersion: activeSdkVersion,
        })
        const archiveName = `fluxerly-${activePreset.id}-starter.zip`
        const ok = downloadStarterZip(archiveName, files)
        setZipStatus(ok ? "downloaded" : "failed")
        announceStatus(ok ? `Downloaded ${archiveName}` : `Could not download ${archiveName}`)
        zipTimerRef.current = window.setTimeout(() => setZipStatus("idle"), 2000)
    }

    const sendChat = (text: string) => {
        const trimmed = text.trim()
        if (!trimmed || !interactive || sending || running) return
        setSending(true)
        setGuideExpanded(false)
        const history = sentHistoryRef.current
        if (history.at(-1) !== trimmed) {
            sentHistoryRef.current = [...history.slice(-(maxHistoryItems - 1)), trimmed]
        }
        historyIndexRef.current = -1
        savedDraftRef.current = ""

        const requestId = ++reqSeqRef.current
        activeSayIdRef.current = requestId
        pendingSayRef.current = {
            beforeWaits: telemetry.counters.rateLimitWaits,
            beforeLastReqIndex: lastReqIndexRef.current,
            faultWas: armedFault,
        }
        const authorLabel = persona === "owner" ? "you" : `you · ${personaLabels[persona]}`
        appendChat([{ id: chatSeqRef.current++, kind: "user", author: authorLabel, text: trimmed }])
        postToSandbox({ type: "say", requestId, content: trimmed, persona })
    }

    const toggleReaction = useCallback(
        (item: ChatItem, reaction: SandboxReaction) => {
            if (!item.messageId || !interactive || sending || running) return
            setSending(true)
            const requestId = ++reqSeqRef.current
            activeReactIdRef.current = requestId
            pendingReactRef.current = { beforeLastReqIndex: lastReqIndexRef.current }
            postToSandbox({
                type: "react",
                requestId,
                messageId: item.messageId,
                ...(item.channelId ? { channelId: item.channelId } : {}),
                emoji: reaction.emoji,
                action: hasPersonaReacted(reaction, persona) ? "remove" : "add",
                persona,
            })
        },
        [interactive, persona, postToSandbox, running, sending],
    )

    const onChatSubmit = (event: { preventDefault(): void }) => {
        event.preventDefault()
        sendChat(draft)
        setDraft("")
    }

    const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
        const history = sentHistoryRef.current
        if (history.length === 0) return
        if (event.key === "ArrowUp") {
            const input = event.currentTarget
            const atStart = input.selectionStart === 0 && input.selectionEnd === 0
            if (draft !== "" && historyIndexRef.current === -1 && !atStart) return
            event.preventDefault()
            if (historyIndexRef.current === -1) {
                savedDraftRef.current = draft
                historyIndexRef.current = history.length - 1
            } else if (historyIndexRef.current > 0) {
                historyIndexRef.current -= 1
            }
            setDraft(history[historyIndexRef.current] ?? "")
        } else if (event.key === "ArrowDown" && historyIndexRef.current !== -1) {
            event.preventDefault()
            if (historyIndexRef.current < history.length - 1) {
                historyIndexRef.current += 1
                setDraft(history[historyIndexRef.current] ?? "")
            } else {
                historyIndexRef.current = -1
                setDraft(savedDraftRef.current)
            }
        }
    }

    const triggerFault = (fault: SandboxFaultKind, fromPopover = false) => {
        if (!interactive || running) return
        if (fromPopover) {
            setFaultMenuOpen(false)
            faultTriggerRef.current?.focus()
        } else {
            closeFaultMenu(true)
        }
        const requestId = ++reqSeqRef.current
        activeFaultIdRef.current = requestId
        if (fault !== "disconnect" && armedFault === fault) {
            setArmedFault(null)
            postToSandbox({ type: "clearFault", requestId })
            return
        }
        postToSandbox({ type: "fault", requestId, fault })
    }

    const disarmFault = () => {
        if (!interactive || running || !armedFault) return
        const requestId = ++reqSeqRef.current
        activeFaultIdRef.current = requestId
        setArmedFault(null)
        postToSandbox({ type: "clearFault", requestId })
    }

    const shareLink = async () => {
        if (shareTimerRef.current !== undefined) window.clearTimeout(shareTimerRef.current)
        const token = await encodeShareState({ preset: presetId, mode, sdkChannel, code })
        if (token === null) {
            setShareStatus("too-large")
            announceStatus("Snippet exceeds the 64 KiB share link limit")
            appendChat([
                {
                    id: chatSeqRef.current++,
                    kind: "error",
                    text: "Snippet exceeds the 64 KiB share link limit",
                },
            ])
            shareTimerRef.current = window.setTimeout(() => setShareStatus("idle"), 2200)
            return
        }
        const url = `${window.location.origin}${window.location.pathname}#s=${token}`
        window.history.replaceState(null, "", `#s=${token}`)
        const copied = await copyText(url)
        setShareStatus(copied ? "copied" : "ready")
        announceStatus(copied ? "Share link copied to clipboard" : "Share link updated in the address bar")
        shareTimerRef.current = window.setTimeout(() => setShareStatus("idle"), 2000)
    }

    const diagnosticRows = useMemo(() => {
        return tsDiagnostics.map((diag, index) => {
            const loc = offsetToLineCol(code, diag.from)
            return { diag, index, line: loc.line, column: loc.column }
        })
    }, [code, tsDiagnostics])

    const showDirtyStatus =
        !autoRun && isDirty && !running && !runError && !bootError && bootState === "ready" && !sharedPendingRun

    const statusTone =
        bootState === "error" || runError
            ? "error"
            : showDirtyStatus
              ? "dirty"
              : running || bootState === "loading" || sharedPendingRun
                ? "busy"
                : "ok"
    const statusLabel =
        bootState === "loading"
            ? "Booting runtime"
            : bootState === "error"
              ? "Boot error"
              : running
                ? "Running"
                : sharedPendingRun
                  ? "Review before run"
                  : runError
                    ? runError.name
                    : showDirtyStatus
                      ? "Edited: Run to Apply"
                      : interactive
                        ? "Bot online"
                        : "Script finished"

    const shareButtonText =
        shareStatus === "copied"
            ? "Copied"
            : shareStatus === "ready"
              ? "Link Updated"
              : shareStatus === "too-large"
                ? "Too Large"
                : "Share"
    const shareButtonAriaLabel =
        shareStatus === "copied"
            ? "Copied playground URL"
            : shareStatus === "ready"
              ? "Link Updated in address bar"
              : shareStatus === "too-large"
                ? "Too Large to share in URL"
                : "Share playground URL"

    const splitStyle = { "--pg-split-left": `${splitPct}%` } as CSSProperties

    return (
        <div className="pg" data-still={still || undefined}>
            {iframeSrcDoc && (
                <iframe
                    key={iframeKey}
                    ref={iframeRef}
                    className="pg-sandbox-frame"
                    sandbox="allow-scripts"
                    title="Isolated Fluxerly SDK sandbox runtime"
                    aria-hidden="true"
                    tabIndex={-1}
                    srcDoc={iframeSrcDoc}
                />
            )}

            <header className="pg-head">
                <h1 className="page-title" id="page-title">
                    <span className="hi">Fluxerly</span> SDK Sandbox
                </h1>
                <div className="pg-channel-bar">
                    {(sdkVersion || (sdkChannel === "nightly" ? nightlyVersion : stableVersion)) && (
                        <span className="pg-sdk-tag">
                            v{sdkVersion || (sdkChannel === "nightly" ? nightlyVersion : stableVersion)}
                        </span>
                    )}
                    <div
                        ref={channelSwitchRef}
                        className="pg-channel-switch"
                        role="group"
                        aria-label="SDK Release Channel"
                    >
                        <button
                            type="button"
                            className="pg-channel-btn"
                            data-active={sdkChannel === "stable" ? "" : undefined}
                            aria-pressed={sdkChannel === "stable"}
                            onClick={() => selectSdkChannel("stable")}
                        >
                            Stable
                        </button>
                        <span
                            ref={nightlyWrapRef}
                            className="pg-channel-nightly-wrap"
                            data-dismissed={nightlyInfoDismissed ? "true" : undefined}
                            onPointerLeave={(event) => {
                                if (!event.currentTarget.contains(document.activeElement))
                                    setNightlyInfoDismissed(false)
                            }}
                            onFocus={() => setNightlyInfoDismissed(false)}
                            onBlur={(event) => {
                                if (
                                    !event.currentTarget.contains(event.relatedTarget as Node | null) &&
                                    !event.currentTarget.matches(":hover")
                                ) {
                                    setNightlyInfoDismissed(false)
                                }
                            }}
                        >
                            <button
                                type="button"
                                className="pg-channel-btn"
                                data-active={sdkChannel === "nightly" ? "" : undefined}
                                data-info-open={nightlyInfoOpen ? "" : undefined}
                                aria-pressed={sdkChannel === "nightly"}
                                aria-disabled={!nightlyVersion}
                                aria-describedby={!nightlyVersion ? `${baseId}-nightly-info` : undefined}
                                onClick={() => selectSdkChannel("nightly")}
                            >
                                <span className="pg-channel-label">Nightly</span>
                                {!nightlyVersion && (
                                    <span className="pg-channel-info-icon" aria-hidden="true">
                                        <InfoIcon size={15} weight="bold" />
                                    </span>
                                )}
                            </button>
                            {!nightlyVersion && (
                                <div
                                    id={`${baseId}-nightly-info`}
                                    role="tooltip"
                                    className="pg-channel-info"
                                    data-open={nightlyInfoOpen ? "true" : undefined}
                                >
                                    <strong className="pg-channel-info-title">Nightly matches Stable</strong>
                                    <p className="pg-channel-info-body">
                                        Stable{" "}
                                        {sdkVersion || stableVersion ? `v${sdkVersion || stableVersion}` : "release"}{" "}
                                        already includes the latest changes. Nightly unlocks when a newer prerelease
                                        ships
                                    </p>
                                </div>
                            )}
                        </span>
                    </div>
                </div>
            </header>

            <div className="pg-toolbar glass">
                <div className="pg-presets" role="group" aria-label="SDK Examples">
                    {playgroundPresets.map((preset) => (
                        <button
                            key={preset.id}
                            type="button"
                            className="pg-preset-btn"
                            data-active={presetId === preset.id || undefined}
                            aria-pressed={presetId === preset.id}
                            onClick={() => selectPreset(preset)}
                        >
                            {preset.label}
                        </button>
                    ))}
                </div>

                <div className="pg-actions">
                    <span className="pg-status-pill" data-tone={statusTone}>
                        <span className="pg-dot" aria-hidden="true" />
                        <span className="pg-status-text">{statusLabel}</span>
                        {compileMs !== null && runMs !== null && !running && !runError && !showDirtyStatus && (
                            <span className="pg-timing">{Math.round((compileMs + runMs) * 10) / 10} ms</span>
                        )}
                    </span>

                    <button
                        type="button"
                        className="pg-btn pg-btn-primary"
                        data-dirty={showDirtyStatus ? "true" : undefined}
                        disabled={(bootState !== "ready" && !sandboxTimedOut) || running}
                        onClick={() => triggerRun()}
                    >
                        <PlayIcon size={16} weight="fill" aria-hidden="true" />
                        Run
                    </button>

                    <button
                        type="button"
                        className="pg-btn pg-btn-subtle pg-btn-reset"
                        data-confirm={confirmReset ? "true" : undefined}
                        onClick={onResetClick}
                        aria-label={confirmReset ? "Confirm Reset sandbox and code" : "Reset sandbox and code"}
                    >
                        <ArrowClockwiseIcon size={16} weight="bold" aria-hidden="true" />
                        {confirmReset ? "Confirm Reset" : "Reset"}
                    </button>

                    <button
                        type="button"
                        className="pg-btn pg-btn-subtle pg-btn-share"
                        onClick={() => void shareLink()}
                        aria-label={shareButtonAriaLabel}
                    >
                        {shareStatus === "copied" || shareStatus === "ready" ? (
                            <CheckIcon size={16} weight="bold" aria-hidden="true" />
                        ) : shareStatus === "too-large" ? (
                            <WarningCircleIcon size={16} weight="bold" aria-hidden="true" />
                        ) : (
                            <ShareNetworkIcon size={16} weight="bold" aria-hidden="true" />
                        )}
                        {shareButtonText}
                    </button>
                    <span className="sr-only" role="status" aria-live="polite">
                        {statusAnnouncement}
                    </span>
                </div>
            </div>

            <div className="pg-mobile-switcher" role="group" aria-label="Mobile Workspace Panes">
                <button
                    type="button"
                    className="pg-mobile-seg"
                    aria-pressed={mobilePane === "code"}
                    onClick={() => selectMobilePane("code")}
                >
                    <span>Code</span>
                    {(runError || tsDiagnostics.length > 0) && mobilePane !== "code" && (
                        <span className="pg-seg-dot pg-seg-dot-err" aria-hidden="true" />
                    )}
                </button>
                <button
                    type="button"
                    className="pg-mobile-seg"
                    aria-pressed={mobilePane === "channel"}
                    onClick={() => selectMobilePane("channel")}
                >
                    <span>Channel</span>
                    {mobileUnread.channel && mobilePane !== "channel" && (
                        <span className="pg-seg-dot" aria-hidden="true" />
                    )}
                </button>
                <button
                    type="button"
                    className="pg-mobile-seg"
                    aria-pressed={mobilePane === "inspector"}
                    onClick={() => selectMobilePane("inspector")}
                >
                    <span>Inspector</span>
                    {unseenLogErrors > 0 && mobilePane !== "inspector" ? (
                        <span className="pg-seg-dot pg-seg-dot-err" aria-hidden="true" />
                    ) : mobileUnread.inspector && mobilePane !== "inspector" ? (
                        <span className="pg-seg-dot" aria-hidden="true" />
                    ) : null}
                </button>
            </div>

            <div
                ref={splitRef}
                className="pg-split"
                style={splitStyle}
                data-mobile-pane={mobilePane}
                data-resizing={resizingSplit ? "true" : undefined}
            >
                <section className="pg-pane pg-editor-pane glass" aria-label="SDK Code Editor">
                    <header className="pg-pane-head pg-editor-head">
                        <div className="pg-file-meta">
                            <TerminalWindowIcon
                                size={18}
                                weight="duotone"
                                className="pg-file-icon"
                                aria-hidden="true"
                            />
                            <span className="pg-file-name">{activePreset.filename}</span>
                            {tsDiagnostics.length > 0 && (
                                <button
                                    type="button"
                                    className="pg-diag-pill"
                                    aria-expanded={problemsOpen}
                                    aria-controls={`${baseId}-problems`}
                                    onClick={() => setProblemsOpen((open) => !open)}
                                    aria-label={`${tsDiagnostics.length} ${tsDiagnostics.length === 1 ? "Issue" : "Issues"}: Toggle Problems Drawer`}
                                >
                                    <WarningCircleIcon size={14} weight="fill" aria-hidden="true" />
                                    <span>
                                        {tsDiagnostics.length} {tsDiagnostics.length === 1 ? "Issue" : "Issues"}
                                    </span>
                                </button>
                            )}
                        </div>
                        <div className="pg-editor-controls">
                            <button
                                type="button"
                                className="pg-head-btn"
                                data-error={copyStatus === "failed" ? "true" : undefined}
                                onClick={() => void copyCurrentCode()}
                                aria-label={
                                    copyStatus === "copied"
                                        ? "Copied Code"
                                        : copyStatus === "failed"
                                          ? "Copy Failed"
                                          : "Copy Code"
                                }
                                title="Copy Code"
                            >
                                {copyStatus === "copied" ? (
                                    <CheckIcon size={15} weight="bold" aria-hidden="true" />
                                ) : copyStatus === "failed" ? (
                                    <WarningCircleIcon size={15} weight="bold" aria-hidden="true" />
                                ) : (
                                    <CopyIcon size={15} weight="bold" aria-hidden="true" />
                                )}
                                <span className="pg-head-btn-label">
                                    {copyStatus === "copied"
                                        ? "Copied"
                                        : copyStatus === "failed"
                                          ? "Copy Failed"
                                          : "Copy"}
                                </span>
                            </button>
                            <button
                                type="button"
                                className="pg-head-btn"
                                data-error={downloadStatus === "failed" ? "true" : undefined}
                                onClick={downloadCurrentBot}
                                aria-label={
                                    downloadStatus === "downloaded"
                                        ? `Saved ${activePreset.filename}`
                                        : downloadStatus === "failed"
                                          ? "Download Failed"
                                          : "Download Bot"
                                }
                                title="Download Bot"
                            >
                                {downloadStatus === "downloaded" ? (
                                    <CheckIcon size={15} weight="bold" aria-hidden="true" />
                                ) : downloadStatus === "failed" ? (
                                    <WarningCircleIcon size={15} weight="bold" aria-hidden="true" />
                                ) : (
                                    <DownloadSimpleIcon size={15} weight="bold" aria-hidden="true" />
                                )}
                                <span className="pg-head-btn-label">
                                    {downloadStatus === "downloaded"
                                        ? "Saved"
                                        : downloadStatus === "failed"
                                          ? "Download Failed"
                                          : "Download"}
                                </span>
                            </button>
                            <button
                                type="button"
                                className="pg-head-btn"
                                data-error={zipStatus === "failed" ? "true" : undefined}
                                onClick={downloadCurrentStarterZip}
                                aria-label={
                                    zipStatus === "downloaded"
                                        ? "Saved Starter (.zip)"
                                        : zipStatus === "failed"
                                          ? "Download Failed"
                                          : "Download Starter (.zip)"
                                }
                                title="Download Starter (.zip)"
                            >
                                {zipStatus === "downloaded" ? (
                                    <CheckIcon size={15} weight="bold" aria-hidden="true" />
                                ) : zipStatus === "failed" ? (
                                    <WarningCircleIcon size={15} weight="bold" aria-hidden="true" />
                                ) : (
                                    <FileZipIcon size={15} weight="bold" aria-hidden="true" />
                                )}
                                <span className="pg-head-btn-label">
                                    {zipStatus === "downloaded"
                                        ? "Saved"
                                        : zipStatus === "failed"
                                          ? "Download Failed"
                                          : "Starter (.zip)"}
                                </span>
                            </button>
                            <button
                                type="button"
                                className="pg-head-btn pg-wrap-btn"
                                aria-pressed={wordWrap}
                                data-active={wordWrap ? "true" : undefined}
                                onClick={() => setWordWrap((current) => !current)}
                                aria-label="Line Wrap"
                                title="Line Wrap"
                            >
                                <TextAlignLeftIcon size={15} weight="bold" aria-hidden="true" />
                                <span className="pg-head-btn-label">Wrap</span>
                            </button>
                            <label className="pg-autorun">
                                <input
                                    type="checkbox"
                                    checked={autoRun}
                                    onChange={(event) => setAutoRun(event.target.checked)}
                                />
                                <span>Auto-Run</span>
                            </label>
                            <span className="pg-shortcut" aria-hidden="true">
                                {mac ? "Cmd+Enter" : "Ctrl+Enter"}
                            </span>
                        </div>
                    </header>

                    <div className="pg-editor-body">
                        <CodeEditor
                            value={code}
                            filename={activePreset.filename}
                            wordWrap={wordWrap}
                            runtimeErrorLine={!bootError ? (runError?.line ?? null) : null}
                            onChange={setCode}
                            onRunShortcut={() => triggerRun()}
                            onDiagnosticsChange={setTsDiagnostics}
                            jumpToOffset={jumpTarget}
                        />
                    </div>

                    {problemsOpen && diagnosticRows.length > 0 && (
                        <div
                            id={`${baseId}-problems`}
                            className="pg-problems-drawer"
                            role="region"
                            aria-label="TypeScript Problems"
                        >
                            {diagnosticRows.map(({ diag, index, line, column }) => (
                                <button
                                    key={`${diag.code}-${diag.from}-${index}`}
                                    type="button"
                                    className="pg-problem-row"
                                    data-severity={diag.severity}
                                    onClick={() =>
                                        setJumpTarget({ offset: diag.from, to: diag.to, seq: jumpSeqRef.current++ })
                                    }
                                >
                                    <span className="pg-problem-loc">
                                        L{line}:{column}
                                    </span>
                                    <span className="pg-problem-code">TS{diag.code}</span>
                                    <span className="pg-problem-msg">{diag.message}</span>
                                </button>
                            ))}
                        </div>
                    )}

                    {tsStatus.state === "error" && !tsErrorDismissed && (
                        <div className="pg-ts-notice" role="status">
                            <WarningCircleIcon size={16} weight="fill" aria-hidden="true" />
                            <span>TypeScript IntelliSense unavailable: {tsStatus.message}</span>
                            <button
                                type="button"
                                className="pg-notice-close"
                                aria-label="Dismiss TypeScript Notice"
                                onClick={() => setTsErrorDismissed(true)}
                            >
                                <XIcon size={15} weight="bold" aria-hidden="true" />
                            </button>
                        </div>
                    )}

                    {(bootError || runError) && (
                        <div className="pg-error-drawer" role="alert">
                            <div className="pg-error-head">
                                <WarningCircleIcon size={18} weight="fill" aria-hidden="true" />
                                <strong>{bootError ? "Runtime Load Error" : runError!.name}</strong>
                                {!bootError && runError?.line !== undefined && (
                                    <button
                                        type="button"
                                        className="pg-error-line-btn"
                                        onClick={() =>
                                            setJumpTarget({
                                                line: runError.line,
                                                column: runError.column,
                                                seq: jumpSeqRef.current++,
                                            })
                                        }
                                        aria-label={`Jump to line ${runError.line} in editor`}
                                    >
                                        Line {runError.line}
                                    </button>
                                )}
                            </div>
                            <pre className="pg-error-pre">{bootError ?? runError!.message}</pre>
                        </div>
                    )}
                </section>

                <div
                    className="pg-split-handle"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize Editor and Output Panes"
                    aria-valuemin={minSplitPct}
                    aria-valuemax={maxSplitPct}
                    aria-valuenow={Math.round(splitPct)}
                    tabIndex={0}
                    onPointerDown={onSplitPointerDown}
                    onDoubleClick={() => saveSplit(defaultSplitPct)}
                    onKeyDown={onSplitKeyDown}
                />

                <section
                    className="pg-pane pg-right-pane glass"
                    aria-label="Live Simulated Fluxer Channel and Runtime Inspector"
                >
                    <header className="pg-pane-head pg-right-head">
                        <div className="pg-view-tabs" role="tablist" aria-label="Playground Output Views">
                            <button
                                ref={(node) => {
                                    tabRefs.current.channel = node
                                }}
                                type="button"
                                role="tab"
                                id={`${baseId}-tab-channel`}
                                aria-controls={`${baseId}-panel-channel`}
                                className="pg-vtab pg-vtab-channel"
                                aria-selected={rightTab === "channel"}
                                tabIndex={rightTab === "channel" ? 0 : -1}
                                onClick={() => selectRightTab("channel")}
                                onKeyDown={(event) => onTabKeyDown(event, "channel")}
                            >
                                <span className="pg-hash" aria-hidden="true">
                                    #
                                </span>
                                Channel
                            </button>
                            <button
                                ref={(node) => {
                                    tabRefs.current.logs = node
                                }}
                                type="button"
                                role="tab"
                                id={`${baseId}-tab-logs`}
                                aria-controls={`${baseId}-panel-logs`}
                                className="pg-vtab"
                                aria-selected={rightTab === "logs"}
                                tabIndex={rightTab === "logs" ? 0 : -1}
                                onClick={() => selectRightTab("logs")}
                                onKeyDown={(event) => onTabKeyDown(event, "logs")}
                            >
                                Logs
                                <span
                                    key={`logs-${tabPulse.logs}`}
                                    className="pg-vtab-count"
                                    data-pulse={tabPulse.logs > 0 || undefined}
                                >
                                    {logsCount}
                                </span>
                                {unseenLogErrors > 0 && !logsVisible && (
                                    <>
                                        <span className="pg-tab-err-dot" aria-hidden="true" />
                                        <span className="sr-only">
                                            , {unseenLogErrors} unseen {unseenLogErrors === 1 ? "error" : "errors"}
                                        </span>
                                    </>
                                )}
                            </button>
                            <button
                                ref={(node) => {
                                    tabRefs.current.rest = node
                                }}
                                type="button"
                                role="tab"
                                id={`${baseId}-tab-rest`}
                                aria-controls={`${baseId}-panel-rest`}
                                className="pg-vtab"
                                aria-selected={rightTab === "rest"}
                                tabIndex={rightTab === "rest" ? 0 : -1}
                                onClick={() => selectRightTab("rest")}
                                onKeyDown={(event) => onTabKeyDown(event, "rest")}
                            >
                                REST
                                <span
                                    key={`rest-${tabPulse.rest}`}
                                    className="pg-vtab-count"
                                    data-pulse={tabPulse.rest > 0 || undefined}
                                >
                                    {restCount}
                                </span>
                            </button>
                            <button
                                ref={(node) => {
                                    tabRefs.current.gateway = node
                                }}
                                type="button"
                                role="tab"
                                id={`${baseId}-tab-gateway`}
                                aria-controls={`${baseId}-panel-gateway`}
                                className="pg-vtab"
                                aria-selected={rightTab === "gateway"}
                                tabIndex={rightTab === "gateway" ? 0 : -1}
                                onClick={() => selectRightTab("gateway")}
                                onKeyDown={(event) => onTabKeyDown(event, "gateway")}
                            >
                                WS
                                <span
                                    key={`ws-${tabPulse.gateway}`}
                                    className="pg-vtab-count"
                                    data-pulse={tabPulse.gateway > 0 || undefined}
                                >
                                    {gatewayCount}
                                </span>
                            </button>
                        </div>

                        {rightTab === "channel" ? (
                            <div className="pg-right-actions">
                                {chat.length > 0 && (
                                    <button
                                        type="button"
                                        className="pg-head-btn"
                                        onClick={clearChat}
                                        aria-label="Clear Chat"
                                        title="Clear Chat"
                                    >
                                        <EraserIcon size={15} weight="bold" aria-hidden="true" />
                                        <span className="pg-head-btn-label">Clear Chat</span>
                                    </button>
                                )}
                                <div className="pg-fault-strip" role="group" aria-label="Fault Injection Controls">
                                    <button
                                        type="button"
                                        className="pg-fault-btn"
                                        data-armed={armedFault === "429" ? "true" : undefined}
                                        aria-pressed={armedFault === "429"}
                                        disabled={!interactive || running}
                                        onClick={() => triggerFault("429")}
                                    >
                                        <LightningIcon size={15} weight="fill" aria-hidden="true" />
                                        429
                                    </button>
                                    <button
                                        type="button"
                                        className="pg-fault-btn"
                                        data-armed={armedFault === "403" ? "true" : undefined}
                                        aria-pressed={armedFault === "403"}
                                        disabled={!interactive || running}
                                        onClick={() => triggerFault("403")}
                                    >
                                        403
                                    </button>
                                    <button
                                        type="button"
                                        className="pg-fault-btn"
                                        disabled={!interactive || running}
                                        onClick={() => triggerFault("disconnect")}
                                    >
                                        <PlugsIcon size={15} weight="bold" aria-hidden="true" />
                                        Drop WS
                                    </button>
                                </div>

                                <div ref={faultMenuRef} className="pg-fault-menu-wrap">
                                    <button
                                        ref={faultTriggerRef}
                                        type="button"
                                        className="pg-fault-btn pg-fault-trigger"
                                        data-armed={armedFault ? "true" : undefined}
                                        aria-expanded={faultMenuOpen}
                                        aria-controls={`${baseId}-fault-popover`}
                                        aria-label={armedFault ? `Faults (${armedFault})` : "Faults"}
                                        disabled={!interactive || running}
                                        onClick={() => setFaultMenuOpen((open) => !open)}
                                    >
                                        <SlidersHorizontalIcon size={15} weight="bold" aria-hidden="true" />
                                        <span className="pg-fault-trigger-label">Faults</span>
                                        {armedFault && <span className="pg-fault-badge">{armedFault}</span>}
                                    </button>
                                    <div
                                        id={`${baseId}-fault-popover`}
                                        className="pg-fault-popover"
                                        role="group"
                                        aria-label="Simulate Fault"
                                        hidden={!faultMenuOpen}
                                    >
                                        <button
                                            type="button"
                                            className="pg-fault-btn pg-fault-pop-item"
                                            data-armed={armedFault === "429" ? "true" : undefined}
                                            aria-pressed={armedFault === "429"}
                                            disabled={!interactive || running}
                                            onClick={() => triggerFault("429", true)}
                                        >
                                            <LightningIcon size={15} weight="fill" aria-hidden="true" />
                                            <span>Arm HTTP 429</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="pg-fault-btn pg-fault-pop-item"
                                            data-armed={armedFault === "403" ? "true" : undefined}
                                            aria-pressed={armedFault === "403"}
                                            disabled={!interactive || running}
                                            onClick={() => triggerFault("403", true)}
                                        >
                                            <WarningCircleIcon size={15} weight="bold" aria-hidden="true" />
                                            <span>Arm HTTP 403</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="pg-fault-btn pg-fault-pop-item"
                                            disabled={!interactive || running}
                                            onClick={() => triggerFault("disconnect", true)}
                                        >
                                            <PlugsIcon size={15} weight="bold" aria-hidden="true" />
                                            <span>Drop WS</span>
                                        </button>
                                    </div>
                                </div>
                            </div>
                        ) : (
                            <div className="pg-counters" role="group" aria-label="SDK Diagnostics Counters">
                                <span>
                                    <span className="sr-only">Rate-limit 429 waits: </span>
                                    <span aria-hidden="true">429 </span>
                                    {telemetry.counters.rateLimitWaits}
                                </span>
                                <span className="pg-counter-sep" aria-hidden="true">
                                    ·
                                </span>
                                <span>
                                    <span className="sr-only">Gateway resumes: </span>
                                    <span aria-hidden="true">Resumes </span>
                                    {telemetry.counters.resumes}
                                </span>
                                {bootMs !== null && (
                                    <span className="pg-counter-boot">
                                        <span className="pg-counter-sep" aria-hidden="true">
                                            ·{" "}
                                        </span>
                                        <span className="sr-only">Sandbox cold boot time: </span>
                                        <span aria-hidden="true">Boot </span>
                                        {bootMs} ms
                                    </span>
                                )}
                            </div>
                        )}
                    </header>

                    <div
                        className="pg-channel-view"
                        role="tabpanel"
                        id={`${baseId}-panel-channel`}
                        aria-labelledby={`${baseId}-tab-channel`}
                        hidden={rightTab !== "channel"}
                    >
                        <div
                            ref={chatLogRef}
                            className="pg-chat-log"
                            role="region"
                            aria-label="Simulated Channel Messages"
                            tabIndex={0}
                            aria-live="polite"
                        >
                            <PlaygroundChatList
                                chat={chat}
                                sending={sending}
                                interactive={interactive}
                                running={running}
                                bootState={bootState}
                                bootError={bootError}
                                runError={runError}
                                sharedPendingRun={sharedPendingRun}
                                guideExpanded={guideExpanded}
                                guideText={activePreset.guide}
                                hasUserMessage={hasUserMessage}
                                persona={persona}
                                onSetGuideExpanded={setGuideExpanded}
                                onOpenConsoleLogs={openConsoleLogs}
                                onJumpToRequest={jumpToRequest}
                                onToggleReaction={toggleReaction}
                            />
                        </div>

                        <div className="pg-quick-bar">
                            <div className="pg-quick-row" role="group" aria-label="Quick Test Messages">
                                {activePreset.quickMessages.map((sample) => (
                                    <button
                                        key={sample}
                                        type="button"
                                        className="pg-quick-chip"
                                        disabled={!interactive || sending || running}
                                        onClick={(event) => {
                                            if (event.shiftKey) {
                                                setDraft(sample)
                                                chatInputRef.current?.focus()
                                                return
                                            }
                                            sendChat(sample)
                                        }}
                                    >
                                        {sample}
                                    </button>
                                ))}
                            </div>
                            <label className="pg-persona-wrap">
                                <span className="sr-only">Send Message As</span>
                                <select
                                    className="pg-persona-select"
                                    value={persona}
                                    aria-label="Send Message As"
                                    disabled={!interactive || running}
                                    onChange={(event) => setPersona(event.target.value as SandboxPersona)}
                                >
                                    <option value="owner">As: Owner</option>
                                    <option value="moderator">As: Moderator</option>
                                    <option value="member">As: Member</option>
                                    <option value="dm">As: DM</option>
                                </select>
                            </label>
                        </div>

                        {armedFault && (
                            <div className="pg-armed-banner" role="status">
                                <LightningIcon size={15} weight="fill" aria-hidden="true" />
                                <span className="pg-armed-text">
                                    {armedFault === "429"
                                        ? "Armed HTTP 429: Next bot reply will pause and auto-retry"
                                        : "Armed HTTP 403: Next bot reply will reject with Missing Permissions"}
                                </span>
                                <button type="button" className="pg-disarm-btn" onClick={disarmFault}>
                                    Disarm
                                </button>
                            </div>
                        )}

                        <form className="pg-composer" onSubmit={onChatSubmit}>
                            <label className="sr-only" htmlFor={`${baseId}-chat`}>
                                Message to send to the running bot
                            </label>
                            <input
                                ref={chatInputRef}
                                id={`${baseId}-chat`}
                                type="text"
                                className="pg-input"
                                value={draft}
                                disabled={!interactive}
                                placeholder={
                                    interactive
                                        ? `Send a message (try ${activePreset.quickMessages[0] ?? "!ping"})`
                                        : sharedPendingRun
                                          ? "Review the shared snippet and click Run to connect"
                                          : bootState === "loading"
                                            ? "Booting isolated sandbox runtime"
                                            : runError
                                              ? "Fix code error above to reconnect"
                                              : "Export a defineBot config and click Run to chat"
                                }
                                onChange={(event) => {
                                    historyIndexRef.current = -1
                                    setDraft(event.target.value)
                                }}
                                onKeyDown={onComposerKeyDown}
                                autoComplete="off"
                            />
                            <button
                                type="submit"
                                className="pg-btn pg-btn-subtle"
                                disabled={!interactive || sending || running || !draft.trim()}
                            >
                                <PaperPlaneTiltIcon size={16} weight="fill" aria-hidden="true" />
                                Send
                            </button>
                        </form>
                    </div>

                    <PlaygroundInspector
                        baseId={baseId}
                        rightTab={rightTab}
                        still={still}
                        consoleEntries={consoleEntries}
                        telemetry={telemetry}
                        runResetSeq={runResetSeq}
                        focusRequest={focusRequest}
                        consoleFocusSeq={consoleFocusSeq}
                        onJumpToRequest={jumpToRequest}
                        onStatusAnnounce={announceStatus}
                    />
                </section>
            </div>
        </div>
    )
}
