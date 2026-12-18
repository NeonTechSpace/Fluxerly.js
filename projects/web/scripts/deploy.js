import { spawn } from "node:child_process"
import { appendFile, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL, fileURLToPath } from "node:url"
import { checkedSearchFiles, publicReadbackIssue } from "./public-readback.js"
import { siteOrigin } from "../src/lib/site-address.mjs"

// The website's one public address, served by the Cloudflare Worker with Static Assets
export { siteOrigin }
const workerNamePattern = /^[a-z0-9][a-z0-9-]*$/
const hex32 = /^[a-f0-9]{32}$/

export function siteSettings(env) {
    const account = env.CLOUDFLARE_ACCOUNT_ID
    const worker = env.CLOUDFLARE_WORKER
    const kvNamespaceId = env.CLOUDFLARE_KV_NPM_DOWNLOADS_ID
    const token = env.CLOUDFLARE_API_TOKEN
    if (!hex32.test(account ?? "") || !workerNamePattern.test(worker ?? "") || !hex32.test(kvNamespaceId ?? "") || !token)
        throw new Error("Configure the Cloudflare account, Worker name, KV namespace ID and API token")
    return { account, worker, kvNamespaceId, token, origin: siteOrigin }
}

const webRoot = fileURLToPath(new URL("../", import.meta.url))
const deploymentId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const noindex = (value) => /(?:^|[\s,:])noindex(?:$|[\s,])/i.test(value ?? "")
const elapsed = (milliseconds) => `${Math.max(0, Math.floor(milliseconds / 1_000))}s`

// Count the checked local files, not bytes sent over the network or Wrangler's upload payload
export async function measureLocalArtifact(root, io = {}) {
    const list = io.readdir ?? readdir
    const inspect = io.lstat ?? lstat
    let fileCount = 0
    let totalBytes = 0
    let largestFileBytes = 0
    async function walk(directory) {
        for (const name of await list(directory)) {
            if (typeof name !== "string" || !name || name === "." || name === ".." || /[\\/]/.test(name))
                throw new Error("The local site artifact inventory is invalid")
            const entry = await inspect(join(directory, name))
            if (entry.isDirectory()) {
                await walk(join(directory, name))
            } else if (entry.isFile() && Number.isSafeInteger(entry.size) && entry.size >= 0 &&
                Number.isSafeInteger(totalBytes + entry.size)) {
                fileCount++
                totalBytes += entry.size
                largestFileBytes = Math.max(largestFileBytes, entry.size)
            } else {
                throw new Error("The local site artifact inventory contains an unsupported entry")
            }
        }
    }
    try { await walk(root) } catch { throw new Error("The local site artifact inventory is unavailable or unsafe") }
    return { fileCount, totalBytes, largestFileBytes }
}

export function runSilentProcess(file, args, options, io = {}) {
    const start = io.spawn ?? spawn
    const now = io.now ?? Date.now
    const schedule = io.setTimeout ?? setTimeout
    const cancel = io.clearTimeout ?? clearTimeout
    const repeat = io.setInterval ?? setInterval
    const cancelRepeat = io.clearInterval ?? clearInterval
    const progress = io.progress ?? (() => {})
    const { timeout, progressEvery = 30_000, killGrace = 5_000, ...spawnOptions } = options
    return new Promise((resolve) => {
        let child
        try {
            child = start(file, args, { ...spawnOptions, stdio: "ignore" })
        } catch {
            resolve({ status: "spawn-error", timedOut: false })
            return
        }
        const started = now()
        let settled = false
        let timedOut = false
        let hadError = false
        let forceKill
        const heartbeat = repeat(
            () => progress(
                timedOut
                    ? `Waiting for Wrangler child cleanup (${elapsed(now() - started)} elapsed)`
                    : `Wrangler upload is still running (${elapsed(now() - started)} elapsed)`,
            ),
            progressEvery,
        )
        let deadline
        const settle = (code, signal) => {
            if (settled) return
            settled = true
            cancelRepeat(heartbeat)
            cancel(deadline)
            if (forceKill) cancel(forceKill)
            resolve({ status: timedOut ? "timed-out" : hadError ? "spawn-error" : "exited", timedOut, code, signal })
        }
        child.on("error", () => { hadError = true })
        child.once("close", (code, signal) => settle(code, signal))
        deadline = schedule(() => {
            if (settled) return
            timedOut = true
            progress(`Wrangler upload timed out (${elapsed(now() - started)} elapsed). Stopping the child process`)
            forceKill = schedule(() => {
                if (settled) return
                progress(`Wrangler child is still stopping (${elapsed(now() - started)} elapsed). Forcing cleanup`)
                try { child.kill("SIGKILL") } catch { /* Wait for the child close boundary */ }
            }, killGrace)
            try { child.kill("SIGTERM") } catch { /* Wait for the child close boundary */ }
        }, timeout)
    })
}

