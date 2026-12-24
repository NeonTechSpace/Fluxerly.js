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
        glass: facePart("glass", 537, 800, 992, 815),
    },
} as const
export type FacePartName = keyof typeof faceArt.parts

// Packed hero face binary bundle: 11 AVIF color/detail layers plus the lossless WebP glass mask in one fetch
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
// Stacked portrait and sideways-phone rules come first so upright screens never fall into the desktop branches.
// The same list goes on the preload in Site.astro
export const mascotSizes = [
    "(max-height: 480px) min(34vw, calc(69.7vh - 56px))",
    "(max-width: 340px) and (max-height: 600px) min(40vw, 16vh)",
    "(max-width: 359px) and (max-height: 700px) min(46vw, 19vh)",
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

// The icons the site places, by name. scripts/prepare-art.mjs cuts each at these widths, 160 for small places such
// as the menu and the docs, 320 and 640 for the sky and the sections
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

export const iconSrc = (name: IconName, width: 160 | 320 | 640) => `/art/icons/${name}-${width}.webp`

// The objects that stand larger than 280 px, which scripts/prepare-art.mjs also cuts nearly twice as fine
const sharpIcons: ReadonlySet<IconName> = new Set<IconName>([
    "first-reply-radio",
    "effect-plug",
    "results-signpost",
    "commands-key",
    "logs-scroll",
    "testing-flask",
    "production-server",
    "data-database",
    "api-book",
    "toolbox",
    "neonflux-bot",
    "sdk-package",
    "messages-plane",
])
/** The files of an object that may stand large, for a picture that says how wide it stands. Nothing where one file is enough */
export const iconSharpSet = (name: IconName) => (sharpIcons.has(name) ? `${iconSrc(name, 640)} 640w, /art/icons/${name}-1200.webp 1200w` : undefined)
export const iconAvifSrc = (slug: string, size: 160 | 320 | 640 | 1200): string => `/art/icons/${slug}-${size}.avif`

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

// The icon of each docs page, by the page's path under /docs/. Pages without one stand on their title alone
export const docsIcons: Readonly<Record<string, IconName>> = {
    index: "star-drop",
    "create-a-bot": "neonflux-bot",
    "quick-start": "first-reply-radio",
    "small-bot": "neonflux-bot",
    examples: "toolbox",
    cli: "toolbox",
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
    "starter-lifetime": "shutdown-switch",
    deploying: "deploy-balloon",
    sharding: "production-server",
    "application-supervision": "shutdown-switch",
    testing: "testing-flask",
    "effect-first-bot": "effect-plug",
    "effect-workflows": "effect-plug",
    "effect-application-testing": "testing-flask",
    "where-do-i": "results-signpost",
    troubleshooting: "errors-beacon",
    codes: "errors-beacon",
    faq: "support-lifebuoy",
    glossary: "api-book",
    "support-and-compatibility": "support-lifebuoy",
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
    cli: "toolbox",
} as const satisfies Record<string, IconName>
