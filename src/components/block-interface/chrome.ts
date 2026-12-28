/**
 * The block chrome's colours — the outline, the header bars, the two round
 * buttons, the drag ghost — as roles over the app's tokens.
 *
 * A block is the only thing on the sheet that is permanently outlined, so
 * whatever colour it wears, the user sees it all day on every block at once.
 * Hence **quiet at rest, present on interaction**:
 *
 * - at rest a 1px pale-green hairline, barely more than a table rule —
 *   enough to say "these cells belong together", not enough to compete with
 *   the data;
 * - on hover (or on a block paired with the hovered one) 2px of the
 *   selection green, which is what makes the outline something you can aim
 *   at and grab;
 * - the header bars are flat navy, the app's one dark surface, and only show
 *   with the pointer on the block.
 */
import {tokens} from '@/ui/theme'

const {color} = tokens

/** Hairline around a block nobody is pointing at. */
export const BLOCK_BORDER_REST = color.lineSelection

/** The outline of the block under the pointer (and of its pair). */
export const BLOCK_BORDER_ACTIVE = color.greenDeep

/** Title bar and field-name headers. */
export const BLOCK_TITLE_BG = color.ink
export const BLOCK_FIELD_BG = color.ink

/**
 * The two bars sit on the outline as one piece: the name tab, then the field
 * names, then the block. Heights in px; `y` offsets are derived from them.
 */
export const BLOCK_TITLE_HEIGHT = 24
export const BLOCK_FIELD_HEIGHT = 30
export const BLOCK_BAR_RADIUS = '4px'
/** The rule between two field names. */
export const BLOCK_FIELD_RULE = color.inkLine
/** The block glyph on the name tab. */
export const BLOCK_TITLE_ICON = color.greenSheet

/** Hover state for a field header (they are clickable: sort / reorder). */
export const BLOCK_FIELD_BG_HOVER = color.inkHover

/** Text on any of the filled surfaces above. */
export const BLOCK_ON_SURFACE = color.onInk

/** Round buttons (settings, add row) that hang off the outline on hover. */
export const BLOCK_BUTTON = color.greenDeep
export const BLOCK_BUTTON_HOVER = color.greenContent

/** Wash inside the drop ghost while a block is being dragged. */
export const BLOCK_GHOST_FILL = color.selectionWash

/** Where a dragged field header would land. */
export const BLOCK_DROP_LINE = color.greenSheet

/** A drop that would overlap something, or numbers not to be trusted. */
export const BLOCK_INVALID = color.warning
export const BLOCK_INVALID_FILL = color.warningWash
