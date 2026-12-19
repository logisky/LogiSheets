mod convert_to_block;
mod delete_block_line;
mod delete_line;
mod delete_sheet;
mod input;
mod insert_block_line;
mod insert_line;
mod occupy_addr_range;
mod remove_block;
mod resize_block;
mod utils;
use std::collections::HashSet;

use convert_to_block::convert_to_block;
use delete_block_line::delete_block_line;
use delete_line::delete_line;
use delete_sheet::delete_sheet;
use input::{input, input_ephemeral};
use insert_block_line::insert_block_line;
use insert_line::insert_line;
use logisheets_base::{BlockRange, NormalRange, Range, RangeId, SheetId, errors::BasicError};
use remove_block::remove_block;
use resize_block::resize_block;

use crate::{
    Error, edit_action::EditPayload, range_manager::executors::occupy_addr_range::occupy_addr_range,
};

use super::{ctx::RangeExecCtx, manager::RangeManager};

pub struct RangeExecutor {
    pub manager: RangeManager,
    pub dirty_ranges: HashSet<(SheetId, RangeId)>,
    pub removed_ranges: HashSet<(SheetId, RangeId)>,
    /// The cell an input wrote, as a range. Not registered here: a cell
    /// nothing reads needs no range id, and registering one for every cell
    /// typed in cost a value grid ~120-220 B a cell. The formula executor
    /// registers it only when an edge has to start from it.
    pub trigger: Option<(SheetId, Range)>,
}

impl RangeExecutor {
    pub fn new(manager: RangeManager) -> Self {
        Self {
            manager,
            dirty_ranges: HashSet::new(),
            removed_ranges: HashSet::new(),
            trigger: None,
        }
    }

