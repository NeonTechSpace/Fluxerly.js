// Lightweight raw WebGL2 engine shared by the hero world, lazy underwater pass and living face

export type BlendMode = "none" | "additive" | "premultiplied" | "straight"

export interface ShaderSource {
    readonly vertexShader: string
    readonly fragmentShader: string
    readonly raw?: boolean
}

export interface ProgramSpec extends ShaderSource {
    readonly name: string
}

export interface ProgramBatchOptions {
    readonly software?: boolean
    readonly isCancelled?: () => boolean
}

export interface GLProgram {
    readonly name: string
    readonly program: WebGLProgram
    uniform(name: string): WebGLUniformLocation | null
    attrib(name: string): number
    dispose(): void
}

export interface TextureOptions {
    readonly flipY?: boolean
    readonly premultiplyAlpha?: boolean
    readonly mipmaps?: boolean
    readonly wrapS?: number
    readonly wrapT?: number
    readonly minFilter?: number
    readonly magFilter?: number
}

export interface DecodedBitmap {
    readonly source: ImageBitmap | HTMLImageElement
    readonly width: number
    readonly height: number
    readonly isBitmap: boolean
    close(): void
}

export interface GLTexture {
    readonly texture: WebGLTexture
    width: number
    height: number
    dispose(): void
}

export interface GLCanvasTexture extends GLTexture {
    update(next?: HTMLCanvasElement): void
}

export interface GLRenderTarget {
    readonly framebuffer: WebGLFramebuffer
    readonly texture: WebGLTexture
    readonly width: number
    readonly height: number
    resize(width: number, height: number): void
    bind(): void
    dispose(): void
}

export interface AttributeSpec {
    readonly data: Float32Array
    readonly size: number
    readonly dynamic?: boolean
}

export interface GLMesh {
    readonly vao: WebGLVertexArrayObject
    readonly mode: number
    count: number
    draw(): void
    dispose(): void
}

export interface GLGeometryMesh extends GLMesh {
    updateAttribute(name: string, data: Float32Array): void
}

const softwareRendererPattern = /SwiftShader|llvmpipe|Software Rasterizer|Microsoft Basic Render Driver|Apple Software Renderer/i

const vertexHeader = `#version 300 es
#define attribute in
#define varying out
#define texture2D texture
precision highp float;
precision highp int;
uniform mat4 modelMatrix;
uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
uniform mat4 viewMatrix;
attribute vec3 position;
attribute vec2 uv;
`

const fragmentHeader = `#version 300 es
#define varying in
layout(location = 0) out highp vec4 pc_fragColor;
#define gl_FragColor pc_fragColor
#define texture2D texture
precision highp float;
precision highp int;
`

const yieldTask = () => new Promise<void>((done) => globalThis.setTimeout(done, 0))
const nextFrame = () =>
    new Promise<void>((done) => {
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => done())
        else globalThis.setTimeout(done, 0)
    })

export function createGLContext(canvas: HTMLCanvasElement, options: WebGLContextAttributes = {}): WebGL2RenderingContext | null {
    try {
        return canvas.getContext("webgl2", {
            alpha: false,
            antialias: false,
            depth: false,
            stencil: false,
            powerPreference: "high-performance",
            ...options,
        })
    } catch {
        return null
    }
}

export function detectSoftwareRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
    try {
        const debugInfo = gl.getExtension("WEBGL_debug_renderer_info")
        const rendererName = String((debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? "")
        return softwareRendererPattern.test(rendererName)
    } catch {
        return false
    }
}

export function setBlendMode(gl: WebGL2RenderingContext, mode: BlendMode): void {
    if (mode === "none") {
        gl.disable(gl.BLEND)
        return
    }
    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    if (mode === "additive") {
        gl.blendFunc(gl.ONE, gl.ONE)
    } else if (mode === "premultiplied") {
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    } else {
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    }
}

function wrapProgram(gl: WebGL2RenderingContext, name: string, program: WebGLProgram): GLProgram {
    const uniforms = new Map<string, WebGLUniformLocation | null>()
    const attribs = new Map<string, number>()
    let disposed = false
    return {
        name,
        program,
        uniform(uniformName: string) {
            if (uniforms.has(uniformName)) return uniforms.get(uniformName)!
            const loc = gl.getUniformLocation(program, uniformName)
            uniforms.set(uniformName, loc)
            return loc
        },
        attrib(attribName: string) {
            if (attribs.has(attribName)) return attribs.get(attribName)!
            const loc = gl.getAttribLocation(program, attribName)
            attribs.set(attribName, loc)
            return loc
        },
        dispose() {
            if (disposed) return
            disposed = true
            uniforms.clear()
            attribs.clear()
            gl.deleteProgram(program)
        },
    }
}

