use std::collections::{BTreeSet, HashSet};

use crate::block_manager::schema_manager::schema::Schema;
use crate::block_manager::schema_manager::schema::SchemaTrait;
use crate::cell_attachments::comment::{CommentNote as InternalNote, Comments as InternalComments};
use crate::controller::display::BlockSchema;
use crate::controller::display::BlockSchemaRandomEntry;
use crate::controller::display::BlockSchemaType;
use crate::controller::display::{
    BlockCellInfo, BlockDisplayInfo, BlockInfo, CellCoordinate, CellImageInfo, CellPosition,
    ChartDataLabelsInfo, ChartInfo, ChartOfPieSplitInfo, ChartSeriesInfo, DisplayWindow,
    DisplayWindowWithStartPoint, LinkInfo,
};
use crate::errors::Result;
use crate::exclusive::AppendixWithCell;
use crate::formula_manager::Vertex;
use crate::formula_manager::graph::EdgeSet;
use crate::lock::{Locked, locked_write};
use crate::navigator::BlockPlace;
use crate::style_manager::RawStyle;
use crate::{
    CellInfo, ColInfo, Comment, CommentMentionInfo, CommentNote, CommentPerson, MergeCell, RowInfo,
    Style, Value,
};
use crate::{
    Controller, Error,
    connectors::NameFetcher,
    controller::{
        display::{get_default_col_width, get_default_row_height},
        style::StyleConverter,
    },
};
use logisheets_base::PersonId;
use logisheets_base::errors::BasicError;
use logisheets_base::{
    BlockCellId, BlockId, BlockRange, CellId, ColId, DiyCellId, NameId, NormalRange, Range,
    RangeId, RowId, SheetId, StyleId, TextId,
};
use logisheets_parser::unparse;

use super::workbook::CellPositionerDefault;
use super::{CellRefRange, DependentCell, ReproducibleCell, SheetCoordinate, SheetDimension};

/// A dependency-graph range vertex resolved to a concrete rectangle (internal to
/// the dependency-tracking API). `all_rows`/`all_cols` mark whole-column /
/// whole-row references, whose row/col bounds are unbounded.
pub(super) struct ResolvedRect {
    sheet_id: SheetId,
    pub(super) r0: usize,
    pub(super) c0: usize,
    pub(super) r1: usize,
    pub(super) c1: usize,
    pub(super) all_rows: bool,
    pub(super) all_cols: bool,
}

impl ResolvedRect {
    fn intersects(&self, r0: usize, c0: usize, r1: usize, c1: usize) -> bool {
        let rows_ok = self.all_rows || (self.r0 <= r1 && r0 <= self.r1);
        let cols_ok = self.all_cols || (self.c0 <= c1 && c0 <= self.c1);
        rows_ok && cols_ok
    }
}

/// The pure boundary rule behind Ctrl+Arrow, on a single axis.
///
/// - `p0`: current position along the moving axis (row for vertical motion,
///   column for horizontal).
/// - `occupied`: sorted positions on this line that hold a non-empty cell
///   (block-cell values included; ephemeral cells excluded by the caller).
/// - `blocks`: `(lo, hi)` spans of blocks crossing this line.
/// - `forward`: `true` for Down/Right, `false` for Up/Left.
///
/// Returns the target position, or `None` when there is nowhere to go.
/// Asymmetry: going backward (Up/Left) with no data/block ahead falls back to
/// the start edge `0` (cheap and expected); going forward (Down/Right) returns
/// `None` so the caller can hint instead of jumping to the far end of the sheet.
///
/// Rules, going forward (backward is the mirror):
///   1. Inside a block but not at its far edge → jump to that edge.
///   2. The immediately adjacent cell enters a block → jump through to the
///      block's far edge.
///   3. On data with data right after it → run to the last cell of that
///      stretch of data (Excel's Ctrl+Arrow inside a filled range).
///   4. Otherwise stop at the next non-empty data cell.
/// Rules 3 and 4 still stop short at the cell just before a block ahead
/// (when a gap precedes it), whichever comes first.
fn boundary_1d(
    p0: usize,
    occupied: &BTreeSet<usize>,
    blocks: &[(usize, usize)],
    forward: bool,
) -> Option<usize> {
    let in_block = |p: usize| blocks.iter().find(|(lo, hi)| *lo <= p && p <= *hi).copied();

    if forward {
        if let Some((_, hi)) = in_block(p0) {
            if p0 < hi {
                return Some(hi);
            }
        }
        if let Some((_, hi)) = in_block(p0 + 1) {
            return Some(hi);
        }
        let mut best: Option<usize> = None;
        for (lo, _hi) in blocks {
            if *lo > p0 + 1 {
                let cand = lo - 1;
                best = Some(best.map_or(cand, |b| b.min(cand)));
            }
        }
        let data = if occupied.contains(&p0) && occupied.contains(&(p0 + 1)) {
            let mut end = p0 + 1;
            while occupied.contains(&(end + 1)) {
                end += 1;
            }
            Some(end)
        } else {
            occupied.range(p0 + 1..).next().copied()
        };
        if let Some(d) = data {
            best = Some(best.map_or(d, |b| b.min(d)));
        }
        best
    } else {
        if let Some((lo, _)) = in_block(p0) {
            if p0 > lo {
                return Some(lo);
            }
        }
        if p0 > 0 {
            if let Some((lo, _)) = in_block(p0 - 1) {
                return Some(lo);
            }
        }
        let mut best: Option<usize> = None;
        for (_lo, hi) in blocks {
            if *hi + 1 < p0 {
                let cand = hi + 1;
                best = Some(best.map_or(cand, |b| b.max(cand)));
            }
        }
        if p0 > 0 {
            let data = if occupied.contains(&p0) && occupied.contains(&(p0 - 1)) {
                let mut start = p0 - 1;
                while start > 0 && occupied.contains(&(start - 1)) {
                    start -= 1;
                }
                Some(start)
            } else {
                occupied.range(..p0).next_back().copied()
            };
            if let Some(d) = data {
                best = Some(best.map_or(d, |b| b.max(d)));
            }
        }
        // Backward (Up/Left) falls back to the start edge (0): reaching the
        // top/left is cheap and expected, unlike walking to the far end. The
        // forward branch deliberately returns None instead, so Down/Right
        // hints rather than jumping to the bottom/right of the whole sheet.
        best.or(if p0 > 0 { Some(0) } else { None })
    }
}

/// A read-only view of one sheet, borrowed from a [`crate::Workbook`].
///
/// Rows and columns are 0-based. Position queries (`get_cell_position`,
/// display windows) return [`CellPosition`] offsets — points on the y axis,
/// character-width units on the x axis — and share a per-sheet offset cache
/// (`positioner`) with the workbook.
pub struct Worksheet<'a> {
    pub(crate) sheet_id: SheetId,
    pub(crate) controller: &'a Controller,
    pub(crate) positioner: Locked<CellPositionerDefault>,
    /// The rows filters hide, worked out on first use. A `Worksheet` borrows
    /// the workbook, so nothing can move them while it lives.
    pub(crate) filtered_rows: std::sync::OnceLock<HashSet<usize>>,
}

impl<'a> Worksheet<'a> {
    /// This sheet as the caller names it, for error context. The engine
    /// addresses sheets by id; nobody outside it does.
    pub fn describe(&self) -> String {
        let name = self
            .controller
            .status
            .sheet_id_manager
            .get_string(&self.sheet_id);
        let idx = self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_idx(&self.sheet_id);
        match (name, idx) {
            (Some(name), Some(idx)) => format!("sheet {name:?} (sheet index {idx})"),
            (Some(name), None) => format!("sheet {name:?}"),
            (None, Some(idx)) => format!("sheet index {idx}"),
            (None, None) => format!("sheet id {}", self.sheet_id),
        }
    }

    /// One cell of this sheet as the caller names it.
    pub fn describe_cell(&self, row: usize, col: usize) -> String {
        format!(
            "{} of {}",
            logisheets_base::a1_notation(row, col),
            self.describe()
        )
    }

    /// A cell's computed value by stable id; a cell with nothing stored reads
    /// as `Value::Empty`, never an error.
    pub fn get_value_by_id(&self, cell_id: &CellId) -> Result<Value> {
        if let Some(cell) = self
            .controller
            .status
            .container
            .get_cell(self.sheet_id, &cell_id)
        {
            let value = &cell.value;
            let v = match value {
                logisheets_base::CellValue::Blank => Value::Empty,
                logisheets_base::CellValue::Boolean(b) => Value::Bool(*b),
                logisheets_base::CellValue::Error(e) => Value::Error(e.to_string()),
                logisheets_base::CellValue::String(s) => {
                    let text = self.controller.status.text_id_manager.get_string(s);
                    match text {
                        Some(r) => Value::Str(r),
                        None => Value::Str(String::from("")),
                    }
                }
                logisheets_base::CellValue::Number(n) => Value::Number(*n),
                // Inline strings are text like any other; rendering them as
                // Empty hid every label in a workbook written without a
                // shared-string table.
                logisheets_base::CellValue::InlineStr(rst) => Value::Str(rst.plain_text()),
                logisheets_base::CellValue::FormulaStr(s) => Value::Str(s.to_string()),
            };
            Ok(v)
        } else {
            Ok(Value::Empty)
        }
    }

