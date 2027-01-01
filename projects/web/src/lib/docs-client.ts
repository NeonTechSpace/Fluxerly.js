// The docs' small behaviors: the package manager and code language choices, copy buttons, the menu on narrow
// screens, the switch between guides and reference, the light under the pointer, the outline with its gliding mark, its
// filter and its smooth scrolling, and the sidebar's reach above the footer. How the course carries over from page to page lives in
// CourseState, which has to run before the first frame
import { reportCopyFailed } from "./copy-failed"
import { getExperience, subscribeExperience } from "./experience"
import { packageManagers, type PackageManager } from "./links"
import { restWithoutReader } from "./page-rest"

const pmKey = "fluxerly.pm.v1"
const langKey = "fluxerly.lang.v1"
type Language = "js" | "ts"

const root = document.documentElement
const still = () => getExperience() === "still"
const isManager = (value: unknown): value is PackageManager => packageManagers.some((item) => item.id === value)
// The page zoom on wide screens: positions read from the viewport are in the root's pixels, the layout's own
// pixels are smaller by this much. Cached and refreshed on resize so scroll frames avoid style reads
let cachedZoom = Number(getComputedStyle(root).getPropertyValue("--page-zoom")) || 1
const refreshZoom = () => {
    cachedZoom = Number(getComputedStyle(root).getPropertyValue("--page-zoom")) || 1
}
const pageZoom = () => cachedZoom

function store(key: string, value: string) {
    try {
        localStorage.setItem(key, value)
    } catch {
        // Storage is blocked, the choice lasts for this page
    }
}

// Still, chosen or asked for by the system, on the body: the night's inline script set it before the first
// paint, this keeps it in step with the switch. The stylesheet stops every slide and drift while it is set
const applyStill = () => document.body.toggleAttribute("data-still", still())
applyStill()
subscribeExperience(applyStill)

// The head script already set the stored choices on <html>. These keep the switches and file names in step
function applyManager(pm: PackageManager) {
    if (pm === "npm") delete root.dataset.pm
    else root.dataset.pm = pm
    for (const button of document.querySelectorAll<HTMLElement>("[data-set-pm]")) button.setAttribute("aria-pressed", String(button.dataset.setPm === pm))
    for (const variant of document.querySelectorAll<HTMLElement>("[data-pm-variant]")) variant.inert = variant.dataset.pmVariant !== pm
}

function applyLanguage(lang: Language) {
    if (lang === "js") delete root.dataset.lang
    else root.dataset.lang = lang
    for (const button of document.querySelectorAll<HTMLElement>("[data-set-lang]")) button.setAttribute("aria-pressed", String(button.dataset.setLang === lang))
    for (const variant of document.querySelectorAll<HTMLElement>("[data-lang-variant]")) variant.inert = variant.dataset.langVariant !== lang
    for (const name of document.querySelectorAll<HTMLElement>("[data-example-filename]")) name.textContent = (name.textContent ?? "").replace(/\.(js|ts)$/, `.${lang}`)
}

applyManager(isManager(root.dataset.pm) ? root.dataset.pm : "npm")
applyLanguage(root.dataset.lang === "ts" ? "ts" : "js")

// A page rendered ahead of time catches up with choices made on the page before it while it waited
window.addEventListener("pagereveal", () => {
    try {
        const pm = localStorage.getItem(pmKey)
        applyManager(isManager(pm) ? pm : "npm")
        applyLanguage(localStorage.getItem(langKey) === "ts" ? "ts" : "js")
    } catch {
        // Storage is blocked, the page keeps what it opened with
    }
})

// The homepage's install chips announce their choice with the same event
window.addEventListener("fluxerly:pm", (event) => {
    const next = (event as CustomEvent).detail
    if (isManager(next)) applyManager(next)
})

// Switching changes the height of every block above, so the clicked switch stays where the reader saw it
function keepInPlace(anchor: Element, change: () => void) {
    const before = anchor.getBoundingClientRect().top
    change()
    window.scrollBy({ top: anchor.getBoundingClientRect().top - before, behavior: "instant" })
}

