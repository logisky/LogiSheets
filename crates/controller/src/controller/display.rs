use crate::CellInfo;
use crate::block_manager::schema_manager::field_type::FieldTypeParts;

use super::style::Style;
use gents_derives::TS;
use logisheets_base::{BlockId, SheetId};

use crate::block_manager::schema_manager::schema::RenderId;

#[derive(Debug, Clone, TS)]
/// An offset from the sheet's top-left corner, in Excel's native units, which
/// DIFFER per axis: `y` sums row heights in points, `x` sums column widths in
/// character-width units. Neither is pixels; hosts convert each axis
/// separately (the engine UI uses `ptToPx` / `widthToPx`).
#[ts(file_name = "cell_position.ts", rename_all = "camelCase")]
pub struct CellPosition {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, TS)]
/// A 0-based grid position. Note the axis naming: `x` is the COLUMN and `y`
/// is the ROW.
#[ts(file_name = "cell_coordinate.ts", rename_all = "camelCase")]
pub struct CellCoordinate {
    pub x: usize,
    pub y: usize,
}

/// One exported block row: the field values in schema (column) order. Wrapping
/// the row in a struct keeps the exported matrix as `BlockDataRow[]` rather
/// than a nested `Value[][]`, which the TS binding generator can't render.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "block_data_row.ts", rename_all = "camelCase")]
pub struct BlockDataRow {
    pub cells: Vec<crate::Value>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "cell_coordinate_with_sheet.ts", rename_all = "camelCase")]
pub struct CellCoordinateWithSheet {
    pub sheet_idx: usize,
    pub coordinate: CellCoordinate,
}

#[derive(Debug, Clone, TS)]
/// A shadow cell's value and the rectangle of the cell it shadows
/// ([`CellPosition`] units).
#[ts(file_name = "shadow_cell_info.ts", rename_all = "camelCase")]
pub struct ShadowCellInfo {
    pub start_position: CellPosition,
    pub end_position: CellPosition,
    pub value: Value,
}

#[derive(Debug, Clone, Default, TS)]
/// Everything needed to paint a rectangle of the sheet. Hidden rows and
/// columns are left out of `rows`/`cols`; `merge_cells` holds merges that
/// intersect the window; `blocks` the blocks any included cell belongs to.
#[ts(file_name = "display_window.ts", rename_all = "camelCase")]
pub struct DisplayWindow {
    pub cells: Vec<CellInfo>,
    pub rows: Vec<RowInfo>,
    pub cols: Vec<ColInfo>,
    pub comments: Vec<Comment>,
    pub merge_cells: Vec<MergeCell>,
    pub blocks: Vec<BlockDisplayInfo>,
}

