// Docs search: what Pagefind is asked for a query and how its pages are ranked and shown. The search dialog runs it, and
// scripts/checks/search.mjs runs the same code against the built index to measure how often the right page comes first

import { isReaderWord, synonymVariants } from "./search-synonyms.ts"

// The parts of Pagefind's browser API that search uses. The index is written next to the built site by `pagefind --site dist`
export interface PagefindModule {
    createInstance(options: PagefindOptions & { baseUrl?: string; noWorker?: boolean }): PagefindApi
}
export interface PagefindApi {
    init(): Promise<void>
    destroy(): Promise<void>
    // A null query finds every page that the filters let through
    search(query: string | null, options?: { filters?: Record<string, string | { any: string[] }> }): Promise<{ results: PagefindResult[] }>
    debouncedSearch(query: string, options?: object, timeout?: number): Promise<{ results: PagefindResult[] } | null>
    // Each filter's values and how many pages have each. It reads only the small filter files, not the word index
    filters(): Promise<Record<string, Record<string, number>>>
}
export interface PagefindResult {
    id: string
    score: number
    // Where the query's words are on the page, the same as its data's locations
    words?: number[]
    data(): Promise<PagefindData>
}
export interface PagefindAnchor {
    element: string
    id: string
    text: string
    location: number
}
export interface PagefindData {
    url: string
    raw_content: string
    locations: number[]
    anchors: PagefindAnchor[]
    // search holds other names for the page's topic, joined with commas: A guide's sidebar label and its search front
    // matter
    meta: { title?: string; group?: string; kind?: string; search?: string }
}
export type SearchHitKind = "guide" | "reference" | "codes"
export interface Hit {
    url: string
    title: string
    section?: string
    group?: string
    kind?: SearchHitKind
    excerpt: string
}

// What a search answers: Its results, and how it read the query
export interface Answer {
    hits: Hit[]
    // The query as search read it after correcting a clear typo, such as collector for colector. The dialog shows it with
    // a way back to the query as typed
    readAs?: string
    // A correction search did not apply, because the word may be meant as typed, such as model for modal. The dialog
    // offers it
    suggestion?: string
    // True when page counts, shared headings or the word list failed to load transiently, so callers skip caching this answer
    readonly degraded?: boolean
}

// How Pagefind weighs its matches. The dialog and the search check open the index with these
export interface PagefindOptions {
    ranking?: { termSimilarity?: number; pageLength?: number; termSaturation?: number; termFrequency?: number }
}
export const pagefindOptions: PagefindOptions = {}

// How many candidate pages ranking inspects per search
export const rankLimit = 48

// Words that join a query but say nothing about what to find. They need not match and are never highlighted
const stopWords = new Set(
    "a all an and are as at be by can could do does for from have how i in is it its my of on or should the this to want was what when where which who why will with would you your".split(" "),
)

// What Pagefind is asked for. It requires every word it is given, so a question loses the words that say nothing about
// what to find, unless nothing else is left
const retrievalText = (text: string) =>
    text
        .split(/\s+/)
        .filter((word) => !stopWords.has(word.toLowerCase()))
        .join(" ") || text

// Lowercase letters and digits only, the way Pagefind compares words
const bare = (word: string) => word.replace(/&lt;|&gt;|&amp;/g, " ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")

// The words of a title or heading, with camelCase and dotted names split apart, so RateLimitError reads as rate limit error
const wordsOf = (text: string) =>
    text
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)

const isConsonant = (code: number) =>
    code >= 97 && code <= 122 && code !== 97 && code !== 101 && code !== 105 && code !== 111 && code !== 117

const stemCache = new Map<string, readonly string[]>()
const stemCacheLimit = 8192

// Base forms a word with a regular English ending may come from: Plurals, -ed, -ing and -er, including doubled final
// consonants for -ed and -ing such as embedded -> embed or banned -> ban, and -ies/-ied -> -y such as replies -> reply.
// A doubled last letter without an ending, as in sendd or messagess, is no ending
function stemsOf(word: string): readonly string[] {
    const len = word.length
    if (len < 4) return emptyStems
    const cached = stemCache.get(word)
    if (cached) return cached
    const stems: string[] = []
    const add = (stem: string) => {
        if (stem.length >= 3 && !stems.includes(stem)) stems.push(stem)
    }
    const last = word.charCodeAt(len - 1)
    if (last === 115) {
        // -ies, -s (not -ss), -es
        if (word.endsWith("ies")) add(`${word.slice(0, -3)}y`)
        if (word.charCodeAt(len - 2) !== 115) add(word.slice(0, -1))
        if (word.charCodeAt(len - 2) === 101) add(word.slice(0, -2))
    } else if (last === 100) {
        // -ied, -ed, -d (after e)
        if (word.endsWith("ied")) add(`${word.slice(0, -3)}y`)
        if (word.charCodeAt(len - 2) === 101) {
            add(word.slice(0, -2))
            add(word.slice(0, -1))
            if (len >= 5 && word.charCodeAt(len - 3) === word.charCodeAt(len - 4) && isConsonant(word.charCodeAt(len - 3))) {
                add(word.slice(0, -3))
            }
        }
    } else if (last === 103 && word.endsWith("ing")) {
        add(word.slice(0, -3))
        add(`${word.slice(0, -3)}e`)
        if (len >= 6 && word.charCodeAt(len - 4) === word.charCodeAt(len - 5) && isConsonant(word.charCodeAt(len - 4))) {
            add(word.slice(0, -4))
        }
    } else if (last === 114 && word.charCodeAt(len - 2) === 101) {
        // -er, -r (after e)
        add(word.slice(0, -2))
        add(word.slice(0, -1))
    }
    const result = stems.length ? stems : emptyStems
    if (stemCache.size >= stemCacheLimit) stemCache.clear()
    stemCache.set(word, result)
    return result
}
const emptyStems: readonly string[] = []

// The longest phrase in a guide's sidebar label or search front matter, in words. A query's phrases up to this long are
// compared with them
export const aliasWords = 6

// A guide's sidebar label or search phrase as the index files it and a query's phrase is compared with it: Lowercase
// words joined by single spaces, so first bot, First Bot and first-bot are the same
export const aliasKey = (text: string) => wordsOf(text).join(" ")

interface IndexedWord {
    word: string
    stems: readonly string[]
}

interface IndexedText {
    bare: string
    words: readonly IndexedWord[]
    contentWords: readonly IndexedWord[]
}

function indexText(text: string): IndexedText {
    const rawWords = wordsOf(text)
    const words: IndexedWord[] = rawWords.map((word) => ({ word, stems: stemsOf(word) }))
    const contentWords = words.filter((item) => !stopWords.has(item.word))
    return { bare: bare(text), words, contentWords }
}

interface Query {
    // Every word as typed, split the way titles are split
    words: string[]
    // Non-stop words in order, for phrase matching
    content: string[]
    // Every word joined without separators, for exact anchor comparisons
    joinedWords: string
    // The words that must match. A query of only stop words keeps them all
    keys: string[]
    // Precomputed stems for every key and content word
    keyStems: Map<string, readonly string[]>
    // A dotted or camelCase name may match as its words instead, as the code guild.notFound is listed under guild.<reason>
    parts: Map<string, string[]>
    // A query that is one name as code writes it, such as client.closed or onError, as one word: clientclosed
    name?: string
    // That name as typed
    token?: string
    // Hyphenated form for a dotted query such as events.dropped -> events-dropped
    dottedId?: string
    // True when the query is shaped like code (dotted, camelCase, PascalCase or underscored)
    code: boolean
    // How much naming each key word is worth: More for a word few pages use, such as cooldown, than for bot
    weights: Map<string, number>
    // How many pages hold each key word, for a query of several key words
    holding: Map<string, number>
    // How many pages share a heading's text and its address, from headings.json
    sharing: (anchor: PrecomputedAnchor) => { text: number; id: number }
}

// A method as code calls it, such as client.messages.send, is named in the reference without the client
const withoutClient = (text: string) => text.replace(/^\s*client\.(?=[\p{L}\p{N}_]+\.)/iu, "")

function parseQuery(text: string): Query {
    const words = wordsOf(text)
    const content = words.filter((word) => !stopWords.has(word))
    // A dotted or camelCase name such as guild.create is also the one word Pagefind indexes, guildcreate
    const names = text.split(/\s+/).filter((word) => bare(word).length > 1 && !stopWords.has(bare(word)))
    const parts = new Map(names.map((name) => [bare(name), wordsOf(name).filter((word) => !stopWords.has(word))] as const).filter(([, split]) => split.length > 1))
    const token = text.trim()
    const singleToken = /^[\p{L}\p{N}_.]+$/u.test(token)
    const name = singleToken && /[\p{L}\p{N}]\.[\p{L}\p{N}]|[a-z][A-Z]|_/u.test(token) ? bare(token) : undefined
    const dottedId = name && token.includes(".") ? token.toLowerCase().replaceAll(".", "-") : undefined
    const code = !!name || (singleToken && /[A-Z]/.test(token)) || /[a-z][A-Z]|[\p{L}\p{N})]\.[\p{L}\p{N}]|_|[()]/u.test(token)
    const keys = [...new Set([...(content.length ? content : words), ...names.map(bare)])]
    const keyStems = new Map<string, readonly string[]>()
    for (const word of new Set([...keys, ...words])) keyStems.set(word, stemsOf(word))
    return {
        words,
        content,
        joinedWords: words.join(""),
        keys,
        keyStems,
        parts,
        name,
        token: name ? token : undefined,
        dottedId,
        code,
        weights: new Map(),
        holding: new Map(),
        sharing: () => ({ text: 1, id: 1 }),
    }
}

