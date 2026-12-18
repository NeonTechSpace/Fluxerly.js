import sdkPackage from "../../../sdk/package.json" with { type: "json" }
import { links } from "./links.ts"
import { siteOrigin } from "./site-address.mjs"

// What search engines and link previews read about the site. Every page's head goes through
// src/components/Seo.astro, and these are the shared facts it describes

export const siteUrl = (import.meta.env?.SITE ?? siteOrigin).replace(/\/$/, "")
export const siteName = "Fluxerly.js"

const sdkVersion = process.env.DOCS_VERSION ?? sdkPackage.version

export const homeTitle = "Fluxerly.js · Fluxer bot SDK for JavaScript, TypeScript, Effect"
export const homeDescription =
    "Build Fluxer bots and applications in JavaScript, TypeScript or Effect. Start with one file and take full control when you need it. Open source by NeonTechSpace"

// The picture every link preview shows
export const shareImage = {
    url: `${siteUrl}/og-image.jpg`,
    width: 1200,
    height: 630,
    alt: "Fluxerly.js, a Fluxer-native bot SDK for JavaScript, TypeScript and Effect, with the cosmic conductor floating above cyan-lit midnight water",
}

type Node = Record<string, unknown>

export const org: Node = {
    "@type": "Organization",
    "@id": "https://github.com/NeonTechSpace#organization",
    name: "NeonTechSpace",
    url: "https://github.com/NeonTechSpace",
    logo: {
        "@type": "ImageObject",
        url: "https://avatars.githubusercontent.com/u/270910665?v=4",
        width: 460,
        height: 460,
    },
    sameAs: ["https://www.npmjs.com/org/neontechspace"],
}

const website: Node = {
    "@type": "WebSite",
    "@id": `${siteUrl}/#website`,
    url: `${siteUrl}/`,
    name: siteName,
    alternateName: ["Fluxerly", "FluxerlyJS", "@neontechspace/fluxerly"],
    description: homeDescription,
    image: shareImage.url,
    inLanguage: "en",
    publisher: { "@id": org["@id"] },
}

const websiteSummary: Node = {
    "@type": "WebSite",
    "@id": `${siteUrl}/#website`,
    url: `${siteUrl}/`,
    name: siteName,
    inLanguage: "en",
    publisher: { "@id": org["@id"] },
}

const sdk: Node = {
    "@type": "SoftwareSourceCode",
    "@id": `${siteUrl}/#sdk`,
    name: siteName,
    alternateName: ["Fluxerly", "FluxerlyJS", "@neontechspace/fluxerly"],
    description: homeDescription,
    url: `${siteUrl}/`,
    image: shareImage.url,
    codeRepository: links.github,
    sameAs: [links.github, links.npm],
    version: sdkVersion,
    programmingLanguage: ["JavaScript", "TypeScript"],
    runtimePlatform: "Node.js",
    keywords: ["Fluxer", "Fluxer bot", "Fluxer SDK", "Fluxerly", "Fluxerly.js", "FluxerlyJS", "JavaScript", "TypeScript", "Effect", "Node.js"],
    license: "https://www.apache.org/licenses/LICENSE-2.0",
    author: { "@id": org["@id"] },
    publisher: { "@id": org["@id"] },
}

const sdkSummary: Node = {
    "@type": "SoftwareSourceCode",
    "@id": `${siteUrl}/#sdk`,
    name: siteName,
    url: `${siteUrl}/`,
    codeRepository: links.github,
    version: sdkVersion,
    programmingLanguage: ["JavaScript", "TypeScript"],
    author: { "@id": org["@id"] },
}

const sharedEntities = new Map<string, Node>([
    [String(websiteSummary["@id"]), websiteSummary],
    [String(sdkSummary["@id"]), sdkSummary],
    [String(org["@id"]), org],
])

function collectIdRefs(value: unknown, refs: Set<string>, isRootNode = false): void {
    if (Array.isArray(value)) {
        for (const item of value) collectIdRefs(item, refs, false)
        return
    }
    if (!value || typeof value !== "object") return
    const record = value as Record<string, unknown>
    if (!isRootNode && typeof record["@id"] === "string" && Object.keys(record).length === 1) {
        refs.add(record["@id"])
        return
    }
    for (const [key, nested] of Object.entries(record)) {
        if (key === "@id") continue
        collectIdRefs(nested, refs, false)
    }
}

// Ensures every @id reference to shared site entities (website, SDK and publisher) resolves inside the same @graph
export function completeGraph(nodes: readonly Node[]): Node[] {
    if (!nodes.length) return []
    const result: Node[] = []
    const defined = new Set<string>()
    for (const node of nodes) {
        const id = typeof node["@id"] === "string" ? node["@id"] : undefined
        if (id && defined.has(id)) continue
        if (id) defined.add(id)
        result.push(node)
    }
    for (let index = 0; index < result.length; index++) {
        const refs = new Set<string>()
        collectIdRefs(result[index], refs, true)
        for (const ref of refs) {
            if (defined.has(ref)) continue
            const entity = sharedEntities.get(ref)
            if (entity) {
                defined.add(ref)
                result.push(entity)
            }
        }
    }
    return result
}

