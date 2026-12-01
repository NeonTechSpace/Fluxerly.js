// Verifies SDK-derived permissions.json parity, InviteBuilder offline calculation/validation/formatting and clean Markdown fallback
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import vm from "node:vm"
import { build } from "esbuild"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { guideAsMarkdown } from "../scripts/docs/remark-guides.mjs"
import {
    buildInstallationUrl,
    buildInviteCliCommand,
    buildInviteCodeSnippet,
    canCopyInviteOutputs,
    computePermissionBits,
    defaultHostedInstance,
    exampleApplicationId,
    splitBreakableTokens,
    validateApplicationId,
    validateInstanceUrl,
} from "../src/lib/invite-builder.ts"
import type { PermissionsData } from "../src/lib/permissions-data.ts"
import { titleCase } from "../src/lib/title-case.ts"

const webRoot = resolve(import.meta.dirname, "..")
const sdkRoot = resolve(webRoot, "../sdk")
const permissionsJsonPath = join(webRoot, "content/reference/permissions.json")

test("generated permissions.json matches every SDK Permissions bit and Fluxer label", async () => {
    const sdk = (await import(pathToFileURL(join(sdkRoot, "dist/index.js")).href)) as {
        Permissions: Record<string, bigint>
        permissionBits: {
            label(name: string): string
            from(names: readonly string[]): bigint
        }
        links: {
            installation(applicationId: string, options?: { permissions?: bigint }): string
        }
    }
    const generated = JSON.parse(readFileSync(permissionsJsonPath, "utf8")) as PermissionsData
    const sdkEntries = Object.entries(sdk.Permissions)
    assert.equal(generated.permissions.length, sdkEntries.length, "permissions.json must contain every SDK permission")

    for (const [index, [name, flag]] of sdkEntries.entries()) {
        const entry = generated.permissions[index]!
        assert.equal(entry.name, name, `Permission order mismatch at index ${index}`)
        assert.equal(BigInt(entry.value), flag, `Bit value mismatch for ${name}`)
        assert.equal(1n << BigInt(entry.bit), flag, `Bit index mismatch for ${name}`)
        assert.equal(entry.label, sdk.permissionBits.label(name), `Label mismatch for ${name}`)
        assert.ok(generated.groups.includes(entry.group), `Unknown group "${entry.group}" for ${name}`)
    }

    for (const group of generated.groups) assert.equal(titleCase(group), group, `Group title not in Title Case: ${group}`)
    for (const preset of generated.presets) {
        assert.equal(titleCase(preset.label), preset.label, `Preset label not in Title Case: ${preset.label}`)
        assert.ok(preset.permissions.length > 0, `Preset ${preset.id} must not be empty`)
        const computed = computePermissionBits(preset.permissions, generated.permissions)
        assert.equal(computed.bits, sdk.permissionBits.from(preset.permissions), `Preset ${preset.id} bitfield diverged from SDK`)
    }

    // Verify hosted installation URL matches links.installation identically
    const starter = generated.presets.find((preset) => preset.id === "starter")!
    const starterBits = computePermissionBits(starter.permissions, generated.permissions)
    assert.equal(starterBits.decimal, "68608")
    assert.equal(
        buildInstallationUrl({
            applicationId: exampleApplicationId,
            permissionsDecimal: starterBits.decimal,
            hasPermissions: true,
        }),
        sdk.links.installation(exampleApplicationId, { permissions: starterBits.bits }),
    )
    assert.equal(
        buildInstallationUrl({
            applicationId: exampleApplicationId,
            permissionsDecimal: "0",
            hasPermissions: false,
        }),
        sdk.links.installation(exampleApplicationId),
    )
})

test("computePermissionBits handles empty sets, declaration ordering and 64-bit flags accurately", () => {
    const generated = JSON.parse(readFileSync(permissionsJsonPath, "utf8")) as PermissionsData

    const empty = computePermissionBits([], generated.permissions)
    assert.equal(empty.bits, 0n)
    assert.equal(empty.decimal, "0")
    assert.deepEqual(empty.orderedNames, [])

    // Bit 54 (ViewChannelMembers = 18014398509481984n) exceeds Number.MAX_SAFE_INTEGER and requires BigInt math
    const highBits = computePermissionBits(["ViewChannelMembers", "ViewChannel", "PinMessages"], generated.permissions)
    assert.equal(highBits.bits, (1n << 10n) | (1n << 51n) | (1n << 54n))
    assert.equal(highBits.decimal, ((1n << 10n) | (1n << 51n) | (1n << 54n)).toString())
    assert.deepEqual(highBits.orderedNames, ["ViewChannel", "PinMessages", "ViewChannelMembers"])
})

