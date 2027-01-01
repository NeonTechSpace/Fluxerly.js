// Builds the web derivatives in public/art from the accepted originals in art-source: the mascot's parts in mascot/layers with their
// order and strengths in mascot/layers.json, its water in mascot/strips, the icons in icons and the social preview. Only the originals this script reads are kept there.
// The originals stay untouched. Run with: pnpm prepare:art
// Name steps to run only those, for example: pnpm prepare:art face icons. Names of icons after them cut only those icons:
// pnpm prepare:art icons parts toolbox

import sharp from "sharp"
import { existsSync } from "node:fs"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

const art = (name) => fileURLToPath(new URL(`../public/art/${name}`, import.meta.url))
const originals = fileURLToPath(new URL("../art-source/", import.meta.url))
const layer = (name) => `${originals}mascot/layers/${name}.png`
const family = `${originals}icons/`

const canvas = 2048
// Tight box around the visible mascot inside the 2048 canvas, with a small margin.
// src/lib/art.ts mirrors these numbers.
const crop = { left: 450, top: 98, width: 1168, height: 1676 }
const webp = (quality, alphaQuality = 88) => ({ quality, alphaQuality, effort: 6, smartSubsample: true })
const avif = (quality) => ({ quality, effort: 6 })
const rawCanvas = { width: canvas, height: canvas, channels: 4 }

// Runs the work of a list with a few of them side by side, since most of an icon's time goes into encoding its files
async function each(list, work) {
    const left = [...list]
    await Promise.all(
        Array.from({ length: 4 }, async () => {
            for (let next = left.shift(); next !== undefined; next = left.shift()) await work(next)
        }),
    )
}

const pixels = async (input) => (await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true })).data
const png = (data, raw = rawCanvas) => sharp(data, { raw }).png().toBuffer()

// The PSD's layers bottom to top, with the blend mode of each and how strongly it shows. A stack that leaves a part out is the
// mascot without that part
const stack = JSON.parse(await readFile(`${originals}mascot/layers.json`, "utf8")).layers

// The layers that keep() names, painted over each other as bytes
async function painted(keep) {
    const out = new Float32Array(canvas * canvas * 4)
    for (const { name, blend, strength = 1 } of stack) {
        if (!keep(name)) continue
        const data = await pixels(layer(name))
        for (let i = 0; i < out.length; i += 4) {
            const a = (data[i + 3] / 255) * strength
            if (a === 0) continue
            const under = out[i + 3]
            const alpha = a + under * (1 - a)
            for (let c = 0; c < 3; c++) {
                let top = data[i + c] / 255
                const low = out[i + c]
                if (blend === "screen") top = (top + low - top * low) * under + top * (1 - under)
                out[i + c] = (top * a + low * under * (1 - a)) / alpha
            }
            out[i + 3] = alpha
        }
    }
    const bytes = Buffer.alloc(out.length)
    for (let i = 0; i < out.length; i++) bytes[i] = Math.round(Math.min(1, out[i]) * 255)
    return bytes
}
const stacked = (without = []) => painted((name) => !without.includes(name))
let whole
// The finished mascot
const finished = () => (whole ??= stacked().then((bytes) => png(bytes)))

// What a part adds to the picture, as a layer that gives the whole mascot again over the mascot without it:
// the least alpha that reaches each pixel, then the color at that alpha. So a part lifted off and put back
// lands exactly, whatever lies above it in the PSD and however it was blended
async function lifted(names) {
    const whole = await stacked()
    const under = await stacked(names)
    const part = Buffer.alloc(whole.length)
    for (let i = 0; i < whole.length; i += 4) {
        if (whole[i + 3] === 0) continue
        let alpha = 0
        for (let c = 0; c < 3; c++) {
            const to = whole[i + c]
            const from = under[i + c]
            alpha = Math.max(alpha, to > from ? (to - from) / (255 - from) : to < from ? (from - to) / from : 0)
        }
        if (alpha < 1 / 255) continue
        for (let c = 0; c < 3; c++) part[i + c] = Math.round(Math.min(255, Math.max(0, (whole[i + c] - (1 - alpha) * under[i + c]) / alpha)))
        part[i + 3] = Math.round(alpha * whole[i + 3])
    }
    return png(part)
}

const waves = () => lifted(["waves"])

// Bakes a soft cyan halo under the strokes, so the page needs no CSS filter at hover time
async function withHalo(strokes) {
    const { data, info } = await sharp(strokes).raw().toBuffer({ resolveWithObject: true })
    const halo = Buffer.alloc(data.length)
    for (let i = 0; i < data.length; i += 4) {
        halo[i] = 70
        halo[i + 1] = 227
        halo[i + 2] = 239
        halo[i + 3] = Math.round(data[i + 3] * 0.8)
    }
    const blurred = await sharp(halo, { raw: info }).blur(16).png().toBuffer()
    return sharp(blurred).composite([{ input: strokes }]).png().toBuffer()
}

async function writeSizes(source, name, quality, widths = [crop.width, crop.width / 2], avifQuality = null) {
    const trimmed = await sharp(source).extract(crop).png().toBuffer()
    for (const width of widths) {
        const height = Math.round((crop.height * width) / crop.width)
        const resized = sharp(trimmed).resize(width, height, { kernel: "lanczos3" })
        const file = art(`${name}-${width}.webp`)
        await resized.clone().webp(webp(quality)).toFile(file)
        console.log(`wrote ${name}-${width}.webp (${width}x${height})`)
        if (avifQuality !== null) {
            await resized.clone().avif(avif(avifQuality)).toFile(art(`${name}-${width}.avif`))
            console.log(`wrote ${name}-${width}.avif (${width}x${height})`)
        }
    }
}

