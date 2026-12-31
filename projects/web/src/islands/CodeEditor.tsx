// Fast, lightweight CodeMirror 6 TypeScript/JavaScript editor themed to match Fluxerly's exact shiki-fluxerly palette,
// backed by a lazy-loaded static TypeScript 6.0 Web Worker for type-aware autocomplete, hover docs and live squiggles
import { useEffect, useRef, useState } from "react"
import { Compartment, EditorState, RangeSet, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state"
import {
    Decoration,
    type DecorationSet,
    EditorView,
    gutter,
    GutterMarker,
    highlightActiveLine,
    highlightActiveLineGutter,
    hoverTooltip,
    keymap,
    lineNumbers,
    placeholder,
    type Tooltip,
    tooltips,
} from "@codemirror/view"
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting, syntaxTree } from "@codemirror/language"
import { javascript } from "@codemirror/lang-javascript"
import {
    autocompletion,
    closeBrackets,
    closeBracketsKeymap,
    completionStatus,
    type Completion,
    type CompletionContext,
    type CompletionResult,
} from "@codemirror/autocomplete"
import { tags } from "@lezer/highlight"
import type { TsCompletionDetails, TsDiagnostic, TsDocTag } from "../playground-ts/protocol"
import { playgroundTsClient } from "./ts-client"

const fluxerlyHighlight = HighlightStyle.define([
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#959ec8", fontStyle: "italic" },
    { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.self], color: "#b597ff" },
    { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket, tags.brace, tags.paren], color: "#9ca5cf" },
    { tag: [tags.string, tags.special(tags.string)], color: "#ecc46e" },
    { tag: [tags.escape, tags.regexp], color: "#f8dfa0" },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#ff8f9c" },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#46e3ef" },
    { tag: [tags.typeName, tags.className, tags.namespace, tags.standard(tags.typeName)], color: "#7fe3a6" },
    { tag: [tags.propertyName, tags.attributeName, tags.definition(tags.propertyName)], color: "#b9c7ff" },
    { tag: [tags.variableName, tags.definition(tags.variableName)], color: "#e6e9ff" },
])

const fluxerlyEditorTheme = EditorView.theme(
    {
        "&": {
            height: "100%",
            color: "#e6e9ff",
            backgroundColor: "transparent",
            fontFamily: "var(--font-mono)",
            fontSize: "var(--type-small)",
        },
        ".cm-scroller": {
            fontFamily: "var(--font-mono)",
            fontVariantLigatures: "none",
            fontFeatureSettings: '"calt" 0, "liga" 0',
            lineHeight: "1.7",
            overflow: "auto",
            scrollbarWidth: "thin",
            scrollbarColor: "rgb(160 190 255 / 0.25) transparent",
        },
        ".cm-content": {
            padding: "14px 12px 18px 6px",
            caretColor: "#46e3ef",
            fontVariantLigatures: "none",
            fontFeatureSettings: '"calt" 0, "liga" 0',
        },
        ".cm-placeholder": {
            color: "var(--color-faint)",
        },
        ".cm-gutters": {
            backgroundColor: "#04061c",
            color: "rgb(154 161 198 / 0.72)",
            borderRight: "0",
            paddingRight: "6px",
            zIndex: "2",
        },
        ".cm-diag-gutter": {
            width: "14px",
            minWidth: "14px",
        },
        ".cm-diag-gutter .cm-gutterElement": {
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "0 0 0 6px",
        },
        ".cm-lineNumbers .cm-gutterElement": {
            padding: "0 10px 0 4px",
            minWidth: "32px",
        },
        ".cm-activeLine": {
            backgroundColor: "rgb(160 190 255 / 0.05)",
        },
        ".cm-activeLineGutter": {
            backgroundColor: "transparent",
            color: "#c8fbff",
        },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
            backgroundColor: "rgb(70 227 239 / 0.16) !important",
        },
        ".cm-cursor, .cm-dropCursor": {
            borderLeftColor: "#46e3ef",
            borderLeftWidth: "2px",
        },
        ".cm-matchingBracket": {
            backgroundColor: "rgb(165 124 255 / 0.26)",
            outline: "1px solid rgb(165 124 255 / 0.55)",
        },
        ".cm-tooltip": {
            backgroundColor: "#0d1131",
            border: "1px solid rgb(160 190 255 / 0.28)",
            borderRadius: "var(--corner-medium)",
            cornerShape: "squircle",
            color: "#eef0ff",
            boxShadow: "0 16px 40px -12px rgb(2 3 15 / 0.85)",
        },
        ".cm-tooltip-autocomplete > ul": {
            fontFamily: "var(--font-mono)",
            fontSize: "var(--type-small)",
            maxHeight: "260px",
        },
        ".cm-tooltip-autocomplete > ul > li": {
            padding: "4px 10px",
        },
        ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
            backgroundColor: "rgb(70 227 239 / 0.2)",
            color: "#c8fbff",
        },
        "&.cm-focused": {
            outline: "none",
        },
    },
    { dark: true },
)

