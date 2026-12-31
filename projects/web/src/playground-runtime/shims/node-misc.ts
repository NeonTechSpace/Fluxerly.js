// Browser shims for node:fs, node:url, node:os and ws used only by metadata lookups or real-socket fallbacks
import { sdkMeta } from "./install-globals.ts"

export function readFileSync(path: string | URL): string {
    const target = typeof path === "string" ? path : path.href
    if (target.endsWith("package.json")) {
        return JSON.stringify({
            name: "@neontechspace/fluxerly",
            version: sdkMeta.version,
            homepage: sdkMeta.homepage,
        })
    }
    throw new Error(`Filesystem access is unavailable in the browser sandbox (${target})`)
}

export function fileURLToPath(url: string | URL): string {
    const raw = typeof url === "string" ? url : url.href
    return raw.replace(/^file:\/\//, "")
}

export function platform(): string {
    return "linux"
}

const unavailable = (name: string) => () => {
    throw new Error(`${name} is unavailable in the offline browser sandbox`)
}

export const fork = unavailable("child_process.fork")
export const createServer = unavailable("http.createServer")
export const createZstdCompress = unavailable("zlib.createZstdCompress")
export const createZstdDecompress = unavailable("zlib.createZstdDecompress")
export const constants: Readonly<Record<string, number>> = Object.freeze({
    ZSTD_e_continue: 0,
    ZSTD_e_flush: 1,
    ZSTD_e_end: 2,
    ZSTD_c_windowLog: 101,
    ZSTD_d_windowLogMax: 100,
})
export const existsSync = () => false
export const lstatSync = unavailable("fs.lstatSync")
export const mkdirSync = unavailable("fs.mkdirSync")
export const readdirSync = unavailable("fs.readdirSync")
export const rmSync = unavailable("fs.rmSync")
export const writeFileSync = unavailable("fs.writeFileSync")
export const mkdir = unavailable("fs/promises.mkdir")
export const open = unavailable("fs/promises.open")
export const readFile = unavailable("fs/promises.readFile")
export const rename = unavailable("fs/promises.rename")
export const rm = unavailable("fs/promises.rm")

export const sep = "/"

export function isAbsolute(value: string): boolean {
    return value.startsWith("/")
}

export function join(...parts: string[]): string {
    return parts.filter(Boolean).join("/").replace(/\/+/g, "/")
}

export function resolve(...parts: string[]): string {
    const stack: string[] = []
    for (const part of parts) {
        if (!part) continue
        if (part.startsWith("/")) stack.length = 0
        for (const segment of part.split("/")) {
            if (!segment || segment === ".") continue
            if (segment === "..") stack.pop()
            else stack.push(segment)
        }
    }
    return `/${stack.join("/")}`
}

export function relative(from: string, to: string): string {
    const fromParts = resolve(from).split("/").filter(Boolean)
    const toParts = resolve(to).split("/").filter(Boolean)
    let common = 0
    while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common += 1
    return [...Array(fromParts.length - common).fill(".."), ...toParts.slice(common)].join("/")
}

export default class BrowserWebSocketStub {
    constructor() {
        throw new Error("Live external WebSocket connections are disabled in the offline browser sandbox. Use createTestBot or export a defineBot config instead")
    }
}