test("validateApplicationId enforces SDK snowflake bounds and detects pasted bot tokens", () => {
    assert.deepEqual(validateApplicationId(""), { kind: "empty", effectiveId: exampleApplicationId })
    assert.deepEqual(validateApplicationId("   "), { kind: "empty", effectiveId: exampleApplicationId })
    assert.deepEqual(validateApplicationId(" 1234567890123456789 "), {
        kind: "valid",
        id: "1234567890123456789",
        effectiveId: "1234567890123456789",
    })
    assert.deepEqual(validateApplicationId("0"), { kind: "valid", id: "0", effectiveId: "0" })
    assert.deepEqual(validateApplicationId("9223372036854775807"), {
        kind: "valid",
        id: "9223372036854775807",
        effectiveId: "9223372036854775807",
    })

    const leadingZero = validateApplicationId("012345")
    assert.equal(leadingZero.kind, "invalid")
    assert.match(leadingZero.message, /leading zeroes/i)

    const nonDigits = validateApplicationId("app-123")
    assert.equal(nonDigits.kind, "invalid")

    const overflow = validateApplicationId("9223372036854775808")
    assert.equal(overflow.kind, "invalid")
    assert.match(overflow.message, /9223372036854775807/)

    const tokenPaste = validateApplicationId("1234567890123456789.secretPart")
    assert.equal(tokenPaste.kind, "invalid")
    assert.match(tokenPaste.message, /bot token/i)
})

test("validateInstanceUrl handles hosted default, self-hosted origins and invalid URLs", () => {
    assert.deepEqual(validateInstanceUrl(""), { kind: "default", origin: defaultHostedInstance })
    assert.deepEqual(validateInstanceUrl("https://fluxer.com/"), { kind: "default", origin: defaultHostedInstance })
    assert.deepEqual(validateInstanceUrl("https://chat.example.com/"), { kind: "custom", origin: "https://chat.example.com" })
    assert.deepEqual(validateInstanceUrl("http://localhost:3000"), { kind: "custom", origin: "http://localhost:3000" })
    assert.deepEqual(validateInstanceUrl("http://[::1]:3000"), { kind: "custom", origin: "http://[::1]:3000" })

    for (const invalid of [
        "https://chat.example.com/app",
        "https://chat.example.com?x=1",
        "https://chat.example.com#frag",
        "https://user:pass@chat.example.com",
        "https://a$HOME.example.com",
        "https://a`id`.example.com",
        "https://a!b.example.com",
        "ftp://chat.example.com",
        "chat.example.com",
    ]) {
        const result = validateInstanceUrl(invalid)
        assert.equal(result.kind, "invalid", `Expected "${invalid}" to be rejected`)
    }
})

test("canCopyInviteOutputs blocks copying fallback outputs whenever inputs are empty or invalid", () => {
    const emptyId = validateApplicationId("")
    const invalidId = validateApplicationId("bad-id")
    const validId = validateApplicationId("42")
    const defaultInstance = validateInstanceUrl("")
    const customInstance = validateInstanceUrl("https://chat.example.com")
    const invalidInstance = validateInstanceUrl("https://chat.example.com/app")

    assert.equal(canCopyInviteOutputs(emptyId, defaultInstance), false)
    assert.equal(canCopyInviteOutputs(emptyId, customInstance), false)
    assert.equal(canCopyInviteOutputs(invalidId, defaultInstance), false)
    assert.equal(canCopyInviteOutputs(invalidId, customInstance), false)
    assert.equal(canCopyInviteOutputs(validId, invalidInstance), false)
    assert.equal(canCopyInviteOutputs(validId, defaultInstance), true)
    assert.equal(canCopyInviteOutputs(validId, customInstance), true)
})

test("splitBreakableTokens breaks at URL and permission-list delimiters without splitting https:// or altering text", () => {
    const url = "https://fluxer.com/oauth2/authorize?client_id=42&scope=bot&permissions=68608"
    const urlParts = splitBreakableTokens(url)
    assert.deepEqual(urlParts, [
        "https://fluxer.com/",
        "oauth2/",
        "authorize?",
        "client_id=42&",
        "scope=bot&",
        "permissions=68608",
    ])
    assert.equal(urlParts.join(""), url)

    const cli = "npx --no fluxerly invite 42 --permissions ViewChannel,SendMessages,ReadMessageHistory --instance https://chat.example.com"
    const cliParts = splitBreakableTokens(cli)
    assert.deepEqual(cliParts, [
        "npx --no fluxerly invite 42 --permissions ViewChannel,",
        "SendMessages,",
        "ReadMessageHistory --instance https://chat.example.com",
    ])
    assert.equal(cliParts.join(""), cli)
})

