use std::collections::{BTreeSet, HashMap, HashSet};

use super::{cell_positioner::CellPositioner, worksheet::Worksheet};
use crate::{
    CellInfo, Controller,
    controller::{
        FormulaFormat, LineEventKind, Located, Step, StepMeta,
        cell_input::{CellInput, cell_input, input_changed, read_display_value},
        display::{
            BlockDataRow, BlockField, BlockInfo, CellCoordinateWithSheet, CellPosition,
            HistoryEntry, HistoryInfo, ShadowCellInfo, SheetInfo, TempBlockChange,
            TempBlockChangeKind, TempCellChange, TempCellWrite, TempChangeKind, TempLineChange,
            TempLineChangeKind, TempPropChange, TempPropKind, TempStatusDiff, TempStepInfo,
            Value as DisplayValue,
        },
        positions_of,
        status::Status,
        step_props::PropKey,
    },
    edit_action::{ActionEffect, PayloadsAction, SheetCellId, StatusCode},
    lock::{Locked, locked_write, new_locked},
    navigator::BlockEventKind,
};
use crate::{
    edit_action::{EditAction, EphemeralCellInput},
    errors::{Error, Result},
};
use logisheets_base::{
    BlockCellId, BlockId, CellId, ColId, FuncId, NameId, NormalCellId, RowId, SheetId, TextId,
    async_func::{AsyncCalcResult, Task},
    errors::BasicError,
};
use logisheets_lexer::lex;
use logisheets_parser::ast;
use logisheets_workbook::logisheets::AppData;

const CALC_CONDITION_EPHEMERAL_ID: u64 = 225715;

pub(crate) type CellPositionerDefault = CellPositioner<1000>;

/// The engine's public facade: one open workbook.
///
/// Write with [`Workbook::handle_action`]; read through the [`Worksheet`]
/// views from `get_sheet_by_idx` / `_by_name` / `_by_id`. Rows, columns and
/// sheet indices are 0-based throughout. Methods that take a `sheet_idx`
/// resolve it against the current tab order at call time.
pub struct Workbook {
    /// `pub(crate)` so sibling api modules (`field_validation`) can run a
    /// one-shot calculation against the live status; nothing outside the crate
    /// reaches the controller directly.
    pub(crate) controller: Controller,
    cell_positioners: Locked<HashMap<SheetId, Locked<CellPositionerDefault>>>,
}

impl Default for Workbook {
    fn default() -> Self {
        Self {
            controller: Default::default(),
            cell_positioners: new_locked(HashMap::new()),
        }
    }
}

impl Workbook {
    /// Create an empty workbook.
    pub fn new() -> Self {
        Workbook {
            controller: Default::default(),
            cell_positioners: new_locked(HashMap::new()),
        }
    }

    /// Read-only access to the controller status, for sibling api modules
    /// (e.g. `sort_block`) that live outside this file.
    pub(crate) fn status(&self) -> &crate::controller::status::Status {
        &self.controller.status
    }

    /// Execute the `EditAction`. See `Controller::handle_action` for the
    /// contract: never panics, rejections come back in the effect. On top of
    /// that, re-syncs conditional-formatting shadows for the cells touched.
    /// A transaction as a step of the main history, recording who made it
    /// and what for. See [`Workbook::handle_action`].
    pub fn handle_action_with(&mut self, action: PayloadsAction, meta: StepMeta) -> ActionEffect {
        let restores_snapshot = action
            .payloads
            .iter()
            .any(is_conditional_formatting_payload);
        let dv_full = action.payloads.iter().any(is_data_validation_payload);
        let had_dv = !self.controller.status.data_validation_manager.is_empty();
        let effect = self.controller.handle_action_with(action, meta);
        self.invalidate_positioners();
        self.resync_conditional_formatting(&effect, restores_snapshot);
        self.resync_data_validation(&effect, dv_full, had_dv);
        effect
    }

    pub fn handle_action(&mut self, action: EditAction) -> ActionEffect {
        // Undo/Redo report an empty change list (they swap a whole status
        // snapshot rather than enumerating cells), so the incremental re-sync
        // below can't see what moved. Flag them for a full re-walk instead.
        //
        // A rule edit needs the same treatment for a different reason: it changes
        // which cells are covered and what they evaluate, everywhere at once,
        // and reports no changed cells either.
        let restores_snapshot = match &action {
            EditAction::Undo | EditAction::Redo => true,
            EditAction::Payloads(p) => p.payloads.iter().any(is_conditional_formatting_payload),
            _ => false,
        };
        let dv_full = match &action {
            EditAction::Undo | EditAction::Redo => true,
            EditAction::Payloads(p) => p.payloads.iter().any(is_data_validation_payload),
            _ => false,
        };
        let had_dv = !self.controller.status.data_validation_manager.is_empty();
        let effect = self.controller.handle_action(action);
        self.invalidate_positioners();
        self.resync_conditional_formatting(&effect, restores_snapshot);
        self.resync_data_validation(&effect, dv_full, had_dv);
        effect
    }

    /// Execute `action` as part of the most recent undo step (on the temp
    /// branch's history when `temp`). See `Controller::handle_action_amend`.
    pub fn handle_action_amend(&mut self, action: PayloadsAction, temp: bool) -> ActionEffect {
        let restores_snapshot = action
            .payloads
            .iter()
            .any(is_conditional_formatting_payload);
        let dv_full = action.payloads.iter().any(is_data_validation_payload);
        let had_dv = !self.controller.status.data_validation_manager.is_empty();
        let effect = self.controller.handle_action_amend(action, temp);
        self.invalidate_positioners();
        // On the branch too: shadow installs take the internal path there.
        self.resync_conditional_formatting(&effect, restores_snapshot);
        self.resync_data_validation(&effect, dv_full, had_dv);
        effect
    }

    /// Keep the set of materialized conditional-formatting shadows in step with
    /// the edit that just landed.
    ///
    /// Evaluation itself is free — an installed shadow recomputes through the
    /// normal dirty propagation. What needs doing here is *materialization*: a
    /// cell that just became non-empty inside a rule's range has no shadow yet,
    /// and one that became blank has a stale one.
    ///
    /// A row/column insert or delete moves the ranges themselves, changing which
    /// cells are covered, so that falls back to a full re-walk of the sheet's
    /// non-empty cells. Structural edits are rare enough for this to be fine.
    ///
    /// `full` forces that re-walk for a caller that knows the incremental path
    /// can't work — an undo or redo, which restores a whole status snapshot
    /// without reporting which cells it touched. The shadows themselves are
    /// installed non-undoably, so they do NOT ride the snapshot and would
    /// otherwise be left stale.
    fn resync_conditional_formatting(&mut self, effect: &ActionEffect, full: bool) {
        if self
            .controller
            .status
            .conditional_formatting_manager
            .is_empty()
        {
            return;
        }
        let structural = !effect.row_inserted.is_empty()
            || !effect.row_removed.is_empty()
            || !effect.col_inserted.is_empty()
            || !effect.col_removed.is_empty();
        if full || structural {
            self.sync_conditional_formatting_shadows(None);
            return;
        }
        let touched: std::collections::HashSet<(SheetId, CellId)> = effect
            .value_changed
            .iter()
            .chain(effect.cell_removed.iter())
            .map(|c| (c.sheet_id, c.cell_id))
            .collect();
        if touched.is_empty() {
            return;
        }
        self.sync_conditional_formatting_shadows(Some(&touched));
    }

    /// The data-validation twin of [`Self::resync_conditional_formatting`]:
    /// materialize shadows for cells an edit just filled, and re-walk every
    /// covered cell when the rules themselves may have moved — a rule edit, an
    /// undo/redo (which swaps the rule store with the snapshot) or a structural
    /// edit (which moves the covered ranges).
    ///
    /// `had_rules` is whether any rule existed before the edit: with none before
    /// or after there is nothing to walk, which keeps undo in a workbook without
    /// validation from scanning every cell.
    fn resync_data_validation(&mut self, effect: &ActionEffect, full: bool, had_rules: bool) {
        let has_rules = !self.controller.status.data_validation_manager.is_empty();
        if !had_rules && !has_rules {
            return;
        }
        let structural = !effect.row_inserted.is_empty()
            || !effect.row_removed.is_empty()
            || !effect.col_inserted.is_empty()
            || !effect.col_removed.is_empty();
        if full || structural {
            self.sync_data_validation_shadows(None);
            return;
        }
        if !has_rules {
            return;
        }
        let touched: std::collections::HashSet<(SheetId, CellId)> = effect
            .value_changed
            .iter()
            .map(|c| (c.sheet_id, c.cell_id))
            .collect();
        if !touched.is_empty() {
            self.sync_data_validation_shadows(Some(&touched));
        }
    }

    /// Keep each normal cell's `ShadowKind::Validation` shadow in step with
    /// the data-validation rules: a covered cell holds the rule (see
    /// `translate::shadow_formula`), and a cell that has a shadow but is no
    /// longer covered gets `=TRUE`, so it stops being flagged.
    ///
    /// Shadows are materialized for non-empty cells only — a rule on whole
    /// columns would otherwise mean a million ephemeral cells. A blank cell
    /// that already has one keeps its rule, which passes blanks.
    ///
    /// Block cells are skipped: their `Validation` shadow is the block field's.
    /// `only` restricts the walk to those cells (the incremental path).
    fn sync_data_validation_shadows(
        &mut self,
        only: Option<&std::collections::HashSet<(SheetId, CellId)>>,
    ) {
        use crate::data_validation_manager::translate;
        use crate::edit_action::{EphemeralCellInput, PayloadsAction};
        use crate::sid_assigner::ShadowKind;
        use logisheets_base::CellValue;

        // Pass 1 (immutable): what each cell's shadow should hold.
        let mut pending: Vec<(usize, SheetId, CellId, String)> = Vec::new();
        {
            let status = &self.controller.status;
            let manager = &status.data_validation_manager;
            for (sheet_idx, sheet_id) in status.sheet_info_manager.pos.iter().enumerate() {
                let has_rules = manager.get_sheet(*sheet_id).is_some();
                let Some(container) = status.container.get_sheet_container(*sheet_id) else {
                    continue;
                };
                for (cell_id, cell) in container.cells.iter() {
                    if !matches!(cell_id, CellId::NormalCell(_)) {
                        continue;
                    }
                    if let Some(only) = only {
                        if !only.contains(&(*sheet_id, *cell_id)) {
                            continue;
                        }
                    }
                    let has_shadow = self
                        .controller
                        .sid_assigner
                        .find_shadow_id(*sheet_id, *cell_id, ShadowKind::Validation)
                        .is_some();
                    let blank = matches!(cell.value, CellValue::Blank);
                    if !has_shadow && (blank || !has_rules) {
                        continue;
                    }
                    let Ok((row, col)) = status.navigator.fetch_cell_idx(sheet_id, cell_id) else {
                        continue;
                    };
                    let formula = manager
                        .rule_at(&status.navigator, *sheet_id, row, col)
                        .and_then(|(rule, anchor)| {
                            translate::shadow_formula(rule, (row, col), anchor)
                        });
                    match formula {
                        Some(f) => pending.push((sheet_idx, *sheet_id, *cell_id, format!("={f}"))),
                        None if has_shadow => {
                            pending.push((sheet_idx, *sheet_id, *cell_id, "=TRUE".to_string()))
                        }
                        None => {}
                    }
                }
            }
        }
        if pending.is_empty() {
            return;
        }

        // Pass 2 (mut): allocate shadow ids, then install the formulas.
        let mut payloads = Vec::with_capacity(pending.len());
        for (sheet_idx, sheet_id, cell_id, content) in pending {
            let sid = self.controller.sid_assigner.get_shawdow_id(
                sheet_id,
                cell_id,
                ShadowKind::Validation,
            );
            payloads.push(crate::edit_action::EditPayload::EphemeralCellInput(
                EphemeralCellInput {
                    sheet_idx,
                    id: sid,
                    content,
                },
            ));
        }
        // Through the internal path: on the branch head while temp mode is
        // open (a plain write would be refused there), else as usual.
        self.controller.handle_internal_action(PayloadsAction {
            payloads,
            undoable: false,
            init: false,
        });
    }

