import { spawn } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { concurrencyOverride, parallelLanes, parsePositiveInt, runBounded } from "../../../scripts/concurrency.mjs"
import { publicBuildConcurrency } from "../docs/build-public.mjs"
import { courseBesidePage, experienceKey, launchBrowser, screens, serveSite, tourKey } from "./lib.mjs"

// The public site built from made-up published versions, with the two things a real one needs from a Pages host read from its own files:
// each version's pages, links and search stay in that version, only the newest is open to search engines, and old addresses redirect.
// Usage: node scripts/checks/versions.mjs. Needs the generated content, so run after a build
const waitFrames = (target) =>
    target.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))

function runNode(args, env = process.env) {
    return new Promise((done, fail) => {
        const child = spawn(process.execPath, args, { env, stdio: ["ignore", "ignore", "inherit"], windowsHide: true })
        child.once("error", fail)
        child.once("close", (code, signal) => {
            if (code === 0) done()
            else
                fail(
                    new Error(
                        `Command ${args.join(" ")} failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`,
                    ),
                )
        })
    })
}

export const deviceKind = (screen) => `${Boolean(screen.touch)}|${screen.dpr ?? 1}|${courseBesidePage(screen)}`
export const pixelArea = (screen) => screen.width * screen.height * (screen.dpr ?? 1) ** 2

function sumPixelArea(group) {
    let total = 0
    for (const screen of group) total += pixelArea(screen)
    return total
}

function partitionByPixelArea(group, parts) {
    const sorted = [...group].sort((a, b) => pixelArea(b) - pixelArea(a))
    if (parts <= 1) return [sorted]
    const bins = Array.from({ length: parts }, () => ({ items: [], area: 0 }))
    for (const screen of sorted) {
        let lightest = 0
        for (let index = 1; index < bins.length; index++) {
            if (
                bins[index].area < bins[lightest].area ||
                (bins[index].area === bins[lightest].area && bins[index].items.length < bins[lightest].items.length)
            ) {
                lightest = index
            }
        }
        bins[lightest].items.push(screen)
        bins[lightest].area += pixelArea(screen)
    }
    return bins.map((bin) => bin.items).filter((items) => items.length > 0)
}

export function planVersionBuildConcurrency(env = process.env) {
    const total = publicBuildConcurrency({ env })
    if (total < 2) return { overlapWithPrimary: false, primary: 1, nightly: 1 }
    const explicit = concurrencyOverride({ env, envVar: "FLUXERLY_PUBLIC_BUILD_CONCURRENCY" })
    if (explicit !== undefined) {
        return { overlapWithPrimary: true, primary: Math.max(1, total - 1), nightly: 1 }
    }
    // On multi-core hosts (>= 2 build lanes), keep Build 1's full lane count so its third version never spills into
    // an extra wave before Playwright starts while nightlyBuild overlaps from the beginning
    return { overlapWithPrimary: true, primary: total, nightly: 1 }
}

export function plannedBrowserCount(concurrency, env = process.env) {
    const explicit = parsePositiveInt(env.BROWSERS)
    if (explicit !== undefined) return Math.min(concurrency, explicit)
    if (env.CHECK_BROWSER) return 1
    return Math.min(concurrency, Math.min(3, Math.max(1, Math.floor(concurrency / 2))))
}

// Group screens by device kind and sidebar layout (narrow sheet vs wide rail), then split oversized groups by pixelArea LPT descending
export function planScreenGroups(screenList, concurrency) {
    const buckets = [...new Set(screenList.map(deviceKind))].map((kind) => {
        const items = screenList.filter((screen) => deviceKind(screen) === kind)
        return { items, parts: 1, totalArea: sumPixelArea(items) }
    })
    let totalGroups = buckets.length
    while (totalGroups < concurrency) {
        let largest = -1
        for (let index = 0; index < buckets.length; index++) {
            const bucket = buckets[index]
            const maxPerPart = Math.ceil(bucket.items.length / bucket.parts)
            if (maxPerPart < 8 || bucket.parts >= bucket.items.length) continue
            if (largest < 0) {
                largest = index
                continue
            }
            const best = buckets[largest]
            const bestPerPart = Math.ceil(best.items.length / best.parts)
            if (
                maxPerPart > bestPerPart ||
                (maxPerPart === bestPerPart && bucket.totalArea / bucket.parts > best.totalArea / best.parts)
            ) {
                largest = index
            }
        }
        if (largest < 0) break
        buckets[largest].parts += 1
        totalGroups += 1
    }
    return buckets
        .flatMap((bucket) => partitionByPixelArea(bucket.items, bucket.parts))
        .sort((a, b) => sumPixelArea(b) - sumPixelArea(a))
}

