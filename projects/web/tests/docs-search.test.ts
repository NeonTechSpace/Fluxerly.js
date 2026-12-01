// Tests what docs search answers for a mistyped word, for a query whose answering page lacks one of its words, and which
// section of the right page a query opens. A small index stands in for Pagefind: It finds the pages that hold every
// word of a query, each word as typed or as the start of a longer word, as Pagefind does
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { build } from "esbuild"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
    answer,
    correction,
    headingKey,
    pagefindOptions,
    searchable,
    warmIndex,
    type Answer,
    type Hit,
    type PagefindApi,
    type PagefindResult,
    type SearchCopies,
    type SearchHitKind,
} from "../src/lib/docs-search.ts"
import { EnterIntent } from "../src/lib/search-enter.ts"
import { synonymVariants, synonyms } from "../src/lib/search-synonyms.ts"
import { titleCase } from "../src/lib/title-case.ts"

interface Page {
    url: string
    title: string
    kind?: SearchHitKind
    // Each section is a heading and its text. The first one, without a heading, is the page's own opening
    sections: { id?: string; heading?: string; element?: string; text: string }[]
}

function index(pages: Page[]): PagefindApi {
    const built = pages.map((page) => {
        const words: string[] = []
        const anchors = page.sections.flatMap((section) => {
            const location = words.length
            if (section.heading) words.push(...section.heading.split(" "))
            words.push(...section.text.split(" "))
            return section.id ? [{ element: section.element ?? "h2", id: section.id, text: section.heading ?? "", location }] : []
        })
        return { page, words, anchors }
    })
    const plain = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
    const search = async (query: string | null) => {
        const terms = (query ?? "").split(/\s+/).map(plain).filter(Boolean)
        const results: PagefindResult[] = built.flatMap(({ page, words, anchors }) => {
            const locations = words.flatMap((word, location) => (terms.some((term) => plain(word).startsWith(term)) ? [location] : []))
            if (query !== null && !terms.every((term) => words.some((word) => plain(word).startsWith(term)))) return []
            return [
                {
                    id: page.url,
                    score: locations.length,
                    words: locations,
                    data: async () => ({ url: page.url, raw_content: words.join(" "), locations, anchors, meta: { title: page.title, ...(page.kind ? { kind: page.kind } : {}) } }),
                },
            ]
        })
        return { results: results.sort((a, b) => b.score - a.score) }
    }
    // No page has an alias here
    return { init: async () => {}, destroy: async () => {}, search, debouncedSearch: search, filters: async () => ({}) }
}

// real stands for the real words the build finds close to a docs word with the spell checker
function copies(pages: Page[], real: string[] = []): SearchCopies {
    const api = index(pages)
    const counts = new Map<string, number>()
    for (const page of pages) {
        const words = new Set(page.sections.flatMap((section) => `${section.heading ?? ""} ${section.text}`.toLowerCase().split(/[^\p{L}\p{N}]+/u)))
        for (const word of words) if (word.length >= 4) counts.set(word, (counts.get(word) ?? 0) + 1)
    }
    return {
        searcher: async () => api,
        checker: async () => api,
        reachIndex: async () => {},
        failedChunks: () => 0,
        forgetSearcher() {},
        forgetChecker() {},
        words: async () => ({ words: [...counts].sort((a, b) => b[1] - a[1]).map(([word]) => word), real }),
        pageCount: async () => pages.length,
        headings: async () => {
            const shared = (keys: (section: Page["sections"][number]) => string | undefined) => {
                const counts: Record<string, number> = {}
                for (const page of pages) for (const key of new Set(page.sections.flatMap((section) => (section.heading ? [keys(section)!] : [])))) counts[key] = (counts[key] ?? 0) + 1
                return Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 1))
            }
            return { texts: shared((section) => headingKey(section.heading!)), ids: shared((section) => section.id) }
        },
    }
}

const search = async (pages: Page[], text: string) => (await answer(text, () => false, copies(pages)))?.hits ?? []

const filler = (page: string) => ({ url: `/docs/${page}/`, title: page, sections: [{ text: `A page about ${page} for a bot that sends messages` }] })

test("a mistyped word finds the page that uses the closest word", async () => {
    const collectors: Page = { url: "/docs/collectors/", title: "Collect replies", sections: [{ text: "A collector gathers replies until its time runs out" }] }
    const found = await answer("colector", () => false, copies([collectors, filler("threads"), filler("webhooks")]))
    assert.equal(found?.hits[0]?.url, "/docs/collectors/", `Results: ${found?.hits.map((hit) => hit.url).join(", ")}`)
    // The dialog shows the query as search read it, with a way back to the query as typed
    assert.equal(found?.readAs, "collector")
    // As typed, nothing is corrected
    const typed = await answer("colector", () => false, copies([collectors, filler("threads"), filler("webhooks")]), true)
    assert.equal(typed?.readAs, undefined)
})

test("a word list that fails to load is logged, and the search still answers", async (context) => {
    const errors: unknown[][] = []
    context.mock.method(console, "error", (...args: unknown[]) => errors.push(args))
    // Pages are cached by address across searches, so each test uses its own addresses
    const collectors: Page = { url: "/docs/collect-replies/", title: "Collect replies", sections: [{ text: "A collector gathers replies" }] }
    const broken = { ...copies([collectors, filler("threads")]), words: () => Promise.reject(new Error("offline")) }
    assert.deepEqual((await answer("colector", () => false, broken))?.hits, [])
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]?.[0]), /word list/)
})

// A word list without real words, for rules that do not depend on them
const docs = (...words: string[]) => ({ words, real: [] })

test("a missing, swapped or doubled letter is a typo search corrects, and a word being typed stays", () => {
    const words = docs("announcement", "collector", "troubleshooting", "message", "messages", "oauth", "send")
    assert.deepEqual(correction("anouncement", words), { text: "announcement", sure: true, confirm: false })
    // The reading keeps the reader's letter case
    assert.deepEqual(correction("Colector?", words), { text: "Collector", sure: true, confirm: false })
    assert.deepEqual(correction("COLECTOR", words), { text: "COLLECTOR", sure: true, confirm: false })
    assert.deepEqual(correction("handlerFaild", docs("handlerfailed")), { text: "handlerFailed", sure: true, confirm: false })
    assert.deepEqual(correction("oauht", words), { text: "oauth", sure: true, confirm: false })
    // A doubled last letter is no word ending, so sendd is no form of send
    assert.deepEqual(correction("sendd", words), { text: "send", sure: true, confirm: false })
    assert.deepEqual(correction("messagess", words), { text: "messages", sure: true, confirm: false })
    // The start of a word the docs use is a word being typed
    assert.equal(correction("troublesh", words), undefined)
    // A dotted name is read part by part, and a short word stays as typed
    assert.deepEqual(correction("client.colector", words), { text: "client.collector", sure: true, confirm: false })
    assert.equal(correction("mesg", words), undefined)
})

