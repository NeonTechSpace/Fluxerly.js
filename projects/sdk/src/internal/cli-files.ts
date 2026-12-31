import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs"
import { basename } from "node:path"

const sensitiveLogFilePattern =
    /^(?:\.env(?:\..+)?|.*\.env|\.npmrc|[._]netrc|auth\.json|service[-_]account.*\.json|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|credentials(?:\..+)?|secrets?(?:\..+)?)$/i
const sensitivePathSegments = new Set([".ssh", ".aws", ".gnupg"])

export function isSensitiveLogFile(filePath: string): boolean {
    const name = basename(filePath)
    if (sensitiveLogFilePattern.test(name)) return true
    const segments = filePath.split(/[/\\]+/)
    return segments.some((segment) => sensitivePathSegments.has(segment.toLowerCase()))
}

/** Read a bounded regular file, including a check on the destination of a symlink */
export function readCliFile(path: string): { text: string } | { error: string } {
    const limit = 1024 * 1024
    try {
        const real = realpathSync(path)
        if (isSensitiveLogFile(path) || isSensitiveLogFile(real))
            return { error: "Refusing to read a credential or secret file" }
        if (!statSync(real).isFile()) return { error: "Choose a regular file" }
        const fd = openSync(real, "r")
        try {
            const stat = fstatSync(fd)
            if (!stat.isFile() || stat.size > limit) return { error: "Choose a regular file of at most 1 MiB" }
            const bytes = Buffer.alloc(stat.size)
            let offset = 0
            while (offset < bytes.length) {
                const count = readSync(fd, bytes, offset, bytes.length - offset, null)
                if (!count) return { error: "The file changed during the read" }
                offset += count
            }
            return { text: bytes.toString("utf8").replace(/^\uFEFF/, "") }
        } finally {
            closeSync(fd)
        }
    } catch {
        // allow-silent: A diagnostic needs no private path or OS detail
        return { error: "Could not read the file. Check its path and permissions" }
    }
}
