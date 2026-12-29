use crate::{
    ActionEffect, AppData, BasicError, BlockDataRow, BlockField, BlockFilterValues, BlockId,
    BlockSortOrder, CellCoordinateWithSheet, CellInfo, ColId, DisplayWindow, Error, ErrorMessage,
    FormulaDisplayInfo, PayloadsAction, PivotExcelNote, PivotPlan, PivotSpecParts, RowId, RowInfo,
    SaveFileResult, ShadowCellInfo, SheetCellId, SheetId, SheetInfo, TempStatusDiff, TempStepInfo,
    Workbook, lex_and_fmt, lex_success,
};

use super::{Manager, Transaction};

// ============================================================================
// Transport-agnostic workbook logic. Each function is a thin, serialization-free
// wrapper over `Workbook`, returning typed values (`Result<T, ErrorMessage>` for
// fallible calls, `T` otherwise). It receives `&Manager` / `&mut Manager` from
// whichever transport drives it (browser WASM `handle`, or a native Tauri
// command) so both share one implementation; serialization happens at the edge.
// ============================================================================

/// Open an empty workbook and return the book id every later call needs.
pub fn new_workbook(mgr: &mut Manager) -> usize {
    mgr.new_workbook()
}

/// Parse `buf` as .xlsx into the workbook slot `id`, replacing what was there
/// and resetting its pending payloads. On a parse error the slot is untouched.
/// `id` need not exist yet; a transport normally mints it with [`new_workbook`]
/// first.
pub fn read_file(
    mgr: &mut Manager,
    id: usize,
    name: String,
    buf: &[u8],
) -> Result<(), ErrorMessage> {
    let wb = Workbook::from_file(buf, name).map_err(ErrorMessage::from)?;
    mgr.replace_workbook(id, wb);
    Ok(())
}

/// Serialize workbook `id` to .xlsx bytes.
///
/// `app_data` replaces the workbook's whole app-data list with one entry named
/// `logisheets` before writing, and stays set after the call. With
/// `resolve_block_refs`, block formulas are written as A1 references so another
/// spreadsheet can recalculate them. With `step`, the version right after that
/// history step is written instead of the committed workbook.
pub fn save_file(
    mgr: &mut Manager,
    id: usize,
    app_data: String,
    resolve_block_refs: bool,
    step: Option<u32>,
) -> Result<SaveFileResult, ErrorMessage> {
    let ctrl = mgr.workbook_mut(id)?;
    ctrl.set_app_data(vec![AppData {
        name: "logisheets".to_string(),
        data: app_data,
    }]);
    let format = if resolve_block_refs {
        logisheets_controller::FormulaFormat::Coordinates
    } else {
        logisheets_controller::FormulaFormat::Named
    };
    let data = match step {
        Some(step) => ctrl.save_version(step, format),
        None => ctrl.save_with_format(format),
    }
    .map_err(ErrorMessage::from)?;
    Ok(SaveFileResult { data })
}

pub fn get_app_data(mgr: &Manager, id: usize) -> Result<Vec<AppData>, ErrorMessage> {
    Ok(mgr.workbook(id)?.get_app_data())
}

/// Drop workbook `id`. Releasing an unknown id is a no-op; later calls on it fail.
pub fn release(mgr: &mut Manager, id: usize) {
    mgr.remove(id)
}

pub fn undo(mgr: &mut Manager, id: usize) -> Result<bool, ErrorMessage> {
    Ok(mgr.workbook_mut(id)?.undo())
}

pub fn redo(mgr: &mut Manager, id: usize) -> Result<bool, ErrorMessage> {
    Ok(mgr.workbook_mut(id)?.redo())
}

/// Lock (`Some(key)`) or unlock (`None`) the workbook against writes.
pub fn set_write_lock(
    mgr: &mut Manager,
    id: usize,
    key: Option<String>,
) -> Result<(), ErrorMessage> {
    mgr.workbook_mut(id)?.set_write_lock(key);
    Ok(())
}