test("of two equally close docs words, the one a slip of the hand makes wins over the more common one", () => {
    // intent is more common and one letter apart, but intens lacks a letter of intents
    assert.deepEqual(correction("intens", docs("intent", "intents")), { text: "intents", sure: true, confirm: false })
})

test("a four-letter word that lacks a letter is read only where a heading confirms it", () => {
    // Many real words lack one letter of a docs word, as cars of cards, so the answer reads it only where a title or
    // heading names the query as read
    assert.deepEqual(correction("send embd", docs("send", "embed")), { text: "send embed", sure: false, confirm: true })
    assert.equal(correction("jest", docs("just", "jests")), undefined)
    // A real four-letter word is only suggested, even where a heading would name the reading
    assert.deepEqual(correction("cars", { words: ["cards"], real: ["cars"] }), { text: "cards", sure: false, confirm: false })
})

test("a real word is never rewritten: Another letter is only suggested, and a word whose stem the docs use stays", () => {
    const words = docs("model", "discard", "stack", "crash", "caching", "aggregate", "root", "them")
    // One letter for another is how a different real word differs, so search only suggests it
    assert.deepEqual(correction("modal", words), { text: "model", sure: false, confirm: false })
    assert.deepEqual(correction("discord", words), { text: "discard", sure: false, confirm: false })
    assert.deepEqual(correction("stuck", words), { text: "stack", sure: false, confirm: false })
    // Pagefind already finds crashing through crash, so it is no typo
    assert.equal(correction("crashing", words), undefined)
    assert.equal(correction("aggregated", words), undefined)
    // An added letter that doubles none is how robot differs from root, and theme from them
    assert.deepEqual(correction("robot", words), { text: "root", sure: false, confirm: false })
    assert.deepEqual(correction("dark theme", words), { text: "dark them", sure: false, confirm: false })
})

test("a real word the spell checker knows is only suggested, even when it looks like a slip", () => {
    const words = { words: ["launch", "present", "lose"], real: ["lunch", "preset", "loose"] }
    assert.deepEqual(correction("lunch", words), { text: "launch", sure: false, confirm: false })
    assert.deepEqual(correction("preset", words), { text: "present", sure: false, confirm: false })
    assert.deepEqual(correction("loose", words), { text: "lose", sure: false, confirm: false })
    // Without the spell checker's word, lunch would read as launch
    assert.deepEqual(correction("lunch", docs("launch")), { text: "launch", sure: true, confirm: false })
})

test("a clear typo is read before pages that miss one of the query's words are tried", async () => {
    const messages: Page = {
        url: "/docs/send-embeds/",
        title: "Messages",
        sections: [{ text: "Post text and embeds" }, { id: "send-an-embed", heading: "Send an embed", text: "An embed shows a title and fields" }],
    }
    // Its heading names all of send embd but embd, so without reading the typo first it would come first
    const direct: Page = { url: "/docs/direct/", title: "Direct messages", sections: [{ text: "Reach one user" }, { id: "send-a-direct-message", heading: "Send a direct message", text: "Open a channel with one user" }] }
    const found = await answer("send embd", () => false, copies([direct, messages, filler("threads")]))
    assert.equal(found?.readAs, "send embed")
    assert.equal(found?.hits[0]?.url, "/docs/send-embeds/#send-an-embed", `Results: ${found?.hits.map((hit) => hit.url).join(", ")}`)
})

test("a four-letter reading no title or heading names is only suggested, and a real word is never read", async () => {
    const embeds: Page = { url: "/docs/embed-fields/", title: "Fields", sections: [{ text: "You can send an embed with fields" }] }
    const found = await answer("send embd", () => false, copies([embeds, filler("threads")]))
    assert.equal(found?.readAs, undefined)
    assert.equal(found?.suggestion, "send embed")
    const cards: Page = { url: "/docs/cards/", title: "Send cards", sections: [{ text: "Cards hold a title" }] }
    const real = await answer("send cars", () => false, copies([cards, filler("threads")], ["cars"]))
    assert.equal(real?.readAs, undefined)
    assert.equal(real?.suggestion, "send cards")
})

test("the note shows a corrected method as the reader wrote it, client. included", async () => {
    const reference: Page = {
        url: "/docs/api/js-ts/client-messages/",
        title: "Messages",
        sections: [{ text: "Entries" }, { id: "send", heading: "messages.send", text: "messages.send posts a message" }],
    }
    const found = await answer("client.mesages.send", () => false, copies([reference, filler("threads")]))
    assert.equal(found?.readAs, "client.messages.send")
    assert.equal(found?.hits[0]?.url, "/docs/api/js-ts/client-messages/#send", `Results: ${found?.hits.map((hit) => hit.url).join(", ")}`)
    // A suggestion keeps it too
    const choice: Page = { url: "/docs/api/js-ts/client-fetch/", title: "Fetch", sections: [{ text: "Entries" }, { id: "fetch", heading: "messages.fetch", text: "messages.fetch reads a message" }] }
    assert.equal((await answer("client.messages.fetcj", () => false, copies([choice, filler("threads")])))?.suggestion, "client.messages.fetch")
})

test("the note shows a pasted log line with its code corrected in place", async () => {
    const codes: Page = { url: "/docs/codes-list/", title: "Codes", sections: [{ text: "Entries" }, { id: "handler-failed", heading: "events.handlerFailed", text: "events.handlerFailed is logged when a handler fails" }] }
    const found = await answer("[events.handlerFaild] boom", () => false, copies([codes, filler("threads")]))
    assert.equal(found?.readAs, "[events.handlerFailed] boom")
})

test("an escaped character at the end of a marked word stays whole, so the excerpt shows > rather than &gt", async () => {
    // Pagefind's text escapes < and >, as in this type from the reference
    const reference: Page = { url: "/docs/api/js-ts/splash/", title: "Splash", sections: [{ text: 'Pass Pick&lt;Guild, "embedSplash"&gt;;, to read the splash' }] }
    const hits = await search([reference, filler("threads")], "embedsplash")
    assert.match(hits[0]?.excerpt ?? "", /&gt;<\/mark>;,/)
    assert.doesNotMatch(hits[0]?.excerpt ?? "", /&amp;gt/)
})

