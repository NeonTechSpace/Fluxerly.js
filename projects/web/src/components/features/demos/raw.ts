import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "Choose a REST Method",
    intro: "Read a channel’s messages or look up the guidelines for reporting a message",
    first: { label: "Route", options: ["Messages", "Report Flow"] },
    second: { label: "Method", options: ["Typed Call", "Raw Request"] },
    resolve(route, method) {
        const messages = route === "Messages"
        const path = messages ? "/channels/42/messages" : "/reports/flows/message"

        if (method === "Raw Request") {
            return {
                tone: "info",
                heading: "Check the Response",
                output: `GET ${path}\nresponse.body: unknown`,
                explanation: messages
                    ? "A raw request accepts the path directly. Check that the body is a list before reading message content"
                    : "The request shares the bot’s rate limits. Check that guidelines_url is a string before using it",
            }
        }
        if (!messages) {
            return {
                tone: "warning",
                heading: "Route Missing from Types",
                output: `GET ${path}\nTypeScript error`,
                explanation: "This path is absent from the SDK’s route list. Use client.rest.request and check the response fields",
            }
        }
        return {
            tone: "success",
            heading: "Typed Message List",
            output: `GET ${path}\nmessage.content: string`,
            explanation: "TypeScript checks channel_id and infers the message fields. The response still needs a runtime check",
        }
    },
})
