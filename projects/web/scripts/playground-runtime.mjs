// Bundles the real @neontechspace/fluxerly SDK, createTestBot and Sucrase into one browser-ready runtime script
// for the isolated playground iframe. Zero external CDNs, zero server functions and zero modifications to SDK source
import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { shareRuntimeStrings } from "./playground-runtime-strings.mjs"
import {
    buildPlaygroundTsAssets,
    hashFilesUnder,
    readInstalledPackageVersion,
    readPlaygroundDiskCache,
    writePlaygroundDiskCache,
} from "./playground-ts-assets.mjs"
import { licensesComment, packageFolder, readLicense } from "./third-party-licenses.mjs"

const webRoot = fileURLToPath(new URL("../", import.meta.url))
const sdkRoot = resolve(webRoot, "../sdk")
const runtimeSrcDir = join(webRoot, "src/playground-runtime")
const shimsRoot = join(runtimeSrcDir, "shims")
const entryFile = join(runtimeSrcDir, "entry.ts")
const runtimeScriptPath = fileURLToPath(import.meta.url)
const clockPath = join(sdkRoot, "src/internal/simulation-clock.ts")
const webTsconfigPath = join(webRoot, "tsconfig.json")

const shimMap = new Map([
    ["node:events", join(shimsRoot, "node-events.ts")],
    ["events", join(shimsRoot, "node-events.ts")],
    ["node:crypto", join(shimsRoot, "node-crypto.ts")],
    ["crypto", join(shimsRoot, "node-crypto.ts")],
    ["node:timers", join(shimsRoot, "node-timers.ts")],
    ["timers", join(shimsRoot, "node-timers.ts")],
    ["node:timers/promises", join(shimsRoot, "node-timers-promises.ts")],
    ["node:util", join(shimsRoot, "node-util.ts")],
    ["util", join(shimsRoot, "node-util.ts")],
    ["node:async_hooks", join(shimsRoot, "node-async-hooks.ts")],
    ["node:fs", join(shimsRoot, "node-misc.ts")],
    ["fs", join(shimsRoot, "node-misc.ts")],
    ["node:fs/promises", join(shimsRoot, "node-misc.ts")],
    ["node:path", join(shimsRoot, "node-misc.ts")],
    ["path", join(shimsRoot, "node-misc.ts")],
    ["node:child_process", join(shimsRoot, "node-misc.ts")],
    ["child_process", join(shimsRoot, "node-misc.ts")],
    ["node:url", join(shimsRoot, "node-misc.ts")],
    ["url", join(shimsRoot, "node-misc.ts")],
    ["node:os", join(shimsRoot, "node-misc.ts")],
    ["os", join(shimsRoot, "node-misc.ts")],
    ["node:http", join(shimsRoot, "node-misc.ts")],
    ["http", join(shimsRoot, "node-misc.ts")],
    ["node:zlib", join(shimsRoot, "node-misc.ts")],
    ["zlib", join(shimsRoot, "node-misc.ts")],
    ["ws", join(shimsRoot, "node-misc.ts")],
])

function createShimPlugin(targetSdkRoot = sdkRoot) {
    return {
        name: "fluxerly-browser-shims",
        setup(pluginBuild) {
            if (resolve(targetSdkRoot) !== resolve(sdkRoot)) {
                pluginBuild.onResolve({ filter: /^(?:\.\.\/)+sdk\/dist\/.+\.js$/ }, (args) => {
                    const file = args.path.slice(args.path.indexOf("sdk/dist/") + "sdk/dist/".length)
                    return { path: join(targetSdkRoot, "dist", file) }
                })
            }
            // The supervisor needs child processes, so its code is never useful in a browser
            const supervisor = join(resolve(targetSdkRoot), "dist/internal/supervisor.js")
            pluginBuild.onLoad({ filter: /[\\/]internal[\\/]supervisor\.js$/ }, async (args) =>
                resolve(args.path) === supervisor
                    ? { contents: `export * from ${JSON.stringify(join(shimsRoot, "supervisor.ts"))}`, resolveDir: webRoot }
                    : undefined,
            )
            pluginBuild.onResolve(
                { filter: /^(?:node:|events$|crypto$|timers$|util$|fs$|path$|child_process$|url$|os$|http$|zlib$|ws$)/ },
                (args) => {
                const target = shimMap.get(args.path)
                if (target) return { path: target }
                return undefined
            })
        },
    }
}