    /// Install the conditional-formatting shadows for every non-empty cell
    /// covered by a rule: one `ConditionalFormat` shadow holding the bitmask of
    /// matching rules, plus a `ConditionalFormatScale` shadow when a colour
    /// scale / data bar / icon set applies.
    ///
    /// Empty cells are intentionally left unshadowed — Excel does not format a
    /// blank cell for most rule kinds, and shadowing every cell of a
    /// whole-column `sqref` would mean a million ephemeral cells.
    ///
    /// `only` restricts the walk to specific cells — the incremental path after
    /// an edit. `None` walks every non-empty cell, which is what load does and
    /// what a structural change (row/column insert or delete, which moves the
    /// covered ranges) needs.
    ///
    /// A cell that has a shadow but no longer matches anything gets `=0`
    /// installed rather than being left stale.
    fn sync_conditional_formatting_shadows(
        &mut self,
        only: Option<&std::collections::HashSet<(SheetId, CellId)>>,
    ) {
        use crate::conditional_formatting_manager::query::{rules_for_cell, shadow_formulas};
        use crate::edit_action::{EphemeralCellInput, PayloadsAction};
        use crate::sid_assigner::ShadowKind;
        use logisheets_base::CellValue;

        if self
            .controller
            .status
            .conditional_formatting_manager
            .is_empty()
        {
            return;
        }

        // Pass 1 (immutable): work out what each covered cell needs.
        let mut pending: Vec<(usize, SheetId, CellId, ShadowKind, String)> = Vec::new();
        {
            let status = &self.controller.status;
            for (sheet_idx, sheet_id) in status.sheet_info_manager.pos.iter().enumerate() {
                if status
                    .conditional_formatting_manager
                    .get_sheet(*sheet_id)
                    .is_none()
                {
                    continue;
                }
                let Some(container) = status.container.get_sheet_container(*sheet_id) else {
                    continue;
                };
                for (cell_id, cell) in container.cells.iter() {
                    if let Some(only) = only {
                        if !only.contains(&(*sheet_id, *cell_id)) {
                            continue;
                        }
                    }
                    let blank = matches!(cell.value, CellValue::Blank);
                    let Ok((row, col)) = status.navigator.fetch_cell_idx(sheet_id, cell_id) else {
                        continue;
                    };
                    let applicable = if blank {
                        // Excel does not format a blank cell for the rule kinds
                        // we translate, and shadowing every cell of a
                        // whole-column `sqref` would mean a million ephemeral
                        // cells. A cell that just became blank still needs its
                        // existing shadow cleared, which the `=0` below does.
                        Vec::new()
                    } else {
                        rules_for_cell(
                            &status.conditional_formatting_manager,
                            &status.navigator,
                            *sheet_id,
                            row,
                            col,
                        )
                    };
                    let formulas = shadow_formulas(&applicable);
                    for (kind, formula) in [
                        (ShadowKind::ConditionalFormat, formulas.match_formula),
                        (ShadowKind::ConditionalFormatScale, formulas.scale_formula),
                    ] {
                        match formula {
                            Some(f) => pending.push((sheet_idx, *sheet_id, *cell_id, kind, f)),
                            // Only bother clearing a shadow that exists.
                            None => {
                                if self
                                    .controller
                                    .sid_assigner
                                    .find_shadow_id(*sheet_id, *cell_id, kind)
                                    .is_some()
                                {
                                    pending.push((
                                        sheet_idx,
                                        *sheet_id,
                                        *cell_id,
                                        kind,
                                        "=0".to_string(),
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }
        if pending.is_empty() {
            return;
        }

        // Pass 2 (mut): allocate shadow ids, then install the formulas.
        let mut payloads = Vec::with_capacity(pending.len());
        for (sheet_idx, sheet_id, cell_id, kind, content) in pending {
            let sid = self
                .controller
                .sid_assigner
                .get_shawdow_id(sheet_id, cell_id, kind);
            payloads.push(crate::edit_action::EditPayload::EphemeralCellInput(
                EphemeralCellInput {
                    sheet_idx,
                    id: sid,
                    content,
                },
            ));
        }
        // Through the internal path: on the branch head while temp mode is
        // open (a plain write would be refused there), else as usual.
        self.controller.handle_internal_action(PayloadsAction {
            payloads,
            undoable: false,
            init: false,
        });
    }

    /// Name of the sheet at tab position `idx`; errors when out of range.
    pub fn get_sheet_name_by_idx(&self, idx: usize) -> Result<String> {
        let sheet_id = self
            .controller
            .status
            .sheet_info_manager
            .pos
            .get(idx)
            .ok_or(BasicError::SheetIdxExceed(idx))?;
        let name = self
            .controller
            .status
            .sheet_id_manager
            .get_string(sheet_id)
            .ok_or(BasicError::SheetIdNotFound(*sheet_id))?;
        Ok(name)
    }

    /// Execute the action as a new step on the temp branch, opening it if none
    /// is open. Steps accumulate until the branch is committed, rolled back or
    /// cleaned. See `Controller::handle_action_in_temp_status`.
    pub fn handle_action_in_temp_status(&mut self, action: PayloadsAction) -> ActionEffect {
        self.handle_action_in_temp_status_with(action, StepMeta::default())
    }

    /// [`Workbook::handle_action_in_temp_status`], recording who made the step
    /// and what it was for the review list.
    ///
    /// Shadows are kept in step on the branch exactly as on a committed write:
    /// temp mode is where people now do real work before accepting it, so a
    /// validation or conditional format that stopped tracking edits there
    /// would show the reviewer the wrong thing.
    pub fn handle_action_in_temp_status_with(
        &mut self,
        action: PayloadsAction,
        meta: StepMeta,
    ) -> ActionEffect {
        let restores_snapshot = action
            .payloads
            .iter()
            .any(is_conditional_formatting_payload);
        let dv_full = action.payloads.iter().any(is_data_validation_payload);
        let had_dv = !self.controller.status.data_validation_manager.is_empty();
        let effect = self
            .controller
            .handle_action_in_temp_status_with(action, meta);
        self.invalidate_positioners();
        self.resync_conditional_formatting(&effect, restores_snapshot);
        self.resync_data_validation(&effect, dv_full, had_dv);
        effect
    }

    /// Keep the temp branch and record it as one undo step. No-op without one.
    pub fn commit_temp_status(&mut self) {
        self.controller.commit_temp_status();
    }

    /// [`Workbook::commit_temp_status`], naming the step it becomes.
    pub fn commit_temp_status_with(&mut self, meta: StepMeta) {
        self.controller.commit_temp_status_with(meta);
        self.invalidate_positioners();
    }

    /// Keep the temp branch, each of its steps a step of its own. See
    /// `Controller::commit_temp_status_separately`.
    pub fn commit_temp_status_separately(&mut self) {
        self.controller.commit_temp_status_separately();
        self.invalidate_positioners();
    }

    /// Keep the first `keep` steps of the temp branch and drop the rest. See
    /// `Controller::rollback_temp_status`. Returns whether anything changed.
    pub fn rollback_temp_status(&mut self, keep: usize) -> bool {
        let changed = self.controller.rollback_temp_status(keep);
        if changed {
            self.invalidate_positioners();
        }
        changed
    }

    /// Show the workbook as it was right after temp step `step`, read-only;
    /// `None` returns to the latest version. See
    /// `Controller::view_temp_step`. Returns whether the state on show
    /// changed.
    pub fn view_temp_step(&mut self, step: Option<usize>) -> bool {
        let changed = self.controller.view_temp_step(step);
        if changed {
            self.invalidate_positioners();
        }
        changed
    }

    /// The live steps of the open temp branch, oldest first; empty without one.
    pub fn get_temp_steps(&self) -> Vec<TempStepInfo> {
        self.step_infos(self.controller.temp_steps())
    }

    fn step_infos(&self, steps: &[Step]) -> Vec<TempStepInfo> {
        let sheets = &self.controller.status.sheet_info_manager;
        steps
            .iter()
            .enumerate()
            .map(|(idx, step)| {
                let mut sheet_idxs: Vec<usize> = step
                    .updated_cells
                    .iter()
                    .chain(step.style_updated.iter())
                    .map(|(sheet_id, _)| sheet_id)
                    .copied()
                    .chain(step.blocks.iter().map(|e| e.sheet_id))
                    .chain(step.props.iter().filter_map(|k| k.sheet_id()))
                    .filter_map(|sheet_id| sheets.get_sheet_idx(&sheet_id))
                    .collect::<std::collections::BTreeSet<_>>()
                    .into_iter()
                    .collect();
                sheet_idxs.dedup();
                // Lines it inserted or removed: the sheets' own, or blocks'.
                let lines = |in_block: bool, is_row: bool, inserted: bool| -> usize {
                    step.lines
                        .iter()
                        .filter(|e| e.block_id.is_some() == in_block && e.is_row == is_row)
                        .filter(|e| (e.kind == LineEventKind::Inserted) == inserted)
                        .map(|e| e.ids.len())
                        .sum()
                };
                let blocks = |f: fn(&BlockEventKind) -> bool| -> usize {
                    step.blocks.iter().filter(|e| f(&e.kind)).count()
                };
                // Distinct things it touched, by kind; a block counts once
                // however many of its settings changed.
                let props = |f: fn(&PropKey) -> Option<PropKey>| -> usize {
                    step.props
                        .iter()
                        .filter_map(f)
                        .collect::<HashSet<_>>()
                        .len()
                };
                TempStepInfo {
                    idx,
                    id: step.id,
                    undoable: step.undoable,
                    merged: step.merged,
                    meta: step.meta.clone(),
                    feedback: step.feedback.clone(),
                    cell_count: step.cells.written.len(),
                    recalculated_count: step.cells.recalculated,
                    style_count: step.style_updated.len(),
                    rows_inserted: lines(false, true, true),
                    rows_removed: lines(false, true, false),
                    cols_inserted: lines(false, false, true),
                    cols_removed: lines(false, false, false),
                    block_rows_inserted: lines(true, true, true),
                    block_rows_removed: lines(true, true, false),
                    block_cols_inserted: lines(true, false, true),
                    block_cols_removed: lines(true, false, false),
                    blocks_created: blocks(|k| matches!(k, BlockEventKind::Created)),
                    blocks_removed: blocks(|k| matches!(k, BlockEventKind::Removed { .. })),
                    blocks_moved: blocks(|k| matches!(k, BlockEventKind::Moved { .. })),
                    sheets_changed: props(|k| matches!(k, PropKey::Sheet(_)).then_some(*k)),
                    merges_changed: props(|k| matches!(k, PropKey::Merge(..)).then_some(*k)),
                    sizes_changed: props(|k| {
                        matches!(k, PropKey::RowHeight(..) | PropKey::ColWidth(..)).then_some(*k)
                    }),
                    visibility_changed: props(|k| {
                        matches!(k, PropKey::RowHidden(..) | PropKey::ColHidden(..)).then_some(*k)
                    }),
                    names_changed: props(|k| matches!(k, PropKey::Name(_)).then_some(*k)),
                    block_settings_changed: props(|k| match k {
                        PropKey::BlockFields(s, b)
                        | PropKey::BlockDescription(s, b)
                        | PropKey::BlockPermissions(s, b)
                        | PropKey::BlockFilter(s, b) => Some(PropKey::BlockFields(*s, *b)),
                        _ => None,
                    }),
                    sheet_idxs,
                }
            })
            .collect()
    }

    /// The whole history as one list: the main history, then the temp
    /// branch under review. See [`HistoryInfo`].
    pub fn get_history(&self) -> HistoryInfo {
        let c = &self.controller;
        HistoryInfo {
            entries: self
                .step_infos(&c.history.steps)
                .into_iter()
                .zip(&c.history.steps)
                .map(|(step, s)| HistoryEntry {
                    step,
                    children: self.step_infos(&s.children),
                })
                .collect(),
            cursor: c.history.cursor,
            pending: self.get_temp_steps(),
            in_temp_mode: c.is_in_temp_mode(),
            viewing: c.viewed_step(),
            head: c.head_step(),
        }
    }

    /// What the steps `from..=to` changed together, judged against the state
    /// before `from`. Both must be in the same list — the main history, the
    /// temp branch, or one committed group's steps — with `from` first. The
    /// latest state counts as `to`'s when `to` is the latest step.
    pub fn get_history_changes(&self, from: u32, to: u32) -> Result<TempStatusDiff> {
        let c = &self.controller;
        let missing = |id: u32| -> Error {
            BasicError::History(format!("no step {id} in the history")).into()
        };
        let list_of = |id: u32| -> Option<(&[Step], usize)> {
            if let Some(t) = &c.temp_status {
                if let Some(i) = t.steps.iter().position(|s| s.id == id) {
                    return Some((&t.steps[..], i));
                }
            }
            match c.history.locate(id)? {
                Located::Top(i) => Some((&c.history.steps[..], i)),
                Located::Child(g, j) => Some((&c.history.steps[g].children[..], j)),
            }
        };
        let (list, i) = list_of(from).ok_or_else(|| missing(from))?;
        let (other, j) = list_of(to).ok_or_else(|| missing(to))?;
        if !std::ptr::eq(list, other) || j < i {
            return Err(BasicError::History(format!(
                "steps {from} and {to} are not a run of one list, oldest first"
            ))
            .into());
        }
        let steps = &list[i..=j];
        let span = Span {
            base: &steps[0].status_before,
            steps,
        };
        let latest = to == c.head_step();
        let now = match (&c.viewing, latest) {
            (None, true) => &c.status,
            _ => &steps[steps.len() - 1].status_after,
        };
        let mut diff = span_changes(&span, now);
        diff.viewed_step = None;
        Ok(diff)
    }

    /// Show the version after step `step` read-only (`None` for the latest).
    /// See `Controller::view_version`.
    pub fn view_version(&mut self, step: Option<u32>) -> Result<bool> {
        let changed = self
            .controller
            .view_version(step)
            .map_err(BasicError::History)?;
        if changed {
            self.invalidate_positioners();
        }
        Ok(changed)
    }

    /// Carry on from the version after step `step`, discarding everything
    /// after it. See `Controller::resume_from`.
    pub fn resume_from(&mut self, step: u32) -> Result<bool> {
        let changed = self
            .controller
            .resume_from(step)
            .map_err(BasicError::History)?;
        if changed {
            self.invalidate_positioners();
        }
        Ok(changed)
    }

    /// Discard the temp branch, restoring the state it forked from. No-op
    /// without one.
    pub fn clean_temp_status(&mut self) {
        self.controller.clean_temp_status();
        self.invalidate_positioners();
    }

    /// No-op, kept for API compatibility.
    pub fn toggle_status(&mut self, _use_temp: bool) {
        // No-op: self.status always reflects the active state (temp or real).
    }

    /// Whether a temp branch is currently active. The branch is a single
    /// workbook-wide slot, so a caller that is about to open one (a dry run, a
    /// goal-seek probe) must ask first: opening on top of someone else's branch
    /// accumulates into it, and discarding afterwards throws their work away.
    pub fn is_in_temp_mode(&self) -> bool {
        self.controller.is_in_temp_mode()
    }

    /// [`Workbook::get_cell_info_by_id`] for many cells; the first failure
    /// fails the whole call.
    pub fn batch_get_cell_info_by_id(&self, ids: Vec<SheetCellId>) -> Result<Vec<CellInfo>> {
        let mut result = Vec::new();
        for id in ids {
            let sheet_id = id.sheet_id;
            let worksheet = self.get_sheet_by_id(sheet_id)?;
            let info = worksheet.get_cell_info_by_cell_id(&id.cell_id)?;
            result.push(info);
        }
        Ok(result)
    }

    /// Current sheet index and position of each cell, e.g. to locate the
    /// cells an `ActionEffect` reports. Fails on the first id that no longer
    /// resolves (a deleted cell or sheet).
    pub fn batch_get_cell_coordinate_with_sheet_by_id(
        &self,
        ids: Vec<SheetCellId>,
    ) -> Result<Vec<CellCoordinateWithSheet>> {
        let mut result = Vec::new();
        for id in ids {
            let sheet_id = id.sheet_id;
            let worksheet = self.get_sheet_by_id(sheet_id)?;
            let coordinate = worksheet.get_cell_coordinate_by_id(&id.cell_id)?;
            result.push(CellCoordinateWithSheet {
                sheet_idx: self.get_sheet_idx_by_id(sheet_id)?,
                coordinate,
            });
        }
        Ok(result)
    }

    /// Read a cell by stable ids.
    pub fn get_cell_info_by_id(&self, id: SheetCellId) -> Result<CellInfo> {
        let sheet_id = id.sheet_id;
        let worksheet = self.get_sheet_by_id(sheet_id)?;
        worksheet.get_cell_info_by_cell_id(&id.cell_id)
    }

    /// Create a workbook from a .xlsx file. The loaded state (with its
    /// validation and conditional-formatting shadows) is the undo baseline.
    pub fn from_file(buf: &[u8], book_name: String) -> Result<Self> {
        let controller = Controller::from_file(book_name, buf)?;
        let mut wb = Workbook {
            controller,
            cell_positioners: new_locked(HashMap::new()),
        };
        // Materialize validation shadows for the loaded, non-empty cells before
        // snapshotting the init status, so the baseline includes them.
        wb.sync_data_validation_shadows(None);
        wb.sync_conditional_formatting_shadows(None);
        wb.controller
            .version_manager
            .set_init_status(wb.controller.status.clone());
        // A review saved with the file reopens as the temp branch it was.
        let review = std::mem::take(&mut wb.controller.loaded_review);
        wb.controller.review_issue = wb.replay_review(review);
        Ok(wb)
    }

    /// Replay a saved review's steps, in order, as steps of a fresh temp
    /// branch — through the same path a live edit takes, so derived shadows
    /// and positioners follow. Stops at the first step that cannot be read or
    /// applied (a newer format, a file edited by hand) and says why; the
    /// steps before it stay.
    fn replay_review(
        &mut self,
        steps: Vec<logisheets_workbook::logisheets::ReviewStepXml>,
    ) -> Option<String> {
        let total = steps.len();
        for (i, s) in steps.into_iter().enumerate() {
            let fail = |why: String| {
                Some(format!(
                    "the review saved with this file was reopened only up to step {i} of {total}: step {} {why}",
                    i + 1
                ))
            };
            if s.version != crate::controller::REVIEW_FORMAT {
                return fail(format!(
                    "is in format {}, which this version cannot read",
                    s.version
                ));
            }
            let payloads: Vec<crate::edit_action::EditPayload> =
                match serde_json::from_str(&s.payloads) {
                    Ok(p) => p,
                    Err(e) => return fail(format!("could not be read: {e}")),
                };
            let effect = self.handle_action_in_temp_status_with(
                PayloadsAction {
                    payloads,
                    undoable: true,
                    init: false,
                },
                StepMeta {
                    author: s.author,
                    label: s.label,
                    description: s.description,
                    at: s.at,
                },
            );
            if let StatusCode::Err(_) = effect.status {
                let msg = effect.error_message.unwrap_or_default();
                return fail(format!("could not be applied: {msg}"));
            }
            if s.feedback.is_some() {
                let id = self.controller.temp_steps().last().map(|t| t.id);
                if let Some(id) = id {
                    let _ = self.controller.set_step_feedback(id, s.feedback);
                }
            }
        }
        None
    }

    /// Leave a note on the pending step `id` for whoever proposed it, or clear
    /// it with `None`. Saved with the review; not an edit, so nothing to undo.
    pub fn set_step_feedback(&mut self, id: u32, feedback: Option<String>) -> Result<()> {
        self.controller.set_step_feedback(id, feedback)
    }

    /// Why the review saved with the file did not reopen in full, if it did
    /// not. The steps before the failing one are open for review regardless.
    pub fn review_issue(&self) -> Option<&str> {
        self.controller.review_issue.as_deref()
    }

    /// Host/craft data stored in the file alongside the workbook. It is a
    /// side channel: not part of undo/redo.
    #[inline]
    pub fn get_app_data(&self) -> Vec<AppData> {
        self.controller.app_data.clone()
    }

    /// Replace all app data (not undoable). Saved with the next `save`.
    #[inline]
    pub fn set_app_data(&mut self, app_data: Vec<AppData>) {
        self.controller.app_data = app_data;
    }

    /// List-type data-validation options for a cell, or `None` if the cell is
    /// not covered by a `list` validation. Inline literal lists come back as
    /// `ListValidation::Inline(values)` ready to use; range / named references
    /// come back as `ListValidation::Reference(raw)` for the caller to resolve
    /// via its own cell reads. Only `list` validations are surfaced — this is
    /// the read path douyoushu uses to infer `enum` inputs.
    pub fn get_cell_list_validation(
        &self,
        sheet_idx: usize,
        row: usize,
        col: usize,
    ) -> Option<crate::data_validation_manager::ListValidation> {
        use crate::data_validation_manager::list_validation;
        let sheet_id = self.controller.get_sheet_id_by_idx(sheet_idx)?;
        let status = &self.controller.status;
        let (rule, _) =
            status
                .data_validation_manager
                .rule_at(&status.navigator, sheet_id, row, col)?;
        list_validation(rule)
    }

    /// Flattened, wasm-friendly form of [`Workbook::get_cell_list_validation`]: the enum
    /// option set for a cell, or `None` if it has no `list` validation. Inline
    /// literal lists return their values; a range/named reference returns `None`
    /// (the caller can't use it as a fixed set without resolving cells). Kept
    /// simple so it crosses the wasm boundary as `Option<Vec<String>>`.
    pub fn get_cell_enum_options(
        &self,
        sheet_idx: usize,
        row: usize,
        col: usize,
    ) -> Option<Vec<String>> {
        use crate::data_validation_manager::ListValidation;
        match self.get_cell_list_validation(sheet_idx, row, col)? {
            ListValidation::Inline(values) => Some(values),
            ListValidation::Reference(_) => None,
        }
    }

    #[inline]
    /// Save, keeping block formulas in their readable named form.
    pub fn save(&self) -> Result<Vec<u8>> {
        self.controller.save()
    }

    /// Save, choosing how block formulas are written. Use
    /// [`FormulaFormat::Coordinates`] for a file Excel has to recalculate.
    pub fn save_with_format(&self, format: FormulaFormat) -> Result<Vec<u8>> {
        self.controller.save_with_format(format)
    }

    /// Save the version right after history step `step` — see
    /// `Controller::save_version`. What is on show does not change.
    pub fn save_version(&self, step: u32, format: FormulaFormat) -> Result<Vec<u8>> {
        self.controller.save_version(step, format)
    }

    /// Lock the workbook against writes, or lift the lock (`None`). See
    /// `Controller::set_write_lock`.
    pub fn set_write_lock(&mut self, key: Option<String>) {
        self.controller.set_write_lock(key)
    }

    /// Whether a write made now would be refused for the write lock.
    pub fn write_locked(&self) -> bool {
        self.controller.write_locked()
    }

    /// Run `f` past the write lock when `key` opens it; `Err` when it does
    /// not. See `Controller::with_write_lock_key`.
    pub fn with_write_lock_key<R>(
        &mut self,
        key: &str,
        f: impl FnOnce(&mut Self) -> R,
    ) -> std::result::Result<R, String> {
        // The check runs on the controller; the work runs on `self`, so the
        // wrapper's own bookkeeping (shadows, positioners) happens too.
        self.controller.with_write_lock_key(key, |_| ())?;
        let was = self.controller.open_write_lock();
        let out = f(self);
        self.controller.restore_write_lock(was);
        Ok(out)
    }

    /// Like `handle_action(EditAction::Undo)` but without the
    /// conditional-formatting re-sync that path does. Returns whether
    /// anything changed.
    #[inline]
    pub fn undo(&mut self) -> bool {
        let changed = self.controller.undo();
        self.invalidate_positioners();
        changed
    }

    /// Redo counterpart of [`Workbook::undo`], with the same caveat.
    #[inline]
    pub fn redo(&mut self) -> bool {
        let changed = self.controller.redo();
        self.invalidate_positioners();
        changed
    }

    /// Clear the undo/redo history, keeping the current state as the baseline.
    /// Nothing is reverted; only the history is dropped.
    #[inline]
    pub fn clear_history(&mut self) {
        self.controller.clear_history()
    }

    // ----- Named checkpoints -------------------------------------------
    //
    // Save / delete / list are workbook methods (not payloads) because
    // they don't touch sheet state — they manage the CheckpointManager.
    // Restore goes through the standard payload pipeline as
    // `RestoreCheckpoint` so it lands on the undo stack (user Ctrl-Z
    // reverses an AI restore).

    /// Snapshot the current workbook state under `label`. Overwrites
    /// any existing checkpoint with the same label. Returns the number
    /// of checkpoints currently stored after the save.
    pub fn save_checkpoint(&mut self, label: String, description: Option<String>) -> usize {
        self.controller
            .checkpoint_manager
            .save(label, description, self.controller.status.clone());
        self.controller.checkpoint_manager.len()
    }

    /// Drop a named checkpoint. Returns `true` if it existed.
    pub fn delete_checkpoint(&mut self, label: &str) -> bool {
        self.controller.checkpoint_manager.delete(label)
    }

    /// Enumerate all checkpoints, newest first. Returns just labels
    /// and descriptions — the bulky `Status` snapshot stays inside the
    /// manager.
    pub fn list_checkpoints(&self) -> Vec<crate::checkpoint_manager::CheckpointMeta> {
        self.controller.checkpoint_manager.list()
    }

    /// Feed back results for `ActionEffect::async_tasks`, paired by position.
    /// Mismatched lengths are rejected with `StatusCode::Err(1)` (and no
    /// `error_message`).
    #[inline]
    pub fn handle_async_calc_results(
        &mut self,
        tasks: Vec<Task>,
        results: Vec<AsyncCalcResult>,
    ) -> ActionEffect {
        if tasks.len() != results.len() {
            return ActionEffect {
                version: 0,
                async_tasks: vec![],
                status: StatusCode::Err(1),
                value_changed: vec![],
                cell_removed: vec![],
                style_changed: vec![],
                ..Default::default()
            };
        }
        self.controller.handle_async_calc_results(tasks, results)
    }

    /// Every sheet, hidden ones included, in tab order.
    #[inline]
    pub fn get_all_sheet_info(&self) -> Vec<SheetInfo> {
        self.controller.get_all_sheet_info()
    }

    /// Every distinct formula function name used across the whole workbook
    /// (cell formulas + defined names), read from the parsed ASTs — no
    /// re-parsing of formula text. Names are uppercased as stored at parse time
    /// (`_XLFN.`/`_XLWS.` prefixes are kept as written), sorted and deduped.
    /// Hosts use this to detect which functions a workbook relies on.
    pub fn get_formula_function_names(&self) -> Vec<String> {
        let status = &self.controller.status;
        let mut ids: BTreeSet<FuncId> = BTreeSet::new();
        for node in status.formula_manager.formulas.values() {
            collect_func_ids(node, &mut ids);
        }
        for node in status.formula_manager.names.values() {
            collect_func_ids(node, &mut ids);
        }
        let mut names: Vec<String> = ids
            .iter()
            .filter_map(|id| status.func_id_manager.get_string(id))
            .collect();
        names.sort();
        names.dedup();
        names
    }

    /// Drop every cached row/column offset. Any edit can move them — a row
    /// height, a hidden line, an insert, an undo — and the cache cannot tell
    /// which, so each state change starts it over. (Only the `sequencer`
    /// build shares the cache across `Worksheet`s; the standalone `RefCell`
    /// one hands each a copy, so there it never outlives a call anyway.)
    fn invalidate_positioners(&self) {
        let positioners = locked_write(&self.cell_positioners);
        for p in positioners.values() {
            locked_write(p).clear();
        }
    }

    /// The per-sheet cache of row/column start offsets that `Worksheet`
    /// position queries share. Created on first use; cleared by every state
    /// change (see `invalidate_positioners`).
    #[inline]
    pub fn get_cell_positioner(&self, sheet: SheetId) -> Locked<CellPositionerDefault> {
        let mut cell_positioners = locked_write(&self.cell_positioners);
        let entry = cell_positioners
            .entry(sheet)
            .or_insert_with(|| new_locked(CellPositionerDefault::new()));

        entry.clone()
    }

    /// Plain-text values of block cells, one per `(row_ids[i], col_ids[i])`
    /// PAIR (zipped, not a cross product; the shorter list wins). Ids are the
    /// block's own line ids. A missing cell reads as `""`.
    pub fn get_block_values(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        row_ids: &[RowId],
        col_ids: &[ColId],
    ) -> Result<Vec<String>> {
        let text_id_fetcher = |id: TextId| {
            self.controller
                .status
                .text_id_manager
                .get_string(&id)
                .unwrap()
        };
        let values = row_ids
            .iter()
            .zip(col_ids.iter())
            .map(|(row_id, col_id)| {
                let cell_id = CellId::BlockCell(BlockCellId {
                    block_id,
                    row: *row_id,
                    col: *col_id,
                });
                let v = self
                    .controller
                    .status
                    .container
                    .get_cell(sheet_id, &cell_id)
                    .map(|c| c.value.to_string(&text_id_fetcher))
                    .unwrap_or_default();
                v
            })
            .collect::<Vec<String>>();
        Ok(values)
    }

    /// Exact (case-sensitive) name lookup.
    pub fn get_sheet_by_name(&self, name: &str) -> Result<Worksheet<'_>> {
        let id = self.controller.get_sheet_id_by_name(name);
        if id.is_none() {
            return Err(BasicError::SheetNameNotFound(name.to_string()).into());
        }
        let sheet_id = id.unwrap();
        self.get_sheet_by_id(sheet_id)
    }

    /// Current tab position of a sheet; errors for a deleted sheet.
    pub fn get_sheet_idx_by_id(&self, sheet_id: SheetId) -> Result<usize> {
        self.controller
            .status
            .sheet_info_manager
            .get_sheet_idx(&sheet_id)
            .ok_or(BasicError::UnavailableSheetId(sheet_id).into())
    }

    /// A view of the sheet with this id. The id is NOT validated: an unknown
    /// or deleted id still returns `Ok`, and the view's reads fail later.
    /// Check with `get_sheet_idx_by_id` first if that matters.
    pub fn get_sheet_by_id(&self, sheet_id: SheetId) -> Result<Worksheet<'_>> {
        let positioner = self.get_cell_positioner(sheet_id);
        let c = &self.controller;
        Ok(Worksheet {
            filtered_rows: Default::default(),
            sheet_id,
            controller: c,
            positioner,
        })
    }

    pub fn get_sheet_idx_by_name(&self, name: &str) -> Result<usize> {
        let sheet_id = self.controller.get_sheet_id_by_name(name);
        if let Some(id) = sheet_id {
            if let Some(idx) = self.controller.status.sheet_info_manager.get_sheet_idx(&id) {
                Ok(idx)
            } else {
                Err(BasicError::SheetNameNotFound(name.to_string()).into())
            }
        } else {
            Err(BasicError::SheetNameNotFound(name.to_string()).into())
        }
    }

    /// A view of the sheet at tab position `idx`.
    pub fn get_sheet_by_idx(&self, idx: usize) -> Result<Worksheet<'_>> {
        match self.controller.get_sheet_id_by_idx(idx) {
            Some(sheet_id) => Ok(Worksheet {
                filtered_rows: Default::default(),
                sheet_id,
                controller: &self.controller,
                positioner: self.get_cell_positioner(sheet_id),
            }),
            None => Err(Error::UnavailableSheetIdx(idx)),
        }
    }

    /// Test-only: register a range link — a source normal range `(r0,c0,r1,c1)`
    /// on `sheet_idx` is redirected to a block's column (`block_id`, block rows
    /// `blk_r0..=blk_r1` at `blk_col`). Exercises the resolution redirect without
    /// the (not-yet-built) CreateLink edit payload.
    #[cfg(test)]
    pub(crate) fn test_add_range_link(
        &mut self,
        sheet_idx: usize,
        src: (usize, usize, usize, usize),
        block_id: usize,
        blk_r0: usize,
        blk_r1: usize,
        blk_col: usize,
    ) {
        use logisheets_base::{BlockRange, NormalRange};
        let st = &self.controller.status;
        let sheet_id = st.sheet_info_manager.get_sheet_id(sheet_idx).unwrap();
        let a0 = st
            .navigator
            .fetch_norm_cell_id(&sheet_id, src.0, src.1)
            .unwrap();
        let a1 = st
            .navigator
            .fetch_norm_cell_id(&sheet_id, src.2, src.3)
            .unwrap();
        let b0 = st
            .navigator
            .fetch_block_cell_id(&sheet_id, &block_id, blk_r0, blk_col)
            .unwrap();
        let b1 = st
            .navigator
            .fetch_block_cell_id(&sheet_id, &block_id, blk_r1, blk_col)
            .unwrap();
        self.controller.status.range_manager.add_link(
            &sheet_id,
            NormalRange::AddrRange(a0, a1),
            sheet_id,
            BlockRange::AddrRange(b0, b1),
        );
    }

    /// Number of sheets, hidden ones included.
    pub fn get_sheet_count(&self) -> usize {
        self.controller.status.sheet_info_manager.pos.len()
    }

    /// A monotonic counter bumped on every committed write, undo and redo —
    /// the controller's `revision`, NOT `ActionEffect::version`. Readers
    /// snapshot it to detect concurrent modification (optimistic
    /// concurrency). Temp-branch writes and `Recalc` do not bump it.
    pub fn get_version(&self) -> u32 {
        self.controller.revision()
    }

    /// Whether `f` is a syntactically valid formula. Unlike most of the API it
    /// expects the leading `=` (surrounding whitespace allowed). Lexing only:
    /// unknown functions, sheets and names still pass.
    pub fn check_formula(&self, f: String) -> bool {
        if f.is_empty() {
            return false;
        }
        let f = f.trim();
        if !f.starts_with('=') {
            return false;
        }
        let tokens = lex(&f[1..]);
        tokens.is_some()
    }

    /// Every `field_id` assigned to a block line (via
    /// `BlockLineNameFieldUpdate`), across all sheets.
    pub fn get_all_block_fields(&self) -> Result<Vec<BlockField>> {
        Ok(self.controller.status.container.get_all_block_fields())
    }

    /// Enumerate blocks across the workbook.
    ///
    /// Scope selection:
    ///   - `sheet_id == Some(id)`     → only that sheet
    ///   - `sheet_idx == Some(idx)`   → resolve to sheet_id, then that sheet
    ///   - both `None`                → every sheet
    ///
    /// If both are set, `sheet_id` wins (more specific).
    pub fn get_all_blocks(
        &self,
        sheet_idx: Option<usize>,
        sheet_id: Option<SheetId>,
    ) -> Result<Vec<BlockInfo>> {
        // Resolve to a list of sheet ids to iterate.
        let sheet_ids: Vec<SheetId> = if let Some(id) = sheet_id {
            vec![id]
        } else if let Some(idx) = sheet_idx {
            match self.controller.get_sheet_id_by_idx(idx) {
                Some(id) => vec![id],
                None => return Err(Error::UnavailableSheetIdx(idx)),
            }
        } else {
            self.controller
                .status
                .navigator
                .sheet_navs
                .keys()
                .copied()
                .collect()
        };

        let mut out: Vec<BlockInfo> = Vec::new();
        for sid in sheet_ids {
            // Snapshot block ids to avoid borrowing the navigator across
            // the get_block_info call (which itself reads the navigator).
            let block_ids: Vec<BlockId> =
                match self.controller.status.navigator.sheet_navs.get(&sid) {
                    Some(nav) => nav.data.blocks.keys().copied().collect(),
                    None => continue,
                };
            let ws = self.get_sheet_by_id(sid)?;
            for bid in block_ids {
                // A block that cannot be described is an engine bug; report
                // it instead of silently leaving the block out.
                out.push(ws.get_block_info(bid)?);
            }
        }
        Ok(out)
    }

    /// Returns the owner and modify policy of a block. Used by the frontend
    /// validate hook to gate writes.
    pub fn get_block_modify_info(
        &self,
        sheet_idx: usize,
        block_id: usize,
    ) -> Result<crate::edit_action::BlockModifyInfo> {
        let sheet_id = self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_id(sheet_idx)
            .ok_or(BasicError::SheetIdxExceed(sheet_idx))?;
        let sheet_nav = self.controller.status.navigator.get_sheet_nav(&sheet_id)?;
        let block = sheet_nav
            .data
            .blocks
            .get(&block_id)
            .ok_or(BasicError::BlockIdNotFound(sheet_id, block_id))?;
        Ok(crate::edit_action::BlockModifyInfo {
            owner: block.owner.clone(),
            modify_policy: block.modify_policy,
            permissions: block.permissions.clone(),
            description: block.description.clone(),
        })
    }

    /// Whether `actor` may perform `op` on this block.
    ///
    /// The engine cannot enforce this itself — a payload carries no trace of
    /// who prompted it — so this is the question a host asks before it lets an
    /// edit through. Answering it here keeps every host, and the craft
    /// runtime, agreeing on what a policy means.
    pub fn may_modify_block(
        &self,
        sheet_idx: usize,
        block_id: BlockId,
        op: crate::edit_action::BlockOp,
        actor: &crate::edit_action::BlockActor,
    ) -> Result<bool> {
        let info = self.get_block_modify_info(sheet_idx, block_id)?;
        Ok(info
            .permissions
            .policy_for(op, info.modify_policy)
            .allows(actor, &info.owner))
    }

    /// A block id not yet used on this sheet, for `CreateBlock`.
    pub fn get_available_block_id(&self, sheet_idx: usize) -> Result<usize> {
        let sheet_id = self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_id(sheet_idx)
            .ok_or(BasicError::SheetIdxExceed(sheet_idx))?;
        let block_id = self
            .controller
            .status
            .navigator
            .get_available_block_id(&sheet_id)?;
        Ok(block_id)
    }

    /// The ephemeral "shadow" cell of `kind` attached to a cell, allocating
    /// the id on first request (hence `&mut`). Shadow cells hold derived
    /// formulas (validation verdicts, conditional-format matches) and are
    /// read like any other cell.
    pub fn get_shadow_cell_id(
        &mut self,
        sheet_idx: usize,
        row_idx: usize,
        col_idx: usize,
        kind: crate::sid_assigner::ShadowKind,
    ) -> Result<SheetCellId> {
        let sheet_id = self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_id(sheet_idx)
            .ok_or(BasicError::SheetIdxExceed(sheet_idx))?;
        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&sheet_id, row_idx, col_idx)?;
        let eid = self
            .controller
            .sid_assigner
            .get_shawdow_id(sheet_id, cell_id, kind);
        Ok(SheetCellId {
            sheet_id,
            cell_id: CellId::EphemeralCell(eid),
        })
    }

    /// [`Workbook::get_shadow_cell_id`] for `(row_idx[i], col_idx[i])` pairs.
    /// The two lists must be the same length.
    pub fn get_shawdow_cell_ids(
        &mut self,
        sheet_idx: usize,
        row_idx: Vec<usize>,
        col_idx: Vec<usize>,
        kind: crate::sid_assigner::ShadowKind,
    ) -> Result<Vec<SheetCellId>> {
        if row_idx.len() != col_idx.len() {
            return Err(BasicError::IncompleteRowColLength(row_idx.len(), col_idx.len()).into());
        }
        let sheet_id = self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_id(sheet_idx)
            .ok_or(BasicError::SheetIdxExceed(sheet_idx))?;
        row_idx
            .into_iter()
            .zip(col_idx.into_iter())
            .map(|(row, col)| {
                let cell_id = self
                    .controller
                    .status
                    .navigator
                    .fetch_cell_id(&sheet_id, row, col)?;
                let eid = self
                    .controller
                    .sid_assigner
                    .get_shawdow_id(sheet_id, cell_id, kind);
                Ok(SheetCellId {
                    sheet_id,
                    cell_id: CellId::EphemeralCell(eid),
                })
            })
            .collect()
    }

    /// A shadow cell's value plus the on-sheet rectangle of the cell it
    /// shadows (same units as `Worksheet::get_cell_position`).
    pub fn get_shadow_info_by_id(&self, shadow_id: u64) -> Result<ShadowCellInfo> {
        let (sheet_id, cell_id) = self
            .controller
            .sid_assigner
            .get_cell_id(shadow_id)
            .ok_or(BasicError::InvalidShadowId(shadow_id))?;
        let (start_position, end_position) = self.get_cell_position_by_id(sheet_id, cell_id)?;
        let value = self
            .get_sheet_by_id(sheet_id)?
            .get_value_by_id(&CellId::EphemeralCell(shadow_id))?;
        Ok(ShadowCellInfo {
            start_position,
            end_position,
            value,
        })
    }

    fn get_cell_position_by_id(
        &self,
        sheet_id: SheetId,
        cell_id: CellId,
    ) -> Result<(CellPosition, CellPosition)> {
        if let CellId::EphemeralCell(e) = cell_id {
            return Err(BasicError::ReferencingEphemeralCell(e).into());
        }

        let (row, col) = self
            .controller
            .status
            .navigator
            .fetch_cell_idx(&sheet_id, &cell_id)?;
        let ws = self.get_sheet_by_id(sheet_id)?;
        let mut positioner = locked_write(&ws.positioner);
        let x = ws.get_col_start_x(col, &mut *positioner)?;
        let y = ws.get_row_start_y(row, &mut *positioner)?;
        let end_x = ws.get_col_start_x(col + 1, &mut *positioner)?;
        let end_y = ws.get_row_start_y(row + 1, &mut *positioner)?;
        drop(positioner);
        Ok((CellPosition { x, y }, CellPosition { x: end_x, y: end_y }))
    }

    /// Resolve `sheet_idx` and check that a `row_count` x `col_count` schema
    /// fits in the block.
    pub fn check_bind_block(
        &mut self,
        sheet_idx: usize,
        block_id: usize,
        row_count: usize,
        col_count: usize,
    ) -> Result<SheetId> {
        let sheet_id = self.get_worksheet_id(sheet_idx)?;

        let block_size = self
            .controller
            .status
            .navigator
            .get_block_size(&sheet_id, &block_id)?;
        if row_count > block_size.0 || col_count > block_size.1 {
            return Err(BasicError::BindBlockSizeMismatch(block_id, row_count, col_count).into());
        }
        Ok(sheet_id)
    }

    /// Resolve a (refName, key, field) triple to the concrete cell in a
    /// block-bound table. Mirrors how the BLOCKREF formula resolves at
    /// evaluation time:
    ///   1. refName → (sheetId, blockId) via the schema manager's ref map
    ///   2. enumerate the block's key cells and find the one whose value
    ///      matches `key`
    ///   3. ask the schema to convert (keyCellId, field) → BlockCellId
    ///
    /// Returns the BlockCell wrapped in a SheetCellId for direct use with
    /// e.g. cell-changed subscriptions or batch reads.
    pub fn get_cell_id_by_block_ref(
        &self,
        ref_name: &str,
        key: &str,
        field: &str,
    ) -> Result<SheetCellId> {
        let status = &self.controller.status;
        let navigator = &status.navigator;
        let bp_fetcher = |sid: &SheetId, bid: &BlockId| navigator.get_block_place(sid, bid).ok();

        let (sheet_id, key_cell_ids) = status
            .block_schema_manager
            .get_all_key_cell_ids(ref_name, &bp_fetcher)
            .ok_or_else(|| {
                BasicError::InvalidFormula(format!("unknown block ref: {}", ref_name))
            })?;

        // Read each key cell's string value and find the one matching `key`.
        let text_fetcher = |id: TextId| status.text_id_manager.get_string(&id).unwrap_or_default();
        let key_string = key.to_string();
        let matched_key_cell = key_cell_ids
            .into_iter()
            .find(|bcid| {
                status
                    .container
                    .get_cell(sheet_id, &CellId::BlockCell(*bcid))
                    .map(|cell| cell.value.to_string(&text_fetcher) == key_string)
                    .unwrap_or(false)
            })
            .ok_or_else(|| {
                BasicError::InvalidFormula(format!(
                    "key '{}' not found in block ref '{}'",
                    key, ref_name
                ))
            })?;

        let field_string = field.to_string();
        let bcid = status
            .block_schema_manager
            .partially_resolve(ref_name, matched_key_cell, &field_string)
            .ok_or_else(|| {
                BasicError::InvalidFormula(format!(
                    "field '{}' not found in block ref '{}'",
                    field, ref_name
                ))
            })?;

        Ok(SheetCellId {
            sheet_id,
            cell_id: CellId::BlockCell(bcid),
        })
    }

    /// Export a block's data as a row-per-key, column-per-field matrix of
    /// values.
    ///
    /// - `ref_name`: the block's bound ref name.
    /// - `key_filter`: when `Some`, keep only rows whose key cell's string
    ///   value is in the list (order follows the block's keys, not the
    ///   filter); when `None`, every key row is returned.
    /// - `field_filter`: when `Some`, keep only these fields, in the schema's
    ///   field order; when `None`, every field is returned.
    ///
    /// Columns follow the same order as `get_all_fields(ref_name)` (filtered),
    /// so the host can pair each column with that field list and the key index
    /// it already holds — no metadata is duplicated here.
    pub fn export_block_data(
        &self,
        ref_name: &str,
        key_filter: Option<Vec<String>>,
        field_filter: Option<Vec<String>>,
    ) -> Result<Vec<BlockDataRow>> {
        let status = &self.controller.status;
        let navigator = &status.navigator;
        let schema = &status.block_schema_manager;
        let bp_fetcher = |sid: &SheetId, bid: &BlockId| navigator.get_block_place(sid, bid).ok();

        let unknown = || BasicError::InvalidFormula(format!("unknown block ref: {}", ref_name));

        // Fields to emit, in schema order, optionally narrowed by the filter.
        let all_fields = schema.get_all_fields(ref_name).ok_or_else(unknown)?;
        let fields: Vec<String> = match &field_filter {
            Some(wanted) => all_fields
                .into_iter()
                .filter(|f| wanted.iter().any(|w| w == f))
                .collect(),
            None => all_fields,
        };

        let (sheet_id, key_cell_ids) = schema
            .get_all_key_cell_ids(ref_name, &bp_fetcher)
            .ok_or_else(unknown)?;

        let text_fetcher = |id: TextId| status.text_id_manager.get_string(&id).unwrap_or_default();
        let key_set: Option<std::collections::HashSet<String>> =
            key_filter.map(|ks| ks.into_iter().collect());

        let mut rows: Vec<BlockDataRow> = vec![];
        for key_cell in key_cell_ids {
            if let Some(set) = &key_set {
                let key_str = status
                    .container
                    .get_cell(sheet_id, &CellId::BlockCell(key_cell))
                    .map(|cell| cell.value.to_string(&text_fetcher))
                    .unwrap_or_default();
                if !set.contains(&key_str) {
                    continue;
                }
            }
            let mut row = Vec::with_capacity(fields.len());
            for field in &fields {
                let value = match schema.partially_resolve(ref_name, key_cell, field) {
                    Some(bcid) => read_display_value(status, sheet_id, &CellId::BlockCell(bcid)),
                    None => DisplayValue::Empty,
                };
                row.push(value);
            }
            rows.push(BlockDataRow { cells: row });
        }
        Ok(rows)
    }

    /// Snapshot of every cell whose value differs between the active
    /// temp branch and the committed (fork) status. Used by the host's
    /// diff layer to drive its overlay without needing JS-side
    /// snapshot/compare logic. Returns an empty diff when no temp
    /// branch is currently active.
    ///
    /// Position (`row`, `col`) reflects the *current* sheet coordinates
    /// in the temp branch — inserts may have shifted earlier rows since
    /// the fork point. A cell on a removed row or column is not in
    /// `cells`; the removal itself is in `lines`.
    pub fn get_temp_status_changes(&self) -> Result<TempStatusDiff> {
        let Some(temp) = &self.controller.temp_status else {
            return Ok(TempStatusDiff::default());
        };
        let shown = match self.controller.viewed_temp_step() {
            Some(k) => &temp.steps[..=k],
            None => &temp.steps[..],
        };
        let span = Span {
            base: &temp.fork_status,
            steps: shown,
        };
        let mut diff = span_changes(&span, &self.controller.status);
        diff.viewed_step = self.controller.viewed_temp_step();
        Ok(diff)
    }
}

/// A run of consecutive steps to read changes from: the state before the
/// first of them, and the steps. Its changes are judged against `base`.
pub(crate) struct Span<'a> {
    pub base: &'a Status,
    pub steps: &'a [Step],
}

/// What `span`'s steps changed, from its base to `now`. Each change names the
/// step (by index into `span.steps`) that made it; `step_ids` maps those
/// indices to ids. Reads the steps' records and the two snapshots only.
fn span_changes(span: &Span, now: &Status) -> TempStatusDiff {
    {
        // Which steps wrote (changed the input of) each cell, and the last
        // step to touch it at all. A step's own before/after snapshots tell
        // the two apart, so this stays right after undo and rollback.
        let mut writes: HashMap<(SheetId, CellId), Vec<TempCellWrite>> = HashMap::new();
        let mut last_value_step: HashMap<(SheetId, CellId), usize> = HashMap::new();
        let mut last_style_step: HashMap<(SheetId, CellId), usize> = HashMap::new();
        for (idx, step) in span.steps.iter().enumerate() {
            for key in &step.updated_cells {
                last_value_step.insert(*key, idx);
            }
            // What each write left, read from the step's own snapshot: costs
            // the writes, not the branch.
            for key @ (sheet_id, cell_id) in &step.cells.written {
                let after = &step.status_after;
                writes.entry(*key).or_default().push(TempCellWrite {
                    step: idx,
                    value: read_display_value(after, *sheet_id, cell_id),
                    formula: cell_input(after, *sheet_id, cell_id).formula(),
                });
            }
            for key in &step.style_updated {
                last_style_step.insert(*key, idx);
            }
        }

        let mut keys: Vec<(SheetId, CellId)> = last_value_step.keys().copied().collect();
        keys.extend(
            last_style_step
                .keys()
                .filter(|k| !last_value_step.contains_key(k))
                .copied(),
        );

        let positions = cell_positions(span, now, &keys);
        let mut cells: Vec<TempCellChange> = Vec::new();
        for (sheet_id, cell_id) in keys {
            // A cell that is no longer addressable (its line or block was
            // deleted) is a structural change, which this list does not carry.
            let Some(&(row, col)) = positions.get(&(sheet_id, cell_id)) else {
                continue;
            };
            let Some(sheet_idx) = now.sheet_info_manager.get_sheet_idx(&sheet_id) else {
                continue;
            };
            let old_input = cell_input(span.base, sheet_id, &cell_id);
            let new_input = cell_input(now, sheet_id, &cell_id);
            let old_value = read_display_value(span.base, sheet_id, &cell_id);
            let new_value = read_display_value(now, sheet_id, &cell_id);
            let styled = last_style_step.contains_key(&(sheet_id, cell_id));
            let kind = if input_changed(span.base, now, sheet_id, &cell_id) {
                if new_input == CellInput::Literal(DisplayValue::Empty)
                    && old_input != CellInput::Literal(DisplayValue::Empty)
                {
                    TempChangeKind::Cleared
                } else {
                    TempChangeKind::Written
                }
            } else if old_value != new_value {
                TempChangeKind::Recalculated
            } else if styled {
                TempChangeKind::StyleOnly
            } else {
                // Written back to what it was: nothing left to review.
                continue;
            };
            let step = match kind {
                TempChangeKind::StyleOnly => last_style_step[&(sheet_id, cell_id)],
                _ => {
                    let v = last_value_step.get(&(sheet_id, cell_id)).copied();
                    let s = last_style_step.get(&(sheet_id, cell_id)).copied();
                    v.max(s).unwrap_or(0)
                }
            };
            cells.push(TempCellChange {
                sheet_idx,
                row,
                col,
                kind,
                old_value,
                new_value,
                old_formula: old_input.formula(),
                new_formula: new_input.formula(),
                step,
                writes: writes.remove(&(sheet_id, cell_id)).unwrap_or_default(),
            });
        }
        cells.sort_by_key(|c| (c.sheet_idx, c.row, c.col));
        let lines = temp_line_changes(span, now);
        let blocks = temp_block_changes(span, now);
        let props = temp_prop_changes(span, now);
        TempStatusDiff {
            cells,
            lines,
            blocks,
            props,
            viewed_step: None,
            step_ids: span.steps.iter().map(|s| s.id).collect(),
        }
    }
}

impl Workbook {
    /// Evaluate a formula (with its leading `=`) as a condition on this sheet
    /// and return its truthiness; an error result, or a bad `sheet_idx`, is
    /// `Err`.
    ///
    /// Read-only from the caller's point of view: the formula is evaluated in
    /// a scratch ephemeral cell and the workbook is then put back exactly as
    /// it was — an open temp branch survives, and `revision` does not move.
    pub fn calc_condition(&mut self, sheet_idx: usize, f: String) -> Result<bool> {
        let sheet_id = self.get_worksheet_id(sheet_idx)?;
        // Evaluating needs a real transaction, and a real transaction would
        // discard the temp branch and count as a write. Snapshot what it
        // touches and restore it afterwards; `Status` is persistent, so the
        // clone is cheap.
        let status = self.controller.status.clone();
        let temp_status = self.controller.temp_status.take();
        let revision = self.controller.version_manager.revision;

        let effect = self
            .controller
            .handle_scratch_action(PayloadsAction::new().add_payload(EphemeralCellInput {
                sheet_idx,
                id: CALC_CONDITION_EPHEMERAL_ID,
                content: f.clone(),
            }));
        let value = match effect.status {
            StatusCode::Ok(_) => self
                .controller
                .status
                .container
                .get_cell(
                    sheet_id,
                    &CellId::EphemeralCell(CALC_CONDITION_EPHEMERAL_ID),
                )
                .map(|c| c.value.clone()),
            StatusCode::Err(_) => None,
        };

        self.controller.status = status;
        self.controller.temp_status = temp_status;
        self.controller.version_manager.revision = revision;

        match value {
            Some(v) if !v.is_error() => Ok(v.bool_value()),
            _ => Err(BasicError::InvalidFormula(f).into()),
        }
    }

    /// Get the worksheet id by its index.
    ///
    /// It is not recommended to use this function because worksheet id is an internal
    /// conception. Use this only when you know what you are doing.
    pub fn get_worksheet_id(&self, sheet_idx: usize) -> Result<SheetId> {
        self.controller
            .status
            .sheet_info_manager
            .get_sheet_id(sheet_idx)
            .ok_or(BasicError::SheetIdxExceed(sheet_idx).into())
    }
}

/// Rows and columns the branch inserted or removed, each run named by the
/// step that made it — read from the steps' own records ([`LineEvent`]),
/// oldest first, never by comparing whole sheets. A line inserted and later
/// removed inside the branch shows up nowhere. A removed line's gap sits
/// after its anchor; when a later step removed the anchor too, the gap
/// follows that step's record to the anchor's own anchor, and so on to a
/// line that still stands.
/// Where each of `keys` is now, all at once: one pass over a sheet's rows
/// and one over its columns, each stopping at the deepest line wanted, and
/// one pass over a block's own lines for its cells. Looking cells up one at a
/// time costs a scan from the top per cell, which a review of many cells far
/// down a sheet pays over and over.
///
/// Lines the branch removed are left out up front: they are not in the
/// vectors any more, and asking for one would scan to the sheet's end.
fn cell_positions(
    span: &Span,
    now: &Status,
    keys: &[(SheetId, CellId)],
) -> HashMap<(SheetId, CellId), (usize, usize)> {
    // (sheet, block, is_row) -> ids the branch removed.
    let mut gone: HashSet<(SheetId, Option<BlockId>, bool, u32)> = HashSet::new();
    for step in span.steps {
        for e in &step.lines {
            if let LineEventKind::Removed { .. } = e.kind {
                for id in &e.ids {
                    gone.insert((e.sheet_id, e.block_id, e.is_row, *id));
                }
            }
        }
    }

    // What to look for, per sheet.
    #[derive(Default)]
    struct Wanted {
        rows: HashSet<u32>,
        cols: HashSet<u32>,
        // block -> (its rows, its cols)
        blocks: HashMap<BlockId, (HashSet<u32>, HashSet<u32>)>,
    }
    let mut wanted: HashMap<SheetId, Wanted> = HashMap::new();
    for (sheet_id, cell_id) in keys {
        let Some(nav) = now.navigator.sheet_navs.get(sheet_id) else {
            continue;
        };
        let w = wanted.entry(*sheet_id).or_default();
        let sheet_line = |is_row: bool, id: u32| !gone.contains(&(*sheet_id, None, is_row, id));
        match cell_id {
            CellId::NormalCell(c) => {
                if sheet_line(true, c.row) && sheet_line(false, c.col) {
                    w.rows.insert(c.row);
                    w.cols.insert(c.col);
                }
            }
            CellId::BlockCell(b) => {
                let Some(bp) = nav.data.blocks.get(&b.block_id) else {
                    continue;
                };
                let block_line = |is_row: bool, id: u32| {
                    !gone.contains(&(*sheet_id, Some(b.block_id), is_row, id))
                };
                if !block_line(true, b.row) || !block_line(false, b.col) {
                    continue;
                }
                if sheet_line(true, bp.master.row) && sheet_line(false, bp.master.col) {
                    w.rows.insert(bp.master.row);
                    w.cols.insert(bp.master.col);
                }
                let e = w.blocks.entry(b.block_id).or_default();
                e.0.insert(b.row);
                e.1.insert(b.col);
            }
            CellId::EphemeralCell(_) => {}
        }
    }

    let mut out = HashMap::with_capacity(keys.len());
    for (sheet_id, w) in &wanted {
        let Some(nav) = now.navigator.sheet_navs.get(sheet_id) else {
            continue;
        };
        let rows = positions_of(&nav.data.rows, &w.rows);
        let cols = positions_of(&nav.data.cols, &w.cols);
        let blocks: HashMap<BlockId, (HashMap<u32, usize>, HashMap<u32, usize>)> = w
            .blocks
            .iter()
            .filter_map(|(id, (r, c))| {
                let bp = nav.data.blocks.get(id)?;
                Some((*id, (positions_of(&bp.rows, r), positions_of(&bp.cols, c))))
            })
            .collect();
        for (sid, cell_id) in keys.iter().filter(|(s, _)| s == sheet_id) {
            let at = match cell_id {
                CellId::NormalCell(c) => rows
                    .get(&c.row)
                    .zip(cols.get(&c.col))
                    .map(|(r, c)| (*r, *c)),
                CellId::BlockCell(b) => (|| {
                    let bp = nav.data.blocks.get(&b.block_id)?;
                    let (br, bc) = blocks.get(&b.block_id)?;
                    let mr = rows.get(&bp.master.row)?;
                    let mc = cols.get(&bp.master.col)?;
                    Some((mr + br.get(&b.row)?, mc + bc.get(&b.col)?))
                })(),
                CellId::EphemeralCell(_) => None,
            };
            if let Some(at) = at {
                out.insert((*sid, *cell_id), at);
            }
        }
    }
    out
}

/// The blocks the shown steps created, removed or moved, each folded into one
/// change. Reads the steps' own records: the cost is the number of block
/// events, never the size of a sheet.
/// The branch's sheet, merge, size and block-setting changes: each thing a
/// step touched, read in the fork and in `now`, kept when the two differ.
/// Costs the keys the steps recorded, never a pass over a sheet.
fn temp_prop_changes(span: &Span, now: &Status) -> Vec<TempPropChange> {
    use crate::controller::step_props as sp;
    // Each key once, in the order first touched, with the steps that did.
    let mut order: Vec<PropKey> = vec![];
    let mut steps_of: HashMap<PropKey, Vec<usize>> = HashMap::new();
    for (idx, step) in span.steps.iter().enumerate() {
        for key in &step.props {
            let steps = steps_of.entry(*key).or_insert_with(|| {
                order.push(*key);
                vec![]
            });
            if steps.last() != Some(&idx) {
                steps.push(idx);
            }
        }
    }
    let fork = span.base;
    let mut out = vec![];
    // Lines hidden or shown, one at a time here, joined into runs below.
    let mut lines: Vec<HiddenLine> = vec![];
    for key in order {
        if let PropKey::Name(id) = key {
            let steps = steps_of.remove(&key).unwrap_or_default();
            out.extend(name_change(fork, now, id, steps));
            continue;
        }
        let Some(sheet_id) = key.sheet_id() else {
            continue;
        };
        let sheet_idx = now.sheet_info_manager.get_sheet_idx(&sheet_id);
        let base = TempPropChange {
            sheet_idx,
            steps: steps_of.remove(&key).unwrap_or_default(),
            ..Default::default()
        };
        // A block as it stands now: its id, place and name. Gone means its
        // removal (or its sheet's) is the change to show, not this; made in
        // the branch means "new block" already says it all.
        let block = |block_id: BlockId| -> Option<TempPropChange> {
            fork.navigator.get_block_place(&sheet_id, &block_id).ok()?;
            let bp = now.navigator.get_block_place(&sheet_id, &block_id).ok()?;
            let (row, col) = now
                .navigator
                .fetch_normal_cell_idx(&sheet_id, &bp.master)
                .ok()?;
            let (row_count, col_count) = bp.get_block_size();
            Some(TempPropChange {
                row,
                col,
                row_count,
                col_count,
                block_id: Some(block_id),
                ref_name: now
                    .block_schema_manager
                    .fetch_block_ref_name(sheet_id, block_id),
                ..base.clone()
            })
        };
        let change = match key {
            PropKey::Sheet(_) => {
                let from = sp::sheet_name(fork, sheet_id);
                let to = sp::sheet_name(now, sheet_id);
                let kind = match (&from, &to) {
                    (None, Some(_)) => TempPropKind::SheetCreated,
                    (Some(_), None) => TempPropKind::SheetDeleted,
                    (Some(a), Some(b)) if a != b => TempPropKind::SheetRenamed,
                    _ => continue,
                };
                TempPropChange {
                    kind,
                    from_text: from,
                    to_text: to,
                    ..base
                }
            }
            PropKey::Merge(_, start) => {
                let from = sp::merge_end(fork, sheet_id, &start);
                let to = sp::merge_end(now, sheet_id, &start);
                if from == to || sheet_idx.is_none() {
                    continue;
                }
                // Show the merge that stands now, else the one split.
                let (kind, end) = match (to, from) {
                    (Some(end), _) => (TempPropKind::Merged, end),
                    (None, Some(end)) => (TempPropKind::Unmerged, end),
                    (None, None) => continue,
                };
                let (Some((r0, c0)), Some((r1, c1))) = (
                    sp::cell_place(now, sheet_id, &start),
                    sp::cell_place(now, sheet_id, &end),
                ) else {
                    continue;
                };
                TempPropChange {
                    kind,
                    row: r0,
                    col: c0,
                    row_count: r1.saturating_sub(r0) + 1,
                    col_count: c1.saturating_sub(c0) + 1,
                    ..base
                }
            }
            PropKey::RowHeight(_, row_id) => {
                let from = sp::row_height(fork, sheet_id, row_id);
                let to = sp::row_height(now, sheet_id, row_id);
                let Ok(row) = now.navigator.fetch_row_idx(&sheet_id, &row_id) else {
                    continue;
                };
                if from == to || sheet_idx.is_none() {
                    continue;
                }
                TempPropChange {
                    kind: TempPropKind::RowHeight,
                    row,
                    row_count: 1,
                    from_size: from,
                    to_size: to,
                    ..base
                }
            }
            PropKey::ColWidth(_, col_id) => {
                let from = sp::col_width(fork, sheet_id, col_id);
                let to = sp::col_width(now, sheet_id, col_id);
                let Ok(col) = now.navigator.fetch_col_idx(&sheet_id, &col_id) else {
                    continue;
                };
                if from == to || sheet_idx.is_none() {
                    continue;
                }
                TempPropChange {
                    kind: TempPropKind::ColWidth,
                    col,
                    col_count: 1,
                    from_size: from,
                    to_size: to,
                    ..base
                }
            }
            // Handled above, before a sheet is looked for.
            PropKey::Name(_) => continue,
            PropKey::RowHidden(_, row_id) => {
                let hidden = sp::row_hidden(now, sheet_id, row_id);
                let (Some(sheet_idx), Ok(row)) =
                    (sheet_idx, now.navigator.fetch_row_idx(&sheet_id, &row_id))
                else {
                    continue;
                };
                if sp::row_hidden(fork, sheet_id, row_id) != hidden {
                    lines.push(HiddenLine {
                        sheet_idx,
                        is_row: true,
                        hidden,
                        idx: row,
                        steps: base.steps,
                    });
                }
                continue;
            }
            PropKey::ColHidden(_, col_id) => {
                let hidden = sp::col_hidden(now, sheet_id, col_id);
                let (Some(sheet_idx), Ok(col)) =
                    (sheet_idx, now.navigator.fetch_col_idx(&sheet_id, &col_id))
                else {
                    continue;
                };
                if sp::col_hidden(fork, sheet_id, col_id) != hidden {
                    lines.push(HiddenLine {
                        sheet_idx,
                        is_row: false,
                        hidden,
                        idx: col,
                        steps: base.steps,
                    });
                }
                continue;
            }
            PropKey::BlockFields(_, block_id) => {
                let from = sp::block_fields(fork, sheet_id, block_id);
                let to = sp::block_fields(now, sheet_id, block_id);
                if from == to {
                    continue;
                }
                let Some(at) = block(block_id) else { continue };
                TempPropChange {
                    kind: TempPropKind::BlockFields,
                    from_fields: from,
                    to_fields: to,
                    ..at
                }
            }
            PropKey::BlockDescription(_, block_id) => {
                let from = sp::block_description(fork, sheet_id, block_id).unwrap_or_default();
                let to = sp::block_description(now, sheet_id, block_id).unwrap_or_default();
                if from == to {
                    continue;
                }
                let Some(at) = block(block_id) else { continue };
                TempPropChange {
                    kind: TempPropKind::BlockDescription,
                    from_text: Some(from),
                    to_text: Some(to),
                    ..at
                }
            }
            PropKey::BlockFilter(_, block_id) => {
                use crate::block_manager::filter::describe;
                let from = describe(fork, sheet_id, block_id);
                let to = describe(now, sheet_id, block_id);
                if from == to {
                    continue;
                }
                let Some(at) = block(block_id) else { continue };
                TempPropChange {
                    kind: TempPropKind::BlockFilter,
                    from_text: Some(from),
                    to_text: Some(to),
                    ..at
                }
            }
            PropKey::BlockPermissions(_, block_id) => {
                let from = sp::block_permissions(fork, sheet_id, block_id);
                let to = sp::block_permissions(now, sheet_id, block_id);
                if from == to {
                    continue;
                }
                let Some(at) = block(block_id) else { continue };
                let (from_policy, from_permissions) = from.unzip();
                let (to_policy, to_permissions) = to.unzip();
                TempPropChange {
                    kind: TempPropKind::BlockPermissions,
                    from_policy,
                    to_policy,
                    from_permissions,
                    to_permissions,
                    ..at
                }
            }
        };
        out.push(change);
    }
    out.extend(hidden_runs(lines));
    out
}

/// A defined name in the fork against now; `None` when it reads the same.
/// Placed where it points now, or where it pointed if it is gone.
fn name_change(
    fork: &Status,
    now: &Status,
    id: NameId,
    steps: Vec<usize>,
) -> Option<TempPropChange> {
    use crate::controller::step_props as sp;
    let from = sp::name_def(fork, id);
    let to = sp::name_def(now, id);
    let kind = match (&from, &to) {
        (None, Some(_)) => TempPropKind::NameCreated,
        (Some(_), None) => TempPropKind::NameDeleted,
        (Some(a), Some(b)) if a != b => TempPropKind::NameChanged,
        _ => return None,
    };
    let place = match &to {
        Some(_) => sp::name_place(now, id),
        None => sp::name_place(fork, id),
    }
    .and_then(|(sheet, row, col)| Some((now.sheet_info_manager.get_sheet_idx(&sheet)?, row, col)));
    let (from_text, from_formula) = from.unzip();
    let (to_text, to_formula) = to.unzip();
    let (sheet_idx, row, col) = match place {
        Some((s, r, c)) => (Some(s), r, c),
        None => (None, 0, 0),
    };
    Some(TempPropChange {
        kind,
        sheet_idx,
        steps,
        row,
        col,
        row_count: 1,
        col_count: 1,
        from_text,
        to_text,
        from_formula,
        to_formula,
        ..Default::default()
    })
}

/// One row or column whose visibility the branch changed.
struct HiddenLine {
    sheet_idx: usize,
    is_row: bool,
    hidden: bool,
    idx: usize,
    steps: Vec<usize>,
}

/// Adjacent lines hidden (or shown) on the same sheet, as one change each:
/// "rows 3–5 hidden" reads as one thing, the way it was done. A run's steps
/// are every step that touched any of its lines.
fn hidden_runs(mut lines: Vec<HiddenLine>) -> Vec<TempPropChange> {
    // By place: a line is here once, so neighbours in this order are
    // neighbours on the sheet.
    lines.sort_by_key(|l| (l.sheet_idx, l.is_row, l.idx));
    let mut out: Vec<TempPropChange> = vec![];
    let mut last: Option<(usize, bool, bool, usize)> = None;
    for l in lines {
        let joins = last.is_some_and(|(s, r, h, end)| {
            s == l.sheet_idx && r == l.is_row && h == l.hidden && end + 1 == l.idx
        });
        last = Some((l.sheet_idx, l.is_row, l.hidden, l.idx));
        if joins {
            let run = out.last_mut().expect("a run to join");
            if l.is_row {
                run.row_count += 1;
            } else {
                run.col_count += 1;
            }
            for s in l.steps {
                if !run.steps.contains(&s) {
                    run.steps.push(s);
                }
            }
            run.steps.sort_unstable();
            continue;
        }
        let kind = match (l.is_row, l.hidden) {
            (true, true) => TempPropKind::RowsHidden,
            (true, false) => TempPropKind::RowsShown,
            (false, true) => TempPropKind::ColsHidden,
            (false, false) => TempPropKind::ColsShown,
        };
        out.push(TempPropChange {
            kind,
            sheet_idx: Some(l.sheet_idx),
            steps: l.steps,
            row: if l.is_row { l.idx } else { 0 },
            col: if l.is_row { 0 } else { l.idx },
            row_count: if l.is_row { 1 } else { 0 },
            col_count: if l.is_row { 0 } else { 1 },
            ..Default::default()
        });
    }
    out
}

fn temp_block_changes(span: &Span, now: &Status) -> Vec<TempBlockChange> {
    #[derive(Default)]
    struct Fold {
        created: Option<usize>,
        /// Where it was before the branch, if a move came first.
        first_from: Option<NormalCellId>,
        moved: Option<usize>,
        /// Where it was, its size, and the step that removed it.
        removed: Option<(NormalCellId, usize, usize, usize)>,
    }
    let mut folds: HashMap<(SheetId, BlockId), Fold> = HashMap::new();
    let steps = span.steps;
    for (idx, step) in steps.iter().enumerate() {
        for e in &step.blocks {
            let f = folds.entry((e.sheet_id, e.block_id)).or_default();
            match &e.kind {
                BlockEventKind::Created => f.created = Some(idx),
                BlockEventKind::Moved { from } => {
                    if f.created.is_none() && f.moved.is_none() {
                        f.first_from = Some(*from);
                    }
                    f.moved = Some(idx);
                }
                BlockEventKind::Removed { master, rows, cols } => {
                    if f.created.take().is_none() {
                        let at = f.first_from.unwrap_or(*master);
                        f.removed = Some((at, *rows, *cols, idx));
                    }
                    f.moved = None;
                    f.first_from = None;
                }
            }
        }
    }

    let nav = &now.navigator;
    let mut out = Vec::new();
    for ((sheet_id, block_id), f) in folds {
        let Some(sheet_idx) = now.sheet_info_manager.get_sheet_idx(&sheet_id) else {
            continue;
        };
        let blank = |kind, step| TempBlockChange {
            sheet_idx,
            block_id,
            kind,
            row: 0,
            col: 0,
            row_count: 0,
            col_count: 0,
            from_row: None,
            from_col: None,
            ref_name: None,
            held_count: 0,
            held_sample: vec![],
            step,
        };
        if let Some((master, rows, cols, step)) = f.removed {
            // Its place is gone too when the rows or columns under it were
            // removed; then there is nowhere to draw it.
            if let Ok((row, col)) = nav.fetch_normal_cell_idx(&sheet_id, &master) {
                let held = steps[step].held.get(&(sheet_id, block_id));
                out.push(TempBlockChange {
                    row,
                    col,
                    row_count: rows,
                    col_count: cols,
                    ref_name: span
                        .base
                        .block_schema_manager
                        .fetch_block_ref_name(sheet_id, block_id),
                    held_count: held.map_or(0, |h| h.count),
                    held_sample: held.map_or(vec![], |h| h.sample.clone()),
                    ..blank(TempBlockChangeKind::Removed, step)
                });
            }
        }
        let standing = f
            .created
            .map(|s| (TempBlockChangeKind::Created, s))
            .or(f.moved.map(|s| (TempBlockChangeKind::Moved, s)));
        let Some((kind, step)) = standing else {
            continue;
        };
        let Ok(bp) = nav.get_block_place(&sheet_id, &block_id) else {
            continue;
        };
        let Ok((row, col)) = nav.fetch_normal_cell_idx(&sheet_id, &bp.master) else {
            continue;
        };
        let from = match kind {
            TempBlockChangeKind::Moved => f
                .first_from
                .and_then(|m| nav.fetch_normal_cell_idx(&sheet_id, &m).ok()),
            _ => None,
        };
        // A move back to where it started is no move.
        if kind == TempBlockChangeKind::Moved && from == Some((row, col)) {
            continue;
        }
        out.push(TempBlockChange {
            row,
            col,
            row_count: bp.rows.len(),
            col_count: bp.cols.len(),
            from_row: from.map(|p| p.0),
            from_col: from.map(|p| p.1),
            ref_name: now
                .block_schema_manager
                .fetch_block_ref_name(sheet_id, block_id),
            ..blank(kind, step)
        });
    }
    out.sort_by_key(|b| (b.sheet_idx, b.row, b.col, b.block_id, b.kind as u8));
    out
}

fn temp_line_changes(span: &Span, now: &Status) -> Vec<TempLineChange> {
    // Which lines: a sheet's own rows/columns, or one block's.
    type Key = (SheetId, Option<BlockId>, bool);
    // Lines the branch inserted that still stand: id -> step.
    let mut inserted: HashMap<(Key, u32), usize> = HashMap::new();
    // Every removal's anchor, branch-inserted lines included, for the chain.
    let mut anchor_of: HashMap<(Key, u32), Option<u32>> = HashMap::new();
    // Lines that were there before the branch and are gone: (id, step).
    let mut removed: Vec<(Key, u32, usize)> = Vec::new();
    for (idx, step) in span.steps.iter().enumerate() {
        for e in &step.lines {
            let key = (e.sheet_id, e.block_id, e.is_row);
            match e.kind {
                LineEventKind::Inserted => {
                    for id in &e.ids {
                        inserted.insert((key, *id), idx);
                    }
                }
                LineEventKind::Removed { anchor } => {
                    for id in &e.ids {
                        anchor_of.insert((key, *id), anchor);
                        if inserted.remove(&(key, *id)).is_none() {
                            removed.push((key, *id, idx));
                        }
                    }
                }
            }
        }
    }
    let standing = |key: Key, mut a: Option<u32>| {
        while let Some(id) = a {
            match anchor_of.get(&(key, id)) {
                Some(next) => a = *next,
                None => break,
            }
        }
        a
    };

    let mut keys: Vec<Key> = inserted
        .keys()
        .map(|(k, _)| *k)
        .chain(removed.iter().map(|(k, _, _)| *k))
        .collect();
    keys.sort();
    keys.dedup();

    let mut out = Vec::new();
    for key in keys {
        let (sheet_id, block_id, is_row) = key;
        let Some(sheet_idx) = now.sheet_info_manager.get_sheet_idx(&sheet_id) else {
            continue;
        };
        // The line ids in order: the sheet's, or the block's own.
        let lines_of = |status: &Status| -> Option<imbl::Vector<u32>> {
            let nav = status.navigator.sheet_navs.get(&sheet_id)?;
            Some(match block_id {
                None if is_row => nav.data.rows.clone(),
                None => nav.data.cols.clone(),
                Some(b) => {
                    let bp = nav.data.blocks.get(&b)?;
                    if is_row {
                        bp.rows.clone()
                    } else {
                        bp.cols.clone()
                    }
                }
            })
        };
        let Some(now_lines) = lines_of(now) else {
            continue;
        };
        // A block the branch created is new as a whole; its lines are not
        // changes of their own.
        let Some(fork_lines) = lines_of(span.base) else {
            continue;
        };
        // Where a block's line index lands on the sheet, and the block's
        // extent across; the sheet's own lines are where they are.
        let (offset, cross_start, cross_count) = match block_id {
            None => (0, 0, 0),
            Some(b) => {
                let Ok(bp) = now.navigator.get_block_place(&sheet_id, &b) else {
                    continue;
                };
                let Ok((r, c)) = now.navigator.fetch_normal_cell_idx(&sheet_id, &bp.master) else {
                    continue;
                };
                if is_row {
                    (r, c, bp.cols.len())
                } else {
                    (c, r, bp.rows.len())
                }
            }
        };

        let ins: Vec<(u32, usize)> = inserted
            .iter()
            .filter(|((k, _), _)| *k == key)
            .map(|((_, id), step)| (*id, *step))
            .collect();
        let rem: Vec<(u32, Option<u32>, usize)> = removed
            .iter()
            .filter(|(k, _, _)| *k == key)
            .map(|(_, id, step)| (*id, standing(key, anchor_of[&(key, *id)]), *step))
            .collect();

        // Where things are now (inserted lines, anchors) and were before the
        // branch (removed lines): one pass each, as deep as the deepest.
        let want_now: HashSet<u32> = ins
            .iter()
            .map(|(id, _)| *id)
            .chain(rem.iter().filter_map(|(_, a, _)| *a))
            .collect();
        let now_at = positions_of(&now_lines, &want_now);
        let fork_at = positions_of(&fork_lines, &rem.iter().map(|(id, _, _)| *id).collect());

        let change = |kind, start: usize, count, original_start, step| TempLineChange {
            sheet_idx,
            block_id,
            is_row,
            kind,
            start: offset + start,
            count,
            original_start,
            step,
            cross_start,
            cross_count,
        };

        // Inserted: consecutive lines one step put in.
        let mut placed: Vec<(usize, usize)> = ins
            .iter()
            .filter_map(|(id, step)| now_at.get(id).map(|p| (*p, *step)))
            .collect();
        placed.sort();
        let mut it = placed.into_iter().peekable();
        while let Some((start, step)) = it.next() {
            let mut count = 1;
            while it.peek() == Some(&(start + count, step)) {
                count += 1;
                it.next();
            }
            out.push(change(
                TempLineChangeKind::Inserted,
                start,
                count,
                None,
                step,
            ));
        }

        // Removed: lines one step took out of one gap, consecutive before
        // the branch. A gap whose anchor no longer resolves (pushed off the
        // sheet's end) is dropped.
        let mut gaps: Vec<(usize, usize, usize)> = Vec::new(); // (start, step, fork pos)
        for (id, anchor, step) in rem {
            let Some(pos) = fork_at.get(&id) else {
                continue;
            };
            let start = match anchor {
                None => 0,
                Some(a) => match now_at.get(&a) {
                    Some(p) => p + 1,
                    None => continue,
                },
            };
            gaps.push((start, step, *pos));
        }
        gaps.sort();
        let mut it = gaps.into_iter().peekable();
        while let Some((start, step, first)) = it.next() {
            let mut count = 1;
            while it.peek() == Some(&(start, step, first + count)) {
                count += 1;
                it.next();
            }
            out.push(change(
                TempLineChangeKind::Removed,
                start,
                count,
                Some(first),
                step,
            ));
        }
    }
    out.sort_by_key(|l| {
        (
            l.sheet_idx,
            !l.is_row,
            l.block_id,
            l.start,
            l.original_start,
        )
    });
    out
}

/// Recursively collect every `Operator::Function` id in an AST node. Recurses
/// through function args and the sub-expressions of BLOCKREF/BLOCKREFS (their
/// key/field conditions may themselves call functions). BLOCKREF itself is a
/// dedicated node, not an `Operator::Function`, so it is intentionally skipped.
fn collect_func_ids(node: &ast::Node, out: &mut BTreeSet<FuncId>) {
    match &node.pure {
        ast::PureNode::Func(f) => {
            if let ast::Operator::Function(fid) = &f.op {
                out.insert(*fid);
            }
            for arg in &f.args {
                collect_func_ids(arg, out);
            }
        }
        ast::PureNode::BlockRef(b) => match &**b {
            ast::BlockRefNode::Single { key, .. } => collect_func_ids(key, out),
            ast::BlockRefNode::Window { key, count, .. } => {
                collect_func_ids(key, out);
                collect_func_ids(count, out);
            }
            ast::BlockRefNode::Multi {
                key_condition,
                field_condition,
                ..
            } => {
                collect_func_ids(key_condition, out);
                collect_func_ids(field_condition, out);
            }
        },
        ast::PureNode::Value(_) | ast::PureNode::Reference(_) | ast::PureNode::ArrayConstant(_) => {
        }
    }
}

/// Whether a payload changes the conditional-formatting rule set, and therefore
/// requires the shadows to be rebuilt across the sheet rather than incrementally.
fn is_data_validation_payload(p: &crate::edit_action::EditPayload) -> bool {
    matches!(p, crate::edit_action::EditPayload::SetDataValidation(_))
}

fn is_conditional_formatting_payload(p: &crate::edit_action::EditPayload) -> bool {
    use crate::edit_action::EditPayload;
    matches!(
        p,
        EditPayload::CreateConditionalFormattingRule(_)
            | EditPayload::UpdateConditionalFormattingRule(_)
            | EditPayload::MoveConditionalFormattingRule(_)
            | EditPayload::DeleteConditionalFormattingRule(_)
    )
}

#[cfg(test)]
mod temp_change_tests {
    use super::Workbook;
    use crate::controller::StepMeta;
    use crate::controller::display::{TempChangeKind, TempLineChangeKind, Value};
    use crate::edit_action::{
        CellClear, CellInput, CellStyleUpdate, EditPayload, PayloadsAction, StyleUpdateType,
    };

    fn written_by(c: &crate::controller::display::TempCellChange) -> Vec<usize> {
        c.writes.iter().map(|w| w.step).collect()
    }

    fn step(wb: &mut Workbook, payloads: Vec<EditPayload>) {
        wb.handle_action_in_temp_status_with(
            PayloadsAction {
                payloads,
                undoable: true,
                init: false,
            },
            StepMeta::default(),
        );
    }

    fn input(row: usize, col: usize, content: &str) -> EditPayload {
        EditPayload::CellInput(CellInput {
            sheet_idx: 0,
            row,
            col,
            content: content.to_string(),
        })
    }

    fn committed(wb: &mut Workbook, payloads: Vec<EditPayload>) {
        wb.handle_action(crate::edit_action::EditAction::Payloads(PayloadsAction {
            payloads,
            undoable: true,
            init: false,
        }));
    }

    #[test]
    fn classifies_written_recalculated_cleared_and_style_only() {
        let mut wb = Workbook::default();
        // Committed: A1=1, A2=2, A3=SUM(A1:A2), B1="old", C1=5.
        committed(
            &mut wb,
            vec![
                input(0, 0, "1"),
                input(1, 0, "2"),
                input(2, 0, "=SUM(A1:A2)"),
                input(0, 1, "old"),
                input(0, 2, "5"),
            ],
        );

        step(&mut wb, vec![input(0, 0, "10")]);
        step(
            &mut wb,
            vec![EditPayload::CellClear(CellClear {
                sheet_idx: 0,
                row: 0,
                col: 1,
            })],
        );
        step(
            &mut wb,
            vec![EditPayload::CellStyleUpdate(CellStyleUpdate {
                sheet_idx: 0,
                row: 0,
                col: 2,
                ty: StyleUpdateType {
                    set_font_bold: Some(true),
                    ..Default::default()
                },
            })],
        );

        let cells = wb.get_temp_status_changes().unwrap().cells;
        let at = |row, col| {
            cells
                .iter()
                .find(|c| c.row == row && c.col == col)
                .unwrap_or_else(|| panic!("no change at ({row},{col})"))
        };

        let a1 = at(0, 0);
        assert_eq!(a1.kind, TempChangeKind::Written);
        assert_eq!(a1.old_value, Value::Number(1.0));
        assert_eq!(a1.new_value, Value::Number(10.0));
        assert_eq!(written_by(a1), vec![0]);
        assert_eq!(a1.step, 0);

        let a3 = at(2, 0);
        assert_eq!(a3.kind, TempChangeKind::Recalculated);
        assert_eq!(a3.old_formula.as_deref(), Some("SUM(A1:A2)"));
        assert_eq!(a3.new_formula, a3.old_formula);
        assert_eq!(a3.new_value, Value::Number(12.0));
        assert!(a3.writes.is_empty());
        assert_eq!(a3.step, 0);

        let b1 = at(0, 1);
        assert_eq!(b1.kind, TempChangeKind::Cleared);
        assert_eq!(b1.old_value, Value::Str("old".to_string()));
        assert_eq!(b1.step, 1);

        let c1 = at(0, 2);
        assert_eq!(c1.kind, TempChangeKind::StyleOnly);
        assert_eq!(c1.step, 2);

        // Untouched A2 is not listed.
        assert!(cells.iter().all(|c| !(c.row == 1 && c.col == 0)));
    }

    #[test]
    fn a_cell_written_back_to_its_value_is_not_listed() {
        let mut wb = Workbook::default();
        committed(&mut wb, vec![input(0, 0, "1")]);
        step(&mut wb, vec![input(0, 0, "2")]);
        step(&mut wb, vec![input(0, 0, "1")]);
        let cells = wb.get_temp_status_changes().unwrap().cells;
        assert!(cells.is_empty(), "{cells:?}");
    }

    #[test]
    fn written_by_lists_every_writing_step_and_counts_split() {
        let mut wb = Workbook::default();
        committed(&mut wb, vec![input(0, 0, "1"), input(1, 0, "=A1*2")]);
        step(&mut wb, vec![input(0, 0, "2")]);
        step(&mut wb, vec![input(0, 1, "x")]);
        step(&mut wb, vec![input(0, 0, "3")]);

        let cells = wb.get_temp_status_changes().unwrap().cells;
        let a1 = cells.iter().find(|c| c.row == 0 && c.col == 0).unwrap();
        assert_eq!(written_by(a1), vec![0, 2]);
        // Each write says what it left.
        let left: Vec<_> = a1.writes.iter().map(|w| w.value.clone()).collect();
        assert_eq!(left, vec![Value::Number(2.0), Value::Number(3.0)]);
        assert!(a1.writes.iter().all(|w| w.formula.is_none()));
        assert_eq!(a1.step, 2);

        let steps = wb.get_temp_steps();
        // Step 0 wrote A1 and moved A2 through its formula.
        assert_eq!(steps[0].cell_count, 1);
        assert_eq!(steps[0].recalculated_count, 1);
        assert_eq!(steps[1].cell_count, 1);
        assert_eq!(steps[1].recalculated_count, 0);
    }

    fn rows(insert: bool, start: usize, count: usize) -> EditPayload {
        use crate::edit_action::{DeleteRows, InsertRows};
        if insert {
            EditPayload::InsertRows(InsertRows {
                sheet_idx: 0,
                start,
                count,
            })
        } else {
            EditPayload::DeleteRows(DeleteRows {
                sheet_idx: 0,
                start,
                count,
            })
        }
    }

    fn block(row: usize, col: usize, rows: usize, cols: usize) -> EditPayload {
        use crate::edit_action::CreateBlock;
        EditPayload::CreateBlock(CreateBlock {
            sheet_idx: 0,
            id: 1,
            master_row: row,
            master_col: col,
            row_cnt: rows,
            col_cnt: cols,
            owner: None,
            modify_policy: None,
            permissions: None,
            description: None,
            analyzes: None,
            pivot: None,
        })
    }

    trait WithId {
        fn with_id(self, id: usize) -> Self;
    }

    impl WithId for EditPayload {
        fn with_id(mut self, id: usize) -> Self {
            if let EditPayload::CreateBlock(b) = &mut self {
                b.id = id;
            }
            self
        }
    }

    /// (is_row, kind, start, count, original_start, step, cross_start, cross_count)
    type BlockLine = (
        bool,
        TempLineChangeKind,
        usize,
        usize,
        Option<usize>,
        usize,
        usize,
        usize,
    );

    fn block_summary(wb: &Workbook) -> Vec<BlockLine> {
        wb.get_temp_status_changes()
            .unwrap()
            .lines
            .into_iter()
            .filter(|l| l.block_id == Some(1))
            .map(|l| {
                (
                    l.is_row,
                    l.kind,
                    l.start,
                    l.count,
                    l.original_start,
                    l.step,
                    l.cross_start,
                    l.cross_count,
                )
            })
            .collect()
    }

    fn line_summary(
        wb: &Workbook,
    ) -> Vec<(bool, TempLineChangeKind, usize, usize, Option<usize>, usize)> {
        wb.get_temp_status_changes()
            .unwrap()
            .lines
            .into_iter()
            .map(|l| (l.is_row, l.kind, l.start, l.count, l.original_start, l.step))
            .collect()
    }

    #[test]
    fn inserted_and_removed_rows_are_runs_named_by_their_step() {
        use TempLineChangeKind::*;
        let mut wb = Workbook::default();
        step(&mut wb, vec![rows(true, 3, 2)]);
        // Now-index 10 and 11 are the original rows 8 and 9.
        step(&mut wb, vec![rows(false, 10, 2)]);
        assert_eq!(
            line_summary(&wb),
            vec![
                (true, Inserted, 3, 2, None, 0),
                (true, Removed, 10, 2, Some(8), 1),
            ]
        );
    }

    #[test]
    fn a_removed_run_stays_after_its_anchor_as_lines_shift() {
        use TempLineChangeKind::*;
        let mut wb = Workbook::default();
        // Remove original rows 5 and 6: the gap sits after row 4.
        step(&mut wb, vec![rows(false, 5, 2)]);
        // Three rows above it push row 4 to index 7; the gap follows.
        step(&mut wb, vec![rows(true, 1, 3)]);
        assert_eq!(
            line_summary(&wb),
            vec![
                (true, Inserted, 1, 3, None, 1),
                (true, Removed, 8, 2, Some(5), 0),
            ]
        );
        // Now remove the anchor itself (original row 4, at index 7): both
        // gaps fall back to original row 3, at index 6.
        step(&mut wb, vec![rows(false, 7, 1)]);
        assert_eq!(
            line_summary(&wb),
            vec![
                (true, Inserted, 1, 3, None, 1),
                (true, Removed, 7, 1, Some(4), 2),
                (true, Removed, 7, 2, Some(5), 0),
            ]
        );
    }

    #[test]
    fn lines_inserted_then_removed_in_the_branch_are_not_listed() {
        let mut wb = Workbook::default();
        step(&mut wb, vec![rows(true, 2, 2)]);
        step(&mut wb, vec![rows(false, 2, 2)]);
        assert!(line_summary(&wb).is_empty());

        use crate::edit_action::InsertCols;
        step(
            &mut wb,
            vec![EditPayload::InsertCols(InsertCols {
                sheet_idx: 0,
                start: 1,
                count: 1,
            })],
        );
        assert_eq!(
            line_summary(&wb),
            vec![(false, TempLineChangeKind::Inserted, 1, 1, None, 2)]
        );
    }

    #[test]
    fn a_reference_that_moved_with_its_lines_is_not_a_write() {
        let mut wb = Workbook::default();
        committed(
            &mut wb,
            vec![
                input(0, 0, "1"),
                input(1, 0, "2"),
                input(2, 0, "3"),
                input(3, 0, "=SUM(A1:A3)"),
            ],
        );
        // Removing row 2 turns the text into SUM(A1:A2) and the value into
        // 4, but nobody touched the formula.
        step(&mut wb, vec![rows(false, 1, 1)]);
        let cells = wb.get_temp_status_changes().unwrap().cells;
        let sum = cells
            .iter()
            .find(|c| c.row == 2 && c.col == 0)
            .unwrap_or_else(|| panic!("{cells:?}"));
        assert_eq!(sum.kind, TempChangeKind::Recalculated);
        assert_eq!(sum.new_value, Value::Number(4.0));
        assert!(sum.writes.is_empty());
        let steps = wb.get_temp_steps();
        assert_eq!(steps[0].cell_count, 0);
        assert_eq!(steps[0].recalculated_count, 1);
    }

    #[test]
    fn removals_that_meet_share_one_gap_and_keep_their_steps() {
        use TempLineChangeKind::*;
        let mut wb = Workbook::default();
        // Original rows 5 and 6, then 7 (now at index 5), then 4 (index 4):
        // one gap after row 3, removed by three steps.
        step(&mut wb, vec![rows(false, 5, 2)]);
        step(&mut wb, vec![rows(false, 5, 1)]);
        assert_eq!(
            line_summary(&wb),
            vec![
                (true, Removed, 5, 2, Some(5), 0),
                (true, Removed, 5, 1, Some(7), 1),
            ]
        );
        step(&mut wb, vec![rows(false, 4, 1)]);
        assert_eq!(
            line_summary(&wb),
            vec![
                (true, Removed, 4, 1, Some(4), 2),
                (true, Removed, 4, 2, Some(5), 0),
                (true, Removed, 4, 1, Some(7), 1),
            ]
        );
    }

    #[test]
    fn a_step_s_line_record_never_changes_afterwards() {
        let mut wb = Workbook::default();
        step(&mut wb, vec![rows(false, 5, 2)]);
        let first = wb.controller.temp_steps()[0].lines.clone();
        // Remove the anchor, insert above it, remove more at the gap.
        step(&mut wb, vec![rows(false, 4, 1)]);
        step(&mut wb, vec![rows(true, 0, 3)]);
        step(&mut wb, vec![rows(false, 7, 1)]);
        assert_eq!(wb.controller.temp_steps()[0].lines, first);
    }

    #[test]
    fn one_step_removing_neighbours_in_two_payloads_is_one_gap() {
        use crate::controller::LineEventKind;
        let mut wb = Workbook::default();
        // Row 5, then row 4: both gone, anchored after row 3.
        step(&mut wb, vec![rows(false, 5, 1), rows(false, 4, 1)]);
        let lines = &wb.controller.temp_steps()[0].lines;
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert_eq!(lines[0].kind, LineEventKind::Removed { anchor: Some(3) });
        assert_eq!(lines[0].ids, vec![4, 5]);
        assert_eq!(
            line_summary(&wb),
            vec![(true, TempLineChangeKind::Removed, 4, 2, Some(4), 0)]
        );
    }

    #[test]
    fn lines_one_step_inserts_and_removes_leave_no_record() {
        let mut wb = Workbook::default();
        step(&mut wb, vec![rows(true, 2, 2), rows(false, 2, 2)]);
        assert!(wb.controller.temp_steps()[0].lines.is_empty());
        assert!(line_summary(&wb).is_empty());
    }

    #[test]
    fn a_block_s_rows_inserted_and_removed_are_placed_on_the_sheet() {
        use crate::edit_action::{DeleteRowsInBlock, InsertRowsInBlock};
        use TempLineChangeKind::*;
        let mut wb = Workbook::default();
        // A block at B2 (row 1, col 1), 6 records by 3 fields.
        committed(&mut wb, vec![block(1, 1, 6, 3)]);
        // Records 2 and 3 go; the gap sits after record 1.
        step(
            &mut wb,
            vec![EditPayload::DeleteRowsInBlock(DeleteRowsInBlock {
                sheet_idx: 0,
                block_id: 1,
                start: 2,
                cnt: 2,
            })],
        );
        // A record at the top pushes record 1, and the gap, down one.
        step(
            &mut wb,
            vec![EditPayload::InsertRowsInBlock(InsertRowsInBlock {
                sheet_idx: 0,
                block_id: 1,
                start: 0,
                cnt: 1,
            })],
        );
        assert_eq!(
            block_summary(&wb),
            vec![
                (true, Inserted, 1, 1, None, 1, 1, 3),
                (true, Removed, 4, 2, Some(2), 0, 1, 3),
            ]
        );
        // The sheet's own rows did not move.
        let lines = wb.get_temp_status_changes().unwrap().lines;
        assert!(lines.iter().all(|l| l.block_id.is_some()), "{lines:?}");
    }

    #[test]
    fn cells_are_placed_by_id_after_sheet_and_block_lines_move() {
        use crate::edit_action::{DeleteRowsInBlock, InsertRowsInBlock};
        let mut wb = Workbook::default();
        // A 4x2 block at B2.
        committed(&mut wb, vec![block(1, 1, 4, 2)]);
        step(
            &mut wb,
            vec![
                input(0, 0, "top"),
                input(3, 2, "in block"), // block row 2, field 1
                input(900_000, 4, "deep"),
                input(10, 0, "doomed"),
            ],
        );
        step(&mut wb, vec![rows(false, 10, 1)]); // the "doomed" row goes
        step(&mut wb, vec![rows(true, 0, 2)]); // two rows on top
        step(
            &mut wb,
            vec![
                EditPayload::DeleteRowsInBlock(DeleteRowsInBlock {
                    sheet_idx: 0,
                    block_id: 1,
                    start: 0,
                    cnt: 1,
                }),
                EditPayload::InsertRowsInBlock(InsertRowsInBlock {
                    sheet_idx: 0,
                    block_id: 1,
                    start: 0,
                    cnt: 3,
                }),
            ],
        );
        let mut at: Vec<(usize, usize, String)> = wb
            .get_temp_status_changes()
            .unwrap()
            .cells
            .into_iter()
            .filter(|c| c.kind == TempChangeKind::Written)
            .map(|c| (c.row, c.col, format!("{:?}", c.new_value)))
            .collect();
        at.sort();
        let placed: Vec<(usize, usize)> = at.iter().map(|(r, c, _)| (*r, *c)).collect();
        // top: row 0 + 2. In block: block now starts at row 3, and its row 2
        // moved to 2 - 1 + 3 = 4 within it. Deep: - 1 + 2. Doomed: gone.
        assert_eq!(placed, vec![(2, 0), (7, 2), (900_001, 4)], "{at:?}");
    }

    #[test]
    fn a_block_row_operation_does_not_count_untouched_cells_as_recalculated() {
        use crate::edit_action::DeleteRowsInBlock;
        let mut wb = Workbook::default();
        committed(&mut wb, vec![block(1, 1, 4, 1)]);
        committed(
            &mut wb,
            (0..4).map(|r| input(1 + r, 1, &format!("v{r}"))).collect(),
        );
        step(
            &mut wb,
            vec![EditPayload::DeleteRowsInBlock(DeleteRowsInBlock {
                sheet_idx: 0,
                block_id: 1,
                start: 1,
                cnt: 1,
            })],
        );
        let steps = wb.get_temp_steps();
        assert_eq!(steps[0].cell_count, 0);
        assert_eq!(steps[0].block_rows_removed, 1);
        // The rows below the gap moved up, so their cells show new values
        // at their positions — but no cell's own value changed.
        assert_eq!(steps[0].recalculated_count, 0);
    }

    #[test]
    fn resizing_a_block_adds_or_drops_lines_at_its_end() {
        use crate::edit_action::ResizeBlock;
        use TempLineChangeKind::*;
        let mut wb = Workbook::default();
        committed(&mut wb, vec![block(1, 1, 6, 3)]);
        step(
            &mut wb,
            vec![EditPayload::ResizeBlock(ResizeBlock {
                sheet_idx: 0,
                id: 1,
                new_row_cnt: Some(4),
                new_col_cnt: Some(5),
            })],
        );
        assert_eq!(
            block_summary(&wb),
            vec![
                (true, Removed, 5, 2, Some(4), 0, 1, 5),
                (false, Inserted, 4, 2, None, 0, 1, 4),
            ]
        );
    }

    #[test]
    fn a_block_made_in_the_branch_has_no_line_changes_of_its_own() {
        use crate::edit_action::InsertRowsInBlock;
        let mut wb = Workbook::default();
        step(&mut wb, vec![block(1, 1, 3, 3)]);
        step(
            &mut wb,
            vec![EditPayload::InsertRowsInBlock(InsertRowsInBlock {
                sheet_idx: 0,
                block_id: 1,
                start: 1,
                cnt: 1,
            })],
        );
        assert!(block_summary(&wb).is_empty());
    }

    fn shown(wb: &Workbook, row: usize, col: usize) -> String {
        format!(
            "{:?}",
            wb.get_sheet_by_idx(0).unwrap().get_value(row, col).unwrap()
        )
    }

    #[test]
    fn viewing_a_step_shows_its_state_and_the_changes_up_to_it() {
        use TempLineChangeKind::*;
        let mut wb = Workbook::default();
        committed(&mut wb, vec![input(0, 0, "0"), input(5, 0, "keep")]);
        step(&mut wb, vec![input(0, 0, "1")]);
        step(&mut wb, vec![input(0, 0, "2"), input(0, 1, "b")]);
        step(&mut wb, vec![rows(false, 2, 1)]);
        let latest = shown(&wb, 0, 0);

        assert!(wb.view_temp_step(Some(0)));
        assert_eq!(shown(&wb, 0, 0), format!("{:?}", crate::Value::Number(1.0)));
        let diff = wb.get_temp_status_changes().unwrap();
        assert_eq!(diff.viewed_step, Some(0));
        let cells: Vec<(usize, usize, Vec<usize>)> = diff
            .cells
            .iter()
            .map(|c| (c.row, c.col, written_by(c)))
            .collect();
        assert_eq!(cells, vec![(0, 0, vec![0])]);
        assert!(diff.lines.is_empty(), "the row goes only in step 2");
        // Every step is still listed, for picking another.
        assert_eq!(wb.get_temp_steps().len(), 3);

        // Step 1: both writes, nothing removed yet; "keep" still at row 5.
        assert!(wb.view_temp_step(Some(1)));
        let diff = wb.get_temp_status_changes().unwrap();
        assert_eq!(diff.cells.len(), 2);
        assert_eq!(
            shown(&wb, 5, 0),
            format!("{:?}", crate::Value::Str("keep".into()))
        );

        // Back to the latest: the full diff again.
        assert!(wb.view_temp_step(None));
        let diff = wb.get_temp_status_changes().unwrap();
        assert_eq!(diff.viewed_step, None);
        assert_eq!(
            diff.lines.iter().map(|l| l.kind).collect::<Vec<_>>(),
            vec![Removed]
        );
        assert_eq!(shown(&wb, 0, 0), latest);
        // The last step IS the latest version: no view to enter.
        assert!(!wb.view_temp_step(Some(2)));
        assert_eq!(wb.get_temp_status_changes().unwrap().viewed_step, None);
    }

    #[test]
    fn a_viewed_version_is_read_only() {
        let mut wb = Workbook::default();
        step(&mut wb, vec![input(0, 0, "1")]);
        step(&mut wb, vec![input(0, 0, "2")]);
        wb.view_temp_step(Some(0));
        let effect = wb.handle_action_in_temp_status_with(
            PayloadsAction {
                payloads: vec![input(0, 0, "3")],
                undoable: true,
                init: false,
            },
            StepMeta::default(),
        );
        assert!(matches!(
            effect.status,
            crate::edit_action::StatusCode::Err(_)
        ));
        assert!(!wb.undo());
        assert!(!wb.redo());
        assert_eq!(wb.get_temp_steps().len(), 2);
        wb.view_temp_step(None);
        assert_eq!(shown(&wb, 0, 0), format!("{:?}", crate::Value::Number(2.0)));
    }

    #[test]
    fn commit_and_rollback_end_a_view_on_the_branch_head() {
        let mut wb = Workbook::default();
        step(&mut wb, vec![input(0, 0, "1")]);
        step(&mut wb, vec![input(0, 0, "2")]);
        step(&mut wb, vec![input(0, 0, "3")]);

        wb.view_temp_step(Some(0));
        // Keep two: the view ends and the state is step 1's.
        assert!(wb.rollback_temp_status(2));
        assert_eq!(wb.get_temp_status_changes().unwrap().viewed_step, None);
        assert_eq!(shown(&wb, 0, 0), format!("{:?}", crate::Value::Number(2.0)));

        wb.view_temp_step(Some(0));
        // Keeping everything changes nothing but the view.
        assert!(wb.rollback_temp_status(5));
        assert_eq!(shown(&wb, 0, 0), format!("{:?}", crate::Value::Number(2.0)));

        wb.view_temp_step(Some(0));
        wb.commit_temp_status();
        assert!(!wb.is_in_temp_mode());
        assert_eq!(shown(&wb, 0, 0), format!("{:?}", crate::Value::Number(2.0)));
    }

    /// (kind, row, col, rows, cols, from, step) for each block change.
    type BlockChange = (
        crate::controller::display::TempBlockChangeKind,
        usize,
        usize,
        usize,
        usize,
        Option<(usize, usize)>,
        usize,
    );

    fn block_changes(wb: &Workbook) -> Vec<BlockChange> {
        wb.get_temp_status_changes()
            .unwrap()
            .blocks
            .iter()
            .map(|b| {
                let from = b.from_row.zip(b.from_col);
                (b.kind, b.row, b.col, b.row_count, b.col_count, from, b.step)
            })
            .collect()
    }

    fn move_block(id: usize, row: usize, col: usize) -> EditPayload {
        EditPayload::MoveBlock(crate::edit_action::MoveBlock {
            sheet_idx: 0,
            id,
            new_master_row: row,
            new_master_col: col,
        })
    }

    fn remove_block(id: usize) -> EditPayload {
        EditPayload::RemoveBlock(crate::edit_action::RemoveBlock { sheet_idx: 0, id })
    }

    #[test]
    fn created_converted_removed_and_moved_blocks_are_changes() {
        use crate::controller::display::TempBlockChangeKind::*;
        let mut wb = Workbook::default();
        committed(
            &mut wb,
            vec![input(1, 1, "a"), input(2, 1, "b"), block(20, 0, 3, 2)],
        );
        // A block in empty cells, the committed block moved, a block over
        // existing data.
        step(&mut wb, vec![block(5, 5, 2, 3).with_id(2)]);
        step(&mut wb, vec![move_block(1, 30, 4)]);
        step(
            &mut wb,
            vec![EditPayload::ConvertBlock(
                crate::edit_action::ConvertBlock {
                    sheet_idx: 0,
                    id: 3,
                    master_row: 1,
                    master_col: 1,
                    row_cnt: 2,
                    col_cnt: 1,
                },
            )],
        );
        assert_eq!(
            block_changes(&wb),
            vec![
                (Created, 1, 1, 2, 1, None, 2),
                (Created, 5, 5, 2, 3, None, 0),
                (Moved, 30, 4, 3, 2, Some((20, 0)), 1),
            ]
        );
        // The cells a conversion wraps did not change.
        assert!(wb.get_temp_status_changes().unwrap().cells.is_empty());
        let s = &wb.get_temp_steps();
        assert_eq!(
            (s[0].blocks_created, s[1].blocks_moved, s[2].blocks_created),
            (1, 1, 1)
        );

        // Removing the moved block reports it where it was before the
        // branch; removing a block the branch made leaves nothing.
        step(&mut wb, vec![remove_block(1), remove_block(2)]);
        let d = wb.get_temp_status_changes().unwrap();
        let removed = d.blocks.iter().find(|b| b.kind == Removed).unwrap();
        assert_eq!((removed.held_count, removed.held_sample.len()), (0, 0));
        assert_eq!(
            block_changes(&wb),
            vec![
                (Created, 1, 1, 2, 1, None, 2),
                (Removed, 20, 0, 3, 2, None, 3)
            ]
        );
    }

    #[test]
    fn block_changes_follow_rows_and_the_viewed_version() {
        use crate::controller::display::TempBlockChangeKind::*;
        let mut wb = Workbook::default();
        committed(&mut wb, vec![block(10, 0, 2, 2)]);
        step(&mut wb, vec![remove_block(1)]);
        step(&mut wb, vec![block(4, 4, 1, 1).with_id(2)]);
        // Rows inserted above shift both, like any cell.
        step(
            &mut wb,
            vec![EditPayload::InsertRows(crate::edit_action::InsertRows {
                sheet_idx: 0,
                start: 0,
                count: 2,
            })],
        );
        assert_eq!(
            block_changes(&wb),
            vec![
                (Created, 6, 4, 1, 1, None, 1),
                (Removed, 12, 0, 2, 2, None, 0)
            ]
        );
        // The first version only removed the block.
        assert!(wb.view_temp_step(Some(0)));
        assert_eq!(block_changes(&wb), vec![(Removed, 10, 0, 2, 2, None, 0)]);
    }

    #[test]
    fn an_amend_judges_the_whole_step_again() {
        let mut wb = Workbook::default();
        committed(&mut wb, vec![input(0, 0, "1"), input(0, 1, "=A1*2")]);
        step(&mut wb, vec![input(0, 0, "5"), input(3, 3, "new")]);
        let s = &wb.get_temp_steps()[0];
        assert_eq!((s.cell_count, s.recalculated_count), (2, 1));
        // The amend writes A1 back: the step as a whole no longer wrote it,
        // and B1 is back to its value.
        wb.handle_action_amend(
            PayloadsAction {
                payloads: vec![input(0, 0, "1")],
                undoable: true,
                init: false,
            },
            true,
        );
        let s = &wb.get_temp_steps()[0];
        assert_eq!((s.cell_count, s.recalculated_count), (1, 0));
        let d = wb.get_temp_status_changes().unwrap();
        assert_eq!(
            d.cells.iter().map(|c| (c.row, c.col)).collect::<Vec<_>>(),
            vec![(3, 3)]
        );
    }

    #[test]
    fn a_removed_block_says_what_it_held() {
        let mut wb = Workbook::default();
        committed(&mut wb, vec![block(2, 1, 3, 2)]);
        let put = |row, col, v: &str| {
            EditPayload::BlockInput(crate::edit_action::BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row,
                col,
                input: v.to_string(),
            })
        };
        committed(
            &mut wb,
            vec![
                put(0, 0, "a"),
                put(0, 1, "b"),
                put(1, 1, "c"),
                put(2, 0, "d"),
            ],
        );
        step(&mut wb, vec![remove_block(1)]);
        let d = wb.get_temp_status_changes().unwrap();
        let b = &d.blocks[0];
        assert_eq!(b.held_count, 4);
        assert_eq!(
            b.held_sample,
            vec![
                Value::Str("a".into()),
                Value::Str("b".into()),
                Value::Str("c".into())
            ]
        );
        // The cells went with the block; they are not listed one by one.
        assert!(d.cells.is_empty());
    }

    #[test]
    fn defined_names_created_changed_and_deleted_are_changes() {
        use crate::controller::display::TempPropKind as K;
        use crate::edit_action::{DefineName, RemoveName, RenameName};
        let define = |name: &str, formula: &str| {
            EditPayload::DefineName(DefineName {
                name: name.into(),
                formula: formula.into(),
                sheet_idx: 0,
            })
        };
        let mut wb = Workbook::default();
        committed(
            &mut wb,
            vec![
                define("Sales", "B2:B9"),
                define("Old", "C1"),
                define("Keep", "D1"),
            ],
        );
        // Renamed in one step and pointed elsewhere in the next: one change.
        step(
            &mut wb,
            vec![EditPayload::RenameName(RenameName {
                old_name: "Sales".into(),
                new_name: "Revenue".into(),
            })],
        );
        step(&mut wb, vec![define("Revenue", "B2:B20")]);
        step(
            &mut wb,
            vec![EditPayload::RemoveName(RemoveName { name: "Old".into() })],
        );
        // A constant: a change with no place.
        step(&mut wb, vec![define("TaxRate", "0.08")]);
        // Defined and deleted inside the branch: nothing.
        step(&mut wb, vec![define("Tmp", "E1")]);
        step(
            &mut wb,
            vec![EditPayload::RemoveName(RemoveName { name: "Tmp".into() })],
        );
        // Redefined to what it was: nothing.
        step(&mut wb, vec![define("Keep", "E5"), define("Keep", "D1")]);

        let got: Vec<_> = props(&wb)
            .into_iter()
            .map(|p| {
                (
                    p.kind,
                    p.sheet_idx.map(|s| (s, p.row, p.col)),
                    p.from_text,
                    p.to_text,
                    p.from_formula,
                    p.to_formula,
                    p.steps,
                )
            })
            .collect();
        let s = |v: &str| Some(v.to_string());
        assert_eq!(
            got,
            vec![
                (
                    K::NameChanged,
                    Some((0, 1, 1)),
                    s("Sales"),
                    s("Revenue"),
                    s("Sheet1!B2:B9"),
                    s("Sheet1!B2:B20"),
                    vec![0, 1],
                ),
                // Placed where it pointed: it points nowhere now.
                (
                    K::NameDeleted,
                    Some((0, 0, 2)),
                    s("Old"),
                    None,
                    s("Sheet1!C1"),
                    None,
                    vec![2],
                ),
                // A constant has no place.
                (
                    K::NameCreated,
                    None,
                    None,
                    s("TaxRate"),
                    None,
                    s("0.08"),
                    vec![3]
                ),
            ]
        );
        assert_eq!(wb.get_temp_steps()[1].names_changed, 1);
    }

    #[test]
    fn hidden_and_shown_lines_are_changes_in_runs() {
        use crate::controller::display::TempPropKind as K;
        use crate::edit_action::SetVisible;
        let vis = |is_row, start, visible| {
            EditPayload::SetVisible(SetVisible {
                is_row,
                sheet_idx: 0,
                start,
                visible,
            })
        };
        let mut wb = Workbook::default();
        committed(&mut wb, vec![vis(false, 6, false)]);
        // Rows 3 and 4 in one step, 5 in the next: one run, both steps.
        step(&mut wb, vec![vis(true, 2, false), vis(true, 3, false)]);
        step(&mut wb, vec![vis(true, 4, false), vis(false, 6, true)]);
        // Hidden and shown again in the branch: nothing to review.
        step(&mut wb, vec![vis(true, 9, false)]);
        step(&mut wb, vec![vis(true, 9, true)]);
        // A gap splits runs.
        step(&mut wb, vec![vis(false, 1, false), vis(false, 3, false)]);

        let got: Vec<_> = props(&wb)
            .into_iter()
            .map(|p| (p.kind, (p.row, p.col, p.row_count, p.col_count), p.steps))
            .collect();
        assert_eq!(
            got,
            vec![
                (K::ColsHidden, (0, 1, 0, 1), vec![4]),
                (K::ColsHidden, (0, 3, 0, 1), vec![4]),
                (K::ColsShown, (0, 6, 0, 1), vec![1]),
                (K::RowsHidden, (2, 0, 3, 0), vec![0, 1]),
            ]
        );
        let steps = wb.get_temp_steps();
        assert_eq!(steps[0].visibility_changed, 2);
        assert_eq!(steps[1].visibility_changed, 2);
    }

    fn props(wb: &Workbook) -> Vec<crate::controller::display::TempPropChange> {
        wb.get_temp_status_changes().unwrap().props
    }

    fn bind(names: &[&str]) -> EditPayload {
        use crate::edit_action::{BindFormSchema, SchemaFieldSpec};
        EditPayload::BindFormSchema(BindFormSchema {
            ref_name: "rec".into(),
            sheet_idx: 0,
            block_id: 1,
            field_from: 0,
            key_idx: 0,
            fields: names
                .iter()
                .enumerate()
                .map(|(i, n)| SchemaFieldSpec::new(*n, format!("r{i}")))
                .collect(),
            row: true,
            header_idx: None,
            unique_together: None,
        })
    }

    #[test]
    fn sheets_created_renamed_and_deleted_are_changes() {
        use crate::controller::display::TempPropKind as K;
        use crate::edit_action::{CreateSheet, DeleteSheet, SheetRename};
        let mut wb = Workbook::default();
        let sheet = |idx: usize, name: &str| {
            EditPayload::CreateSheet(CreateSheet {
                idx,
                new_name: name.into(),
            })
        };
        committed(&mut wb, vec![sheet(1, "Old"), sheet(2, "Gone")]);
        step(&mut wb, vec![sheet(3, "New")]);
        step(
            &mut wb,
            vec![EditPayload::SheetRename(SheetRename {
                old_name: Some("Old".into()),
                idx: None,
                new_name: "Renamed".into(),
            })],
        );
        step(
            &mut wb,
            vec![EditPayload::DeleteSheet(DeleteSheet { idx: 2 })],
        );
        // Made and dropped inside the branch: no trace.
        step(&mut wb, vec![sheet(1, "Scratch")]);
        step(
            &mut wb,
            vec![EditPayload::DeleteSheet(DeleteSheet { idx: 1 })],
        );

        let got: Vec<_> = props(&wb)
            .into_iter()
            .map(|p| (p.kind, p.from_text, p.to_text, p.steps))
            .collect();
        assert_eq!(
            got,
            vec![
                (K::SheetCreated, None, Some("New".into()), vec![0]),
                (
                    K::SheetRenamed,
                    Some("Old".into()),
                    Some("Renamed".into()),
                    vec![1]
                ),
                (K::SheetDeleted, Some("Gone".into()), None, vec![2]),
            ]
        );
        let steps = wb.get_temp_steps();
        assert_eq!(steps[0].sheets_changed, 1);
        assert_eq!(steps[0].cell_count, 0);
    }

    #[test]
    fn merges_and_sizes_compare_the_fork_with_now() {
        use crate::controller::display::TempPropKind as K;
        use crate::edit_action::{MergeCells, SetColWidth, SetRowHeight, SplitMergedCells};
        let mut wb = Workbook::default();
        let merge = |r0, c0, r1, c1| {
            EditPayload::MergeCells(MergeCells {
                sheet_idx: 0,
                start_row: r0,
                start_col: c0,
                end_row: r1,
                end_col: c1,
            })
        };
        let split = |row, col| {
            EditPayload::SplitMergedCells(SplitMergedCells {
                sheet_idx: 0,
                row,
                col,
            })
        };
        let height = |row, height| {
            EditPayload::SetRowHeight(SetRowHeight {
                sheet_idx: 0,
                row,
                height,
                auto_fit: None,
            })
        };
        committed(&mut wb, vec![merge(5, 0, 6, 1), height(3, 20.0)]);
        step(&mut wb, vec![merge(0, 0, 1, 2), split(5, 0)]);
        step(
            &mut wb,
            vec![
                height(1, 30.0),
                EditPayload::SetColWidth(SetColWidth {
                    sheet_idx: 0,
                    col: 4,
                    width: 18.0,
                }),
            ],
        );
        // Set and set back: nothing to review.
        step(&mut wb, vec![height(3, 25.0)]);
        step(&mut wb, vec![height(3, 20.0)]);
        // Merged and split again in the branch: nothing either.
        step(&mut wb, vec![merge(8, 0, 8, 3), split(8, 0)]);

        let got: Vec<_> = props(&wb)
            .into_iter()
            .map(|p| {
                (
                    p.kind,
                    (p.row, p.col, p.row_count, p.col_count),
                    p.to_size,
                    p.steps,
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (K::Merged, (0, 0, 2, 3), None, vec![0]),
                (K::Unmerged, (5, 0, 2, 2), None, vec![0]),
                (K::RowHeight, (1, 0, 1, 0), Some(30.0), vec![1]),
                (K::ColWidth, (0, 4, 0, 1), Some(18.0), vec![1]),
            ]
        );
        let steps = wb.get_temp_steps();
        assert_eq!(steps[0].merges_changed, 2);
        assert_eq!(steps[1].sizes_changed, 2);
    }

    #[test]
    fn a_block_s_fields_description_and_permissions_are_changes() {
        use crate::controller::display::TempPropKind as K;
        use crate::edit_action::{
            BlockPermissions, ModifyPolicy, SetBlockDescription, SetBlockPermissions,
        };
        let mut wb = Workbook::default();
        committed(&mut wb, vec![block(2, 1, 4, 2), bind(&["k", "v"])]);
        step(&mut wb, vec![bind(&["k", "qty"])]);
        step(
            &mut wb,
            vec![
                EditPayload::SetBlockDescription(SetBlockDescription {
                    sheet_idx: 0,
                    block_id: 1,
                    description: "Orders".into(),
                }),
                EditPayload::SetBlockPermissions(SetBlockPermissions {
                    sheet_idx: 0,
                    block_id: 1,
                    permissions: BlockPermissions {
                        remove_block: Some(ModifyPolicy::OwnerOnly),
                        ..Default::default()
                    },
                    modify_policy: None,
                }),
            ],
        );

        let got = props(&wb);
        assert_eq!(
            got.iter()
                .map(|p| (p.kind, p.block_id, p.row, p.col))
                .collect::<Vec<_>>(),
            vec![
                (K::BlockFields, Some(1), 2, 1),
                (K::BlockDescription, Some(1), 2, 1),
                (K::BlockPermissions, Some(1), 2, 1),
            ]
        );
        let names = |f: &[crate::controller::display::TempFieldFacets]| {
            f.iter().map(|f| (f.id, f.name.clone())).collect::<Vec<_>>()
        };
        // Same field, new name: matched by id.
        let (before, after) = (names(&got[0].from_fields), names(&got[0].to_fields));
        assert_eq!(before[1].0, after[1].0);
        assert_eq!((before[1].1.as_str(), after[1].1.as_str()), ("v", "qty"));
        assert_eq!(got[1].from_text.as_deref(), Some(""));
        assert_eq!(got[1].to_text.as_deref(), Some("Orders"));
        assert_eq!(
            got[2].to_permissions.as_ref().unwrap().remove_block,
            Some(ModifyPolicy::OwnerOnly)
        );
        let steps = wb.get_temp_steps();
        assert_eq!(steps[1].block_settings_changed, 1);

        // A block made in the branch is a new block, not a settings change.
        step(&mut wb, vec![block(20, 1, 3, 2).with_id(2)]);
        step(
            &mut wb,
            vec![EditPayload::SetBlockDescription(SetBlockDescription {
                sheet_idx: 0,
                block_id: 2,
                description: "Scratch".into(),
            })],
        );
        assert_eq!(props(&wb).len(), 3);
    }
}

#[cfg(test)]
mod history_tests {
    use super::Workbook;
    use crate::controller::{HISTORY_VIEW_REFUSAL, RESUME_INSIDE_GROUP, StepMeta};
    use crate::edit_action::{CellInput, EditAction, EditPayload, PayloadsAction, StatusCode};

    fn input(row: usize, col: usize, content: &str) -> EditPayload {
        EditPayload::CellInput(CellInput {
            sheet_idx: 0,
            row,
            col,
            content: content.to_string(),
        })
    }

    fn meta(author: &str, label: &str) -> StepMeta {
        StepMeta {
            author: Some(author.into()),
            label: Some(label.into()),
            ..Default::default()
        }
    }

    fn write(wb: &mut Workbook, undoable: bool, author: &str, payloads: Vec<EditPayload>) {
        let effect = wb.handle_action_with(
            PayloadsAction {
                payloads,
                undoable,
                init: false,
            },
            meta(author, "edit"),
        );
        assert!(matches!(effect.status, StatusCode::Ok(_)), "{effect:?}");
    }

    fn temp(wb: &mut Workbook, author: &str, payloads: Vec<EditPayload>) {
        wb.handle_action_in_temp_status_with(
            PayloadsAction {
                payloads,
                undoable: true,
                init: false,
            },
            meta(author, "edit"),
        );
    }

    fn a(wb: &Workbook, row: usize) -> String {
        format!(
            "{:?}",
            wb.get_sheet_by_idx(0).unwrap().get_value(row, 0).unwrap()
        )
    }

    fn num(n: f64) -> String {
        format!("{:?}", crate::Value::Number(n))
    }

    fn ids(wb: &Workbook) -> Vec<u32> {
        wb.get_history().entries.iter().map(|e| e.step.id).collect()
    }

    #[test]
    fn every_write_is_a_step_with_its_own_record() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        write(&mut wb, true, "ai", vec![input(1, 0, "=A1*2")]);
        let h = wb.get_history();
        assert_eq!(h.entries.len(), 2);
        assert_eq!(h.cursor, 2);
        assert_eq!(h.entries[1].step.meta.author.as_deref(), Some("ai"));
        assert_eq!(h.entries[1].step.cell_count, 1);
        assert_eq!(h.head, h.entries[1].step.id);

        // Editing A1 recalculates A2: written once, recalculated once.
        write(&mut wb, true, "user", vec![input(0, 0, "5")]);
        let last = wb.get_history().entries[2].step.clone();
        assert_eq!((last.cell_count, last.recalculated_count), (1, 1));
    }

    fn try_write(wb: &mut Workbook, payloads: Vec<EditPayload>) -> bool {
        let effect = wb.handle_action_with(
            PayloadsAction {
                payloads,
                undoable: true,
                init: false,
            },
            meta("user", "edit"),
        );
        matches!(effect.status, StatusCode::Ok(_))
    }

    // A sheet part above ~416 KB used to come back cut off mid-row: the
    // writer called `Write::write` and ignored how much of the buffer the
    // deflating zip writer took. Everything past the cut was lost, silently.
    #[test]
    fn a_large_sheet_saves_whole() {
        fn col(mut c: usize) -> String {
            let mut s = String::new();
            c += 1;
            while c > 0 {
                s.insert(0, (b'A' + ((c - 1) % 26) as u8) as char);
                c = (c - 1) / 26;
            }
            s
        }
        let (syms, days) = (150usize, 40usize);
        let mut wb = Workbook::default();
        let mut ps = vec![];
        for d in 0..days {
            for s in 0..syms {
                ps.push(input(d, s, &format!("{}", 10 + d)));
            }
        }
        write(&mut wb, false, "user", ps);
        let mut ps = vec![];
        for d in 0..days - 1 {
            for s in 0..syms {
                let c = col(s);
                ps.push(input(
                    d,
                    syms + 1 + s,
                    &format!("={}{}/{}{}-1", c, d + 2, c, d + 1),
                ));
            }
        }
        let n = ps.len();
        write(&mut wb, false, "user", ps);
        let bytes = wb.save().unwrap();
        let back = Workbook::from_file(&bytes, "x".into()).unwrap();
        let ws = back.get_sheet_by_idx(0).unwrap();
        let mut kept = 0;
        for d in 0..days - 1 {
            for s in 0..syms {
                if ws
                    .get_formula(d, syms + 1 + s)
                    .map(|f| !f.is_empty())
                    .unwrap_or(false)
                {
                    kept += 1;
                }
            }
        }
        assert_eq!(kept, n, "formulas kept across save/load");
    }

    #[test]
    fn a_write_locked_workbook_takes_only_writes_with_its_key() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        wb.set_write_lock(Some("k".into()));

        // Every way in is closed: a step, undo, redo, the temp branch.
        assert!(!try_write(&mut wb, vec![input(0, 0, "2")]));
        assert!(!wb.undo());
        temp(&mut wb, "ai", vec![input(1, 0, "x")]);
        assert!(!wb.is_in_temp_mode());
        assert!(wb.resume_from(0).is_err());
        assert_eq!(a(&wb, 0), num(1.0));

        // The key opens it, for that call only.
        assert!(
            wb.with_write_lock_key("k", |wb| try_write(wb, vec![input(0, 0, "3")]))
                .unwrap()
        );
        assert_eq!(a(&wb, 0), num(3.0));
        assert!(wb.with_write_lock_key("k", |wb| wb.undo()).unwrap());
        assert_eq!(a(&wb, 0), num(1.0));
        assert!(wb.with_write_lock_key("k", |wb| wb.redo()).unwrap());
        assert!(!try_write(&mut wb, vec![input(0, 0, "4")]));
        // Another key does not.
        assert!(wb.with_write_lock_key("other", |_| ()).is_err());

        // Browsing is open, and a keyed write still waits for the latest
        // version — the follower queues instead.
        let first = wb.get_history().entries[0].step.id;
        assert!(wb.view_version(Some(first)).unwrap());
        assert!(
            !wb.with_write_lock_key("k", |wb| try_write(wb, vec![input(0, 0, "5")]))
                .unwrap()
        );
        assert!(wb.view_version(None).unwrap());

        wb.set_write_lock(None);
        assert!(try_write(&mut wb, vec![input(0, 0, "6")]));
        assert_eq!(a(&wb, 0), num(6.0));
    }

    // Deleting a sheet drops its formulas and what they depend on, so a
    // host that adds and deletes large sheets gets the memory back. Undo
    // brings them back from the history's earlier version; a sheet that
    // refers into the deleted one keeps its formula.
    #[test]
    fn deleting_a_sheet_forgets_its_formulas_and_undo_restores_them() {
        use crate::edit_action::{CreateSheet, DeleteSheet};
        use crate::formula_manager::Vertex;
        let on = |sheet_idx: usize, row: usize, col: usize, content: &str| {
            EditPayload::CellInput(CellInput {
                sheet_idx,
                row,
                col,
                content: content.to_string(),
            })
        };
        let value = |wb: &Workbook, sheet: usize, row: usize, col: usize| {
            format!(
                "{:?}",
                wb.get_sheet_by_idx(sheet)
                    .unwrap()
                    .get_value(row, col)
                    .unwrap()
            )
        };
        let sheet_of = |v: &Vertex| match v {
            Vertex::Range(s, _)
            | Vertex::Block(s, _, _)
            | Vertex::BlockKey(s, _)
            | Vertex::BlockAll(s, _) => Some(*s),
            _ => None,
        };
        let held = |wb: &Workbook, sheet| {
            let fm = &wb.controller.status.formula_manager;
            let formulas = fm.formulas.keys().filter(|(s, _)| *s == sheet).count();
            let edges = fm
                .graph
                .deps
                .keys()
                .filter(|v| sheet_of(v) == Some(sheet))
                .count();
            (formulas, edges)
        };
        let mut wb = Workbook::default();
        let first = wb.get_sheet_name_by_idx(0).unwrap();
        write(
            &mut wb,
            true,
            "user",
            vec![
                on(0, 0, 0, "1"),
                on(0, 1, 0, "2"),
                EditPayload::CreateSheet(CreateSheet {
                    idx: 1,
                    new_name: "T".into(),
                }),
                EditPayload::CreateSheet(CreateSheet {
                    idx: 2,
                    new_name: "U".into(),
                }),
            ],
        );
        write(
            &mut wb,
            true,
            "user",
            vec![
                on(1, 0, 1, &format!("={first}!A1*10")),
                on(1, 1, 1, &format!("=SUM({first}!A1:A2)")),
                on(2, 0, 0, "=T!B1+1"),
            ],
        );
        assert_eq!(value(&wb, 1, 0, 1), num(10.0));
        assert_eq!(value(&wb, 1, 1, 1), num(3.0));
        assert_eq!(value(&wb, 2, 0, 0), num(11.0));
        let t = wb
            .controller
            .status
            .sheet_info_manager
            .get_sheet_id(1)
            .unwrap();
        let u = wb
            .controller
            .status
            .sheet_info_manager
            .get_sheet_id(2)
            .unwrap();
        assert_eq!(held(&wb, t).0, 2);

        let delete = EditPayload::DeleteSheet(DeleteSheet { idx: 1 });
        write(&mut wb, true, "user", vec![delete]);
        assert_eq!(held(&wb, t), (0, 0));
        // U still holds its formula over the deleted sheet.
        assert_eq!(held(&wb, u).0, 1);
        // Editing what T referred to is harmless now that T is gone.
        write(&mut wb, true, "user", vec![on(0, 0, 0, "5")]);

        assert!(wb.undo());
        assert!(wb.undo());
        assert_eq!(held(&wb, t).0, 2);
        assert_eq!(value(&wb, 1, 0, 1), num(10.0));
        assert!(wb.redo());
        assert_eq!(held(&wb, t), (0, 0));
        assert!(wb.undo());
        // Restored with its edges: an edit recomputes T, and U through it.
        write(&mut wb, true, "user", vec![on(0, 0, 0, "3")]);
        assert_eq!(value(&wb, 1, 0, 1), num(30.0));
        assert_eq!(value(&wb, 1, 1, 1), num(5.0));
        assert_eq!(value(&wb, 2, 0, 0), num(31.0));
    }

    // Range formulas register their edges through Graph::add_dep, which edits
    // the live graph in place. Undo and redo must still land on graphs that
    // recompute correctly: each version's edges, no more, no fewer.
    #[test]
    fn range_formula_edges_survive_undo_and_redo() {
        let mut wb = Workbook::default();
        write(
            &mut wb,
            true,
            "user",
            vec![input(0, 0, "1"), input(1, 0, "2"), input(2, 0, "3")],
        );
        // Two formulas over the same range: the second re-adds its edges.
        write(&mut wb, true, "user", vec![input(4, 0, "=SUM(A1:A3)")]);
        write(&mut wb, true, "user", vec![input(5, 0, "=SUM(A1:A3)*10")]);
        assert_eq!(a(&wb, 5), num(60.0));

        // Back to before the second formula; the first still follows A2.
        assert!(wb.undo());
        assert_eq!(a(&wb, 5), format!("{:?}", crate::Value::Empty));
        write(&mut wb, true, "user", vec![input(1, 0, "20")]);
        assert_eq!(a(&wb, 4), num(24.0));

        // Undo the edit and the first formula; redo both; it still follows
        // every cell of the range.
        assert!(wb.undo());
        assert_eq!(a(&wb, 4), num(6.0));
        assert!(wb.undo());
        assert_eq!(a(&wb, 4), format!("{:?}", crate::Value::Empty));
        assert!(wb.redo());
        assert_eq!(a(&wb, 4), num(6.0));
        write(&mut wb, true, "user", vec![input(0, 0, "100")]);
        assert_eq!(a(&wb, 4), num(105.0));

        // Then a second formula over the same range re-adds those edges.
        write(&mut wb, true, "user", vec![input(5, 0, "=SUM(A1:A3)*10")]);
        assert_eq!(a(&wb, 5), num(1050.0));
        write(&mut wb, true, "user", vec![input(2, 0, "0")]);
        assert_eq!(a(&wb, 4), num(102.0));
        assert_eq!(a(&wb, 5), num(1020.0));
        assert!(wb.undo());
        assert_eq!(a(&wb, 4), num(105.0));
        assert_eq!(a(&wb, 5), num(1050.0));
    }

    #[test]
    fn undo_and_redo_move_the_cursor_and_a_new_write_drops_the_rest() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        write(&mut wb, true, "user", vec![input(0, 0, "2")]);
        write(&mut wb, true, "user", vec![input(0, 0, "3")]);
        let all = ids(&wb);
        wb.handle_action(EditAction::Undo);
        wb.handle_action(EditAction::Undo);
        assert_eq!(wb.get_history().cursor, 1);
        assert_eq!(wb.get_history().head, all[0]);
        assert_eq!(a(&wb, 0), num(1.0));
        wb.handle_action(EditAction::Redo);
        assert_eq!(wb.get_history().cursor, 2);
        assert_eq!(a(&wb, 0), num(2.0));
        write(&mut wb, true, "user", vec![input(0, 0, "9")]);
        let now = ids(&wb);
        assert_eq!(now.len(), 3);
        assert_eq!(&now[..2], &all[..2]);
        assert!(!now.contains(&all[2]));
    }

