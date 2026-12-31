import { featurePages } from "../../../src/lib/links.ts"
import { frames } from "./runtime.mjs"

// The feature pages' models at work, in the Motion mode. Every act and every sketch starts, nothing is asked of another site,
// the controls answer as the SDK would, and turning motion off puts the drawn stage back

const routes = featurePages.map(({ slug }) => `/${slug}/`)

/** Waits in the page until a text matches, and gives the last text it had when it never does */
const reads = async (page, selector, pattern, timeout = 20000) => {
    const matched = await page
        .waitForFunction(([selector, source]) => new RegExp(source).test(document.querySelector(selector)?.textContent ?? ""), [selector, pattern.source], { timeout })
        .then(() => true, () => false)
    return matched ? undefined : await page.evaluate((selector) => document.querySelector(selector)?.textContent, selector)
}

/** A sketch rests while it is off the screen, so a visitor who waits for it is looking at it */
const look = (page) => page.evaluate(() => document.querySelector("[data-host]").scrollIntoView({ block: "center", behavior: "instant" }))

const choose = (page, name, value) => page.locator(`#try-it [name="${name}"][value="${value}"]`).check({ force: true })

/** What a visitor does on each page and what must come of it. Each returns a list of problems */
const visits = {
    "/cli/": (page) => page.evaluate(() => {
        const problems = []
        const terminal = document.querySelector("#try-it")
        const typing = terminal.querySelector(".typing")
        if (typing && typing.offsetHeight !== typing.parentElement.offsetHeight)
            problems.push("The typed command and the finished one wrap to different heights")
        for (const [choice, value] of [["second", "tickets"], ["first", "js"]]) {
            terminal.querySelector(`[name="${choice}"][value="1"]`).click()
            const outcome = [...terminal.querySelectorAll(".outcome")].find((item) => item.checkVisibility({ visibilityProperty: true }))
            const code = outcome.querySelector("code")
            if (!code.checkVisibility({ opacityProperty: true }) || code.textContent !== outcome.querySelector("[data-panel-copy]").dataset.panelCopy)
                problems.push("The selected command is hidden or differs from the copy button")
            if (code.querySelector("[data-changed]")?.textContent !== value || terminal.querySelector(".typing"))
                problems.push(`The terminal did not mark only ${value} at the press`)
        }
        const chips = [...document.querySelectorAll(".bot-command")]
        const shown = chips.map((chip) => chip.querySelector("[data-chip-variant=npm]").textContent)
        if (!shown[0]?.endsWith("init my-bot --template js --example tickets") || shown.slice(1).some((command) => !command.endsWith("bot.js")))
            problems.push(`The commands below do not follow the chosen bot: ${shown.join(" | ")}`)
        if (chips.some((chip, index) => chip.querySelector("[data-chip-copy]").dataset.chipCopy !== shown[index]))
            problems.push("A command that followed the chosen bot is copied as the old one")
        if (!document.querySelector("[data-bot-playground]").href.endsWith("/playground/#tickets-js"))
            problems.push("The way to the Playground does not follow the chosen bot")
        return problems
    }),
    "/commands/": async (page) => {
        await page.fill("[data-typed]", "!remind 10m Tea")
        const reply = await reads(page, "[data-reply]", /^Reminder set$/)
        const parts = await page.evaluate(() => [...document.querySelectorAll("[data-parts] > li")].map((part) => [...part.children].map((piece) => piece.textContent).join(" ")))
        await page.locator('[data-offer="!greet Luna Wave"]').click()
        const refused = await reads(page, "[data-reply]", /^Too many arguments\. Usage: !greet <name>$/)
        return [reply !== undefined && `a valid command answers ${reply}`, parts.length !== 4 && `a command splits into ${parts.join(" / ")}`, refused !== undefined && `a refused command answers ${refused}`]
    },
    "/production/": async (page) => {
        await page.locator("[data-communities]").fill("7000")
        const shards = await reads(page, "[data-total]", /^7,000 communities at startup, 7 shards$/)
        await page.click("[data-stop]")
        await look(page)
        const stopped = await reads(page, "[data-told]", /is stopped/)
        const resumed = await reads(page, "[data-told]", /resumed its session after 15 seconds/, 45000)
        await choose(page, "first", 1)
        await page.click("[data-stop]")
        await look(page)
        const fresh = await reads(page, "[data-told]", /started a new session/, 45000)
        return [shards !== undefined && `7,000 communities give ${shards}`, stopped !== undefined && `stopping a shard says ${stopped}`, resumed !== undefined && `after 15 seconds a shard says ${resumed}`, fresh !== undefined && `after 60 seconds a shard says ${fresh}`]
    },
    "/data/": async (page) => {
        // The bot in the picture answers what the example under it returns, for every pair of choices
        const wrong = []
        for (const first of [0, 1, 2]) {
            for (const second of [0, 1]) {
                await choose(page, "first", first)
                await choose(page, "second", second)
                await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
                const { said, returned } = await page.evaluate(() => {
                    const seen = (selector) => [...document.querySelectorAll(selector)].filter((element) => element.checkVisibility({ visibilityProperty: true })).map((element) => element.textContent)
                    return { said: seen('[data-place="answer"] .line b'), returned: seen("#try-it .outcome code") }
                })
                const text = returned[0]?.match(/"(.+)"/)?.[1] ?? "No copy found"
                if (said.length !== 1 || said[0] !== text) wrong.push(`choices ${first} and ${second} show ${said.join(" and ") || "no answer"} for ${text}`)
            }
        }
        return wrong
    },
    "/testing/": async (page) => {
        await page.click("[data-drop]")
        await look(page)
        const attempts = await reads(page, "[data-attempts]", /^2$/)
        const delivered = await reads(page, "[data-delivered]", /^1$/)
        await choose(page, "first", 1)
        await look(page)
        const refused = await reads(page, "[data-attempts]", /^1$/)
        const none = await page.evaluate(() => document.querySelector("[data-delivered]").textContent)
        return [attempts !== undefined && `a 429 shows ${attempts} attempts`, delivered !== undefined && `a 429 shows ${delivered} delivered`, (refused !== undefined || none !== "0") && `a 403 shows ${refused} attempts and ${none} delivered`]
    },
    "/logs/": async (page) => {
        // The sends the page starts with go first, then a refused one of the visitor's own
        await reads(page, "[data-delivered]", /[1-9]/)
        await reads(page, "[data-waiting]", /^0$/, 40000)
        await page.click("[data-arm]")
        await page.click('[data-send="1"]')
        await look(page)
        await page.waitForFunction(() => document.querySelector("[data-record]").dataset.logged !== undefined, null, { timeout: 30000 }).catch(() => {})
        const logged = await page.evaluate(() => document.querySelector("[data-record]").dataset.logged !== undefined)
        await reads(page, "[data-waiting]", /^0$/, 40000)
        const [attempts, delivered] = await page.evaluate(() => ["attempts", "delivered"].map((name) => Number(document.querySelector(`[data-${name}]`).textContent)))
        return [!logged && "a refused send logs nothing", attempts !== delivered + 1 && `one refused send ends at ${attempts} attempts and ${delivered} delivered`]
    },
    "/effect/": async (page) => {
        await choose(page, "second", 1)
        await page.click("[data-run]")
        // The reads run for four seconds, which a click from out here can miss on a busy machine. In the page it comes a few frames
        // after the start, however long a frame takes
        await page.evaluate(async () => {
            document.querySelector("[data-run]").click()
            for (let frame = 0; frame < 12; frame++) await new Promise((done) => requestAnimationFrame(done))
            document.querySelector("[data-interrupt]").click()
        })
        const told = await reads(page, "[data-told]", /interruption reached/)
        const marks = await page.evaluate(() => [...document.querySelectorAll("[data-time] .state:not([data-when])")].filter((mark) => mark.checkVisibility()).length)
        return [told !== undefined && `an interruption says ${told}`, marks !== 3 && `an interruption marks ${marks} of 3 lines`]
    },
}