    /// A cell's computed value, unformatted. Empty cells read as `Value::Empty`.
    pub fn get_value(&self, row: usize, col: usize) -> Result<Value> {
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&self.sheet_id, row, col)?;
        self.get_value_by_id(&cell_id)
    }

    pub(crate) fn get_formula_by_id(&self, cell_id: &CellId) -> Result<String> {
        self.get_formula_with_shift_by_id(cell_id, unparse::CellShift::ZERO)
    }

    /// Whether `cell_id` carries a formula on this sheet.
    pub(crate) fn has_formula(&self, cell_id: &CellId) -> bool {
        self.controller
            .status
            .formula_manager
            .formulas
            .contains_key(&(self.sheet_id, *cell_id))
    }

    pub(super) fn sheet_id(&self) -> SheetId {
        self.sheet_id
    }

    /// Whether the cell's formula is its block field's, not its own.
    pub(super) fn is_computed(&self, cell_id: &CellId) -> bool {
        let CellId::BlockCell(cell) = cell_id else {
            return false;
        };
        let status = &self.controller.status;
        let analysis =
            crate::connectors::analysis_of(&status.navigator, self.sheet_id, cell.block_id);
        status
            .block_schema_manager
            .formula_for_block_cell(self.sheet_id, cell, analysis)
            .is_some()
    }

    /// Unparse the formula at `cell_id`, shifting every relative reference
    /// by `shift`. Returns an empty string when the cell has no formula.
    /// This is the primitive behind autofill's reference translation.
    pub(crate) fn get_formula_with_shift_by_id(
        &self,
        cell_id: &CellId,
        shift: unparse::CellShift,
    ) -> Result<String> {
        if let Some(node) = self
            .controller
            .status
            .formula_manager
            .formulas
            .get(&(self.sheet_id, *cell_id))
        {
            let mut name_fetcher = NameFetcher {
                func_manager: &self.controller.status.func_id_manager,
                sheet_id_manager: &self.controller.status.sheet_id_manager,
                external_links_manager: &self.controller.status.external_links_manager,
                text_id_manager: &self.controller.status.text_id_manager,
                name_id_manager: &self.controller.status.name_id_manager,
                navigator: &self.controller.status.navigator,
                range_manager: &self.controller.status.range_manager,
                cube_manager: &self.controller.status.cube_manager,
                ext_ref_manager: &self.controller.status.ext_ref_manager,
                block_schema_manager: &self.controller.status.block_schema_manager,
            };
            let f = unparse::unparse_with_shift(node, &mut name_fetcher, self.sheet_id, shift)?;
            Ok(f)
        } else {
            Ok(String::from(""))
        }
    }

    /// The cell's formula rendered from its AST, WITHOUT the leading `=`
    /// (normalised, so not necessarily as typed); `""` when there is none.
    pub fn get_formula(&self, row: usize, col: usize) -> Result<String> {
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&self.sheet_id, row, col)?;
        self.get_formula_by_id(&cell_id)
    }

    /// Current position of a cell id. Mind the axes: the result's `x` is the
    /// column and `y` the row. Errors for ephemeral or deleted cells.
    pub fn get_cell_coordinate_by_id(&self, cell_id: &CellId) -> Result<CellCoordinate> {
        let coordinate = self
            .controller
            .status
            .navigator
            .fetch_cell_idx(&self.sheet_id, cell_id)?;
        Ok(CellCoordinate {
            x: coordinate.1,
            y: coordinate.0,
        })
    }

    /// Everything about a cell (value, formula, style, block, shadows) by id.
    pub fn get_cell_info_by_cell_id(&self, cell_id: &CellId) -> Result<CellInfo> {
        let block_id = if let CellId::BlockCell(b) = cell_id {
            Some(b.block_id)
        } else {
            None
        };
        let diy_cell_id = match cell_id {
            CellId::NormalCell(_) => None,
            CellId::BlockCell(block_cell_id) => self
                .controller
                .status
                .exclusive_manager
                .diy_cell_manager
                .get_diy_cell_id(self.sheet_id, block_cell_id),
            CellId::EphemeralCell(_) => None,
        };
        if diy_cell_id.is_some() {
            return Ok(CellInfo {
                value: Value::default(),
                formula: String::from(""),
                style: self.get_style_by_id(cell_id)?,
                block_id: None,
                diy_cell_id,
                validation_shadow: None,
                conditional_format: None,
                is_hyperlink: false,
            });
        }
        let formula = self.get_formula_by_id(cell_id)?;
        let value = self.get_value_by_id(cell_id)?;
        let style = self.get_style_by_id(cell_id)?;
        Ok(CellInfo {
            value,
            formula,
            style,
            block_id,
            diy_cell_id,
            validation_shadow: self.get_validation_shadow(cell_id),
            conditional_format: self.get_conditional_format(cell_id),
            is_hyperlink: super::hyperlink::is_hyperlink(self.controller, self.sheet_id, cell_id),
        })
    }

    /// The conditional formatting in effect for `cell_id`: decode the match
    /// bitmask from the cell's `ConditionalFormat` shadow, merge the matching
    /// rules' dxfs onto the cell's own style in priority order, and pick up the
    /// scale shadow for a colour scale / data bar.
    ///
    /// `None` when the sheet has no rules covering the cell, or when no rule
    /// currently matches and no scale applies — the caller then just renders
    /// `CellInfo::style`.
    /// Every conditional-formatting rule on this sheet, in `priority` order —
    /// the order Excel applies them, and the order a rule-manager dialog lists
    /// them in.
    ///
    /// `spec` round-trips: hand it back in an `UpdateConditionalFormattingRule`
    /// to edit the rule in place.
    pub fn get_conditional_formatting_rules(&self) -> Vec<crate::CfRuleInfo> {
        use crate::conditional_formatting_manager::resolve::ranges_to_sqref;
        use crate::conditional_formatting_manager::spec::rule_to_spec;

        let status = &self.controller.status;
        let Some(blocks) = status
            .conditional_formatting_manager
            .get_sheet(self.sheet_id)
        else {
            return Vec::new();
        };
        let dxfs = &status.style_manager.dxf_manager;
        let mut out: Vec<crate::CfRuleInfo> = blocks
            .iter()
            .flat_map(|block| {
                let range = ranges_to_sqref(&status.navigator, self.sheet_id, &block.ranges);
                block.rules.iter().map(move |r| crate::CfRuleInfo {
                    rule_id: r.id,
                    range: range.clone(),
                    priority: r.rule.priority,
                    spec: rule_to_spec(&r.rule, dxfs),
                    preview: r.rule.dxf_id.and_then(|id| dxfs.get(id)).map(|dxf| {
                        let converter = StyleConverter {
                            theme_manager: &self.controller.settings.theme,
                        };
                        let base = status.style_manager.get_style(0);
                        converter
                            .convert_style(crate::style_manager::dxf_manager::apply_dxf(base, dxf))
                    }),
                })
            })
            .collect();
        out.sort_by_key(|r| r.priority);
        out
    }

    fn get_conditional_format(&self, cell_id: &CellId) -> Option<crate::ConditionalFormat> {
        use crate::conditional_formatting_manager::query::{
            color_scale_at, data_bar_at, icon_at, matched_rules, rules_for_cell,
        };
        use crate::sid_assigner::ShadowKind;
        use logisheets_workbook::prelude::{CtFill, CtPatternFill, StCfType, StPatternType};

        let status = &self.controller.status;
        if status.conditional_formatting_manager.is_empty() {
            return None;
        }
        let (row, col) = status
            .navigator
            .fetch_cell_idx(&self.sheet_id, cell_id)
            .ok()?;
        let applicable = rules_for_cell(
            &status.conditional_formatting_manager,
            &status.navigator,
            self.sheet_id,
            row,
            col,
        );
        if applicable.is_empty() {
            return None;
        }

        let shadow_number = |kind: ShadowKind| -> Option<f64> {
            let sid = self
                .controller
                .sid_assigner
                .find_shadow_id(self.sheet_id, *cell_id, kind)?;
            match self.get_value_by_id(&CellId::EphemeralCell(sid)).ok()? {
                Value::Number(n) => Some(n),
                _ => None,
            }
        };

        let mask = shadow_number(ShadowKind::ConditionalFormat).unwrap_or(0.0);
        let matched = matched_rules(&applicable, mask);
        let scale = shadow_number(ShadowKind::ConditionalFormatScale);
        if matched.is_empty() && scale.is_none() {
            return None;
        }

        let mut raw = self.get_raw_style_by_id(cell_id).ok()?;
        for m in &matched {
            // A rule with no dxf (a pure data bar, say) changes no properties.
            if let Some(dxf_id) = m.rule.dxf_id {
                if let Some(dxf) = status.style_manager.dxf_manager.get(dxf_id) {
                    raw = crate::style_manager::dxf_manager::apply_dxf(raw, dxf);
                }
            }
        }

        // The visual rule that owns `scale` is the highest-priority one, which
        // is how `shadow_formulas` chose which rule to compute the scale for.
        let visual = applicable.iter().find(|a| {
            matches!(
                a.rule.ty,
                StCfType::ColorScale | StCfType::DataBar | StCfType::IconSet
            )
        });
        let mut data_bar = None;
        let mut icon = None;
        if let (Some(v), Some(scale)) = (visual, scale) {
            match v.rule.ty {
                // A colour scale is just a fill, so resolve it here and let it
                // ride along in `style` — the caller draws nothing extra.
                StCfType::ColorScale => {
                    if let Some(c) = color_scale_at(v.rule, scale) {
                        raw.fill = CtFill::PatternFill(CtPatternFill {
                            fg_color: Some(c),
                            bg_color: None,
                            pattern_type: Some(StPatternType::Solid),
                        });
                    }
                }
                StCfType::DataBar => {
                    data_bar = data_bar_at(v.rule, scale).map(|(color, fraction, show_value)| {
                        crate::CfDataBar {
                            color: StyleConverter {
                                theme_manager: &self.controller.settings.theme,
                            }
                            .convert_color_pub(color),
                            fraction,
                            show_value,
                        }
                    });
                }
                StCfType::IconSet => {
                    icon = icon_at(v.rule, scale).map(|(set, index, count, show_value)| {
                        crate::CfIcon {
                            set,
                            index,
                            count,
                            show_value,
                        }
                    });
                }
                _ => {}
            }
        }

        let style_converter = StyleConverter {
            theme_manager: &self.controller.settings.theme,
        };
        Some(crate::ConditionalFormat {
            style: style_converter.convert_style(raw),
            scale,
            data_bar,
            icon,
        })
    }

    /// The value of the `Validation` shadow for this cell, if one has been
    /// materialized (only non-empty cells covered by a data-validation rule get
    /// one). The value is the rule's boolean result — `false` means invalid.
    fn get_validation_shadow(&self, cell_id: &CellId) -> Option<Value> {
        let shadow_id = self.controller.sid_assigner.find_shadow_id(
            self.sheet_id,
            *cell_id,
            crate::sid_assigner::ShadowKind::Validation,
        )?;
        self.get_value_by_id(&CellId::EphemeralCell(shadow_id)).ok()
    }

    /// Everything about the cell at a position.
    pub fn get_cell_info(&self, row: usize, col: usize) -> Result<CellInfo> {
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&self.sheet_id, row, col)?;
        self.get_cell_info_by_cell_id(&cell_id)
    }

    /// All images placed in this sheet's cells, each resolved to its current
    /// `(row, col)` position with the bytes base64-encoded for transport.
    /// Images whose anchor cell no longer exists are skipped.
    pub fn get_cell_images(&self) -> Vec<CellImageInfo> {
        let mut result = self
            .controller
            .status
            .image_manager
            .images_of_sheet(self.sheet_id)
            .into_iter()
            .filter_map(|(cell_id, img)| {
                let (row, col) = self
                    .controller
                    .status
                    .navigator
                    .fetch_cell_idx(&self.sheet_id, &cell_id)
                    .ok()?;
                Some(CellImageInfo {
                    row,
                    col,
                    id: img.id,
                    format: img.format,
                    data: crate::image_manager::base64::encode(&img.data),
                })
            })
            .collect::<Vec<_>>();
        result.sort_by_key(|c| (c.row, c.col));
        result
    }

    /// Resolve an authored series color to an RGB/ARGB hex. Direct RGB passes
    /// through; scheme colors (accent1..6, tx/bg/dk/lt, hyperlink) map to the
    /// workbook theme. Returns `None` when unknown or there is no theme.
    fn resolve_series_color(
        &self,
        color: &logisheets_workbook::prelude::SeriesColor,
    ) -> Option<String> {
        use logisheets_workbook::prelude::SeriesColor;
        match color {
            SeriesColor::Srgb(hex) => Some(hex.clone()),
            SeriesColor::Scheme(name) => {
                let idx = match name.as_str() {
                    "dk1" | "tx1" => 0,
                    "lt1" | "bg1" => 1,
                    "dk2" | "tx2" => 2,
                    "lt2" | "bg2" => 3,
                    "accent1" => 4,
                    "accent2" => 5,
                    "accent3" => 6,
                    "accent4" => 7,
                    "accent5" => 8,
                    "accent6" => 9,
                    "hlink" => 10,
                    "folHlink" => 11,
                    _ => return None,
                };
                let c = self.controller.settings.theme.get_color(idx);
                if c.is_empty() { None } else { Some(c) }
            }
        }
    }

    /// Resolve a chart series reference (e.g. `Sheet1!$B$2:$E$2`) to its
    /// current numeric values, row-major. Non-numeric / empty cells become
    /// `None`. Returns `None` if the reference can't be parsed or its sheet
    /// can't be found (the caller then keeps the cached values).
    fn resolve_series_values(&self, val_ref: &str) -> Option<Vec<Option<f64>>> {
        let (sheet_name, sr, sc, er, ec) = Self::parse_a1_range(val_ref)?;
        let sheet_id = match sheet_name {
            Some(name) => *self.controller.status.sheet_id_manager.get_id(&name)?,
            None => self.sheet_id,
        };
        let mut out = Vec::new();
        for row in sr..=er {
            for col in sc..=ec {
                let v = self
                    .controller
                    .status
                    .navigator
                    .fetch_cell_id(&sheet_id, row, col)
                    .ok()
                    .and_then(|cid| self.controller.status.container.get_cell(sheet_id, &cid))
                    .and_then(|cell| match &cell.value {
                        logisheets_base::CellValue::Number(n) => Some(*n),
                        _ => None,
                    });
                out.push(v);
            }
        }
        Some(out)
    }

    /// A chartEx chart reduced to what is plotted, from its cells as they are
    /// now. `None` for a kind this build does not draw (a filled map), which
    /// the host shows as a placeholder.
    fn chart_ex_info(
        &self,
        data: &logisheets_workbook::prelude::ChartExData,
        ranges: &[Vec<Option<crate::chart_manager::ChartRange>>],
    ) -> Option<crate::controller::display::ChartExInfo> {
        use crate::chart_manager::chart_ex as stats;
        use crate::controller::display::{ChartExBox, ChartExBoxSeries, ChartExInfo, ChartExNode};
        use logisheets_workbook::prelude::ChartExSeries;

        let nav = &self.controller.status.navigator;
        let sheets = &self.controller.status.sheet_id_manager;
        // Where dimension `ty` of series `si` reads from now: the cells it
        // was bound to, or the file's text for a corner that is gone.
        let dim_ref = |si: usize, ty: &[&str]| -> Option<(usize, Option<String>)> {
            let s = data.series.get(si)?;
            let di = s.dims.iter().position(|d| ty.contains(&d.ty.as_str()))?;
            let live = ranges
                .get(si)
                .and_then(|r| r.get(di))
                .and_then(|r| r.as_ref())
                .and_then(|r| r.to_a1(nav, sheets));
            Some((di, live.or_else(|| s.dims[di].formula.clone())))
        };
        let numbers = |si: usize| -> (Vec<Option<f64>>, Option<String>) {
            let Some((di, r)) = dim_ref(si, &["val", "size"]) else {
                return (Vec::new(), None);
            };
            let dim = &data.series[si].dims[di];
            let values = r
                .as_deref()
                .and_then(|r| self.resolve_series_values(r))
                .unwrap_or_else(|| dim.cached_numbers());
            let fmt = r
                .as_deref()
                .and_then(|r| self.resolve_ref_num_fmt(r))
                .or_else(|| dim.format_code.clone())
                .filter(|f| !f.eq_ignore_ascii_case("general"));
            (values, fmt)
        };
        // One label path per point, outermost level first. A range several
        // columns wide is a hierarchy with its outermost level on the left;
        // the cache lists levels innermost first.
        let paths = |si: usize| -> Vec<Vec<String>> {
            let Some((di, r)) = dim_ref(si, &["cat"]) else {
                return Vec::new();
            };
            if let Some(cols) = r.as_deref().and_then(|r| self.resolve_label_columns(r)) {
                let n = cols.first().map(|c| c.len()).unwrap_or(0);
                return (0..n)
                    .map(|i| cols.iter().map(|c| c[i].clone()).collect())
                    .collect();
            }
            let levels = &data.series[si].dims[di].levels;
            let n = levels.iter().map(|l| l.len()).max().unwrap_or(0);
            (0..n)
                .map(|i| {
                    levels
                        .iter()
                        .rev()
                        .map(|l| l.get(i).cloned().flatten().unwrap_or_default())
                        .collect()
                })
                .collect()
        };
        let labels = |si: usize| -> Vec<String> {
            paths(si)
                .into_iter()
                .map(|p| {
                    p.into_iter()
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join(" / ")
                })
                .collect()
        };
        let present = |v: &[Option<f64>]| -> Vec<f64> { v.iter().flatten().copied().collect() };
        let fmt_values = |fmt: &Option<String>, v: &[f64]| -> Vec<String> {
            v.iter().map(|n| format_with(fmt.as_deref(), *n)).collect()
        };

        let visible: Vec<(usize, &ChartExSeries)> = data
            .series
            .iter()
            .enumerate()
            .filter(|(_, s)| !s.hidden && s.layout != "paretoLine")
            .collect();
        let (si, first) = *visible.first()?;
        let mut info = ChartExInfo {
            kind: String::new(),
            title: data.title.clone(),
            series_name: first.name.clone(),
            categories: Vec::new(),
            values: Vec::new(),
            formatted_values: Vec::new(),
            subtotals: Vec::new(),
            cumulative_percent: Vec::new(),
            nodes: Vec::new(),
            box_series: Vec::new(),
            show_mean: first.show_mean,
            show_outliers: first.show_outliers,
            num_fmt: None,
            cat_ref: dim_ref(si, &["cat"]).and_then(|(_, r)| r),
            val_ref: dim_ref(si, &["val", "size"]).and_then(|(_, r)| r),
            bin_mode: None,
            bin_value: None,
            quartile_method: None,
        };
        match first.layout.as_str() {
            "treemap" | "sunburst" => {
                let (sizes, fmt) = numbers(si);
                info.kind = first.layout.clone();
                info.num_fmt = fmt;
                info.nodes = stats::tree(&paths(si), &sizes)
                    .into_iter()
                    .map(|n| ChartExNode {
                        name: n.name,
                        value: n.value,
                        parent: n.parent.map(|p| p as u32),
                    })
                    .collect();
            }
            "funnel" | "waterfall" => {
                let (values, fmt) = numbers(si);
                let values: Vec<f64> = values.iter().map(|v| v.unwrap_or(0.0)).collect();
                let mut cats = labels(si);
                cats.resize(values.len(), String::new());
                info.kind = first.layout.clone();
                info.formatted_values = fmt_values(&fmt, &values);
                info.categories = cats;
                info.values = values;
                info.num_fmt = fmt;
                if first.layout == "waterfall" {
                    info.subtotals = first.subtotals.clone();
                }
            }
            "boxWhisker" => {
                info.kind = "boxWhisker".to_string();
                info.quartile_method = Some(
                    if first.quartile_inclusive {
                        "inclusive"
                    } else {
                        "exclusive"
                    }
                    .to_string(),
                );
                for (si, s) in visible.iter().filter(|(_, s)| s.layout == "boxWhisker") {
                    let (values, fmt) = numbers(*si);
                    info.num_fmt = info.num_fmt.take().or(fmt);
                    let cats = labels(*si);
                    // Group by category in first-seen order; without a
                    // category range every value is one box.
                    let mut groups: Vec<(String, Vec<f64>)> = Vec::new();
                    for (i, v) in values.iter().enumerate() {
                        let Some(v) = v else { continue };
                        let c = cats.get(i).cloned().unwrap_or_default();
                        match groups.iter_mut().find(|g| g.0 == c) {
                            Some(g) => g.1.push(*v),
                            None => groups.push((c, vec![*v])),
                        }
                    }
                    let boxes = groups
                        .into_iter()
                        .filter_map(|(category, vs)| {
                            let b = stats::box_stats(&vs, s.quartile_inclusive)?;
                            Some(ChartExBox {
                                category,
                                min: b.min,
                                q1: b.q1,
                                median: b.median,
                                q3: b.q3,
                                max: b.max,
                                mean: b.mean,
                                outliers: b.outliers,
                            })
                        })
                        .collect();
                    info.box_series.push(ChartExBoxSeries {
                        name: s.name.clone(),
                        boxes,
                    });
                }
            }
            "clusteredColumn" => {
                let (values, fmt) = numbers(si);
                if !first.aggregation {
                    let b = first.binning.clone().unwrap_or_default();
                    (info.bin_mode, info.bin_value) = match (b.bin_count, b.bin_size) {
                        (Some(c), _) => (Some("count".to_string()), Some(c as f64)),
                        (None, Some(w)) => (Some("size".to_string()), Some(w)),
                        (None, None) => (Some("auto".to_string()), None),
                    };
                }
                let (cats, vals) = if first.aggregation {
                    let names = labels(si);
                    let pairs: Vec<(String, f64)> = values
                        .iter()
                        .enumerate()
                        .filter_map(|(i, v)| {
                            Some((names.get(i).cloned().unwrap_or_default(), (*v)?))
                        })
                        .collect();
                    let (n, v): (Vec<String>, Vec<f64>) = pairs.into_iter().unzip();
                    stats::aggregate(&n, &v)
                } else {
                    // Bin edges read like the data, but an automatic width is
                    // an arbitrary real: two decimals, not seventeen.
                    let edge = |n: f64| match &fmt {
                        Some(f) => format_with(Some(f), n),
                        None => ssf_rs::jsnum::to_string_js((n * 100.0).round() / 100.0),
                    };
                    let bins = stats::histogram(&present(&values), first.binning.as_ref(), edge);
                    (bins.labels, bins.counts)
                };
                let is_pareto = data
                    .series
                    .iter()
                    .any(|s| s.layout == "paretoLine" && s.owner == Some(si as u32));
                // A histogram's values are counts; an aggregation's are the
                // source's own unit.
                let value_fmt = if first.aggregation { fmt.clone() } else { None };
                if is_pareto {
                    let (c, v, cum) = stats::pareto(cats, vals);
                    info.kind = "pareto".to_string();
                    info.categories = c;
                    info.values = v;
                    info.cumulative_percent = cum;
                } else {
                    info.kind = "histogram".to_string();
                    info.categories = cats;
                    info.values = vals;
                }
                info.formatted_values = fmt_values(&value_fmt, &info.values);
                info.num_fmt = value_fmt;
            }
            _ => return None,
        }
        Some(info)
    }

    /// A range's cells as labels, one list per column, left to right.
    fn resolve_label_columns(&self, r: &str) -> Option<Vec<Vec<String>>> {
        let (sheet_name, sr, sc, er, ec) = Self::parse_a1_range(r)?;
        let sheet_id = self.ref_sheet_id(sheet_name.as_deref())?;
        let cols: Vec<Vec<String>> = (sc..=ec)
            .map(|col| {
                (sr..=er)
                    .map(|row| self.cell_label(sheet_id, row, col))
                    .collect()
            })
            .collect();
        if cols.iter().flatten().all(|l| l.is_empty()) {
            return None;
        }
        Some(cols)
    }

    /// Resolve a category reference to the labels the sheet displays — numbers
    /// go through their cell's number format, so a date axis reads as dates.
    /// Returns `None` when the reference is unusable or resolves to nothing but
    /// blanks, so the caller can keep the labels cached in the file.
    fn resolve_category_labels(&self, cat_ref: &str) -> Option<Vec<String>> {
        let (sheet_name, sr, sc, er, ec) = Self::parse_a1_range(cat_ref)?;
        let sheet_id = self.ref_sheet_id(sheet_name.as_deref())?;
        let mut out = Vec::new();
        for row in sr..=er {
            for col in sc..=ec {
                out.push(self.cell_label(sheet_id, row, col));
            }
        }
        if out.iter().all(|l| l.is_empty()) {
            return None;
        }
        Some(out)
    }

    /// The number format of a reference's first cell. This is Excel's "linked
    /// to source" behavior for value labels and axis ticks. `None` for General
    /// or an unresolvable reference.
    fn resolve_ref_num_fmt(&self, val_ref: &str) -> Option<String> {
        let (sheet_name, sr, sc, _, _) = Self::parse_a1_range(val_ref)?;
        let sheet_id = self.ref_sheet_id(sheet_name.as_deref())?;
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&sheet_id, sr, sc)
            .ok()?;
        let cell = self
            .controller
            .status
            .container
            .get_cell(sheet_id, &cell_id)?;
        let fmt = self
            .controller
            .status
            .style_manager
            .get_style(cell.style)
            .formatter;
        if fmt.is_empty() || fmt.eq_ignore_ascii_case("general") {
            None
        } else {
            Some(fmt)
        }
    }

    /// The sheet a chart reference points at: the named one, or this sheet
    /// when the reference carries no sheet name.
    fn ref_sheet_id(&self, sheet_name: Option<&str>) -> Option<SheetId> {
        match sheet_name {
            Some(name) => self
                .controller
                .status
                .sheet_id_manager
                .get_id(name)
                .copied(),
            None => Some(self.sheet_id),
        }
    }

    /// A cell rendered as chart-label text: numbers through their own number
    /// format, everything else as its plain text. Missing cells are empty.
    fn cell_label(&self, sheet_id: SheetId, row: usize, col: usize) -> String {
        let cell = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&sheet_id, row, col)
            .ok()
            .and_then(|cid| self.controller.status.container.get_cell(sheet_id, &cid));
        let Some(cell) = cell else {
            return String::new();
        };
        match &cell.value {
            logisheets_base::CellValue::Blank => String::new(),
            logisheets_base::CellValue::Boolean(b) => if *b { "TRUE" } else { "FALSE" }.to_string(),
            logisheets_base::CellValue::Error(e) => e.to_string(),
            logisheets_base::CellValue::String(t) => self
                .controller
                .status
                .text_id_manager
                .get_string(t)
                .unwrap_or_default(),
            logisheets_base::CellValue::InlineStr(rst) => rst.plain_text(),
            logisheets_base::CellValue::FormulaStr(t) => t.as_ref().clone(),
            logisheets_base::CellValue::Number(n) => {
                let fmt = self
                    .controller
                    .status
                    .style_manager
                    .get_style(cell.style)
                    .formatter;
                format_with(Some(fmt.as_str()), *n)
            }
        }
    }

    /// Parse an A1 reference `[Sheet!]$C$R[:$C$R]` into
    /// `(sheet, start_row, start_col, end_row, end_col)` (0-based, normalized).
    fn parse_a1_range(s: &str) -> Option<(Option<String>, usize, usize, usize, usize)> {
        let (sheet, range) = match s.rfind('!') {
            Some(i) => {
                let mut name = s[..i].to_string();
                if name.len() >= 2 && name.starts_with('\'') && name.ends_with('\'') {
                    name = name[1..name.len() - 1].replace("''", "'");
                }
                (Some(name), &s[i + 1..])
            }
            None => (None, s),
        };
        let (start, end) = match range.split_once(':') {
            Some((a, b)) => (a, b),
            None => (range, range),
        };
        let (c1, r1) = Self::parse_a1_cell(start)?;
        let (c2, r2) = Self::parse_a1_cell(end)?;
        Some((sheet, r1.min(r2), c1.min(c2), r1.max(r2), c1.max(c2)))
    }

    /// Parse a single A1 cell like `$B$2` into `(col, row)`, 0-based.
    fn parse_a1_cell(s: &str) -> Option<(usize, usize)> {
        let s = s.replace('$', "");
        let bytes = s.as_bytes();
        let mut i = 0;
        let mut col = 0usize;
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            col = col * 26 + ((bytes[i].to_ascii_uppercase() - b'A') as usize + 1);
            i += 1;
        }
        if i == 0 || i >= bytes.len() {
            return None;
        }
        let row: usize = s[i..].parse().ok()?;
        if col == 0 || row == 0 {
            return None;
        }
        Some((col - 1, row - 1))
    }

    /// All charts anchored on this sheet, each resolved to its current from/to
    /// cell positions. Charts whose anchor cells no longer exist are skipped.
    /// `data` (type, series, cached values) comes from the chart's parsed
    /// OOXML; the frontend re-reads live values from the source ranges.
    pub fn get_charts(&self) -> Vec<ChartInfo> {
        use logisheets_workbook::prelude::{ChartSeries, ChartType, LegendPos};

        let chart_type_str = |t: &ChartType| -> String {
            match t {
                ChartType::Col => "col",
                ChartType::Bar => "bar",
                ChartType::Line => "line",
                ChartType::Area => "area",
                ChartType::Pie => "pie",
                ChartType::Doughnut => "doughnut",
                ChartType::Scatter => "scatter",
                ChartType::Radar => "radar",
                ChartType::Bubble => "bubble",
                ChartType::Stock => "stock",
                ChartType::OfPie => "ofPie",
                ChartType::BarOfPie => "barOfPie",
                ChartType::Surface => "surface",
                ChartType::Surface3d => "surface3d",
                ChartType::Col3d => "col3d",
                ChartType::Bar3d => "bar3d",
                ChartType::Line3d => "line3d",
                ChartType::Area3d => "area3d",
                ChartType::Pie3d => "pie3d",
            }
            .to_string()
        };
        let legend_pos_str = |p: &LegendPos| -> String {
            match p {
                LegendPos::Top => "top",
                LegendPos::Bottom => "bottom",
                LegendPos::Left => "left",
                LegendPos::Right => "right",
            }
            .to_string()
        };

        let nav = &self.controller.status.navigator;
        self.controller
            .status
            .chart_manager
            .charts_of_sheet(self.sheet_id)
            .filter_map(|chart| {
                let (from_row, from_col) =
                    nav.fetch_cell_idx(&self.sheet_id, &chart.from.cell).ok()?;
                // A size-anchored chart has no second cell; report the `from`
                // cell again and hand the size over separately rather than
                // inventing a corner.
                let (to_row, to_col, to_col_off, to_row_off, ext_cx, ext_cy) = match &chart.extent {
                    crate::chart_manager::ChartExtent::ToCell(m) => {
                        let (r, c) = nav.fetch_cell_idx(&self.sheet_id, &m.cell).ok()?;
                        (r, c, m.col_off, m.row_off, None, None)
                    }
                    crate::chart_manager::ChartExtent::Size { cx, cy } => {
                        (from_row, from_col, 0, 0, Some(*cx), Some(*cy))
                    }
                };
                let d = &chart.data;
                // A chart bound to a block reads the block as it is *now*: the
                // refs stored in `data` are only the last resolution, so a
                // record appended to the block is plotted without the chart
                // having been touched.
                let live = chart.source.as_ref().and_then(|src| {
                    let name = self
                        .controller
                        .status
                        .sheet_id_manager
                        .get_string(&self.sheet_id)?;
                    crate::chart_manager::resolve_block_refs(
                        nav,
                        &self.controller.status.block_schema_manager,
                        self.sheet_id,
                        &name,
                        src,
                    )
                });
                // Where a range is NOW, from the cells it was bound to. The
                // A1 text in `data` is only what the file last said, so it is
                // the fallback for a corner that has since been deleted.
                let sheets = &self.controller.status.sheet_id_manager;
                let live_ref = |r: &Option<crate::chart_manager::ChartRange>| {
                    r.as_ref().and_then(|r| r.to_a1(nav, sheets))
                };
                // What to draw and where each series reads from. A bound chart
                // takes both from the block; the stored series then contribute
                // only their look.
                let planned: Vec<(Option<String>, Option<String>, Option<&ChartSeries>)> =
                    match &live {
                        Some(l) => l
                            .series
                            .iter()
                            .enumerate()
                            .map(|(i, (name, r))| {
                                (Some(name.clone()), Some(r.clone()), d.series.get(i))
                            })
                            .collect(),
                        None => d
                            .series
                            .iter()
                            .enumerate()
                            .map(|(i, s)| {
                                let val = chart
                                    .refs
                                    .series_at(i)
                                    .and_then(|r| live_ref(&r.val))
                                    .or_else(|| s.val_ref.clone());
                                (s.name.clone(), val, Some(s))
                            })
                            .collect(),
                    };
                let cat_ref = match &live {
                    Some(l) => l.cat_ref.clone(),
                    None => live_ref(&chart.refs.cat).or_else(|| d.cat_ref.clone()),
                };
                Some(ChartInfo {
                    chart_id: chart.id.clone(),
                    from_row,
                    from_col,
                    from_col_off: chart.from.col_off,
                    from_row_off: chart.from.row_off,
                    to_row,
                    to_col,
                    to_col_off,
                    to_row_off,
                    ext_cx,
                    ext_cy,
                    chart_type: chart_type_str(&d.chart_type),
                    stacked: d.stacked,
                    title: d.title.clone(),
                    legend_pos: d.legend_pos.as_ref().map(legend_pos_str),
                    // Labels follow the sheet like values do; the file's cache
                    // is the fallback.
                    categories: cat_ref
                        .as_deref()
                        .and_then(|r| self.resolve_category_labels(r))
                        .unwrap_or_else(|| d.categories.clone()),
                    cat_ref: cat_ref.clone(),
                    series: planned
                        .iter()
                        .enumerate()
                        .map(|(idx, (name, val_ref, s))| {
                            // Live values re-read from the source range so the
                            // chart reflects edits; fall back to the OOXML cache
                            // if the reference can't be resolved.
                            let values = val_ref
                                .as_deref()
                                .and_then(|r| self.resolve_series_values(r))
                                .unwrap_or_else(|| {
                                    s.map(|s| s.cached_values.clone()).unwrap_or_default()
                                });
                            // The source cells' format wins over the cached
                            // one, so reformatting the data reformats the
                            // chart. An explicit label format beats both.
                            let num_fmt = val_ref
                                .as_deref()
                                .and_then(|r| self.resolve_ref_num_fmt(r))
                                .or_else(|| s.and_then(|s| s.format_code.clone()));
                            let label_fmt = d.data_labels.num_fmt.as_ref().or(num_fmt.as_ref());
                            let formatted_values = values
                                .iter()
                                .map(|v| v.map(|n| format_with(label_fmt.map(|f| f.as_str()), n)))
                                .collect();
                            let size_ref = chart
                                .refs
                                .series_at(idx)
                                .and_then(|r| live_ref(&r.size))
                                .or_else(|| s.and_then(|s| s.size_ref.clone()));
                            ChartSeriesInfo {
                                name: name.clone(),
                                values,
                                formatted_values,
                                // A bubble chart's third dimension, live like
                                // the values are.
                                sizes: size_ref
                                    .as_deref()
                                    .and_then(|r| self.resolve_series_values(r))
                                    .unwrap_or_else(|| {
                                        s.map(|s| s.cached_sizes.clone()).unwrap_or_default()
                                    }),
                                size_ref,
                                color: s
                                    .and_then(|s| s.color.as_ref())
                                    .and_then(|c| self.resolve_series_color(c)),
                                val_ref: val_ref.clone(),
                                // Set only on a combo chart's overridden
                                // series; `None` means it follows the chart.
                                series_type: s
                                    .and_then(|s| s.series_type.as_ref())
                                    .map(chart_type_str),
                                num_fmt,
                            }
                        })
                        .collect(),
                    cat_axis_title: d.cat_axis_title.clone(),
                    val_axis_title: d.val_axis_title.clone(),
                    data_labels: ChartDataLabelsInfo {
                        show_value: d.data_labels.show_value,
                        show_category: d.data_labels.show_category,
                        show_series: d.data_labels.show_series,
                        show_percent: d.data_labels.show_percent,
                        show_legend_key: d.data_labels.show_legend_key,
                        position: d.data_labels.position.clone(),
                        num_fmt: d.data_labels.num_fmt.clone(),
                    },
                    of_pie_split: ChartOfPieSplitInfo {
                        by: d.of_pie_split.by.clone(),
                        pos: d.of_pie_split.pos,
                        second_size: d.of_pie_split.second_size,
                    },
                    val_axis_scale: axis_scale_info(&d.val_axis_scale),
                    cat_axis_scale: axis_scale_info(&d.cat_axis_scale),
                    val_axis_num_fmt: d.val_axis_num_fmt.clone().or_else(|| {
                        planned
                            .first()
                            .and_then(|(_, r, _)| r.as_deref())
                            .and_then(|r| self.resolve_ref_num_fmt(r))
                    }),
                    block_source: chart.source.as_ref().map(|src| {
                        crate::controller::display::ChartBlockSourceInfo {
                            block_id: src.block_id,
                            category_field: src.category_field.clone(),
                            value_fields: src.value_fields.clone(),
                        }
                    }),
                    preserved_kind: chart.preserved.as_ref().map(|p| p.kind.clone()),
                    ex: chart
                        .preserved
                        .as_ref()
                        .and_then(|p| self.chart_ex_info(p.data.as_ref()?, &p.ranges)),
                })
            })
            .collect()
    }

    /// [`CellInfo`] for every cell of the inclusive rectangle, row-major.
    pub fn get_cell_infos(
        &self,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
    ) -> Result<Vec<CellInfo>> {
        let mut res = vec![];
        for i in start_row..=end_row {
            for j in start_col..=end_col {
                let cell_info = self.get_cell_info(i, j)?;
                res.push(cell_info);
            }
        }
        Ok(res)
    }

    /// [`Worksheet::get_cell_infos`] minus the cells inside the inclusive
    /// `window_*` rectangle, for incremental redraws.
    pub fn get_cell_infos_except_window(
        &self,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
        window_start_row: usize,
        window_start_col: usize,
        window_end_row: usize,
        window_end_col: usize,
    ) -> Result<Vec<CellInfo>> {
        let mut res = vec![];
        for i in start_row..=end_row {
            for j in start_col..=end_col {
                if i >= window_start_row
                    && i <= window_end_row
                    && j >= window_start_col
                    && j <= window_end_col
                {
                    continue;
                }
                let cell_info = self.get_cell_info(i, j)?;
                res.push(cell_info);
            }
        }
        Ok(res)
    }

    /// Snapshot a cell's value, formula, raw style and appendices for
    /// `ReproduceCells` (copy/paste).
    pub fn get_reproducible_cell(&self, row: usize, col: usize) -> Result<ReproducibleCell> {
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&self.sheet_id, row, col)?;
        let value = self.get_value_by_id(&cell_id)?;
        let style = self.get_raw_style_by_id(&cell_id)?;
        let appendix = match cell_id {
            CellId::BlockCell(block_cell_id) => self
                .controller
                .status
                .exclusive_manager
                .appendix_manager
                .get(self.sheet_id, &block_cell_id)
                .unwrap_or(vec![]),
            _ => vec![],
        };
        Ok(ReproducibleCell {
            coordinate: SheetCoordinate { row, col },
            value,
            formula: self
                .has_formula(&cell_id)
                .then(|| self.get_formula_by_id(&cell_id))
                .transpose()?,
            style,
            appendix,
        })
    }

    pub fn get_reproducible_cells(
        &self,
        coordinates: Vec<SheetCoordinate>,
    ) -> Result<Vec<ReproducibleCell>> {
        let mut res = vec![];
        for coordinate in coordinates {
            res.push(self.get_reproducible_cell(coordinate.row, coordinate.col)?);
        }
        Ok(res)
    }

    /// The comment thread on a cell, if any.
    pub fn get_comment(&self, row: usize, col: usize) -> Option<Comment> {
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&self.sheet_id, row, col)
            .ok()?;
        let comments = &self.controller.status.cell_attachment_manager.comments;
        let thread = comments.get_thread(&self.sheet_id, &cell_id)?;
        let notes = thread
            .iter()
            .map(|n| build_comment_note(comments, n))
            .collect::<Vec<_>>();
        Some(Comment { row, col, notes })
    }

    /// The DIY id of a block cell, addressed by 0-based offsets within the
    /// block.
    pub fn get_diy_cell_id_with_block_id(
        &self,
        block_id: &BlockId,
        row: usize,
        col: usize,
    ) -> Option<DiyCellId> {
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_block_cell_id(&self.sheet_id, block_id, row, col)
            .ok()?;
        self.controller
            .status
            .exclusive_manager
            .diy_cell_manager
            .get_diy_cell_id(self.sheet_id, &cell_id)
    }

    /// Everything needed to paint the inclusive rectangle, skipping hidden
    /// rows and columns: `cells` is row-major over exactly `rows` × `cols`.
    pub fn get_display_window(
        &self,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
    ) -> Result<DisplayWindow> {
        let mut cells: Vec<CellInfo> = vec![];
        let mut row_infos: Vec<RowInfo> = vec![];
        let mut col_infos: Vec<ColInfo> = vec![];
        let mut comments: Vec<Comment> = vec![];
        let mut merge_cells: Vec<MergeCell> = vec![];
        let mut block_ids = HashSet::<BlockId>::new();

        for col in start_col..=end_col {
            let col_info = self.get_col_info(col).unwrap_or(ColInfo::default(col));
            if !col_info.hidden {
                col_infos.push(col_info);
            }
        }

        for row in start_row..=end_row {
            let row_info = self.get_row_info(row).unwrap_or(RowInfo::default(row));
            if row_info.hidden {
                continue;
            }
            row_infos.push(row_info);

            for col in col_infos.iter().map(|c| c.idx) {
                if let Some(comment) = self.get_comment(row, col) {
                    comments.push(comment);
                }

                let info = self.get_cell_info(row, col)?;
                if let Some(block_id) = info.block_id {
                    block_ids.insert(block_id);
                }
                cells.push(info);
            }
        }
        self.get_all_merged_cells().into_iter().for_each(|m| {
            if m.start_row > end_row
                || m.end_row < start_row
                || m.start_col > end_col
                || m.end_col < start_col
            {
                return;
            }
            merge_cells.push(m);
        });
        let blocks = block_ids
            .into_iter()
            .flat_map(|b| self.get_display_block_info(b))
            .collect();

        Ok(DisplayWindow {
            cells,
            rows: row_infos,
            cols: col_infos,
            comments,
            merge_cells,
            blocks,
        })
    }

    /// Offset of the cell's top-left corner from the sheet origin (points
    /// down, character widths across; see [`CellPosition`]). Passing
    /// `row + 1` / `col + 1` gives the far corner.
    pub fn get_cell_position(&self, row: usize, col: usize) -> Result<CellPosition> {
        let mut positioner = locked_write(&self.positioner);
        let y = self.get_row_start_y(row, &mut *positioner)?;
        let x = self.get_col_start_x(col, &mut *positioner)?;
        drop(positioner);
        Ok(CellPosition { x, y })
    }

    pub(crate) fn get_row_start_y(
        &self,
        row: usize,
        positioner: &mut CellPositionerDefault,
    ) -> Result<f64> {
        let (mut curr, mut result) = positioner.find_closest_cache_height(row);
        if curr == row {
            return Ok(result);
        }
        let reverse = curr > row;

        while curr != row {
            // The line crossed by this step: `curr` going forward, the one
            // before it going back. Hidden lines take no space.
            let line = if reverse { curr - 1 } else { curr };
            if !self.is_row_hidden(line) {
                let h = self.get_row_height(line)?;
                result = if reverse { result - h } else { result + h };
            }
            curr = advance(reverse, curr);
            positioner.add_cache(true, curr, result);
        }
        Ok(result)
    }

    pub(crate) fn get_col_start_x(
        &self,
        col: usize,
        positioner: &mut CellPositionerDefault,
    ) -> Result<f64> {
        let (mut curr, mut result) = positioner.find_closest_cache_width(col);
        if curr == col {
            return Ok(result);
        }
        let reverse = curr > col;

        while curr != col {
            // The line crossed by this step: `curr` going forward, the one
            // before it going back. Hidden lines take no space.
            let line = if reverse { curr - 1 } else { curr };
            if !self.is_col_hidden(line) {
                let w = self.get_col_width(line)?;
                result = if reverse { result - w } else { result + w };
            }
            curr = advance(reverse, curr);
            positioner.add_cache(false, curr, result);
        }
        Ok(result)
    }

    /// The DIY id of the cell at a sheet position; errors when it is not a
    /// DIY block cell.
    pub fn get_diy_cell_id(&self, row: usize, col: usize) -> Result<DiyCellId> {
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&self.sheet_id, row, col)?;
        match cell_id {
            CellId::BlockCell(block_cell_id) => self
                .controller
                .status
                .exclusive_manager
                .diy_cell_manager
                .get_diy_cell_id(self.sheet_id, &block_cell_id)
                .ok_or(Error::Basic(BasicError::CellIdNotFound(row, col))),
            _ => Err(Error::Basic(BasicError::CellIdNotFound(row, col))),
        }
    }

    /// The cells, comments and merges of one block, every row and column of
    /// it (row-major).
    pub fn get_display_window_for_block(&self, block_id: BlockId) -> Result<DisplayWindow> {
        let info = self.get_block_info(block_id)?;
        let row_ids = (0..info.row_cnt)
            .map(|r| self.get_block_row_id(block_id, r))
            .collect::<Result<Vec<RowId>>>()?;
        let col_ids = (0..info.col_cnt)
            .map(|c| self.get_block_col_id(block_id, c))
            .collect::<Result<Vec<ColId>>>()?;
        let mut cell_infos = vec![];

        for r in row_ids.iter() {
            for c in col_ids.iter() {
                let cell_id = CellId::BlockCell(BlockCellId {
                    block_id,
                    row: *r,
                    col: *c,
                });
                let info = self.get_cell_info_by_cell_id(&cell_id)?;
                cell_infos.push(info);
            }
        }

        let comments = self.get_comments_within_block(&info);
        let merge_cells = self.get_merge_cells_within_block(&info);

        Ok(DisplayWindow {
            cells: cell_infos,
            rows: vec![],
            cols: vec![],
            comments,
            merge_cells,
            blocks: vec![],
        })
    }

    #[inline]
    fn get_comments_within_block(&self, block_info: &BlockInfo) -> Vec<Comment> {
        self.get_comments()
            .into_iter()
            .filter(|c| {
                c.row >= block_info.row_start
                    && c.row <= block_info.row_start + block_info.row_cnt - 1
                    && c.col >= block_info.col_start
                    && c.col <= block_info.col_start + block_info.col_cnt - 1
            })
            .collect()
    }

    #[inline]
    fn get_merge_cells_within_block(&self, block_info: &BlockInfo) -> Vec<MergeCell> {
        self.get_all_merged_cells()
            .into_iter()
            .filter(|m| {
                m.start_row >= block_info.row_start
                    && m.end_row <= block_info.row_start + block_info.row_cnt - 1
                    && m.start_col >= block_info.col_start
                    && m.end_col <= block_info.col_start + block_info.col_cnt - 1
            })
            .collect()
    }

    /// The display window covering a viewport given in [`CellPosition`] units,
    /// widened by one row and column before it. `start_x`/`start_y` in the
    /// result are the offsets of the first row/column returned, for aligning
    /// the drawing.
    pub fn get_display_window_response(
        &self,
        start_x: f64,
        start_y: f64,
        width: f64,
        height: f64,
    ) -> Result<DisplayWindowWithStartPoint> {
        let mut positioner = locked_write(&self.positioner);
        let (start_row, start_point_y) =
            self.get_nearest_row_with_given_y(start_y, true, &mut *positioner)?;
        let (start_col, start_point_x) =
            self.get_nearest_col_with_given_x(start_x, true, &mut *positioner)?;
        let (end_row, _) =
            self.get_nearest_row_with_given_y(start_y + height, false, &mut *positioner)?;
        let (end_col, _) =
            self.get_nearest_col_with_given_x(start_x + width, false, &mut *positioner)?;

        let start_row = if start_row > 0 {
            start_row - 1
        } else {
            start_row
        };
        let start_col = if start_col > 0 {
            start_col - 1
        } else {
            start_col
        };

        drop(positioner);

        let window = self.get_display_window(start_row, start_col, end_row, end_col)?;
        Ok(DisplayWindowWithStartPoint {
            window,
            start_x: start_point_x,
            start_y: start_point_y,
        })
    }

    /// The row boundary at or after offset `y` (points) as `(row, row_start)`;
    /// with `before`, step back one row so the row containing `y` is returned.
    pub fn get_nearest_row_with_given_y(
        &self,
        y: f64,
        before: bool,
        positioner: &mut CellPositionerDefault,
    ) -> Result<(usize, f64)> {
        let (mut curr_idx, mut curr_h) = positioner.find_closest_cache_before_y(y);
        let mut h = 0.;
        while curr_h < y {
            if self.is_row_hidden(curr_idx) {
                curr_idx += 1;
                continue;
            }
            h = self.get_row_height(curr_idx)?;
            curr_idx += 1;
            curr_h += h;
            positioner.add_cache(true, curr_idx, curr_h);
        }

        if before {
            if curr_idx > 1 && curr_h > h {
                curr_idx -= 1;
                curr_h -= h;
            }
        }
        return Ok((curr_idx, curr_h));
    }

    /// Column counterpart of [`Worksheet::get_nearest_row_with_given_y`]
    /// (`x` in character-width units).
    pub fn get_nearest_col_with_given_x(
        &self,
        x: f64,
        before: bool,
        positioner: &mut CellPositionerDefault,
    ) -> Result<(usize, f64)> {
        let (mut curr_idx, mut curr_w) = positioner.find_closest_cache_before_x(x);
        let mut w = 0.;
        while curr_w < x {
            if self.is_col_hidden(curr_idx) {
                curr_idx += 1;
                continue;
            }
            w = self.get_col_width(curr_idx)?;
            curr_idx += 1;
            curr_w += w;
            positioner.add_cache(false, curr_idx, curr_w);
        }

        if before {
            if curr_idx > 1 && curr_w > w {
                curr_idx -= 1;
                curr_w -= w;
            }
        }
        return Ok((curr_idx, curr_w));
    }

    /// Arrow-key move: the nearest non-hidden cell above (`x` = column,
    /// `y` = row). Errors at row 0; stops at row 0 even if it is hidden.
    pub fn get_next_upward_visible_cell(&self, row: usize, col: usize) -> Result<CellCoordinate> {
        if row == 0 {
            return Err(Error::Basic(BasicError::CellIdNotFound(row, col)));
        }
        let mut r = row - 1;
        while r > 0 {
            if !self.is_row_hidden(r) {
                break;
            }
            r -= 1;
        }

        Ok(CellCoordinate { x: col, y: r })
    }

    /// Arrow-key move downward; see [`Worksheet::get_next_upward_visible_cell`].
    pub fn get_next_downward_visible_cell(&self, row: usize, col: usize) -> Result<CellCoordinate> {
        let mut r = row + 1;
        loop {
            if !self.is_row_hidden(r) {
                break;
            }
            r += 1;
        }

        Ok(CellCoordinate { x: col, y: r })
    }

    /// Arrow-key move leftward; errors at column 0.
    pub fn get_next_leftward_visible_cell(&self, row: usize, col: usize) -> Result<CellCoordinate> {
        if col == 0 {
            return Err(Error::Basic(BasicError::CellIdNotFound(row, col)));
        }
        let mut c = col - 1;
        while c > 0 {
            if !self.is_col_hidden(c) {
                break;
            }
            c -= 1;
        }

        Ok(CellCoordinate { x: c, y: row })
    }

    /// Arrow-key move rightward.
    pub fn get_next_rightward_visible_cell(
        &self,
        row: usize,
        col: usize,
    ) -> Result<CellCoordinate> {
        let mut c = col + 1;
        loop {
            if !self.is_col_hidden(c) {
                break;
            }
            c += 1;
        }

        Ok(CellCoordinate { x: c, y: row })
    }

    // ---- Ctrl+Arrow: jump to the next data / block boundary --------------

    /// Ctrl+Up: jump upward to the next data or block boundary in this column.
    pub fn get_upward_data_boundary(&self, row: usize, col: usize) -> Result<CellCoordinate> {
        self.data_boundary(row, col, true, false)
    }

    /// Ctrl+Down: jump downward to the next data or block boundary in this column.
    pub fn get_downward_data_boundary(&self, row: usize, col: usize) -> Result<CellCoordinate> {
        self.data_boundary(row, col, true, true)
    }

    /// Ctrl+Left: jump left to the next data or block boundary in this row.
    pub fn get_leftward_data_boundary(&self, row: usize, col: usize) -> Result<CellCoordinate> {
        self.data_boundary(row, col, false, false)
    }

    /// Ctrl+Right: jump right to the next data or block boundary in this row.
    pub fn get_rightward_data_boundary(&self, row: usize, col: usize) -> Result<CellCoordinate> {
        self.data_boundary(row, col, false, true)
    }

    /// Shared implementation for Ctrl+Arrow. Scans the occupied cells and the
    /// block rectangles that cross the active line (`vertical` → the column
    /// `col`; otherwise the row `row`), then delegates the boundary rule to the
    /// pure [`boundary_1d`]. Returns `Err` when there is no boundary ahead, so
    /// the host can show a hint instead of jumping to the far edge of the sheet.
    fn data_boundary(
        &self,
        row: usize,
        col: usize,
        vertical: bool,
        forward: bool,
    ) -> Result<CellCoordinate> {
        let nav = &self.controller.status.navigator;

        // Non-empty positions along the active line. Block cells map to their
        // absolute coordinate just like normal cells; ephemeral cells fail
        // fetch_cell_idx and are skipped — exactly what we want.
        let mut occupied: BTreeSet<usize> = BTreeSet::new();
        if let Some(sc) = self
            .controller
            .status
            .container
            .get_sheet_container(self.sheet_id)
        {
            for (id, cell) in sc.cells.iter() {
                if matches!(cell.value, logisheets_base::CellValue::Blank) {
                    continue;
                }
                if let Ok((r, c)) = nav.fetch_cell_idx(&self.sheet_id, id) {
                    if vertical {
                        if c == col {
                            occupied.insert(r);
                        }
                    } else if r == row {
                        occupied.insert(c);
                    }
                }
            }
        }

        // Block spans crossing the active line, as (lo, hi) along the moving axis.
        let mut spans: Vec<(usize, usize)> = vec![];
        for (r_lo, c_lo, r_hi, c_hi) in nav.get_block_rects(&self.sheet_id) {
            if vertical {
                if c_lo <= col && col <= c_hi {
                    spans.push((r_lo, r_hi));
                }
            } else if r_lo <= row && row <= r_hi {
                spans.push((c_lo, c_hi));
            }
        }

        let p0 = if vertical { row } else { col };
        match boundary_1d(p0, &occupied, &spans, forward) {
            Some(p) if vertical => Ok(CellCoordinate { x: col, y: p }),
            Some(p) => Ok(CellCoordinate { x: p, y: row }),
            None => Err(Error::Basic(BasicError::CellIdNotFound(row, col))),
        }
    }

    /// Same as [`Worksheet::get_cell_infos`].
    pub fn get_cell_info_in_window(
        &self,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
    ) -> Result<Vec<CellInfo>> {
        let mut res = vec![];
        for i in start_row..=end_row {
            for j in start_col..=end_col {
                let cell_info = self.get_cell_info(i, j)?;
                res.push(cell_info);
            }
        }
        Ok(res)
    }

    #[inline]
    pub(crate) fn get_applicable_raw_style_id(&self, cell_id: &CellId) -> StyleId {
        let style_id = if let Some(cell) = self
            .controller
            .status
            .container
            .get_cell(self.sheet_id, &cell_id)
        {
            cell.style
        } else {
            0
        };
        if style_id != 0 {
            return style_id;
        }
        if let CellId::NormalCell(normal_cell_id) = cell_id {
            let row_id = normal_cell_id.row;
            if let Some(row_info) = self
                .controller
                .status
                .container
                .get_row_info(self.sheet_id, row_id)
            {
                if row_info.style != 0 {
                    return row_info.style;
                }
            }
            let col_id = normal_cell_id.col;

            if let Some(col_info) = self
                .controller
                .status
                .container
                .get_col_info(self.sheet_id, col_id)
            {
                if col_info.style != 0 {
                    return col_info.style;
                }
            }
        } else if let CellId::BlockCell(block_cell_id) = cell_id {
            let block_id = block_cell_id.block_id;
            let row_id = block_cell_id.row;
            let col_id = block_cell_id.col;
            if let Some(col_info) =
                self.controller
                    .status
                    .container
                    .get_block_col_info(self.sheet_id, block_id, col_id)
            {
                if col_info.style.is_some() && col_info.style.unwrap() != 0 {
                    return col_info.style.unwrap();
                }
            }
            if let Some(row_info) =
                self.controller
                    .status
                    .container
                    .get_block_row_info(self.sheet_id, block_id, row_id)
            {
                if row_info.style.is_some() && row_info.style.unwrap() != 0 {
                    return row_info.style.unwrap();
                }
            }
        }
        0
    }

    fn get_raw_style_by_id(&self, cell_id: &CellId) -> Result<RawStyle> {
        let style_id = self.get_applicable_raw_style_id(cell_id);
        let raw_style = self.controller.status.style_manager.get_style(style_id);
        Ok(raw_style)
    }

    pub(crate) fn get_style_by_id(&self, cell_id: &CellId) -> Result<Style> {
        let raw_style = self.get_raw_style_by_id(cell_id)?;
        let style_converter = StyleConverter {
            theme_manager: &self.controller.settings.theme,
        };
        Ok(style_converter.convert_style(raw_style))
    }

    /// The cell's effective style — its own, else its row's, else its
    /// column's (block lines for a block cell) — resolved against the theme.
    pub fn get_style(&self, row: usize, col: usize) -> Result<Style> {
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&self.sheet_id, row, col)?;
        self.get_style_by_id(&cell_id)
    }

    /// Every merge on the sheet at its current position (inclusive corners).
    pub fn get_all_merged_cells(&self) -> Vec<MergeCell> {
        let merges = self
            .controller
            .status
            .cell_attachment_manager
            .merge_cells
            .data
            .get(&self.sheet_id);
        if let Some(merges) = merges {
            merges
                .clone()
                .iter()
                .fold(vec![], |mut prev, (start, end)| {
                    let s = self
                        .controller
                        .status
                        .navigator
                        .fetch_normal_cell_idx(&self.sheet_id, start);
                    let e = self
                        .controller
                        .status
                        .navigator
                        .fetch_normal_cell_idx(&self.sheet_id, end);
                    match (s, e) {
                        (Ok((start_row, start_col)), Ok((end_row, end_col))) => {
                            let m = MergeCell {
                                start_row,
                                start_col,
                                end_row,
                                end_col,
                            };
                            prev.push(m);
                            prev
                        }
                        _ => prev,
                    }
                })
        } else {
            vec![]
        }
    }

    pub fn get_merged_cells(
        &self,
        t_start_row: usize,
        t_start_col: usize,
        t_end_row: usize,
        t_end_col: usize,
    ) -> Vec<MergeCell> {
        let merged_cells = self
            .controller
            .status
            .cell_attachment_manager
            .merge_cells
            .get_all_merged_cells(&self.sheet_id);
        let result = merged_cells
            .into_iter()
            .flat_map(|(s, e)| {
                let s = self
                    .controller
                    .status
                    .navigator
                    .fetch_normal_cell_idx(&self.sheet_id, &s);
                if s.is_err() {
                    return None;
                }
                let (start_row, start_col) = s.unwrap();
                let e = self
                    .controller
                    .status
                    .navigator
                    .fetch_normal_cell_idx(&self.sheet_id, &e);
                if e.is_err() {
                    return None;
                }
                let (end_row, end_col) = e.unwrap();
                if start_col > t_end_col || start_row > t_end_row {
                    return None;
                }
                if end_col < t_start_col || end_row < t_start_row {
                    return None;
                }
                return Some(MergeCell {
                    start_row,
                    start_col,
                    end_row,
                    end_col,
                });
            })
            .collect::<Vec<_>>();
        return result;
    }

    pub fn get_comments(&self) -> Vec<Comment> {
        let comments = &self.controller.status.cell_attachment_manager.comments;
        let Some(sheet_comments) = comments.data.get(&self.sheet_id) else {
            return vec![];
        };
        sheet_comments
            .threads
            .iter()
            .fold(vec![], |mut prev, (cell_id, thread)| {
                if let Ok((row, col)) = self
                    .controller
                    .status
                    .navigator
                    .fetch_cell_idx(&self.sheet_id, cell_id)
                {
                    let notes = thread
                        .iter()
                        .map(|n| build_comment_note(comments, n))
                        .collect::<Vec<_>>();
                    prev.push(Comment { row, col, notes });
                }
                prev
            })
    }

    /// Blocks lying entirely inside the inclusive rectangle.
    pub fn get_all_fully_covered_blocks(
        &self,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
    ) -> Result<Vec<BlockInfo>> {
        let all_blocks = self.get_all_blocks()?;
        let result = all_blocks
            .into_iter()
            .filter(|b| {
                // `saturating_sub`: a block may momentarily have no rows.
                let bp_end_row = (b.row_start + b.row_cnt).saturating_sub(1);
                let bp_end_col = (b.col_start + b.col_cnt).saturating_sub(1);

                bp_end_row <= end_row
                    && b.row_start >= start_row
                    && bp_end_col <= end_col
                    && b.col_start >= start_col
            })
            .collect::<Vec<_>>();
        Ok(result)
    }

    /// Blocks on this sheet a `col_cnt`-wide range can be linked to: same column
    /// count, and not already the target of a link.
    pub fn get_linkable_blocks(&self, col_cnt: usize) -> Result<Vec<BlockInfo>> {
        let linked: std::collections::HashSet<BlockId> = self
            .controller
            .status
            .range_manager
            .get_sheet_manager_assert(&self.sheet_id)
            .map(|m| m.links.values().map(|(_, br)| br.block_id()).collect())
            .unwrap_or_default();
        Ok(self
            .get_all_blocks()?
            .into_iter()
            .filter(|b| b.col_cnt == col_cnt && !linked.contains(&b.block_id))
            .collect())
    }

    /// Every range on this sheet that is linked to a block, resolved to sheet
    /// coordinates. Used by the app to draw an outer border around each linked
    /// source range. Unbounded row/col link sources are skipped (no finite box).
    pub fn get_links(&self) -> Vec<LinkInfo> {
        use logisheets_base::NormalRange;
        let sheet_idx = match self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_idx(&self.sheet_id)
        {
            Some(idx) => idx,
            None => return vec![],
        };
        let manager = match self
            .controller
            .status
            .range_manager
            .get_sheet_manager_assert(&self.sheet_id)
        {
            Some(m) => m,
            None => return vec![],
        };
        let nav = &self.controller.status.navigator;
        manager
            .links
            .iter()
            .filter_map(|(source, (_tgt_sheet, block_range))| {
                let (start, end) = match source {
                    NormalRange::Single(c) => (*c, *c),
                    NormalRange::AddrRange(s, e) => (*s, *e),
                    // Unbounded row/col ranges have no finite pixel box.
                    NormalRange::RowRange(..) | NormalRange::ColRange(..) => return None,
                };
                let (start_row, start_col) =
                    nav.fetch_normal_cell_idx(&self.sheet_id, &start).ok()?;
                let (end_row, end_col) = nav.fetch_normal_cell_idx(&self.sheet_id, &end).ok()?;
                Some(LinkInfo {
                    sheet_idx,
                    block_id: block_range.block_id(),
                    start_row: start_row.min(end_row),
                    start_col: start_col.min(end_col),
                    end_row: start_row.max(end_row),
                    end_col: start_col.max(end_col),
                })
            })
            .collect()
    }

    /// Every block on this sheet. Fails rather than panics when a block cannot
    /// be described (see [`Self::get_block_info`]).
    pub fn get_all_blocks(&self) -> Result<Vec<BlockInfo>> {
        let Some(sheet_nav) = self
            .controller
            .status
            .navigator
            .sheet_navs
            .get(&self.sheet_id)
        else {
            return Ok(vec![]);
        };
        sheet_nav
            .data
            .blocks
            .keys()
            .map(|id| self.get_block_info(*id))
            .collect()
    }

    /// Get the dimension of the sheet.
    pub fn get_sheet_dimension(&self) -> Result<SheetDimension> {
        let sheet_container = self
            .controller
            .status
            .container
            .get_sheet_container(self.sheet_id);
        if sheet_container.is_none() {
            return Ok(SheetDimension {
                max_row: 0,
                max_col: 0,
                height: 0.,
                width: 0.,
            });
        }
        let sheet_container = sheet_container.unwrap();
        let (max_row, max_col) =
            sheet_container
                .cells
                .clone()
                .iter()
                .fold((0, 0), |(r, c), (id, _)| {
                    let cell_idx = self
                        .controller
                        .status
                        .navigator
                        .fetch_cell_idx(&self.sheet_id, id);
                    match cell_idx {
                        Ok((row, col)) => {
                            let r = if r > row { r } else { row };
                            let c = if c > col { c } else { col };
                            (r, c)
                        }
                        Err(_) => (r, c),
                    }
                });
        let CellPosition {
            y: start_row,
            x: start_col,
        } = self.get_cell_position(max_row, max_col)?;
        Ok(SheetDimension {
            max_row,
            max_col,
            height: start_row,
            width: start_col,
        })
    }

    /// Cells whose formula references the given range (Excel "trace dependents").
    /// One entry per (dependent cell, the reference it used) intersecting the
    /// query rectangle. Dependents may live on other sheets (each carries its
    /// own `sheet_idx`). A formula that reads the range through a defined name is
    /// included, with the name's range as its reference; cube and external
    /// references are skipped.
    pub fn get_dependents(
        &self,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
    ) -> Result<Vec<DependentCell>> {
        let r0 = start_row.min(end_row);
        let r1 = start_row.max(end_row);
        let c0 = start_col.min(end_col);
        let c1 = start_col.max(end_col);
        let graph = &self.controller.status.formula_manager.graph;
        let mut out: Vec<DependentCell> = Vec::new();
        let mut seen: HashSet<(usize, usize, usize, usize, usize, usize, usize)> = HashSet::new();
        for (dep_vertex, owners) in graph.rdeps.iter() {
            // Readers reached through BLOCKREF hang off the virtual block
            // vertices rather than a range, so a query that only looked at
            // ranges answered "nothing depends on this" for every block cell —
            // the most dangerous possible wrong answer before an edit.
            let rect = match dep_vertex {
                Vertex::Range(s, r) if *s == self.sheet_id => {
                    match self.resolve_range_rect(*s, *r) {
                        Some(x) => x,
                        None => continue,
                    }
                }
                Vertex::Block(s, ..) | Vertex::BlockKey(s, ..) | Vertex::BlockAll(s, ..)
                    if *s == self.sheet_id =>
                {
                    match self.block_vertex_rect(dep_vertex) {
                        Some(x) => x,
                        None => continue,
                    }
                }
                _ => continue,
            };
            if !rect.intersects(r0, c0, r1, c1) {
                continue;
            }
            let via = self.rect_to_ref(&rect);
            for owner in self.through_names(owners) {
                if let Some((oidx, orow, ocol)) = self.resolve_owner_cell(&owner) {
                    let key = (
                        oidx,
                        orow,
                        ocol,
                        via.start_row,
                        via.start_col,
                        via.end_row,
                        via.end_col,
                    );
                    if seen.insert(key) {
                        out.push(DependentCell {
                            sheet_idx: oidx,
                            row: orow,
                            col: ocol,
                            via: via.clone(),
                        });
                    }
                }
            }
        }
        Ok(out)
    }

    /// `owners` with each defined name replaced by whatever uses it, so a
    /// formula reading a range through a name counts as a reader of the range.
    fn through_names(&self, owners: &EdgeSet<Vertex>) -> Vec<Vertex> {
        let graph = &self.controller.status.formula_manager.graph;
        let mut out: Vec<Vertex> = Vec::new();
        let mut names: HashSet<NameId> = HashSet::new();
        let mut todo = vec![owners];
        while let Some(set) = todo.pop() {
            for owner in set.iter() {
                match owner {
                    Vertex::Name(id) => {
                        if names.insert(*id)
                            && let Some(users) = graph.get_rdeps(owner)
                        {
                            todo.push(users);
                        }
                    }
                    _ => out.push(owner.clone()),
                }
            }
        }
        out
    }

    /// The ranges/cells a cell's formula references (Excel "trace precedents").
    /// A defined name is reported as the ranges it stands for; one that stands
    /// for a bare number has none, and is not reported.
    pub fn get_precedents(&self, row: usize, col: usize) -> Result<Vec<CellRefRange>> {
        let status = &self.controller.status;
        let cell_id = status.navigator.fetch_cell_id(&self.sheet_id, row, col)?;
        let range: Range = cell_id.into();
        let range_id = match status
            .range_manager
            .get_range_id_assert(&self.sheet_id, &range)
        {
            Some(id) => id,
            None => return Ok(vec![]),
        };
        let vertex = Vertex::Range(self.sheet_id, range_id);
        let mut out: Vec<CellRefRange> = Vec::new();
        let mut seen: HashSet<(usize, usize, usize, usize, usize, bool, bool)> = HashSet::new();
        // A defined name is followed to what it stands for; `names` keeps one
        // used twice, or by another name, from being walked again.
        let graph = &status.formula_manager.graph;
        let mut names: HashSet<NameId> = HashSet::new();
        let mut readers = vec![vertex];
        while let Some(reader) = readers.pop() {
            let Some(deps) = graph.get_deps(&reader) else {
                continue;
            };
            for dep in deps.iter() {
                if let Vertex::Name(id) = dep {
                    if names.insert(*id) {
                        readers.push(dep.clone());
                    }
                    continue;
                }
                // A BLOCKREF reads through a virtual block vertex, not a range,
                // so skipping those made every block reference invisible: a cell
                // reading `BLOCKREF("assum","wacc","v")` reported no precedents
                // at all.
                let rect = match dep {
                    Vertex::Range(s, r) => self.resolve_range_rect(*s, *r),
                    Vertex::Block(..) | Vertex::BlockKey(..) | Vertex::BlockAll(..) => {
                        self.block_vertex_rect(dep)
                    }
                    _ => None,
                };
                {
                    if let Some(rect) = rect {
                        let refr = self.rect_to_ref(&rect);
                        let key = (
                            refr.sheet_idx,
                            refr.start_row,
                            refr.start_col,
                            refr.end_row,
                            refr.end_col,
                            refr.all_rows,
                            refr.all_cols,
                        );
                        if seen.insert(key) {
                            out.push(refr);
                        }
                    }
                }
            }
        }
        Ok(out)
    }

    /// Resolve a normal-range vertex to a rectangle. Block/ephemeral → None.
    pub(super) fn resolve_range_rect(
        &self,
        sheet_id: SheetId,
        range_id: RangeId,
    ) -> Option<ResolvedRect> {
        let range = self
            .controller
            .status
            .range_manager
            .get_range(&sheet_id, &range_id)?;
        let nav = &self.controller.status.navigator;
        match range {
            Range::Normal(NormalRange::Single(nc)) => {
                let (r, c) = nav.fetch_normal_cell_idx(&sheet_id, &nc).ok()?;
                Some(ResolvedRect {
                    sheet_id,
                    r0: r,
                    c0: c,
                    r1: r,
                    c1: c,
                    all_rows: false,
                    all_cols: false,
                })
            }
            Range::Normal(NormalRange::AddrRange(s, e)) => {
                let (sr, sc) = nav.fetch_normal_cell_idx(&sheet_id, &s).ok()?;
                let (er, ec) = nav.fetch_normal_cell_idx(&sheet_id, &e).ok()?;
                Some(ResolvedRect {
                    sheet_id,
                    r0: sr.min(er),
                    c0: sc.min(ec),
                    r1: sr.max(er),
                    c1: sc.max(ec),
                    all_rows: false,
                    all_cols: false,
                })
            }
            Range::Normal(NormalRange::RowRange(a, b)) => {
                let ra = nav.fetch_row_idx(&sheet_id, &a).ok()?;
                let rb = nav.fetch_row_idx(&sheet_id, &b).ok()?;
                // Whole rows → spans every column.
                Some(ResolvedRect {
                    sheet_id,
                    r0: ra.min(rb),
                    c0: 0,
                    r1: ra.max(rb),
                    c1: 0,
                    all_rows: false,
                    all_cols: true,
                })
            }
            Range::Normal(NormalRange::ColRange(a, b)) => {
                let ca = nav.fetch_col_idx(&sheet_id, &a).ok()?;
                let cb = nav.fetch_col_idx(&sheet_id, &b).ok()?;
                // Whole columns → spans every row.
                Some(ResolvedRect {
                    sheet_id,
                    r0: 0,
                    c0: ca.min(cb),
                    r1: 0,
                    c1: ca.max(cb),
                    all_rows: true,
                    all_cols: false,
                })
            }
            // A block cell is an ordinary single cell as far as tracing is
            // concerned — `resolve_owner_cell` already treats it as one when it
            // is the formula's home, and refusing it here made every dependency
            // inside a block invisible: a field rule's precedents came back
            // empty even though the rule plainly reads its siblings.
            Range::Block(BlockRange::Single(bc)) => {
                let (r, c) = nav.fetch_block_cell_idx(&sheet_id, &bc).ok()?;
                Some(ResolvedRect {
                    sheet_id,
                    r0: r,
                    c0: c,
                    r1: r,
                    c1: c,
                    all_rows: false,
                    all_cols: false,
                })
            }
            // An A1 range inside one block (`SUM(B2:B4)`). Unlike BLOCKREFS it
            // has no virtual Block vertex to carry it, so this is the only
            // place it can be reported.
            Range::Block(BlockRange::AddrRange(s, e)) => {
                let (sr, sc) = nav.fetch_block_cell_idx(&sheet_id, &s).ok()?;
                let (er, ec) = nav.fetch_block_cell_idx(&sheet_id, &e).ok()?;
                Some(ResolvedRect {
                    sheet_id,
                    r0: sr.min(er),
                    c0: sc.min(ec),
                    r1: sr.max(er),
                    c1: sc.max(ec),
                    all_rows: false,
                    all_cols: false,
                })
            }
            Range::Ephemeral(_) => None,
        }
    }

    /// The rectangle a virtual block vertex stands for, so BLOCKREF and
    /// BLOCKREFS relationships can be reported like any other reference.
    ///
    /// These vertices carry no coordinates of their own — that is the point of
    /// them, since a block's cells move — so resolve through the schema:
    /// `Block(field)` is that field's column across the block's rows,
    /// `BlockKey` the key column, `BlockAll` the whole block.
    fn block_vertex_rect(&self, vertex: &Vertex) -> Option<ResolvedRect> {
        let status = &self.controller.status;
        let (sheet_id, block_id) = match vertex {
            Vertex::Block(s, b, _) | Vertex::BlockKey(s, b) | Vertex::BlockAll(s, b) => (*s, *b),
            _ => return None,
        };
        let bp = status
            .navigator
            .get_block_place(&sheet_id, &block_id)
            .ok()?;
        let (r0, c0) = status
            .navigator
            .fetch_normal_cell_idx(&sheet_id, &bp.master)
            .ok()?;
        let r1 = r0 + bp.rows.len().saturating_sub(1);
        let c1 = c0 + bp.cols.len().saturating_sub(1);

        // Narrow to one column when the vertex names one. Both cases go through
        // an existing key cell rather than a field-index accessor, which the
        // schema types do not expose.
        let keys = status
            .block_schema_manager
            .get_all_key_cell_ids_by_block(sheet_id, block_id, bp)
            .unwrap_or_default();
        let first_key = keys.first().copied();
        let col = match (vertex, first_key) {
            (Vertex::Block(_, _, field_id), Some(key)) => status
                .block_schema_manager
                .partially_resolve_by_field_id(sheet_id, block_id, key, *field_id)
                .and_then(|cell| status.navigator.fetch_block_cell_idx(&sheet_id, &cell).ok())
                .map(|(_, c)| c),
            (Vertex::BlockKey(_, _), Some(key)) => status
                .navigator
                .fetch_block_cell_idx(&sheet_id, &key)
                .ok()
                .map(|(_, c)| c),
            _ => None,
        };

        Some(ResolvedRect {
            sheet_id,
            r0,
            c0: col.unwrap_or(c0),
            r1,
            c1: col.unwrap_or(c1),
            all_rows: false,
            all_cols: false,
        })
    }

    /// Resolve an owner (formula-cell) vertex to (sheet_idx, row, col).
    fn resolve_owner_cell(&self, vertex: &Vertex) -> Option<(usize, usize, usize)> {
        let (sid, rid) = match vertex {
            Vertex::Range(s, r) => (*s, *r),
            _ => return None,
        };
        let range = self.controller.status.range_manager.get_range(&sid, &rid)?;
        let nav = &self.controller.status.navigator;
        let (row, col) = match range {
            Range::Normal(NormalRange::Single(nc)) => nav.fetch_normal_cell_idx(&sid, &nc).ok()?,
            Range::Block(BlockRange::Single(bc)) => nav.fetch_block_cell_idx(&sid, &bc).ok()?,
            _ => return None,
        };
        let idx = self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_idx(&sid)?;
        Some((idx, row, col))
    }

    fn rect_to_ref(&self, rect: &ResolvedRect) -> CellRefRange {
        let sheet_idx = self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_idx(&rect.sheet_id)
            .unwrap_or(0);
        CellRefRange {
            sheet_idx,
            start_row: rect.r0,
            start_col: rect.c0,
            end_row: rect.r1,
            end_col: rect.c1,
            all_rows: rect.all_rows,
            all_cols: rect.all_cols,
        }
    }

    /// `None` when the row has no stored info (default height, visible).
    pub fn get_row_info(&self, row: usize) -> Option<RowInfo> {
        let row_id = self
            .controller
            .status
            .navigator
            .fetch_row_id(&self.sheet_id, row)
            .ok()?;
        self.get_row_info_by_id(row_id).or_else(|| {
            self.is_row_filtered(row).then(|| RowInfo {
                height: self.get_default_row_height(),
                hidden: true,
                ..RowInfo::default(row)
            })
        })
    }

    /// Whether a block's filter hides the row, however the user left it.
    pub fn is_row_filtered(&self, row: usize) -> bool {
        self.filtered_rows
            .get_or_init(|| {
                crate::block_manager::filter::filtered_rows(
                    &self.controller.status.navigator,
                    self.sheet_id,
                )
            })
            .contains(&row)
    }

    /// The distinct values of a block's field, to choose a filter from. At
    /// most `limit` of them.
    pub fn get_block_filter_values(
        &self,
        block_id: BlockId,
        field: &str,
        limit: usize,
    ) -> Result<crate::block_manager::filter::BlockFilterValues> {
        use crate::block_manager::filter::{self, BlockFilterValue, BlockFilterValues};
        let status = &self.controller.status;
        let found = filter::distinct(status, self.sheet_id, block_id, field)?;
        let truncated = found.len() > limit;
        let values = found
            .into_iter()
            .take(limit)
            .map(|d| {
                let text = match d.number {
                    Some(n) => {
                        let fmt = self
                            .get_style_by_id(&CellId::BlockCell(d.cell))
                            .map(|s| s.formatter)
                            .unwrap_or_default();
                        format_with(Some(&fmt), n)
                    }
                    None => d.value.clone(),
                };
                BlockFilterValue {
                    value: d.value,
                    text,
                    count: d.count,
                }
            })
            .collect();
        Ok(BlockFilterValues {
            values,
            truncated,
            shares_rows: filter::shares_rows(status, self.sheet_id, block_id),
        })
    }

    pub(crate) fn get_row_info_by_id(&self, row_id: RowId) -> Option<RowInfo> {
        let row_info = self
            .controller
            .status
            .container
            .data
            .get(&self.sheet_id)?
            .row_info
            .get_row_info(row_id)?;

        // A stored height applies whether the user set it or a fit did
        // (`custom_height` only says which); Excel writes `ht` for both.
        let row_height = row_info.ht.unwrap_or(self.get_default_row_height());

        let row_idx = self
            .controller
            .status
            .navigator
            .fetch_row_idx(&self.sheet_id, &row_id)
            .unwrap();

        let info = RowInfo {
            idx: row_idx,
            height: row_height,
            hidden: row_info.hidden || self.is_row_filtered(row_idx),
            custom_height: row_info.custom_height,
        };
        Some(info)
    }

    /// `None` when the column has no stored info (default width, visible).
    pub fn get_col_info(&self, col: usize) -> Option<ColInfo> {
        let col_id = self
            .controller
            .status
            .navigator
            .fetch_col_id(&self.sheet_id, col)
            .ok()?;
        let col_info = self.get_col_info_by_id(col_id)?;
        Some(ColInfo {
            idx: col,
            width: col_info.width,
            hidden: col_info.hidden,
        })
    }

    pub fn is_row_hidden(&self, row: usize) -> bool {
        let info = self.get_row_info(row);
        if let Some(info) = info {
            info.hidden
        } else {
            false
        }
    }

    pub fn is_col_hidden(&self, col: usize) -> bool {
        let info = self.get_col_info(col);
        if let Some(info) = info {
            info.hidden
        } else {
            false
        }
    }

    /// Row height in points; the sheet default unless custom.
    pub fn get_row_height(&self, row: usize) -> Result<f64> {
        let row_id = self
            .controller
            .status
            .navigator
            .fetch_row_id(&self.sheet_id, row)?;
        let container = self.controller.status.container.data.get(&self.sheet_id);

        if container.is_none() {
            return Ok(self.get_default_row_height());
        }

        let row_info = container.unwrap().row_info.get_row_info(row_id);
        if row_info.is_none() {
            return Ok(self.get_default_row_height());
        }

        // See get_row_info_by_id: a fitted height counts as much as a set one.
        Ok(row_info
            .unwrap()
            .ht
            .unwrap_or(self.get_default_row_height()))
    }

    /// Column width in character-width units; the sheet default unless stored.
    pub fn get_col_width(&self, col: usize) -> Result<f64> {
        let col_id = self
            .controller
            .status
            .navigator
            .fetch_col_id(&self.sheet_id, col)?;
        let container = self.controller.status.container.data.get(&self.sheet_id);

        if container.is_none() {
            return Ok(self.get_default_col_width());
        }

        let col_info = container.unwrap().col_info.get_col_info(col_id);
        if col_info.is_none() {
            return Ok(self.get_default_col_width());
        }

        // A stored width applies whether or not `customWidth` is set: like
        // a row's `customHeight`, the flag only says the width differs from
        // the default. Excel writes `<col width="9"/>` without it.
        Ok(col_info
            .unwrap()
            .width
            .unwrap_or(self.get_default_col_width()))
    }

    pub(crate) fn get_col_info_by_id(&self, col_id: ColId) -> Option<ColInfo> {
        let col_info = self
            .controller
            .status
            .container
            .data
            .get(&self.sheet_id)?
            .col_info
            .get_col_info(col_id)?;

        // See get_col_width: a stored width counts with or without the flag.
        let col_width = col_info.width.unwrap_or(self.get_default_col_width());

        let row_idx = self
            .controller
            .status
            .navigator
            .fetch_col_idx(&self.sheet_id, &col_id)
            .unwrap();

        let info = ColInfo {
            idx: row_idx,
            width: col_width,
            hidden: col_info.hidden,
        };
        Some(info)
    }

    /// The sheet's default row height in points (from the file's
    /// `sheetFormatPr`, else 15).
    ///
    /// `defaultRowHeight` applies whether or not `customHeight` is set: the
    /// flag only says the height differs from what the default font would
    /// give. Excel writes `defaultRowHeight="14.25"` without it for a sheet
    /// in a CJK default font.
    pub fn get_default_row_height(&self) -> f64 {
        self.controller
            .settings
            .sheet_format_pr
            .get(&self.sheet_id)
            .map(|pr| pr.default_row_height)
            .filter(|h| *h > 0.)
            .unwrap_or(get_default_row_height())
    }

    /// The sheet's default column width in character-width units (from the
    /// file's `sheetFormatPr`, else 8.43).
    pub fn get_default_col_width(&self) -> f64 {
        self.controller
            .settings
            .sheet_format_pr
            .get(&self.sheet_id)
            .map(|e| e.default_col_width.unwrap_or(get_default_col_width()))
            .unwrap_or(get_default_col_width())
    }

    #[inline]
    pub fn get_display_block_info(&self, block_id: BlockId) -> Result<BlockDisplayInfo> {
        let info = self.get_block_info(block_id)?;
        let start_position = self.get_cell_position(info.row_start, info.col_start)?;
        // Get the end position of the cell at the bottom-right corner of the block
        let end_position =
            self.get_cell_position(info.row_start + info.row_cnt, info.col_start + info.col_cnt)?;
        Ok(BlockDisplayInfo {
            info,
            start_position,
            end_position,
        })
    }

    #[inline]
    pub fn get_block_info(&self, block_id: BlockId) -> Result<BlockInfo> {
        let block_place = self.get_block_place(block_id)?;
        let (row_cnt, col_cnt) = block_place.get_block_size();
        let (row_start, col_start) = self.get_block_master_cell(block_id)?;
        let bp = self
            .controller
            .status
            .navigator
            .get_block_place(&self.sheet_id, &block_id)?;
        let schema =
            self.controller
                .status
                .block_schema_manager
                .schemas
                .get(&(self.sheet_id, block_id))
                .map(|s| -> Result<BlockSchema> {
                    // `position` of an axis id the schema names. Missing means the
                    // schema outlived the shape it was bound to: report it, never
                    // panic (this sits under the getAllBlocks RPC).
                    let missing = |axis: &'static str| Error::BlockSchemaAxisMissing {
                        block_id: block_id as usize,
                        axis,
                    };
                    let text_fetcher = |id: TextId| {
                        self.controller
                            .status
                            .text_id_manager
                            .get_string(&id)
                            .unwrap_or_default()
                            .clone()
                    };
                    let key_value = |cell_id: BlockCellId| {
                        self.controller
                            .status
                            .container
                            .get_cell(self.sheet_id, &CellId::BlockCell(cell_id))
                            .map(|cell| cell.value.to_string(&text_fetcher))
                            .unwrap_or_default()
                    };

                    let (keys, fields, random_entries) = match s {
                        Schema::RowSchema(schema) => {
                            let keys = schema
                                .get_all_key_cell_ids(block_id, bp)
                                .into_iter()
                                .map(|cell_id| {
                                    let idx = block_place
                                        .rows
                                        .iter()
                                        .position(|id| id == &cell_id.row)
                                        .ok_or_else(|| missing("key row"))?;
                                    Ok(crate::controller::display::BlockSchemaKeyEntry {
                                        key: key_value(cell_id),
                                        idx,
                                    })
                                })
                                .collect::<Result<Vec<_>>>()?;
                            let fields = schema
                            .fields
                            .iter()
                            .map(|(f, e)| {
                                let idx = block_place
                                    .cols
                                    .iter()
                                    .position(|id| id == &e.field_axis_id)
                                    .ok_or_else(|| missing("field axis"))?;
                                Ok(crate::controller::display::BlockSchemaFieldEntry::from_entry(
                                    f, idx, e,
                                ))
                            })
                            .collect::<Result<Vec<_>>>()?;
                            (keys, fields, vec![])
                        }
                        Schema::ColSchema(schema) => {
                            let keys = schema
                                .get_all_key_cell_ids(block_id, bp)
                                .into_iter()
                                .map(|cell_id| {
                                    let idx = block_place
                                        .cols
                                        .iter()
                                        .position(|id| id == &cell_id.col)
                                        .ok_or_else(|| missing("key column"))?;
                                    Ok(crate::controller::display::BlockSchemaKeyEntry {
                                        key: key_value(cell_id),
                                        idx,
                                    })
                                })
                                .collect::<Result<Vec<_>>>()?;
                            let fields = schema
                            .fields
                            .iter()
                            .map(|(f, e)| {
                                let idx = block_place
                                    .rows
                                    .iter()
                                    .position(|id| id == &e.field_axis_id)
                                    .ok_or_else(|| missing("field axis"))?;
                                Ok(crate::controller::display::BlockSchemaFieldEntry::from_entry(
                                    f, idx, e,
                                ))
                            })
                            .collect::<Result<Vec<_>>>()?;
                            (keys, fields, vec![])
                        }
                        Schema::RandomSchema(schema) => {
                            let random_entries = schema
                                .key_field
                                .iter()
                                .map(|(k, row_id, col_id, render_id)| {
                                    let row = block_place
                                        .rows
                                        .iter()
                                        .position(|id| id == row_id)
                                        .ok_or_else(|| missing("row"))?;
                                    let col = block_place
                                        .cols
                                        .iter()
                                        .position(|id| id == col_id)
                                        .ok_or_else(|| missing("column"))?;
                                    Ok(BlockSchemaRandomEntry {
                                        key: k.clone(),
                                        row,
                                        col,
                                        render_id: render_id.clone(),
                                    })
                                })
                                .collect::<Result<Vec<_>>>()?;
                            (vec![], vec![], random_entries)
                        }
                    };

                    Ok(BlockSchema {
                        name: s.get_ref_name(),
                        schema_type: match s {
                            Schema::RowSchema(_) => BlockSchemaType::Row,
                            Schema::ColSchema(_) => BlockSchemaType::Col,
                            Schema::RandomSchema(_) => BlockSchemaType::Random,
                        },
                        keys,
                        fields,
                        random_entries,
                        header_idx: header_index(s, &block_place),
                        key_idx: key_index(s, &block_place),
                        unique_together: s
                            .unique_together()
                            .iter()
                            .map(|g| crate::edit_action::UniqueTogetherGroup { fields: g.clone() })
                            .collect(),
                    })
                })
                .transpose()?;

        let mut field_renders = vec![];
        let mut seen_render_ids = HashSet::new();
        for i in block_place.rows.iter() {
            for j in block_place.cols.iter() {
                let cell_id = BlockCellId {
                    block_id,
                    row: *i,
                    col: *j,
                };
                if let Some(render_id) = self
                    .controller
                    .status
                    .block_schema_manager
                    .get_render_id(&self.sheet_id, &cell_id)
                {
                    if !seen_render_ids.insert(render_id.clone()) {
                        continue;
                    }
                    if let Some(info) = self.controller.status.field_render_manager.get(&render_id)
                    {
                        let style = info.style.map(|sid| {
                            let raw_style = self.controller.status.style_manager.get_style(sid);
                            let style_converter = StyleConverter {
                                theme_manager: &self.controller.settings.theme,
                            };
                            style_converter.convert_style(raw_style)
                        });
                        field_renders.push(crate::controller::display::FieldRenderEntry {
                            render_id,
                            style,
                            diy_render: info.diy_render.unwrap_or(false),
                        });
                    }
                }
            }
        }
        let mut cell_values = Vec::new();
        for i in block_place.rows.iter() {
            for j in block_place.cols.iter() {
                let cell_id = CellId::BlockCell(BlockCellId {
                    block_id,
                    row: *i,
                    col: *j,
                });
                let mut shadow_value = None;
                if let Some(shadow_id) = self.controller.sid_assigner.find_shadow_id(
                    self.sheet_id,
                    cell_id,
                    crate::sid_assigner::ShadowKind::Validation,
                ) {
                    let shadow_cell_id = CellId::EphemeralCell(shadow_id);
                    let shadow_cell_value = self.get_value_by_id(&shadow_cell_id)?;
                    shadow_value = Some(shadow_cell_value);
                }
                let cell_value = self.get_value_by_id(&cell_id)?;
                cell_values.push(BlockCellInfo {
                    value: cell_value,
                    shadow_value,
                });
            }
        }
        Ok(BlockInfo {
            analyzes: block_place.analyzes,
            pivot: block_place.pivot.as_ref().map(|p| p.to_parts()),
            analyzed_by: self
                .controller
                .status
                .navigator
                .analyzed_by(&self.sheet_id, block_id),
            sheet_id: self.sheet_id,
            block_id,
            row_start,
            row_cnt,
            col_start,
            col_cnt,
            sheet_idx: self
                .controller
                .status
                .sheet_info_manager
                .get_sheet_idx(&self.sheet_id)
                .unwrap(),
            schema,
            field_renders,
            cells: cell_values,
            description: block_place.description.clone(),
            owner: block_place.owner.clone(),
            modify_policy: block_place.modify_policy,
            permissions: block_place.permissions.clone(),
            origin: block_place.origin.as_deref().cloned(),
            filter: crate::block_manager::filter::info(
                &self.controller.status,
                self.sheet_id,
                block_id,
            ),
        })
    }

    /// The block's internal placement record.
    #[inline]
    pub fn get_block_place(&self, block_id: BlockId) -> Result<&BlockPlace> {
        self.controller
            .status
            .navigator
            .get_block_place(&self.sheet_id, &block_id)
            .map_err(|e| e.into())
    }

    /// `(row_count, col_count)`.
    #[inline]
    pub fn get_block_size(&self, block_id: BlockId) -> Result<(usize, usize)> {
        self.controller
            .status
            .navigator
            .get_block_size(&self.sheet_id, &block_id)
            .map_err(|e| e.into())
    }

    /// Sheet `(row, col)` of the block's top-left cell.
    pub fn get_block_master_cell(&self, block_id: BlockId) -> Result<(usize, usize)> {
        let master_cell_id = self
            .controller
            .status
            .navigator
            .get_master_cell(&self.sheet_id, &block_id)?;
        let result = self
            .controller
            .status
            .navigator
            .fetch_normal_cell_idx(&self.sheet_id, &master_cell_id)?;
        Ok(result)
    }

    /// The block's own row id at 0-based offset `row_idx` within the block.
    pub fn get_block_row_id(&self, block_id: BlockId, row_idx: usize) -> Result<RowId> {
        self.controller
            .status
            .navigator
            .fetch_block_row_id(&self.sheet_id, &block_id, row_idx)
            .map_err(|e| e.into())
    }

    /// The block's own column id at 0-based offset `col_idx` within the block.
    pub fn get_block_col_id(&self, block_id: BlockId, col_idx: usize) -> Result<ColId> {
        self.controller
            .status
            .navigator
            .fetch_block_col_id(&self.sheet_id, &block_id, col_idx)
            .map_err(|e| e.into())
    }

    /// The stable id of the cell at a position (a block cell inside a block).
    pub fn get_cell_id(&self, row: usize, col: usize) -> Result<CellId> {
        self.controller
            .status
            .navigator
            .fetch_cell_id(&self.sheet_id, row, col)
            .map_err(|e| e.into())
    }

    /// Search the block column `col_idx` from `row_idx` upward (inclusive,
    /// 0-based within the block) for the nearest appendix with this
    /// `craft_id` and `tag`.
    pub fn lookup_appendix_upward(
        &self,
        block_id: BlockId,
        row_idx: usize,
        col_idx: usize,
        craft_id: &str,
        tag: u8,
    ) -> Option<AppendixWithCell> {
        let lookup = |r: usize, c: usize| {
            let block_cell_id = self
                .controller
                .status
                .navigator
                .fetch_block_cell_id(&self.sheet_id, &block_id, r, c)
                .ok()?;
            self.controller
                .status
                .exclusive_manager
                .appendix_manager
                .get(self.sheet_id, &block_cell_id)
                .and_then(|appendices| {
                    appendices
                        .iter()
                        .find(|appendix| appendix.craft_id == craft_id && appendix.tag == tag)
                        .map(|appendix| AppendixWithCell {
                            appendix: appendix.clone(),
                            sheet_id: self.sheet_id,
                            block_id,
                            row_idx: r,
                            col_idx: c,
                        })
                })
        };
        for r in (0..=row_idx).rev() {
            if let Some(appendix) = lookup(r, col_idx) {
                return Some(appendix);
            }
        }
        None
    }
}