// A long code block's other half, in both its languages, so switching language keeps the block as it was
function setCodeOpen(frame: Element, open: boolean) {
    for (const rest of frame.querySelectorAll<HTMLElement>(".code-rest")) {
        if (open) rest.removeAttribute("hidden")
        else rest.setAttribute("hidden", "until-found")
    }
    for (const button of frame.querySelectorAll<HTMLElement>("[data-code-more]")) {
        button.setAttribute("aria-expanded", String(open))
        button.textContent = (open ? button.dataset.hide : button.dataset.show) ?? ""
    }
}

// While the site moves, the rest of a long block unrolls instead of appearing at once. Closing pulls the button up, so the page
// follows to keep it where the reader's finger is. Opening leaves the reader at the line they were on
const slidingFrames = new WeakSet<Element>()
function slideCode(frame: Element, button: HTMLElement, open: boolean) {
    if (slidingFrames.has(frame)) return
    const rests = [...frame.querySelectorAll<HTMLElement>(".code-rest")]
    const rest = rests.find((element) => element.closest("pre")?.checkVisibility({ visibilityProperty: true }))
    if (still() || !rest) {
        if (open) setCodeOpen(frame, true)
        else keepInPlace(button, () => setCodeOpen(frame, false))
        return
    }
    if (open) setCodeOpen(frame, true)
    const maxHeight = Math.max(...rests.map((element) => element.offsetHeight))
    const duration = Math.min(540, 240 + maxHeight / 6)
    const animations = rests.map((element) => {
        const ownHeight = element.offsetHeight
        return element.animate(
            { height: open ? ["0px", `${ownHeight}px`] : [`${ownHeight}px`, "0px"], overflow: ["clip", "clip"] },
            { duration, easing: "cubic-bezier(0.16, 1, 0.3, 1)", fill: "both" },
        )
    })
    const motion = animations[rests.indexOf(rest)]!
    slidingFrames.add(frame)
    if (!open) {
        button.setAttribute("aria-expanded", "false")
        let top = button.getBoundingClientRect().top
        const follow = () => {
            if (motion.playState !== "running") return
            const now = button.getBoundingClientRect().top
            if (now !== top) window.scrollBy({ top: now - top, behavior: "instant" })
            top = button.getBoundingClientRect().top
            requestAnimationFrame(follow)
        }
        requestAnimationFrame(follow)
    }
    void Promise.all(animations.map((animation) => animation.finished))
        .catch(() => {})
        .then(() => {
            slidingFrames.delete(frame)
            if (open) {
                for (const animation of animations) animation.cancel()
            } else {
                keepInPlace(button, () => {
                    setCodeOpen(frame, false)
                    for (const animation of animations) animation.cancel()
                })
            }
        })
}

// The browser's own find opened a long block's other half to show a match
document.addEventListener("beforematch", (event) => {
    const rest = event.target as Element
    if (!rest.matches(".code-rest")) return
    const frame = rest.closest(".code-frame") ?? rest.closest("pre")?.parentElement
    if (frame) setCodeOpen(frame, true)
})

// The version menu closes on a press elsewhere or Escape, like any menu
const versionMenu = document.querySelector<HTMLDetailsElement>("[data-version-menu]")
if (versionMenu) {
    document.addEventListener("click", (event) => {
        if (versionMenu.open && !versionMenu.contains(event.target as Node)) versionMenu.open = false
    })
    document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !versionMenu.open) return
        // Used up here, so the phone sheet around the menu stays open for the next press
        event.preventDefault()
        versionMenu.open = false
        versionMenu.querySelector("summary")?.focus()
    })
}

// Changing version keeps the page when that version has it, and otherwise opens that version's overview
document.addEventListener("click", (event) => {
    const control = (event.target as Element).closest<HTMLElement>("[data-docs-version]")
    if (!control || event.button !== 0) return
    if (control instanceof HTMLAnchorElement && (event.metaKey || event.ctrlKey || event.shiftKey)) return
    event.preventDefault()
    const here = import.meta.env.PUBLIC_DOCS_BASE ?? "/docs/"
    const base = control.dataset.docsVersion ?? "/docs/"
    const page = location.pathname.startsWith(here) ? location.pathname.slice(here.length) : ""
    const target = base + page
    void (async () => {
        const found = page ? await fetch(target, { method: "HEAD" }).then((response) => response.ok, () => false) : true
        location.assign(found ? target + location.hash : base)
    })()
})

