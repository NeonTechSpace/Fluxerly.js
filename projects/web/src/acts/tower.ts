// The tower beside the steps. The disc of the step across the middle of the screen slides out and shines
export function mount(tower: HTMLElement) {
    const discs = [...tower.querySelectorAll<HTMLElement>("[data-disc]")]
    const steps = [...tower.querySelectorAll<HTMLElement>("section[id]")]
    const show = (index: number) => discs.forEach((disc, at) => disc.toggleAttribute("data-out", at === index))
    show(0)
    const reading = new IntersectionObserver(
        (entries) => {
            for (const entry of entries) if (entry.isIntersecting) show(steps.indexOf(entry.target as HTMLElement))
        },
        { rootMargin: "-46% 0px -53% 0px" },
    )
    for (const step of steps) reading.observe(step)
    return () => {
        reading.disconnect()
        for (const disc of discs) disc.removeAttribute("data-out")
    }
}
