import {useCallback, useEffect, useRef, useState} from 'react'
import type {FC, ReactNode} from 'react'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import {
    getLocale,
    setLocale,
    SUPPORTED_LOCALES,
    type Locale,
} from '@/core/i18n/i18n'
import {globalStore} from '@/store'
import {closePopoutWindow, openPopoutWindow} from '@/ui/popout-window'
import styles from './toolbar.module.scss'
import {
    getSelectedCellRange,
    getSelectedLines,
    getSelectedRows,
    toA1notation,
    Grid,
} from 'logisheets-engine'
import {Cell, ErrorMessage} from 'logisheets-engine'
import {useEngine, useOps} from '@/core/engine/provider'
import {BlockComposerComponent} from '@/components/block-composer'
import {ConditionalFormattingDialog} from '@/components/conditional-formatting'
import {DataValidationDialog} from '@/components/data-validation'
import RuleOutlinedIcon from '@mui/icons-material/RuleOutlined'
import {NameManagerDialog} from '@/components/name-manager'
import {goToNameRange, rangeRefersTo} from '@/core/defined-names'
import {BorderSettingComponent} from './border-setting'
import {GithubStar} from './github-star'
import {applyHostAppData} from '@/core/app-data'
import {
    decodeCsvBytes,
    generateFontPayload,
    generateWrapTextPayload,
} from 'logisheets-core'
import {
    CellFormatBrushBuilder,
    HorizontalAlignment,
    getPatternFill,
    LineFormatBrushBuilder,
    MergeCell,
    MergeCellsBuilder,
    Payload,
    SelectedData,
    VerticalAlignment,
    SplitMergedCellsBuilder,
    getFirstCell,
} from 'logisheets-engine'
import {tx} from '@/core/transaction'
import {autoSumPayload} from '@/core/auto-sum'
import {hydrateEnumSetsFromWorkbook} from '@/core/blocks/enum-hydrate'
import {
    loadPersistentInteractions,
    loadPersistentCraftStates,
} from 'logisheets-core'
import {ColorResult, SketchPicker} from 'react-color'
import Tooltip from '@mui/material/Tooltip'
import Divider from '@mui/material/Divider'
import Button from '@mui/material/Button'
import {historyKeyLabel} from '@/components/temp-mode/use-history-key'
import {showDocumentName} from '@/core/document-title'
import {saveWorkbookFile} from '@/core/save-workbook'
import IconButton from '@mui/material/IconButton'
import FunctionsIcon from '@mui/icons-material/Functions'
import SearchIcon from '@mui/icons-material/Search'
import BackspaceIcon from '@mui/icons-material/Backspace'
import AddCommentOutlinedIcon from '@mui/icons-material/AddCommentOutlined'
import ImageOutlinedIcon from '@mui/icons-material/ImageOutlined'
import TableRowsOutlinedIcon from '@mui/icons-material/TableRowsOutlined'
import ViewWeekOutlinedIcon from '@mui/icons-material/ViewWeekOutlined'
import ZoomInIcon from '@mui/icons-material/ZoomIn'
import TextIncreaseIcon from '@mui/icons-material/TextIncrease'
import TextDecreaseIcon from '@mui/icons-material/TextDecrease'
import RemoveCircleOutlineIcon from '@mui/icons-material/RemoveCircleOutline'
import ZoomOutIcon from '@mui/icons-material/ZoomOut'
import CenterFocusStrongIcon from '@mui/icons-material/CenterFocusStrong'
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined'
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome'
import ExtensionIcon from '@mui/icons-material/Extension'
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline'
import HelpOutlineIcon from '@mui/icons-material/HelpOutline'
import Popover from '@mui/material/Popover'
import Menu from '@mui/material/Menu'
import MenuItem from '@mui/material/MenuItem'
import Tabs from '@mui/material/Tabs'
import Tab from '@mui/material/Tab'
import FormControl from '@mui/material/FormControl'
import FormControlLabel from '@mui/material/FormControlLabel'
import Switch from '@mui/material/Switch'
import {
    FolderOpen as FolderOpenIcon,
    Visibility as VisibilityIcon,
    Save as SaveIcon,
    Undo as UndoIcon,
    Redo as RedoIcon,
    Science as ScienceIcon,
    History as HistoryIcon,
    FormatPaint as FormatPaintIcon,
    FormatBold as FormatBoldIcon,
    FormatItalic as FormatItalicIcon,
    FormatUnderlined as FormatUnderlinedIcon,
    FormatColorText as FormatColorTextIcon,
    FormatColorFill as FormatColorFillIcon,
    BorderClear as BorderIcon,
    ArrowDropDown as ArrowDropDownIcon,
    NorthEastOutlined as NorthEastOutlinedIcon,
    SouthWestOutlined as SouthWestOutlinedIcon,
    LayersClearOutlined as LayersClearOutlinedIcon,
    LabelOutlined as LabelOutlinedIcon,
    PaletteOutlined as PaletteOutlinedIcon,
    TextIncrease,
    TextDecrease,
    AlignHorizontalCenterOutlined,
    WrapText as WrapTextIcon,
    StrikethroughS,
    BarChart as BarChartIcon,
    GridViewOutlined as GridViewIcon,
    Download as DownloadIcon,
    UploadFile as UploadFileIcon,
} from '@mui/icons-material'
import {isErrorMessage, type SheetInfo} from 'logisheets-web'
import {StandardColor, StandardFont} from '@/core/standable'
import {useToast} from '@/ui/notification/useToast'
import {TextField} from '@mui/material'
import Select, {SelectChangeEvent} from '@mui/material/Select'
import {Dialog} from '@/ui/dialog'
import {authorKind, authorText} from '@/components/temp-mode/step-text'
import {FollowBar, FollowDialog, useFollow} from '@/components/follow'
import {canFollow} from '@/core/follow'

// Common, widely-available font families offered in the picker. If the current
// cell's font isn't in the list it's shown as an extra option so the value is
// never lost.
const FONT_FAMILIES = [
    'Arial',
    'Helvetica',
    'Times New Roman',
    'Georgia',
    'Courier New',
    'Verdana',
    'Tahoma',
    'Trebuchet MS',
    'Calibri',
    'Cambria',
    'Comic Sans MS',
    'Impact',
    '微软雅黑',
    '宋体',
    '黑体',
    '楷体',
]

/**
 * The chart kinds the engine can create from a selection.
 *
 * `value` is the engine's kind and never moves; the label is a translation key
 * resolved at render, because this list is module-level and the language can
 * change under it.
 */
const CHART_TYPES = [
    'col',
    'bar',
    'line',
    'area',
    'pie',
    'doughnut',
    'scatter',
    'radar',
    // Reads three columns from the selection: X, Y, then bubble size.
    'bubble',
    // Stock reads its series positionally: 4 columns is open/high/low/close,
    // 3 is high/low/close.
    'stock',
    'ofPie',
    'barOfPie',
    'surface',
    'surface3d',
    // The 3-D forms round-trip to Excel as 3-D but are drawn flat here.
    'col3d',
    'bar3d',
    'line3d',
    'area3d',
    'pie3d',
] as const

export interface ToolbarProps {
    setGrid: (grid: Grid | null) => void
    setActiveSheet: (idx: number) => void
    selectedData?: SelectedData
    /** Toggle the built-in Watson assistant panel. */
    onToggleWatson?: () => void
    /** Whether the Watson panel is currently open (highlights the button). */
    watsonActive?: boolean
    /** Toggle the craft panel. */
    onToggleCraft?: () => void
    /** Whether the craft panel is currently open (highlights the button). */
    craftActive?: boolean
}

/** The point sizes Excel and Sheets offer; the box also accepts any value. */
const FONT_PT_CHOICES = [
    8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72,
] as const

/**
 * A ribbon button that says what it does.
 *
 * An icon alone only works once you already know the tool — `Merge`, `Wrap` or
 * the trace arrows are unreadable on first contact, and a tooltip does not help
 * someone scanning for a feature they have never seen. So the label ships with
 * the icon and only drops out when the ribbon genuinely runs out of room (see
 * the container query in the stylesheet), which is the order Excel and Sheets
 * degrade in too. `B`/`I`/`U` keep their bare glyphs: those are universal, and
 * labelling them would push everything else off the row.
 */
/**
 * Merge cells.
 *
 * Material's `Merge` is the version-control arrow — two branches joining — so
 * on a spreadsheet toolbar it reads as anything but "make these cells one".
 * This draws the operation instead: a divided bottom row under a single wide
 * cell, which is the before and after in one glyph.
 */
const MergeCellsIcon: FC<{fontSize?: 'small' | 'inherit'}> = () => (
    <svg
        viewBox="0 0 24 24"
        width="1em"
        height="1em"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{fontSize: 18}}
        aria-hidden="true"
        focusable="false"
    >
        <rect x="3.5" y="5" width="17" height="14" rx="1.5" />
        {/* the merged cell above, two cells below */}
        <path d="M3.5 12h17" />
        <path d="M12 12v7" />
    </svg>
)

const ToolButton: FC<{
    label: string
    tip?: string
    icon: ReactNode
    onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void
    disabled?: boolean
    active?: boolean
}> = ({label, tip, icon, onClick, disabled, active}) => (
    <Tooltip title={tip ?? label}>
        {/* A disabled button fires no events, so the tooltip needs a live
            wrapper to hang off. */}
        <span>
            <button
                type="button"
                className={`${styles.toolBtn} ${
                    active ? styles.toolBtnActive : ''
                }`}
                aria-label={label}
                aria-pressed={active}
                disabled={disabled}
                onClick={onClick}
            >
                <span className={styles.toolIcon}>{icon}</span>
                <span className={styles.toolLabel}>{label}</span>
            </button>
        </span>
    </Tooltip>
)

