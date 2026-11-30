// @ts-check
// Syncs and renders the canonical Fluxerly agent skill (projects/sdk/agents/SKILL.md) to skills/fluxerly/SKILL.md and
// the website's /SKILL.md endpoint. Usage: node projects/scripts/sync-agent-docs.mjs [--check]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const canonicalSkillPath = fileURLToPath(new URL("../sdk/agents/SKILL.md", import.meta.url))
export const repoSkillPath = fileURLToPath(new URL("../../skills/fluxerly/SKILL.md", import.meta.url))

const frontmatterPattern = /^---\n[\s\S]*?\n---\n+/
const skillHeadingPattern = /^# Fluxerly\.js bot skill\n\n[^\n]+/
const canonicalDocsBase = "https://fluxerly.neontechspace.com/docs/"

/** Normalize line endings to LF and ensure a single trailing newline @param {string} text */
function normalizeMarkdown(text) {
    return `${text.replaceAll("\r\n", "\n").trimEnd()}\n`
}

/** Read the canonical skill document from projects/sdk/agents/SKILL.md */
export function readCanonicalSkill() {
    return normalizeMarkdown(readFileSync(canonicalSkillPath, "utf8"))
}

/**
 * Render the repository skill file (skills/fluxerly/SKILL.md) from the canonical skill source
 * @param {string} canonical
 */
export function renderRepoSkill(canonical) {
    return normalizeMarkdown(canonical)
}

/**
 * Render the website /SKILL.md cheatsheet from the canonical skill source with versioned install and docs links
 * @param {string} canonical
 * @param {{ readonly about: string, readonly site: string, readonly base: string, readonly packageSpec: string }} options
 */
export function renderWebSkill(canonical, { about, site, base, packageSpec }) {
    const normalized = normalizeMarkdown(canonical)
    const withoutFrontmatter = normalized.replace(frontmatterPattern, "")
    if (withoutFrontmatter === normalized) {
        throw new Error("Canonical SKILL.md must start with YAML frontmatter")
    }
    if (!skillHeadingPattern.test(withoutFrontmatter)) {
        throw new Error("Canonical SKILL.md must start with the '# Fluxerly.js bot skill' heading and intro line")
    }

    let rendered = withoutFrontmatter.replace(skillHeadingPattern, `# Fluxerly.js Agent Cheatsheet\n\n> ${about}`)

    if (packageSpec !== "@neontechspace/fluxerly") {
        const installCommand = packageSpec.includes("@", 1)
            ? `npm install --save-exact ${packageSpec}`
            : `npm install ${packageSpec}`
        rendered = rendered
            .replace("npm install @neontechspace/fluxerly", installCommand)
            .replace("pnpm dlx @neontechspace/fluxerly init", `pnpm dlx ${packageSpec} init`)
    }

    const versionedDocsBase = `${site}${base}`
    if (versionedDocsBase !== canonicalDocsBase) {
        rendered = rendered.replaceAll(canonicalDocsBase, versionedDocsBase)
    }

    return normalizeMarkdown(rendered)
}

/**
 * Sync or verify skills/fluxerly/SKILL.md against projects/sdk/agents/SKILL.md
 * @param {{ readonly check?: boolean }} [options]
 * @returns {{ readonly ok: boolean, readonly status: "current" | "updated" | "drifted" }}
 */
export function syncAgentDocs(options = {}) {
    const expected = renderRepoSkill(readCanonicalSkill())
    const current = existsSync(repoSkillPath) ? readFileSync(repoSkillPath, "utf8").replaceAll("\r\n", "\n") : undefined
    if (current === expected) return { ok: true, status: "current" }
    if (options.check) return { ok: false, status: "drifted" }
    mkdirSync(dirname(repoSkillPath), { recursive: true })
    writeFileSync(repoSkillPath, expected, "utf8")
    return { ok: true, status: "updated" }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2)
    if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
        console.error("Usage: node projects/scripts/sync-agent-docs.mjs [--check]")
        process.exitCode = 1
    } else {
        const check = args[0] === "--check"
        const result = syncAgentDocs({ check })
        if (!result.ok) {
            console.error(
                "The generated file skills/fluxerly/SKILL.md is out of sync with projects/sdk/agents/SKILL.md. Run node projects/scripts/sync-agent-docs.mjs to refresh it",
            )
            process.exitCode = 1
        } else if (result.status === "updated") {
            console.log("Updated skills/fluxerly/SKILL.md from projects/sdk/agents/SKILL.md")
        } else {
            console.log("The generated file skills/fluxerly/SKILL.md is in sync with projects/sdk/agents/SKILL.md")
        }
    }
}