function compilePair(gl: WebGL2RenderingContext, spec: ProgramSpec) {
    const vsSource = spec.raw ? spec.vertexShader : `${vertexHeader}${spec.vertexShader}`
    const fsSource = spec.raw ? spec.fragmentShader : `${fragmentHeader}${spec.fragmentShader}`
    const vs = gl.createShader(gl.VERTEX_SHADER)
    const fs = gl.createShader(gl.FRAGMENT_SHADER)
    if (!vs || !fs) {
        if (vs) gl.deleteShader(vs)
        if (fs) gl.deleteShader(fs)
        throw new Error(`Shader allocation failed for ${spec.name}`)
    }
    gl.shaderSource(vs, vsSource)
    gl.compileShader(vs)
    gl.shaderSource(fs, fsSource)
    gl.compileShader(fs)
    return { vs, fs }
}

function linkPair(gl: WebGL2RenderingContext, spec: ProgramSpec, vs: WebGLShader, fs: WebGLShader): WebGLProgram {
    const program = gl.createProgram()
    if (!program) {
        gl.deleteShader(vs)
        gl.deleteShader(fs)
        throw new Error(`Program allocation failed for ${spec.name}`)
    }
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    if (/\bposition\b/.test(spec.vertexShader)) gl.bindAttribLocation(program, 0, "position")
    if (/\buv\b/.test(spec.vertexShader)) gl.bindAttribLocation(program, 1, "uv")
    gl.linkProgram(program)
    return program
}

function finalizeProgram(
    gl: WebGL2RenderingContext,
    name: string,
    program: WebGLProgram,
    vs: WebGLShader,
    fs: WebGLShader,
): GLProgram {
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        if (gl.isContextLost()) {
            gl.deleteShader(vs)
            gl.deleteShader(fs)
            gl.deleteProgram(program)
            throw new Error(`WebGL context lost while linking ${name}`)
        }
        const pLog = gl.getProgramInfoLog(program) || ""
        const vLog = gl.getShaderInfoLog(vs) || ""
        const fLog = gl.getShaderInfoLog(fs) || ""
        gl.deleteShader(vs)
        gl.deleteShader(fs)
        gl.deleteProgram(program)
        throw new Error(`Shader link failed for ${name}: ${pLog} ${vLog} ${fLog}`.trim())
    }
    // Keep shaders attached so inspection checks read shader sources, while marking them for cleanup on deleteProgram
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return wrapProgram(gl, name, program)
}

export async function createProgramBatch<const T extends readonly ProgramSpec[]>(
    gl: WebGL2RenderingContext,
    specs: T,
    options: ProgramBatchOptions = {},
): Promise<Record<T[number]["name"], GLProgram>> {
    const result = {} as Record<T[number]["name"], GLProgram>
    if (specs.length === 0) return result
    const software = Boolean(options.software)
    const parallelExt = !software ? (gl.getExtension("KHR_parallel_shader_compile") as { COMPLETION_STATUS_KHR: number } | null) : null
    const cancelled = () => Boolean(options.isCancelled?.()) || gl.isContextLost()

    if (parallelExt) {
        const compiled: { spec: ProgramSpec; vs: WebGLShader; fs: WebGLShader; program?: WebGLProgram; finalized?: boolean }[] = []
        const cleanup = () => {
            for (const entry of compiled) {
                if (entry.finalized) continue
                gl.deleteShader(entry.vs)
                gl.deleteShader(entry.fs)
                if (entry.program) gl.deleteProgram(entry.program)
            }
            compiled.length = 0
        }
        try {
            // Kick off all shader compiles before linking any program so the driver compiles in parallel
            for (const spec of specs) {
                const { vs, fs } = compilePair(gl, spec)
                compiled.push({ spec, vs, fs })
            }
            for (const entry of compiled) {
                entry.program = linkPair(gl, entry.spec, entry.vs, entry.fs)
            }
            // Poll completion on animation frames rather than fixed timers
            while (true) {
                if (cancelled()) {
                    throw new Error("released")
                }
                let allDone = true
                for (const entry of compiled) {
                    if (!gl.getProgramParameter(entry.program!, parallelExt.COMPLETION_STATUS_KHR)) {
                        allDone = false
                        break
                    }
                }
                if (allDone) break
                await nextFrame()
            }
            for (const entry of compiled) {
                entry.finalized = true
                const prog = finalizeProgram(gl, entry.spec.name, entry.program!, entry.vs, entry.fs)
                result[entry.spec.name as T[number]["name"]] = prog
            }
            return result
        } catch (error) {
            cleanup()
            for (const prog of Object.values(result) as GLProgram[]) prog.dispose()
            throw error
        }
    }

    // Software or non-parallel fallback: compile and link 1 program per macrotask slice so input never stalls
    try {
        for (let i = 0; i < specs.length; i++) {
            if (i > 0) await yieldTask()
            if (cancelled()) throw new Error("released")
            const spec = specs[i]!
            const { vs, fs } = compilePair(gl, spec)
            const program = linkPair(gl, spec, vs, fs)
            result[spec.name as T[number]["name"]] = finalizeProgram(gl, spec.name, program, vs, fs)
        }
        return result
    } catch (error) {
        for (const prog of Object.values(result) as GLProgram[]) prog.dispose()
        throw error
    }
}

