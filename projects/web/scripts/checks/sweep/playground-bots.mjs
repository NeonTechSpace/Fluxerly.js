import { foldPage, holdClock } from "../lib.mjs"

// Check the open menu and the running bot, after both the status and its elapsed time have arrived
export async function checkFoldedChannel({ site, openPage, report }) {
    const screen = { width: 720, height: 748, touch: true, fold: { runs: "down", at: 350, mask: 20 } }
    const where = "720x748 folded /playground/"
    const { context, page } = await openPage(screen, "still", { webgl: false })
    page.setDefaultTimeout(15_000)
    try {
        await foldPage(page, screen)
        await page.goto(`${site.url}/playground/`)
        await page.locator(".pg-timing").waitFor({ state: "attached" })
        await page.locator("[data-discover-trigger]").tap()
        const community = await page.locator("[data-discover-panel] .outside").boundingBox()
        if (!community || (community.x < 370 && community.x + community.width > 350))
            report("The Community link is missing or on the hinge", where)
        await page.locator("[data-discover-trigger]").tap()
        for (const selector of [".pg-status-pill", ".pg-btn-primary"]) {
            const box = await page.locator(selector).boundingBox()
            if (!box || box.x < 370 || box.x + box.width > 720) report(`${selector} leaves the right screen`, where)
        }

        await page.locator(".pg-try-card", { hasText: "!ban oops" }).tap()
        const word = page.locator(".pg-msg-user .pg-refused")
        const argument = page.locator(".cm-content .pg-refusing")
        await word.waitFor()
        await argument.waitFor()
        if (await word.textContent() !== "oops" || await argument.textContent() !== "user")
            report("The rejected mention does not point to the user argument", where)
        await word.tap()
        await page.waitForFunction(() => getSelection()?.toString() === "user")
        await page.keyboard.press("End")
        await page.keyboard.type(" ")
        await page.locator(".pg-refused, .pg-refusing").first().waitFor({ state: "detached" })
    } finally {
        await context.close()
    }
}

// The first-visit tip must not catch the next command, even when it was armed before switching panes
export async function checkPlaygroundTour({ site, openPage, report }) {
    const { context, page } = await openPage({ width: 390, height: 844, touch: true }, null, { tour: true, webgl: false })
    page.setDefaultTimeout(15_000)
    try {
        await page.clock.install()
        await page.goto(`${site.url}/playground/`, { waitUntil: "load" })
        await page.locator(".pg[data-layout-ready] .pg-try-card:enabled").first().waitFor({ state: "attached" })
        // A slow tap can otherwise take longer than the tip delay and dismiss the tip itself
        await holdClock(page)
        await page.keyboard.press("Shift")
        await page.locator(".pg-mobile-switcher").getByRole("button", { name: "Channel", exact: true }).tap()
        const tip = page.locator(".tour:popover-open")
        const advance = async () => {
            await page.clock.fastForward(1400)
            await page.clock.runFor(50)
        }
        await advance()
        if (await tip.count()) return report("first visit tip covered the active channel", "Playground")
        await page.locator(".pg-try-card").first().tap()
        await page.locator(".pg-chat-log .pg-msg-bot").first().waitFor()
        await advance()
        if (await tip.count()) return report("first visit tip intercepted a follow-up command", "Playground")
        // Tapping the quick command can scroll the motion switch off screen. Return
        // to the header and interact with it so the tip has a visible target
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }))
        await page.clock.runFor(100)
        await page.locator("[data-site-header]:not([data-hidden]) .home").focus()
        await page.keyboard.press("Shift")
        await advance()
        if (!(await tip.count())) report("first visit tip never resumed outside the Playground", "Playground")
    } finally {
        await context.close()
    }
}

// A transient download error must not poison the runtime cache for the lifetime of the tab
export async function checkRuntimeRetry({ site, openPage, report }) {
    const { context, page } = await openPage({ width: 390, height: 844, touch: true }, "still", { webgl: false })
    page.setDefaultTimeout(15_000)
    try {
        let offline = true
        let recovered = false
        await page.route("**/playground/runtime*.js", async (route) => {
            if (offline) return route.fulfill({ status: 503, body: "Unavailable" })
            recovered = true
            await route.continue()
        })
        await page.goto(`${site.url}/playground/`, { waitUntil: "load" })
        await page.locator(".pg-error-pre").filter({ hasText: "503" }).waitFor()
        offline = false
        await page.locator(".pg-btn-reset").click()
        await page.locator(".pg-status-text").filter({ hasText: /^Ready$/ }).waitFor()
        if (!recovered || (await page.locator(".pg-sandbox-frame").count()) !== 1)
            report("Reset did not load a fresh runtime into a single sandbox", "390x844 /playground/")
    } finally {
        await context.close()
    }
}