export function deploymentOrigin(worker, subdomain, versionId) {
    if (!workerNamePattern.test(worker ?? "") || !workerNamePattern.test(subdomain ?? "") || !deploymentId.test(versionId ?? ""))
        throw new Error("The uploaded deployment URL is not verified")
    const expectedHost = `${versionId.slice(0, 8).toLowerCase()}-${worker}.${subdomain}.workers.dev`
    let url
    try { url = new URL(`https://${expectedHost}`) } catch { throw new Error("The uploaded deployment URL is not verified") }
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        url.pathname !== "/" || url.search || url.hash || url.hostname !== expectedHost)
        throw new Error("The uploaded deployment URL is not verified")
    return url.origin
}

async function upload(settings, source, progress) {
    const require = createRequire(import.meta.url)
    const manifestPath = require.resolve("wrangler/package.json")
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin.wrangler
    const temporary = await mkdtemp(join(tmpdir(), "fluxerly-deploy-"))
    if (dirname(temporary) !== resolve(tmpdir())) throw new Error("Unexpected temporary deploy directory")
    const output = join(temporary, "output.ndjson")
    const configPath = join(temporary, "wrangler.json")
    try {
        const baseConfig = JSON.parse(await readFile(join(webRoot, "wrangler.jsonc"), "utf8"))
        const deployConfig = {
            ...baseConfig,
            name: settings.worker,
            main: join(webRoot, baseConfig.main),
            workers_dev: false,
            preview_urls: true,
            assets: {
                ...baseConfig.assets,
                directory: join(webRoot, baseConfig.assets.directory),
            },
            kv_namespaces: [{ binding: "NPM_DOWNLOADS", id: settings.kvNamespaceId }],
            routes: [{ pattern: new URL(settings.origin).hostname, custom_domain: true }],
        }
        await writeFile(configPath, JSON.stringify(deployConfig, null, 2))
        // Keep provider output and exception details out of CI logs, including on failure
        await runSilentProcess(
            process.execPath,
            [
                join(dirname(manifestPath), bin),
                "deploy",
                "--config",
                configPath,
                "--tag",
                source,
                "--message",
                `Deploy ${source.slice(0, 12)}`,
            ],
            {
                cwd: webRoot,
                timeout: 300_000,
                windowsHide: true,
                env: {
                    ...process.env,
                    CLOUDFLARE_ACCOUNT_ID: settings.account,
                    CLOUDFLARE_API_TOKEN: settings.token,
                    WRANGLER_OUTPUT_FILE_PATH: output,
                    WRANGLER_SEND_METRICS: "false",
                },
            },
            { progress },
        )
        let record
        try {
            record = (await readFile(output, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line))
                .find((item) => item.type === "deploy" && item.version === 1)
        } catch {
            /* No recorded identity means the upload outcome is unknown */
        }
        if (record?.worker_name !== settings.worker || !deploymentId.test(record?.version_id ?? "")) {
            throw new Error(
                "Upload outcome is unknown. Reconcile this Worker in Cloudflare before another upload",
            )
        }
        return record.version_id
    } finally {
        await rm(temporary, { recursive: true, force: true })
    }
}

