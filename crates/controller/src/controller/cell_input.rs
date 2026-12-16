//! How a cell changed between two states of the workbook: what was typed
//! into it (its input) against what it shows (its value). The temp review
//! judges every step's cells this way, once, when the step is recorded.

use std::collections::HashSet;

use logisheets_base::{BlockCellId, BlockId, CellId, SheetId};
use logisheets_parser::unparse;

use super::display::Value as DisplayValue;
use super::status::Status;
use crate::connectors::NameFetcher;

/// A step's cells, judged against the state the step began from.
#[derive(Debug, Clone, Default)]
pub struct StepCells {
    /// Cells someone wrote: their input changed.
    pub written: HashSet<(SheetId, CellId)>,
    /// Cells whose value moved without their input changing (formula
    /// dependents). A cell the step merely touched — a block row operation
    /// marks every cell of the block — is neither.
    pub recalculated: usize,
}

/// What a block held when a step removed it, so the review can say what went
/// with it. Read once, when the step is recorded, from the state the step
/// began from: the cost is the block's size, never the sheet's.
#[derive(Debug, Clone, Default)]
pub struct BlockHeld {
    /// Its cells that had a value.
    pub count: usize,
    /// The first few of those values, row by row.
    pub sample: Vec<DisplayValue>,
}

/// How many values `BlockHeld::sample` keeps.
const HELD_SAMPLE: usize = 3;

impl BlockHeld {
    pub fn read(status: &Status, sheet_id: SheetId, block_id: BlockId) -> BlockHeld {
        let mut out = BlockHeld::default();
        let Ok(bp) = status.navigator.get_block_place(&sheet_id, &block_id) else {
            return out;
        };
        for row in bp.rows.iter() {
            for col in bp.cols.iter() {
                let cell = CellId::BlockCell(BlockCellId {
                    block_id,
                    row: *row,
                    col: *col,
                });
                let v = read_display_value(status, sheet_id, &cell);
                if v == DisplayValue::Empty {
                    continue;
                }
                out.count += 1;
                if out.sample.len() < HELD_SAMPLE {
                    out.sample.push(v);
                }
            }
        }
        out
    }
}

impl StepCells {
    pub fn judge(before: &Status, after: &Status, cells: &HashSet<(SheetId, CellId)>) -> StepCells {
        let mut out = StepCells::default();
        for key @ (sheet_id, cell_id) in cells {
            if input_changed(before, after, *sheet_id, cell_id) {
                out.written.insert(*key);
            } else if read_display_value(before, *sheet_id, cell_id)
                != read_display_value(after, *sheet_id, cell_id)
            {
                out.recalculated += 1;
            }
        }
        out
    }
}

/// What was typed into a cell: its formula (normalised text, no `=`) or,
/// when it has none, its literal value. Two statuses disagree on a cell's
/// input exactly when someone wrote to it; a value that moved while the
/// input stayed put was recalculated.
#[derive(Debug, PartialEq)]
pub(crate) enum CellInput {
    Formula(String),
    Literal(DisplayValue),
}

impl CellInput {
    pub(crate) fn formula(&self) -> Option<String> {
        match self {
            CellInput::Formula(f) => Some(f.clone()),
            CellInput::Literal(_) => None,
        }
    }
}

pub(crate) fn cell_input(status: &Status, sheet_id: SheetId, cell_id: &CellId) -> CellInput {
    cell_input_seen_from(status, status, sheet_id, cell_id)
}

/// A cell's input as held in `status`, with any formula written out through
/// `view`'s ids-to-positions. Formulas store references by row/column id, so
/// a formula nobody rewrote reads the same from either side however lines
/// moved — `SUM(A1:A6)` from before a row went in reads as today's
/// `SUM(A1:A7)`. Comparing text written out from one side alone would call
/// every reference shift a write.
pub(crate) fn cell_input_seen_from(
    status: &Status,
    view: &Status,
    sheet_id: SheetId,
    cell_id: &CellId,
) -> CellInput {
    if let Some(node) = status.formula_manager.formulas.get(&(sheet_id, *cell_id)) {
        let mut fetcher = NameFetcher {
            func_manager: &view.func_id_manager,
            sheet_id_manager: &view.sheet_id_manager,
            external_links_manager: &view.external_links_manager,
            text_id_manager: &view.text_id_manager,
            name_id_manager: &view.name_id_manager,
            navigator: &view.navigator,
            range_manager: &view.range_manager,
            cube_manager: &view.cube_manager,
            ext_ref_manager: &view.ext_ref_manager,
            block_schema_manager: &view.block_schema_manager,
        };
        if let Ok(f) = unparse::unparse(node, &mut fetcher, sheet_id) {
            return CellInput::Formula(f);
        }
        // Something it refers to is gone from `view`: read it as written.
        if !std::ptr::eq(status, view) {
            return cell_input(status, sheet_id, cell_id);
        }
    }
    CellInput::Literal(read_display_value(status, sheet_id, cell_id))
}

/// Whether someone wrote to the cell between `before` and `after`: its
/// literal changed, or its formula did beyond references that moved.
pub(crate) fn input_changed(
    before: &Status,
    after: &Status,
    sheet_id: SheetId,
    cell_id: &CellId,
) -> bool {
    cell_input_seen_from(before, after, sheet_id, cell_id) != cell_input(after, sheet_id, cell_id)
}

/// Read a single cell's display value from a specific Status. The temp
/// branch and the fork (main) branch are both `Status` instances — this
/// helper lets `get_temp_status_changes` resolve old/new values without
/// going through `Worksheet` (which is tied to the live status only).
pub(crate) fn read_display_value(
    status: &Status,
    sheet_id: SheetId,
    cell_id: &CellId,
) -> DisplayValue {
    let Some(cell) = status.container.get_cell(sheet_id, cell_id) else {
        return DisplayValue::Empty;
    };
    match cell.value {
        logisheets_base::CellValue::Blank => DisplayValue::Empty,
        logisheets_base::CellValue::Boolean(b) => DisplayValue::Bool(b),
        logisheets_base::CellValue::Error(ref e) => DisplayValue::Error(e.to_string()),
        logisheets_base::CellValue::String(ref s) => match status.text_id_manager.get_string(s) {
            Some(r) => DisplayValue::Str(r),
            None => DisplayValue::Str(String::new()),
        },
        logisheets_base::CellValue::Number(n) => DisplayValue::Number(n),
        logisheets_base::CellValue::InlineStr(ref rst) => DisplayValue::Str(rst.plain_text()),
        logisheets_base::CellValue::FormulaStr(ref s) => DisplayValue::Str(s.as_ref().clone()),
    }
}