function bitmapOptions(flipY: boolean, premultiplyAlpha: boolean): ImageBitmapOptions {
    const opts: ImageBitmapOptions = {
        premultiplyAlpha: premultiplyAlpha ? "premultiply" : "none",
        colorSpaceConversion: "none",
    }
    if (flipY) opts.imageOrientation = "flipY"
    return opts
}

function decodeHtmlImage(url: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const img = new Image()
        img.decoding = "async"
        img.src = url
        if (typeof img.decode === "function") {
            img.decode().then(
                () => resolve(img),
                () => {
                    if (img.complete && img.naturalWidth > 0) resolve(img)
                    else reject(new Error(`Image decode failed for ${url}`))
                },
            )
            return
        }
        img.onload = () => resolve(img)
        img.onerror = () => reject(new Error(`Image load failed for ${url}`))
    })
}

export async function decodeBitmap(
    input: string | Blob,
    options: { readonly flipY?: boolean; readonly premultiplyAlpha?: boolean } = {},
): Promise<DecodedBitmap> {
    const flipY = options.flipY ?? true
    const premultiplyAlpha = options.premultiplyAlpha ?? true
    if (typeof createImageBitmap === "function") {
        try {
            let blob: Blob
            if (typeof input === "string") {
                const res = await fetch(input)
                if (!res.ok) throw new Error(`HTTP ${res.status} for ${input}`)
                blob = await res.blob()
            } else {
                blob = input
            }
            const bitmap = await createImageBitmap(blob, bitmapOptions(flipY, premultiplyAlpha))
            let closed = false
            return {
                source: bitmap,
                width: bitmap.width,
                height: bitmap.height,
                isBitmap: true,
                close() {
                    if (closed) return
                    closed = true
                    bitmap.close()
                },
            }
        } catch (error) {
            if (typeof input !== "string" || typeof Image === "undefined") throw error
        }
    }
    if (typeof input !== "string") throw new Error("Blob texture decoding requires createImageBitmap")
    const img = await decodeHtmlImage(input)
    return {
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        isBitmap: false,
        close() {},
    }
}

export async function decodeElement(
    img: HTMLImageElement,
    options: { readonly flipY?: boolean; readonly premultiplyAlpha?: boolean } = {},
): Promise<DecodedBitmap> {
    const flipY = options.flipY ?? true
    const premultiplyAlpha = options.premultiplyAlpha ?? true
    if (!(img.complete && img.naturalWidth > 0)) {
        await img.decode()
    }
    if (img.naturalWidth < 1 || img.naturalHeight < 1) {
        throw new Error("Image element has zero natural dimensions")
    }
    if (typeof createImageBitmap === "function") {
        try {
            const bitmap = await createImageBitmap(img, bitmapOptions(flipY, premultiplyAlpha))
            let closed = false
            return {
                source: bitmap,
                width: bitmap.width,
                height: bitmap.height,
                isBitmap: true,
                close() {
                    if (closed) return
                    closed = true
                    bitmap.close()
                },
            }
        } catch {
            // Fall through to element upload
        }
    }
    return {
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        isBitmap: false,
        close() {},
    }
}

