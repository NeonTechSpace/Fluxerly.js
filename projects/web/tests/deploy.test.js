import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import {
    deploymentOrigin,
    deploySite,
    measureLocalArtifact,
    siteSettings,
    runSilentProcess,
} from "../scripts/deploy.js"

const siteOrigin = "https://fluxerly.neontechspace.com"
const pages = ["/", "/docs/", "/playground/", "/docs/glossary/", "/docs/history-and-cache/", "/docs/starter-lifetime/", "/commands/", "/docs/commands/"]
const sitemap = `<urlset>${pages.map((path) => {
    const date = path === "/docs/commands/" ? "<lastmod>2026-11-30</lastmod>" : ""
    return `<url><loc>${siteOrigin}${path}</loc>${date}</url>`
}).join("")}</urlset>`
const robots = `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${siteOrigin}/sitemap.xml`
const canonical = (path) => `<link rel="canonical" href="${siteOrigin}${path}">`
const article = (dateModified, datePublished) =>
    `<script type="application/ld+json">${JSON.stringify({ "@graph": [{ "@type": "TechArticle", dateModified, datePublished }] })}</script>`
const html = (head, headers = {}, status = 200) =>
    new Response(`<html><head>${head}</head><body></body></html>`, { status, headers: { "content-type": "text/html", ...headers } })
const xml = (body) => new Response(body, { headers: { "content-type": "application/xml; charset=utf-8" } })
const source = "a".repeat(40)
const id = "11111111-1111-1111-1111-111111111111"
const subdomain = "test-account"
const env = {
    CLOUDFLARE_ACCOUNT_ID: "1".repeat(32),
    CLOUDFLARE_API_TOKEN: "test-only-secret",
    CLOUDFLARE_WORKER: "test-docs",
    CLOUDFLARE_KV_NPM_DOWNLOADS_ID: "2".repeat(32),
    DOCS_SOURCE_COMMIT: source,
}
const deploymentUrl = `https://11111111-test-docs.${subdomain}.workers.dev`
const activeDeployment = {
    id: "deploy-uuid",
    versions: [{ version_id: id, percentage: 100 }],
}
const attachedDomain = {
    id: "domain-uuid",
    hostname: "fluxerly.neontechspace.com",
    service: "test-docs",
}
const json = (result, status = 200, headers = {}) => new Response(JSON.stringify(result), { status, headers })