#[inline]
fn advance(reverse: bool, curr: usize) -> usize {
    if reverse { curr - 1 } else { curr + 1 }
}

fn build_comment_person(comments: &InternalComments, person_id: &PersonId) -> CommentPerson {
    match comments.get_person(person_id) {
        Some(p) => CommentPerson {
            display_name: p.display_name.clone(),
            user_id: p.user_id.clone(),
            provider_id: p.provider_id.clone(),
        },
        None => CommentPerson {
            display_name: String::new(),
            user_id: None,
            provider_id: None,
        },
    }
}

fn build_comment_note(comments: &InternalComments, note: &InternalNote) -> CommentNote {
    CommentNote {
        id: note.id.clone(),
        author: build_comment_person(comments, &note.person),
        dt: note.dt.clone(),
        content: note.text.clone(),
        parent_id: note.parent.clone(),
        mentions: note
            .mentions
            .iter()
            .map(|m| CommentMentionInfo {
                start: m.start,
                len: m.len,
                person: build_comment_person(comments, &m.person),
            })
            .collect(),
        resolved: note.resolved,
    }
}

/// A schema's header line as a block-relative INDEX, for reporting.
///
/// The schema stores the line's stable id — that is what makes classification
/// independent of the navigator — but a host counts lines from the block's
/// corner, so the id is resolved here rather than leaking outward.
fn header_index(
    schema: &crate::block_manager::schema_manager::schema::Schema,
    bp: &crate::navigator::BlockPlace,
) -> Option<usize> {
    use crate::block_manager::schema_manager::schema::{Schema, SchemaTrait};
    let header = schema.header_line()?;
    let lines = match schema {
        Schema::RowSchema(_) => &bp.rows,
        Schema::ColSchema(_) => &bp.cols,
        Schema::RandomSchema(_) => return None,
    };
    lines.iter().position(|l| *l == header)
}

