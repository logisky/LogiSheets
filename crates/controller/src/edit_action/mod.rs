use crate::conditional_formatting_manager::spec::CfRuleSpec;
use crate::data_validation_manager::spec::DataValidationSpec;
use gents_derives::TS;
use logisheets_base::{
    BlockId, CellId, ColId, EphemeralId, RowId, SheetId, async_func::Task, errors::BasicError,
};

/// Marker for payload structs, so [`PayloadsAction::add_payload`] can take
/// them directly.
pub trait Payload: Into<EditPayload> {}

/// `EditAction` represents your update behavior to the workbook.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "edit_action.ts", tag = "type")]
pub enum EditAction {
    /// Step back one undoable transaction (inside an active temp branch,
    /// one step of that branch).
    Undo,
    Redo,
    /// Apply a transaction. Any other action than `Undo`/`Redo` discards an
    /// active temp branch first.
    Payloads(PayloadsAction),
    /// Re-evaluate these cells and their dependents without changing any
    /// input. Not recorded in history.
    Recalc(Vec<RecalcCell>),
}

/// A cell to re-evaluate, by stable ids.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "recalc_cell.ts", rename_all = "camelCase")]
pub struct RecalcCell {
    pub sheet_id: SheetId,
    pub cell_id: CellId,
}

impl EditAction {
    pub fn undo() -> Self {
        Self::Undo
    }

    pub fn redo() -> Self {
        Self::Redo
    }
}

impl From<PayloadsAction> for EditAction {
    fn from(value: PayloadsAction) -> Self {
        EditAction::Payloads(value)
    }
}

/// A `PayloadsAction` contains one or more `EditPayload`.
/// These `EditPayload`s will be withdrawn at the same time if user undo it.
/// And if one of the payload is failed to be executed, this `EditAction` will
/// not do anything at all.
///
/// An `EditPayload` represents an atomic update of a workbook and they will be
/// executed in sequence. That means it is a totally different result between
/// updating a cell at B4 before inserting and after inserting.
#[derive(Debug, Default, Clone, TS)]
#[ts(file_name = "payloads_action.ts")]
pub struct PayloadsAction {
    pub payloads: Vec<EditPayload>,
    /// Record the transaction as one undo step. `false` still applies and
    /// commits it; it just cannot be undone.
    pub undoable: bool,
    /// Build a workbook's opening state rather than edit it: the resulting
    /// status becomes the new history baseline (clearing undo/redo), and the
    /// block-key uniqueness and pivot-conflict guards are skipped so a file
    /// that already violates them still opens. Not for user edits.
    pub init: bool,
}

impl PayloadsAction {
    /// An empty, NON-undoable transaction. Call `set_undoable(true)` for a
    /// user edit.
    pub fn new() -> Self {
        PayloadsAction {
            payloads: vec![],
            undoable: false,
            init: false,
        }
    }

    pub fn set_undoable(mut self, v: bool) -> Self {
        self.undoable = v;
        self
    }

    /// Also clears `undoable`, whichever value `v` has.
    pub fn set_init(mut self, v: bool) -> Self {
        self.init = v;
        self.undoable = false;
        self
    }

    pub fn add_payload<P: Payload>(mut self, payload: P) -> Self {
        self.payloads.push(payload.into());
        self
    }
}

/// `EditPayload` is the basic update unit of the Workbook. Developers can config their own
/// `EditAction` (e.g. setting a button to create a table) to facilitate their users.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "edit_payload.ts", tag = "type")]
pub enum EditPayload {
    // Block
    BlockInput(BlockInput),
    MoveBlock(MoveBlock),
    RemoveBlock(RemoveBlock),
    CreateBlock(CreateBlock),
    ResizeBlock(ResizeBlock),
    ConvertBlock(ConvertBlock),
    CreateLink(CreateLink),
    BindFormSchema(BindFormSchema),
    UpsertFieldFormulas(UpsertFieldFormulas),
    BindRandomSchema(BindRandomSchema),
    UpsertFieldRenderInfo(UpsertFieldRenderInfo),
    MoveBlockLine(MoveBlockLine),
    ReorderBlockLines(ReorderBlockLines),

    // DiyCell
    CreateDiyCell(CreateDiyCell),
    CreateDiyCellById(CreateDiyCellById),
    RemoveDiyCell(RemoveDiyCell),
    RemoveDiyCellById(RemoveDiyCellById),

    // Appendix
    CreateAppendix(CreateAppendix),
    RemoveAppendix(RemoveAppendix),

    // Style
    CellStyleUpdate(CellStyleUpdate),
    EphemeralCellStyleUpdate(EphemeralCellStyleUpdate),
    LineStyleUpdate(LineStyleUpdate),
    BlockStyleUpdate(BlockStyleUpdate),
    BlockLineStyleUpdate(BlockLineStyleUpdate),
    BlockLineNameFieldUpdate(BlockLineNameFieldUpdate),
    SetBlockDescription(SetBlockDescription),
    SetBlockPermissions(SetBlockPermissions),
    SetBlockAnalyzes(SetBlockAnalyzes),
    SetBlockSources(SetBlockSources),
    SetBlockFilter(SetBlockFilter),
    UpsertEnumSet(UpsertEnumSet),
    RemoveEnumSet(RemoveEnumSet),

    // Defined names (workbook scope)
    DefineName(DefineName),
    RenameName(RenameName),
    RemoveName(RemoveName),

    CellFormatBrush(CellFormatBrush),
    LineFormatBrush(LineFormatBrush),

    CellInput(CellInput),
    EphemeralCellInput(EphemeralCellInput),
    EphemeralCellRemove(EphemeralCellRemove),
    CellClear(CellClear),

    // Cell images (stored as SpreadsheetDrawingML pictures on save).
    SetCellImage(SetCellImage),
    DeleteCellImage(DeleteCellImage),
    MoveChart(MoveChart),
    CreateConditionalFormattingRule(CreateConditionalFormattingRule),
    UpdateConditionalFormattingRule(UpdateConditionalFormattingRule),
    MoveConditionalFormattingRule(MoveConditionalFormattingRule),
    DeleteConditionalFormattingRule(DeleteConditionalFormattingRule),
    SetDataValidation(SetDataValidation),
    DeleteChart(DeleteChart),
    CreateChart(CreateChart),
    UpdateChart(UpdateChart),
    UpdateChartEx(UpdateChartEx),
    SetColWidth(SetColWidth),
    SetRowHeight(SetRowHeight),
    SetVisible(SetVisible),
    // Merge cells
    MergeCells(MergeCells),
    SplitMergedCells(SplitMergedCells),

    // Hyperlinks stored on cells. See `cell_attachments::hyperlink`.
    SetHyperlink(SetHyperlink),
    RemoveHyperlink(RemoveHyperlink),

    // Comments (threaded + @mentions). See `cell_attachments::comment`.
    AddComment(AddComment),
    EditComment(EditComment),
    DeleteComment(DeleteComment),
    ResolveComment(ResolveComment),
    UpsertPerson(UpsertPerson),

    // Sheet
    SheetRename(SheetRename),
    CreateSheet(CreateSheet),
    DeleteSheet(DeleteSheet),
    SetSheetColor(SetSheetColor),
    SetSheetVisible(SetSheetVisible),
    SetFreezePanes(SetFreezePanes),
    // Shifting
    InsertCols(InsertCols),
    DeleteCols(DeleteCols),
    InsertRows(InsertRows),
    DeleteRows(DeleteRows),
    InsertColsInBlock(InsertColsInBlock),
    DeleteColsInBlock(DeleteColsInBlock),
    InsertRowsInBlock(InsertRowsInBlock),
    DeleteRowsInBlock(DeleteRowsInBlock),

    // Reproduce
    ReproduceCells(ReproduceCells),

    // Named in-memory checkpoints. Save / delete are workbook methods
    // (they don't touch sheet state). Restore is here because it DOES
    // mutate state — replacing the live status with a previously-saved
    // snapshot — and must go through the undoable-tx pipeline so the
    // user can Ctrl-Z to reverse it.
    RestoreCheckpoint(RestoreCheckpoint),
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "upsert_field_render_info.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct UpsertFieldRenderInfo {
    pub render_id: String,
    pub diy_render: bool,
    pub style_update: StyleUpdateType,
}

/// Replace the controller's live `Status` with a previously-saved
/// snapshot from the `CheckpointManager`. The state-swap is recorded
/// as a normal undoable transaction so the user can Ctrl-Z to reverse
/// it (which restores whatever the live status was right before the
/// restore — not the snapshot).
///
/// Fails loud (`CheckpointNotFound`) if no checkpoint exists for the
/// given label. The redo stack is cleared per standard tx semantics.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "restore_checkpoint.ts", builder, rename_all = "camelCase")]
pub struct RestoreCheckpoint {
    /// Label passed to `Workbook::save_checkpoint` earlier in this
    /// session.
    pub label: String,
}

impl From<RestoreCheckpoint> for EditPayload {
    fn from(value: RestoreCheckpoint) -> Self {
        EditPayload::RestoreCheckpoint(value)
    }
}

#[derive(Debug, Clone, TS)]
/// Insert a new, empty sheet.
#[ts(file_name = "create_sheet.ts", builder, rename_all = "camelCase")]
pub struct CreateSheet {
    /// Tab position of the new sheet, `0..=sheet count`; later sheets shift
    /// right.
    pub idx: usize,
    /// Must not name an existing sheet.
    pub new_name: String,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "delete_sheet.ts", builder, rename_all = "camelCase")]
pub struct DeleteSheet {
    /// The engine accepts deleting any sheet, but a UI host that is still
    /// rendering this sheet must move its view to another sheet first.
    pub idx: usize,
}

#[derive(Debug, Clone, TS)]
/// Set a sheet's tab color.
#[ts(file_name = "set_sheet_color.ts", builder, rename_all = "camelCase")]
pub struct SetSheetColor {
    pub idx: usize,
    /// Stored unvalidated and written verbatim as OOXML `<tabColor rgb>`, so
    /// use 8-digit ARGB hex with no `#` (`"FFFF0000"`).
    pub color: String,
}

#[derive(Debug, Clone, TS)]
/// Hide or show a sheet tab.
///
/// Known gap: the executor currently ignores `visible` and always hides the
/// sheet; there is no payload that unhides one.
#[ts(file_name = "set_sheet_visible.ts", builder, rename_all = "camelCase")]
pub struct SetSheetVisible {
    pub idx: usize,
    pub visible: bool,
}

/// Freeze rows `start_row..start_row + row_count` and columns
/// `start_col..start_col + col_count` of a sheet, replacing what was frozen.
/// Both counts 0 unfreezes. Pass 0 for the starts to freeze from the sheet's
/// own edge; see [`FreezePanes`](crate::FreezePanes) for the other case.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "set_freeze_panes.ts", builder, rename_all = "camelCase")]
pub struct SetFreezePanes {
    pub sheet_idx: usize,
    pub start_row: usize,
    pub row_count: usize,
    pub start_col: usize,
    pub col_count: usize,
}

/// Rename a sheet, found by `old_name` or else by `idx`.
///
/// `old_name` wins when both are set, and an unknown `old_name` is a silent
/// no-op. An out-of-range `idx` is rejected, as is setting neither. Formulas
/// referencing the sheet keep working: they hold its id, not its name.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_rename.ts", builder, rename_all = "camelCase")]
pub struct SheetRename {
    pub old_name: Option<String>,
    pub idx: Option<usize>,
    pub new_name: String,
}