function fixture(options = {}) {
    const calls = []
    let clock = 0
    let reads = 0
    let docsListed = false
    let uploaded = false
    const io = {
        now: () => clock,
        sleep: async (ms) => {
            calls.push(["sleep", ms])
            clock += ms
        },
        readFile: async (path) => {
            calls.push(["file", path])
            if (path.endsWith("deployment.json")) return JSON.stringify(options.localMarker ?? { sourceCommit: source })
            if (path.endsWith("sitemap.xml")) return options.sitemap ?? sitemap
            if (path.endsWith("robots.txt")) return options.robots ?? robots
            if (path.endsWith("404.html")) {
                if (options.missing404) throw new Error("ENOENT")
                return "<html>404</html>"
            }
            return options.headers ?? "/*\n  X-Content-Type-Options: nosniff\n"
        },
        readdir: async (path) => {
            calls.push(["directory", path])
            if (/[\\/]dist[\\/]docs$/.test(path)) {
                if (!docsListed) clock += options.localMs ?? 0
                docsListed = true
                return options.docsEntries ?? ["commands", "nightly"]
            }
            if (/[\\/]dist$/.test(path)) return ["deployment.json", "_headers", "docs"]
            return ["index.html"]
        },
        lstat: async (path) => {
            calls.push(["stat", path])
            const directory = /[\\/](?:docs|1000\.0\.0|nightly)$/.test(path)
            const size = path.endsWith("deployment.json") ? 100 : path.endsWith("_headers") ? 20 : 30
            return { size, isDirectory: () => directory, isFile: () => !directory }
        },
        upload: async (settings, commit) => {
            calls.push(["upload", settings.worker, settings.account, settings.kvNamespaceId, commit])
            clock += options.wranglerMs ?? 0
            uploaded = true
            if (options.uploadError) throw options.uploadError
            return options.uploadId ?? id
        },
        fetch: async (url, init) => {
            calls.push(["fetch", url, init])
            if (url.endsWith("/workers/subdomain")) {
                clock += options.targetMs ?? 0
                return json({ success: true, result: options.subdomainResult ?? { subdomain } }, options.preflightStatus ?? 200)
            }
            if (url.endsWith("/workers/domains")) {
                if (!uploaded) {
                    return json({ success: true, result: options.domainsBefore ?? [attachedDomain] }, options.domainsPreflightStatus ?? 200)
                }
                const list = typeof options.domainsAfter === "function" ? options.domainsAfter(reads) : (options.domainsAfter ?? [attachedDomain])
                return json({ success: true, result: list })
            }
            if (url.includes("/deployments")) {
                reads++
                clock += options.readbackMs ?? 0
                if (options.readError && reads === 1) throw new Error(env.CLOUDFLARE_API_TOKEN)
                if (options.readStatus && reads === 1) return json({}, options.readStatus, options.readHeaders)
                const deployments = options.deployments?.(reads) ?? [activeDeployment]
                return json({ success: true, result: { deployments } })
            }
            const custom = url.startsWith(siteOrigin)
            const challenge = (custom ? options.customChallenge : options.deploymentChallenge) ? { "cf-mitigated": "challenge" } : {}
            if (url.endsWith("/docs/latest/"))
                return new Response(null, {
                    status: options.latestStatus ?? 302,
                    headers: { location: options.latestLocation ?? "/docs/", ...challenge },
                })
            const path = new URL(url).pathname
            const override = custom && options.publicResponse?.(path, reads)
            if (override) return override
            if (path === "/sitemap.xml") return xml(sitemap)
            if (path === "/robots.txt") return new Response(robots)
            if (pages.includes(path)) {
                const header = custom ? options.routeHeader : options.deploymentRouteHeader
                const dates = path === "/docs/commands/" ? article("2026-11-30", "2026-10-12") : article()
                return html(canonical(path) + (path.startsWith("/docs/") && path !== "/docs/" ? dates : ""), {
                    ...(header ? { "x-robots-tag": header } : {}),
                    "content-type": options.routeContentType ?? "text/html; charset=utf-8",
                    ...challenge,
                }, custom ? options.customRouteStatus : options.routeStatus)
            }
            if (url.endsWith("/api/npm-downloads"))
                return json({ package: "@neontechspace/fluxerly", days: [] },
                    (custom ? options.customDownloadsStatus : options.downloadsStatus) ?? 200,
                    {
                        "content-type": options.downloadsContentType ?? "application/json",
                        ...(options.downloadsRobots === null ? {} : { "x-robots-tag": options.downloadsRobots ?? "noindex" }),
                        ...challenge,
                    })
            return json(options.servedMarker?.(reads) ?? { sourceCommit: source },
                (custom ? options.customMarkerStatus : options.markerStatus) ?? 200,
                custom && options.customMarkerChallenge ? { "cf-mitigated": "challenge" } : {})
        },
    }
    return { io, calls, reads: () => reads }
}

test("Local artifact metrics count regular files without exposing names or following symlinks", async () => {
    const names = {
        root: ["safe.html", "nested"],
        "root/nested": ["secret-token-like-name.js"],
    }
    const stats = {
        "root/safe.html": { size: 12, isDirectory: () => false, isFile: () => true },
        "root/nested": { size: 0, isDirectory: () => true, isFile: () => false },
        "root/nested/secret-token-like-name.js": { size: 34, isDirectory: () => false, isFile: () => true },
    }
    const io = {
        readdir: async (path) => names[path.replaceAll("\\", "/")],
        lstat: async (path) => stats[path.replaceAll("\\", "/")],
    }
    assert.deepEqual(await measureLocalArtifact("root", io), { fileCount: 2, totalBytes: 46, largestFileBytes: 34 })
    stats["root/nested/secret-token-like-name.js"] = { size: 34, isDirectory: () => false, isFile: () => false }
    await assert.rejects(measureLocalArtifact("root", io), (error) =>
        !error.message.includes("secret-token-like-name") && /unsafe/.test(error.message))
})

