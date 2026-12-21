// @ts-check

/**
 * Parameters declared on a path apply to every method. Overrides must match both name and location.
 * Keep references intact so the generator still rejects parameter forms it cannot represent
 * @param {{ parameters?: any[] }} item
 * @param {{ parameters?: any[] }} operation
 */
export function operationParameters(item, operation) {
    const local = operation.parameters ?? []
    if (!item.parameters?.length) return local
    const inherited = item.parameters.filter(
        (shared) =>
            typeof shared.name !== "string" ||
            !local.some((param) => param.name === shared.name && param.in === shared.in),
    )
    return [...inherited, ...local]
}
