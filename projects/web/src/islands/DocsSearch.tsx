import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react"
import { MagnifyingGlassIcon, XIcon } from "../lib/icons"
import { answer as answerQuery, pagefindOptions, searchable, warmIndex, type Answer, type HeadingCounts, type Hit, type PagefindApi, type PagefindModule, type SearchHitKind, type SearchWords } from "../lib/docs-search"
import { composing, EnterIntent } from "../lib/search-enter"

// Each published version has its own index, beside its own pages
const docsBase = import.meta.env.PUBLIC_DOCS_BASE as string | undefined
const indexPath = `${docsBase || "/"}pagefind/`

// Pagefind logs a failed index chunk download and then answers as if its words were missing. Counting those failures
// tells an empty answer from a broken one, but only on the page, as a request from a web worker can't be seen
let failedChunks = 0
let watching = false
function watchChunks() {
    if (watching) return
    watching = true
    const chunks = `${indexPath}index/`
    const send = window.fetch.bind(window)
    window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const chunk = new URL(url, window.location.href).pathname.startsWith(chunks)
        try {
            const response = await send(input, init)
            if (chunk && !response.ok) failedChunks += 1
            return response
        } catch (error) {
            if (chunk) failedChunks += 1
            throw error
        }
    }
}

// Pagefind's module, imported once. A runtime path, so the bundler leaves it alone. It exists only in the built site. A
// browser can remember a failed import for good, so each further try asks for a new address
let pagefindModule: Promise<PagefindModule> | undefined
let imports = 0
function importPagefind() {
    if (pagefindModule) return pagefindModule
    const loading: Promise<PagefindModule> = import(/* @vite-ignore */ `${indexPath}pagefind.js${imports ? `?try=${imports}` : ""}`)
    imports += 1
    pagefindModule = loading
    loading.catch(() => {
        if (pagefindModule === loading) pagefindModule = undefined
    })
    return loading
}

// One copy of the index, opened on demand. `onPage` searches without a web worker. Once forgotten, the next use opens a
// new copy, which asks again for every request that failed. Pagefind keeps a failed one and would never ask again
function indexCopy(onPage: boolean) {
    let opened: Promise<PagefindApi> | undefined
    let forgotten = false
    const load = () => {
        if (opened && !forgotten) return opened
        if (onPage) watchChunks()
        const previous = opened
        forgotten = false
        const loading = importPagefind().then(async (pagefind) => {
            await previous?.then((api) => api.destroy()).catch(() => {})
            const api = pagefind.createInstance({ ...pagefindOptions, ...(onPage ? { noWorker: true } : {}), ...(docsBase ? { baseUrl: docsBase } : {}) })
            await api.init()
            return api
        })
        opened = loading
        loading.catch(() => {
            if (opened === loading) opened = undefined
        })
        return loading
    }
    return {
        load,
        forget() {
            forgotten = true
        },
        close() {
            forgotten = true
            const previous = opened
            opened = undefined
            previous?.then((api) => api.destroy()).catch(() => {})
        },
    }
}

// Session cache of completed answers, keyed by mode and trimmed query, cleared whenever the search copy resets
const answerCacheLimit = 64
const answerCache = new Map<string, Answer>()
export const searchIntentKey = (text: string, typed: boolean) => `${typed ? "1" : "0"}\0${text}`
function rememberAnswer(key: string, value: Answer) {
    answerCache.delete(key)
    answerCache.set(key, value)
    while (answerCache.size > answerCacheLimit) answerCache.delete(answerCache.keys().next().value!)
}

// Searching runs in Pagefind's web worker, so typing never waits for it. An empty answer is asked again of a copy on
// the page, where a failed download shows, and only then does the page do that work
const searcher = indexCopy(false)
const checker = indexCopy(true)
const loadPagefind = () => {
    const loading = searcher.load()
    loading.then((api) => warmIndex(api), () => {})
    return loading
}
const reopenPagefind = () => {
    answerCache.clear()
    searcher.forget()
    checker.close()
    return loadPagefind()
}