test("Settings reject unsafe configuration without exposing tokens", () => {
    for (const patch of [
        { CLOUDFLARE_ACCOUNT_ID: "invalid" },
        { CLOUDFLARE_API_TOKEN: "" },
        { CLOUDFLARE_WORKER: "Invalid worker" },
        { CLOUDFLARE_KV_NPM_DOWNLOADS_ID: "not-hex" },
    ]) {
        assert.throws(() => siteSettings({ ...env, ...patch }), (error) =>
            /Configure the Cloudflare/.test(error.message) && !error.message.includes(env.CLOUDFLARE_API_TOKEN))
    }
    assert.equal(siteSettings(env).worker, "test-docs")
    assert.equal(siteSettings(env).kvNamespaceId, "2".repeat(32))
    assert.equal(siteSettings(env).origin, siteOrigin)
})

test("Local source identity, 404 page and a site open to search engines are verified before provider reads or upload", async () => {
    for (const options of [
        { localMarker: { sourceCommit: "b".repeat(40) } },
        { headers: "/*\n  X-Robots-Tag: noindex\n" },
        { headers: "/*\n  X-Content-Type-Options: nosniff\n  X-Robots-Tag: noindex, nofollow\n" },
        { missing404: true },
    ]) {
        const { io, calls } = fixture(options)
        await assert.rejects(deploySite(env, io), /source|search engines|404 page/)
        assert.ok(calls.every(([kind]) => kind === "file" || kind === "directory"))
    }
    const { io, calls } = fixture()
    await assert.rejects(deploySite({ ...env, DOCS_SOURCE_COMMIT: "main" }, io), /source commit/)
    assert.equal(calls.length, 0)
})

test("Upload rejects a generated latest copy and empty output before provider reads", async () => {
    for (const docsEntries of [["commands", "latest"], []]) {
        const { io, calls } = fixture({ docsEntries })
        await assert.rejects(deploySite(env, io), /published documentation/)
        assert.ok(calls.every(([kind]) => kind === "file" || kind === "directory"))
    }
})

test("A missing guide, invalid sitemap or blocked crawl stops the upload before provider reads", async () => {
    for (const options of [
        { sitemap: sitemap.replace("/docs/glossary/", "/docs/nightly/glossary/") },
        { sitemap: sitemap.replace("</urlset>", "<url><loc>https://other.invalid/</loc></url></urlset>") },
        { sitemap: sitemap.replace("/commands/", "/commands/?query=x") },
        { sitemap: `<html>${sitemap}</html>` },
        { robots: robots.replace("/api/", "/") },
    ]) {
        const { io, calls } = fixture(options)
        await assert.rejects(deploySite(env, io), /sitemap|robots\.txt/)
        assert.ok(calls.every(([kind]) => kind !== "upload" && kind !== "fetch"))
    }
})

test("Workers subdomain and custom-domain ownership mismatches fail before upload", async () => {
    const cases = [
        [{ subdomainResult: { subdomain: "" } }, /Workers subdomain/],
        [{ subdomainResult: { subdomain: "bad.domain" } }, /Workers subdomain/],
        [{ domainsBefore: "not-array" }, /custom domains/],
        [{ domainsBefore: [{ ...attachedDomain, service: "other-worker" }] }, /different Cloudflare Worker/],
    ]
    for (const [options, reason] of cases) {
        const { io, calls } = fixture(options)
        await assert.rejects(deploySite(env, io), reason)
        assert.equal(calls.filter(([kind]) => kind === "upload").length, 0)
    }
    const { io, calls } = fixture({ preflightStatus: 403 })
    await assert.rejects(deploySite(env, io), /HTTP 403/)
    assert.equal(calls.filter(([kind]) => kind === "upload").length, 0)
    const unavailable = fixture()
    unavailable.io.fetch = async () => {
        throw new Error(env.CLOUDFLARE_API_TOKEN)
    }
    await assert.rejects(deploySite(env, unavailable.io), (error) =>
        /read is unavailable/.test(error.message) && !error.message.includes(env.CLOUDFLARE_API_TOKEN))
    assert.equal(unavailable.calls.filter(([kind]) => kind === "upload").length, 0)
})

