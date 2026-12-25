import { createServer } from "node:http"
import { readFile, stat } from "node:fs/promises"
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { chromium } from "playwright"

// What the UI checks share: the built site on a local server, and a browser. CHECK_BROWSER names a browser to run with the GPU. Otherwise
// Playwright's Chromium draws in software, such as in CI

const mime = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".avif": "image/avif",
    ".webp": "image/webp",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".bin": "application/octet-stream",
}

const blankImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")
const blankImageExtensions = new Set([".avif", ".webp", ".png", ".jpg"])

export function serveSite(root = resolve("dist")) {
    return new Promise((done) => {
        const notFound = join(root, "404.html")
        const pathCache = new Map()
        const fileCache = new Map()
        const readCachedFile = (target) => {
            let pending = fileCache.get(target)
            if (!pending) {
                pending = readFile(target).then(
                    (body) => ({ contentType: mime[extname(target)] ?? "application/octet-stream", body }),
                    () => null,
                )
                fileCache.set(target, pending)
            }
            return pending
        }
        const resolveTarget = (file) => {
            let pending = pathCache.get(file)
            if (!pending) {
                pending = stat(file).then(
                    (info) => ({ status: 200, target: info.isDirectory() ? join(file, "index.html") : file }),
                    () => ({ status: 404, target: notFound }),
                )
                pathCache.set(file, pending)
            }
            return pending
        }
        const server = createServer(async (request, response) => {
            let path
            try {
                path = decodeURIComponent(new URL(request.url, "http://site").pathname)
            } catch {
                response.statusCode = 400
                response.end()
                return
            }
            // An encoded slash survives URL parsing, so `..%2f` only becomes a step out of the site after decoding
            const file = resolve(root, `.${path}`)
            const inside = relative(root, file)
            if (inside.split(sep)[0] === ".." || isAbsolute(inside)) {
                response.statusCode = 404
                response.end()
                return
            }
            if (request.headers["x-check-blank-images"] === "1" && blankImageExtensions.has(extname(file).toLowerCase())) {
                response.setHeader("content-type", "image/png")
                response.end(blankImage)
                return
            }
            const { status, target } = await resolveTarget(file)
            const entry = await readCachedFile(target)
            if (!entry) {
                response.statusCode = 404
                response.end()
                return
            }
            if (status !== 200) response.statusCode = status
            response.setHeader("content-type", entry.contentType)
            response.end(entry.body)
        })
        server.listen(0, "127.0.0.1", () =>
            done({
                url: `http://127.0.0.1:${server.address().port}`,
                close: () => {
                    pathCache.clear()
                    fileCache.clear()
                    server.close()
                },
            }),
        )
    })
}

export async function launchBrowser(siteUrl, { rasterThreads } = {}) {
    const executablePath = process.env.CHECK_BROWSER || undefined
    const args = executablePath
        ? ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist"]
        : ["--enable-unsafe-swiftshader", ...(rasterThreads ? [`--num-raster-threads=${rasterThreads}`] : [])]
    const browser = await chromium.launch({ executablePath, headless: true, args })
    // Some browsers reload their first page a few seconds after starting, so that first page is one nobody measures
    if (executablePath) {
        const first = await browser.newPage()
        await first.goto(`${siteUrl}/docs/`).catch(() => {})
        await first.waitForTimeout(6000)
        await first.close()
    }
    return browser
}

/**
 * Stops a page's installed clock about a second from now. It runs on until the browser has heard of it, so on a busy machine that
 * moment can be over by then, and the next one is taken
 */
export async function holdClock(page) {
    for (let tries = 0; ; tries++) {
        try {
            return await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000)
        } catch (error) {
            if (tries === 20 || !/to the past/.test(error.message)) throw error
        }
    }
}

export const experienceKey = "fluxerly.experience.v1"
export const tourKey = "fluxerly.tour.v1"
export const skyIconsKey = "fluxerly.sky-icons.v1"