test("a heading that half the pages holding a word share, such as Variables, names no topic for that word", async () => {
    // Differently titled reference pages each file their exported values under Variables
    const reference = (name: string): Page => ({
        url: `/docs/api/js-ts/${name}-values/`,
        title: `${name} values`,
        sections: [{ text: "Entries" }, { id: "kind-variable", heading: "Variables", text: "A variable read from the environment" }],
    })
    const configuration: Page = { url: "/docs/configure/", title: "Configure a bot", sections: [{ text: "Settings" }, { id: "token", heading: "Token", text: "Read the token from an environment variable, the environment variable FLUXER_BOT_TOKEN" }] }
    // Pages without the word give it a weight
    const others = ["threads", "webhooks", "logging", "guilds"].map(filler)
    const hits = await search([reference("sharding"), reference("oauth"), reference("builders"), configuration, ...others], "environment variable")
    assert.equal(hits[0]?.url, "/docs/configure/#token", `Results: ${hits.map((hit) => hit.url).join(", ")}`)
})

test("a page whose heading names all but one word of the query comes before a page that only uses every word", async () => {
    const faq: Page = {
        url: "/docs/faq/",
        title: "Frequently asked questions",
        sections: [
            { text: "Short answers" },
            { id: "why-does-the-bot-not-see-messages", heading: "Why does the bot not see messages?", text: "The bot needs permission to view the channel" },
        ],
    }
    const testing: Page = {
        url: "/docs/testing/",
        title: "Test a bot",
        sections: [{ text: "A test checks that the bot does not respond to messages it should ignore, and that it does respond to commands" }],
    }
    const hits = await search([testing, faq, filler("threads")], "bot does not respond to messages")
    assert.equal(hits[0]?.url, "/docs/faq/#why-does-the-bot-not-see-messages", `Results: ${hits.map((hit) => hit.url).join(", ")}`)
    // The page that holds every word still follows
    assert.ok(hits.some((hit) => hit.url === "/docs/testing/"))
})

test("the section whose heading names the query's rarest word opens instead of the page's opening", async () => {
    const commands: Page = {
        url: "/docs/commands/",
        title: "Add commands to a bot",
        sections: [
            { text: "Register commands, add guards and cooldowns, and generate help" },
            { id: "register-commands", heading: "Register commands", text: "Each command has a name and a handler" },
            { id: "cooldowns", heading: "Limit commands with a cooldown", text: "A cooldown limits how often each user can run a command, and another cooldown can cover a channel" },
        ],
    }
    const hits = await search([commands, filler("threads"), filler("webhooks"), filler("logging")], "how to add a cooldown to a command")
    assert.equal(hits[0]?.url, "/docs/commands/#cooldowns", `Results: ${hits.map((hit) => hit.url).join(", ")}`)
})

test("a reader's word is also searched as the word the docs use for it", () => {
    assert.deepEqual(synonymVariants("event listeners"), ["event handler"])
    assert.deepEqual(synonymVariants("send a Private message?"), ["send a direct message"])
    // One version for each docs word
    assert.deepEqual(synonymVariants("handle exceptions"), ["handle error", "handle result"])
    assert.deepEqual(synonymVariants("event handler"), [])
    // A word every object has, such as constructor, is not in the map
    assert.deepEqual(synonymVariants("constructor"), [])
})

test("every reader word in the synonym map is lowercase, so a query can match it", () => {
    assert.deepEqual(Object.keys(synonyms).filter((word) => word !== word.toLowerCase()), [])
})

test("a query in a reader's words finds the section the docs name with their own", async () => {
    const events: Page = {
        url: "/docs/core-concepts/",
        title: "Core concepts",
        sections: [{ text: "The ideas behind a bot" }, { id: "events-and-handlers", heading: "Events and handlers", text: "A handler runs for each event" }],
    }
    const signals: Page = { url: "/docs/signals/", title: "Signals", sections: [{ text: "An abort signal takes an event listener" }] }
    const hits = await search([signals, events, filler("threads")], "event listener")
    assert.equal(hits[0]?.url, "/docs/core-concepts/#events-and-handlers", `Results: ${hits.map((hit) => hit.url).join(", ")}`)
})

test("a query holding a name every object has, such as constructor, is no alias, so it does not read the whole index", async () => {
    const pages = [filler("errors"), filler("threads")]
    const plain = copies(pages)
    const api = await plain.searcher()
    let filterSearches = 0
    const counting: PagefindApi = {
        ...api,
        filters: async () => ({ alias: { "first bot": 1 } }),
        search: async (query, options) => {
            if (query === null && options?.filters) filterSearches += 1
            return api.search(query, options)
        },
    }
    const withAlias = { ...plain, searcher: async () => counting, checker: async () => counting }
    await answer("constructor", () => false, withAlias)
    assert.equal(filterSearches, 0)
    // A real alias still runs it
    await answer("first bot", () => false, withAlias)
    assert.ok(filterSearches > 0)
})

test("a JavaScript & TypeScript entry comes before its Effect twin, also in a corrected answer", async () => {
    const twin = (entry: string, text: string): Page => ({
        url: `/docs/api/${entry}/collecting/`,
        title: "Collecting",
        sections: [{ text: "Entries" }, { id: "collector", heading: "Collector", text }],
    })
    // The Effect page holds the word more often, so Pagefind scores it higher
    const pages = [twin("effect", "A collector collector collector in a scope"), twin("js-ts", "A collector that gathers replies"), filler("threads")]
    const found = await answer("colector", () => false, copies(pages))
    assert.equal(found?.readAs, "collector")
    assert.equal(found?.hits[0]?.url, "/docs/api/js-ts/collecting/#collector", `Results: ${found?.hits.map((hit) => hit.url).join(", ")}`)
})

test("the built docs search combobox input has an accessible name", () => {
    const builtPath = new URL("../dist/docs/index.html", import.meta.url)
    assert.ok(existsSync(builtPath), "Build the site first: the check reads the built docs overview in dist")
    const html = readFileSync(builtPath, "utf8")
    const inputs = [...html.matchAll(/<input\b[^>]*>/g)].map((match) => match[0])
    const combobox = inputs.find((tag) => /\brole="combobox"/.test(tag))
    assert.ok(combobox, "Expected a rendered search input with role=\"combobox\" in dist/docs/index.html")
    assert.match(combobox, /\btype="search"/)
    const ariaLabel = /\baria-label="([^"]+)"/.exec(combobox)
    assert.ok(ariaLabel && ariaLabel[1]!.trim().length > 0, `Combobox input must declare a non-empty aria-label: ${combobox}`)
})