/// Undo (`redo == false`) or redo past the write lock, with its key.
pub fn step_with_key(
    mgr: &mut Manager,
    id: usize,
    key: &str,
    redo: bool,
) -> Result<bool, ErrorMessage> {
    mgr.workbook_mut(id)?
        .with_write_lock_key(key, |wb| if redo { wb.redo() } else { wb.undo() })
        .map_err(|msg| ErrorMessage { msg, ty: 10 })
}

pub fn clean_history(mgr: &mut Manager, id: usize) -> Result<(), ErrorMessage> {
    mgr.workbook_mut(id)?.clear_history();
    Ok(())
}

pub fn commit_temp_status(mgr: &mut Manager, id: usize) -> Result<(), ErrorMessage> {
    mgr.workbook_mut(id)?.commit_temp_status();
    Ok(())
}

pub fn clean_temp_status(mgr: &mut Manager, id: usize) -> Result<(), ErrorMessage> {
    mgr.workbook_mut(id)?.clean_temp_status();
    Ok(())
}

pub fn rollback_temp_status(
    mgr: &mut Manager,
    id: usize,
    keep: usize,
) -> Result<bool, ErrorMessage> {
    Ok(mgr.workbook_mut(id)?.rollback_temp_status(keep))
}

pub fn view_temp_step(
    mgr: &mut Manager,
    id: usize,
    step: Option<usize>,
) -> Result<bool, ErrorMessage> {
    Ok(mgr.workbook_mut(id)?.view_temp_step(step))
}

pub fn get_temp_steps(mgr: &Manager, id: usize) -> Result<Vec<TempStepInfo>, ErrorMessage> {
    Ok(mgr.workbook(id)?.get_temp_steps())
}

/// Why the review saved with workbook `id`'s file did not reopen in full, if
/// it did not. See `Workbook::review_issue`.
pub fn get_review_issue(mgr: &Manager, id: usize) -> Result<Option<String>, ErrorMessage> {
    Ok(mgr.workbook(id)?.review_issue().map(str::to_string))
}

/// See `Workbook::set_step_feedback`.
pub fn set_step_feedback(
    mgr: &mut Manager,
    id: usize,
    step: u32,
    feedback: Option<String>,
) -> Result<(), ErrorMessage> {
    mgr.workbook_mut(id)?
        .set_step_feedback(step, feedback)
        .map_err(ErrorMessage::from)
}

pub fn commit_temp_status_with(
    mgr: &mut Manager,
    id: usize,
    meta: crate::StepMeta,
    separate: bool,
) -> Result<(), ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    if separate {
        wb.commit_temp_status_separately();
    } else {
        wb.commit_temp_status_with(meta);
    }
    Ok(())
}

pub fn get_history(mgr: &Manager, id: usize) -> Result<crate::HistoryInfo, ErrorMessage> {
    Ok(mgr.workbook(id)?.get_history())
}

pub fn get_history_changes(
    mgr: &Manager,
    id: usize,
    from: u32,
    to: u32,
) -> Result<TempStatusDiff, ErrorMessage> {
    mgr.workbook(id)?
        .get_history_changes(from, to)
        .map_err(ErrorMessage::from)
}

pub fn view_version(mgr: &mut Manager, id: usize, step: Option<u32>) -> Result<bool, ErrorMessage> {
    mgr.workbook_mut(id)?
        .view_version(step)
        .map_err(ErrorMessage::from)
}

pub fn resume_from(mgr: &mut Manager, id: usize, step: u32) -> Result<bool, ErrorMessage> {
    mgr.workbook_mut(id)?
        .resume_from(step)
        .map_err(ErrorMessage::from)
}

pub fn is_in_temp_mode(mgr: &Manager, id: usize) -> Result<bool, ErrorMessage> {
    Ok(mgr.workbook(id)?.is_in_temp_mode())
}

/// A no-op kept for old callers: the temp branch opens on the first `temp` transaction.
pub fn toggle_status(mgr: &mut Manager, id: usize, use_temp: bool) -> Result<(), ErrorMessage> {
    mgr.workbook_mut(id)?.toggle_status(use_temp);
    Ok(())
}

pub fn batch_get_cell_info_by_id(
    mgr: &mut Manager,
    id: usize,
    ids: Vec<SheetCellId>,
) -> Result<Vec<CellInfo>, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.batch_get_cell_info_by_id(ids)
        .map_err(ErrorMessage::from)
}

