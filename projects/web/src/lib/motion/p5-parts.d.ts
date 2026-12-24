// p5 ships its types for the whole library only. The core build is the same class without the parts added to it, and each
// part is a function that adds itself
declare module "p5/core" {
    import P5 from "p5"
    export default P5
}

declare module "p5/shape" {
    import type P5 from "p5"
    const add: (core: typeof P5) => void
    export default add
}

declare module "p5/color" {
    import type P5 from "p5"
    const add: (core: typeof P5) => void
    export default add
}

declare module "p5/math" {
    import type P5 from "p5"
    const add: (core: typeof P5) => void
    export default add
}