let cachedDocsSearchCjs: Promise<string> | undefined
function bundleDocsSearchCjs(): Promise<string> {
    if (!cachedDocsSearchCjs) {
        const entry = fileURLToPath(new URL("../src/islands/DocsSearch.tsx", import.meta.url))
        cachedDocsSearchCjs = build({
            entryPoints: [entry],
            bundle: true,
            format: "cjs",
            platform: "node",
            packages: "external",
            external: ["../lib/docs-search"],
            jsx: "automatic",
            define: { "import.meta.env.PUBLIC_DOCS_BASE": "undefined" },
            write: false,
        }).then((result) => result.outputFiles[0]!.text)
    }
    return cachedDocsSearchCjs
}

interface DocsSearchModule {
    default: () => ReturnType<typeof createElement>
    SearchResults: (props: { listId: string; hits: readonly Hit[]; active: number; onHitClick: () => void }) => ReturnType<typeof createElement>
    searchIntentKey: (text: string, typed: boolean) => string
}

async function loadDocsSearch(overrides?: {
    react?: Record<string, unknown>
    docsSearch?: Partial<{ answer: typeof answer; pagefindOptions: typeof pagefindOptions; searchable: typeof searchable; warmIndex: typeof warmIndex }>
}): Promise<DocsSearchModule> {
    const cjs = await bundleDocsSearchCjs()
    const localRequire = createRequire(import.meta.url)
    const docsSearchApi = { answer, pagefindOptions, searchable, warmIndex, ...overrides?.docsSearch }
    const moduleRequire = (id: string) => {
        if (id === "@phosphor-icons/react") return { MagnifyingGlassIcon: () => null, XIcon: () => null }
        if (id === "../lib/docs-search") return docsSearchApi
        if (overrides?.react && id === "react") return overrides.react
        return localRequire(id)
    }
    const mod: { exports: Record<string, unknown> } = { exports: {} }
    const noop = () => {}
    vm.runInNewContext(cjs, {
        require: moduleRequire,
        exports: mod.exports,
        module: mod,
        console,
        URL,
        navigator: { platform: "", userAgent: "" },
        window: {
            addEventListener: noop,
            removeEventListener: noop,
            dispatchEvent: noop,
            location: { href: "https://example.test/docs/", origin: "https://example.test", pathname: "/docs/", assign: noop },
        },
    })
    return mod.exports as unknown as DocsSearchModule
}

interface HarnessElement {
    type?: unknown
    props?: Record<string, unknown>
}

function findElement(node: unknown, predicate: (el: HarnessElement) => boolean): HarnessElement | undefined {
    if (!node || typeof node !== "object") return undefined
    if (Array.isArray(node)) {
        for (const item of node) {
            const found = findElement(item, predicate)
            if (found) return found
        }
        return undefined
    }
    const el = node as HarnessElement
    if (predicate(el)) return el
    return findElement(el.props?.children, predicate)
}

function findAllElements(node: unknown, predicate: (el: HarnessElement) => boolean, out: HarnessElement[] = []): HarnessElement[] {
    if (!node || typeof node !== "object") return out
    if (Array.isArray(node)) {
        for (const item of node) findAllElements(item, predicate, out)
        return out
    }
    const el = node as HarnessElement
    if (predicate(el)) out.push(el)
    return findAllElements(el.props?.children, predicate, out)
}

function createDocsSearchHarness() {
    const states: unknown[] = []
    const refs: { current: unknown }[] = []
    const effects: { deps?: readonly unknown[]; cleanup?: () => void }[] = []
    let pendingEffects: (() => void)[] = []
    let stateCursor = 0
    let refCursor = 0
    let effectCursor = 0

    const react = {
        Fragment: Symbol.for("react.fragment"),
        useId: () => "docs-search-test",
        useState: <T,>(initial: T | (() => T)) => {
            const index = stateCursor++
            if (!(index in states)) {
                const value = typeof initial === "function" ? (initial as () => T)() : initial
                // Start the search island ready so effect-driven queries run without loading Pagefind in Node
                states[index] = value === "idle" ? "ready" : value
            }
            const setState = (next: T | ((prev: T) => T)) => {
                states[index] = typeof next === "function" ? (next as (prev: T) => T)(states[index] as T) : next
            }
            return [states[index] as T, setState] as const
        },
        useRef: <T,>(initial: T) => {
            const index = refCursor++
            if (!(index in refs)) refs[index] = { current: initial }
            return refs[index]!
        },
        useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => {
            const index = effectCursor++
            const prev = effects[index]
            const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((dep, i) => !Object.is(dep, prev.deps![i]))
            if (changed) {
                pendingEffects.push(() => {
                    prev?.cleanup?.()
                    const cleanup = callback()
                    effects[index] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined }
                })
            }
        },
    }

    const render = (Component: () => unknown) => {
        stateCursor = 0
        refCursor = 0
        effectCursor = 0
        pendingEffects = []
        const tree = Component()
        const toRun = pendingEffects
        pendingEffects = []
        for (const run of toRun) run()
        return tree
    }

    return { react, render }
}

test("search results place role=\"option\" on the link inside a presentational li with no nested interactive descendants", async () => {
    const { SearchResults } = await loadDocsSearch()
    const sampleHits: Hit[] = [
        { url: "/docs/quick-start/", title: "Quick Start", group: "Guides", kind: "guide", excerpt: "Start a <mark>bot</mark>" },
        { url: "/docs/api/js-ts/client/#onmany", title: "Client", section: "onMany", group: "API reference", kind: "reference", excerpt: "Listen to <mark>events</mark>" },
    ]
    const html = renderToStaticMarkup(createElement(SearchResults, { listId: "search-list", hits: sampleHits, active: 0, onHitClick: () => {} }))

    assert.match(html, /<ul\b[^>]*\bid="search-list"[^>]*\brole="listbox"/)
    const items = [...html.matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/g)]
    assert.equal(items.length, 2)
    for (const [index, match] of items.entries()) {
        const liAttrs = match[1]!
        const liBody = match[2]!
        assert.match(liAttrs, /\brole="none"/, `Expected role="none" on <li>: ${liAttrs}`)
        assert.doesNotMatch(liAttrs, /\brole="option"|\baria-selected=/, `<li> must not carry option role or aria-selected: ${liAttrs}`)

        const anchor = /^<a\b([^>]*)>([\s\S]*)<\/a>$/.exec(liBody.trim())
        assert.ok(anchor, `Expected a single <a> inside <li>: ${liBody}`)
        const aAttrs = anchor[1]!
        const aBody = anchor[2]!
        assert.match(aAttrs, new RegExp(`\\bid="search-list-${index}"`))
        assert.match(aAttrs, /\brole="option"/)
        assert.match(aAttrs, new RegExp(`\\baria-selected="${index === 0 ? "true" : "false"}"`))
        assert.match(aAttrs, /\btabindex="-1"/)
        assert.doesNotMatch(aBody, /<(?:a|button|input|select|textarea)\b/i, `role="option" must contain no nested interactive descendants: ${aBody}`)
    }
})