#[derive(Debug, Clone, TS)]
/// Format painter: copy one cell's style onto every cell of the inclusive
/// rectangle `dst_row_start..=dst_row_end` x `dst_col_start..=dst_col_end`.
///
/// Known gap: the executor resolves the destination on the SOURCE sheet;
/// `dst_sheet_idx` is currently ignored.
#[ts(file_name = "cell_format_brush.ts", builder, rename_all = "camelCase")]
pub struct CellFormatBrush {
    pub src_sheet_idx: usize,
    pub src_row: usize,
    pub src_col: usize,
    pub dst_sheet_idx: usize,
    pub dst_row_start: usize,
    pub dst_col_start: usize,
    pub dst_row_end: usize,
    pub dst_col_end: usize,
}

#[derive(Debug, Clone, TS)]
/// Copy one cell's style onto whole rows (`row == true`) or columns
/// `from..=to` (inclusive). Sets the line style only; existing cells keep
/// their own.
///
/// Known gap: like [`CellFormatBrush`], `dst_sheet_idx` is currently ignored.
#[ts(file_name = "line_format_brush.ts", builder, rename_all = "camelCase")]
pub struct LineFormatBrush {
    pub src_sheet_idx: usize,
    pub src_row: usize,
    pub src_col: usize,
    pub dst_sheet_idx: usize,
    pub row: bool,
    pub from: usize,
    pub to: usize,
}

#[derive(Debug, Clone, TS)]
/// Delete `count` sheet rows starting at `start`, with their cells. For rows
/// inside a block use [`DeleteRowsInBlock`].
#[ts(file_name = "delete_rows.ts", builder, rename_all = "camelCase")]
pub struct DeleteRows {
    pub sheet_idx: usize,
    pub start: usize,
    pub count: usize,
}

#[derive(Debug, Clone, TS)]
/// Insert `count` empty rows so that the first new row sits at index `start`;
/// the row previously at `start` moves down. References shift with the cells.
#[ts(file_name = "insert_rows.ts", builder, rename_all = "camelCase")]
pub struct InsertRows {
    pub sheet_idx: usize,
    pub start: usize,
    pub count: usize,
}

#[derive(Debug, Clone, TS)]
/// Column counterpart of [`DeleteRows`].
#[ts(file_name = "delete_cols.ts", builder, rename_all = "camelCase")]
pub struct DeleteCols {
    pub sheet_idx: usize,
    pub start: usize,
    pub count: usize,
}

#[derive(Debug, Clone, TS)]
/// Column counterpart of [`InsertRows`].
#[ts(file_name = "insert_cols.ts", builder, rename_all = "camelCase")]
pub struct InsertCols {
    pub sheet_idx: usize,
    pub start: usize,
    pub count: usize,
}

/// Place an image inside a cell. The image fills the cell and resizes with it.
/// `data` is the base64-encoded image bytes; `format` is the image format
/// (e.g. `png`, `jpeg`); `image_id` is a stable, workbook-unique identifier
/// chosen by the caller (used to name the media part on save).
#[derive(Debug, Clone, TS)]
#[ts(file_name = "set_cell_image.ts", builder, rename_all = "camelCase")]
pub struct SetCellImage {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
    pub image_id: String,
    pub format: String,
    pub data: String,
}

/// Remove the image placed in a cell, if any.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "delete_cell_image.ts", builder, rename_all = "camelCase")]
pub struct DeleteCellImage {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
}

/// Delete a chart from a sheet, identified by `chart_id`.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "delete_chart.ts", builder, rename_all = "camelCase")]
pub struct DeleteChart {
    pub sheet_idx: usize,
    pub chart_id: String,
}

/// Reconfigure an existing chart in place, keeping its anchor. Any field left
/// `None` keeps the chart's current value; an empty string clears a text field
/// (title, axis title, number format).
///
/// `chart_type` is one of `col|bar|line|area|pie|doughnut|scatter|radar|
/// bubble|stock|ofPie|barOfPie|surface|surface3d`; `legend_pos` is
/// `top|bottom|left|right|none`.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "update_chart.ts", builder, rename_all = "camelCase")]
pub struct UpdateChart {
    pub sheet_idx: usize,
    pub chart_id: String,
    pub chart_type: Option<String>,
    pub title: Option<String>,
    pub legend_pos: Option<String>,
    /// Stack the series (bar/column, line, area). Ignored by pie and scatter.
    pub stacked: Option<bool>,
    pub cat_axis_title: Option<String>,
    pub val_axis_title: Option<String>,
    /// Show the value next to each data point.
    pub show_data_labels: Option<bool>,
    /// Also show the category name / series name / percentage in the label.
    pub show_category_labels: Option<bool>,
    pub show_series_labels: Option<bool>,
    pub show_percent_labels: Option<bool>,
    /// Where the label sits: `ctr|inEnd|outEnd|inBase|bestFit`.
    pub data_label_position: Option<String>,
    /// Excel number-format code applied to the value axis and to data labels
    /// (e.g. `#,##0.00`, `0%`). Empty clears it, falling back to the source
    /// cells' own format.
    pub num_fmt: Option<String>,
    /// Replace the category (X) reference, e.g. `Sheet1!$A$2:$A$5`.
    pub categories_ref: Option<String>,
    /// Replace the whole series list. Colors of series that keep their position
    /// are preserved when the new entry does not name one.
    pub series: Option<Vec<CreateChartSeries>>,
    /// Replace the value axis' scale wholesale. Unlike the other fields this
    /// is all-or-nothing: sending it sets every part of the scale, so a `None`
    /// inside means "auto" rather than "keep". That is the only way to clear a
    /// fixed minimum back to automatic.
    pub val_axis_scale: Option<AxisScaleUpdate>,
    /// The same for the category (X) axis.
    pub cat_axis_scale: Option<AxisScaleUpdate>,
    /// Replace how a pie-of-pie / bar-of-pie splits its series. Like the axis
    /// scales this is all-or-nothing rather than a patch.
    pub of_pie_split: Option<OfPieSplitUpdate>,
    /// Bind the chart to a block, or rebind it to different fields. The series
    /// then come from the block and `series`/`categories_ref` are ignored.
    ///
    /// To unbind, state `series` instead: naming fixed ranges is exactly the
    /// statement that the chart no longer tracks a block.
    pub block_source: Option<ChartBlockSource>,
}

/// The division between an of-pie chart's two plots.
#[derive(Debug, Clone, Default, TS)]
#[ts(
    file_name = "of_pie_split_update.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct OfPieSplitUpdate {
    /// `auto | cust | percent | pos | val`. Anything else is treated as `auto`.
    pub by: Option<String>,
    /// Read according to `by`: a count of trailing points for `pos`, a
    /// threshold for `val`, a percentage for `percent`.
    pub pos: Option<f64>,
    /// The second plot's size, as a percentage of the first (Excel: 5..=200).
    pub second_size: Option<f64>,
}

/// An axis' scale. Every field `None`/`false` is a fully automatic axis, which
/// is Excel's default.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "axis_scale_update.ts", builder, rename_all = "camelCase")]
pub struct AxisScaleUpdate {
    pub min: Option<f64>,
    pub max: Option<f64>,
    /// Log scale base (Excel allows 2..=1000). `None` is a linear axis.
    pub log_base: Option<f64>,
    /// Draw the axis in the opposite direction.
    pub reversed: bool,
    /// Spacing between major ticks / gridlines. `None` is automatic.
    pub major_unit: Option<f64>,
    pub minor_unit: Option<f64>,
}

/// Edit a chartEx chart — treemap, sunburst, funnel, box & whisker,
/// histogram, Pareto, waterfall — in place. Classic charts take
/// [`UpdateChart`]; each payload refuses the other's charts.
///
/// The chart's part is patched, not regenerated, so its styling survives.
/// `None` keeps a field as it is. Every field applies to the chart's first
/// visible series (a Pareto's bars); the box & whisker fields apply to every
/// box series. A field that does not fit the chart's kind — `bin_mode` on a
/// waterfall, say — is refused rather than ignored.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "update_chart_ex.ts", builder, rename_all = "camelCase")]
pub struct UpdateChartEx {
    pub sheet_idx: usize,
    pub chart_id: String,
    /// `""` removes the title.
    pub title: Option<String>,
    /// The category range, A1 (`Sheet1!$A$2:$B$9`; several columns make a
    /// treemap / sunburst hierarchy, outermost on the left). `""` removes the
    /// categories, which a histogram does without.
    pub cat_ref: Option<String>,
    /// The value range — the sizes, for a treemap or sunburst.
    pub val_ref: Option<String>,
    /// Histogram / Pareto over numbers: `auto` | `count` | `size`.
    pub bin_mode: Option<String>,
    /// The bin count or width `bin_mode` names. Required for `count` (a whole
    /// number of at least 1) and `size` (above 0).
    pub bin_value: Option<f64>,
    /// Box & whisker: `exclusive` (Excel's default) | `inclusive`.
    pub quartile_method: Option<String>,
    pub show_mean: Option<bool>,
    pub show_outliers: Option<bool>,
    /// Waterfall: the point indices drawn as totals from zero, replacing the
    /// current set.
    pub subtotals: Option<Vec<u32>>,
}

/// One series for [`CreateChart`] / [`UpdateChart`]: an optional name, the
/// value reference formula (e.g. `Sheet1!$B$2:$E$2`) and an optional explicit
/// fill color as an RGB hex string (`"4472C4"`).
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "create_chart_series.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct CreateChartSeries {
    pub name: Option<String>,
    pub value_ref: String,
    pub color: Option<String>,
    /// Bubble sizes for this series (`Sheet1!$D$2:$D$6`). Only a bubble chart
    /// reads it; other kinds keep it in the model but never draw it.
    pub size_ref: Option<String>,
    /// Draw this one series as a different kind — `col|bar|line|area` — which
    /// is how a combo chart is expressed. `None` follows the chart's own type.
    /// An override the chart cannot combine with is ignored.
    pub series_type: Option<String>,
}

/// Create a new chart anchored at `from`..`to`. `chart_type` is one of
/// `col|bar|line|area|pie|doughnut|scatter|radar|bubble|stock|ofPie|barOfPie|
/// surface|surface3d`. `chart_id` must be workbook-unique
/// (the caller generates it; it also names the chart part). Series values are
/// read live from the referenced ranges, so no cached values are needed here.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "create_chart.ts", builder, rename_all = "camelCase")]
pub struct CreateChart {
    pub sheet_idx: usize,
    pub chart_id: String,
    pub chart_type: String,
    pub from_row: usize,
    pub from_col: usize,
    pub from_col_off: i64,
    pub from_row_off: i64,
    pub to_row: usize,
    pub to_col: usize,
    pub to_col_off: i64,
    pub to_row_off: i64,
    pub title: Option<String>,
    pub categories_ref: Option<String>,
    pub series: Vec<CreateChartSeries>,
    /// Plot a block instead of fixed ranges. When set, `series` and
    /// `categories_ref` are ignored — the block says where its fields are, and
    /// the chart re-reads that on every render and every save, so it follows
    /// the block as records are added or columns move.
    pub block_source: Option<ChartBlockSource>,
}

/// Binds a chart to a block: which block, which of its fields to plot, and
/// which field labels the categories. Fields are named, the identity
/// `#FIELD("qty")` formulas use — a renamed field breaks the link, a moved one
/// does not. A block with a `random` schema has no field axis and cannot be
/// charted this way.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "chart_block_source.ts", builder, rename_all = "camelCase")]
pub struct ChartBlockSource {
    pub block_id: usize,
    pub category_field: Option<String>,
    pub value_fields: Vec<String>,
}

/// Add a conditional-formatting rule over `start`..`end` (corners may be given
/// in any order). The range is anchored on cell ids, so it tracks later row and
/// column edits; the rule takes the next free `priority`, applying after the
/// ones already on the sheet.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "create_conditional_formatting_rule.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct CreateConditionalFormattingRule {
    pub sheet_idx: usize,
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
    pub rule: CfRuleSpec,
}

