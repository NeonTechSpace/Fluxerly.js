// The crystals that rise beside the page burst when somebody presses one. They lie behind the page, so the press is matched by
// its place, and only where nothing else was meant
const tones = { cyan: "#46e3ef", violet: "#a57cff", gold: "#f0c36a" } as const

export function mount(water: HTMLElement) {
    const ended = new AbortController()
    const bubbles = [...water.querySelectorAll<HTMLElement>("[data-bubble]")]
    const shards = new Set<HTMLElement>()

    const burst = (bubble: HTMLElement, box: DOMRect) => {
        const tone = tones[bubble.dataset.bubble as keyof typeof tones]
        const zoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--page-zoom")) || 1
        bubble.style.visibility = "hidden"
        // It rises again from the bottom like all the others
        bubble.addEventListener("animationiteration", () => (bubble.style.visibility = ""), { once: true, signal: ended.signal })
        for (let index = 0; index < 12; index++) {
            const shard = document.createElement("i")
            const size = box.width / zoom / (1.3 + (index % 3) * 0.7)
            const angle = (index / 12) * Math.PI * 2 + 0.4
            const reach = box.width / zoom + 26 + ((index * 17) % 44)
            shard.style.cssText = `position:fixed;z-index:16;left:${(box.left + box.width / 2) / zoom}px;top:${(box.top + box.height / 2) / zoom}px;width:${size}px;height:${size}px;margin:${-size / 2}px;pointer-events:none;background:linear-gradient(135deg, #fff, ${tone} 55%);clip-path:polygon(${index % 2 ? "0 20%, 100% 0, 60% 100%" : "20% 0, 100% 60%, 0 100%"})`
            shards.add(shard)
            document.body.append(shard)
            const flight = shard.animate(
                [
                    { transform: "translate(0, 0) scale(1)", opacity: 1 },
                    { transform: `translate(${Math.cos(angle) * reach}px, ${Math.sin(angle) * reach + 18}px) rotate(${index % 2 ? 240 : -200}deg) scale(0.2)`, opacity: 0 },
                ],
                { duration: 620 + index * 30, easing: "cubic-bezier(0.16, 0.8, 0.3, 1)", fill: "forwards" },
            )
            const gone = () => {
                shards.delete(shard)
                shard.remove()
            }
            flight.finished.then(gone, gone)
        }
    }

    document.addEventListener(
        "click",
        (event) => {
            if (event.button !== 0 || (event.target as Element).closest("a, button, input, label, summary, pre, p, h2, h3, [data-toy]")) return
            for (const bubble of bubbles) {
                const box = bubble.getBoundingClientRect()
                if (box.width === 0 || bubble.style.visibility === "hidden") continue
                if (Math.hypot(event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2) > box.width / 2 + 10) continue
                burst(bubble, box)
                return
            }
        },
        { signal: ended.signal },
    )
    return () => {
        ended.abort()
        for (const shard of shards) shard.remove()
        for (const bubble of bubbles) bubble.style.visibility = ""
    }
}