test("CLI command and TypeScript snippet sync with package manager and self-hosted instance options", () => {
    const names = ["ViewChannel", "SendMessages", "ReadMessageHistory"]

    assert.equal(
        buildInviteCliCommand({ applicationId: "42", orderedNames: names, packageManager: "npm" }),
        "npx --no fluxerly invite 42 --permissions ViewChannel,SendMessages,ReadMessageHistory",
    )
    assert.equal(
        buildInviteCliCommand({ applicationId: "42", orderedNames: names, packageManager: "pnpm" }),
        "pnpm exec fluxerly invite 42 --permissions ViewChannel,SendMessages,ReadMessageHistory",
    )
    assert.equal(
        buildInviteCliCommand({ applicationId: "42", orderedNames: names, packageManager: "bun" }),
        "bunx --no-install fluxerly invite 42 --permissions ViewChannel,SendMessages,ReadMessageHistory",
    )
    assert.equal(
        buildInviteCliCommand({
            applicationId: "42",
            orderedNames: [],
            instanceOrigin: "https://chat.example.com",
            packageManager: "pnpm",
        }),
        'pnpm exec fluxerly invite 42 --instance "https://chat.example.com"',
    )
    assert.equal(
        buildInviteCliCommand({
            applicationId: "42",
            orderedNames: [],
            instanceOrigin: "http://[::1]:3000",
            packageManager: "npm",
        }),
        'npx --no fluxerly invite 42 --instance "http://[::1]:3000"',
    )
    assert.equal(
        buildInviteCliCommand({
            applicationId: "42",
            orderedNames: [],
            instanceOrigin: "https://a$HOME.example.com",
            packageManager: "npm",
        }),
        "npx --no fluxerly invite 42 --instance 'https://a$HOME.example.com'",
    )

    const hostedUrl = buildInstallationUrl({
        applicationId: "42",
        permissionsDecimal: "68608",
        hasPermissions: true,
        instanceOrigin: "https://chat.example.com",
    })
    assert.equal(hostedUrl, "https://chat.example.com/oauth2/authorize?client_id=42&scope=bot&permissions=68608")

    const hostedSnippet = buildInviteCodeSnippet({ applicationId: "42", orderedNames: names })
    assert.match(hostedSnippet, /permissionBits\.from\(\["ViewChannel", "SendMessages", "ReadMessageHistory"\]\)/)
    assert.match(hostedSnippet, /links\.installation\("42", \{ permissions \}\)/)

    const customHttpsSnippet = buildInviteCodeSnippet({
        applicationId: "42",
        orderedNames: names,
        instanceOrigin: "https://chat.example.com",
    })
    assert.match(customHttpsSnippet, /instance: \{ url: "https:\/\/chat\.example\.com" \}/)
    assert.match(customHttpsSnippet, /instance\.links\.installation\("42", \{ permissions \}\)/)

    const customHttpSnippet = buildInviteCodeSnippet({
        applicationId: "42",
        orderedNames: [],
        instanceOrigin: "http://localhost:3000",
    })
    assert.match(customHttpSnippet, /allowInsecure: true/)
    assert.match(customHttpSnippet, /instance\.links\.installation\("42"\)/)
})

test("create-a-bot.md expands {{invite-builder}} to clean Markdown without raw HTML or markers", () => {
    const raw = readFileSync(join(webRoot, "content/guides/create-a-bot.md"), "utf8")
    assert.ok(raw.includes("{{invite-builder}}"))
    const markdown = guideAsMarkdown(raw)
    assert.ok(!markdown.includes("{{invite-builder}}"), "guideAsMarkdown left raw {{invite-builder}} marker")
    assert.ok(!markdown.includes("<!--fluxerly:invite-builder-->"), "guideAsMarkdown leaked HTML sentinel comment")
    assert.match(markdown, /fluxerly invite 1234567890123456789 --permissions ViewChannel,SendMessages,ReadMessageHistory/)
    assert.match(markdown, /links\.installation\("1234567890123456789", \{ permissions \}\)/)
})

function assertInviteBuilderMarkup(html: string, source: string) {
    assert.doesNotMatch(html, /<span\b[^>]*\bib-open-disabled\b[^>]*\baria-disabled=/, `${source}: Generic <span> must not carry aria-disabled`)
    assert.match(html, /<button\b[^>]*\btype="button"[^>]*\bdisabled(?:=""|(?=\s|>))[^>]*\bclass="ib-open-disabled"/, `${source}: Expected disabled button for Open Authorization Page`)
    assert.match(html, /<span\b[^>]*\bclass="sr-only"[^>]*\brole="status"[^>]*\baria-live="polite"/, `${source}: Expected polite live status region`)
}