/// A schema's key line as a block-relative INDEX along the FIELD axis, for
/// reporting.
///
/// The axis is the point. A row schema's records are rows, so its fields run
/// along COLUMNS and its key is one of them; a column schema is the transpose.
/// Either way this counts on the same axis as `BlockSchemaFieldEntry::idx`,
/// which is what makes "the field sitting in the key line" a lookup a host can
/// actually perform:
///
/// ```ignore
/// schema.fields.find(|f| f.idx == schema.key_idx)
/// ```
///
/// Reported because the engine was the only thing that knew it. `BlockSchema`
/// carried `keys[].idx`, which counts along the RECORD axis (which row a key
/// cell is on), and every host that needed the key COLUMN reached for that
/// instead — the only key index there was. It works out to the same number
/// for a plain table, and silently does not for a block with a header line:
/// `build__refresh_pivot` picked the field in column 1, wrote that name over
/// the pivot's key column, and `BLOCKREF` began answering with the group
/// label instead of the number. Two more call sites had the same mistake
/// waiting in them. Projecting the real thing is what retires the class.
///
/// `None` for a random schema, which has no key axis.
fn key_index(
    schema: &crate::block_manager::schema_manager::schema::Schema,
    bp: &crate::navigator::BlockPlace,
) -> Option<usize> {
    use crate::block_manager::schema_manager::schema::Schema;
    match schema {
        Schema::RowSchema(s) => bp.cols.iter().position(|c| *c == s.key),
        Schema::ColSchema(s) => bp.rows.iter().position(|r| *r == s.key),
        Schema::RandomSchema(_) => None,
    }
}

