use crate::Error;

use super::{RangeExecCtx, RangeExecutor, RangeUpdateType};
use logisheets_base::{
    BlockRange, EphemeralId, NormalRange, Range, RangeId, SheetId, errors::BasicError,
};

pub fn input<C>(
    exec_ctx: RangeExecutor,
    sheet: SheetId,
    row: usize,
    col: usize,
    ctx: &C,
) -> Result<RangeExecutor, Error>
where
    C: RangeExecCtx,
{
    let mut normal_func = |range: &NormalRange, _: &RangeId| -> Result<RangeUpdateType, Error> {
        Ok(match range {
            NormalRange::Single(_) => RangeUpdateType::None,
            NormalRange::RowRange(start, end) => {
                // Stale-endpoint defense: deleted row/col ids leave
                // dangling endpoints in registered ranges that pre-fix
                // would panic via `.unwrap()`. Mark such ranges
                // `Removed` so the range_manager GCs them on this pass
                // instead of carrying the dead entry forward.
                let Ok(start_idx) = ctx.fetch_row_index(&sheet, start) else {
                    return Ok(RangeUpdateType::Removed);
                };
                let Ok(end_idx) = ctx.fetch_row_index(&sheet, end) else {
                    return Ok(RangeUpdateType::Removed);
                };
                if start_idx <= row && row <= end_idx {
                    RangeUpdateType::Dirty
                } else {
                    RangeUpdateType::None
                }
            }
            NormalRange::ColRange(start, end) => {
                let Ok(start_idx) = ctx.fetch_col_index(&sheet, start) else {
                    return Ok(RangeUpdateType::Removed);
                };
                let Ok(end_idx) = ctx.fetch_col_index(&sheet, end) else {
                    return Ok(RangeUpdateType::Removed);
                };
                if start_idx <= row && row <= end_idx {
                    RangeUpdateType::Dirty
                } else {
                    RangeUpdateType::None
                }
            }
            NormalRange::AddrRange(start, end) => {
                let Ok((start_row, start_col)) = ctx.fetch_normal_cell_index(&sheet, start) else {
                    return Ok(RangeUpdateType::Removed);
                };
                let Ok((end_row, end_col)) = ctx.fetch_normal_cell_index(&sheet, end) else {
                    return Ok(RangeUpdateType::Removed);
                };
                if start_row <= row && row <= end_row && start_col <= col && col <= end_col {
                    RangeUpdateType::Dirty
                } else {
                    RangeUpdateType::None
                }
            }
        })
    };
    let exec_ctx = exec_ctx.multi_normal_range_update(&sheet, &mut normal_func)?;

    let mut block_range_func = |range: &BlockRange,
                                _: &RangeId|
     -> Result<RangeUpdateType, Error> {
        Ok(match range {
            BlockRange::Single(_) => RangeUpdateType::None,
            BlockRange::AddrRange(start, end) => {
                // `DeleteRowsInBlock` (and column siblings) remove the
                // underlying RowId/ColId but registered AddrRange
                // entries here still point at the now-dead endpoints.
                // Resolving them returns `CannotFindIdxInBlock`. Drop
                // the stale range — it can no longer correspond to a
                // live cell so no formula can reach it.
                let Ok((start_row, start_col)) = ctx.fetch_block_cell_index(&sheet, start) else {
                    return Ok(RangeUpdateType::Removed);
                };
                let Ok((end_row, end_col)) = ctx.fetch_block_cell_index(&sheet, end) else {
                    return Ok(RangeUpdateType::Removed);
                };
                if start_row <= row && row <= end_row && start_col <= col && col <= end_col {
                    RangeUpdateType::Dirty
                } else {
                    RangeUpdateType::None
                }
            }
        })
    };
    let mut result = exec_ctx.multi_block_range_update(&sheet, &mut block_range_func)?;
    let this_cell_id = ctx.fetch_cell_id(&sheet, row, col)?;
    let range_id = result
        .manager
        .get_range_id(&sheet, &Range::from(this_cell_id));
    result.trigger = Some((sheet, range_id));
    // result.dirty_ranges.insert((sheet, range_id));
    Ok(result)
}

pub fn input_ephemeral(
    exec_ctx: RangeExecutor,
    sheet: SheetId,
    id: EphemeralId,
) -> Result<RangeExecutor, BasicError> {
    let mut result = exec_ctx;
    let range_id = result.manager.get_range_id(&sheet, &Range::Ephemeral(id));
    result.trigger = Some((sheet, range_id));
    // result.dirty_ranges.insert((sheet, range_id));
    Ok(result)
}