    #[test]
    fn non_undoable_writes_are_listed_folded_and_undo_passes_over_them() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        write(&mut wb, false, "craft:game", vec![input(1, 0, "m1")]);
        write(&mut wb, false, "craft:game", vec![input(2, 0, "m2")]);
        let h = wb.get_history();
        assert_eq!(h.entries.len(), 2);
        assert!(!h.entries[1].step.undoable);
        assert_eq!(h.entries[1].step.merged, 2);
        assert_eq!(h.entries[1].step.cell_count, 2);

        write(&mut wb, true, "user", vec![input(3, 0, "x")]);
        // Undo takes back the user's last edit only: the moves before it stay.
        wb.handle_action(EditAction::Undo);
        assert_eq!(wb.get_history().cursor, 2);
        assert_eq!(a(&wb, 2), format!("{:?}", crate::Value::Str("m2".into())));
        // The next undo takes the first edit and the moves after it.
        wb.handle_action(EditAction::Undo);
        assert_eq!(wb.get_history().cursor, 0);
        assert_eq!(a(&wb, 1), format!("{:?}", crate::Value::Empty));
        wb.handle_action(EditAction::Redo);
        assert_eq!(wb.get_history().cursor, 2);
        assert_eq!(a(&wb, 2), format!("{:?}", crate::Value::Str("m2".into())));
    }

    #[test]
    fn a_committed_branch_is_one_named_step_that_one_undo_reverts() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        temp(&mut wb, "ai", vec![input(1, 0, "2")]);
        temp(&mut wb, "ai", vec![input(2, 0, "3")]);
        let pending = wb.get_history().pending;
        assert_eq!(pending.len(), 2);
        assert_eq!(wb.get_history().head, pending[1].id);

        wb.commit_temp_status_with(StepMeta {
            label: Some("Fill column A".into()),
            ..Default::default()
        });
        let h = wb.get_history();
        assert!(h.pending.is_empty());
        assert_eq!(h.entries.len(), 2);
        let group = &h.entries[1];
        assert_eq!(group.step.meta.label.as_deref(), Some("Fill column A"));
        assert_eq!(
            group.step.meta.author.as_deref(),
            Some("ai"),
            "common author"
        );
        assert_eq!(group.step.cell_count, 2);
        assert_eq!(
            group.children.iter().map(|c| c.id).collect::<Vec<_>>(),
            pending.iter().map(|p| p.id).collect::<Vec<_>>(),
            "the branch's steps keep their ids inside the group"
        );

        wb.handle_action(EditAction::Undo);
        assert_eq!(wb.get_history().cursor, 1);
        assert_eq!(a(&wb, 1), format!("{:?}", crate::Value::Empty));
        assert_eq!(a(&wb, 2), format!("{:?}", crate::Value::Empty));
    }

    #[test]
    fn a_branch_committed_separately_is_one_step_per_edit() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        temp(&mut wb, "ai", vec![input(1, 0, "2")]);
        temp(&mut wb, "ai", vec![input(2, 0, "3")]);
        let pending = wb.get_history().pending;

        wb.commit_temp_status_separately();
        let h = wb.get_history();
        assert!(h.pending.is_empty());
        assert_eq!(h.entries.len(), 3);
        assert_eq!(h.cursor, 3);
        assert_eq!(
            h.entries[1..].iter().map(|e| e.step.id).collect::<Vec<_>>(),
            pending.iter().map(|p| p.id).collect::<Vec<_>>(),
            "each step keeps its id"
        );
        assert!(h.entries[1..].iter().all(|e| e.children.is_empty()));
        assert_eq!(h.entries[2].step.meta.author.as_deref(), Some("ai"));

        // Each undo takes back one of them.
        wb.handle_action(EditAction::Undo);
        assert_eq!(wb.get_history().cursor, 2);
        assert_eq!(a(&wb, 1), num(2.0));
        assert_eq!(a(&wb, 2), format!("{:?}", crate::Value::Empty));
        wb.handle_action(EditAction::Undo);
        assert_eq!(wb.get_history().cursor, 1);
        assert_eq!(a(&wb, 1), format!("{:?}", crate::Value::Empty));
        assert_eq!(a(&wb, 0), num(1.0));
        wb.handle_action(EditAction::Redo);
        wb.handle_action(EditAction::Redo);
        assert_eq!(wb.get_history().cursor, 3);
        assert_eq!(a(&wb, 2), num(3.0));

        // Each step's own changes can be read back.
        let d = wb
            .get_history_changes(pending[1].id, pending[1].id)
            .unwrap();
        assert_eq!(d.cells.len(), 1);
    }

    #[test]
    fn any_version_can_be_saved_and_a_view_is_never_what_save_writes() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        write(&mut wb, true, "user", vec![input(1, 0, "2")]);
        temp(&mut wb, "ai", vec![input(2, 0, "3")]);
        let h = wb.get_history();
        let first = h.entries[0].step.id;
        let pending = h.pending[0].id;
        let reopen = |bytes: Vec<u8>| Workbook::from_file(&bytes, "v".into()).unwrap();

        // A main step's version: what was there right after it.
        let v1 = reopen(
            wb.save_version(first, crate::controller::FormulaFormat::Named)
                .unwrap(),
        );
        assert_eq!(a(&v1, 0), num(1.0));
        assert_eq!(a(&v1, 1), format!("{:?}", crate::Value::Empty));
        // The start.
        let v0 = reopen(
            wb.save_version(0, crate::controller::FormulaFormat::Named)
                .unwrap(),
        );
        assert_eq!(a(&v0, 0), format!("{:?}", crate::Value::Empty));
        // A pending step's version is written when asked for by name.
        let vp = reopen(
            wb.save_version(pending, crate::controller::FormulaFormat::Named)
                .unwrap(),
        );
        assert_eq!(a(&vp, 2), num(3.0));
        assert!(
            wb.save_version(12345, crate::controller::FormulaFormat::Named)
                .is_err()
        );
        // Saving a version shows nothing new.
        assert_eq!(wb.controller.viewed_step(), None);

        // A plain save, while an earlier version is on show, still writes
        // the committed workbook — not the one being looked at.
        wb.commit_temp_status();
        wb.view_version(Some(first)).unwrap();
        let latest = reopen(wb.save().unwrap());
        assert_eq!(a(&latest, 1), num(2.0));
        assert_eq!(a(&latest, 2), num(3.0));
        assert_eq!(a(&wb, 1), format!("{:?}", crate::Value::Empty));
    }

    #[test]
    fn changes_of_a_run_are_judged_against_its_start() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        write(
            &mut wb,
            true,
            "user",
            vec![input(0, 0, "2"), input(1, 0, "b")],
        );
        write(&mut wb, true, "user", vec![input(0, 0, "3")]);
        let ids = ids(&wb);

        // From the first step to the second: A1 and A2, against the empty start.
        let d = wb.get_history_changes(ids[0], ids[1]).unwrap();
        assert_eq!(d.cells.len(), 2);
        assert_eq!(d.step_ids, ids[..2].to_vec());
        // One step on its own: only what it did.
        let d = wb.get_history_changes(ids[2], ids[2]).unwrap();
        assert_eq!(d.cells.len(), 1);
        assert_eq!(d.cells[0].old_value, crate::Value::Number(2.0));
        assert_eq!(d.cells[0].new_value, crate::Value::Number(3.0));
        // Backwards, or across lists, is refused.
        assert!(wb.get_history_changes(ids[1], ids[0]).is_err());
        assert!(wb.get_history_changes(ids[0], 999).is_err());
    }

    #[test]
    fn any_version_can_be_viewed_read_only_even_with_temp_open() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        write(&mut wb, true, "user", vec![input(0, 0, "2")]);
        temp(&mut wb, "ai", vec![input(0, 0, "3")]);
        let ids = ids(&wb);

        assert!(wb.view_version(Some(ids[0])).unwrap());
        assert_eq!(a(&wb, 0), num(1.0));
        assert_eq!(wb.get_history().viewing, Some(ids[0]));
        // The base: before the first step.
        assert!(wb.view_version(Some(0)).unwrap());
        assert_eq!(a(&wb, 0), format!("{:?}", crate::Value::Empty));

        // Writes are refused, temp or not, and so is undo.
        let effect = wb.handle_action_with(
            PayloadsAction {
                payloads: vec![input(0, 0, "x")],
                undoable: true,
                init: false,
            },
            StepMeta::default(),
        );
        assert!(matches!(&effect.status, StatusCode::Err(_)));
        assert_eq!(effect.error_message.as_deref(), Some(HISTORY_VIEW_REFUSAL));
        temp(&mut wb, "ai", vec![input(0, 0, "x")]);
        assert_eq!(wb.get_history().pending.len(), 1);
        assert!(matches!(
            wb.handle_action(EditAction::Undo).status,
            StatusCode::Ok(crate::edit_action::WorkbookUpdateType::UndoNothing)
        ));

        // Back to the latest: the temp branch's head.
        assert!(wb.view_version(None).unwrap());
        assert_eq!(a(&wb, 0), num(3.0));
        assert!(wb.view_version(Some(12345)).is_err());
    }

    #[test]
    fn resuming_from_an_old_version_discards_everything_after_it() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        write(&mut wb, true, "user", vec![input(0, 0, "2")]);
        write(&mut wb, true, "user", vec![input(0, 0, "3")]);
        temp(&mut wb, "ai", vec![input(0, 0, "4")]);
        let ids = ids(&wb);

        wb.view_version(Some(ids[0])).unwrap();
        assert!(wb.resume_from(ids[0]).unwrap());
        let h = wb.get_history();
        assert_eq!(h.entries.len(), 1);
        assert!(!h.in_temp_mode, "the branch came after it, so it went too");
        assert_eq!(h.viewing, None);
        assert_eq!(a(&wb, 0), num(1.0));
        // Nothing to redo: those steps are gone.
        wb.handle_action(EditAction::Redo);
        assert_eq!(a(&wb, 0), num(1.0));

        // Writing carries on from there, and undo walks back through it.
        write(&mut wb, true, "user", vec![input(0, 0, "7")]);
        assert_eq!(wb.get_history().entries.len(), 2);
        wb.handle_action(EditAction::Undo);
        assert_eq!(a(&wb, 0), num(1.0));
        wb.handle_action(EditAction::Undo);
        assert_eq!(a(&wb, 0), format!("{:?}", crate::Value::Empty));
    }

    #[test]
    fn resuming_inside_the_branch_keeps_the_branch_up_to_that_step() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        temp(&mut wb, "ai", vec![input(0, 0, "2")]);
        temp(&mut wb, "ai", vec![input(0, 0, "3")]);
        let first = wb.get_history().pending[0].id;
        assert!(wb.resume_from(first).unwrap());
        let h = wb.get_history();
        assert_eq!(h.pending.len(), 1);
        assert_eq!(h.entries.len(), 1);
        assert_eq!(a(&wb, 0), num(2.0));
    }

    #[test]
    fn a_step_inside_a_committed_group_can_be_viewed_but_not_resumed_from() {
        let mut wb = Workbook::default();
        temp(&mut wb, "ai", vec![input(0, 0, "1")]);
        temp(&mut wb, "ai", vec![input(0, 0, "2")]);
        wb.commit_temp_status();
        let child = wb.get_history().entries[0].children[0].id;
        assert!(wb.view_version(Some(child)).unwrap());
        assert_eq!(a(&wb, 0), num(1.0));
        assert_eq!(
            wb.resume_from(child).unwrap_err().to_string(),
            RESUME_INSIDE_GROUP
        );
        let group = wb.get_history().entries[0].step.id;
        assert!(wb.get_history_changes(child, child).is_ok());
        assert!(wb.get_history_changes(group, child).is_err());
    }

    #[test]
    fn calc_condition_leaves_no_trace_in_the_history() {
        let mut wb = Workbook::default();
        write(&mut wb, true, "user", vec![input(0, 0, "1")]);
        wb.handle_action(EditAction::Undo);
        assert!(wb.calc_condition(0, "=1=1".into()).unwrap());
        let h = wb.get_history();
        assert_eq!((h.entries.len(), h.cursor), (1, 0));
        wb.handle_action(EditAction::Redo);
        assert_eq!(a(&wb, 0), num(1.0));
    }

    /// A run of non-undoable writes is one step that grows; each write judges
    /// only its own cells. The verdict must be the one judging the whole run
    /// at once gives — including cells a later write puts back.
    #[test]
    fn a_growing_step_judges_only_new_cells_and_agrees_with_judging_it_whole() {
        use crate::controller::cell_input::StepCells;
        let mut wb = Workbook::default();
        write(
            &mut wb,
            true,
            "user",
            vec![input(0, 0, "1"), input(0, 1, "=A1*2")],
        );
        let run: Vec<Vec<EditPayload>> = vec![
            vec![input(0, 0, "5")],                   // A1 written, B1 recalculated
            vec![input(0, 2, "7")],                   // C1 written
            vec![input(0, 3, "=B1+1")],               // D1 written
            vec![input(0, 0, "1")],                   // A1 back: neither A1 nor B1
            vec![input(0, 2, "8"), input(0, 4, "x")], // C1 again, E1 new
        ];
        for ps in run {
            write(&mut wb, false, "craft", ps);
            let h = &wb.controller.history;
            let s = h.steps.last().unwrap();
            let whole = StepCells::judge(&s.status_before, &s.status_after, &s.updated_cells);
            assert_eq!(s.cells.written, whole.written);
            assert_eq!(s.cells.recalculated, whole.recalculated);
        }
        let h = wb.get_history();
        assert_eq!(h.entries.len(), 2, "the run is one step");
        let s = &h.entries[1].step;
        // C1, D1, E1 written; A1 put back; B1 back to its value; D1 is new so
        // written, not recalculated.
        assert_eq!((s.cell_count, s.recalculated_count), (3, 0));
    }
}

