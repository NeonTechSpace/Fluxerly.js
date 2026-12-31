// The conductor's companions: icons of what a bot does, each placed where its meaning belongs in the
// hero. Read left to right they follow the tagline: the radio of the first reply and the keycap and
// bell of a bot's first commands and events where the story starts, a message riding the ribbon toward
// the host, a balloon let go low over the water, a drop of starlight beside the conductor, and
// the megaphone announcing it at the far edge of the water.
//
// They hang at three depths. Far ones sit behind the ribbon in the haze and are not reflected,
// mid and near ones are reflected by the water. Each drifts, bobs and tilts on slow paths of its
// own, and every path starts at its rest pose, so scene time zero is the Still frame.
//
// In Immersive they notice the pointer: one close by leans a little toward it and brightens, and
// as the hero scrolls away they rise a little faster than the page, left behind on the surface

import { iconAvifSrc, iconSrc, supportsAvif, type IconName } from "../lib/art.ts"
import { looks, specs, type CompanionDepth, type Spec } from "./companion-specs.ts"
import {
    bindTextureUnit,
    mat4Compose2D,
    mat4Multiply,
    projectPoint,
    setBlendMode,
    uniform1f,
    uniformMat4,
    type GLMesh,
    type GLProgram,
} from "./gl.ts"
import { stackedQuery, type HeroLayout } from "./layout.ts"

const tau = Math.PI * 2
const degrees = Math.PI / 180
// Art comes in two sizes. The larger loads only when the smaller would be magnified
const smallArt = 320
// Noticing the pointer: it starts this many pixels from a companion's edge and is whole at the
// nearer distance. The lean in degrees at most, how much brighter it gets, and how quickly it turns
// toward the pointer and back, in seconds
const noticeFar = 160
const noticeNear = 40
const noticeLean = 6
const noticeLift = 0.2
const noticeIn = 0.35
const noticeOut = 0.7
// The pointer rests on a companion inside this share of its height from its middle
const onShare = 0.45
// How long a multi-part icon takes to start moving once its parts have taken over from the whole picture
const partsWake = 2

export interface CompanionTexture {
    readonly width: number
    readonly height: number
    readonly glTexture?: WebGLTexture | null
    upload?(): void
    dispose(): void
}

export interface CompanionLoader {
    load(url: string): Promise<CompanionTexture>
    fromElement?(img: HTMLImageElement): Promise<CompanionTexture>
}

interface PartSpec {
    src: string
    left: number
    top: number
    width: number
    height: number
    move?: { kind: string; seconds: number; x: number; y: number; turn: number; tall: number; aroundX: number; aroundY: number }
}

interface CompanionPart {
    spec: PartSpec
    texture: CompanionTexture
    visible: boolean
    x: number
    y: number
    z: number
    rotZ: number
    scaleX: number
    scaleY: number
    opacity: number
    lift: number
}

interface Companion {
    spec: Spec
    ratio: number
    haze: number
    baseOpacity: number
    texture: CompanionTexture | null
    loadState: "unloaded" | "loading" | "loaded"
    partsState: "unloaded" | "loading" | "loaded"
    visible: boolean
    wholeVisible: boolean
    // Rest position in world units, and pixel travel converted to world units
    x: number
    y: number
    z: number
    unit: number
    // Live transform updated each frame
    posX: number
    posY: number
    posZ: number
    rotZ: number
    scaleX: number
    scaleY: number
    lift: number
    // Its size on screen in hero pixels
    height: number
    // Sine of each phase, so every motion starts from zero
    rest: [number, number, number, number]
    // How much it is noticing the pointer right now, from 0 to 1, and which way it leans, from -1 to 1
    attention: number
    lean: number
}

// What the companions see of the pointer, in hero pixels. `notice` is how much they may react, 0 at rest
export interface PointerView {
    x: number
    y: number
    notice: number
}

// The companion the pointer rests on, with its middle in hero pixels, or index -1
export interface Under {
    index: number
    x: number
    y: number
}