// Downloads a metadata file once per session, deduplicating in-flight requests and retrying after transient failures
function onceLoader<T>(load: () => Promise<T>): () => Promise<T> {
    let inflight: Promise<T> | undefined
    return () => {
        if (inflight) return inflight
        const loading = load()
        inflight = loading
        loading.catch(() => {
            if (inflight === loading) inflight = undefined
        })
        return loading
    }
}

// The words the docs use and the real words close to them, for reading a mistyped word and weighing rare words
const loadWords = onceLoader(() =>
    fetch(`${indexPath}words.json`).then((response) => {
        if (!response.ok) throw new Error(`The search word list answered ${response.status}`)
        return response.json() as Promise<SearchWords>
    }),
)

// Page count and shared heading counts, deduplicated in flight and retried after transient errors
const loadPageCount = onceLoader(() =>
    fetch(`${indexPath}pagefind-entry.json`).then(async (entry) => {
        if (!entry.ok) throw new Error(`The search index answered ${entry.status}`)
        const { languages } = (await entry.json()) as { languages: Record<string, { page_count: number }> }
        return Object.values(languages).reduce((total, language) => total + language.page_count, 0)
    }),
)

const loadHeadings = onceLoader(() =>
    fetch(`${indexPath}headings.json`).then((response) => {
        if (!response.ok) throw new Error(`The shared headings answered ${response.status}`)
        return response.json() as Promise<HeadingCounts>
    }),
)

const copies = {
    searcher: searcher.load,
    checker: checker.load,
    async reachIndex() {
        const entry = await fetch(`${indexPath}pagefind-entry.json`, { cache: "no-store" })
        if (!entry.ok) throw new Error(`The search index answered ${entry.status}`)
    },
    failedChunks: () => failedChunks,
    forgetSearcher: () => {
        answerCache.clear()
        searcher.forget()
    },
    forgetChecker: () => checker.close(),
    words: loadWords,
    pageCount: loadPageCount,
    headings: loadHeadings,
}
const answer = (text: string, isStale: () => boolean, asTyped: boolean) => answerQuery(text, isStale, copies, asTyped)

// A query as the note shows it: 32 characters of it, with … where it goes on. They start a few characters before the
// first one that differs from the query as typed, so a corrected word late in a pasted log line stays in view
const noteLength = 32
function brief(text: string, typed = text) {
    if (text.length <= noteLength) return text
    let differs = 0
    while (differs < text.length && text[differs] === typed[differs]) differs++
    const start = differs === text.length ? 0 : Math.min(Math.max(0, differs - 8), text.length - (noteLength - 1))
    const room = noteLength - (start ? 1 : 0)
    const end = start + room >= text.length ? text.length : start + room - 1
    return `${start ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`
}

// A note button's spoken name: Its visible label first, then the whole query when the label shows only part of it
const spoken = (label: string, query: string) => (label.includes(query) ? undefined : `${label}, ${query}`)

// Topic button labels stay in Title Case while topic queries stay lowercase so search ranks guides ahead of API symbols
const quickPicks = [
    { label: "Quick Start", query: "quick start" },
    { label: "Commands", query: "commands" },
    { label: "Messages", query: "messages" },
    { label: "Rate Limits", query: "rate limits" },
] as const