/// A review saved with the workbook: the cells are the state the branch
/// forked from, its steps travel beside them and reopen as the branch.
#[cfg(test)]
mod review_file_tests {
    use super::Workbook;
    use crate::controller::StepMeta;
    use crate::edit_action::{
        BlockInput, CellInput, CreateBlock, EditPayload, InsertRows, PayloadsAction,
    };
    use logisheets_workbook::prelude::{read, write};

    fn input(row: usize, col: usize, content: &str) -> EditPayload {
        EditPayload::CellInput(CellInput {
            sheet_idx: 0,
            row,
            col,
            content: content.to_string(),
        })
    }

    fn committed(wb: &mut Workbook, payloads: Vec<EditPayload>) {
        wb.handle_action(crate::edit_action::EditAction::Payloads(PayloadsAction {
            payloads,
            undoable: true,
            init: false,
        }));
    }

    fn step(wb: &mut Workbook, meta: StepMeta, payloads: Vec<EditPayload>) {
        let effect = wb.handle_action_in_temp_status_with(
            PayloadsAction {
                payloads,
                undoable: true,
                init: false,
            },
            meta,
        );
        assert!(effect.error_message.is_none(), "{effect:?}");
    }

    fn ai(label: &str) -> StepMeta {
        StepMeta {
            author: Some("ai".into()),
            label: Some(label.into()),
            description: Some(format!("{label}, because the sheet asked for it")),
            at: Some(1_765_000_000_000.0),
        }
    }

