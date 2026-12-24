import { readFile } from "node:fs/promises"
import { experienceKey, screens, tourKey } from "../lib.mjs"
import { publicPin } from "./runtime.mjs"

// Shared docs page openers (filtering Pagefind's unhandled metadata rejection) and scroll rest waiter
export function createDocsHelpers(ctx) {
    const { report, newContext } = ctx

    // Pagefind itself leaves one promise unhandled when its index can't load, which a browser only logs. Every other page
    // error still counts
    const openPage = async (size) => {
        const context = await newContext({ viewport: size }, { webgl: false })
        const page = await context.newPage()
        page.on("pageerror", (error) => {
            if (!/^Failed to load Pagefind metadata/.test(error.message))
                report(`page error: ${error.message.slice(0, 120)}`, `${size.width}x${size.height}`)
        })
        await page.addInitScript(
            ([key, value, tour]) => {
                try {
                    localStorage.setItem(key, value)
                    localStorage.setItem(tour, "1")
                } catch {}
            },
            [experienceKey, "still", tourKey],
        )
        return { context, page }
    }

    // A page on a phone or a wide screen, in Still or Motion
    const openDocs = async ({ width, height, touch, dpr }, mode = "still") => {
        const context = await newContext(
            {
                viewport: { width, height },
                hasTouch: Boolean(touch),
                isMobile: Boolean(touch),
                deviceScaleFactor: dpr ?? 1,
            },
            { webgl: false },
        )
        const page = await context.newPage()
        page.on("pageerror", (error) => {
            if (!/^Failed to load Pagefind metadata/.test(error.message))
                report(`page error: ${error.message.slice(0, 120)}`, `${width}x${height}`)
        })
        await page.addInitScript(
            ([key, value, tour]) => {
                try {
                    localStorage.setItem(key, value)
                    localStorage.setItem(tour, "1")
                } catch {}
            },
            [experienceKey, mode, tourKey],
        )
        return { context, page }
    }

    // Opens search on a docs page and types a query. The dialog reports through its status line and its list of results
    const openSearch = async (page) => {
        await page.goto(`${ctx.site.url}/docs/`, { waitUntil: "load" })
        await page.waitForFunction(
            () =>
                document.querySelector(".search-open") &&
                Object.keys(document.querySelector(".search-open")).some((key) => key.startsWith("__react")),
            null,
            { timeout: 30000 },
        )
        // The start page has a field of its own for it. A phone keeps the course's button in its closed menu, and the shortcut opens
        // the same dialog
        const button = page.locator(".search-open:visible, .start-field:visible")
        if (await button.count()) await button.first().click()
        else await page.keyboard.press("Control+k")
    }

    // Waits until the page has stayed in one place for ten frames, so a smooth move has ended, and gives where it rests. Bounded only
    // so a page that never stops can't hang the run
    const rest = (page) =>
        page.evaluate(async () => {
            let last = -1
            for (let frame = 0, same = 0; frame < 600 && same < 10; frame++) {
                await new Promise((done) => requestAnimationFrame(() => done()))
                same = scrollY === last ? same + 1 : 0
                last = scrollY
            }
            return scrollY
        })

    return { openPage, openDocs, openSearch, rest }
}

