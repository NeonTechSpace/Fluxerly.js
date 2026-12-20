/** Read a bounded set of project files for invite inspection, without executing modules or resolving packages */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const maxFiles = 200
const maxBytes = 2 * 1024 * 1024
const extensions = [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs", ".tsx", ".jsx"]
const typescriptSources = new Map([
    [".js", ".ts"],
    [".mjs", ".mts"],
    [".cjs", ".cts"],
    [".jsx", ".tsx"],
])

function inProject(root: string, file: string): boolean {
    const name = relative(root, file)
    return (
        !isAbsolute(name) &&
        !name.split(sep).some((part) => part === ".." || part === "node_modules" || part === ".git")
    )
}

function projectOf(file: string): string {
    let dir = dirname(file)
    while (dirname(dir) !== dir) {
        if (existsSync(join(dir, "package.json"))) return dir
        dir = dirname(dir)
    }
    return dirname(file)
}

// A realpath check on the final candidate also covers symlinked directories and package manifests.
function localFile(root: string, candidate: string): string | undefined {
    if (!inProject(root, candidate)) return undefined
    try {
        const path = realpathSync(candidate)
        if (inProject(root, path) && statSync(path).isFile()) return path
    } catch {
        // allow-silent: Absent candidates are normal during extension substitution
    }
    return undefined
}

function sourcePath(root: string, candidate: string): string | undefined {
    const ext = extname(candidate)
    if (ext && !extensions.includes(ext)) return undefined
    const fallback = typescriptSources.get(ext)
    const paths = ext
        ? [candidate]
        : extensions.flatMap((suffix) => [candidate + suffix, join(candidate, "index" + suffix)])
    if (fallback) paths.push(candidate.slice(0, -ext.length) + fallback)
    for (const path of paths) {
        const found = localFile(root, path)
        if (found && extensions.includes(extname(found)) && !/\.d\.[mc]?ts$/.test(found)) return found
    }
    return undefined
}

type ImportMap = Record<string, unknown>
function isMap(value: unknown): value is ImportMap {
    return typeof value === "object" && !!value && !Array.isArray(value)
}

function packageImports(
    root: string,
    file: string,
    cache: Map<string, ImportMap>,
): { dir: string; imports: ImportMap } | undefined {
    for (let dir = dirname(file); inProject(root, dir); dir = dirname(dir)) {
        const cached = cache.get(dir)
        if (cached) return { dir, imports: cached }
        const manifest = localFile(root, join(dir, "package.json"))
        if (manifest && manifest === join(dir, "package.json")) {
            if (statSync(manifest).size > 256 * 1024) return undefined
            const pkg: unknown = JSON.parse(readFileSync(manifest, "utf8"))
            const imports = isMap(pkg) && isMap(pkg.imports) ? pkg.imports : {}
            cache.set(dir, imports)
            return { dir, imports }
        }
        if (dir === root) break
    }
    return undefined
}

// Resolve only literal local targets under the package's ordinary Node ESM conditions.
function resolveAlias(
    root: string,
    file: string,
    specifier: string,
    cache: Map<string, ImportMap>,
): string | undefined {
    const pkg = packageImports(root, file, cache)
    if (!pkg) return undefined
    let target: unknown = Object.hasOwn(pkg.imports, specifier) ? pkg.imports[specifier] : undefined
    let match = ""
    if (target === undefined) {
        let best = -1
        for (const [pattern, value] of Object.entries(pkg.imports)) {
            const star = pattern.indexOf("*")
            if (star <= best) continue
            const tail = pattern.slice(star + 1)
            if (
                specifier.startsWith(pattern.slice(0, star)) &&
                specifier.endsWith(tail) &&
                specifier.length > star + tail.length
            ) {
                best = star
                match = specifier.slice(star, specifier.length - tail.length)
                target = value
            }
        }
    }
    if (isMap(target)) {
        target = Object.entries(target).find(([condition]) =>
            ["import", "node", "default", "node-addons", "module-sync"].includes(condition),
        )?.[1]
    }
    if (typeof target !== "string" || !target.startsWith("./")) return undefined
    const path = resolve(
        pkg.dir,
        target.replaceAll("*", () => match),
    )
    return inProject(pkg.dir, path) ? path : undefined
}

type Scan = (
    source: string,
    file: string,
    warn: (message: string) => void,
    addImport: (specifier: string) => void,
) => void

/** Scan each file once, including cycles. Incomplete graphs yield diagnostics, never a silently successful check */
export function walkInviteSources(entry: string, project: string | undefined, scan: Scan) {
    const filesScanned: string[] = []
    const diagnostics = new Set<string>()
    const failed = {
        error: "Could not inspect bot source",
        hint: "Pass a readable JavaScript or TypeScript file in the project",
    }
    const first = resolve(entry)
    let root: string
    try {
        root = realpathSync(project ?? projectOf(first))
    } catch {
        // allow-silent: Report inaccessible project roots to the CLI
        return failed
    }
    // Normalize a project invoked through a directory symlink before lexical containment checks.
    const start = project ? resolve(root, relative(resolve(project), first)) : first
    const bot = sourcePath(root, start)
    if (!bot) return { error: "Bot file not found or outside the project: " + first, hint: failed.hint }
    const pending = new Set([bot])
    const cache = new Map<string, ImportMap>()
    let bytes = 0
    let references = 0
    for (const file of pending) {
        const name = relative(root, file).split(sep).join("/")
        const warn = (message: string) => {
            diagnostics.add(name + ": " + message)
        }
        try {
            bytes += statSync(file).size
            if (bytes > maxBytes) {
                if (file === bot)
                    return { error: "Bot file exceeds the 2 MiB inspection limit", hint: "Use a smaller entry file" }
                warn("Project exceeds the 2 MiB inspection limit")
                break
            }
            const source = readFileSync(file, "utf8")
            scan(source, name, warn, (specifier) => {
                if (!/^(?:\.\.?\/|#|file:|\/)/.test(specifier)) return // Bare package imports are outside this check
                if (++references > 1000 || specifier.length > 4096) {
                    warn("Local imports exceed the inspection limit")
                    return
                }
                let resolved: string | undefined
                try {
                    const path = specifier.startsWith("#")
                        ? resolveAlias(root, file, specifier, cache)
                        : fileURLToPath(new URL(specifier, pathToFileURL(file)))
                    if (path && extname(path) === ".json") return
                    if (path) resolved = sourcePath(root, path)
                } catch {
                    // allow-silent: Invalid import maps and file URLs get the same unresolved diagnostic
                }
                if (!resolved) warn("A local import could not be resolved inside the project")
                else if (pending.size >= maxFiles && !pending.has(resolved))
                    warn("Project exceeds the 200-file inspection limit")
                else pending.add(resolved)
            })
            filesScanned.push(name)
        } catch {
            // allow-silent: A read or parser failure makes the result incomplete
            if (file === bot) return failed
            warn("Could not inspect imported source")
        }
    }
    return { filesScanned, warnings: [...diagnostics] }
}