    fn value(wb: &Workbook, row: usize, col: usize) -> String {
        format!(
            "{:?}",
            wb.get_sheet_by_idx(0).unwrap().get_value(row, col).unwrap()
        )
    }

    fn num(n: f64) -> String {
        format!("{:?}", crate::Value::Number(n))
    }

    fn empty() -> String {
        format!("{:?}", crate::Value::Empty)
    }

    fn reopen(bytes: &[u8]) -> Workbook {
        Workbook::from_file(bytes, "proposal".into()).unwrap()
    }

    /// A1 = 1 committed; an AI review fills A2 and totals in A3.
    fn proposal() -> Workbook {
        let mut wb = Workbook::default();
        committed(&mut wb, vec![input(0, 0, "1")]);
        step(&mut wb, ai("Fill A2"), vec![input(1, 0, "2")]);
        step(&mut wb, ai("Total"), vec![input(2, 0, "=A1+A2")]);
        wb
    }

    #[test]
    fn an_open_review_is_saved_beside_the_cells_and_reopens() {
        let wb = proposal();
        let back = reopen(&wb.save().unwrap());
        assert_eq!(back.review_issue(), None);
        assert!(back.is_in_temp_mode());
        assert_eq!(value(&back, 2, 0), num(3.0));
        // Who made each step and why come back with it.
        let (before, after) = (wb.get_temp_steps(), back.get_temp_steps());
        assert_eq!(after.len(), 2);
        for (b, a) in before.iter().zip(&after) {
            assert_eq!(a.meta, b.meta);
        }

        // Saved again, it is the same review.
        let again = reopen(&back.save().unwrap());
        assert_eq!(again.get_temp_steps().len(), 2);
        assert_eq!(value(&again, 2, 0), num(3.0));
    }