// Instant zero-latency fallback completions used only during the first ~300ms while the TS 6.0 Web Worker boots
const fallbackCompletions: readonly Completion[] = [
    { label: "defineBot", type: "function", detail: "Fluxerly bot config" },
    { label: "createTestBot", type: "function", detail: "@neontechspace/fluxerly/testing" },
    { label: "createTestClient", type: "function", detail: "@neontechspace/fluxerly/testing" },
    { label: "builders.embed()", type: "function", detail: "EmbedBuilder" },
    { label: "builders.message()", type: "function", detail: "MessageBuilder" },
    { label: "commands.parseQuoted", type: "property", detail: "Quoted argument parser" },
    { label: "describeError", type: "function", detail: "Format FluxerlyError with hints" },
    { label: "errors.apiCode", type: "function", detail: "Extract Fluxer API error code" },
    { label: "errors.isRetryable", type: "function", detail: "Check if safe to retry" },
    { label: "errors.isNotFound", type: "function", detail: "Check 404 resource miss" },
    { label: "errors.outcome", type: "function", detail: "Check applied vs unknown write" },
    { label: "errors.retryAfterMs", type: "function", detail: "Read 429 retry delay" },
    { label: "colors.parse", type: "function", detail: "Convert #hex to Fluxer color int" },
    { label: "format.userMention", type: "function", detail: "Format <@id> mention" },
    { label: "format.timestamp", type: "function", detail: "Format Fluxer timestamp tag" },
    { label: "guards.guildOnly", type: "function", detail: "Require community channel" },
    { label: "guards.requirePermissions", type: "function", detail: "Require Fluxer permission bits" },
    { label: "Permissions", type: "constant", detail: "Fluxer permission bitfield flags" },
    { label: "TimestampStyles", type: "constant", detail: "Relative / short / long timestamp" },
    { label: "Effect.gen", type: "function", detail: "Effect 4 generator program" },
    { label: "Effect.catch", type: "function", detail: "Handle typed Effect failure" },
    { label: "Effect.catchTag", type: "function", detail: "Handle tagged FluxerlyError" },
]

const setTsDiagnosticsEffect = StateEffect.define<readonly TsDiagnostic[]>()
const setRuntimeErrorLineEffect = StateEffect.define<number | null>()
const setLitEffect = StateEffect.define<CodeEditorLit | null>()

// The lines that answer the message under way. They light up once and keep a quiet mark until the next message
const litLinesField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decorations, tr) {
        for (const effect of tr.effects) {
            if (!effect.is(setLitEffect)) continue
            const lit = effect.value
            const { doc } = tr.state
            if (!lit || lit.to > doc.length) return Decoration.none
            if (lit.argument) {
                return Decoration.set([Decoration.mark({ class: "pg-refusing" }).range(lit.from, lit.to)])
            }
            const first = doc.lineAt(lit.from).number
            const last = doc.lineAt(lit.to).number
            const phase = lit.seq % 2 ? "a" : "b"
            return Decoration.set(
                Array.from({ length: last - first + 1 }, (_, index) =>
                    Decoration.line({
                        class: "cm-lit",
                        attributes: { "data-phase": phase, style: `--lit-line:${Math.min(index, 14)}` },
                    }).range(doc.line(first + index).from),
                ),
            )
        }
        return tr.docChanged ? Decoration.none : decorations
    },
    provide: (field) => EditorView.decorations.from(field),
})