// Whether an indexed word matches a query key symmetrically via exact match, stem match, or prefix for keys of 4+
// letters (and short prefixes only inside code names such as runB). Stems match exact words or shared stems only, so a
// stripped typo such as intens -> inten never falsely matches intent
function wordMatchesIndexed(doc: IndexedWord, key: string, keyStems: readonly string[], allowShortPrefix: boolean): boolean {
    if (doc.word === key) return true
    if ((allowShortPrefix || key.length >= 4) && doc.word.startsWith(key)) return true
    if (doc.stems.includes(key)) return true
    for (const stem of keyStems) {
        if (doc.word === stem || doc.stems.includes(stem)) return true
    }
    return false
}

function matchesBare(indexed: IndexedText, key: string): boolean {
    return key.length >= 4 && indexed.bare.includes(key)
}

function subWordsMatch(raw: string, plain: string, key: string): boolean {
    if (plain === key || stemsOf(plain).includes(key)) return true
    const parts = wordsOf(raw)
    return parts.some((part) => part === key || stemsOf(part).includes(key))
}

// Pagefind matches word prefixes and stems, and with no real match it falls back to as little as one letter. A word
// counts only when it holds the query word or shares an exact stem, guarding short keys (<= 3 letters) against false
// substrings such as ban inside userBanner
function holdsWord(raw: string, plain: string, key: string, keyStems: readonly string[], allowShortPrefix: boolean): boolean {
    if (!plain) return false
    if (key.length >= 4) {
        if (plain.includes(key)) return true
        const plainStems = stemsOf(plain)
        if (plainStems.includes(key)) return true
        for (const stem of keyStems) {
            if (plain === stem || plainStems.includes(stem)) return true
            if (plain.includes(stem) && subWordsMatch(raw, plain, stem)) return true
        }
        return false
    }
    if (!plain.includes(key)) return false
    if (allowShortPrefix) return true
    return subWordsMatch(raw, plain, key)
}

function keyNamedBy(indexed: IndexedText, key: string, query: Query, words: readonly IndexedWord[]): boolean {
    const keyStems = query.keyStems.get(key) ?? stemsOf(key)
    const allowShort = !!query.name
    return words.some((doc) => wordMatchesIndexed(doc, key, keyStems, allowShort)) || matchesBare(indexed, key)
}

// 1 for an exact or prefix word match in a title or heading, 0.6 when matched only through a different stem (such as
// define for defined), and 0 when absent
function keyMatchStrength(indexed: IndexedText, key: string, query: Query, words: readonly IndexedWord[]): number {
    const allowShort = !!query.name
    for (const doc of words) {
        if (doc.word === key || ((allowShort || key.length >= 4) && doc.word.startsWith(key))) return 1
    }
    if (matchesBare(indexed, key)) return 1
    const keyStems = query.keyStems.get(key) ?? stemsOf(key)
    return words.some((doc) => wordMatchesIndexed(doc, key, keyStems, allowShort)) ? 0.6 : 0
}

// How well a title or heading names the query: 2 for the whole phrase in order, 1 for every key word, 0 otherwise
function nameScoreIndexed(indexed: IndexedText, query: Query) {
    // A heading names a phrase of plain words with stop words between them, as Events and Handlers names event handler.
    // A name as code writes it, such as runB, keeps every word
    const words = query.name ? indexed.words : indexed.contentWords
    const phrase = query.content.length ? query.content : query.words
    const allowShort = !!query.name
    for (let start = 0; start + phrase.length <= words.length; start++) {
        let matched = true
        for (let index = 0; index < phrase.length; index++) {
            const word = phrase[index]!
            if (!wordMatchesIndexed(words[start + index]!, word, query.keyStems.get(word) ?? stemsOf(word), allowShort)) {
                matched = false
                break
            }
        }
        if (matched) return 2
    }
    const names = (key: string) => keyNamedBy(indexed, key, query, words)
    return query.keys.every((key) => names(key) || !!query.parts.get(key)?.every(names)) ? 1 : 0
}

// How much of the query a title or heading names, for when none names it all: The weights of the key words it names,
// each times the match strength and the evidence its naming gives, in full for a title
function coverageIndexed(indexed: IndexedText, query: Query, evidence: (key: string) => number = () => 1) {
    const strength = (key: string) => {
        const direct = keyMatchStrength(indexed, key, query, indexed.words)
        if (direct > 0) return direct
        const parts = query.parts.get(key)
        if (!parts?.length) return 0
        let min = 1
        for (const part of parts) {
            const partStrength = keyMatchStrength(indexed, part, query, indexed.words)
            if (partStrength === 0) return 0
            if (partStrength < min) min = partStrength
        }
        return min
    }
    let sum = 0
    for (const key of query.keys) {
        const s = strength(key)
        if (s > 0) sum += (query.weights.get(key) ?? 1) * s * evidence(key)
    }
    return sum
}

// Per-index caches for filters, null-query page handles, page texts, word counts and metadata
const filtersCache = new WeakMap<PagefindApi, Promise<Record<string, Record<string, number>>>>()
function cachedFilters(api: PagefindApi): Promise<Record<string, Record<string, number>>> {
    const existing = filtersCache.get(api)
    if (existing) return existing
    const loading = api.filters()
    filtersCache.set(api, loading)
    loading.catch(() => {
        if (filtersCache.get(api) === loading) filtersCache.delete(api)
    })
    return loading
}

const nullHandlesCache = new WeakMap<PagefindApi, Promise<Map<string, PagefindResult>>>()
function cachedNullHandles(api: PagefindApi): Promise<Map<string, PagefindResult>> {
    const existing = nullHandlesCache.get(api)
    if (existing) return existing
    const loading = api.search(null).then((response) => new Map(response.results.map((result) => [result.id, result] as const)))
    nullHandlesCache.set(api, loading)
    loading.catch(() => {
        if (nullHandlesCache.get(api) === loading) nullHandlesCache.delete(api)
    })
    return loading
}

// Warms the worker's WASM module, metadata and filter tables while the reader types
export function warmIndex(api: PagefindApi) {
    cachedFilters(api).catch(() => {})
    cachedNullHandles(api).catch(() => {})
}

// Deduplicates per-index metadata loads without caching transient failures, reporting whether a fetch failed
function cachedByApi<T, F = undefined>(fallback: F, failureMessage: string) {
    const values = new WeakMap<PagefindApi, T>()
    const inflight = new WeakMap<PagefindApi, Promise<{ value: T | F; failed: boolean }>>()
    return {
        get: (api: PagefindApi) => values.get(api),
        has: (api: PagefindApi) => values.has(api),
        set(api: PagefindApi, value: T) {
            values.set(api, value)
        },
        load(api: PagefindApi, fetch: () => Promise<T>): Promise<{ value: T | F; failed: boolean }> {
            if (values.has(api)) return Promise.resolve({ value: values.get(api)!, failed: false })
            const existing = inflight.get(api)
            if (existing) return existing
            const loading = fetch().then(
                (value) => {
                    values.set(api, value)
                    if (inflight.get(api) === loading) inflight.delete(api)
                    return { value, failed: false }
                },
                (error: unknown) => {
                    console.error(failureMessage, error)
                    if (inflight.get(api) === loading) inflight.delete(api)
                    return { value: fallback, failed: true }
                },
            )
            inflight.set(api, loading)
            return loading
        },
    }
}

// How many pages hold each word, by index copy, preferring exact counts from words.json and falling back to Pagefind
const pageCounts = new WeakMap<PagefindApi, Map<string, Promise<number>>>()
const pageTotals = cachedByApi<number, number>(0, "Search could not read how many pages it holds, so it weighs every word the same:")
const headingTotals = cachedByApi<HeadingCounts>(undefined, "Search could not read how many pages share each heading, so every heading counts in full:")
const wordLists = cachedByApi<SearchWords>(undefined, "Search could not load its word list, so it cannot correct typos:")

function pagesHolding(api: PagefindApi, word: string): Promise<number> {
    const loaded = wordLists.get(api)
    if (loaded) {
        const fast = wordIndexOf(loaded).counts?.get(word)
        if (fast !== undefined) return Promise.resolve(fast)
    }
    let counts = pageCounts.get(api)
    if (!counts) {
        counts = new Map<string, Promise<number>>()
        pageCounts.set(api, counts)
    }
    if (!counts.has(word)) {
        const loading = api.search(word).then((search) => search.results.length)
        counts.set(word, loading)
        loading.catch(() => {
            if (counts.get(word) === loading) counts.delete(word)
        })
    }
    return counts.get(word)!
}

// Weighs a query of several key words by how rare each word is, using words.json counts when available and Pagefind otherwise
async function weigh(api: PagefindApi, query: Query) {
    const total = pageTotals.get(api)
    // A query that already has weights, such as the rest of a query with one word left out, keeps them
    if (query.keys.length < 2 || !total || query.weights.size) return query
    const counts = await Promise.all(query.keys.map((key) => pagesHolding(api, key)))
    return {
        ...query,
        weights: new Map(query.keys.map((key, index) => [key, Math.log((total + 1) / (counts[index]! + 1))])),
        holding: new Map(query.keys.map((key, index) => [key, counts[index]!])),
    }
}

