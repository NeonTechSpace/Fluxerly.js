// Writes the words of a built search index to <site>/pagefind/words.json, most common first, so docs search can read a
// mistyped word as the closest word the docs use. Pagefind has no typo tolerance, so without it colector finds nothing.
// Beside them go the real words close to a docs word, so search never reads a correctly spelled word as a typo. It also
// writes <site>/pagefind/headings.json, how many pages share each heading, so search weighs a heading that sorts many
// pages, such as Variables, below one that names a single page's topic.
// Run it after Pagefind has indexed the site: node scripts/docs/search-words.mjs dist
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
import { parallelLanes, runBounded } from "../../../scripts/concurrency.mjs"
import { headingKey } from "../../src/lib/docs-search.ts"

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const defaultCacheDir = join(webDir, "node_modules/.cache/search-words")
const workerChunkThreshold = 10_000
let cspellCheckText

// Words shorter than this are left out. A typo in a three-letter word has too many close neighbours to correct
const shortestWord = 4

// The words of a text as search compares them: Lowercase letters and digits, so createTestBot is createtestbot
const allWordsOf = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 2 && /^\p{L}/u.test(word))

export async function writeSearchWords(site, options) {
    const index = join(site, "pagefind")
    // Pagefind reads its own files with fetch. Here they come from disk
    const send = globalThis.fetch
    globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        if (!url.startsWith("file:")) throw new Error(`Reading the search index fetches only its files, not ${url}`)
        return new Response(await readFile(fileURLToPath(url)))
    }
    try {
        const pagefind = await import(pathToFileURL(join(index, "pagefind.js")).href)
        const api = pagefind.createInstance({ baseUrl: "/" })
        await api.init()
        // A null query finds every page
        const { results } = await api.search(null)
        const pages = new Map()
        const shortPages = new Map()
        const texts = new Map()
        const ids = new Map()
        // Each heading's pages and their titles
        const count = (counts, keys, url, title) => {
            for (const key of new Set(keys)) {
                const seen = counts.get(key) ?? { pages: new Set(), titles: new Set() }
                seen.pages.add(url)
                seen.titles.add(title)
                counts.set(key, seen)
            }
        }
        const pageData = await runBounded(results, 8, (result) => result.data())
        for (const data of pageData) {
            const pageText = `${data.meta.title ?? ""} ${data.meta.search ?? ""} ${data.raw_content}`
            for (const word of new Set(allWordsOf(pageText))) {
                const map = word.length >= shortestWord ? pages : shortPages
                map.set(word, (map.get(word) ?? 0) + 1)
            }
            const headings = data.anchors.filter((anchor) => /^h\d$/i.test(anchor.element) && /\S/.test(anchor.text))
            const title = data.meta.title ?? data.url
            count(texts, headings.map((anchor) => headingKey(anchor.text)), data.url, title)
            count(ids, headings.map((anchor) => anchor.id), data.url, title)
        }
        await api.destroy()
        // Only the headings two pages or more share. Any other heading is on one page. Pages with the same title, such as
        // one reference page for each entry point, are copies of one page, so a heading only they share is that page's own
        const shared = (counts) =>
            Object.fromEntries(
                [...counts]
                    .map(([key, seen]) => [key, seen.titles.size > 1 ? seen.pages.size : 1])
                    .filter(([, pageCount]) => pageCount > 1)
                    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
            )
        const sharing = { texts: shared(texts), ids: shared(ids) }
        await writeFile(join(index, "headings.json"), JSON.stringify(sharing))
        // Most common first, so of two equally close words the one more pages use wins. Parallel counts hold exact page
        // frequencies so search can weigh rare words without extra index lookups
        const sorted = [...pages].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        const words = sorted.map(([word]) => word)
        const counts = sorted.map(([, pageCount]) => pageCount)
        const short = Object.fromEntries([...shortPages].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
        const real = shippable(await realWordsNear(words, options))
        await writeFile(join(index, "words.json"), JSON.stringify({ words, counts, short, real }))
        return { words: words.length, real: real.length, shared: Object.keys(sharing.texts).length + Object.keys(sharing.ids).length }
    } finally {
        globalThis.fetch = send
    }
}

// The spell checker's American and British English dictionaries and software terms, so categorise is as real as
// categorize, without its lists of joined code words, which accept connectio as connect and io. Nearly every word
// checked here is misspelled, so no limit cuts the report short
const spelling = {
    version: "0.2",
    language: "en",
    dictionaries: ["en-gb", "!coding-compound-terms", "!cpp-compound-words"],
    maxNumberOfProblems: 10_000_000,
    maxDuplicateProblems: 10_000_000,
}

