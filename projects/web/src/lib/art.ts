import facePackData from "./face-pack.json" with { type: "json" }

// Geometry of the trimmed mascot derivatives made by scripts/prepare-art.mjs.
// Keep these numbers in sync with the crop in that script.

export const mascotArt = {
    width: 1168,
    height: 1676,
    // Average height of the two eye centers, as a fraction of the trimmed image height
    eyeLine: 0.5791,
    small: "/art/mascot-584.webp",
    smallAvif: "/art/mascot-440.avif",
    large: "/art/mascot-1168.webp",
    wavesSmall: "/art/waves-glow-584.webp",
    wavesAvif: "/art/waves-glow-584.avif",
    // At the end of the page: the conductor, and the cloth of its cap apart, which the updraft fills
    endingBody: "/art/ending-body-584.webp",
    endingBodyAvif: "/art/ending-body-584.avif",
    endingBase: "/art/ending-base-584.webp",
    endingFan: "/art/ending-fan-584.webp",
    endingFanAvif: "/art/ending-fan-584.avif",
    endingFold: "/art/ending-fold-584.webp",
    endingFoldAvif: "/art/ending-fold-584.avif",
    endingSeat: "/art/ending-seat-584.webp",
    endingSeatAvif: "/art/ending-seat-584.avif",
    bowAvif: (width: number) => `/art/bow-${width}.avif`,
    bowUnderAvif: (width: number) => `/art/bow-under-${width}.avif`,
} as const

// The living face: the glass's parts from the PSD, each cut to its own box of the 2048 canvas by scripts/prepare-art.mjs, which
// src/scene/face-shader.ts draws. Stacked as the PSD stacks them they are the painted glass again. Nothing but the live scenes ask
// for them
const facePart = (name: string, left: number, top: number, width: number, height: number) => ({ src: `/art/face/${name}.webp`, left, top, width, height })
export const faceArt = {
    // The glass's box on the canvas, which the shader draws, and the same box inside the trimmed mascot, where the page puts it
    glass: { left: 537, top: 800, width: 992, height: 815 },
    slot: { left: 537 - 450, top: 800 - 98, width: 992, height: 815 },
    parts: {
        far: facePart("far", 537, 800, 992, 815),
        mist: facePart("mist", 537, 682, 992, 992),
        lens: facePart("lens", 595, 1369, 865, 192),
        flow: facePart("flow", 595, 1369, 865, 192),
        violet: facePart("violet", 595, 1369, 865, 192),
        eyes: facePart("eyes", 613, 894, 802, 337),
        brows: facePart("brows", 640, 860, 750, 116),
        waves: facePart("waves", 830, 1040, 366, 316),
        wavesLight: facePart("waves-light", 830, 1040, 366, 316),
        crescents: facePart("crescents", 600, 1187, 848, 168),
        sheen: facePart("sheen", 537, 800, 992, 815),
        // The three waves in one picture, one under the other, each repeating sideways. Its box is only its own size
        water: facePart("water", 0, 0, 1024, 576),
        glass: facePart("glass", 537, 800, 992, 815),
    },
} as const
export type FacePartName = keyof typeof faceArt.parts

// Packed hero face binary bundle: 12 AVIF color/detail layers plus the lossless WebP glass mask in one fetch
export const facePack: {
    readonly url: "/art/face/pack.bin"
    readonly parts: Record<FacePartName, { readonly offset: number; readonly length: number; readonly type: string }>
} = {
    url: "/art/face/pack.bin",
    parts: facePackData.parts,
}

// The conductor comes at five widths so phones, laptops, 1.5x desktops and 4K displays each pick the rung nearest
// their rendered device pixels without overshooting into a much larger file. scripts/prepare-art.mjs writes them
export const mascotWidths = [440, 584, 680, 876, 1168] as const
const mascotFile = (width: number) => `/art/mascot-${width}.webp`
const mascotAvifFile = (width: number) => `/art/mascot-${width}.avif`
export const mascotSrcset = mascotWidths.map((width) => `${mascotFile(width)} ${width}w`).join(", ")
export const mascotAvifSrcset: string = mascotWidths.map((width) => `${mascotAvifFile(width)} ${width}w`).join(", ")
// The width of the conductor's file at this address, or undefined for another picture
export const mascotWidthOf = (address: string) =>
    mascotWidths.find((width) => address.endsWith(mascotFile(width)) || address.endsWith(mascotAvifFile(width)))