// The icons the site places, by name. src/lib/art.ts lists the same names. Each is trimmed to what it draws and
// keeps a little clear margin, so texture filtering never clips its edge. As AVIF it comes at every width, so a screen takes the
// smallest one that is sharp on it. As WebP, for a browser without AVIF, it comes at 160 and 640, and at 320 for the sky
const icons = [
    "first-reply-radio",
    "effect-plug",
    "results-signpost",
    "commands-key",
    "logs-scroll",
    "testing-flask",
    "production-server",
    "data-database",
    "neonflux-bot",
    "roles-tags",
    "messages-plane",
    "events-bell",
    "webhook-hook",
    "announce-megaphone",
    "retry-loop",
    "cooldown-hourglass",
    "shutdown-switch",
    "deploy-balloon",
    "support-lifebuoy",
    "toolbox",
    "sdk-package",
    "star-drop",
    "guard-shield",
    "api-book",
    "permission-lock",
    "cache-disc",
    "emoji-jack",
    "config-sliders",
    "errors-beacon",
    "support-ticket",
    "cli-terminal",
    "voice-microphone",
    "search-magnifier",
    "health-gauge",
    "shard-crystals",
    "theme-palette",
    "rate-limit-signal",
    "quick-start-rocket",
    "getting-started-compass",
    "docs-map",
    "status-lighthouse",
    "oauth-keycard",
    "monitoring-telescope",
    "automation-gears",
    "conductor-whistle",
    "inventory-backpack",
    "community-campfire",
]

// The icons in the hero's sky, src/scene/companion-specs.ts
const skyIcons = new Set(["announce-megaphone", "commands-key", "deploy-balloon", "events-bell", "first-reply-radio", "messages-plane", "star-drop"])
// The icons no menu or card shows, only a section or a docs opening
const largeIcons = new Set([
    "community-campfire",
    "cooldown-hourglass",
    "data-database",
    "getting-started-compass",
    "health-gauge",
    "monitoring-telescope",
    "oauth-keycard",
    "production-server",
    "roles-tags",
    "sdk-package",
    "shutdown-switch",
    "voice-microphone",
])

// The objects that stand largest: the ten that open the feature pages, NeonFlux on the homepage, and the 404 page's plane
const sharpIcons = new Set([
    "first-reply-radio",
    "effect-plug",
    "results-signpost",
    "commands-key",
    "logs-scroll",
    "testing-flask",
    "production-server",
    "data-database",
    "api-book",
    "cli-terminal",
    "neonflux-bot",
    "messages-plane",
])

// An icon's whole picture: a multi-part icon keeps it in a folder of its own, with its parts
async function wholeIcon(slug) {
    const files = await readdir(family)
    const folder = files.find((name) => name.endsWith(`-${slug}`))
    if (folder) return `${family}${folder}/${folder}.png`
    const file = files.find((name) => name.endsWith(`-${slug}.png`))
    if (!file) throw new Error(`No icon named ${slug}`)
    return `${family}${file}`
}

// What an object painted with its lamp on has over the same object at rest, and nothing where the two are alike. Laid over the resting
// picture at full strength it gives the lit one, and its see-through edges stay as they are. Nothing for an object without a lamp. To
// stay small, a painting in art-source that ends in -lit.webp has left out what is alike already
async function lightOver(rest, lit) {
    if (!existsSync(lit)) return null
    const [off, on] = await Promise.all([pixels(rest), pixels(lit)])
    const change = Buffer.alloc(canvas * canvas)
    for (let i = 0; i < change.length; i++) {
        const at = i * 4
        if (on[at + 3] > 0) change[i] = Math.max(Math.abs(on[at] - off[at]), Math.abs(on[at + 1] - off[at + 1]), Math.abs(on[at + 2] - off[at + 2]))
    }
    const around = await sharp(change, { raw: { width: canvas, height: canvas, channels: 1 } }).blur(6).toColourspace("b-w").raw().toBuffer()
    for (let i = 0; i < change.length; i++) on[i * 4 + 3] = Math.round(on[i * 4 + 3] * Math.min(1, Math.max(change[i] / 6, around[i] / 4)))
    return sharp(on, { raw: rawCanvas }).png({ compressionLevel: 1 }).toBuffer()
}

const iconWidths = [160, 320, 640, 1200]
// The light of an object has no file for its smallest pictures, which stand in lines of text
const lightWidths = [320, 640, 1200]
async function writeIcons(slugs = icons) {
    await mkdir(art("icons/lit"), { recursive: true })
    await each(slugs, async (slug) => {
        const whole = await wholeIcon(slug)
        const { data: cut, info: trim } = await sharp(whole).trim({ threshold: 0 }).png().toBuffer({ resolveWithObject: true })
        const { width: cutWidth, height: cutHeight } = trim
        const light = await lightOver(whole, whole.replace(/\.png$/, "-lit.webp"))
        const lightCut = light && (await sharp(light).extract({ left: -trim.trimOffsetLeft, top: -trim.trimOffsetTop, width: cutWidth, height: cutHeight }).png().toBuffer())
        for (const longest of iconWidths) {
            const pad = longest / 80
            const scale = (longest - 2 * pad) / Math.max(cutWidth, cutHeight)
            const width = Math.round(cutWidth * scale)
            const height = Math.round(cutHeight * scale)
            const sizedAs = (picture) =>
                sharp(picture)
                    .resize(width, height, { kernel: "lanczos3" })
                    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
            const sized = sizedAs(cut)
            if (lightCut && lightWidths.includes(longest)) await sizedAs(lightCut).avif(avif(60)).toFile(art(`icons/lit/${slug}-${longest}.avif`))
            await sized.clone().avif(avif(longest === 1200 ? 58 : 66)).toFile(art(`icons/${slug}-${longest}.avif`))
            const inWebp = longest === 640 || (longest === 160 && !largeIcons.has(slug)) || (longest === 320 && skyIcons.has(slug))
            if (inWebp) await sized.webp(webp(84)).toFile(art(`icons/${slug}-${longest}.webp`))
        }
        console.log(`wrote icons/${slug} (${cutWidth}x${cutHeight})`)
    })
}

