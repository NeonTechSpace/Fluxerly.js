import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "Could a Retry Post Twice?",
    intro: "A bot tried to reply to !ping. Choose what went wrong and what the handler does next",
    first: { label: "First Attempt", options: ["Lost Response", "Queue Full", "No Permission"] },
    second: { label: "Next Step", options: ["Stop", "Retry Once"] },
    resolve(failure, action) {
        const retry = action === "Retry Once"
        const decision = failure === "Lost Response" ? "uncertain" : failure === "Queue Full" ? "retry" : "rejected"
        const output = `errors.classifyWrite(error) // "${decision}"\n${retry ? 'return reply("Pong!")' : "return first"}`
        if (failure === "Lost Response") {
            return {
                tone: retry ? "warning" : "info",
                heading: retry ? "Possible Double Reply" : "Check the Channel",
                output,
                explanation: retry
                    ? "The first reply may already be visible. A second call could post another Pong!"
                    : "The request went out, but the response never arrived. Check for the first reply before sending again",
            }
        }
        if (failure === "Queue Full") {
            return {
                tone: retry ? "success" : "info",
                heading: retry ? "No Duplicate Risk" : "No Reply Sent",
                output,
                explanation: retry
                    ? "The full queue blocked the first request locally. Once space opens up, the bot can retry safely"
                    : "The queue filled before the request left the bot. Stopping here leaves the command unanswered",
            }
        }
        return {
            tone: retry ? "warning" : "info",
            heading: retry ? "Still Missing Access" : "Fix Permissions First",
            output,
            explanation: retry
                ? "Fluxer refused the first reply. Sending the same request again cannot fix the missing permission"
                : "Fluxer refused the reply. Check View channel and Send messages on the bot’s role and the channel",
        }
    },
})
