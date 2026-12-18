import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "Try the First Reply",
    intro: "Change the bot’s prefix, then pick the message that gets a reply",
    first: { label: "Bot Prefix", options: ["!", "?"] },
    second: { label: "Incoming Message", options: ["!ping", "?ping"] },
    resolve(prefix, message) {
        if (message === `${prefix}ping`) {
            return {
                tone: "success",
                heading: "Command Matched",
                output: `Member  ${message}\nBot     Pong!`,
                explanation: "The prefix matches and the bot knows the ping command, so it replies in the same channel",
            }
        }
        return {
            tone: "info",
            heading: "No Reply",
            output: `Member  ${message}\nBot     (silent)`,
            explanation: `The bot only listens for commands starting with ${prefix} here. Send ${prefix}ping to run the command`,
        }
    },
})