test("Orchestration uploads once to Workers Static Assets and verifies the exact version and custom domain", async () => {
    const { io, calls } = fixture({ domainsBefore: [] })
    assert.deepEqual(await deploySite(env, io), {
        origin: siteOrigin,
        deploymentId: id,
        sourceCommit: source,
        deploymentUrl,
        customDomainStatus: "verified",
    })
    assert.deepEqual(
        calls.filter(([kind]) => kind === "upload"),
        [["upload", "test-docs", env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_KV_NPM_DOWNLOADS_ID, source]],
    )
    for (const path of [...pages, "/sitemap.xml", "/robots.txt"]) {
        assert.equal(calls.filter(([kind, url]) => kind === "fetch" && url === siteOrigin + path).length, 1)
    }
    for (const [, url, init] of calls.filter(([kind]) => kind === "fetch")) {
        // Only the latest entrance is read as a redirect. Its target and every other read refuse redirects
        assert.equal(init.redirect, url.endsWith("/docs/latest/") ? "manual" : "error")
        assert.equal(init.cache, "no-store")
        assert.ok(init.signal instanceof AbortSignal)
        assert.equal(
            init.headers.Authorization,
            url.startsWith("https://api.cloudflare.com/") ? `Bearer ${env.CLOUDFLARE_API_TOKEN}` : undefined,
        )
    }
})

// Consecutive calls of one kind form a step, so progress can be located against the effects around it
function steps(calls) {
    const result = []
    for (const [kind, value] of calls) {
        if (result.at(-1)?.kind !== kind) result.push({ kind, messages: [] })
        if (kind === "progress") result.at(-1).messages.push(value)
    }
    return result
}
function recordProgress(f) {
    f.io.progress = (message) => f.calls.push(["progress", message])
    return f
}

test("Deployment progress reports each phase before its effects and each readback wait without exposing credentials", async () => {
    const f = recordProgress(fixture({
        deployments: (count) =>
            count === 1 ? [{ id: "old", versions: [{ version_id: "22222222-2222-2222-2222-222222222222", percentage: 100 }] }] : [activeDeployment],
    }))
    await deploySite(env, f.io)
    const sequence = steps(f.calls)
    const kinds = sequence.map((step) => step.kind)
    const firstFetch = kinds.indexOf("fetch")
    const upload = kinds.indexOf("upload")
    assert.equal(kinds[0], "progress")
    assert.equal(kinds[firstFetch - 1], "progress")
    assert.equal(kinds[upload - 1], "progress")
    assert.equal(kinds[upload + 1], "progress")
    assert.equal(kinds.at(-1), "progress")
    const waits = kinds.flatMap((kind, index) => kind === "sleep" ? [sequence[index - 1]] : [])
    assert.equal(waits.length, 1)
    // The single readback wait reports its elapsed time, which is zero on the fixture clock
    for (const wait of waits) assert.match(wait.messages.join("\n"), /\b0s\b/)
    assert.ok(f.calls.every(([kind, message]) => kind !== "progress" || !message.includes(env.CLOUDFLARE_API_TOKEN)))
})

test("Deployment progress reports local artifact size and the elapsed time of each phase", async () => {
    const f = recordProgress(fixture({ localMs: 2_000, targetMs: 3_000, wranglerMs: 105_000, readbackMs: 6_000 }))
    await deploySite(env, f.io)
    const sequence = steps(f.calls)
    const kinds = sequence.map((step) => step.kind)
    const text = (index) => sequence[index].messages.join("\n")
    const firstFetch = kinds.indexOf("fetch")
    const upload = kinds.indexOf("upload")
    // Local files, bytes, largest file and local preflight time, measured before any provider read
    for (const fact of [/\b4\b/, /\b180\b/, /\b100\b/, /\b2s\b/]) assert.match(text(firstFetch - 1), fact)
    assert.match(text(upload - 1), /\b3s\b/)
    assert.match(text(upload + 1), /\b105s\b/)
    assert.match(text(kinds.length - 1), /\b6s\b/)
    assert.ok(f.calls.every(([kind, message]) => kind !== "progress" || !message.includes(env.CLOUDFLARE_API_TOKEN)))
})