// What kind of page a result is, as Phosphor's book, code and warning marks, and the return key on the chosen result
const marks: Readonly<Record<SearchHitKind, string>> = {
    guide: "M232,48H160a40,40,0,0,0-32,16A40,40,0,0,0,96,48H24a8,8,0,0,0-8,8V200a8,8,0,0,0,8,8H96a24,24,0,0,1,24,24,8,8,0,0,0,16,0,24,24,0,0,1,24-24h72a8,8,0,0,0,8-8V56A8,8,0,0,0,232,48ZM96,192H32V64H96a24,24,0,0,1,24,24V200A39.81,39.81,0,0,0,96,192Zm128,0H160a39.81,39.81,0,0,0-24,8V88a24,24,0,0,1,24-24h64Z",
    reference: "M69.12,94.15,28.5,128l40.62,33.85a8,8,0,1,1-10.24,12.29l-48-40a8,8,0,0,1,0-12.29l48-40a8,8,0,0,1,10.24,12.3Zm176,27.7-48-40a8,8,0,1,0-10.24,12.3L227.5,128l-40.62,33.85a8,8,0,1,0,10.24,12.29l48-40a8,8,0,0,0,0-12.29ZM162.73,32.48a8,8,0,0,0-10.25,4.79l-64,176a8,8,0,0,0,4.79,10.26A8.14,8.14,0,0,0,96,224a8,8,0,0,0,7.52-5.27l64-176A8,8,0,0,0,162.73,32.48Z",
    codes: "M236.8,188.09,149.35,36.22a24.76,24.76,0,0,0-42.7,0L19.2,188.09a23.51,23.51,0,0,0,0,23.72A24.35,24.35,0,0,0,40.55,224h174.9a24.35,24.35,0,0,0,21.33-12.19A23.51,23.51,0,0,0,236.8,188.09ZM222.93,203.8a8.5,8.5,0,0,1-7.48,4.2H40.55a8.5,8.5,0,0,1-7.48-4.2,7.59,7.59,0,0,1,0-7.72L120.52,44.21a8.75,8.75,0,0,1,15,0l87.45,151.87A7.59,7.59,0,0,1,222.93,203.8ZM120,144V104a8,8,0,0,1,16,0v40a8,8,0,0,1-16,0Zm20,36a12,12,0,1,1-12-12A12,12,0,0,1,140,180Z",
}
const enterMark = "M184,104v32a8,8,0,0,1-8,8H99.31l10.35,10.34a8,8,0,0,1-11.32,11.32l-24-24a8,8,0,0,1,0-11.32l24-24a8,8,0,0,1,11.32,11.32L99.31,128H168V104a8,8,0,0,1,16,0Zm48-48V200a16,16,0,0,1-16,16H40a16,16,0,0,1-16-16V56A16,16,0,0,1,40,40H216A16,16,0,0,1,232,56Zm-16,144V56H40V200H216Z"
const Mark = ({ path, className }: { readonly path: string; readonly className: string }) => (
    <svg className={className} viewBox="0 0 256 256" aria-hidden="true" focusable="false">
        <path d={path} />
    </svg>
)
const kindOf = (hit: Pick<Hit, "kind" | "group">): SearchHitKind =>
    hit.kind ?? (hit.group === "API reference" ? "reference" : hit.group === "Error and log codes" ? "codes" : "guide")

// The pages this browser opened last, newest first and without the one on screen. Their names come from the course in the sidebar,
// which holds every page there is, so a page that is gone is not offered
interface Recent {
    readonly url: string
    readonly title: string
    readonly part: string
    readonly kind: SearchHitKind
}
const recentLimit = 4
function recentPages(): Recent[] {
    let visited: unknown = []
    try {
        visited = JSON.parse(window.localStorage.getItem("fluxerly.visited.v1") ?? "[]")
    } catch {
        // Storage is blocked, so nothing was remembered
    }
    if (!Array.isArray(visited)) return []
    const links = new Map([...document.querySelectorAll<HTMLAnchorElement>("a[data-course-link]")].map((link) => [link.pathname, link]))
    return [...new Set(visited as string[])]
        .reverse()
        .flatMap((path): Recent[] => {
            const link = links.get(path)
            if (!link || path === window.location.pathname) return []
            const part = link.closest("details")?.querySelector(".station-title")?.textContent ?? ""
            const reference = link.closest<HTMLElement>("[data-part]")?.dataset.part === "reference"
            return [{ url: path, title: (link.textContent ?? "").trim(), part, kind: path.endsWith("/codes/") ? "codes" : reference ? "reference" : "guide" }]
        })
        .slice(0, recentLimit)
}

interface SearchResultsProps {
    readonly listId: string
    readonly hits: readonly Hit[]
    readonly active: number
    readonly onHitPointerMove?: (event: PointerEvent<HTMLLIElement>, index: number) => void
    readonly onHitClick: (event: MouseEvent<HTMLAnchorElement>, url: string) => void
}

