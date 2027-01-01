import { featurePages } from "../../../src/lib/links.ts"
import { foldPage } from "../lib.mjs"
import { calm, chunkScreens, paintCovers, paintedRows, routes, screenPixelArea, watchLine, wordLines } from "./runtime.mjs"

// Runs in the page. Every rule here is one a reader would notice on that screen
export function auditLayout(touch) {
    const problems = []
    let boxCache = new WeakMap()
    let styleCache = new WeakMap()
    const box = (element) => {
        let rect = boxCache.get(element)
        if (!rect) {
            rect = element.getBoundingClientRect()
            boxCache.set(element, rect)
        }
        return rect
    }
    const style = (element) => {
        let computed = styleCache.get(element)
        if (!computed) {
            computed = getComputedStyle(element)
            styleCache.set(element, computed)
        }
        return computed
    }
    const name = (element) =>
        element.className
            ?.toString?.()
            .split(" ")
            .find((part) => part && !part.startsWith("astro")) || element.tagName?.toLowerCase()
    const shown = (element) => {
        const rect = box(element)
        const computed = style(element)
        return (
            rect.width > 0 &&
            rect.height > 0 &&
            computed.visibility !== "hidden" &&
            computed.display !== "none" &&
            Number(computed.opacity) > 0.02
        )
    }
    const touching = (a, b, margin = 2) =>
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > margin &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > margin
    const width = document.documentElement.clientWidth
    const height = innerHeight
    const zoom = Number.parseFloat(style(document.body).zoom) || 1

    if (document.documentElement.scrollWidth > width + 1) {
        const wide = [...document.querySelectorAll("body *")].filter(
            (element) =>
                shown(element) &&
                box(element).right > width + 1 &&
                !element.closest("svg,canvas,.depth,.near,.motes,.field,.rays,.nebula,pre,table,.docs-night"),
        )
        problems.push(`page scrolls sideways: ${wide.slice(0, 3).map(name).join(",") || "unknown"}`)
    }

    // Let the article set a single width for introductions, guide paragraphs and API summaries
    const article = document.querySelector(".docs-article")
    if (article) {
        for (const selector of [".docs-lead", ".docs-prose > p", ".ref > .ref-group > .ref-summary > p"]) {
            const paragraph = article.querySelector(selector)
            if (paragraph && shown(paragraph) && box(paragraph).width < box(article).width - 1)
                problems.push(`text stops short of the article's edge: ${selector}`)
        }
    }

    // The signal line never passes through a far body
    const thread = document.querySelector("[data-thread] path[d^='M']")
    if (thread) {
        // Where each sits on the page, since its plane is far from there at the top of the page
        const bodies = [...document.querySelectorAll(".far:not([data-clear])")].filter(shown).map((element) => {
            const holder = box(element.offsetParent)
            const top = holder.top + element.offsetTop * zoom
            return { left: box(element).left, right: box(element).right, top, bottom: top + box(element).height }
        })
        const origin = box(thread.ownerSVGElement)
        const length = thread.getTotalLength()
        for (let along = 0; along < length && bodies.length; along += 24) {
            const point = thread.getPointAtLength(along)
            const x = origin.left + point.x * zoom
            const y = origin.top + point.y * zoom
            if (bodies.some((body) => x > body.left && x < body.right && y > body.top && y < body.bottom)) {
                problems.push("the signal line passes through a far body")
                break
            }
        }
    }

    const scrollsItself = (element) => {
        for (let parent = element; parent && parent !== document.body; parent = parent.parentElement) {
            if (["auto", "scroll", "hidden", "clip"].includes(style(parent).overflowX)) return true
        }
        return false
    }
    const scrollsHorizontally = (element) => {
        for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
            if (["auto", "scroll"].includes(style(parent).overflowX) && parent.scrollWidth > parent.clientWidth + 1) {
                const parentRect = box(parent)
                if (parentRect.left >= -1 && parentRect.right <= width + 1) return true
            }
        }
        return false
    }
    for (const element of document.querySelectorAll("h1,h2,h3,h4,p,li,a,button,summary,label,td,th,dt,dd,figcaption")) {
        if (
            !shown(element) ||
            !element.textContent?.trim() ||
            element.closest(".skip-link,.sr-only,[aria-hidden=true]")
        )
            continue
        const rect = box(element)
        if ((rect.right > width + 1 || rect.left < -1) && !scrollsItself(element))
            problems.push(`text past the edge: ${name(element)}`)
    }
    // Interactive controls clipped by an ancestor's overflow-x: hidden still get cut off on screen
    for (const element of document.querySelectorAll("a,button,summary,input,select,[role=tab]")) {
        if (!shown(element) || element.closest(".skip-link,.sr-only,[aria-hidden=true],[inert],[hidden]")) continue
        const rect = box(element)
        if ((rect.left < -1 || rect.right > width + 1) && !scrollsHorizontally(element))
            problems.push(`control clipped at viewport edge: ${name(element)}`)
    }

    const header = document.querySelector("header")
    if (header && shown(header)) {
        const controls = [...header.querySelectorAll("a,button")].filter(
            (element) => shown(element) && !element.closest(".mode-tip,.panel"),
        )
        controls.forEach((control, index) => {
            const rect = box(control)
            if (rect.right > width + 1 || rect.left < -1) problems.push(`header control off screen: ${name(control)}`)
            for (const other of controls.slice(index + 1)) {
                if (!control.contains(other) && !other.contains(control) && touching(rect, box(other)))
                    problems.push(`header controls collide: ${name(control)}, ${name(other)}`)
            }
        })
    }

    const hero = document.querySelector("[data-hero]")
    if (hero && header) {
        const heroBox = box(hero)
        const title = box(hero.querySelector(".wordmark"))
        const controls = [...hero.querySelectorAll(".control")].map(box)
        const npm = box(hero.querySelector("[data-waterline]"))
        const mascot = box(hero.querySelector("[data-mascot]"))
        const words = [
            title,
            ...[".tagline", ".subline"]
                .map((selector) => hero.querySelector(selector))
                .filter((element) => element && shown(element))
                .map(box),
            ...controls,
            npm,
        ]
        const lowest = Math.max(...controls.map((control) => control.bottom))
        if (title.top < box(header).bottom - 6) problems.push("hero: title under the header")
        if (mascot.top < box(header).bottom - 34) problems.push("hero: hat under the header")
        const coin = hero.querySelector("[data-waterline] .coin")
        if (lowest > (shown(coin) ? box(coin) : npm).top - 4 && npm.left < controls[0].right)
            problems.push("hero: buttons touch the npm row")
        if (words.some((rect) => touching(mascot, rect, 8))) problems.push("hero: mascot over the words")
        if (lowest > height) problems.push("hero: buttons below the first screen")
        if (controls.some((control) => control.left < -1 || control.right > width + 1))
            problems.push("hero: buttons cut off")
        if (npm.bottom > height + 1) problems.push("hero: npm row below the first screen")
        if (mascot.right > width + 1 || mascot.left < -1 || mascot.bottom > Math.max(heroBox.bottom, height) + 1)
            problems.push("hero: mascot cut off")
        if (heroBox.height < height - 2) problems.push("hero: shorter than the screen")
    }

    for (const intro of document.querySelectorAll(".split > .intro")) {
        if (!shown(intro) || style(intro).position !== "sticky") continue
        if (box(intro).height / zoom + (Number.parseFloat(style(intro).top) || 0) > height / zoom)
            problems.push("pinned heading taller than the screen")
    }

    for (const figure of document.querySelectorAll("section figure.companion")) {
        if (!shown(figure)) continue
        const image = box(figure.querySelector("img"))
        const section = figure.closest("section")
        // An opening's object is read by its paint, every other icon by its whole square
        const painted = figure.closest(".opening") && window.__paintedRows?.[figure.querySelector("img").getAttribute("src").split("/").at(-1).replace("-640.webp", "")]
        const covers = painted ? (line) => window.__paintCovers(painted, image, line, 6) : (line) => touching(image, line, 6)
        for (const text of section.querySelectorAll("h1,h2,h3,p,li,a")) {
            if (figure.contains(text) || text.contains(figure) || !shown(text)) continue
            const range = document.createRange()
            range.selectNodeContents(text)
            if ([...(painted ? window.__wordLines(text) : range.getClientRects())].some((line) => line.width > 2 && covers(line)))
                problems.push(`icon over text: ${section.id || name(section)}`)
        }
    }

    // The next page's object stands beside its title and over none of the ways onward
    for (const object of document.querySelectorAll(".onward .next-object picture img")) {
        const painted = window.__paintedRows?.[object.getAttribute("src").split("/").at(-1).replace("-640.webp", "")]
        for (const text of object.closest("section").querySelectorAll("h2,.next-title")) {
            if (painted && shown(text) && window.__wordLines(text).some((line) => line.width > 2 && window.__paintCovers(painted, box(object), line, 6)))
                problems.push(`the next page's object over text: ${text.textContent.trim().slice(0, 24)}`)
        }
    }

    // Text keeps clear of its box's top and bottom edges, however many lines it wraps to: a box of its own, such as a command chip,
    // button or pill, by 6 px, and a chip inside running text by 2 px. Only the text counts, not the buttons beside it
    const textRects = (element) => {
        const rects = []
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
        const range = document.createRange()
        while (walker.nextNode()) {
            if (!walker.currentNode.textContent.trim() || walker.currentNode.parentElement.closest(".sr-only")) continue
            range.selectNodeContents(walker.currentNode)
            rects.push(...[...range.getClientRects()].filter((rect) => rect.width > 0.5))
        }
        return rects
    }
    // A box's own text counts even when it escapes the box. A chip of inline code wraps, so only its first line's text counts
    const clearOfEdges = (element, edge, need, firstLineOnly = false) => {
        const inside = textRects(element).filter(
            (rect) => !firstLineOnly || (rect.top >= edge.top - 1 && rect.bottom <= edge.bottom + 1),
        )
        if (!inside.length) return
        const room = Math.min(
            Math.min(...inside.map((rect) => rect.top)) - edge.top,
            edge.bottom - Math.max(...inside.map((rect) => rect.bottom)),
        )
        if (room < need * zoom - 0.05)
            problems.push(`text ${Math.round(room * 10) / 10} px from its box's edge: ${name(element)}`)
    }
    for (const element of document.querySelectorAll(
        "[data-waterline] .chip-wrap > .chip, .cmd-chip, .control:not(.mark), [data-menu] .option, .fr-tab[aria-selected=true], .pager-link, .side-open, .code-more",
    )) {
        if (shown(element)) clearOfEdges(element, box(element), 6)
    }
    // The pager's arrow keeps clear room from its label rather than sitting flush against it when styled as a box
    for (const link of document.querySelectorAll(".pager-link")) {
        const dir = link.querySelector(".pager-dir")
        if (!dir || !shown(dir)) continue
        const label = textRects(dir)[0]
        if (!label) continue
        const next = link.classList.contains("next")
        const arrowWidth = parseFloat(getComputedStyle(dir, next ? "::after" : "::before").width)
        if (!Number.isFinite(arrowWidth) || arrowWidth <= 0) continue
        const gap = next
            ? box(dir).right - label.right - arrowWidth * zoom
            : label.left - box(dir).left - arrowWidth * zoom
        if (gap < 4 * zoom)
            problems.push(`pager arrow ${Math.round((gap / zoom) * 10) / 10} px from its label: ${name(link)}`)
    }
    for (const element of document.querySelectorAll(
        ".docs-prose :is(p, li) > code, .docs-prose a.peek > code, .inline-code, a.peek-level",
    )) {
        if (shown(element) && element.getClientRects().length)
            clearOfEdges(element, element.getClientRects()[0], 2, true)
    }

    const title = document.querySelector(".docs-title")
    if (title && scrollY === 0) {
        if (header && box(title).top < box(header).bottom - 8) problems.push("docs: title under the header")
        if (box(title).top > height * 0.75) problems.push("docs: title low on the first screen")
    }
    // The docs stand in the header's frame: The sidebar starts under the wordmark, and the outline ends under the header's last control
    const side = document.querySelector(".docs-side")
    if (
        header &&
        side &&
        style(side).position === "fixed" &&
        style(side).visibility !== "hidden" &&
        box(side).width > 0
    ) {
        if (Math.abs(box(side).left - box(header.querySelector(".home")).left) > 2)
            problems.push("docs: the sidebar doesn't line up with the wordmark")
        const outline = document.querySelector(".docs-outline")
        const controls = [...header.querySelectorAll(".nav > *")].filter((element) => box(element).width > 0)
        if (
            outline &&
            box(outline).width > 0 &&
            controls.length &&
            Math.abs(box(outline).right - box(controls.at(-1)).right) > 2
        )
            problems.push("docs: the outline doesn't line up with the header's last control")
    }
    // A title that wraps has nearly the whole column. Beside the page's icon on a phone it broke into three short lines
    if (title && shown(title)) {
        const lines = document.createRange()
        lines.selectNodeContents(title)
        const wraps = new Set([...lines.getClientRects()].map((rect) => Math.round(rect.top))).size > 1
        if (wraps && box(title).width < box(title.parentElement).width * 0.8)
            problems.push("docs: a wrapping title shares its lines with the icon")
    }
    // A comma, period or closing bracket never starts a line: It stays with the code, link or other inline element before it. An
    // inline block of code let it wrap alone. Only text right after an element can, since text alone never breaks before them
    {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
        const stranded = []
        while (walker.nextNode() && stranded.length < 3) {
            const text = walker.currentNode
            const before = text.previousSibling
            if (
                !(before instanceof Element) ||
                !/^[.,;:!?)\]]/.test(text.data) ||
                !text.parentElement.closest(".docs-prose, .ref") ||
                !shown(text.parentElement)
            )
                continue
            if (before.tagName === "BR" || !style(before).display.startsWith("inline")) continue
            const last = [...before.getClientRects()].filter((rect) => rect.width > 0).at(-1)
            const range = document.createRange()
            range.setStart(text, 0)
            range.setEnd(text, 1)
            const mark = range.getClientRects()[0]
            if (last && mark && mark.top >= last.bottom - 2)
                stranded.push(`${before.textContent.slice(-30)}${text.data.slice(0, 10)}`)
        }
        for (const line of stranded) problems.push(`a line starts with punctuation: ${line}`)
    }
    // A name in On This Page breaks only between its parts, before a dot or after a slash. A part breaks inside, at a camelCase hump,
    // only when it is wider than the line, and the outline is wide enough for a part as long as AttachmentDownloadOptions
    {
        const fullRange = document.createRange()
        const charRange = document.createRange()
        for (const link of document.querySelectorAll(".docs-outline .toc-list a")) {
            if (!shown(link) || /\s/.test(link.textContent.trim())) continue
            // Fast-path: a link whose non-empty client rects sit on one line cannot wrap inside a word
            fullRange.selectNodeContents(link)
            if (
                new Set(
                    [...fullRange.getClientRects()]
                        .filter((rect) => rect.width > 0)
                        .map((rect) => Math.round(rect.top)),
                ).size <= 1
            ) {
                continue
            }
            const characters = []
            const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT)
            while (walker.nextNode()) {
                for (let index = 0; index < walker.currentNode.length; index++) {
                    charRange.setStart(walker.currentNode, index)
                    charRange.setEnd(walker.currentNode, index + 1)
                    const rect = charRange.getClientRects()[0]
                    if (rect) characters.push({ character: walker.currentNode.data[index], top: rect.top })
                }
            }
            const text = characters.map((entry) => entry.character).join("")
            for (let index = 1; index < characters.length; index++) {
                if (
                    characters[index].top <= characters[index - 1].top + 2 ||
                    characters[index].character === "." ||
                    /[/(,]/.test(characters[index - 1].character)
                )
                    continue
                const part =
                    text
                        .slice(0, index)
                        .split(/(?=\.)|(?<=[/(,])/)
                        .at(-1) + text.slice(index).split(/(?=\.)|(?<=[/(,])/)[0]
                const measure = document.createElement("span")
                measure.style.cssText = "position: absolute; white-space: nowrap"
                measure.textContent = part
                link.append(measure)
                const partWidth = measure.getBoundingClientRect().width / zoom
                measure.remove()
                // Clear memoized geometry and styles after mutating the DOM with a temporary measurement span
                boxCache = new WeakMap()
                styleCache = new WeakMap()
                const computed = style(link)
                const line =
                    box(link).width / zoom -
                    Number.parseFloat(computed.paddingLeft) -
                    Number.parseFloat(computed.paddingRight)
                if (partWidth <= Math.max(line, 224)) problems.push(`docs: ${part} breaks inside in On This Page`)
                break
            }
        }
    }

    for (const element of document.querySelectorAll("main *, header *, footer *")) {
        if (
            ![...element.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim()) ||
            !shown(element) ||
            element.closest("svg,.station,.log,[aria-hidden=true],.sr-only")
        )
            continue
        if (Number.parseFloat(style(element).fontSize) < 14.5) problems.push(`text under 15 px: ${name(element)}`)
    }

    if (touch) {
        for (const element of document.querySelectorAll(
            "a,button,summary,select,input:not([type=radio]):not([type=checkbox]),[role=tab],label:has(input)",
        )) {
            if (
                !shown(element) ||
                element.closest(
                    ".skip-link,[hidden],p,.docs-prose li,.docs-prose td,.answer p,.peek-card,figcaption,.lead,.text,.caption,.more",
                )
            )
                continue
            if (style(element).display === "inline" || element.matches(".peek,.entry-mark,.ref-mark,[class*=mark]"))
                continue
            const rect = box(element)
            let targetWidth = rect.width
            let targetHeight = rect.height
            for (const pseudo of ["::before", "::after"]) {
                const layer = getComputedStyle(element, pseudo)
                if (layer.content === "none" || layer.position !== "absolute") continue
                const outside = (value) => Math.max(0, -(Number.parseFloat(value) || 0))
                targetHeight = Math.max(targetHeight, rect.height + outside(layer.top) + outside(layer.bottom))
                targetWidth = Math.max(targetWidth, rect.width + outside(layer.left) + outside(layer.right))
            }
            if (targetHeight < 43.5 || targetWidth < 24)
                problems.push(`touch target small: ${name(element.parentElement)} > ${name(element)}`)
        }
    }
    return [...new Set(problems)]
}

// Runs in the page of a folded screen. A fold down the screen runs through the whole page, so no words, controls or pictures of any
// section may cross it. A fold across it is only passed by what scrolls, so there the first screens count: The hero and the
// Playground's two views
export function auditFold({ runs, at, mask }) {
    const problems = new Set()
    const band = { from: at - 3, to: at + mask + 3 }
    const crosses = (rect) => (runs === "down" ? rect.left < band.from && rect.right > band.to : rect.top < band.from && rect.bottom > band.to) || (mask > 0 && (runs === "down" ? rect.left < band.to - 3 && rect.right > band.from + 3 : rect.top < band.to - 3 && rect.bottom > band.from + 3))
    const named = (element) => `${element.closest("section, header, footer, aside, main")?.id || element.closest("section, header, footer, aside, main")?.className?.toString().split(" ")[0] || "page"}: ${element.textContent.trim().slice(0, 30) || element.className?.toString().split(" ")[0] || element.tagName.toLowerCase()}`
    const shown = (element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !element.closest(".skip-link, .sr-only, [aria-hidden=true], [inert]")
    if (runs === "across") {
        for (const element of document.querySelectorAll("[data-hero] :is(h1, .tagline, .subline, .control, .coin, .chip, [data-mascot]), .pg-split > .pg-pane")) {
            if (element.checkVisibility({ visibilityProperty: true }) && crosses(element.getBoundingClientRect())) problems.add(`lies on the fold: ${named(element)}`)
        }
        return [...problems]
    }
    // What runs out of its own box, such as a long line of code, is cut there and never reaches the fold
    const within = (rect, element) => {
        const cut = element.closest("pre, .code, .cm-scroller, .pg-editor-pane, .crumbs")?.getBoundingClientRect()
        return cut ? { left: Math.max(rect.left, cut.left), right: Math.min(rect.right, cut.right), top: rect.top, bottom: rect.bottom } : rect
    }
    const range = document.createRange()
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
        const element = walker.currentNode.parentElement
        if (!walker.currentNode.data.trim() || !element || !shown(element)) continue
        range.selectNodeContents(walker.currentNode)
        if ([...range.getClientRects()].some((rect) => rect.width > 2 && crosses(within(rect, element)))) problems.add(`words on the fold: ${named(element)}`)
    }
    for (const element of document.querySelectorAll("button, input, select, .control, .cmd-chip, .companion .whole, [data-mascot], .code-panel, .code-frame, .pg-pane")) {
        if ((element.matches("[data-mascot]") || shown(element)) && crosses(element.getBoundingClientRect())) problems.add(`lies on the fold: ${named(element)}`)
    }
    return [...problems]
}

// Opening a phone in the middle of a page lays it out again in columns, and closing it stacks them. The reader stays on the same words
// and the page never loads again. In both modes, since pinned columns only exist while things move
async function checkPlaceKept(ctx, route, mode) {
    const { context, page } = await ctx.openPage({ width: 344, height: 882, touch: true }, mode, { webgl: false, blankImages: true })
    const where = `opening and closing a foldable ${mode} ${route}`
    try {
        await page.goto(ctx.site.url + route, { waitUntil: "load" })
        await page.evaluate(() => document.fonts.ready.then(() => {}))
        await page.waitForFunction(() => !document.querySelector("astro-island[ssr]:not([client=visible])"), null, { timeout: 30000 })
        for (const share of [0.32, 0.55, 0.78]) {
            await page.evaluate((share) => window.scrollTo({ top: document.documentElement.scrollHeight * share, behavior: "instant" }), share)
            // The place is noted once the page has come to rest
            await page.waitForTimeout(700)
            await page.evaluate(() => {
                const middle = innerHeight * 0.45
                const words = [...document.querySelectorAll("main :is(h2, h3, p, li)")].filter((element) => element.checkVisibility({ visibilityProperty: true }) && element.textContent.trim().length > 8 && element.getBoundingClientRect().top > 60 && element.getBoundingClientRect().top < innerHeight * 0.8 && !element.closest("[aria-hidden=true], [inert], .docs-side"))
                window.readerAt = words.sort((a, b) => Math.abs(a.getBoundingClientRect().top - middle) - Math.abs(b.getBoundingClientRect().top - middle))[0]
                window.readerFrom = window.readerAt?.getBoundingClientRect().top
            })
            if (!(await page.evaluate(() => Boolean(window.readerAt)))) continue
            for (const [width, height] of [[690, 829], [344, 882]]) {
                await page.setViewportSize({ width, height })
                await page.waitForTimeout(700)
                const { top, bottom, from, words } = await page.evaluate(() => {
                    const { top, bottom } = window.readerAt.getBoundingClientRect()
                    return { top, bottom, from: window.readerFrom, words: window.readerAt.textContent.trim().slice(0, 30) }
                })
                // What the reader was on is still on the screen when the phone is open, and exactly where it was once it is closed
                if (width > 344 ? bottom < 0 || top > height : Math.abs(top - from) > 40) ctx.report(`the reader's place moved: ${JSON.stringify(words)} from ${Math.round(from)} to ${Math.round(top)} at ${width}x${height}`, where)
            }
        }
    } finally {
        await context.close()
    }
}

const demoRoutes = featurePages.map(({ slug }) => `/${slug}/`)
const isDemoScreen = (screen) => screen.name === "phone-390" || screen.name === "desktop-1920"

async function checkFeatureDemo(page, touch) {
    if (!touch) {
        await page.evaluate(() => document.querySelector(".feature-demo input[type=radio]:checked")?.focus())
        await page.keyboard.press("ArrowRight")
    }

    // Click through the labels in one browser call. The results share a grid cell, so size alone can't tell which is shown
    return page.evaluate((keyboard) => {
        const demo = document.querySelector(".feature-demo")
        if (!demo) return ["Missing feature demo"]
        const groups = [...demo.querySelectorAll("fieldset")].map((group) => [
            ...group.querySelectorAll("input[type=radio]"),
        ])
        if (groups.length !== 2 || groups.some((group) => group.length < 2 || group.length > 3))
            return ["Feature demo needs two groups of two or three choices"]
        const shown = (element) => element?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        if (groups.flat().some((input) => !shown(input.labels[0]))) return ["Feature demo has a missing or hidden choice"]

        const [first, second] = groups
        const outcomes = [...demo.querySelectorAll("[data-first][data-second]")]
        const height = demo.offsetHeight
        const problems = new Set()
        const check = (i, j) => {
            const visible = outcomes.filter(shown).map(({ dataset }) => `${dataset.first}/${dataset.second}`)
            if (!first[i].checked || !second[j].checked || demo.querySelectorAll("input:checked").length !== 2)
                problems.add(`Feature demo did not select ${i}/${j}`)
            if (visible.length !== 1 || visible[0] !== `${i}/${j}`)
                problems.add(`Feature demo expected ${i}/${j}, showed ${visible.join(", ") || "no outcome"}`)
            if (demo.offsetHeight !== height) problems.add("Feature demo changes height when switching choices")
        }
        if (keyboard && document.activeElement !== first[1])
            problems.add("ArrowRight did not move to the next demo choice")
        check(keyboard ? 1 : 0, 0)
        for (const [i, a] of first.entries()) {
            a.labels[0].click()
            for (const [j, b] of second.entries()) {
                b.labels[0].click()
                check(i, j)
            }
        }

        // Leave the page at its initial selection and scroll position for the next screen
        first[0].click()
        second[0].click()
        document.activeElement.blur()
        window.scrollTo({ top: 0, left: 0, behavior: "instant" })
        return [...problems]
    }, !touch)
}

const layoutRouteWeight = {
    "/": 5,
    "/docs/api/endpoints/": 4,
    "/docs/api/tasks/": 4,
    "/docs/codes/": 4,
    "/playground/": 3,
    "/cli/": 2,
    "/commands/": 2,
    "/effect/": 2,
    "/first-reply/": 2,
    "/docs/commands/": 2,
    "/docs/": 1,
    "/docs/api/": 1,
    "/does-not-exist/": 1,
}

function batchLayoutRoutes(covered) {
    if (covered.length === 0) return []
    const count = Math.min(4, covered.length)
    const sorted = [...covered].sort((a, b) => (layoutRouteWeight[b] ?? 2) - (layoutRouteWeight[a] ?? 2))
    const batches = Array.from({ length: count }, () => ({ routes: [], weight: 0 }))
    for (const route of sorted) {
        let pick = batches[0]
        for (const candidate of batches) {
            if (
                candidate.weight < pick.weight ||
                (candidate.weight === pick.weight && candidate.routes.length < pick.routes.length)
            ) {
                pick = candidate
            }
        }
        pick.routes.push(route)
        pick.weight += layoutRouteWeight[route] ?? 2
    }
    return batches.filter((batch) => batch.routes.length > 0)
}

// Reuse a context per batch and device-kind chunk. Pictures carry their dimensions in markup, so blank images suffice
function layoutJobs(covered, sizes) {
    const chunks = chunkScreens(sizes, 9)
    return batchLayoutRoutes(covered).flatMap((batch) =>
        chunks.map((screens) => ({
            batch: batch.routes,
            screens,
            cost: batch.weight * screens.reduce((sum, screen) => sum + screenPixelArea(screen), 0),
        })),
    )
}

// Browser layout scores ignore recent input. Compare the controls next to the choice itself
async function checkNeighbors(ctx) {
    const { context, page } = await ctx.openPage({ width: 820, height: 1180, touch: true }, "still", { webgl: false })
    const visit = async (path) => {
        await page.goto(ctx.site.url + path)
        await page.evaluate(() => document.fonts.ready.then(() => {}))
    }
    const check = async (selector, change) => {
        const boxes = () => page.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
            const box = node.getBoundingClientRect()
            const parent = node.closest(".tool, .dock")?.getBoundingClientRect()
            return [box.x - (parent?.x ?? -scrollX), box.y - (parent?.y ?? -scrollY), box.width, box.height]
        }))
        const before = await boxes()
        await change()
        const after = await boxes()
        if (!before.length || before.length !== after.length || before.some((box, i) => box.some((n, j) => Math.abs(n - after[i][j]) > 1)))
            ctx.report(`${selector} moved from ${JSON.stringify(before)} to ${JSON.stringify(after)}`, new URL(page.url()).pathname)
    }
    try {
        if (ctx.covers("/")) {
            await visit("/")
            await page.click("[data-pick]")
            await check("[data-pick], [data-waterline] [data-copy], #waterline-menu", () => page.click("#waterline-menu [data-value=pnpm]"))
        }
        if (ctx.covers("/cli/")) {
            await visit("/cli/")
            await check("#init .copy-button, #doctor", () => page.click('#try-it label:has([name=second][value="1"])'))
        }
        if (ctx.covers("/docs/api/endpoints/")) {
            await visit("/docs/api/endpoints/")
            await check(".tool-pill, .dock-search", () => page.fill("[data-ep-query]", "ban"))
            await check(".dock-search", () => page.fill("[data-ep-query]", "zzzznoresults"))
        }
        if (ctx.covers("/playground/")) {
            await visit("/playground/")
            await page.waitForSelector(".pg-try-card:enabled")
            await page.click(".pg-events-btn")
            await check(".pg-try-card, .pg-events-btn", () => page.click(".pg-fault-btn"))
            await page.click(".pg-disarm-btn")
            await check(".pg-chat-log", () => page.click(".pg-try-card"))
            await page.click(".pg-btn-share")
            // The buttons for a conversation come once the bot has answered the card
            await page.waitForSelector(".pg-replay-actions button:enabled:has-text('Replay')")
            await check(".pg-replay-secondary button, .pg-split", async () => {
                await page.click(".pg-replay-actions button:has-text('Replay')")
                await page.waitForSelector(".pg-replay-status strong")
            })
        }
    } finally {
        await context.close()
    }
}