export function registerFeaturesPart(ctx) {
    const { sizes, covers, report, inParallel, part, openPage } = ctx

    part("models", routes, async () => {
        const screens = [sizes.find((screen) => !screen.touch && screen.width >= 1280) ?? sizes[0], sizes.find((screen) => screen.name === "phone-390") ?? sizes[0]]
        const jobs = routes.filter(covers).flatMap((route) => screens.map((screen) => ({ route, screen })))
        await inParallel(jobs, async ({ route, screen }) => {
            const { context, page } = await openPage(screen, "immersive", { webgl: false })
            const where = `${screen.name} ${route}`
            try {
                page.on("request", (request) => {
                    if (!request.url().startsWith(ctx.site.url) && /^https?:/.test(request.url())) report(`asks another site: ${request.url().slice(0, 90)}`, where)
                })
                page.on("response", (response) => {
                    if (response.status() >= 400) report(`answers ${response.status()}: ${new URL(response.url()).pathname}`, where)
                })
                page.on("console", (message) => {
                    if (message.type() === "warning" && /didn't start/.test(message.text())) report(message.text().slice(0, 140), where)
                })
                await page.goto(ctx.site.url + route, { waitUntil: "load" })
                const waiting = () =>
                    [...document.querySelectorAll("main [data-act]")]
                        .filter((act) => !act.dataset.actMedia || matchMedia(act.dataset.actMedia).matches)
                        .filter((act) => act.dataset.actLive === undefined || (act.querySelector("[data-host]") && act.querySelector("[data-host]").dataset.sketch !== "on"))
                        .map((act) => act.dataset.act)
                // Every act comes with its scroll, one screen at a time as a reader would. The page starts looking for acts once it is
                // idle, so on a busy machine a first walk can be over before that, and the walk goes again
                for (let walk = 0; walk < 6 && (await page.evaluate(waiting)).length > 0; walk++) {
                    await page.evaluate(async () => {
                        document.documentElement.style.scrollBehavior = "auto"
                        for (let y = 0; y < document.documentElement.scrollHeight; y += innerHeight * 0.8) {
                            scrollTo(0, y)
                            await new Promise((done) => setTimeout(done, 60))
                        }
                    })
                    await page.waitForFunction(`(${waiting})().length === 0`, null, { timeout: 4000 }).catch(() => {})
                }
                for (const act of await page.evaluate(waiting)) report(`the ${act} act never came to life`, where)

                const stage = page.locator("[data-host], [data-line-reader], [data-time], [data-act=terminal]").first()
                if (visits[route] && (await stage.count())) {
                    await stage.scrollIntoViewIfNeeded()
                    for (const problem of (await visits[route](page)).filter(Boolean)) report(problem, where)
                }

                // The layout part draws blank squares instead of pictures. Here they are real, and none takes another shape than its place.
                // The sizes are whole pixels, so a very flat picture may be off by the one that rounding costs
                const shapes = await page.evaluate(async () => {
                    const pictures = [...document.querySelectorAll("main img")].filter((picture) => picture.checkVisibility())
                    await Promise.all(pictures.map((picture) => ((picture.loading = "eager"), picture.decode().catch(() => {}))))
                    return pictures
                        .filter((picture) => !picture.closest(".parts") && Math.abs(picture.offsetHeight - (picture.offsetWidth * picture.getAttribute("height")) / picture.getAttribute("width")) > 1)
                        .map((picture) => `${picture.getAttribute("src").split("/").at(-1)} is ${picture.offsetWidth} by ${picture.offsetHeight}`)
                })
                for (const shape of new Set(shapes)) report(`a loaded picture changes its place: ${shape}`, where)

                // While a passage is read, its lines are lit and no others
                if (!screen.touch) {
                    const lights = await page.evaluate(async () => {
                        const list = []
                        for (const step of document.querySelectorAll('.step[data-act="reading"]')) {
                            for (const passage of step.querySelectorAll(".passages > [data-lines]")) {
                                if (!step.querySelector("[data-panel]")) continue
                                passage.dispatchEvent(new PointerEvent("pointerenter"))
                                const lit = step.querySelectorAll("[data-lit]").length
                                if (!passage.hasAttribute("data-now") || lit === 0) list.push(`a passage of ${step.id} names ${passage.dataset.lines} and lights ${lit} lines`)
                                passage.dispatchEvent(new PointerEvent("pointerleave"))
                            }
                        }
                        return list
                    })
                    for (const problem of lights) report(problem, where)
                }

                // Motion off: no canvas stays, and each stage shows its drawing again
                await page.evaluate(() => scrollTo(0, 0))
                await page.click(".motion[data-ready]")
                await frames(page)
                const left = await page.evaluate(() => {
                    const list = []
                    if (document.querySelector("[data-act-live]")) list.push("an act stays alive after motion is turned off")
                    for (const host of document.querySelectorAll("[data-host]")) {
                        if (host.querySelector("canvas")) list.push("a canvas stays after motion is turned off")
                        if (!host.querySelector("svg")?.checkVisibility()) list.push("a stage is empty after motion is turned off")
                    }
                    if ([...document.querySelectorAll(".moving-only")].some((control) => control.checkVisibility())) list.push("a control that moves nothing stays after motion is turned off")
                    return list
                })
                for (const problem of left) report(problem, where)
            } finally {
                await context.close()
            }
        })
    })
}