/// Replace a rule's condition and format, keeping its id, its range and its
/// `priority` — so editing a rule never reorders it.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "update_conditional_formatting_rule.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct UpdateConditionalFormattingRule {
    pub sheet_idx: usize,
    /// From `CellInfo::conditional_format`, or `get_conditional_formatting_rules`.
    /// Session-scoped: ids are re-minted on load and must not be persisted.
    pub rule_id: u32,
    pub rule: CfRuleSpec,
}

/// Re-target an existing rule at a different range, keeping everything else.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "move_conditional_formatting_rule.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct MoveConditionalFormattingRule {
    pub sheet_idx: usize,
    pub rule_id: u32,
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

/// Remove a rule. The `<conditionalFormatting>` element is dropped with it when
/// it held no other rules.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "delete_conditional_formatting_rule.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct DeleteConditionalFormattingRule {
    pub sheet_idx: usize,
    pub rule_id: u32,
}

/// Give the cells `start`..`end` (corners in any order) a data-validation rule,
/// or clear theirs with `rule: None`.
///
/// Excel keeps one rule per cell, so whatever rules covered these cells before
/// stop covering them, and a rule left covering nothing is dropped. The range is
/// anchored on cell ids and follows later row/column edits; one spanning every
/// row is stored as whole columns (`A:A`), so it also covers rows inserted
/// later. Block cells are covered on paper but never checked — a block's own
/// field rules govern its cells.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "set_data_validation.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct SetDataValidation {
    pub sheet_idx: usize,
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
    pub rule: Option<DataValidationSpec>,
}

#[derive(Debug, Clone, TS)]
/// Move (and/or resize) a chart to a new anchor. The chart is identified by
/// `chart_id` on the given sheet. `from`/`to` are the new top-left and
/// bottom-right anchor corners, each a cell position plus an EMU offset into
/// that cell (1px = 9525 EMU at 96 DPI). Anchoring to cells (not pixels) is how
/// the chart shifts with row/column edits.
#[ts(file_name = "move_chart.ts", builder, rename_all = "camelCase")]
pub struct MoveChart {
    pub sheet_idx: usize,
    pub chart_id: String,
    pub from_row: usize,
    pub from_col: usize,
    pub from_col_off: i64,
    pub from_row_off: i64,
    pub to_row: usize,
    pub to_col: usize,
    pub to_col_off: i64,
    pub to_row_off: i64,
}

/// Take the `content` as input to the cell. The type of the `content` can be referred automatically.
///
/// A formula (`content` starting with `=`) must evaluate to one scalar: the
/// engine has no dynamic arrays, so nothing spills into neighbouring cells and
/// array criteria are not evaluated. Lay out helper columns instead.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "cell_input.ts", builder, rename_all = "camelCase")]
pub struct CellInput {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
    pub content: String,
}

#[derive(Debug, Clone, TS)]
/// [`CellInput`] for an ephemeral cell (see `CellId::EphemeralCell`): the
/// cell is created on first write, can hold a formula that reads the sheet,
/// and is never saved. `sheet_idx` is the sheet unqualified references in the
/// formula resolve against.
#[ts(
    file_name = "ephemeral_cell_input.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct EphemeralCellInput {
    pub sheet_idx: usize,
    pub id: EphemeralId,
    pub content: String,
}

/// Remove an ephemeral cell previously written via `EphemeralCellInput`.
/// Frees the slot in the container and detaches the cell from the
/// dependency graph so it no longer participates in recompute. Safe to
/// call on an id that was never written — the operation is a no-op.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "ephemeral_cell_remove.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct EphemeralCellRemove {
    pub sheet_idx: usize,
    pub id: EphemeralId,
}

#[derive(Debug, Clone, TS)]
/// Empty a cell: its value and formula go, and dependents recalculate.
///
/// Use this, not a [`CellInput`] with empty `content`, to blank a cell. A
/// cell whose value a block field template computes is left untouched.
#[ts(file_name = "cell_clear.ts", builder, rename_all = "camelCase")]
pub struct CellClear {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
}

/// Create a new block.
///
/// Note that the block id is assigned by you and must be unused on the sheet
/// (see `Workbook::get_available_block_id`); an id already in use rejects the
/// transaction. `master_row`/`master_col` is the top-left corner and must be
/// an ordinary cell, not inside another block.
///
/// `owner`, `modify_policy`, `permissions` and `description` are metadata the
/// host uses to gate write access at runtime — ask
/// `Workbook::may_modify_block` rather than reading them apart. The engine
/// does not enforce them itself: a payload carries no trace of who prompted
/// it, so only the host knows whether an edit came from a person or a craft.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "create_block.ts", builder, rename_all = "camelCase")]
pub struct CreateBlock {
    pub sheet_idx: usize,
    pub id: usize,
    pub master_row: usize,
    pub master_col: usize,
    pub row_cnt: usize,
    pub col_cnt: usize,
    pub owner: Option<String>,
    pub modify_policy: Option<ModifyPolicy>,
    /// Per-operation overrides of `modify_policy`. Omitted, the single policy
    /// governs every operation.
    pub permissions: Option<BlockPermissions>,
    /// What the block is for, in prose, for an AI or a person reading the
    /// sheet later. A craft creating a block should say what it is for here.
    pub description: Option<String>,
    /// Which block this one analyses, when it is an analysis block. Set here
    /// rather than in a follow-up payload so the block is never briefly a
    /// stray table — the whole creation lands as one transaction, and a reader
    /// between two payloads never sees a total row it would mistake for a
    /// record. See `design/block-analysis.md`.
    pub analyzes: Option<usize>,
    /// When the block is a PIVOT, the recipe its cells and its shape derive
    /// from. Requires `analyzes`: a pivot with no source is refused, because
    /// every cell of it would aggregate nothing. See `design/block-pivot.md`.
    pub pivot: Option<crate::block_manager::schema_manager::field_type::PivotSpecParts>,
}

/// Rewrite a block's prose description, or clear it with an empty string.
///
/// Governed by `BlockOp::ModifyDescription`, which the host is expected to
/// check first: a description is how the block explains itself to whoever
/// reads the sheet next, so an owner may well want it left alone.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "set_block_description.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct SetBlockDescription {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub description: String,
}

/// Declare (or clear) a block's whole analysis declaration: what it analyses,
/// and — when it is a pivot — the recipe.
///
/// Both at once, deliberately. A pivot without a source is meaningless, so two
/// payloads that could disagree would only create states to defend against.
/// Sending this always states both: omitting `pivot` makes the block a plain
/// analysis (a total row), and omitting `analyzes` makes it an ordinary block.
///
/// Governed by `BlockOp::ModifySchema`: what a block analyses is as much a
/// structural fact about it as its fields are, and pointing an existing block
/// at a different source changes what every one of its cells computes.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "set_block_analyzes.ts", builder, rename_all = "camelCase")]
pub struct SetBlockAnalyzes {
    pub sheet_idx: usize,
    pub block_id: usize,
    /// The block being analysed, or `None` to make this an ordinary block
    /// again. Must be on the same sheet, and must not be the block itself.
    pub analyzes: Option<usize>,
    /// The pivot recipe, or `None` for a plain analysis block. Requires
    /// `analyzes`.
    pub pivot: Option<crate::block_manager::schema_manager::field_type::PivotSpecParts>,
}

impl From<SetBlockAnalyzes> for EditPayload {
    fn from(value: SetBlockAnalyzes) -> Self {
        EditPayload::SetBlockAnalyzes(value)
    }
}

/// How a block came to be: who made it, with what, when, and what its data was
/// read from. For the person auditing the sheet later; the engine interprets
/// none of it.
///
/// Stamped by the ENGINE from the transaction's `StepMeta` when `createBlock`
/// or `convertBlock` runs — there is no payload that sets it, so a craft
/// cannot claim someone else made its block. A transaction that names nobody
/// and nothing leaves the block without one.
#[derive(Debug, Clone, Default, PartialEq, TS)]
#[ts(file_name = "block_origin.ts", rename_all = "camelCase")]
pub struct BlockOrigin {
    /// As in `StepMeta`: `"user"`, `"ai"`, `"ai:<name>"` or `"craft:<id>"`.
    /// Absent when the writer did not say; that is NOT the same as the user.
    pub author: Option<String>,
    /// The name of the step that made it. For a tool an AI called, the tool's
    /// id: `<namespace>__<tool>`.
    pub label: Option<String>,
    /// Why, as the writer gave it.
    pub description: Option<String>,
    /// When it was first made, in milliseconds since the Unix epoch.
    pub at: Option<f64>,
    /// When the same author last rebuilt it in place (removed and created
    /// again under the same id in one transaction), if ever.
    pub rebuilt_at: Option<f64>,
    /// Made by converting cells that were already on the sheet.
    pub converted: bool,
    /// What its data was read from; see `SetBlockSources`.
    pub sources: Vec<BlockSource>,
}

/// One thing a block's data was read from: a database query, a file, a page.
///
/// Saved in the file, so never put a secret here — no password, no
/// connection string.
#[derive(Debug, Clone, Default, PartialEq, TS)]
#[ts(file_name = "block_source.ts", rename_all = "camelCase")]
pub struct BlockSource {
    /// `"sql"`, `"file"`, `"web"`, or any other word for it.
    pub kind: String,
    /// What a person calls it: the connection's name, the file's name, a URL.
    pub name: Option<String>,
    /// Which system it is, e.g. `"postgres"`.
    pub system: Option<String>,
    /// Where in that system, e.g. the database's name.
    pub location: Option<String>,
    /// The exact request: for `"sql"`, the statement as it ran.
    pub statement: Option<String>,
    /// The values bound to the statement, as a JSON array.
    pub params: Option<String>,
    /// How many rows it returned.
    pub row_count: Option<usize>,
    /// It had more rows than were taken.
    pub truncated: Option<bool>,
    /// When it was read, in milliseconds since the Unix epoch. Absent, the
    /// transaction's own time is used.
    pub at: Option<f64>,
    /// The host itself ran the request and wrote this record, rather than
    /// repeating what a craft or an agent said. The engine cannot tell: a host
    /// must clear it on anything it did not witness.
    pub observed: Option<bool>,
    /// Input only: a receipt from the host for a request it ran, which the
    /// host swaps for the record it kept. Never stored.
    pub query_id: Option<String>,
    /// Who recorded it. Set by the engine from the transaction; what a payload
    /// says here is ignored.
    pub author: Option<String>,
}

/// State what a block's data was read from, replacing what was said before.
/// Send it in the same transaction as the data, both when the block is made
/// and whenever it is refreshed, so the two never disagree.
///
/// In the app a craft that ran a query through `window.dataConnections` sends
/// only `{kind: 'sql', queryId}`; the host fills in the statement it ran.
///
/// Governed by `BlockOp::ModifyDescription`.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "set_block_sources.ts", builder, rename_all = "camelCase")]
pub struct SetBlockSources {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub sources: Vec<BlockSource>,
}

impl From<SetBlockSources> for EditPayload {
    fn from(value: SetBlockSources) -> Self {
        EditPayload::SetBlockSources(value)
    }
}

/// Show only the block's records that meet every condition, replacing the
/// filter it had. No conditions removes it.
///
/// Judged once, after the transaction's formulas are computed. Send the same
/// conditions again to re-apply them to data that changed since; see
/// `BlockFilterInfo::stale`.
///
/// It hides whole sheet rows, whatever else stands on them. It changes no
/// data, so no write policy governs it. Rejected for a block without fields,
/// and for one whose records are columns.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "set_block_filter.ts", builder, rename_all = "camelCase")]
pub struct SetBlockFilter {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub conditions: Vec<crate::block_manager::filter::BlockFilterCondition>,
}

