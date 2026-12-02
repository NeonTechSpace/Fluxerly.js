import {
    API,
    ModifierFlags,
    NodeBuilderFlags,
    SignatureKind,
    SymbolFlags,
    type IndexInfo,
    type NodeHandle,
    type Project,
    type Signature,
    type Symbol as TypeScriptSymbol,
    type Type,
    type TypeParameter,
    type TypeReference,
} from "typescript/unstable/sync"
import { isTypeReferenceNode, type ModifiersBase, type Node } from "typescript/unstable/ast"

const displayFlags = NodeBuilderFlags.NoTruncation
const batchChunkSize = 1024
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

/** Exported client types whose members, and whose namespace-object members, form the public operation surface */
const rootClients = ["Client", "OAuthClient", "WebhookClient"] as const

export interface PublicObjectField {
    readonly key: string
    readonly name: string
    readonly type: string
    readonly optional: boolean
    readonly nullable: boolean
}

export interface PublicObjectSchema {
    readonly name: string
    readonly fields: readonly PublicObjectField[]
    readonly variants: readonly string[]
}

export interface PublicOperationSchema {
    readonly key: string
    readonly signature: string
}

/** A non-callable client member, such as a namespace object or a local state value */
export interface PublicMemberSchema {
    readonly key: string
    readonly type: string
}

export interface PublicFieldInventories {
    readonly default: PublicFieldInventory
    readonly native: PublicFieldInventory
}

export interface PublicFieldInventory {
    readonly members: readonly PublicMemberSchema[]
    readonly operations: Readonly<Record<string, PublicOperationSchema>>
    readonly objects: Readonly<Record<string, PublicObjectSchema>>
}

let publicFieldInventoryCache: PublicFieldInventories | undefined

// Splits the TypeScript checker's canonical typeToString display of a field type into its top-level union members, so
// field types are recorded in a stable member order
function splitTopLevel(value: string, separator: string): readonly string[] {
    const result: string[] = []
    let start = 0
    let round = 0
    let square = 0
    let curly = 0
    let angle = 0
    for (let index = 0; index < value.length; index += 1) {
        const character = value[index]
        if (character === "(") round += 1
        else if (character === ")") round -= 1
        else if (character === "[") square += 1
        else if (character === "]") square -= 1
        else if (character === "{") curly += 1
        else if (character === "}") curly -= 1
        else if (character === "<") angle += 1
        else if (character === ">" && value[index - 1] !== "=") angle -= 1
        else if (character === separator && round === 0 && square === 0 && curly === 0 && angle === 0) {
            result.push(value.slice(start, index).trim())
            start = index + 1
        }
    }
    result.push(value.slice(start).trim())
    return result.filter(Boolean)
}

function hasTopLevelUnionMember(type: string, member: "null" | "undefined"): boolean {
    return splitTopLevel(type, "|").some((part) => part === member)
}

function exportedSymbols(project: Project, entrypoint: "src/index.ts" | "src/effect.ts") {
    const source = project.program.getSourceFile(entrypoint)
    if (source === undefined) throw new Error(`${entrypoint} was not loaded`)
    const module = project.checker.getSymbolAtLocation(source)
    if (module === undefined) throw new Error(`${entrypoint} is not a module`)
    return new Map(project.checker.getExportsOfModule(module).map((symbol) => [symbol.name, symbol]))
}

const isSdkSourcePath = (path: string): boolean => /\/projects\/sdk\/src\//i.test(path)

// Well-known symbol members such as Symbol.asyncDispose are local lifetime hooks, not data fields, and their
// compiler-assigned names are not stable between runs
const isDataProperty = (property: TypeScriptSymbol): boolean => !property.name.startsWith("__@")

const isSdkDeclared = (symbol: TypeScriptSymbol): boolean =>
    symbol.declarations.some((declaration) => isSdkSourcePath(String(declaration.path)))

