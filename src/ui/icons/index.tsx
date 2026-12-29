/**
 * The app's icons — one stroke family (Lucide, as in the design file) under
 * names that say what the icon MEANS here. Import from this module, never
 * from an icon package: swapping a glyph, or the whole family, is then one
 * line in this file (ESLint enforces it).
 *
 * Each one is an MUI `SvgIcon`, so `fontSize`, `color`, `sx` and the sizing
 * rules menus and buttons apply to icons all work as usual. Like MUI's own
 * icons, each carries a `data-testid` of the glyph's name plus `Icon`.
 */
import SvgIcon, {type SvgIconProps} from '@mui/material/SvgIcon'
import {
    AArrowDown,
    AArrowUp,
    ArrowDown,
    ArrowUp,
    ArrowUpRight,
    BadgeCheck,
    Baseline,
    Blocks,
    Bold,
    ChartColumn,
    Check,
    ChevronDown,
    ChevronRight,
    ChevronUp,
    CircleMinus,
    CircleQuestionMark,
    ClipboardPaste,
    ClipboardType,
    Columns3,
    Copy,
    Database,
    Download,
    Eraser,
    ExternalLink,
    Eye,
    EyeOff,
    FileText,
    FileUp,
    FlaskConical,
    Focus,
    FolderOpen,
    Funnel,
    FunnelX,
    Grid2x2,
    GripVertical,
    History,
    Image as ImageGlyph,
    ImageOff,
    Italic,
    Link,
    ListChecks,
    MessageSquarePlus,
    MessageSquareText,
    MessageSquareWarning,
    Minus,
    MoveDownLeft,
    MoveUpRight,
    PaintBucket,
    PaintRoller,
    Palette,
    PencilLine,
    Plus,
    Puzzle,
    Redo2,
    RefreshCw,
    Rows3,
    Save,
    SaveAll,
    ScrollText,
    Search,
    Settings,
    Sigma,
    SlidersHorizontal,
    Sparkles,
    Square,
    SquareFunction,
    Strikethrough,
    Table2,
    TableCellsMerge,
    TableProperties,
    Tag,
    Trash2,
    TriangleAlert,
    Underline,
    Undo2,
    Unlink,
    User,
    WrapText,
    X,
    type LucideIcon,
    Scissors,
} from 'lucide-react'
import {forwardRef, type ReactNode} from 'react'

const asArray = (sx: SvgIconProps['sx']) =>
    Array.isArray(sx) ? sx : sx ? [sx] : []

/** A Lucide glyph as an MUI icon. Strokes only: MUI's default fill is off. */
const icon = (glyph: LucideIcon) => {
    const Icon = forwardRef<SVGSVGElement, SvgIconProps>(
        ({sx, ...props}, ref) => (
            <SvgIcon
                ref={ref}
                component={glyph}
                inheritViewBox
                strokeWidth={1.75}
                data-testid={`${glyph.displayName}Icon`}
                {...props}
                sx={[{fill: 'none'}, ...asArray(sx)]}
            />
        )
    )
    Icon.displayName = glyph.displayName
    return Icon
}

/** A glyph Lucide has no equivalent of, drawn on the same 24px grid. */
const drawn = (name: string, body: ReactNode, fill = false) => {
    const Icon = forwardRef<SVGSVGElement, SvgIconProps>(
        ({sx, ...props}, ref) => (
            <SvgIcon
                ref={ref}
                stroke={fill ? 'none' : 'currentColor'}
                strokeWidth={1.75}
                strokeLinecap="round"
                strokeLinejoin="round"
                data-testid={`${name}Icon`}
                {...props}
                sx={[fill ? {} : {fill: 'none'}, ...asArray(sx)]}
            >
                {body}
            </SvgIcon>
        )
    )
    Icon.displayName = name
    return Icon
}