test("synonymVariants deduplicates repeated mapped terms and preserves phrase integrity", () => {
    assert.deepEqual(synonymVariants("how to use pino or winston logger"), ["how to use existing logger"])
    assert.deepEqual(synonymVariants("pino and winston"), ["existing logger"])
    assert.deepEqual(synonymVariants("clear chat"), ["delete many"])
    assert.deepEqual(synonymVariants("graceful shutdown"), ["clean shutdown"])
    assert.deepEqual(synonymVariants("error handling"), ["handle failures"])
    assert.deepEqual(synonymVariants("send a message and a dm"), ["send a message and a direct message"])
})

test("short keys (<= 3 letters) never falsely match longer words such as ban inside userBanner", async () => {
    const assets: Page = {
        url: "/docs/api/js-ts/builders-and-formatting/",
        title: "Builders and formatting",
        kind: "reference",
        sections: [{ text: "Helpers" }, { id: "assethelpers-userbanner", heading: "userBanner", text: "Builds the URL for a user banner image" }],
    }
    const moderation: Page = {
        url: "/docs/api/js-ts/guilds-and-members/",
        title: "Guilds and members",
        kind: "reference",
        sections: [{ text: "Moderation" }, { id: "members-ban", heading: "ban", text: "Ban a user from a guild" }],
    }
    const hits = await search([assets, moderation, filler("threads")], "ban a user")
    assert.equal(hits[0]?.url, "/docs/api/js-ts/guilds-and-members/#members-ban", `Results: ${hits.map((hit) => hit.url).join(", ")}`)
    // Single-word ban must not match userBanner at all
    const singleHits = await search([assets, moderation, filler("threads")], "ban")
    assert.equal(singleHits[0]?.url, "/docs/api/js-ts/guilds-and-members/#members-ban")
    assert.ok(!singleHits.some((hit) => hit.url.includes("userbanner")))
})

test("unified stemming matches inflections symmetrically and corrects missing doubled consonants such as embeded", async () => {
    assert.deepEqual(correction("embeded", { words: ["embed", "embedded"], real: [] }), { text: "embedded", sure: true, confirm: false })
    assert.equal(correction("canceling", { words: ["cancel", "cancelling"], real: ["canceling"] }), undefined)
    const deploying: Page = {
        url: "/docs/deploying/",
        title: "Deploy a bot",
        kind: "guide",
        sections: [{ text: "Keep a bot running cleanly in production" }],
    }
    const handling: Page = {
        url: "/docs/logging/",
        title: "Logging",
        kind: "guide",
        sections: [{ text: "Diagnostics" }, { id: "handle-failures", heading: "Handle failures in one place", text: "Report every failure consistently" }],
    }
    const deployHits = await search([deploying, handling, filler("threads")], "deploying a bot")
    assert.equal(deployHits[0]?.url, "/docs/deploying/")
    const handleHits = await search([deploying, handling, filler("threads")], "handling failures")
    assert.equal(handleHits[0]?.url, "/docs/logging/#handle-failures")
})

test("conceptual questions and plain prose prefer guides over codes and reference while code-shaped queries keep exact priority", async () => {
    const codes: Page = {
        url: "/docs/codes/",
        title: "Error and log codes",
        kind: "codes",
        sections: [
            { text: "Catalogue" },
            { id: "log-gateway", heading: "gateway", text: "Gateway log records for the gateway connection" },
            { id: "log-events-dropped", heading: "events.dropped", element: "div", text: "events.dropped is logged when a queue drops an event" },
        ],
    }
    const glossary: Page = {
        url: "/docs/glossary/",
        title: "Glossary",
        kind: "guide",
        sections: [{ text: "Definitions" }, { id: "gateway", heading: "Gateway", text: "The gateway is the live WebSocket connection" }],
    }
    const api: Page = {
        url: "/docs/api/js-ts/logging-and-diagnostics/",
        title: "Logging and diagnostics",
        kind: "reference",
        sections: [
            { text: "Counters" },
            { id: "clientcounters-eventsdropped", heading: "eventsDropped", element: "div", text: "eventsDropped counts dropped events" },
            { id: "permissions", heading: "Permissions", text: "Permissions bitfield helper" },
        ],
    }
    const guidePerms: Page = {
        url: "/docs/guilds-and-permissions/",
        title: "Communities and permissions",
        kind: "guide",
        sections: [{ text: "Permissions let members take actions in a community" }],
    }
    const pages = [codes, glossary, api, guidePerms, filler("threads")]
    // Conceptual question prefers guide over codes
    const gatewayHits = await search(pages, "what is the gateway")
    assert.equal(gatewayHits[0]?.url, "/docs/glossary/#gateway", `Results: ${gatewayHits.map((hit) => hit.url).join(", ")}`)
    // Dotted log code matches dotted boundary on /docs/codes/ ahead of camelCase property
    const codeHits = await search(pages, "events.dropped")
    assert.equal(codeHits[0]?.url, "/docs/codes/#log-events-dropped", `Results: ${codeHits.map((hit) => hit.url).join(", ")}`)
    // PascalCase code query keeps exact reference priority
    const pascalHits = await search(pages, "Permissions")
    assert.equal(pascalHits[0]?.url, "/docs/api/js-ts/logging-and-diagnostics/#permissions", `Results: ${pascalHits.map((hit) => hit.url).join(", ")}`)
})

test("combined guide title and heading match split queries and subtract title words from section selection", async () => {
    const config: Page = {
        url: "/docs/configuration/",
        title: "Configure a bot",
        kind: "guide",
        sections: [{ text: "Settings" }, { id: "options-at-a-glance", heading: "Options at a glance", text: "Every client configuration option in one table" }],
    }
    const forum: Page = {
        url: "/docs/forum-channels/",
        title: "Create and manage forum channels",
        kind: "guide",
        sections: [
            { text: "Forum channels hold tagged posts" },
            { id: "change-a-forum-channel", heading: "Change a forum channel", text: "Edit the forum channel topic and default settings" },
            { id: "change-one-tag", heading: "Change one tag", text: "Update a single tag name or emoji in the forum channel" },
        ],
    }
    const pages = [config, forum, filler("threads"), filler("webhooks")]
    const configHits = await search(pages, "config options")
    assert.equal(configHits[0]?.url, "/docs/configuration/#options-at-a-glance")
    const forumHits = await search(pages, "how to change a forum tag")
    assert.equal(forumHits[0]?.url, "/docs/forum-channels/#change-one-tag")
})