impl From<SetBlockFilter> for EditPayload {
    fn from(value: SetBlockFilter) -> Self {
        EditPayload::SetBlockFilter(value)
    }
}
impl Payload for SetBlockFilter {}

/// Replace a block's per-operation policies, and optionally its default one.
///
/// All-or-nothing on `permissions`: what is sent becomes the whole set, so an
/// operation left `None` in the payload goes back to deferring to the default
/// policy. That is the only way to clear an override, and it means the caller
/// always states the block's full stance rather than patching it blind.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "set_block_permissions.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct SetBlockPermissions {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub permissions: BlockPermissions,
    /// `None` keeps the block's current default policy.
    pub modify_policy: Option<ModifyPolicy>,
}

/// Controls who is allowed to write to a block at the frontend runtime layer.
/// Reads are always allowed regardless of policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(file_name = "modify_policy.ts", tag = "type")]
pub enum ModifyPolicy {
    /// Anyone (any craft or the user) can write.
    All,
    /// Only the owner can write.
    OwnerOnly,
    /// The owner and the user can write; other crafts cannot.
    OwnerAndUser,
}

impl Default for ModifyPolicy {
    fn default() -> Self {
        ModifyPolicy::All
    }
}

impl ModifyPolicy {
    /// String form used for .xlsx persistence. Mirrors the camelCase wire
    /// format produced by the TypeScript binding.
    pub fn as_wire_str(&self) -> &'static str {
        match self {
            ModifyPolicy::All => "all",
            ModifyPolicy::OwnerOnly => "ownerOnly",
            ModifyPolicy::OwnerAndUser => "ownerAndUser",
        }
    }

    /// Parse the persisted string form. Unknown values fall back to `All`.
    pub fn from_wire_str(s: &str) -> Self {
        match s {
            "ownerOnly" => ModifyPolicy::OwnerOnly,
            "ownerAndUser" => ModifyPolicy::OwnerAndUser,
            _ => ModifyPolicy::All,
        }
    }
}

/// The operations a block's permissions can speak about separately.
///
/// One policy for the whole block is too blunt for the case this exists to
/// serve: a block a craft or Watson built usually wants the user to keep
/// *typing into it* while refusing to let them pull rows out from under it or
/// re-point its schema, which would take the block out of the owner's control
/// for good.
#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(file_name = "block_op.ts", tag = "type")]
pub enum BlockOp {
    /// Insert or delete rows/columns inside the block.
    InsertDeleteLines,
    /// Delete the whole block. Kept apart from the rest because it is the one
    /// operation there is no recovering from by editing: the records, the
    /// schema and this policy itself all go at once.
    RemoveBlock,
    /// Bind a different schema, or change the fields of the current one.
    ModifySchema,
    /// Write a value into one of the block's cells.
    CellInput,
    /// Reorder the records by one of the fields.
    SortByField,
    /// Rewrite the prose description.
    ModifyDescription,
    /// Write a value into a block cell that its field's validation rule
    /// rejects.
    ///
    /// Distinct from `CellInput` because the two answer different questions:
    /// `CellInput` is "may this actor write here at all", this one is "may
    /// this actor write something the schema says is wrong". A craft that
    /// maintains a table often has to seed a row it knows is incomplete —
    /// a required field it fills in on the next round — while a person typing
    /// into the same block should be held to the rule. Left at `All` (the
    /// default), a violating write lands and is flagged, which is what every
    /// block did before this op existed.
    OverrideValidation,
}

impl BlockOp {
    /// Which operation a payload counts as, keyed by the payload's wire type
    /// name (`EditPayload`'s `type` tag). `None` when the payload is not
    /// something a block can single out.
    ///
    /// The mapping belongs to the engine because the engine defines the
    /// operations. Every host that enforces a policy needs it — the app, the
    /// craft runtime, Watson — and each keeping its own table is how the same
    /// payload comes to be governed differently in different hosts. A payload
    /// this returns `None` for is not unguarded: the caller falls back to its
    /// owner check, which is what the app already did.
    pub fn for_payload_type(payload_type: &str) -> Option<BlockOp> {
        BLOCK_OP_BY_PAYLOAD
            .iter()
            .find(|(name, _)| *name == payload_type)
            .map(|(_, op)| *op)
    }

    /// Every operation, so a caller can render or check the whole set without
    /// having to keep its own list in step with this one.
    pub const ALL: [BlockOp; 7] = [
        BlockOp::InsertDeleteLines,
        BlockOp::RemoveBlock,
        BlockOp::ModifySchema,
        BlockOp::CellInput,
        BlockOp::SortByField,
        BlockOp::ModifyDescription,
        BlockOp::OverrideValidation,
    ];

    /// Attribute name used for .xlsx persistence.
    pub fn as_wire_str(&self) -> &'static str {
        match self {
            BlockOp::InsertDeleteLines => "insertDeleteLines",
            BlockOp::RemoveBlock => "removeBlock",
            BlockOp::ModifySchema => "modifySchema",
            BlockOp::CellInput => "cellInput",
            BlockOp::SortByField => "sortByField",
            BlockOp::ModifyDescription => "modifyDescription",
            BlockOp::OverrideValidation => "overrideValidation",
        }
    }
}

/// Which [`BlockOp`] each payload counts as, by wire type name.
///
/// One table, so the answer cannot differ between the engine and a host. Names
/// are `EditPayload`'s `type` tag — the camelCase form of the variant.
pub const BLOCK_OP_BY_PAYLOAD: &[(&str, BlockOp)] = &[
    ("insertRowsInBlock", BlockOp::InsertDeleteLines),
    ("deleteRowsInBlock", BlockOp::InsertDeleteLines),
    ("insertColsInBlock", BlockOp::InsertDeleteLines),
    ("deleteColsInBlock", BlockOp::InsertDeleteLines),
    ("resizeBlock", BlockOp::InsertDeleteLines),
    ("removeBlock", BlockOp::RemoveBlock),
    ("bindFormSchema", BlockOp::ModifySchema),
    ("bindRandomSchema", BlockOp::ModifySchema),
    ("upsertFieldFormulas", BlockOp::ModifySchema),
    ("upsertFieldRenderInfo", BlockOp::ModifySchema),
    ("blockLineNameFieldUpdate", BlockOp::ModifySchema),
    // Handing a block's policies over is itself a schema-level change —
    // otherwise anyone could unlock a block simply by asking to.
    ("setBlockPermissions", BlockOp::ModifySchema),
    ("setBlockAnalyzes", BlockOp::ModifySchema),
    ("cellInput", BlockOp::CellInput),
    ("blockInput", BlockOp::CellInput),
    ("reorderBlockLines", BlockOp::SortByField),
    ("moveBlockLine", BlockOp::SortByField),
    ("setBlockDescription", BlockOp::ModifyDescription),
    ("setBlockSources", BlockOp::ModifyDescription),
];

/// Per-operation overrides of a block's [`ModifyPolicy`].
///
/// `None` on an operation defers to the block's own `modify_policy`, so a
/// block that says nothing here behaves exactly as it did when one policy
/// governed everything — which is what every block in a file written before
/// this existed says.
#[derive(Debug, Clone, Default, PartialEq, Eq, TS)]
#[ts(file_name = "block_permissions.ts", builder, rename_all = "camelCase")]
pub struct BlockPermissions {
    pub insert_delete_lines: Option<ModifyPolicy>,
    pub remove_block: Option<ModifyPolicy>,
    pub modify_schema: Option<ModifyPolicy>,
    pub cell_input: Option<ModifyPolicy>,
    pub sort_by_field: Option<ModifyPolicy>,
    pub modify_description: Option<ModifyPolicy>,
    pub override_validation: Option<ModifyPolicy>,
}

impl BlockPermissions {
    /// The policy for one operation, or `fallback` when this block does not
    /// single that operation out.
    pub fn policy_for(&self, op: BlockOp, fallback: ModifyPolicy) -> ModifyPolicy {
        self.explicit(op).unwrap_or(fallback)
    }

    pub fn set(&mut self, op: BlockOp, policy: Option<ModifyPolicy>) {
        match op {
            BlockOp::InsertDeleteLines => self.insert_delete_lines = policy,
            BlockOp::RemoveBlock => self.remove_block = policy,
            BlockOp::ModifySchema => self.modify_schema = policy,
            BlockOp::CellInput => self.cell_input = policy,
            BlockOp::SortByField => self.sort_by_field = policy,
            BlockOp::ModifyDescription => self.modify_description = policy,
            BlockOp::OverrideValidation => self.override_validation = policy,
        }
    }

    /// `true` when nothing is singled out, i.e. the block is governed by its
    /// single policy alone. Lets the writer omit the attributes entirely.
    pub fn is_empty(&self) -> bool {
        BlockOp::ALL.iter().all(|op| self.explicit(*op).is_none())
    }

    /// The policy stated for `op`, if this block states one.
    pub fn explicit(&self, op: BlockOp) -> Option<ModifyPolicy> {
        match op {
            BlockOp::InsertDeleteLines => self.insert_delete_lines,
            BlockOp::RemoveBlock => self.remove_block,
            BlockOp::ModifySchema => self.modify_schema,
            BlockOp::CellInput => self.cell_input,
            BlockOp::SortByField => self.sort_by_field,
            BlockOp::ModifyDescription => self.modify_description,
            BlockOp::OverrideValidation => self.override_validation,
        }
    }
}

/// Who is asking to change a block.
///
/// The engine cannot tell these apart on its own — every payload arrives from
/// the host process, whoever prompted it — so this is what the host states
/// when it asks whether an operation is allowed. Keeping the *decision* here
/// rather than in each host means the browser, node, the desktop app and the
/// craft runtime cannot drift apart on what a policy means.
#[derive(Debug, Clone, PartialEq, Eq, TS)]
#[ts(file_name = "block_actor.ts", tag = "type")]
pub enum BlockActor {
    /// A person editing the sheet.
    User,
    /// A craft, named by its craft id. Watson counts as one.
    Craft(String),
}

impl ModifyPolicy {
    /// Whether `actor` may write to a block owned by `owner` under this policy.
    ///
    /// A block with no owner has nobody to privilege, so `OwnerOnly` on it
    /// would lock everyone out including whoever set it; it is read as `All`
    /// instead.
    pub fn allows(&self, actor: &BlockActor, owner: &str) -> bool {
        match self {
            ModifyPolicy::All => true,
            _ if owner.is_empty() => true,
            ModifyPolicy::OwnerOnly => matches!(actor, BlockActor::Craft(id) if id == owner),
            ModifyPolicy::OwnerAndUser => match actor {
                BlockActor::User => true,
                BlockActor::Craft(id) => id == owner,
            },
        }
    }
}

/// Read-only view of a block's frontend-runtime write policy. Returned by
/// `Workbook::get_block_modify_info` so the JS validate hook can decide
/// whether a caller is allowed to write to a given block.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "block_modify_info.ts", rename_all = "camelCase")]
pub struct BlockModifyInfo {
    pub owner: String,
    /// The block's default policy — what an operation absent from
    /// `permissions` falls back to.
    pub modify_policy: ModifyPolicy,
    pub permissions: BlockPermissions,
    pub description: String,
}

#[derive(Debug, Clone, TS)]
/// Change a block's record/field counts. `None` keeps that dimension.
#[ts(file_name = "resize_block.ts", builder, rename_all = "camelCase")]
pub struct ResizeBlock {
    pub sheet_idx: usize,
    pub id: usize,
    pub new_row_cnt: Option<usize>,
    pub new_col_cnt: Option<usize>,
}

/// Convert a cell range to a block.
///
/// It is similar to `create_block`, but it will keep the old cells and formulas.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "convert_block.ts", builder, rename_all = "camelCase")]
pub struct ConvertBlock {
    pub sheet_idx: usize,
    pub id: usize,
    pub master_row: usize,
    pub master_col: usize,
    pub row_cnt: usize,
    pub col_cnt: usize,
}