pub fn batch_get_cell_coordinate_with_sheet_by_id(
    mgr: &mut Manager,
    id: usize,
    ids: Vec<SheetCellId>,
) -> Result<Vec<CellCoordinateWithSheet>, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.batch_get_cell_coordinate_with_sheet_by_id(ids)
        .map_err(ErrorMessage::from)
}

pub fn get_sheet_name_by_idx(
    mgr: &mut Manager,
    id: usize,
    idx: usize,
) -> Result<String, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.get_sheet_name_by_idx(idx).map_err(ErrorMessage::from)
}

pub fn get_sheet_count(mgr: &Manager, id: usize) -> Result<usize, ErrorMessage> {
    Ok(mgr.workbook(id)?.get_sheet_count())
}

pub fn get_version(mgr: &Manager, id: usize) -> Result<u32, ErrorMessage> {
    Ok(mgr.workbook(id)?.get_version())
}

pub fn get_all_sheet_info(mgr: &Manager, id: usize) -> Result<Vec<SheetInfo>, ErrorMessage> {
    Ok(mgr.workbook(id)?.get_all_sheet_info())
}

pub fn get_formula_function_names(mgr: &Manager, id: usize) -> Result<Vec<String>, ErrorMessage> {
    Ok(mgr.workbook(id)?.get_formula_function_names())
}

pub fn get_row_info(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    row_idx: usize,
) -> Result<RowInfo, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    let ws = wb.get_sheet_by_idx(sheet_idx).map_err(ErrorMessage::from)?;
    Ok(ws
        .get_row_info(row_idx)
        .unwrap_or(RowInfo::default(row_idx)))
}

pub fn check_formula(mgr: &Manager, id: usize, f: String) -> Result<bool, ErrorMessage> {
    Ok(mgr.workbook(id)?.check_formula(f))
}

/// Evaluate `f` for its truth value. Goes through a normal (non-temp) write of
/// an ephemeral cell, so it bumps the version and discards any open temp
/// branch.
pub fn calc_condition(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    f: String,
) -> Result<bool, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.calc_condition(sheet_idx, f).map_err(ErrorMessage::from)
}

pub fn get_cell_id_by_block_ref(
    mgr: &Manager,
    id: usize,
    ref_name: String,
    key: String,
    field: String,
) -> Result<SheetCellId, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.get_cell_id_by_block_ref(&ref_name, &key, &field)
        .map_err(ErrorMessage::from)
}

pub fn export_block_data(
    mgr: &Manager,
    id: usize,
    ref_name: String,
    key_filter: Option<Vec<String>>,
    field_filter: Option<Vec<String>>,
) -> Result<Vec<BlockDataRow>, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.export_block_data(&ref_name, key_filter, field_filter)
        .map_err(ErrorMessage::from)
}

pub fn get_temp_status_changes(mgr: &Manager, id: usize) -> Result<TempStatusDiff, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.get_temp_status_changes().map_err(ErrorMessage::from)
}

pub fn check_bind_block(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    block_id: usize,
    row_count: usize,
    col_count: usize,
) -> Result<bool, ErrorMessage> {
    Ok(mgr
        .workbook_mut(id)?
        .check_bind_block(sheet_idx, block_id, row_count, col_count)
        .is_ok())
}

pub fn get_available_block_id(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
) -> Result<BlockId, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.get_available_block_id(sheet_idx)
        .map_err(ErrorMessage::from)
}

pub fn get_sheet_id(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
) -> Result<SheetId, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.get_worksheet_id(sheet_idx).map_err(ErrorMessage::from)
}

pub fn get_sheet_idx(mgr: &Manager, id: usize, sheet_id: SheetId) -> Result<usize, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.get_sheet_idx_by_id(sheet_id).map_err(ErrorMessage::from)
}

pub fn get_block_values(
    mgr: &Manager,
    id: usize,
    sheet_id: SheetId,
    block_id: BlockId,
    row_ids: Vec<RowId>,
    col_ids: Vec<ColId>,
) -> Result<Vec<String>, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.get_block_values(sheet_id, block_id, &row_ids, &col_ids)
        .map_err(ErrorMessage::from)
}