#[cfg(test)]
mod boundary_tests {
    use super::boundary_1d;
    use std::collections::BTreeSet;

    fn occ(rows: &[usize]) -> BTreeSet<usize> {
        rows.iter().copied().collect()
    }

    #[test]
    fn next_data_cell_forward() {
        // Data at 3 and 7; from 0 we stop at the nearest one ahead.
        let o = occ(&[3, 7]);
        assert_eq!(boundary_1d(0, &o, &[], true), Some(3));
        assert_eq!(boundary_1d(3, &o, &[], true), Some(7));
        // Nothing past 7 -> no boundary.
        assert_eq!(boundary_1d(7, &o, &[], true), None);
    }

    #[test]
    fn next_data_cell_backward() {
        let o = occ(&[3, 7]);
        assert_eq!(boundary_1d(10, &o, &[], false), Some(7));
        assert_eq!(boundary_1d(7, &o, &[], false), Some(3));
        // No data above row 3 -> fall back to the start edge 0 (Up/Left).
        assert_eq!(boundary_1d(3, &o, &[], false), Some(0));
        // Already at the start edge -> nowhere to go.
        assert_eq!(boundary_1d(0, &o, &[], false), None);
    }

    #[test]
    fn backward_falls_back_to_start_forward_does_not() {
        // Empty line: Up/Left jump to 0; Down/Right find nothing -> None.
        assert_eq!(boundary_1d(5, &occ(&[]), &[], false), Some(0));
        assert_eq!(boundary_1d(5, &occ(&[]), &[], true), None);
    }