/// Link a source cell range to an existing block, so references to the source
/// (e.g. `A1:A10`) transparently resolve to the block's cells. The source cells
/// are left untouched (a facade); the block is the real, growable backing store.
/// The source's column count must equal the block's column count.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "create_link.ts", builder, rename_all = "camelCase")]
pub struct CreateLink {
    /// Sheet holding the SOURCE range (the facade the user references).
    pub sheet_idx: usize,
    /// Top-left of the source range.
    pub master_row: usize,
    pub master_col: usize,
    /// Source range extent. `col_cnt` must match the target block's columns.
    pub row_cnt: usize,
    pub col_cnt: usize,
    /// The existing block that backs the source range.
    pub block_id: usize,
    /// Sheet holding the backing BLOCK. `None` = same sheet as the source; set it
    /// for a cross-sheet link (e.g. a hidden block backing a visible-sheet range).
    pub block_sheet_idx: Option<usize>,
}

#[derive(Debug, Clone, TS)]
/// Mark a block cell as host-rendered ("DIY"): the engine assigns it a
/// `DiyCellId` and the host draws it. The cell must be inside a block.
#[ts(file_name = "create_diy_cell.ts", builder, rename_all = "camelCase")]
pub struct CreateDiyCell {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "remove_diy_cell.ts", builder, rename_all = "camelCase")]
pub struct RemoveDiyCell {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "create_diy_cell_by_id.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct CreateDiyCellById {
    pub sheet_id: SheetId,
    pub block_id: BlockId,
    pub row_idx: usize,
    pub col_idx: usize,
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "remove_diy_cell_by_id.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct RemoveDiyCellById {
    pub sheet_id: SheetId,
    pub block_id: BlockId,
    pub row_idx: usize,
    pub col_idx: usize,
}

#[derive(Debug, Clone, TS)]
/// Attach an opaque craft-owned record to a block cell. `row_idx`/`col_idx`
/// are 0-based within the block. Give `sheet_idx` or `sheet_id`; `sheet_idx`
/// wins when both are set, and neither is rejected.
#[ts(file_name = "create_appendix.ts", builder, rename_all = "camelCase")]
pub struct CreateAppendix {
    pub sheet_id: Option<SheetId>,
    pub sheet_idx: Option<usize>,
    pub block_id: BlockId,
    pub row_idx: usize,
    pub col_idx: usize,
    pub craft_id: String,
    pub tag: u8,
    pub content: String,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "remove_appendix.ts", builder, rename_all = "camelCase")]
pub struct RemoveAppendix {
    pub sheet_id: Option<SheetId>,
    pub sheet_idx: Option<usize>,
    pub block_id: BlockId,
    pub row_idx: usize,
    pub col_idx: usize,
}

#[derive(Debug, Clone, TS)]
/// Set a custom row height, in points (Excel's unit; the default is 15).
#[ts(file_name = "set_row_height.ts", builder, rename_all = "camelCase")]
pub struct SetRowHeight {
    pub sheet_idx: usize,
    pub row: usize,
    pub height: f64,
    /// The height came from fitting the row to its content, so the row stays
    /// auto-sized and a later fit may change it again. Omitted means a height
    /// the user chose (Excel's `customHeight`), which fits leave alone.
    pub auto_fit: Option<bool>,
}

#[derive(Debug, Clone, TS)]
/// Set a custom column width, in Excel character-width units (the default is
/// 8.43), not pixels.
#[ts(file_name = "set_col_width.ts", builder, rename_all = "camelCase")]
pub struct SetColWidth {
    pub sheet_idx: usize,
    pub col: usize,
    pub width: f64,
}

#[derive(Debug, Clone, TS)]
/// Move a block so its top-left corner lands at the new sheet position. Its
/// cells keep their `BlockCellId`s, so formulas follow it.
#[ts(file_name = "move_block.ts", builder, rename_all = "camelCase")]
pub struct MoveBlock {
    pub sheet_idx: usize,
    pub id: usize,
    pub new_master_row: usize,
    pub new_master_col: usize,
}

#[derive(Debug, Clone, TS)]
/// Delete a block with its cells and schema. Analysis blocks that analyse it
/// are removed in the same transaction.
#[ts(file_name = "remove_block.ts", builder, rename_all = "camelCase")]
pub struct RemoveBlock {
    pub sheet_idx: usize,
    pub id: usize,
}

#[derive(Debug, Clone, TS)]
/// [`CellInput`] addressed inside a block: `row`/`col` are 0-based offsets
/// from the block's top-left. Input to a cell whose field has a value
/// template is dropped; the template computes it.
#[ts(file_name = "block_input.ts", builder, rename_all = "camelCase")]
pub struct BlockInput {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub row: usize,
    pub col: usize,
    pub input: String,
}

impl From<BlockInput> for EditPayload {
    fn from(value: BlockInput) -> Self {
        EditPayload::BlockInput(value)
    }
}

impl From<UpsertFieldRenderInfo> for EditPayload {
    fn from(value: UpsertFieldRenderInfo) -> Self {
        EditPayload::UpsertFieldRenderInfo(value)
    }
}

#[derive(Debug, Clone, TS)]
/// Move one block row (`is_row`) or column from position `from` to `to`
/// (0-based within the block, both `< len`), shifting the lines between.
#[ts(file_name = "move_block_line.ts", builder, rename_all = "camelCase")]
pub struct MoveBlockLine {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub from: usize,
    pub to: usize,
    pub is_row: bool,
}

impl From<MoveBlockLine> for EditPayload {
    fn from(value: MoveBlockLine) -> Self {
        EditPayload::MoveBlockLine(value)
    }
}

#[derive(Debug, Clone, TS)]
/// Permute a block's rows (`is_row`) or columns in one step:
/// `new_order[i]` is the CURRENT index of the line that ends up at position
/// `i`. Its length must equal the line count. Lines carry their cells, so
/// formulas follow them.
///
/// Only length and range are checked, not that `new_order` is a
/// permutation: a repeated index duplicates one line's id and drops
/// another's.
#[ts(file_name = "reorder_block_lines.ts", rename_all = "camelCase")]
pub struct ReorderBlockLines {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub is_row: bool,
    pub new_order: Vec<usize>,
}

impl From<ReorderBlockLines> for EditPayload {
    fn from(value: ReorderBlockLines) -> Self {
        EditPayload::ReorderBlockLines(value)
    }
}

/// One field of a form schema: its identity, the three rule templates that
/// guard it, and its declaration.
///
/// This replaced five positionally-aligned `Vec`s on [`BindFormSchema`]
/// (`fields` / `render_ids` / `field_formulas` / `validation_formulas` /
/// `editability_formulas`), each with its own "an empty vec means all-None"
/// convention. Adding the declaration would have made it ten, so the shape had
/// to go before the declaration could arrive.
///
/// Everything but `name` and `render_id` is optional; an omitted entry means
/// "nobody said", not "clear it".
#[derive(Debug, Clone, TS)]
#[ts(file_name = "schema_field_spec.ts", builder, rename_all = "camelCase")]
pub struct SchemaFieldSpec {
    pub name: String,
    /// Generated by the host. Ties the field to its render behaviour
    /// (`FieldRenderManager`) and, for now, to the host's own field metadata.
    pub render_id: String,
    /// Template making the field engine-computed. Uses `#FIELD("name")` for a
    /// sibling cell in the same record and `#KEY` for the record's key. When
    /// set, user writes to the field are dropped — the formula is the
    /// constraint.
    pub value_formula: Option<String>,
    /// Boolean template evaluated per record. FALSE raises a
    /// `ShadowKind::Validation` warning; the value still commits. Also accepts
    /// `#PLACEHOLDER` for the cell itself.
    pub validation_formula: Option<String>,
    /// Boolean template evaluated per record. FALSE installs a
    /// `ShadowKind::UserEditable` lock the host permission layer reads.
    pub editability_formula: Option<String>,
    /// What kind of value belongs here. Omitted reads as unspecified.
    pub field_type: Option<crate::block_manager::schema_manager::field_type::FieldTypeParts>,
    /// What the field means, in prose, for whoever reads the block next.
    pub description: Option<String>,
    /// Every record must carry a value here. Omitted reads as false.
    pub required: Option<bool>,
    /// No two records may carry the same value here. Omitted reads as false.
    pub unique: Option<bool>,
    /// What a newly-added record starts with.
    pub default_value: Option<String>,
    /// Who may write to this field's cells: `inherit` (or omitted) |
    /// `ownerOnly` | `anyone`. A declaration the host decides with — the engine
    /// does not know who is writing. Omitted inherits the block's own rules.
    pub write_policy: Option<String>,
    /// When the block analyses another one: how this field aggregates it.
    /// `SUM` | `COUNT` | `AVERAGE` | `MIN` | `MAX`, over `agg_field` of the
    /// analysed block. Both are needed — one without the other is not a
    /// declaration anybody made — and both omitted is an ordinary field.
    ///
    /// The value formula is generated from this; do not also send one.
    pub agg_func: Option<String>,
    pub agg_field: Option<String>,
    /// When the block is a PIVOT and this column is hand-declared rather than
    /// derived from the column dimension's values.
    ///
    /// `pivot_col_value` is the value it filters on; `*` means EVERY value,
    /// which is a row total. `pivot_measure` / `pivot_func` override the
    /// block's recipe for this column alone, which is how a pivot carries a
    /// second measure. All omitted is an ordinary derived column — the
    /// field's own name is the value — and that is every column of a plain
    /// cross-tab. See `design/block-pivot.md` §9.
    pub pivot_col_value: Option<String>,
    pub pivot_measure: Option<String>,
    pub pivot_func: Option<String>,
}

/// One option of an enum set.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "enum_variant_spec.ts", builder, rename_all = "camelCase")]
pub struct EnumVariantSpec {
    /// What the cell stores.
    pub id: String,
    /// What a reader sees. Omit when it is the same as the id — the shape a set
    /// inferred from a column's distinct values takes.
    pub label: Option<String>,
}

/// Create or replace one of the workbook's enum sets: the option list an
/// `enum` / `multiSelect` field draws from.
///
/// Replaces rather than merges. A set is the complete list of what is allowed,
/// so a caller sending four variants means four — and removing an option has to
/// be expressible.
///
/// Ids and labels only. A variant's colour is presentation and stays in the
/// host, keyed by variant id; the engine needs the options in order to judge a
/// value and needs nothing else.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "upsert_enum_set.ts", builder, rename_all = "camelCase")]
pub struct UpsertEnumSet {
    pub id: String,
    /// Human-readable name. Omit for a set nobody named.
    pub name: Option<String>,
    /// Refused when empty: a set with no options allows nothing, which would
    /// light up every cell in every field that uses it.
    pub variants: Vec<EnumVariantSpec>,
}

impl From<UpsertEnumSet> for EditPayload {
    fn from(value: UpsertEnumSet) -> Self {
        EditPayload::UpsertEnumSet(value)
    }
}

/// Drop an enum set. Fields still declaring it keep the declaration; their
/// membership rule then has no options to check against, which surfaces as a
/// violation rather than as silent acceptance.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "remove_enum_set.ts", builder, rename_all = "camelCase")]
pub struct RemoveEnumSet {
    pub id: String,
}

impl From<RemoveEnumSet> for EditPayload {
    fn from(value: RemoveEnumSet) -> Self {
        EditPayload::RemoveEnumSet(value)
    }
}

/// Create or replace a workbook-scoped defined name — `TaxRate` → `0.08`,
/// `Sales` → `Sheet1!$B$2:$B$100`.
///
/// `formula` is what the name refers to, written like a cell formula (the
/// leading `=` is optional). A reference without a sheet prefix is read against
/// `sheet_idx`. References are stored by cell id, so inserting or deleting rows
/// moves the name's range the way it moves any formula's.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "define_name.ts", builder, rename_all = "camelCase")]
pub struct DefineName {
    pub name: String,
    pub formula: String,
    pub sheet_idx: usize,
}