export function uploadBitmapTexture(gl: WebGL2RenderingContext, decoded: DecodedBitmap, options: TextureOptions = {}): GLTexture {
    const flipY = options.flipY ?? true
    const premultiplyAlpha = options.premultiplyAlpha ?? true
    const mipmaps = options.mipmaps ?? true
    const wrapS = options.wrapS ?? gl.CLAMP_TO_EDGE
    const wrapT = options.wrapT ?? gl.CLAMP_TO_EDGE
    const minFilter = options.minFilter ?? (mipmaps ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR)
    const magFilter = options.magFilter ?? gl.LINEAR

    const texture = gl.createTexture()
    if (!texture) {
        decoded.close()
        throw new Error("WebGL texture allocation failed")
    }
    gl.bindTexture(gl.TEXTURE_2D, texture)
    if (decoded.isBitmap) {
        // Reset unpack flags before ImageBitmap uploads so browsers never log ignored-flag warnings
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0)
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, decoded.source as ImageBitmap)
    } else {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY ? 1 : 0)
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiplyAlpha ? 1 : 0)
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
        const el = decoded.source as HTMLImageElement
        if ((el.srcset || el.parentElement?.tagName === "PICTURE") && typeof document !== "undefined") {
            // Transient snapshot for responsive srcset elements when createImageBitmap is unavailable, freed immediately
            const tmp = document.createElement("canvas")
            tmp.width = decoded.width
            tmp.height = decoded.height
            tmp.getContext("2d")?.drawImage(el, 0, 0)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tmp)
            tmp.width = 0
            tmp.height = 0
        } else {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, el)
        }
    }
    decoded.close()

    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapS)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapT)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, magFilter)
    if (mipmaps) gl.generateMipmap(gl.TEXTURE_2D)

    let disposed = false
    return {
        texture,
        width: decoded.width,
        height: decoded.height,
        dispose() {
            if (disposed) return
            disposed = true
            gl.deleteTexture(texture)
        },
    }
}

export function createDataTexture(
    gl: WebGL2RenderingContext,
    data: Uint8Array,
    width: number,
    height: number,
    options: TextureOptions = {},
): GLTexture {
    const texture = gl.createTexture()
    if (!texture) throw new Error("WebGL data texture allocation failed")
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, options.flipY ? 1 : 0)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, options.premultiplyAlpha ? 1 : 0)
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, data)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, options.wrapS ?? gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, options.wrapT ?? gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, options.minFilter ?? gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, options.magFilter ?? gl.LINEAR)
    if (options.mipmaps) gl.generateMipmap(gl.TEXTURE_2D)

    let disposed = false
    return {
        texture,
        width,
        height,
        dispose() {
            if (disposed) return
            disposed = true
            gl.deleteTexture(texture)
        },
    }
}

/** Rows of number pairs that change from frame to frame. Reads between two numbers of a row blend them */
export function createRowsTexture(gl: WebGL2RenderingContext, width: number, height: number): GLTexture & { update(data: Float32Array, rows: number): void } {
    const texture = gl.createTexture()
    if (!texture) throw new Error("WebGL rows texture allocation failed")
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG16F, width, height)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    let disposed = false
    return {
        texture,
        width,
        height,
        update(data, rows) {
            if (disposed || rows < 1) return
            gl.bindTexture(gl.TEXTURE_2D, texture)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0)
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, rows, gl.RG, gl.FLOAT, data)
        },
        dispose() {
            if (disposed) return
            disposed = true
            gl.deleteTexture(texture)
        },
    }
}

export function createCanvasTexture(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, options: TextureOptions = {}): GLCanvasTexture {
    const flipY = options.flipY ?? true
    const premultiplyAlpha = options.premultiplyAlpha ?? false
    const texture = gl.createTexture()
    if (!texture) throw new Error("WebGL canvas texture allocation failed")
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, options.wrapS ?? gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, options.wrapT ?? gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, options.minFilter ?? gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, options.magFilter ?? gl.LINEAR)

    let texWidth = 0
    let texHeight = 0
    let disposed = false
    const handle: GLCanvasTexture = {
        texture,
        get width() {
            return texWidth
        },
        set width(value: number) {
            texWidth = value
        },
        get height() {
            return texHeight
        },
        set height(value: number) {
            texHeight = value
        },
        update(next = canvas) {
            if (disposed || next.width < 1 || next.height < 1) return
            gl.bindTexture(gl.TEXTURE_2D, texture)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY ? 1 : 0)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiplyAlpha ? 1 : 0)
            gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
            if (texWidth === next.width && texHeight === next.height) {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, next)
            } else {
                texWidth = next.width
                texHeight = next.height
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, next)
            }
        },
        dispose() {
            if (disposed) return
            disposed = true
            gl.deleteTexture(texture)
        },
    }
    return handle
}