// Words longer than this are joined code names, such as selectcontentembedattachmentorstickerbeforebuild, which the
// spell checker skips as random text rather than checks, and no English word near them is that long
const longestWord = 24

// Profanity the real-word list leaves out, with its endings such as -s, -ing, -ed, -er and -y, so the public words.json
// holds none. The spell checker counts such words as real, near docs words such as count and shift. Search treats a
// word left out as it treats any word the spell checker lacks
const unlisted = ["bitch", "cock", "cunt", "dick", "fag", "fuck", "piss", "shit", "slut", "twat", "wank", "whore"]
const profane = new RegExp(`^(?:${unlisted.join("|")})(?:s|es|ed|er|ers|ing|ings|y|ty|ter|ters|ting|ted)?$`)
export const shippable = (real) => real.filter((word) => !profane.test(word))

function findPackageRoot(entryPath) {
    let dir = dirname(realpathSync(entryPath))
    while (true) {
        const candidate = join(dir, "package.json")
        if (existsSync(candidate)) {
            const pkg = JSON.parse(readFileSync(candidate, "utf8"))
            if (pkg.name) return { dir, pkg }
        }
        const parent = dirname(dir)
        if (parent === dir) return undefined
        dir = parent
    }
}

function resolveInstalledPackage(fromDir, name) {
    let dir = realpathSync(fromDir)
    while (true) {
        const candidate = join(dir, "node_modules", name, "package.json")
        if (existsSync(candidate)) {
            const real = realpathSync(candidate)
            return { dir: dirname(real), pkg: JSON.parse(readFileSync(real, "utf8")) }
        }
        const parent = dirname(dir)
        if (parent === dir) return undefined
        dir = parent
    }
}

let cachedEnvironmentSignature
function cspellEnvironmentSignature() {
    if (cachedEnvironmentSignature) return cachedEnvironmentSignature
    const cspellEntry = fileURLToPath(import.meta.resolve("cspell"))
    const cspellRoot = findPackageRoot(cspellEntry)
    const cspellLib = cspellRoot ? resolveInstalledPackage(cspellRoot.dir, "cspell-lib") : undefined
    const bundledDicts = cspellLib ? resolveInstalledPackage(cspellLib.dir, "@cspell/cspell-bundled-dicts") : undefined
    const dictionaries = {}
    if (bundledDicts) {
        for (const dep of Object.keys(bundledDicts.pkg.dependencies ?? {}).sort()) {
            const installed = resolveInstalledPackage(bundledDicts.dir, dep)
            dictionaries[dep] = installed?.pkg.version ?? "unknown"
        }
    }
    cachedEnvironmentSignature = {
        cspell: cspellRoot?.pkg.version ?? "unknown",
        cspellLib: cspellLib?.pkg.version ?? "unknown",
        bundledDicts: bundledDicts?.pkg.version ?? "unknown",
        dictionaries,
    }
    return cachedEnvironmentSignature
}

export function spellingCacheKey(config = spelling, environment = cspellEnvironmentSignature()) {
    return createHash("sha256")
        .update(JSON.stringify({ environment, spelling: config }))
        .digest("hex")
}

async function readSpellingCache(cacheFile, key, target) {
    try {
        const raw = JSON.parse(await readFile(cacheFile, "utf8"))
        if (!raw || raw.version !== 1 || raw.key !== key || !Array.isArray(raw.real) || !Array.isArray(raw.miss)) return false
        for (const word of raw.real) if (typeof word === "string" && !target.has(word)) target.set(word, true)
        for (const word of raw.miss) if (typeof word === "string" && !target.has(word)) target.set(word, false)
        return true
    } catch {
        return false
    }
}

async function writeSpellingCache(cacheDir, cacheFile, key, map) {
    await mkdir(cacheDir, { recursive: true })
    const real = []
    const miss = []
    for (const [word, isReal] of map) (isReal ? real : miss).push(word)
    real.sort()
    miss.sort()
    const tempFile = join(cacheDir, `.cspell-${key}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`)
    try {
        await writeFile(tempFile, JSON.stringify({ version: 1, key, real, miss }))
        await rename(tempFile, cacheFile)
    } catch (error) {
        await rm(tempFile, { force: true }).catch(() => {})
        throw error
    }
}

async function loadCheckText() {
    if (!cspellCheckText) {
        // The spell checker the repository's lint uses, a devDependency of the workspace root
        const mod = await import("cspell")
        cspellCheckText = mod.checkText
    }
    return cspellCheckText
}