export function registerLayoutPart(ctx) {
    const { sizes, folded, covers, report, inParallel, part, openPage } = ctx
    const extraRoutes = demoRoutes.filter((route) => !routes.includes(route))

    part("layout", [...routes, ...extraRoutes], async () => {
        // Every feature page has an opening, a model and a step layout of its own, so each one is read on every screen
        const jobs = [
            ...layoutJobs(routes.filter(covers), sizes),
            ...layoutJobs(extraRoutes.filter(covers), sizes),
        ].sort((a, b) => b.cost - a.cost)
        const painted = await paintedRows()
        const audits = async (page) => {
            await page.addInitScript({ content: `window.__paintedRows = ${JSON.stringify(painted)}; window.__paintCovers = ${paintCovers.toString()}; window.__wordLines = ${wordLines.toString()}` })
            await page.addInitScript(watchLine)
            await page.addInitScript({ content: `window.__auditLayout = ${auditLayout.toString()}` })
        }
        const foldedJobs = folded.flatMap((screen) =>
            batchLayoutRoutes([...routes, ...extraRoutes].filter(covers)).map((batch) => ({ screen, batch: batch.routes })),
        )
        const placeJobs = sizes.some((screen) => screen.name.startsWith("fold-"))
            ? ["/", "/commands/", "/docs/commands/"].filter(covers).flatMap((route) => [[route, "still"], [route, "immersive"]])
            : []
        const flat = inParallel(jobs, async ({ batch, screens }) => {
            const { context, page } = await openPage(screens[0], "still", { webgl: false, blankImages: true })
            try {
                await audits(page)
                for (let routeIndex = 0; routeIndex < batch.length; routeIndex++) {
                    const route = batch[routeIndex]
                    if (routeIndex > 0)
                        await page.setViewportSize({ width: screens[0].width, height: screens[0].height })
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await page.evaluate(() => {
                        window.scrollTo({ top: 0, left: 0, behavior: "instant" })
                        return document.fonts.ready.then(() => {})
                    })
                    await page.waitForFunction(
                        () => !document.querySelector("astro-island[ssr]:not([client=visible])"),
                        null,
                        { timeout: 30000 },
                    )
                    for (let screenIndex = 0; screenIndex < screens.length; screenIndex++) {
                        const screen = screens[screenIndex]
                        if (screenIndex > 0) await page.setViewportSize({ width: screen.width, height: screen.height })
                        const problems = await page.evaluate(async (touch) => {
                            await new Promise((done) =>
                                requestAnimationFrame(() => requestAnimationFrame(() => done())),
                            )
                            const timed = document.documentElement
                                .getAnimations({ subtree: true })
                                .filter(
                                    (animation) =>
                                        animation.playState === "running" &&
                                        animation.timeline instanceof DocumentTimeline &&
                                        animation.effect?.getTiming().iterations !== Infinity,
                                )
                            if (timed.length) await Promise.allSettled(timed.map((animation) => animation.finished))
                            const deadline = performance.now() + 30000
                            while (window.lineDue && performance.now() < deadline) {
                                await new Promise((done) => requestAnimationFrame(done))
                            }
                            if (window.lineDue) throw new Error("Timed out waiting for signal line rebuild")
                            return window.__auditLayout(touch)
                        }, Boolean(screen.touch))
                        if (isDemoScreen(screen) && demoRoutes.includes(route))
                            problems.push(...(await checkFeatureDemo(page, screen.touch)))
                        for (const problem of problems) report(problem, `${screen.name} ${route}`)
                    }
                }
            } finally {
                await context.close()
            }
        })
        // A folded screen keeps one page for all its routes, since a new size through Playwright would flatten it
        const bent = inParallel(foldedJobs, async ({ screen, batch }) => {
            const { context, page } = await openPage(screen, "still", { webgl: false, blankImages: true })
            try {
                await audits(page)
                await page.addInitScript({ content: `window.__auditFold = ${auditFold.toString()}` })
                await foldPage(page, screen)
                for (const route of batch) {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await page.evaluate(() => document.fonts.ready.then(() => {}))
                    await page.waitForFunction(() => !document.querySelector("astro-island[ssr]:not([client=visible])"), null, { timeout: 30000 })
                    await page.waitForFunction(() => !window.lineDue, null, { timeout: 30000 })
                    await calm(page)
                    const known = await page.evaluate((runs) => matchMedia(runs === "down" ? "(horizontal-viewport-segments: 2)" : "(vertical-viewport-segments: 2)").matches, screen.fold.runs)
                    if (!known) report("the browser didn't report the fold", `${screen.name} ${route}`)
                    const problems = await page.evaluate((fold) => [...window.__auditLayout(true), ...window.__auditFold(fold)], screen.fold)
                    if (route === "/" && screen.fold.runs === "down") {
                        await page.locator("#nf-tab-ticket").click()
                        const link = page.locator("#nf-ticket .ticket-sample")
                        const fits = await link.evaluate((node) => {
                            const text = document.createRange()
                            text.selectNodeContents(node)
                            return text.getClientRects().length === 1 && node.scrollWidth <= node.clientWidth
                        })
                        if (!fits)
                            problems.push("The ticket link does not fit on the channel side of the fold")
                    }
                    for (const problem of problems) report(problem, `${screen.name} ${route}`)
                }
            } finally {
                await context.close()
            }
        })
        const kept = inParallel(placeJobs, ([route, mode]) => checkPlaceKept(ctx, route, mode))
        await Promise.all([flat, bent, kept, inParallel([ctx], checkNeighbors)])
    })
}