test("Silent child progress suppresses output and resolves only after the child closes", async () => {
    const child = new EventEmitter()
    const messages = []
    const secret = env.CLOUDFLARE_API_TOKEN
    let clock = 0
    let heartbeat
    const spawned = []
    const intervals = []
    const timeouts = []
    const cleared = []
    const result = runSilentProcess("node", ["wrangler.js"], {
        env: { CLOUDFLARE_API_TOKEN: secret },
        timeout: 300_000,
    }, {
        spawn: (_file, _args, options) => {
            spawned.push(options)
            return child
        },
        now: () => clock,
        progress: (message) => messages.push(message),
        setInterval: (callback, milliseconds) => {
            intervals.push(milliseconds)
            heartbeat = callback
            return "heartbeat"
        },
        clearInterval: (handle) => cleared.push(handle),
        setTimeout: (_callback, milliseconds) => {
            timeouts.push(milliseconds)
            return "deadline"
        },
        clearTimeout: (handle) => cleared.push(handle),
    })
    clock = 30_000
    heartbeat()
    child.emit("close", 0, null)
    assert.deepEqual(await result, { status: "exited", timedOut: false, code: 0, signal: null })
    assert.deepEqual(spawned.map((options) => options.stdio), ["ignore"])
    assert.deepEqual(intervals, [30_000])
    assert.deepEqual(timeouts, [300_000])
    // One heartbeat reports the elapsed time, then close clears both timers
    assert.equal(messages.length, 1)
    assert.match(messages[0], /\b30s\b/)
    assert.ok(messages.every((message) => !message.includes(secret)))
    assert.deepEqual(new Set(cleared), new Set(["deadline", "heartbeat"]))
    assert.equal(cleared.length, 2)
})

test("Silent child errors are consumed but cannot settle the process before close", async () => {
    const child = new EventEmitter()
    const secret = env.CLOUDFLARE_API_TOKEN
    const messages = []
    let resolved = false
    const result = runSilentProcess("node", [], { timeout: 300_000 }, {
        spawn: () => child,
        setInterval: () => "heartbeat",
        clearInterval: () => {},
        setTimeout: () => "deadline",
        clearTimeout: () => {},
        progress: (message) => messages.push(message),
    }).then((outcome) => {
        resolved = true
        return outcome
    })
    child.emit("error", new Error(secret))
    child.emit("error", new Error(secret))
    await Promise.resolve()
    assert.equal(resolved, false)
    child.emit("close", null, null)
    assert.deepEqual(await result, { status: "spawn-error", timedOut: false, code: null, signal: null })

    const failed = await runSilentProcess("node", [], { timeout: 1 }, {
        spawn: () => { throw new Error(secret) },
        progress: (message) => messages.push(message),
    })
    assert.deepEqual(failed, { status: "spawn-error", timedOut: false })
    assert.ok(messages.every((message) => !message.includes(secret)))
})

test("Silent child timeout escalates termination and awaits close", async () => {
    const child = new EventEmitter()
    const secret = env.CLOUDFLARE_API_TOKEN
    const kills = []
    const messages = []
    let clock = 0
    let heartbeat
    let deadline
    let forceKill
    let resolved = false
    child.kill = (signal) => {
        kills.push(signal)
        return true
    }
    const result = runSilentProcess("node", [], { timeout: 1, killGrace: 5 }, {
        spawn: () => child,
        now: () => clock,
        setInterval: (callback) => {
            heartbeat = callback
            return "heartbeat"
        },
        clearInterval: () => {},
        setTimeout: (callback, milliseconds) => {
            if (milliseconds === 1) deadline = callback
            if (milliseconds === 5) forceKill = callback
            return milliseconds
        },
        clearTimeout: () => {},
        progress: (message) => messages.push(message),
    }).then((outcome) => {
        resolved = true
        return outcome
    })
    heartbeat()
    const running = messages.at(-1)
    clock = 1
    deadline()
    await Promise.resolve()
    assert.equal(resolved, false)
    assert.deepEqual(kills, ["SIGTERM"])
    clock = 2
    heartbeat()
    const cleanup = messages.at(-1)
    clock = 6
    forceKill()
    await Promise.resolve()
    assert.equal(resolved, false)
    assert.deepEqual(kills, ["SIGTERM", "SIGKILL"])
    child.emit("close", null, "SIGKILL")
    assert.deepEqual(await result, { status: "timed-out", timedOut: true, code: null, signal: "SIGKILL" })
    // Both heartbeats, the timeout and the forced kill each report progress
    assert.equal(messages.length, 4)
    assert.ok(messages.every((message) => !message.includes(secret)))
    // A heartbeat after the timeout reports cleanup instead of repeating the running report
    const template = (message) => message.replace(/\d+/g, "")
    assert.notEqual(template(cleanup), template(running))
})