// Returns parallel tasks for the pinned Fluxer commit link in the docs sidebar and overview, plus pasted URLs in the endpoint map
export function docsPinAndEndpointTasks(ctx, openPage, wide) {
    const { report } = ctx
    let pinInfoPromise
    const getPinInfo = () =>
        (pinInfoPromise ??= (async () => {
            const manifest = JSON.parse(
                await readFile(new URL("../../../../release/upstream/manifest.json", import.meta.url), "utf8"),
            )
            const pinned = (await publicPin()) ?? manifest.commit
            return { pinned, pinUrl: `https://github.com/${manifest.repository}/commit/${pinned}` }
        })())

    return [
        // Every docs page names the Fluxer commit its docs were checked against, in the sidebar on a wide screen and in the docs
        // menu on a phone. The overview names it in the page, which is its only place on a wide screen, where it has no sidebar. That is the repository's pin, except on the public site,
        // whose docs at /docs/ come from the newest published version's snapshot and so name that version's own pin
        ...[
            [wide, "/docs/", false],
            [{ width: 390, height: 844 }, "/docs/"],
            [wide, "/docs/api/"],
            [{ width: 390, height: 844 }, "/docs/commands/"],
        ].map(([size, path, sidebar = true]) => ({
            priority: 120,
            run: async () => {
                const { pinned, pinUrl } = await getPinInfo()
                const { context, page } = await openPage(size)
                try {
                    await page.goto(`${ctx.site.url}${path}`, { waitUntil: "load" })
                    const menuButton = page.locator(".side-open")
                    if (await menuButton.isVisible()) {
                        await menuButton.click()
                        await page
                            .locator(".docs-side[data-open]")
                            .waitFor({ timeout: 5000 })
                            .catch(() => {})
                    }
                    const link = page.locator(".fluxer-pin a")
                    const shown =
                        (await link.count()) === 1 &&
                        (await link.isVisible()) &&
                        (await link.getAttribute("href")) === pinUrl &&
                        (await link.textContent()).trim() === pinned.slice(0, 7)
                    if (sidebar && !shown)
                        report(
                            "the docs sidebar doesn't show the pinned Fluxer commit",
                            `${path} ${size.width}x${size.height}`,
                        )
                    if (path === "/docs/" && !(await page.locator(`.fluxer-pin-note a[href="${pinUrl}"]`).isVisible()))
                        report("the docs overview doesn't name the pinned Fluxer commit", path)
                } finally {
                    await context.close()
                }
            },
        })),

        // A request URL pasted into the endpoint map finds its route, with Fluxer's /api prefix or without it, and the
        // filter status live region stays mounted without display: none both when idle and when filtered
        {
            priority: 120,
            run: async () => {
                const { context, page } = await openPage(wide)
                try {
                    await page.goto(`${ctx.site.url}/docs/api/endpoints/`, { waitUntil: "load" })
                    await page
                        .locator("[data-ep-tools]:not([hidden])")
                        .waitFor({ timeout: 15000 })
                        .catch(() => {})
                    const liveRegionState = () =>
                        page.evaluate(() => {
                            const live = document.querySelector('[data-ep-status][role="status"][aria-live="polite"]')
                            if (!live) return { mounted: false, display: "", hiddenAncestor: "", text: "" }
                            const display = getComputedStyle(live).display
                            let hiddenAncestor = ""
                            for (
                                let node = live.parentElement;
                                node && node !== document.body;
                                node = node.parentElement
                            ) {
                                if (getComputedStyle(node).display === "none") {
                                    hiddenAncestor = node.className || node.tagName.toLowerCase()
                                    break
                                }
                            }
                            return { mounted: true, display, hiddenAncestor, text: live.textContent?.trim() ?? "" }
                        })
                    const idleLive = await liveRegionState()
                    if (!idleLive.mounted || idleLive.display === "none" || idleLive.hiddenAncestor) {
                        report(
                            `endpoint filter live region is hidden when idle (display: ${idleLive.display || "missing"}${idleLive.hiddenAncestor ? `, hidden ancestor: ${idleLive.hiddenAncestor}` : ""})`,
                            "/docs/api/endpoints/",
                        )
                    }
                    for (const pasted of [
                        "https://fluxer.com/api/v1/channels/123/messages",
                        "https://api.example.com/v1/channels/123/messages",
                    ]) {
                        await page.fill("[data-ep-query]", pasted)
                        const found = await page
                            .waitForFunction(
                                () =>
                                    [...document.querySelectorAll("[data-ep-row]:not([hidden])")].some(
                                        (row) => row.dataset.epPath === "/channels/{channel_id}/messages",
                                    ),
                                undefined,
                                { timeout: 15000 },
                            )
                            .then(
                                () => true,
                                () => false,
                            )
                        if (!found)
                            report(
                                `a pasted request URL finds no route in the endpoint map: ${pasted}`,
                                "/docs/api/endpoints/",
                            )
                    }
                    const filteredLive = await liveRegionState()
                    if (
                        !filteredLive.mounted ||
                        filteredLive.display === "none" ||
                        filteredLive.hiddenAncestor ||
                        !filteredLive.text
                    ) {
                        report(
                            `endpoint filter live region is hidden or empty when filtered (display: ${filteredLive.display || "missing"}${filteredLive.hiddenAncestor ? `, hidden ancestor: ${filteredLive.hiddenAncestor}` : ""})`,
                            "/docs/api/endpoints/",
                        )
                    }
                } finally {
                    await context.close()
                }
            },
        },
    ]
}