    pub fn execute<C: RangeExecCtx>(self, ctx: &C, payload: EditPayload) -> Result<Self, Error> {
        match payload {
            EditPayload::MoveBlock(move_block) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(move_block.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                // Moving a block that isn't there is an ordinary bad request:
                // this function already returns Result, so report it instead of
                // unwrapping. `saturating_sub` keeps a zero-sized block (or a
                // move to row/col 0) from underflowing the end coordinates.
                let (row_cnt, col_cnt) = ctx.get_block_size(sheet_id, move_block.id)?;
                if ctx.any_other_blocks_in(
                    sheet_id,
                    move_block.id,
                    move_block.new_master_row,
                    move_block.new_master_col,
                    (row_cnt + move_block.new_master_row).saturating_sub(1),
                    (col_cnt + move_block.new_master_col).saturating_sub(1),
                ) {
                    Ok(self)
                } else {
                    let start = ctx.fetch_norm_cell_id(
                        &sheet_id,
                        move_block.new_master_row,
                        move_block.new_master_col,
                    )?;
                    let end = ctx.fetch_norm_cell_id(
                        &sheet_id,
                        move_block.new_master_row + row_cnt - 1,
                        move_block.new_master_col + col_cnt - 1,
                    )?;
                    occupy_addr_range(self, sheet_id, start, end, ctx)
                }
            }
            EditPayload::ResizeBlock(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                resize_block(self, sheet_id, p.id, p.new_row_cnt, p.new_col_cnt, ctx)
            }
            EditPayload::RemoveBlock(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                remove_block(self, sheet_id, p.id)
            }
            EditPayload::CreateBlock(create_block) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(create_block.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let start = ctx.fetch_norm_cell_id(
                    &sheet_id,
                    create_block.master_row,
                    create_block.master_col,
                )?;
                let end = ctx.fetch_norm_cell_id(
                    &sheet_id,
                    create_block.master_row + create_block.row_cnt - 1,
                    create_block.master_col + create_block.col_cnt - 1,
                )?;
                occupy_addr_range(self, sheet_id, start, end, ctx)
            }
            EditPayload::ConvertBlock(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                convert_to_block(
                    self,
                    sheet_id,
                    p.id,
                    p.master_row,
                    p.master_col,
                    p.row_cnt,
                    p.col_cnt,
                    ctx,
                )
            }
            EditPayload::CreateLink(p) => {
                // Source range is on `sheet_id`; the backing block may be on a
                // DIFFERENT sheet (`tgt_sheet`) — a cross-sheet link. Absent
                // `block_sheet_idx`, the block is on the source sheet (same-sheet).
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let tgt_sheet = ctx
                    .fetch_sheet_id_by_index(p.block_sheet_idx.unwrap_or(p.sheet_idx))
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let (blk_rows, blk_cols) = ctx.get_block_size(tgt_sheet, p.block_id)?;
                // Equal-column invariant: the source's width must match the block.
                if p.col_cnt != blk_cols || blk_rows == 0 {
                    return Ok(self);
                }
                let s0 = ctx.fetch_norm_cell_id(&sheet_id, p.master_row, p.master_col)?;
                let s1 = ctx.fetch_norm_cell_id(
                    &sheet_id,
                    p.master_row + p.row_cnt - 1,
                    p.master_col + p.col_cnt - 1,
                )?;
                let source = NormalRange::AddrRange(s0, s1);
                // Target = the block's full extent on ITS sheet; AddrRange by
                // stable block cell ids so interior row insertion (growth) extends
                // it automatically.
                let b0 = ctx.fetch_block_cell_id(&tgt_sheet, &p.block_id, 0, 0)?;
                let b1 =
                    ctx.fetch_block_cell_id(&tgt_sheet, &p.block_id, blk_rows - 1, blk_cols - 1)?;
                let target = BlockRange::AddrRange(b0, b1);

                let mut exec = self;
                // Register the link. Resolution (record column → block, or invalid
                // reference → #VALUE) happens at calc/dependency time against this
                // links map — the formulas keep their literal ranges. So we just
                // DIRTY every existing formula whose range touches the new region
                // so it re-resolves now; the dependency EDGES are rebuilt right
                // after, in the formula executor's `CreateLink` arm.
                exec.manager.add_link(&sheet_id, source, tgt_sheet, target);
                let nav = crate::range_manager::link::CtxLink(ctx);
                let mut func =
                    |range: &NormalRange, _id: &RangeId| -> Result<RangeUpdateType, Error> {
                        Ok(
                            match crate::range_manager::link::classify(
                                &nav, sheet_id, tgt_sheet, &source, &target, range,
                            ) {
                                Some(_) => RangeUpdateType::Dirty,
                                None => RangeUpdateType::None,
                            },
                        )
                    };
                exec.normal_range_update(&sheet_id, &mut func)
            }
            EditPayload::CellInput(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let res = input(self, sheet_id, p.row, p.col, ctx)?;
                Ok(res)
            }
            // BlockInput must dirty the same range_id any block-cell-aware
            // dependency tracks (Vertex::Block / BlockAll, set in
            // formula_manager when `trigger` resolves to a BlockRange::Single).
            // Without this arm, writes into a block cell — including the
            // round counter in Constants used by BLOCKREF formulas across
            // the workbook — never propagate to dependents.
            EditPayload::BlockInput(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let bcid = ctx.fetch_block_cell_id(&sheet_id, &p.block_id, p.row, p.col)?;
                let (sheet_row, sheet_col) = ctx.fetch_block_cell_index(&sheet_id, &bcid)?;
                let res = input(self, sheet_id, sheet_row, sheet_col, ctx)?;
                Ok(res)
            }
            EditPayload::ReproduceCells(p) => {
                if p.cells.is_empty() {
                    return Ok(self);
                }
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let anchor_x = p.cells[0].coordinate.row;
                let anchor_y = p.cells[0].coordinate.col;
                let mut res = self;
                for cell in p.cells {
                    res = input(
                        res,
                        sheet_id,
                        cell.coordinate.row - anchor_x + p.start_row,
                        cell.coordinate.col - anchor_y + p.start_col,
                        ctx,
                    )?;
                }
                Ok(res)
            }
            EditPayload::EphemeralCellInput(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let res = input_ephemeral(self, sheet_id, p.id)?;
                Ok(res)
            }
            EditPayload::EphemeralCellRemove(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                // Reuse the same range-registration path as input — the
                // range entry needs to exist so depgraph updates can find
                // it; the actual cell removal happens in the container
                // executor.
                let res = input_ephemeral(self, sheet_id, p.id)?;
                Ok(res)
            }
            EditPayload::CellClear(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let res = input(self, sheet_id, p.row, p.col, ctx)?;
                Ok(res)
            }
            EditPayload::DeleteSheet(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                delete_sheet(self, sheet_id, ctx)
            }
            EditPayload::InsertCols(insert_cols) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(insert_cols.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                insert_line(
                    self,
                    sheet_id,
                    false,
                    insert_cols.start,
                    insert_cols.count as u32,
                    ctx,
                )
            }
            EditPayload::DeleteCols(delete_cols) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(delete_cols.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                delete_line(
                    self,
                    sheet_id,
                    false,
                    delete_cols.start,
                    delete_cols.count as u32,
                    ctx,
                )
            }
            EditPayload::InsertRows(insert_rows) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(insert_rows.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                insert_line(
                    self,
                    sheet_id,
                    true,
                    insert_rows.start,
                    insert_rows.count as u32,
                    ctx,
                )
            }
            EditPayload::DeleteRows(delete_rows) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(delete_rows.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                delete_line(
                    self,
                    sheet_id,
                    true,
                    delete_rows.start,
                    delete_rows.count as u32,
                    ctx,
                )
            }
            EditPayload::InsertColsInBlock(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                insert_block_line(
                    self,
                    sheet_id,
                    p.block_id,
                    false,
                    p.start as u32,
                    p.cnt as u32,
                    ctx,
                )
            }
            EditPayload::DeleteColsInBlock(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                delete_block_line(
                    self,
                    sheet_id,
                    p.block_id,
                    false,
                    p.start as u32,
                    p.cnt as u32,
                    ctx,
                )
            }
            EditPayload::InsertRowsInBlock(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                insert_block_line(
                    self,
                    sheet_id,
                    p.block_id,
                    true,
                    p.start as u32,
                    p.cnt as u32,
                    ctx,
                )
            }
            EditPayload::DeleteRowsInBlock(p) => {
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                delete_block_line(
                    self,
                    sheet_id,
                    p.block_id,
                    true,
                    p.start as u32,
                    p.cnt as u32,
                    ctx,
                )
            }
            _ => Ok(self),
        }
    }