test("pageTexts uses null-query handles, caches per PagefindApi, and caches filters without caching transient errors", async () => {
    const pages: Page[] = [
        { url: "/docs/cache-a/", title: "Messages", kind: "guide", sections: [{ text: "Send a message with text and embeds" }] },
        { url: "/docs/cache-b/", title: "Threads", kind: "guide", sections: [{ text: "Create and join threads in a channel" }] },
    ]
    const raw = index(pages)
    let filterCalls = 0
    let failNextFilter = true
    let nullDataCalls = 0
    let hitDataCalls = 0
    const wrapApi = (): PagefindApi => ({
        init: raw.init,
        destroy: raw.destroy,
        filters: async () => {
            filterCalls += 1
            if (failNextFilter) {
                failNextFilter = false
                throw new Error("transient filter failure")
            }
            return { alias: { "first bot": 1 } }
        },
        search: async (query, options) => {
            const res = await raw.search(query, options)
            return {
                results: res.results.map((r) => ({
                    ...r,
                    data: async () => {
                        if (query === null && !options?.filters) nullDataCalls += 1
                        else hitDataCalls += 1
                        return r.data()
                    },
                })),
            }
        },
        debouncedSearch: async (query, options) => {
            const res = await raw.search(query, options)
            return {
                results: res.results.map((r) => ({
                    ...r,
                    data: async () => {
                        hitDataCalls += 1
                        return r.data()
                    },
                })),
            }
        },
    })
    const api = wrapApi()
    const base = copies(pages)
    const tracked: SearchCopies = { ...base, searcher: async () => api, checker: async () => api }
    // First call fails filters transiently, must not cache the rejection
    await assert.rejects(() => answer("messages", () => false, tracked), /transient filter failure/)
    // Second call succeeds, loads filters once and page fragments via null handles (zero hit result.data() calls)
    const first = await answer("messages", () => false, tracked)
    assert.equal(first?.hits[0]?.url, "/docs/cache-a/")
    assert.equal(filterCalls, 2)
    assert.equal(hitDataCalls, 0)
    assert.equal(nullDataCalls, 1)
    // Repeating a query on the same api reuses cached filters and pageTexts with zero new data() or filters() calls
    const second = await answer("messages", () => false, tracked)
    assert.equal(second?.hits[0]?.url, "/docs/cache-a/")
    assert.equal(filterCalls, 2)
    assert.equal(nullDataCalls, 1)
    assert.equal(hitDataCalls, 0)
})

test("words.json frequency counts avoid extra Pagefind search calls during multi-word weighing", async () => {
    const pages: Page[] = [
        {
            url: "/docs/df-commands/",
            title: "Commands",
            kind: "guide",
            sections: [{ text: "Register commands" }, { id: "prefix-cooldown", heading: "Prefix cooldown", text: "Add a cooldown to a prefix command" }],
        },
        { url: "/docs/df-threads/", title: "Threads", kind: "guide", sections: [{ text: "Manage threads for a bot" }] },
        { url: "/docs/df-logging/", title: "Logging", kind: "guide", sections: [{ text: "Log records for a bot" }] },
    ]
    const makeTracking = (withWordCounts: boolean) => {
        const raw = index(pages)
        const queriedTerms: (string | null)[] = []
        const trackingApi: PagefindApi = {
            ...raw,
            search: async (query, options) => {
                queriedTerms.push(query)
                return raw.search(query, options)
            },
            debouncedSearch: async (query, options) => {
                queriedTerms.push(query)
                return raw.search(query, options)
            },
        }
        const base = copies(pages)
        const copy: SearchCopies = {
            ...base,
            searcher: async () => trackingApi,
            checker: async () => trackingApi,
            words: async () =>
                withWordCounts
                    ? { words: ["commands", "cooldown", "prefix", "register"], counts: [1, 1, 1, 1], short: { bot: 2, add: 1 }, real: [] }
                    : { words: ["commands", "cooldown", "prefix", "register"], real: [] },
        }
        return { copy, queriedTerms }
    }
    const fast = makeTracking(true)
    const res = await answer("prefix cooldown", () => false, fast.copy)
    assert.equal(res?.hits[0]?.url, "/docs/df-commands/#prefix-cooldown")
    // With counts in words.json, weigh() skips single-word Pagefind searches for prefix and cooldown
    assert.ok(!fast.queriedTerms.includes("prefix"), `Unexpected extra search for prefix: ${fast.queriedTerms.join(", ")}`)
    assert.ok(!fast.queriedTerms.includes("cooldown"), `Unexpected extra search for cooldown: ${fast.queriedTerms.join(", ")}`)
    // Without counts, weigh() falls back to Pagefind single-word searches
    const fallback = makeTracking(false)
    await answer("prefix cooldown", () => false, fallback.copy)
    assert.ok(fallback.queriedTerms.includes("prefix"))
    assert.ok(fallback.queriedTerms.includes("cooldown"))
})

test("unknown typos skip the main-thread checker while real index words still run it", async () => {
    const pages: Page[] = [
        { url: "/docs/skip-collectors/", title: "Collectors", kind: "guide", sections: [{ text: "A collector gathers future replies" }] },
        { url: "/docs/skip-snowflake/", title: "Snowflake", kind: "guide", sections: [{ text: "A snowflake encodes a creation timestamp" }] },
    ]
    const raw = index(pages)
    let checkerCalls = 0
    // Simulate a worker that lost the snowflake chunk while checker still has it
    const brokenWorker: PagefindApi = {
        ...raw,
        search: async (query, options) => (query === "snowflake" ? { results: [] } : raw.search(query, options)),
        debouncedSearch: async (query, options) => (query === "snowflake" ? { results: [] } : raw.search(query, options)),
    }
    const base = copies(pages)
    const tracked: SearchCopies = {
        ...base,
        searcher: async () => brokenWorker,
        checker: async () => {
            checkerCalls += 1
            return raw
        },
    }
    // Unknown typo word skips checker and corrects directly from words.json
    const typo = await answer("colector", () => false, tracked)
    assert.equal(typo?.readAs, "collector")
    assert.equal(checkerCalls, 0)
    // Real index word with empty worker answer still invokes checker and recovers
    const recovered = await answer("snowflake", () => false, tracked)
    assert.equal(recovered?.hits[0]?.url, "/docs/skip-snowflake/")
    assert.equal(checkerCalls, 1)
})