pub fn get_block_sort_order(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    block_id: BlockId,
    field: String,
    asc: bool,
) -> Result<BlockSortOrder, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.get_block_sort_order(sheet_idx, block_id, &field, asc)
        .map_err(ErrorMessage::from)
}

pub fn get_block_filter_values(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    block_id: BlockId,
    field: String,
    limit: usize,
) -> Result<BlockFilterValues, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    let ws = wb.get_sheet_by_idx(sheet_idx).map_err(ErrorMessage::from)?;
    ws.get_block_filter_values(block_id, &field, limit)
        .map_err(ErrorMessage::from)
}

/// The shape a pivot block should have, and whether it currently has it.
///
/// Read-only, like [`get_block_sort_order`]: it computes, the caller applies.
/// The caller sends the reshape as ONE transaction in the order
/// `design/block-pivot.md` §6 pins — grow, write the keys, bind, shrink —
/// because `#KEY` is captured when the bind materializes each row.
pub fn pivot_plan(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    block_id: BlockId,
) -> Result<PivotPlan, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.pivot_plan(sheet_idx, block_id)
        .map_err(ErrorMessage::from)
}

/// Why a pivot could not be saved as a real Excel pivot table, or `None`.
///
/// Asked BEFORE building, so a recipe can be chosen knowing whether it will
/// survive the trip — rather than discovering after a save that the file
/// degraded to a grid of numbers Excel cannot recompute.
pub fn pivot_excel_note(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    block_id: BlockId,
) -> Result<PivotExcelNote, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.pivot_excel_note(sheet_idx, block_id)
        .map_err(ErrorMessage::from)
}

/// The shape a pivot over `source_block` WOULD have for a recipe no block
/// carries yet — so a host can create a pivot at its right size in ONE
/// transaction, and therefore one undo.
pub fn pivot_plan_for(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    source_block: BlockId,
    spec: PivotSpecParts,
) -> Result<PivotPlan, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.pivot_plan_for(sheet_idx, source_block, &spec)
        .map_err(ErrorMessage::from)
}

/// Whether `actor` may perform `op` on this block — see
/// [`MayModifyBlockParams`]. Read-only: it decides nothing, it only answers,
/// and the host is what actually refuses the edit.
///
/// [`MayModifyBlockParams`]: crate::rpc::message::MayModifyBlockParams
pub fn may_modify_block(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    block_id: BlockId,
    op: crate::BlockOp,
    actor: crate::BlockActor,
) -> Result<bool, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.may_modify_block(sheet_idx, block_id, op, &actor)
        .map_err(ErrorMessage::from)
}

/// Whether writing `proposed` into this cell would break its field's
/// validation rule — see [`CheckFieldValidationParams`].
///
/// The companion to [`may_modify_block`] for `BlockOp::OverrideValidation`:
/// that answers "may this actor write a violating value", this answers
/// "would this value be a violating one". Neither writes anything.
///
/// [`CheckFieldValidationParams`]: crate::rpc::message::CheckFieldValidationParams
pub fn check_field_validation(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    row: usize,
    col: usize,
    proposed: String,
    earlier: Option<Vec<crate::EarlierCellWrite>>,
) -> Result<logisheets_controller::FieldValidationVerdict, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.check_field_validation_after(sheet_idx, row, col, proposed, &earlier.unwrap_or_default())
        .map_err(ErrorMessage::from)
}

/// The data-validation rule covering a cell, if any.
pub fn get_data_validation(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    row: usize,
    col: usize,
) -> Result<Option<logisheets_controller::DataValidationInfo>, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.get_data_validation(sheet_idx, row, col)
        .map_err(ErrorMessage::from)
}

/// Whether writing `proposed` would break the cell's data-validation rule —
/// see [`CheckDataValidationParams`].
///
/// [`CheckDataValidationParams`]: crate::rpc::message::CheckDataValidationParams
pub fn check_data_validation(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    row: usize,
    col: usize,
    proposed: String,
) -> Result<logisheets_controller::DataValidationVerdict, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.check_data_validation(sheet_idx, row, col, proposed)
        .map_err(ErrorMessage::from)
}