export const Toolbar = observer(
    ({
        selectedData,
        setGrid,
        setActiveSheet,
        onToggleWatson,
        watsonActive,
        onToggleCraft,
        craftActive,
    }: ToolbarProps) => {
        const {t} = useTranslation()
        const tempBarSlot = useCallback(
            (el: HTMLDivElement | null) => globalStore.setTempBarSlot(el),
            []
        )
        const engine = useEngine()
        const DATA_SERVICE = engine.getDataService()
        const ops = useOps()
        const BLOCK_MANAGER = engine.getBlockManager()
        const {toast} = useToast()
        const hasSelectedData =
            selectedData !== undefined && selectedData.data !== undefined

        // File open
        const fileInputRef = useRef<HTMLInputElement>(null)
        const onOpenClick = () => fileInputRef.current?.click()
        /**
         * Open `.xlsx` bytes as the workbook, with everything a file-open
         * does around the engine's load. False when nothing changed (the
         * user declined the overwrite prompt, or the load failed). Shared by
         * File → Open and by following a session.
         */
        const openBytes = async (
            bytes: Uint8Array,
            name: string
        ): Promise<boolean> => {
            // Use engine.loadFile, NOT DATA_SERVICE.loadWorkbook. The
            // engine path delegates to the mounted Spreadsheet's own
            // `loadWorkbook` (engine.ts:loadFile -> mounted.loadWorkbook),
            // which calls its internal render() + updateDocumentDimensions
            // and pushes the fresh grid through onGridChange — populating
            // grid.blockInfos for React. Calling the data service directly
            // refreshes the worker only; the Svelte side stays on stale
            // dimensions/blocks and the host never sees blockInfos for the
            // newly loaded workbook.
            const grid = await engine.loadFile(bytes, name)
            if (!grid) {
                // No grid: the user declined the overwrite prompt, or the
                // load failed (the engine surfaces failures via its own
                // error event). Either way nothing changed — stay silent.
                return false
            }
            let appData = await DATA_SERVICE.getWorkbook().getAppData()
            if (isErrorMessage(appData)) appData = []
            // Reset all host-held, AppData-backed state before applying the
            // loaded workbook's. A workbook with no `logisheets` AppData
            // entry would otherwise silently inherit the previously-open
            // workbook's block fields, craft interactions, and craft state.
            BLOCK_MANAGER.clear()
            loadPersistentInteractions(undefined)
            loadPersistentCraftStates(undefined)
            const {unreadable} = applyHostAppData(appData, {
                parseBlockManager: (data) => BLOCK_MANAGER.parseAppData(data),
                loadInteractions: loadPersistentInteractions,
                loadCraftStates: loadPersistentCraftStates,
            })
            if (unreadable) {
                // The workbook itself loaded; only the app's side data
                // (block colours, craft state) was dropped.
                toast(String(t('toolbar.toast.appDataUnreadable')), {
                    type: 'warning',
                })
            }
            // The workbook's own enum sets win over whatever the host
            // registry held: they are the thing that persists and the thing
            // the engine's membership rule is generated from. The host
            // contributes colour. Without this a workbook authored headless
            // opens with correct validation and an empty dropdown.
            try {
                await hydrateEnumSetsFromWorkbook(
                    engine.getWorkbook() as never,
                    BLOCK_MANAGER.enumSetManager
                )
            } catch {
                // The file still opens: the engine validates enum fields
                // from its own sets either way, so the cost is a dropdown
                // that lists nothing until the next open.
                toast(String(t('toolbar.toast.optionListsUnreadable')), {
                    type: 'warning',
                })
            }
            // Force a new grid reference so BlockInterfaceComponent
            // re-renders. During `engine.loadFile` the gridChange listener
            // already called setGrid(grid), but that fired before the enum
            // colours and options were merged, so dropdowns would render
            // empty until something else moved. Passing the same object
            // reference here would be a React no-op (Object.is bails out);
            // spread forces a fresh identity.
            //
            // The block fields themselves no longer need this: they are
            // projected from the schema the grid already carries, so there
            // is no window in which a block renders without them.
            setGrid({...grid})
            // Reset to first sheet — host's previous active idx may not
            // exist in the new workbook (engine.loadFile already rendered
            // sheet 0 via the mounted component).
            setActiveSheet(0)
            setBookName(name.replace(/\.[^/.]+$/, ''))
            // A file can carry a review (steps saved while temp mode was
            // open): the engine reopens it as the temp branch. Follow it,
            // and show what is waiting — or leave a previous file's temp
            // mode, which this workbook does not have.
            const pending = await DATA_SERVICE.getWorkbook().getTempSteps()
            if (!isErrorMessage(pending) && pending.length > 0) {
                globalStore.setTempMode(true, 'user')
                globalStore.requestTempReview()
                // A proposal someone else made (an agent through
                // logisheets-mcp, Watson, a craft): say whose it is.
                const theirs = pending.filter(
                    (s) => authorKind(s.meta.author) !== 'user'
                )
                const who = new Set(
                    theirs.map((s) => authorText(s.meta.author, t))
                )
                if (who.size === 1)
                    toast.info(
                        String(
                            t('ui.tempMode.proposedBy', {
                                who: [...who][0],
                                count: theirs.length,
                            })
                        )
                    )
            } else if (globalStore.isTempMode) {
                globalStore.setTempMode(false)
            }
            // Steps it could not replay are gone from the review; say
            // which and why, and keep saying it until read.
            const issue = await DATA_SERVICE.getWorkbook().getReviewIssue()
            if (typeof issue === 'string')
                toast(
                    String(
                        t('toolbar.toast.reviewIncomplete', {reason: issue})
                    ),
                    {type: 'warning', autoClose: false}
                )
            return true
        }

        // Following an agent's session (desktop only).
        const follow = useFollow(openBytes)
        const [followPicker, setFollowPicker] = useState(false)

        const onFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
            const file = e.target.files?.item(0)
            if (!file) return
            // Reset the input so picking the same file again re-fires change —
            // matters when the user cancels the overwrite prompt and retries.
            e.target.value = ''
            try {
                const buf = await file.arrayBuffer()
                // Replaying onto the user's own file would edit the wrong
                // workbook: stop first.
                if (follow.view !== undefined) {
                    await follow.stop()
                    toast.info(String(t('ui.follow.toast.stoppedForOpen')))
                }
                if (await openBytes(new Uint8Array(buf), file.name)) {
                    toast.success(
                        String(t('toolbar.toast.fileRead', {name: file.name}))
                    )
                }
            } catch {
                toast.error(String(t('toolbar.toast.fileReadError')))
            }
        }

        // File menu (dropdown)
        const [fileAnchor, setFileAnchor] = useState<HTMLElement | null>(null)
        // Which toolbar ribbon tab is active.
        const fontSizeBoxRef = useRef<HTMLDivElement>(null)
        const [saving, setSaving] = useState(false)
        // Seeded from the engine: it, not this toolbar, owns the setting.
        const [showValues, setShowValues] = useState(() =>
            engine.getShowCellValues()
        )
        const [activeTab, setActiveTab] = useState<
            'home' | 'insert' | 'formulas' | 'data' | 'view' | 'advanced'
        >('home')
        const openFileMenu = (e: React.MouseEvent<HTMLElement>) =>
            setFileAnchor(e.currentTarget)
        const closeFileMenu = () => setFileAnchor(null)

        // Undo/Redo
        const undo = () => DATA_SERVICE.undo()
        const redo = () => DATA_SERVICE.redo()

        // Temp mode toggle. Turning it on opens the review workspace. Turning
        // it off is a decision about the steps on it, and the toolbar is not
        // where to make that blind: with steps waiting it opens the review
        // list instead (it used to commit them silently). With none, there is
        // nothing to decide and it simply turns off.
        const onToggleTempMode = async () => {
            if (!globalStore.isTempMode) {
                globalStore.setTempMode(true, 'user')
                return
            }
            const steps = await DATA_SERVICE.getWorkbook().getTempSteps()
            if (!isErrorMessage(steps) && steps.length > 0) {
                globalStore.requestTempReview()
                return
            }
            await DATA_SERVICE.getWorkbook().cleanupTempStatus()
            globalStore.setTempMode(false)
        }

        // Painter / font / fill
        const [formatBrushOn, setFormatBrushOn] = useState<{
            sheetIdx: number
            row: number
            col: number
        } | null>(null)

        const [fontColor, setFontColor] = useState('#000')
        const [fillColor, setFillColor] = useState('#000')
        const [colorPicking, setColorPicking] = useState<'font' | 'fill' | ''>(
            ''
        )

        const [bold, setBold] = useState(false)
        const [italic, setItalic] = useState(false)
        const [underline, setUnderline] = useState(false)
        const [strike, setStrike] = useState(false)
        const [fontName, setFontName] = useState('Arial')
        // The size of the selection's first cell, and the text in the box while
        // the user is typing (kept separate so a half-typed "1" is not applied).
        const [fontPt, setFontPt] = useState(10)
        const [fontPtDraft, setFontPtDraft] = useState<string | null>(null)
        const [fontSizeAnchor, setFontSizeAnchor] =
            useState<HTMLElement | null>(null)
        // The conditional-formatting dialog, which the Data tab opens for the
        // current selection. Until now it was reachable only from the cell
        // context menu.
        const [cfRange, setCfRange] = useState<{
            sheetIdx: number
            startRow: number
            startCol: number
            endRow: number
            endCol: number
        } | null>(null)
        const [dvRange, setDvRange] = useState<typeof cfRange>(null)

        // The name manager, opened from the Formulas tab. `refersTo` seeds a
        // new name with the current selection.
        const [nameManager, setNameManager] = useState<{
            sheetIdx: number
            refersTo: string
        } | null>(null)
        const openNameManager = async () => {
            const sheetIdx = DATA_SERVICE.getCurrentSheetIdx()
            const r = selectedData
                ? getSelectedCellRange(selectedData)
                : undefined
            const sheetName =
                await DATA_SERVICE.getWorkbook().getSheetNameByIdx(sheetIdx)
            const refersTo =
                r && !isErrorMessage(sheetName)
                    ? rangeRefersTo({sheetName, ...r})
                    : ''
            setNameManager({sheetIdx, refersTo})
        }

        // Alignment popover
        const [alignAnchor, setAlignAnchor] = useState<HTMLElement | null>(null)
        const [chartAnchor, setChartAnchor] = useState<HTMLElement | null>(null)
        const [alignment, setAlignment] = useState<string | null>(null)
        const [wrapText, setWrapText] = useState(false)
        const [bookName, setBookName] = useState(() =>
            t('toolbar.doc.namePlaceholder')
        )
        useEffect(() => showDocumentName(bookName), [bookName])

        // Merge
        const [mergedOn, setMergedOn] = useState<boolean | null>(null)
        let mergedCells: readonly MergeCell[] = []

        // Border modal
        const [borderOpen, setBorderOpen] = useState(false)

        // BlockComposer modal
        const [composerOpen, setComposerOpen] = useState(false)

        // Number format
        const [numberFormat, setNumberFormat] = useState<string>('general')
        const onNumberFormatChange = (e: SelectChangeEvent<string>) => {
            const v = (e.target.value as string) || 'general'
            if (!selectedData) return
            setNumberFormat(v)
            let numFmt = 'general'
            switch (v) {
                case 'general':
                    break
                case 'number':
                    numFmt = '0.00_'
                    break
                case 'fraction':
                    numFmt = '1/2'
                    break
                case 'percent':
                    numFmt = '0.00%'
                    break
                case 'text':
                    numFmt = '@'
                    break
                case 'date':
                    numFmt = 'yyyy/m/d;@'
                    break
                case 'time':
                    numFmt = 'h:mm:ss'
                    break
                default:
                    break
            }
            ops.setNumFmt(
                DATA_SERVICE.getCurrentSheetIdx(),
                selectedData,
                numFmt
            )
        }

        // Init style when selection changes
        useEffect(() => {
            if (!selectedData || !selectedData.data) {
                setFontColor('#000')
                setFillColor('#000')
                setAlignment(null)
                setMergedOn(null)
                return
            }
            // font/fill/alignment
            const cell = getFirstCell(selectedData)
            const {y: r, x: c} = cell
            const sheet = DATA_SERVICE.getCurrentSheetIdx()
            DATA_SERVICE.getCellInfo(sheet, r, c).then(
                (ci: Cell | ErrorMessage) => {
                    if (isErrorMessage(ci)) return
                    const style = ci.getStyle()
                    const a = style.alignment
                    let h = null
                    let v = null
                    if (a?.horizontal === 'center') h = 'center'
                    else if (a?.horizontal === 'left') h = 'left'
                    else if (a?.horizontal === 'right') h = 'right'
                    if (a?.vertical === 'center') v = 'center'
                    else if (a?.vertical === 'top') v = 'top'
                    else if (a?.vertical === 'bottom') v = 'bottom'
                    if (h && v) setAlignment(`${h}-${v}`)
                    else if (h) setAlignment(`${h}-center`)
                    else if (v) setAlignment(`center-${v}`)
                    else setAlignment(null)
                    const pf = getPatternFill(style.fill)

                    if (a?.wrapText || false) setWrapText(a.wrapText)
                    if (pf && pf.bgColor) {
                        const c = StandardColor.fromCtColor(pf.bgColor)
                        setFillColor(c.css())
                    }
                    const font = StandardFont.from(style.font)
                    setFontColor(font.standardColor.css())
                    setBold(font.bold)
                    setItalic(font.italic)
                    setUnderline(
                        font.underline ? font.underline.val !== 'none' : false
                    )
                    setStrike(font.strike)
                    setFontName(font.name?.val || 'Arial')
                    setFontPt(font.sz ?? 10)
                    setFontPtDraft(null)
                    switch (style.formatter.toLocaleLowerCase()) {
                        case '':
                        case 'general':
                            setNumberFormat('general')
                            break
                        case '0.00_':
                            setNumberFormat('number')
                            break
                        case '1/2':
                            setNumberFormat('fraction')
                            break
                        case '0.00%':
                            setNumberFormat('percent')
                            break
                        case '@':
                            setNumberFormat('text')
                            break
                        case 'yyyy/m/d':
                        case 'yyyy/m/d;@':
                            setNumberFormat('date')
                            break
                        case 'h:mm:ss':
                            setNumberFormat('time')
                            break
                        default:
                            setNumberFormat('Custom')
                    }
                }
            )
            // merged state
            const cr = getSelectedCellRange(selectedData)
            if (!cr) {
                setMergedOn(null)
                return
            }
            DATA_SERVICE.getMergedCells(
                DATA_SERVICE.getCurrentSheetIdx(),
                cr.startRow,
                cr.startCol,
                cr.endRow,
                cr.endCol
            ).then((v: readonly MergeCell[] | ErrorMessage) => {
                if (isErrorMessage(v)) {
                    setMergedOn(null)
                    return
                }
                mergedCells = v
                if (
                    v.length === 1 &&
                    v[0].startRow === cr.startRow &&
                    v[0].endRow === cr.endRow &&
                    v[0].startCol === cr.startCol &&
                    v[0].endCol === cr.endCol
                ) {
                    setMergedOn(true)
                } else if (
                    v.length === 0 &&
                    cr.startRow === cr.endRow &&
                    cr.startCol === cr.endCol
                ) {
                    setMergedOn(null)
                } else {
                    setMergedOn(false)
                }
            })
        }, [selectedData])

        const formatBrushOnRef = useRef(formatBrushOn)
        useEffect(() => {
            formatBrushOnRef.current = formatBrushOn
        }, [formatBrushOn])

        const selectedDataRef = useRef<SelectedData | undefined>(selectedData)
        useEffect(() => {
            selectedDataRef.current = selectedData
        }, [selectedData])

        useEffect(() => {
            const onMouseUp = () => {
                const fb = formatBrushOnRef.current
                const sel = selectedDataRef.current
                if (!fb) return
                if (!sel) return

                const cellRange = getSelectedCellRange(sel)
                if (cellRange) {
                    const payload: Payload = {
                        type: 'cellFormatBrush',
                        value: new CellFormatBrushBuilder()
                            .srcSheetIdx(fb.sheetIdx)
                            .srcRow(fb.row)
                            .srcCol(fb.col)
                            .dstRowStart(cellRange.startRow)
                            .dstColStart(cellRange.startCol)
                            .dstRowEnd(cellRange.endRow)
                            .dstColEnd(cellRange.endCol)
                            .dstSheetIdx(fb.sheetIdx)
                            .build(),
                    }
                    ops.applyPayloads([payload])
                    setFormatBrushOn(null)
                    return
                }

                const lineRange = getSelectedLines(sel)
                if (lineRange) {
                    const payload: Payload = {
                        type: 'lineFormatBrush',
                        value: new LineFormatBrushBuilder()
                            .srcSheetIdx(fb.sheetIdx)
                            .srcRow(fb.row)
                            .srcCol(fb.col)
                            .from(lineRange.start)
                            .to(lineRange.end)
                            .dstSheetIdx(fb.sheetIdx)
                            .row(lineRange.type === 'row')
                            .build(),
                    }
                    ops.applyPayloads([payload])
                    setFormatBrushOn(null)
                }
            }

            window.addEventListener('mouseup', onMouseUp)
            return () => window.removeEventListener('mouseup', onMouseUp)
        }, [DATA_SERVICE])

        // Handlers
        const onFormatPainter = () => {
            if (formatBrushOn) return setFormatBrushOn(null)
            if (!selectedData) return
            const src = getFirstCell(selectedData)
            setFormatBrushOn({
                sheetIdx: DATA_SERVICE.getCurrentSheetIdx(),
                row: src.y,
                col: src.x,
            })
        }

        const onPick = (result: ColorResult) => {
            if (!selectedData) return
            const {r, g, b, a} = result.rgb
            const color = StandardColor.from(r, g, b, a)
            if (colorPicking === 'font') {
                ops.setFont(DATA_SERVICE.getCurrentSheetIdx(), selectedData, {
                    color: color.argb(),
                }).then(() => {
                    setFontColor(color.css())
                    setColorPicking('')
                })
            } else if (colorPicking === 'fill') {
                ops.setPatternFill(
                    DATA_SERVICE.getCurrentSheetIdx(),
                    selectedData,
                    {bgColor: color.argb(), pattern: 'solid'}
                ).then(() => {
                    setFillColor(color.css())
                    setColorPicking('')
                })
            }
        }

        const onToggleBold = () => {
            if (!selectedData) return
            const v = !bold
            ops.setFont(DATA_SERVICE.getCurrentSheetIdx(), selectedData, {
                bold: v,
            }).then(() => setBold(v))
        }
        const onToggleItalic = () => {
            if (!selectedData) return
            const v = !italic
            ops.setFont(DATA_SERVICE.getCurrentSheetIdx(), selectedData, {
                italic: v,
            }).then(() => setItalic(v))
        }
        const onToggleUnderline = () => {
            if (!selectedData) return
            const v = !underline
            ops.setFont(DATA_SERVICE.getCurrentSheetIdx(), selectedData, {
                underline: v,
            }).then(() => setUnderline(v))
        }

        const onToggleStrike = () => {
            if (!selectedData) return
            const v = !strike
            ops.setFont(DATA_SERVICE.getCurrentSheetIdx(), selectedData, {
                strike: v,
            }).then(() => setStrike(v))
        }

        const onFontNameChange = (e: SelectChangeEvent<string>) => {
            if (!selectedData) return
            const v = e.target.value
            ops.setFont(DATA_SERVICE.getCurrentSheetIdx(), selectedData, {
                name: v,
            }).then(() => setFontName(v))
        }

        /**
         * Apply a style edit that changes how much room text needs (wrap,
         * font size), then refit the rows it covers in the same undo step.
         * A column selection covers every used row.
         */
        const applyAndFitRows = async (payloads: readonly Payload[]) => {
            if (!selectedData) return
            const sheetIdx = DATA_SERVICE.getCurrentSheetIdx()
            let [from, to] = getSelectedRows(selectedData)
            if (from === undefined || to === undefined) {
                const dim = await DATA_SERVICE.getSheetDimension(sheetIdx)
                if (isErrorMessage(dim)) return
                ;[from, to] = [0, Math.max(0, dim.maxRow)]
            }
            return DATA_SERVICE.handleTransactionAndFitRows(
                tx(payloads, true),
                sheetIdx,
                Math.min(from, to),
                Math.max(from, to)
            )
        }

        const onToggleWrapText = () => {
            if (!selectedData) return
            const v = !wrapText
            const payloads = generateWrapTextPayload(
                DATA_SERVICE.getCurrentSheetIdx(),
                selectedData,
                v
            )
            applyAndFitRows(payloads).then(() => setWrapText(v))
        }

        const onAlignClick = (event: React.MouseEvent<HTMLElement>) => {
            setAlignAnchor(event.currentTarget)
        }
        const onChooseAlign = (
            v:
                | 'left-center'
                | 'center-center'
                | 'right-center'
                | 'left-top'
                | 'center-top'
                | 'right-top'
                | 'left-bottom'
                | 'center-bottom'
                | 'right-bottom'
        ) => {
            if (!selectedData) return
            ops.setAlignment(DATA_SERVICE.getCurrentSheetIdx(), selectedData, {
                horizontal: v.split('-')[0] as HorizontalAlignment,
                vertical: v.split('-')[1] as VerticalAlignment,
            }).then(() => setAlignment(v))
            setAlignAnchor(null)
        }

        // ─── Cells, editing and auditing ────────────────────────────────
        // These mirror actions the right-click menu already offers. They are
        // reissued here rather than shared with it because each is a couple of
        // payloads over the selection; the menu's versions also close the menu
        // and re-select, which a toolbar button must not do.

        const runTxn = (payloads: readonly Payload[]) =>
            DATA_SERVICE.handleTransaction(tx(payloads, true))

        /** Insert or delete whole rows/columns across the selection. */
        const lineOp = (axis: 'row' | 'col', op: 'insert' | 'delete') => {
            if (!selectedData) return
            const r = getSelectedCellRange(selectedData)
            if (!r) return
            const sheetIdx = DATA_SERVICE.getCurrentSheetIdx()
            const [lo, hi] =
                axis === 'row' ? [r.startRow, r.endRow] : [r.startCol, r.endCol]
            const count = hi - lo + 1
            const type =
                op === 'insert'
                    ? axis === 'row'
                        ? 'insertRows'
                        : 'insertCols'
                    : axis === 'row'
                      ? 'deleteRows'
                      : 'deleteCols'
            runTxn([{type, value: {sheetIdx, start: lo, count}} as Payload])
        }

        /** Empty every cell in the selection, keeping its formatting. */
        const clearCells = () => {
            if (!selectedData) return
            const r = getSelectedCellRange(selectedData)
            if (!r) return
            const sheetIdx = DATA_SERVICE.getCurrentSheetIdx()
            const payloads: Payload[] = []
            for (let row = r.startRow; row <= r.endRow; row++) {
                for (let col = r.startCol; col <= r.endCol; col++) {
                    payloads.push({
                        type: 'cellClear',
                        value: {sheetIdx, row, col},
                    })
                }
            }
            runTxn(payloads)
        }

        /** Pick a file and anchor it to the selection's top-left cell. */
        const insertImage = () => {
            if (!selectedData) return
            const r = getSelectedCellRange(selectedData)
            if (!r) return
            const sheetIdx = DATA_SERVICE.getCurrentSheetIdx()
            const input = document.createElement('input')
            input.type = 'file'
            input.accept = 'image/png,image/jpeg,image/gif,image/bmp'
            input.onchange = () => {
                const file = input.files?.[0]
                if (!file) return
                const reader = new FileReader()
                reader.onload = () => {
                    const result = String(reader.result ?? '')
                    const comma = result.indexOf(',')
                    if (comma < 0) return
                    const data = result.slice(comma + 1)
                    let format = 'png'
                    const m = /^data:image\/([a-z0-9.+-]+);/i.exec(result)
                    if (m) format = m[1].toLowerCase()
                    const imageId =
                        typeof crypto !== 'undefined' && crypto.randomUUID
                            ? crypto.randomUUID()
                            : `img-${Date.now()}`
                    runTxn([
                        {
                            type: 'setCellImage',
                            value: {
                                sheetIdx,
                                row: r.startRow,
                                col: r.startCol,
                                imageId,
                                format,
                                data,
                            },
                        } as Payload,
                    ])
                }
                reader.readAsDataURL(file)
            }
            input.click()
        }

        const addComment = () => {
            if (!selectedData) return
            const r = getSelectedCellRange(selectedData)
            if (!r) return
            globalStore.requestAddComment({
                sheetIdx: DATA_SERVICE.getCurrentSheetIdx(),
                row: r.startRow,
                col: r.startCol,
            })
        }

        /** Excel's AutoSum into the active cell — see autoSumPayload. */
        const autoSum = async () => {
            if (!selectedData) return
            const r = getSelectedCellRange(selectedData)
            if (!r) return
            const sheetIdx = DATA_SERVICE.getCurrentSheetIdx()
            const p = await autoSumPayload(
                DATA_SERVICE,
                sheetIdx,
                r.startRow,
                r.startCol
            )
            if (p) runTxn([p])
        }

        /** Zoom is engine state, so the buttons just drive its API. */
        const zoomPct = Math.round(engine.getZoom() * 100)

        /**
         * Creating a block is this spreadsheet's flagship action, so it earns
         * two doors: Insert, where someone looks for "add a thing", and
         * Advanced, next to the rest of what makes this not-Excel. One
         * definition rendered twice — a second copy would drift.
         */
        const createBlockButton = (
            <Button
                variant="outlined"
                size="small"
                color="primary"
                onClick={() => setComposerOpen(true)}
                startIcon={<GridViewIcon />}
                disabled={
                    selectedData === undefined ||
                    getSelectedCellRange(selectedData) === undefined
                }
                sx={{
                    borderRadius: '8px',
                    fontWeight: 600,
                    px: 1.25,
                    whiteSpace: 'nowrap',
                }}
            >
                {t('toolbar.advanced.createBlock')}
            </Button>
        )

        /** Trace arrows for the selection's first cell (see TraceLayer). */
        const traceCell = (kind: 'precedents' | 'dependents') => {
            if (!selectedData) return
            const r = getSelectedCellRange(selectedData)
            if (!r) return
            globalStore.requestTrace({
                sheetIdx: DATA_SERVICE.getCurrentSheetIdx(),
                row: r.startRow,
                col: r.startCol,
                kind,
            })
        }

        const openDataValidation = () => {
            if (!selectedData) return
            const r = getSelectedCellRange(selectedData)
            if (!r) return
            setDvRange({
                sheetIdx: DATA_SERVICE.getCurrentSheetIdx(),
                startRow: r.startRow,
                startCol: r.startCol,
                endRow: r.endRow,
                endCol: r.endCol,
            })
        }

        const openConditionalFormatting = () => {
            if (!selectedData) return
            const r = getSelectedCellRange(selectedData)
            if (!r) return
            setCfRange({
                sheetIdx: DATA_SERVICE.getCurrentSheetIdx(),
                startRow: r.startRow,
                startCol: r.startCol,
                endRow: r.endRow,
                endCol: r.endCol,
            })
        }

        /** Apply an absolute point size, the way the size box does. */
        /**
         * The next size up or down the offered ladder rather than ±1pt: from 11
         * the useful next step is 12, and at the top end 48 → 72, which walking
         * one point at a time would take forever to reach.
         */
        const nextFontPt = (dir: 1 | -1) => {
            const ladder = FONT_PT_CHOICES
            if (dir === 1)
                return (
                    ladder.find((p) => p > fontPt) ?? Math.min(fontPt + 1, 409)
                )
            return (
                [...ladder].reverse().find((p) => p < fontPt) ??
                Math.max(fontPt - 1, 1)
            )
        }

        const applyFontSize = (pt: number) => {
            if (!selectedData) return
            // Excel's own bounds; anything outside is a typo, not an intent.
            if (!Number.isFinite(pt) || pt < 1 || pt > 409) {
                setFontPtDraft(null)
                return
            }
            const rounded = Math.round(pt * 2) / 2 // Excel allows half points
            setFontPt(rounded)
            setFontPtDraft(null)
            applyAndFitRows(
                generateFontPayload(
                    DATA_SERVICE.getCurrentSheetIdx(),
                    selectedData,
                    {size: rounded}
                )
            )
        }

        const onFontSizeChange = async (ty: 'increase' | 'decrease') => {
            if (!selectedData) return
            const firstCell = getFirstCell(selectedData)
            const cellInfo = await DATA_SERVICE.getCellInfo(
                DATA_SERVICE.getCurrentSheetIdx(),
                firstCell.y,
                firstCell.x
            )
            if (isErrorMessage(cellInfo)) return
            const fontSize = cellInfo.getStyle().font.sz ?? 10
            const payloads = generateFontPayload(
                DATA_SERVICE.getCurrentSheetIdx(),
                selectedData,
                {size: ty === 'increase' ? fontSize + 1 : fontSize - 1}
            )
            applyAndFitRows(payloads)
        }

        const onMergeOrSplitClick = () => {
            if (mergedOn === null) return
            if (!selectedData) return
            const cr = getSelectedCellRange(selectedData)
            if (!cr) return
            const sheetIdx = DATA_SERVICE.getCurrentSheetIdx()
            if (mergedOn) {
                return ops
                    .applyPayloads([
                        {
                            type: 'splitMergedCells',
                            value: new SplitMergedCellsBuilder()
                                .sheetIdx(sheetIdx)
                                .row(cr.startRow)
                                .col(cr.startCol)
                                .build(),
                        },
                    ])
                    .then(() => setMergedOn(false))
            }
            const payloads: Payload[] = mergedCells.map((v) => ({
                type: 'splitMergedCells',
                value: new SplitMergedCellsBuilder()
                    .sheetIdx(sheetIdx)
                    .row(v.startRow)
                    .col(v.startCol)
                    .build(),
            }))
            payloads.push({
                type: 'mergeCells',
                value: new MergeCellsBuilder()
                    .sheetIdx(sheetIdx)
                    .startRow(cr.startRow)
                    .endRow(cr.endRow)
                    .startCol(cr.startCol)
                    .endCol(cr.endCol)
                    .build(),
            })
            ops.applyPayloads(payloads).then(() => setMergedOn(true))
        }

        // Icon for alignment grid cells
        /* eslint-disable react/prop-types */
        const AlignCellIcon: React.FC<{
            pos:
                | 'left-center'
                | 'center-center'
                | 'right-center'
                | 'left-top'
                | 'center-top'
                | 'right-top'
                | 'left-bottom'
                | 'center-bottom'
                | 'right-bottom'
        }> = ({pos}) => {
            const indicator = 4 // size of the indicator square
            const pad = 3 // padding around the canvas
            const size = 18 // inner box size

            const [h, v] = pos.split('-') as [
                'left' | 'center' | 'right',
                'top' | 'center' | 'bottom',
            ]
            const x =
                h === 'left'
                    ? pad + 2
                    : h === 'center'
                      ? pad + size / 2 - indicator / 2
                      : pad + size - indicator - 2
            const y =
                v === 'top'
                    ? pad + 2
                    : v === 'center'
                      ? pad + size / 2 - indicator / 2
                      : pad + size - indicator - 2

            return (
                <svg
                    width={20}
                    height={20}
                    viewBox="0 0 24 24"
                    aria-hidden
                    focusable={false}
                >
                    {/* Outer box */}
                    <rect
                        x={pad}
                        y={pad}
                        width={size}
                        height={size}
                        rx={2}
                        ry={2}
                        fill="none"
                        stroke="currentColor"
                        strokeOpacity={0.5}
                        strokeWidth={1}
                    />
                    {/* Indicator square */}
                    <rect
                        x={x}
                        y={y}
                        width={indicator}
                        height={indicator}
                        fill="currentColor"
                    />
                </svg>
            )
        }
        // CSV import: the file becomes a new sheet (see WorkbookOps.importCsv),
        // which is then shown.
        const csvInputRef = useRef<HTMLInputElement>(null)
        const onCsvFileChange = async (
            e: React.ChangeEvent<HTMLInputElement>
        ) => {
            const file = e.target.files?.item(0)
            if (!file) return
            e.target.value = ''
            // Switch only once the tab strip's sheet list has the new sheet:
            // before that it clamps an index past its end straight back (see
            // SheetsTab.addSheet). The list arrives by `sheetChange`, which can
            // fire before the import resolves — so the target is known first:
            // the import appends after the last sheet.
            const before = await DATA_SERVICE.getWorkbook().getAllSheetInfo()
            if (isErrorMessage(before)) return
            const target = before.length
            const onSheets = (sheets: readonly SheetInfo[]) => {
                if (sheets.length <= target) return
                engine.off('sheetChange', onSheets)
                setActiveSheet(target)
            }
            engine.on('sheetChange', onSheets)
            try {
                const text = decodeCsvBytes(
                    new Uint8Array(await file.arrayBuffer())
                )
                // A big file takes seconds (~1s per 10k cells), with nothing
                // on screen changing until it lands.
                if (text.length > 1_000_000)
                    toast(String(t('toolbar.toast.csvImporting')), {
                        type: 'info',
                    })
                const res = await ops.importCsv(file.name, text)
                toast(
                    String(
                        t('toolbar.toast.csvImported', {
                            name: res.sheetName,
                            count: res.rows,
                        })
                    ),
                    {type: 'success'}
                )
            } catch (err) {
                engine.off('sheetChange', onSheets)
                toast(
                    String(
                        t('toolbar.toast.csvImportError', {
                            reason:
                                err instanceof Error
                                    ? err.message
                                    : String(err),
                        })
                    ),
                    {type: 'error'}
                )
            }
        }

        async function onExportCsv(): Promise<void> {
            const sheetIdx = DATA_SERVICE.getCurrentSheetIdx()
            const csv = await DATA_SERVICE.exportSheetToCsv(sheetIdx)
            // Prepend a UTF-8 BOM so Excel opens non-ASCII text correctly.
            const blob = new Blob(['﻿' + csv], {
                type: 'text/csv;charset=utf-8',
            })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `${bookName || t('toolbar.doc.namePlaceholder')}.csv`
            a.click()
            URL.revokeObjectURL(url)
        }
        /**
         * Save with feedback. Serialising a workbook takes long enough to
         * notice, and the File-menu item gave no sign it was working — so the
         * toolbar button disables itself for the duration.
         */
        const saveWorkbook = async () => {
            if (saving) return
            setSaving(true)
            try {
                await onSave()
            } finally {
                setSaving(false)
            }
        }
        // Ctrl/⌘+S in any view arrives as a store request (see requestSave).
        const saveRef = useRef(saveWorkbook)
        saveRef.current = saveWorkbook
        const saveRequest = globalStore.saveRequest
        useEffect(() => {
            if (saveRequest > 0) void saveRef.current()
        }, [saveRequest])
        // The View toggle and Ctrl+` both flip the store; this is the one
        // place it reaches the engine.
        const showFormulas = globalStore.showFormulas
        useEffect(() => {
            if (engine.getShowFormulas() !== showFormulas)
                void engine.setShowFormulas(showFormulas)
        }, [engine, showFormulas])

        async function onSave(): Promise<void> {
            const refused = await saveWorkbookFile(engine, bookName)
            if (refused) return
            // The cells written are the committed workbook; the steps still
            // waiting in temp mode go into the file beside them, as a review
            // LogiSheets reopens. Say so: Excel will show the file without
            // them.
            if (globalStore.isTempMode) {
                const steps = await DATA_SERVICE.getWorkbook().getTempSteps()
                if (!isErrorMessage(steps) && steps.length > 0) {
                    toast.info(
                        String(
                            t('ui.tempMode.savedForReview', {
                                count: steps.length,
                            })
                        )
                    )
                    // The reviewer's notes travel with it, for the proposer.
                    const notes = steps.filter((s) => s.feedback).length
                    if (notes > 0)
                        toast.info(
                            String(t('ui.tempMode.notesSaved', {count: notes}))
                        )
                }
            }
        }
        return (
            <div className={styles.host}>
                <FollowDialog
                    open={followPicker}
                    onClose={() => setFollowPicker(false)}
                    onFollow={(session) => {
                        setFollowPicker(false)
                        void follow.start(session)
                    }}
                />
                {/* Hidden file input */}
                <input
                    ref={fileInputRef}
                    type="file"
                    style={{display: 'none'}}
                    onChange={onFileChange}
                />
                <input
                    ref={csvInputRef}
                    type="file"
                    accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
                    style={{display: 'none'}}
                    data-testid="csv-import-input"
                    onChange={onCsvFileChange}
                />

                {/* One chrome row: identity, the File menu and the tab
                    strip. These were three rows, but ours had little to put in
                    them — a 40px line holding only a document name, and a 30px
                    line holding only five tabs, left two bands of empty space.
                    Merged, the row is full and the chrome is ~30px shorter. */}
                <div className={styles.topRow}>
                    <img
                        src="/logo.png"
                        alt="LogiSheets"
                        className={styles.logo}
                    />
                    <Button
                        size="small"
                        variant="text"
                        startIcon={<FolderOpenIcon fontSize="small" />}
                        endIcon={<ArrowDropDownIcon fontSize="small" />}
                        onClick={openFileMenu}
                    >
                        {t('toolbar.doc.file')}
                    </Button>
                    <Menu
                        anchorEl={fileAnchor}
                        open={Boolean(fileAnchor)}
                        onClose={closeFileMenu}
                        anchorOrigin={{vertical: 'bottom', horizontal: 'left'}}
                    >
                        {/* The name is only needed when the file is saved, so
                            it lives here, not in the chrome; the window title
                            shows it the rest of the time. Keys are kept from
                            the menu, whose type-ahead would eat them. */}
                        <div className={styles.fileNameRow}>
                            <TextField
                                fullWidth
                                size="small"
                                label={t('toolbar.doc.fileName')}
                                value={bookName}
                                placeholder={t('toolbar.doc.namePlaceholder')}
                                onChange={(e) => setBookName(e.target.value)}
                                onKeyDown={(e) => {
                                    e.stopPropagation()
                                    if (e.key !== 'Enter') return
                                    // Focus returns to the File button; an
                                    // Enter left to run would click it open.
                                    e.preventDefault()
                                    closeFileMenu()
                                }}
                                slotProps={{
                                    inputLabel: {shrink: true},
                                    htmlInput: {
                                        'data-testid': 'file-name-input',
                                    },
                                }}
                            />
                        </div>
                        <Divider />
                        <MenuItem
                            onClick={() => {
                                closeFileMenu()
                                onOpenClick()
                            }}
                            sx={{fontSize: 12}}
                        >
                            <FolderOpenIcon
                                fontSize="small"
                                style={{marginRight: 8}}
                            />
                            {t('toolbar.doc.open')}
                        </MenuItem>
                        {canFollow() && (
                            <MenuItem
                                onClick={() => {
                                    closeFileMenu()
                                    setFollowPicker(true)
                                }}
                                sx={{fontSize: 12}}
                                data-testid="follow-menu"
                            >
                                <VisibilityIcon
                                    fontSize="small"
                                    style={{marginRight: 8}}
                                />
                                {t('ui.follow.menu')}
                            </MenuItem>
                        )}
                        <MenuItem
                            onClick={() => {
                                closeFileMenu()
                                onSave()
                            }}
                            sx={{fontSize: 12}}
                        >
                            <SaveIcon
                                fontSize="small"
                                style={{marginRight: 8}}
                            />
                            {t('toolbar.doc.save')}
                        </MenuItem>
                        <MenuItem
                            onClick={() => {
                                closeFileMenu()
                                csvInputRef.current?.click()
                            }}
                            sx={{fontSize: 12}}
                        >
                            <UploadFileIcon
                                fontSize="small"
                                style={{marginRight: 8}}
                            />
                            {t('toolbar.doc.importCsv')}
                        </MenuItem>
                        <MenuItem
                            onClick={() => {
                                closeFileMenu()
                                onExportCsv()
                            }}
                            sx={{fontSize: 12}}
                        >
                            <DownloadIcon
                                fontSize="small"
                                style={{marginRight: 8}}
                            />
                            {t('toolbar.doc.exportCsv')}
                        </MenuItem>
                    </Menu>
                    <Tabs
                        value={activeTab}
                        onChange={(_, v) => setActiveTab(v)}
                        sx={{
                            minHeight: 0,
                            // The temp-mode bar to the right gives way, not
                            // the tabs.
                            flexShrink: 0,
                            '& .MuiTab-root': {
                                minHeight: 0,
                                minWidth: 0,
                                padding: '4px 10px',
                                fontSize: 12,
                                textTransform: 'none',
                            },
                        }}
                    >
                        <Tab value="home" label={t('toolbar.tabs.home')} />
                        <Tab value="insert" label={t('toolbar.tabs.insert')} />
                        <Tab
                            value="formulas"
                            label={t('toolbar.tabs.formulas')}
                        />
                        <Tab value="data" label={t('toolbar.tabs.data')} />
                        <Tab value="view" label={t('toolbar.tabs.view')} />
                        {/* The five above are the tabs every spreadsheet has;
                            this one is what only this spreadsheet has. It is
                            set apart by a rule and carries the accent even
                            when unselected — enough to draw the eye without
                            turning a tab strip into a badge. */}
                        <Tab
                            value="advanced"
                            label={t('toolbar.tabs.advanced')}
                            className={styles.tabAdvanced}
                        />
                    </Tabs>
                    <span className={styles.grow} />
                    {/* The temp-mode bar, when the mode is on: rendered by the
                        grid's view (it steps through the grid's changes) and
                        portalled in here, out of the way of the cells. */}
                    <div ref={tempBarSlot} className={styles.tempBarSlot} />
                    <FollowBar follow={follow} />
                    {/* Document-level actions. Saving lives here rather than
                        only in the File menu because it is the most-used one. */}
                    <Tooltip
                        title={
                            globalStore.showComments
                                ? t('toolbar.doc.hideComments')
                                : t('toolbar.doc.showComments')
                        }
                    >
                        <IconButton
                            size="small"
                            aria-label={t('toolbar.doc.toggleComments')}
                            color={
                                globalStore.showComments ? 'primary' : 'default'
                            }
                            onClick={() =>
                                globalStore.setShowComments(
                                    !globalStore.showComments
                                )
                            }
                        >
                            <ChatBubbleOutlineIcon fontSize="small" />
                        </IconButton>
                    </Tooltip>
                    <Tooltip title={t('toolbar.doc.downloadTip')}>
                        <span>
                            <button
                                type="button"
                                className={styles.saveBtn}
                                aria-label={t('toolbar.doc.saveWorkbook')}
                                disabled={saving}
                                onClick={saveWorkbook}
                            >
                                <SaveIcon fontSize="small" />
                                {saving
                                    ? t('toolbar.doc.saving')
                                    : t('toolbar.doc.save')}
                            </button>
                        </span>
                    </Tooltip>
                    <GithubStar />
                </div>

                {/* Row 3 — the active tab's controls. */}
                <div className={styles.ribbon}>
                    {activeTab === 'view' ? (
                        <>
                            <div className={styles.viewSection}>
                                {[
                                    {
                                        label: t('toolbar.view.splitView'),
                                        checked: globalStore.splitView,
                                        onChange: (v: boolean) =>
                                            globalStore.setSplitView(v),
                                    },
                                    {
                                        label: t('toolbar.view.popoutView'),
                                        checked: !!globalStore.popoutWindow,
                                        // Opened here, inside the click: a
                                        // webview blocks it any later.
                                        onChange: (v: boolean) => {
                                            if (!v)
                                                closePopoutWindow(
                                                    globalStore.popoutWindow
                                                )
                                            globalStore.setPopoutWindow(
                                                v
                                                    ? openPopoutWindow(
                                                          'logisheets-popout'
                                                      )
                                                    : null
                                            )
                                        },
                                    },
                                    {
                                        label: t('toolbar.view.blockOverlays'),
                                        checked:
                                            globalStore.alwaysShowBlockInfo,
                                        onChange: (v: boolean) =>
                                            globalStore.setAlwaysShowBlockInfo(
                                                v
                                            ),
                                    },
                                    {
                                        label: t('toolbar.view.showGridlines'),
                                        checked: globalStore.showGridlines,
                                        onChange: (v: boolean) => {
                                            globalStore.setShowGridlines(v)
                                            engine.setShowGridLines(v)
                                        },
                                    },
                                    {
                                        label: t('toolbar.view.showFormulas'),
                                        checked: globalStore.showFormulas,
                                        onChange: (v: boolean) =>
                                            globalStore.setShowFormulas(v),
                                    },
                                    {
                                        label: t('toolbar.view.showValues'),
                                        checked: showValues,
                                        onChange: (v: boolean) => {
                                            void engine.setShowCellValues(v)
                                            setShowValues(v)
                                        },
                                    },
                                    {
                                        label: t('toolbar.view.showComments'),
                                        checked: globalStore.showComments,
                                        onChange: (v: boolean) =>
                                            globalStore.setShowComments(v),
                                    },
                                ].map((item) => (
                                    <div
                                        className={styles.toggleItem}
                                        key={String(item.label)}
                                    >
                                        <FormControlLabel
                                            control={
                                                <Switch
                                                    size="small"
                                                    checked={item.checked}
                                                    onChange={(e) =>
                                                        item.onChange(
                                                            e.target.checked
                                                        )
                                                    }
                                                />
                                            }
                                            label={item.label}
                                            labelPlacement="start"
                                            sx={{
                                                m: 0,
                                                gap: '6px',
                                                '& .MuiFormControlLabel-label':
                                                    {
                                                        fontSize: 12,
                                                    },
                                            }}
                                        />
                                    </div>
                                ))}
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Language. A build ships with one by default (see
                                crafts.config.json), so this is the escape hatch
                                rather than the main road — which is why it sits
                                with the other display preferences. The choice
                                is remembered on the device and outranks the
                                build's default from then on. */}
                            <div className={styles.section}>
                                <FormControl size="small">
                                    <Select
                                        size="small"
                                        value={getLocale()}
                                        onChange={(e) =>
                                            void setLocale(
                                                e.target.value as Locale
                                            )
                                        }
                                        sx={{
                                            minWidth: 110,
                                            maxHeight: 30,
                                            fontSize: 12,
                                        }}
                                        inputProps={{
                                            'aria-label': String(
                                                t('app.language')
                                            ),
                                        }}
                                    >
                                        {SUPPORTED_LOCALES.map((l) => (
                                            <MenuItem
                                                key={l}
                                                value={l}
                                                sx={{fontSize: 12}}
                                            >
                                                {t(`app.languageName.${l}`)}
                                            </MenuItem>
                                        ))}
                                    </Select>
                                </FormControl>
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Zoom */}
                            <div className={styles.section}>
                                <Tooltip title={t('toolbar.view.zoomOut')}>
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.view.zoomOut'
                                            )}
                                            onClick={() => engine.zoomOut()}
                                        >
                                            <ZoomOutIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                                <span className={styles.zoomLabel}>
                                    {zoomPct}%
                                </span>
                                <Tooltip title={t('toolbar.view.zoomIn')}>
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.view.zoomIn'
                                            )}
                                            onClick={() => engine.zoomIn()}
                                        >
                                            <ZoomInIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                                <ToolButton
                                    label={t('toolbar.view.resetZoom')}
                                    tip={t('toolbar.view.resetZoomTip')}
                                    icon={
                                        <CenterFocusStrongIcon fontSize="small" />
                                    }
                                    onClick={() => engine.resetZoom()}
                                />
                            </div>
                        </>
                    ) : null}
                    {activeTab === 'insert' ? (
                        <>
                            <div className={styles.section}>
                                {createBlockButton}
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Insert / create */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.insert.chart')}
                                    tip={t('toolbar.insert.chartTip')}
                                    icon={<BarChartIcon fontSize="small" />}
                                    onClick={(e) =>
                                        setChartAnchor(e.currentTarget)
                                    }
                                    disabled={!hasSelectedData}
                                />
                                <Menu
                                    anchorEl={chartAnchor}
                                    open={Boolean(chartAnchor)}
                                    onClose={() => setChartAnchor(null)}
                                >
                                    {CHART_TYPES.map((kind) => (
                                        <MenuItem
                                            key={kind}
                                            onClick={() => {
                                                setChartAnchor(null)
                                                engine.insertChart(kind)
                                            }}
                                        >
                                            {t(`toolbar.chartType.${kind}`)}
                                        </MenuItem>
                                    ))}
                                </Menu>
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Objects */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.insert.image')}
                                    tip={t('toolbar.insert.imageTip')}
                                    icon={
                                        <ImageOutlinedIcon fontSize="small" />
                                    }
                                    onClick={insertImage}
                                    disabled={!hasSelectedData}
                                />
                                <ToolButton
                                    label={t('toolbar.insert.comment')}
                                    tip={t('toolbar.insert.commentTip')}
                                    icon={
                                        <AddCommentOutlinedIcon fontSize="small" />
                                    }
                                    onClick={addComment}
                                    disabled={!hasSelectedData}
                                />
                            </div>
                        </>
                    ) : null}
                    {activeTab === 'formulas' ? (
                        <>
                            {/* Function library */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.formulas.autoSum')}
                                    tip={t('toolbar.formulas.autoSumTip')}
                                    icon={<FunctionsIcon fontSize="small" />}
                                    onClick={autoSum}
                                    disabled={!hasSelectedData}
                                />
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Formula auditing */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.formulas.precedents')}
                                    tip={t('toolbar.formulas.precedentsTip')}
                                    icon={
                                        <NorthEastOutlinedIcon fontSize="small" />
                                    }
                                    onClick={() => traceCell('precedents')}
                                    disabled={!hasSelectedData}
                                />
                                <ToolButton
                                    label={t('toolbar.formulas.dependents')}
                                    tip={t('toolbar.formulas.dependentsTip')}
                                    icon={
                                        <SouthWestOutlinedIcon fontSize="small" />
                                    }
                                    onClick={() => traceCell('dependents')}
                                    disabled={!hasSelectedData}
                                />
                                <ToolButton
                                    label={t('toolbar.formulas.clearArrows')}
                                    tip={t('toolbar.formulas.clearArrowsTip')}
                                    icon={
                                        <LayersClearOutlinedIcon fontSize="small" />
                                    }
                                    onClick={() => globalStore.clearTrace()}
                                    disabled={!globalStore.traceResult}
                                />
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Defined names */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.formulas.nameManager')}
                                    tip={t('toolbar.formulas.nameManagerTip')}
                                    icon={
                                        <LabelOutlinedIcon fontSize="small" />
                                    }
                                    onClick={() => void openNameManager()}
                                />
                            </div>
                        </>
                    ) : null}
                    {activeTab === 'advanced' ? (
                        <>
                            {/* What this spreadsheet has that others do not:
                                structured blocks, crafts, the assistant, and
                                the uncommitted "temp" branch. Grouped together
                                so the product's own concepts are one place
                                rather than scattered through Excel's tabs. */}
                            <div className={styles.section}>
                                {createBlockButton}
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            <div className={styles.section}>
                                {onToggleWatson ? (
                                    <ToolButton
                                        label={t('toolbar.advanced.watson')}
                                        tip={t('toolbar.advanced.watsonTip')}
                                        icon={
                                            <AutoAwesomeIcon fontSize="small" />
                                        }
                                        onClick={onToggleWatson}
                                        active={watsonActive}
                                    />
                                ) : null}
                                {onToggleCraft ? (
                                    <ToolButton
                                        label={t('toolbar.advanced.crafts')}
                                        tip={t('toolbar.advanced.craftsTip')}
                                        icon={
                                            <ExtensionIcon fontSize="small" />
                                        }
                                        onClick={onToggleCraft}
                                        active={craftActive}
                                    />
                                ) : null}
                                <ToolButton
                                    label={t('toolbar.advanced.tempMode')}
                                    tip={
                                        globalStore.isTempMode
                                            ? t(
                                                  'toolbar.advanced.tempModeExitTip'
                                              )
                                            : t(
                                                  'toolbar.advanced.tempModeEnterTip'
                                              )
                                    }
                                    icon={<ScienceIcon fontSize="small" />}
                                    onClick={() => void onToggleTempMode()}
                                    active={globalStore.isTempMode}
                                />
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Blocks, crafts and Watson are this product's own
                                vocabulary — nothing carried over from Excel
                                tells you what they are. The tab that gathers
                                them is the one place someone will look, so it
                                is where the way out to the docs belongs. */}
                            <div className={styles.section}>
                                <Tooltip title={t('toolbar.advanced.helpTip')}>
                                    <a
                                        className={styles.helpLink}
                                        // `.html` is not optional: the docs site does not set VitePress'
                                        // `cleanUrls`, so the extensionless path 404s.
                                        href="https://docs.logisheets.com/introduction.html"
                                        target="_blank"
                                        rel="noreferrer noopener"
                                    >
                                        <HelpOutlineIcon fontSize="small" />
                                        {t('toolbar.advanced.help')}
                                    </a>
                                </Tooltip>
                            </div>
                        </>
                    ) : null}
                    {activeTab === 'data' ? (
                        <>
                            {/* Rules */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t(
                                        'toolbar.data.conditionalFormatting'
                                    )}
                                    tip={t(
                                        'toolbar.data.conditionalFormattingTip'
                                    )}
                                    icon={
                                        <PaletteOutlinedIcon fontSize="small" />
                                    }
                                    disabled={!hasSelectedData}
                                    onClick={openConditionalFormatting}
                                />
                                <ToolButton
                                    label={t('toolbar.data.dataValidation')}
                                    tip={t('toolbar.data.dataValidationTip')}
                                    icon={<RuleOutlinedIcon fontSize="small" />}
                                    disabled={!hasSelectedData}
                                    onClick={openDataValidation}
                                />
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Find */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.data.findReplace')}
                                    tip={t('toolbar.data.findReplaceTip')}
                                    icon={<SearchIcon fontSize="small" />}
                                    onClick={() =>
                                        globalStore.requestFind(true)
                                    }
                                />
                            </div>
                        </>
                    ) : null}
                    {activeTab === 'home' ? (
                        <>
                            {/* History */}
                            <div className={styles.section}>
                                <Tooltip title={t('toolbar.home.undo')}>
                                    <IconButton size="small" onClick={undo}>
                                        <UndoIcon fontSize="small" />
                                    </IconButton>
                                </Tooltip>
                                <Tooltip title={t('toolbar.home.redo')}>
                                    <IconButton size="small" onClick={redo}>
                                        <RedoIcon fontSize="small" />
                                    </IconButton>
                                </Tooltip>
                                <Tooltip
                                    title={t('toolbar.home.historyTip', {
                                        shortcut: historyKeyLabel(),
                                    })}
                                >
                                    <IconButton
                                        size="small"
                                        aria-label={t('toolbar.home.history')}
                                        color={
                                            globalStore.tempReviewPanelOpen
                                                ? 'primary'
                                                : 'default'
                                        }
                                        onClick={() =>
                                            globalStore.setTempReviewPanelOpen(
                                                !globalStore.tempReviewPanelOpen
                                            )
                                        }
                                        data-testid="toolbar-history"
                                    >
                                        <HistoryIcon fontSize="small" />
                                    </IconButton>
                                </Tooltip>
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />

                            {/* Clipboard */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.home.painter')}
                                    tip={t('toolbar.home.painterTip')}
                                    icon={<FormatPaintIcon fontSize="small" />}
                                    onClick={onFormatPainter}
                                    disabled={!hasSelectedData}
                                    active={!!formatBrushOn}
                                />
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Font */}
                            <div className={styles.section}>
                                <Select
                                    size="small"
                                    value={fontName}
                                    onChange={onFontNameChange}
                                    disabled={!hasSelectedData}
                                    sx={{
                                        minWidth: 120,
                                        maxHeight: 30,
                                        fontSize: 12,
                                    }}
                                >
                                    {(FONT_FAMILIES.includes(fontName)
                                        ? FONT_FAMILIES
                                        : [fontName, ...FONT_FAMILIES]
                                    ).map((f) => (
                                        <MenuItem
                                            key={f}
                                            value={f}
                                            sx={{fontSize: 12, fontFamily: f}}
                                        >
                                            {f}
                                        </MenuItem>
                                    ))}
                                </Select>
                                {/* Point size: an editable box with a dropdown, as in Excel and
                                    Sheets. The stepper buttons that used to be here could only walk the
                                    size one point at a time, so setting 24 took fourteen clicks. */}
                                <div
                                    className={styles.fontSize}
                                    ref={fontSizeBoxRef}
                                >
                                    <input
                                        aria-label={t('toolbar.home.fontSize')}
                                        value={fontPtDraft ?? String(fontPt)}
                                        disabled={!hasSelectedData}
                                        onChange={(e) =>
                                            setFontPtDraft(e.target.value)
                                        }
                                        onBlur={() => {
                                            if (fontPtDraft !== null)
                                                applyFontSize(
                                                    Number(fontPtDraft)
                                                )
                                        }}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter')
                                                e.currentTarget.blur()
                                            // Escape abandons the edit and shows the real size again.
                                            if (e.key === 'Escape') {
                                                setFontPtDraft(null)
                                                e.currentTarget.blur()
                                            }
                                            // The old stepper behaviour, on the keys that mean it.
                                            if (e.key === 'ArrowUp') {
                                                e.preventDefault()
                                                applyFontSize(fontPt + 1)
                                            }
                                            if (e.key === 'ArrowDown') {
                                                e.preventDefault()
                                                applyFontSize(fontPt - 1)
                                            }
                                        }}
                                    />
                                    <Tooltip title={t('toolbar.home.fontSize')}>
                                        <span>
                                            <IconButton
                                                className={styles.fontSizeCaret}
                                                size="small"
                                                aria-label={t(
                                                    'toolbar.home.chooseFontSize'
                                                )}
                                                disabled={!hasSelectedData}
                                                onClick={() =>
                                                    setFontSizeAnchor(
                                                        fontSizeBoxRef.current
                                                    )
                                                }
                                            >
                                                <ArrowDropDownIcon fontSize="small" />
                                            </IconButton>
                                        </span>
                                    </Tooltip>
                                    {/* Anchored to the whole box, not to the
                                        caret: hanging a menu off a 16px button
                                        left it visibly out of line with the
                                        field it belongs to. */}
                                    <Menu
                                        anchorEl={fontSizeAnchor}
                                        open={Boolean(fontSizeAnchor)}
                                        onClose={() => setFontSizeAnchor(null)}
                                        anchorOrigin={{
                                            vertical: 'bottom',
                                            horizontal: 'left',
                                        }}
                                        transformOrigin={{
                                            vertical: 'top',
                                            horizontal: 'left',
                                        }}
                                        slotProps={{
                                            paper: {
                                                sx: {
                                                    minWidth:
                                                        fontSizeAnchor?.offsetWidth,
                                                    maxHeight: 320,
                                                },
                                            },
                                        }}
                                    >
                                        {FONT_PT_CHOICES.map((pt) => (
                                            <MenuItem
                                                key={pt}
                                                selected={pt === fontPt}
                                                sx={{
                                                    fontSize: 12,
                                                    minHeight: 28,
                                                }}
                                                onClick={() => {
                                                    setFontSizeAnchor(null)
                                                    applyFontSize(pt)
                                                }}
                                            >
                                                {pt}
                                            </MenuItem>
                                        ))}
                                    </Menu>
                                </div>
                                <Tooltip
                                    title={t('toolbar.home.increaseFontSize')}
                                >
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.home.increaseFontSize'
                                            )}
                                            disabled={!hasSelectedData}
                                            onClick={() =>
                                                applyFontSize(nextFontPt(1))
                                            }
                                        >
                                            <TextIncreaseIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                                <Tooltip
                                    title={t('toolbar.home.decreaseFontSize')}
                                >
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.home.decreaseFontSize'
                                            )}
                                            disabled={!hasSelectedData}
                                            onClick={() =>
                                                applyFontSize(nextFontPt(-1))
                                            }
                                        >
                                            <TextDecreaseIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Font style */}
                            <div className={styles.section}>
                                <Tooltip title={t('toolbar.home.bold')}>
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t('toolbar.home.bold')}
                                            onClick={onToggleBold}
                                            color={bold ? 'primary' : 'default'}
                                            disabled={!hasSelectedData}
                                        >
                                            <FormatBoldIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                                <Tooltip title={t('toolbar.home.italic')}>
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.home.italic'
                                            )}
                                            onClick={onToggleItalic}
                                            color={
                                                italic ? 'primary' : 'default'
                                            }
                                            disabled={!hasSelectedData}
                                        >
                                            <FormatItalicIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                                <Tooltip title={t('toolbar.home.underline')}>
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.home.underline'
                                            )}
                                            onClick={onToggleUnderline}
                                            color={
                                                underline
                                                    ? 'primary'
                                                    : 'default'
                                            }
                                            disabled={!hasSelectedData}
                                        >
                                            <FormatUnderlinedIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                                <Tooltip
                                    title={t('toolbar.home.strikethrough')}
                                >
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.home.strikethrough'
                                            )}
                                            onClick={onToggleStrike}
                                            color={
                                                strike ? 'primary' : 'default'
                                            }
                                            disabled={!hasSelectedData}
                                        >
                                            <StrikethroughS
                                                fontSize="small"
                                                style={{
                                                    textDecoration:
                                                        'line-through',
                                                }}
                                            />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Colour and borders */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.home.textColor')}
                                    tip={t('toolbar.home.textColorTip')}
                                    icon={
                                        <FormatColorTextIcon fontSize="small" />
                                    }
                                    onClick={() => setColorPicking('font')}
                                    disabled={!hasSelectedData}
                                />
                                <ToolButton
                                    label={t('toolbar.home.fillColor')}
                                    tip={t('toolbar.home.fillColorTip')}
                                    icon={
                                        <FormatColorFillIcon fontSize="small" />
                                    }
                                    onClick={() => setColorPicking('fill')}
                                    disabled={!hasSelectedData}
                                />
                                <ToolButton
                                    label={t('toolbar.home.borders')}
                                    tip={t('toolbar.home.bordersTip')}
                                    icon={<BorderIcon fontSize="small" />}
                                    onClick={() => setBorderOpen(true)}
                                    disabled={!hasSelectedData}
                                />
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Alignment */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.home.align')}
                                    tip={t('toolbar.home.alignTip')}
                                    icon={
                                        <ArrowDropDownIcon fontSize="small" />
                                    }
                                    onClick={onAlignClick}
                                    disabled={!hasSelectedData}
                                />
                                <ToolButton
                                    label={t('toolbar.home.wrap')}
                                    tip={t('toolbar.home.wrapTip')}
                                    icon={<WrapTextIcon fontSize="small" />}
                                    onClick={onToggleWrapText}
                                    disabled={!hasSelectedData}
                                    active={wrapText}
                                />
                                <ToolButton
                                    label={t('toolbar.home.merge')}
                                    tip={t('toolbar.home.mergeTip')}
                                    icon={<MergeCellsIcon />}
                                    onClick={onMergeOrSplitClick}
                                    disabled={mergedOn === null}
                                    active={!!mergedOn}
                                />
                            </div>

                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* number formatter */}
                            <div className={styles.section}>
                                <Select
                                    size="small"
                                    value={numberFormat}
                                    onChange={onNumberFormatChange}
                                    displayEmpty
                                    disabled={!hasSelectedData}
                                    sx={{
                                        minWidth: 100,
                                        maxHeight: 30,
                                        fontSize: 12,
                                    }}
                                >
                                    <MenuItem
                                        value="general"
                                        sx={{fontSize: 12}}
                                    >
                                        {t('toolbar.numberFormat.general')}
                                    </MenuItem>
                                    <MenuItem
                                        value="number"
                                        sx={{fontSize: 12}}
                                    >
                                        {t('toolbar.numberFormat.number')}
                                    </MenuItem>
                                    <MenuItem
                                        value="fraction"
                                        sx={{fontSize: 12}}
                                    >
                                        {t('toolbar.numberFormat.fraction')}
                                    </MenuItem>
                                    <MenuItem
                                        value="percent"
                                        sx={{fontSize: 12}}
                                    >
                                        {t('toolbar.numberFormat.percent')}
                                    </MenuItem>
                                    <MenuItem value="text" sx={{fontSize: 12}}>
                                        {t('toolbar.numberFormat.text')}
                                    </MenuItem>
                                    <MenuItem value="date" sx={{fontSize: 12}}>
                                        {t('toolbar.numberFormat.date')}
                                    </MenuItem>
                                    <MenuItem value="time" sx={{fontSize: 12}}>
                                        {t('toolbar.numberFormat.time')}
                                    </MenuItem>
                                </Select>
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Cells. The insert button carries the noun; its
                                delete twin is a bare minus beside it, which
                                reads as "one fewer of these" without spending
                                a second label on the same word. */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.home.rows')}
                                    tip={t('toolbar.home.rowsTip')}
                                    icon={
                                        <TableRowsOutlinedIcon fontSize="small" />
                                    }
                                    onClick={() => lineOp('row', 'insert')}
                                    disabled={!hasSelectedData}
                                />
                                <Tooltip
                                    title={t('toolbar.home.deleteRowsTip')}
                                >
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.home.deleteRows'
                                            )}
                                            disabled={!hasSelectedData}
                                            onClick={() =>
                                                lineOp('row', 'delete')
                                            }
                                        >
                                            <RemoveCircleOutlineIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                                <ToolButton
                                    label={t('toolbar.home.cols')}
                                    tip={t('toolbar.home.colsTip')}
                                    icon={
                                        <ViewWeekOutlinedIcon fontSize="small" />
                                    }
                                    onClick={() => lineOp('col', 'insert')}
                                    disabled={!hasSelectedData}
                                />
                                <Tooltip
                                    title={t('toolbar.home.deleteColsTip')}
                                >
                                    <span>
                                        <IconButton
                                            size="small"
                                            aria-label={t(
                                                'toolbar.home.deleteCols'
                                            )}
                                            disabled={!hasSelectedData}
                                            onClick={() =>
                                                lineOp('col', 'delete')
                                            }
                                        >
                                            <RemoveCircleOutlineIcon fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                            </div>
                            <Divider
                                orientation="vertical"
                                flexItem
                                className={styles.divider}
                            />
                            {/* Editing */}
                            <div className={styles.section}>
                                <ToolButton
                                    label={t('toolbar.home.clear')}
                                    tip={t('toolbar.home.clearTip')}
                                    icon={<BackspaceIcon fontSize="small" />}
                                    onClick={clearCells}
                                    disabled={!hasSelectedData}
                                />
                                <ToolButton
                                    label={t('toolbar.home.find')}
                                    tip={t('toolbar.home.findTip')}
                                    icon={<SearchIcon fontSize="small" />}
                                    onClick={() => globalStore.requestFind()}
                                />
                            </div>
                        </>
                    ) : null}
                </div>

                {/* Color pickers */}
                <Dialog
                    open={colorPicking !== ''}
                    onClose={() => setColorPicking('')}
                    maxWidth={false}
                    PaperProps={{sx: {p: 1.5}}}
                >
                    <SketchPicker
                        color={colorPicking === 'font' ? fontColor : fillColor}
                        onChangeComplete={onPick}
                    />
                </Dialog>

                {/* Borders modal */}
                <Dialog
                    open={borderOpen}
                    onClose={() => setBorderOpen(false)}
                    maxWidth={false}
                    PaperProps={{sx: {p: 2}}}
                >
                    <BorderSettingComponent
                        selectedData={selectedData}
                        close={() => setBorderOpen(false)}
                    />
                </Dialog>

                {/* Alignment popover (3x3 grid – we only wire horizontal choices) */}
                <Popover
                    open={Boolean(alignAnchor)}
                    anchorEl={alignAnchor}
                    onClose={() => setAlignAnchor(null)}
                    anchorOrigin={{vertical: 'bottom', horizontal: 'left'}}
                >
                    <div className={styles.alignGrid}>
                        {/* Top row (not wired) */}
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('left-top')}
                        >
                            <AlignCellIcon pos="left-top" />
                        </button>
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('center-top')}
                        >
                            <AlignCellIcon pos="center-top" />
                        </button>
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('right-top')}
                        >
                            <AlignCellIcon pos="right-top" />
                        </button>
                        {/* Middle row */}
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('left-center')}
                        >
                            <AlignCellIcon pos="left-center" />
                        </button>
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('center-center')}
                        >
                            <AlignCellIcon pos="center-center" />
                        </button>
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('right-center')}
                        >
                            <AlignCellIcon pos="right-center" />
                        </button>
                        {/* Bottom row (not wired) */}
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('left-bottom')}
                        >
                            <AlignCellIcon pos="left-bottom" />
                        </button>
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('center-bottom')}
                        >
                            <AlignCellIcon pos="center-bottom" />
                        </button>
                        <button
                            className={styles.alignCell}
                            onClick={() => onChooseAlign('right-bottom')}
                        >
                            <AlignCellIcon pos="right-bottom" />
                        </button>
                    </div>
                </Popover>

                {/* The dialog is content, not a modal of its own — the cell
                    context menu wraps it the same way. */}
                <Dialog
                    open={!!cfRange}
                    onClose={() => setCfRange(null)}
                    disableScrollLock
                    disableAutoFocus
                    disableEnforceFocus
                    disableRestoreFocus
                    container={document.body}
                    PaperProps={{sx: {zIndex: 2000, p: 0}}}
                >
                    {cfRange && (
                        <ConditionalFormattingDialog
                            dataSvc={DATA_SERVICE}
                            sheetIdx={cfRange.sheetIdx}
                            range={cfRange}
                            onClose={() => setCfRange(null)}
                        />
                    )}
                </Dialog>

                <Dialog
                    open={!!dvRange}
                    onClose={() => setDvRange(null)}
                    disableScrollLock
                    disableRestoreFocus
                    container={document.body}
                    PaperProps={{sx: {zIndex: 2000, p: 0}}}
                >
                    {dvRange && (
                        <DataValidationDialog
                            dataSvc={DATA_SERVICE}
                            sheetIdx={dvRange.sheetIdx}
                            range={dvRange}
                            onClose={() => setDvRange(null)}
                        />
                    )}
                </Dialog>

                <Dialog
                    open={!!nameManager}
                    onClose={() => setNameManager(null)}
                    disableScrollLock
                    disableRestoreFocus
                    container={document.body}
                    PaperProps={{sx: {zIndex: 2000, p: 0}}}
                >
                    {nameManager && (
                        <NameManagerDialog
                            dataSvc={DATA_SERVICE}
                            sheetIdx={nameManager.sheetIdx}
                            initialRefersTo={nameManager.refersTo}
                            onGoTo={(range) => {
                                const setSelection =
                                    globalStore.activeViewContext?.setSelection
                                if (!setSelection) return
                                void goToNameRange(
                                    DATA_SERVICE,
                                    range,
                                    DATA_SERVICE.getCurrentSheetIdx(),
                                    setActiveSheet,
                                    setSelection
                                )
                                setNameManager(null)
                            }}
                            onClose={() => setNameManager(null)}
                        />
                    )}
                </Dialog>

                {composerOpen && (
                    <BlockComposerComponent
                        selectedData={selectedData}
                        close={() => setComposerOpen(false)}
                    />
                )}
            </div>
        )
    }
)