/** Per-project memoization and batching over TypeScript's sync IPC checker, shared across both entry points */
class CheckerCache {
    readonly #project: Project
    readonly #aliasedSymbols = new Map<number, TypeScriptSymbol>()
    readonly #declaredTypes = new Map<number, Type>()
    readonly #symbolTypes = new Map<number, Type | undefined>()
    readonly #typeStrings = new Map<number, string>()
    readonly #propertiesOfType = new Map<number, readonly TypeScriptSymbol[]>()
    readonly #publicDataProperty = new Map<number, boolean>()
    readonly #indexInfos = new Map<number, readonly IndexInfo[]>()
    readonly #callSignatures = new Map<number, readonly Signature[]>()
    readonly #constructSignatures = new Map<number, readonly Signature[]>()
    readonly #returnTypes = new Map<number, Type | undefined>()
    readonly #typeParamConstraints = new Map<number, Type | undefined>()
    readonly #typeArguments = new Map<number, readonly Type[]>()
    readonly #annotationTypes = new Map<string, readonly Type[]>()

    constructor(project: Project) {
        this.#project = project
    }

    resolvedSymbol(symbol: TypeScriptSymbol): TypeScriptSymbol {
        if (!(symbol.flags & SymbolFlags.Alias)) return symbol
        let resolved = this.#aliasedSymbols.get(symbol.id)
        if (resolved === undefined) {
            resolved = this.#project.checker.getAliasedSymbol(symbol)
            this.#aliasedSymbols.set(symbol.id, resolved)
        }
        return resolved
    }

    declaredType(exported: TypeScriptSymbol): Type {
        const resolved = this.resolvedSymbol(exported)
        let declared = this.#declaredTypes.get(resolved.id)
        if (declared === undefined) {
            declared = this.#project.checker.getDeclaredTypeOfSymbol(resolved)
            this.#declaredTypes.set(resolved.id, declared)
        }
        return declared
    }

    declaredVariants(exported: TypeScriptSymbol): readonly Type[] {
        const declared = this.declaredType(exported)
        return declared.isUnionType() ? declared.getTypes() : [declared]
    }

    typeString(type: Type): string {
        let displayed = this.#typeStrings.get(type.id)
        if (displayed === undefined) {
            displayed = this.#project.checker.typeToString(type, undefined, displayFlags)
            this.#typeStrings.set(type.id, displayed)
        }
        return displayed
    }

    propertiesOfType(type: Type): readonly TypeScriptSymbol[] {
        let properties = this.#propertiesOfType.get(type.id)
        if (properties === undefined) {
            properties = this.#project.checker.getPropertiesOfType(type)
            this.#propertiesOfType.set(type.id, properties)
        }
        return properties
    }