export function createRenderTarget(gl: WebGL2RenderingContext, width = 1, height = 1): GLRenderTarget {
    let w = Math.max(1, Math.round(width))
    let h = Math.max(1, Math.round(height))
    const texture = gl.createTexture()
    const framebuffer = gl.createFramebuffer()
    if (!texture || !framebuffer) {
        if (texture) gl.deleteTexture(texture)
        if (framebuffer) gl.deleteFramebuffer(framebuffer)
        throw new Error("WebGL render target allocation failed")
    }
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    let disposed = false
    return {
        framebuffer,
        texture,
        get width() {
            return w
        },
        get height() {
            return h
        },
        resize(nextW: number, nextH: number) {
            if (disposed) return
            const rw = Math.max(1, Math.round(nextW))
            const rh = Math.max(1, Math.round(nextH))
            if (rw === w && rh === h) return
            w = rw
            h = rh
            gl.bindTexture(gl.TEXTURE_2D, texture)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        },
        bind() {
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
            gl.viewport(0, 0, w, h)
        },
        dispose() {
            if (disposed) return
            disposed = true
            gl.deleteFramebuffer(framebuffer)
            gl.deleteTexture(texture)
        },
    }
}

export function createQuadMesh(gl: WebGL2RenderingContext): GLMesh {
    const vao = gl.createVertexArray()
    const buffer = gl.createBuffer()
    if (!vao || !buffer) {
        if (vao) gl.deleteVertexArray(vao)
        if (buffer) gl.deleteBuffer(buffer)
        throw new Error("WebGL quad mesh allocation failed")
    }
    // Unit plane [-0.5, 0.5] matching Three.js PlaneGeometry(1, 1) with position at loc 0 and uv at loc 1
    const vertices = new Float32Array([
        -0.5, -0.5, 0, 0, 0,
         0.5, -0.5, 0, 1, 0,
        -0.5,  0.5, 0, 0, 1,
         0.5,  0.5, 0, 1, 1,
    ])
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12)
    gl.bindVertexArray(null)

    let disposed = false
    return {
        vao,
        mode: gl.TRIANGLE_STRIP,
        count: 4,
        draw() {
            gl.bindVertexArray(vao)
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        },
        dispose() {
            if (disposed) return
            disposed = true
            gl.deleteBuffer(buffer)
            gl.deleteVertexArray(vao)
        },
    }
}

// Water plane plus a far horizon-closing lip (local z = 1 at y = +0.55, z = -1.05 * skyDepth): scaling column 2
// of waterModelMat lifts only those two far vertices up to camera height at the horizon while preserving large
// perspective fwidth(vWorld.z) so swells fade smoothly to zero right into the horizon with zero subpixel sky gap
export function createWaterMesh(gl: WebGL2RenderingContext): GLMesh {
    const vao = gl.createVertexArray()
    const buffer = gl.createBuffer()
    if (!vao || !buffer) {
        if (vao) gl.deleteVertexArray(vao)
        if (buffer) gl.deleteBuffer(buffer)
        throw new Error("WebGL water mesh allocation failed")
    }
    const vertices = new Float32Array([
        -0.5, -0.5, 0,
         0.5, -0.5, 0,
        -0.5,  0.5, 0,
         0.5,  0.5, 0,
        -0.5,  0.55, 1,
         0.5,  0.55, 1,
    ])
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0)
    gl.bindVertexArray(null)

    let disposed = false
    return {
        vao,
        mode: gl.TRIANGLE_STRIP,
        count: 6,
        draw() {
            gl.bindVertexArray(vao)
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 6)
        },
        dispose() {
            if (disposed) return
            disposed = true
            gl.deleteBuffer(buffer)
            gl.deleteVertexArray(vao)
        },
    }
}