test("Deployment readback trusts only the verified Worker version preview origin", () => {
    assert.equal(deploymentOrigin("test-docs", subdomain, id), deploymentUrl)
    for (const [worker, sub, version] of [
        ["bad.worker", subdomain, id],
        ["test-docs", "bad.sub", id],
        ["test-docs", subdomain, "not-a-uuid"],
        ["", subdomain, id],
        ["test-docs", "", id],
    ]) {
        assert.throws(() => deploymentOrigin(worker, sub, version), /not verified/)
    }
})

test("A positively identified custom-domain challenge does not invalidate verified deployment content", async () => {
    for (const options of [
        { customRouteStatus: 403, customChallenge: true },
        { customMarkerStatus: 403, customMarkerChallenge: true },
        { publicResponse: (path) => path === "/sitemap.xml" && html("", { "cf-mitigated": "challenge" }) },
        { publicResponse: (path) => path === "/playground/" && html("", { "cf-mitigated": "challenge" }, 403) },
    ]) {
        const { io, calls } = fixture(options)
        const result = await deploySite(env, io)
        assert.equal(result.customDomainStatus, "challenged")
        assert.equal(result.deploymentUrl, deploymentUrl)
        assert.equal(result.sourceCommit, source)
        const urls = calls.filter(([kind]) => kind === "fetch").map(([, url]) => url)
        assert.ok(urls.indexOf(`${deploymentUrl}/deployment.json`) < urls.indexOf(`${siteOrigin}/docs/latest/`))
        assert.equal(calls.filter(([kind]) => kind === "upload").length, 1)
    }
    for (const options of [{ customRouteStatus: 403 }, { customMarkerStatus: 401 }, { routeStatus: 403, deploymentChallenge: true }, { downloadsStatus: 403 }]) {
        await assert.rejects(deploySite(env, fixture(options).io), /not publicly accessible/)
    }
    const stale = fixture({ customChallenge: true, servedMarker: () => ({ sourceCommit: "b".repeat(40) }) })
    await assert.rejects(deploySite(env, stale.io), /did not converge/)
    assert.ok(stale.calls.every(([kind, url]) => kind !== "fetch" || !url.startsWith(siteOrigin)))
})

test("A challenged counter or page cannot hide a public indexing failure on another route", async () => {
    for (const blockedPath of ["/api/npm-downloads", "/docs/"]) {
        const { io, calls } = fixture({
            publicResponse(path) {
                if (path === blockedPath) return html("", { "cf-mitigated": "challenge" }, 403)
                if (path === "/playground/") return html(canonical(path), { "x-robots-tag": "noindex" })
            },
        })
        await assert.rejects(deploySite(env, io), /did not converge/)
        assert.ok(calls.some(([kind, url]) => kind === "fetch" && url === siteOrigin + "/playground/"))
        assert.equal(calls.filter(([kind]) => kind === "upload").length, 1)
    }
})

test("A known article modification date does not require guessing a publication date", async () => {
    const { io } = fixture({
        publicResponse: (path) => path === "/docs/commands/" && html(canonical(path) + article("2026-11-30")),
    })
    await deploySite(env, io)
})