export function SearchResults({ listId, hits, active, onHitPointerMove, onHitClick }: SearchResultsProps) {
    return (
        <ul className="search-results" id={listId} role="listbox" aria-label="Results">
            {hits.map((hit, index) => {
                const selected = index === active
                return (
                    <li
                        key={hit.url}
                        role="none"
                        onPointerMove={onHitPointerMove ? (event) => onHitPointerMove(event, index) : undefined}
                    >
                        <a
                            id={`${listId}-${index}`}
                            role="option"
                            aria-selected={selected}
                            href={hit.url}
                            tabIndex={-1}
                            data-kind={kindOf(hit)}
                            onClick={(event) => onHitClick(event, hit.url)}
                        >
                            <Mark className="search-hit-mark" path={marks[kindOf(hit)]} />
                            <span className="search-hit-words">
                            <span className="search-hit-head">
                                <span className="search-hit-title">
                                    {hit.title}
                                    {hit.section && <span className="search-hit-section"> › {hit.section}</span>}
                                </span>
                                {hit.group && (
                                    <span
                                        className="search-hit-group"
                                        data-group={hit.group}
                                        data-kind={kindOf(hit)}
                                    >
                                        {hit.group}
                                    </span>
                                )}
                            </span>
                            {/* The page text as Pagefind escaped it, with the matched words marked */}
                            <span className="search-hit-excerpt" dangerouslySetInnerHTML={{ __html: hit.excerpt }} />
                            </span>
                            <Mark className="search-hit-enter" path={enterMark} />
                        </a>
                    </li>
                )
            })}
        </ul>
    )
}