    #[test]
    fn the_cells_of_the_file_are_the_state_before_the_review() {
        let bytes = proposal().save().unwrap();
        // What a reader that knows nothing of the review sees: the element
        // gone, the cells as they are.
        let mut raw = read(&bytes).unwrap();
        raw.logisheets.as_mut().unwrap().review_steps.clear();
        let plain = reopen(&write(raw).unwrap());
        assert!(!plain.is_in_temp_mode());
        assert_eq!(value(&plain, 0, 0), num(1.0));
        assert_eq!(value(&plain, 1, 0), empty());
        assert_eq!(value(&plain, 2, 0), empty());

        // Discarding the reopened review comes back to the same.
        let mut back = reopen(&bytes);
        back.clean_temp_status();
        assert_eq!(value(&back, 1, 0), empty());
        assert_eq!(value(&back, 0, 0), num(1.0));

        // Without a review nothing is written.
        let mut none = Workbook::default();
        committed(&mut none, vec![input(0, 0, "1")]);
        let raw = read(&none.save().unwrap()).unwrap();
        assert!(raw.logisheets.unwrap().review_steps.is_empty());
    }

    #[test]
    fn a_reopened_review_is_decided_like_any_other() {
        let bytes = proposal().save().unwrap();
        let mut keep_one = reopen(&bytes);
        assert!(keep_one.rollback_temp_status(1));
        assert_eq!(value(&keep_one, 1, 0), num(2.0));
        assert_eq!(value(&keep_one, 2, 0), empty());

        let mut accepted = reopen(&bytes);
        accepted.commit_temp_status_separately();
        assert!(!accepted.is_in_temp_mode());
        assert_eq!(accepted.get_history().entries.len(), 2);
        accepted.handle_action(crate::edit_action::EditAction::Undo);
        assert_eq!(value(&accepted, 2, 0), empty());
        assert_eq!(value(&accepted, 1, 0), num(2.0));
    }

