import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "Did the Reply Arrive?",
    intro: "Make the first reply to !ping fail. Compare send attempts with delivered replies",
    first: { label: "First Response", options: ["429 Rate Limit", "403 Forbidden"] },
    second: { label: "Count", options: ["Send Attempts", "Delivered"] },
    resolve(response, count) {
        const limited = response === "429 Rate Limit"
        const tone = limited ? "success" : "warning"
        if (count === "Send Attempts") {
            return {
                tone,
                heading: limited ? "Two Send Attempts" : "One Rejected Attempt",
                output: limited
                    ? 'const sent = await bot.say("!ping")\nassert.equal(sent.length, 2)'
                    : 'assert.equal((await bot.say("!ping")).length, 1)\nassert.equal(bot.failures().length, 1)',
                explanation: limited
                    ? "The SDK waits for the rate limit to lift and retries. The test sees both the rejected send and the retry"
                    : "The bot lacks permission to reply. The test counts the rejected attempt and checks the expected failure",
            }
        }
        return {
            tone,
            heading: limited ? "One Reply Delivered" : "No Reply Delivered",
            output: limited
                ? 'const turn = await bot.turn("!ping")\nassert.equal(turn.replies.length, 1)'
                : 'assert.equal((await bot.turn("!ping")).replies.length, 0)\nassert.equal(bot.failures().length, 1)',
            explanation: limited
                ? "Only the retry succeeds. The turn records the single reply that reached the channel"
                : "The channel gets no reply. Checking the commands.failed record marks the failure as expected before shutdown",
        }
    },
})