    // Private and protected class members are implementation state that callers cannot read, not public fields
    isPublicDataProperty(property: TypeScriptSymbol): boolean {
        const cached = this.#publicDataProperty.get(property.id)
        if (cached !== undefined) return cached
        const result =
            isDataProperty(property) &&
            !property.declarations.some(
                (declaration) =>
                    (((declaration.resolve(this.#project) as Partial<ModifiersBase> | undefined)?.modifierFlags ??
                        ModifierFlags.None) &
                        (ModifierFlags.Private | ModifierFlags.Protected)) !==
                    0,
            )
        this.#publicDataProperty.set(property.id, result)
        return result
    }

    typesOfSymbols(symbols: readonly TypeScriptSymbol[]): (Type | undefined)[] {
        if (symbols.length === 0) return []
        const uncached: TypeScriptSymbol[] = []
        const seen = new Set<number>()
        for (const symbol of symbols) {
            if (!this.#symbolTypes.has(symbol.id) && !seen.has(symbol.id)) {
                seen.add(symbol.id)
                uncached.push(symbol)
            }
        }
        for (let offset = 0; offset < uncached.length; offset += batchChunkSize) {
            const batch = uncached.slice(offset, offset + batchChunkSize)
            const types = this.#project.checker.getTypeOfSymbol(batch)
            for (let index = 0; index < batch.length; index += 1) {
                this.#symbolTypes.set(batch[index]!.id, types[index])
            }
        }
        return symbols.map((symbol) => this.#symbolTypes.get(symbol.id))
    }

    typeOfSymbol(symbol: TypeScriptSymbol): Type | undefined {
        if (this.#symbolTypes.has(symbol.id)) return this.#symbolTypes.get(symbol.id)
        const type = this.#project.checker.getTypeOfSymbol(symbol)
        this.#symbolTypes.set(symbol.id, type)
        return type
    }

    indexInfosOfType(type: Type): readonly IndexInfo[] {
        let infos = this.#indexInfos.get(type.id)
        if (infos === undefined) {
            infos = this.#project.checker.getIndexInfosOfType(type)
            this.#indexInfos.set(type.id, infos)
        }
        return infos
    }

    signaturesOfType(type: Type, kind: SignatureKind): readonly Signature[] {
        const table = kind === SignatureKind.Call ? this.#callSignatures : this.#constructSignatures
        let signatures = table.get(type.id)
        if (signatures === undefined) {
            signatures = this.#project.checker.getSignaturesOfType(type, kind)
            table.set(type.id, signatures)
        }
        return signatures
    }

    returnTypeOfSignature(signature: Signature): Type | undefined {
        if (this.#returnTypes.has(signature.id)) return this.#returnTypes.get(signature.id)
        const returned = this.#project.checker.getReturnTypeOfSignature(signature)
        this.#returnTypes.set(signature.id, returned)
        return returned
    }

    constraintOfTypeParameter(parameter: TypeParameter): Type | undefined {
        if (this.#typeParamConstraints.has(parameter.id)) return this.#typeParamConstraints.get(parameter.id)
        const constraint = this.#project.checker.getConstraintOfTypeParameter(parameter)
        this.#typeParamConstraints.set(parameter.id, constraint)
        return constraint
    }

    typeArguments(type: TypeReference): readonly Type[] {
        let args = this.#typeArguments.get(type.id)
        if (args === undefined) {
            args = this.#project.checker.getTypeArguments(type)
            this.#typeArguments.set(type.id, args)
        }
        return args
    }

    // The checker flattens a union alias written inside another union, or widened by an optional marker, into its
    // members, so the resolved type alone loses names such as AuditLogChangeValue in `newValue?: AuditLogChangeValue`.
    // Each type reference in an SDK declaration's own annotation is resolved in a single batch per traversal step
    annotationReferenceTypes(declarations: readonly (NodeHandle | undefined)[]): readonly Type[] {
        const keys: string[] = []
        const uncachedSlices: { readonly key: string; readonly start: number; readonly count: number }[] = []
        const nodesToQuery: Node[] = []
        const seenUncached = new Set<string>()
        for (const declaration of declarations) {
            if (declaration === undefined || !isSdkSourcePath(String(declaration.path))) continue
            const key = `${declaration.path}:${declaration.index}`
            keys.push(key)
            if (this.#annotationTypes.has(key) || seenUncached.has(key)) continue
            seenUncached.add(key)
            const annotation = (declaration.resolve(this.#project) as { readonly type?: Node } | undefined)?.type
            if (annotation === undefined) {
                this.#annotationTypes.set(key, [])
                continue
            }
            const start = nodesToQuery.length
            const collect = (node: Node): void => {
                if (isTypeReferenceNode(node)) nodesToQuery.push(node)
                node.forEachChild(collect)
            }
            collect(annotation)
            const count = nodesToQuery.length - start
            if (count === 0) this.#annotationTypes.set(key, [])
            else uncachedSlices.push({ key, start, count })
        }
        if (nodesToQuery.length > 0) {
            const queried: (Type | undefined)[] = new Array(nodesToQuery.length)
            for (let offset = 0; offset < nodesToQuery.length; offset += batchChunkSize) {
                const batch = nodesToQuery.slice(offset, offset + batchChunkSize)
                const batchTypes = this.#project.checker.getTypeAtLocation(batch)
                for (let index = 0; index < batch.length; index += 1) queried[offset + index] = batchTypes[index]
            }
            for (const slice of uncachedSlices) {
                const types: Type[] = []
                for (let offset = 0; offset < slice.count; offset += 1) {
                    const resolved = queried[slice.start + offset]
                    if (resolved !== undefined) types.push(resolved)
                }
                this.#annotationTypes.set(slice.key, types)
            }
        }
        const collected: Type[] = []
        for (const key of keys) {
            const types = this.#annotationTypes.get(key)
            if (types !== undefined) for (const type of types) collected.push(type)
        }
        return collected
    }
}

/** The SDK-declared data properties of an exported type's declared type, grouped by name across union variants */
function sdkProperties(cache: CheckerCache, variants: readonly Type[]) {
    const byName = new Map<string, TypeScriptSymbol[]>()
    for (const variant of variants)
        for (const property of cache.propertiesOfType(variant))
            if (cache.isPublicDataProperty(property)) {
                let list = byName.get(property.name)
                if (list === undefined) {
                    list = []
                    byName.set(property.name, list)
                }
                list.push(property)
            }
    return [...byName]
        .filter(([, properties]) => properties.some(isSdkDeclared))
        .sort(([left], [right]) => compareText(left, right))
}

function objectSchema(
    cache: CheckerCache,
    name: string,
    exported: TypeScriptSymbol,
    groupedProperties: readonly [string, TypeScriptSymbol[]][],
): PublicObjectSchema | undefined {
    const declared = cache.declaredType(exported)
    const variants = declared.isUnionType() ? declared.getTypes() : [declared]
    const fields = groupedProperties.map(([propertyName, properties]) => {
        const displayedTypes = properties.flatMap((property) => {
            const propertyType = cache.typeOfSymbol(property)
            if (propertyType === undefined) throw new Error(`${name}.${propertyName} has no type`)
            return splitTopLevel(cache.typeString(propertyType), "|")
        })
        if (properties.length < variants.length) displayedTypes.push("undefined")
        const fieldType = [...new Set(displayedTypes)].sort(compareText).join(" | ")
        return Object.freeze({
            key: `${name}.${propertyName}`,
            name: propertyName,
            type: fieldType,
            optional: hasTopLevelUnionMember(fieldType, "undefined"),
            nullable: hasTopLevelUnionMember(fieldType, "null"),
        })
    })
    if (fields.length === 0) return undefined
    return Object.freeze({
        name,
        fields: Object.freeze(fields),
        variants: Object.freeze(
            declared.isUnionType()
                ? declared
                      .getTypes()
                      .map((variant) => cache.typeString(variant))
                      .sort(compareText)
                : [],
        ),
    })
}

/**
 * Walks checker types and collects every exported type name they reach. A type reaches the exported types named by
 * its alias or symbol, its type and alias arguments, its union and intersection members, and the parameters, type
 * parameter constraints and returns of its signatures. Anonymous and SDK-declared structural types are walked through
 * their properties and index signatures. An exported type is then expanded through its declared union variants and
 * SDK-declared properties. External library types such as Promise or Effect are walked only through their type
 * arguments. Visited type ids and collected names guard against cycles
 */
function reachableExportedTypes(cache: CheckerCache, exports: ReadonlyMap<string, TypeScriptSymbol>) {
    const exportNames = new Map<number, string>()
    for (const name of [...exports.keys()].sort(compareText)) {
        const symbol = cache.resolvedSymbol(exports.get(name)!)
        if (!exportNames.has(symbol.id)) exportNames.set(symbol.id, name)
    }
    const exportName = (type: Type): string | undefined => {
        const alias = type.getAliasSymbol()
        const aliased = alias === undefined ? undefined : exportNames.get(alias.id)
        if (aliased !== undefined) return aliased
        const symbol = type.getSymbol()
        return symbol === undefined ? undefined : exportNames.get(symbol.id)
    }
    const visitedTypes = new Set<number>()
    const names = new Set<string>()
    const pending: Type[] = []
    const visit = (type: Type | undefined): void => {
        if (type !== undefined) pending.push(type)
    }
    const visitSymbols = (symbols: readonly TypeScriptSymbol[]): void => {
        if (symbols.length === 0) return
        for (const type of cache.typesOfSymbols(symbols)) visit(type)
        const declarations: NodeHandle[] = []
        for (const symbol of symbols) for (const declaration of symbol.declarations) declarations.push(declaration)
        for (const type of cache.annotationReferenceTypes(declarations)) visit(type)
    }
    const visitSignatures = (type: Type): void => {
        const parameters: TypeScriptSymbol[] = []
        const signatureDeclarations: (NodeHandle | undefined)[] = []
        for (const kind of [SignatureKind.Call, SignatureKind.Construct])
            for (const signature of cache.signaturesOfType(type, kind)) {
                for (const parameter of signature.getTypeParameters()) visit(cache.constraintOfTypeParameter(parameter))
                for (const parameter of signature.getParameters()) parameters.push(parameter)
                visit(cache.returnTypeOfSignature(signature))
                signatureDeclarations.push(signature.declaration)
            }
        visitSymbols(parameters)
        for (const type of cache.annotationReferenceTypes(signatureDeclarations)) visit(type)
    }
    const visitStructure = (type: Type, properties: readonly TypeScriptSymbol[]): void => {
        visitSymbols(properties)
        for (const index of cache.indexInfosOfType(type)) visit(index.valueType)
        visitSignatures(type)
    }
    const expand = (name: string): void => {
        if (names.has(name)) return
        names.add(name)
        const variants = cache.declaredVariants(exports.get(name)!)
        for (const variant of variants) {
            if (variants.length > 1) visit(variant)
            for (const index of cache.indexInfosOfType(variant)) visit(index.valueType)
            visitSignatures(variant)
        }
        const allProperties: TypeScriptSymbol[] = []
        for (const [, properties] of sdkProperties(cache, variants))
            for (const property of properties) allProperties.push(property)
        visitSymbols(allProperties)
    }
    const drain = (): void => {
        while (pending.length > 0) {
            const type = pending.pop()!
            if (visitedTypes.has(type.id)) continue
            visitedTypes.add(type.id)
            if (type.isIntrinsicType() || type.isLiteralType() || type.isTemplateLiteralType()) continue
            for (const argument of type.getAliasTypeArguments()) visit(argument)
            const name = exportName(type)
            if (name !== undefined) expand(name)
            if (type.isUnionType() || type.isIntersectionType()) {
                for (const member of type.getTypes()) visit(member)
                continue
            }
            if (type.isTypeParameter()) {
                visit(cache.constraintOfTypeParameter(type))
                continue
            }
            if (type.isIndexedAccessType()) {
                visit(type.getObjectType())
                visit(type.getIndexType())
                continue
            }
            if (type.isIndexType() || type.isStringMappingType()) {
                visit(type.getTarget())
                continue
            }
            if (type.isConditionalType()) {
                for (const branch of [
                    type.getCheckType(),
                    type.getExtendsType(),
                    type.getTrueType(),
                    type.getFalseType(),
                ])
                    visit(branch)
                continue
            }
            if (type.isSubstitutionType()) {
                visit(type.getBaseType())
                continue
            }
            if (type.isTypeReference()) for (const argument of cache.typeArguments(type)) visit(argument)
            if (name !== undefined || !type.isObjectType()) continue
            const symbol = type.getSymbol()
            if (symbol === undefined || symbol.name.startsWith("__") || isSdkDeclared(symbol))
                visitStructure(
                    type,
                    cache.propertiesOfType(type).filter((property) => cache.isPublicDataProperty(property)),
                )
        }
    }
    return {
        visitAll: (symbols: readonly TypeScriptSymbol[]): void => {
            visitSymbols(symbols)
            drain()
        },
        names: (): readonly string[] => [...names].sort(compareText),
    }
}

/**
 * Reads every member of the root clients and of their namespace objects. A callable member is an operation keyed by
 * its owner type, such as Messages.fetch. Any other member is recorded with its displayed type, and a member typed by
 * an exported interface is walked as a namespace object
 */
function publicClientMembers(cache: CheckerCache, exports: ReadonlyMap<string, TypeScriptSymbol>) {
    const operations = new Map<string, { readonly signature: string; readonly symbol: TypeScriptSymbol }>()
    const members: {
        readonly key: string
        readonly type: string
        readonly symbol: TypeScriptSymbol
        readonly namespace?: string
    }[] = []
    const queue: string[] = [...rootClients]
    const visited = new Set<string>()
    while (queue.length > 0) {
        const owner = queue.shift()!
        if (visited.has(owner)) continue
        visited.add(owner)
        const exported = exports.get(owner)
        if (exported === undefined) throw new Error(`${owner} is not exported`)
        const ownerType = cache.declaredType(exported)
        const publicMembers = cache.propertiesOfType(ownerType).filter((member) => cache.isPublicDataProperty(member))
        const memberTypes = cache.typesOfSymbols(publicMembers)
        for (let index = 0; index < publicMembers.length; index += 1) {
            const member = publicMembers[index]!
            const key = `${owner}.${member.name}`
            const memberType = memberTypes[index]
            if (memberType === undefined) throw new Error(`${key} has no type`)
            const display = cache.typeString(memberType)
            if (cache.signaturesOfType(memberType, SignatureKind.Call).length > 0) {
                operations.set(key, { signature: display, symbol: member })
                continue
            }
            const namespace = memberType.getSymbol()?.name
            const isNamespace = namespace !== undefined && exports.has(namespace)
            members.push({ key, type: display, symbol: member, ...(isNamespace ? { namespace } : {}) })
            if (isNamespace) queue.push(namespace)
        }
    }
    return {
        operations: [...operations].sort(([left], [right]) => compareText(left, right)),
        members: members.sort((left, right) => compareText(left.key, right.key)),
    }
}

/**
 * Derives the current public operation, request and response shape of both entry points from the compiler's canonical
 * source model, loading the project once
 */
export function publicFieldInventories(): PublicFieldInventories {
    if (publicFieldInventoryCache !== undefined) return publicFieldInventoryCache
    const api = new API({ cwd: process.cwd() })
    try {
        const snapshot = api.updateSnapshot({ openProjects: ["tsconfig.json"] })
        const project = snapshot.getProjects().find((candidate) => candidate.configFileName.endsWith("/tsconfig.json"))
        if (project === undefined) throw new Error("TypeScript project was not loaded")
        const cache = new CheckerCache(project)
        publicFieldInventoryCache = Object.freeze({
            default: entrypointInventory(project, cache, "src/index.ts"),
            native: entrypointInventory(project, cache, "src/effect.ts"),
        })
        return publicFieldInventoryCache
    } finally {
        api.close()
    }
}

function entrypointInventory(
    project: Project,
    cache: CheckerCache,
    entrypoint: "src/index.ts" | "src/effect.ts",
): PublicFieldInventory {
    const exports = exportedSymbols(project, entrypoint)
    const clientMembers = publicClientMembers(cache, exports)
    const walker = reachableExportedTypes(cache, exports)
    const operations: Record<string, PublicOperationSchema> = {}
    const rootSymbols: TypeScriptSymbol[] = []
    for (const [key, { signature, symbol }] of clientMembers.operations) {
        operations[key] = Object.freeze({ key, signature })
        rootSymbols.push(symbol)
    }
    // Local state values such as Client.state are public shapes too. Namespace objects are covered by their operations
    for (const member of clientMembers.members) if (member.namespace === undefined) rootSymbols.push(member.symbol)
    walker.visitAll(rootSymbols)

    const reachableNames = walker.names()
    const groupedByName = new Map<string, [string, TypeScriptSymbol[]][]>()
    const propertiesToWarm: TypeScriptSymbol[] = []
    for (const name of reachableNames) {
        const grouped = sdkProperties(cache, cache.declaredVariants(exports.get(name)!))
        groupedByName.set(name, grouped)
        for (const [, properties] of grouped) for (const property of properties) propertiesToWarm.push(property)
    }
    cache.typesOfSymbols(propertiesToWarm)

    const objects: Record<string, PublicObjectSchema> = {}
    for (const name of reachableNames) {
        const schema = objectSchema(cache, name, exports.get(name)!, groupedByName.get(name)!)
        if (schema !== undefined) objects[name] = schema
    }
    return Object.freeze({
        members: Object.freeze(clientMembers.members.map(({ key, type }) => Object.freeze({ key, type }))),
        operations: Object.freeze(operations),
        objects: Object.freeze(objects),
    })
}