// Shorten private TokenProcessor calls inside Sucrase alone. The SDK and user code
// can use the same property names, so they must never share this mangling pass
function compactCompiler(metafiles) {
    return {
        name: "playground-compiler",
        setup(plugin) {
            plugin.onResolve({ filter: /^sucrase$/ }, () => ({ path: "sucrase", namespace: "compiler" }))
            plugin.onLoad({ filter: /.*/, namespace: "compiler" }, async () => {
                const compiler = await build({
                    stdin: { contents: 'export { transform } from "sucrase"', resolveDir: webRoot },
                    bundle: true,
                    metafile: true,
                    write: false,
                    format: "esm",
                    platform: "browser",
                    target: "es2022",
                    mangleProps: new RegExp("^(" + [
                        "matches[1-5](?:AtIndex)?", "matchesContextual(?:AtIndex)?", "matchesContextIdAndLabel",
                        "identifierName(?:At(?:Relative)?Index|ForToken)?", "rawCodeForToken", "stringValue(?:AtIndex|ForToken)",
                        "previousWhitespaceAndComments", "replaceToken(?:TrimmingLeftWhitespace)?",
                        "remove(?:InitialToken|Token|BalancedCode)", "copy(?:ExpectedToken|Token(?:WithPrefix)?)",
                        "appendCode", "currentToken(?:Code)?", "tokenAtRelativeIndex", "currentIndex", "nextToken", "previousToken",
                    ].join("|") + ")$"),
                })
                metafiles.push(compiler.metafile)
                return { contents: compiler.outputFiles[0].text }
            })
        },
    }
}

async function runtimeCacheKey(minify, targetSdkRoot, manifestRaw) {
    const inputs = await Promise.all([
        readFile(runtimeScriptPath),
        readFile(new URL("./playground-runtime-strings.mjs", import.meta.url)),
        // The simulator clock is shared with the CLI, including when bundling an older hosted SDK
        readFile(clockPath),
        readFile(webTsconfigPath),
        manifestRaw,
        hashFilesUnder(runtimeSrcDir),
        hashFilesUnder(join(targetSdkRoot, "dist"), (relPath) => relPath.endsWith(".js")),
        readInstalledPackageVersion("esbuild/package.json"),
        readInstalledPackageVersion("typescript/package.json"),
        readInstalledPackageVersion("sucrase/package.json"),
        readInstalledPackageVersion("effect/package.json", [targetSdkRoot, sdkRoot, webRoot]),
        readInstalledPackageVersion("neverthrow/package.json", [targetSdkRoot, sdkRoot, webRoot]),
    ])
    const hash = createHash("sha256").update(`playground-runtime-v2\0minify=${Boolean(minify)}\0`)
    for (const input of inputs) hash.update(input).update("\0")
    return hash.digest("hex")
}

/** The licenses of the packages inside the runtimes bundled so far */
export const runtimeLicenses = new Map()

export async function bundlePlaygroundRuntime({ minify = true, sdkRoot: targetSdkRoot = sdkRoot } = {}) {
    const manifestRaw = await readFile(join(targetSdkRoot, "package.json"), "utf8")
    const cacheKey = await runtimeCacheKey(minify, targetSdkRoot, manifestRaw)
    const [cached, cachedLicenses] = await Promise.all([readPlaygroundDiskCache("runtime", cacheKey), readPlaygroundDiskCache("runtime-licenses", cacheKey)])
    const keep = (licenses) => {
        for (const license of licenses) runtimeLicenses.set(`${license.name} ${license.version}`, license)
    }
    if (cached !== null && cachedLicenses !== null) {
        keep(JSON.parse(cachedLicenses))
        return cached
    }

    const manifest = JSON.parse(manifestRaw)
    const metafiles = []
    const result = await build({
        entryPoints: [entryFile],
        bundle: true,
        metafile: true,
        write: false,
        format: "iife",
        platform: "browser",
        target: ["es2022"],
        minify,
        sourcemap: false,
        nodePaths: [join(targetSdkRoot, "node_modules"), join(sdkRoot, "node_modules"), join(webRoot, "node_modules")],
        plugins: [createShimPlugin(targetSdkRoot), ...(minify ? [compactCompiler(metafiles)] : [])],
        define: {
            "import.meta.url": JSON.stringify("file:///fluxerly/dist/internal/logging.js"),
            __FLUXERLY_SDK_VERSION__: JSON.stringify(manifest.version ?? "0.0.0"),
            __FLUXERLY_SDK_HOMEPAGE__: JSON.stringify(manifest.homepage ?? "https://fluxerly.neontechspace.com/"),
        },
        logLevel: "silent",
    })
    const output = result.outputFiles?.[0]
    if (!output) throw new Error("Playground runtime build produced no JavaScript output")
    const code = licensesComment + (minify ? shareRuntimeStrings(output.text) : output.text)
    metafiles.push(result.metafile)
    const delivered = metafiles.flatMap(({ outputs }) => Object.values(outputs)).flatMap(({ inputs }) => Object.entries(inputs).filter(([, { bytesInOutput }]) => bytesInOutput > 0))
    const folders = new Set(delivered.map(([path]) => packageFolder(resolve(path))).filter(Boolean))
    const licenses = await Promise.all([...folders].map(readLicense))
    keep(licenses)
    await Promise.all([writePlaygroundDiskCache("runtime", cacheKey, code), writePlaygroundDiskCache("runtime-licenses", cacheKey, JSON.stringify(licenses))])
    return code
}

