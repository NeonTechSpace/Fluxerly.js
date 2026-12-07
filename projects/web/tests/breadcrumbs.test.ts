import assert from "node:assert/strict"
import { existsSync, globSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { test } from "node:test"

// Search engines show a page's trail only when it has two steps or more, so a trail of one, such as the docs overview's own, is left
// out of the page. The pages are read as built, so a trail any route writes is checked

type Node = { "@type"?: string; "@id"?: string; itemListElement?: { name?: string; item?: string }[]; [key: string]: unknown }

const graphOf = (html: string): Node[] =>
    [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap(([, json]) => {
        const data = JSON.parse(json!) as { "@graph"?: Node[] } & Node
        return [...(data["@graph"] ?? [data])]
    })

const trailsOf = (html: string) => graphOf(html).filter((node) => node["@type"] === "BreadcrumbList")

const decodeEntities = (text: string) =>
    text
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/[\u200B\u00AD]/g, "")
        .replace(/\s+/g, " ")
        .trim()

test("no built page carries a trail of fewer than two steps, dangling @id references, or mismatched visible breadcrumbs", () => {
    const dist = "dist"
    assert.ok(existsSync(join(dist, "index.html")), "Build the site first: the check reads the built pages in dist")
    const short: string[] = []
    const dangling: string[] = []
    const mismatched: string[] = []
    const bareBreadcrumbPages: string[] = []

    for (const file of globSync(`${dist}/**/*.html`)) {
        const rel = relative(dist, file)
        const html = readFileSync(file, "utf8")
        const nodes = graphOf(html)
        const trails = nodes.filter((node) => node["@type"] === "BreadcrumbList")
        for (const trail of trails) {
            if ((trail.itemListElement?.length ?? 0) < 2) short.push(`${rel}: ${trail.itemListElement?.length ?? 0} steps`)
        }
        if (trails.length && !nodes.some((node) => ["TechArticle", "WebPage", "WebApplication", "CollectionPage"].includes(String(node["@type"])))) {
            bareBreadcrumbPages.push(rel)
        }

        const defined = new Set(nodes.map((node) => node["@id"]).filter((id): id is string => typeof id === "string"))
        const walk = (value: unknown, isRoot: boolean) => {
            if (Array.isArray(value)) {
                for (const item of value) walk(item, false)
                return
            }
            if (!value || typeof value !== "object") return
            const record = value as Record<string, unknown>
            if (!isRoot && typeof record["@id"] === "string" && Object.keys(record).length === 1) {
                if (!defined.has(record["@id"])) dangling.push(`${rel}: ${record["@id"]}`)
                return
            }
            for (const [key, nested] of Object.entries(record)) {
                if (key === "@id") continue
                walk(nested, false)
            }
        }
        for (const node of nodes) walk(node, true)

        const navMatch = /<nav class="crumbs"[^>]*>([\s\S]*?)<\/nav>/.exec(html)
        if (navMatch) {
            const visible = [...navMatch[1]!.matchAll(/<(?:a|span)\b[^>]*>([\s\S]*?)<\/(?:a|span)>/g)].map((match) => decodeEntities(match[1]!))
            const structured = (trails[0]?.itemListElement ?? []).map((item) => item.name ?? "")
            if (JSON.stringify(visible) !== JSON.stringify(structured)) {
                mismatched.push(`${rel}: visible=${JSON.stringify(visible)} vs json-ld=${JSON.stringify(structured)}`)
            }
        }
    }

    assert.deepEqual(short.slice(0, 20), [])
    assert.deepEqual(dangling.slice(0, 20), [])
    assert.deepEqual(mismatched.slice(0, 20), [])
    assert.deepEqual(bareBreadcrumbPages.slice(0, 20), [])
})

test("the docs overview has no trail, and a guide keeps its two steps", () => {
    assert.deepEqual(trailsOf(readFileSync("dist/docs/index.html", "utf8")), [])
    const [trail] = trailsOf(readFileSync("dist/docs/quick-start/index.html", "utf8"))
    assert.equal(trail?.itemListElement?.length, 2)
})
