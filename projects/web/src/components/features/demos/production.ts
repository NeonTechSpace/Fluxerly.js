import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "Simulate a Bot Restart",
    intro: "In this restart, Fluxer accepts sessions under 60 seconds old. Can the bot handle messages?",
    first: { label: "Saved Session Age", options: ["15 Seconds", "60 Seconds"] },
    second: { label: "Message Worker", options: ["Running", "Stopped"] },
    resolve(age, worker) {
        const resumed = age === "15 Seconds"
        const output = `[lifecycle.ready] mode=${resumed ? "resume" : "identify"}\ncriticalWorker=${worker.toLowerCase()}`
        if (worker === "Stopped") {
            return {
                tone: "warning",
                heading: "Bot Not Ready",
                output,
                explanation: resumed
                    ? "The shard resumed, but the message worker stopped. Restore its subscription before reporting the bot ready"
                    : "The shard opened a new session, but the message worker stopped. Restore its subscription to receive messages",
            }
        }
        return {
            tone: "success",
            heading: resumed ? "Ready After Resume" : "Ready on a New Session",
            output,
            explanation: resumed
                ? "Fluxer accepted the saved session and replayed the events it kept. The worker can handle new messages"
                : "At 60 seconds the snapshot expires. The worker can handle new messages, but the new session skips missed events",
        }
    },
})