    #[test]
    fn inside_block_jumps_to_far_edge() {
        let blocks = [(5usize, 9usize)];
        // From inside (6) going down -> bottom edge 9.
        assert_eq!(boundary_1d(6, &occ(&[]), &blocks, true), Some(9));
        // From inside (6) going up -> top edge 5.
        assert_eq!(boundary_1d(6, &occ(&[]), &blocks, false), Some(5));
    }

    #[test]
    fn approach_block_stops_before_entering() {
        let blocks = [(5usize, 9usize)];
        // A gap precedes the block: stop at 4, the cell just before it.
        assert_eq!(boundary_1d(0, &occ(&[]), &blocks, true), Some(4));
        // Already adjacent (at 4): next press enters and jumps to far edge 9.
        assert_eq!(boundary_1d(4, &occ(&[]), &blocks, true), Some(9));
        // At the bottom edge (9): leaving -> nothing further -> None.
        assert_eq!(boundary_1d(9, &occ(&[]), &blocks, true), None);
    }

    #[test]
    fn inside_a_run_goes_to_its_end() {
        // A filled stretch 0..=9, then a gap, then 14..=16.
        let o: BTreeSet<usize> = (0..10).chain(14..17).collect();
        // Down inside the run: to its last cell, not the next one.
        assert_eq!(boundary_1d(0, &o, &[], true), Some(9));
        assert_eq!(boundary_1d(4, &o, &[], true), Some(9));
        // At the run's end: across the gap to the next run's first cell.
        assert_eq!(boundary_1d(9, &o, &[], true), Some(14));
        // From a gap: to the next data cell.
        assert_eq!(boundary_1d(11, &o, &[], true), Some(14));
        assert_eq!(boundary_1d(14, &o, &[], true), Some(16));
        assert_eq!(boundary_1d(16, &o, &[], true), None);
        // Up mirrors it.
        assert_eq!(boundary_1d(16, &o, &[], false), Some(14));
        assert_eq!(boundary_1d(14, &o, &[], false), Some(9));
        assert_eq!(boundary_1d(5, &o, &[], false), Some(0));
        assert_eq!(boundary_1d(20, &o, &[], false), Some(16));
    }