/// Where the link in a cell goes — a stored hyperlink, or the evaluated
/// target of a `HYPERLINK` formula. `None` when the cell is not a link.
pub fn get_hyperlink(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    row: usize,
    col: usize,
) -> Result<Option<logisheets_controller::HyperlinkInfo>, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.get_hyperlink(sheet_idx, row, col)
        .map_err(ErrorMessage::from)
}

/// A block's governance metadata, without its cells. See
/// [`GetBlockModifyInfoParams`].
///
/// [`GetBlockModifyInfoParams`]: crate::rpc::message::GetBlockModifyInfoParams
pub fn get_block_modify_info(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    block_id: BlockId,
) -> Result<crate::BlockModifyInfo, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.get_block_modify_info(sheet_idx, block_id)
        .map_err(ErrorMessage::from)
}

pub fn get_block_row_id(
    mgr: &mut Manager,
    id: usize,
    sheet_id: SheetId,
    block_id: BlockId,
    row_idx: usize,
) -> Result<RowId, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    let ws = wb.get_sheet_by_id(sheet_id).map_err(ErrorMessage::from)?;
    ws.get_block_row_id(block_id, row_idx)
        .map_err(ErrorMessage::from)
}

pub fn get_block_col_id(
    mgr: &mut Manager,
    id: usize,
    sheet_id: SheetId,
    block_id: BlockId,
    col_idx: usize,
) -> Result<ColId, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    let ws = wb.get_sheet_by_id(sheet_id).map_err(ErrorMessage::from)?;
    ws.get_block_col_id(block_id, col_idx)
        .map_err(ErrorMessage::from)
}

pub fn get_display_window_for_block(
    mgr: &mut Manager,
    id: usize,
    sheet_id: SheetId,
    block_id: BlockId,
) -> Result<DisplayWindow, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    let ws = wb.get_sheet_by_id(sheet_id).map_err(ErrorMessage::from)?;
    ws.get_display_window_for_block(block_id)
        .map_err(ErrorMessage::from)
}

pub fn get_shadow_cell_id(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    row_idx: usize,
    col_idx: usize,
    kind: crate::ShadowKind,
) -> Result<SheetCellId, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.get_shadow_cell_id(sheet_idx, row_idx, col_idx, kind)
        .map_err(ErrorMessage::from)
}

pub fn get_shadow_cell_ids(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    row_idx: Vec<usize>,
    col_idx: Vec<usize>,
    kind: crate::ShadowKind,
) -> Result<Vec<SheetCellId>, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.get_shawdow_cell_ids(sheet_idx, row_idx, col_idx, kind)
        .map_err(ErrorMessage::from)
}

pub fn get_shadow_info_by_id(
    mgr: &mut Manager,
    id: usize,
    shadow_id: u64,
) -> Result<ShadowCellInfo, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.get_shadow_info_by_id(shadow_id)
        .map_err(ErrorMessage::from)
}

pub fn get_cell_id(
    mgr: &mut Manager,
    id: usize,
    sheet_idx: usize,
    row_idx: usize,
    col_idx: usize,
) -> Result<SheetCellId, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    let sheet_id = wb.get_worksheet_id(sheet_idx).map_err(ErrorMessage::from)?;
    let ws = wb.get_sheet_by_id(sheet_id).map_err(ErrorMessage::from)?;
    let cell_id = ws
        .get_cell_id(row_idx, col_idx)
        .map_err(ErrorMessage::from)?;
    Ok(SheetCellId { sheet_id, cell_id })
}

pub fn get_all_block_fields(mgr: &mut Manager, id: usize) -> Result<Vec<BlockField>, ErrorMessage> {
    let wb = mgr.workbook_mut(id)?;
    wb.get_all_block_fields().map_err(ErrorMessage::from)
}

/// Which [`BlockOp`](logisheets_controller::edit_action::BlockOp) each payload
/// counts as, keyed by wire type name.
///
/// Static, so fetch once and cache. It lives here because the engine defines
/// the operations: every host that enforces a policy needs the mapping, and
/// each keeping its own table is how the same payload comes to be governed
/// differently in different hosts.
pub fn get_block_op_for_payloads(
    mgr: &Manager,
    id: usize,
) -> Result<Vec<crate::BlockOpForPayload>, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    Ok(wb.get_block_op_for_payloads())
}