// A word that reads as code rather than prose
const codeLike = (word: string) => /[{}()[\]=;|`]|&lt;|&gt;|^\W+$|[a-z][A-Z]|\w\.\w/.test(word)

const sentenceEnd = (word = "") => /[.!?:]$/.test(word)

const excerptWords = 24

const unescaped = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
const display = (word: string) => word.replace(/&(?!lt;|gt;|amp;)/g, "&amp;").replace(/"/g, "&quot;")

// The mark covers the word, not the punctuation after it. An escaped character such as &gt; stays whole, so its
// semicolon is no punctuation
const highlight = (word: string) => {
    const [, core, after] = /^(.*?(?:&(?:lt|gt|amp);)?)([.,:;!?)]*)$/s.exec(word) ?? [word, word, ""]
    return core ? `<mark>${display(core)}</mark>${display(after)}` : display(word)
}

const cleanTitle = (text: string) => text.replace(/\s*#\s*$/, "").trim()

// A heading as headings.json files it: Its words in lowercase, without the # a reference heading ends with
export const headingKey = (text: string) => aliasKey(cleanTitle(text))

// How many pages share each heading, as scripts/docs/search-words.mjs writes them to headings.json beside the index: The
// heading texts, as headingKey writes them, and the heading addresses that two pages or more share, with how many share
// each. Any other heading is on one page
export interface HeadingCounts {
    texts: Record<string, number>
    ids: Record<string, number>
}

// How many pages share a heading's text and its address. An address that only spells the heading's own words, as a
// guide's variables for Variables, says no more than the heading, so it counts as the heading's text does
function sharerOf(counts: HeadingCounts | undefined) {
    const count = (shared: Record<string, number> | undefined, key: string) => (shared && Object.hasOwn(shared, key) ? shared[key]! : 1)
    return (anchor: PrecomputedAnchor) => {
        const text = count(counts?.texts, anchor.headingKey)
        return { text, id: anchor.sameIdAndText ? text : count(counts?.ids, anchor.id) }
    }
}

// The evidence a heading gives by naming a query word, the way BM25 weighs a word by the documents that hold it: In
// full when no other page that holds the word shares the heading, less the more of those pages share it, and none once
// half of them do, as for a heading such as Variables that many reference pages file their exported values under
function evidence(sharing: number, holding: number | undefined) {
    if (sharing < 2 || !holding || holding < 2) return 1
    return Math.max(0, Math.log((holding + 1) / (2 * sharing)) / Math.log((holding + 1) / 2))
}

// A reference entry's heading shows only its own name, such as send, while its address holds the full one, messages-send
const fullName = (anchor: PagefindAnchor) => anchor.id.replaceAll("-", " ")

// How much of the query a heading names: By its text, as many pages share it, or by its address, which names a
// reference entry in full, as messages-send for send, and which fewer pages share
function headingCoverageIndexed(anchor: PrecomputedAnchor, query: Query) {
    if (!query.keys.length) return 0
    const { text, id } = query.sharing(anchor)
    return Math.max(
        coverageIndexed(anchor.clean, query, (key) => evidence(text, query.holding.get(key))),
        coverageIndexed(anchor.full, query, (key) => evidence(id, query.holding.get(key))),
    )
}

function headingCoversKeyWithEvidence(anchor: PrecomputedAnchor, key: string, query: Query): boolean {
    const { text, id } = query.sharing(anchor)
    const textEvidence = evidence(text, query.holding.get(key))
    if (textEvidence > 0 && (keyNamedBy(anchor.clean, key, query, anchor.clean.words) || !!query.parts.get(key)?.every((part) => keyNamedBy(anchor.clean, part, query, anchor.clean.words)))) {
        return true
    }
    const idEvidence = evidence(id, query.holding.get(key))
    if (idEvidence > 0 && (keyNamedBy(anchor.full, key, query, anchor.full.words) || !!query.parts.get(key)?.every((part) => keyNamedBy(anchor.full, part, query, anchor.full.words)))) {
        return true
    }
    return false
}

interface Ranked {
    hit: Hit
    // Deferred excerpt builder, invoked only for the final displayed results
    buildExcerpt?: () => string
    // Whether the page title or a section heading names the query: 3 for an entry's exact full name, 2.5 for an entry that
    // only its address or code names, 2 for the phrase, 1 for every key word. It ranks above Pagefind's score
    named: number
    // How well the page title alone names the query
    titled: number
    // 1 when a phrase-matching heading or title has no extra content words beyond the query, as Gateway for what is the gateway
    exactHeading: number
    // How much of the query the page title or the chosen heading names, its rare words counting for more
    covered: number
    // 1 when the page holds every key word of the query, 0 when it lacks one
    whole: number
    // 1 for a guide that answers a question in words, such as how do I reply to a message, which asks for a guide more
    // than for a reference entry
    guide: number
    // 1 for a guide whose title or heading names a plain lowercase prose query, preferring guides over API classes
    plainGuide: number
    score: number
}

// The order of results: How well a title or heading names the query, then a guide for a question or plain prose match,
// how well the page title names it, an exact heading with no extra words, how much of the query the title or chosen
// heading names, a page that holds every word before one that lacks one, and Pagefind's score
const order = (a: Ranked, b: Ranked) =>
    b.named - a.named ||
    b.guide - a.guide ||
    b.plainGuide - a.plainGuide ||
    b.titled - a.titled ||
    b.exactHeading - a.exactHeading ||
    b.covered - a.covered ||
    b.whole - a.whole ||
    b.score - a.score

interface PrecomputedAnchor {
    id: string
    text: string
    cleanText: string
    cleanLower: string
    location: number
    idBare: string
    headingKey: string
    sameIdAndText: boolean
    headingLength: number
    clean: IndexedText
    full: IndexedText
}

interface PrecomputedSection {
    anchor?: PrecomputedAnchor
    start: number
    end: number
    entry: boolean
    familyMatch?: boolean
}

interface NonHeadingAnchor {
    anchor: PagefindAnchor
    idSuffixes: Set<string>
    end: number
}

// A page's address, words, headings and normalized metadata, which stay the same from query to query. Each page is
// loaded once per Pagefind instance through a null-query handle so Pagefind skips its unused excerpt work
interface PageText {
    url: string
    baseUrl: string
    words: string[]
    bareWords: (string | undefined)[]
    titleClean: string
    titleLower: string
    title: IndexedText
    terms: IndexedText[]
    meta: PagefindData["meta"]
    kind?: SearchHitKind
    headings: PrecomputedAnchor[]
    sections: PrecomputedSection[]
    nonHeadingAnchors: NonHeadingAnchor[]
}

function precomputeAnchor(anchor: PagefindAnchor): PrecomputedAnchor {
    const cleanText = cleanTitle(anchor.text)
    const clean = indexText(cleanText)
    const full = indexText(fullName(anchor))
    const idBare = bare(anchor.id)
    return {
        id: anchor.id,
        text: anchor.text,
        cleanText,
        cleanLower: cleanText.toLowerCase(),
        location: anchor.location,
        idBare,
        headingKey: aliasKey(cleanText),
        sameIdAndText: idBare === clean.bare,
        headingLength: clean.words.length,
        clean,
        full,
    }
}

function kindOf(meta: PagefindData["meta"]): SearchHitKind | undefined {
    if (meta.kind === "guide" || meta.kind === "reference" || meta.kind === "codes") return meta.kind
    if (!meta.group) return undefined
    if (meta.group === "API reference") return "reference"
    if (meta.group === "Error and log codes") return "codes"
    return "guide"
}

function buildPageText(data: PagefindData): PageText {
    const words = data.raw_content.split(/[\r\n\s]+/)
    const titleClean = cleanTitle(data.meta.title ?? data.url)
    const title = indexText(titleClean)
    const terms = (data.meta.search ?? "")
        .split(",")
        .map((term) => term.trim())
        .filter(Boolean)
        .map(indexText)
    const headingAnchors = data.anchors
        .filter((anchor) => /^h\d$/i.test(anchor.element) && /\S/.test(anchor.text))
        .sort((a, b) => a.location - b.location)
    const headings = headingAnchors.map(precomputeAnchor)
    const sections: PrecomputedSection[] = [{ anchor: undefined, start: 0, end: headings[0]?.location ?? words.length, entry: false }]
    for (let i = 0; i < headings.length; i++) {
        sections.push({ anchor: headings[i], start: headings[i]!.location, end: headings[i + 1]?.location ?? words.length, entry: false })
    }
    const marks = data.anchors.map((anchor) => anchor.location).sort((a, b) => a - b)
    const nonHeadingAnchors: NonHeadingAnchor[] = []
    for (const anchor of data.anchors) {
        if (/^h\d$/i.test(anchor.element)) continue
        const parts = anchor.id.split("-")
        const idSuffixes = new Set<string>()
        let suffix = ""
        for (let index = parts.length - 1; index >= 0; index--) {
            suffix = parts[index]! + suffix
            idSuffixes.add(suffix)
        }
        // Binary search for first mark strictly greater than anchor.location
        let lo = 0
        let hi = marks.length
        while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (marks[mid]! <= anchor.location) lo = mid + 1
            else hi = mid
        }
        nonHeadingAnchors.push({ anchor, idSuffixes, end: lo < marks.length ? marks[lo]! : words.length })
    }
    return {
        url: data.url,
        baseUrl: data.url.split("#")[0]!,
        words,
        bareWords: Array.from<string | undefined>({ length: words.length }),
        titleClean,
        titleLower: titleClean.toLowerCase(),
        title,
        terms,
        meta: data.meta,
        kind: kindOf(data.meta),
        headings,
        sections,
        nonHeadingAnchors,
    }
}

const pageTextCaches = new WeakMap<PagefindApi, Map<string, Promise<PageText>>>()
const pageTextLimit = 256

function pageText(api: PagefindApi, result: PagefindResult): Promise<PageText> {
    let cache = pageTextCaches.get(api)
    if (!cache) {
        cache = new Map<string, Promise<PageText>>()
        pageTextCaches.set(api, cache)
    }
    const kept = cache.get(result.id)
    if (kept) {
        cache.delete(result.id)
        cache.set(result.id, kept)
        return kept
    }
    const loading = (async () => {
        const handles = await cachedNullHandles(api).catch(() => undefined)
        const handle = handles?.get(result.id)
        const data = await (handle ? handle.data() : result.data())
        return buildPageText(data)
    })()
    cache.set(result.id, loading)
    loading.catch(() => {
        if (cache.get(result.id) === loading) cache.delete(result.id)
    })
    while (cache.size > pageTextLimit) cache.delete(cache.keys().next().value!)
    return loading
}

function bareAt(data: PageText, location: number): string {
    const cached = data.bareWords[location]
    if (cached !== undefined) return cached
    const computed = bare(data.words[location] ?? "")
    data.bareWords[location] = computed
    return computed
}

function lowerBound(sorted: readonly number[], value: number): number {
    let lo = 0
    let hi = sorted.length
    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (sorted[mid]! < value) lo = mid + 1
        else hi = mid
    }
    return lo
}

function sentenceOf(words: readonly string[], location: number, start: number): readonly [number, number] {
    let from = location
    // A sentence also starts where prose follows code, as in } The helper returns
    while (from > start && !sentenceEnd(words[from - 1]) && !(codeLike(words[from - 1]!) && /^[A-Z][a-z]/.test(words[from]!))) from--
    let to = location
    while (to < words.length - 1 && !sentenceEnd(words[to])) to++
    return [from, to + 1] as const
}

function proseRatio(words: readonly string[], from: number, to: number): number {
    const len = to - from
    if (!len) return 0
    let codeCount = 0
    for (let i = from; i < to; i++) {
        if (codeLike(words[i]!)) codeCount++
    }
    return 1 - codeCount / len
}

function buildExcerptText(data: PageText, section: PrecomputedSection, inside: readonly number[], hits: readonly number[], query: Query): string {
    const { words } = data
    const allowShort = !!query.name
    // The heading's own words open the section, and the title opens the page. The excerpt starts after them
    const label = section.anchor ? section.anchor.text : data.titleClean
    const labelWords = label.split(/\s+/).filter(Boolean)
    let opens = labelWords.length > 0 && section.start + labelWords.length <= words.length
    for (let i = 0; opens && i < labelWords.length; i++) {
        if (bareAt(data, section.start + i) !== bare(labelWords[i]!)) opens = false
    }
    const body = opens ? Math.min(section.start + labelWords.length, section.end) : section.start

    // The sentence to show: Prose first, then the most key words. Skip repeated hits inside the same sentence
    let bestPick: { location: number; from: number; keys: number; prose: number } | undefined
    let prevSentenceEnd = -1
    for (const location of inside) {
        if (location < body || location < prevSentenceEnd) continue
        const [from, to] = sentenceOf(words, location, body)
        prevSentenceEnd = to
        let keys = 0
        for (const key of query.keys) {
            const stems = query.keyStems.get(key) ?? stemsOf(key)
            for (let i = from; i < to; i++) {
                if (holdsWord(words[i]!, bareAt(data, i), key, stems, allowShort)) {
                    keys++
                    break
                }
            }
        }
        const ratio = proseRatio(words, from, to)
        if (
            !bestPick ||
            Number(ratio > 0.6) - Number(bestPick.prose > 0.6) > 0 ||
            (Number(ratio > 0.6) === Number(bestPick.prose > 0.6) &&
                (keys > bestPick.keys || (keys === bestPick.keys && (ratio > bestPick.prose || (ratio === bestPick.prose && location < bestPick.location)))))
        ) {
            bestPick = { location, from, keys, prose: ratio }
        }
    }

    let start = bestPick ? bestPick.from : body
    let lead = ""
    // A long sentence is cut a few words before its match, so the highlight stays in view
    if (bestPick && bestPick.location - start > excerptWords - 8) {
        start = bestPick.location - 6
        lead = "… "
    }
    let stop = Math.min(section.end, start + excerptWords)
    // End at a sentence when one ends in the second half of the excerpt
    for (let index = stop - 1; index > start + excerptWords / 2; index--) {
        if (sentenceEnd(words[index])) {
            stop = index + 1
            break
        }
    }
    const marked = new Set(hits)
    const rendered: string[] = []
    for (let index = start; index < stop; index++) {
        const word = words[index]!
        rendered.push(marked.has(index) ? highlight(word) : display(word))
    }
    const tail = stop < section.end && !sentenceEnd(words[stop - 1]) ? " …" : ""
    return lead + rendered.join(" ") + tail
}

function matchesCodeFamily(code: string | undefined, token: string): boolean {
    if (!code || !code.includes("&lt;")) return false
    const pattern = code
        .split(/&lt;[^&]*&gt;/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("[\\p{L}\\p{N}]+")
    return new RegExp(`^${pattern}$`, "u").test(token)
}

// Picks the section whose heading or text best answers the query, deferring excerpt construction until the top hits are
// chosen
async function toHit(api: PagefindApi, result: PagefindResult, query: Query): Promise<Omit<Ranked, "guide" | "plainGuide"> | undefined> {
    const data = await pageText(api, result)
    const locations = result.words ?? (await result.data()).locations
    const allowShort = !!query.name
    const termed = data.terms.length ? Math.max(0, ...data.terms.map((term) => nameScoreIndexed(term, query))) : 0
    const { words } = data

    // Deduplicate, filter to real key matches, and record per-location matched key bitmasks in one pass
    const keyCount = query.keys.length
    const useMask = keyCount <= 30
    const keyStemsList = query.keys.map((key) => query.keyStems.get(key) ?? stemsOf(key))
    const keyWeightsList = query.keys.map((key) => query.weights.get(key) ?? 1)
    const seenLocations = new Set<number>()
    const pairs: { location: number; mask: number }[] = []
    let pageHitMask = 0
    for (const location of locations) {
        if (seenLocations.has(location)) continue
        seenLocations.add(location)
        const raw = words[location] ?? ""
        const plain = bareAt(data, location)
        let mask = 0
        let matched = false
        for (let k = 0; k < keyCount; k++) {
            if (holdsWord(raw, plain, query.keys[k]!, keyStemsList[k]!, allowShort)) {
                matched = true
                if (useMask) mask |= 1 << k
            }
        }
        if (matched) {
            pairs.push({ location, mask })
            pageHitMask |= mask
        }
    }
    pairs.sort((a, b) => a.location - b.location)
    const hits = pairs.map((pair) => pair.location)
    const hitMasks = pairs.map((pair) => pair.mask)

    // Every key word must really appear, so nonsense finds nothing instead of pages with one matching letter
    const keyIndexMap = useMask ? new Map(query.keys.map((key, index) => [key, index] as const)) : undefined
    const found = (key: string) => {
        const bitIndex = keyIndexMap?.get(key)
        if (bitIndex !== undefined && (pageHitMask & (1 << bitIndex)) !== 0) return true
        if (keyNamedBy(data.title, key, query, data.title.words)) return true
        if (data.terms.some((term) => keyNamedBy(term, key, query, term.words))) return true
        if (bitIndex === undefined && hits.some((location) => holdsWord(words[location] ?? "", bareAt(data, location), key, query.keyStems.get(key) ?? stemsOf(key), allowShort))) {
            return true
        }
        return data.headings.some((anchor) => anchor.idBare === key)
    }
    if (!query.keys.every((key) => found(key) || !!query.parts.get(key)?.every(found))) return undefined

    // Precompute title coverage and untitled keys once per page so section scoring does not double-count title words
    const titleCovered = coverageIndexed(data.title, query)
    const untitledKeys = query.keys.filter((key) => !keyNamedBy(data.title, key, query, data.title.words) && !query.parts.get(key)?.every((part) => keyNamedBy(data.title, part, query, data.title.words)))
    const untitledQuery: Query = untitledKeys.length === query.keys.length ? query : { ...query, keys: untitledKeys }
    const sectionKeys = untitledKeys.length ? untitledKeys : query.keys
    const sectionKeyIndices = useMask ? sectionKeys.map((key) => keyIndexMap!.get(key)!) : undefined
    const pageIsGuide = data.kind ? data.kind === "guide" : !/\/docs\/(?:[^/]+\/)?(?:api|codes)\//.test(data.url)

    // Collect candidate sections: Precomputed heading sections plus any matching non-heading entry anchors for code names
    const sections: PrecomputedSection[] = data.sections.slice()
    if (query.name) {
        const token = query.token ?? ""
        for (const item of data.nonHeadingAnchors) {
            const familyMatch = matchesCodeFamily(words[item.anchor.location], token)
            if (item.idSuffixes.has(query.name) || familyMatch) {
                const entryAnchor = precomputeAnchor({ ...item.anchor, text: item.anchor.text || words[item.anchor.location] || "" })
                sections.push({ anchor: entryAnchor, start: item.anchor.location, end: item.end, entry: true, familyMatch })
            }
        }
    }

    // Partition hits into base sections in linear time, and use binary search for any extra entry sections
    const baseCount = data.sections.length
    let cursor = 0
    const tokenLower = query.token?.toLowerCase()
    const dottedSuffix = query.dottedId ? `-${query.dottedId}` : undefined

    interface SectionScore {
        section: PrecomputedSection
        begin: number
        end: number
        insideCount: number
        named: number
        covered: number
        weight: number
        headingLength: number
        readable?: boolean
    }

    const candidates: SectionScore[] = []
    for (let index = 0; index < sections.length; index++) {
        const section = sections[index]!
        let begin: number
        let end: number
        if (index < baseCount) {
            while (cursor < hits.length && hits[cursor]! < section.start) cursor++
            begin = cursor
            while (cursor < hits.length && hits[cursor]! < section.end) cursor++
            end = cursor
        } else {
            begin = lowerBound(hits, section.start)
            end = begin
            while (end < hits.length && hits[end]! < section.end) end++
        }
        const insideCount = end - begin

        const anchor = section.anchor
        let exact = 0
        if (query.code) {
            if (query.dottedId) {
                const dottedAnchor =
                    anchor &&
                    (anchor.id === query.dottedId ||
                        anchor.id.endsWith(dottedSuffix!) ||
                        anchor.cleanLower === tokenLower ||
                        `${data.title.bare}-${anchor.id}` === query.dottedId)
                exact = dottedAnchor || (section.entry && section.familyMatch) ? 3 : section.entry ? 2.5 : 0
            } else {
                const fullAnchor = anchor && (anchor.idBare === query.joinedWords || (!!query.name && data.title.bare + anchor.idBare === query.name))
                exact = fullAnchor ? 3 : section.entry ? 2.5 : 0
            }
        }

        // Guides split topic (page title) and subtopic (section heading), as Configure a Bot + Options at a Glance
        let combined = 0
        if (pageIsGuide && anchor && titleCovered > 0 && untitledKeys.length > 0) {
            if (untitledKeys.every((key) => headingCoversKeyWithEvidence(anchor, key, query))) combined = 1
        }
        const named = anchor ? Math.max(exact, nameScoreIndexed(anchor.clean, query), nameScoreIndexed(anchor.full, query), combined) : 0
        if (!insideCount && !named && (anchor || !termed)) continue

        const covered = anchor ? headingCoverageIndexed(anchor, untitledQuery) : 0
        let heldWeight = 0
        if (insideCount) {
            if (sectionKeyIndices) {
                let sectionMask = 0
                for (let j = begin; j < end; j++) sectionMask |= hitMasks[j]!
                for (const keyIdx of sectionKeyIndices) {
                    if ((sectionMask & (1 << keyIdx)) !== 0) heldWeight += keyWeightsList[keyIdx]!
                }
            } else {
                for (const key of sectionKeys) {
                    const stems = query.keyStems.get(key) ?? stemsOf(key)
                    for (let j = begin; j < end; j++) {
                        const location = hits[j]!
                        if (holdsWord(words[location] ?? "", bareAt(data, location), key, stems, allowShort)) {
                            heldWeight += query.weights.get(key) ?? 1
                            break
                        }
                    }
                }
            }
        }

        // Body coverage of untitled query terms comes first, with a heading bonus so a dedicated heading still beats an
        // untitled opening or dump without letting a single repeated generic verb drown out a missing query term
        candidates.push({
            section,
            begin,
            end,
            insideCount,
            named,
            covered,
            weight: heldWeight + 0.5 * covered,
            headingLength: anchor?.headingLength ?? 0,
        })
    }

    if (!candidates.length) return undefined

    const isReadable = (entry: SectionScore) => {
        if (entry.readable !== undefined) return entry.readable
        let ok = false
        for (let j = entry.begin; j < entry.end; j++) {
            if (proseRatio(words, ...sentenceOf(words, hits[j]!, entry.section.start)) > 0.6) {
                ok = true
                break
            }
        }
        entry.readable = ok
        return ok
    }

    // Pick best section in a single pass instead of sorting every section
    let chosen = candidates[0]!
    for (let i = 1; i < candidates.length; i++) {
        const next = candidates[i]!
        const diff =
            next.named - chosen.named ||
            next.weight - chosen.weight ||
            (next.named ? chosen.headingLength - next.headingLength : 0) ||
            Number(isReadable(next)) - Number(isReadable(chosen)) ||
            next.insideCount - chosen.insideCount
        if (diff > 0) chosen = next
    }

    const { section } = chosen
    const chosenInside = chosen.insideCount ? hits.slice(chosen.begin, chosen.end) : []
    const heading = section.anchor?.cleanText
    // A page named exactly as a code query, such as EmbedBuilder, ranks with an exact heading. A dotted query requires
    // an exact dotted title so SdkDefect does not outrank sdk.defect
    const exactTitle =
        query.code &&
        (query.dottedId ? data.titleLower === tokenLower : data.title.bare === (query.name ?? query.joinedWords))
    const titled = exactTitle ? 3 : Math.max(nameScoreIndexed(data.title, query), termed)
    const named = Math.max(titled, chosen.named)
    const phraseLen = (query.content.length ? query.content : query.words).length
    const exactHeading =
        named === 2 &&
        ((section.anchor !== undefined && chosen.named === 2 && section.anchor.clean.contentWords.length === phraseLen) ||
            (titled === 2 && data.title.contentWords.length === phraseLen))
            ? 1
            : 0
    const url = section.anchor ? `${data.baseUrl}#${section.anchor.id}` : data.url

    return {
        hit: {
            url,
            title: data.titleClean,
            section: heading && heading !== data.titleClean ? unescaped(heading) : undefined,
            group: data.meta.group,
            kind: data.kind,
            excerpt: "",
        },
        buildExcerpt: () => buildExcerptText(data, section, chosenInside, hits, query),
        named,
        titled,
        exactHeading,
        // The title and the heading shown with it name the query together, as Configure a Bot and Options at a Glance
        // name config options. A word only the heading names counts by the evidence the heading gives
        covered: titleCovered + chosen.covered,
        whole: 1,
        score: result.score,
    }
}