test("Public route checks reject access errors, challenge HTML, wrong canonicals and search restrictions", async () => {
    for (const [path, respond] of [
        ["/", () => html(canonical("/"), {}, 404)],
        ["/playground/", (path) => html(canonical(path), {}, 503)],
        ["/docs/history-and-cache/", (path) => html(canonical(path), { location: "/" }, 302)],
        ["/docs/", () => html("<title>Just a moment</title>")],
        ["/docs/", () => html(`<!-- ${canonical("/docs/")} -->`)],
        ["/playground/", () => html(canonical("/"))],
        ["/playground/", (path) => html(canonical(path) + canonical(path))],
        ["/commands/", (path) => html(canonical(path), { "x-robots-tag": "noindex" })],
        ["/docs/commands/", (path) => html(canonical(path))],
        ["/docs/commands/", (path) => html(canonical(path) + article())],
        ["/docs/commands/", (path) => html(canonical(path) + article("2026-11-30", "unknown"))],
        ["/docs/commands/", (path) => html(canonical(path) + article("2026-11-30", "2026-02-31"))],
        ["/docs/commands/", (path) => html(canonical(path) + article("2026-12-15", "2026-12-15"))],
        ["/docs/commands/", (path) => html(canonical(path) + article("2026-11-30", "2026-12-15"))],
        ["/docs/glossary/", (path) => html(canonical(path) + article("2026-11-30", "2026-11-30"))],
        ["/docs/history-and-cache/", (path) => html(canonical(path), { link: '</>; rel="canonical"' })],
        ["/docs/glossary/", (path) => html(canonical(path) + "<meta content='follow, NOINDEX' name='robots'>")],
        ["/docs/glossary/", (path) => html(canonical(path) + "<meta name=googlebot content=none>")],
        ["/docs/starter-lifetime/", (path) => html(canonical(path), { "x-robots-tag": "bingbot: nofollow" })],
        ["/docs/starter-lifetime/", (path) => html(canonical(path), { "content-type": "text/plain" })],
        ["/sitemap.xml", () => html(canonical("/"))],
        ["/sitemap.xml", () => xml("<html>challenge</html>")],
        ["/sitemap.xml", () => xml(sitemap.replace("/docs/history-and-cache/", "/docs/"))],
        ["/robots.txt", () => new Response(robots.replace("/api/", "/"))],
        ["/robots.txt", () => new Response(`${robots}\nUser-agent: Googlebot\nDisallow: /docs/`)],
        ["/robots.txt", () => new Response(robots.replace("/sitemap.xml", "/other.xml"))],
    ]) {
        const { io, calls } = recordProgress(fixture({
            readbackMs: 55_000,
            publicResponse: (requested) => path === requested && respond(path),
        }))
        await assert.rejects(deploySite(env, io), /did not converge/, path)
        assert.ok(calls.some(([kind, message]) => kind === "progress" && message.includes(path)), path)
        assert.equal(calls.filter(([kind]) => kind === "upload").length, 1)
    }
})

test("Search checks recover after a partial rollout and tolerate unrelated edge rules and preloads", async () => {
    const { io, calls, reads } = fixture({
        publicResponse: (path, attempt) => {
            if (path === "/playground/") {
                if (attempt === 1) return html(canonical("/"))
                return html(`<LINK href='${siteOrigin}${path}' REL='canonical'>`, { link: "</font>; rel=preload" })
            }
            if (path === "/robots.txt") return new Response(
                `# Managed rules\nUser-agent: *\nAllow: /\nUser-agent: OtherBot\nDisallow: /\n${robots}\n`,
            )
        },
    })
    const result = await deploySite(env, io)
    assert.equal(result.customDomainStatus, "verified")
    assert.equal(reads(), 2)
    assert.equal(calls.filter(([kind, url]) => kind === "fetch" && url === siteOrigin + "/").length, 1)
    assert.equal(calls.filter(([kind]) => kind === "upload").length, 1)
})

test("The public check stops reading HTML at a head ending across network chunks", async () => {
    let cancelled = false
    const { io } = fixture({
        publicResponse: (path) => path === "/" && new Response(new ReadableStream({
            start(controller) {
                for (const text of [`<head>${canonical(path)}</he`, "ad>", "<body>"])
                    controller.enqueue(new TextEncoder().encode(text))
                controller.close()
            },
            cancel() { cancelled = true },
        }), { headers: { "content-type": "text/html" } }),
    })
    assert.equal((await deploySite(env, io)).customDomainStatus, "verified")
    assert.ok(cancelled)
})

test("A noindex header on the Worker version preview URL does not fail the release", async () => {
    const { io } = fixture({ deploymentRouteHeader: "noindex" })
    const result = await deploySite(env, io)
    assert.equal(result.customDomainStatus, "verified")
})