/**
 * Computes an 8-character SHA-256 content hash for a bundled runtime script.
 * @param {string} code
 * @returns {string}
 */
export function runtimeContentHash(code) {
    return createHash("sha256").update(code).digest("hex").slice(0, 8)
}

/**
 * Returns the content-hashed filename emitted under /playground/ for a runtime bundle.
 * @param {string} code
 * @param {"stable" | "nightly"} [channel]
 * @returns {string}
 */
export function runtimeFileName(code, channel = "stable") {
    // Check decoded UTF-8 bytes for both channels, including cached builds.
    const bytes = Buffer.byteLength(code)
    if (bytes >= 2_000_000) throw new Error(`Playground ${channel} runtime exceeds the 2 MB budget (${bytes} bytes)`)
    const hash = runtimeContentHash(code)
    return channel === "nightly" ? `runtime-nightly-${hash}.js` : `runtime-${hash}.js`
}

const virtualRuntimeUrlsId = "virtual:fluxerly-playground-runtime"
const resolvedVirtualRuntimeUrlsId = `\0${virtualRuntimeUrlsId}`

export default function playgroundRuntime() {
    let cachedDevBundlePromise = null
    let cachedDevNightlyBundlePromise = null
    let cachedDevTsAssetsPromise = null
    let buildStableCodePromise = null
    let buildNightlyCodePromise = null
    const nightlyDir = () => process.env.PLAYGROUND_NIGHTLY_SDK_DIR || ""
    const getBuildStableCode = () => {
        buildStableCodePromise ??= bundlePlaygroundRuntime({ minify: true }).catch((error) => {
            buildStableCodePromise = null
            throw error
        })
        return buildStableCodePromise
    }
    const getBuildNightlyCode = () => {
        const dir = nightlyDir()
        if (!dir) return Promise.resolve(null)
        buildNightlyCodePromise ??= bundlePlaygroundRuntime({ minify: true, sdkRoot: dir }).catch((error) => {
            buildNightlyCodePromise = null
            throw error
        })
        return buildNightlyCodePromise
    }
    const getDevBundle = () => {
        cachedDevBundlePromise ??= bundlePlaygroundRuntime({ minify: false }).catch((error) => {
            cachedDevBundlePromise = null
            throw error
        })
        return cachedDevBundlePromise
    }
    const getDevNightlyBundle = () => {
        const dir = nightlyDir()
        if (!dir) return Promise.resolve(null)
        cachedDevNightlyBundlePromise ??= bundlePlaygroundRuntime({ minify: false, sdkRoot: dir }).catch((error) => {
            cachedDevNightlyBundlePromise = null
            throw error
        })
        return cachedDevNightlyBundlePromise
    }
    const getDevTsAssets = () => {
        cachedDevTsAssetsPromise ??= buildPlaygroundTsAssets({ minify: false, nightlySdkRoot: nightlyDir() }).catch((error) => {
            cachedDevTsAssetsPromise = null
            throw error
        })
        return cachedDevTsAssetsPromise
    }
    return {
        name: "fluxerly-playground-runtime",
        hooks: {
            "astro:config:setup": ({ command, updateConfig }) => {
                updateConfig({
                    vite: {
                        plugins: [
                            {
                                name: "fluxerly-playground-runtime-urls",
                                resolveId(id) {
                                    if (id === virtualRuntimeUrlsId) return resolvedVirtualRuntimeUrlsId
                                    return undefined
                                },
                                async load(id) {
                                    if (id !== resolvedVirtualRuntimeUrlsId) return undefined
                                    const dir = nightlyDir()
                                    if (
                                        command !== "build" ||
                                        process.env.PUBLIC_DOCS_BASE ||
                                        process.env.DOCS_SKIP_PLAYGROUND === "1"
                                    ) {
                                        const nightlyUrl = dir ? "/playground/runtime-nightly.js" : undefined
                                        return [
                                            `export const stableRuntimeUrl = "/playground/runtime.js"`,
                                            `export const nightlyRuntimeUrl = ${nightlyUrl ? JSON.stringify(nightlyUrl) : "undefined"}`,
                                        ].join("\n")
                                    }
                                    const [code, nightlyCode] = await Promise.all([
                                        getBuildStableCode(),
                                        getBuildNightlyCode(),
                                    ])
                                    const stableUrl = `/playground/${runtimeFileName(code, "stable")}`
                                    const nightlyUrl = nightlyCode
                                        ? `/playground/${runtimeFileName(nightlyCode, "nightly")}`
                                        : undefined
                                    return [
                                        `export const stableRuntimeUrl = ${JSON.stringify(stableUrl)}`,
                                        `export const nightlyRuntimeUrl = ${nightlyUrl ? JSON.stringify(nightlyUrl) : "undefined"}`,
                                    ].join("\n")
                                },
                            },
                        ],
                    },
                })
            },
            "astro:server:setup": ({ server }) => {
                // Vite normally only watches the website. A clean SDK build can replace files
                // entirely, and an external Nightly checkout can have any directory name.
                const stable = [join(sdkRoot, "dist"), join(sdkRoot, "package.json")]
                const nightly = nightlyDir() ? [resolve(nightlyDir(), "dist"), resolve(nightlyDir(), "package.json")] : []
                const runtime = [runtimeSrcDir, clockPath, runtimeScriptPath, join(webRoot, "scripts/playground-runtime-strings.mjs"), webTsconfigPath]
                const types = [join(webRoot, "src/playground-ts"), join(webRoot, "scripts/playground-ts-assets.mjs"), webTsconfigPath]
                server.watcher.add([...new Set([...stable, ...nightly, ...runtime, ...types])])
                const invalidate = (changedFile) => {
                    const path = resolve(changedFile)
                    const matches = (file) => path === file || path.startsWith(file + sep)
                    const shared = runtime.some(matches)
                    const stableChanged = stable.some(matches)
                    const nightlyChanged = nightly.some(matches)
                    if (shared || stableChanged) cachedDevBundlePromise = null
                    if (shared || nightlyChanged) cachedDevNightlyBundlePromise = null
                    if (stableChanged || nightlyChanged || types.some(matches)) cachedDevTsAssetsPromise = null
                }
                for (const event of ["add", "change", "unlink"]) server.watcher.on(event, invalidate)
                server.middlewares.use(async (req, res, next) => {
                    const pathname = req.url?.split("?")[0]
                    if (!pathname?.startsWith("/playground/")) return next()
                    try {
                        if (
                            pathname === "/playground/runtime.js" ||
                            /^\/playground\/runtime-[a-f0-9]{8,}\.js$/.test(pathname)
                        ) {
                            const bundle = await getDevBundle()
                            res.setHeader("content-type", "text/javascript; charset=utf-8")
                            res.setHeader("cache-control", "no-store")
                            res.end(bundle)
                            return
                        }
                        if (
                            pathname === "/playground/runtime-nightly.js" ||
                            /^\/playground\/runtime-nightly-[a-f0-9]{8,}\.js$/.test(pathname)
                        ) {
                            const bundle = await getDevNightlyBundle()
                            if (!bundle) return next()
                            res.setHeader("content-type", "text/javascript; charset=utf-8")
                            res.setHeader("cache-control", "no-store")
                            res.end(bundle)
                            return
                        }
                        if (
                            pathname === "/playground/ts-manifest.json" ||
                            pathname.startsWith("/playground/ts-") ||
                            pathname.startsWith("/playground/types-")
                        ) {
                            const tsAssets = await getDevTsAssets()
                            if (pathname === "/playground/ts-manifest.json") {
                                res.setHeader("content-type", "application/json; charset=utf-8")
                                res.setHeader("cache-control", "no-store")
                                res.end(tsAssets.manifestJson)
                                return
                            }
                            if (pathname === tsAssets.manifest.workerUrl) {
                                res.setHeader("content-type", "text/javascript; charset=utf-8")
                                res.setHeader("cache-control", "no-store")
                                res.end(tsAssets.workerCode)
                                return
                            }
                            if (pathname === tsAssets.manifest.coreTypesUrl) {
                                res.setHeader("content-type", "application/json; charset=utf-8")
                                res.setHeader("cache-control", "no-store")
                                res.end(tsAssets.coreJson)
                                return
                            }
                            if (pathname === tsAssets.manifest.effectTypesUrl) {
                                res.setHeader("content-type", "application/json; charset=utf-8")
                                res.setHeader("cache-control", "no-store")
                                res.end(tsAssets.effectJson)
                                return
                            }
                            if (tsAssets.nightly && pathname === tsAssets.nightly.manifest.coreTypesUrl) {
                                res.setHeader("content-type", "application/json; charset=utf-8")
                                res.setHeader("cache-control", "no-store")
                                res.end(tsAssets.nightly.coreJson)
                                return
                            }
                            if (tsAssets.nightly && pathname === tsAssets.nightly.manifest.effectTypesUrl) {
                                res.setHeader("content-type", "application/json; charset=utf-8")
                                res.setHeader("cache-control", "no-store")
                                res.end(tsAssets.nightly.effectJson)
                                return
                            }
                        }
                        return next()
                    } catch (error) {
                        next(error)
                    }
                })
            },
            "astro:build:done": async ({ dir }) => {
                // Versioned docs-only builds under /docs/<version>/ do not serve /playground/, and targeted build checks may opt out
                if (process.env.PUBLIC_DOCS_BASE || process.env.DOCS_SKIP_PLAYGROUND === "1") return
                const outDir = join(fileURLToPath(dir), "playground")
                const nightlySdkRoot = nightlyDir()
                const [code, nightlyCode, tsAssets] = await Promise.all([
                    getBuildStableCode(),
                    getBuildNightlyCode(),
                    buildPlaygroundTsAssets({ minify: true, nightlySdkRoot }),
                ])
                const stableFile = runtimeFileName(code, "stable")
                const nightlyFile = nightlyCode ? runtimeFileName(nightlyCode, "nightly") : null
                const manifestJson =
                    nightlyFile && tsAssets.manifest.nightly
                        ? JSON.stringify({
                              ...tsAssets.manifest,
                              nightly: {
                                  ...tsAssets.manifest.nightly,
                                  runtimeUrl: `/playground/${nightlyFile}`,
                              },
                          })
                        : tsAssets.manifestJson
                await mkdir(outDir, { recursive: true })
                const writes = [
                    writeFile(join(outDir, stableFile), code, "utf8"),
                    writeFile(join(outDir, "ts-manifest.json"), manifestJson, "utf8"),
                    writeFile(join(outDir, tsAssets.workerFile), tsAssets.workerCode, "utf8"),
                    writeFile(join(outDir, tsAssets.coreFile), tsAssets.coreJson, "utf8"),
                    writeFile(join(outDir, tsAssets.effectFile), tsAssets.effectJson, "utf8"),
                ]
                if (nightlyCode && nightlyFile && tsAssets.nightly) {
                    writes.push(
                        writeFile(join(outDir, nightlyFile), nightlyCode, "utf8"),
                        writeFile(join(outDir, tsAssets.nightly.coreFile), tsAssets.nightly.coreJson, "utf8"),
                        writeFile(join(outDir, tsAssets.nightly.effectFile), tsAssets.nightly.effectJson, "utf8"),
                    )
                }
                await Promise.all(writes)
                // Inject modulepreload hints for Playground's critical island chunks so mobile browsers
                // fetch them in parallel instead of discovering CodeMirror and React after hydration starts
                const htmlPath = join(outDir, "index.html")
                const astroDir = join(fileURLToPath(dir), "_astro")
                try {
                    let html = await readFile(htmlPath, "utf8")
                    const astroFiles = await readdir(astroDir)
                    const wanted = [
                        /^Playground\.[^.]+\.js$/,
                        /^client\.[^.]+\.js$/,
                        /^react-shared\.[^.]+\.js$/,
                        /^rolldown-runtime\.[^.]+\.js$/,
                        /^preload-helper\.[^.]+\.js$/,
                        /^starter-data\.[^.]+\.js$/,
                    ]
                    const existing = new Set(
                        [...html.matchAll(/<link\b[^>]*rel="modulepreload"[^>]*href="([^"]+)"/gi)].map((m) => m[1]),
                    )
                    const tags = wanted
                        .map((pattern) => astroFiles.find((file) => pattern.test(file)))
                        .filter(Boolean)
                        .map((file) => `/_astro/${file}`)
                        .filter((href) => !existing.has(href))
                        .map((href) => `<link rel="modulepreload" href="${href}">`)
                        .join("")
                    if (tags) {
                        html = html.replace("</head>", `${tags}</head>`)
                        await writeFile(htmlPath, html, "utf8")
                    }
                } catch {
                    // Skip preload injection when index.html or _astro is absent in partial builds
                }
            },
        },
    }
}
