import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { defineConfig } from "astro/config"
import react from "@astrojs/react"
import { unified } from "@astrojs/markdown-remark"
import remarkGuides from "./scripts/docs/remark-guides.mjs"
import remarkEntries from "./scripts/docs/remark-entries.mjs"
import remarkTitles from "./scripts/docs/remark-titles.mjs"
import rehypeCodeBreaks, { codeLineIndent, collapseLongCode, remarkLongCode } from "./scripts/docs/code-breaks.mjs"
import rehypeExternalLinks from "./src/lib/external-links.mjs"
import { siteOrigin } from "./src/lib/site-address.mjs"
import remarkExampleAddresses from "./scripts/docs/remark-example-addresses.mjs"
import sitemap from "./scripts/sitemap.mjs"
import heroBuildOpt, { minifyGlslPlugin } from "./scripts/hero-build-opt.mjs"
import playgroundRuntime, { runtimeLicenses } from "./scripts/playground-runtime.mjs"
import thirdPartyLicenses from "./scripts/third-party-licenses.mjs"
import { buildPeek } from "./src/lib/peek-index.ts"
import rehypePeek from "./src/lib/rehype-peek.ts"
import fluxerlyTheme from "./src/styles/shiki-fluxerly.json" with { type: "json" }
import { gitignoreGrammar } from "./scripts/docs/gitignore-grammar.mjs"
import { agentsSection } from "../sdk/src/internal/agents-template.ts"

// Only the installable CLI's short guidance belongs in a ZIP. Keep the full
// version-specific guides and the Node filesystem helpers out of the browser
const zipGuidance = {}
for (const root of [fileURLToPath(new URL("../sdk", import.meta.url)), process.env.PLAYGROUND_NIGHTLY_SDK_DIR]) {
    if (!root || process.env.PUBLIC_DOCS_BASE || process.env.DOCS_SKIP_PLAYGROUND === "1") continue
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    const guide = readFileSync(join(root, "agents/AGENTS.md"), "utf8").replaceAll("\r\n", "\n")
    zipGuidance[version] = agentsSection(guide, version, "npx --no fluxerly agents")
}

// The names, codes and terms the guides' prose is marked with, from the reference model, the code catalogue and the glossary
// The build reads one content folder: the working tree's, or a published version's snapshot when scripts/docs/build-public.mjs names one
const contentRoot = resolve(process.env.DOCS_CONTENT ?? fileURLToPath(new URL("./content", import.meta.url)))
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
const readContent = (path) => readFileSync(join(contentRoot, path), "utf8")
const peekSources = {
    model: readContent("reference/model.json"),
    codes: readContent("reference/codes.json"),
    glossary: readContent("guides/glossary.md"),
}
const { terms: peekTerms } = buildPeek({
    model: JSON.parse(peekSources.model),
    codes: JSON.parse(peekSources.codes),
    glossary: peekSources.glossary,
})
// Astro keeps rendered guides until its config changes, and neither the tables above nor the Markdown plugins' code are part
// of what it compares. Their digest is, so a new reference model, glossary or plugin change renders the guides again
const peekDigest = createHash("sha256")
    .update(
        [
            ...Object.values(peekSources),
            read("./src/lib/peek-index.ts"),
            read("./src/lib/peek-meanings.ts"),
            read("./src/lib/rehype-peek.ts"),
            read("./scripts/docs/remark-guides.mjs"),
            read("./scripts/docs/code-breaks.mjs"),
            read("./scripts/docs/remark-entries.mjs"),
            read("./scripts/docs/remark-titles.mjs"),
            read("./scripts/docs/remark-example-addresses.mjs"),
        ].join("\n"),
    )
    .digest("hex")

const viteCacheDir = process.env.VITE_CACHE_DIR || (process.argv.includes("dev") ? "node_modules/.vite-dev" : undefined)

// Consolidates tiny shared client helper chunks (<5 KB) into cacheable shared bundles while keeping
// heavy lazy modules (Three.js world, ending-face, CodeMirror Playground, React DOM, DocsSearch, InviteBuilder, FirstReply) cleanly split
const consolidateClientChunks = {
    name: "fluxerly-client-chunks",
    configEnvironment(name) {
        if (name !== "client") return
        return {
            build: {
                rolldownOptions: {
                    output: {
                        codeSplitting: {
                            groups: [
                                {
                                    name: "site-core",
                                    priority: 20,
                                    test: /(?:src[\\/]lib[\\/](?:experience|depth|copy-failed|links|art|stars)\.ts|src[\\/]scene[\\/](?:layout|face-turn|companion-specs)\.ts|scripts[\\/]docs[\\/]code-breaks\.mjs)$/,
                                },
                                {
                                    name: "react-shared",
                                    priority: 15,
                                    test: /node_modules[\\/](?:react|@phosphor-icons[\\/]react)[\\/]|src[\\/]islands[\\/]CopyButton\.tsx$/,
                                    minShareCount: 2,
                                },
                                {
                                    name: "scene-gl",
                                    priority: 12,
                                    test: /src[\\/]scene[\\/]gl\.ts$/,
                                },
                                {
                                    name: "face-runtime",
                                    priority: 10,
                                    test: /src[\\/]scene[\\/](?:face-life|face-shader|cap|bow|face)\.ts$/,
                                },
                            ],
                        },
                    },
                },
            },
        }
    },
}

export default defineConfig({
    site: siteOrigin,
    output: "static",
    srcDir: process.env.DOCS_SRC_DIR || "./src",
    cacheDir: process.env.ASTRO_CACHE_DIR || "./node_modules/.astro",
    publicDir: process.env.DOCS_PUBLIC_DIR || "./public",
    integrations: [react(), ...(process.env.PUBLIC_DOCS_BASE ? [] : [sitemap(), heroBuildOpt()]), playgroundRuntime(), thirdPartyLicenses(() => runtimeLicenses.values())],
    markdown: {
        // The guides keep their straight quotes, as code and prose in them are written. Tables of sentences become
        // entries, the names, codes and terms in the prose are marked for their peeks, and inline code wraps only at
        // the seams of its identifiers. The marks come first, so they read each code's whole text. Links that leave the
        // site open in a new tab, and an example address Markdown would link by itself reads as code
        processor: unified({
            remarkPlugins: [remarkExampleAddresses, remarkGuides, remarkLongCode, remarkEntries, remarkTitles],
            rehypePlugins: [
                [rehypePeek, { terms: peekTerms, digest: peekDigest }],
                rehypeCodeBreaks,
                rehypeExternalLinks,
            ],
            smartypants: false,
        }),
        shikiConfig: {
            theme: fluxerlyTheme,
            langs: [gitignoreGrammar],
            transformers: [codeLineIndent, collapseLongCode],
        },
    },
    vite: {
        define: { __FLUXERLY_ZIP_GUIDANCE__: JSON.stringify(zipGuidance) },
        plugins: [minifyGlslPlugin(), consolidateClientChunks],
        resolve: { alias: { "@content": contentRoot } },
        // The dev server keeps its own dependency cache. Builds run in the same project while it is up, and sharing one
        // cache with them left it serving a React runtime that no longer matched, so every island failed to render
        ...(viteCacheDir ? { cacheDir: viteCacheDir } : {}),
        // The dev server bundles these once at start instead of finding them on a page later, which made it re-bundle
        // mid-session and answer "504 Outdated Optimize Dep" until a reload broke every island
        optimizeDeps: {
            include: [
                "react",
                "react-dom",
                "react-dom/client",
                "react/jsx-runtime",
                "react/jsx-dev-runtime",
                "@phosphor-icons/react",
            ],
        },
    },
})