test("Readback waits for active 100% version, custom domain attachment and source convergence without reupload", async () => {
    const { io, calls, reads } = fixture({
        deployments: (count) =>
            count === 1 ? [{ id: "split", versions: [{ version_id: id, percentage: 50 }] }] : [activeDeployment],
        domainsAfter: (count) => (count < 2 ? [] : [attachedDomain]),
        servedMarker: (count) => ({ sourceCommit: count < 3 ? "b".repeat(40) : source }),
    })
    await deploySite(env, io)
    assert.equal(reads(), 3)
    assert.equal(calls.filter(([kind]) => kind === "sleep").length, 2)
    assert.equal(calls.filter(([kind]) => kind === "upload").length, 1)
})

test("Transient read failures recover with bounded polling and Retry-After, not upload replay", async () => {
    for (const options of [
        { readError: true },
        { readStatus: 503 },
        { readStatus: 429, readHeaders: { "retry-after": "15" } },
    ]) {
        const { io, calls } = fixture(options)
        await deploySite(env, io)
        assert.equal(calls.filter(([kind]) => kind === "upload").length, 1)
        assert.deepEqual(
            calls.filter(([kind]) => kind === "sleep"),
            [["sleep", options.readStatus === 429 ? 15_000 : 5_000]],
        )
    }
})

test("Stale source, missing API noindex, a page closed to search engines and a nonpublic hostname fail within the readback bound", async () => {
    for (const options of [
        { servedMarker: () => ({ sourceCommit: "b".repeat(40) }) },
        { routeHeader: "noindex, nofollow" },
        { routeContentType: "application/json" },
        { downloadsContentType: "text/html" },
        { downloadsRobots: null },
        { markerStatus: 404 },
        { domainsAfter: [] },
        // A generated latest copy or a redirect outside published documentation is not the expected entrance
        { latestStatus: 200 },
        { latestLocation: "https://elsewhere.example/docs/1000.0.0/" },
        { latestLocation: "/docs/latest/" },
    ]) {
        const { io, calls, reads } = fixture(options)
        await assert.rejects(deploySite(env, io), /did not converge for deployment \S+\. Reconcile/)
        // Readback keeps polling instead of failing on the first unconverged read
        assert.ok(reads() > 1)
        assert.equal(calls.filter(([kind]) => kind === "upload").length, 1)
        assert.ok(calls.filter(([kind]) => kind === "sleep").reduce((sum, [, ms]) => sum + ms, 0) <= 120_000)
    }
    for (const options of [{ routeStatus: 403 }, { markerStatus: 401 }]) {
        const { io, calls } = fixture(options)
        await assert.rejects(deploySite(env, io), /not publicly accessible/)
        assert.equal(calls.filter(([kind]) => kind === "sleep").length, 0)
    }
})

test("Unknown upload acknowledgement does not retry, and excessive read delay exhausts the deadline", async () => {
    const failure = fixture({ uploadId: "unknown" })
    await assert.rejects(deploySite(env, failure.io), /identity is unknown\. Reconcile/)
    assert.equal(failure.calls.filter(([kind]) => kind === "upload").length, 1)
    assert.equal(failure.reads(), 0)
    const providerBody = `provider body ${env.CLOUDFLARE_API_TOKEN}`
    const lost = fixture({ uploadError: new Error(providerBody) })
    const messages = []
    lost.io.progress = (message) => messages.push(message)
    await assert.rejects(deploySite(env, lost.io), (error) =>
        /outcome is unknown\. Reconcile/.test(error.message) && !error.message.includes(providerBody))
    assert.ok(messages.every((message) => !message.includes(providerBody)))
    assert.equal(lost.calls.filter(([kind]) => kind === "upload").length, 1)
    assert.equal(lost.reads(), 0)
    const slow = fixture({ readStatus: 429, readHeaders: { "retry-after": "600" } })
    await assert.rejects(deploySite(env, slow.io), /did not converge/)
    assert.equal(slow.reads(), 1)
    assert.deepEqual(
        slow.calls.filter(([kind]) => kind === "sleep"),
        [["sleep", 120_000]],
    )
})