export default function DocsSearch() {
    const dialog = useRef<HTMLDialogElement>(null)
    const input = useRef<HTMLInputElement>(null)
    const backdropDownRef = useRef(false)
    const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
    const [query, setQuery] = useState("")
    const [hits, setHits] = useState<Hit[]>([])
    // How search read the answered query: A typo it corrected or a correction it only suggests
    const [reading, setReading] = useState<Omit<Answer, "hits">>({})
    // The query the reader asked to search as typed, without correcting it
    const [asTyped, setAsTyped] = useState("")
    // The query the shown results answer and whether it was searched as typed. Until the newest query and mode are
    // answered, no result is not yet nothing found and Enter waits for the fresh hits
    const [answered, setAnswered] = useState("")
    const [answeredTyped, setAnsweredTyped] = useState(false)
    const [active, setActive] = useState(0)
    const [state, setState] = useState<"idle" | "loading" | "ready" | "unavailable">("idle")
    const [mac, setMac] = useState(false)
    // Before the first letter: the pages read last, and which of them the keyboard is on
    const [recent, setRecent] = useState<readonly Recent[]>([])
    const [activeRecent, setActiveRecent] = useState(-1)
    const listId = useId()
    // Enter pressed before the query's results arrived opens the first of them when they do
    const [enter] = useState(() => new EnterIntent())
    // Tracks the newest delivered answer synchronously so Enter pressed between setState and React's commit never drops
    const latestRef = useRef<{ key: string; hits: Hit[] }>({ key: "", hits: [] })
    const startGenRef = useRef(0)
    const mountedRef = useRef(true)

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
        }
    }, [])

    const start = (loading: Promise<PagefindApi>) => {
        const gen = ++startGenRef.current
        setState("loading")
        loading.then(
            () => {
                if (mountedRef.current && startGenRef.current === gen) setState("ready")
            },
            (error) => {
                console.error("Search could not load:", error)
                if (mountedRef.current && startGenRef.current === gen) setState("unavailable")
            },
        )
    }

    // The index comes as soon as the reader reaches for search, so it is there for the first letter
    const warm = () => {
        if (state === "idle") start(loadPagefind())
    }

    const open = () => {
        if (!dialog.current || dialog.current.open) return
        lastPointerRef.current = null
        setRecent(recentPages())
        setActiveRecent(-1)
        // Dismiss any active first-visit spotlight synchronously first so the dialog remembers the original focus target
        window.dispatchEvent(new Event("fluxerly:dismiss-tour"))
        dialog.current.showModal()
        input.current?.select()
        if (state === "idle") start(loadPagefind())
        else if (state === "unavailable") start(reopenPagefind())
    }

    const openRef = useRef(open)
    openRef.current = open

    const retry = () => {
        input.current?.focus()
        start(reopenPagefind())
    }

    useEffect(() => {
        setMac(/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent))
    }, [])

    // docs-sheet.js opens the plain dialog when search is asked for before this script has run. What was typed until now is searched
    useEffect(() => {
        const box = dialog.current
        if (!box?.setAttribute) return
        box.setAttribute("data-ready", "")
        if (box.open) {
            setRecent(recentPages())
            start(loadPagefind())
            if (input.current?.value) setQuery(input.current.value)
        }
        const onAsk = (event: Event) => {
            openRef.current()
            const asked = (event as CustomEvent<string>).detail
            if (asked) searchForRef.current(asked, false)
        }
        window.addEventListener("fluxerly:search", onAsk)
        return () => window.removeEventListener("fluxerly:search", onAsk)
    }, [])

    useEffect(() => {
        const onKey = (event: globalThis.KeyboardEvent) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
                event.preventDefault()
                if (dialog.current?.open) dialog.current.close()
                else openRef.current()
            }
        }
        const onHash = () => dialog.current?.close()
        window.addEventListener("keydown", onKey)
        window.addEventListener("hashchange", onHash)
        return () => {
            window.removeEventListener("keydown", onKey)
            window.removeEventListener("hashchange", onHash)
        }
    }, [])

    const samePage = (url: string) => {
        const target = new URL(url, window.location.href)
        return target.origin === window.location.origin && target.pathname === window.location.pathname
    }

    const go = (hit: Hit | undefined) => {
        if (!hit) return
        if (samePage(hit.url)) dialog.current?.close()
        window.location.assign(hit.url)
    }

    const onHitClick = (event: MouseEvent<HTMLAnchorElement>, url: string) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
        if (samePage(url)) dialog.current?.close()
    }

    const clearQuery = () => {
        enter.clear()
        latestRef.current = { key: "", hits: [] }
        setQuery("")
        setAsTyped("")
        setHits([])
        setReading({})
        setAnswered("")
        setAnsweredTyped(false)
        input.current?.focus()
    }

    const trimmed = query.trim()
    const wantTyped = trimmed !== "" && trimmed === asTyped
    const currentKey = searchIntentKey(trimmed, wantTyped)
    const upToDate = answered === trimmed && answeredTyped === wantTyped

    useEffect(() => {
        if (state !== "ready") return
        // One letter matches the start of almost every page, so a search waits for a second one
        if (!searchable(trimmed)) {
            latestRef.current = { key: "", hits: [] }
            setHits([])
            setReading({})
            // Cleared results answer no query. The same query typed again then waits for its own answer, so Enter opens its
            // first result once it arrives, and nothing found never shows before it does
            setAnswered("")
            setAnsweredTyped(false)
            return
        }
        const key = searchIntentKey(trimmed, wantTyped)
        const applyAnswer = (next: Answer) => {
            if (!next.degraded) rememberAnswer(key, next)
            latestRef.current = { key, hits: next.hits }
            setHits(next.hits)
            setReading({ readAs: next.readAs, suggestion: next.suggestion })
            setAnswered(trimmed)
            setAnsweredTyped(wantTyped)
            setActive(0)
            go(enter.arrive(key, next.hits))
        }
        const cached = answerCache.get(key)
        if (cached) {
            applyAnswer(cached)
            return
        }
        let stale = false
        answer(trimmed, () => stale, wantTyped).then(
            (next) => {
                if (!next || stale) return
                applyAnswer(next)
            },
            (error) => {
                if (stale) return
                enter.clear()
                latestRef.current = { key: "", hits: [] }
                console.error("Search failed:", error)
                setHits([])
                setReading({})
                setAnswered("")
                setAnsweredTyped(false)
                setState("unavailable")
            },
        )
        return () => {
            stale = true
        }
    }, [trimmed, state, wantTyped])

    // Searches again for a query the reader picks from the note, as typed or as suggested
    const searchFor = (text: string, typed: boolean) => {
        enter.clear()
        const nextTrimmed = text.trim()
        setAsTyped(typed ? nextTrimmed : "")
        setQuery(text)
        if (nextTrimmed === answered && typed !== answeredTyped) {
            latestRef.current = { key: "", hits: [] }
            setAnswered("")
            setAnsweredTyped(false)
        }
        input.current?.focus()
    }

    const searchForRef = useRef(searchFor)
    searchForRef.current = searchFor

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (composing(event.nativeEvent)) return
        // A search field's own Escape would only clear the query. Escape leaves search, as the Esc button does
        if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            dialog.current?.close()
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault()
            const step = event.key === "ArrowDown" ? 1 : -1
            if (!trimmed && recent.length) {
                setActiveRecent((now) => (now < 0 ? (step > 0 ? 0 : recent.length - 1) : (now + step + recent.length) % recent.length))
                return
            }
            if (!hits.length) return
            lastPointerRef.current = null
            const next = (active + step + hits.length) % hits.length
            setActive(next)
            document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" })
        } else if (event.key === "Enter") {
            event.preventDefault()
            if (!trimmed) {
                const page = recent[activeRecent]
                if (page) window.location.assign(page.url)
                return
            }
            const latest = latestRef.current
            const delivered = latest.key === currentKey
            go(enter.press(currentKey, latest.key, delivered ? latest.hits : hits, delivered && upToDate ? active : 0))
        }
    }

    const onDialogKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
        if (event.key !== "Escape" || composing(event.nativeEvent)) return
        event.preventDefault()
        event.stopPropagation()
        dialog.current?.close()
    }

    const searching = state === "loading" || (state === "ready" && searchable(trimmed) && !upToDate)
    const message =
        state === "unavailable"
            ? "Search could not load. Check the connection and try again"
            : state === "loading"
              ? "Opening the index"
              : trimmed && !searchable(trimmed)
                ? "Type at least 2 characters to search"
                : searchable(trimmed) && upToDate && !hits.length && !reading.suggestion
                  ? `Nothing found for “${trimmed}”`
                  : ""
    // The note above the results, where a phone's keyboard does not hide it: A corrected typo with a way back to the
    // query as typed, or a correction search only suggests
    const shown = upToDate && state === "ready"
    // The query as read stands out from the muted note, so a one-letter correction is not missed. A long query, such as a
    // pasted log line, shows only part of it, so the note stays short and the first result stays in view on a phone. Each
    // button's spoken name also holds the whole query it searches
    const again = `Search “${brief(answered)}”`
    const offered = reading.suggestion && `Search “${brief(reading.suggestion, answered)}”`
    const note = shown && reading.readAs ? (
        <p className="search-note">
            <span>
                Results for “<strong>{brief(reading.readAs, answered)}</strong>”
            </span>
            <button className="search-again" type="button" aria-label={spoken(again, answered)} onClick={() => searchFor(answered, true)}>
                {again}
            </button>
        </p>
    ) : shown && reading.suggestion ? (
        <p className="search-note">
            <span>
                {hits.length ? "" : `Nothing found for “${brief(answered)}”. `}Did you mean “<strong>{brief(reading.suggestion, answered)}</strong>”?
            </span>
            <button className="search-again" type="button" aria-label={spoken(offered!, reading.suggestion)} onClick={() => searchFor(reading.suggestion!, false)}>
                {offered}
            </button>
        </p>
    ) : null

    return (
        <>
            <button className="search-open" type="button" onClick={open} onPointerEnter={warm} onFocus={warm} aria-haspopup="dialog">
                <MagnifyingGlassIcon size={19} aria-hidden="true" />
                <span className="search-open-label">Search the Docs</span>
                <kbd>{mac ? "⌘ K" : "Ctrl K"}</kbd>
            </button>
            <dialog
                ref={dialog}
                className="search-dialog"
                aria-label="Search the Docs"
                onKeyDown={onDialogKeyDown}
                onCancel={(event) => {
                    event.preventDefault()
                    dialog.current?.close()
                }}
                onClose={() => {
                    enter.clear()
                    backdropDownRef.current = false
                }}
                onPointerDown={(event) => {
                    backdropDownRef.current = event.target === dialog.current
                }}
                onClick={(event) => {
                    if (backdropDownRef.current && event.target === dialog.current) dialog.current.close()
                    backdropDownRef.current = false
                }}
            >
                <div className="search-surface">
                    <div className="search-field">
                        <MagnifyingGlassIcon size={21} aria-hidden="true" />
                        <input
                            ref={input}
                            type="search"
                            placeholder="Search the Docs"
                            aria-label="Search guides and reference"
                            value={query}
                            onChange={(event) => {
                                enter.clear()
                                setAsTyped("")
                                setQuery(event.target.value)
                            }}
                            onKeyDown={onKeyDown}
                            role="combobox"
                            aria-expanded={hits.length > 0}
                            aria-controls={listId}
                            aria-activedescendant={hits.length ? `${listId}-${active}` : !trimmed && activeRecent >= 0 ? `${listId}-recent-${activeRecent}` : undefined}
                            aria-autocomplete="list"
                            autoComplete="off"
                            autoCapitalize="none"
                            spellCheck={false}
                        />
                        {searching && <span className="search-spinner" aria-hidden="true" />}
                        {query && (
                            <button className="search-clear" type="button" aria-label="Clear Search" onClick={clearQuery}>
                                <XIcon size={18} weight="bold" aria-hidden="true" />
                            </button>
                        )}
                        <button className="search-close" type="button" onClick={() => dialog.current?.close()}>
                            Esc
                        </button>
                    </div>
                    <p className="search-keys">Arrow keys to move · Enter to open · Esc to close</p>
                    {/* Always on the page, so a screen reader announces a note that appears in it */}
                    <div className="search-notes" role="status">
                        {note}
                    </div>
                    {!trimmed && state !== "unavailable" && (
                        <div className="search-empty">
                            {recent.length > 0 && (
                                <>
                                    <p className="search-empty-label">Read Last</p>
                                    <ul className="search-results search-recent" role="listbox" aria-label="Read Last">
                                        {recent.map((page, index) => (
                                            <li key={page.url} role="none" onPointerMove={() => setActiveRecent(index)}>
                                                <a id={`${listId}-recent-${index}`} role="option" aria-selected={index === activeRecent} href={page.url} tabIndex={-1} data-kind={page.kind}>
                                                    <Mark className="search-hit-mark" path={marks[page.kind]} />
                                                    <span className="search-hit-head">
                                                        <span className="search-hit-title">{page.title}</span>
                                                        <span className="search-hit-group" data-kind={page.kind}>
                                                            {page.part}
                                                        </span>
                                                    </span>
                                                    <Mark className="search-hit-enter" path={enterMark} />
                                                </a>
                                            </li>
                                        ))}
                                    </ul>
                                </>
                            )}
                            <p className="search-empty-label">Popular Topics</p>
                            <div className="search-picks">
                                {quickPicks.map((topic) => (
                                    <button key={topic.label} type="button" className="search-pick" onClick={() => searchFor(topic.query, false)}>
                                        {topic.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                    <SearchResults
                        listId={listId}
                        hits={hits}
                        active={active}
                        onHitPointerMove={(event, index) => {
                            const previous = lastPointerRef.current
                            if (!previous) {
                                lastPointerRef.current = { x: event.clientX, y: event.clientY }
                                return
                            }
                            if (Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 2) return
                            lastPointerRef.current = { x: event.clientX, y: event.clientY }
                            setActive(index)
                        }}
                        onHitClick={onHitClick}
                    />
                    <p className="search-status" role="status">
                        {message}
                        {state === "unavailable" && (
                            <button className="search-retry" type="button" onClick={retry}>
                                Retry
                            </button>
                        )}
                    </p>
                </div>
            </dialog>
        </>
    )
}
