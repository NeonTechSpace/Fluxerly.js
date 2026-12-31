/**
 * Crash memory: The last log records of each running bot, written to one local file when the process or the bot fails.
 * Invariant: Nothing is written while a bot runs, the one write is synchronous and never fails its caller, records are
 * the masked ones the logger built, unsafe payload records are never kept, and Node.js still ends the process as it
 * would without this module, because uncaughtExceptionMonitor only observes. Implements [SDK contracts: Logging](/docs/SDK-CONTRACTS.md#logging)
 */
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { LogRecord } from "#sdk/logging"
import { crashFiles, crashFolder, crashFolders, ownFolder } from "./crash-files.js"
import { environmentSecrets } from "./environment-secrets.js"
import { errorInfo, prettyLine, sdkVersion, type ClientLogger } from "./logging.js"
import { maskText } from "./masking.js"

const rememberedRecords = 200
const keptFiles = 5
const maxRecordText = 256 * 1024
const maxErrorText = 64 * 1024
/** An application that keeps running after uncaught errors must not write a file for each */
const quietMs = 60_000

type CrashOrigin = "runBot" | "supervised child" | "uncaughtException" | "unhandledRejection"

const memories = new Map<ClientLogger, { readonly records: LogRecord[]; users: number }>()
const savedErrors = new WeakSet<object>()
let uncaughtAt = Number.NEGATIVE_INFINITY

const onUncaught = (error: unknown, origin: CrashOrigin) => saveCrash(error, origin)

/** Vitest, Jest and node --test run a bot's failures on purpose */
const inTestRunner = () => process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT !== undefined

/** Keep this logger's last records until the returned function runs. Calls for the same logger share one memory */
export function rememberForCrash(logger: ClientLogger): () => void {
    if (inTestRunner()) return () => {}
    let memory = memories.get(logger)
    if (memory === undefined) {
        const records: LogRecord[] = []
        memory = { records, users: 0 }
        memories.set(logger, memory)
        logger.remember = (record) => {
            records.push(record)
            if (records.length > rememberedRecords) records.shift()
        }
        if (memories.size === 1) process.on("uncaughtExceptionMonitor", onUncaught)
    }
    memory.users++
    let released = false
    return () => {
        if (released) return
        released = true
        if (--memory.users > 0) return
        logger.remember = undefined
        memories.delete(logger)
        if (memories.size === 0) process.removeListener("uncaughtExceptionMonitor", onUncaught)
    }
}

/** Write the crash file and log where it is. A failed run names its logger and saves only that bot's records, while an
 * uncaught error belongs to no one bot. Does nothing without a remembered bot or outside a project folder
 */
export function saveCrash(error: unknown, origin: CrashOrigin, logger?: ClientLogger): void {
    const announcer = logger ?? memories.keys().next().value
    if (announcer === undefined || !memories.has(announcer)) return
    try {
        const saved = typeof error === "object" && error !== null ? error : undefined
        // The rejection of a failed run can reach the process afterwards
        if (saved !== undefined && savedErrors.has(saved)) return
        const now = performance.now()
        if (!existsSync("package.json") || (logger === undefined && now - uncaughtAt < quietMs)) return
        if (logger === undefined) uncaughtAt = now
        const remembered = logger === undefined ? [...memories] : [[logger, memories.get(logger)!] as const]
        const secrets = [...new Set(remembered.flatMap(([each]) => each.secrets))]
        // The file outlives the terminal, so values of secret environment variables are masked here too. Masking comes
        // before every cut, which could otherwise leave half a secret that nothing recognizes
        const hidden = environmentSecrets(process.env)
        const line = (record: LogRecord) => maskText(prettyLine(record, false, secrets), hidden)
        const time = new Date().toISOString()
        const crash = line({
            time,
            level: "fatal",
            category: "lifecycle",
            code: "lifecycle.crashed",
            message:
                logger === undefined
                    ? "The process met an error that nothing caught"
                    : "The bot stopped because of an error",
            fields: {
                origin,
                version: sdkVersion(),
                node: process.versions.node,
                platform: `${process.platform}-${process.arch}`,
                uptimeSeconds: Math.round(process.uptime()),
                memoryMb: Math.round(process.memoryUsage.rss() / 1024 / 1024),
            },
            error: errorInfo(error, "application", secrets),
        }).slice(0, maxErrorText)
        const records = remembered
            .flatMap(([, memory]) => memory.records)
            // The crash record that ends the file holds the same error
            .filter((record) => record.code !== "lifecycle.botFailed")
            .sort((left, right) => left.time.localeCompare(right.time, "en"))
        const lines = [crash, ""]
        let size = 0
        for (const record of records.reverse()) {
            const text = line(record)
            size += text.length
            if (size > maxRecordText) break
            lines.unshift(text)
        }

        for (const folder of crashFolders) {
            if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 })
            if (!lstatSync(folder).isDirectory()) return
        }
        try {
            writeFileSync(join(ownFolder, ".gitignore"), "*\n", { flag: "wx" })
        } catch {
            // allow-silent: The file is there since an earlier crash, and exclusive creation never writes through a link
        }
        const file = join(crashFolder, `${time.replace(/[:.]/g, "-")}-${process.pid}.log`)
        writeFileSync(file, lines.join("\n"), { flag: "wx", mode: 0o600 })
        if (saved !== undefined) savedErrors.add(saved)
        for (const { path } of crashFiles(crashFolder).slice(keptFiles)) rmSync(path, { force: true })
        announcer.log({
            level: "warn",
            category: "lifecycle",
            code: "lifecycle.crashSaved",
            message: `The error and the log before it are in ${file}`,
            fields: { file },
        })
    } catch {
        // allow-silent: A folder that cannot be written costs only this file, and the crash itself is still reported
    }
}