// Exercise lazy-loaded source, worker permissions and channel routing together on a narrow phone
export async function checkCompleteBots({ site, openPage, report }) {
    const where = "complete bots 360x800 /playground/"
    const { context, page } = await openPage({ width: 360, height: 800, touch: true }, "still", { webgl: false })
    page.setDefaultTimeout(15_000)
    try {
        page.on("console", (message) => {
            if (message.type() === "error") report(message.text().slice(0, 140), where)
        })
        await page.goto(`${site.url}/playground/#tickets`, { waitUntil: "load" })
        await page.locator(".pg[data-layout-ready]").waitFor()
        const pane = (name) => page.locator(".pg-mobile-switcher").getByRole("button", { name, exact: true })
        await pane("Channel").click()
        // The library is one step away behind the name of the bot in the editor
        const library = page.locator(".pg-library-btn")
        const openBot = async (name, language) => {
            await library.click()
            const shelf = page.getByRole("group", { name: "Complete Bots", exact: true })
            await shelf.getByRole("button", { name: language, exact: true }).click()
            await shelf.getByRole("button", { name, exact: true }).click()
            await page.locator(".pg-library-btn", { hasText: name }).and(page.locator('[aria-busy="false"]')).waitFor()
        }
        const channel = page.getByLabel("Simulated Channel", { exact: true })
        const persona = page.getByLabel("Send Message As", { exact: true })
        // The empty channel offers the commands on its stage, and the row under a conversation has them after that
        const command = (text) =>
            page
                .locator(".pg-try-card, .pg-quick-chip")
                .filter({ hasText: text })
                .and(page.locator(":visible"))
                .first()
        // While the next bot starts, the last one's commands stand there a moment longer and can't be pressed. A click that takes one of
        // those waits for a button that never comes back
        const press = (text) => command(text).and(page.locator(":enabled")).click()
        const reply = page.locator(".pg-chat-log .pg-msg-bot")
        const world = page.locator(".pg-world-btn")
        const history = page.locator(".pg-chat-log")
        await channel.waitFor()
        if (!(await library.textContent()).includes("Tickets") || (await persona.inputValue()) !== "member")
            report("Linked ticket bot did not start as the requesting member", where)
        const sample = page.locator('.pg-channel-view a[href="https://neonflux.neontechspace.com/features/tickets/#sample"]')
        if (!(await sample.isVisible())) report("The ticket bot does not lead to a finished ticket", where)
        const lobby = await channel.inputValue()
        await press("!ticket")
        const ticket = channel.locator("option").filter({ hasText: /^#ticket-/ })
        const id = await ticket.getAttribute("value")
        if (!id) throw new Error("Missing ticket ID")
        await channel.selectOption(id)
        await reply.first().waitFor()
        const privateMessage = await reply.first().textContent()
        await persona.selectOption("outsider")
        await page.locator(".pg-world-denied").waitFor()
        if (
            (await reply.count()) ||
            (await page.locator(".pg-input").isEnabled()) ||
            (await command("!close").isEnabled())
        )
            report("Unrelated member could read or send messages inside the ticket", where)
        await persona.selectOption("moderator")
        await reply.first().waitFor()
        if ((await reply.first().textContent()) !== privateMessage)
            report("Staff could not see the original message", where)
        await press("!close")
        await ticket.waitFor({ state: "detached" })
        if (
            (await channel.inputValue()) !== lobby ||
            (privateMessage && (await history.innerText()).includes(privateMessage))
        )
            report("Deleted ticket content stayed visible after returning to the lobby", where)

        await page.locator(".pg-events-btn").click()
        await page
            .getByRole("group", { name: "Simulate Event", exact: true })
            .getByRole("button", { name: "Skip 1 Minute", exact: true })
            .click()
        await history.getByText("Advanced bot timers by 1 min").waitFor()
        await world.click()
        await page
            .locator(".pg-world-panel p")
            .filter({ hasText: /\b60\b/ })
            .waitFor()
        if ((await history.isVisible()) || (await page.locator(".pg-composer").isVisible()))
            report("Chat overlaps the world inspector", where)
        if (
            await page.evaluate(() =>
                [document.documentElement, ...document.querySelectorAll(".pg-world-bar, .pg-world-panel")].some(
                    (element) => element.scrollWidth > element.clientWidth + 1,
                ),
            )
        )
            report("World controls overflow the phone", where)

        await openBot("Reaction Roles", "JavaScript")
        const reaction = page.locator(".pg-reaction-pill")
        await reaction.waitFor()
        await reaction.click()
        await page.locator('.pg-reaction-pill[aria-pressed="true"]').waitFor()
        await world.click()
        await page.locator(".pg-world-panel dd span").filter({ hasText: "Notifications" }).waitFor()
        await openBot("Welcome", "Effect")
        await press("Member Joined")
        await reply.first().waitFor()
        if ((await reaction.count()) || (await page.locator(".pg-world-panel").count()))
            report("The next bot kept the previous inspector or panel", where)

        await pane("Code").click()
        await page.locator(".pg-code-menu-btn").click()
        const [archive] = await Promise.all([
            page.waitForEvent("download"),
            page.getByRole("button", { name: "Download Starter (.zip)" }).click(),
        ])
        if (!archive.suggestedFilename().endsWith(".zip") || (await archive.failure()))
            report("The starter archive did not download", where)
        await archive.delete()

        // A bot's name on the shelf below the studio opens it up there, for a finger as for the keyboard
        await page.locator('.shelf-item a[href="#results"]').press("Enter")
        await page.locator(".pg-library-btn", { hasText: "Results" }).waitFor()
        await page.waitForFunction(() => scrollY < 2)
        if (!(await page.locator(".pg-file-name").textContent()).includes("results.ts"))
            report("A bot opened from the shelf leaves the last one in the editor", where)
    } finally {
        await context.close()
    }
}
