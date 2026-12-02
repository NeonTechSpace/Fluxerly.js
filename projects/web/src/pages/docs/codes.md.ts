import { asMarkdown, codesMarkdown } from "../../lib/ai-docs"

export const GET = () => asMarkdown(codesMarkdown())
