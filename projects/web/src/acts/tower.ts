// The tower beside the steps. The disc of the step across the middle of the screen shines, whole and in its own shape
export function mount(tower: HTMLElement) {
    const discs = [...tower.querySelectorAll<HTMLElement>("[data-floor]")]
    const steps = [...tower.querySelectorAll<HTMLElement>("section[id]")]
    // The last step stands on the base, so the whole tower shines with it
    const show = (index: number) => {
        for (const disc of discs) disc.toggleAttribute("data-lit", disc.dataset.floor === String(index) || index === steps.length - 1)
    }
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
        for (const disc of discs) disc.removeAttribute("data-lit")
    }
}