export function createGeometryMesh(
    gl: WebGL2RenderingContext,
    program: GLProgram,
    attributes: Record<string, AttributeSpec>,
    count: number,
    mode: number = gl.TRIANGLES,
): GLGeometryMesh {
    const vao = gl.createVertexArray()
    if (!vao) throw new Error("WebGL VAO allocation failed")
    const buffers = new Map<string, { buffer: WebGLBuffer; usage: number }>()
    gl.bindVertexArray(vao)
    for (const [name, spec] of Object.entries(attributes)) {
        const loc = program.attrib(name)
        const buffer = gl.createBuffer()
        if (!buffer) {
            for (const entry of buffers.values()) gl.deleteBuffer(entry.buffer)
            gl.deleteVertexArray(vao)
            throw new Error(`WebGL buffer allocation failed for ${name}`)
        }
        const usage = spec.dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        gl.bufferData(gl.ARRAY_BUFFER, spec.data, usage)
        if (loc >= 0) {
            gl.enableVertexAttribArray(loc)
            gl.vertexAttribPointer(loc, spec.size, gl.FLOAT, false, 0, 0)
        }
        buffers.set(name, { buffer, usage })
    }
    gl.bindVertexArray(null)

    let disposed = false
    const mesh: GLGeometryMesh = {
        vao,
        mode,
        count,
        updateAttribute(name: string, data: Float32Array) {
            if (disposed) return
            const entry = buffers.get(name)
            if (!entry) return
            gl.bindBuffer(gl.ARRAY_BUFFER, entry.buffer)
            gl.bufferData(gl.ARRAY_BUFFER, data, entry.usage)
        },
        draw() {
            if (disposed || mesh.count <= 0) return
            gl.bindVertexArray(vao)
            gl.drawArrays(mode, 0, mesh.count)
        },
        dispose() {
            if (disposed) return
            disposed = true
            for (const entry of buffers.values()) gl.deleteBuffer(entry.buffer)
            buffers.clear()
            gl.deleteVertexArray(vao)
        },
    }
    return mesh
}

export function createPointsMesh(
    gl: WebGL2RenderingContext,
    program: GLProgram,
    attributes: Record<string, AttributeSpec>,
    count: number,
): GLGeometryMesh {
    return createGeometryMesh(gl, program, attributes, count, gl.POINTS)
}

export function uniform1f(gl: WebGL2RenderingContext, program: GLProgram, name: string, x: number): void {
    const loc = program.uniform(name)
    if (loc !== null) gl.uniform1f(loc, x)
}

export function uniform2f(gl: WebGL2RenderingContext, program: GLProgram, name: string, x: number, y: number): void {
    const loc = program.uniform(name)
    if (loc !== null) gl.uniform2f(loc, x, y)
}

export function uniform3f(gl: WebGL2RenderingContext, program: GLProgram, name: string, x: number, y: number, z: number): void {
    const loc = program.uniform(name)
    if (loc !== null) gl.uniform3f(loc, x, y, z)
}

export function uniform4f(gl: WebGL2RenderingContext, program: GLProgram, name: string, x: number, y: number, z: number, w: number): void {
    const loc = program.uniform(name)
    if (loc !== null) gl.uniform4f(loc, x, y, z, w)
}

export function uniform4fv(gl: WebGL2RenderingContext, program: GLProgram, name: string, data: Float32Array): void {
    const loc = program.uniform(name)
    if (loc !== null) gl.uniform4fv(loc, data)
}

export function uniformMat4(gl: WebGL2RenderingContext, program: GLProgram, name: string, matrix: Float32Array): void {
    const loc = program.uniform(name)
    if (loc !== null) gl.uniformMatrix4fv(loc, false, matrix)
}

export function bindTextureUnit(
    gl: WebGL2RenderingContext,
    program: GLProgram,
    name: string,
    unit: number,
    texture: WebGLTexture | GLTexture | null,
): void {
    const loc = program.uniform(name)
    if (loc === null) return
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, texture && "texture" in texture ? texture.texture : texture)
    gl.uniform1i(loc, unit)
}

// Allocation-free column-major 4x4 matrix math matching WebGL clip space [-1, 1]

export function mat4Create(): Float32Array {
    const m = new Float32Array(16)
    m[0] = 1
    m[5] = 1
    m[10] = 1
    m[15] = 1
    return m
}

export function mat4Copy(out: Float32Array, src: Float32Array): Float32Array {
    out.set(src)
    return out
}

