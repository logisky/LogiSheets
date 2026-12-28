import type {ClipboardProblem, PasteOutcome} from './index'

/**
 * What a view reports about its clipboard. `problem` says why nothing
 * happened; the paste fields are what a paste that did happen left out. The
 * engine has no messages of its own: wording them is the host's.
 */
export type ClipboardEventInfo =
    | {action: 'copy' | 'cut'; problem: ClipboardProblem}
    | ({action: 'paste'} & PasteOutcome)