// Reuse one page per device-kind chunk and reset menu, mobile sheet, focus and scroll state between viewport resizes
export async function checkScreensInMenu({ browsers, siteUrl, concurrency, screenList = screens }) {
    const screenGroups = planScreenGroups(screenList, concurrency)
    let aborted = false
    const started = []
    try {
        const groupProblems = await runBounded(screenGroups, concurrency, (group, groupIndex) => {
            const task = (async () => {
                const first = group[0]
                const context = await browsers[groupIndex % browsers.length].newContext({
                    viewport: { width: first.width, height: first.height },
                    hasTouch: Boolean(first.touch),
                    isMobile: Boolean(first.touch),
                    deviceScaleFactor: first.dpr ?? 1,
                    extraHTTPHeaders: { "x-check-blank-images": "1" },
                })
                try {
                    const small = await context.newPage()
                    await small.addInitScript(
                        ([tour, experience]) => {
                            localStorage.setItem(tour, "1")
                            localStorage.setItem(experience, "still")
                        },
                        [tourKey, experienceKey],
                    )
                    await small.goto(`${siteUrl}/docs/nightly/commands/`, { waitUntil: "load" })
                    await small.evaluate(() => document.fonts.ready.then(() => {}))
                    await waitFrames(small)
                    const found = []
                    for (let index = 0; index < group.length; index++) {
                        if (aborted) break
                        const screen = group[index]
                        if (index > 0) {
                            await small.setViewportSize({ width: screen.width, height: screen.height })
                            await waitFrames(small)
                        }
                        const menuButton = small.locator(".side-open").first()
                        if (await menuButton.isVisible()) await menuButton.click()
                        await small.locator(".version-menu summary").click()
                        const problem = await small.evaluate(() => {
                            const inside = (inner, outer) =>
                                inner.left >= outer.left - 1 &&
                                inner.right <= outer.right + 1 &&
                                inner.top >= outer.top - 1 &&
                                inner.bottom <= outer.bottom + 1
                            const meets = (a, b) =>
                                Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
                                Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)
                            const menu = document.querySelector(".version-menu")
                            for (const number of menu.querySelectorAll(".version-number")) {
                                if (
                                    number.scrollWidth > number.clientWidth + 1 ||
                                    !inside(
                                        number.getBoundingClientRect(),
                                        number.parentElement.getBoundingClientRect(),
                                    )
                                )
                                    return `${number.textContent} is cut`
                                const lines = document.createRange()
                                lines.selectNodeContents(number)
                                if (lines.getClientRects().length > 1)
                                    return `${number.textContent} is split across lines`
                            }
                            for (const badge of menu.querySelectorAll(".version-nightly-ahead, .version-matches-stable")) {
                                const box = badge.getBoundingClientRect()
                                const parent = badge.parentElement
                                if (badge.scrollWidth > badge.clientWidth + 1 || !inside(box, parent.getBoundingClientRect()))
                                    return `${badge.textContent.trim()} is cut`
                                const label = parent.querySelector(".version-label")
                                if (label) {
                                    const labelBox = label.getBoundingClientRect()
                                    if (meets(box, labelBox) || box.top >= labelBox.bottom - 1)
                                        return `${badge.textContent.trim()} wraps off its label line`
                                }
                            }
                            const summary = menu.querySelector("summary")
                            const caret = summary.querySelector(".version-caret").getBoundingClientRect()
                            if (
                                !inside(caret, summary.getBoundingClientRect()) ||
                                [...summary.children].some(
                                    (child) =>
                                        !child.matches(".version-caret") && meets(child.getBoundingClientRect(), caret),
                                )
                            )
                                return "the caret overlaps the version"
                            const list = menu.querySelector(".version-list").getBoundingClientRect()
                            if (!inside(list, document.querySelector(".docs-side").getBoundingClientRect()))
                                return "the list leaves the sidebar"
                            // The open list lies over no row of the sidebar, which its edge would cut in half. A row scrolled out of the course's own
                            // view counts only where that view shows it
                            const view = document.querySelector(".course-scroll").getBoundingClientRect()
                            for (const row of document.querySelectorAll(".docs-side :is(a, summary, button, p)")) {
                                if (menu.contains(row)) continue
                                const box = row.getBoundingClientRect()
                                const seen = row.closest(".course-scroll")
                                    ? {
                                          left: box.left,
                                          right: box.right,
                                          top: Math.max(box.top, view.top),
                                          bottom: Math.min(box.bottom, view.bottom),
                                      }
                                    : box
                                if (box.width > 0 && seen.bottom > seen.top && meets(seen, list))
                                    return `the open list lies over ${row.textContent.trim().slice(0, 30)}`
                            }
                            return ""
                        })
                        if (problem) found.push(`${screen.name}: ${problem}`)
                        // Reset menu, mobile sheet, focus and scroll state before resizing to the next screen
                        if (index + 1 < group.length) {
                            await small.evaluate(() => {
                                const menu = document.querySelector(".version-menu")
                                if (menu) menu.open = false
                                const list = document.querySelector(".version-list")
                                if (list) list.scrollTop = 0
                                if (document.querySelector("[data-side][data-open]"))
                                    document.querySelector("button[data-side-close]")?.click()
                                const course = document.querySelector(".course-scroll")
                                if (course) course.scrollTop = 0
                                window.scrollTo({ top: 0, left: 0, behavior: "instant" })
                                if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
                            })
                        }
                    }
                    return found
                } catch (error) {
                    aborted = true
                    throw error
                } finally {
                    await context.close()
                }
            })()
            task.catch(() => {})
            started.push(task)
            return task
        })
        return groupProblems.flat()
    } catch (error) {
        aborted = true
        await Promise.allSettled(started)
        throw error
    }
}