// The screens every check covers. Browser bars are taken off the heights. The folding phones' sizes come from reported
// specs and are approximate
export const screens = [
    { name: "phone-320", width: 320, height: 568, touch: true },
    { name: "phone-360", width: 360, height: 640, touch: true },
    { name: "phone-360-tall", width: 360, height: 740, touch: true },
    { name: "phone-375", width: 375, height: 667, touch: true },
    { name: "phone-384", width: 384, height: 800, touch: true },
    { name: "phone-390", width: 390, height: 844, touch: true, quick: true },
    { name: "phone-412", width: 412, height: 915, touch: true },
    { name: "phone-430", width: 430, height: 932, touch: true },
    { name: "phone-320-sideways", width: 568, height: 320, touch: true },
    { name: "phone-360-sideways", width: 640, height: 340, touch: true },
    { name: "phone-375-sideways", width: 667, height: 320, touch: true },
    { name: "phone-360-tall-sideways", width: 740, height: 340, touch: true },
    { name: "phone-390-sideways", width: 844, height: 340, touch: true, quick: true },
    { name: "phone-412-sideways", width: 915, height: 370, touch: true },
    { name: "phone-430-sideways", width: 932, height: 390, touch: true },
    { name: "fold-narrow-cover", width: 344, height: 790, touch: true },
    { name: "fold-narrow-cover-sideways", width: 790, height: 344, touch: true },
    { name: "fold-cover", width: 416, height: 600, touch: true, quick: true },
    { name: "fold-cover-sideways", width: 657, height: 370, touch: true },
    // Measured on a Galaxy Z Fold 8 Ultra in Chrome, both screens
    { name: "fold-8-ultra-main", width: 859, height: 800, touch: true, quick: true, dpr: 2.625 },
    { name: "fold-8-ultra-main-sideways", width: 800, height: 859, touch: true, dpr: 2.625 },
    { name: "fold-8-ultra-cover", width: 411, height: 846, touch: true, dpr: 2.625 },
    { name: "fold-inner-690", width: 690, height: 829, touch: true },
    { name: "fold-inner-884", width: 884, height: 1104, touch: true },
    { name: "fold-open", width: 704, height: 840, touch: true, quick: true },
    { name: "fold-open-sideways", width: 933, height: 640, touch: true },
    { name: "fold-tall-open", width: 750, height: 750, touch: true },
    { name: "fold-tall-open-sideways", width: 832, height: 670, touch: true },
    { name: "iphone-fold-cover", width: 440, height: 570, touch: true },
    { name: "iphone-fold-cover-sideways", width: 653, height: 390, touch: true },
    { name: "iphone-fold-open", width: 640, height: 820, touch: true },
    { name: "iphone-fold-open-sideways", width: 904, height: 580, touch: true },
    { name: "tablet-600", width: 600, height: 960, touch: true },
    { name: "tablet-600-sideways", width: 960, height: 540, touch: true },
    { name: "tablet-768", width: 768, height: 1024, touch: true },
    { name: "tablet-768-sideways", width: 1024, height: 700, touch: true },
    { name: "tablet-820", width: 820, height: 1180, touch: true, quick: true },
    { name: "tablet-820-sideways", width: 1180, height: 760, touch: true },
    { name: "tablet-1024", width: 1024, height: 1366, touch: true },
    { name: "tablet-1024-sideways", width: 1366, height: 960, touch: true },
    { name: "laptop-1024", width: 1024, height: 500 },
    { name: "laptop-1280-short", width: 1280, height: 560 },
    { name: "laptop-1280", width: 1280, height: 640 },
    { name: "laptop-1280-tall", width: 1280, height: 720 },
    { name: "laptop-1366-short", width: 1366, height: 600, quick: true },
    { name: "laptop-1366", width: 1366, height: 660 },
    { name: "laptop-1440", width: 1440, height: 780 },
    { name: "laptop-1512", width: 1512, height: 860 },
    { name: "laptop-1536", width: 1536, height: 730 },
    { name: "laptop-1600", width: 1600, height: 790 },
    { name: "laptop-1680", width: 1680, height: 930 },
    { name: "desktop-1920-short", width: 1920, height: 640 },
    { name: "desktop-1920", width: 1920, height: 940, quick: true },
    { name: "desktop-1920-full", width: 1920, height: 1080 },
    { name: "desktop-2400", width: 2400, height: 1200 },
    { name: "desktop-2560-short", width: 2560, height: 800 },
    { name: "desktop-2560", width: 2560, height: 1300, quick: true },
    { name: "ultrawide-2560", width: 2560, height: 960 },
    { name: "ultrawide-3440", width: 3440, height: 1300 },
    { name: "ultrawide-3440-short", width: 3440, height: 1000 },
    { name: "desktop-3840", width: 3840, height: 2000 },
    { name: "ultrawide-5120", width: 5120, height: 1300 },
    { name: "upright-1080", width: 1080, height: 1800 },
    { name: "upright-1200", width: 1200, height: 1800 },
    { name: "upright-1440", width: 1440, height: 2400 },
    { name: "upright-2160", width: 2160, height: 3700 },
]

// Foldables held half open and a phone of two screens, which tell the browser where their fold is. The layout check reads every page on
// them, and nothing a reader needs may lie on the fold. It runs down the screen or across it, and a hinge between two screens is as
// wide as its mask
export const foldedScreens = [
    { name: "folded-two-screens", width: 1114, height: 705, touch: true, fold: { runs: "down", at: 540, mask: 34 } },
    { name: "folded-book", width: 690, height: 829, touch: true, quick: true, fold: { runs: "down", at: 345, mask: 0 } },
    { name: "folded-laptop", width: 829, height: 690, touch: true, fold: { runs: "across", at: 345, mask: 0 } },
]

/** Folds a page's screen, which only the browser's own protocol can. A resize through Playwright flattens it again */
export async function foldPage(page, { width, height, dpr = 1, fold }) {
    const session = await page.context().newCDPSession(page)
    await session.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: dpr,
        mobile: true,
        displayFeature: { orientation: fold.runs === "down" ? "vertical" : "horizontal", offset: fold.at, maskLength: fold.mask },
        devicePosture: { type: fold.mask ? "continuous" : "folded" },
    })
}

// Where the docs' course stands beside the page. Everywhere else it is a sheet behind a button. docs.css has the same sizes
export const courseBesidePage = ({ width, height }) => width >= 900 || (width >= 620 && height >= 600 && width / height >= 0.7)