test("asTyped mode uses a distinct EnterIntent key so pressing Enter cannot open stale corrected results", async () => {
    const { searchIntentKey } = await loadDocsSearch()
    const enter = new EnterIntent()
    const correctedHits: Hit[] = [{ url: "/docs/collectors/", title: "Collectors", excerpt: "" }]
    const typedHits: Hit[] = [{ url: "/docs/as-typed/", title: "Colector", excerpt: "" }]
    assert.notEqual(searchIntentKey("colector", true), searchIntentKey("colector", false))
    // Switching from corrected to asTyped for the same query string waits for the fresh asTyped results
    assert.equal(enter.press(searchIntentKey("colector", true), searchIntentKey("colector", false), correctedHits, 0), undefined)
    assert.equal(enter.arrive(searchIntentKey("colector", false), correctedHits), undefined)
    assert.equal(enter.arrive(searchIntentKey("colector", true), typedHits), typedHits[0])
})

test("transient metadata failures mark answers as degraded and recover once healthy", async (context) => {
    context.mock.method(console, "error", () => {})
    const collectors: Page = { url: "/docs/degraded-collectors/", title: "Collect replies", kind: "guide", sections: [{ text: "A collector gathers replies" }] }
    const threads: Page = { url: "/docs/degraded-threads/", title: "Threads", kind: "guide", sections: [{ text: "Create and join threads" }] }

    // Transient words.json failure marks answer degraded, then recovers on retry
    let failWords = true
    const baseWords = copies([collectors, threads])
    const wordsCopy: SearchCopies = {
        ...baseWords,
        words: () => {
            if (failWords) {
                failWords = false
                return Promise.reject(new Error("transient words failure"))
            }
            return baseWords.words()
        },
    }
    const degradedWords = await answer("colector", () => false, wordsCopy)
    assert.equal(degradedWords?.degraded, true)
    assert.deepEqual(degradedWords?.hits, [])
    const recoveredWords = await answer("colector", () => false, wordsCopy)
    assert.equal(recoveredWords?.degraded, undefined)
    assert.equal(recoveredWords?.readAs, "collector")
    assert.equal(recoveredWords?.hits[0]?.url, "/docs/degraded-collectors/")

    // Transient pageCount failure marks answer degraded, then recovers on retry
    let failCount = true
    const baseCount = copies([collectors, threads])
    const countCopy: SearchCopies = {
        ...baseCount,
        pageCount: () => {
            if (failCount) {
                failCount = false
                return Promise.reject(new Error("transient pageCount failure"))
            }
            return baseCount.pageCount()
        },
    }
    const degradedCount = await answer("threads", () => false, countCopy)
    assert.equal(degradedCount?.degraded, true)
    const recoveredCount = await answer("threads", () => false, countCopy)
    assert.equal(recoveredCount?.degraded, undefined)

    // Transient headings failure marks answer degraded, then recovers on retry
    let failHeadings = true
    const baseHeadings = copies([collectors, threads])
    const headingsCopy: SearchCopies = {
        ...baseHeadings,
        headings: () => {
            if (failHeadings) {
                failHeadings = false
                return Promise.reject(new Error("transient headings failure"))
            }
            return baseHeadings.headings()
        },
    }
    const degradedHeadings = await answer("threads", () => false, headingsCopy)
    assert.equal(degradedHeadings?.degraded, true)
    const recoveredHeadings = await answer("threads", () => false, headingsCopy)
    assert.equal(recoveredHeadings?.degraded, undefined)
})

test("DocsSearch skips caching degraded answers and caches healthy answers", async () => {
    const calls: string[] = []
    const responses: Answer[] = [
        { hits: [], degraded: true },
        { hits: [{ url: "/docs/collectors/", title: "Collectors", excerpt: "A <mark>collector</mark>" }], readAs: "collector" },
    ]
    const harness = createDocsSearchHarness()
    const { default: DocsSearch } = await loadDocsSearch({
        react: harness.react,
        docsSearch: {
            answer: async (typed) => {
                calls.push(typed)
                return responses.shift()
            },
        },
    })

    const setQuery = (value: string) => {
        const tree = harness.render(DocsSearch)
        const input = findElement(tree, (el) => el.type === "input" && el.props?.type === "search")
        assert.ok(input, "Expected search input")
        ;(input.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value } })
        return harness.render(DocsSearch)
    }

    // First attempt returns a degraded empty answer and must not populate answerCache
    setQuery("colector")
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(calls, ["colector"])

    // Re-running the same query must query again instead of serving the degraded empty answer
    setQuery("")
    setQuery("colector")
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(calls, ["colector", "colector"])
    const recoveredTree = harness.render(DocsSearch)
    const results = findElement(recoveredTree, (el) => typeof el.type === "function" && Array.isArray(el.props?.hits))
    assert.equal((results?.props?.hits as Hit[] | undefined)?.[0]?.url, "/docs/collectors/")

    // A third lookup reuses the cached healthy answer without another search call
    setQuery("")
    setQuery("colector")
    await Promise.resolve()
    assert.deepEqual(calls, ["colector", "colector"])
})

