// Writes one file with the license texts of everything by others that the website sends to browsers. No page links to it, each
// script that holds such code starts with a comment that names it. The list comes from the built files themselves, so a new library
// is in it without anyone adding it, and one without a license text fails the build
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const webRoot = fileURLToPath(new URL("../", import.meta.url))
export const licensesPath = "/third-party-licenses.txt"
export const licensesComment = `/*! Licenses: ${licensesPath} */\n`

// Delivered outside the bundles: Astro's own script in the pages, the docs search, and the Playground's type checker
const besideBundles = ["astro", "pagefind", "typescript"]

/** The folder of the package a module belongs to, or nothing for the website's own modules */
export function packageFolder(id) {
    const [, folder] = /^\0?(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id) ?? []
    return folder
}

/** The comments that carry a license, which minifiers drop */
export const licenseComments = (source) => (source.match(/\/\*[\s\S]*?\*\//g) ?? []).filter((comment) => /^\/\*!|@license|@preserve/.test(comment))

async function textsIn(folder) {
    const texts = []
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!/^(?:licen[cs]e|copying|notice|third[-_ ]?party)/i.test(entry.name)) continue
        const path = join(folder, entry.name)
        texts.push(...(entry.isDirectory() ? await textsIn(path) : [(await readFile(path, "utf8")).replaceAll("\r\n", "\n").trim()]))
    }
    return texts
}

/** A package's name, version and license texts. One without a license file names its license in its own scripts instead */
export async function readLicense(folder) {
    const { name, version, main = "index.js" } = JSON.parse(await readFile(join(folder, "package.json"), "utf8"))
    const texts = await textsIn(folder)
    if (texts.length === 0) texts.push(...licenseComments(await readFile(join(folder, main), "utf8").catch(() => "")))
    if (texts.length === 0) throw new Error(`${name} ${version} reaches browsers without a license text, see scripts/third-party-licenses.mjs`)
    return { name, version, text: texts.join("\n\n") }
}

/** Packages that share a text stand over it together */
export function licensesFile(licenses) {
    const byText = new Map()
    const names = (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
    for (const { name, version, text } of [...licenses].sort(names)) byText.set(text, (byText.get(text) ?? new Set()).add(`${name} ${version}`))
    return ["Third-party licenses", ...[...byText].map(([text, packages]) => `${"=".repeat(80)}\n${[...packages].join("\n")}\n${"=".repeat(80)}\n\n${text}`)].join("\n\n") + "\n"
}

/** @param {() => Iterable<{ name: string, version: string, text: string }>} playground The licenses inside the Playground's runtimes */
export default function thirdPartyLicenses(playground) {
    const folders = new Set()
    return {
        name: "fluxerly-third-party-licenses",
        hooks: {
            "astro:config:setup": ({ updateConfig }) =>
                updateConfig({
                    vite: {
                        plugins: [
                            {
                                name: "fluxerly-third-party-licenses",
                                enforce: "post",
                                applyToEnvironment: ({ name }) => name === "client",
                                async generateBundle(_, bundle) {
                                    for (const chunk of Object.values(bundle)) {
                                        if (chunk.type !== "chunk") continue
                                        const theirs = Object.entries(chunk.modules).filter(([id, { renderedLength }]) => renderedLength && packageFolder(id))
                                        if (theirs.length === 0) continue
                                        const comments = new Set()
                                        for (const [id] of theirs) {
                                            folders.add(packageFolder(id))
                                            const source = await readFile(id.replace(/^\0/, "").split("?")[0], "utf8").catch(() => "")
                                            for (const comment of licenseComments(source)) comments.add(`${comment}\n`)
                                        }
                                        chunk.code = [licensesComment, ...comments, chunk.code].join("")
                                    }
                                },
                            },
                        ],
                    },
                }),
            "astro:build:done": async ({ dir }) => {
                // A docs-only build of one version is copied into the whole website, which brings the file
                if (process.env.PUBLIC_DOCS_BASE) return
                for (const name of besideBundles) folders.add(join(webRoot, "node_modules", name))
                const licenses = [...(await Promise.all([...folders].map(readLicense))), ...playground()]
                await writeFile(join(fileURLToPath(dir), licensesPath), licensesFile(licenses))
            },
        },
    }
}
