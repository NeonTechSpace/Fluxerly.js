import { breakableHtml } from "../../scripts/docs/code-breaks.mjs"

const htmlEntities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }
const escapeHtml = (value: string) => value.replace(/[&<>"]/g, (character) => htmlEntities[character] ?? character)

const flagToken = /^(--[\w-]+|-[a-zA-Z])(.*)$/

/** A command as its chip shows it: The tool, and the rest with whole flags and seams in package names and values */
export function commandHtml(command: string) {
    const [tool = "", ...rest] = command.split(" ")
    const tail = rest.map((part) => {
        const match = flagToken.exec(part)
        if (match && (match[1]!.startsWith("--") || match[2] === ""))
            return `<span class="cmd-flag">${escapeHtml(match[1]!)}</span>${match[2] ? breakableHtml(match[2]) : ""}`
        return breakableHtml(part)
    })
    return `<span class="cmd-tool">${escapeHtml(tool)}</span> ${tail.join(" ")}`
}