// The icons that move part by part, listed with their motions in scripts/icon-parts/parts.json. Each part is cut at a square
// sized to the icon's widest display on the site (a multiple of 80 so pad = partSize / 80 matches the whole icon's 1/80 margin)
// and to its own box, and src/lib/icon-parts.json says where it sits as shares of the icon's square. Under them lie the
// outline, which is what the whole icon has around the stacked parts, and the icon's shadow, baked so nothing blurs as it moves.
// A part that turns on an axle never tilts in the picture: Its lines pass over it, a "sway" with no turn, or it gets lower as it
// turns away, a "stretch" around the axle by "tall"
const shadowSize = 320
const outlineReach = 12
const shadowRoom = 0.25
const largePartIcons = new Set(["effect-plug", "neonflux-bot"])
const mediumPartIcons = new Set([
    "cli-terminal",
    "commands-key",
    "data-database",
    "first-reply-radio",
    "logs-scroll",
    "production-server",
    "results-signpost",
    "testing-flask",
])
// A part may bring the soft shadow it throws on what lies under it, in a file of its own. The two are one picture from here on, so a
// moving part takes its shadow along
async function partWithShadow(file) {
    const shadow = file.replace(/\.png$/, "-shadow.png")
    return existsSync(shadow) ? sharp(shadow).composite([{ input: file }]).png({ compressionLevel: 1 }).toBuffer() : file
}
// Whether a pixel of a part that slides or turns comes to lie on one of the parts below it on its way, half of it or all of it, either way
async function landsOnBelow(files, { x = 0, y = 0, turn = 0, around = [0, 0] }) {
    if (files.length === 0 || (x === 0 && y === 0 && turn === 0)) return () => false
    const under = await sharp({ create: { width: canvas, height: canvas, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite(files.map((input) => ({ input })))
        .raw()
        .toBuffer()
    const steps = [-1, -0.5, 0.5, 1].map((share) => {
        const angle = (turn * share * Math.PI) / 180
        return { cos: Math.cos(angle), sin: Math.sin(angle), right: x * share, down: y * share }
    })
    const covered = (column, row) => column >= 0 && row >= 0 && column < canvas && row < canvas && under[(row * canvas + column) * 4 + 3] >= 128
    return (at) => {
        const across = (at % canvas) - around[0]
        const along = Math.floor(at / canvas) - around[1]
        return steps.some(({ cos, sin, right, down }) => covered(Math.round(around[0] + across * cos - along * sin + right), Math.round(around[1] + across * sin + along * cos + down)))
    }
}
const partSizeOf = (slug) => (largePartIcons.has(slug) ? 480 : mediumPartIcons.has(slug) ? 400 : 320)

async function writeParts(slugs = icons) {
    const parts = JSON.parse(await readFile(new URL("./icon-parts/parts.json", import.meta.url), "utf8"))
    const list = new URL("../src/lib/icon-parts.json", import.meta.url)
    const written = JSON.parse(await readFile(list, "utf8"))
    // Named up front, so the list keeps its order whichever icon is done first
    const out = Object.fromEntries(Object.keys(parts).map((slug) => [slug, written[slug]]))
    if (slugs === icons) await rm(art("icons/parts"), { recursive: true, force: true })
    const folders = await readdir(family)
    const wanted = Object.entries(parts).filter(([slug]) => slugs.includes(slug))
    await each(wanted, async ([slug, slices]) => {
        await rm(art(`icons/parts/${slug}`), { recursive: true, force: true })
        const folder = folders.find((name) => name.endsWith(`-${slug}`))
        const source = `${family}${folder}/`
        const whole = `${source}${folder}.png`
        await mkdir(art(`icons/parts/${slug}`), { recursive: true })
        const { info: trim } = await sharp(whole).trim({ threshold: 0 }).toBuffer({ resolveWithObject: true })
        const box = { left: -trim.trimOffsetLeft, top: -trim.trimOffsetTop, width: trim.width, height: trim.height }
        // What a part turns around unless its entry names a place
        const middle = [box.left + box.width / 2, box.top + box.height / 2]
        const partSize = partSizeOf(slug)
        const pad = partSize / 80
        const scale = (partSize - 2 * pad) / Math.max(box.width, box.height)
        const shown = { width: Math.round(box.width * scale), height: Math.round(box.height * scale) }
        const frame = { left: (partSize - shown.width) / 2, top: (partSize - shown.height) / 2 }
        const share = (value) => Math.round((value / partSize) * 100000) / 100000

        const files = await Promise.all(slices.map((slice, index) => partWithShadow(`${source}${index + 1}-${slice.name}.png`)))

        // What the whole icon has around the stacked parts, as a layer under them
        const stacked = await sharp({ create: { width: canvas, height: canvas, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
            .composite(files.map((input) => ({ input })))
            .raw()
            .toBuffer()
        const finished = await pixels(whole)
        const outline = Buffer.alloc(finished.length)
        for (let i = 0; i < finished.length; i += 4) {
            const over = stacked[i + 3] / 255
            const all = finished[i + 3] / 255
            const under = over >= 1 ? 0 : Math.max(0, (all - over) / (1 - over))
            if (under < 1 / 255) continue
            for (let c = 0; c < 3; c++) {
                const value = (finished[i + c] * all - stacked[i + c] * over) / (under * (1 - over))
                outline[i + c] = Math.round(Math.min(255, Math.max(0, value)))
            }
            outline[i + 3] = Math.round(under * 255)
        }

        // A moving part takes the outline around it along, so none is left behind where it was. What no moving part claims stays still
        const stillOutline = Buffer.from(outline)
        const inputs = new Map()
        for (const [index, slice] of slices.entries()) {
            const file = files[index]
            // One that moves inside another part, such as the lines on a wheel, has no outline of its own
            if (!slice.move || slice.inside) {
                inputs.set(slice.name, file)
                continue
            }
            // The part alone, since its shadow lies on other parts and has no outline
            const shape = await sharp(`${source}${index + 1}-${slice.name}.png`).ensureAlpha().extractChannel(3).raw().toBuffer()
            const near = await sharp(shape, { raw: { width: canvas, height: canvas, channels: 1 } }).blur(outlineReach).toColourspace("b-w").raw().toBuffer()
            // Where the outline would slide over a part below as it moves, it stays: In a gap between the two, such as the one between
            // the prongs of a plug and its socket, it would cover the edge of the part below
            const lands = await landsOnBelow(files.slice(0, index), { around: middle, ...slice.move })
            const own = Buffer.alloc(outline.length)
            for (let i = 0; i < near.length; i++) {
                const at = i * 4
                if (near[i] < 6 || stillOutline[at + 3] === 0 || lands(i)) continue
                outline.copy(own, at, at, at + 4)
                stillOutline[at + 3] = 0
            }
            inputs.set(slice.name, await sharp(own, { raw: rawCanvas }).composite([{ input: file }]).png().toBuffer())
        }
        inputs.set("outline", await sharp(stillOutline, { raw: rawCanvas }).png().toBuffer())

        const pieces = []
        const entries = [{ name: "outline" }, ...slices]
        const finest = sharpIcons.has(slug) ? 3 : 2
        for (const entry of entries) {
            const sized = await sharp(inputs.get(entry.name)).extract(box).resize(shown.width, shown.height, { kernel: "lanczos3" }).png().toBuffer()
            const { data, info } = await sharp(sized).trim({ threshold: 0 }).toBuffer({ resolveWithObject: true })
            const left = -(info.trimOffsetLeft ?? 0)
            const top = -(info.trimOffsetTop ?? 0)
            await sharp(data).webp(webp(84)).toFile(art(`icons/parts/${slug}/${entry.name}.webp`))
            // The same box as AVIF, also two and three times as fine, for where the icon stands larger or the screen has more pixels.
            // At this quality it is closer to the original than the WebP file, see partFile in src/lib/art.ts for which one is taken
            await sharp(data).avif(avif(60)).toFile(art(`icons/parts/${slug}/${entry.name}.avif`))
            for (let times = 2; times <= finest; times++) {
                await sharp(await sharp(inputs.get(entry.name)).extract(box).resize(shown.width * times, shown.height * times, { kernel: "lanczos3" }).png().toBuffer())
                    .extract({ left: left * times, top: top * times, width: info.width * times, height: info.height * times })
                    .avif(avif(60))
                    .toFile(art(`icons/parts/${slug}/${entry.name}-${times}x.avif`))
            }
            // The part as it is painted with its object's lamp on, in the same box
            const lit = entry.name === "outline" ? null : await lightOver(`${source}${slices.indexOf(entry) + 1}-${entry.name}.png`, `${source}${slices.indexOf(entry) + 1}-${entry.name}-lit.webp`)
            if (lit) {
                for (let times = 1; times <= finest; times++) {
                    const cutLight = sharp(await sharp(lit).extract(box).resize(shown.width * times, shown.height * times, { kernel: "lanczos3" }).png().toBuffer())
                        .extract({ left: left * times, top: top * times, width: info.width * times, height: info.height * times })
                    if (times === 1) await cutLight.clone().webp(webp(84)).toFile(art(`icons/parts/${slug}/${entry.name}-lit.webp`))
                    await cutLight.avif(avif(60)).toFile(art(`icons/parts/${slug}/${entry.name}-lit${times === 1 ? "" : `-${times}x`}.avif`))
                }
            }
            const piece = { src: `/art/icons/parts/${slug}/${entry.name}.webp`, left: share(frame.left + left), top: share(frame.top + top), width: share(info.width), height: share(info.height), ...(lit && { lit: true }) }
            if (entry.move) {
                const around = entry.move.around ?? middle
                piece.move = {
                    kind: entry.move.kind ?? "sway",
                    seconds: entry.move.seconds,
                    x: share((entry.move.x ?? 0) * scale),
                    y: share((entry.move.y ?? 0) * scale),
                    turn: entry.move.turn ?? 0,
                    tall: entry.move.tall ?? 0,
                    aroundX: share(frame.left + (around[0] - box.left) * scale),
                    aroundY: share(frame.top + (around[1] - box.top) * scale),
                }
            }
            pieces.push(piece)
        }

        // The shadow the whole icon casts on the page: its shape, dropped a little and softened once here
        const inner = Math.round(shadowSize / (1 + 2 * shadowRoom))
        const room = Math.round((shadowSize - inner) / 2)
        const fit = (inner * shown.width) / partSize
        const fitTall = (inner * shown.height) / partSize
        const shape = await sharp(whole).extract(box).resize(Math.round(fit), Math.round(fitTall)).ensureAlpha().extractChannel(3).toBuffer()
        const offset = Math.round(inner * 0.08)
        const black = await sharp({ create: { width: shadowSize, height: shadowSize, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
            .composite([{ input: await sharp({ create: { width: Math.round(fit), height: Math.round(fitTall), channels: 3, background: { r: 0, g: 0, b: 0 } } }).joinChannel(shape).png().toBuffer(), left: room + Math.round((inner - fit) / 2), top: room + Math.round((inner - fitTall) / 2) + offset }])
            .png()
            .toBuffer()
        const { data: shadowData, info: shadowInfo } = await sharp(black).blur(inner * 0.055).raw().toBuffer({ resolveWithObject: true })
        for (let i = 3; i < shadowData.length; i += 4) shadowData[i] = Math.round(shadowData[i] * 0.5)
        await sharp(shadowData, { raw: shadowInfo }).webp({ quality: 70, alphaQuality: 70, effort: 6 }).toFile(art(`icons/parts/${slug}/shadow.webp`))

        out[slug] = { size: partSize, finest, shadow: `/art/icons/parts/${slug}/shadow.webp`, shadowRoom, pieces }
        console.log(`wrote icons/parts/${slug} (${pieces.length} parts)`)
    })
    await writeFile(list, `${JSON.stringify(out)}\n`)
}

// The living face: the PSD's parts of the glass, stacked as the PSD stacks them and cut to their boxes, so the shader can move
// each and still give the painted glass at rest. The black hole's parts are grouped by what moves together. src/lib/art.ts
// mirrors these boxes
const screenBox = { left: 537, top: 800, width: 992, height: 815 }
const holeBox = { left: 595, top: 1369, width: 865, height: 192 }
const sky = ["atmosphere", "cap-shade", "evening-violet", "evening-rose", "evening-gold", "hole-halo", "stars-extra"]
const faceParts = [
    { name: "far", layers: sky, box: screenBox },
    { name: "lens", layers: ["hole-violet-far", "hole-void", "hole-ring"], box: holeBox },
    { name: "flow", layers: ["hole-floor", "hole-disk", "hole-teal"], box: holeBox },
    { name: "violet", layers: ["hole-violet-near", "hole-accents", "hole-gold-rim"], box: holeBox },
    { name: "eyes", layers: ["eyes", "eyes-light", "eyes-water", "eyes-shine"], box: { left: 613, top: 894, width: 802, height: 337 } },
    { name: "brows", layers: ["brow-cyan", "brow-violet"], box: { left: 640, top: 860, width: 750, height: 116 } },
    // With room around the strokes, which is where their light falls
    { name: "waves", layers: ["waves"], box: { left: 830, top: 1040, width: 366, height: 316 } },
    { name: "crescents", layers: ["crescents"], box: { left: 600, top: 1187, width: 848, height: 168 } },
    { name: "sheen", layers: ["glass-reflections"], box: screenBox },
]
// The soft light of the galaxy, which turns slowly around the middle of the glass, so it is cut to a square around that
// middle and softened, because the copy drifts over the painted light as mist
const mistBox = { left: 537, top: 682, width: 992, height: 992 }
const mistParts = ["galaxy-cyan", "galaxy-well", "galaxy-violet"].map(layer)

// Matches face.ts's 1.5x pixel-ratio cap: 595 px wide covers screens up to 2560x1300 at 1.5x while face-shader.ts
// reads every layer through normalized 0..1 UVs from its logical 2048-canvas box in src/lib/art.ts
const faceScale = 0.6

// Order of packed hero face layers, matching faceArt.parts in src/lib/art.ts
const facePackOrder = ["far", "mist", "lens", "flow", "violet", "eyes", "brows", "waves", "wavesLight", "crescents", "sheen", "water", "glass"]

// The three waves in one picture that repeats sideways every 1024 px, one under the other: far, mid and near. Each starts 30 px above
// its waterline and goes down past the glass's lower end. Between them the lowest line goes on, so no wave shows in the next one
// where the picture gets small. src/lib/art.ts and face-shader.ts mirror these numbers
const waterBox = { width: 1024, height: 576 }
const waveRows = 192
const waveShown = 172
const crestAt = 30
async function waterSheet() {
    const sheets = await Promise.all(
        ["far", "mid", "near"].map(async (wave) => {
            const strip = (part) => `${originals}mascot/strips/water-${wave}-${part}.png`
            const strength = (part) => stack.find(({ name }) => name === `water-${wave}-${part}`).strength ?? 1
            const faded = async (part) => {
                const { data, info } = await sharp(strip(part)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
                for (let i = 3; i < data.length; i += 4) data[i] = Math.round(data[i] * strength(part))
                return sharp(data, { raw: info }).png().toBuffer()
            }
            const [body, light, crest] = await Promise.all(["body", "light", "crest"].map(faded))
            const whole = await sharp(body).composite([{ input: light, left: 0, top: crestAt }, { input: crest, left: 0, top: 0 }]).png().toBuffer()
            return sharp(await sharp(whole).extract({ left: 0, top: 0, width: waterBox.width, height: waveShown }).png().toBuffer())
                .extend({ bottom: waveRows - waveShown, extendWith: "copy" })
                .png()
                .toBuffer()
        }),
    )
    return sharp({ create: { ...waterBox, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite(sheets.map((input, index) => ({ input, left: 0, top: index * waveRows })))
        .png()
        .toBuffer()
}

// A part whose edge colors go on to the end of its box. The sky moves against the glass, so where it stopped at the glass's edge the
// painting under the face would show in the gap
async function goingOn(cut, box) {
    const { width, height } = box
    const data = await pixels(await sharp(cut).extract(box).png().toBuffer())
    const queue = new Int32Array(width * height)
    const from = new Int32Array(width * height).fill(-1)
    let end = 0
    for (let i = 0; i < width * height; i++) {
        if (data[i * 4 + 3] < 255) continue
        from[i] = i
        queue[end++] = i
    }
    // Outward from the solid pixels one ring at a time, each taking the color of its nearest neighbor
    for (let at = 0; at < end; at++) {
        const i = queue[at]
        const x = i % width
        for (const next of [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width]) {
            if (next < 0 || next >= width * height || from[next] >= 0) continue
            from[next] = from[i]
            queue[end++] = next
        }
    }
    for (let i = 0; i < width * height; i++) {
        if (from[i] !== i) data.copyWithin(i * 4, from[i] * 4, from[i] * 4 + 3)
        data[i * 4 + 3] = 255
    }
    return png(data, { width, height, channels: 4 })
}

async function writeFace() {
    await mkdir(art("face"), { recursive: true })
    const packed = new Map()
    for (const { name, layers, box } of faceParts) {
        // The hole's pieces are cut finer than the stack, which has them as one
        const inStack = stack.some(({ name: layered }) => layered === layers[0])
        const cut = inStack
            ? await png(await painted((layered) => layers.includes(layered)))
            : await sharp({ create: { width: canvas, height: canvas, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
                  .composite(layers.map((input) => ({ input: layer(input) })))
                  .png()
                  .toBuffer()
        const width = Math.round(box.width * faceScale)
        const height = Math.round(box.height * faceScale)
        const shown = name === "far" ? await goingOn(cut, box) : await sharp(cut).extract(box).png().toBuffer()
        const resized = sharp(shown).resize(width, height, { kernel: "lanczos3" })
        await resized.clone().webp(webp(84)).toFile(art(`face/${name}.webp`))
        packed.set(name, { buffer: await resized.clone().avif(avif(70)).toBuffer(), type: "image/avif" })
        console.log(`wrote face/${name}.webp (${width}x${height})`)
    }
    // The soft light of the waves, baked once at a quarter of its box. It stays close to the strokes, a glow on each line, never one
    // haze between them that reads as a lit ball
    const wavesBox = { left: 830, top: 1040, width: 366, height: 316 }
    const shape = await sharp(layer("waves")).ensureAlpha().extractChannel(3).raw().toBuffer()
    const soft = await sharp(shape, { raw: { width: canvas, height: canvas, channels: 1 } }).blur(9).toColourspace("b-w").raw().toBuffer()
    const glow = Buffer.alloc(canvas * canvas * 4)
    for (let i = 0; i < soft.length; i++) {
        glow.fill(255, i * 4, i * 4 + 3)
        glow[i * 4 + 3] = soft[i]
    }
    const wavesLight = sharp(glow, { raw: rawCanvas }).extract(wavesBox).resize(Math.round(wavesBox.width / 4), Math.round(wavesBox.height / 4))
    await wavesLight.clone().webp({ quality: 90, alphaQuality: 100, effort: 6 }).toFile(art("face/waves-light.webp"))
    packed.set("wavesLight", { buffer: await wavesLight.clone().avif(avif(70)).toBuffer(), type: "image/avif" })
    console.log("wrote face/waves-light.webp")
    const light = await sharp({ create: { width: canvas, height: canvas, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite(mistParts.map((input) => ({ input })))
        .png()
        .toBuffer()
    const mistSize = 384
    const mist = sharp(light).extract(mistBox).blur(3).resize(mistSize, mistSize, { kernel: "lanczos3" })
    await mist.clone().webp({ quality: 82, alphaQuality: 85, effort: 6, smartSubsample: true }).toFile(art("face/mist.webp"))
    packed.set("mist", { buffer: await mist.clone().avif(avif(70)).toBuffer(), type: "image/avif" })
    console.log(`wrote face/mist.webp (${mistSize}x${mistSize})`)
    const water = sharp(await waterSheet()).resize(Math.round(waterBox.width * faceScale), Math.round(waterBox.height * faceScale), { kernel: "lanczos3" })
    await water.clone().webp(webp(86, 95)).toFile(art("face/water.webp"))
    packed.set("water", { buffer: await water.clone().avif(avif(72)).toBuffer(), type: "image/avif" })
    console.log("wrote face/water.webp")
    // The glass: what the atmosphere covers and the cap and the bow leave open. The picture ends here.
    // Mitchell + lossless WebP keeps the visor alpha mask free of ringing and strictly zero outside the glass
    // Its red says how much of the shadow of the cap and the bow lies on the glass, in shadowTone of face-shader.ts
    const [space, cap, bow, ...shadows] = await Promise.all(["atmosphere", "cap", "bow", "cap-shadow", "bow-shadow"].map((name) => pixels(layer(name))))
    const strengths = ["cap-shadow", "bow-shadow"].map((name) => stack.find((entry) => entry.name === name).strength ?? 1)
    const mask = Buffer.alloc(screenBox.width * screenBox.height * 4)
    for (let y = 0; y < screenBox.height; y++) {
        for (let x = 0; x < screenBox.width; x++) {
            const i = (y * screenBox.width + x) * 4
            const j = ((y + screenBox.top) * canvas + x + screenBox.left) * 4 + 3
            mask[i] = Math.round(Math.max(...shadows.map((shadow, index) => shadow[j] * strengths[index])))
            mask[i + 3] = Math.round((space[j] * (255 - cap[j]) * (255 - bow[j])) / (255 * 255))
        }
    }
    const glassWidth = Math.round(screenBox.width * faceScale)
    const glassHeight = Math.round(screenBox.height * faceScale)
    const glassBuffer = await sharp(mask, { raw: { width: screenBox.width, height: screenBox.height, channels: 4 } })
        .resize(glassWidth, glassHeight, { kernel: "mitchell" })
        .webp({ lossless: true, effort: 6 })
        .toBuffer()
    await writeFile(art("face/glass.webp"), glassBuffer)
    packed.set("glass", { buffer: glassBuffer, type: "image/webp" })
    console.log(`wrote face/glass.webp (${glassWidth}x${glassHeight})`)

    // Pack the 12 AVIF color/detail layers and exact lossless WebP glass mask into one binary fetch for the hero face
    const chunks = []
    const manifest = {}
    let offset = 0
    for (const name of facePackOrder) {
        const entry = packed.get(name)
        if (!entry) throw new Error(`Missing face pack layer: ${name}`)
        manifest[name] = { offset, length: entry.buffer.length, type: entry.type }
        chunks.push(entry.buffer)
        offset += entry.buffer.length
    }
    await writeFile(art("face/pack.bin"), Buffer.concat(chunks))
    // The same pictures on their own for the end of every page, which takes only some of them
    for (const [name, { buffer, type }] of packed) if (type === "image/avif") await writeFile(art(`face/${name === "wavesLight" ? "waves-light" : name}.avif`), buffer)
    await writeFile(
        fileURLToPath(new URL("../src/lib/face-pack.json", import.meta.url)),
        `${JSON.stringify({ url: "/art/face/pack.bin", parts: manifest })}\n`,
    )
    console.log(`wrote face/pack.bin (${offset} bytes, ${facePackOrder.length} parts)`)
}

// The conductor's inner universe carried into the space below the hero, so the page has depth: the two crescents and
// the soft light of the galaxy drift far behind the sections, and the brows, its near clouds, pass in front of the
// margins. Each is cut from its part at the alpha box measured on the 2048 canvas, padded, and softened once here as
// the eye sees things out of focus, so nothing is blurred by the page while it moves. The light is faint on the
// face, so it is lifted to carry alone on the page. src/components/sections/Depth.astro names them
const depthParts = [
    { name: "crescent-cyan", layer: "crescents", box: { left: 609, top: 1195, width: 150, height: 152 }, longest: 288, blur: 1.1 },
    { name: "crescent-violet", layer: "crescents", box: { left: 1289, top: 1195, width: 150, height: 152 }, longest: 288, blur: 1.1 },
    { name: "cloud-cyan", layer: "brow-cyan", box: { left: 655, top: 896, width: 213, height: 65 }, longest: 640, blur: 7 },
    { name: "cloud-violet", layer: "brow-violet", box: { left: 1162, top: 875, width: 214, height: 65 }, longest: 640, blur: 7 },
]

async function writeDepth() {
    await mkdir(art("depth"), { recursive: true })
    for (const part of depthParts) {
        const scale = part.longest / Math.max(part.box.width, part.box.height)
        const width = Math.round(part.box.width * scale)
        const height = Math.round(part.box.height * scale)
        // Room for the softened edge, which would otherwise be cut flat
        const pad = Math.ceil(part.blur * 3) + 4
        const { data, info } = await sharp(layer(part.layer))
            .extract(part.box)
            .resize(width, height, { kernel: "lanczos3" })
            .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .blur(part.blur)
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true })
        if (part.lift) for (let i = 3; i < data.length; i += 4) data[i] = Math.min(255, Math.round(data[i] * part.lift))
        // Soft blurred alpha gradients compress smaller with lossless alpha than lossy alpha
        await sharp(data, { raw: info }).webp(webp(84, 100)).toFile(art(`depth/${part.name}.webp`))
        console.log(`wrote depth/${part.name}.webp (${width + 2 * pad}x${height + 2 * pad})`)
    }
}

// The hero draws the conductor between ~280 and ~1205 device pixels wide across target screens and pixel ratios, so
// intermediate rungs keep phones, laptops and 1.5x desktops from overshooting into a much larger file. src/lib/art.ts lists the same widths
const mascotWidths = [1168, 876, 680, 584, 440]

// The share picture every page's link preview shows, from the dedicated OG master at the size link previews ask for. The favicon comes
// at the small sizes from the drawing in public/favicon.svg, which keeps the conductor readable there, and at the large ones, where
// a phone or a search result shows it, from the painted conductor itself
const ogPreview = `${originals}fluxerly-og.png`
const publicFile = (name) => fileURLToPath(new URL(`../public/${name}`, import.meta.url))

// Several PNG files as one .ico, which is a list of where each lies followed by the files
function ico(files) {
    const list = Buffer.alloc(6 + 16 * files.length)
    list.writeUInt16LE(1, 2)
    list.writeUInt16LE(files.length, 4)
    let at = list.length
    for (const [index, { size, data }] of files.entries()) {
        const entry = 6 + 16 * index
        list.writeUInt8(size, entry)
        list.writeUInt8(size, entry + 1)
        list.writeUInt16LE(1, entry + 4)
        list.writeUInt16LE(32, entry + 6)
        list.writeUInt32LE(data.length, entry + 8)
        list.writeUInt32LE(at, entry + 12)
        at += data.length
    }
    return Buffer.concat([list, ...files.map(({ data }) => data)])
}

async function writeSiteIcons() {
    await sharp(ogPreview).resize(1200, 630, { fit: "cover", position: "centre" }).flatten().jpeg({ quality: 90, mozjpeg: true }).toFile(publicFile("og-image.jpg"))
    const drawing = await readFile(publicFile("favicon.svg"))
    const drawn = (size) => sharp(drawing, { density: 72 * (size / 32) }).resize(size, size).png({ compressionLevel: 9 }).toBuffer()
    await writeFile(publicFile("favicon.ico"), ico(await Promise.all([16, 32, 48].map(async (size) => ({ size, data: await drawn(size) })))))
    await writeFile(publicFile("favicon-48.png"), await drawn(48))
    const conductor = await sharp(await finished()).trim({ threshold: 0 }).png().toBuffer()
    const clear = { r: 0, g: 0, b: 0, alpha: 0 }
    const painted = async (size, share) => {
        const figure = await sharp(conductor).resize(size, Math.round(size * share), { fit: "contain", background: clear, kernel: "lanczos3" }).png().toBuffer()
        return sharp({ create: { width: size, height: size, channels: 4, background: clear } }).composite([{ input: figure }]).png({ compressionLevel: 9, palette: true, quality: 92 })
    }
    // iOS turns a transparent icon's background black, so this one size gets the night behind it, and room for its round corners
    await sharp(await (await painted(180, 0.84)).toBuffer()).flatten({ background: "#0a0d33" }).png({ compressionLevel: 9 }).toFile(publicFile("apple-touch-icon.png"))
    for (const size of [192, 512]) await (await painted(size, 0.98)).toFile(publicFile(`icon-${size}.png`))
    console.log("wrote og-image.jpg and the favicon sizes")
}

// Fades the conductor's lower edge into the dark inside the picture itself, matching linear-gradient(to bottom, #000 85%, transparent 96%)
// on the trimmed crop so the page needs no CSS mask over the body layers
function fadeBottom(data, from = 0.85, to = 0.96) {
    const out = Buffer.from(data)
    for (let y = 0; y < crop.height; y++) {
        const at = (y + 0.5) / crop.height
        if (at <= from) continue
        const keep = at >= to ? 0 : (to - at) / (to - from)
        const row = (crop.top + y) * canvas
        for (let x = 0; x < crop.width; x++) {
            const alphaAt = (row + crop.left + x) * 4 + 3
            out[alphaAt] = Math.round(out[alphaAt] * keep)
        }
    }
    return out
}

// The conductor at the end of the page, with the cloth of its cap apart so the updraft can fill it, the fan and the fold over a
// cap that stays on its head. Together they are the mascot again
async function writeEnding() {
    await writeSizes(await png(fadeBottom(await stacked(["cap"]))), "ending-body", 84, [584], 68)
    // Under the moving parts, which come from the face's own pictures: the conductor with those parts taken out
    await writeSizes(await png(fadeBottom(await stacked(["cap", "black-hole", "hole-gold-rim", "eyes", "eyes-light", "eyes-water", "eyes-shine", "brow-cyan", "brow-violet", "waves", "crescents"]))), "ending-base", 84, [584], 68)
    for (const part of ["fan", "fold", "seat"]) await writeSizes(await sharp(layer(`cap-${part}`)).png().toBuffer(), `ending-${part}`, 84, [584], 68)
}

// The hero conductor's bow tie, which wiggles from its knot: the bow itself, and what lies under it, the frame's rim and nothing
// below, cut to the bow's own shape. The page hides the painted bow with the bow's shape and lays these over it, so the live bow
// can turn without the painted one showing behind it. At the mascot's own sizes, so it is exactly as sharp
async function writeBow() {
    const bow = await pixels(layer("bow"))
    const under = await stacked(["bow"])
    for (let i = 0; i < under.length; i += 4) {
        const alpha = Math.round((under[i + 3] * bow[i + 3]) / 255)
        under[i + 3] = alpha
        // Clear hidden RGB under fully transparent pixels so 1:1 encodes (no resize premultiply) don't carry the masked mascot
        if (alpha === 0) under[i] = under[i + 1] = under[i + 2] = 0
    }
    await writeSizes(await sharp(layer("bow")).png().toBuffer(), "bow", 84, mascotWidths, 68)
    await writeSizes(await png(under), "bow-under", 84, mascotWidths, 68)
}

// The conductor at a small size, written into the page itself, so it holds the conductor's place from the first frame and the whole
// picture resolves out of it without a jump. Resized directly from the lossless master and encoded as AVIF to stay lighter and sharper
async function writeMascotPreview() {
    const width = 280
    const height = Math.round((crop.height * width) / crop.width)
    const picture = await sharp(await finished()).extract(crop).resize(width, height, { fit: "fill", kernel: "lanczos3" }).avif(avif(36)).toBuffer()
    await writeFile(fileURLToPath(new URL("../src/lib/mascot-preview.json", import.meta.url)), `${JSON.stringify({ src: `data:image/avif;base64,${picture.toString("base64")}` })}\n`)
    console.log(`wrote the conductor's preview, ${picture.length} bytes (${width}x${height})`)
}

// The conductor's train, seen from above. Both pictures are cut to what they draw at one scale, three times the size the homepage
// shows them in, see src/components/sections/Train.astro
const carWidth = 132
async function writeTrain() {
    await mkdir(art("train"), { recursive: true })
    for (const [name, file] of [["engine", "52-conductor-engine"], ["wagon", "53-conductor-wagon"]]) {
        const cut = await sharp(`${family}${file}.png`).trim({ threshold: 0 }).png().toBuffer()
        const sized = sharp(cut).resize({ width: carWidth, kernel: "lanczos3" })
        const { height } = await sized.clone().webp(webp(86)).toFile(art(`train/${name}.webp`))
        await sized.avif(avif(70)).toFile(art(`train/${name}.avif`))
        console.log(`wrote train/${name} (${carWidth}x${height})`)
    }
}

// The icons named on the command line, or all of them
const onlyIcons = icons.filter((slug) => process.argv.slice(2).includes(slug))
const named = onlyIcons.length > 0 ? onlyIcons : icons

const steps = {
    mascot: async () => writeSizes(await finished(), "mascot", 84, mascotWidths, 64),
    preview: writeMascotPreview,
    glow: async () => writeSizes(await withHalo(await waves()), "waves-glow", 84, [584], 68),
    face: writeFace,
    parts: () => writeParts(named),
    ending: writeEnding,
    bow: writeBow,
    site: writeSiteIcons,
    icons: () => writeIcons(named),
    depth: writeDepth,
    train: writeTrain,
}
const only = process.argv.slice(2)
for (const [name, step] of Object.entries(steps)) {
    if (only.length === 0 || only.includes(name)) await step()
}
if (only.includes("sky-icons") && !only.includes("icons")) await writeIcons([...skyIcons])