// Every signature of the reference can be copied. Its button is made here, as it would add a third to the largest pages' HTML
const copyMarks =
    '<svg class="icon-copy" width="17" height="17" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z"/></svg><svg class="icon-done" width="17" height="17" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M232.49,80.49l-128,128a12,12,0,0,1-17,0l-56-56a12,12,0,1,1,17-17L96,183,215.51,63.51a12,12,0,0,1,17,17Z"/></svg>'
for (const signature of document.querySelectorAll<HTMLElement>(".ref-sig")) {
    const button = document.createElement("button")
    button.type = "button"
    button.className = "copy-button"
    button.dataset.copySignature = ""
    button.setAttribute("aria-label", "Copy Signature")
    button.innerHTML = copyMarks
    const status = document.createElement("span")
    status.className = "sr-only"
    status.setAttribute("aria-live", "polite")
    signature.append(button, status)
}

const copyResets = new WeakMap<HTMLElement, number>()

function showCopied(copy: HTMLElement) {
    const status = copy.nextElementSibling as HTMLElement | null
    copy.dataset.copied = "true"
    if (status) status.textContent = "Copied"
    window.clearTimeout(copyResets.get(copy))
    copyResets.set(
        copy,
        window.setTimeout(() => {
            delete copy.dataset.copied
            if (status) status.textContent = ""
        }, 1800),
    )
}

document.addEventListener("click", (event) => {
    const target = event.target as Element
    const pmButton = target.closest<HTMLElement>("[data-set-pm]")
    if (pmButton && isManager(pmButton.dataset.setPm)) {
        const pm = pmButton.dataset.setPm
        keepInPlace(pmButton, () => applyManager(pm))
        store(pmKey, pm)
        window.dispatchEvent(new CustomEvent("fluxerly:pm", { detail: pm }))
        return
    }
    const langButton = target.closest<HTMLElement>("[data-set-lang]")
    if (langButton) {
        const lang: Language = langButton.dataset.setLang === "ts" ? "ts" : "js"
        keepInPlace(langButton, () => applyLanguage(lang))
        store(langKey, lang)
        return
    }
    const more = target.closest<HTMLElement>("[data-code-more]")
    if (more) {
        const frame = more.closest(".code-frame") ?? more.parentElement
        if (!frame) return
        const open = more.getAttribute("aria-expanded") !== "true"
        slideCode(frame, more, open)
        return
    }
    const copyMarkdown = target.closest<HTMLElement>("[data-copy-markdown]")
    if (copyMarkdown) {
        if (copyMarkdown.dataset.copying === "true") return
        copyMarkdown.dataset.copying = "true"
        void (async () => {
            try {
                const textPromise = fetch(copyMarkdown.dataset.copyMarkdown!).then(async (response) => {
                    if (!response.ok) throw new Error(`The page's Markdown answered HTTP ${response.status}`)
                    return response.text()
                })
                if (typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function") {
                    try {
                        // The clipboard is opened in the press itself and handed the download, which is the one way Safari allows it
                        await navigator.clipboard.write([new ClipboardItem({ "text/plain": textPromise.then((text) => new Blob([text], { type: "text/plain" })) })])
                    } catch {
                        await navigator.clipboard.writeText(await textPromise)
                    }
                } else {
                    await navigator.clipboard.writeText(await textPromise)
                }
            } catch (error) {
                reportCopyFailed(error)
                return
            } finally {
                delete copyMarkdown.dataset.copying
            }
            showCopied(copyMarkdown)
        })()
        return
    }
    const signature = target.closest<HTMLElement>("[data-copy-signature]")
    if (signature) {
        // The type is there at two widths, and what is drawn is what is copied
        const text = signature.parentElement?.querySelector<HTMLElement>("code")?.innerText ?? ""
        navigator.clipboard.writeText(text.replaceAll("\u200b", "").trim()).then(() => showCopied(signature), reportCopyFailed)
        return
    }
    const copy = target.closest<HTMLElement>("[data-copy]")
    if (copy) {
        const owner = copy.closest("[data-copy-root]")
        const source = [...(owner?.querySelectorAll<HTMLElement>("[data-copy-text]") ?? [])].find((element) => element.checkVisibility({ visibilityProperty: true }))
        void (async () => {
            try {
                await navigator.clipboard.writeText(((source?.querySelector("pre") ?? source)?.textContent ?? "").trimEnd())
            } catch (error) {
                reportCopyFailed(error)
                return
            }
            showCopied(copy)
        })()
    }
})

