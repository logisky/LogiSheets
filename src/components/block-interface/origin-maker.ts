import type {BlockOrigin} from 'logisheets-engine'

/** Who made a block. `recorded`: signed at the time, not inferred since. */
export type Maker = {recorded: boolean} & (
    | {kind: 'user'}
    /** `name` for an agent from outside the app; absent for Watson. */
    | {kind: 'ai'; name?: string}
    | {kind: 'craft'; id: string}
    | {kind: 'unknown'}
)

/**
 * Read a block's maker off its origin, falling back to its owner — which is
 * all a file from before origins were recorded has to say.
 *
 * An unsigned origin is `unknown`, never the user: a record that guesses is
 * worse for an audit than one that says it does not know.
 */
export function makerOf(
    origin: Pick<BlockOrigin, 'author'> | undefined,
    owner: string,
    watsonId: string
): Maker {
    const author = origin?.author
    if (author === 'user') return {recorded: true, kind: 'user'}
    if (author === 'ai') return {recorded: true, kind: 'ai'}
    if (author?.startsWith('ai:'))
        return {recorded: true, kind: 'ai', name: author.slice(3).trim()}
    if (author?.startsWith('craft:'))
        return {recorded: true, kind: 'craft', id: author.slice(6)}
    if (owner === watsonId) return {recorded: false, kind: 'ai'}
    if (owner) return {recorded: false, kind: 'craft', id: owner}
    return {recorded: false, kind: 'unknown'}
}
