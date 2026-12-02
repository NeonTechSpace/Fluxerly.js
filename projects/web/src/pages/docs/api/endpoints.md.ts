import { asMarkdown, endpointsMarkdown } from "../../../lib/ai-docs"

export const GET = () => asMarkdown(endpointsMarkdown())