// The sidebar is a sheet on narrow screens. src/lib/docs-sheet.js opens and closes it from the head, so its button answers
// before this module runs
const side = document.querySelector<HTMLElement>("[data-side]")
const courseScroll = document.querySelector<HTMLElement>("[data-course-scroll]")

// Guides or reference: a tab switch over the two courses. Arrow keys move between the tabs. The course that opens shows
// the current page when it holds it, otherwise its start
const tabs = [...document.querySelectorAll<HTMLButtonElement>("[data-part-tab]")]
function choosePart(tab: HTMLButtonElement) {
    const part = document.getElementById(tab.getAttribute("aria-controls") ?? "")
    if (!part || !part.hidden) return
    for (const other of tabs) {
        const selected = other === tab
        other.setAttribute("aria-selected", String(selected))
        other.tabIndex = selected ? 0 : -1
    }
    for (const panel of document.querySelectorAll<HTMLElement>(".course[data-part]")) panel.hidden = panel !== part
    if (!still()) {
        part.dataset.switched = ""
        part.addEventListener("animationend", () => delete part.dataset.switched, { once: true })
    }
    if (!courseScroll) return
    const here = part.querySelector<HTMLElement>("a[aria-current='page']")
    courseScroll.scrollTop = 0
    if (here?.checkVisibility({ visibilityProperty: true })) courseScroll.scrollTop = here.offsetTop + part.offsetTop - (courseScroll.clientHeight - here.offsetHeight) / 2
}
for (const tab of tabs) {
    tab.addEventListener("click", () => choosePart(tab))
    tab.addEventListener("keydown", (event) => {
        const at = tabs.indexOf(tab)
        const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[event.key]
        if (to === undefined) return
        event.preventDefault()
        const next = tabs[(to + tabs.length) % tabs.length]
        if (!next) return
        next.focus()
        choosePart(next)
    })
}

// Guides already opened keep a quiet bead on the rail, remembered only in this browser
const visitedKey = "fluxerly.visited.v1"
function markVisited() {
    let visited: string[] = []
    try {
        visited = JSON.parse(window.localStorage.getItem(visitedKey) ?? "[]") as string[]
        if (!visited.includes(location.pathname)) {
            visited = [...visited, location.pathname].slice(-300)
            window.localStorage.setItem(visitedKey, JSON.stringify(visited))
        }
    } catch {
        // Storage is blocked, the rail simply stays plain
    }
    for (const link of document.querySelectorAll<HTMLAnchorElement>(".course-list a")) link.toggleAttribute("data-visited", visited.includes(link.pathname))
}
markVisited()
window.addEventListener("pageshow", markVisited)

// A followed course link keeps its mark on the rail until the next page arrives, which a slow network makes visible
document.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[data-course-link]")
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (link.getAttribute("aria-current") !== "page") link.dataset.pending = ""
})
window.addEventListener("pageshow", () => {
    for (const link of document.querySelectorAll<HTMLElement>("[data-pending]")) delete link.dataset.pending
})

// An outline entry scrolls the page to its heading: smoothly while the world moves, at once in Still. The move is
// the link's own fragment navigation, so the address, the history, the linked row's mark and the keyboard's place
// all follow as they would from any link. The page's scroll behaviour decides how such a navigation scrolls, so it
// is set for the one move and cleared when the move has ended
let settleScroll = 0
document.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>("[data-outline-link], [data-fold-link]")
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const heading = document.getElementById(decodeURIComponent(link.hash.slice(1)))
    if (!heading) return
    event.preventDefault()
    const fold = link.closest<HTMLDetailsElement>(".toc-fold")
    if (fold) fold.open = false
    const smooth = !still()
    root.style.scrollBehavior = smooth ? "smooth" : "auto"
    // The same address again is not a navigation, so the heading is scrolled to directly
    if (location.hash === link.hash) heading.scrollIntoView({ behavior: smooth ? "smooth" : "instant", block: "start" })
    else location.hash = link.hash
    const settle = () => {
        window.clearTimeout(settleScroll)
        root.style.scrollBehavior = ""
    }
    window.clearTimeout(settleScroll)
    if (!smooth) settle()
    else {
        window.addEventListener("scrollend", settle, { once: true })
        settleScroll = window.setTimeout(settle, 1500)
    }
})

