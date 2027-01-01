// Paints a DPR-crisp, glass-accurate 2D twin of the full Hero UI (wordmark, tagline, subline, CTA pills,
// server and GitHub coins and npm install waterline bar) onto a WebGL2 quad at the Conductor's depth (z = -focal).
// Visible only to the underwater refraction pass once the rising water crosses the horizon so underwater
// refraction preserves every gradient, specular rim, shadow, SVG icon and exact DOM text line with zero shift

import { createCanvasTexture, type GLCanvasTexture } from "./gl"
import { scenePixelRatio } from "./still-frame"

export const uiTwinShader = {
    vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        varying vec2 vUv;
        void main() {
            gl_FragColor = texture2D(uMap, vUv);
        }
    `,
}

export interface HeroUiTwin {
    readonly texture: GLCanvasTexture
    visible: boolean
    x: number
    y: number
    z: number
    scaleX: number
    scaleY: number
    paint(stage: HTMLElement, width: number, height: number): void
    dispose(): void
}

interface Box {
    left: number
    top: number
    width: number
    height: number
}

function stripShiftY(element: HTMLElement, zoom: number) {
    let shift = 0
    const style = getComputedStyle(element)
    const rawTranslate = style.translate
    if (rawTranslate && rawTranslate !== "none") {
        const y = parseFloat(rawTranslate.trim().split(/\s+/)[1] ?? "0")
        if (Number.isFinite(y)) shift += y * zoom
    }
    const rawTransform = style.transform
    if (rawTransform && rawTransform !== "none") {
        let ty = 0
        if (rawTransform.startsWith("matrix3d(")) {
            ty = parseFloat(rawTransform.slice(9, -1).split(",")[13] ?? "0")
        } else if (rawTransform.startsWith("matrix(")) {
            ty = parseFloat(rawTransform.slice(7, -1).split(",")[5] ?? "0")
        }
        if (Number.isFinite(ty)) shift += ty * zoom
    }
    return shift
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    const radius = Math.min(r, w / 2, h / 2)
    ctx.beginPath()
    ctx.moveTo(x + radius, y)
    ctx.arcTo(x + w, y, x + w, y + h, radius)
    ctx.arcTo(x + w, y + h, x, y + h, radius)
    ctx.arcTo(x, y + h, x, y, radius)
    ctx.arcTo(x, y, x + w, y, radius)
    ctx.closePath()
}

function fontBaselineOffset(ctx: CanvasRenderingContext2D, lineHeight: number, fontSize: number) {
    const metrics = ctx.measureText("Mg")
    const ascent = metrics.fontBoundingBoxAscent || fontSize * 0.8
    const descent = metrics.fontBoundingBoxDescent || fontSize * 0.2
    return (lineHeight - (ascent + descent)) / 2 + ascent
}

// Extracts the exact browser-laid-out lines (honoring text-wrap: balance/pretty and inline span joins) from a DOM text container
function collectDomLines(el: HTMLElement, stageBox: DOMRect, shiftY: number, fontSize: number) {
    const lines: { text: string; left: number; right: number; top: number; height: number }[] = []
    if (typeof document === "undefined" || typeof document.createRange !== "function") return lines
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    let node: Node | null
    while ((node = walker.nextNode())) {
        const value = node.nodeValue ?? ""
        const re = /\S+/g
        let match: RegExpExecArray | null
        while ((match = re.exec(value))) {
            range.setStart(node, match.index)
            range.setEnd(node, match.index + match[0].length)
            const r = range.getBoundingClientRect()
            if (r.width <= 0 || r.height <= 0) continue
            const left = r.left - stageBox.left
            const right = r.right - stageBox.left
            const top = r.top - stageBox.top - shiftY
            const prev = lines[lines.length - 1]
            if (prev && Math.abs(top - prev.top) < fontSize * 0.45) {
                const gap = left - prev.right
                prev.text += gap > fontSize * 0.12 ? ` ${match[0]}` : match[0]
                prev.right = Math.max(prev.right, right)
            } else {
                lines.push({ text: match[0], left, right, top, height: r.height })
            }
        }
    }
    return lines
}

function drawDomSvg(
    ctx: CanvasRenderingContext2D,
    svg: SVGElement | null,
    box: Box | null,
    options: { fill?: string; stroke?: string; lineWidth?: number; lineCap?: CanvasLineCap; fillRule?: CanvasFillRule; shadowColor?: string; shadowBlur?: number; shadowOffsetY?: number },
) {
    if (!svg || !box || typeof Path2D === "undefined") return
    const vb = svg
        .getAttribute("viewBox")
        ?.trim()
        .split(/[\s,]+/)
        .map(Number)
    if (!vb || vb.length !== 4 || !vb[2] || !vb[3]) return
    const paths = svg.querySelectorAll("path")
    if (paths.length === 0) return
    ctx.save()
    if (options.shadowColor) {
        ctx.shadowColor = options.shadowColor
        ctx.shadowBlur = options.shadowBlur ?? 0
        ctx.shadowOffsetY = options.shadowOffsetY ?? 0
    }
    ctx.translate(box.left, box.top)
    ctx.scale(box.width / vb[2], box.height / vb[3])
    ctx.translate(-vb[0]!, -vb[1]!)
    for (const p of paths) {
        const d = p.getAttribute("d")
        if (!d) continue
        const path = new Path2D(d)
        if (options.fill) {
            ctx.fillStyle = options.fill
            ctx.fill(path, options.fillRule ?? "nonzero")
        }
        if (options.stroke) {
            ctx.strokeStyle = options.stroke
            ctx.lineWidth = options.lineWidth ?? 1.7
            ctx.lineCap = options.lineCap ?? "round"
            ctx.lineJoin = "round"
            ctx.stroke(path)
        }
    }
    ctx.restore()
}

function drawInsetRimHighlight(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, topColor: string, botColor?: string) {
    ctx.save()
    roundedRect(ctx, x, y, w, h, r)
    ctx.clip()
    // 1px top inset sheen matching CSS inset 0 1px 0
    ctx.strokeStyle = topColor
    ctx.lineWidth = 1.5
    roundedRect(ctx, x + 0.75, y + 1.15, w - 1.5, h - 1.5, Math.max(0, r - 0.75))
    ctx.stroke()
    if (botColor) {
        ctx.strokeStyle = botColor
        ctx.lineWidth = 1.5
        roundedRect(ctx, x + 0.75, y - 0.35, w - 1.5, h - 0.75, Math.max(0, r - 0.75))
        ctx.stroke()
    }
    ctx.restore()
}

export function createHeroUiTwin(gl: WebGL2RenderingContext): HeroUiTwin {
    const canvas = document.createElement("canvas")
    canvas.width = 2
    canvas.height = 2
    // Drawn by the processor. The graphics card would have to prepare a program for each kind of text, shadow and gradient in it, and the
    // whole page stood still for a third of a second while it did, just as the conductor came alive
    const ctx = canvas.getContext("2d", { willReadFrequently: true })
    const texture = createCanvasTexture(gl, canvas, { flipY: true, premultiplyAlpha: true })
    const twin: HeroUiTwin = {
        texture,
        visible: false,
        x: 0,
        y: 0,
        z: 0,
        scaleX: 1,
        scaleY: 1,
        paint(stage: HTMLElement, width: number, height: number) {
            paintCanvas(stage, width, height)
        },
        dispose() {
            texture.dispose()
            canvas.width = 0
            canvas.height = 0
        },
    }

    const paintCanvas = (stage: HTMLElement, width: number, height: number) => {
        if (!ctx || width < 1 || height < 1) return
        const dpr = typeof window !== "undefined" ? scenePixelRatio() : 1
        const maxW = 2560
        const scale = Math.min(dpr, maxW / width)
        const cw = Math.max(2, Math.round(width * scale))
        const ch = Math.max(2, Math.round(height * scale))
        if (canvas.width !== cw || canvas.height !== ch) {
            canvas.width = cw
            canvas.height = ch
        }
        ctx.clearRect(0, 0, cw, ch)
        ctx.save()
        ctx.scale(scale, scale)

        const stageBox = stage.getBoundingClientRect()
        const zoom = stage.offsetWidth > 0 ? stageBox.width / stage.offsetWidth : 1
        const copyEl = stage.querySelector<HTMLElement>(".stage > .copy")
        const copyShiftY = copyEl ? stripShiftY(copyEl, zoom) : 0
        const waterlineEl = stage.querySelector<HTMLElement>("[data-waterline]")
        const waterlineShiftY = waterlineEl ? stripShiftY(waterlineEl, zoom) : 0

        const localBox = (el: Element | null, shiftY: number): Box | null => {
            if (!el) return null
            const r = el.getBoundingClientRect()
            if (r.width <= 0 || r.height <= 0) return null
            return { left: r.left - stageBox.left, top: r.top - stageBox.top - shiftY, width: r.width, height: r.height }
        }

        const applyTracking = (st: CSSStyleDeclaration) => {
            if (!("letterSpacing" in ctx)) return
            const raw = parseFloat(st.letterSpacing)
            ctx.letterSpacing = Number.isFinite(raw) ? `${(raw * zoom).toFixed(3)}px` : "0px"
        }

        const clearTracking = () => {
            if ("letterSpacing" in ctx) ctx.letterSpacing = "0px"
        }

        // 1. Wordmark ("Fluxerly.js"): matches text-box: trim-both cap alphabetic and real .js span rect
        const wmEl = stage.querySelector<HTMLElement>(".wordmark")
        const wmBox = localBox(wmEl, copyShiftY)
        if (wmEl && wmBox) {
            const st = getComputedStyle(wmEl)
            const fontSize = parseFloat(st.fontSize) * zoom
            ctx.font = `${st.fontWeight || "700"} ${fontSize}px ${st.fontFamily || "sans-serif"}`
            applyTracking(st)
            ctx.textBaseline = "alphabetic"
            const supportsTextBox = typeof CSS !== "undefined" && CSS.supports("text-box", "trim-both cap alphabetic")
            const baseY = supportsTextBox ? wmBox.top + wmBox.height : wmBox.top + fontBaselineOffset(ctx, wmBox.height, fontSize)
            ctx.fillStyle = st.color || "rgba(238, 242, 255, 0.98)"
            ctx.fillText("Fluxerly", wmBox.left, baseY)
            const jsEl = wmEl.querySelector<HTMLElement>(".js")
            const jsBox = localBox(jsEl, copyShiftY)
            const jsX = jsBox ? jsBox.left : wmBox.left + ctx.measureText("Fluxerly").width
            ctx.fillStyle = jsEl ? getComputedStyle(jsEl).color || "rgba(70, 227, 239, 0.99)" : "rgba(70, 227, 239, 0.99)"
            ctx.fillText(".js", jsX, baseY)
            clearTracking()
        }

        // 2. Tagline and subline using exact browser-measured DOM line boxes and baselines
        const tagEl = stage.querySelector<HTMLElement>(".tagline")
        const tagBox = localBox(tagEl, copyShiftY)
        if (tagEl && tagBox) {
            const st = getComputedStyle(tagEl)
            const fontSize = parseFloat(st.fontSize) * zoom
            ctx.font = `${st.fontWeight || "400"} ${fontSize}px ${st.fontFamily || "sans-serif"}`
            applyTracking(st)
            ctx.textBaseline = "alphabetic"
            ctx.fillStyle = st.color || "rgba(202, 210, 238, 0.92)"
            const lines = collectDomLines(tagEl, stageBox, copyShiftY, fontSize)
            for (const line of lines) {
                const baseY = line.top + fontBaselineOffset(ctx, line.height, fontSize)
                ctx.fillText(line.text, line.left, baseY)
            }
            clearTracking()
            const dreamEl = tagEl.querySelector<HTMLElement>(".dream")
            const dreamBox = localBox(dreamEl, copyShiftY)
            if (dreamBox) {
                const dreamBaseY = dreamBox.top + fontBaselineOffset(ctx, dreamBox.height, fontSize)
                const ulY = dreamBaseY + 5 * zoom
                const dotW = Math.max(1.8, 2.0 * zoom)
                ctx.save()
                ctx.strokeStyle = "rgba(165, 124, 255, 0.78)"
                ctx.lineWidth = dotW
                ctx.lineCap = "butt"
                ctx.setLineDash([Math.max(1.6, 1.8 * zoom), Math.max(2.6, 3.0 * zoom)])
                ctx.beginPath()
                ctx.moveTo(dreamBox.left, ulY)
                ctx.lineTo(dreamBox.left + dreamBox.width, ulY)
                ctx.stroke()
                ctx.restore()
            }
        }

        const subEl = stage.querySelector<HTMLElement>(".subline")
        const subBox = localBox(subEl, copyShiftY)
        if (subEl && subBox) {
            const st = getComputedStyle(subEl)
            const fontSize = parseFloat(st.fontSize) * zoom
            ctx.font = `${st.fontWeight || "400"} ${fontSize}px ${st.fontFamily || "sans-serif"}`
            applyTracking(st)
            ctx.textBaseline = "alphabetic"
            ctx.fillStyle = st.color || "rgba(195, 200, 230, 0.72)"
            const lines = collectDomLines(subEl, stageBox, copyShiftY, fontSize)
            for (const line of lines) {
                const baseY = line.top + fontBaselineOffset(ctx, line.height, fontSize)
                ctx.fillText(line.text, line.left, baseY)
            }
            clearTracking()
        }

        // 3. Primary CTA pill (Get Started): full smoked-glass layers, bottom cyan glow, inset bevels and 118deg gold-cyan rim
        const primaryEl = stage.querySelector<HTMLElement>(".control.primary")
        const primaryBox = localBox(primaryEl, copyShiftY)
        if (primaryEl && primaryBox) {
            const r = primaryBox.height / 2
            ctx.save()
            ctx.shadowColor = "rgba(70, 227, 239, 0.36)"
            ctx.shadowBlur = 22 * zoom
            ctx.shadowOffsetY = 8 * zoom
            roundedRect(ctx, primaryBox.left, primaryBox.top, primaryBox.width, primaryBox.height, r)
            const baseGrad = ctx.createLinearGradient(0, primaryBox.top, 0, primaryBox.top + primaryBox.height)
            baseGrad.addColorStop(0, "rgba(18, 104, 136, 0.88)")
            baseGrad.addColorStop(1, "rgba(8, 48, 80, 0.94)")
            ctx.fillStyle = baseGrad
            ctx.fill()
            ctx.restore()

            ctx.save()
            roundedRect(ctx, primaryBox.left, primaryBox.top, primaryBox.width, primaryBox.height, r)
            ctx.clip()
            const topSheen = ctx.createLinearGradient(0, primaryBox.top, 0, primaryBox.top + primaryBox.height * 0.42)
            topSheen.addColorStop(0, "rgba(255, 255, 255, 0.10)")
            topSheen.addColorStop(1, "rgba(255, 255, 255, 0)")
            ctx.fillStyle = topSheen
            ctx.fillRect(primaryBox.left, primaryBox.top, primaryBox.width, primaryBox.height)

            // Bottom rising horizon cyan glow matching radial-gradient(120% 90% at 50% 120%, ...)
            ctx.save()
            ctx.translate(primaryBox.left + primaryBox.width * 0.5, primaryBox.top + primaryBox.height * 1.2)
            ctx.scale(primaryBox.width * 0.74, primaryBox.height * 0.56)
            const botGlow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
            botGlow.addColorStop(0, "rgba(120, 240, 250, 0.28)")
            botGlow.addColorStop(1, "rgba(70, 227, 239, 0)")
            ctx.fillStyle = botGlow
            ctx.fillRect(-1.5, -2.5, 3, 3)
            ctx.restore()
            ctx.restore()

            drawInsetRimHighlight(ctx, primaryBox.left, primaryBox.top, primaryBox.width, primaryBox.height, r, "rgba(255, 255, 255, 0.28)", "rgba(120, 240, 250, 0.25)")

            const rimGrad = ctx.createLinearGradient(
                primaryBox.left,
                primaryBox.top,
                primaryBox.left + primaryBox.width,
                primaryBox.top + primaryBox.height,
            )
            rimGrad.addColorStop(0, "rgba(250, 220, 140, 0.95)")
            rimGrad.addColorStop(0.22, "rgba(236, 196, 110, 0.45)")
            rimGrad.addColorStop(0.48, "rgba(140, 236, 246, 0.30)")
            rimGrad.addColorStop(0.62, "rgba(140, 236, 246, 0.24)")
            rimGrad.addColorStop(0.84, "rgba(236, 196, 110, 0.40)")
            rimGrad.addColorStop(1, "rgba(250, 220, 140, 0.85)")
            roundedRect(ctx, primaryBox.left + 0.5, primaryBox.top + 0.5, primaryBox.width - 1, primaryBox.height - 1, Math.max(0, r - 0.5))
            ctx.lineWidth = Math.max(1, 1.05 * zoom)
            ctx.strokeStyle = rimGrad
            ctx.stroke()

            const waveSvg = primaryEl.querySelector<SVGElement>("svg")
            const waveBox = localBox(waveSvg, copyShiftY)
            drawDomSvg(ctx, waveSvg, waveBox, {
                stroke: "rgba(180, 248, 255, 0.96)",
                lineWidth: 1.7,
                lineCap: "round",
                shadowColor: "rgba(70, 227, 239, 0.6)",
                shadowBlur: 4 * zoom,
            })

            const st = getComputedStyle(primaryEl)
            const fontSize = parseFloat(st.fontSize) * zoom
            ctx.font = `${st.fontWeight || "600"} ${fontSize}px ${st.fontFamily || "sans-serif"}`
            ctx.fillStyle = st.color || "#f4fdff"
            ctx.textBaseline = "alphabetic"
            const labelLines = collectDomLines(primaryEl, stageBox, copyShiftY, fontSize)
            if (labelLines.length > 0) {
                for (const line of labelLines) {
                    ctx.fillText(line.text, line.left, line.top + fontBaselineOffset(ctx, line.height, fontSize))
                }
            } else {
                ctx.textAlign = "center"
                ctx.textBaseline = "middle"
                ctx.fillText("Get Started", primaryBox.left + primaryBox.width / 2, primaryBox.top + primaryBox.height / 2)
                ctx.textAlign = "left"
            }
        }

        // 4. Secondary CTA pill (Try Playground): smoked glass sheen, inset top highlight and conic violet rim
        const secondaryEl = stage.querySelector<HTMLElement>(".control.secondary")
        const secondaryBox = localBox(secondaryEl, copyShiftY)
        if (secondaryEl && secondaryBox) {
            const r = secondaryBox.height / 2
            ctx.save()
            ctx.shadowColor = "rgba(0, 0, 0, 0.72)"
            ctx.shadowBlur = 20 * zoom
            ctx.shadowOffsetY = 8 * zoom
            roundedRect(ctx, secondaryBox.left, secondaryBox.top, secondaryBox.width, secondaryBox.height, r)
            const secGrad = ctx.createLinearGradient(0, secondaryBox.top, 0, secondaryBox.top + secondaryBox.height)
            secGrad.addColorStop(0, "rgba(20, 20, 56, 0.88)")
            secGrad.addColorStop(1, "rgba(9, 10, 34, 0.95)")
            ctx.fillStyle = secGrad
            ctx.fill()
            ctx.restore()

            ctx.save()
            roundedRect(ctx, secondaryBox.left, secondaryBox.top, secondaryBox.width, secondaryBox.height, r)
            ctx.clip()
            const secSheen = ctx.createLinearGradient(0, secondaryBox.top, 0, secondaryBox.top + secondaryBox.height * 0.48)
            secSheen.addColorStop(0, "rgba(255, 255, 255, 0.08)")
            secSheen.addColorStop(1, "rgba(255, 255, 255, 0)")
            ctx.fillStyle = secSheen
            ctx.fillRect(secondaryBox.left, secondaryBox.top, secondaryBox.width, secondaryBox.height)
            ctx.restore()

            drawInsetRimHighlight(ctx, secondaryBox.left, secondaryBox.top, secondaryBox.width, secondaryBox.height, r, "rgba(255, 255, 255, 0.14)")

            const cx = secondaryBox.left + secondaryBox.width / 2
            const cy = secondaryBox.top + secondaryBox.height / 2
            let secRim: CanvasGradient | string = "rgba(186, 154, 255, 0.70)"
            if (typeof ctx.createConicGradient === "function") {
                const cg = ctx.createConicGradient(((118 - 90) * Math.PI) / 180, cx, cy)
                cg.addColorStop(0, "rgba(214, 190, 255, 0.95)")
                cg.addColorStop(0.25, "rgba(165, 124, 255, 0.50)")
                cg.addColorStop(0.5, "rgba(150, 110, 255, 0.75)")
                cg.addColorStop(0.75, "rgba(165, 124, 255, 0.50)")
                cg.addColorStop(1, "rgba(214, 190, 255, 0.95)")
                secRim = cg
            }
            roundedRect(ctx, secondaryBox.left + 0.5, secondaryBox.top + 0.5, secondaryBox.width - 1, secondaryBox.height - 1, Math.max(0, r - 0.5))
            ctx.lineWidth = Math.max(1, 1.05 * zoom)
            ctx.strokeStyle = secRim
            ctx.stroke()

            const st = getComputedStyle(secondaryEl)
            const fontSize = parseFloat(st.fontSize) * zoom
            ctx.font = `${st.fontWeight || "500"} ${fontSize}px ${st.fontFamily || "sans-serif"}`
            ctx.fillStyle = st.color || "rgba(232, 236, 255, 0.94)"
            ctx.textBaseline = "alphabetic"
            const labelLines = collectDomLines(secondaryEl, stageBox, copyShiftY, fontSize)
            if (labelLines.length > 0) {
                for (const line of labelLines) {
                    ctx.fillText(line.text, line.left, line.top + fontBaselineOffset(ctx, line.height, fontSize))
                }
            } else {
                ctx.textAlign = "center"
                ctx.textBaseline = "middle"
                ctx.fillText(secondaryEl.textContent?.trim() || "Try Playground", cx, cy)
                ctx.textAlign = "left"
            }
        }

        // 5. Glass coins of the server and GitHub: measure the actual inner .coin (not its .control wrapper) + exact SVG rect
        for (const coinEl of stage.querySelectorAll<HTMLElement>(".control.mark .coin")) {
            const coinBox = localBox(coinEl, copyShiftY)
            if (!coinBox) continue
            const cx = coinBox.left + coinBox.width / 2
            const cy = coinBox.top + coinBox.height / 2
            const r = Math.min(coinBox.width, coinBox.height) / 2
            ctx.save()
            ctx.shadowColor = "rgba(0, 0, 0, 0.70)"
            ctx.shadowBlur = 18 * zoom
            ctx.shadowOffsetY = 6 * zoom
            ctx.beginPath()
            ctx.arc(cx, cy, r, 0, Math.PI * 2)
            const coinFill = ctx.createLinearGradient(0, coinBox.top, 0, coinBox.top + coinBox.height)
            coinFill.addColorStop(0, "rgba(24, 30, 72, 0.88)")
            coinFill.addColorStop(1, "rgba(10, 13, 40, 0.94)")
            ctx.fillStyle = coinFill
            ctx.fill()
            ctx.restore()

            ctx.save()
            ctx.beginPath()
            ctx.arc(cx, cy, r, 0, Math.PI * 2)
            ctx.clip()
            const sx = coinBox.left + coinBox.width * 0.36
            const sy = coinBox.top + coinBox.height * 0.28
            const coinSpec = ctx.createRadialGradient(sx, sy, 0, sx, sy, r * 0.92)
            coinSpec.addColorStop(0, "rgba(255, 255, 255, 0.20)")
            coinSpec.addColorStop(1, "rgba(255, 255, 255, 0)")
            ctx.fillStyle = coinSpec
            ctx.fillRect(coinBox.left, coinBox.top, coinBox.width, coinBox.height)
            ctx.restore()

            drawInsetRimHighlight(ctx, coinBox.left, coinBox.top, coinBox.width, coinBox.height, r, "rgba(255, 255, 255, 0.20)")

            const coinRim = ctx.createLinearGradient(coinBox.left, coinBox.top, coinBox.left + coinBox.width, coinBox.top + coinBox.height)
            coinRim.addColorStop(0, "rgba(238, 240, 255, 0.55)")
            coinRim.addColorStop(0.55, "rgba(165, 124, 255, 0.30)")
            coinRim.addColorStop(1, "rgba(70, 227, 239, 0.40)")
            ctx.beginPath()
            ctx.arc(cx, cy, r - 0.5, 0, Math.PI * 2)
            ctx.lineWidth = Math.max(1, 1.05 * zoom)
            ctx.strokeStyle = coinRim
            ctx.stroke()

            const coinSvg = coinEl.querySelector<SVGElement>("svg")
            const coinSvgBox = localBox(coinSvg, copyShiftY)
            drawDomSvg(ctx, coinSvg, coinSvgBox, { fill: getComputedStyle(coinEl).color || "rgba(238, 242, 255, 0.95)" })
        }

        // 6. Waterline crimson npm coin: 3-stop gradient, specular spot, inset top/bottom bevels, glow and exact SVG mark
        const npmCoinEl = stage.querySelector<HTMLElement>("[data-waterline] > .coin")
        const npmCoinBox = localBox(npmCoinEl, waterlineShiftY)
        if (npmCoinEl && npmCoinBox) {
            const cx = npmCoinBox.left + npmCoinBox.width / 2
            const cy = npmCoinBox.top + npmCoinBox.height / 2
            const r = Math.min(npmCoinBox.width, npmCoinBox.height) / 2
            ctx.save()
            ctx.shadowColor = "rgba(226, 80, 95, 0.52)"
            ctx.shadowBlur = 18 * zoom
            ctx.shadowOffsetY = 6 * zoom
            ctx.beginPath()
            ctx.arc(cx, cy, r, 0, Math.PI * 2)
            const coinGrad = ctx.createLinearGradient(0, npmCoinBox.top, 0, npmCoinBox.top + npmCoinBox.height)
            coinGrad.addColorStop(0, "#e2505f")
            coinGrad.addColorStop(0.7, "#a51d38")
            coinGrad.addColorStop(1, "#7d1129")
            ctx.fillStyle = coinGrad
            ctx.fill()
            ctx.restore()

            ctx.save()
            ctx.beginPath()
            ctx.arc(cx, cy, r, 0, Math.PI * 2)
            ctx.clip()
            const sx = npmCoinBox.left + npmCoinBox.width * 0.34
            const sy = npmCoinBox.top + npmCoinBox.height * 0.26
            const specGrad = ctx.createRadialGradient(sx, sy, 0, sx, sy, r * 0.84)
            specGrad.addColorStop(0, "rgba(255, 255, 255, 0.28)")
            specGrad.addColorStop(1, "rgba(255, 255, 255, 0)")
            ctx.fillStyle = specGrad
            ctx.fillRect(npmCoinBox.left, npmCoinBox.top, npmCoinBox.width, npmCoinBox.height)
            ctx.restore()

            drawInsetRimHighlight(ctx, npmCoinBox.left, npmCoinBox.top, npmCoinBox.width, npmCoinBox.height, r, "rgba(255, 255, 255, 0.30)", "rgba(60, 4, 18, 0.55)")

            ctx.beginPath()
            ctx.arc(cx, cy, r - 0.5, 0, Math.PI * 2)
            ctx.lineWidth = Math.max(1, 1.05 * zoom)
            ctx.strokeStyle = "rgba(255, 190, 200, 0.55)"
            ctx.stroke()

            const npmSvg = npmCoinEl.querySelector<SVGElement>("svg")
            const npmSvgBox = localBox(npmSvg, waterlineShiftY)
            drawDomSvg(ctx, npmSvg, npmSvgBox, {
                fill: "#fff5f6",
                fillRule: "evenodd",
                shadowColor: "rgba(60, 4, 18, 0.5)",
                shadowBlur: 1 * zoom,
                shadowOffsetY: 1 * zoom,
            })
        }

        // 7. Waterline npm install chip: gloss gradient, inset top rim, real span rects and exact DOM pick/copy SVGs
        const chipEl = stage.querySelector<HTMLElement>("[data-waterline] .chip")
        const chipBox = localBox(chipEl, waterlineShiftY)
        if (chipEl && chipBox) {
            const chipStyle = getComputedStyle(chipEl)
            const parsedRadius = parseFloat(chipStyle.borderRadius)
            const radius = Number.isFinite(parsedRadius) && parsedRadius > 0 ? parsedRadius * zoom : 10 * zoom

            ctx.save()
            ctx.shadowColor = "rgba(0, 0, 0, 0.72)"
            ctx.shadowBlur = 22 * zoom
            ctx.shadowOffsetY = 10 * zoom
            roundedRect(ctx, chipBox.left, chipBox.top, chipBox.width, chipBox.height, radius)
            ctx.fillStyle = "rgba(5, 7, 28, 0.88)"
            ctx.fill()
            ctx.restore()

            ctx.save()
            roundedRect(ctx, chipBox.left, chipBox.top, chipBox.width, chipBox.height, radius)
            ctx.clip()
            const chipGloss = ctx.createLinearGradient(0, chipBox.top, 0, chipBox.top + chipBox.height * 0.55)
            chipGloss.addColorStop(0, "rgba(255, 255, 255, 0.07)")
            chipGloss.addColorStop(1, "rgba(255, 255, 255, 0)")
            ctx.fillStyle = chipGloss
            ctx.fillRect(chipBox.left, chipBox.top, chipBox.width, chipBox.height)
            ctx.restore()

            drawInsetRimHighlight(ctx, chipBox.left, chipBox.top, chipBox.width, chipBox.height, radius, "rgba(255, 255, 255, 0.12)")

            roundedRect(ctx, chipBox.left + 0.5, chipBox.top + 0.5, chipBox.width - 1, chipBox.height - 1, Math.max(0, radius - 0.5))
            ctx.lineWidth = Math.max(1, 1.05 * zoom)
            ctx.strokeStyle = "rgba(170, 200, 255, 0.44)"
            ctx.stroke()

            const cmdEl = chipEl.querySelector<HTMLElement>("[data-command]")
            if (cmdEl) {
                const st = getComputedStyle(cmdEl)
                const fontSize = parseFloat(st.fontSize) * zoom
                ctx.font = `${st.fontWeight || "400"} ${fontSize}px ${st.fontFamily || "monospace"}`
                ctx.textBaseline = "alphabetic"
                for (const sel of ["[data-tool]", "[data-pkg]", "[data-tail]"]) {
                    const span = cmdEl.querySelector<HTMLElement>(sel)
                    const text = span?.textContent?.trim() ?? ""
                    const sBox = localBox(span, waterlineShiftY)
                    if (!span || !text || !sBox) continue
                    ctx.fillStyle = getComputedStyle(span).color || (sel === "[data-pkg]" ? "rgba(238, 242, 255, 0.96)" : "rgba(195, 200, 230, 0.78)")
                    ctx.fillText(text, sBox.left, sBox.top + fontBaselineOffset(ctx, sBox.height, fontSize))
                }
            }

            const pickBtn = chipEl.querySelector<HTMLElement>("[data-pick]")
            const pickSvg = pickBtn?.querySelector<SVGElement>("svg") ?? null
            drawDomSvg(ctx, pickSvg, localBox(pickSvg, waterlineShiftY), {
                fill: pickBtn ? getComputedStyle(pickBtn).color || "rgba(195, 212, 245, 0.78)" : "rgba(195, 212, 245, 0.78)",
            })

            const copyBtn = chipEl.querySelector<HTMLElement>("[data-copy]")
            const copySvg = copyBtn?.querySelector<SVGElement>(copyBtn.hasAttribute("data-copied") ? ".icon-done" : ".icon-copy") ?? null
            drawDomSvg(ctx, copySvg, localBox(copySvg, waterlineShiftY), {
                fill: copyBtn ? getComputedStyle(copyBtn).color || "rgba(195, 212, 245, 0.78)" : "rgba(195, 212, 245, 0.78)",
            })
        }

        ctx.restore()
        twin.visible = true
        texture.update(canvas)
    }

    return twin
}