impl From<DefineName> for EditPayload {
    fn from(value: DefineName) -> Self {
        EditPayload::DefineName(value)
    }
}

/// Rename a defined name. Formulas that use it follow the rename — they hold
/// the name's id, not its spelling.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "rename_name.ts", builder, rename_all = "camelCase")]
pub struct RenameName {
    pub old_name: String,
    pub new_name: String,
}

impl From<RenameName> for EditPayload {
    fn from(value: RenameName) -> Self {
        EditPayload::RenameName(value)
    }
}

/// Delete a defined name. Formulas that still use it evaluate to `#NAME?`,
/// and come back to life if the name is defined again.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "remove_name.ts", builder, rename_all = "camelCase")]
pub struct RemoveName {
    pub name: String,
}

impl From<RemoveName> for EditPayload {
    fn from(value: RemoveName) -> Self {
        EditPayload::RemoveName(value)
    }
}

impl SchemaFieldSpec {
    /// A field with nothing declared and no rules — the shape a plain column
    /// takes. Chain the setters for whatever it actually has.
    pub fn new(name: impl Into<String>, render_id: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            render_id: render_id.into(),
            value_formula: None,
            validation_formula: None,
            editability_formula: None,
            field_type: None,
            description: None,
            required: None,
            unique: None,
            default_value: None,
            write_policy: None,
            agg_func: None,
            pivot_col_value: None,
            pivot_measure: None,
            pivot_func: None,
            agg_field: None,
        }
    }

    pub fn with_value_formula(mut self, f: Option<String>) -> Self {
        self.value_formula = f;
        self
    }

    pub fn with_validation_formula(mut self, f: Option<String>) -> Self {
        self.validation_formula = f;
        self
    }

    pub fn with_editability_formula(mut self, f: Option<String>) -> Self {
        self.editability_formula = f;
        self
    }

    pub fn with_field_type(
        mut self,
        t: crate::block_manager::schema_manager::field_type::FieldType,
    ) -> Self {
        self.field_type = Some(t.to_parts());
        self
    }

    pub fn with_description(mut self, d: Option<String>) -> Self {
        self.description = d;
        self
    }

    pub fn with_required(mut self, r: bool) -> Self {
        self.required = Some(r);
        self
    }

    pub fn with_unique(mut self, u: bool) -> Self {
        self.unique = Some(u);
        self
    }

    pub fn with_default_value(mut self, v: Option<String>) -> Self {
        self.default_value = v;
        self
    }

    pub fn with_write_policy(
        mut self,
        p: crate::block_manager::schema_manager::field_type::FieldWritePolicy,
    ) -> Self {
        self.write_policy = Some(p.as_str().to_string());
        self
    }

    /// Declare this column a pivot ROW TOTAL: it spans every value of the
    /// column dimension instead of one of them.
    pub fn with_pivot_total(mut self) -> Self {
        self.pivot_col_value =
            Some(crate::block_manager::schema_manager::field_type::PIVOT_COL_ALL.to_string());
        self
    }

    /// Declare this pivot column's own measure and function, so one pivot can
    /// show `SUM of amt` beside `COUNT of orders`. `col_value` is the column
    /// dimension value it belongs to, or `None` for a total across all of them.
    pub fn with_pivot_column(
        mut self,
        col_value: Option<&str>,
        func: crate::block_manager::schema_manager::field_type::AggFunc,
        measure: impl Into<String>,
    ) -> Self {
        self.pivot_col_value = Some(
            col_value
                .unwrap_or(crate::block_manager::schema_manager::field_type::PIVOT_COL_ALL)
                .to_string(),
        );
        self.pivot_func = Some(func.as_str().to_string());
        self.pivot_measure = Some(measure.into());
        self
    }

    pub fn with_aggregate(
        mut self,
        func: crate::block_manager::schema_manager::field_type::AggFunc,
        source_field: impl Into<String>,
    ) -> Self {
        self.agg_func = Some(func.as_str().to_string());
        self.agg_field = Some(source_field.into());
        self
    }
}

/// One `unique_together` group: the field names whose values must not repeat
/// in combination.
///
/// A named type rather than a bare `Vec<Vec<String>>` because the binding
/// generator renders a nested list as `readonly readonly string[][]`, which is
/// not valid TypeScript. Wrapping the inner list also gives the concept a name
/// on both sides of the wire, and matches the shape it is persisted in.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "unique_together_group.ts", rename_all = "camelCase")]
pub struct UniqueTogetherGroup {
    pub fields: Vec<String>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "bind_form_schema.ts", builder, rename_all = "camelCase")]
pub struct BindFormSchema {
    pub ref_name: String,
    pub sheet_idx: usize,
    pub block_id: usize,
    // Form schema fields start from this index.
    pub field_from: usize,
    // Form schema keys start from this index.
    pub key_idx: usize,
    /// The fields, in order along the schema's field axis.
    pub fields: Vec<SchemaFieldSpec>,
    pub row: bool,
    /// Index along the RECORD axis of the line that holds field NAMES rather
    /// than a record — row 0 for a table with a header row above its data.
    ///
    /// `None` (the default, and what every caller sent before this existed)
    /// means the names live only in the schema, and every line of the block is
    /// a record. Declaring one is what makes a header travel with the block:
    /// it is part of the block rather than a stray row above it, and it is the
    /// schema that says so, because which line is names is a matter of how the
    /// block is READ.
    pub header_idx: Option<usize>,
    /// Field-name groups whose values must not repeat in COMBINATION.
    ///
    /// `Option` so a caller that predates this keeps working; absent and empty
    /// mean the same thing. A group of fewer than two names is ignored —
    /// single-field uniqueness is `SchemaFieldSpec::unique`, which already
    /// derives its own rule.
    pub unique_together: Option<Vec<UniqueTogetherGroup>>,
}

impl From<BindFormSchema> for EditPayload {
    fn from(value: BindFormSchema) -> Self {
        EditPayload::BindFormSchema(value)
    }
}

/// Replace the per-field rule templates on a block whose
/// `BindFormSchema` has already been applied. Lets callers stage
/// schema registration and templated-formula installation as two
/// separate payloads in the same transaction — useful when several
/// blocks BLOCKREF each other and the parser needs every block's
/// refName + field set to be registered before any formula is parsed.
///
/// Index alignment matches the original BindFormSchema: entry `i` is
/// the formula for the field at index `i` of the bound schema's
/// `fields` list. `None` / empty string clears the field's formula
/// (a previously-templated field becomes free-form again). The vec
/// length must equal the bound schema's field count.
///
/// Any of the three rule vecs (`field_formulas`, `validation_formulas`,
/// `editability_formulas`) may be sent as `[]` to mean "leave this rule
/// kind untouched" — the engine preserves the existing per-field values.
/// To explicitly clear all rules of a kind, send `vec![None; N]`. Any
/// non-empty vec replaces every per-field value for that kind.
#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "upsert_field_formulas.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct UpsertFieldFormulas {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub field_formulas: Vec<Option<String>>,
    pub validation_formulas: Vec<Option<String>>,
    pub editability_formulas: Vec<Option<String>>,
}

impl From<UpsertFieldFormulas> for EditPayload {
    fn from(value: UpsertFieldFormulas) -> Self {
        EditPayload::UpsertFieldFormulas(value)
    }
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "bind_random_schema.ts", builder, rename_all = "camelCase")]
pub struct BindRandomSchema {
    pub ref_name: String,
    pub sheet_idx: usize,
    pub block_id: usize,
    pub units: Vec<RandomSchemaUnit>,
}

impl From<BindRandomSchema> for EditPayload {
    fn from(value: BindRandomSchema) -> Self {
        EditPayload::BindRandomSchema(value)
    }
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "random_schema_unit.ts", builder, rename_all = "camelCase")]
pub struct RandomSchemaUnit {
    pub key: String,
    pub render_id: String,
    pub row: usize,
    pub col: usize,
}

#[derive(Debug, Clone, TS)]
/// Delete `cnt` block rows starting at `start` (0-based within the block).
/// Only the block shrinks; the sheet's rows are untouched.
#[ts(
    file_name = "delete_rows_in_block.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct DeleteRowsInBlock {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub start: usize,
    pub cnt: usize,
}

/// Write copied cells (`getReproducibleCells`) somewhere: values, formulas
/// and styles, replacing what was there. The first cell lands on
/// (`start_row`, `start_col`) and the others keep their distance from it, so
/// none may lie above or to the left of the first. Formulas take their relative
/// references along. Cells of a block's computed column are skipped.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "reproduce_cells.ts", builder, rename_all = "camelCase")]
pub struct ReproduceCells {
    pub sheet_idx: usize,
    pub start_row: usize,
    pub start_col: usize,
    pub cells: Vec<ReproducibleCell>,
}

impl ReproduceCells {
    /// Each cell with the row and column it lands on.
    pub(crate) fn placed(self) -> Result<Vec<(usize, usize, ReproducibleCell)>, BasicError> {
        let Some(anchor) = self.cells.first().map(|c| c.coordinate.clone()) else {
            return Ok(vec![]);
        };
        self.cells
            .into_iter()
            .map(|cell| {
                let SheetCoordinate { row, col } = cell.coordinate;
                match (row.checked_sub(anchor.row), col.checked_sub(anchor.col)) {
                    (Some(r), Some(c)) => Ok((self.start_row + r, self.start_col + c, cell)),
                    _ => Err(BasicError::CellIdNotFound(row, col)),
                }
            })
            .collect()
    }
}

#[derive(Debug, Clone, TS)]
/// Insert `cnt` block rows so the first lands at `start` (0-based within the
/// block). Only the block grows; the sheet's rows are untouched.
#[ts(
    file_name = "insert_rows_in_block.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct InsertRowsInBlock {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub start: usize,
    pub cnt: usize,
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "insert_cols_in_block.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct InsertColsInBlock {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub start: usize,
    pub cnt: usize,
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "delete_cols_in_block.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct DeleteColsInBlock {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub start: usize,
    pub cnt: usize,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "block_style_update.ts", builder, rename_all = "camelCase")]
pub struct BlockStyleUpdate {
    pub sheet_idx: usize,
    pub block_id: usize,
    pub row: usize,
    pub col: usize,
    pub style_update: StyleUpdateType,
}

/// Hide or show one row (`is_row`) or column at index `start`. A hidden line
/// keeps its size and contents; it is skipped by display windows, positions
/// and arrow-key navigation, and saved as Excel's `hidden` attribute. Send one
/// payload per line to hide a range.
#[derive(Default, Debug, Clone, TS)]
#[ts(file_name = "set_visible.ts", builder, rename_all = "camelCase")]
pub struct SetVisible {
    pub is_row: bool,
    pub sheet_idx: usize,
    pub start: usize,
    pub visible: bool,
}

#[derive(Debug, Clone, TS)]
/// A cell by stable ids, as reported in [`ActionEffect`].
#[ts(file_name = "sheet_cell_id.ts", builder, rename_all = "camelCase")]
pub struct SheetCellId {
    pub sheet_id: SheetId,
    pub cell_id: CellId,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_row_id.ts", builder, rename_all = "camelCase")]
pub struct SheetRowId {
    pub sheet_id: SheetId,
    pub row_id: RowId,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "sheet_col_id.ts", builder, rename_all = "camelCase")]
pub struct SheetColId {
    pub sheet_id: SheetId,
    pub col_id: ColId,
}