    pub fn normal_range_update<F>(self, sheet_id: &SheetId, func: &mut F) -> Result<Self, Error>
    where
        F: FnMut(&NormalRange, &RangeId) -> Result<RangeUpdateType, Error>,
    {
        self.update_normal_ranges(sheet_id, func, false)
    }

    /// `normal_range_update` over the multi-cell ranges only, for an update
    /// that leaves every single-cell range alone (`func` would answer `None`
    /// for each) — an input. Skipping them keeps a bulk input linear.
    pub fn multi_normal_range_update<F>(
        self,
        sheet_id: &SheetId,
        func: &mut F,
    ) -> Result<Self, Error>
    where
        F: FnMut(&NormalRange, &RangeId) -> Result<RangeUpdateType, Error>,
    {
        self.update_normal_ranges(sheet_id, func, true)
    }

    fn update_normal_ranges<F>(
        mut self,
        sheet_id: &SheetId,
        func: &mut F,
        only_multi: bool,
    ) -> Result<Self, Error>
    where
        F: FnMut(&NormalRange, &RangeId) -> Result<RangeUpdateType, Error>,
    {
        let mut to_update = HashSet::new();
        let mut to_remove = HashSet::new();
        let manager = self.manager.get_sheet_range_manager(sheet_id);
        let mut dirty_ranges = self.dirty_ranges;
        let mut removed_ranges = self.removed_ranges;
        let mut to_convert = HashSet::new();
        let ranges: Box<dyn Iterator<Item = (&NormalRange, &RangeId)>> = if only_multi {
            Box::new(manager.multi_normal_ranges.iter().map(|(id, r)| (r, id)))
        } else {
            Box::new(manager.normal_range_to_id.iter())
        };
        for (range, range_id) in ranges {
            match func(range, range_id)? {
                RangeUpdateType::Dirty => {
                    dirty_ranges.insert((*sheet_id, *range_id));
                }
                RangeUpdateType::UpdateTo(new_range) => {
                    dirty_ranges.insert((*sheet_id, new_range.id));
                    to_update.insert(new_range);
                }
                RangeUpdateType::None => {}
                RangeUpdateType::Removed => {
                    to_remove.insert(range_id.clone());
                    dirty_ranges.insert((*sheet_id, *range_id));
                }
                RangeUpdateType::UpdateToBlock(normal_range, block_range) => {
                    dirty_ranges.insert((*sheet_id, *range_id));
                    to_convert.insert((normal_range, block_range));
                }
            }
        }
        to_update.into_iter().for_each(|new_range| {
            if let Range::Normal(range) = new_range.range {
                manager.set_normal_range(new_range.id, range);
            }
        });
        to_remove.into_iter().for_each(|range_id| {
            if manager.remove_normal_range(&range_id).is_some() {
                removed_ranges.insert((*sheet_id, range_id));
            }
        });
        to_convert.into_iter().for_each(|(original, block_range)| {
            manager.convert_normal_range_to_block_range(original, block_range);
        });
        Ok(RangeExecutor {
            manager: self.manager,
            removed_ranges,
            dirty_ranges,
            trigger: self.trigger,
        })
    }

