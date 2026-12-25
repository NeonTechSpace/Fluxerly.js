import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const glslTargetPattern = /src[\\/]scene[\\/](?:shaders|face-shader|underwater|hero-ui-twin)\.ts$/

// Minifies static segments of `/* glsl */` tagged template literals by stripping single-line comments and
// collapsing indentation while preserving preprocessor line boundaries and `${...}` expressions verbatim
export function minifyGlslSource(code) {
    const marker = "/* glsl */"
    if (!code.includes(marker)) return code

    let out = ""
    let cursor = 0
    while (cursor < code.length) {
        const at = code.indexOf(marker, cursor)
        if (at < 0) {
            out += code.slice(cursor)
            break
        }
        let tick = at + marker.length
        while (tick < code.length && /\s/.test(code[tick])) tick++
        if (code[tick] !== "`") {
            out += code.slice(cursor, tick)
            cursor = tick
            continue
        }
        out += code.slice(cursor, tick + 1)
        let i = tick + 1
        let chunkStart = i

        const flushStatic = (raw, isStart) => {
            let text = raw.replace(/\/\/[^\n]*/g, "")
            text = text.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{2,}/g, "\n")
            text = text.replace(/[ \t]{2,}/g, " ")
            if (isStart) text = text.replace(/^[ \t]+/, "").replace(/^\n+(?=#version\b)/, "")
            return text
        }

        let firstChunk = true
        while (i < code.length) {
            const ch = code[i]
            if (ch === "\\") {
                i += 2
                continue
            }
            if (ch === "`") {
                out += flushStatic(code.slice(chunkStart, i), firstChunk)
                out += "`"
                i++
                break
            }
            if (ch === "$" && code[i + 1] === "{") {
                out += flushStatic(code.slice(chunkStart, i), firstChunk)
                firstChunk = false
                const exprStart = i
                i += 2
                let depth = 1
                while (i < code.length && depth > 0) {
                    const ec = code[i]
                    if (ec === "'" || ec === '"' || ec === "`") {
                        const quote = ec
                        i++
                        while (i < code.length) {
                            if (code[i] === "\\") i += 2
                            else if (code[i] === quote) {
                                i++
                                break
                            } else i++
                        }
                        continue
                    }
                    if (ec === "/" && code[i + 1] === "/") {
                        const nl = code.indexOf("\n", i + 2)
                        i = nl < 0 ? code.length : nl + 1
                        continue
                    }
                    if (ec === "/" && code[i + 1] === "*") {
                        const end = code.indexOf("*/", i + 2)
                        i = end < 0 ? code.length : end + 2
                        continue
                    }
                    if (ec === "{") depth++
                    else if (ec === "}") depth--
                    i++
                }
                out += code.slice(exprStart, i)
                chunkStart = i
                continue
            }
            i++
        }
        cursor = i
    }
    return out
}

export function minifyGlslPlugin() {
    return {
        name: "fluxerly-minify-glsl",
        enforce: "pre",
        transform(code, id) {
            const cleanId = id.split("?", 1)[0]
            if (!glslTargetPattern.test(cleanId)) return null
            const minified = minifyGlslSource(code)
            if (minified === code) return null
            return { code: minified, map: null }
        },
    }
}

function splitCssNodes(css) {
    const nodes = []
    let i = 0
    let start = 0
    let depth = 0
    let inStr = null
    while (i < css.length) {
        const ch = css[i]
        if (inStr) {
            if (ch === "\\") i++
            else if (ch === inStr) inStr = null
        } else if (ch === '"' || ch === "'") {
            inStr = ch
        } else if (ch === "/" && css[i + 1] === "*") {
            const end = css.indexOf("*/", i + 2)
            i = end < 0 ? css.length : end + 1
        } else if (ch === "{") {
            depth++
        } else if (ch === "}") {
            depth--
            if (depth === 0) {
                nodes.push(css.slice(start, i + 1))
                start = i + 1
            }
        } else if (ch === ";" && depth === 0) {
            nodes.push(css.slice(start, i + 1))
            start = i + 1
        }
        i++
    }
    const tail = css.slice(start).trim()
    if (tail) nodes.push(tail)
    return nodes
}

function splitSelectorList(selectorText) {
    const out = []
    let depth = 0
    let start = 0
    let inStr = null
    for (let i = 0; i < selectorText.length; i++) {
        const ch = selectorText[i]
        if (inStr) {
            if (ch === "\\") i++
            else if (ch === inStr) inStr = null
        } else if (ch === '"' || ch === "'") {
            inStr = ch
        } else if (ch === "(" || ch === "[") {
            depth++
        } else if (ch === ")" || ch === "]") {
            depth--
        } else if (ch === "," && depth === 0) {
            out.push(selectorText.slice(start, i).trim())
            start = i + 1
        }
    }
    out.push(selectorText.slice(start).trim())
    return out.filter(Boolean)
}

// Unscoped rules that match exclusively below-the-fold or non-homepage elements
const belowOnlyUnscopedSelector =
    /(?:^|[\s>+~(])(?:\.fr(?:[^a-zA-Z0-9_-]|$)|\.fr-|\.pm-|\.night\b|\.split\b|\.page-grid\b|\.glass\b|\.code(?:[^a-zA-Z0-9_-]|$)|\.tk-|\.cmd-chip\b|\.copy-button\b|\.lead\b|\.inline-code\b|\.prose-link\b|\.go-link\b|\.section-title\b|\.wave-mark\b|\.station\b|\.depth\b|\.field(?:[^a-zA-Z0-9_-]|$)|\.field-|\.motes\b|\.log-number\b|\.copy-failed\b|\.search-close\b|\.links\b|\.brand\b|\.feature-hero\b|\.docs-prose\b|\.docs-outline\b|\.course-list\b|\.ref\b|\.docs\b|\.scene\s+\.split\b|section\[id\]|section\[data-accent=|\[data-depth\]|::details-content)/

// Removes balanced :not(...) clauses so negated classes such as :root:not(:has(>.docs)) never match below-only rules
function stripNegations(selector) {
    let out = ""
    let i = 0
    while (i < selector.length) {
        if (selector.slice(i, i + 5).toLowerCase() === ":not(") {
            let depth = 1
            let inStr = null
            i += 5
            while (i < selector.length && depth > 0) {
                const ch = selector[i]
                if (inStr) {
                    if (ch === "\\") i++
                    else if (ch === inStr) inStr = null
                } else if (ch === '"' || ch === "'") {
                    inStr = ch
                } else if (ch === "(") {
                    depth++
                } else if (ch === ")") {
                    depth--
                }
                i++
            }
            continue
        }
        out += selector[i]
        i++
    }
    return out
}

function isBelowOnlyUnscopedSelector(selector) {
    if (/:root\b/i.test(selector)) return false
    return belowOnlyUnscopedSelector.test(stripNegations(selector))
}

// Splits the combined homepage CSS into a small above-fold critical bundle (Header + Hero + DiscoverMenu + NpmWaterline + tokens + reset + fonts)
// and an asynchronously loaded below-fold bundle while preserving rule order, nested at-rules and referenced keyframes
export function splitHomepageCss(combinedCss, indexHtml) {
    const heroEnd = indexHtml.indexOf('id="hero-end"')
    const aboveFold = heroEnd >= 0 ? indexHtml.slice(0, heroEnd) : indexHtml
    const aboveCids = new Set([...aboveFold.matchAll(/data-astro-cid-([a-z0-9]+)/g)].map((m) => m[1]))
    const allCids = new Set([...indexHtml.matchAll(/data-astro-cid-([a-z0-9]+)/g)].map((m) => m[1]))
    const belowOnlyCids = new Set([...allCids].filter((cid) => !aboveCids.has(cid)))

    const keyframes = []

    const walk = (css) => {
        let critical = ""
        let rest = ""
        for (const raw of splitCssNodes(css)) {
            const node = raw.trim()
            if (!node) continue
            const kfMatch = /^@keyframes\s+([^\s{]+)/.exec(node)
            if (kfMatch) {
                keyframes.push({ name: kfMatch[1], css: node })
                continue
            }
            if (/^@(?:charset|font-face|property|layer)\b/.test(node)) {
                critical += node
                continue
            }
            if (/^@(?:media|supports|container|starting-style)\b/.test(node)) {
                const brace = node.indexOf("{")
                if (brace < 0) {
                    critical += node
                    continue
                }
                const header = node.slice(0, brace + 1)
                const inner = node.slice(brace + 1, -1)
                const sub = walk(inner)
                if (sub.critical) critical += `${header}${sub.critical}}`
                if (sub.rest) rest += `${header}${sub.rest}}`
                continue
            }
            const brace = node.indexOf("{")
            if (brace < 0) {
                critical += node
                continue
            }
            const selectorText = node.slice(0, brace).trim()
            const cids = [...selectorText.matchAll(/data-astro-cid-([a-z0-9]+)/g)].map((m) => m[1])
            if (cids.length > 0) {
                if (cids.every((cid) => belowOnlyCids.has(cid))) {
                    rest += node
                    continue
                }
                critical += node
                continue
            }
            const selectors = splitSelectorList(selectorText)
            if (selectors.length > 0 && selectors.every((s) => isBelowOnlyUnscopedSelector(s))) {
                rest += node
            } else {
                critical += node
            }
        }
        return { critical, rest }
    }

    let { critical, rest } = walk(combinedCss)
    for (const kf of keyframes) {
        const escaped = kf.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        const usedInCritical = new RegExp(`animation(?:-name)?\\s*:[^;{}]*(?<![\\w-])${escaped}(?![\\w-])`).test(critical)
        if (usedInCritical) critical += kf.css
        else rest += kf.css
    }
    return { critical, rest }
}

// Strips authored prose HTML comments while preserving raw elements (<script>, <style>, <pre>, <code>),
// React/Astro hydration islands (<astro-island>) and framework/conditional comments verbatim
export function stripProseHtmlComments(html) {
    let out = ""
    let i = 0
    let islandDepth = 0

    while (i < html.length) {
        const lt = html.indexOf("<", i)
        if (lt < 0) {
            out += html.slice(i)
            break
        }
        out += html.slice(i, lt)
        i = lt

        if (html.startsWith("<!--", i)) {
            const end = html.indexOf("-->", i + 4)
            if (end < 0) {
                out += html.slice(i)
                break
            }
            const comment = html.slice(i, end + 3)
            const keep =
                islandDepth > 0 ||
                comment === "<!-- -->" ||
                /^<!--(?:astro:|\[if|\$|\/\$|!)/i.test(comment)
            if (keep) out += comment
            i = end + 3
            continue
        }

        const rawOpen = /^<(script|style|pre|code)(?=[\s>/])/i.exec(html.slice(i, i + 16))
        if (rawOpen) {
            const tagName = rawOpen[1].toLowerCase()
            const tagEnd = findTagEnd(html, i)
            if (tagEnd < 0) {
                out += html.slice(i)
                break
            }
            const closeRe = new RegExp(`</${tagName}\\s*>`, "gi")
            closeRe.lastIndex = tagEnd + 1
            const closeMatch = closeRe.exec(html)
            if (!closeMatch) {
                out += html.slice(i)
                break
            }
            out += html.slice(i, closeMatch.index + closeMatch[0].length)
            i = closeMatch.index + closeMatch[0].length
            continue
        }

        if (/^<astro-island(?=[\s>])/i.test(html.slice(i, i + 20))) {
            islandDepth++
        } else if (/^<\/astro-island\s*>/i.test(html.slice(i, i + 20))) {
            islandDepth = Math.max(0, islandDepth - 1)
        }

        const tagEnd = findTagEnd(html, i)
        if (tagEnd < 0) {
            out += html.slice(i)
            break
        }
        out += html.slice(i, tagEnd + 1)
        i = tagEnd + 1
    }
    return out
}

function findTagEnd(html, start) {
    let quote = null
    for (let i = start + 1; i < html.length; i++) {
        const ch = html[i]
        if (quote) {
            if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") {
            quote = ch
        } else if (ch === ">") {
            return i
        }
    }
    return -1
}

function shortHash(text) {
    return createHash("sha256").update(text).digest("hex").slice(0, 8)
}

export async function optimizeHomeBuild(distDir) {
    const indexPath = join(distDir, "index.html")
    const astroDir = join(distDir, "_astro")
    if (!existsSync(indexPath) || !existsSync(astroDir)) return

    let html = await readFile(indexPath, "utf8")
    const headEnd = html.indexOf("</head>")
    if (headEnd < 0) return

    // 1. Split blocking homepage stylesheets into one critical stylesheet + async below-fold stylesheet
    const head = html.slice(0, headEnd)
    const sheetTags = [...head.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)]
        .map((match) => ({
            tag: match[0],
            href: /\bhref="(\/_astro\/[^"]+\.css)"/i.exec(match[0])?.[1] ?? null,
        }))
        .filter((item) => item.href !== null)

    let criticalHref = null
    if (sheetTags.length > 0) {
        const cssParts = await Promise.all(
            sheetTags.map((item) => readFile(join(distDir, item.href.slice(1)), "utf8")),
        )
        const { critical: aboveFold, rest } = splitHomepageCss(cssParts.join("\n"), html)
        const critical = `${aboveFold}html[data-landing] :is(.night,.site-footer){display:none}`
        const criticalFile = `home-critical.${shortHash(critical)}.css`
        criticalHref = `/_astro/${criticalFile}`
        await writeFile(join(astroDir, criticalFile), critical)

        let replacement = `<link rel="stylesheet" href="${criticalHref}">`
        let restNoscript = ""
        if (rest.length > 0) {
            const restFile = `home-rest.${shortHash(rest)}.css`
            const restHref = `/_astro/${restFile}`
            await writeFile(join(astroDir, restFile), rest)
            // What lies below the hero stays out of the page until its stylesheet is here (data-landing). Drawn without it first, it would
            // hold up the hero, be laid out twice and start a transition on everything the stylesheet then changes. The stylesheet waits
            // for the first frame even when it is here sooner. The timer is for a tab in the background, which draws no frames
            const landed = "delete document.documentElement.dataset.landing"
            const afterFirstFrame =
                `this.onload=()=>{${landed}};const s=()=>{if(this.rel!='stylesheet')this.rel='stylesheet'};` +
                "requestAnimationFrame(()=>requestAnimationFrame(s));setTimeout(s,1000)"
            // The stacked hero stops at 255vw. Taller viewports already show the next sections at first paint.
            replacement +=
                `<link rel="preload" href="${restHref}" as="style" fetchpriority="low" onload="${afterFirstFrame}" onerror="${landed}">` +
                `<script>{const tall=matchMedia("(max-aspect-ratio:20/51)").matches;` +
                `if(tall||location.hash.length>1||window.scrollY>0||/reload|back/.test(performance.getEntriesByType?.("navigation")?.[0]?.type)){` +
                `const l=document.currentScript?.previousElementSibling;if(l){if(tall)l.setAttribute("blocking","render");l.fetchPriority="high";l.onload=null;l.rel="stylesheet"}}else document.documentElement.dataset.landing=""}</script>`
            restNoscript = `<noscript><link rel="stylesheet" href="${restHref}"></noscript>`
        }

        let replacedFirst = false
        for (const item of sheetTags) {
            if (!replacedFirst) {
                html = html.replace(item.tag, replacement)
                replacedFirst = true
            } else {
                html = html.replace(item.tag, "")
            }
        }
        if (restNoscript) {
            html = html.replace(/<body\b[^>]*>/i, (bodyTag) => `${bodyTag}${restNoscript}`)
        }
    }

    // 2. Inject modulepreload hints for above-fold Hero & Header scripts (never below-fold Night/FooterSeaFloor)
    const astroFiles = await readdir(astroDir)
    const findChunk = (pattern) => astroFiles.find((name) => pattern.test(name)) ?? null
    const heroChunk = findChunk(/^Hero\.astro_astro_type_script_index_0_lang\.[^.]+\.js$/)
    const siteCoreChunk = findChunk(/^site-core\.[^.]+\.js$/)
    const preloadHelperChunk = findChunk(/^preload-helper\.[^.]+\.js$/)
    const headerChunk = findChunk(/^Header\.astro_astro_type_script_index_0_lang\.[^.]+\.js$/)
    const waterlineChunk = findChunk(/^NpmWaterline\.astro_astro_type_script_index_0_lang\.[^.]+\.js$/)
    const worldChunk = findChunk(/^world\.[^.]+\.js$/)
    const sceneGlChunk = findChunk(/^scene-gl\.[^.]+\.js$/)

    const preloadChunks = [heroChunk, siteCoreChunk, preloadHelperChunk, headerChunk, waterlineChunk].filter(Boolean)
    const lowPriorityChunks = []
    // Modulepreload world and scene-gl (used by both Motion and Still) at low priority so mascot AVIF, Outfit font and critical CSS win slow connections first
    for (const candidate of [worldChunk, sceneGlChunk]) {
        if (!candidate) continue
        const info = await stat(join(astroDir, candidate))
        if (info.size < 200_000) lowPriorityChunks.push(candidate)
    }

    const existingPreloads = new Set(
        [...html.matchAll(/<link\b[^>]*rel="modulepreload"[^>]*href="([^"]+)"/gi)].map((m) => m[1]),
    )
    const modulePreloadTags = [
        ...preloadChunks
            .map((file) => `/_astro/${file}`)
            .filter((href) => !existingPreloads.has(href))
            .map((href) => `<link rel="modulepreload" href="${href}">`),
        ...lowPriorityChunks
            .map((file) => `/_astro/${file}`)
            .filter((href) => !existingPreloads.has(href))
            .map((href) => `<link rel="modulepreload" fetchpriority="low" href="${href}">`),
    ].join("")
    // The hero's script stands after its markup, so it can start there and then instead of after the whole page has arrived
    if (heroChunk) html = html.replace(`<script type="module" src="/_astro/${heroChunk}">`, `<script type="module" async src="/_astro/${heroChunk}">`)
    if (modulePreloadTags) {
        html = html.replace("</head>", `${modulePreloadTags}</head>`)
    }

    // 3. Strip authored prose HTML comments while preserving islands, scripts, styles and code
    html = stripProseHtmlComments(html)
    await writeFile(indexPath, html)

    // 4. Append Cloudflare 103 Early Hints for "/" into dist/_headers
    const headersPath = join(distDir, "_headers")
    if (existsSync(headersPath)) {
        const currentHeaders = await readFile(headersPath, "utf8")
        const outfitFont = findChunk(/^outfit-latin-wght-normal\.[^.]+\.woff2$/)
        const hints = []
        if (outfitFont) {
            hints.push(`  Link: </_astro/${outfitFont}>; rel=preload; as=font; type=font/woff2; crossorigin`)
        }
        hints.push("  Link: </fonts/jetbrains-mono.woff2>; rel=preload; as=font; type=font/woff2; crossorigin")
        if (criticalHref) hints.push(`  Link: <${criticalHref}>; rel=preload; as=style`)

        if (hints.length > 0 && !/(?:^|\n)\/\r?\n/.test(currentHeaders)) {
            const sep = currentHeaders.endsWith("\n") ? "\n" : "\n\n"
            await writeFile(headersPath, `${currentHeaders}${sep}/\n${hints.join("\n")}\n`)
        }
    }
}

export default function heroBuildOpt() {
    return {
        name: "fluxerly-hero-build-opt",
        hooks: {
            "astro:build:done": async ({ dir }) => {
                await optimizeHomeBuild(fileURLToPath(dir))
            },
        },
    }
}