// The hero conductor's bow tie and what lies under it, at the same widths, so the browser picks the same size as for the conductor
export const bowFile = (width: number) => `/art/bow-${width}.webp`
export const bowUnderFile = (width: number) => `/art/bow-under-${width}.webp`
export const bowSrcset = mascotWidths.map((width) => `${bowFile(width)} ${width}w`).join(", ")
export const bowAvifSrcset: string = mascotWidths.map((width) => `${mascotArt.bowAvif(width)} ${width}w`).join(", ")

// The conductor's box as Hero.astro lays it out, so the browser picks the picture nearest the size it draws
// instead of the largest: the room between the eye line (42% up to 700px tall, 33% up to 860px, 38% between 861 and
// 939px, and 41.5% from 940px tall) and the 84px header clearance, divided by eyeLine * artRatio (0.831), never wider
// than four of the twelve columns. Page zoom on wide screens is folded into both the pixel offsets and height breaks.
// A foldable's inner screen has the eye line at 40% and gives the conductor two fifths of the width.
// Stacked portrait and sideways-phone rules come first so upright screens never fall into the desktop branches.
// The same list goes on the preload in Site.astro
export const mascotSizes = [
    "(max-height: 480px) min(34vw, calc(69.7vh - 56px))",
    "(max-width: 340px) and (max-height: 600px) min(40vw, 16vh)",
    "(max-width: 359px) and (max-height: 700px) min(46vw, 19vh)",
    "(min-width: 620px) and (max-width: 899px) and (min-height: 600px) and (min-aspect-ratio: 7/10) min(40vw, calc(48.1vh - 101px))",
    "(max-width: 899px) and (max-height: 700px) min(52vw, 22vh)",
    "(max-aspect-ratio: 4/5) min(52vw, 27vh)",
    "(min-width: 3200px) and (max-height: 1050px) min(calc(33.3vw - 72px), calc(50.5vh - 152px))",
    "(min-width: 3200px) and (max-height: 1290px) min(calc(33.3vw - 72px), calc(39.7vh - 152px))",
    "(min-width: 3200px) and (min-height: 1410px) min(calc(33.3vw - 72px), calc(49.9vh - 152px))",
    "(min-width: 3200px) min(calc(33.3vw - 72px), calc(45.7vh - 152px))",
    "(min-width: 2400px) and (max-height: 805px) min(calc(33.3vw - 55px), calc(50.5vh - 116px))",
    "(min-width: 2400px) and (max-height: 989px) min(calc(33.3vw - 55px), calc(39.7vh - 116px))",
    "(min-width: 2400px) and (min-height: 1081px) min(calc(33.3vw - 55px), calc(49.9vh - 116px))",
    "(min-width: 2400px) min(calc(33.3vw - 55px), calc(45.7vh - 116px))",
    "(min-width: 1920px) and (max-height: 700px) min(calc(33.3vw - 48px), calc(50.5vh - 101px))",
    "(min-width: 1920px) and (max-height: 860px) min(calc(33.3vw - 48px), calc(39.7vh - 101px))",
    "(min-width: 1920px) and (min-height: 940px) min(calc(33.3vw - 48px), calc(49.9vh - 101px))",
    "(min-width: 1920px) min(calc(33.3vw - 48px), calc(45.7vh - 101px))",
    "(min-width: 900px) and (max-height: 700px) min(30.8vw, calc(50.5vh - 101px))",
    "(min-width: 900px) and (max-height: 860px) min(30.8vw, calc(39.7vh - 101px))",
    "(min-width: 900px) and (min-height: 940px) min(30.8vw, calc(49.9vh - 101px))",
    "(min-width: 900px) min(30.8vw, calc(45.7vh - 101px))",
    "min(52vw, 27vh)",
].join(", ")

// The icons the site places, by name. scripts/prepare-art.mjs cuts each at these widths. A page shows one with Icon.astro, which
// gives the AVIF files first
export type IconName =
    | "first-reply-radio"
    | "effect-plug"
    | "results-signpost"
    | "commands-key"
    | "logs-scroll"
    | "testing-flask"
    | "production-server"
    | "data-database"
    | "neonflux-bot"
    | "roles-tags"
    | "messages-plane"
    | "events-bell"
    | "webhook-hook"
    | "announce-megaphone"
    | "retry-loop"
    | "cooldown-hourglass"
    | "shutdown-switch"
    | "deploy-balloon"
    | "support-lifebuoy"
    | "toolbox"
    | "sdk-package"
    | "star-drop"
    | "guard-shield"
    | "api-book"
    | "permission-lock"
    | "cache-disc"
    | "emoji-jack"
    | "config-sliders"
    | "errors-beacon"
    | "support-ticket"
    | "cli-terminal"
    | "voice-microphone"
    | "search-magnifier"
    | "health-gauge"
    | "shard-crystals"
    | "theme-palette"
    | "rate-limit-signal"
    | "quick-start-rocket"
    | "getting-started-compass"
    | "docs-map"
    | "status-lighthouse"
    | "oauth-keycard"
    | "monitoring-telescope"
    | "automation-gears"
    | "conductor-whistle"
    | "inventory-backpack"
    | "community-campfire"

