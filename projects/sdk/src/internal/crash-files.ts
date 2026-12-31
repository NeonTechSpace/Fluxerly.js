/**
 * Crash files: Where a crashed bot leaves its last log records, for the bot that writes one and the CLI that reads it.
 * Invariant: The time comes from the file name, and a link in place of a folder or a file is never followed
 */
import { lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"

/** The project folder that holds nothing but what a bot leaves behind, which version control ignores */
export const ownFolder = ".fluxerly"
/** Where a project keeps its crash files, relative to the folder the bot runs in */
export const crashFolder = join(ownFolder, "crashes")
/** The folders on the way there. A link in place of one could lead a write, a removal or triage out of the project */
export const crashFolders = [ownFolder, crashFolder]
const fileName = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z-\d+\.log$/

export interface CrashFile {
    readonly path: string
    readonly time: Date
}

/** The crash files in a folder, newest first. A name with a time that cannot be, such as one ahead of now, is no crash */
export function crashFiles(path: string): readonly CrashFile[] {
    return readdirSync(path)
        .sort()
        .reverse()
        .flatMap((name) => {
            const [, day, hours, minutes, seconds, milliseconds] = fileName.exec(name) ?? []
            const time = new Date(`${day}T${hours}:${minutes}:${seconds}.${milliseconds}Z`)
            return time.getTime() < Date.now() + 60_000 ? [{ path: join(path, name), time }] : []
        })
}

/** The newest crash file of a project, with the time in its name */
export function newestCrash(project: string): CrashFile | undefined {
    try {
        if (!crashFolders.every((folder) => lstatSync(join(project, folder)).isDirectory())) return undefined
        return crashFiles(join(project, crashFolder)).find(({ path }) => lstatSync(path).isFile())
    } catch {
        // allow-silent: No readable crash folder means the project has no crash to show
        return undefined
    }
}

/** The newest crash file from the last day. An older crash has probably been looked at, so nothing brings it up unasked */
export function recentCrash(project: string): CrashFile | undefined {
    const crash = newestCrash(project)
    return crash !== undefined && Date.now() - crash.time.getTime() < 24 * 60 * 60_000 ? crash : undefined
}

/** How long ago a crash was, such as 5 minutes ago */
export function crashAge({ time }: CrashFile): string {
    const minutes = Math.max(0, Math.round((Date.now() - time.getTime()) / 60_000))
    const [amount, unit] =
        minutes < 60
            ? ([minutes, "minute"] as const)
            : minutes < 48 * 60
              ? ([Math.round(minutes / 60), "hour"] as const)
              : ([Math.round(minutes / (24 * 60)), "day"] as const)
    return amount === 0 ? "just now" : `${amount} ${unit}${amount === 1 ? "" : "s"} ago`
}