async function checkWordChunk(words, config) {
    const checkText = await loadCheckText()
    const folder = await mkdtemp(join(tmpdir(), "search-words-"))
    try {
        const list = join(folder, "near.txt")
        const configFile = join(folder, "cspell.json")
        await writeFile(list, words.join("\n"))
        await writeFile(configFile, JSON.stringify(config))
        const { items } = await checkText(list, { config: configFile })
        return items.filter((item) => item.isError).map((item) => item.text)
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
}

async function checkUncheckedWords(unchecked, config, { workers } = {}) {
    const laneCount =
        workers ??
        (unchecked.length > workerChunkThreshold
            ? Math.min(unchecked.length, parallelLanes({ envVar: "FLUXERLY_SEARCH_WORDS_WORKERS", max: 6 }))
            : 1)
    if (laneCount <= 1 || unchecked.length <= workerChunkThreshold) {
        return new Set(await checkWordChunk(unchecked, config))
    }
    const chunks = Array.from({ length: laneCount }, () => [])
    for (let index = 0; index < unchecked.length; index++) chunks[index % laneCount].push(unchecked[index])
    const scriptUrl = new URL(import.meta.url)
    const spawned = []
    let terminating = false
    try {
        const results = await Promise.all(
            chunks.map(
                (chunk) =>
                    new Promise((done, fail) => {
                        const worker = new Worker(scriptUrl, {
                            workerData: { kind: "search-words-spellcheck", words: chunk, spelling: config },
                        })
                        spawned.push(worker)
                        let settled = false
                        worker.once("message", (message) => {
                            if (settled) return
                            settled = true
                            done(message)
                        })
                        worker.once("error", (error) => {
                            if (settled) return
                            settled = true
                            fail(error)
                        })
                        worker.once("exit", (code) => {
                            if (!settled && !terminating) {
                                settled = true
                                fail(new Error(`Search words spellcheck worker exited with code ${code}`))
                            }
                        })
                    }),
            ),
        )
        return new Set(results.flat())
    } finally {
        terminating = true
        await Promise.allSettled(spawned.map((worker) => worker.terminate()))
    }
}

// Whether each word checked so far is a real word, so the public build checks a word once across its versions
const checked = new Map()
let loadedCacheFile

// The real words a typo could look like: Each word one missing letter, two swapped letters or one doubled letter away
// from a docs word, as lunch is from launch, preset from present and loose from lose, that the spell checker knows.
// Search reads such a slip as the docs word, so for these it only suggests the docs word. The first letter stays, as
// search keeps it, and the start of a docs word is left out, as search reads it as a word being typed
export async function realWordsNear(words, options = {}) {
    const config = options.spelling ?? spelling
    const cacheDir = options.cacheDir ?? defaultCacheDir
    const cleanCache = options.cleanCache ?? process.env.FLUXERLY_CLEAN_CACHE === "1"
    const map = options.checked ?? (cleanCache ? new Map() : checked)
    const checkWords = options.checkWords ?? checkUncheckedWords
    const key = options.cacheKey ?? spellingCacheKey(config)
    const cacheFile = join(cacheDir, `cspell-${key}.json`)

    if (!cleanCache) {
        if (options.checked) {
            await readSpellingCache(cacheFile, key, map)
        } else if (loadedCacheFile !== cacheFile) {
            if (loadedCacheFile) map.clear()
            await readSpellingCache(cacheFile, key, map)
            loadedCacheFile = cacheFile
        }
    }

    const starts = new Set(words.flatMap((word) => Array.from(word, (_, at) => word.slice(0, at + 1))))
    const near = new Set()
    const add = (word) => {
        if (word.length >= shortestWord && !starts.has(word)) near.add(word)
    }
    for (const word of words) {
        if (!/^[a-z]+$/.test(word) || word.length > longestWord) continue
        for (let at = 1; at < word.length; at++) add(word.slice(0, at) + word.slice(at + 1))
        for (let at = 1; at + 1 < word.length; at++) add(word.slice(0, at) + word[at + 1] + word[at] + word.slice(at + 2))
        for (let at = 0; at < word.length; at++) add(word.slice(0, at + 1) + word.slice(at))
    }
    const unchecked = [...near].filter((word) => !map.has(word))
    if (unchecked.length) {
        const misspelled = await checkWords(unchecked, config)
        for (const word of unchecked) map.set(word, !misspelled.has(word))
        if (!cleanCache) await writeSpellingCache(cacheDir, cacheFile, key, map)
    }
    return [...near].filter((word) => map.get(word)).sort()
}

if (!isMainThread && workerData?.kind === "search-words-spellcheck") {
    const misspelled = await checkWordChunk(workerData.words, workerData.spelling)
    parentPort.postMessage(misspelled)
} else if (isMainThread && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const site = resolve(process.argv[2] ?? "dist")
    const counts = await writeSearchWords(site)
    console.log(`Wrote ${counts.words} search words and ${counts.real} real words close to them to ${join(site, "pagefind", "words.json")}, and ${counts.shared} shared heading texts and addresses to headings.json`)
}
