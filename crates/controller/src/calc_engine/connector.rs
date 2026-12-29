use logisheets_base::{
    BlockCellId, CellId, FuncId, Range, RangeId, SheetId, async_func::AsyncFuncCommitTrait,
    block_ref::BlockRefTrait, get_curr_addr::GetCurrAddrTrait, set_curr_cell::SetCurrCellTrait,
};
use logisheets_parser::ast;

use super::calculator::calc_vertex::{CalcValue, CalcVertex, Value};
use logisheets_base::BlockId;
use logisheets_base::matrix_value::MatrixValue;

/// Identifies one `BLOCKREFS(…)` read: which block, and the key and field
/// patterns as evaluated. Two reads with the same key yield the same matrix
/// for as long as nothing in that block is written.
pub type BlockRangeKey = (SheetId, BlockId, String, String);

use crate::errors::Result;

pub trait Connector:
    AsyncFuncCommitTrait + GetCurrAddrTrait + SetCurrCellTrait + BlockRefTrait
{
    fn convert(&mut self, v: &ast::CellReference) -> CalcVertex;
    fn get_calc_value(&mut self, vertex: CalcVertex) -> CalcValue;
    // fn get_text(&self, tid: &TextId) -> Result<String>;
    fn get_func_name(&self, fid: &FuncId) -> Result<String>;
    fn get_cell_idx(&self, sheet_id: SheetId, cell_id: &CellId) -> Result<(usize, usize)>;
    fn get_cell_id(&self, sheet_id: SheetId, row: usize, col: usize) -> Result<CellId>;
    fn get_sheet_id_by_name(&self, name: &str) -> Result<SheetId>;

    /// The unparsed formula text of a cell (without the leading `=`), or `None`
    /// when the cell carries no formula. Backs the `FORMULATEXT` function.
    fn get_formula_string(&self, sheet_id: SheetId, cell_id: &CellId) -> Option<String>;

    /// Whether a cell carries a formula. Backs the `ISFORMULA` function — a
    /// presence check that (unlike `get_formula_string`) never depends on the
    /// formula being serializable.
    fn has_formula(&self, sheet_id: SheetId, cell_id: &CellId) -> bool;
    fn commit_calc_values(&mut self, vertex: (SheetId, CellId), result: CalcValue);

    /// A `BLOCKREFS` result already built during this calculation pass.
    ///
    /// Every per-row rule over a column — the generated `unique` check is one
    /// per record — reads the SAME whole column, so a pass validating n rows
    /// used to build that column n times. The default keeps no cache, which is
    /// always correct.
    fn cached_block_range(&self, _key: &BlockRangeKey) -> Option<MatrixValue<Value>> {
        None
    }

    /// Offer a freshly built `BLOCKREFS` result for reuse within this pass. An
    /// implementation that caches MUST drop a block's entries whenever it
    /// writes a cell of that block, or a later read sees the old values.
    fn cache_block_range(&mut self, _key: BlockRangeKey, _matrix: MatrixValue<Value>) {}

    /// The cells of field `field_id` in the `count` records that end at the
    /// record keyed `key`, oldest first, in the block's record order; fewer
    /// when the block starts sooner. `None` when no record has that key.
    /// Backs `BLOCKWINDOW`.
    fn block_window(
        &mut self,
        _sheet_id: SheetId,
        _block_id: BlockId,
        _field_id: logisheets_base::BlockFieldId,
        _key: &str,
        _count: usize,
    ) -> Option<Vec<BlockCellId>> {
        None
    }
    /// Whether a filter hides the row; with `by_hand`, whether anything does.
    /// Backs `SUBTOTAL` and `AGGREGATE`.
    fn is_row_hidden(&mut self, _sheet_id: SheetId, _row: usize, _by_hand: bool) -> bool {
        false
    }
    fn is_async_func(&self, func_name: &str) -> bool;
    fn get_range(&self, sheet_id: &SheetId, range: &RangeId) -> Option<Range>;
    fn get_active_sheet(&self) -> SheetId;

    fn get_block_cell_value(
        &mut self,
        sheet_id: SheetId,
        cell_id: BlockCellId,
    ) -> Option<CalcValue>;

    // This is always used in calculating the functions like RAND and TODAY.
    // These functions should be calculated every time the engine runs.
    // So every time these functions are calculated the current cell should marked as dirty cells in the next process.
    fn set_curr_as_dirty(&mut self) -> Result<()>;
}