// The homepage carries the whole picture: the site, the SDK and the org behind both
export const homeGraph: Node[] = [website, sdk, org]

// Markdown from the reference turned into the plain sentence a search result shows: code marks and link targets go,
// the words stay
export function plainText(markdown = ""): string {
    return markdown
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        // Skip code spans and match paired emphasis marks only, preserving names such as FLUXER_BOT_TOKEN
        .replace(/`[^`]+`|(?<!\w)(\*{1,2}|_{1,2})(?=\S)(.+?)(?<=\S)\1(?!\w)/g, (span, _, emphasis) => emphasis ?? span)
        .replaceAll("`", "")
        .replace(/\s+/g, " ")
        .trim()
}

// A trail of named steps for a docs page, ending at the page itself. Search engines show a trail of two steps or more, so a
// shorter one, such as the docs overview's own, is left out
export function breadcrumbs(steps: { name: string; path: string }[]): Node | undefined {
    if (steps.length < 2) return undefined
    return {
        "@type": "BreadcrumbList",
        itemListElement: steps.map((step, index) => ({
            "@type": "ListItem",
            position: index + 1,
            name: step.name,
            item: new URL(step.path, `${siteUrl}/`).href,
        })),
    }
}

export interface FaqItem {
    question: string
    answer: string
}

// Structured FAQPage node for pages that present direct question-and-answer lists
export function faqGraph(items: readonly FaqItem[]): Node | undefined {
    const clean = items.map((item) => ({ question: item.question.trim(), answer: item.answer.trim() })).filter((item) => item.question && item.answer)
    if (!clean.length) return undefined
    return {
        "@type": "FAQPage",
        mainEntity: clean.map((item) => ({
            "@type": "Question",
            name: item.question,
            acceptedAnswer: {
                "@type": "Answer",
                text: item.answer,
            },
        })),
    }
}

// Extracts plain-text question and answer pairs from a guide written as ## Question sections
export function faqFromMarkdown(source: string): FaqItem[] {
    const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    const parts = body.split(/^##\s+/m).slice(1)
    return parts
        .map((part) => {
            const newline = part.indexOf("\n")
            if (newline < 0) return { question: "", answer: "" }
            const question = plainText(part.slice(0, newline))
            const answer = plainText(part.slice(newline + 1))
            return { question, answer }
        })
        .filter((item) => item.question && item.answer)
}

// Structured TechArticle node for guide, reference and code catalogue pages
export function techArticleGraph({
    title,
    description,
    path,
    datePublished,
    dateModified,
}: {
    title: string
    description: string
    path: string
    datePublished?: string
    dateModified?: string
}): Node {
    const url = new URL(path, `${siteUrl}/`).href
    return {
        "@type": "TechArticle",
        headline: title,
        description,
        url,
        mainEntityOfPage: url,
        image: shareImage.url,
        inLanguage: "en",
        ...(datePublished ? { datePublished } : {}),
        ...(dateModified ? { dateModified } : {}),
        isPartOf: { "@id": website["@id"] },
        about: { "@id": sdk["@id"] },
        author: { "@id": org["@id"] },
        publisher: { "@id": org["@id"] },
    }
}

// Structured CollectionPage node for the docs overview page (keeps breadcrumb trails to deeper docs pages)
export function docsIndexGraph({ title, description }: { title: string; description: string }): Node[] {
    return completeGraph([
        {
            "@type": "CollectionPage",
            "@id": `${siteUrl}/docs/#collection`,
            name: title,
            description,
            url: `${siteUrl}/docs/`,
            inLanguage: "en",
            isPartOf: { "@id": website["@id"] },
            about: { "@id": sdk["@id"] },
        },
    ])
}

// Structured WebPage and BreadcrumbList nodes for a feature page
export function featurePageGraph({ title, description, path }: { title: string; description: string; path: string }): Node[] {
    const webPage: Node = {
        "@type": "WebPage",
        name: title,
        description,
        url: new URL(path, `${siteUrl}/`).href,
        inLanguage: "en",
        isPartOf: { "@id": website["@id"] },
        about: { "@id": sdk["@id"] },
    }
    const trail = breadcrumbs([
        { name: siteName, path: "/" },
        { name: title, path },
    ])
    return completeGraph(trail ? [webPage, trail] : [webPage])
}

// Structured WebApplication and BreadcrumbList nodes for the interactive browser sandbox
export function playgroundGraph({ title, description, path = "/playground/" }: { title: string; description: string; path?: string }): Node[] {
    const app: Node = {
        "@type": "WebApplication",
        name: title,
        description,
        url: new URL(path, `${siteUrl}/`).href,
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Any",
        browserRequirements: "Requires JavaScript",
        inLanguage: "en",
        offers: {
            "@type": "Offer",
            price: "0",
            priceCurrency: "USD",
        },
        isPartOf: { "@id": website["@id"] },
        about: { "@id": sdk["@id"] },
        author: { "@id": org["@id"] },
        publisher: { "@id": org["@id"] },
    }
    const trail = breadcrumbs([
        { name: siteName, path: "/" },
        { name: title, path },
    ])
    return completeGraph(trail ? [app, trail] : [app])
}