test("DocsSearch keeps Title-Case Popular Topic labels, searches lowercase queries, and sets autoCapitalize=\"none\"", async () => {
    const { default: DocsSearchSsr } = await loadDocsSearch()
    const ssrHtml = renderToStaticMarkup(createElement(DocsSearchSsr))
    const combobox = [...ssrHtml.matchAll(/<input\b[^>]*>/g)].map((match) => match[0]).find((tag) => /\btype="search"/.test(tag))
    assert.ok(combobox, "Expected rendered <input type=\"search\"> in DocsSearch")
    assert.match(combobox, /\bautocapitalize="none"/i)

    const queried: string[] = []
    const harness = createDocsSearchHarness()
    const { default: DocsSearch } = await loadDocsSearch({
        react: harness.react,
        docsSearch: {
            answer: async (typed) => {
                queried.push(typed)
                return { hits: [] }
            },
        },
    })

    const initialTree = harness.render(DocsSearch)
    const picks = findAllElements(initialTree, (el) => el.type === "button" && el.props?.className === "search-pick")
    assert.ok(picks.length > 0, "Expected at least one Popular Topic button")
    const labels = picks.map((pick) => {
        const label = pick.props?.children
        assert.equal(typeof label, "string")
        assert.equal(titleCase(label as string), label, `Expected Popular Topic label "${String(label)}" in Title Case`)
        return label as string
    })

    // Clicking each Title-Case topic button submits its lowercase query so guides outrank PascalCase API symbols
    for (const label of labels) {
        const tree = harness.render(DocsSearch)
        const input = findElement(tree, (el) => el.type === "input" && el.props?.type === "search")
        ;(input!.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value: "" } })
        const emptyTree = harness.render(DocsSearch)
        const button = findAllElements(emptyTree, (el) => el.type === "button" && el.props?.className === "search-pick").find(
            (el) => el.props?.children === label,
        )
        assert.ok(button, `Expected Popular Topic button "${label}"`)
        ;(button.props!.onClick as () => void)()
        const afterTree = harness.render(DocsSearch)
        const updatedInput = findElement(afterTree, (el) => el.type === "input" && el.props?.type === "search")
        assert.equal(updatedInput?.props?.value, label.toLowerCase())
    }
    assert.deepEqual(
        queried,
        labels.map((label) => label.toLowerCase()),
    )

    // Verify ranking behavior directly: lowercase topic queries rank guides first while PascalCase keeps code symbol priority
    const pages: Page[] = [
        { url: "/docs/commands/", title: "Add commands to a bot", kind: "guide", sections: [{ text: "Register prefix commands for a bot" }] },
        { url: "/docs/api/js-ts/commands/", title: "Commands", kind: "reference", sections: [{ text: "Commands API reference" }] },
        { url: "/docs/messages/", title: "Send and edit messages", kind: "guide", sections: [{ text: "Send and edit messages in channels" }] },
        { url: "/docs/api/js-ts/messages/", title: "Messages", kind: "reference", sections: [{ text: "Messages API reference" }] },
        filler("threads"),
    ]
    assert.equal((await search(pages, "commands"))[0]?.url, "/docs/commands/")
    assert.equal((await search(pages, "messages"))[0]?.url, "/docs/messages/")
    assert.equal((await search(pages, "Commands"))[0]?.url, "/docs/api/js-ts/commands/")
    assert.equal((await search(pages, "Messages"))[0]?.url, "/docs/api/js-ts/messages/")
})

test("corrected typos trigger chunk-failure detection when the worker returns empty for a known index word", async () => {
    const pages: Page[] = [
        { url: "/docs/chunk-collectors/", title: "Collectors", kind: "guide", sections: [{ text: "A collector gathers future replies" }] },
        {
            url: "/docs/chunk-embeds/",
            title: "Messages",
            kind: "guide",
            sections: [{ text: "Post text and embeds" }, { id: "send-an-embed", heading: "Send an embed", text: "An embed shows a title and fields" }],
        },
    ]
    const raw = index(pages)

    // Worker lost both the collector chunk and the embed chunk while checker still has them
    const brokenWorker: PagefindApi = {
        ...raw,
        search: async (query, options) => (query && /\b(?:collector|embed)\b/.test(query) ? { results: [] } : raw.search(query, options)),
        debouncedSearch: async (query, options) => (query && /\b(?:collector|embed)\b/.test(query) ? { results: [] } : raw.search(query, options)),
    }
    let reachCalls = 0
    let checkerCalls = 0
    let forgotSearcher = 0
    const base = copies(pages)
    const recoverable: SearchCopies = {
        ...base,
        searcher: async () => brokenWorker,
        checker: async () => {
            checkerCalls += 1
            return raw
        },
        reachIndex: async () => {
            reachCalls += 1
        },
        forgetSearcher: () => {
            forgotSearcher += 1
        },
    }

    // Sure-corrected typo recovers via checker and forgets the broken worker copy
    const sureRecovered = await answer("colector", () => false, recoverable)
    assert.equal(sureRecovered?.readAs, "collector")
    assert.equal(sureRecovered?.hits[0]?.url, "/docs/chunk-collectors/")
    assert.equal(reachCalls, 1)
    assert.equal(checkerCalls, 1)
    assert.equal(forgotSearcher, 1)

    // Confirmable four-letter typo recovers via checker when worker loses every corrected result
    const emptyWorker: PagefindApi = {
        ...raw,
        search: async (query, options) => (query === null ? raw.search(query, options) : { results: [] }),
        debouncedSearch: async () => ({ results: [] }),
    }
    let confirmReach = 0
    let confirmChecker = 0
    let confirmForgot = 0
    const confirmableCopy: SearchCopies = {
        ...copies(pages),
        searcher: async () => emptyWorker,
        checker: async () => {
            confirmChecker += 1
            return raw
        },
        reachIndex: async () => {
            confirmReach += 1
        },
        forgetSearcher: () => {
            confirmForgot += 1
        },
    }
    const confirmRecovered = await answer("send embd", () => false, confirmableCopy)
    assert.equal(confirmRecovered?.readAs, "send embed")
    assert.equal(confirmRecovered?.hits[0]?.url, "/docs/chunk-embeds/#send-an-embed")
    assert.equal(confirmReach, 1)
    assert.equal(confirmChecker, 1)
    assert.equal(confirmForgot, 1)

    // When the main-thread checker also loses a chunk, forgetChecker runs and the failure surfaces instead of empty results
    let failedChunkCount = 0
    let forgotChecker = 0
    const failingChecker: PagefindApi = {
        ...raw,
        search: async (query, options) => {
            if (query === "collector") {
                failedChunkCount += 1
                return { results: [] }
            }
            return raw.search(query, options)
        },
    }
    const failingCopy: SearchCopies = {
        ...copies(pages),
        searcher: async () => brokenWorker,
        checker: async () => failingChecker,
        failedChunks: () => failedChunkCount,
        forgetChecker: () => {
            forgotChecker += 1
        },
    }
    await assert.rejects(() => answer("colector", () => false, failingCopy), /could not be downloaded/)
    assert.equal(forgotChecker, 1)
})

test("built words.json ships parallel frequency counts and short-word counts alongside words and real", () => {
    const builtWords = new URL("../dist/pagefind/words.json", import.meta.url)
    assert.ok(existsSync(builtWords), "Build the site first: the check reads dist/pagefind/words.json")
    const data = JSON.parse(readFileSync(builtWords, "utf8")) as {
        words: string[]
        counts: number[]
        short: Record<string, number>
        real: string[]
    }
    assert.ok(data.words.length > 1000)
    assert.equal(data.counts.length, data.words.length)
    assert.ok(data.counts.every((count) => Number.isInteger(count) && count >= 1))
    assert.ok(data.short && typeof data.short.bot === "number" && data.short.bot >= 1)
    assert.ok(Array.isArray(data.real))
})