// The API reference has a page of the same name for each entry point. Its address names the entry point
const entryNames: Record<string, string> = {
    "js-ts": "JavaScript & TypeScript",
    effect: "Effect",
    testing: "Testing",
    "effect-testing": "Effect Testing",
    core: "Universal Core",
    edge: "Edge Client",
    preflight: "Permission Preflight",
    panels: "Reaction Panels",
    bulk: "Bulk Operations",
    health: "Health Probes",
    otel: "OpenTelemetry & Metrics",
}

// One result per place, at most eight, materializing excerpts only for the displayed hits. Shown pages of the same
// name are told apart by their entry point
function finalize(entries: Ranked[]): Hit[] {
    const seen = new Set<string>()
    const chosen: Ranked[] = []
    for (const entry of entries) {
        const key = entry.hit.url.replace(/index\.html/, "").replace(/\/?(#|$)/, "/$1")
        if (seen.has(key)) continue
        seen.add(key)
        chosen.push(entry)
        if (chosen.length === 8) break
    }
    const unique = chosen.map((entry) => (entry.buildExcerpt && !entry.hit.excerpt ? { ...entry.hit, excerpt: entry.buildExcerpt() } : entry.hit))
    return unique.map((hit) => {
        if (unique.filter((other) => other.title === hit.title).length < 2) return hit
        // A published version's address has its name after /docs/
        const entry = /\/docs\/(?:[^/]+\/)?api\/([^/]+)\//.exec(hit.url)?.[1]
        return entry && entryNames[entry] ? { ...hit, title: `${hit.title} (${entryNames[entry]})` } : hit
    })
}

const isGuideHit = (hit: Hit) => (hit.kind ? hit.kind === "guide" : !/\/docs\/(?:[^/]+\/)?(?:api|codes)\//.test(hit.url))

// A query needs two letters or digits. One matches the start of almost every page
export const searchable = (text: string) => bare(text).length > 1

// Pagefind ranks whole pages. A page whose title or one of whose headings names the query comes first, as the reader
// most likely means that place
async function ranked(api: PagefindApi, results: PagefindResult[], unweighed: Query, limit = rankLimit, concept = false): Promise<Ranked[]> {
    if (!results.length) return []
    const query = { ...(await weigh(api, unweighed)), sharing: sharerOf(headingTotals.get(api)) }
    const question = concept || (query.words.length > 2 && query.words.some((word) => stopWords.has(word)))
    const entries = (await Promise.all(results.slice(0, limit).map((result) => toHit(api, result, query))))
        .filter((entry) => !!entry)
        .map((entry): Ranked => {
            const isGuide = isGuideHit(entry.hit)
            return { ...entry, guide: Number(question && isGuide), plainGuide: Number(!query.code && isGuide && entry.named >= 1) }
        })
    // At the same level, a page whose title names the query, such as the threads guide for threa, comes first
    entries.sort(order)
    return javascriptFirst(entries)
}

// When the JavaScript & TypeScript and the Effect reference both hold an entry, the Effect copy comes after every other
// result that names the query as well as it does, so a repeated entry does not take a place from another answer, and
// never before its JavaScript & TypeScript twin. Each sort of results ends with it, as sorting by Pagefind's score would
// put a shorter Effect page first
function javascriptFirst(entries: Ranked[]) {
    const level = (entry: Ranked) => `${entry.named} ${entry.covered} ${entry.guide} ${entry.titled} ${entry.plainGuide} ${entry.exactHeading}`
    const effectEntry = /(\/docs\/(?:[^/]+\/)?api\/)effect\//
    const urls = new Set(entries.map((entry) => entry.hit.url))
    const twinned = (entry: Ranked) => effectEntry.test(entry.hit.url) && urls.has(entry.hit.url.replace(effectEntry, "$1js-ts/"))
    const sorted: Ranked[] = []
    for (let start = 0; start < entries.length; ) {
        let end = start
        while (end < entries.length && level(entries[end]!) === level(entries[start]!)) end++
        const run = entries.slice(start, end)
        sorted.push(...run.filter((entry) => !twinned(entry)), ...run.filter(twinned))
        start = end
    }
    return sorted
}

// Pages that hold every word of the query but one, kept only where a title or heading names every word they hold. A
// word the answering page lacks, such as unit in unit test, then still finds the page named for the rest. It costs one
// more search for each of the query's two to five key words, each reading its first twelve pages, and a newer query
// stops it
async function mostWords(api: PagefindApi, text: string, isStale: () => boolean): Promise<Ranked[]> {
    const tokens = text.split(/\s+/).filter(Boolean)
    const content = tokens.flatMap((token, index) => (bare(token) && !stopWords.has(bare(token)) ? [index] : []))
    if (content.length < 2 || content.length > 5) return []
    // Each rest is weighed as the whole query is, so its pages rank on the same scale as the query's own
    const { weights, holding } = await weigh(api, parseQuery(text))
    const searches = content.map(async (skip) => {
        const rest = tokens.filter((_, index) => index !== skip).join(" ")
        const { results } = await api.search(retrievalText(rest))
        return isStale() ? [] : ranked(api, await candidates(api, rest, results), { ...parseQuery(rest), weights, holding }, 12)
    })
    const found = new Map<string, Ranked>()
    for (const entry of (await Promise.all(searches)).flat()) {
        if (entry.named < 1) continue
        // It names every word it holds, not the whole query
        const partial = { ...entry, named: 0, titled: 0, exactHeading: 0, plainGuide: 0, whole: 0 }
        const seen = found.get(partial.hit.url)
        if (!seen || order(partial, seen) < 0) found.set(partial.hit.url, partial)
    }
    return [...found.values()].sort(order)
}

// One entry for each place, the best of those found for it, in the order of results
function mergeEntries(entries: Ranked[]) {
    const best = new Map<string, Ranked>()
    for (const entry of entries) {
        const seen = best.get(entry.hit.url)
        if (!seen || order(entry, seen) < 0) best.set(entry.hit.url, entry)
    }
    return javascriptFirst([...best.values()].sort(order))
}

// Filters partial-word matches so a page that already matched every query word keeps its full-query section instead of
// having a partial-word section from the same page override it
function joinMost(own: Ranked[], most: Ranked[]): Ranked[] {
    const ownPages = new Set(own.map((entry) => entry.hit.url.split("#")[0]!))
    return mergeEntries([...own, ...most.filter((entry) => !ownPages.has(entry.hit.url.split("#")[0]!))])
}

// The pages for the query with the docs' words in place of a reader's, such as event handler for event listener. Each
// version reads as many pages as the query's own search. A reader's word names a concept, so among pages that name the
// query equally well, a guide that explains it comes before a reference entry, as for a question
async function withSynonyms(api: PagefindApi, text: string, isStale: () => boolean) {
    const variants = synonymVariants(text)
    const searches = variants.map(async (variant) => {
        const { results } = await api.search(retrievalText(variant))
        return isStale() ? [] : ranked(api, await candidates(api, variant, results), parseQuery(variant), rankLimit, true)
    })
    return (await Promise.all(searches)).flat()
}

// The query's own pages and the pages for its synonyms, best first
async function ownEntries(api: PagefindApi, text: string, results: PagefindResult[], isStale: () => boolean) {
    const [found, swapped] = await Promise.all([candidates(api, text, results).then((pages) => ranked(api, pages, parseQuery(text))), withSynonyms(api, text, isStale)])
    return mergeEntries([...found, ...swapped])
}

const namesQuery = (entries: Ranked[]) => entries.some((entry) => entry.named >= 1)

// The results for a query read as corrected: Its own pages, joined by the pages that name all of it but one word when
// no title or heading names it all, and whether one does
async function correctedAnswer(api: PagefindApi, text: string, isStale: () => boolean) {
    const own = await ownEntries(api, text, (await api.search(retrievalText(text))).results, isStale)
    if (namesQuery(own) || isStale()) return { hits: finalize(own), named: true }
    return { hits: finalize(joinMost(own, await mostWords(api, text, isStale))), named: false }
}

// The phrases of up to aliasWords words in a query, as aliasKey writes them
function phrasesOf(text: string) {
    const words = wordsOf(text)
    const phrases = new Set<string>()
    for (let start = 0; start < words.length; start++) {
        for (let end = start + 1; end <= Math.min(words.length, start + aliasWords); end++) phrases.add(words.slice(start, end).join(" "))
    }
    return [...phrases]
}

// The index files a guide's sidebar label and each phrase of its search front matter as an alias filter, such as first
// bot for the quick start. A query that holds one whole asks for that guide, so the guide always gets a place among the
// pages ranking reads, even when pages that use the query's words more often fill them. Pagefind returns every page
// that holds all the query's words, so a guide missing from those results lacks some of them and opens at its top when
// its search phrases name the query
async function withAliases(api: PagefindApi, text: string, results: PagefindResult[]) {
    // Filter keys are cached once per index instance so only matching aliases run a filtered search
    const aliases = (await cachedFilters(api)).alias ?? {}
    const phrases = phrasesOf(text).filter((phrase) => Object.hasOwn(aliases, phrase))
    if (!phrases.length) return results
    const { results: named } = await api.search(null, { filters: { alias: { any: phrases } } })
    if (!named.length) return results
    const ids = new Set(named.map((result) => result.id))
    const reserved = named.map((result): PagefindResult => {
        const own = results.find((other) => other.id === result.id)
        // A page only the filter found has no score for the query, so it ranks below the query's own pages when they name
        // the query equally well
        return own ?? { id: result.id, score: 0, words: result.words, data: () => result.data() }
    })
    return [...reserved, ...results.filter((result) => !ids.has(result.id))]
}

// The pages ranking reads: The query's own, the guides whose search phrases it holds and the pages of a dotted name's words
const candidates = async (api: PagefindApi, text: string, results: PagefindResult[]) => withSplitName(api, text, await withAliases(api, text, results))

// Pagefind reads a dotted name such as threads.join as one word, which a reference entry holds only in its address, so the
// name's words are searched as well and their pages join the ones that hold the whole name
async function withSplitName(api: PagefindApi, text: string, results: PagefindResult[]) {
    if (!/[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(text)) return results
    const splitText = retrievalText(text.replaceAll(".", " "))
    const { results: split } = await api.search(splitText)
    // A code such as message.rejected is listed on the codes page under its family, message.<reason>, but pages that use
    // its words more often can push the codes page out of both searches' best pages, so the codes page is asked alone
    const code = /^[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)+$/u.test(text.trim()) ? (await api.search(splitText, { filters: { page: "codes" } })).results.slice(0, 1) : []
    // Ranking reads the first rankLimit pages, so the split search's best pages always get a place, also one the whole
    // name's search found but ranked too low to keep. Its scores come from another search, so they rank below the whole
    // name's pages when headings name the query equally well
    const missing = (kept: PagefindResult[]) => {
        const seen = new Set(kept.map((result) => result.id))
        return [...code, ...split].filter((result) => !seen.has(result.id) && !!seen.add(result.id))
    }
    // A page both searches found keeps where the split words are too, such as timeout for oauth.timeout, which the whole
    // name's search does not locate
    const splitPages = new Map(split.map((result) => [result.id, result] as const))
    const joined = (result: PagefindResult): PagefindResult => {
        const other = splitPages.get(result.id)
        if (!other) return result
        return {
            ...result,
            words: result.words && other.words ? [...result.words, ...other.words] : undefined,
            data: async () => {
                const own = await result.data()
                return { ...own, locations: [...own.locations, ...(other.words ?? (await other.data()).locations)] }
            },
        }
    }
    const reservedSplit = Math.min(16, missing(results.slice(0, rankLimit)).length)
    const kept = results.slice(0, rankLimit - reservedSplit).map(joined)
    const added = missing(kept)
        .slice(0, rankLimit - kept.length)
        .map((result) => ({ id: result.id, score: result.score / 1000, words: result.words, data: () => result.data() }))
    return [...kept, ...added]
}

// A pasted log line or error names its record code in brackets, such as [events.handlerFailed], and the code finds its entry
const recordCode = (text: string) => /\[(\p{L}[\p{L}\p{N}]*(?:\.[\p{L}\p{N}<>]+)+)\]/u.exec(text)?.[1]

// The words a typo is read against, as scripts/docs/search-words.mjs writes them: The words the docs use, most common
// first, optional document-frequency counts parallel to words and for short 2-3 letter words, and the real words one
// missing, swapped or doubled letter from one of them, which search never reads as a typo
export interface SearchWords {
    words: readonly string[]
    real: readonly string[]
    counts?: readonly number[]
    short?: Readonly<Record<string, number>>
}

// Where the answer's searches run. The dialog searches in Pagefind's web worker and checks an empty answer with a copy on
// the page, where a failed download shows
export interface SearchCopies {
    searcher(): Promise<PagefindApi>
    checker(): Promise<PagefindApi>
    // Throws when the index can't be reached
    reachIndex(): Promise<void>
    // How many index chunk downloads failed on the page so far
    failedChunks(): number
    forgetSearcher(): void
    forgetChecker(): void
    // The words the docs use and the real words close to them, from words.json beside the index
    words(): Promise<SearchWords>
    // How many pages the index holds, from pagefind-entry.json, for weighing rare words
    pageCount(): Promise<number>
    // How many pages share each heading, from headings.json beside the index, for weighing a heading that names the query
    headings(): Promise<HeadingCounts>
}

// True when the loaded word list proves a pure-letter word in the query has no word, prefix or stem anywhere in the
// index (and is not a known alias or reader synonym), so an empty worker answer cannot be a lost index chunk
function hasAbsentWord(text: string, words: SearchWords, aliases: Record<string, number>): boolean {
    if (!words.words.length) return false
    if (phrasesOf(text).some((phrase) => Object.hasOwn(aliases, phrase))) return false
    const index = wordIndexOf(words)
    const tokens = retrievalText(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    for (const token of tokens) {
        if (token.length < 4 || !/^\p{L}+$/u.test(token) || stopWords.has(token) || isReaderWord(token)) continue
        if (index.starts(token)) continue
        if (stemsOf(token).some((stem) => index.starts(stem))) continue
        return true
    }
    return false
}

// The results for a query, or nothing when a newer query took over. It throws when the index can't be reached. Pagefind
// hides a failed index request and from then on answers as if the word were missing, so an empty answer for words the
// index holds counts only once the connection works and the copy on the page agrees without losing a chunk. When no
// title or heading names the query, a clear typo is corrected before pages that miss a word are tried, and asTyped
// turns correcting off, for the reader who asks for the query as typed
export async function answer(typed: string, isStale: () => boolean, copies: SearchCopies, asTyped = false): Promise<Answer | undefined> {
    const api = await copies.searcher()
    const text = recordCode(typed) ?? withoutClient(typed)
    const initialQuery = parseQuery(text)
    let degraded = false
    const track = <T>(loading: Promise<{ value: T; failed: boolean }>) =>
        loading.then((outcome) => {
            if (outcome.failed) degraded = true
            return outcome.value
        })
    const reply = (value: Answer): Answer => (degraded ? { ...value, degraded: true } : value)

    // Load page count, shared headings and (for multi-word queries needing IDF weights) word frequencies alongside the search
    const counting = track(pageTotals.load(api, () => copies.pageCount()))
    const sharing = track(headingTotals.load(api, () => copies.headings()))
    let wordsLoading: Promise<SearchWords | undefined> | undefined =
        initialQuery.keys.length >= 2 || wordLists.has(api) ? track(wordLists.load(api, () => copies.words())) : undefined
    const loadWordsOnce = () => (wordsLoading ??= track(wordLists.load(api, () => copies.words())))
    let aliasesLoading: Promise<Record<string, number>> | undefined
    const loadAliasesOnce = () => (aliasesLoading ??= cachedFilters(api).then((filters) => filters.alias ?? {}, () => ({})))

    const checkOnPage = async <T>(
        loadedWords: SearchWords | undefined,
        run: (check: PagefindApi) => Promise<T>,
    ): Promise<{ stale: true } | { stale: false; value: T }> => {
        await copies.reachIndex()
        if (isStale()) return { stale: true }
        const check = await copies.checker()
        await Promise.all([
            track(pageTotals.load(check, () => copies.pageCount())),
            track(headingTotals.load(check, () => copies.headings())),
        ])
        if (loadedWords && !wordLists.has(check)) wordLists.set(check, loadedWords)
        const failed = copies.failedChunks()
        const value = await run(check)
        if (copies.failedChunks() > failed) {
            // That copy keeps the failed chunk, so the next check opens a new one
            copies.forgetChecker()
            throw new Error("The search index could not be downloaded")
        }
        if (isStale()) return { stale: true }
        return { stale: false, value }
    }

    const search = await api.debouncedSearch(retrievalText(text), {}, 120)
    await Promise.all([counting, sharing, wordsLoading])
    if (!search || isStale()) return undefined
    const own = await ownEntries(api, text, search.results, isStale)
    if (isStale()) return undefined
    if (namesQuery(own)) return reply({ hits: finalize(own) })

    if (!own.length) {
        const [loadedWords, aliases] = await Promise.all([loadWordsOnce(), loadAliasesOnce()])
        if (isStale()) return undefined
        // Skip the main-thread checker only when the built word list confirms the query has an unknown word
        if (!loadedWords || !hasAbsentWord(text, loadedWords, aliases)) {
            const outcome = await checkOnPage(loadedWords, async (check) => {
                const results = await candidates(check, text, (await check.search(retrievalText(text))).results)
                return finalize(await ranked(check, results, parseQuery(text)))
            })
            if (outcome.stale) return undefined
            // The worker missed words the page found, so it lost a chunk earlier. The next search opens a new copy there
            if (outcome.value.length) {
                copies.forgetSearcher()
                return reply({ hits: outcome.value })
            }
        }
    }
    // No title or heading names the whole query, or nothing holds every word, perhaps because of a typo
    const loadedWords = asTyped ? undefined : await loadWordsOnce()
    const read = loadedWords ? correction(text, loadedWords) : undefined
    if (isStale()) return undefined
    // A four-letter reading holds where a title or heading names it and the query has another word to go by
    const confirmable = read?.confirm && initialQuery.keys.length > 1
    if (read?.sure || confirmable) {
        const found = await correctedAnswer(api, read!.text, isStale)
        if (isStale()) return undefined
        if (found.hits.length && (read!.sure || found.named)) return reply({ hits: found.hits, readAs: asWritten(typed, text, read!.text) })
        if (!found.hits.length && loadedWords) {
            const aliases = await loadAliasesOnce()
            if (isStale()) return undefined
            // A corrected word the index holds returning nothing may mean the worker lost its chunk
            if (!hasAbsentWord(read!.text, loadedWords, aliases)) {
                const outcome = await checkOnPage(loadedWords, (check) => correctedAnswer(check, read!.text, isStale))
                if (outcome.stale) return undefined
                if (outcome.value.hits.length) {
                    copies.forgetSearcher()
                    if (read!.sure || outcome.value.named) {
                        return reply({ hits: outcome.value.hits, readAs: asWritten(typed, text, read!.text) })
                    }
                }
            }
        }
    }
    const suggestion = read && !read.sure ? asWritten(typed, text, read.text) : undefined
    // When no page holds every word, a long word's first letters, such as containe for containerize or permis for
    // permision, may still find pages that hold all of the query, and those come before pages that miss a word
    const loose = looseText(text)
    let held: Ranked[] = []
    if (!own.length && loose !== text) {
        const looseSearch = await api.search(retrievalText(loose))
        if (isStale()) return undefined
        held = await ranked(api, await candidates(api, loose, looseSearch.results), parseQuery(loose))
    }
    // Pages whose title or heading names all of the query but one word join its own, ranked by how much of it they name
    const most = await mostWords(api, text, isStale)
    if (isStale()) return undefined
    return reply({ hits: finalize([...held, ...joinMost(own, most)]), suggestion })
}

// A query read as corrected, as the reader wrote it, so client.mesages.send reads as client.messages.send rather than
// as the messages.send search looks for, and a pasted log line keeps the text around its code
function asWritten(typed: string, text: string, read: string) {
    const written = typed.trim()
    const searched = text.trim()
    return written.includes(searched) ? written.replace(searched, () => read) : read
}

// A corrected word in the reader's letter case, so handlerFaild reads as handlerFailed: A word typed in capitals stays
// in capitals, and otherwise the letters it shares with the typed word at its start and its end keep their typed case,
// and the word list's lowercase fills the rest
function inCase(typed: string, read: string) {
    if (typed.length > 1 && typed === typed.toUpperCase()) return read.toUpperCase()
    let start = 0
    while (start < typed.length && start < read.length && typed[start]!.toLowerCase() === read[start]) start++
    let end = 0
    while (end < typed.length - start && end < read.length - start && typed.at(-1 - end)!.toLowerCase() === read.at(-1 - end)) end++
    return typed.slice(0, start) + read.slice(start, read.length - end) + typed.slice(typed.length - end)
}

// The first three fifths of every word of five or more letters, and at least four letters
const looseText = (text: string) =>
    text
        .split(/\s+/)
        .map((word) => {
            const plain = bare(word)
            return plain.length < 5 || stopWords.has(plain) ? word : plain.slice(0, Math.max(4, Math.ceil(plain.length * 0.6)))
        })
        .join(" ")

// Reusable DP rows for bounded Damerau-Levenshtein distance, grown only if a longer word appears
let dpEarlier = new Int32Array(64)
let dpPrevious = new Int32Array(64)
let dpCurrent = new Int32Array(64)

function ensureDpCapacity(needed: number) {
    if (dpPrevious.length >= needed) return
    const size = Math.max(needed, dpPrevious.length * 2)
    dpEarlier = new Int32Array(size)
    dpPrevious = new Int32Array(size)
    dpCurrent = new Int32Array(size)
}

// How many edits apart two words are, counting a swap of neighbouring letters as one edit. Past limit it stops counting and
// answers limit + 1
function distance(a: string, b: string, limit: number) {
    const alen = a.length
    const blen = b.length
    if (Math.abs(alen - blen) > limit) return limit + 1
    ensureDpCapacity(blen + 1)
    let earlier = dpEarlier
    let previous = dpPrevious
    let current = dpCurrent
    for (let j = 0; j <= blen; j++) previous[j] = j
    for (let i = 1; i <= alen; i++) {
        const ai = a.charCodeAt(i - 1)
        const aPrev = i > 1 ? a.charCodeAt(i - 2) : -1
        current[0] = i
        let rowMin = i
        for (let j = 1; j <= blen; j++) {
            const bj = b.charCodeAt(j - 1)
            let edits = previous[j]! + 1
            const ins = current[j - 1]! + 1
            if (ins < edits) edits = ins
            const sub = previous[j - 1]! + (ai === bj ? 0 : 1)
            if (sub < edits) edits = sub
            if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && aPrev === bj) {
                const swap = earlier[j - 2]! + 1
                if (swap < edits) edits = swap
            }
            current[j] = edits
            if (edits < rowMin) rowMin = edits
        }
        if (rowMin > limit) return limit + 1
        const next = earlier
        earlier = previous
        previous = current
        current = next
    }
    return previous[blen]!
}

// Whether a typed word one edit from a docs word differs from it the way a hand mistypes: A missing letter, two swapped
// letters or a doubled letter, as in colector, oauht and sendd. One letter for another, or an added letter that doubles
// none, is how different real words differ, as modal and model, or robot and root
function slip(typed: string, docs: string) {
    if (typed.length < docs.length) return true
    if (typed.length > docs.length) {
        let at = 0
        while (typed.charCodeAt(at) === docs.charCodeAt(at)) at++
        return typed[at] === typed[at - 1] || typed[at] === typed[at + 1]
    }
    let first = -1
    let second = -1
    for (let index = 0; index < typed.length; index++) {
        if (typed.charCodeAt(index) === docs.charCodeAt(index)) continue
        if (first < 0) first = index
        else if (second < 0) second = index
        else return false
    }
    return second === first + 1 && typed[first] === docs[second] && typed[second] === docs[first]
}

// Whether a shorter word is obtained by deleting exactly one character from a longer word
function lacksOne(short: string, longer: string): boolean {
    let i = 0
    let j = 0
    let skipped = false
    while (i < short.length && j < longer.length) {
        if (short.charCodeAt(i) === longer.charCodeAt(j)) {
            i++
            j++
        } else if (!skipped) {
            skipped = true
            j++
        } else {
            return false
        }
    }
    return true
}

interface RankedWord {
    word: string
    rank: number
}

interface WordIndex {
    known: Set<string>
    real: Set<string>
    sorted: string[]
    buckets: Map<string, Map<number, RankedWord[]>>
    counts?: Map<string, number>
    starts(part: string): boolean
}

const wordIndexes = new WeakMap<SearchWords, WordIndex>()

function wordIndexOf(list: SearchWords): WordIndex {
    const cached = wordIndexes.get(list)
    if (cached) return cached
    const known = new Set(list.words)
    const real = new Set(list.real)
    const sorted = [...list.words].sort()
    const buckets = new Map<string, Map<number, RankedWord[]>>()
    for (let rank = 0; rank < list.words.length; rank++) {
        const word = list.words[rank]!
        if (!word) continue
        const first = word[0]!
        let byLength = buckets.get(first)
        if (!byLength) {
            byLength = new Map<number, RankedWord[]>()
            buckets.set(first, byLength)
        }
        let bucket = byLength.get(word.length)
        if (!bucket) {
            bucket = []
            byLength.set(word.length, bucket)
        }
        bucket.push({ word, rank })
    }
    let counts: Map<string, number> | undefined
    if (list.counts && list.counts.length === list.words.length) {
        counts = new Map<string, number>()
        for (let i = 0; i < list.words.length; i++) counts.set(list.words[i]!, list.counts[i]!)
        if (list.short) {
            for (const [word, count] of Object.entries(list.short)) counts.set(word, count)
        }
    }
    const starts = (part: string) => {
        if (known.has(part)) return true
        let lo = 0
        let hi = sorted.length
        while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (sorted[mid]! < part) lo = mid + 1
            else hi = mid
        }
        return lo < sorted.length && sorted[lo]!.startsWith(part)
    }
    const index: WordIndex = { known, real, sorted, buckets, counts, starts }
    wordIndexes.set(list, index)
    return index
}

// How search reads a query's misspelled words. sure means every change is one missing, swapped or doubled letter in a
// word of five letters or more that is no real word. confirm means a four-letter word that is no real word lacks a
// letter, as embd for embed, which too many words do for the reading to be sure, so it holds only where a title or
// heading names the query as read
export interface Reading {
    text: string
    sure: boolean
    confirm: boolean
}

// The query with each word the docs never use read as the closest word they do, or nothing when no word needs it. A
// candidate starts with the same letter and is one edit away, two for words over seven letters. Of equally close words
// a slip of the hand wins, then the most common. A four-letter word is read only as a longer word it lacks one letter
// of. A dotted name is read part by part. Stop words, reader words the synonym map knows, names with digits, the start
// of a docs word such as troublesh and a word whose stem the docs use stay as typed. A reading that is not a slip, or
// that would replace a real word, such as model for modal or launch for lunch, is a suggestion the reader may take
export function correction(text: string, wordList: SearchWords): Reading | undefined {
    const index = wordIndexOf(wordList)
    let sure = true
    let confirm = false
    let suggestOnly = false
    let changed = false
    // One word as search reads it. A four-letter word is read only outside a dotted name
    const readWord = (token: string, short: boolean) => {
        const word = token.toLowerCase()
        if (word.length < 4 || !/^\p{L}+$/u.test(word) || stopWords.has(word) || isReaderWord(word) || index.starts(word)) return token
        const byLength = index.buckets.get(word[0]!)
        if (word.length === 4) {
            const fiveLetter = short ? byLength?.get(5) : undefined
            const longer = fiveLetter?.find((entry) => lacksOne(word, entry.word))?.word
            if (!longer) return token
            changed = true
            sure = false
            if (index.real.has(word)) suggestOnly = true
            else confirm = true
            return inCase(token, longer)
        }
        // A missing doubled consonant before -ed or -ing, such as embeded when the docs use embedded, is a typo rather
        // than a regular stem inflection, unless the single-consonant form is itself a real word (such as canceled)
        const missingDouble = /^(.+?)([bcdfghjklmnpqrstvwxyz])(ed|ing)$/.exec(word)
        const doubledKnown = missingDouble ? index.known.has(`${missingDouble[1]}${missingDouble[2]}${missingDouble[2]}${missingDouble[3]}`) && !index.real.has(word) : false
        if (!doubledKnown && stemsOf(word).some((stem) => index.known.has(stem))) return token
        const limit = word.length > 7 ? 2 : 1
        let closest: string | undefined
        let edits = limit + 1
        let slipped = false
        let bestRank = Infinity
        if (byLength) {
            const minLen = Math.max(4, word.length - limit)
            const maxLen = word.length + limit
            for (let len = minLen; len <= maxLen; len++) {
                const bucket = byLength.get(len)
                if (!bucket) continue
                for (const entry of bucket) {
                    if (slipped && entry.rank >= bestRank) break
                    const apart = distance(word, entry.word, Math.min(limit, edits))
                    if (apart > limit || apart > edits) continue
                    const isSlip = apart === 1 && slip(word, entry.word)
                    if (apart < edits || (apart === edits && ((isSlip && !slipped) || (isSlip === slipped && entry.rank < bestRank)))) {
                        closest = entry.word
                        edits = apart
                        slipped = isSlip
                        bestRank = entry.rank
                        if (slipped) break
                    }
                }
            }
        }
        if (!closest) return token
        changed = true
        if (!slipped || index.real.has(word)) {
            sure = false
            suggestOnly = true
        }
        return inCase(token, closest)
    }
    const read = text.split(/\s+/).map((token) => {
        const plain = token.replace(/[?!,;:]+$/, "").replace(/\.$/, "")
        // A dotted name such as mesages.send is read part by part
        if (/^\p{L}+(?:\.\p{L}+)+$/u.test(plain)) return plain.split(".").map((part) => readWord(part, false)).join(".")
        return readWord(plain, true)
    })
    return changed ? { text: read.join(" "), sure, confirm: confirm && !suggestOnly } : undefined
}