/// What a block declares for each operation, beyond whether a given actor is
/// allowed. `stated` is the difference between a block that says "anyone may"
/// and one that says nothing — a host needs it to know whether its own owner
/// check still applies.
pub fn get_block_op_policies(
    mgr: &Manager,
    id: usize,
    sheet_idx: usize,
    block_id: BlockId,
) -> Result<Vec<crate::BlockOpPolicy>, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    wb.get_block_op_policies(sheet_idx, block_id)
        .map_err(ErrorMessage::from)
}

/// The workbook's enum sets — the option lists `enum` / `multiSelect` fields
/// draw from.
///
/// A field's declaration names a set by id and does not carry it, so without
/// this a host can read the declaration and still not know what is allowed —
/// which is the state every headless host was in while the sets lived in the
/// browser's AppData blob.
pub fn get_enum_sets(mgr: &Manager, id: usize) -> Result<Vec<crate::EnumSetInfo>, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    Ok(wb.get_enum_sets())
}

/// The workbook's defined names, each with its definition sheet-qualified.
pub fn get_defined_names(
    mgr: &Manager,
    id: usize,
) -> Result<Vec<crate::DefinedNameInfo>, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    Ok(wb.get_defined_names())
}

/// Every duplicated block row key in the workbook.
///
/// The companion to the engine's write-path refusal: that stops a caller from
/// creating a collision, this finds the ones a file arrived with. Nothing else
/// surfaces them — `BLOCKREF` resolves a repeated key to its first match and
/// says nothing — so a caller has to ask.
pub fn duplicate_block_keys(
    mgr: &Manager,
    id: usize,
) -> Result<Vec<crate::DuplicateBlockKey>, ErrorMessage> {
    let wb = mgr.workbook(id)?;
    Ok(wb.duplicate_block_keys())
}

/// Apply a [`Transaction`], on the temp branch when `transaction.temp`.
///
/// `Err` only when `id` names no workbook. An engine rejection is an `Ok` whose
/// `ActionEffect::status` is `Err`, with nothing applied; see
/// `HandleTransactionParams`.
pub fn handle_transaction(
    mgr: &mut Manager,
    id: usize,
    transaction: Transaction,
) -> Result<ActionEffect, ErrorMessage> {
    Ok(apply_transaction(mgr.workbook_mut(id)?, transaction))
}

/// [`handle_transaction`] past the workbook's write lock, with its key. `Err`
/// for a key that does not open the lock; every other refusal (an earlier
/// version on show) is an engine rejection as usual.
pub fn handle_transaction_with_key(
    mgr: &mut Manager,
    id: usize,
    key: &str,
    transaction: Transaction,
) -> Result<ActionEffect, ErrorMessage> {
    mgr.workbook_mut(id)?
        .with_write_lock_key(key, |wb| apply_transaction(wb, transaction))
        .map_err(|msg| ErrorMessage { msg, ty: 10 })
}

fn apply_transaction(wb: &mut Workbook, transaction: Transaction) -> ActionEffect {
    let payloads_action = PayloadsAction {
        payloads: transaction.payloads,
        undoable: transaction.undoable,
        init: false,
    };
    if transaction.amend == Some(true) {
        return wb.handle_action_amend(payloads_action, transaction.temp);
    }
    let meta = transaction.meta.unwrap_or_default();
    if transaction.temp {
        wb.handle_action_in_temp_status_with(payloads_action, meta)
    } else {
        wb.handle_action_with(payloads_action, meta)
    }
}

// ---- Formula helpers (no workbook state) ----------------------------------

/// Whether `f` (after trimming) is `=` followed by something that lexes as a
/// formula. Anything without the leading `=` is `false`.
pub fn formula_check(f: &str) -> bool {
    f.trim().strip_prefix('=').is_some_and(lex_success)
}

/// Tokenize a formula for syntax highlighting; errors when it does not lex.
pub fn get_display_units_of_formula(f: &str) -> Result<FormulaDisplayInfo, ErrorMessage> {
    lex_and_fmt(f)
        .ok_or_else(|| ErrorMessage::from(Error::from(BasicError::InvalidFormula(f.to_string()))))
}