#[derive(Debug, Clone, TS)]
/// A block with its on-sheet rectangle ([`CellPosition`] units; `end` is the
/// far corner of its bottom-right cell).
#[ts(file_name = "block_display_info.ts", rename_all = "camelCase")]
pub struct BlockDisplayInfo {
    pub info: BlockInfo,
    pub start_position: CellPosition,
    pub end_position: CellPosition,
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "display_window_with_start_point.ts",
    rename_all = "camelCase"
)]
pub struct DisplayWindowWithStartPoint {
    pub window: DisplayWindow,
    pub start_x: f64,
    pub start_y: f64,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_names.ts", rename_all = "camelCase")]
pub struct SheetNames {
    pub names: Vec<String>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_info.ts", rename_all = "camelCase")]
pub struct SheetInfo {
    pub name: String,
    pub id: SheetId,
    pub hidden: bool,
    /// ARGB hex as stored (see `SetSheetColor`); `""` when unset.
    pub tab_color: String,
    pub freeze: Option<crate::FreezePanes>,
    /// The filtered blocks of the sheet, by id. Here because a block whose
    /// every row is filtered out is in no display window to say so itself.
    pub filters: Vec<crate::SheetFilter>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_blocks.ts", rename_all = "camelCase")]
pub struct SheetBlocks {
    pub sheet_idx: usize,
    pub blocks: Vec<BlockInfo>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "block_info.ts", rename_all = "camelCase")]
pub struct BlockInfo {
    pub sheet_idx: usize,
    pub sheet_id: SheetId,
    pub block_id: BlockId,
    /// 0-based sheet row of the block's top-left cell.
    pub row_start: usize,
    pub row_cnt: usize,
    /// 0-based sheet column of the block's top-left cell.
    pub col_start: usize,
    pub col_cnt: usize,
    pub schema: Option<BlockSchema>,
    pub field_renders: Vec<FieldRenderEntry>,
    pub cells: Vec<BlockCellInfo>,
    /// What the block is for, in prose — empty when nobody said. The schema
    /// describes the shape of the records; this is the only thing that says
    /// what they mean, which is what an AI reading the sheet needs.
    pub description: String,
    /// The craft that created the block, empty for one the user made.
    pub owner: String,
    /// The block's default write policy.
    pub modify_policy: crate::edit_action::ModifyPolicy,
    /// Per-operation overrides of it. Do not read these apart to decide
    /// whether an edit is allowed — ask `Workbook::may_modify_block`, so
    /// every host answers the question the same way.
    pub permissions: crate::edit_action::BlockPermissions,
    /// Which block this one ANALYSES, when it is an analysis block — a total
    /// row, a set of statistics, later a pivot. `None` for an ordinary block.
    ///
    /// Reported in both directions on purpose. An agent reading the sheet has
    /// to be able to tell a table from its analysis: the rows of an analysis
    /// block are its own records, not the source's, and summing them alongside
    /// the source would double-count. See `design/block-analysis.md`.
    pub analyzes: Option<BlockId>,
    /// The blocks that analyse THIS one. Empty for a block nobody summarises.
    pub analyzed_by: Vec<BlockId>,
    /// When this analysis block is a PIVOT, the recipe it derives from.
    /// `None` for a total row and for an ordinary block.
    ///
    /// Reported because a pivot's SHAPE is data, so a reader has to know it is
    /// looking at one: a stale pivot's numbers are each correct while a whole
    /// group is simply absent, which is the one way a block can mislead
    /// without being wrong. See `design/block-pivot.md` §8.
    pub pivot: Option<crate::block_manager::schema_manager::field_type::PivotSpecParts>,
    /// Who made the block, how, and what its data was read from. Absent when
    /// nobody recorded it: a block from an older file, or from a writer that
    /// did not sign its transaction. `owner` may still name the craft.
    pub origin: Option<crate::edit_action::BlockOrigin>,
    /// The filter on it, if any: some of its records may not be showing.
    pub filter: Option<crate::block_manager::filter::BlockFilterInfo>,
}

/// A range that is linked to a backing block: the *source* range (the cells the
/// user references, e.g. `A1:A10`) resolved to sheet coordinates, plus the block
/// id it redirects to. The app draws an outer border around the source range.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "link_info.ts", rename_all = "camelCase")]
pub struct LinkInfo {
    pub sheet_idx: usize,
    pub block_id: BlockId,
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "block_schema.ts", rename_all = "camelCase")]
pub struct BlockSchema {
    pub name: String,
    pub schema_type: BlockSchemaType,
    pub keys: Vec<BlockSchemaKeyEntry>,
    pub fields: Vec<BlockSchemaFieldEntry>,
    pub random_entries: Vec<BlockSchemaRandomEntry>,
    /// Block-relative index of the line holding field NAMES rather than a
    /// record, when the schema declares one.
    ///
    /// An INDEX rather than the line id the schema stores, because a host
    /// counts lines from the block's corner and has no business knowing line
    /// ids. Absent for the blocks that have no header line, which is most.
    pub header_idx: Option<usize>,
    /// Block-relative index of the KEY line, on the same axis `fields` are
    /// numbered on: the key COLUMN of a row schema, the key ROW of a column
    /// schema.
    ///
    /// Comparable with [`BlockSchemaFieldEntry::idx`], and deliberately NOT
    /// with [`BlockSchemaKeyEntry::idx`], which counts along the RECORD axis —
    /// see `api::worksheet::key_index` for what conflating the two cost.
    /// `None` only for a random schema, which has no key axis.
    pub key_idx: Option<usize>,
    /// Field groups whose values must not repeat in COMBINATION — the block's
    /// own rule, as opposed to the per-field ones on each entry.
    pub unique_together: Vec<crate::edit_action::UniqueTogetherGroup>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "block_schema_type.ts", rename_all = "camelCase")]
pub enum BlockSchemaType {
    Row,
    Col,
    Random,
}

#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "block_schema_key_entry.ts", rename_all = "camelCase")]
pub struct BlockSchemaKeyEntry {
    pub key: String,
    pub idx: usize,
}

#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "block_schema_field_entry.ts", rename_all = "camelCase")]
pub struct BlockSchemaFieldEntry {
    pub field: String,
    pub idx: usize,
    pub render_id: RenderId,
    /// Raw value-formula template (e.g. `=#FIELD("qty")*#FIELD("price")`)
    /// or `None` for free-form fields. Engine-managed: writing a value
    /// to a templated cell is rejected.
    pub value_formula: Option<String>,
    /// Raw validation-formula template. Engine installs a
    /// `ShadowKind::Validation` shadow per row at bind / insert time;
    /// host UI reads the shadow to render warning markers.
    pub validation_formula: Option<String>,
    /// Raw editability-formula template. Engine installs a
    /// `ShadowKind::UserEditable` shadow per row at bind / insert time;
    /// host permission layer reads the shadow to gate writes.
    pub editability_formula: Option<String>,
    /// The field's declaration — what it is, what it is for, and the two
    /// non-formula constraints. Absent means nobody said: a block bound before
    /// the declaration existed, or converted from plain cells.
    ///
    /// This is the half that used to live only in the host, keyed by
    /// `render_id` and persisted as opaque JSON, so no headless host could read
    /// it and `describe_block` could not report a type in any host. See
    /// `design/block-field-semantics.md`.
    pub field_type: Option<FieldTypeParts>,
    pub description: Option<String>,
    pub required: bool,
    pub unique: bool,
    pub default_value: Option<String>,
    /// Who may write to this field's cells: `inherit` | `ownerOnly` |
    /// `anyone`. A declaration for the host to decide with — the engine does
    /// not know who is writing. Always reported, so a reader never has to
    /// guess what an absent value meant.
    pub write_policy: String,
    /// When the block analyses another one: how this field aggregates it —
    /// `SUM` | `COUNT` | `AVERAGE` | `MIN` | `MAX`, over `agg_field` of the
    /// analysed block. Both absent for an ordinary field, which is what the
    /// label column of a total row is.
    ///
    /// Reported so a reader can see WHAT the number is rather than only that
    /// it is a number — and so an agent knows not to write to it.
    pub agg_func: Option<String>,
    pub agg_field: Option<String>,
    /// When the block is a PIVOT and this column is hand-declared: the column
    /// dimension value it filters on (`*` = every value, a row total), and
    /// optionally its own measure and function. All absent for the derived
    /// columns of a plain cross-tab.
    pub pivot_col_value: Option<String>,
    pub pivot_measure: Option<String>,
    pub pivot_func: Option<String>,
}

