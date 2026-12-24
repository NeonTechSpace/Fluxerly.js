// What fluxerly init prints before it installs, for every template. tests/feature-models.test.ts runs the CLI and compares

export type Template = "ts" | "js" | "effect"

const extension = (template: Template) => (template === "js" ? "js" : "ts")

export const filesOf = (template: Template) => [
    "package.json",
    ...(template === "js" ? [] : ["tsconfig.json"]),
    `bot.${extension(template)}`,
    `bot.test.${extension(template)}`,
    ".env.example",
    ".env",
    ".gitignore",
    "AGENTS.md",
]

export const createdLine = (template: Template) => `Created ${filesOf(template).join(", ")}`