/** The WebP file, for a browser without AVIF. Only the objects of the homepage's sky have one at 320 */
export const iconSrc = (name: IconName, width: 160 | 320 | 640) => `/art/icons/${name}-${width}.webp`

const iconWidths = [160, 320, 640, 1200] as const
export const iconAvifSrc = (slug: string, size: (typeof iconWidths)[number]): string => `/art/icons/${slug}-${size}.avif`
/**
 * The AVIF files of an object, for a source that says how wide the object stands. `shown` is its widest in CSS pixels, which leaves out
 * the files too fine for any screen: a phone draws three pixels for one, and the widest screens zoom the page by half and draw two
 */
export const iconAvifSet = (name: IconName, shown = Infinity) =>
    iconWidths
        .filter((_, index) => index === 0 || iconWidths[index - 1]! < shown * 3)
        .map((width) => `${iconAvifSrc(name, width)} ${width}w`)
        .join(", ")

// On screens finer than one pixel per CSS pixel, Safari settles for a file up to 1.4 times too small before it takes the next one.
// That can't be seen on a phone, and the others ask for a little more to make up for it
const roomOnPhones = 1.04
const roomElsewhere = 1.25
/**
 * The sizes of an object that stands `shown` CSS pixels wide, or as wide as `small` says on screens under 900 px. Wide screens zoom the
 * page, which sizes don't count in by themselves
 */
export const shownSizes = (shown: number, small = `${shown}px`) => {
    const zoomed = (zoom: number) => `${Math.round(shown * zoom * roomElsewhere)}px`
    return `(max-width: 899px) calc(${roomOnPhones} * ${small}), (min-width: 3200px) ${zoomed(1.5)}, (min-width: 2400px) ${zoomed(1.15)}, (max-resolution: 1dppx) ${shown}px, ${zoomed(1)}`
}

/** How the light of each object comes on by itself: slowly, as a screen starts, as a warning light, as something that calls twice, or as fire,
 * the only one that always burns. An object without a lamp of its own only gleams now and then. Each is painted a second time lit, and art/icons/lit/ holds what
 * that painting has over the resting one, see lightOver in scripts/prepare-art.mjs. Nothing else is ever laid over a painted object: A soft
 * light drowns its lines and its shadows */
export const lampOf: Partial<Record<IconName, "swells" | "starts" | "warns" | "calls" | "flickers" | "gleams">> = {
    "neonflux-bot": "starts",
    "community-campfire": "flickers",
    "cli-terminal": "starts",
    "status-lighthouse": "swells",
    "quick-start-rocket": "swells",
    "rate-limit-signal": "warns",
    "health-gauge": "starts",
    "errors-beacon": "warns",
    "first-reply-radio": "calls",
    "testing-flask": "swells",
    "production-server": "starts",
    "commands-key": "starts",
    "shard-crystals": "swells",
    "config-sliders": "starts",
    "oauth-keycard": "starts",
    "star-drop": "swells",
    "logs-scroll": "swells",
    "cooldown-hourglass": "swells",
    "deploy-balloon": "swells",
    "api-book": "swells",
    "effect-plug": "starts",
    "data-database": "starts",
    "shutdown-switch": "starts",
    "events-bell": "calls",
    "announce-megaphone": "calls",
    "results-signpost": "calls",
    toolbox: "gleams",
    "cache-disc": "gleams",
    "retry-loop": "gleams",
    "messages-plane": "gleams",
    "support-lifebuoy": "gleams",
    "support-ticket": "gleams",
    "theme-palette": "gleams",
    "sdk-package": "gleams",
    "guard-shield": "gleams",
    "webhook-hook": "gleams",
    "emoji-jack": "gleams",
    "roles-tags": "gleams",
    "voice-microphone": "calls",
    "search-magnifier": "gleams",
    "getting-started-compass": "gleams",
    "docs-map": "gleams",
    "monitoring-telescope": "gleams",
    "automation-gears": "gleams",
    "conductor-whistle": "calls",
    "inventory-backpack": "gleams",
    "permission-lock": "gleams",
}
export const lightWidths = [320, 640, 1200] as const
export const lightSrc = (name: IconName, width: (typeof lightWidths)[number]) => `/art/icons/lit/${name}-${width}.avif`
/** The light's files for an object shown like `iconAvifSet` says */
export const lightSet = (name: IconName, shown = Infinity) =>
    lightWidths
        .filter((_, index) => index === 0 || lightWidths[index - 1]! < shown * 3)
        .map((width) => `${lightSrc(name, width)} ${width}w`)
        .join(", ")