class DiagnosticDotMarker extends GutterMarker {
    readonly severity: "error" | "warning" | "spacer"
    constructor(severity: "error" | "warning" | "spacer") {
        super()
        this.severity = severity
    }
    override toDOM(): HTMLElement {
        const el = document.createElement("span")
        el.setAttribute("aria-hidden", "true")
        if (this.severity === "spacer") {
            el.className = "cm-diag-dot cm-diag-dot-spacer"
        } else {
            el.className = this.severity === "warning" ? "cm-diag-dot cm-diag-dot-warn" : "cm-diag-dot cm-diag-dot-error"
        }
        return el
    }
}

const errorGutterMarker = new DiagnosticDotMarker("error")
const warnGutterMarker = new DiagnosticDotMarker("warning")
const spacerGutterMarker = new DiagnosticDotMarker("spacer")

const tsDiagnosticsListField = StateField.define<readonly TsDiagnostic[]>({
    create: () => [],
    update(current, tr) {
        for (const effect of tr.effects) {
            if (effect.is(setTsDiagnosticsEffect)) return effect.value
        }
        if (!tr.docChanged || current.length === 0) return current
        const maxLen = tr.newDoc.length
        const mapped: TsDiagnostic[] = []
        for (const diag of current) {
            const from = tr.changes.mapPos(diag.from, 1)
            const to = Math.max(from, Math.min(tr.changes.mapPos(diag.to, -1), maxLen))
            if (from < to) mapped.push({ ...diag, from, to })
        }
        return mapped
    },
})

const runtimeErrorLineField = StateField.define<number | null>({
    create: () => null,
    update(current, tr) {
        for (const effect of tr.effects) {
            if (effect.is(setRuntimeErrorLineEffect)) return effect.value
        }
        return current
    },
})

function buildGutterMarkers(state: EditorState): RangeSet<GutterMarker> {
    const doc = state.doc
    const diagnostics = state.field(tsDiagnosticsListField)
    const runLine = state.field(runtimeErrorLineField)
    const byLine = new Map<number, "error" | "warning">()

    for (const diag of diagnostics) {
        const pos = Math.max(0, Math.min(diag.from, doc.length))
        const lineNumber = doc.lineAt(pos).number
        const existing = byLine.get(lineNumber)
        if (!existing || diag.severity === "error") {
            byLine.set(lineNumber, diag.severity)
        }
    }
    if (runLine !== null && runLine >= 1 && runLine <= doc.lines) {
        byLine.set(runLine, "error")
    }
    if (byLine.size === 0) return RangeSet.empty

    const builder = new RangeSetBuilder<GutterMarker>()
    for (const lineNumber of [...byLine.keys()].sort((a, b) => a - b)) {
        const severity = byLine.get(lineNumber)!
        builder.add(doc.line(lineNumber).from, doc.line(lineNumber).from, severity === "warning" ? warnGutterMarker : errorGutterMarker)
    }
    return builder.finish()
}

const diagnosticGutterField = StateField.define<RangeSet<GutterMarker>>({
    create: () => RangeSet.empty,
    update(current, tr) {
        let dirty = tr.docChanged
        if (!dirty) {
            for (const effect of tr.effects) {
                if (effect.is(setTsDiagnosticsEffect) || effect.is(setRuntimeErrorLineEffect)) {
                    dirty = true
                    break
                }
            }
        }
        return dirty ? buildGutterMarkers(tr.state) : current
    },
})

function diagnosticSpan(diag: TsDiagnostic, maxLen: number): readonly [number, number] | null {
    if (maxLen === 0) return null
    let from = Math.max(0, Math.min(diag.from, maxLen))
    let to = Math.max(from, Math.min(Math.max(diag.to, from + 1), maxLen))
    // EOF syntax errors (for example `const x =` at end of file) have from === maxLen; anchor onto the final character
    if (from >= to) {
        from = Math.max(0, maxLen - 1)
        to = maxLen
    }
    return from < to ? [from, to] : null
}

