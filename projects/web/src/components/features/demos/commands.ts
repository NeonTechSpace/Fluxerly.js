import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "Who Can Run Each Command?",
    intro: "Try !mod as a member, then as a moderator. Switch to !owner to check the same sender",
    first: { label: "Command", options: ["!mod", "!owner"] },
    second: { label: "Sender", options: ["Member", "Moderator", "Owner"] },
    resolve(command, sender) {
        const message = `${sender} → ${command}`
        if (command === "!mod") {
            if (sender === "Member") {
                return {
                    tone: "warning",
                    heading: "Permission Missing",
                    output: `${message}\nBlocked !mod: Using this command requires these permissions: Manage messages`,
                    explanation: "This member lacks Manage messages. The guard stops the handler and the bot replies with the missing permission",
                }
            }
            return {
                tone: "success",
                heading: "Permission Confirmed",
                output: `${message}\nModeration Check Passed`,
                explanation: sender === "Moderator"
                    ? "The moderator role grants Manage messages in this channel, so the handler sends a confirmation"
                    : "The community owner already has Manage messages, even without the moderator role",
            }
        }
        if (sender === "Owner") {
            return {
                tone: "success",
                heading: "Owner Confirmed",
                output: `${message}\nOwner command accepted`,
                explanation: "The sender’s ID matches the community owner’s ID, so the handler runs",
            }
        }
        return {
            tone: "warning",
            heading: "Owner Required",
            output: `${message}\nBlocked !owner: This command is restricted to the community owner`,
            explanation: sender === "Moderator"
                ? "Manage messages allows !mod. Only the community owner passes the guard for !owner"
                : "This command checks who owns the community. The member’s ID fails that check before the handler runs",
        }
    },
})