    #[test]
    fn a_run_stops_before_a_block() {
        // Data 0..=7 running into a block that starts after a gap at 9.
        let o: BTreeSet<usize> = (0..8).collect();
        let blocks = [(9usize, 12usize)];
        assert_eq!(boundary_1d(0, &o, &blocks, true), Some(7));
        // A run long enough to reach past the block's pre-edge stops there.
        let long: BTreeSet<usize> = (0..12).collect();
        assert_eq!(boundary_1d(0, &long, &[(15usize, 18usize)], true), Some(11));
    }

    #[test]
    fn data_before_block_wins_when_closer() {
        let blocks = [(10usize, 15usize)];
        // Data at 8 is closer than the block's pre-edge (9).
        assert_eq!(boundary_1d(0, &occ(&[8]), &blocks, true), Some(8));
        // Without that data cell, stop just before the block at 9.
        assert_eq!(boundary_1d(0, &occ(&[]), &blocks, true), Some(9));
    }
}

/// Render a number with an Excel number-format code, falling back to the plain
/// JavaScript-style representation for General / unsupported codes. Shared by
/// chart category labels and data labels so both read like the sheet.
fn format_with(fmt: Option<&str>, n: f64) -> String {
    match fmt {
        Some(f) if !f.is_empty() && !f.eq_ignore_ascii_case("general") => {
            ssf_rs::format(f, &ssf_rs::Value::Num(n), false)
                .unwrap_or_else(|_| ssf_rs::jsnum::to_string_js(n))
        }
        _ => ssf_rs::jsnum::to_string_js(n),
    }
}

fn axis_scale_info(
    s: &logisheets_workbook::prelude::AxisScale,
) -> crate::controller::display::ChartAxisScaleInfo {
    crate::controller::display::ChartAxisScaleInfo {
        min: s.min,
        max: s.max,
        log_base: s.log_base,
        reversed: s.reversed,
        major_unit: s.major_unit,
        minor_unit: s.minor_unit,
    }
}