const tsDiagnosticDecorationsField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decorations, tr) {
        for (const effect of tr.effects) {
            if (effect.is(setTsDiagnosticsEffect)) {
                const maxLen = tr.state.doc.length
                if (maxLen === 0) return Decoration.none
                const ranges = []
                for (const diag of [...effect.value].sort((a, b) => a.from - b.from || a.to - b.to)) {
                    const span = diagnosticSpan(diag, maxLen)
                    if (span) {
                        ranges.push(
                            Decoration.mark({
                                class: diag.severity === "warning" ? "cm-ts-warning" : "cm-ts-error",
                            }).range(span[0], span[1]),
                        )
                    }
                }
                return Decoration.set(ranges, true)
            }
        }
        return tr.docChanged ? decorations.map(tr.changes) : decorations
    },
    provide: (field) => EditorView.decorations.from(field),
})

function collectDocumentIdentifiers(docText: string, excludeWord: string): Completion[] {
    const seen = new Set<string>(fallbackCompletions.map((item) => item.label))
    if (excludeWord) seen.add(excludeWord)
    const results: Completion[] = []
    const matches = docText.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]{2,}\b/g)
    for (const match of matches) {
        const word = match[0]
        if (seen.has(word)) continue
        seen.add(word)
        results.push({ label: word, type: "variable", boost: -10 })
        if (results.length >= 60) break
    }
    return results
}

function buildInfoNode(display: string, documentation: string, tagsList: readonly TsDocTag[]): HTMLElement {
    const root = document.createElement("div")
    root.className = "pg-ts-doc"

    if (display) {
        const sig = document.createElement("pre")
        sig.className = "pg-ts-sig"
        sig.textContent = display
        root.appendChild(sig)
    }

    if (documentation) {
        const doc = document.createElement("p")
        doc.className = "pg-ts-text"
        doc.textContent = documentation
        root.appendChild(doc)
    }

    if (tagsList.length > 0) {
        const list = document.createElement("div")
        list.className = "pg-ts-tags"
        for (const tag of tagsList) {
            const row = document.createElement("div")
            row.className = "pg-ts-tag"
            const name = document.createElement("span")
            name.className = "pg-ts-tag-name"
            name.textContent = `@${tag.name}`
            row.appendChild(name)
            if (tag.text) {
                const body = document.createElement("span")
                body.className = "pg-ts-tag-body"
                body.textContent = tag.text
                row.appendChild(body)
            }
            list.appendChild(row)
        }
        root.appendChild(list)
    }

    return root
}

function buildDiagnosticHoverNode(
    overlapping: readonly TsDiagnostic[],
    quickInfo: { readonly display: string; readonly documentation: string; readonly tags: readonly TsDocTag[] } | null,
): HTMLElement {
    const root = document.createElement("div")
    root.className = "pg-ts-hover"

    for (const diag of overlapping) {
        const box = document.createElement("div")
        box.className = diag.severity === "warning" ? "pg-ts-diag pg-ts-diag-warn" : "pg-ts-diag pg-ts-diag-error"
        const head = document.createElement("span")
        head.className = "pg-ts-diag-code"
        head.textContent = `TS${diag.code}`
        const msg = document.createElement("span")
        msg.className = "pg-ts-diag-msg"
        msg.textContent = diag.message
        box.appendChild(head)
        box.appendChild(msg)
        root.appendChild(box)
    }

    if (quickInfo && (quickInfo.display || quickInfo.documentation)) {
        root.appendChild(buildInfoNode(quickInfo.display, quickInfo.documentation, quickInfo.tags))
    }

    return root
}

export interface CodeEditorJumpTarget {
    readonly offset?: number
    readonly to?: number
    readonly line?: number
    readonly column?: number
    readonly seq: number
}

/** The span of code at work, with a number that is new for each message */
export interface CodeEditorLit {
    readonly argument?: boolean
    readonly from: number
    readonly to: number
    readonly seq: number
}