/// `ActionEffect` represents the result of handling an `EditAction`.
///
/// Additionally, since `LogiSheets` allows developers to define their own functions,
/// the engine may encounter functions it cannot compute directly. In such cases,
/// the engine will return these tasks to the JavaScript side for further processing.
#[derive(Default, Debug, Clone, TS)]
#[ts(file_name = "action_effect.ts", builder, rename_all = "camelCase")]
pub struct ActionEffect {
    /// The undo-history version after the action: it advances only when an
    /// undoable transaction is recorded. Undo, redo and rejections report 0.
    /// For change detection use `Workbook::get_version` (the revision).
    pub version: u32,
    /// Tasks should be calculated outside this engine(mainly because of network limitations and customer defined)
    pub async_tasks: Vec<Task>,
    /// `Err` when the engine rejected the action. A rejection is reported
    /// here, not raised: callers that need the write to land must check it.
    pub status: StatusCode,

    /// Cells whose value changed, including recalculated dependents. Undo
    /// and redo swap whole snapshots and leave all the change lists empty,
    /// so a host must re-read everything after them.
    pub value_changed: Vec<SheetCellId>,
    pub cell_removed: Vec<SheetCellId>,
    pub style_changed: Vec<SheetCellId>,

    pub row_inserted: Vec<SheetRowId>,
    pub row_removed: Vec<SheetRowId>,
    /// Never populated at present.
    pub row_updated: Vec<SheetRowId>,

    pub col_inserted: Vec<SheetColId>,
    pub col_removed: Vec<SheetColId>,
    /// Never populated at present.
    pub col_updated: Vec<SheetColId>,

    /// Sheet indices whose row-heights or column-widths changed. Lets the
    /// frontend re-render row/column headers (and any UI chrome whose
    /// position depends on row/column metrics) for those sheets without
    /// invalidating cell content.
    pub header_updated: Vec<u32>,

    /// Why the action failed, when `status` is `Err`. The status code is a
    /// placeholder — every rejection is code 1 — so this is the only part a
    /// caller can act on. A rejected transaction names and quotes the payload
    /// it stopped at.
    pub error_message: Option<String>,
}

impl ActionEffect {
    pub fn rejected(reason: String) -> Self {
        ActionEffect {
            status: StatusCode::Err(1),
            error_message: Some(reason),
            ..Default::default()
        }
    }

    pub fn from(version: u32, tasks: Vec<Task>, ty: WorkbookUpdateType) -> Self {
        ActionEffect {
            version,
            async_tasks: tasks,
            status: StatusCode::Ok(ty),
            ..Default::default()
        }
    }
}

/// The results of the tasks which are passed to JS side to calculate previously.
#[derive(Default, Debug, Clone, TS)]
#[ts(file_name = "async_func_result.ts", builder, rename_all = "camelCase")]
pub struct AsyncFuncResult {
    pub tasks: Vec<Task>,
    /// These strings can be numbers, strings and other things.
    /// Note that now error types are hardcoded, which means if the
    /// value is equal to the a specific string like `#TIMEOUT!`,
    /// it is reagarded as an error.
    pub values: Vec<String>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "status_code.ts", tag = "type", rename_all = "camelCase")]
/// Outcome of an action. `Err`'s code is always 1; the reason is in
/// `ActionEffect::error_message`.
pub enum StatusCode {
    Ok(WorkbookUpdateType),
    Err(u8),
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "workbook_update_type.ts",
    tag = "type",
    rename_all = "camelCase"
)]
/// What a successful action touched, so a host knows how much to redraw.
pub enum WorkbookUpdateType {
    /// Applied, but changed nothing.
    DoNothing,
    Cell,
    /// The sheet list or a sheet's properties (create, delete, rename,
    /// color, visibility), or a checkpoint restore.
    Sheet,
    SheetAndCell,
    /// `Undo` with nothing to undo.
    UndoNothing,
    RedoNothing,
    Undo,
    Redo,
    /// Not produced by the engine at present.
    EphemeralCells,
}

impl Default for StatusCode {
    fn default() -> Self {
        Self::Ok(WorkbookUpdateType::Cell)
    }
}

use crate::{ReproducibleCell, SheetCoordinate, controller::style::PatternFill};
use logisheets_workbook::prelude::*;

#[derive(Debug, Clone, TS)]
/// Apply a partial style change to one cell.
#[ts(file_name = "cell_style_update.ts", builder, rename_all = "camelCase")]
pub struct CellStyleUpdate {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
    pub ty: StyleUpdateType,
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "ephemeral_cell_style_update.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct EphemeralCellStyleUpdate {
    pub sheet_idx: usize,
    pub id: EphemeralId,
    pub ty: StyleUpdateType,
}

#[derive(Debug, Clone, TS)]
/// Apply a partial style change to whole rows (`row == true`) or columns
/// `from..=to` (inclusive). Where a line crosses a styled column (or row),
/// the change is also written onto that intersection cell, whose own style
/// would otherwise win.
#[ts(file_name = "line_style_update.ts", builder, rename_all = "camelCase")]
pub struct LineStyleUpdate {
    pub sheet_idx: usize,
    pub from: usize,
    pub to: usize,
    pub ty: StyleUpdateType,
    pub row: bool,
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "block_line_style_update.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct BlockLineStyleUpdate {
    pub sheet_idx: usize,
    pub block_id: BlockId,
    pub from: usize,
    pub to: usize,
    pub ty: StyleUpdateType,
    pub row: bool,
}

#[derive(Debug, Clone, TS)]
#[ts(
    file_name = "block_line_name_field_update.ts",
    builder,
    rename_all = "camelCase"
)]
pub struct BlockLineNameFieldUpdate {
    pub sheet_idx: usize,
    pub block_id: BlockId,
    pub line: usize,
    pub row: bool,
    pub name: Option<String>,
    pub field_id: String,
    // If this is set to true, the block line will skip the default render function
    // and it is the app's responsibility to render the block line
    pub diy_render: Option<bool>,
}

/// A font or border color: 8 hex digits in "standard ARGB" order, no `#`
/// (`"FF0B0F19"` is opaque near-black). `#RRGGBB` or 6-digit hex is too short
/// to parse and yields no color, so the style silently does not render.
///
/// Fills use a different shape — see `PatternFill`, which takes
/// `{red, green, blue}` channels.
pub type Color = String;

#[derive(Debug, Clone, TS)]
#[ts(file_name = "alignment.ts", rename_all = "camelCase")]
pub struct Alignment {
    pub horizontal: Option<HorizontalAlignment>,
    pub vertical: Option<VerticalAlignment>,
    pub wrap_text: Option<bool>,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "vertical_alignment.ts", rename_all = "camelCase")]
pub enum VerticalAlignment {
    Center,
    Top,
    Bottom,
    Justify,
    Distributed,
}

#[derive(Debug, Clone, TS)]
#[ts(file_name = "horizontal_alignment.ts", tag = "type")]
pub enum HorizontalAlignment {
    General,
    Left,
    Center,
    Right,
    Fill,
    Justify,
    CenterContinuous,
    Distributed,
}

/// A partial style change: every `Some` field is applied, `None` fields keep
/// the cell's current value.
///
/// Colors come in two shapes. Font and border colors (`set_font_color`,
/// `set_*_border_color`) are 8-hex-digit ARGB strings with no `#`, e.g.
/// `"FF1976D2"`; a `#RRGGBB` or 6-digit value yields no color and silently
/// does not render. Fill colors go through `set_pattern_fill`, whose
/// `fg_color`/`bg_color` are `{red, green, blue}` objects with 0–255 channels.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "style_update_type.ts", builder, rename_all = "camelCase")]
pub struct StyleUpdateType {
    pub set_font_bold: Option<bool>,
    pub set_font_italic: Option<bool>,
    pub set_font_underline: Option<StUnderlineValues>,
    pub set_font_color: Option<Color>,
    pub set_font_size: Option<f64>,
    pub set_font_name: Option<String>,
    pub set_font_outline: Option<bool>,
    pub set_font_shadow: Option<bool>,
    pub set_font_strike: Option<bool>,
    pub set_font_condense: Option<bool>,
    pub set_left_border_color: Option<Color>,
    pub set_right_border_color: Option<Color>,
    pub set_top_border_color: Option<Color>,
    pub set_bottom_border_color: Option<Color>,
    pub set_left_border_style: Option<StBorderStyle>,
    pub set_right_border_style: Option<StBorderStyle>,
    pub set_top_border_style: Option<StBorderStyle>,
    pub set_bottom_border_style: Option<StBorderStyle>,
    pub set_border_giagonal_up: Option<bool>,
    pub set_border_giagonal_down: Option<bool>,
    pub set_border_outline: Option<bool>,
    pub set_pattern_fill: Option<PatternFill>,
    pub set_alignment: Option<Alignment>,
    pub set_num_fmt: Option<String>,
}

#[derive(Debug, Clone, Default, TS)]
/// Merge the inclusive rectangle. Both corners must be ordinary (non-block)
/// cells. Overlap with an existing merge is not checked.
#[ts(file_name = "merge_cells.ts", builder, rename_all = "camelCase")]
pub struct MergeCells {
    pub sheet_idx: usize,
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}
#[derive(Debug, Clone, Default, TS)]
/// Unmerge the merge whose TOP-LEFT cell is `(row, col)`. Any other cell,
/// including one inside a merge, is a no-op.
#[ts(file_name = "split_merged_cells.ts", builder, rename_all = "camelCase")]
pub struct SplitMergedCells {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
}

/// Put a hyperlink on a cell, replacing any link already there. Only the link
/// changes: the cell's value and style are the caller's to set (Excel shows the
/// address as the text and paints it blue and underlined).
///
/// Set `url` for an external target (a web address, `mailto:`, a file path)
/// or `location` for a place in this workbook (`Sheet2!A1`, a defined name).
/// Neither set is rejected; use `RemoveHyperlink` to take a link off. A
/// `=HYPERLINK(...)` formula needs none of this — its target is computed.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "set_hyperlink.ts", builder, rename_all = "camelCase")]
pub struct SetHyperlink {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
    pub url: Option<String>,
    pub location: Option<String>,
    /// Shown on hover.
    pub tooltip: Option<String>,
}

/// Take the stored hyperlink off a cell. A no-op when there is none — and it
/// does not touch a `=HYPERLINK(...)` formula, which is the cell's content.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "remove_hyperlink.ts", builder, rename_all = "camelCase")]
pub struct RemoveHyperlink {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
}

/// A person's identity as supplied by the host. In the open-source `src` app
/// only `display_name` is set (the author types their own name); enterprise
/// deployments fill in `user_id` + `provider_id` from their corporate
/// directory. The core dedupes these into stable persons.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "author_input.ts", rename_all = "camelCase")]
pub struct AuthorInput {
    pub display_name: String,
    pub user_id: Option<String>,
    pub provider_id: Option<String>,
}

/// A `@mention` span inside a comment's text. `start`/`len` are unicode-scalar
/// offsets into `content` (matching OOXML `startIndex`/`length`). `mention_id`
/// is optional; the core generates one when absent.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "comment_mention.ts", rename_all = "camelCase")]
pub struct CommentMention {
    pub start: usize,
    pub len: usize,
    pub author: AuthorInput,
    pub mention_id: Option<String>,
}

/// Add a root comment or a reply to a cell. `comment_id` is a client-generated
/// GUID (so the host can edit/reply/delete without a round-trip); `parent_id`
/// set makes this note a reply to that root. `dt` is a host-provided ISO-8601
/// timestamp (the host owns the clock).
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "add_comment.ts", builder, rename_all = "camelCase")]
pub struct AddComment {
    pub sheet_idx: usize,
    pub row: usize,
    pub col: usize,
    pub comment_id: String,
    pub parent_id: Option<String>,
    pub author: AuthorInput,
    pub dt: String,
    pub content: String,
    pub mentions: Vec<CommentMention>,
}