impl BlockSchemaFieldEntry {
    /// Project one schema field for a reader. Four call sites in
    /// `api/worksheet.rs` built this by hand and differed only in how they
    /// found `idx`; going through one constructor is what keeps a newly-added
    /// declaration field from reaching two of them and not the other two.
    pub fn from_entry<F>(
        name: &str,
        idx: usize,
        entry: &crate::block_manager::schema_manager::schema::FieldEntry<F>,
    ) -> Self {
        let parts = entry.field_type.to_parts();
        Self {
            field: name.to_string(),
            idx,
            render_id: entry.render_id.clone(),
            value_formula: entry.value_formula.clone(),
            validation_formula: entry.validation_formula.clone(),
            editability_formula: entry.editability_formula.clone(),
            field_type: parts.kind.is_some().then_some(parts),
            description: entry.description.clone(),
            required: entry.required,
            unique: entry.unique,
            default_value: entry.default_value.clone(),
            write_policy: entry.write_policy.as_str().to_string(),
            agg_func: entry
                .aggregate
                .as_ref()
                .map(|a| a.func.as_str().to_string()),
            agg_field: entry.aggregate.as_ref().map(|a| a.source_field.clone()),
            pivot_col_value: entry.pivot_column.as_ref().map(|c| c.col_value_str()),
            pivot_measure: entry.pivot_column.as_ref().and_then(|c| c.measure.clone()),
            pivot_func: entry
                .pivot_column
                .as_ref()
                .and_then(|c| c.func.map(|f| f.as_str().to_string())),
        }
    }
}

#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "block_schema_random_entry.ts", rename_all = "camelCase")]
pub struct BlockSchemaRandomEntry {
    pub key: String,
    pub row: usize,
    pub col: usize,
    pub render_id: RenderId,
}

#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "field_render_entry.ts", rename_all = "camelCase")]
pub struct FieldRenderEntry {
    pub render_id: RenderId,
    pub style: Option<Style>,
    pub diy_render: bool,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "block_cell_info.ts", rename_all = "camelCase")]
pub struct BlockCellInfo {
    pub value: Value,
    // None means that no shadow cell has been created
    pub shadow_value: Option<Value>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "display_window_request.ts", rename_all = "camelCase")]