function verifyBuiltInviteBuilderInDist(distDir: string) {
    // Public builds (build-public.mjs) write _redirects and serve published Stable at dist/docs/ alongside Nightly at dist/docs/nightly/
    const isPublicBuild = existsSync(join(distDir, "_redirects"))
    const stablePath = join(distDir, "docs/create-a-bot/index.html")
    assert.ok(existsSync(stablePath), "Build the site first: the check reads dist/docs/create-a-bot/index.html")
    if (!isPublicBuild) {
        const html = readFileSync(stablePath, "utf8")
        assert.ok(html.includes("invite-builder-host"), "Expected dist/docs/create-a-bot/index.html to mount InviteBuilder")
        assertInviteBuilderMarkup(html, "dist/docs/create-a-bot/index.html")
        return
    }
    const candidates = [
        { path: stablePath, label: "dist/docs/create-a-bot/index.html" },
        { path: join(distDir, "docs/nightly/create-a-bot/index.html"), label: "dist/docs/nightly/create-a-bot/index.html" },
    ]
    for (const candidate of candidates) {
        if (!existsSync(candidate.path)) continue
        const html = readFileSync(candidate.path, "utf8")
        if (!html.includes("invite-builder-host")) continue
        assertInviteBuilderMarkup(html, candidate.label)
    }
}

let cachedInviteBuilderCjs: Promise<string> | undefined
function bundleInviteBuilderCjs(): Promise<string> {
    if (!cachedInviteBuilderCjs) {
        cachedInviteBuilderCjs = build({
            entryPoints: [join(webRoot, "src/islands/InviteBuilder.tsx")],
            bundle: true,
            format: "cjs",
            platform: "node",
            packages: "external",
            jsx: "automatic",
            define: { "import.meta.env": "{}" },
            loader: { ".css": "empty" },
            write: false,
        }).then((result) => result.outputFiles[0]!.text)
    }
    return cachedInviteBuilderCjs
}

const phosphorStub = new Proxy({}, { get: () => () => null })

function loadInviteBuilder(cjsSource: string, reactOverride?: Record<string, unknown>) {
    const localRequire = createRequire(import.meta.url)
    const moduleRequire = (id: string) => {
        if (id === "@phosphor-icons/react") return phosphorStub
        if (reactOverride && id === "react") return reactOverride
        return localRequire(id)
    }
    const mod: { exports: Record<string, unknown> } = { exports: {} }
    vm.runInNewContext(cjsSource, { require: moduleRequire, exports: mod.exports, module: mod, URL, URLSearchParams })
    return mod.exports.default as (props: { data: PermissionsData }) => ReturnType<typeof createElement>
}

test("InviteBuilder SSR and built pages render a disabled button instead of aria-disabled on a span and mount a polite status region", async () => {
    const generated = JSON.parse(readFileSync(permissionsJsonPath, "utf8")) as PermissionsData
    const InviteBuilder = loadInviteBuilder(await bundleInviteBuilderCjs())
    const ssrHtml = renderToStaticMarkup(createElement(InviteBuilder, { data: generated }))
    assertInviteBuilderMarkup(ssrHtml, "SSR InviteBuilder")
    verifyBuiltInviteBuilderInDist(join(webRoot, "dist"))
})