// The light under the pointer: One plate in the course and one in the outline glides from row to row. It takes its first row without
// a glide, so it never flies in from the row the pointer left a while ago. Touch has no pointer to follow
function glide(container: HTMLElement, rows: string) {
    const plate = document.createElement("span")
    plate.className = "glide"
    plate.setAttribute("aria-hidden", "true")
    container.append(plate)
    container.addEventListener("pointerover", (event) => {
        const row = event.pointerType === "mouse" ? (event.target as Element).closest<HTMLElement>(rows) : null
        if (!row) return
        let top = 0
        for (let node: HTMLElement | null = row; node && node !== container; node = node.offsetParent as HTMLElement | null) top += node.offsetTop
        plate.dataset.on = plate.dataset.on === undefined || still() ? "placed" : "moving"
        plate.style.transform = `translateY(${top}px)`
        plate.style.height = `${row.offsetHeight}px`
    })
    container.addEventListener("pointerleave", () => delete plate.dataset.on)
}
for (const course of document.querySelectorAll<HTMLElement>(".course")) glide(course, ".station-head, .course-list a")

// Every section of a guide can be linked to: its heading gets the mark that the reference's headings carry in their HTML
for (const heading of document.querySelectorAll<HTMLElement>(".docs-prose > :is(h2, h3)[id]")) {
    if (heading.querySelector(".ref-mark, .head-mark")) continue
    const mark = document.createElement("a")
    mark.className = "head-mark"
    mark.href = `#${heading.id}`
    mark.setAttribute("aria-label", "Link to this section")
    mark.textContent = "#"
    heading.append(mark)
}

// The outline marks the last heading that has passed under the header. At the bottom of the page the last heading is
// current, even when it cannot reach the header. The mark glides to it, and the line above it is what has been read. The
// outline scrolls on its own and keeps its current entry in view, unless the pointer is over it, when the reader is
// scrolling it themselves. Where the headings are is measured when the page is laid out anew, never while it scrolls
const outline = document.querySelector<HTMLElement>("[data-outline-root]")
const outlineList = document.querySelector<HTMLElement>("[data-outline]")
interface Entry {
    readonly link: HTMLAnchorElement
    readonly heading: HTMLElement
    // Where the heading starts on the page, in the window's pixels
    top: number
    // Where the entry stands in the outline's list, in the list's own pixels
    row: number
    height: number
}
const entriesOf = (selector: string) =>
    [...document.querySelectorAll<HTMLAnchorElement>(selector)].flatMap((link): Entry[] => {
        const heading = document.getElementById(decodeURIComponent(link.hash.slice(1)))
        return heading ? [{ link, heading, top: 0, row: 0, height: 0 }] : []
    })