// Returns parallel tasks for docs search queries, worker isolation, Enter races, IME composition, typos, failure recovery, fit and folded remarks
export function docsSearchTasks(ctx, openPage, openSearch, wide) {
    const { report } = ctx
    const hits = (page) => page.locator(".search-results a")
    const hitUnder = (page, path) =>
        page.waitForSelector(`.search-results a[href*="${path}"]`, { timeout: 30000 }).then(
            () => true,
            () => false,
        )
    const retryShown = (page) =>
        page.waitForSelector(".search-retry", { timeout: 30000 }).then(
            () => true,
            () => false,
        )
    const saysNothing = (page) => page.locator(".search-status", { hasText: "Nothing found" }).count()

    const failing = [
        { name: "the search script", pattern: /\/pagefind\/pagefind\.js/, query: "Snowflake" },
        {
            name: "the search index",
            pattern: /\/pagefind\/(?:[^/]*\.pf_meta|pagefind-entry\.json|index\/)/,
            query: "Snowflake",
        },
        // After an earlier answer, whose results must not stay on screen as if they answered this one
        { name: "a search result", pattern: /\/pagefind\/fragment\//, query: "Snowflake", earlier: "runBot" },
        // Only the index's word chunks, every time, while the file that says the index exists still loads
        { name: "the index's word chunks", pattern: /\/pagefind\/index\//, query: "runBot" },
    ]

    const clearSearch = async (page) => {
        await page.fill(".search-dialog input", "")
        await page.waitForFunction(
            () => !document.querySelector(".search-results a") && !document.querySelector(".search-note"),
            null,
            { timeout: 30000 },
        )
    }

    const searchFits = screens
        .filter((screen) => ["desktop-2560-short", "ultrawide-3440-short"].includes(screen.name))
        .map((screen) => ({ screen, query: "message" }))

    return [
        // A question finds the guide written for it, an API name finds its entry, a method's full name finds its reference entry,
        // result-bearing queries stay inside the web worker, and a word nobody wrote answers as nothing found.
        // Reuses one wide search context, verifying worker isolation before any empty query triggers the on-page checker
        {
            priority: 125,
            run: async () => {
                const readOnlyQueries = [
                    [
                        "how do I send a message",
                        "/docs/messages/",
                        'search for "how do I send a message" finds nothing under /docs/messages/',
                    ],
                    ["runBot", "/docs/api/", 'search for "runBot" finds nothing under /docs/api/'],
                    ["guild.create", "/docs/api/", 'search for "guild.create" finds nothing under /docs/api/'],
                    [
                        "messages.send",
                        "/docs/api/js-ts/messages/#messages-send",
                        'search for "messages.send" doesn\'t find its reference entry /docs/api/js-ts/messages/#messages-send',
                    ],
                    [
                        "client.messages.send",
                        "/docs/api/js-ts/messages/#messages-send",
                        'search for "client.messages.send" doesn\'t find its reference entry /docs/api/js-ts/messages/#messages-send',
                    ],
                    [
                        "members.fetch",
                        "/docs/api/js-ts/guilds-and-members/#members-fetch",
                        'search for "members.fetch" doesn\'t find its reference entry /docs/api/js-ts/guilds-and-members/#members-fetch',
                    ],
                    [
                        "threads.join",
                        "/docs/api/js-ts/channels/#threads-join",
                        'search for "threads.join" doesn\'t find its reference entry /docs/api/js-ts/channels/#threads-join',
                    ],
                    ["message create", "/docs/", 'search for "message create" finds nothing'],
                ]
                const { context, page } = await openPage(wide)
                try {
                    await openSearch(page)
                    for (let index = 0; index < readOnlyQueries.length; index++) {
                        const [query, path, message] = readOnlyQueries[index]
                        if (index > 0) await clearSearch(page)
                        await page.fill(".search-dialog input", query)
                        if (!(await hitUnder(page, path))) report(message, "/docs/")
                    }
                    // Searching runs in a web worker, so typing never waits for it. Checked before any empty query runs the on-page checker
                    const onPage = await page.evaluate(
                        () =>
                            performance
                                .getEntriesByType("resource")
                                .filter((entry) => /\/pagefind\/index\//.test(entry.name)).length,
                    )
                    if (onPage)
                        report("search with results reads its index on the page instead of in a web worker", "/docs/")

                    // A word nobody wrote is answered as nothing found, not as a failure
                    await clearSearch(page)
                    await page.fill(".search-dialog input", "qqzzxxnothinghere")
                    await page
                        .waitForSelector(".search-status:has-text('Nothing found')", { timeout: 30000 })
                        .catch(() => report("a word nobody wrote never gets an answer from search", "/docs/"))
                    if (await page.locator(".search-retry").count())
                        report("a word nobody wrote is reported as a search failure", "/docs/")
                } finally {
                    await context.close()
                }
            },
        },

        // Enter pressed while the newest query's results are still loading opens that query's first result once they arrive,
        // never a result still shown for an earlier query. The new results' page fragments are held until after Enter
        {
            priority: 120,
            run: async () => {
                const { context, page } = await openPage(wide)
                try {
                    await openSearch(page)
                    await page.fill(".search-dialog input", "runBot")
                    await page.waitForSelector(".search-results a", { timeout: 30000 })
                    let release
                    const held = new Promise((resolve) => (release = resolve))
                    await context.route(/\/pagefind\/fragment\//, async (route) => {
                        await held
                        await route.continue()
                    })
                    await page.fill(".search-dialog input", "members.fetch")
                    await page.press(".search-dialog input", "Enter")
                    release()
                    const opened = await page.waitForURL(/#members-fetch$/, { timeout: 30000 }).then(
                        () => true,
                        () => false,
                    )
                    if (!opened)
                        report(
                            `Enter right after typing opened ${page.url()} instead of the new query's first result`,
                            "/docs/",
                        )
                } finally {
                    await context.close()
                }
            },
        },

        // Reuses one wide context for non-intercepted keyboard, IME composition, Escape focus restoration and re-type Enter checks
        {
            priority: 125,
            run: async () => {
                const { context, page } = await openPage(wide)
                try {
                    await openSearch(page)
                    await page.locator(".search-dialog input").waitFor({ timeout: 15000 })

                    // Keyboard-focusing the search input shows a visible focus indicator on the search field and keeps a high-contrast outline
                    const readFocusStyles = () =>
                        page.evaluate(() => {
                            const field = document.querySelector(".search-field")
                            const input = field?.querySelector("input")
                            if (!field || !input) return null
                            const fieldStyle = getComputedStyle(field)
                            const inputStyle = getComputedStyle(input)
                            return {
                                focused: document.activeElement === input,
                                focusVisible: input.matches(":focus-visible"),
                                fieldBoxShadow: fieldStyle.boxShadow,
                                fieldOutline: fieldStyle.outlineStyle,
                                inputOutlineStyle: inputStyle.outlineStyle,
                                inputOutlineWidth: inputStyle.outlineWidth,
                            }
                        })
                    // Move focus to the close button, then Shift+Tab back into the input so :focus-visible comes from keyboard focus
                    await page.locator(".search-close").focus()
                    const blurred = await readFocusStyles()
                    await page.keyboard.press("Shift+Tab")
                    const focused = await readFocusStyles()
                    if (!blurred || !focused || !focused.focused || !focused.focusVisible) {
                        report("keyboard-focusing the search input did not activate :focus-visible", "/docs/")
                    } else {
                        const fieldChanged =
                            (focused.fieldBoxShadow !== "none" && focused.fieldBoxShadow !== blurred.fieldBoxShadow) ||
                            (focused.fieldOutline !== "none" && focused.fieldOutline !== blurred.fieldOutline)
                        if (!fieldChanged)
                            report("the search field shows no visible focus indicator when keyboard-focused", "/docs/")
                        if (focused.inputOutlineStyle === "none" || Number.parseFloat(focused.inputOutlineWidth) <= 0) {
                            report("the search input drops its focus-visible outline for high-contrast modes", "/docs/")
                        }
                    }

                    // A key that confirms or chooses input-method text belongs to the input method. Enter, Escape and the arrows pressed
                    // while composing, marked as such or only by key code 229, leave the dialog, its results and the page as they were
                    await page.fill(".search-dialog input", "runBot")
                    await page.waitForSelector(".search-results a", { timeout: 30000 })
                    const acted = await page.evaluate(() => {
                        const input = document.querySelector(".search-dialog input")
                        const acted = []
                        for (const marked of ["composing", "key code 229"]) {
                            for (const key of ["ArrowDown", "ArrowUp", "Escape", "Enter"]) {
                                const event = new KeyboardEvent("keydown", {
                                    key,
                                    bubbles: true,
                                    cancelable: true,
                                    isComposing: marked === "composing",
                                })
                                Object.defineProperty(event, "keyCode", {
                                    get: () => (marked === "composing" ? 13 : 229),
                                })
                                // The dialog's own keys all take the key from the browser, so a key it acted on is a prevented one
                                if (!input.dispatchEvent(event)) acted.push(`${key} (${marked})`)
                            }
                        }
                        return acted
                    })
                    if (acted.length)
                        report(`search acts on keys an input method is composing with: ${acted.join(", ")}`, "/docs/")
                    if (!(await page.locator(".search-dialog[open]").count()))
                        report("Escape while an input method composes closes search", "/docs/")

                    // Escape leaves search at once, with its query, and the reader is back on the button that opened it
                    await page.keyboard.press("Escape")
                    const after = await page.evaluate(() => ({
                        open: Boolean(document.querySelector("dialog[open]")),
                        back: document.activeElement?.matches(".search-open, .start-field"),
                    }))
                    if (after.open) report("Escape in search doesn't close it", "/docs/")
                    else if (!after.back)
                        report("closing search with Escape doesn't return focus to its button", "/docs/")

                    // Clearing the query and typing the last answered one again shows no nothing found before its results arrive, and an Enter
                    // pressed meanwhile opens its first result. Typing and Enter happen in one turn of the page, so the results can't come first
                    if (!(await page.locator(".search-dialog[open]").count())) {
                        const button = page.locator(".search-open:visible, .start-field:visible")
                        if (await button.count()) await button.first().click()
                        else await page.keyboard.press("Control+k")
                        await page.waitForSelector(".search-dialog[open]", { timeout: 15000 })
                    }
                    if ((await page.locator(".search-dialog input").inputValue()) !== "runBot") {
                        await page.fill(".search-dialog input", "runBot")
                    }
                    await page.waitForSelector(".search-results a", { timeout: 30000 })
                    const first = await page
                        .locator(".search-results a")
                        .first()
                        .evaluate((link) => link.href)
                    await clearSearch(page)
                    const said = await page.evaluate(async () => {
                        const input = document.querySelector(".search-dialog input")
                        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "runBot")
                        input.dispatchEvent(new Event("input", { bubbles: true }))
                        // React shows a typed key's change in a microtask, before any task such as the search worker's answer
                        for (let turn = 0; turn < 3; turn++) await Promise.resolve()
                        const said = document.querySelector(".search-status")?.textContent ?? ""
                        input.dispatchEvent(
                            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
                        )
                        return said
                    })
                    if (/Nothing found/.test(said))
                        report(
                            "search says nothing was found for the last answered query typed again before its results arrive",
                            "/docs/",
                        )
                    const opened = await page.waitForURL(first, { timeout: 30000 }).then(
                        () => true,
                        () => false,
                    )
                    if (!opened)
                        report(
                            `Enter on the last answered query typed again opened ${page.url()} instead of its first result`,
                            "/docs/",
                        )
                } finally {
                    await context.close()
                }
            },
        },

        // Reuses one phone-320 context for Esc touch target, pasted log line note layout and narrow result wrapping
        {
            priority: 120,
            run: async () => {
                const { context, page } = await openPage({ width: 320, height: 568 })
                try {
                    await openSearch(page)

                    // Search's Esc button is how a phone leaves search, so a finger anywhere in the 44 px square around it presses it
                    const missed = await page.evaluate(() => {
                        const close = document.querySelector(".search-close")
                        const box = close.getBoundingClientRect()
                        const [x, y] = [box.left + box.width / 2, box.top + box.height / 2]
                        const reach = 21.5
                        return [
                            [-reach, -reach],
                            [reach, -reach],
                            [-reach, reach],
                            [reach, reach],
                        ].filter(([dx, dy]) => !document.elementFromPoint(x + dx, y + dy)?.closest(".search-close"))
                            .length
                    })
                    if (missed) report("search's Esc button takes a touch under 44 px", "phone-320")

                    // A long query, such as a pasted log line, keeps the note short on a small phone, so the first result stays in view
                    // and the note's button stays inside the dialog
                    const log = [
                        "[events.handlerFaild] TypeError: Cannot read properties of undefined (reading 'content')",
                        "at onMessage (/srv/fluxer-bot/src/handlers/messages.ts:128:22) at processTicksAndRejections (node:internal/process/task_queues:105:5)",
                        "Caused by: Error: The stored message is unavailable after the channel was removed from the community",
                    ]
                    await page.fill(".search-dialog input", log.join(" "))
                    const noted = await page
                        .locator(".search-note")
                        .waitFor({ timeout: 30000 })
                        .then(
                            () => true,
                            () => false,
                        )
                    if (!noted) report("a pasted log line with a typo in its code gets no note", "phone-320")
                    else {
                        const fits = await page.evaluate(() => {
                            const dialog = document.querySelector(".search-dialog")?.getBoundingClientRect()
                            const button = document.querySelector(".search-note button")?.getBoundingClientRect()
                            const first = document.querySelector(".search-results li")?.getBoundingClientRect()
                            if (!dialog || !button || !first) return { result: false, button: false }
                            return {
                                result: first.top + 48 <= Math.min(dialog.bottom, innerHeight),
                                button: button.right <= dialog.right + 1,
                            }
                        })
                        if (!fits.result) report("a long query's note pushes the first result out of view", "phone-320")
                        if (!fits.button) report("a long query's note button runs past the dialog", "phone-320")
                    }

                    // A long name in a result wraps on a narrow phone rather than running out of the list
                    await clearSearch(page)
                    const fitQuery = "ConnectionTimeoutError"
                    await page.fill(".search-dialog input", fitQuery)
                    if (
                        !(await page.waitForSelector(".search-results li:nth-child(4) a", { timeout: 30000 }).then(
                            () => true,
                            () => false,
                        ))
                    ) {
                        report(`search for "${fitQuery}" shows too few results to check its layout`, "phone-320")
                    } else {
                        const fit = await page.evaluate(() => {
                            const list = document.querySelector(".search-results")
                            list.scrollTop = list.scrollHeight
                            const last = list.lastElementChild.getBoundingClientRect()
                            return {
                                bottom: Math.max(
                                    document.querySelector(".search-dialog").getBoundingClientRect().bottom,
                                    last.bottom,
                                ),
                                height: innerHeight,
                                wide: list.scrollWidth - list.clientWidth,
                            }
                        })
                        if (fit.bottom > fit.height + 0.5)
                            report(
                                `the search dialog ends ${Math.round(fit.bottom - fit.height)} px below the window`,
                                "phone-320",
                            )
                        if (fit.wide > 0)
                            report(`search results for "${fitQuery}" run ${fit.wide} px past the list`, "phone-320")
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // A clear typo is read with a note above the results, clear of a phone's keyboard, and a way back to the query as
        // typed. A real word near a docs word is only offered a correction
        {
            priority: 120,
            run: async () => {
                const { context, page } = await openPage({ width: 390, height: 844 })
                try {
                    await openSearch(page)
                    // A screen reader announces a note only in a live region that was there before it
                    const region = await page.evaluate(
                        () => !!document.querySelector('.search-dialog [role="status"]:not(.search-status)'),
                    )
                    if (!region) report("the search note has no live region before a note appears", "phone-390")
                    await page.fill(".search-dialog input", "colector")
                    const read = await page
                        .locator(".search-note", { hasText: "Results for “collector”" })
                        .waitFor({ timeout: 30000 })
                        .then(
                            () => true,
                            () => false,
                        )
                    if (!read) report("a corrected typo is not shown above the results", "phone-390")
                    else {
                        const above = await page.evaluate(() => {
                            const note = document.querySelector(".search-note")?.getBoundingClientRect()
                            const first = document.querySelector(".search-results li")?.getBoundingClientRect()
                            return !!note && !!first && note.bottom <= first.top + 1
                        })
                        if (!above) report("the note on a corrected typo is not above the results", "phone-390")
                        await page.locator(".search-note button").click()
                        const typed = await page
                            .waitForFunction(
                                () =>
                                    !document.querySelector(".search-note") &&
                                    document.querySelector(".search-dialog input")?.value === "colector",
                                null,
                                { timeout: 30000 },
                            )
                            .then(
                                () => true,
                                () => false,
                            )
                        if (!typed) report("searching a corrected query as typed still corrects it", "phone-390")
                    }
                    await page.fill(".search-dialog input", "modal")
                    const offered = await page
                        .locator(".search-note", { hasText: "Did you mean “model”?" })
                        .waitFor({ timeout: 30000 })
                        .then(
                            () => true,
                            () => false,
                        )
                    if (!offered) report("a real word near a docs word is not offered a correction", "phone-390")
                } finally {
                    await context.close()
                }
            },
        },

        // The search library loses each of its requests quietly, so each is failed in turn. Whatever fails, the reader sees it as a
        // failure, never as nothing found, and gets results again without a reload
        ...failing.map(({ name, pattern, query, earlier }) => ({
            priority: 125,
            run: async () => {
                const { context, page } = await openPage(wide)
                try {
                    if (!earlier) await context.route(pattern, (route) => route.abort())
                    await openSearch(page)
                    if (earlier) {
                        await page.fill(".search-dialog input", earlier)
                        await page.waitForSelector(".search-results a", { timeout: 30000 })
                        await context.route(pattern, (route) => route.abort())
                    }
                    await page.fill(".search-dialog input", query)
                    const retry = await retryShown(page)
                    const said = await page.evaluate(() =>
                        [...(document.querySelector(".search-status")?.childNodes ?? [])]
                            .filter((node) => node.nodeType === 3)
                            .map((node) => node.textContent)
                            .join("")
                            .trim(),
                    )
                    if (!said) report(`search says nothing about the failure while ${name} can't load`, "/docs/")
                    if (await saysNothing(page))
                        report(`search says nothing was found while ${name} can't load`, "/docs/")
                    if (await hits(page).count())
                        report(`search keeps showing results while ${name} can't load`, "/docs/")
                    if (!retry) {
                        report(`search shows no Retry while ${name} can't load`, "/docs/")
                        return
                    }
                    await context.unroute(pattern)
                    await page.click(".search-retry")
                    if (
                        !(await page.waitForSelector(".search-results a", { timeout: 30000 }).then(
                            () => true,
                            () => false,
                        ))
                    )
                        report(`search stays broken after ${name} comes back`, "/docs/")
                } finally {
                    await context.close()
                }
            },
        })),

        // A tab left open across a deploy asks for files the deploy replaced. One lost index file doesn't read as nothing found
        ...[
            (route) => route.abort(),
            (route) =>
                route.fulfill({
                    status: 404,
                    contentType: "text/html",
                    body: "<!doctype html><title>Not found</title>",
                }),
        ].map((answer) => ({
            priority: 120,
            run: async () => {
                const { context, page } = await openPage(wide)
                try {
                    let lost = false
                    await context.route(/\/pagefind\/index\//, (route) => {
                        if (lost) return route.continue()
                        lost = true
                        return answer(route)
                    })
                    await openSearch(page)
                    await page.fill(".search-dialog input", "Snowflake")
                    if (
                        !(await page.waitForSelector(".search-results a", { timeout: 30000 }).then(
                            () => true,
                            () => false,
                        ))
                    )
                        report("search finds nothing after losing one index file", "/docs/")
                    if (!lost) report("the check for a lost index file never lost one", "/docs/")
                } finally {
                    await context.close()
                }
            },
        })),

        // Search fits the window with its list full and scrolled to the end, even where the page zooms on a short wide
        // screen, and a long name in a result wraps on a narrow phone rather than running out of the list
        ...searchFits.map(({ screen, query }) => ({
            priority: 120,
            run: async () => {
                const { context, page } = await openPage({ width: screen.width, height: screen.height })
                try {
                    await openSearch(page)
                    await page.fill(".search-dialog input", query)
                    if (
                        !(await page.waitForSelector(".search-results li:nth-child(4) a", { timeout: 30000 }).then(
                            () => true,
                            () => false,
                        ))
                    ) {
                        report(`search for "${query}" shows too few results to check its layout`, screen.name)
                        return
                    }
                    const fit = await page.evaluate(() => {
                        const list = document.querySelector(".search-results")
                        list.scrollTop = list.scrollHeight
                        const last = list.lastElementChild.getBoundingClientRect()
                        return {
                            bottom: Math.max(
                                document.querySelector(".search-dialog").getBoundingClientRect().bottom,
                                last.bottom,
                            ),
                            height: innerHeight,
                            wide: list.scrollWidth - list.clientWidth,
                        }
                    })
                    if (fit.bottom > fit.height + 0.5)
                        report(
                            `the search dialog ends ${Math.round(fit.bottom - fit.height)} px below the window`,
                            screen.name,
                        )
                    if (fit.wide > 0)
                        report(`search results for "${query}" run ${fit.wide} px past the list`, screen.name)
                } finally {
                    await context.close()
                }
            },
        })),

        // A symbol's own page folds its long remarks, so on a phone its members start within a few screens, and every remark
        // is still on the page, one press away
        {
            priority: 120,
            run: async () => {
                const { context, page } = await openPage({ width: 390, height: 844 })
                try {
                    await page.goto(`${ctx.site.url}/docs/api/js-ts/client/`, { waitUntil: "load" })
                    const client = await page.evaluate(() => ({
                        properties: document.getElementById("section-properties").getBoundingClientRect().top + scrollY,
                        folded: document.querySelectorAll(".ref-fold:not([open]) .ref-prose p").length,
                    }))
                    if (client.properties > 3 * 844)
                        report(
                            `the Client page's members start ${Math.round(client.properties)} px down`,
                            "/docs/api/js-ts/client/",
                        )
                    if (!client.folded) report("the Client page has no folded remarks", "/docs/api/js-ts/client/")
                } finally {
                    await context.close()
                }
            },
        },
    ]
}