export interface Companions {
    readonly count: number
    readonly under: Readonly<Under>
    // Brings the multi-part icons' parts so the page keeps moving while they land. Only the live scene does
    loadParts(loader: CompanionLoader, onInitTexture?: (texture: CompanionTexture) => void): Promise<void>
    load(
        loader: CompanionLoader,
        heroHeight: number,
        pixelRatio: number,
        heroIcons?: ReadonlyMap<string, HTMLImageElement>,
        initialLayout?: HeroLayout | null,
    ): Promise<CompanionTexture[]>
    place(layout: HeroLayout, focal: number, restHeight: number, pixelRatio?: number): void
    // Gates deferred stacked -> wide companion loads so unfolding at the footer waits until the hero returns to view
    setInView(visible: boolean): void
    update(time: number, drift: number, dip: number, pointer: Readonly<PointerView>, viewProjMatrix: Float32Array): void
    drawDepth(
        gl: WebGL2RenderingContext,
        program: GLProgram,
        quad: GLMesh,
        depth: CompanionDepth,
        viewMatrix: Float32Array,
        projectionMatrix: Float32Array,
        modelMat: Float32Array,
        mvMat: Float32Array,
    ): void
    dispose(): void
}

export function createCompanions(ratios: Record<CompanionDepth, number>): Companions {
    const items: Companion[] = specs.map((spec) => {
        const look = looks[spec.depth]
        return {
            spec,
            ratio: ratios[spec.depth],
            haze: look.haze,
            baseOpacity: look.opacity,
            texture: null,
            loadState: "unloaded",
            partsState: "unloaded",
            visible: false,
            wholeVisible: true,
            x: 0,
            y: 0,
            z: 0,
            unit: 1,
            posX: 0,
            posY: 0,
            posZ: 0,
            rotZ: 0,
            scaleX: 1,
            scaleY: 1,
            lift: 1,
            height: 0,
            rest: spec.phase.map(Math.sin) as Companion["rest"],
            attention: 0,
            lean: 0,
        }
    })
    // Multi-part icon pieces are lazy-loaded after hero-ready so icon-parts.json stays off the initial critical bundle
    const partsOf: CompanionPart[][] = items.map(() => [])
    const partsFrom = items.map(() => Infinity)
    let cachedIconParts: Partial<Record<IconName, { pieces: PartSpec[] }>> | null = null
    let partsRequested = false
    let activeLoader: CompanionLoader | null = null
    let activeHeroIcons: ReadonlyMap<string, HTMLImageElement> | undefined
    let activeOnInitTexture: ((texture: CompanionTexture) => void) | undefined
    // The icons' load held back on a stacked layout, and the last placing to repeat once they arrive
    let waiting: ((onInitTexture?: (texture: CompanionTexture) => void) => Promise<unknown>) | null = null
    let lastLayout: HeroLayout | null = null
    let lastFocal = 1
    let lastRestHeight = 0
    let pendingFitLoad = false
    let tryPendingUnstack: (() => void) | null = null
    let inView = true
    let latestHeight = 0
    let latestPixelRatio = 1
    // After dispose, such as when Still is chosen, nothing more loads and a late texture is freed instead of attached
    let disposed = false
    let stopWaiting: (() => void) | null = null
    const under: Under = { index: -1, x: 0, y: 0 }
    const ndcScratch: [number, number] = [0, 0]
    let heroWidth = 1
    let heroHeight = 1
    let lastTime = 0
    const uploadQueue: (() => void)[] = []
    let uploadRaf = 0

    const canUpload = () => inView && !(typeof document !== "undefined" && document.documentElement?.dataset?.heroGliding)

    const flushUploads = () => {
        uploadRaf = 0
        if (disposed) {
            while (uploadQueue.length > 0) uploadQueue.shift()!()
            return
        }
        if (!canUpload()) return
        for (let count = 0; count < 2 && uploadQueue.length > 0; count++) {
            uploadQueue.shift()!()
        }
        if (uploadQueue.length > 0) {
            if (typeof requestAnimationFrame === "function") uploadRaf = requestAnimationFrame(flushUploads)
            else queueMicrotask(flushUploads)
        }
    }

    const scheduleUploads = () => {
        if (!uploadRaf && !disposed && uploadQueue.length > 0 && canUpload()) {
            if (typeof requestAnimationFrame === "function") uploadRaf = requestAnimationFrame(flushUploads)
            else queueMicrotask(flushUploads)
        }
    }

    const onHeroGlide = () => scheduleUploads()
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("fluxerly:hero-glide", onHeroGlide)
    }

    const enqueueUpload = (task: () => void) =>
        new Promise<void>((resolve) => {
            if (disposed) {
                resolve()
                return
            }
            uploadQueue.push(() => {
                if (!disposed) task()
                resolve()
            })
            scheduleUploads()
        })

    const placeItem = (item: Companion, layout: HeroLayout, focal: number, restHeight: number) => {
        const { ratio, spec, texture } = item
        item.visible = !layout.stacked && Boolean(texture) && (spec.fits?.(layout) ?? true)
        if (!texture || texture.height < 1) return
        // Rest pixels map onto the companion's own depth, like the stars onto theirs
        const [cx, cy] = spec.place(layout)
        const height = spec.size * layout.height
        item.x = (cx - layout.width / 2) * ratio
        item.y = restHeight + (layout.horizon - cy) * ratio
        item.z = -focal * ratio
        item.unit = (layout.height / 1080) * ratio
        item.height = height
        item.scaleX = ((height * texture.width) / texture.height) * ratio
        item.scaleY = height * ratio
    }

    const reuseDomImage = async (
        loader: CompanionLoader,
        heroIcons: ReadonlyMap<string, HTMLImageElement> | undefined,
        slug: string,
        needed: number,
    ): Promise<CompanionTexture | null> => {
        if (!loader.fromElement) return null
        const img = heroIcons?.get(slug)
        if (!img || img.hidden) return null
        try {
            if (!(img.complete && img.naturalWidth > 0)) await img.decode()
        } catch {
            return null
        }
        if (img.naturalWidth < 1 || img.naturalHeight < 1) return null
        // Trimmed art is narrower than its 320/640 box, so check the loaded variant by filename.
        // Keep a decoded 320w DOM image when it covers the rendered height cleanly instead of re-fetching 640w
        if (needed > smallArt * 1.15 && !/-640\.(avif|webp)(?:$|\?)/i.test(img.currentSrc)) return null
        try {
            return await loader.fromElement(img)
        } catch {
            return null
        }
    }

    const loadWholeItem = async (
        item: Companion,
        loader: CompanionLoader,
        stageHeight: number,
        pixelRatio: number,
        heroIcons: ReadonlyMap<string, HTMLImageElement> | undefined,
        useAvif: boolean,
    ): Promise<CompanionTexture | null> => {
        if (disposed || item.loadState !== "unloaded") return null
        item.loadState = "loading"
        const needed = item.spec.size * stageHeight * pixelRatio
        const targetWidth: 320 | 640 = needed > smallArt ? 640 : 320
        const primaryUrl = useAvif ? iconAvifSrc(item.spec.slug, targetWidth) : iconSrc(item.spec.slug, targetWidth)
        let texture: CompanionTexture
        try {
            const reused = await reuseDomImage(loader, heroIcons, item.spec.slug, needed)
            if (reused) {
                texture = reused
            } else if (useAvif) {
                texture = await loader.load(primaryUrl).catch(() => loader.load(iconSrc(item.spec.slug, targetWidth)))
            } else {
                texture = await loader.load(primaryUrl)
            }
        } catch (error) {
            item.loadState = "unloaded"
            throw error
        }
        if (disposed) {
            texture.dispose()
            item.loadState = "unloaded"
            return null
        }
        item.texture = texture
        item.loadState = "loaded"
        return texture
    }

    const loadPartsForItem = async (
        item: Companion,
        index: number,
        loader: CompanionLoader,
        onInitTexture?: (texture: CompanionTexture) => void,
    ) => {
        if (disposed || item.partsState !== "unloaded" || !cachedIconParts) return
        const partSpecs = (cachedIconParts[item.spec.slug]?.pieces ?? []) as PartSpec[]
        if (!partSpecs.length) {
            item.partsState = "loaded"
            return
        }
        item.partsState = "loading"
        let textures: CompanionTexture[]
        try {
            const useAvif = await supportsAvif()
            textures = await Promise.all(partSpecs.map((spec) => loader.load(useAvif ? spec.src.replace(".webp", ".avif") : spec.src)))
        } catch (error) {
            item.partsState = "unloaded"
            throw error
        }
        if (disposed) {
            for (const texture of textures) texture.dispose()
            item.partsState = "unloaded"
            return
        }
        const look = looks[item.spec.depth]
        const created: CompanionPart[] = partSpecs.map((spec, order) => ({
            spec,
            texture: textures[order]!,
            visible: false,
            x: 0,
            y: 0,
            z: 0,
            rotZ: 0,
            scaleX: 1,
            scaleY: 1,
            opacity: look.opacity,
            lift: 1,
        }))
        const toUpload = onInitTexture ? textures : textures.filter((texture) => typeof texture.upload === "function")
        if (toUpload.length > 0) {
            await Promise.all(
                toUpload.map((texture) =>
                    enqueueUpload(() => {
                        texture.upload?.()
                        onInitTexture?.(texture)
                    }),
                ),
            )
        }
        if (disposed) {
            for (const part of created) part.texture.dispose()
            item.partsState = "unloaded"
            return
        }
        partsOf[index] = created
        partsFrom[index] = lastTime
        item.partsState = "loaded"
    }

    const loadNewlyFitting = async () => {
        if (disposed || waiting || !activeLoader || !lastLayout || lastLayout.stacked || !inView) return
        const loader = activeLoader
        const layout = lastLayout
        const stageHeight = latestHeight || layout.height
        const pixelRatio = latestPixelRatio
        const toLoadWhole = items.filter((item) => item.loadState === "unloaded" && (item.spec.fits?.(layout) ?? true))
        if (toLoadWhole.length > 0) {
            const useAvif = await supportsAvif()
            if (disposed) return
            await Promise.all(
                toLoadWhole.map(async (item) => {
                    try {
                        const texture = await loadWholeItem(item, loader, stageHeight, pixelRatio, activeHeroIcons, useAvif)
                        if (!texture || disposed) return
                        await enqueueUpload(() => {
                            texture.upload?.()
                            activeOnInitTexture?.(texture)
                        })
                        if (!disposed && lastLayout) placeItem(item, lastLayout, lastFocal, lastRestHeight)
                    } catch (reason) {
                        if (!disposed) console.warn("A sky icon could not load and stays hidden:", reason)
                    }
                }),
            )
        }
        if (disposed || !partsRequested || !cachedIconParts || !lastLayout || lastLayout.stacked) return
        await Promise.all(
            items.map(async (item, index) => {
                if (item.partsState !== "unloaded" || !(item.spec.fits?.(lastLayout!) ?? true)) return
                try {
                    await loadPartsForItem(item, index, loader, activeOnInitTexture)
                } catch (reason) {
                    if (!disposed) console.warn("The sky's icons stay whole:", reason)
                }
            }),
        )
    }

    return {
        count: items.length,
        under,

        async load(loader, stageHeight, pixelRatio, heroIcons, initialLayout) {
            if (disposed) return []
            activeLoader = loader
            activeHeroIcons = heroIcons
            if (!latestHeight) latestHeight = stageHeight
            latestPixelRatio = pixelRatio
            if (initialLayout) lastLayout = initialLayout
            // A stacked layout shows none of them, so it doesn't pay for them
            if (window.matchMedia(stackedQuery).matches) {
                waiting = async (onInitTexture) => {
                    activeOnInitTexture = onInitTexture
                    const loaded = await this.load(loader, latestHeight || stageHeight, latestPixelRatio || pixelRatio, heroIcons, lastLayout)
                    if (disposed) return
                    const toUpload = onInitTexture ? loaded : loaded.filter((texture) => typeof texture.upload === "function")
                    if (toUpload.length > 0) {
                        await Promise.all(
                            toUpload.map((texture) =>
                                enqueueUpload(() => {
                                    texture.upload?.()
                                    onInitTexture?.(texture)
                                }),
                            ),
                        )
                    }
                    if (!disposed && lastLayout) {
                        for (const item of items) placeItem(item, lastLayout, lastFocal, lastRestHeight)
                    }
                }
                return []
            }
            const useAvif = await supportsAvif()
            if (disposed) return []
            const layoutForFit = initialLayout ?? lastLayout
            const results = await Promise.all(
                items.map(async (item) => {
                    // Skip fetching companions that do not fit the current viewport; place() loads them lazily if a resize opens room
                    if (layoutForFit && !(item.spec.fits?.(layoutForFit) ?? true)) return null
                    return loadWholeItem(item, loader, stageHeight, pixelRatio, heroIcons, useAvif)
                }),
            )
            return results.filter((texture): texture is CompanionTexture => texture !== null)
        },

        async loadParts(loader, onInitTexture) {
            if (disposed || partsRequested) return
            activeLoader = loader
            activeOnInitTexture = onInitTexture
            // On a screen with no room for them now (or if whole icons are still pending from a stacked load),
            // load the whole icons and their parts once there is room and the hero is in view
            const query = window.matchMedia(stackedQuery)
            if (waiting || query.matches) {
                const unstacked = () => {
                    if (disposed || query.matches || !inView) return
                    stopWaiting?.()
                    const whole = waiting
                    waiting = null
                    // Nothing awaits this late load, so its failure is reported here, as the first load's is by its caller.
                    // A failed icon leaves the icons unplaced, so they can stay hidden, while failed parts leave them whole
                    if (whole) {
                        void whole(onInitTexture).then(
                            () =>
                                this.loadParts(loader, onInitTexture).catch((reason: unknown) => {
                                    if (!disposed) console.warn("The sky's icons stay whole:", reason)
                                }),
                            (reason: unknown) => {
                                if (!disposed) console.warn("The sky's icons could not load and can stay hidden:", reason)
                            },
                        )
                    } else {
                        void this.loadParts(loader, onInitTexture).catch((reason: unknown) => {
                            if (!disposed) console.warn("The sky's icons stay whole:", reason)
                        })
                    }
                }
                if (!query.matches && inView) {
                    unstacked()
                    return
                }
                stopWaiting?.()
                query.addEventListener("change", unstacked)
                tryPendingUnstack = unstacked
                stopWaiting = () => {
                    query.removeEventListener("change", unstacked)
                    tryPendingUnstack = null
                    stopWaiting = null
                }
                return
            }
            partsRequested = true
            const { default: iconParts } = await import("../lib/icon-parts.json", { with: { type: "json" } })
            if (disposed) return
            cachedIconParts = iconParts as Partial<Record<IconName, { pieces: PartSpec[] }>>
            await Promise.all(
                items.map(async (item, index) => {
                    if (lastLayout && !(item.spec.fits?.(lastLayout) ?? true)) return
                    await loadPartsForItem(item, index, loader, onInitTexture)
                }),
            )
        },

        place(layout, focal, restHeight, pixelRatio) {
            lastLayout = layout
            lastFocal = focal
            lastRestHeight = restHeight
            heroWidth = layout.width
            heroHeight = layout.height
            latestHeight = layout.height
            if (pixelRatio !== undefined) latestPixelRatio = pixelRatio
            let needsLazyLoad = false
            for (const item of items) {
                placeItem(item, layout, focal, restHeight)
                if (
                    !layout.stacked &&
                    !waiting &&
                    activeLoader &&
                    (item.spec.fits?.(layout) ?? true) &&
                    (item.loadState === "unloaded" || (partsRequested && item.partsState === "unloaded"))
                ) {
                    needsLazyLoad = true
                }
            }
            if (needsLazyLoad && !disposed) {
                if (inView) void loadNewlyFitting()
                else pendingFitLoad = true
            }
        },

        setInView(visible) {
            inView = visible
            if (visible && !disposed) {
                tryPendingUnstack?.()
                if (pendingFitLoad) {
                    pendingFitLoad = false
                    void loadNewlyFitting()
                }
                scheduleUploads()
            }
        },

        // Runs every frame, so it reads the numbers by index and allocates nothing
        update(time, drift, dip, pointer, viewProjMatrix) {
            const turns = tau * time
            // Seconds since the last frame. A jump, such as the rest frame drawn for Still, counts as none
            const step = time - lastTime
            const dt = step > 0 && step < 0.25 ? step : 0
            lastTime = time
            under.index = -1
            let closest = Infinity
            for (let i = 0; i < items.length; i++) {
                const item = items[i]!
                const { path, bob, tilt, phase } = item.spec
                const rest = item.rest
                const dx = path[0] * (Math.sin(turns / path[2] + phase[0]) - rest[0])
                const dy = path[1] * (Math.sin(turns / path[3] + phase[1]) - rest[1]) + bob[0] * (Math.sin(turns / bob[1] + phase[2]) - rest[2])
                const swing = tilt[1] * (Math.sin(turns / tilt[2] + phase[3]) - rest[3])
                const rise = looks[item.spec.depth].rise * dip * heroHeight * item.ratio
                item.posX = item.x + dx * item.unit * drift
                item.posY = item.y - dy * item.unit * drift + rise
                item.posZ = item.z

                // Where it is on screen, and how near the pointer is to its edge
                let target = 0
                if (item.visible && pointer.notice > 0) {
                    projectPoint(ndcScratch, item.posX, item.posY, item.posZ, viewProjMatrix)
                    const sx = (ndcScratch[0] + 1) * 0.5 * heroWidth
                    const sy = (1 - ndcScratch[1]) * 0.5 * heroHeight
                    const px = pointer.x - sx
                    const py = pointer.y - sy
                    const distance = Math.hypot(px, py)
                    const edge = Math.max(0, distance - item.height * 0.35)
                    const t = Math.min(1, Math.max(0, (noticeFar - edge) / (noticeFar - noticeNear)))
                    target = t * t * (3 - 2 * t)
                    // Keeps its last lean while it eases back, so it never flips
                    if (target > 0.01) item.lean = Math.max(-1, Math.min(1, px / noticeFar))
                    if (distance < item.height * onShare && distance < closest) {
                        closest = distance
                        under.index = i
                        under.x = sx
                        under.y = sy
                    }
                }
                const ease = 1 - Math.exp(-dt / (target > item.attention ? noticeIn : noticeOut))
                item.attention += (target - item.attention) * ease
                const attention = item.attention * pointer.notice
                // Toward the pointer: the top leans the way it is
                item.rotZ = (tilt[0] + swing * drift - item.lean * noticeLean * attention) * degrees
                item.lift = 1 + noticeLift * attention

                // Its parts, around the place the whole picture has this frame. The whole picture stands aside once they are here
                const parts = partsOf[i]!
                const live = time >= partsFrom[i]! && item.visible
                item.wholeVisible = !live || parts.length === 0
                if (parts.length) {
                    if (!live) {
                        if (parts[0]!.visible) {
                            for (const part of parts) part.visible = false
                        }
                    } else {
                        const age = Math.min(1, Math.max(0, (time - partsFrom[i]!) / partsWake))
                        const wake = age * age * (3 - 2 * age) * drift
                        const angle = item.rotZ
                        const cos = Math.cos(angle)
                        const sin = Math.sin(angle)
                        // The picture's long side is the square the parts were placed in
                        const side = Math.max(item.scaleX, item.scaleY)
                        const baseOpacity = item.baseOpacity
                        for (const part of parts) {
                            part.visible = true
                            const { spec } = part
                            part.lift = item.lift
                            const centerX = spec.left + spec.width / 2 - 0.5
                            const centerY = 0.5 - spec.top - spec.height / 2
                            let localX = centerX * side
                            let localY = centerY * side
                            let turn = 0
                            let tall = 1
                            const move = spec.move
                            if (move && move.kind === "sway") {
                                const wave = Math.sin((turns / move.seconds) % tau) * wake
                                turn = -move.turn * wave * degrees
                                const aroundX = (move.aroundX - 0.5) * side
                                const aroundY = (0.5 - move.aroundY) * side
                                const c = Math.cos(turn)
                                const s = Math.sin(turn)
                                const fromX = localX - aroundX
                                const fromY = localY - aroundY
                                localX = aroundX + fromX * c - fromY * s + move.x * side * wave
                                localY = aroundY + fromX * s + fromY * c - move.y * side * wave
                            } else if (move && move.kind === "stretch") {
                                const wave = 0.5 - 0.5 * Math.cos((turns / move.seconds) % tau)
                                const aroundY = (0.5 - move.aroundY) * side
                                tall = 1 + move.tall * wave * wake
                                localY = aroundY + (localY - aroundY) * tall
                            } else if (move && move.kind === "pulse") {
                                const wave = 0.5 - 0.5 * Math.cos((turns / move.seconds) % tau)
                                part.opacity = baseOpacity * (1 - 0.7 * wave * wake)
                            }
                            part.x = item.posX + localX * cos - localY * sin
                            part.y = item.posY + localX * sin + localY * cos
                            part.z = item.posZ
                            part.rotZ = angle + turn
                            part.scaleX = spec.width * side
                            part.scaleY = spec.height * side * tall
                        }
                    }
                }
            }
        },

        drawDepth(gl, program, quad, depth, viewMatrix, projectionMatrix, modelMat, mvMat) {
            let bound = false
            for (let i = 0; i < items.length; i++) {
                const item = items[i]!
                if (!item.visible || item.spec.depth !== depth) continue
                if (item.wholeVisible) {
                    const glTex = item.texture?.glTexture
                    if (!glTex) continue
                    if (!bound) {
                        bound = true
                        gl.useProgram(program.program)
                        setBlendMode(gl, "premultiplied")
                        uniformMat4(gl, program, "projectionMatrix", projectionMatrix)
                        gl.bindVertexArray(quad.vao)
                    }
                    mat4Compose2D(modelMat, item.posX, item.posY, item.posZ, item.rotZ, item.scaleX, item.scaleY)
                    mat4Multiply(mvMat, viewMatrix, modelMat)
                    uniformMat4(gl, program, "modelViewMatrix", mvMat)
                    uniform1f(gl, program, "uHaze", item.haze)
                    uniform1f(gl, program, "uOpacity", item.baseOpacity)
                    uniform1f(gl, program, "uLift", item.lift)
                    bindTextureUnit(gl, program, "uMap", 0, glTex)
                    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
                } else {
                    const parts = partsOf[i]!
                    for (let p = 0; p < parts.length; p++) {
                        const part = parts[p]!
                        const glTex = part.texture.glTexture
                        if (!part.visible || !glTex) continue
                        if (!bound) {
                            bound = true
                            gl.useProgram(program.program)
                            setBlendMode(gl, "premultiplied")
                            uniformMat4(gl, program, "projectionMatrix", projectionMatrix)
                            gl.bindVertexArray(quad.vao)
                        }
                        mat4Compose2D(modelMat, part.x, part.y, part.z, part.rotZ, part.scaleX, part.scaleY)
                        mat4Multiply(mvMat, viewMatrix, modelMat)
                        uniformMat4(gl, program, "modelViewMatrix", mvMat)
                        uniform1f(gl, program, "uHaze", item.haze)
                        uniform1f(gl, program, "uOpacity", part.opacity)
                        uniform1f(gl, program, "uLift", part.lift)
                        bindTextureUnit(gl, program, "uMap", 0, glTex)
                        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
                    }
                }
            }
        },

        dispose() {
            disposed = true
            if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
                window.removeEventListener("fluxerly:hero-glide", onHeroGlide)
            }
            if (uploadRaf && typeof cancelAnimationFrame === "function") {
                cancelAnimationFrame(uploadRaf)
                uploadRaf = 0
            }
            while (uploadQueue.length > 0) uploadQueue.shift()!()
            stopWaiting?.()
            waiting = null
            lastLayout = null
            activeLoader = null
            activeHeroIcons = undefined
            activeOnInitTexture = undefined
            for (const part of partsOf.flat()) {
                part.texture.dispose()
            }
            for (const item of items) {
                item.texture?.dispose()
                item.texture = null
            }
        },
    }
}