    pub fn block_range_update<F>(self, sheet_id: &SheetId, func: &mut F) -> Result<Self, Error>
    where
        F: FnMut(&BlockRange, &RangeId) -> Result<RangeUpdateType, Error>,
    {
        self.update_block_ranges(sheet_id, func, false)
    }

    /// [`Self::block_range_update`] over the multi-cell block ranges only, for
    /// a `func` that leaves every single-cell range alone.
    pub fn multi_block_range_update<F>(
        self,
        sheet_id: &SheetId,
        func: &mut F,
    ) -> Result<Self, Error>
    where
        F: FnMut(&BlockRange, &RangeId) -> Result<RangeUpdateType, Error>,
    {
        self.update_block_ranges(sheet_id, func, true)
    }

    fn update_block_ranges<F>(
        mut self,
        sheet_id: &SheetId,
        func: &mut F,
        only_multi: bool,
    ) -> Result<Self, Error>
    where
        F: FnMut(&BlockRange, &RangeId) -> Result<RangeUpdateType, Error>,
    {
        let mut dirty_ranges = self.dirty_ranges;
        let mut removed_ranges = self.removed_ranges;
        let mut to_update = HashSet::new();
        let mut to_remove = HashSet::new();
        let manager = self.manager.get_sheet_range_manager(sheet_id);
        let ranges: Box<dyn Iterator<Item = (&BlockRange, &RangeId)>> = if only_multi {
            Box::new(manager.multi_block_ranges.iter().map(|(id, r)| (r, id)))
        } else {
            Box::new(manager.block_range_to_id.iter())
        };
        for (range, range_id) in ranges {
            match func(range, range_id)? {
                RangeUpdateType::Dirty => {
                    dirty_ranges.insert((*sheet_id, *range_id));
                }
                RangeUpdateType::UpdateTo(new_range) => {
                    dirty_ranges.insert((*sheet_id, new_range.id));
                    to_update.insert(new_range);
                }
                RangeUpdateType::None => {}
                RangeUpdateType::Removed => {
                    to_remove.insert(range_id.clone());
                }
                RangeUpdateType::UpdateToBlock(_, _) => {}
            }
        }
        to_update.into_iter().for_each(|new_range| {
            if let Range::Block(range) = new_range.range {
                manager.set_block_range(new_range.id, range);
            }
        });
        to_remove.into_iter().for_each(|range_id| {
            if manager.remove_normal_range(&range_id).is_some() {
                removed_ranges.insert((*sheet_id, range_id));
            } else {
                if manager.remove_block_range(&range_id).is_some() {
                    removed_ranges.insert((*sheet_id, range_id));
                }
            }
        });
        Ok(RangeExecutor {
            manager: self.manager,
            dirty_ranges,
            removed_ranges,
            trigger: self.trigger,
        })
    }
}

#[derive(Debug, Clone, Hash, Eq, PartialEq)]
pub struct NewRange {
    pub id: RangeId,
    pub range: Range,
}

pub enum RangeUpdateType {
    Dirty,
    UpdateTo(NewRange),
    UpdateToBlock(NormalRange, BlockRange),
    None,
    Removed,
}
