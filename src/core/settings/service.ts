import {tokens} from '@/ui/theme/tokens'

// TODO: move the configs related to view to the view service
export const SETTINGS = {
    // The toolbar's two rows; the docks and the review panel start below.
    topBar: `${parseInt(tokens.size.topRow) + parseInt(tokens.size.ribbon)}px`,
}

/** The size of the row and column headers, which meet at the top left. */
export const LeftTop = {width: 32, height: 24}
