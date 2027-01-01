// The sidebar is a sheet on narrow screens and on the start page, opened from the Docs menu button, and search a dialog. Docs.astro runs this in the head and it listens
// on the document, so the button answers from the first frame it is drawn in. In docs-client.ts, a module that runs once the
// whole page is parsed, a tap on the drawn button did nothing for most of a second on the changelog on a phone
//
// While the sheet is open, the page behind it is out of reach, so keyboard focus stays in the sheet. The scrim behind it still
// takes a tap to close it. Search opens its dialog from inside the sheet, so it keeps working

{
    // The page's root carries data-side-open too while the sheet is open, so the button is looked for as a button
    const root = document.documentElement
    let behindSheet = []
    let openedBy
    const holdPageBehindSheet = (sheet, hold) => {
        for (const element of behindSheet) element.removeAttribute("inert")
        behindSheet = []
        if (!hold) return
        for (let at = sheet; at.parentElement && at !== document.body; at = at.parentElement) {
            behindSheet.push(...[...at.parentElement.children].filter((other) => other !== at && !other.hasAttribute("inert") && !other.hasAttribute("data-side-close")))
        }
        for (const element of behindSheet) element.setAttribute("inert", "")
    }
    const setSide = (open) => {
        const side = document.querySelector("[data-side]")
        const opener = document.querySelector("button[data-side-open]")
        if (!side || !opener) return
        side.toggleAttribute("data-open", open)
        root.toggleAttribute("data-side-open", open)
        opener.setAttribute("aria-expanded", String(open))
        holdPageBehindSheet(side, open)
        if (open) (document.querySelector(".course[data-part]:not([hidden]) a[aria-current='page']") ?? side.querySelector("input, button"))?.focus({ preventScroll: true })
        else (openedBy?.isConnected ? openedBy : opener).focus()
    }
    // Search opens in the same frame it is asked for. Its dialog is part of the page's HTML, so before its script has run the plain
    // dialog opens and takes the typing, and DocsSearch.tsx picks both up. data-ready says that it has taken over
    const openSearch = (query = "") => {
        const dialog = document.querySelector("dialog.search-dialog")
        if (!dialog) return
        if (dialog.hasAttribute("data-ready")) {
            dispatchEvent(new CustomEvent("fluxerly:search", { detail: query }))
            return
        }
        const field = dialog.querySelector("input")
        if (field && query) field.value = query
        if (!dialog.open) dialog.showModal()
        field?.focus()
    }
    document.addEventListener("click", (event) => {
        if (!(event.target instanceof Element)) return
        const asked = event.target.closest("[data-search-open], .search-open")
        const menu = event.target.closest("button[data-side-open]")
        if (menu) {
            openedBy = menu
            setSide(true)
        }
        else if (event.target.closest("[data-side-close]")) setSide(false)
        else if (asked && (asked.matches("[data-search-open]") || !document.querySelector("dialog.search-dialog[data-ready]"))) openSearch(asked.getAttribute("data-search-open") ?? "")
    })
    // Ctrl K or a slash, as readers know them from other docs. A slash typed into a field stays a slash
    document.addEventListener("keydown", (event) => {
        if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return
        const typing = event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")
        const slash = event.key === "/" && !typing && !event.ctrlKey && !event.metaKey && !event.altKey
        const shortcut = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog.search-dialog[data-ready]")
        if (!slash && !shortcut) return
        event.preventDefault()
        openSearch()
    })
    // The sheet follows a finger that pulls it down by its hold, and leaves when it is let go far enough
    document.addEventListener("pointerdown", (event) => {
        const grip = event.target instanceof Element ? event.target.closest("[data-side-grip]") : null
        const side = grip?.closest("[data-side]")
        if (!side) return
        const from = event.clientY
        let pulled = 0
        const pull = (move) => {
            pulled = Math.max(0, move.clientY - from)
            side.style.setProperty("--sheet-pull", `${pulled}px`)
        }
        const end = () => {
            removeEventListener("pointermove", pull)
            removeEventListener("pointerup", end)
            removeEventListener("pointercancel", end)
            side.removeAttribute("data-pulling")
            side.style.removeProperty("--sheet-pull")
            if (pulled > 90) setSide(false)
        }
        side.setAttribute("data-pulling", "")
        addEventListener("pointermove", pull)
        addEventListener("pointerup", end)
        addEventListener("pointercancel", end)
    })
    // A sheet opened while the page was still arriving holds the parts that came after it out of reach too
    document.addEventListener("DOMContentLoaded", () => {
        const side = document.querySelector("[data-side]")
        if (side?.hasAttribute("data-open")) holdPageBehindSheet(side, true)
    })
    // A window that grows past the sheet's width shows the sidebar in the page, so the sheet ends and the page is back in reach
    // The start page has its course in the sheet on every screen
    matchMedia("(max-width: 619px), (max-width: 899px) and (max-height: 599px), (max-width: 899px) and (max-aspect-ratio: 6999/10000)").addEventListener("change", (event) => {
        if (!event.matches && document.querySelector("body:not([data-shape='start']) [data-side][data-open]")) setSide(false)
    })
    // Escape that search already used to close its dialog, or the version menu to close itself, leaves the sheet open. On the
    // window, so the version menu's listener on the document, which comes later, has its say first
    addEventListener("keydown", (event) => {
        if (event.defaultPrevented) return
        if (event.key === "Escape" && document.querySelector("[data-side][data-open]") && !document.querySelector("dialog[open]")) setSide(false)
    })
}