const outlineEntries = entriesOf("[data-outline-link]")
const fold = document.querySelector<HTMLDetailsElement>(".toc-fold")
const foldEntries = entriesOf("[data-fold-link]")
const foldNow = document.querySelector<HTMLElement>("[data-toc-now]")
// The footer passes over the fixed course. Where it does, the course ends above it, so a focused link in it is never out of
// sight under the footer
const footer = document.querySelector<HTMLElement>(".site-footer")
let footerTop = Number.POSITIVE_INFINITY
let footerCut = 0
function cutAboveFooter() {
    if (!side) return
    const cut = Math.max(0, Math.round((window.scrollY + window.innerHeight - footerTop) / pageZoom()))
    if (cut === footerCut) return
    footerCut = cut
    side.style.setProperty("--footer-cut", `${cut}px`)
}
{
    let frame = 0
    let shown: Entry | undefined
    let visible = outlineEntries
    let held = false
    let pageEnd = 0
    const read = document.createElement("span")
    const at = document.createElement("span")
    read.className = "toc-read"
    at.className = "toc-mark"
    if (outlineList && outlineEntries.length) {
        outlineList.append(read, at)
        glide(outlineList, "a")
    }

    const schedule = () => (frame ||= requestAnimationFrame(update))
    const rowsOnScreen = () => outline?.checkVisibility() ?? false
    const measure = () => {
        const scrolled = window.scrollY
        for (const entry of outlineEntries) entry.top = entry.heading.getBoundingClientRect().top + scrolled
        footerTop = footer ? footer.getBoundingClientRect().top + scrolled : Number.POSITIVE_INFINITY
        pageEnd = root.scrollHeight - window.innerHeight
        measureRows()
    }
    const measureRows = () => {
        if (!rowsOnScreen()) return
        for (const entry of outlineEntries) {
            entry.row = (entry.link.parentElement?.offsetTop ?? 0) + entry.link.offsetTop - (entry.link.offsetParent === entry.link.parentElement ? 0 : (entry.link.parentElement?.offsetTop ?? 0))
            entry.height = entry.link.offsetHeight
        }
    }
    // A section hidden by a filter, such as an area of the endpoint map or codes page, takes both its desktop and
    // mobile outline entries with it. When zero entries remain, hide the entire On This Page wrapper cleanly
    const refresh = () => {
        visible = outlineEntries.filter(({ link, heading }) => {
            const hidden = heading.closest("[hidden]") !== null
            const item = link.closest("li") ?? link
            if (item.hidden !== hidden) item.hidden = hidden
            return !hidden
        })
        if (outline && outlineEntries.length > 0) {
            const emptyOutline = visible.length === 0
            if (outline.hidden !== emptyOutline) outline.hidden = emptyOutline
        }
        if (foldEntries.length > 0) {
            let visibleFoldCount = 0
            for (const { link, heading } of foldEntries) {
                const hidden = heading.closest("[hidden]") !== null
                const item = link.closest("li") ?? link
                if (item.hidden !== hidden) item.hidden = hidden
                if (!hidden) visibleFoldCount++
            }
            if (fold) {
                const emptyFold = visibleFoldCount === 0
                if (fold.hidden !== emptyFold) fold.hidden = emptyFold
                if (emptyFold && fold.open) fold.open = false
            }
        }
    }
    const placeMark = () => {
        if (!shown || !outlineList || !rowsOnScreen()) return
        // The mark's own box is 100 px tall, so its scale is its height in hundredths
        at.style.transform = `translateY(${shown.row + 5}px) scaleY(${Math.max(0, shown.height - 10) / 100})`
        read.style.transform = `scaleY(${(shown.row + 5) / Math.max(1, outlineList.offsetHeight)})`
    }
    const mark = () => {
        if (!visible.length) return
        const line = window.scrollY + 140
        let current = visible[0]!
        if (window.scrollY > 0 && window.scrollY >= pageEnd - 2) {
            current = visible.at(-1)!
        } else {
            let low = 0
            let high = visible.length - 1
            while (low <= high) {
                const mid = (low + high) >> 1
                if (visible[mid]!.top < line) {
                    current = visible[mid]!
                    low = mid + 1
                } else {
                    high = mid - 1
                }
            }
        }
        // The dock names the section on screen, once the reader is past the page's opening
        if (foldNow) {
            const name = window.scrollY + 140 >= visible[0]!.top ? (current.link.querySelector(".sr-only") ? `${current.link.querySelector(".sr-only")!.textContent}${current.link.lastChild?.textContent ?? ""}` : (current.link.textContent ?? "")) : ""
            if (foldNow.textContent !== name) foldNow.textContent = name
        }
        if (current === shown) return
        shown = current
        for (const entry of [...outlineEntries, ...foldEntries]) {
            if (entry.heading === current.heading) entry.link.setAttribute("aria-current", "location")
            else entry.link.removeAttribute("aria-current")
        }
        placeMark()
        if (!outline || held || outline.scrollHeight <= outline.clientHeight) return
        const top = current.row + (outlineList?.offsetTop ?? 0) - outline.scrollTop
        const bottom = top + current.height
        const shift = top < 72 ? top - 72 : bottom > outline.clientHeight - 72 ? bottom - outline.clientHeight + 72 : 0
        if (shift) outline.scrollTo({ top: outline.scrollTop + shift, behavior: still() ? "instant" : "smooth" })
    }
    const update = () => {
        frame = 0
        cutAboveFooter()
        mark()
    }
    const relaid = () => {
        measure()
        update()
        placeMark()
    }
    window.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener(
        "resize",
        () => {
            refreshZoom()
            relaid()
        },
        { passive: true },
    )
    window.addEventListener("pagereveal", () => {
        refreshZoom()
        refresh()
        relaid()
    })
    // Code that opens, a fold or a filter moves every heading below it
    const room = document.querySelector(".docs-room")
    if (room) new ResizeObserver(relaid).observe(room)
    if (outline) {
        outline.addEventListener("pointerenter", () => (held = true))
        outline.addEventListener("pointerleave", () => (held = false))
        // The mark takes its first place without a glide
        requestAnimationFrame(() => requestAnimationFrame(() => (outline.dataset.placed = "")))
    }
    if (outlineEntries.length || foldEntries.length) {
        new MutationObserver(() => {
            refresh()
            relaid()
        }).observe(document.querySelector("main") ?? document.body, { subtree: true, attributeFilter: ["hidden"] })
        refresh()
    }
    relaid()

    // A long outline narrows to the names that hold what was typed. Enter goes to the first of them and Escape brings all back
    const filter = document.querySelector<HTMLInputElement>("[data-toc-filter]")
    if (filter) {
        const narrow = () => {
            const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean)
            for (const { link } of outlineEntries) link.closest("li")?.toggleAttribute("data-filtered", !words.every((word) => (link.textContent ?? "").toLowerCase().includes(word)))
            measureRows()
            const gone = shown?.link.closest("li")?.hasAttribute("data-filtered") ?? false
            at.hidden = read.hidden = gone || words.length > 0
            if (!at.hidden) placeMark()
        }
        filter.addEventListener("input", narrow)
        filter.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault()
                if (filter.value.trim()) outlineEntries.find(({ link }) => link.checkVisibility())?.link.click()
            } else if (event.key === "Escape" && filter.value) {
                event.preventDefault()
                filter.value = ""
                narrow()
            }
        })
    }
}