pub struct DisplayWindowRequest {
    pub sheet_idx: usize,
    pub height: f64,
    pub width: f64,
    pub start_x: f64,
    pub start_y: f64,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_merge_cells.ts", rename_all = "camelCase")]
pub struct SheetMergeCells {
    pub sheet_idx: usize,
    pub merge_cells: Vec<MergeCell>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_comments.ts", rename_all = "camelCase")]
pub struct SheetComments {
    pub sheet_idx: usize,
    pub comments: Vec<Comment>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "merge_cell.ts", rename_all = "camelCase")]
pub struct MergeCell {
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

/// An image placed in a cell. `data` is the base64-encoded image bytes and
/// `format` is the bare file extension (e.g. `png`). Used by the frontend to
/// render the image on the canvas at the cell's position.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "cell_image_info.ts", rename_all = "camelCase")]
pub struct CellImageInfo {
    pub row: usize,
    pub col: usize,
    pub id: String,
    pub format: String,
    pub data: String,
}

/// One data series of a chart, resolved for rendering. `values` holds the
/// cached numeric values (gaps are `null`); the frontend re-reads live values
/// from the source range and only falls back to these.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_series_info.ts", rename_all = "camelCase")]
pub struct ChartSeriesInfo {
    pub name: Option<String>,
    pub values: Vec<Option<f64>>,
    /// Resolved fill color as an RGB/ARGB hex (no `#`), or `None` to use the
    /// renderer's default palette. Scheme colors are resolved against the theme.
    pub color: Option<String>,
    /// `values` rendered with the label number format — the exact strings a
    /// data label should show. The renderer cannot do this itself: Excel
    /// number formats are evaluated by the core, not the host.
    pub formatted_values: Vec<Option<String>>,
    /// Bubble sizes, live from `size_ref` — a bubble chart's third dimension.
    /// Empty for every other chart kind.
    pub sizes: Vec<Option<f64>>,
    /// The bubble-size source range, e.g. `Sheet1!$D$2:$D$6`.
    pub size_ref: Option<String>,
    /// The kind this series is drawn as when it differs from the chart's own —
    /// what makes a combo chart. `None` means it follows `chart_type`.
    pub series_type: Option<String>,
    /// The series' source range, e.g. `Sheet1!$B$2:$E$2`. This is what an
    /// editor shows and rewrites when the user re-points the series.
    pub val_ref: Option<String>,
    /// Excel number-format code for this series' values, taken from the source
    /// cells (Excel's "linked to source"), falling back to the format the
    /// producer cached. `None` means render the raw number.
    pub num_fmt: Option<String>,
}

/// An axis' scale as it will be drawn. All-`None`/false is a fully automatic
/// axis, which is what most charts have.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_axis_scale_info.ts", rename_all = "camelCase")]
pub struct ChartAxisScaleInfo {
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub log_base: Option<f64>,
    pub reversed: bool,
    pub major_unit: Option<f64>,
    pub minor_unit: Option<f64>,
}

/// How a pie-of-pie / bar-of-pie divides its series between the two plots.
/// Empty for every other chart kind.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_of_pie_split_info.ts", rename_all = "camelCase")]
pub struct ChartOfPieSplitInfo {
    /// `auto | cust | percent | pos | val`.
    pub by: Option<String>,
    /// Read according to `by`: a count of trailing points, a value threshold,
    /// or a percentage.
    pub pos: Option<f64>,
    /// The second plot's size as a percentage of the first.
    pub second_size: Option<f64>,
}

/// What a chart draws next to each data point. All-false means no labels.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_data_labels_info.ts", rename_all = "camelCase")]
pub struct ChartDataLabelsInfo {
    pub show_value: bool,
    pub show_category: bool,
    pub show_series: bool,
    pub show_percent: bool,
    pub show_legend_key: bool,
    /// `ctr|inEnd|outEnd|inBase|bestFit`, or `None` for the renderer's default.
    pub position: Option<String>,
    /// Number-format code for the label's value; overrides the series format.
    pub num_fmt: Option<String>,
}

/// A chart anchored on a sheet, resolved for rendering. The anchor is its
/// from/to cell positions plus EMU offsets into those cells; `chart_type` is
/// one of `col|bar|line|area|pie|doughnut|scatter|radar|bubble|stock|ofPie|
/// barOfPie|surface|surface3d`; `legend_pos` (if any) is `top|bottom|left|right`.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_info.ts", rename_all = "camelCase")]
pub struct ChartInfo {
    pub chart_id: String,
    pub from_row: usize,
    pub from_col: usize,
    pub from_col_off: i64,
    pub from_row_off: i64,
    pub to_row: usize,
    pub to_col: usize,
    pub to_col_off: i64,
    pub to_row_off: i64,
    /// Set when the chart is anchored by a size rather than a second cell
    /// (`oneCellAnchor`): the frame's width and height in EMUs. `to_*` then
    /// repeats the `from` cell and carries no extent, so a host that wants to
    /// draw the frame should use these when they are present.
    pub ext_cx: Option<i64>,
    pub ext_cy: Option<i64>,
    pub chart_type: String,
    pub stacked: bool,
    pub title: Option<String>,
    pub legend_pos: Option<String>,
    /// Category labels, read live from `cat_ref` and formatted the way the
    /// source cells display (so dates read as dates), falling back to the
    /// labels cached in the file.
    pub categories: Vec<String>,
    /// The category (X) source range, e.g. `Sheet1!$A$2:$A$5`.
    pub cat_ref: Option<String>,
    pub series: Vec<ChartSeriesInfo>,
    pub cat_axis_title: Option<String>,
    pub val_axis_title: Option<String>,
    pub data_labels: ChartDataLabelsInfo,
    pub of_pie_split: ChartOfPieSplitInfo,
    pub val_axis_scale: ChartAxisScaleInfo,
    pub cat_axis_scale: ChartAxisScaleInfo,
    /// Number-format code for the value axis, live from the first series'
    /// source cells when the chart does not set one itself.
    pub val_axis_num_fmt: Option<String>,
    /// Set when the chart plots a block rather than fixed ranges. The refs
    /// above are then derived from the block as it is right now, so a host
    /// showing a chart's source should say which block it follows rather than
    /// present the range as something the user typed.
    pub block_source: Option<ChartBlockSourceInfo>,
    /// Set for a chart kept on save but not drawn or editable here — a
    /// chartEx kind such as `waterfall` or `treemap`, or `chart` for a
    /// classic chart whose part did not parse. Everything about plotting is
    /// then empty; the anchor fields are real, and moving, resizing and
    /// deleting it work as for any chart. `UpdateChart` on it is refused.
    pub preserved_kind: Option<String>,
    /// What to draw for a chartEx chart, computed from its live cells. Set
    /// alongside `preserved_kind` when the kind is one this build can draw;
    /// absent for a placeholder-only chart (a filled map, or a part that did
    /// not parse).
    pub ex: Option<ChartExInfo>,
}

/// A chartEx chart, already reduced to what is plotted. The statistics —
/// quartiles, bins, running shares — are computed by the engine with Excel's
/// rules, so every host draws the same numbers. Only the fields `kind` uses
/// are filled; the rest are empty.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_ex_info.ts", rename_all = "camelCase")]
pub struct ChartExInfo {
    /// `treemap` | `sunburst` | `funnel` | `waterfall` | `boxWhisker` |
    /// `histogram` | `pareto`.
    pub kind: String,
    pub title: Option<String>,
    pub series_name: Option<String>,
    /// Funnel stages, waterfall steps, histogram bin labels, Pareto bars (in
    /// plotted order: descending).
    pub categories: Vec<String>,
    /// One per category. For a histogram, the count in each bin.
    pub values: Vec<f64>,
    /// `values` formatted like their source cells.
    pub formatted_values: Vec<String>,
    /// Waterfall: indices into `categories` drawn as totals from zero.
    pub subtotals: Vec<u32>,
    /// Pareto: the running share of the total after each bar, in percent.
    pub cumulative_percent: Vec<f64>,
    /// Treemap / sunburst: the hierarchy, flattened.
    pub nodes: Vec<ChartExNode>,
    /// Box & whisker: one entry per series.
    pub box_series: Vec<ChartExBoxSeries>,
    /// Box & whisker: whether to draw the mean marker and outlier points.
    pub show_mean: bool,
    pub show_outliers: bool,
    /// Number format of the source values, for axis ticks and labels.
    pub num_fmt: Option<String>,
    /// The editable settings, as `UpdateChartEx` takes them: where the
    /// categories and values are read from now, how a histogram bins
    /// (`auto` | `count` | `size`, with `bin_value`), and a box & whisker's
    /// `quartile_method` (`exclusive` | `inclusive`).
    pub cat_ref: Option<String>,
    pub val_ref: Option<String>,
    pub bin_mode: Option<String>,
    pub bin_value: Option<f64>,
    pub quartile_method: Option<String>,
}

/// One node of a treemap / sunburst. `parent` indexes the same list; a node's
/// value is the total of everything beneath it.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_ex_node.ts", rename_all = "camelCase")]
pub struct ChartExNode {
    pub name: String,
    pub value: f64,
    pub parent: Option<u32>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_ex_box_series.ts", rename_all = "camelCase")]
pub struct ChartExBoxSeries {
    pub name: Option<String>,
    /// One box per category, in first-seen order.
    pub boxes: Vec<ChartExBox>,
}

/// One box. `min` / `max` are the whisker ends — the most extreme values
/// within 1.5 × IQR of the box — not the data's extremes; anything beyond is
/// in `outliers`.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_ex_box.ts", rename_all = "camelCase")]
pub struct ChartExBox {
    pub category: String,
    pub min: f64,
    pub q1: f64,
    pub median: f64,
    pub q3: f64,
    pub max: f64,
    pub mean: f64,
    pub outliers: Vec<f64>,
}

/// The block a chart follows: its id, the field labelling the categories, and
/// the fields plotted as series.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_block_source_info.ts", rename_all = "camelCase")]
pub struct ChartBlockSourceInfo {
    pub block_id: usize,
    pub category_field: Option<String>,
    pub value_fields: Vec<String>,
}

/// A person referenced by a comment (author or mention). Enterprise builds
/// populate `user_id` + `provider_id` from their directory; the `src` app
/// leaves them `None` and only sets `display_name`.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "comment_person.ts", rename_all = "camelCase")]
pub struct CommentPerson {
    pub display_name: String,
    pub user_id: Option<String>,
    pub provider_id: Option<String>,
}

/// A resolved `@mention` span within a note's content.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "comment_mention_info.ts", rename_all = "camelCase")]
pub struct CommentMentionInfo {
    pub start: usize,
    pub len: usize,
    pub person: CommentPerson,
}

/// A single note in a comment thread (root or reply).
#[derive(Debug, Clone, TS)]
#[ts(file_name = "comment_note.ts", rename_all = "camelCase")]
pub struct CommentNote {
    pub id: String,
    pub author: CommentPerson,
    pub dt: String,
    pub content: String,
    pub parent_id: Option<String>,
    pub mentions: Vec<CommentMentionInfo>,
    pub resolved: bool,
}

/// A comment thread anchored at a cell. `notes` is ordered (root first, then
/// replies).
#[derive(Debug, Clone, TS)]
#[ts(file_name = "comment.ts", rename_all = "camelCase")]
pub struct Comment {
    pub row: usize,
    pub col: usize,
    pub notes: Vec<CommentNote>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_row_info.ts", rename_all = "camelCase")]
pub struct SheetRowInfo {
    pub sheet_idx: usize,
    pub info: Vec<RowInfo>,
    pub default_height: f64,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "row_info.ts", rename_all = "camelCase")]
pub struct RowInfo {
    /// 0-based row index.
    pub idx: usize,
    /// Points.
    pub height: f64,
    pub hidden: bool,
    /// The user set this height (Excel's `customHeight`). An auto-fit
    /// leaves such a row alone; any other row sizes to its content.
    pub custom_height: bool,
}

impl RowInfo {
    /// Uses the global default height (15pt), not the sheet's own default.
    pub fn default(idx: usize) -> RowInfo {
        Self {
            idx,
            height: get_default_row_height(),
            hidden: false,
            custom_height: false,
        }
    }
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_col_info.ts", rename_all = "camelCase")]
pub struct SheetColInfo {
    pub sheet_idx: usize,
    pub info: Vec<ColInfo>,
    pub default_width: f64,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "col_info.ts", rename_all = "camelCase")]
pub struct ColInfo {
    /// 0-based column index.
    pub idx: usize,
    /// Excel character-width units, not pixels.
    pub width: f64,
    pub hidden: bool,
}

impl ColInfo {
    /// Uses the global default width (8.43), not the sheet's own default.
    pub fn default(idx: usize) -> Self {
        Self {
            idx,
            width: get_default_col_width(),
            hidden: false,
        }
    }
}

/// Excel's default row height, in points.
pub fn get_default_row_height() -> f64 {
    15.
}

/// Excel's default column width, in character-width units.
pub fn get_default_col_width() -> f64 {
    8.43
}

#[derive(Debug, Clone, Default, PartialEq, TS)]
#[ts(file_name = "value.ts", tag = "type")]
pub enum Value {
    Str(String),
    Bool(bool),
    Number(f64),
    Error(String),
    #[default]
    Empty,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "cell_formula_value.ts", rename_all = "camelCase")]
pub struct CellFormulaValue {
    pub row: usize,
    pub col: usize,
    pub formula: String,
    pub value: Value,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_values.ts", rename_all = "camelCase")]
pub struct SheetValues {
    pub sheet_idx: usize,
    pub values: Vec<CellFormulaValue>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "cell_style.ts", rename_all = "camelCase")]
pub struct CellStyle {
    pub row: usize,
    pub col: usize,
    pub style: Style,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_styles.ts", rename_all = "camelCase")]
pub struct SheetStyles {
    pub sheet_idx: usize,
    pub styles: Vec<CellStyle>,
}

/// One cell that changed inside the active temp branch. `old_value` is
/// what's in the committed branch (the `fork_status` snapshot taken when
/// temp mode began); `new_value` is what the cell holds right now in the
/// live temp branch. Position is the *current* (post-temp) sheet row/col
/// — block inserts may shift earlier rows downward, so even cells that
/// didn't have a direct write may surface here with shifted positions.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "temp_cell_change.ts", rename_all = "camelCase")]
pub struct TempCellChange {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
    /// How the cell changed, judged by its INPUT (formula, or literal when
    /// neither side has a formula) against its OUTPUT (value) — see
    /// [`TempChangeKind`].
    pub kind: TempChangeKind,
    pub old_value: Value,
    pub new_value: Value,
    /// The formula before the branch, without the leading `=`; absent when
    /// the cell had none.
    pub old_formula: Option<String>,
    /// The formula now, without the leading `=`; absent when there is none.
    pub new_formula: Option<String>,
    /// The last step that changed this cell (its value, or its style for a
    /// `styleOnly` change) — the one to name when asked "who did this".
    pub step: usize,
    /// Every step that changed this cell's INPUT, ascending, with what it
    /// left there. Empty for a `recalculated` or `styleOnly` cell. Lets a
    /// review UI light up exactly the cells a step wrote, and say what each
    /// step wrote: a step's before is the previous write's after (or
    /// `old_value` for the first).
    pub writes: Vec<TempCellWrite>,
}

/// One step's write to a cell: what the cell held right after that step.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "temp_cell_write.ts", rename_all = "camelCase")]
pub struct TempCellWrite {
    pub step: usize,
    pub value: Value,
    /// Its formula then, without the leading `=`; absent when none.
    pub formula: Option<String>,
}

/// What happened to a cell on the temp branch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(file_name = "temp_change_kind.ts", rename_all = "camelCase")]
pub enum TempChangeKind {
    /// Its formula or literal was set to something else.
    Written,
    /// Its input is unchanged; its value moved because something it
    /// depends on did.
    Recalculated,
    /// It held something and is now empty.
    Cleared,
    /// Only its style changed.
    StyleOnly,
}

/// A run of rows or columns the temp branch inserted or removed: adjacent
/// lines one step changed the same way.
///
/// Lines are matched by id, never by index, so positions stay right however
/// later steps shift things. A removed run sits after the nearest line before
/// it that still exists — its *anchor* — so a gap does not drift when lines
/// above it come or go.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "temp_line_change.ts", rename_all = "camelCase")]
pub struct TempLineChange {
    pub sheet_idx: usize,
    /// Set when these are a block's own rows (records) or columns (fields):
    /// then `start` is still a sheet index, and the change only spans the
    /// block's extent across — see `cross_start`.
    pub block_id: Option<usize>,
    pub is_row: bool,
    pub kind: TempLineChangeKind,
    /// `inserted`: the current index of the run's first line. `removed`: the
    /// current index of the line just after the gap — the anchor's index
    /// plus one, or `0` when nothing before the run survives. A gap at the
    /// end of the sheet can name an index one past the last line.
    pub start: usize,
    pub count: usize,
    /// `removed`: the index the run's first line had before the branch —
    /// within the block for a block's lines. Absent for `inserted`.
    pub original_start: Option<usize>,
    /// For a block's lines: where the block sits on the other axis (its
    /// first column for rows, first row for columns) and how many it spans.
    /// Zero for the sheet's own lines, which span the whole sheet.
    pub cross_start: usize,
    pub cross_count: usize,
    /// The step that inserted or removed the run.
    pub step: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(file_name = "temp_line_change_kind.ts", rename_all = "camelCase")]
pub enum TempLineChangeKind {
    Inserted,
    Removed,
}

/// A block the temp branch created, removed or moved, as it stands across
/// the shown steps: a block created and later moved is `created` where it
/// is now; one created and later removed is not here at all; one moved and
/// later removed is `removed` where it was before the branch.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "temp_block_change.ts", rename_all = "camelCase")]
pub struct TempBlockChange {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub kind: TempBlockChangeKind,
    /// Where the block is now — for `removed`, where it was (its master cell
    /// is a sheet cell, so the place outlives the block). Rows above that
    /// were inserted or removed since move it like any cell.
    pub row: usize,
    pub col: usize,
    pub row_count: usize,
    pub col_count: usize,
    /// `moved`: where its top-left cell was before the branch, by today's
    /// indices. Absent when that place no longer exists.
    pub from_row: Option<usize>,
    pub from_col: Option<usize>,
    /// The block's reference name (the name formulas use), when it has one.
    pub ref_name: Option<String>,
    /// `removed`: how many of its cells had a value when it was removed —
    /// the data that went with it — and the first few of those values.
    /// Zero and empty otherwise.
    pub held_count: usize,
    pub held_sample: Vec<Value>,
    /// The step that created, removed or (last) moved it.
    pub step: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(file_name = "temp_block_change_kind.ts", rename_all = "camelCase")]
pub enum TempBlockChangeKind {
    Created,
    Removed,
    Moved,
}

/// A change to something other than cell content, rows/columns or a block's
/// place: a sheet, a merge, a row height or column width, or a block's
/// fields, description or permissions. Before is the fork, after is the
/// version on show; a change undone within the branch is not reported.
///
/// One flat shape for every kind; `kind` says which fields are set.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "temp_prop_change.ts", rename_all = "camelCase")]
pub struct TempPropChange {
    pub kind: TempPropKind,
    /// The sheet's tab position now; absent for a deleted sheet.
    pub sheet_idx: Option<usize>,
    /// Every step that touched it, ascending.
    pub steps: Vec<usize>,
    /// `sheetCreated` / `sheetRenamed`: the name now. `sheetDeleted` /
    /// `sheetRenamed`: `fromText` is the name before. Block descriptions:
    /// before and after.
    pub from_text: Option<String>,
    pub to_text: Option<String>,
    /// The place: a merge's area, a block's area, the row (`rowHeight`) or
    /// column (`colWidth`). Zero where there is none.
    pub row: usize,
    pub col: usize,
    pub row_count: usize,
    pub col_count: usize,
    /// `rowHeight` in points, `colWidth` in characters. Absent means the
    /// default.
    pub from_size: Option<f64>,
    pub to_size: Option<f64>,
    pub block_id: Option<usize>,
    /// The block's reference name, when it has one.
    pub ref_name: Option<String>,
    /// `blockFields`: the fields before and after, in schema order.
    pub from_fields: Vec<TempFieldFacets>,
    pub to_fields: Vec<TempFieldFacets>,
    /// `blockPermissions`: the default policy and per-operation overrides,
    /// before and after.
    pub from_policy: Option<crate::edit_action::ModifyPolicy>,
    pub to_policy: Option<crate::edit_action::ModifyPolicy>,
    pub from_permissions: Option<crate::edit_action::BlockPermissions>,
    pub to_permissions: Option<crate::edit_action::BlockPermissions>,
    /// A defined name's definition before and after (see `NameChanged`).
    pub from_formula: Option<String>,
    pub to_formula: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, TS)]
#[ts(file_name = "temp_prop_kind.ts", rename_all = "camelCase")]
pub enum TempPropKind {
    #[default]
    SheetCreated,
    SheetDeleted,
    SheetRenamed,
    Merged,
    Unmerged,
    RowHeight,
    ColWidth,
    /// A run of rows (`row`, `row_count`) hidden, or shown again.
    RowsHidden,
    RowsShown,
    /// A run of columns (`col`, `col_count`) hidden, or shown again.
    ColsHidden,
    ColsShown,
    BlockFields,
    BlockDescription,
    BlockPermissions,
    /// A block's filter set, changed or removed. `from_text`/`to_text` spell
    /// out the conditions, empty for none.
    BlockFilter,
    /// A defined name. `from_text`/`to_text` are its spelling, and
    /// `from_formula`/`to_formula` what it refers to; `sheet_idx`, `row`,
    /// `col` are where it points when that is one plain reference.
    NameCreated,
    NameDeleted,
    /// Renamed, redefined, or both.
    NameChanged,
}

/// One field of a block as a reviewer compares it.
#[derive(Debug, Clone, Default, PartialEq, TS)]
#[ts(file_name = "temp_field_facets.ts", rename_all = "camelCase")]
pub struct TempFieldFacets {
    /// Stable across renames: matches a field before to itself after.
    pub id: u32,
    pub name: String,
    /// Field type kind: `unspecified` | `string` | `number` | ...
    pub kind: String,
    pub required: bool,
    pub unique: bool,
    pub value_formula: Option<String>,
    pub validation_formula: Option<String>,
    pub default_value: Option<String>,
    pub description: Option<String>,
    /// `inherit` | `ownerOnly` | `anyone`.
    pub write_policy: String,
}

/// Who made a temp step, what to call it and what it was for, as the writer
/// describes it. The engine stores it verbatim and never interprets it: it
/// exists so the person reviewing the branch can tell "my edit" from
/// "Watson filled Q3".
///
/// Each field is the writer's to fill. A host in between (Watson's agent
/// loop, the craft panel) fills only what is missing — except `author`,
/// which the craft panel always sets, so a craft cannot pass as someone else.
#[derive(Debug, Clone, Default, PartialEq, TS)]
#[ts(file_name = "step_meta.ts", rename_all = "camelCase")]
pub struct StepMeta {
    /// By convention `"user"`, `"ai"` or `"craft:<id>"`. `None` reads as the
    /// user.
    pub author: Option<String>,
    /// A short name for the review list, e.g. `"Fill Q3 sales"`.
    pub label: Option<String>,
    /// What this step did, or why, in a sentence or two, in the reader's
    /// language: "Filled each store's Q3 sales into column B and totalled
    /// them in B20". Shown under the label.
    pub description: Option<String>,
    /// When it was made, in milliseconds since the Unix epoch. The engine
    /// reads no clock: the host stamps it.
    pub at: Option<f64>,
}

/// One live step of the open temp branch, as the review list shows it. Steps
/// are numbered from 0 in the order they were made; rolling back to keep `n`
/// steps keeps indices `0..n`.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "temp_step_info.ts", rename_all = "camelCase")]
pub struct TempStepInfo {
    /// Its place in the list it belongs to: the temp branch, the main
    /// history, or a committed group's steps.
    pub idx: usize,
    /// Stable across the list shifting; what `view_version`, `resume_from`
    /// and `get_history_changes` take.
    pub id: u32,
    /// Whether undo stops at it. Non-undoable writes (a game's moves) are
    /// listed too.
    pub undoable: bool,
    /// How many transactions it stands for: consecutive non-undoable writes
    /// by one author fold into one step.
    pub merged: u32,
    /// Who made it, its name and what it was for, as the writer gave them.
    pub meta: StepMeta,
    /// The reviewer's note on it, if they left one.
    pub feedback: Option<String>,
    /// Cells this step wrote: their formula or literal changed.
    pub cell_count: usize,
    /// Cells whose value moved because of this step without being written
    /// (formula dependents).
    pub recalculated_count: usize,
    /// Cells whose style changed.
    pub style_count: usize,
    pub rows_inserted: usize,
    pub rows_removed: usize,
    pub cols_inserted: usize,
    pub cols_removed: usize,
    /// Rows and columns inside blocks (records and fields) this step
    /// inserted or removed.
    pub block_rows_inserted: usize,
    pub block_rows_removed: usize,
    pub block_cols_inserted: usize,
    pub block_cols_removed: usize,
    /// Blocks this step created, removed or moved.
    pub blocks_created: usize,
    pub blocks_removed: usize,
    pub blocks_moved: usize,
    /// Sheets this step created, deleted or renamed.
    pub sheets_changed: usize,
    /// Merges it made or split.
    pub merges_changed: usize,
    /// Row heights and column widths it set.
    pub sizes_changed: usize,
    /// Rows and columns it hid or showed.
    pub visibility_changed: usize,
    /// Defined names it created, changed or deleted.
    pub names_changed: usize,
    /// Blocks whose fields, description or permissions it changed.
    pub block_settings_changed: usize,
    /// Tab positions of the sheets this step changed cells on, ascending.
    pub sheet_idxs: Vec<usize>,
}

/// One step of the main history, with the steps inside it when it is a
/// committed temp branch.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "history_entry.ts", rename_all = "camelCase")]
pub struct HistoryEntry {
    pub step: TempStepInfo,
    /// The committed branch's own steps, oldest first; empty for an ordinary
    /// step.
    pub children: Vec<TempStepInfo>,
}

/// The workbook's history, as one list: the main history, then the temp
/// branch's steps under review. Session-only; nothing of it is saved.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "history_info.ts", rename_all = "camelCase")]
pub struct HistoryInfo {
    /// Oldest first. `entries[..cursor]` are in effect; the rest were undone
    /// and can be redone until the next write.
    pub entries: Vec<HistoryEntry>,
    pub cursor: usize,
    /// The temp branch's steps, oldest first: the end of the history, not yet
    /// committed. Empty when temp mode is off.
    pub pending: Vec<TempStepInfo>,
    pub in_temp_mode: bool,
    /// The step whose version is on show read-only, if an earlier one is.
    /// `0` is the state before the oldest entry.
    pub viewing: Option<u32>,
    /// The latest step: the temp branch's head, else the entry at the
    /// cursor; `0` when there is none.
    pub head: u32,
}

/// Diff between the active temp branch and the committed branch.
/// Returned by `Workbook::get_temp_status_changes`; empty when no temp
/// branch is currently active.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "temp_status_diff.ts", rename_all = "camelCase")]
pub struct TempStatusDiff {
    pub cells: Vec<TempCellChange>,
    /// Rows and columns inserted or removed, by sheet, rows before columns,
    /// then by `start`. The cells of a removed line are not in `cells`.
    pub lines: Vec<TempLineChange>,
    /// Blocks created, removed or moved, by sheet, then by place.
    pub blocks: Vec<TempBlockChange>,
    /// Sheets, merges, sizes and block settings changed.
    pub props: Vec<TempPropChange>,
    /// The step whose version is on show, when an earlier one is being
    /// viewed (read-only). `cells` and `lines` are then the changes from the
    /// fork up to and including that step: what that version changed in all.
    pub viewed_step: Option<usize>,
    /// The id of each step the changes name by index (`step`, `steps`,
    /// `writes[].step`): those indices count from the first step of the
    /// span read.
    pub step_ids: Vec<u32>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "block_field.ts", rename_all = "camelCase")]
pub struct BlockField {
    pub sheet_id: SheetId,
    pub block_id: BlockId,
    pub field_id: String,
}
