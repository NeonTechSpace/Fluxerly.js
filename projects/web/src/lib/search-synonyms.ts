// Words readers type for things the docs name differently, and the words the docs use for them. Docs search also looks
// for a query with these words swapped in, so event listener finds the events and handlers section. The pages keep their
// own wording, and nothing here is written into them
//
// The rules for an entry: General developer vocabulary a reader would really type, mapped to words the docs really use
// for the same thing, never to a page. Keys are lowercase. The search check fails when a docs word here is missing from
// the built index's word list, which holds words of four letters or more, so a docs word must be at least that long. A
// word ending in s also matches its form without the s, so listeners finds handler

export const synonyms: Readonly<Record<string, readonly string[]>> = {
    // What Fluxer calls a community and the SDK names a guild
    server: ["guild", "community"],
    // What the docs call a handler
    listener: ["handler"],
    // A failure, which the docs call an error, and which the default API returns as a Result instead of throwing
    exception: ["error", "result"],
    // A private conversation with one user, which the docs call a direct message
    dm: ["direct message"],
    "private message": ["direct message"],
    // Deleting many messages at once, as the docs' deleteMany does
    "bulk delete": ["delete many"],
    "clear chat": ["delete many"],
    purge: ["delete many"],
    // Two-factor authentication, which the docs write out in full
    "2fa": ["factor authentication"],
    // Answering a message
    respond: ["reply"],
    // A stand-in for Fluxer in tests, which the docs call fake
    mock: ["fake"],
    mocking: ["fake"],
    stub: ["fake"],
    // Logging libraries a bot may already use, which the docs cover as an existing logger
    pino: ["existing logger"],
    winston: ["existing logger"],
    bunyan: ["existing logger"],
    // Stopping cleanly without cutting off work in flight
    graceful: ["clean"],
    // Uploading an image or media file
    image: ["file"],
    // Referring to a person in a community or direct message
    someone: ["member", "user"],
    // Listening for incoming messages
    "on message": ["event handler", "messagecreate"],
    // A bot failing or throwing unexpectedly
    crash: ["fail", "error"],
    crashing: ["fail", "error"],
    // Assigning a role or permission, which the docs call granting
    give: ["grant"],
    "give role": ["grant role", "addrole"],
    // Handling errors in one place
    "error handling": ["handle failures"],
    // What keeps a gateway connection alive
    keepalive: ["heartbeat"],
    "keep alive": ["heartbeat"],
    // Running work at set times. A cron job is the whole phrase for it
    cron: ["schedule"],
    "cron job": ["schedule"],
    // Settings from the environment
    "env var": ["environment variable"],
    // Holding back requests that come too fast
    throttle: ["rate limit"],
    throttling: ["rate limit"],
}

// The longest entry, in words
const longest = Math.max(...Object.keys(synonyms).map((term) => term.split(" ").length))

// The docs words for a reader's word or phrase, or nothing. Only the map's own entries count, not names every object has
// such as constructor
const entry = (term: string) => (Object.hasOwn(synonyms, term) ? synonyms[term] : undefined)
const docsWords = (term: string) => entry(term) ?? (term.endsWith("s") ? entry(term.slice(0, -1)) : undefined)

// Whether a word is a reader's word with docs words, which typo correction leaves as typed
export const isReaderWord = (word: string) => !!docsWords(word)

interface VariantPart {
    text: string
    fromSynonym: boolean
}

// Collapses duplicate words introduced when multiple reader terms map to the same docs words or overlap words already in
// the query, and drops a coordinator such as or or and that no longer joins distinct terms
function collapseVariant(parts: readonly VariantPart[]): string {
    const seen = new Set<string>()
    const fromSynonym = new Set<string>()
    const kept: string[] = []
    let pendingCoordinator: string | undefined
    const flushCoordinator = () => {
        if (!pendingCoordinator) return
        kept.push(pendingCoordinator)
        pendingCoordinator = undefined
    }
    for (const part of parts) {
        const words = part.text.split(/\s+/).filter(Boolean)
        const lowered = words.map((word) => word.toLowerCase().replace(/[?!.,;:]+$/, ""))
        if (!part.fromSynonym && words.length === 1) {
            const lower = lowered[0] ?? ""
            if (lower === "or" || lower === "and") {
                if (kept.length) pendingCoordinator = words[0]
                continue
            }
            if (lower && fromSynonym.has(lower)) continue
            flushCoordinator()
            kept.push(words[0]!)
            if (lower) seen.add(lower)
            continue
        }
        if (lowered.length && lowered.every((word) => word && seen.has(word))) continue
        flushCoordinator()
        for (let i = 0; i < words.length; i++) {
            kept.push(words[i]!)
            const lower = lowered[i]
            if (lower) {
                seen.add(lower)
                if (part.fromSynonym) fromSynonym.add(lower)
            }
        }
    }
    return kept.join(" ")
}

// The query with the docs' words swapped in for a reader's words, one version for each choice of docs word, at most
// four. A query without such a word has none
export function synonymVariants(text: string): string[] {
    const tokens = text.split(/\s+/).filter(Boolean)
    const plain = tokens.map((token) => token.toLowerCase().replace(/[?!.,;:]+$/, ""))
    let variants: VariantPart[][] = [[]]
    let swapped = false
    for (let index = 0; index < tokens.length; ) {
        // The longest phrase that starts here and has docs words
        let size = Math.min(longest, tokens.length - index)
        while (size > 0 && !docsWords(plain.slice(index, index + size).join(" "))) size--
        const words = size ? docsWords(plain.slice(index, index + size).join(" "))! : [tokens[index]!]
        const fromSynonym = size > 0
        if (fromSynonym) swapped = true
        variants = variants.flatMap((variant) => words.map((word) => [...variant, { text: word, fromSynonym }])).slice(0, 4)
        index += size || 1
    }
    if (!swapped) return []
    const original = tokens.join(" ").toLowerCase()
    const unique: string[] = []
    const seen = new Set<string>([original])
    for (const variant of variants) {
        const collapsed = collapseVariant(variant)
        const key = collapsed.toLowerCase()
        if (collapsed && !seen.has(key)) {
            seen.add(key)
            unique.push(collapsed)
        }
    }
    return unique
}