// The dock's list opens at the section on screen, and closes on a press elsewhere or Escape, like any menu
if (fold) {
    fold.addEventListener("toggle", () => {
        if (!fold.open) return
        // The list can scroll once it is laid out open. While it rises that takes a few frames more, and on a slow phone longer than that
        let tries = 0
        const show = () => {
            const here = fold.open && fold.querySelector("[data-fold-link][aria-current]")
            if (!here) return
            here.scrollIntoView({ block: "center", behavior: "instant" })
            const { top } = here.getBoundingClientRect()
            if (tries++ < 2 || ((top < 0 || top > window.innerHeight) && tries < 60)) requestAnimationFrame(show)
        }
        show()
    })
    document.addEventListener("click", (event) => {
        if (fold.open && !fold.contains(event.target as Node)) fold.open = false
    })
    document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !fold.open) return
        event.preventDefault()
        fold.open = false
        fold.querySelector("summary")?.focus()
    })
}

// The water behind the words moves so slowly that nobody looks at it, but the graphics card draws every frame of it for as long as
// the page is open. So it stands still while the reader is away, such as in the editor beside it
{
    let resting: Animation[] = []
    restWithoutReader(window, {
        after: 20_000,
        pause() {
            resting = document.getAnimations().filter((animation) => animation.playState === "running" && animation.effect?.getComputedTiming().iterations === Infinity)
            for (const animation of resting) animation.pause()
        },
        resume(restedFor) {
            // One that ended meanwhile, such as when the reader chose Still in another tab, stays ended
            for (const animation of resting) if (animation.playState === "paused") animation.play()
            resting = []
            const key = "fluxerly.water.v1"
            try {
                sessionStorage.setItem(key, String((Number(sessionStorage.getItem(key)) || 0) + Math.round(restedFor)))
            } catch {
                // Storage is blocked, the water may jump a little when the next page opens
            }
        },
    })
}
