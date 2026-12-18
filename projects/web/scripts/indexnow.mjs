import { changedPages } from "./indexnow-state.mjs"
import { execFileSync } from "node:child_process"
import { appendFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { siteOrigin } from "../src/lib/site-address.mjs"

export const indexNowEndpoint = "https://api.indexnow.org/indexnow"
export const indexNowKey = "4889a7c8908f587d9229d40b7b5b75e0"

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
const defaultDistDir = fileURLToPath(new URL("../dist", import.meta.url))
const validKeyPattern = /^[a-f0-9]{32}$/
const isoDate = /^\d{4}-\d{2}-\d{2}$/
const maxUrlsPerRequest = 10_000

export function parseSitemapEntries(xml, origin = siteOrigin) {
    const expectedOrigin = new URL(origin).origin
    const entries = []
    const seen = new Set()
    for (const match of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
        const block = match[1] ?? ""
        const loc = /<loc>([^<]+)<\/loc>/.exec(block)?.[1]?.trim()
        if (!loc) continue
        let parsed
        try {
            parsed = new URL(loc)
        } catch {
            continue
        }
        if (parsed.origin !== expectedOrigin) continue
        if (seen.has(parsed.href)) continue
        seen.add(parsed.href)
        const lastmod = /<lastmod>([^<]+)<\/lastmod>/.exec(block)?.[1]?.trim()
        entries.push({
            url: parsed.href,
            ...(lastmod && isoDate.test(lastmod) ? { lastmod } : {}),
        })
    }
    if (!entries.length) throw new Error("No site URLs were found in dist/sitemap.xml")
    if (entries.length > maxUrlsPerRequest)
        throw new Error(`Sitemap URL count ${entries.length} exceeds the IndexNow limit of ${maxUrlsPerRequest}`)
    return entries
}

export function parseSitemapUrls(xml, origin = siteOrigin) {
    return parseSitemapEntries(xml, origin).map((entry) => entry.url)
}

// Filters sitemap entries to URLs whose lastmod is on or after `since` (YYYY-MM-DD). Entries without lastmod are
// included only when no sitemap entry carries lastmod dates at all
export function filterChangedSitemapUrls(entries, { since } = {}) {
    if (!since || !isoDate.test(since)) return entries.map((entry) => entry.url)
    const hasAnyLastmod = entries.some((entry) => Boolean(entry.lastmod))
    if (!hasAnyLastmod) return entries.map((entry) => entry.url)
    return entries.filter((entry) => entry.lastmod && entry.lastmod >= since).map((entry) => entry.url)
}

function resolveCommitDate(ref, exec = execFileSync) {
    try {
        const date = exec("git", ["log", "-1", "--format=%cs", ref], {
            cwd: repoRoot,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        }).trim()
        return isoDate.test(date) ? date : undefined
    } catch {
        return undefined
    }
}

export async function readIndexNowKey(keyFilePath, expectedKey = indexNowKey, io = {}) {
    const read = io.readFile ?? readFile
    const content = await read(keyFilePath, "utf8")
    if (!validKeyPattern.test(content) || content !== expectedKey)
        throw new Error("The built IndexNow key file does not match the configured key")
    return content
}

export function buildIndexNowPayload(origin, key, urls) {
    const parsedOrigin = new URL(origin)
    return {
        host: parsedOrigin.host,
        key,
        keyLocation: new URL(`/${key}.txt`, parsedOrigin.origin).href,
        urlList: urls,
    }
}

export async function submitIndexNow(options = {}, io = {}) {
    const origin = options.origin ?? siteOrigin
    const key = options.key ?? indexNowKey
    const endpoint = options.endpoint ?? indexNowEndpoint
    const distDir = options.distDir ?? defaultDistDir
    const timeoutMs = options.timeoutMs ?? 15_000
    const changed = Boolean(options.changed)
    const read = io.readFile ?? readFile
    const request = io.fetch ?? fetch
    const exec = io.execFileSync ?? execFileSync

    const verifiedKey = await readIndexNowKey(join(distDir, `${key}.txt`), key, { readFile: read })
    const sitemapXml = await read(join(distDir, "sitemap.xml"), "utf8")
    const entries = parseSitemapEntries(sitemapXml, origin)
    let since = options.since && isoDate.test(options.since) ? options.since : undefined
    if (!options.stateDir && !since && changed) {
        since = resolveCommitDate(options.previousCommit ?? "HEAD", exec)
    }
    const urls = options.stateDir
        ? await changedPages(entries.map((entry) => entry.url), origin, distDir, options.stateDir)
        : changed || since ? filterChangedSitemapUrls(entries, { since }) : entries.map((entry) => entry.url)
    const payload = buildIndexNowPayload(origin, verifiedKey, urls)

    if (!urls.length) {
        return {
            status: 0,
            skipped: true,
            urlCount: 0,
            host: payload.host,
            keyLocation: payload.keyLocation,
        }
    }

    const response = await request(endpoint, {
        method: "POST",
        headers: {
            "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
    })

    if (response.status !== 200 && response.status !== 202) {
        const body = (await response.text().catch(() => "")).trim().slice(0, 200)
        const suffix = body ? ` (${body})` : ""
        throw new Error(`IndexNow rejected the notification with HTTP ${response.status}${suffix}`)
    }

    return {
        status: response.status,
        urlCount: urls.length,
        host: payload.host,
        keyLocation: payload.keyLocation,
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const args = process.argv.slice(2)
        const sinceAt = args.indexOf("--since")
        const sinceArg = sinceAt >= 0 ? args[sinceAt + 1] : process.env.INDEXNOW_SINCE
        const changedArg = args.includes("--changed") || process.env.INDEXNOW_CHANGED === "1"
        const ciAutoChanged = !args.includes("--all") && process.env.GITHUB_ACTIONS === "true"
        const result = await submitIndexNow({
            stateDir: process.env.INDEXNOW_STATE_DIR,
            changed: changedArg || ciAutoChanged,
            since: sinceArg,
            previousCommit: process.env.INDEXNOW_BASE_REF || undefined,
        })
        if (result.skipped) {
            if (process.env.GITHUB_OUTPUT) {
                await appendFile(process.env.GITHUB_OUTPUT, "status=skipped\nurl_count=0\n")
            }
            console.log(`IndexNow skipped for ${result.host}: No sitemap URLs changed`)
        } else {
            if (process.env.GITHUB_OUTPUT) {
                await appendFile(
                    process.env.GITHUB_OUTPUT,
                    `status=submitted\nurl_count=${result.urlCount}\nhttp_status=${result.status}\n`,
                )
            }
            console.log(`IndexNow accepted ${result.urlCount} URLs for ${result.host} (HTTP ${result.status})`)
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (process.env.GITHUB_OUTPUT) {
            await appendFile(process.env.GITHUB_OUTPUT, "status=failed\n")
        }
        console.error(`IndexNow notification failed: ${message}`)
        process.exitCode = 1
    }
}
