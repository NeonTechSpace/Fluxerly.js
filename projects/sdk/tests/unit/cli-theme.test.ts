import { describe, expect, test } from "vitest"
import {
    createCliErrorWriter,
    createCliTheme,
    detectCliCapabilities,
    isColorDisabledByEnv,
    mascotMinColumns,
    mascotMinRows,
    mascotSpriteLines,
    stripAnsi,
    supportsTerminalColor,
    supportsTerminalUnicode,
    truncateVisible,
    visibleLength,
    type CliStreamLike,
} from "../../src/internal/cli-theme.js"
import { captureCliStreams } from "../support/cli-harness.js"
import { threadCpuMs } from "../support/cpu-time.js"

// oxlint-disable-next-line no-control-regex -- Verifies stripped output contains no ANSI escape sequences
const ansiPattern = /\x1b\[[0-9;?]*[ -/]*[@-~]/

function tty(overrides: Partial<CliStreamLike> = {}): CliStreamLike {
    return {
        isTTY: true,
        columns: 80,
        rows: 24,
        hasColors: () => true,
        getColorDepth: () => 24,
        ...overrides,
    }
}

describe("cli-theme terminal capabilities and safe fallbacks", () => {
    test("piped streams, NO_COLOR, FORCE_COLOR=0, TERM=dumb and plain mode emit zero ANSI escapes or banners", () => {
        const cases = [
            { stream: { isTTY: false, columns: 100, rows: 40 }, env: { COLORTERM: "truecolor" } },
            { stream: tty(), env: { COLORTERM: "truecolor", NO_COLOR: "1" } },
            { stream: tty(), env: { COLORTERM: "truecolor", FORCE_COLOR: "0" } },
            { stream: tty(), env: { TERM: "dumb" } },
            { stream: tty(), env: { COLORTERM: "truecolor" }, plain: true },
        ]
        for (const item of cases) {
            const caps = detectCliCapabilities(item.stream, { env: item.env, platform: "linux", plain: item.plain })
            expect(caps.color).toBe("none")
            expect(caps.mascot).toBe(false)
            const theme = createCliTheme(item.stream, { env: item.env, platform: "linux", plain: item.plain })
            expect(theme.renderBanner({ version: "1003.0.0" })).toBe("")
            expect(theme.cyan("hello")).toBe("hello")
            expect(theme.error("oops")).toBe("oops")
        }
    })

    test("adapts color depth, Unicode symbols and ASCII fallbacks across terminals and locales", () => {
        // Truecolor detection across common terminal env variables
        for (const env of [{ COLORTERM: "truecolor" }, { WT_SESSION: "wt-1" }, { TERM_PROGRAM: "vscode" }]) {
            const caps = detectCliCapabilities({ isTTY: true, columns: 80, rows: 24 }, { env, platform: "linux" })
            expect(caps.color).toBe("truecolor")
            expect(caps.mascot).toBe(true)
        }

        // 16-color terminals fall back to a compact single-line header
        const ansi16 = createCliTheme(
            { isTTY: true, columns: 80, rows: 24, hasColors: () => true, getColorDepth: () => 4 },
            { env: {}, platform: "linux" },
        )
        expect(ansi16.capabilities.color).toBe("ansi16")
        expect(ansi16.capabilities.mascot).toBe(false)
        const compact = ansi16.renderBanner({ version: "1003.0.0", subtitle: "Offline check" })
        expect(compact.trimEnd().split("\n")).toHaveLength(1)
        expect(compact.endsWith("\x1b[0m\n")).toBe(true)

        // Classic Windows PowerShell and C/POSIX locales stick to ASCII symbols; Windows Terminal and C.UTF-8 enable Unicode
        const conhost = createCliTheme(
            { isTTY: true, columns: 80, rows: 24, hasColors: () => true, getColorDepth: () => 4 },
            { env: {}, platform: "win32" },
        )
        expect(conhost.capabilities.unicode).toBe(false)
        expect(stripAnsi(conhost.renderBanner({ version: "1003.0.0" }))).not.toMatch(/[≈✓×›▀▄█─…]/)
        expect(
            detectCliCapabilities(
                { isTTY: true, columns: 80, rows: 24 },
                { env: { WT_SESSION: "wt-1" }, platform: "win32" },
            ),
        ).toMatchObject({ unicode: true, color: "truecolor", mascot: true })
        expect(detectCliCapabilities(tty(), { env: { LC_ALL: "C" }, platform: "linux" }).unicode).toBe(false)
        expect(detectCliCapabilities(tty(), { env: { LC_ALL: "C.UTF-8" }, platform: "linux" }).unicode).toBe(true)
    })

    test("mascot banner respects terminal bounds, resets ANSI per row and never clears scrollback", () => {
        const narrow = createCliTheme(tty({ columns: mascotMinColumns - 1, rows: 24 }), { env: {}, platform: "linux" })
        expect(narrow.capabilities.mascot).toBe(false)
        const narrowLine = narrow.renderBanner({ version: "1003.0.0", subtitle: "Starter bot setup" }).trimEnd()
        expect(narrowLine.split("\n")).toHaveLength(1)
        expect(visibleLength(narrowLine)).toBeLessThanOrEqual(mascotMinColumns - 2)

        expect(
            detectCliCapabilities(tty({ columns: 80, rows: mascotMinRows - 1 }), { env: {}, platform: "linux" }).mascot,
        ).toBe(false)

        const exact = createCliTheme(tty({ columns: mascotMinColumns, rows: mascotMinRows }), {
            env: {},
            platform: "linux",
        })
        expect(exact.capabilities.mascot).toBe(true)
        const banner = exact.renderBanner({
            version: "1003.0.0",
            subtitle: "Fluxer-native bot SDK",
            detail: "/very/long/project/path/that/must/truncate/cleanly/without/wrapping/anywhere",
        })
        const rows = banner.trimEnd().split("\n")
        expect(rows).toHaveLength(mascotSpriteLines.length)
        for (const row of rows) {
            expect(row.endsWith("\x1b[0m")).toBe(true)
            expect(visibleLength(row)).toBeLessThanOrEqual(mascotMinColumns - 1)
        }
        // Uniform sprite width and scroll-safe output (no clear-screen or alt-screen escapes)
        const spriteWidths = new Set(mascotSpriteLines.map((line) => visibleLength(line)))
        expect(spriteWidths.size).toBe(1)
        expect(banner).not.toContain("\x1b[2J")
        expect(banner).not.toContain("\x1b[?1049h")
    })

    test("a report colors its verdict and what needs a person, in the terminal's own colors", () => {
        const text =
            "Not ready   1 of 3 checks needs you\n\nFAIL  FAIL is a word\n  WARN  Old rules\nOK    nova\n02:11:03.120   Exited\n"
        const report = createCliTheme(tty(), { env: {}, platform: "linux" }).report(text, "fail")
        expect(stripAnsi(report)).toBe(text)
        expect(report.startsWith("\x1b[1;31mNot ready\x1b[22;39m   1 of 3")).toBe(true)
        expect(report).toContain("\x1b[1;31mFAIL\x1b[22;39m  FAIL is a word")
        expect(report).toContain("  \x1b[1;33mWARN\x1b[22;39m  Old rules")
        expect(report).toContain("\x1b[1;32mOK\x1b[22;39m    nova")
        expect(report).toContain("\x1b[2m02:11:03.120\x1b[22m   Exited")
        expect(createCliTheme(tty(), { env: { NO_COLOR: "1" }, platform: "linux" }).report(text, "fail")).toBe(text)
    })

    test("truncateVisible fits ANSI-styled lines within maxColumns without splitting escape sequences", () => {
        const theme = createCliTheme(tty(), { env: {}, platform: "linux" })
        const styled = `${theme.cyan("› Effect")}  ${theme.muted("TypeScript with the native Effect API")}`
        const cut = truncateVisible(styled, 24, "…")
        expect(visibleLength(cut)).toBeLessThanOrEqual(24)
        expect(stripAnsi(cut).endsWith("…")).toBe(true)
        expect(cut).toContain("\x1b[0m")
        expect(stripAnsi(cut)).not.toMatch(ansiPattern)
        expect(truncateVisible(theme.cyan("short"), 20, "…")).toBe(theme.cyan("short"))
        expect(truncateVisible(styled, 0, "…")).toBe("")
    })

    test("shared terminal helpers follow no-color.org empty NO_COLOR, FORCE_COLOR=0, TERM=dumb and overrides", () => {
        // Per no-color.org, empty NO_COLOR="" does not disable color
        expect(isColorDisabledByEnv({ NO_COLOR: "" })).toBe(false)
        expect(isColorDisabledByEnv({ NO_COLOR: "1" })).toBe(true)
        expect(isColorDisabledByEnv({ FORCE_COLOR: "0" })).toBe(true)
        expect(isColorDisabledByEnv({ TERM: "dumb" })).toBe(true)

        expect(
            detectCliCapabilities(tty(), { env: { NO_COLOR: "", COLORTERM: "truecolor" }, platform: "linux" }).color,
        ).toBe("truecolor")
        expect(supportsTerminalColor(tty(), { env: { NO_COLOR: "" } })).toBe(true)
        expect(supportsTerminalColor(tty(), { env: { NO_COLOR: "1" } })).toBe(false)
        expect(supportsTerminalColor(tty(), { env: { NO_COLOR: "1" }, override: true })).toBe(false)
        expect(supportsTerminalColor({ isTTY: false }, { env: { NO_COLOR: "" }, override: true })).toBe(true)
        expect(supportsTerminalColor(tty(), { env: { FORCE_COLOR: "0" } })).toBe(false)
        expect(supportsTerminalColor(tty(), { env: { TERM: "dumb" } })).toBe(false)
        expect(supportsTerminalColor(tty(), { env: {}, override: false })).toBe(false)
        expect(supportsTerminalColor(tty(), { env: {}, plain: true })).toBe(false)

        expect(supportsTerminalUnicode({ TERM: "dumb" }, "linux")).toBe(false)
        expect(supportsTerminalUnicode({ LC_ALL: "C.ISO-8859-1" }, "linux")).toBe(false)
        expect(supportsTerminalUnicode({ LC_ALL: "C.UTF-8" }, "linux")).toBe(true)
    })

    test("stripAnsi removes OSC, OSC 8 hyperlinks, DCS/APC/PM/SOS and non-CSI ESC sequences", () => {
        expect(stripAnsi("\x1b]0;/home/alice\x07hello")).toBe("hello")
        expect(stripAnsi("\x1b]0;/home/alice\x1b\\world")).toBe("world")
        expect(stripAnsi("\x1b]8;;https://example.com/home/alice\x1b\\docs\x1b]8;;\x1b\\")).toBe("docs")
        expect(stripAnsi("\x1b]8;;file:///home/alice\x07link\x1b]8;;\x07")).toBe("link")
        expect(stripAnsi("a\x1bP+q544e\x1b\\b\x1b_Gi=1;AAAA\x1b\\c\x1b^pm\x1b\\d\x1bXsos\x1b\\e")).toBe("abcde")
        expect(stripAnsi("\x1b(B\x1b7plain\x1b8\x1bc")).toBe("plain")
        expect(stripAnsi("\x9b31mred\x9b0m\x9d0;title\x9c")).toBe("red")

        const linked = "\x1b]8;;https://example.com\x1b\\fluxerly\x1b]8;;\x1b\\ guide"
        expect(visibleLength(linked)).toBe("fluxerly guide".length)
        const truncated = truncateVisible(linked, 10, "…")
        expect(visibleLength(truncated)).toBeLessThanOrEqual(10)
        expect(stripAnsi(truncated)).toBe("fluxerly …")
    })

    test("stripAnsi and truncateVisible strip nF/stray C1 bytes in linear time without ReDoS", () => {
        // nF sequence with 0-? final byte (DEC Special Graphics) and stray lead bytes
        expect(stripAnsi("\x1b(0plain\x1b(B")).toBe("plain")
        expect(stripAnsi("a\x1b\nb\x90c\x98d\x9b\ne\x9df\x9eg\x9fh")).toBe("a\nbcd\nefgh")
        expect(stripAnsi("end\x1b\x9b")).toBe("end")

        // Unmatched C1 OSC lead bytes must not trigger quadratic backtracking
        const repeatedOsc = "\x9da".repeat(20_000)
        const repeatedLeadOnly = "\x9d".repeat(262_144)
        const start = threadCpuMs()
        expect(stripAnsi(repeatedOsc)).toBe("a".repeat(20_000))
        expect(stripAnsi(repeatedLeadOnly)).toBe("")
        const truncatedOsc = truncateVisible(repeatedOsc, 10, "…")
        const truncatedLong = truncateVisible(`${"\x9d".repeat(50_000)}hello world`, 8, "…")
        const elapsedMs = threadCpuMs() - start

        expect(elapsedMs).toBeLessThan(1_000)
        expect(stripAnsi(truncatedOsc)).toBe("aaaaaaaaa…")
        expect(visibleLength(truncatedOsc)).toBe(10)
        expect(stripAnsi(truncatedLong)).toBe("hello w…")
        expect(visibleLength(truncatedLong)).toBe(8)

        // A stray C1 CSI byte does not open styling, while a real C1 CSI color sequence does
        expect(truncateVisible("\x9b\nhello world", 6, "…")).not.toContain("\x1b[0m")
        expect(truncateVisible("\x9b31mhello world", 6, "…")).toContain("\x1b[0m")
    })

    test("createCliErrorWriter formats plain and styled error lines with optional hints", () => {
        const plainStreams = captureCliStreams()
        const plainWrite = createCliErrorWriter(plainStreams.errorOutput, { env: {}, platform: "linux" })
        plainWrite("Bad flag")
        plainWrite("Bad URL", "Use https://chat.example.com")
        expect(plainStreams.stderr()).toBe("Bad flag\nBad URL\nHint: Use https://chat.example.com\n")

        const ttyStreams = captureCliStreams({ errorTTY: true, depth: 24 })
        const ttyWrite = createCliErrorWriter(ttyStreams.errorOutput, {
            env: { COLORTERM: "truecolor" },
            platform: "linux",
        })
        ttyWrite("Bad URL", "Use https://chat.example.com")
        expect(ttyStreams.stderr()).toContain("\x1b[38;2;255;143;156m")
        expect(ttyStreams.stderr()).toContain("\x1b[39m Bad URL")
        expect(stripAnsi(ttyStreams.stderr())).toBe("× Bad URL\n  Hint: Use https://chat.example.com\n")
    })
})