/** The painted parts of an object, which scripts/prepare-art.mjs writes to icon-parts.json */
export interface IconPartSet {
    /** How many pixels wide the whole object is in its plain files. The AVIF ones also come at each multiple up to `finest` */
    size: number
    finest: number
    shadow: string
    shadowRoom: number
    pieces: { src: string; left: number; top: number; width: number; height: number; lit?: boolean; move?: { kind: string; seconds: number; x: number; y: number; turn: number; tall: number; aroundX: number; aroundY: number } }[]
}
/** The address of a part painted with its object's lamp on, in the same box as the part */
export const litPart = (src: string) => src.replace(".webp", "-lit.webp")
/** The smallest file of a part that is sharp where its whole object covers this many device pixels */
export const partFile = (src: string, { size, finest }: Pick<IconPartSet, "size" | "finest">, covers: number) => {
    const times = Math.min(finest, Math.max(1, Math.ceil(covers / size - 0.02)))
    return src.replace(".webp", times === 1 ? ".avif" : `-${times}x.avif`)
}

// Minimal 1x1 AVIF image used once to detect browser AVIF decoding support for WebGL and JS image loaders
const avifProbe =
    "data:image/avif;base64,AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAAB4AAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgSACAAAAABRpc3BlAAAAAAAAAAEAAAABAAAAEHBpeGkAAAAAAwgICAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAAmbWRhdBIACgc4AAbQENBpMhEZQmMEwAA0AAAAkEDJHGFCvg=="

let avifSupport: Promise<boolean> | undefined

export const supportsAvif = (): Promise<boolean> => {
    if (avifSupport) return avifSupport
    if (typeof Image === "undefined") return (avifSupport = Promise.resolve(false))
    avifSupport = new Promise<boolean>((resolve) => {
        const image = new Image()
        image.onload = () => resolve(image.naturalWidth === 1 && image.naturalHeight === 1)
        image.onerror = () => resolve(false)
        image.src = avifProbe
    })
    return avifSupport
}

/** The address of a picture's AVIF file, or of its WebP file in a browser without AVIF. Only for a picture that comes as both */
export const lightest = async (webpFile: string): Promise<string> => ((await supportsAvif()) ? webpFile.replace(".webp", ".avif") : webpFile)

// The icon of each docs page, by the page's path under /docs/. Pages without one stand on their title alone
export const docsIcons: Readonly<Record<string, IconName>> = {
    index: "star-drop",
    "create-a-bot": "neonflux-bot",
    "quick-start": "quick-start-rocket",
    "small-bot": "neonflux-bot",
    examples: "inventory-backpack",
    cli: "cli-terminal",
    messages: "messages-plane",
    "announcement-channels": "announce-megaphone",
    commands: "commands-key",
    "events-and-collectors": "events-bell",
    "guilds-and-permissions": "permission-lock",
    "history-and-cache": "cache-disc",
    "emoji-and-stickers": "emoji-jack",
    "webhooks-and-oauth": "webhook-hook",
    // The shield with its engraved check, for the list a bot is checked against before it runs unattended
    "production-checklist": "guard-shield",
    configuration: "config-sliders",
    logging: "logs-scroll",
    reliability: "retry-loop",
    "starter-lifetime": "conductor-whistle",
    deploying: "deploy-balloon",
    sharding: "shard-crystals",
    "application-supervision": "automation-gears",
    testing: "testing-flask",
    "effect-first-bot": "effect-plug",
    "effect-workflows": "effect-plug",
    "effect-application-testing": "testing-flask",
    "where-do-i": "docs-map",
    troubleshooting: "errors-beacon",
    codes: "search-magnifier",
    faq: "support-lifebuoy",
    glossary: "api-book",
    "support-and-compatibility": "status-lighthouse",
    api: "api-book",
}

// Each feature page's icon, the one its hero carries
export const featureIcons = {
    "first-reply": "first-reply-radio",
    effect: "effect-plug",
    results: "results-signpost",
    commands: "commands-key",
    logs: "logs-scroll",
    testing: "testing-flask",
    production: "production-server",
    data: "data-database",
    raw: "api-book",
    cli: "cli-terminal",
} as const satisfies Record<string, IconName>