export function mat4Perspective(
    out: Float32Array,
    left: number,
    right: number,
    top: number,
    bottom: number,
    near: number,
    far: number,
): Float32Array {
    const x = (2 * near) / (right - left)
    const y = (2 * near) / (top - bottom)
    const a = (right + left) / (right - left)
    const b = (top + bottom) / (top - bottom)
    const c = -(far + near) / (far - near)
    const d = (-2 * far * near) / (far - near)
    out[0] = x
    out[1] = 0
    out[2] = 0
    out[3] = 0
    out[4] = 0
    out[5] = y
    out[6] = 0
    out[7] = 0
    out[8] = a
    out[9] = b
    out[10] = c
    out[11] = -1
    out[12] = 0
    out[13] = 0
    out[14] = d
    out[15] = 0
    return out
}

export function mat4Translate(out: Float32Array, x: number, y: number, z: number): Float32Array {
    out[0] = 1
    out[1] = 0
    out[2] = 0
    out[3] = 0
    out[4] = 0
    out[5] = 1
    out[6] = 0
    out[7] = 0
    out[8] = 0
    out[9] = 0
    out[10] = 1
    out[11] = 0
    out[12] = x
    out[13] = y
    out[14] = z
    out[15] = 1
    return out
}

export function mat4Compose2D(
    out: Float32Array,
    x: number,
    y: number,
    z: number,
    rotZ: number,
    sx: number,
    sy: number,
): Float32Array {
    const c = rotZ === 0 ? 1 : Math.cos(rotZ)
    const s = rotZ === 0 ? 0 : Math.sin(rotZ)
    out[0] = c * sx
    out[1] = s * sx
    out[2] = 0
    out[3] = 0
    out[4] = -s * sy
    out[5] = c * sy
    out[6] = 0
    out[7] = 0
    out[8] = 0
    out[9] = 0
    out[10] = 1
    out[11] = 0
    out[12] = x
    out[13] = y
    out[14] = z
    out[15] = 1
    return out
}

// Water plane rotated -pi/2 around X so its local +Z normal points along world +Y
export function mat4ComposeWater(out: Float32Array, x: number, y: number, z: number, sx: number, sy: number): Float32Array {
    out[0] = sx
    out[1] = 0
    out[2] = 0
    out[3] = 0
    out[4] = 0
    out[5] = 0
    out[6] = -sy
    out[7] = 0
    out[8] = 0
    out[9] = 1
    out[10] = 0
    out[11] = 0
    out[12] = x
    out[13] = y
    out[14] = z
    out[15] = 1
    return out
}

const mulScratch = new Float32Array(16)

export function mat4Multiply(out: Float32Array, a: Float32Array, b: Float32Array): Float32Array {
    const dst = out === a || out === b ? mulScratch : out
    for (let col = 0; col < 4; col++) {
        const b0 = b[col * 4]!
        const b1 = b[col * 4 + 1]!
        const b2 = b[col * 4 + 2]!
        const b3 = b[col * 4 + 3]!
        dst[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3
        dst[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3
        dst[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3
        dst[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3
    }
    if (dst !== out) out.set(dst)
    return out
}

// Replaces the near clip plane of a perspective projection with an oblique plane in view space
export function applyObliqueClipPlane(proj: Float32Array, clipX: number, clipY: number, clipZ: number, clipW: number): void {
    const qx = (Math.sign(clipX) + proj[8]!) / proj[0]!
    const qy = (Math.sign(clipY) + proj[9]!) / proj[5]!
    const qz = -1
    const qw = (1 + proj[10]!) / proj[14]!
    const scale = 2 / (clipX * qx + clipY * qy + clipZ * qz + clipW * qw)
    proj[2] = clipX * scale
    proj[6] = clipY * scale
    proj[10] = clipZ * scale + 1
    proj[14] = clipW * scale
}

export function projectPoint(out: [number, number], x: number, y: number, z: number, viewProj: Float32Array): void {
    const cx = viewProj[0]! * x + viewProj[4]! * y + viewProj[8]! * z + viewProj[12]!
    const cy = viewProj[1]! * x + viewProj[5]! * y + viewProj[9]! * z + viewProj[13]!
    const cw = viewProj[3]! * x + viewProj[7]! * y + viewProj[11]! * z + viewProj[15]!
    const invW = cw !== 0 ? 1 / cw : 0
    out[0] = cx * invW
    out[1] = cy * invW
}
