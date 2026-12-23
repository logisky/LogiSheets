use crate::Error;
use crate::range_manager::{ctx::RangeExecCtx, executors::occupy_addr_range};

use super::RangeExecutor;
use logisheets_base::{BlockId, SheetId};

pub fn resize_block<C>(
    exec_ctx: RangeExecutor,
    sheet_id: SheetId,
    block: BlockId,
    new_row_cnt: Option<usize>,
    new_col_cnt: Option<usize>,
    ctx: &C,
) -> Result<RangeExecutor, Error>
where
    C: RangeExecCtx,
{
    let master_cell = ctx.get_master_cell(sheet_id, block)?;
    let (old_row_cnt, old_col_cnt) = ctx.get_block_size(sheet_id, block)?;

    let new_row_cnt = new_row_cnt.unwrap_or(old_row_cnt);
    let new_col_cnt = new_col_cnt.unwrap_or(old_col_cnt);

    let mut result = exec_ctx;

    if new_row_cnt > old_row_cnt || new_col_cnt > old_col_cnt {
        let (master_row, master_col) = ctx.fetch_normal_cell_index(&sheet_id, &master_cell)?;
        let end_cell = ctx.fetch_norm_cell_id(
            &sheet_id,
            master_row + new_row_cnt - 1,
            master_col + new_col_cnt - 1,
        )?;
        // If the new block is larger than the old block, we need to occupy the new block
        result = occupy_addr_range(result, sheet_id, master_cell, end_cell, ctx)?;
    }
    // The ranges on the block itself: `block_lines::follow_block_lines`.
    Ok(result)
}