export const AddCommentIcon = icon(MessageSquarePlus)
export const AddIcon = icon(Plus)
export const AlertIcon = icon(TriangleAlert)
export const AnalysisIcon = icon(ChartColumn)
export const ArrowDownIcon = icon(ArrowDown)
export const ArrowUpIcon = icon(ArrowUp)
export const ArrowUpRightIcon = icon(ArrowUpRight)
export const BlocksIcon = icon(Blocks)
export const BoldIcon = icon(Bold)
export const ChartIcon = icon(ChartColumn)
export const CheckIcon = icon(Check)
export const FilterIcon = icon(Funnel)
export const FilterOffIcon = icon(FunnelX)
export const ChevronDownIcon = icon(ChevronDown)
export const ChevronRightIcon = icon(ChevronRight)
export const ChevronUpIcon = icon(ChevronUp)
export const ClearLayersIcon = icon(Eraser)
export const CloseIcon = icon(X)
export const ColumnsIcon = icon(Columns3)
export const CommentIcon = icon(MessageSquareText)
export const CraftIcon = icon(Puzzle)
export const DatabaseIcon = icon(Database)
export const DeleteIcon = icon(Trash2)
export const DownloadIcon = icon(Download)
export const CopyIcon = icon(Copy)
export const CutIcon = icon(Scissors)
export const DragHandleIcon = icon(GripVertical)
export const EditIcon = icon(PencilLine)
export const EraserIcon = icon(Eraser)
export const FileTextIcon = icon(FileText)
export const FillColorIcon = icon(PaintBucket)
export const FocusIcon = icon(Focus)
export const FolderOpenIcon = icon(FolderOpen)
export const FormulaIcon = icon(SquareFunction)
export const GridIcon = icon(Grid2x2)
export const HelpIcon = icon(CircleQuestionMark)
export const HiddenIcon = icon(EyeOff)
export const HistoryIcon = icon(History)
export const ImageIcon = icon(ImageGlyph)
export const ImageOffIcon = icon(ImageOff)
export const ItalicIcon = icon(Italic)
export const LinkIcon = icon(Link)
export const MergeCellsIcon = icon(TableCellsMerge)
export const NameTagIcon = icon(Tag)
export const NoteIcon = icon(MessageSquareWarning)
export const OpenInNewIcon = icon(ExternalLink)
export const PainterIcon = icon(PaintRoller)
export const PaletteIcon = icon(Palette)
export const PersonIcon = icon(User)
export const PivotIcon = icon(TableProperties)
export const RedoIcon = icon(Redo2)
export const RefreshIcon = icon(RefreshCw)
export const RemoveIcon = icon(CircleMinus)
export const ReviewModeIcon = icon(FlaskConical)
export const RowsIcon = icon(Rows3)
export const RuleIcon = icon(ListChecks)
export const SaveAsIcon = icon(SaveAll)
export const SaveIcon = icon(Save)
export const ScrollIcon = icon(ScrollText)
export const SearchIcon = icon(Search)
export const SendIcon = icon(ArrowUp)
export const SettingsIcon = icon(Settings)
export const SigmaIcon = icon(Sigma)
export const SparklesIcon = icon(Sparkles)
export const StopIcon = icon(Square)
export const StrikethroughIcon = icon(Strikethrough)
export const TableIcon = icon(Table2)
export const TextColorIcon = icon(Baseline)
export const TextDecreaseIcon = icon(AArrowDown)
export const TextIncreaseIcon = icon(AArrowUp)
export const TraceDependentsIcon = icon(MoveUpRight)
export const TracePrecedentsIcon = icon(MoveDownLeft)
export const TuneIcon = icon(SlidersHorizontal)
export const UnderlineIcon = icon(Underline)
export const UndoIcon = icon(Undo2)
export const UnlinkIcon = icon(Unlink)
export const UploadFileIcon = icon(FileUp)
export const VerifiedIcon = icon(BadgeCheck)
export const VisibleIcon = icon(Eye)
export const WrapTextIcon = icon(WrapText)
export const ZoomInIcon = icon(Plus)
export const ZoomOutIcon = icon(Minus)

export const DotIcon = drawn('Dot', <circle cx="12" cy="12" r="8" />, true)
export const StarIcon = drawn(
    'Star',
    <path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5-5.9-3.2-5.9 3.2 1.2-6.5L2.5 9.4l6.6-.9z" />,
    true
)

// A table with its frozen row and column tinted. Without the tint it would be
// `TableIcon`; Lucide's snowflake blurs into a blob at toolbar size.
export const FreezeIcon = drawn(
    'Freeze',
    <>
        <path
            d="M5 3h14a2 2 0 0 1 2 2v4H9v12H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"
            fill="currentColor"
            fillOpacity={0.25}
            stroke="none"
        />
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M3 9h18M9 3v18" />
    </>
)

// Lucide dropped brand marks; this is the outline the design file uses.
export const GithubIcon = drawn(
    'Github',
    <>
        <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
        <path d="M9 18c-4.51 2-5-2-7-2" />
    </>
)

/**
 * The border presets: a 2×2 cell frame, faint where the preset draws no
 * line. One function, so the ten cannot drift apart.
 */
type Edge = 'top' | 'right' | 'bottom' | 'left' | 'h' | 'v'
const EDGES: Record<Edge, string> = {
    top: 'M4 4h16',
    right: 'M20 4v16',
    bottom: 'M4 20h16',
    left: 'M4 4v16',
    h: 'M4 12h16',
    v: 'M12 4v16',
}
const border = (name: string, on: Edge[]) =>
    drawn(
        name,
        <>
            {(Object.keys(EDGES) as Edge[]).map((e) => (
                <path
                    key={e}
                    d={EDGES[e]}
                    {...(on.includes(e)
                        ? {}
                        : {strokeDasharray: '0.01 4', opacity: 0.6})}
                />
            ))}
        </>
    )

const OUTER: Edge[] = ['top', 'right', 'bottom', 'left']
export const BorderAllIcon = border('BorderAll', [...OUTER, 'h', 'v'])
export const BorderOuterIcon = border('BorderOuter', OUTER)
export const BorderInnerIcon = border('BorderInner', ['h', 'v'])
export const BorderHorizontalIcon = border('BorderHorizontal', ['h'])
export const BorderVerticalIcon = border('BorderVertical', ['v'])
export const BorderTopIcon = border('BorderTop', ['top'])
export const BorderRightIcon = border('BorderRight', ['right'])
export const BorderBottomIcon = border('BorderBottom', ['bottom'])
export const BorderLeftIcon = border('BorderLeft', ['left'])
export const BorderClearIcon = border('BorderClear', [])
export const PasteIcon = icon(ClipboardPaste)
export const PasteValuesIcon = icon(ClipboardType)