#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "edit_comment.ts", builder, rename_all = "camelCase")]
pub struct EditComment {
    pub sheet_idx: usize,
    pub comment_id: String,
    pub content: String,
    pub mentions: Vec<CommentMention>,
}

#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "delete_comment.ts", builder, rename_all = "camelCase")]
pub struct DeleteComment {
    pub sheet_idx: usize,
    pub comment_id: String,
}

/// Mark a comment thread as resolved / reopened (OOXML `done`).
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "resolve_comment.ts", builder, rename_all = "camelCase")]
pub struct ResolveComment {
    pub sheet_idx: usize,
    pub comment_id: String,
    pub resolved: bool,
}

/// Register or refresh a person without authoring a comment — e.g. to
/// pre-load directory users so they can be mentioned before they've posted.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "upsert_person.ts", builder, rename_all = "camelCase")]
pub struct UpsertPerson {
    pub display_name: String,
    pub user_id: Option<String>,
    pub provider_id: Option<String>,
}

impl From<MergeCells> for EditPayload {
    fn from(value: MergeCells) -> Self {
        EditPayload::MergeCells(value)
    }
}

impl From<SplitMergedCells> for EditPayload {
    fn from(value: SplitMergedCells) -> Self {
        EditPayload::SplitMergedCells(value)
    }
}

impl From<SetHyperlink> for EditPayload {
    fn from(value: SetHyperlink) -> Self {
        EditPayload::SetHyperlink(value)
    }
}

impl From<RemoveHyperlink> for EditPayload {
    fn from(value: RemoveHyperlink) -> Self {
        EditPayload::RemoveHyperlink(value)
    }
}

impl From<AddComment> for EditPayload {
    fn from(value: AddComment) -> Self {
        EditPayload::AddComment(value)
    }
}

impl From<EditComment> for EditPayload {
    fn from(value: EditComment) -> Self {
        EditPayload::EditComment(value)
    }
}

impl From<DeleteComment> for EditPayload {
    fn from(value: DeleteComment) -> Self {
        EditPayload::DeleteComment(value)
    }
}

impl From<ResolveComment> for EditPayload {
    fn from(value: ResolveComment) -> Self {
        EditPayload::ResolveComment(value)
    }
}

impl From<UpsertPerson> for EditPayload {
    fn from(value: UpsertPerson) -> Self {
        EditPayload::UpsertPerson(value)
    }
}

impl From<BlockStyleUpdate> for EditPayload {
    fn from(value: BlockStyleUpdate) -> Self {
        EditPayload::BlockStyleUpdate(value)
    }
}
impl From<CellInput> for EditPayload {
    fn from(value: CellInput) -> Self {
        EditPayload::CellInput(value)
    }
}
impl From<SetFreezePanes> for EditPayload {
    fn from(value: SetFreezePanes) -> Self {
        EditPayload::SetFreezePanes(value)
    }
}
impl Payload for SetFreezePanes {}
impl From<SetCellImage> for EditPayload {
    fn from(value: SetCellImage) -> Self {
        EditPayload::SetCellImage(value)
    }
}
impl From<DeleteCellImage> for EditPayload {
    fn from(value: DeleteCellImage) -> Self {
        EditPayload::DeleteCellImage(value)
    }
}
impl Payload for SetCellImage {}
impl Payload for DeleteCellImage {}
impl From<MoveChart> for EditPayload {
    fn from(value: MoveChart) -> Self {
        EditPayload::MoveChart(value)
    }
}
impl Payload for MoveChart {}
impl From<SetDataValidation> for EditPayload {
    fn from(value: SetDataValidation) -> Self {
        EditPayload::SetDataValidation(value)
    }
}
impl Payload for SetDataValidation {}
impl From<CreateConditionalFormattingRule> for EditPayload {
    fn from(value: CreateConditionalFormattingRule) -> Self {
        EditPayload::CreateConditionalFormattingRule(value)
    }
}
impl Payload for CreateConditionalFormattingRule {}
impl From<UpdateConditionalFormattingRule> for EditPayload {
    fn from(value: UpdateConditionalFormattingRule) -> Self {
        EditPayload::UpdateConditionalFormattingRule(value)
    }
}
impl Payload for UpdateConditionalFormattingRule {}
impl From<MoveConditionalFormattingRule> for EditPayload {
    fn from(value: MoveConditionalFormattingRule) -> Self {
        EditPayload::MoveConditionalFormattingRule(value)
    }
}
impl Payload for MoveConditionalFormattingRule {}
impl From<DeleteConditionalFormattingRule> for EditPayload {
    fn from(value: DeleteConditionalFormattingRule) -> Self {
        EditPayload::DeleteConditionalFormattingRule(value)
    }
}
impl Payload for DeleteConditionalFormattingRule {}
impl From<DeleteChart> for EditPayload {
    fn from(value: DeleteChart) -> Self {
        EditPayload::DeleteChart(value)
    }
}
impl Payload for DeleteChart {}
impl From<CreateChart> for EditPayload {
    fn from(value: CreateChart) -> Self {
        EditPayload::CreateChart(value)
    }
}
impl Payload for CreateChart {}
impl From<UpdateChart> for EditPayload {
    fn from(value: UpdateChart) -> Self {
        EditPayload::UpdateChart(value)
    }
}
impl Payload for UpdateChart {}
impl From<UpdateChartEx> for EditPayload {
    fn from(value: UpdateChartEx) -> Self {
        EditPayload::UpdateChartEx(value)
    }
}
impl Payload for UpdateChartEx {}
impl From<CreateBlock> for EditPayload {
    fn from(value: CreateBlock) -> Self {
        EditPayload::CreateBlock(value)
    }
}
impl From<SetBlockDescription> for EditPayload {
    fn from(value: SetBlockDescription) -> Self {
        EditPayload::SetBlockDescription(value)
    }
}
impl From<SetBlockPermissions> for EditPayload {
    fn from(value: SetBlockPermissions) -> Self {
        EditPayload::SetBlockPermissions(value)
    }
}
impl From<MoveBlock> for EditPayload {
    fn from(value: MoveBlock) -> Self {
        EditPayload::MoveBlock(value)
    }
}
impl From<RemoveBlock> for EditPayload {
    fn from(value: RemoveBlock) -> Self {
        EditPayload::RemoveBlock(value)
    }
}
impl From<SetColWidth> for EditPayload {
    fn from(value: SetColWidth) -> Self {
        EditPayload::SetColWidth(value)
    }
}
impl From<SetRowHeight> for EditPayload {
    fn from(value: SetRowHeight) -> Self {
        EditPayload::SetRowHeight(value)
    }
}
impl From<SetVisible> for EditPayload {
    fn from(value: SetVisible) -> Self {
        EditPayload::SetVisible(value)
    }
}
impl From<SheetRename> for EditPayload {
    fn from(value: SheetRename) -> Self {
        EditPayload::SheetRename(value)
    }
}
impl From<CellStyleUpdate> for EditPayload {
    fn from(value: CellStyleUpdate) -> Self {
        EditPayload::CellStyleUpdate(value)
    }
}
impl From<LineStyleUpdate> for EditPayload {
    fn from(value: LineStyleUpdate) -> Self {
        EditPayload::LineStyleUpdate(value)
    }
}

impl From<InsertCols> for EditPayload {
    fn from(value: InsertCols) -> Self {
        EditPayload::InsertCols(value)
    }
}
impl From<InsertRows> for EditPayload {
    fn from(value: InsertRows) -> Self {
        EditPayload::InsertRows(value)
    }
}
impl From<DeleteRows> for EditPayload {
    fn from(value: DeleteRows) -> Self {
        EditPayload::DeleteRows(value)
    }
}
impl From<DeleteCols> for EditPayload {
    fn from(value: DeleteCols) -> Self {
        EditPayload::DeleteCols(value)
    }
}

impl From<InsertColsInBlock> for EditPayload {
    fn from(value: InsertColsInBlock) -> Self {
        EditPayload::InsertColsInBlock(value)
    }
}
impl From<InsertRowsInBlock> for EditPayload {
    fn from(value: InsertRowsInBlock) -> Self {
        EditPayload::InsertRowsInBlock(value)
    }
}

impl From<DeleteRowsInBlock> for EditPayload {
    fn from(value: DeleteRowsInBlock) -> Self {
        EditPayload::DeleteRowsInBlock(value)
    }
}

impl From<DeleteColsInBlock> for EditPayload {
    fn from(value: DeleteColsInBlock) -> Self {
        EditPayload::DeleteColsInBlock(value)
    }
}

impl From<CreateSheet> for EditPayload {
    fn from(value: CreateSheet) -> Self {
        EditPayload::CreateSheet(value)
    }
}

impl From<DeleteSheet> for EditPayload {
    fn from(value: DeleteSheet) -> Self {
        EditPayload::DeleteSheet(value)
    }
}

impl From<CellFormatBrush> for EditPayload {
    fn from(value: CellFormatBrush) -> Self {
        EditPayload::CellFormatBrush(value)
    }
}

impl From<LineFormatBrush> for EditPayload {
    fn from(value: LineFormatBrush) -> Self {
        EditPayload::LineFormatBrush(value)
    }
}

impl From<EphemeralCellInput> for EditPayload {
    fn from(value: EphemeralCellInput) -> Self {
        EditPayload::EphemeralCellInput(value)
    }
}
impl From<EphemeralCellRemove> for EditPayload {
    fn from(value: EphemeralCellRemove) -> Self {
        EditPayload::EphemeralCellRemove(value)
    }
}
impl From<ConvertBlock> for EditPayload {
    fn from(value: ConvertBlock) -> Self {
        EditPayload::ConvertBlock(value)
    }
}
impl From<CreateLink> for EditPayload {
    fn from(value: CreateLink) -> Self {
        EditPayload::CreateLink(value)
    }
}

impl Payload for CreateLink {}
impl Payload for BlockInput {}
impl Payload for BlockStyleUpdate {}
impl Payload for CellInput {}
impl Payload for CreateBlock {}
impl Payload for MoveBlock {}
impl Payload for RemoveBlock {}
impl Payload for SetColWidth {}
impl Payload for SetRowHeight {}
impl Payload for SetVisible {}
impl Payload for SheetRename {}
impl Payload for CreateSheet {}
impl Payload for DeleteSheet {}
impl Payload for CellStyleUpdate {}
impl Payload for LineStyleUpdate {}
impl Payload for InsertCols {}
impl Payload for InsertRows {}
impl Payload for DeleteCols {}
impl Payload for DeleteRows {}
impl Payload for InsertColsInBlock {}
impl Payload for InsertRowsInBlock {}
impl Payload for DeleteColsInBlock {}
impl Payload for DeleteRowsInBlock {}
impl Payload for CellFormatBrush {}
impl Payload for LineFormatBrush {}
impl Payload for EphemeralCellInput {}
impl Payload for EphemeralCellRemove {}
impl Payload for ConvertBlock {}
impl Payload for UpsertFieldRenderInfo {}
impl Payload for BindFormSchema {}
impl Payload for UpsertFieldFormulas {}
impl Payload for BindRandomSchema {}
impl Payload for RestoreCheckpoint {}
impl Payload for MergeCells {}
impl Payload for SplitMergedCells {}
impl Payload for SetHyperlink {}
impl Payload for RemoveHyperlink {}
impl Payload for AddComment {}
impl Payload for EditComment {}
impl Payload for DeleteComment {}
impl Payload for ResolveComment {}
impl Payload for UpsertPerson {}

#[cfg(test)]
mod tests {
    use super::VerticalAlignment;

    #[test]
    fn test_should_have_double_quote() {
        let s1 = "\"center\"".to_string();
        let _: VerticalAlignment = serde_json::from_str(&s1).unwrap();
    }
}
