import { initCommand } from "../../../lib/links.ts"
import { defineDemo } from "./types.ts"

const templates = { TypeScript: "ts", JavaScript: "js", Effect: "effect" }
const examples = {
    Ping: { name: "starter", next: "Send !ping in the simulator to check the first reply" },
    Tickets: { name: "tickets", next: "Try !ticket in the simulator before choosing a live ticket category and staff role" },
    Welcome: { name: "welcome", next: "Use :emit GUILD_MEMBER_ADD in the simulator to preview the greeting" },
}

// Keep the values inline so a change of light never changes where the command wraps
export function commandParts(command: string) {
    return command.split(" ").map((word, index, words) => ({
        word,
        choice: words[index - 1] === "--template" ? "first" : words[index - 1] === "--example" ? "second" : undefined,
    }))
}

export default defineDemo({
    title: "Build a Starter Command",
    first: { label: "Template", options: ["TypeScript", "JavaScript", "Effect"] },
    second: { label: "Bot", options: ["Ping", "Tickets", "Welcome"] },
    resolve(template, bot) {
        const { name, next } = examples[bot]
        return {
            tone: "success",
            heading: "Run as One Command",
            output: `${initCommand} my-bot --template ${templates[template]} --example ${name}`,
            explanation: next,
        }
    },
})
