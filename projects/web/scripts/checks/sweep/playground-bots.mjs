// The first-visit tip must not catch the next command, even when it was armed before switching panes
export async function checkPlaygroundTour({ site, openPage, report }) {
    const { context, page } = await openPage({ width: 390, height: 844, touch: true }, null, { tour: true, webgl: false })
    page.setDefaultTimeout(15_000)
    try {
        await page.clock.install()
        await page.goto(`${site.url}/playground/`, { waitUntil: "load" })
        await page.locator(".pg[data-layout-ready] .pg-quick-chip").first().waitFor({ state: "attached" })
        // A slow tap can otherwise take longer than the tip delay and dismiss the tip itself
        await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000)
        await page.keyboard.press("Shift")
        await page.locator(".pg-mobile-switcher").getByRole("button", { name: "Channel", exact: true }).tap()
        const tip = page.locator(".tour:popover-open")
        const advance = async () => {
            await page.clock.fastForward(1400)
            await page.clock.runFor(50)
        }
        await advance()
        if (await tip.count()) return report("first visit tip covered the active channel", "Playground")
        await page.locator(".pg-quick-chip").first().tap()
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
        const bots = page.getByLabel("Complete Bots", { exact: true })
        const channel = page.getByLabel("Simulated Channel", { exact: true })
        const persona = page.getByLabel("Send Message As", { exact: true })
        const command = (text) => page.locator(".pg-quick-row").getByRole("button", { name: text, exact: true })
        const reply = page.locator(".pg-chat-log .pg-msg-bot")
        const world = page.locator(".pg-world-btn")
        const history = page.locator(".pg-chat-log")
        await channel.waitFor()
        if ((await bots.inputValue()) !== "tickets" || (await persona.inputValue()) !== "member")
            report("Linked ticket bot did not start as the requesting member", where)
        const lobby = await channel.inputValue()
        await command("!ticket").click()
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
        await command("!close").click()
        await ticket.waitFor({ state: "detached" })
        if (
            (await channel.inputValue()) !== lobby ||
            (privateMessage && (await history.innerText()).includes(privateMessage))
        )
            report("Deleted ticket content stayed visible after returning to the lobby", where)

        await page.getByLabel("Simulate Event").selectOption("60000")
        await page.locator(".pg-world-event:enabled").waitFor()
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

        await bots.selectOption("reaction-roles-js")
        const reaction = page.locator(".pg-reaction-pill")
        await reaction.waitFor()
        await reaction.click()
        await page.locator('.pg-reaction-pill[aria-pressed="true"]').waitFor()
        await world.click()
        await page.locator(".pg-world-panel dd span").filter({ hasText: "Notifications" }).waitFor()
        await bots.selectOption("welcome-effect")
        await command("Member Joined").click()
        await reply.first().waitFor()
        if ((await reaction.count()) || (await page.locator(".pg-world-panel").count()))
            report("The next bot kept the previous inspector or panel", where)

        await pane("Code").click()
        const [archive] = await Promise.all([
            page.waitForEvent("download"),
            page.getByRole("button", { name: "Download Starter (.zip)" }).click(),
        ])
        if (!archive.suggestedFilename().endsWith(".zip") || (await archive.failure()))
            report("The starter archive did not download", where)
        await archive.delete()
    } finally {
        await context.close()
    }
}