test("public snapshot builds skip pre-InviteBuilder Stable pages while verifying mounted Nightly pages", () => {
    const validMountedHtml =
        '<div class="invite-builder-host"><button type="button" disabled="" class="ib-open-disabled">Open Authorization Page</button><span class="sr-only" role="status" aria-live="polite"></span></div>'
    const brokenMountedHtml =
        '<div class="invite-builder-host"><span class="ib-open-disabled" aria-disabled="true">Open Authorization Page</span></div>'
    const writePage = (pagePath: string, html: string) => {
        mkdirSync(resolve(pagePath, ".."), { recursive: true })
        writeFileSync(pagePath, html)
    }
    const root = mkdtempSync(join(tmpdir(), "fluxerly-ib-public-"))
    try {
        // Local build without mounted InviteBuilder fails
        const localDist = join(root, "local")
        writePage(join(localDist, "docs/create-a-bot/index.html"), "<main>No builder</main>")
        assert.throws(() => verifyBuiltInviteBuilderInDist(localDist), /mount InviteBuilder/)

        // Public build with pre-InviteBuilder Stable (1003.1.1) only passes
        const stableOnly = join(root, "stable-only")
        writePage(join(stableOnly, "docs/create-a-bot/index.html"), "<main>1003.1.1 guide</main>")
        writeFileSync(join(stableOnly, "_redirects"), "/docs/latest /docs/ 302\n")
        assert.doesNotThrow(() => verifyBuiltInviteBuilderInDist(stableOnly))

        // Public build with pre-InviteBuilder Stable and valid Nightly passes
        const validNightly = join(root, "valid-nightly")
        writePage(join(validNightly, "docs/create-a-bot/index.html"), "<main>1003.1.1 guide</main>")
        writePage(join(validNightly, "docs/nightly/create-a-bot/index.html"), validMountedHtml)
        writeFileSync(join(validNightly, "_redirects"), "/docs/latest /docs/ 302\n")
        assert.doesNotThrow(() => verifyBuiltInviteBuilderInDist(validNightly))

        // Public build with broken Nightly markup fails
        const brokenNightly = join(root, "broken-nightly")
        writePage(join(brokenNightly, "docs/create-a-bot/index.html"), "<main>1003.1.1 guide</main>")
        writePage(join(brokenNightly, "docs/nightly/create-a-bot/index.html"), brokenMountedHtml)
        writeFileSync(join(brokenNightly, "_redirects"), "/docs/latest /docs/ 302\n")
        assert.throws(() => verifyBuiltInviteBuilderInDist(brokenNightly), /must not carry aria-disabled/)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test("InviteBuilder Clear Filter resets the filter text and restores focus to the filter input", async () => {
    const generated = JSON.parse(readFileSync(permissionsJsonPath, "utf8")) as PermissionsData
    const states: unknown[] = []
    const refs: { current: unknown }[] = []
    let stateCursor = 0
    let refCursor = 0
    const reactHarness = {
        Fragment: Symbol.for("react.fragment"),
        useId: () => "ib-test",
        useEffect: () => {},
        useMemo: <T,>(factory: () => T) => factory(),
        useState: <T,>(initial: T | (() => T)) => {
            const index = stateCursor++
            if (!(index in states)) states[index] = typeof initial === "function" ? (initial as () => T)() : initial
            const setState = (next: T | ((prev: T) => T)) => {
                states[index] = typeof next === "function" ? (next as (prev: T) => T)(states[index] as T) : next
            }
            return [states[index] as T, setState] as const
        },
        useRef: <T,>(initial: T) => {
            const index = refCursor++
            if (!(index in refs)) refs[index] = { current: initial }
            return refs[index]!
        },
    }
    const InviteBuilder = loadInviteBuilder(await bundleInviteBuilderCjs(), reactHarness)
    const render = () => {
        stateCursor = 0
        refCursor = 0
        return InviteBuilder({ data: generated }) as unknown
    }
    interface ElementNode {
        type?: unknown
        props?: Record<string, unknown>
        ref?: { current: unknown }
    }
    const findElement = (node: unknown, predicate: (el: ElementNode) => boolean): ElementNode | undefined => {
        if (!node || typeof node !== "object") return undefined
        if (Array.isArray(node)) {
            for (const item of node) {
                const found = findElement(item, predicate)
                if (found) return found
            }
            return undefined
        }
        const el = node as ElementNode
        if (predicate(el)) return el
        return findElement(el.props?.children, predicate)
    }

    const initialTree = render()
    const filterInput = findElement(initialTree, (el) => el.type === "input" && el.props?.className === "ib-filter-input")
    assert.ok(filterInput, "Expected input.ib-filter-input")
    const inputRef = (filterInput.props?.ref ?? filterInput.ref) as { current: { focus: () => void } | null } | undefined
    assert.ok(inputRef && typeof inputRef === "object", "Expected ref attached to input.ib-filter-input")
    let focusCalls = 0
    inputRef.current = {
        focus() {
            focusCalls += 1
        },
    }

    ;(filterInput.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value: "send" } })
    const filteredTree = render()
    const clearButton = findElement(filteredTree, (el) => el.type === "button" && el.props?.className === "ib-filter-clear")
    assert.ok(clearButton, "Expected Clear Filter button once filter text is non-empty")
    assert.equal(clearButton.props?.["aria-label"], "Clear Filter")

    ;(clearButton.props!.onClick as () => void)()
    assert.equal(focusCalls, 1, "Clear Filter must return focus to input.ib-filter-input")

    const clearedTree = render()
    const clearedInput = findElement(clearedTree, (el) => el.type === "input" && el.props?.className === "ib-filter-input")
    assert.equal(clearedInput?.props?.value, "")
    assert.equal(
        findElement(clearedTree, (el) => el.type === "button" && el.props?.className === "ib-filter-clear"),
        undefined,
    )
})
