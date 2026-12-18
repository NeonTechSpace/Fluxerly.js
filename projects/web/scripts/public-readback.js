import { parseSitemapEntries } from "./indexnow.mjs"

const requiredPages = ["/docs/", "/", "/playground/", "/docs/glossary/", "/docs/history-and-cache/", "/docs/starter-lifetime/"]

export function checkedSearchFiles(origin, sitemap, robots) {
    const xml = sitemap.replace(/<!--[\s\S]*?-->/g, "").trim()
    if (!/^(?:<\?xml[^>]*>\s*)?<urlset\b[^>]*>[\s\S]*<\/urlset>$/.test(xml))
        throw new Error("The built sitemap needs an XML urlset")
    // Use only canonical paths from the local build, never addresses from the public response
    const pages = new Map()
    for (const { url, lastmod } of parseSitemapEntries(xml, origin)) {
        const { pathname } = new URL(url)
        if (url !== origin + pathname || !pathname.endsWith("/") || pathname.startsWith("//"))
            throw new Error("The built sitemap contains a noncanonical page address")
        pages.set(pathname, lastmod)
    }
    if (pages.size !== xml.match(/<loc>/g)?.length) throw new Error("The built sitemap contains duplicate or invalid addresses")
    for (const path of requiredPages) {
        if (!pages.has(path)) throw new Error(`The built sitemap is missing ${path}`)
    }
    const rules = searchRules(robots)
    if (!rules.has("*") || !rules.has(`sitemap:${origin}/sitemap.xml`) || rules.has("disallow:/"))
        throw new Error("The built robots.txt must allow search engines and point to the public sitemap")
    return { origin, sitemap: sitemap.trim(), rules, pages }
}

// Cloudflare can add its own crawler groups. Compare the search rules and sitemap,
// ignoring comments, duplicated allows and groups that apply only to other crawlers
function searchRules(text) {
    const rules = new Set()
    let active = false
    let grouped = false
    for (const line of text.split("\n")) {
        const directive = /^([\w-]+)\s*:\s*(.*)$/.exec(line.split("#", 1)[0].trim())
        if (!directive) continue
        const key = directive[1].toLowerCase()
        const value = directive[2]
        if (key === "user-agent") {
            active = (grouped && active) || /^(?:\*|googlebot|bingbot)$/i.test(value)
            grouped = true
            if (value === "*") rules.add("*")
            continue
        }
        grouped = false
        if (key === "sitemap" || (active && (key === "allow" || key === "disallow")))
            rules.add(`${key}:${value}`)
    }
    return rules
}

const blocked = (value) => /(?:^|[\s,:])(?:noindex|nofollow|none)(?:$|[\s,])/i.test(value ?? "")

function pageIssue(head, url) {
    const canonical = []
    // Scan the site's generated head only. Comments and inline code can mention tags as text
    const markup = head.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    for (const [, name, attributes] of markup.matchAll(/<(meta|link)\s+([^>]+)>/gi)) {
        const attrs = new Map()
        for (const [, key, double, single, bare] of attributes.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))
            attrs.set(key.toLowerCase(), double ?? single ?? bare)
        if (name.toLowerCase() === "link") {
            if (/(?:^|\s)canonical(?:$|\s)/i.test(attrs.get("rel"))) canonical.push(attrs.get("href"))
        } else {
            if (/^(?:robots|googlebot|bingbot)$/i.test(attrs.get("name")) && blocked(attrs.get("content")))
                return "A robots meta tag restricts indexing or following links"
            if (/^refresh$/i.test(attrs.get("http-equiv"))) return "The page redirects through a meta refresh"
        }
    }
    if (canonical.length !== 1 || canonical[0] !== url) return "Expected one canonical link to this page"
}

function articleIssue(head, lastmod) {
    const scripts = head.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
    for (const [, json] of scripts) {
        let data
        try { data = JSON.parse(json) } catch { return "Invalid structured data" }
        const nodes = data?.["@graph"] ?? [data]
        if (!Array.isArray(nodes)) return "Invalid structured data"
        const article = nodes.find((node) => node?.["@type"] === "TechArticle")
        if (!article) continue
        if (article.dateModified !== lastmod) return "The article modification date differs from the sitemap"
        const published = article.datePublished
        if (published === undefined) return
        if (!lastmod || typeof published !== "string" || new Date(published).toJSON()?.slice(0, 10) !== published || published > lastmod)
            return "The publication date is inconsistent with the sitemap"
        return
    }
    return "Missing article data"
}

// Stop at the end of the HTML head. The two small text files must be read in full
async function readContent(response, html) {
    const decoder = new TextDecoder()
    let text = ""
    let bytes = 0
    for await (const chunk of response.body) {
        bytes += chunk.byteLength
        if (bytes > 2_000_000) return
        text += decoder.decode(chunk, { stream: true })
        if (html) {
            const end = text.search(/<\/head\s*>/i)
            if (end !== -1) return text.slice(0, end)
        }
    }
    if (!html) return text + decoder.decode()
}

export async function publicReadbackIssue(path, response, expected) {
    const { headers, status } = response
    if (status !== 200) return `HTTP ${status}`
    if (blocked(headers.get("x-robots-tag"))) return "The X-Robots-Tag header restricts indexing or following links"
    if (headers.has("refresh")) return "The response redirects through a Refresh header"
    if (/;\s*rel\s*=\s*(?:"[^"]*\bcanonical\b|canonical\b)/i.test(headers.get("link")))
        return "The Link header adds a canonical URL"
    const type = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
    const html = expected.pages.has(path)
    const allowed = html ? ["text/html"] : path === "/sitemap.xml" ? ["application/xml", "text/xml"] : ["text/plain"]
    if (!allowed.includes(type)) return "Unexpected content type"
    let text
    try { text = await readContent(response, html) } catch { return "Could not read the response" }
    if (!text) return "Missing or oversized response content"
    if (html) {
        const issue = pageIssue(text, expected.origin + path)
        if (issue || !path.startsWith("/docs/") || path === "/docs/") return issue
        return articleIssue(text, expected.pages.get(path))
    }
    if (path === "/sitemap.xml") {
        if (text.trim() !== expected.sitemap) return "The sitemap differs from the checked build"
    } else if (searchRules(text).symmetricDifference(expected.rules).size) return "The search rules differ from the checked build"
}