    #[test]
    fn blocks_and_inserted_rows_replay_where_they_were() {
        let mut wb = Workbook::default();
        committed(&mut wb, vec![input(0, 0, "head")]);
        step(
            &mut wb,
            ai("Make a block"),
            vec![EditPayload::CreateBlock(CreateBlock {
                sheet_idx: 0,
                id: 7,
                master_row: 2,
                master_col: 1,
                row_cnt: 2,
                col_cnt: 2,
                owner: None,
                modify_policy: None,
                permissions: None,
                description: None,
                analyzes: None,
                pivot: None,
            })],
        );
        step(
            &mut wb,
            ai("Fill it"),
            vec![EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 7,
                row: 1,
                col: 1,
                input: "42".into(),
            })],
        );
        step(
            &mut wb,
            ai("Make room"),
            vec![EditPayload::InsertRows(InsertRows {
                sheet_idx: 0,
                start: 0,
                count: 2,
            })],
        );
        assert_eq!(value(&wb, 5, 2), num(42.0));

        let back = reopen(&wb.save().unwrap());
        assert_eq!(back.review_issue(), None);
        assert_eq!(back.get_temp_steps().len(), 3);
        assert_eq!(value(&back, 5, 2), num(42.0));
        assert_eq!(
            value(&back, 2, 0),
            format!("{:?}", crate::Value::Str("head".into()))
        );
    }

    #[test]
    fn a_reviewers_note_travels_with_the_review() {
        let mut wb = Workbook::default();
        step(&mut wb, ai("Fill"), vec![input(0, 0, "1")]);
        step(&mut wb, ai("Total"), vec![input(1, 0, "=A1*2")]);
        let second = wb.get_temp_steps()[1].id;
        wb.set_step_feedback(second, Some("  Use SUM, not a product  ".into()))
            .unwrap();
        assert_eq!(
            wb.get_temp_steps()[1].feedback.as_deref(),
            Some("Use SUM, not a product")
        );
        // A note is not an edit: nothing to undo for it.
        assert_eq!(wb.get_temp_steps().len(), 2);

        let bytes = wb.save().unwrap();
        let reopened = Workbook::from_file(&bytes, "r.xlsx".into()).unwrap();
        let steps = reopened.get_temp_steps();
        assert_eq!(steps[0].feedback, None);
        assert_eq!(steps[1].feedback.as_deref(), Some("Use SUM, not a product"));

        // Cleared by an empty note; refused on a step that is not pending.
        let mut wb = reopened;
        let id = wb.get_temp_steps()[1].id;
        wb.set_step_feedback(id, Some("   ".into())).unwrap();
        assert_eq!(wb.get_temp_steps()[1].feedback, None);
        assert!(wb.set_step_feedback(9_999, Some("x".into())).is_err());
    }

    #[test]
    fn a_scratch_formula_evaluates_on_the_review_and_leaves_no_step() {
        use crate::edit_action::{EditAction, EphemeralCellInput, EphemeralCellRemove};
        use logisheets_base::CellId;
        let mut wb = Workbook::default();
        committed(&mut wb, vec![input(0, 0, "2")]);
        step(&mut wb, ai("Triple it"), vec![input(0, 0, "5")]);
        let saved = wb.controller.review_to_save();

        let effect = wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads: vec![EditPayload::EphemeralCellInput(EphemeralCellInput {
                sheet_idx: 0,
                id: 7,
                content: "=A1*3".into(),
            })],
            undoable: false,
            init: false,
        }));
        assert!(effect.error_message.is_none(), "{effect:?}");
        let sheet = wb.get_worksheet_id(0).unwrap();
        let v = wb
            .controller
            .status
            .container
            .get_cell(sheet, &CellId::EphemeralCell(7))
            .map(|c| format!("{:?}", c.value));
        // The branch head's A1, not the committed one.
        assert_eq!(v, Some(num(15.0)));
        assert_eq!(wb.get_temp_steps().len(), 1);
        assert_eq!(wb.controller.review_to_save(), saved);

        let effect = wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads: vec![EditPayload::EphemeralCellRemove(EphemeralCellRemove {
                sheet_idx: 0,
                id: 7,
            })],
            undoable: false,
            init: false,
        }));
        assert!(effect.error_message.is_none(), "{effect:?}");
        assert_eq!(wb.get_temp_steps().len(), 1);

        // A real write is still refused while the review is open.
        let effect = wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads: vec![input(1, 0, "9")],
            undoable: true,
            init: false,
        }));
        assert!(effect.error_message.is_some());
    }

    #[test]
    fn a_step_that_cannot_be_read_keeps_the_steps_before_it() {
        let bytes = proposal().save().unwrap();
        let tamper = |f: &dyn Fn(&mut logisheets_workbook::logisheets::ReviewStepXml)| {
            let mut raw = read(&bytes).unwrap();
            f(&mut raw.logisheets.as_mut().unwrap().review_steps[1]);
            reopen(&write(raw).unwrap())
        };

        let garbled = tamper(&|s| s.payloads = "not json".into());
        let issue = garbled.review_issue().expect("an issue");
        assert!(issue.contains("step 2"), "{issue}");
        assert_eq!(garbled.get_temp_steps().len(), 1);
        assert_eq!(value(&garbled, 1, 0), num(2.0));
        assert_eq!(value(&garbled, 2, 0), empty());

        let newer = tamper(&|s| s.version = 99);
        assert!(newer.review_issue().unwrap().contains("format 99"));
        assert_eq!(newer.get_temp_steps().len(), 1);
    }
}