interface CodeEditorProps {
    readonly value: string
    readonly filename?: string
    readonly wordWrap?: boolean
    readonly runtimeErrorLine?: number | null
    readonly lit?: CodeEditorLit | null
    readonly onChange: (next: string, syntaxTopNode?: ReturnType<typeof syntaxTree>["topNode"]) => void
    readonly onRunShortcut: () => void
    readonly onDiagnosticsChange?: (diagnostics: readonly TsDiagnostic[]) => void
    readonly jumpToOffset?: CodeEditorJumpTarget | null
    readonly ariaLabel?: string
}

export default function CodeEditor({
    value,
    filename = "bot.ts",
    wordWrap = false,
    runtimeErrorLine = null,
    lit = null,
    onChange,
    onRunShortcut,
    onDiagnosticsChange,
    jumpToOffset,
    ariaLabel = "Fluxerly SDK code editor",
}: CodeEditorProps) {
    const hostRef = useRef<HTMLDivElement>(null)
    const viewRef = useRef<EditorView | null>(null)
    const wrapCompartmentRef = useRef<Compartment>(new Compartment())
    const [mounted, setMounted] = useState(false)
    const onChangeRef = useRef(onChange)
    const onRunRef = useRef(onRunShortcut)
    const onDiagnosticsRef = useRef(onDiagnosticsChange)
    const filenameRef = useRef(filename)
    const lastSyncedFileRef = useRef(filename)
    const lastEmittedValueRef = useRef(value)
    const valueRef = useRef(value)
    const wordWrapRef = useRef(wordWrap)
    const runtimeErrorLineRef = useRef(runtimeErrorLine)
    onChangeRef.current = onChange
    onRunRef.current = onRunShortcut
    onDiagnosticsRef.current = onDiagnosticsChange
    filenameRef.current = filename
    valueRef.current = value
    wordWrapRef.current = wordWrap
    runtimeErrorLineRef.current = runtimeErrorLine

    useEffect(() => {
        const host = hostRef.current
        if (!host) return

        const completionSource = async (context: CompletionContext): Promise<CompletionResult | null> => {
            const docText = context.state.doc.toString()
            const currentFile = filenameRef.current
            const charBefore = context.pos > 0 ? context.state.sliceDoc(context.pos - 1, context.pos) : ""
            const isTriggerChar = charBefore === "." || charBefore === '"' || charBefore === "'" || charBefore === "/"
            const word = context.matchBefore(/[A-Za-z0-9_$]+/)
            const inImport = /(?:from|import)\s*\(?\s*["'][^"']*$/.test(
                context.state.sliceDoc(Math.max(0, context.pos - 80), context.pos),
            )

            if (!context.explicit && !isTriggerChar && !inImport && (!word || word.from === word.to)) {
                return null
            }

            if (playgroundTsClient.isReady()) {
                const triggerCharacter = isTriggerChar ? charBefore : undefined
                const response = await playgroundTsClient.complete(
                    currentFile,
                    docText,
                    context.pos,
                    triggerCharacter,
                    context.explicit,
                )
                if (context.aborted) return null
                if (!response || response.items.length === 0) return null

                const detailCache = new Map<string, Promise<TsCompletionDetails | null>>()
                const offset = context.pos
                const responseFrom = response.from
                const initialLowerPrefix = docText.slice(response.from, response.to).toLowerCase()
                const options: Completion[] = response.items.map((item, idx) => {
                    const insert = item.insertText ?? item.label
                    const apply: Completion["apply"] =
                        item.replaceFrom !== undefined && item.replaceTo !== undefined
                            ? (view, _completion, from, to) => {
                                  const prefixShift = Math.max(0, responseFrom - item.replaceFrom!)
                                  const replaceFrom = Math.max(0, Math.min(from - prefixShift, view.state.doc.length))
                                  const replaceTo = Math.max(replaceFrom, Math.min(to, view.state.doc.length))
                                  view.dispatch({
                                      changes: { from: replaceFrom, to: replaceTo, insert },
                                      selection: { anchor: replaceFrom + insert.length },
                                  })
                              }
                            : insert

                    return {
                        label: item.label,
                        type: item.kind,
                        detail: item.detail,
                        apply,
                        // Preserve TypeScript's exact relevance ordering inside CodeMirror's scorer
                        boost: item.isRecommended ? 50 - idx * 0.1 : 20 - idx * 0.1,
                        info: item.detail
                            ? undefined
                            : () => {
                                  const key = `${item.label}\0${item.source ?? ""}`
                                  let pending = detailCache.get(key)
                                  if (!pending) {
                                      pending = playgroundTsClient.completionDetails(currentFile, offset, item.label, item.source)
                                      detailCache.set(key, pending)
                                  }
                                  return pending.then((details) => {
                                      if (!details) {
                                          if (detailCache.get(key) === pending) detailCache.delete(key)
                                          return null
                                      }
                                      if (!details.display && !details.documentation) return null
                                      return buildInfoNode(details.display, details.documentation, details.tags)
                                  })
                              },
                    }
                })

                return {
                    from: response.from,
                    to: response.to,
                    options,
                    filter: !inImport,
                    validFor:
                        !response.isIncomplete && !inImport
                            ? (text) =>
                                  /^[A-Za-z0-9_$]*$/.test(text) &&
                                  (!initialLowerPrefix || text.toLowerCase().includes(initialLowerPrefix))
                            : undefined,
                }
            }

            // Worker is still warming up: start it now and return instant local + curated Fluxerly completions
            void playgroundTsClient.ensureStarted(currentFile, docText)
            const fallbackWord = context.matchBefore(/[A-Za-z_][A-Za-z0-9_.]*/)
            if (!fallbackWord || (fallbackWord.from === fallbackWord.to && !context.explicit)) return null
            return {
                from: fallbackWord.from,
                options: [...fallbackCompletions, ...collectDocumentIdentifiers(docText, fallbackWord.text)],
            }
        }

        const hoverSource = async (view: EditorView, pos: number): Promise<Tooltip | null> => {
            const docBefore = view.state.doc
            const docLen = docBefore.length
            const diagnostics = view.state.field(tsDiagnosticsListField)
            const overlapping = diagnostics.filter((diag) => {
                const span = diagnosticSpan(diag, docLen)
                return span !== null && pos >= span[0] && pos <= span[1]
            })

            const docText = docBefore.toString()
            const currentFile = filenameRef.current
            const quickInfo = playgroundTsClient.isReady()
                ? await playgroundTsClient.hover(currentFile, docText, pos)
                : (void playgroundTsClient.ensureStarted(currentFile, docText), null)

            if (view.state.doc !== docBefore || filenameRef.current !== currentFile) return null
            if (overlapping.length === 0 && (!quickInfo || (!quickInfo.display && !quickInfo.documentation))) {
                return null
            }

            const maxLen = view.state.doc.length
            const firstDiagSpan = overlapping.length > 0 ? diagnosticSpan(overlapping[0]!, maxLen) : null
            const rawFrom = quickInfo ? quickInfo.from : (firstDiagSpan?.[0] ?? 0)
            const rawTo = quickInfo ? quickInfo.to : (firstDiagSpan?.[1] ?? rawFrom)
            const from = Math.max(0, Math.min(rawFrom, maxLen))
            const to = Math.max(from, Math.min(rawTo, maxLen))

            return {
                pos: from,
                end: to,
                above: true,
                create: () => ({
                    dom: buildDiagnosticHoverNode(overlapping, quickInfo),
                }),
            }
        }

        // WCAG 2.1.2: Escape releases Tab indentation so the next Tab or Shift+Tab moves focus out of the editor
        let tabReleased = false
        const wrapCompartment = wrapCompartmentRef.current

        const state = EditorState.create({
            doc: valueRef.current,
            extensions: [
                tsDiagnosticsListField,
                runtimeErrorLineField,
                diagnosticGutterField,
                gutter({
                    class: "cm-diag-gutter",
                    markers: (view) => view.state.field(diagnosticGutterField),
                    initialSpacer: () => spacerGutterMarker,
                }),
                lineNumbers(),
                highlightActiveLineGutter(),
                highlightActiveLine(),
                history(),
                indentOnInput(),
                bracketMatching(),
                closeBrackets(),
                javascript({ typescript: true }),
                syntaxHighlighting(fluxerlyHighlight),
                fluxerlyEditorTheme,
                wrapCompartment.of(wordWrapRef.current ? EditorView.lineWrapping : []),
                tsDiagnosticDecorationsField,
                litLinesField,
                tooltips({ parent: document.body }),
                autocompletion({
                    override: [completionSource],
                    activateOnTyping: true,
                    maxRenderedOptions: 40,
                    closeOnBlur: true,
                }),
                hoverTooltip(hoverSource, { hoverTime: 180 }),
                placeholder("Write @neontechspace/fluxerly TypeScript, JavaScript or Effect code"),
                EditorView.contentAttributes.of({
                    "aria-label": ariaLabel,
                    "aria-description": "Press Escape then Tab to move focus out of the editor",
                }),
                EditorView.domEventHandlers({
                    focus: () => {
                        tabReleased = false
                        void playgroundTsClient.ensureStarted(filenameRef.current, viewRef.current?.state.doc.toString() ?? valueRef.current)
                        return false
                    },
                    blur: () => {
                        tabReleased = false
                        return false
                    },
                    pointerdown: () => {
                        tabReleased = false
                        return false
                    },
                    keydown: (event) => {
                        if (
                            tabReleased &&
                            event.key !== "Tab" &&
                            event.key !== "Escape" &&
                            event.key !== "Shift" &&
                            event.key !== "Control" &&
                            event.key !== "Alt" &&
                            event.key !== "Meta"
                        ) {
                            tabReleased = false
                        }
                        return false
                    },
                }),
                keymap.of([
                    {
                        key: "Mod-Enter",
                        run: () => {
                            onRunRef.current()
                            return true
                        },
                    },
                    {
                        key: "Mod-s",
                        run: () => {
                            onRunRef.current()
                            return true
                        },
                    },
                    {
                        key: "Escape",
                        run: (view) => {
                            if (completionStatus(view.state) !== null) return false
                            tabReleased = true
                            return true
                        },
                    },
                    {
                        key: "Tab",
                        run: (view) => {
                            if (tabReleased) {
                                tabReleased = false
                                return false
                            }
                            return indentWithTab.run ? indentWithTab.run(view) : false
                        },
                        shift: (view) => {
                            if (tabReleased) {
                                tabReleased = false
                                return false
                            }
                            return indentWithTab.shift ? indentWithTab.shift(view) : false
                        },
                    },
                    ...closeBracketsKeymap,
                    ...defaultKeymap,
                    ...historyKeymap,
                ]),
                EditorView.updateListener.of((update) => {
                    if (update.docChanged) {
                        tabReleased = false
                        const nextText = update.state.doc.toString()
                        lastEmittedValueRef.current = nextText
                        const tree = syntaxTree(update.state)
                        onChangeRef.current(nextText, tree.length === update.state.doc.length ? tree.topNode : undefined)
                        playgroundTsClient.updateDocument(filenameRef.current, nextText, false)
                    }
                }),
            ],
        })

        const view = new EditorView({ state, parent: host })
        viewRef.current = view
        if (runtimeErrorLineRef.current !== null) {
            view.dispatch({ effects: setRuntimeErrorLineEffect.of(runtimeErrorLineRef.current) })
        }
        setMounted(true)

        const unsubscribeDiagnostics = playgroundTsClient.subscribeDiagnostics((diagFile, _version, diagnostics) => {
            if (diagFile !== filenameRef.current) return
            const activeView = viewRef.current
            if (!activeView) return
            activeView.dispatch({ effects: setTsDiagnosticsEffect.of(diagnostics) })
            onDiagnosticsRef.current?.(diagnostics)
        })

        // Warm up the TypeScript worker on first real editor interaction so passive page loads
        // and crawlers skip downloading the 5+ MB compiler and type bundle
        const warmUp = new AbortController()
        const kickOff = () => {
            warmUp.abort()
            void playgroundTsClient.ensureStarted(filenameRef.current, viewRef.current?.state.doc.toString() ?? valueRef.current)
        }
        for (const kind of ["pointerenter", "pointerdown", "focusin", "keydown"] as const) {
            host.addEventListener(kind, kickOff, { once: true, passive: true, signal: warmUp.signal })
        }

        return () => {
            unsubscribeDiagnostics()
            warmUp.abort()
            view.destroy()
            viewRef.current = null
            setMounted(false)
        }
    }, [ariaLabel])

    // Sync word wrapping cleanly via CodeMirror Compartment
    useEffect(() => {
        const view = viewRef.current
        if (!view) return
        view.dispatch({
            effects: wrapCompartmentRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
        })
    }, [wordWrap])

    // Sync runtime / compile error line into the diagnostic gutter
    useEffect(() => {
        const view = viewRef.current
        if (!view) return
        view.dispatch({
            effects: setRuntimeErrorLineEffect.of(runtimeErrorLine),
        })
    }, [runtimeErrorLine])

    // Light the lines that answer a message, and bring them into view unless someone is typing there. Only the editor's own
    // scroll moves, CodeMirror's scrollIntoView would move the page with it
    useEffect(() => {
        const view = viewRef.current
        if (!view) return
        view.dispatch({ effects: setLitEffect.of(lit) })
        const { scrollDOM } = view
        if (!lit || lit.to > view.state.doc.length || view.hasFocus || scrollDOM.clientHeight === 0) return
        const { top } = view.lineBlockAt(lit.from)
        if (top >= scrollDOM.scrollTop && top < scrollDOM.scrollTop + scrollDOM.clientHeight - 120) return
        scrollDOM.scrollTo({ top: Math.max(0, top - 60), behavior: lit.argument || document.documentElement.hasAttribute("data-still") ? "instant" : "smooth" })
    }, [lit])

    // Sync external value or filename changes (preset switches, reset, shared URL load) without bypassing typing debounce
    useEffect(() => {
        const view = viewRef.current
        if (!view) return
        const fileChanged = filename !== lastSyncedFileRef.current
        lastSyncedFileRef.current = filename
        if (!fileChanged && value === lastEmittedValueRef.current) return
        const current = view.state.doc.toString()
        lastEmittedValueRef.current = value
        if (current !== value) {
            view.dispatch({
                changes: { from: 0, to: current.length, insert: value },
                selection: { anchor: 0 },
                effects: setTsDiagnosticsEffect.of([]),
            })
            view.scrollDOM.scrollTo(0, 0)
            onDiagnosticsRef.current?.([])
            playgroundTsClient.updateDocument(filename, value, true)
        } else if (fileChanged) {
            playgroundTsClient.updateDocument(filename, value, true)
        }
    }, [value, filename])

    // Jump to an exact [from, to] span or 1-based line:col and center it in view
    useEffect(() => {
        if (!jumpToOffset) return
        const view = viewRef.current
        if (!view) return
        const doc = view.state.doc
        let from: number
        let to: number
        if (jumpToOffset.line !== undefined) {
            const lineNumber = Math.max(1, Math.min(jumpToOffset.line, doc.lines))
            const lineObj = doc.line(lineNumber)
            const colOffset = jumpToOffset.column !== undefined ? Math.max(0, Math.min(jumpToOffset.column - 1, lineObj.length)) : 0
            from = lineObj.from + colOffset
            to = from
        } else {
            from = Math.max(0, Math.min(jumpToOffset.offset ?? 0, doc.length))
            to = jumpToOffset.to !== undefined ? Math.max(from, Math.min(jumpToOffset.to, doc.length)) : from
        }
        view.focus()
        view.dispatch({
            selection: to > from ? { anchor: from, head: to } : { anchor: from },
            effects: EditorView.scrollIntoView(from, { y: "center" }),
        })
    }, [jumpToOffset])

    return (
        <div className="pg-cm-wrap">
            {!mounted && (
                <pre className="pg-ssr-code" aria-hidden="true">
                    <code>{value}</code>
                </pre>
            )}
            <div ref={hostRef} className="pg-cm-host" />
        </div>
    )
}