class ReadUnavailable extends Error {}

export async function deploySite(env = process.env, io = {}) {
    const settings = siteSettings(env)
    const source = env.DOCS_SOURCE_COMMIT
    if (!/^[a-f0-9]{40}$/.test(source ?? "")) throw new Error("A verified source commit is required")
    const read = io.readFile ?? readFile
    const list = io.readdir ?? readdir
    const inspect = io.lstat ?? lstat
    const request = io.fetch ?? fetch
    const publish = io.upload ?? upload
    const now = io.now ?? Date.now
    const sleep = io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    const progress = io.progress ?? (() => {})
    const localStarted = now()
    progress("Checking the local site artifact")
    let marker, headers
    try {
        marker = JSON.parse(await read(join(webRoot, "dist/deployment.json"), "utf8"))
        headers = await read(join(webRoot, "dist/_headers"), "utf8")
    } catch {
        throw new Error("Build the checked site and record its source marker before upload")
    }
    if (marker?.sourceCommit !== source) throw new Error("The local source marker does not match the checked source")
    if (/^\/\*\s*\r?\n(?:[ \t]+[^\r\n]*\r?\n?)*?[ \t]+x-robots-tag\s*:[^\r\n]*noindex/im.test(headers))
        throw new Error("The site must not ask search engines to skip every page")
    let docsEntries
    try {
        docsEntries = await list(join(webRoot, "dist/docs"))
    } catch {
        throw new Error("The built public documentation inventory is unavailable")
    }
    // /docs/latest/ is a redirect, so the build holds no page there. The build also has its sitemap, redirects and 404 page
    if (!Array.isArray(docsEntries) || docsEntries.length === 0 || docsEntries.includes("latest"))
        throw new Error("The upload requires published documentation")
    let sitemap, robots
    try {
        sitemap = await read(join(webRoot, "dist/sitemap.xml"), "utf8")
        robots = await read(join(webRoot, "dist/robots.txt"), "utf8")
        await read(join(webRoot, "dist/_redirects"), "utf8")
        await read(join(webRoot, "dist/404.html"), "utf8")
    } catch {
        throw new Error("The upload requires the public build's sitemap, robots.txt, redirects and 404 page")
    }
    const expected = checkedSearchFiles(settings.origin, sitemap, robots)
    // Retry an incomplete rollout without fetching the same successful pages on every attempt
    const pending = new Set(["/sitemap.xml", "/robots.txt", ...expected.pages.keys()])
    const artifact = await measureLocalArtifact(join(webRoot, "dist"), { readdir: list, lstat: inspect })
    progress(`Local site artifact: ${artifact.fileCount} files, ${artifact.totalBytes} bytes ` +
        `(largest file ${artifact.largestFileBytes} bytes). Local preflight took ${elapsed(now() - localStarted)}`)
    const accountBase = `https://api.cloudflare.com/client/v4/accounts/${settings.account}`
    const siteHostname = new URL(settings.origin).hostname
    async function get(url, authenticated, timeout, redirect = "error") {
        let response
        try {
            response = await request(url, {
                headers: authenticated ? { Authorization: `Bearer ${settings.token}` } : {},
                signal: AbortSignal.timeout(timeout),
                redirect,
                cache: "no-store",
            })
        } catch {
            throw new ReadUnavailable("Cloudflare read is unavailable")
        }
        if ([408, 429].includes(response.status) || response.status >= 500) {
            const error = new ReadUnavailable(`Cloudflare readback failed with HTTP ${response.status}`)
            const retryAfter = response.headers.get("retry-after")
            error.retryAfter =
                retryAfter == null
                    ? 0
                    : /^\d+$/.test(retryAfter)
                      ? Number(retryAfter) * 1_000
                      : Math.max(0, Date.parse(retryAfter) - now())
            await discard(response)
            throw error
        }
        return response
    }
    async function discard(response) {
        try {
            await response.body?.cancel()
        } catch {
            throw new ReadUnavailable("Cloudflare response cleanup failed")
        }
    }
    async function api(path, timeout = 30_000) {
        const response = await get(accountBase + path, true, timeout)
        if (!response.ok) {
            await discard(response)
            throw new Error(`Cloudflare readback failed with HTTP ${response.status}`)
        }
        let data
        try {
            data = await response.json()
        } catch {
            throw new ReadUnavailable("Cloudflare readback returned invalid JSON")
        }
        if (data?.success !== true || data.result === undefined || data.result === null)
            throw new Error("Cloudflare rejected the readback")
        return data.result
    }
    async function verifyContent(origin, timeout) {
        const customDomain = origin === settings.origin
        let result = "verified"
        // A challenge on one resource (for example the download counter) says nothing about the others
        function challenged(response, path) {
            if (response.headers.get("cf-mitigated") !== "challenge") return false
            if (!customDomain) throw new Error(`The readback for ${path} is not publicly accessible`)
            progress(`Cloudflare challenged the public check for ${path}`)
            result = "challenged"
            return true
        }
        // /docs/latest/ is a redirect to /docs/, which must be open to search engines
        const entrance = await get(`${origin}/docs/latest/`, false, timeout(), "manual")
        await discard(entrance)
        if (!challenged(entrance, "/docs/latest/")) {
            if ([401, 403].includes(entrance.status)) throw new Error("The documentation readback is not publicly accessible")
            if (entrance.status !== 302 || entrance.headers.get("location") !== "/docs/") return null
        }

        const downloads = await get(`${origin}/api/npm-downloads`, false, timeout())
        await discard(downloads)
        if (!challenged(downloads, "/api/npm-downloads")) {
            if ([401, 403].includes(downloads.status)) throw new Error("The download counter endpoint is not publicly accessible")
            if (downloads.status !== 200 || !noindex(downloads.headers.get("x-robots-tag")) ||
                !/^application\/json(?:;|$)/i.test(downloads.headers.get("content-type") ?? "")) return null
        }

        const response = await get(`${origin}/deployment.json`, false, timeout())
        if (response.headers.get("cf-mitigated") === "challenge") {
            await discard(response)
            challenged(response, "/deployment.json")
        } else if ([401, 403].includes(response.status)) {
            await discard(response)
            throw new Error("The site's source marker is not publicly accessible")
        } else {
            if (!response.ok) { await discard(response); return null }
            let served
            try { served = await response.json() } catch { return null }
            if (served?.sourceCommit !== source) return null
        }

        // Check search eligibility only on the custom domain. Cloudflare marks the preview noindex
        for (const path of customDomain ? pending : ["/docs/"]) {
            if (now() >= deadline) return null
            let route
            try {
                route = await get(origin + path, false, timeout())
                if (challenged(route, path)) continue
                if ([401, 403].includes(route.status))
                    throw new Error(`The readback for ${path} is not publicly accessible`)
                if (customDomain) {
                    const issue = await publicReadbackIssue(path, route, expected)
                    if (issue) {
                        progress(`Public check failed for ${path}. ${issue}`)
                        return null
                    }
                    pending.delete(path)
                } else if (route.status !== 200 || !/^text\/html(?:;|$)/i.test(route.headers.get("content-type") ?? "")) {
                    return null
                }
            } catch (error) {
                if (customDomain && error instanceof ReadUnavailable) progress(`Public check failed for ${path}. ${error.message}`)
                throw error
            } finally {
                if (route && !route.bodyUsed) await discard(route)
            }
        }
        return result
    }
    const targetStarted = now()
    progress("Verifying the Cloudflare Workers target")
    const subdomainInfo = await api("/workers/subdomain")
    const subdomain = subdomainInfo?.subdomain
    if (!workerNamePattern.test(subdomain ?? ""))
        throw new Error("Cloudflare Workers subdomain was not verified")
    const domainsBefore = await api("/workers/domains")
    if (!Array.isArray(domainsBefore))
        throw new Error("Cloudflare Workers custom domains were not verified")
    const conflictingDomain = domainsBefore.find((domain) => domain?.hostname === siteHostname && domain?.service !== settings.worker)
    if (conflictingDomain)
        throw new Error("The site's public hostname is attached to a different Cloudflare Worker")
    progress(`Cloudflare Workers target verified in ${elapsed(now() - targetStarted)}`)

    // Never rerun Wrangler after an uncertain acknowledgement
    const wranglerStarted = now()
    progress("Uploading the checked site artifact with Wrangler")
    let id
    try { id = await publish(settings, source, progress) } catch {
        throw new Error("Upload outcome is unknown. Reconcile this Worker in Cloudflare before another upload")
    }
    if (!deploymentId.test(id ?? ""))
        throw new Error("Upload identity is unknown. Reconcile Cloudflare before another upload")
    progress(`Wrangler completed in ${elapsed(now() - wranglerStarted)} (not a network transfer measurement)`)
    progress("Upload acknowledged. Verifying the exact Worker version")
    const deploymentUrl = deploymentOrigin(settings.worker, subdomain, id)
    const readbackStarted = now()
    const deadline = now() + 120_000
    for (let attempt = 0; attempt < 24 && now() < deadline; attempt++) {
        let delay = 5_000
        const timeout = () => Math.max(1, Math.min(10_000, Math.ceil(deadline - now())))
        try {
            const deploymentList = await api(`/workers/scripts/${settings.worker}/deployments`, timeout())
            const latest = Array.isArray(deploymentList?.deployments) ? deploymentList.deployments[0] : null
            const active = Array.isArray(latest?.versions) &&
                latest.versions.length === 1 &&
                latest.versions[0]?.version_id === id &&
                latest.versions[0]?.percentage === 100
            if (active) {
                const domains = await api("/workers/domains", timeout())
                const attached = Array.isArray(domains) &&
                    domains.some((domain) => domain?.hostname === siteHostname && domain?.service === settings.worker)
                if (attached && await verifyContent(deploymentUrl, timeout) === "verified") {
                    const customDomainStatus = await verifyContent(settings.origin, timeout)
                    if (customDomainStatus && now() < deadline) {
                        progress(`Site readback verified in ${elapsed(now() - readbackStarted)}`)
                        return { origin: settings.origin, deploymentId: id, sourceCommit: source, deploymentUrl, customDomainStatus }
                    }
                }
            }
        } catch (error) {
            if (!(error instanceof ReadUnavailable)) throw error
            if (Number.isFinite(error.retryAfter)) delay = Math.max(delay, error.retryAfter)
        }
        if (attempt < 23 && now() < deadline) {
            progress(`Waiting for Site readback (${elapsed(now() - readbackStarted)} elapsed)`)
            await sleep(Math.min(delay, deadline - now()))
        }
    }
    throw new Error(
        `Site readback did not converge for deployment ${id}. Reconcile its status and custom-domain routing before another upload`,
    )
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const result = await deploySite(process.env, { progress: (message) => console.log(message) })
        if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
            `deployment_url=${result.deploymentUrl}\ncustom_domain_status=${result.customDomainStatus}\n`)
        console.log(`Verified exact deployment at ${result.deploymentUrl}`)
        if (result.customDomainStatus === "challenged")
            console.warn("::warning::The exact deployment is verified, but Cloudflare bot protection challenged the custom-domain check. Custom-domain content and public access are not verified by this run. No security setting was changed")
        else console.log(`Verified custom-domain content at ${result.origin}`)
    } catch (error) {
        console.error(
            error instanceof ReadUnavailable
                ? "Cloudflare preflight is unavailable. No upload was started"
                : error.message,
        )
        process.exitCode = 1
    }
}