async function main() {
    // Astro moves files into its output, so the build stays on the project's own disk
    await mkdir(".astro", { recursive: true })
    const temporary = await mkdtemp(resolve(".astro/versions-"))
    const released = join(temporary, "released")
    const out = join(temporary, "dist")
    const content = resolve("content")
    const sourceCommit = "a".repeat(40)
    const files = []
    for (const entry of await readdir(content, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue
        const path = join(entry.parentPath, entry.name)
        files.push({ path: relative(content, path).replaceAll("\\", "/"), content: await readFile(path, "utf8") })
    }
    const nightly = "1000.2.0-nightly.20261101.1"
    const staleNightly = "1000.1.0-nightly.20261101.1"
    const stable = "1000.1.0"
    const older = "1000.0.0"
    // Each version names the Fluxer commit its own snapshot was checked against: The older one gets another pin, and the newest keeps the generated one
    const endpointsFile = files.find((file) => file.path === "reference/endpoints.json")
    const generatedPin = JSON.parse(endpointsFile.content).source.fluxer.commit
    const olderPin = "b".repeat(40)
    const olderEndpoints = JSON.parse(endpointsFile.content)
    olderEndpoints.source.fluxer.commit = olderPin
    const filesOf = (version) =>
        version === older
            ? files.map((file) =>
                  file === endpointsFile ? { ...file, content: JSON.stringify(olderEndpoints) } : file,
              )
            : files
    await mkdir(released, { recursive: true })
    for (const version of [stable, older, nightly])
        await writeFile(
            join(released, `${version}.json`),
            JSON.stringify({ schemaVersion: 3, version, sourceCommit, files: filesOf(version) }),
        )
    // npm's registry document for the made-up versions, with the older one deprecated, as npm marks one
    const deprecation = "Upgrade to 1000.1.0 or newer"
    const registry = join(temporary, "registry.json")
    await writeFile(
        registry,
        JSON.stringify({
            versions: { [stable]: {}, [nightly]: {}, [staleNightly]: {}, [older]: { deprecated: deprecation } },
        }),
    )

    // Before the first Stable there's only Nightly, and npm's plain install wouldn't be what the homepage describes.
    // Prepare the isolated nightly-only snapshot before Build 1 so hosts with >= 2 build lanes can run both builds concurrently
    const nightlyOnly = join(temporary, "nightly-only")
    const nightlyOut = join(temporary, "nightly-out")
    await mkdir(nightlyOnly, { recursive: true })
    await writeFile(
        join(nightlyOnly, `${nightly}.json`),
        JSON.stringify({ schemaVersion: 3, version: nightly, sourceCommit, files }),
    )
    // When Stable is newer than or equal to Nightly, /docs/nightly/ redirects to /docs/ and Nightly stays visible as a disabled menu row
    const matchedReleased = join(temporary, "matched-released")
    const matchedOut = join(temporary, "matched-out")
    await mkdir(matchedReleased, { recursive: true })
    for (const version of [stable, staleNightly])
        await writeFile(
            join(matchedReleased, `${version}.json`),
            JSON.stringify({ schemaVersion: 3, version, sourceCommit, files }),
        )
    const buildPlan = planVersionBuildConcurrency()
    const startFixtureBuild = (fixtureDir, outputDir) => {
        const build = runNode(
            [
                "scripts/docs/build-public.mjs",
                "--released",
                fixtureDir,
                "--out",
                outputDir,
                "--registry",
                registry,
                "--skip-search",
            ],
            {
                ...process.env,
                DOCS_BUILD_DATE: "",
                DOCS_SKIP_PLAYGROUND: "1",
                FLUXERLY_PUBLIC_BUILD_CONCURRENCY: String(buildPlan.nightly),
            },
        )
        build.catch(() => {})
        return build
    }
    const startNightlyBuild = () => startFixtureBuild(nightlyOnly, nightlyOut)
    const startMatchedBuild = () => startFixtureBuild(matchedReleased, matchedOut)

    const problems = []
    const expect = (ok, message) => ok || problems.push(message)
    let nightlyBuild
    let matchedBuild
    try {
        if (buildPlan.overlapWithPrimary) nightlyBuild = startNightlyBuild()

        await runNode(["scripts/docs/build-public.mjs", "--released", released, "--out", out, "--registry", registry], {
            ...process.env,
            DOCS_BUILD_DATE: "2026-11-01",
            DOCS_SKIP_PLAYGROUND: "1",
            FLUXERLY_PUBLIC_BUILD_CONCURRENCY: String(buildPlan.primary),
        })

        // On low-core and 4-core CI hosts, keep peak Astro builds at 1 during Build 1 and overlap secondary builds with Playwright instead
        if (!nightlyBuild) nightlyBuild = startNightlyBuild()
        matchedBuild = nightlyBuild.then(() => startMatchedBuild())
        matchedBuild.catch(() => {})

        const read = (path) => readFile(join(out, path), "utf8")
        const newest = await read("docs/commands/index.html")
        const other = await read("docs/nightly/commands/index.html")
        expect(
            newest.includes('rel="canonical"') && !newest.includes('name="robots"'),
            "the newest version's pages must be open to search engines",
        )
        expect(
            !other.includes('rel="canonical"') && other.includes('name="robots" content="noindex, nofollow"'),
            "another version's pages must stay out of search results",
        )
        expect(
            other.includes('href="/docs/nightly/quick-start/"') && !other.includes('href="/docs/quick-start/"'),
            "another version's links must stay in that version",
        )
        expect(
            (await read("docs/nightly/quick-start/index.html")).includes(`@neontechspace/fluxerly@${nightly}`),
            "another version's pages must install that version",
        )
        const sitemap = await read("sitemap.xml")
        expect(
            sitemap.includes("docs/commands/</loc><lastmod>2026-11-01</lastmod>") &&
                sitemap.includes("neontechspace.com/commands/</loc><lastmod>2026-11-01</lastmod>") &&
                newest.includes('"dateModified":"2026-11-01"') && newest.includes('"datePublished":"2026-11-01"'),
            "The explicit fixture date must apply to the sitemap and article dates",
        )
        expect(
            sitemap.includes("/docs/api/effect/</loc>") &&
                !sitemap.includes("/docs/api/effect/client/</loc>") &&
                !/\/docs\/api\/(?:js-ts|testing)\/[^/]*error\/<\/loc>/i.test(sitemap),
            "the sitemap must keep Effect index pages and exclude thin error classes and Effect detail twins",
        )
        expect(!sitemap.includes("/docs/nightly/"), "the sitemap must list only the newest version")
        const headers = await read("_headers")
        expect(
            headers.includes("/docs/nightly/*\n  ! X-Robots-Tag\n  X-Robots-Tag: noindex, nofollow") &&
                headers.includes(`/docs/${older}/*\n  ! X-Robots-Tag\n  X-Robots-Tag: noindex, nofollow`),
            "every non-newest version tree must carry the noindex, nofollow header",
        )
        const headerRuleCount = headers.split(/\r?\n/).filter((line) => line.startsWith("/")).length
        expect(
            headerRuleCount <= 100,
            `built _headers must stay within Cloudflare's 100-rule limit (got ${headerRuleCount})`,
        )
        const robots = await read("robots.txt")
        const robotDisallows = robots
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => /^disallow:/i.test(line))
            .map((line) => line.replace(/^disallow:\s*/i, ""))
            .sort()
        expect(
            JSON.stringify(robotDisallows) ===
                JSON.stringify([
                    "/api/",
                    "/cdn-cgi/",
                    "/deployment.json",
                    "/docs/*/pagefind/",
                    "/docs/*/peek.json",
                    "/docs/peek.json",
                    "/pagefind/",
                    "/playground/ts-manifest.json",
                ]),
            `robots.txt must keep versioned docs, 404 and Markdown files crawlable (got ${JSON.stringify(robotDisallows)})`,
        )
        const olderPage = await read(`docs/${older}/commands/index.html`)
        expect(
            olderPage.includes('name="robots" content="noindex, nofollow"'),
            "an older version's pages must stay out of search results",
        )
        expect(
            olderPage.includes(`href="/docs/${older}/quick-start/"`),
            "an older version's links must stay in that version",
        )
        expect(
            (await read(`docs/${older}/quick-start/index.html`)).includes(`@neontechspace/fluxerly@${older}`),
            "an older version's pages must install that version",
        )
        expect(
            /<summary[^>]*>\s*(?:<span class="sr-only"[^>]*>[^<]*<\/span>\s*)?<span class="version-label"[^>]*>[\s\S]*?1000\.0\.0/.test(
                olderPage,
            ),
            "an older version's pages must say which version they show",
        )
        // The pin shows in the sidebar of every page and at the end of the overview, from the version's own snapshot
        const pinLink = (commit) =>
            new RegExp(
                `<a href="https://github\\.com/fluxerapp/fluxer/commit/${commit}"[^>]*data-fluxer-pin="${commit}"[^>]*>\\s*${commit.slice(0, 7)}\\s*</a>`,
                "g",
            )
        const pinCount = (page, commit) => page.match(pinLink(commit))?.length ?? 0
        expect(
            pinCount(newest, generatedPin) === 1 && pinCount(other, generatedPin) === 1,
            "the newest and nightly pages must name their snapshot's Fluxer commit once",
        )
        expect(
            pinCount(olderPage, olderPin) === 1 && !olderPage.includes(generatedPin),
            "an older version's pages must name the Fluxer commit from its own snapshot, not today's",
        )
        expect(
            pinCount(await read(`docs/${older}/index.html`), olderPin) === 2,
            "an older version's overview must name its Fluxer commit in the sidebar and in the page",
        )
        expect(
            pinCount(await read("docs/index.html"), generatedPin) === 2,
            "the overview must name its Fluxer commit in the sidebar and in the page",
        )
        expect(
            /version-list[\s\S]*Older Versions/.test(newest) && newest.includes(`data-docs-version="/docs/${older}/"`),
            "the newest pages must offer the older versions",
        )
        // npm's deprecation shows in every version's menu and on the deprecated version's own pages, and nowhere else
        const menuEntry = (page, version) =>
            new RegExp(`<button\\b[^>]*data-docs-version="/docs/${version.replaceAll(".", "\\.")}/"[^>]*>[\\s\\S]*?</button>`).exec(
                page,
            )?.[0] ?? ""
        expect(
            !/<a\b[^>]*data-docs-version="\/docs\/(?:nightly|\d+\.)/i.test(newest),
            "older and nightly version menu entries must stay <button> controls, never crawlable <a> links",
        )
        expect(
            menuEntry(newest, older).includes("version-deprecated") &&
                menuEntry(other, older).includes("version-deprecated"),
            "the version menu must mark a version npm deprecated",
        )
        expect(
            !/version-deprecated/.test(menuEntry(newest, "nightly")) &&
                (newest.match(/class="version-deprecated"/g)?.length ?? 0) === 1,
            "the version menu must mark only the deprecated version",
        )
        expect(
            olderPage.includes("version-note") && olderPage.includes(deprecation) && !newest.includes("version-note"),
            "a deprecated version's pages must say so with npm's message, and only its pages",
        )
        // When a live Nightly is strictly newer than Stable, Stable's summary shows the violet Newer Nightly pill and Nightly's row shows Newer
        const summaryHtml = (page) =>
            /<details[^>]*class="version-menu"[^>]*>\s*<summary[^>]*>[\s\S]*?<\/summary>/.exec(page)?.[0] ?? ""
        expect(
            summaryHtml(newest).includes("version-nightly-ahead") &&
                summaryHtml(newest).includes("version-nightly-dot") &&
                summaryHtml(newest).includes("Newer Nightly"),
            "Stable must show the Newer Nightly pill when a live Nightly is strictly newer",
        )
        expect(
            menuEntry(newest, "nightly").includes("version-nightly-ahead") &&
                menuEntry(newest, "nightly").includes("Newer") &&
                menuEntry(other, "nightly").includes("version-nightly-ahead"),
            "the Nightly menu row must show the Newer pill when strictly newer than Stable",
        )
        expect(
            !summaryHtml(other).includes("version-nightly-ahead") &&
                !summaryHtml(olderPage).includes("version-nightly-ahead"),
            "Nightly and deprecated older summaries must not show the Newer Nightly pill",
        )
        expect(
            other.includes(`"https://fluxerly.neontechspace.com/docs/nightly/commands/`) &&
                !other.includes(`"https://fluxerly.neontechspace.com/docs/commands/`),
            "another version's share address and structured data must name that version",
        )
        expect(
            (await read("docs/nightly/quick-start.md")).includes("https://fluxerly.neontechspace.com/docs/nightly/"),
            "another version's Markdown links must stay in that version",
        )
        // The text files for AI tools: Every link is a full address, guides link to their Markdown, and the reference carries real signatures
        const readOptional = (path) => read(path).catch(() => null)
        const reference = await read("docs/nightly/llms-reference.txt")
        const index = await read("docs/nightly/llms.txt")
        const rootIndex = await read("llms.txt")
        expect(
            index.includes("https://fluxerly.neontechspace.com/docs/nightly/quick-start.md"),
            "a version's llms.txt must list that version's Markdown",
        )
        expect(
            index.includes(`https://fluxerly.neontechspace.com/docs/llms.txt`),
            "a version's llms.txt must name the other versions",
        )
        expect(
            index.includes("https://fluxerly.neontechspace.com/docs/nightly/changelog/"),
            "a version's llms.txt must keep the docs menu's other links",
        )
        const [codesMd, endpointsMd, nightlyCodesMd, nightlyEndpointsMd] = await Promise.all([
            readOptional("docs/codes.md"),
            readOptional("docs/api/endpoints.md"),
            readOptional("docs/nightly/codes.md"),
            readOptional("docs/nightly/api/endpoints.md"),
        ])
        expect(
            codesMd !== null && codesMd.includes(stable),
            "docs/codes.md must exist and name the newest version",
        )
        expect(
            endpointsMd !== null && endpointsMd.includes(stable),
            "docs/api/endpoints.md must exist and name the newest version",
        )
        expect(
            nightlyCodesMd !== null && nightlyCodesMd.includes(nightly),
            "docs/nightly/codes.md must exist and name the nightly version",
        )
        expect(
            nightlyEndpointsMd !== null && nightlyEndpointsMd.includes(nightly),
            "docs/nightly/api/endpoints.md must exist and name the nightly version",
        )
        expect(
            rootIndex.includes("https://fluxerly.neontechspace.com/docs/codes.md") &&
                rootIndex.includes("https://fluxerly.neontechspace.com/docs/api/endpoints.md"),
            "llms.txt must link docs/codes.md and docs/api/endpoints.md",
        )
        expect(
            index.includes("https://fluxerly.neontechspace.com/docs/nightly/codes.md") &&
                index.includes("https://fluxerly.neontechspace.com/docs/nightly/api/endpoints.md"),
            "docs/nightly/llms.txt must link docs/nightly/codes.md and docs/nightly/api/endpoints.md",
        )
        expect(
            reference.includes("Page: https://fluxerly.neontechspace.com/docs/nightly/api/") &&
                /^- `createClient<F extends .+>\(.+\): Client</m.test(reference),
            "the condensed reference must hold page links and signatures",
        )
        expect(!/&(?:lt|gt|amp|quot);/.test(reference), "the condensed reference must be plain text, not HTML")
        expect(
            /#### interface TextChannelCreate[\s\S]*?- Inherits from `ChannelCreateBase`: [^\n]*`name`/.test(reference),
            "the condensed reference must name inherited members",
        )
        expect(
            /^- \[`client\.connect`\]\(https:\/\/fluxerly\.neontechspace\.com\/docs\/nightly\/api\//m.test(
                await read("docs/nightly/api/tasks.md"),
            ),
            "the methods by task must link to the reference",
        )
        expect(
            /\]\(https:\/\/fluxerly\.neontechspace\.com\/docs\/nightly\/[\w-]+\.md/.test(
                await read("docs/nightly/quick-start.md"),
            ) && !/\]\(\/docs\//.test(await read("docs/nightly/llms-full.txt")),
            "guide links must be full addresses to Markdown",
        )
        // Each guide offers a Copy as Markdown button in its own version without emitting HTML alternate links that pull search crawlers into .md or llms.txt trees
        expect(
            newest.includes('data-copy-markdown="/docs/commands.md"'),
            "the newest version's guides must offer Copy as Markdown for their own Markdown route",
        )
        expect(
            other.includes('data-copy-markdown="/docs/nightly/commands.md"'),
            "another version's guides must offer Copy as Markdown for their own versioned Markdown route",
        )
        const hasAlternateCrawlLink = (html) =>
            [...html.matchAll(/<link\b([^>]*)>/gi)].some(([, attrs]) => {
                const rel = /\brel=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs ?? "")
                const href = /\bhref=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs ?? "")
                const relVal = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? "").toLowerCase().split(/\s+/)
                const hrefVal = href?.[1] ?? href?.[2] ?? href?.[3] ?? ""
                return relVal.includes("alternate") && /(?:llms|\.md|\.txt)(?:[?#]|$)/i.test(hrefVal)
            })
        expect(
            !hasAlternateCrawlLink(newest) && !hasAlternateCrawlLink(other) && !hasAlternateCrawlLink(await read("index.html")),
            "HTML pages must not emit rel=alternate links to Markdown or llms.txt regardless of attribute order",
        )
        expect(
            !(await read("docs/changelog/index.html")).includes("data-copy-markdown"),
            "a page with no Markdown must not offer to copy it",
        )
        // Every docs page links its version's AI index in its menu with rel="nofollow" and never emits head alternate links
        for (const [name, page] of [
            ["another version's guide", other],
            ["another version's reference page", await read("docs/nightly/api/index.html")],
        ]) {
            expect(!hasAlternateCrawlLink(page), `${name} must not emit a head rel=alternate link to llms.txt or Markdown`)
            expect(
                /<a [^>]*href="\/docs\/nightly\/llms\.txt"[^>]*rel="nofollow"/.test(page),
                `${name} must link its version's llms.txt in its menu with rel="nofollow"`,
            )
        }
        expect(!index.includes("nightly/llms.txt"), "a version's llms.txt must not list itself")
        expect(
            !index.includes("## What Fluxerly includes") &&
                rootIndex.includes("https://fluxerly.neontechspace.com/raw/") &&
                rootIndex.includes("https://fluxerly.neontechspace.com/cli/"),
            "only the newest version's llms.txt must list the feature pages including /cli/",
        )
        // Apps that show link previews skip a share picture they find too heavy
        const shareImage =
            /property="og:image" content="https:\/\/fluxerly\.neontechspace\.com\/([^"]+)"/.exec(newest)?.[1] ?? ""
        expect(
            shareImage && (await readFile(join(out, shareImage))).length < 300_000,
            "the share picture must exist and stay under 300 KB",
        )
        for (const [name, page] of [
            ["the newest guide", newest],
            ["another version's guide", other],
            ["the homepage", await read("index.html")],
            ["the 404 page", await read("404.html")],
        ]) {
            expect(
                page.includes('<meta name="theme-color" content="#191478"'),
                `${name} must carry the blue-purple theme color`,
            )
        }
        // Every icon file must be one the site can load: Named in the built pages, or in the hero's sky or on the Playground's stage, which build
        // their names as they run
        const builtText = await Promise.all(
            (await readdir(out, { recursive: true, withFileTypes: true }))
                .filter((entry) => entry.isFile() && /\.(html|js|css|json)$/.test(entry.name))
                .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")),
        )
        const skyIcons = [...(await readFile("src/scene/companion-specs.ts", "utf8")).matchAll(/slug: "([^"]+)"/g)].map(
            (match) => match[1],
        )
        const presets = await readFile("src/islands/playground-presets.ts", "utf8")
        const stageIcons = [
            ...(/const presetIcons[^{]*\{([^}]+)\}/.exec(presets)?.[1] ?? "").matchAll(/: "([^"]+)"/g),
            ...presets.matchAll(/\?\? "([a-z-]+)"/g),
        ].map((match) => match[1])
        expect(stageIcons.length > 10, "the check must find the icons of the Playground's bots")
        const iconFiles = new Set(await readdir(join(out, "art/icons")))
        for (const slug of new Set(stageIcons))
            for (const file of ["160.webp", "640.webp", "160.avif", "320.avif", "640.avif", "1200.avif"])
                expect(iconFiles.has(`${slug}-${file}`), `the Playground needs the icon file ${slug}-${file}`)
        const running = [...skyIcons, ...stageIcons]
        for (const entry of await readdir(join(out, "art/icons"), { withFileTypes: true })) {
            if (!entry.isFile()) continue
            const named = builtText.some((text) => text.includes(`/art/icons/${entry.name}`))
            expect(
                named || running.some((slug) => entry.name.startsWith(`${slug}-`)),
                `the icon file ${entry.name} is never used`,
            )
        }
        const redirects = await read("_redirects")
        for (const line of ["/docs/latest/* /docs/:splat 302", "/docs/1000.1.0/* /docs/:splat 302"])
            expect(redirects.includes(line), `missing redirect: ${line}`)
        expect(
            (await read("docs/nightly/llms.txt")).includes(nightly) && (await read("llms.txt")).includes(stable),
            "the AI files must name their version",
        )

        const site = await serveSite(out)
        try {
            const concurrency = parallelLanes({ envVar: "WORKERS", perLaneCores: 1, max: 6 })
            const browserCount = plannedBrowserCount(concurrency)
            const browsers = []
            try {
                await Promise.all(
                    Array.from({ length: browserCount }, async () => {
                        browsers.push(await launchBrowser(site.url))
                    }),
                )

                const runInteractiveChecks = async () => {
                    const found = []
                    const check = (ok, message) => ok || found.push(message)
                    const browser = browsers[browsers.length - 1]
                    const mainContext = await browser.newContext()
                    try {
                        const page = await mainContext.newPage()
                        await page.goto(`${site.url}/docs/nightly/commands/`, { waitUntil: "load" })
                        const links = page.locator(".version-list [data-docs-version]")
                        check((await links.count()) === 3, "the menu must offer each version")
                        await page.locator(".version-menu summary").click()
                        check(
                            (await page.locator(".version-list [aria-current] .version-label").textContent()).trim() ===
                                "Nightly",
                            "the menu must mark the version on screen",
                        )
                        await links.first().click()
                        await page.waitForURL(`${site.url}/docs/commands/`)
                        await page.goto(`${site.url}/docs/nightly/commands/`, { waitUntil: "load" })
                        const foundUrl = await page.evaluate(async () => {
                            const pagefind = await import("/docs/nightly/pagefind/pagefind.js")
                            await pagefind.options({ baseUrl: "/docs/nightly/" })
                            await pagefind.init()
                            const { results } = await pagefind.search("prefix command")
                            return results.length ? (await results[0].data()).url : ""
                        })
                        check(
                            foundUrl.startsWith("/docs/nightly/"),
                            `search in a version must stay in it, got ${foundUrl}`,
                        )
                        // Copying a guide as Markdown gives that version's text
                        {
                            const context = await browser.newContext({
                                viewport: { width: 1366, height: 768 },
                                permissions: ["clipboard-read", "clipboard-write"],
                            })
                            try {
                                const copying = await context.newPage()
                                await copying.goto(`${site.url}/docs/nightly/commands/`, { waitUntil: "load" })
                                await copying.locator("[data-copy-markdown]").click()
                                await copying
                                    .locator("[data-copy-markdown][data-copied]")
                                    .waitFor({ timeout: 5000 })
                                    .catch(() => {})
                                const copied = await copying.evaluate(() => navigator.clipboard.readText())
                                check(
                                    copied === (await read("docs/nightly/commands.md")),
                                    "Copy as Markdown must copy this version's Markdown",
                                )
                            } finally {
                                await context.close()
                            }
                        }
                        // Hover explanations work on another version's pages
                        await page.goto(`${site.url}/docs/nightly/commands/`, { waitUntil: "load" })
                        await page
                            .locator('.docs-article a[href^="/docs/nightly/glossary/"], .docs-article [data-peek]')
                            .first()
                            .hover()
                        check(
                            await page
                                .locator(".peek")
                                .first()
                                .waitFor({ state: "visible", timeout: 5000 })
                                .then(
                                    () => true,
                                    () => false,
                                ),
                            "a hover explanation must open on another version's pages",
                        )
                        await page.locator('.docs-article a[href^="/docs/nightly/glossary/"]').first().hover()
                        check(
                            await page
                                .getByText("In the glossary")
                                .first()
                                .waitFor({ state: "visible", timeout: 5000 })
                                .then(
                                    () => true,
                                    () => false,
                                ),
                            "a glossary hover on another version's pages must say it opens the glossary",
                        )
                        await page.goto(`${site.url}/docs/commands/`, { waitUntil: "load" })
                        // Stable's summary carries the Newer Nightly pill cleanly in its accessible name and without growing the button height
                        {
                            const readSummaryAx = async () => {
                                const cdp = await page.context().newCDPSession(page)
                                try {
                                    const { root } = await cdp.send("DOM.getDocument")
                                    const { nodeId } = await cdp.send("DOM.querySelector", {
                                        nodeId: root.nodeId,
                                        selector: ".version-menu summary",
                                    })
                                    const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
                                        nodeId,
                                        fetchRelatives: false,
                                    })
                                    return String(nodes[0]?.name?.value ?? "").replace(/\s+/g, " ")
                                } finally {
                                    await cdp.detach()
                                }
                            }
                            const stableSpoken = await readSummaryAx()
                            const stableShown = await page.evaluate(() =>
                                [
                                    ...document.querySelectorAll(
                                        ".version-menu summary :is(.version-label, .version-number, .version-deprecated, .version-removed, .version-nightly-ahead)",
                                    ),
                                ]
                                    .filter((part) => part.getClientRects().length > 0)
                                    .map((part) => part.textContent.trim())
                                    .join(" "),
                            )
                            check(
                                stableShown.includes("Stable") &&
                                    stableShown.includes("Newer Nightly") &&
                                    stableShown.includes(stable) &&
                                    stableSpoken.includes(stableShown),
                                `Stable's summary button must expose its pill in its accessible name: shows "${stableShown}" and is named "${stableSpoken}"`,
                            )
                            // Check the pill fits on Stable's label line with zero clipping across tight phone, tablet-rail and desktop widths
                            const pillContext = await browser.newContext({
                                viewport: { width: 1440, height: 780 },
                                extraHTTPHeaders: { "x-check-blank-images": "1" },
                            })
                            try {
                                const pillPage = await pillContext.newPage()
                                await pillPage.addInitScript(
                                    ([tour, experience]) => {
                                        localStorage.setItem(tour, "1")
                                        localStorage.setItem(experience, "still")
                                    },
                                    [tourKey, experienceKey],
                                )
                                await pillPage.goto(`${site.url}/docs/nightly/commands/`, { waitUntil: "load" })
                                await pillPage.evaluate(() => document.fonts.ready.then(() => {}))
                                const nightlySummaryHeight = await pillPage.evaluate(
                                    () => document.querySelector(".version-menu summary").getBoundingClientRect().height,
                                )
                                await pillPage.goto(`${site.url}/docs/commands/`, { waitUntil: "load" })
                                await pillPage.evaluate(() => document.fonts.ready.then(() => {}))
                                for (const [width, height] of [
                                    [1440, 780],
                                    [1280, 720],
                                    [900, 700],
                                    [390, 844],
                                    [344, 790],
                                    [320, 568],
                                ]) {
                                    await pillPage.setViewportSize({ width, height })
                                    await waitFrames(pillPage)
                                    const menuButton = pillPage.locator(".side-open").first()
                                    if (await menuButton.isVisible()) await menuButton.click()
                                    const summaryProblem = await pillPage.evaluate((expectedHeight) => {
                                        const inside = (inner, outer) =>
                                            inner.left >= outer.left - 1 &&
                                            inner.right <= outer.right + 1 &&
                                            inner.top >= outer.top - 1 &&
                                            inner.bottom <= outer.bottom + 1
                                        const meets = (a, b) =>
                                            Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
                                            Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)
                                        const summary = document.querySelector(".version-menu summary")
                                        const summaryBox = summary.getBoundingClientRect()
                                        const labelBox = summary.querySelector(".version-label").getBoundingClientRect()
                                        const numberBox = summary
                                            .querySelector(".version-number")
                                            .getBoundingClientRect()
                                        const pill = summary.querySelector(".version-nightly-ahead")
                                        const pillBox = pill.getBoundingClientRect()
                                        const caretBox = summary.querySelector(".version-caret").getBoundingClientRect()
                                        if (pill.scrollWidth > pill.clientWidth + 1 || !inside(pillBox, summaryBox))
                                            return "Newer Nightly pill is cut"
                                        if (meets(pillBox, labelBox) || meets(pillBox, numberBox) || meets(pillBox, caretBox))
                                            return "Newer Nightly pill overlaps label, number or caret"
                                        if (pillBox.top >= labelBox.bottom - 1)
                                            return "Newer Nightly pill wrapped onto a second line"
                                        const pillCenter = (pillBox.top + pillBox.bottom) / 2
                                        const caretCenter = (caretBox.top + caretBox.bottom) / 2
                                        if (Math.abs(pillCenter - caretCenter) > 1.5)
                                            return `Newer Nightly pill center ${pillCenter.toFixed(1)} is not aligned with caret center ${caretCenter.toFixed(1)}`
                                        if (Math.abs(summaryBox.height - expectedHeight) > 1.5)
                                            return `Stable summary height ${summaryBox.height.toFixed(1)} differs from Nightly ${expectedHeight.toFixed(1)}`
                                        return ""
                                    }, nightlySummaryHeight)
                                    check(!summaryProblem, `Stable summary at ${width}x${height}: ${summaryProblem}`)
                                    await pillPage.evaluate(() => {
                                        if (document.querySelector("[data-side][data-open]"))
                                            document.querySelector("button[data-side-close]")?.click()
                                    })
                                }
                            } finally {
                                await pillContext.close()
                            }
                        }
                        await page.locator(".version-menu summary").click()
                        await page.locator(`.version-list [data-docs-version="/docs/${older}/"]`).click()
                        await page.waitForURL(`${site.url}/docs/${older}/commands/`)
                        check(
                            (await page.locator(".version-menu summary .version-number").textContent()).trim() ===
                                older,
                            "the menu must show the older version",
                        )
                        // The version on screen looks chosen, not faded: An older version is its row's only word, and it is as bright as the row
                        await page.locator(".version-menu summary").click()
                        const looks = await page.evaluate(() => {
                            const bright = (number) =>
                                getComputedStyle(number).color === getComputedStyle(number.parentElement).color &&
                                getComputedStyle(number).opacity === "1"
                            const label = document.querySelector(".version-menu summary .version-label")
                            return {
                                listed: bright(document.querySelector(".version-list [aria-current] .version-number")),
                                summary: !label.hidden && label.getClientRects().length > 0 && bright(label),
                            }
                        })
                        // The button's accessible name holds the words it shows, so speech input that says "Older Version" reaches it
                        {
                            const cdp = await page.context().newCDPSession(page)
                            const { root } = await cdp.send("DOM.getDocument")
                            const { nodeId } = await cdp.send("DOM.querySelector", {
                                nodeId: root.nodeId,
                                selector: ".version-menu summary",
                            })
                            const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
                                nodeId,
                                fetchRelatives: false,
                            })
                            const spoken = String(nodes[0]?.name?.value ?? "").replace(/\s+/g, " ")
                            const shown = await page.evaluate(() =>
                                [
                                    ...document.querySelectorAll(
                                        ".version-menu summary :is(.version-label, .version-number, .version-deprecated, .version-removed, .version-nightly-ahead)",
                                    ),
                                ]
                                    .filter((part) => part.getClientRects().length > 0)
                                    .map((part) => part.textContent.trim())
                                    .join(" "),
                            )
                            check(
                                shown.includes("Older Version") && shown.includes(older) && spoken.includes(shown),
                                `the menu's button must be named with the words it shows: it shows "${shown}" and is named "${spoken}"`,
                            )
                            await cdp.detach()
                        }
                        check(looks.listed, "the menu's chosen older version must be as bright as its row, not faded")
                        check(
                            looks.summary,
                            "the menu's button must name an older version as brightly as Stable and Nightly",
                        )
                    } finally {
                        await mainContext.close()
                    }
                    return found
                }

                // A long list of versions scrolls inside the menu, doesn't move the page, and stays reachable on short and phone screens
                const runScrollChecks = () =>
                    runBounded(
                        [
                            [1366, 768, false],
                            [1024, 500, false],
                            [844, 390, true],
                            [390, 844, true],
                        ],
                        concurrency,
                        async ([width, height, touch], index) => {
                            const context = await browsers[(index + 1) % browsers.length].newContext({
                                viewport: { width, height },
                                hasTouch: touch,
                                isMobile: touch,
                                extraHTTPHeaders: { "x-check-blank-images": "1" },
                            })
                            try {
                                const small = await context.newPage()
                                await small.addInitScript(([key]) => localStorage.setItem(key, "1"), [tourKey])
                                await small.goto(`${site.url}/docs/commands/`, { waitUntil: "load" })
                                // On a narrow screen the sidebar is a sheet behind this button
                                const menuButton = small.locator(".side-open").first()
                                if (await menuButton.isVisible()) await menuButton.click()
                                await small.evaluate(() => {
                                    const list = document.querySelector(".version-list")
                                    const row = [...list.querySelectorAll("[data-docs-version]")].at(-1)
                                    for (let index = 0; index < 30; index++) list.append(row.cloneNode(true))
                                })
                                await small.locator(".version-menu summary").click()
                                const result = await small.evaluate(async () => {
                                    const list = document.querySelector(".version-list")
                                    const page = scrollY
                                    list.scrollTop = list.scrollHeight
                                    await new Promise((done) =>
                                        requestAnimationFrame(() => requestAnimationFrame(done)),
                                    )
                                    const last = list.lastElementChild.getBoundingClientRect()
                                    return {
                                        scrolls: list.scrollHeight > list.clientHeight,
                                        moved: list.scrollTop > 0,
                                        bottom: list.getBoundingClientRect().bottom,
                                        last: last.bottom,
                                        page: scrollY - page,
                                        overscroll: getComputedStyle(list).overscrollBehaviorY,
                                        height: innerHeight,
                                    }
                                })
                                return { where: `${width}x${height}`, result }
                            } finally {
                                await context.close()
                            }
                        },
                    )

                // Run interactive checks, all-screen menu checks and long-list scroll checks concurrently across isolated contexts
                const playwrightTasks = [
                    runInteractiveChecks(),
                    checkScreensInMenu({ browsers, siteUrl: site.url, concurrency }),
                    runScrollChecks(),
                ]
                for (const task of playwrightTasks) task.catch(() => {})
                try {
                    const [interactiveProblems, cutAt, scrollChecks] = await Promise.all(playwrightTasks)
                    problems.push(...interactiveProblems)
                    // Every version reads whole in the menu on every screen the screen check covers, a nightly's long number too, and the menu keeps its shape
                    expect(!cutAt.length, `every version must read whole in the menu: ${cutAt.slice(0, 6).join(", ")}`)
                    for (const { where, result } of scrollChecks) {
                        expect(result.scrolls && result.moved, `the version list must scroll at ${where}`)
                        expect(
                            result.overscroll === "contain" && result.page === 0,
                            `the version list's scroll must not move the page at ${where}`,
                        )
                        expect(result.last <= result.bottom + 1, `the last version must be reachable at ${where}`)
                    }

                    // Verify the Stable >= Nightly build interactively while the browser pool is still open
                    await matchedBuild
                    const matchedSite = await serveSite(matchedOut)
                    try {
                        const matchedContext = await browsers[0].newContext({
                            viewport: { width: 1440, height: 780 },
                            extraHTTPHeaders: { "x-check-blank-images": "1" },
                        })
                        try {
                            const matchedPage = await matchedContext.newPage()
                            await matchedPage.addInitScript(
                                ([tour, experience]) => {
                                    localStorage.setItem(tour, "1")
                                    localStorage.setItem(experience, "still")
                                },
                                [tourKey, experienceKey],
                            )
                            await matchedPage.goto(`${matchedSite.url}/docs/commands/`, { waitUntil: "load" })
                            await matchedPage.evaluate(() => document.fonts.ready.then(() => {}))
                            for (const [width, height] of [
                                [1440, 780],
                                [900, 700],
                                [390, 844],
                                [320, 568],
                            ]) {
                                await matchedPage.setViewportSize({ width, height })
                                await waitFrames(matchedPage)
                                const menuButton = matchedPage.locator(".side-open").first()
                                if (await menuButton.isVisible()) await menuButton.click()
                                await matchedPage.locator(".version-menu summary").click()
                                const disabledProblem = await matchedPage.evaluate(() => {
                                    const inside = (inner, outer) =>
                                        inner.left >= outer.left - 1 &&
                                        inner.right <= outer.right + 1 &&
                                        inner.top >= outer.top - 1 &&
                                        inner.bottom <= outer.bottom + 1
                                    const meets = (a, b) =>
                                        Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
                                        Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)
                                    const list = document.querySelector(".version-list")
                                    const disabled = list?.querySelector('.version-disabled[aria-disabled="true"]')
                                    if (!disabled) return "missing disabled Nightly row"
                                    if (list.querySelectorAll("[data-docs-version]").length !== 1)
                                        return "expected only Stable to be selectable when Stable >= Nightly"
                                    const listBox = list.getBoundingClientRect()
                                    const rowBox = disabled.getBoundingClientRect()
                                    const labelBox = disabled.querySelector(".version-label").getBoundingClientRect()
                                    const badge = disabled.querySelector(".version-matches-stable")
                                    const badgeBox = badge.getBoundingClientRect()
                                    const noteBox = disabled
                                        .querySelector(".version-disabled-note")
                                        .getBoundingClientRect()
                                    if (!inside(rowBox, listBox) || !inside(noteBox, rowBox))
                                        return "disabled Nightly row is cut"
                                    if (badge.scrollWidth > badge.clientWidth + 1 || !inside(badgeBox, rowBox))
                                        return "Matches Stable badge is cut"
                                    if (meets(badgeBox, labelBox) || badgeBox.top >= labelBox.bottom - 1)
                                        return "Matches Stable badge wraps off Nightly line"
                                    return ""
                                })
                                expect(
                                    !disabledProblem,
                                    `disabled Nightly menu at ${width}x${height}: ${disabledProblem}`,
                                )
                                await matchedPage.locator('.version-list .version-disabled[aria-disabled="true"]').click()
                                await waitFrames(matchedPage)
                                expect(
                                    matchedPage.url() === `${matchedSite.url}/docs/commands/` &&
                                        (await matchedPage.evaluate(
                                            () => Boolean(document.querySelector(".version-menu")?.open),
                                        )),
                                    `clicking the disabled Nightly row at ${width}x${height} must not navigate or close the menu`,
                                )
                                await matchedPage.evaluate(() => {
                                    const menu = document.querySelector(".version-menu")
                                    if (menu) menu.open = false
                                    if (document.querySelector("[data-side][data-open]"))
                                        document.querySelector("button[data-side-close]")?.click()
                                })
                            }
                        } finally {
                            await matchedContext.close()
                        }
                    } finally {
                        matchedSite.close()
                    }
                } finally {
                    await Promise.allSettled(playwrightTasks)
                }
            } finally {
                await Promise.all(browsers.map((instance) => instance.close()))
            }
        } finally {
            site.close()
        }

        await nightlyBuild
        const home = await readFile(join(nightlyOut, "index.html"), "utf8")
        expect(
            home.includes("npm install --save-exact @neontechspace/fluxerly@nightly") &&
                home.includes("npx @neontechspace/fluxerly@nightly init"),
            "with no Stable yet, the homepage must install the nightly",
        )
        const nightlyOnlyDocs = await readFile(join(nightlyOut, "docs/commands/index.html"), "utf8")
        const nightlySitemap = await readFile(join(nightlyOut, "sitemap.xml"), "utf8")
        expect(
            nightlySitemap.includes("docs/commands/</loc></url>") && !/"date(?:Published|Modified)":/.test(nightlyOnlyDocs),
            "Unknown snapshot history must omit the dates from both the sitemap and the article",
        )
        expect(
            nightlyOnlyDocs.includes("version-single") &&
                nightlyOnlyDocs.includes("Nightly") &&
                !nightlyOnlyDocs.includes("version-disabled") &&
                !nightlyOnlyDocs.includes("version-nightly-ahead"),
            "with no Stable yet, Nightly must remain the active single version and never appear disabled",
        )
        for (const path of ["index.html", "first-reply/index.html", "cli/index.html"]) {
            const words = (await readFile(join(nightlyOut, path), "utf8")).replace(/<[^>]+>/g, "")
            expect(
                !/@neontechspace\/fluxerly (?:init|$)/m.test(words),
                `with no Stable yet, ${path} must not offer an untagged command`,
            )
        }

        await matchedBuild
        const hasStaleNightlyDir = await access(join(matchedOut, "docs/nightly")).then(
            () => true,
            () => false,
        )
        expect(!hasStaleNightlyDir, "when Stable >= Nightly, /docs/nightly/ must not be built")
        const matchedRedirects = await readFile(join(matchedOut, "_redirects"), "utf8")
        for (const line of ["/docs/nightly /docs/ 302", "/docs/nightly/* /docs/:splat 302"]) {
            expect(matchedRedirects.includes(line), `when Stable >= Nightly, missing redirect: ${line}`)
        }
        const matchedLlms = await readFile(join(matchedOut, "llms.txt"), "utf8")
        const matchedDocsLlms = await readFile(join(matchedOut, "docs/llms.txt"), "utf8")
        expect(
            !matchedLlms.includes("/docs/nightly/") && !matchedDocsLlms.includes("/docs/nightly/"),
            "when Stable >= Nightly, llms.txt must not link to a non-existent /docs/nightly/ build",
        )
        const matchedDocs = await readFile(join(matchedOut, "docs/commands/index.html"), "utf8")
        expect(
            matchedDocs.includes('<details class="version-menu"') &&
                !matchedDocs.includes("version-single") &&
                !summaryHtml(matchedDocs).includes("version-nightly-ahead") &&
                matchedDocs.includes('class="version-disabled" aria-disabled="true"') &&
                matchedDocs.includes("Matches Stable") &&
                matchedDocs.includes(`Stable ${stable} includes the latest changes`) &&
                !matchedDocs.includes('data-docs-version="/docs/nightly/"'),
            "when Stable >= Nightly, the menu must stay openable with Nightly shown as disabled Matches Stable",
        )
    } finally {
        if (nightlyBuild) await Promise.allSettled([nightlyBuild])
        if (matchedBuild) await Promise.allSettled([matchedBuild])
        await rm(temporary, { recursive: true, force: true })
    }
    if (problems.length) {
        console.error(problems.join("\n"))
        process.exit(1)
    }
    console.log("Versions check passed")
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main()
}
