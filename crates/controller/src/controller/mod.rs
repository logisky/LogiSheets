use std::collections::HashSet;
use std::sync::Mutex;

// Last error encountered by handle_action / handle_action_in_temp_status.
// Set whenever the executor returns Err so the caller (wasm bindings,
// integration tests) can surface the message — otherwise the error is
// dropped into a stdout-bound println! that goes nowhere in wasm.
static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

/// Take (and clear) the message of the most recent rejected action. Global to
/// the process, not per workbook. Prefer `ActionEffect::error_message`, which
/// carries the same text.
pub fn take_last_error() -> Option<String> {
    LAST_ERROR.lock().ok().and_then(|mut g| g.take())
}

fn record_last_error(e: &dyn std::fmt::Display) {
    if let Ok(mut g) = LAST_ERROR.lock() {
        *g = Some(e.to_string());
    }
}

use logisheets_base::async_func::{AsyncCalcResult, Task};
use logisheets_base::{BlockRange, CellId, NormalRange, Range, SheetId};

use logisheets_workbook::logisheets::AppData;
use logisheets_workbook::prelude::{read, write};
pub mod block_key_guard;
pub(crate) mod cell_input;
mod defined_names;
pub(crate) use defined_names::is_valid_name as is_valid_defined_name;
pub mod display;
mod executor;
mod pivot_guard;
mod rename_propagation;
pub mod status;
pub(crate) mod step_props;
pub mod style;
use crate::checkpoint_manager::CheckpointManager;
use crate::edit_action::{
    ActionEffect, CreateSheet, EditAction, PayloadsAction, RecalcCell, SheetCellId, SheetColId,
    SheetRowId, StatusCode, WorkbookUpdateType,
};
use crate::errors::{Error, Result};
use crate::file_loader::load_file;
use crate::file_saver::save_file;
use crate::formula_manager::Vertex;
use crate::settings::Settings;
use crate::sid_assigner::ShadowIdAssigner;
use crate::version_manager::VersionManager;
use executor::Executor;
use status::Status;

use self::display::SheetInfo;
use crate::async_func_manager::AsyncFuncManager;

/// The rejection a non-temp write gets while a temp branch is open. Hosts may
/// match on it to route the write into the branch or ask the user.
pub const TEMP_VIEW_REFUSAL: &str = "an earlier version of the temp-mode changes is being viewed, \
     read-only: this write was not applied. Return to the latest version first.";

pub const TEMP_MODE_OPEN_REFUSAL: &str = "temp mode is open: this write was not applied. \
     Write with `temp: true` to add it to the branch under review, or commit or \
     discard the temp-mode changes first.";

/// Who made a temp step and what it was, as the host describes it. The engine
/// stores both verbatim and never interprets them: they exist so the person
/// reviewing the branch can tell "my edit" from "Watson filled Q3".
#[derive(Debug, Clone, Default)]
pub struct StepMeta {
    /// By convention `"user"`, `"ai"` or `"craft:<id>"`. `None` reads as the
    /// user.
    pub author: Option<String>,
    /// One line for the review list, e.g. `"Fill Q3 sales"`.
    pub label: Option<String>,
}

/// One transaction on the temp branch — the unit a reviewer sees, and the
/// unit `rollback_temp_status` keeps or drops.
#[derive(Debug, Clone)]
pub struct TempStep {
    pub meta: StepMeta,
    pub payloads: Vec<crate::edit_action::EditPayload>,
    /// Every cell whose value changed, recalculated dependents included.
    pub updated_cells: HashSet<(SheetId, CellId)>,
    pub style_updated: HashSet<(SheetId, CellId)>,
    /// `updated_cells` judged against the state the step began from: which
    /// were written, how many only recalculated. Kept current as the step's
    /// head moves (an amend, an async result), so readers never re-judge.
    pub cells: cell_input::StepCells,
    /// The rows and columns this step inserted or removed, written when it
    /// ran and never changed after. The review reads the branch's line
    /// changes from these records alone (see [`LineEvent`]).
    pub lines: Vec<LineEvent>,
    /// The blocks this step created, removed or moved, written when it ran
    /// and never changed after.
    pub blocks: Vec<crate::navigator::BlockEvent>,
    /// For each block this step removed, what it held just before.
    pub held: std::collections::HashMap<(SheetId, logisheets_base::BlockId), cell_input::BlockHeld>,
    /// The sheets, merges, sizes and block settings this step touched, in
    /// order, written when it ran (see [`step_props`]).
    pub props: Vec<step_props::PropKey>,
    /// The branch head right after this step. `Status` is persistent, so
    /// keeping one per step is cheap, and it is what lets a rollback land on
    /// any step even after the branch's own undo history (capped at 50) has
    /// forgotten it.
    pub status_after: Status,
}

/// Rows or columns one step inserted or removed, recorded as it ran.
///
/// A step's record is final: a later step that removes the line a gap was
/// anchored to adds a record of its own rather than touching this one, and
/// the review follows the chain of anchors to the line that still stands.
/// That keeps the branch's history append-only, and makes reading it cost
/// what the step changed — not a pass over the sheet's million rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineEvent {
    pub sheet_id: SheetId,
    /// Set when the lines are a block's own (its records or fields), whose
    /// ids are the block's; `None` for the sheet's rows and columns.
    pub block_id: Option<logisheets_base::BlockId>,
    pub is_row: bool,
    pub kind: LineEventKind,
    /// The lines' ids. For a removal, in their order on the sheet.
    pub ids: Vec<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineEventKind {
    Inserted,
    /// `anchor` is the line just before the removed ones when the step
    /// began, skipping lines the same step removed; `None` at the top of the
    /// sheet.
    Removed {
        anchor: Option<u32>,
    },
}

/// One step's [`LineEvent`]s, from the ids the executor reports and the
/// sheet as the step found it (`before`). A line the step both inserted and
/// removed left no trace and is not recorded. Lines a sheet drops off its end
/// on insert, or appends on delete to keep its length, are not reported by
/// the executor, so they never appear here.
fn line_events(
    before: &Status,
    rows: (&[(SheetId, u32)], &[(SheetId, u32)]),
    cols: (&[(SheetId, u32)], &[(SheetId, u32)]),
) -> Vec<LineEvent> {
    let mut out = Vec::new();
    for (is_row, (inserted, removed)) in [(true, rows), (false, cols)] {
        let mut sheets: Vec<SheetId> = inserted
            .iter()
            .chain(removed.iter())
            .map(|(s, _)| *s)
            .collect();
        sheets.sort();
        sheets.dedup();
        for sheet_id in sheets {
            let ins: HashSet<u32> = inserted
                .iter()
                .filter(|(s, _)| *s == sheet_id)
                .map(|(_, id)| *id)
                .collect();
            let rem: HashSet<u32> = removed
                .iter()
                .filter(|(s, _)| *s == sheet_id)
                .map(|(_, id)| *id)
                .collect();
            let kept_in: Vec<u32> = inserted
                .iter()
                .filter(|(s, id)| *s == sheet_id && !rem.contains(id))
                .map(|(_, id)| *id)
                .collect();
            if !kept_in.is_empty() {
                out.push(LineEvent {
                    sheet_id,
                    block_id: None,
                    is_row,
                    kind: LineEventKind::Inserted,
                    ids: kept_in,
                });
            }
            // Removed lines that were there when the step began, by place.
            let gone: HashSet<u32> = rem.difference(&ins).copied().collect();
            if gone.is_empty() {
                continue;
            }
            let Some(nav) = before.navigator.sheet_navs.get(&sheet_id) else {
                continue;
            };
            let lines = if is_row {
                &nav.data.rows
            } else {
                &nav.data.cols
            };
            let at = positions_of(lines, &gone);
            let mut placed: Vec<(usize, u32)> = at.into_iter().map(|(id, p)| (p, id)).collect();
            placed.sort();
            let mut run: Option<(Option<u32>, usize, Vec<u32>)> = None;
            for (pos, id) in placed {
                if let Some((_, last, ids)) = run.as_mut() {
                    if pos == *last + 1 {
                        *last = pos;
                        ids.push(id);
                        continue;
                    }
                }
                if let Some((anchor, _, ids)) = run.take() {
                    out.push(LineEvent {
                        sheet_id,
                        block_id: None,
                        is_row,
                        kind: LineEventKind::Removed { anchor },
                        ids,
                    });
                }
                // The nearest line before it that this step kept.
                let anchor = (0..pos).rev().map(|p| lines[p]).find(|l| !gone.contains(l));
                run = Some((anchor, pos, vec![id]));
            }
            if let Some((anchor, _, ids)) = run {
                out.push(LineEvent {
                    sheet_id,
                    block_id: None,
                    is_row,
                    kind: LineEventKind::Removed { anchor },
                    ids,
                });
            }
        }
    }
    out
}

/// Where each of `wanted` sits in `lines`. Stops once all are found, so it
/// costs as far down the sheet as the deepest one, not the sheet's length.
pub(crate) fn positions_of(
    lines: &imbl::Vector<u32>,
    wanted: &HashSet<u32>,
) -> std::collections::HashMap<u32, usize> {
    let mut out = std::collections::HashMap::with_capacity(wanted.len());
    if wanted.is_empty() {
        return out;
    }
    for (i, id) in lines.iter().enumerate() {
        if wanted.contains(id) {
            out.insert(*id, i);
            if out.len() == wanted.len() {
                break;
            }
        }
    }
    out
}

/// The single, workbook-wide temp branch: a review workspace. Every write
/// made while it is open is a [`TempStep`] that someone has to accept
/// (`commit_temp_status`, all of them as one undo step) or throw away
/// (`rollback_temp_status` to an earlier step, or `clean_temp_status`).
/// Nothing ends it implicitly: a non-temp write is refused while it is open
/// (see `Controller::handle_action`).
pub struct TempStatus {
    /// The committed state at the moment the branch was opened.
    /// `clean_temp_status` restores it; `get_temp_status_changes` diffs
    /// against it; `save` writes it.
    pub fork_status: Status,
    /// The branch's own undo history, so undo inside the branch never
    /// reaches the main history.
    pub version_manager: VersionManager,
    /// Live steps, oldest first. Undo inside the branch moves the last one to
    /// `undone`; redo moves it back; a new step clears `undone`.
    pub steps: Vec<TempStep>,
    pub undone: Vec<TempStep>,
    /// Set while an earlier step's state is being looked at: the live state
    /// is then that step's `status_after`, read-only, and the branch head
    /// waits here. See `Controller::view_temp_step`.
    pub viewing: Option<TempView>,
}

/// An earlier version of the branch on show: which step, and the head it
/// stands in for.
pub struct TempView {
    pub step: usize,
    head: Status,
}

impl TempStatus {
    /// Judge the last step's cells again, against the state it began from,
    /// after its head moved. Costs what the step changed.
    fn rejudge_last_step(&mut self) {
        let n = self.steps.len();
        let Some(last) = self.steps.last() else {
            return;
        };
        let before = match n {
            1 => &self.fork_status,
            _ => &self.steps[n - 2].status_after,
        };
        let judged = cell_input::StepCells::judge(before, &last.status_after, &last.updated_cells);
        self.steps[n - 1].cells = judged;
    }

    /// The steps that make up the state on show: all of them, or those up to
    /// and including the one being viewed.
    pub fn shown_steps(&self) -> &[TempStep] {
        match &self.viewing {
            Some(v) => &self.steps[..=v.step],
            None => &self.steps,
        }
    }

    /// Every payload of the live steps, in order — what a commit records.
    pub fn payloads(&self) -> Vec<crate::edit_action::EditPayload> {
        self.steps
            .iter()
            .flat_map(|s| s.payloads.iter().cloned())
            .collect()
    }

    /// Every cell any live step changed.
    pub fn updated_cells(&self) -> HashSet<(SheetId, CellId)> {
        self.steps
            .iter()
            .flat_map(|s| s.updated_cells.iter().copied())
            .collect()
    }
}

/// What `run_in_temp_status` does with the action's result.
enum TempRecord {
    /// A new step of its own.
    Step(StepMeta),
    /// Folded into the last step (layout measured after it landed).
    Amend,
    /// Derived bookkeeping (validation / conditional-formatting shadows): it
    /// lands on the branch head but is no step, has no undo entry, and is
    /// not reviewed — it is a consequence of the steps, recomputed whenever
    /// they change.
    Internal,
}

/// Owns the workbook state and runs transactions against it. Hosts normally go
/// through `api::Workbook`, which wraps this and keeps derived state
/// (validation and conditional-formatting shadows) in step.
pub struct Controller {
    // TODO: clean this field. Use the VersionManager.current
    /// The live state: the temp branch's head while one is open, else the
    /// committed state.
    pub status: Status,
    pub temp_status: Option<TempStatus>,
    pub async_func_manager: AsyncFuncManager,
    pub curr_book_name: String,
    pub settings: Settings,
    pub version_manager: VersionManager,
    /// Session-scoped named checkpoints. Independent of the linear
    /// undo/redo stack (see `checkpoint_manager` module docs).
    /// Populated by AI workflows via `Workbook::save_checkpoint`;
    /// cleared on file save/load.
    pub checkpoint_manager: CheckpointManager,
    pub sid_assigner: ShadowIdAssigner,

    pub app_data: Vec<AppData>,
}

impl Default for Controller {
    fn default() -> Self {
        let mut empty = Controller {
            status: Status::default(),
            curr_book_name: String::from("Book1"),
            settings: Settings::default(),
            version_manager: VersionManager::default(),
            checkpoint_manager: CheckpointManager::default(),
            async_func_manager: AsyncFuncManager::default(),
            sid_assigner: ShadowIdAssigner::new(),
            app_data: vec![],
            temp_status: None,
        };
        let add_sheet = PayloadsAction::new()
            .add_payload(CreateSheet {
                idx: 0,
                new_name: String::from("Sheet1"),
            })
            .set_init(true);
        empty.handle_action(EditAction::Payloads(add_sheet));
        empty
    }
}

/// How block formulas are written when a workbook is saved.
///
/// `BLOCKREF("assumptions","wacc","value")` is the form LogiSheets works in: it
/// names what it reads, so it survives rows moving and blocks being renamed, and
/// it is what a person reading the file can actually follow. But it is a
/// LogiSheets function — no other spreadsheet knows it, so a reader that
/// recalculates the file gets `#NAME?`.
///
/// So the choice is the caller's, and it is a genuine trade, not a default with
/// an exception: keep the names for a file that comes back here, resolve to
/// coordinates for a file going to Excel.
///
/// Resolving is one-way. `BLOCKREFS` over a field becomes a plain range like
/// `L19:L23`, and a range covering part of a block is not a thing LogiSheets can
/// parse back (see `ParseError::PartialBlockRange`), so a resolved file is an
/// export rather than a round trip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FormulaFormat {
    /// Keep `BLOCKREF` / `BLOCKREFS`. Readable, and reopens here intact.
    #[default]
    Named,
    /// Resolve them to `A1` references, for Excel and everything else.
    Coordinates,
}

impl Controller {
    // TODO: Due to the UUID generating, we can't just `assert_eq!(file1, file2)` where
    // `file1` and `file2` are binary got from saving of the same file. Fix it.
    /// Save with block formulas kept in their readable named form.
    pub fn save(&self) -> Result<Vec<u8>> {
        self.save_with_format(FormulaFormat::default())
    }

    /// Save, choosing how block formulas are written — see [`FormulaFormat`].
    pub fn save_with_format(&self, format: FormulaFormat) -> Result<Vec<u8>> {
        let workbook = save_file(self, format == FormulaFormat::Coordinates)?;
        write(workbook).map_err(|e| Error::Serde(e.into()))
    }

    #[inline]
    pub fn is_editable(&self) -> bool {
        true
    }

    #[inline]
    /// Whether a temp branch is open. There is one per workbook, shared by all
    /// callers.
    pub fn is_in_temp_mode(&self) -> bool {
        self.temp_status.is_some()
    }

    #[deprecated = "no-op in new design; temp mode is always active when temp_status is Some"]
    pub fn toggle_temp_status(&mut self) {}

    /// Discard the temp branch and restore the state it forked from. No-op
    /// without one.
    pub fn clean_temp_status(&mut self) {
        self.leave_temp_view();
        if let Some(temp) = self.temp_status.take() {
            self.status = temp.fork_status;
        }
    }

    /// Keep the temp branch's state and record all its live steps as ONE
    /// undo step on the main history. No-op without one; a branch whose steps
    /// were all undone closes without recording anything.
    ///
    /// Only the live steps are recorded. Steps undone inside the branch used
    /// to stay in the merged payload list, so anything replaying the committed
    /// log (the sequencer) re-applied edits the user had taken back.
    pub fn commit_temp_status(&mut self) {
        self.leave_temp_view();
        if let Some(temp) = self.temp_status.take() {
            if temp.steps.is_empty() {
                return;
            }
            let merged_payloads = PayloadsAction {
                payloads: temp.payloads(),
                undoable: true,
                init: false,
            };
            self.version_manager
                .record(self.status.clone(), merged_payloads, temp.updated_cells());
        }
    }

    /// Keep the first `keep` steps of the temp branch and drop the rest; the
    /// branch stays open on the kept head. `keep == 0` discards the branch
    /// (same as `clean_temp_status`); `keep` at or past the step count is a
    /// no-op. Returns whether the visible state changed.
    ///
    /// This is a cut, not a cherry-pick: a later step may depend on an earlier
    /// one (a write into a block an earlier step created), so keeping a
    /// prefix is the only selection that is always valid. The dropped steps
    /// are gone — they do not land on the redo stack.
    pub fn rollback_temp_status(&mut self, keep: usize) -> bool {
        let viewed = self.viewed_temp_step().is_some();
        self.leave_temp_view();
        let Some(temp) = self.temp_status.as_mut() else {
            return false;
        };
        if keep >= temp.steps.len() {
            // Nothing dropped, but a view that ended did change the state.
            return viewed;
        }
        if keep == 0 {
            self.clean_temp_status();
            return true;
        }
        temp.steps.truncate(keep);
        temp.undone.clear();
        // Rebuild the branch's undo history over the kept steps, so undo
        // after a rollback walks back through exactly what is left.
        let fork = temp.fork_status.clone();
        temp.version_manager.set_init_status(fork);
        for step in &temp.steps {
            temp.version_manager
                .add_status(step.status_after.clone(), Default::default());
        }
        self.status = temp.steps[keep - 1].status_after.clone();
        true
    }

    /// Show the workbook as it was right after step `step` of the temp
    /// branch, read-only; `None` (or the last step, which IS the latest
    /// version) goes back to the branch head. Nothing is dropped: the steps
    /// after it stay, and every write is refused until the view ends
    /// ([`TEMP_VIEW_REFUSAL`]). Committing, rolling back or discarding ends
    /// the view first. Returns whether the state on show changed.
    pub fn view_temp_step(&mut self, step: Option<usize>) -> bool {
        let Some(temp) = self.temp_status.as_mut() else {
            return false;
        };
        let step = step.filter(|s| *s + 1 < temp.steps.len());
        let current = temp.viewing.as_ref().map(|v| v.step);
        if step == current {
            return false;
        }
        match step {
            None => {
                let view = temp.viewing.take().expect("viewing, since current differs");
                self.status = view.head;
            }
            Some(s) => {
                let head = match temp.viewing.take() {
                    Some(v) => v.head,
                    None => self.status.clone(),
                };
                self.status = temp.steps[s].status_after.clone();
                temp.viewing = Some(TempView { step: s, head });
            }
        }
        true
    }

    /// The temp step whose state is on show, if an earlier version is being
    /// viewed.
    pub fn viewed_temp_step(&self) -> Option<usize> {
        self.temp_status.as_ref()?.viewing.as_ref().map(|v| v.step)
    }

    /// End a view, putting the branch head back. No-op when not viewing.
    fn leave_temp_view(&mut self) {
        let _ = self.view_temp_step(None);
    }

    /// The live steps of the open temp branch, oldest first; empty without
    /// one.
    pub fn temp_steps(&self) -> &[TempStep] {
        self.temp_status
            .as_ref()
            .map(|t| t.steps.as_slice())
            .unwrap_or(&[])
    }

    /// The state a save writes and a discard returns to: the fork while a
    /// temp branch is open, otherwise the live state. Unreviewed steps never
    /// reach a file.
    pub fn committed_status(&self) -> &Status {
        match &self.temp_status {
            Some(t) => &t.fork_status,
            None => &self.status,
        }
    }

    pub fn from(
        status: Status,
        book_name: String,
        settings: Settings,
        app_data: Vec<AppData>,
    ) -> Self {
        Controller {
            curr_book_name: book_name,
            settings,
            status,
            version_manager: VersionManager::default(),
            checkpoint_manager: CheckpointManager::default(),
            async_func_manager: AsyncFuncManager::default(),
            sid_assigner: ShadowIdAssigner::new(),
            app_data,
            temp_status: None,
        }
    }

    /// Count of undoable transactions recorded; see `revision` for change
    /// detection.
    pub fn version(&self) -> u32 {
        self.version_manager.version()
    }

    /// A monotonic counter of committed writes to this workbook (undoable or
    /// not, plus undo/redo). Readers snapshot it to detect whether the state
    /// changed underneath them — the basis for optimistic concurrency in tools.
    pub fn revision(&self) -> u32 {
        self.version_manager.revision()
    }

    /// Load an .xlsx. `name` becomes `curr_book_name`. Formula cells the file carries no cached value for are
    /// calculated before returning.
    pub fn from_file(name: String, f: &[u8]) -> Result<Self> {
        let res = read(f)?;
        let mut controller = load_file(res, name);
        // The loader parks every formula cell the file carries no value for in
        // `dirty_cells_next_round`, but that set is only drained when an action
        // runs — so a workbook straight off disk would keep reporting those
        // cells as blank until something happened to edit it. Run one empty,
        // non-undoable transaction to settle them.
        //
        // This is not exotic: openpyxl, and everything built on it, writes
        // `<f>…</f><v/>` for every formula, and such files ask for exactly this
        // through `calcPr@fullCalcOnLoad`. Files that do carry cached values
        // mark nothing dirty, so they pay nothing here.
        if !controller.status.dirty_cells_next_round.is_empty() {
            controller.handle_action(EditAction::Payloads(PayloadsAction {
                payloads: vec![],
                undoable: false,
                init: true,
            }));
        }
        Ok(controller)
    }

    /// The stable id of the sheet at tab position `idx` (0-based).
    pub fn get_sheet_id_by_idx(&self, idx: usize) -> Option<SheetId> {
        self.status.sheet_info_manager.get_sheet_id(idx)
    }

    /// Exact (case-sensitive) name lookup.
    pub fn get_sheet_id_by_name(&self, name: &str) -> Option<SheetId> {
        self.status.sheet_id_manager.has(name)
    }

    /// Every sheet, hidden ones included, in tab order.
    pub fn get_all_sheet_info(&self) -> Vec<SheetInfo> {
        let id_manager = &self.status.sheet_id_manager;
        let info_manager = &self.status.sheet_info_manager;
        info_manager
            .pos
            .iter()
            .map(|id| SheetInfo {
                name: id_manager.get_string(id).unwrap_or(String::new()),
                id: *id,
                hidden: info_manager.is_hidden(id),
                tab_color: info_manager.get_color(id).unwrap_or(String::new()),
            })
            .collect()
    }

    /// Run a transaction on the temp branch as a new step, opening the branch
    /// first if none is open. Later temp transactions add steps to the same
    /// branch until it is committed, rolled back or cleaned; a non-temp
    /// action is refused while it is open.
    ///
    /// The branch is workbook-wide: everything written while it is open is
    /// reviewed together. Temp writes do not bump `revision`.
    pub fn handle_action_in_temp_status(&mut self, action: PayloadsAction) -> ActionEffect {
        self.handle_action_in_temp_status_with(action, StepMeta::default())
    }

    /// [`Self::handle_action_in_temp_status`], recording who made the step and
    /// what it was for the reviewer.
    pub fn handle_action_in_temp_status_with(
        &mut self,
        action: PayloadsAction,
        meta: StepMeta,
    ) -> ActionEffect {
        self.run_in_temp_status(action, TempRecord::Step(meta))
    }

    /// Apply derived bookkeeping — validation and conditional-formatting
    /// shadows — wherever the live state is: on the branch head (as no step,
    /// with no undo entry) while a temp branch is open, else as an ordinary
    /// non-undoable action. These follow from the cells, so they must track
    /// whichever state is showing; sending them through `handle_action` would
    /// be refused in temp mode and leave the shadows stale.
    pub fn handle_internal_action(&mut self, action: PayloadsAction) -> ActionEffect {
        if self.is_in_temp_mode() {
            self.run_in_temp_status(action, TempRecord::Internal)
        } else {
            self.handle_action(EditAction::Payloads(action))
        }
    }

    /// Apply `action` as part of the most recent undo step rather than as a
    /// step of its own — on the temp branch's history when `temp`, else on
    /// the main one. Undo then reverts it together with that step, and redo
    /// restores both. Meant for layout measured after an edit landed (row
    /// heights, column widths): the edit is executed first so its results can
    /// be measured, and the fit joins it here. `action.undoable` and
    /// `action.init` are ignored.
    pub fn handle_action_amend(&mut self, action: PayloadsAction, temp: bool) -> ActionEffect {
        if temp {
            return self.run_in_temp_status(action, TempRecord::Amend);
        }
        let recorded = action.clone();
        let effect = self.handle_action(EditAction::Payloads(PayloadsAction {
            undoable: false,
            init: false,
            ..action
        }));
        if matches!(effect.status, StatusCode::Ok(_)) {
            let updated = effect
                .value_changed
                .iter()
                .map(|c| (c.sheet_id, c.cell_id))
                .collect();
            self.version_manager
                .amend(self.status.clone(), recorded, updated);
        }
        effect
    }

    fn run_in_temp_status(&mut self, action: PayloadsAction, record: TempRecord) -> ActionEffect {
        if self.viewed_temp_step().is_some() {
            let msg = TEMP_VIEW_REFUSAL.to_string();
            record_last_error(&msg);
            return ActionEffect::rejected(msg);
        }
        // Initialize temp branch on first temp transaction
        if self.temp_status.is_none() {
            // The branch's history must start at the fork point, or its first
            // undo would restore `Status::default()` — a workbook with no sheets.
            let mut version_manager = VersionManager::default();
            version_manager.set_init_status(self.status.clone());
            self.temp_status = Some(TempStatus {
                fork_status: self.status.clone(),
                version_manager,
                steps: vec![],
                undone: vec![],
                viewing: None,
            });
        }

        // The executor records undoable actions into (and resets on `init`)
        // whichever history it is handed. Hand it the branch's, with both flags
        // cleared: every temp step is recorded below exactly once, and nothing
        // may reach the main history until `commit_temp_status` merges the
        // branch into a single step.
        let exec_action = PayloadsAction {
            payloads: action.payloads.clone(),
            undoable: false,
            init: false,
        };
        let main_version = self.version_manager.version();
        let temp = self.temp_status.as_mut().unwrap();
        let executor = Executor {
            status: self.status.clone(),
            version_manager: &mut temp.version_manager,
            async_func_manager: &mut self.async_func_manager,
            book_name: &self.curr_book_name,
            calc_config: self.settings.calc_config,
            async_funcs: &self.settings.async_funcs,
            updated_cells: HashSet::new(),
            dirty_vertices: HashSet::new(),
            sheet_updated: false,
            cell_updated: false,
            cells_removed: HashSet::new(),
            sid_assigner: &mut self.sid_assigner,
            checkpoint_manager: &self.checkpoint_manager,
            style_updated: HashSet::new(),
            changes: crate::navigator::NavChanges::default(),
            props: vec![],
            header_updated: HashSet::new(),
        };
        let result = executor.execute_and_calc(exec_action);
        match result {
            Ok(result) => {
                let cell_updated = result.cell_updated
                    || result.cells_removed.len() > 0
                    || result.updated_cells.len() > 0;
                let c = if cell_updated && result.sheet_updated {
                    WorkbookUpdateType::SheetAndCell
                } else if cell_updated {
                    WorkbookUpdateType::Cell
                } else if result.sheet_updated {
                    WorkbookUpdateType::Sheet
                } else {
                    WorkbookUpdateType::DoNothing
                };

                match &record {
                    TempRecord::Step(_) => result.version_manager.record(
                        result.status.clone(),
                        action.clone(),
                        result.updated_cells.clone(),
                    ),
                    TempRecord::Amend => result.version_manager.amend(
                        result.status.clone(),
                        action.clone(),
                        result.updated_cells.clone(),
                    ),
                    // Not a step, but undo must not resurrect the pre-shadow
                    // head as if it were current, so the history's notion of
                    // "now" moves with it.
                    TempRecord::Internal => {
                        result.version_manager.current_status = result.status.clone()
                    }
                }
                let step_cells = result.updated_cells.clone();
                let step_styles = result.style_updated.clone();
                // `self.status` is still the state the step began from.
                let before = self.status.clone();
                let mut step_lines = line_events(
                    &self.status,
                    (&result.changes.row_inserted, &result.changes.row_removed),
                    (&result.changes.col_inserted, &result.changes.col_removed),
                );
                // Block lines come per payload, already anchored to the
                // block as each payload found it; reading follows the chain.
                let step_blocks = result.changes.block_events.clone();
                let step_props = result.props.clone();
                let step_held: std::collections::HashMap<_, _> = step_blocks
                    .iter()
                    .filter(|e| matches!(e.kind, crate::navigator::BlockEventKind::Removed { .. }))
                    .map(|e| {
                        let held = cell_input::BlockHeld::read(&before, e.sheet_id, e.block_id);
                        ((e.sheet_id, e.block_id), held)
                    })
                    .collect();
                step_lines.extend(result.changes.block_lines.iter().map(|c| LineEvent {
                    sheet_id: c.sheet_id,
                    block_id: Some(c.block_id),
                    is_row: c.is_row,
                    kind: if c.inserted {
                        LineEventKind::Inserted
                    } else {
                        LineEventKind::Removed { anchor: c.anchor }
                    },
                    ids: c.ids.clone(),
                }));
                let header_updated: Vec<u32> = result
                    .header_updated
                    .iter()
                    .filter_map(|id| result.status.sheet_info_manager.get_sheet_idx(id))
                    .map(|i| i as u32)
                    .collect();
                self.status = result.status;

                let effect = ActionEffect {
                    version: main_version,
                    async_tasks: result.async_func_manager.get_calc_tasks(),
                    status: StatusCode::Ok(c),
                    value_changed: result
                        .updated_cells
                        .into_iter()
                        .map(|(sheet_id, cell_id)| SheetCellId { sheet_id, cell_id })
                        .collect(),
                    cell_removed: result
                        .cells_removed
                        .into_iter()
                        .map(|c| SheetCellId {
                            sheet_id: c.0,
                            cell_id: c.1,
                        })
                        .collect(),
                    style_changed: result
                        .style_updated
                        .into_iter()
                        .map(|c| SheetCellId {
                            sheet_id: c.0,
                            cell_id: c.1,
                        })
                        .collect(),
                    row_inserted: result
                        .changes
                        .row_inserted
                        .into_iter()
                        .map(|(sheet_id, row_id)| SheetRowId { sheet_id, row_id })
                        .collect(),
                    row_removed: result
                        .changes
                        .row_removed
                        .into_iter()
                        .map(|(sheet_id, row_id)| SheetRowId { sheet_id, row_id })
                        .collect(),
                    col_inserted: result
                        .changes
                        .col_inserted
                        .into_iter()
                        .map(|(sheet_id, col_id)| SheetColId { sheet_id, col_id })
                        .collect(),
                    col_removed: result
                        .changes
                        .col_removed
                        .into_iter()
                        .map(|(sheet_id, col_id)| SheetColId { sheet_id, col_id })
                        .collect(),
                    header_updated,
                    ..Default::default()
                };
                let status_after = self.status.clone();
                let temp = self.temp_status.as_mut().unwrap();
                let new_step = |meta: StepMeta| TempStep {
                    meta,
                    payloads: action.payloads.clone(),
                    cells: cell_input::StepCells::judge(&before, &status_after, &step_cells),
                    updated_cells: step_cells.clone(),
                    style_updated: step_styles.clone(),
                    lines: step_lines.clone(),
                    blocks: step_blocks.clone(),
                    held: step_held.clone(),
                    props: step_props.clone(),
                    status_after: status_after.clone(),
                };
                match record {
                    TempRecord::Step(meta) => {
                        temp.undone.clear();
                        temp.steps.push(new_step(meta));
                    }
                    TempRecord::Amend => match temp.steps.last_mut() {
                        Some(last) => {
                            last.payloads.extend(action.payloads.iter().cloned());
                            last.updated_cells.extend(step_cells.iter().copied());
                            last.style_updated.extend(step_styles.iter().copied());
                            last.lines.extend(step_lines.iter().cloned());
                            last.blocks.extend(step_blocks.iter().cloned());
                            last.props.extend(step_props.iter().copied());
                            last.held
                                .extend(step_held.iter().map(|(k, v)| (*k, v.clone())));
                            last.status_after = status_after.clone();
                            temp.rejudge_last_step();
                        }
                        // Nothing to join: it is a step of its own.
                        None => temp.steps.push(new_step(StepMeta::default())),
                    },
                    TempRecord::Internal => {
                        if let Some(last) = temp.steps.last_mut() {
                            last.status_after = status_after.clone();
                            temp.rejudge_last_step();
                        }
                    }
                }
                effect
            }
            Err(e) => {
                record_last_error(&e);
                ActionEffect::rejected(e.to_string())
            }
        }
    }

    /// Run an action and report what it changed. Never panics or returns
    /// `Err`: a rejected transaction leaves the state untouched and comes back
    /// as `StatusCode::Err` with `error_message` set.
    ///
    /// A `Payloads` action is refused while a temp branch is open
    /// ([`TEMP_MODE_OPEN_REFUSAL`]); `Recalc` lands on the branch head; `Undo`/`Redo`
    /// act on the temp branch while one is open. A committed change that is
    /// not `DoNothing` bumps `revision`. `Recalc` does not.
    pub fn handle_action(&mut self, action: EditAction) -> ActionEffect {
        // A non-temp transaction is refused while a temp branch is open. It
        // used to discard the branch first — silently, with no undo entry —
        // so one stray committed write from anywhere (a craft's lazy shadow
        // install, an agent tool) threw away everything under review. Ending
        // the branch is the reviewer's decision: commit, roll back or clean.
        if self.is_in_temp_mode() && matches!(action, EditAction::Payloads(_)) {
            let msg = TEMP_MODE_OPEN_REFUSAL.to_string();
            record_last_error(&msg);
            return ActionEffect::rejected(msg);
        }
        // A recalculation (an async result arriving) belongs to the branch
        // head, not to the earlier version on show: run it there.
        if matches!(action, EditAction::Recalc(_)) {
            if let Some(mut view) = self.temp_status.as_mut().and_then(|t| t.viewing.take()) {
                std::mem::swap(&mut self.status, &mut view.head);
                let effect = self.handle_action(action);
                std::mem::swap(&mut self.status, &mut view.head);
                if let Some(t) = self.temp_status.as_mut() {
                    t.viewing = Some(view);
                }
                return effect;
            }
        }
        match action {
            EditAction::Undo => {
                // undo() bumps the revision itself (single funnel).
                let c = if self.undo() {
                    WorkbookUpdateType::Undo
                } else {
                    WorkbookUpdateType::UndoNothing
                };
                ActionEffect::from(0, vec![], c)
            }
            EditAction::Redo => {
                let c = if self.redo() {
                    WorkbookUpdateType::Redo
                } else {
                    WorkbookUpdateType::RedoNothing
                };
                ActionEffect::from(0, vec![], c)
            }
            EditAction::Payloads(payloads_action) => {
                let executor = Executor {
                    status: self.status.clone(),
                    version_manager: &mut self.version_manager,
                    async_func_manager: &mut self.async_func_manager,
                    book_name: &self.curr_book_name,
                    calc_config: self.settings.calc_config,
                    async_funcs: &self.settings.async_funcs,
                    updated_cells: HashSet::new(),
                    dirty_vertices: HashSet::new(),
                    sheet_updated: false,
                    cell_updated: false,
                    cells_removed: HashSet::new(),
                    sid_assigner: &mut self.sid_assigner,
                    checkpoint_manager: &self.checkpoint_manager,
                    style_updated: HashSet::new(),
                    changes: crate::navigator::NavChanges::default(),
                    props: vec![],
                    header_updated: HashSet::new(),
                };

                let result = executor.execute_and_calc(payloads_action);
                match result {
                    Ok(result) => {
                        let cell_updated = result.cell_updated
                            || result.cells_removed.len() > 0
                            || result.updated_cells.len() > 0;
                        let c = if cell_updated && result.sheet_updated {
                            WorkbookUpdateType::SheetAndCell
                        } else if cell_updated {
                            WorkbookUpdateType::Cell
                        } else if result.sheet_updated {
                            WorkbookUpdateType::Sheet
                        } else {
                            WorkbookUpdateType::DoNothing
                        };
                        let header_updated: Vec<u32> = result
                            .header_updated
                            .iter()
                            .filter_map(|id| result.status.sheet_info_manager.get_sheet_idx(id))
                            .map(|i| i as u32)
                            .collect();
                        self.status = result.status;
                        // Committed write — bump the revision unless nothing
                        // actually changed, so readers can detect concurrent
                        // edits. Go through `result.version_manager` (the same
                        // `&mut self.version_manager` the executor holds).
                        if !matches!(c, WorkbookUpdateType::DoNothing) {
                            result.version_manager.bump_revision();
                        }
                        ActionEffect {
                            version: result.version_manager.version(),
                            async_tasks: result.async_func_manager.get_calc_tasks(),
                            status: StatusCode::Ok(c),
                            value_changed: result
                                .updated_cells
                                .into_iter()
                                .map(|(sheet_id, cell_id)| SheetCellId { sheet_id, cell_id })
                                .collect(),

                            cell_removed: result
                                .cells_removed
                                .into_iter()
                                .map(|c| SheetCellId {
                                    sheet_id: c.0,
                                    cell_id: c.1,
                                })
                                .collect(),
                            style_changed: result
                                .style_updated
                                .into_iter()
                                .map(|c| SheetCellId {
                                    sheet_id: c.0,
                                    cell_id: c.1,
                                })
                                .collect(),
                            row_inserted: result
                                .changes
                                .row_inserted
                                .into_iter()
                                .map(|(sheet_id, row_id)| SheetRowId { sheet_id, row_id })
                                .collect(),
                            row_removed: result
                                .changes
                                .row_removed
                                .into_iter()
                                .map(|(sheet_id, row_id)| SheetRowId { sheet_id, row_id })
                                .collect(),
                            col_inserted: result
                                .changes
                                .col_inserted
                                .into_iter()
                                .map(|(sheet_id, col_id)| SheetColId { sheet_id, col_id })
                                .collect(),
                            col_removed: result
                                .changes
                                .col_removed
                                .into_iter()
                                .map(|(sheet_id, col_id)| SheetColId { sheet_id, col_id })
                                .collect(),
                            header_updated,
                            ..Default::default()
                        }
                    }
                    Err(e) => {
                        record_last_error(&e);
                        ActionEffect::rejected(e.to_string())
                    }
                }
            }
            EditAction::Recalc(cells) => {
                let dirty_vertices = cells
                    .into_iter()
                    .map(|recalc_sheet| {
                        let sheet_id = recalc_sheet.sheet_id;
                        let cell_id = recalc_sheet.cell_id;
                        let range = match cell_id {
                            CellId::NormalCell(c) => Range::Normal(NormalRange::Single(c)),
                            CellId::BlockCell(b) => Range::Block(BlockRange::Single(b)),
                            CellId::EphemeralCell(e) => Range::Ephemeral(e),
                        };
                        let range_id = self.status.range_manager.get_range_id(&sheet_id, &range);
                        Vertex::Range(sheet_id, range_id)
                    })
                    .collect::<HashSet<_>>();
                let executor = Executor {
                    status: self.status.clone(),
                    version_manager: &mut self.version_manager,
                    async_func_manager: &mut self.async_func_manager,
                    book_name: &self.curr_book_name,
                    calc_config: self.settings.calc_config,
                    async_funcs: &self.settings.async_funcs,
                    updated_cells: HashSet::new(),
                    dirty_vertices,
                    sheet_updated: false,
                    cell_updated: false,
                    sid_assigner: &mut self.sid_assigner,
                    checkpoint_manager: &self.checkpoint_manager,
                    cells_removed: HashSet::new(),
                    style_updated: HashSet::new(),
                    changes: crate::navigator::NavChanges::default(),
                    props: vec![],
                    header_updated: HashSet::new(),
                };
                match executor.calc() {
                    Ok(result) => ActionEffect {
                        version: result.version_manager.version(),
                        async_tasks: vec![],
                        status: StatusCode::Ok(WorkbookUpdateType::Cell),
                        value_changed: result
                            .updated_cells
                            .into_iter()
                            .map(|(sheet_id, cell_id)| SheetCellId { sheet_id, cell_id })
                            .collect(),
                        cell_removed: result
                            .cells_removed
                            .into_iter()
                            .map(|c| SheetCellId {
                                sheet_id: c.0,
                                cell_id: c.1,
                            })
                            .collect(),
                        style_changed: result
                            .style_updated
                            .into_iter()
                            .map(|c| SheetCellId {
                                sheet_id: c.0,
                                cell_id: c.1,
                            })
                            .collect(),
                        ..Default::default()
                    },
                    Err(e) => {
                        record_last_error(&e);
                        ActionEffect::rejected(e.to_string())
                    }
                }
            }
        }
    }

    /// Feed back results for `ActionEffect::async_tasks`, pairwise by
    /// position, and recalculate the cells waiting on them.
    pub fn handle_async_calc_results(
        &mut self,
        tasks: Vec<Task>,
        res: Vec<AsyncCalcResult>,
    ) -> ActionEffect {
        let mut pending_cells = vec![];
        tasks.into_iter().zip(res.into_iter()).for_each(|(t, r)| {
            let cells = self
                .async_func_manager
                .commit_value(t, r)
                .into_iter()
                .map(|(s, c)| RecalcCell {
                    sheet_id: s,
                    cell_id: c,
                });
            pending_cells.extend(cells);
        });
        self.handle_action(EditAction::Recalc(pending_cells))
    }

    /// Undo one step (of the temp branch's history while one is open).
    /// Returns whether anything changed.
    pub fn undo(&mut self) -> bool {
        // Read-only while an earlier version is on show.
        if self.viewed_temp_step().is_some() {
            return false;
        }
        let changed = if let Some(temp) = &mut self.temp_status {
            // Undo within temp branch; stop at fork point (never crosses into main history)
            match temp.version_manager.undo() {
                Some(status) => {
                    self.status = status;
                    if let Some(step) = temp.steps.pop() {
                        temp.undone.push(step);
                    }
                    true
                }
                None => false,
            }
        } else {
            match self.version_manager.undo() {
                Some(status) => {
                    self.status = status;
                    true
                }
                None => false,
            }
        };
        // Undo changes the visible state — bump the revision so readers notice.
        // (This is the single funnel for undo: the RPC path and handle_action
        // both call it.)
        if changed {
            self.version_manager.bump_revision();
        }
        changed
    }

    pub fn redo(&mut self) -> bool {
        if self.viewed_temp_step().is_some() {
            return false;
        }
        let changed = if let Some(temp) = &mut self.temp_status {
            match temp.version_manager.redo() {
                Some(status) => {
                    self.status = status;
                    if let Some(step) = temp.undone.pop() {
                        temp.steps.push(step);
                    }
                    true
                }
                None => false,
            }
        } else {
            match self.version_manager.redo() {
                Some(status) => {
                    self.status = status;
                    true
                }
                None => false,
            }
        };
        if changed {
            self.version_manager.bump_revision();
        }
        changed
    }

    /// Drop the undo/redo history, keeping the current workbook state as the
    /// new baseline. Nothing is reverted — only the history is cleared. Used
    /// by headless/server callers that treat each operation as atomic and
    /// don't want history to accumulate across requests.
    pub fn clear_history(&mut self) {
        if let Some(temp) = &mut self.temp_status {
            temp.version_manager.set_init_status(self.status.clone());
        } else {
            self.version_manager.set_init_status(self.status.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use logisheets_base::{CellId, CellValue};

    use crate::edit_action::{
        Alignment, BindFormSchema, BlockLineNameFieldUpdate, BlockLineStyleUpdate, CellInput,
        CellStyleUpdate, CreateBlock, CreateSheet, DeleteCols, DeleteRows, DeleteSheet, EditAction,
        EditPayload, EphemeralCellInput, HorizontalAlignment, InsertCols, InsertRows,
        LineStyleUpdate, PayloadsAction, SchemaFieldSpec, StatusCode, StyleUpdateType,
        VerticalAlignment,
    };

    use super::{Controller, StepMeta, TEMP_MODE_OPEN_REFUSAL};

    #[test]
    fn controller_default_test() {
        let wb = Controller::default();
        println!("{:?}", wb.status);
    }

    #[test]
    fn controller_input_formula() {
        let mut wb = Controller::default();
        let payloads_action = PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 0,
                col: 0,
                content: String::from("=ABS(1)"),
            })],
            undoable: true,
            init: false,
        };
        wb.handle_action(EditAction::Payloads(payloads_action));
        let len = wb.status.formula_manager.formulas.len();
        assert_eq!(len, 1);
    }

    #[test]
    fn controller_input_value() {
        let mut wb = Controller::default();
        let payloads_action = PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 0,
                col: 0,
                content: String::from("abcdefghijklmnopqrstuvwx"),
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(payloads_action));
        assert_eq!(result.value_changed.len(), 1);
    }

    #[test]
    fn from_file_test() {
        use std::fs;
        let buf = fs::read("../../tests/6.xlsx").unwrap();
        let controller = Controller::from_file(String::from("6"), &buf);
        match controller {
            Ok(_) => {}
            Err(_) => {
                panic!()
            }
        }
    }

    #[test]
    fn load_charts_into_manager() {
        use logisheets_workbook::prelude::{ChartType, LegendPos};
        use std::fs;
        let buf = fs::read("../../tests/graph.xlsx").unwrap();
        let controller =
            Controller::from_file(String::from("graph"), &buf).expect("load graph.xlsx");

        // Find the sheet that carries the chart and assert it parsed through.
        let chart = controller
            .status
            .chart_manager
            .charts
            .values()
            .flat_map(|v| v.iter())
            .next()
            .expect("a chart should be loaded into the ChartManager");

        assert_eq!(chart.data.chart_type, ChartType::Col);
        assert!(!chart.data.stacked);
        assert_eq!(chart.data.legend_pos, Some(LegendPos::Bottom));
        assert_eq!(chart.data.series.len(), 3);
        assert_eq!(
            chart.data.series[0].val_ref.as_deref(),
            Some("Sheet1!$B$2:$E$2")
        );
        // The raw OOXML is retained for lossless save.
        assert!(chart.raw.iter().any(|p| p.path.ends_with("chart1.xml")));
    }

    #[test]
    fn controller_ephemeral_input_and_intput() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();

        let cell_id = wb.status.navigator.fetch_cell_id(&sheet_id, 0, 0).unwrap();
        let shadow_id = wb.sid_assigner.get_shawdow_id(
            sheet_id,
            cell_id,
            crate::sid_assigner::ShadowKind::Validation,
        );

        let ephemeral_input = PayloadsAction {
            payloads: vec![EditPayload::EphemeralCellInput(EphemeralCellInput {
                sheet_idx,
                id: shadow_id,
                content: String::from("=#PLACEHOLDER < ABS(100)"),
            })],
            undoable: true,
            init: false,
        };
        wb.handle_action(EditAction::Payloads(ephemeral_input));

        let input = PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx,
                row: 0,
                col: 0,
                content: String::from("=ABS(100)"),
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(input));
        assert!(result.value_changed.len() == 2);

        let cell = wb.status.container.get_cell(sheet_id, &cell_id).unwrap();
        assert!(matches!(cell.value, CellValue::Number(100.0)));
        let ephemeral_cell = wb
            .status
            .container
            .get_cell(sheet_id, &CellId::EphemeralCell(shadow_id))
            .unwrap();
        assert!(matches!(ephemeral_cell.value, CellValue::Boolean(false)));
    }

    #[test]
    fn formula_input() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx,
                row: 0,
                col: 0,
                content: String::from("=B2"),
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.value_changed.len() == 1);
        let action = PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx,
                row: 0,
                col: 0,
                content: String::from("=B2+1"),
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.value_changed.len() == 1);

        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();
        let cell_id = wb.status.navigator.fetch_cell_id(&sheet_id, 0, 0).unwrap();
        let cell = wb.status.container.get_cell(sheet_id, &cell_id).unwrap();
        assert!(matches!(cell.value, CellValue::Number(1.0)));
    }

    #[test]
    fn controller_ephemeral_cell_input() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let ephemeral_id = 1;
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();
        let payloads_action = PayloadsAction {
            payloads: vec![EditPayload::EphemeralCellInput(EphemeralCellInput {
                sheet_idx,
                id: ephemeral_id,
                content: String::from("1"),
            })],
            undoable: true,
            init: false,
        };
        let affect = wb.handle_action(EditAction::Payloads(payloads_action));
        assert!(matches!(affect.status, StatusCode::Ok(_)));
        let cell = wb
            .status
            .container
            .get_cell(sheet_id, &CellId::EphemeralCell(ephemeral_id))
            .unwrap();
        assert!(matches!(cell.value, CellValue::Number(_)));

        let payloads_action = PayloadsAction {
            payloads: vec![EditPayload::EphemeralCellInput(EphemeralCellInput {
                sheet_idx,
                id: ephemeral_id,
                content: String::from("=1+1"),
            })],
            undoable: true,
            init: false,
        };
        wb.handle_action(EditAction::Payloads(payloads_action));
        let cell = wb
            .status
            .container
            .get_cell(sheet_id, &CellId::EphemeralCell(ephemeral_id))
            .unwrap();
        assert!(matches!(cell.value, CellValue::Number(_)));
    }

    #[test]
    fn controller_set_cell_num_fmt() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![EditPayload::CellStyleUpdate(CellStyleUpdate {
                sheet_idx,
                row: 0,
                col: 0,
                ty: StyleUpdateType {
                    set_num_fmt: Some("0.00".to_string()),
                    ..Default::default()
                },
            })],
            undoable: true,
            init: false,
        };
        let _ = wb.handle_action(EditAction::Payloads(action));

        let cell_id = wb
            .status
            .navigator
            .fetch_cell_id(&wb.get_sheet_id_by_idx(sheet_idx).unwrap(), 0, 0)
            .unwrap();
        let cell = wb
            .status
            .container
            .get_cell(wb.get_sheet_id_by_idx(sheet_idx).unwrap(), &cell_id)
            .unwrap();
        let style_id = cell.style;
        let style = wb.status.style_manager.get_style(style_id);
        assert_eq!(style.formatter, "0.00");
    }

    #[test]
    fn controller_set_line_num_fmt() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![EditPayload::LineStyleUpdate(LineStyleUpdate {
                sheet_idx,
                from: 0,
                to: 1,
                row: true,
                ty: StyleUpdateType {
                    set_num_fmt: Some("0.00".to_string()),
                    ..Default::default()
                },
            })],
            undoable: true,
            init: false,
        };
        let _ = wb.handle_action(EditAction::Payloads(action));

        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();
        let row_id = wb.status.navigator.fetch_row_id(&sheet_id, 0).unwrap();
        let row_info = wb.status.container.get_row_info(sheet_id, row_id).unwrap();
        let style_id = row_info.style;
        let style = wb.status.style_manager.get_style(style_id);
        assert_eq!(style.formatter, "0.00");
    }

    #[test]
    fn delete_sheet1() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![EditPayload::CreateSheet(CreateSheet {
                new_name: "11".to_string(),
                idx: sheet_idx,
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.version > 0);
        let action = PayloadsAction {
            payloads: vec![EditPayload::DeleteSheet(DeleteSheet { idx: sheet_idx + 1 })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.version > 0);
    }

    #[test]
    fn delete_sheet2() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![EditPayload::CreateSheet(CreateSheet {
                new_name: "11".to_string(),
                idx: sheet_idx,
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.version > 0);
        let action = PayloadsAction {
            payloads: vec![EditPayload::DeleteSheet(DeleteSheet { idx: sheet_idx })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.version > 0);
    }

    #[test]
    fn recreate_deleted_sheet_name() {
        // Regression: deleting a sheet must release its name so the same name
        // can be used again by a later CreateSheet. Previously the name stayed
        // reserved in sheet_id_manager (delete never cleaned it up), so the
        // re-create failed with SheetNameAlreadyExists (ActionEffect version 0).
        let mut wb = Controller::default();
        let name = "Beads board".to_string();
        let create = || {
            EditAction::Payloads(PayloadsAction {
                payloads: vec![EditPayload::CreateSheet(CreateSheet {
                    new_name: name.clone(),
                    idx: 1,
                })],
                undoable: true,
                init: false,
            })
        };

        let result = wb.handle_action(create());
        assert!(result.version > 0, "first create should succeed");

        let result = wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads: vec![EditPayload::DeleteSheet(DeleteSheet { idx: 1 })],
            undoable: true,
            init: false,
        }));
        assert!(result.version > 0, "delete should succeed");

        let result = wb.handle_action(create());
        assert!(
            result.version > 0,
            "recreating a sheet with a previously-deleted name should succeed"
        );
    }

    #[test]
    fn set_block_line_name_field() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![
                EditPayload::CreateBlock(CreateBlock {
                    sheet_idx,
                    id: 0,
                    master_row: 10,
                    master_col: 4,
                    row_cnt: 1,
                    col_cnt: 1,
                    owner: None,
                    modify_policy: None,
                    permissions: None,
                    description: None,
                    analyzes: None,
                    pivot: None,
                }),
                EditPayload::BlockLineNameFieldUpdate(BlockLineNameFieldUpdate {
                    sheet_idx,
                    block_id: 0,
                    line: 0,
                    row: true,
                    field_id: "field_id".to_string(),
                    name: Some("11".to_string()),
                    diy_render: None,
                }),
            ],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.version > 0);
    }

    #[test]
    fn create_block_with_num_fmt_and_field() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![
                EditPayload::CreateBlock(CreateBlock {
                    sheet_idx,
                    id: 1,
                    master_row: 6,
                    master_col: 3,
                    row_cnt: 1,
                    col_cnt: 1,
                    owner: None,
                    modify_policy: None,
                    permissions: None,
                    description: None,
                    analyzes: None,
                    pivot: None,
                }),
                EditPayload::BlockLineStyleUpdate(BlockLineStyleUpdate {
                    sheet_idx,
                    block_id: 1,
                    from: 0,
                    to: 0,
                    row: false,
                    ty: StyleUpdateType {
                        set_num_fmt: Some("0.00".to_string()),
                        ..Default::default()
                    },
                }),
                EditPayload::BlockLineNameFieldUpdate(BlockLineNameFieldUpdate {
                    sheet_idx,
                    block_id: 1,
                    line: 0,
                    row: false,
                    field_id: "field_1_1762435654448".to_string(),
                    name: Some("Customer Status".to_string()),
                    diy_render: Some(false),
                }),
            ],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.version > 0);
    }

    #[test]
    fn set_wrap_test() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![EditPayload::CellStyleUpdate(CellStyleUpdate {
                sheet_idx,
                row: 0,
                col: 0,
                ty: StyleUpdateType {
                    set_alignment: Some(Alignment {
                        horizontal: Some(HorizontalAlignment::General),
                        vertical: Some(VerticalAlignment::Top),
                        wrap_text: Some(true),
                    }),
                    ..Default::default()
                },
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));
        assert!(result.version > 0);
        let cell_id = wb
            .status
            .navigator
            .fetch_cell_id(&wb.get_sheet_id_by_idx(sheet_idx).unwrap(), 0, 0)
            .unwrap();
        let cell = wb
            .status
            .container
            .get_cell(wb.get_sheet_id_by_idx(sheet_idx).unwrap(), &cell_id)
            .unwrap();
        let style_id = cell.style;
        let style = wb.status.style_manager.get_style(style_id);
        assert!(style.alignment.unwrap().wrap_text.unwrap());
    }

    #[test]
    fn test_temp_status() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let action = PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx,
                row: 0,
                col: 0,
                content: String::from("1"),
            })],
            undoable: true,
            init: false,
        };

        // Before temp action: cell should be empty
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();
        let cell_id = wb.status.navigator.fetch_cell_id(&sheet_id, 0, 0).unwrap();
        let cell_before = wb.status.container.get_cell(sheet_id, &cell_id);
        assert!(cell_before.is_none());

        let result = wb.handle_action_in_temp_status(action);
        assert!(result.value_changed.len() == 1);
        assert!(wb.is_in_temp_mode());

        // After temp action: self.status reflects temp state
        let cell_id = wb.status.navigator.fetch_cell_id(&sheet_id, 0, 0).unwrap();
        let cell = wb.status.container.get_cell(sheet_id, &cell_id).unwrap();
        assert!(matches!(cell.value, CellValue::Number(1.0)));

        // Undo within temp branch: back to fork state (cell gone)
        let did_undo = wb.undo();
        assert!(did_undo);
        let cell_after_undo = wb.status.container.get_cell(sheet_id, &cell_id);
        assert!(cell_after_undo.is_none());

        // Undo again: at fork point, should stop
        let did_undo_again = wb.undo();
        assert!(!did_undo_again);

        // Redo: cell back
        let did_redo = wb.redo();
        assert!(did_redo);
        let cell_after_redo = wb.status.container.get_cell(sheet_id, &cell_id).unwrap();
        assert!(matches!(cell_after_redo.value, CellValue::Number(1.0)));

        // Commit: temp branch merged into main history
        wb.commit_temp_status();
        assert!(!wb.is_in_temp_mode());

        let cell_id = wb.status.navigator.fetch_cell_id(&sheet_id, 0, 0).unwrap();
        let cell = wb.status.container.get_cell(sheet_id, &cell_id).unwrap();
        assert!(matches!(cell.value, CellValue::Number(1.0)));
    }

    fn input_a1(content: &str, undoable: bool) -> PayloadsAction {
        PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 0,
                col: 0,
                content: String::from(content),
            })],
            undoable,
            init: false,
        }
    }

    fn a1_value(wb: &Controller) -> Option<CellValue> {
        let sheet_id = wb.get_sheet_id_by_idx(0)?;
        let cell_id = wb.status.navigator.fetch_cell_id(&sheet_id, 0, 0).ok()?;
        wb.status
            .container
            .get_cell(sheet_id, &cell_id)
            .map(|c| c.value.clone())
    }

    #[test]
    fn test_temp_undo_returns_to_fork_not_empty_workbook() {
        let mut wb = Controller::default();
        wb.handle_action(EditAction::Payloads(input_a1("5", true)));

        wb.handle_action_in_temp_status(input_a1("1", true));
        assert!(matches!(a1_value(&wb), Some(CellValue::Number(1.0))));

        assert!(wb.undo());
        assert_eq!(wb.get_all_sheet_info().len(), 1);
        assert!(matches!(a1_value(&wb), Some(CellValue::Number(5.0))));
        assert!(!wb.undo(), "undo must stop at the fork point");
    }

    #[test]
    fn test_temp_steps_stay_out_of_main_history() {
        let mut wb = Controller::default();
        wb.handle_action(EditAction::Payloads(input_a1("5", true)));
        let main_version = wb.version();

        wb.handle_action_in_temp_status(input_a1("1", true));
        wb.handle_action_in_temp_status(input_a1("2", true));
        assert_eq!(wb.version(), main_version);

        // Discarded: the main history is exactly as it was.
        wb.clean_temp_status();
        assert_eq!(wb.version(), main_version);
        assert!(matches!(a1_value(&wb), Some(CellValue::Number(5.0))));
        assert!(wb.undo());
        assert!(a1_value(&wb).is_none());

        // Committed: the whole branch is ONE main step.
        let mut wb = Controller::default();
        wb.handle_action(EditAction::Payloads(input_a1("5", true)));
        wb.handle_action_in_temp_status(input_a1("1", true));
        wb.handle_action_in_temp_status(input_a1("2", true));
        wb.commit_temp_status();
        assert_eq!(wb.version(), main_version + 1);
        assert!(wb.undo());
        assert!(matches!(a1_value(&wb), Some(CellValue::Number(5.0))));
    }

    #[test]
    fn test_temp_init_action_keeps_main_history() {
        let mut wb = Controller::default();
        wb.handle_action(EditAction::Payloads(input_a1("5", true)));
        let mut init = input_a1("1", false);
        init.init = true;
        wb.handle_action_in_temp_status(init);
        wb.clean_temp_status();
        assert!(wb.undo(), "a temp `init` must not reset the main history");
    }

    #[test]
    fn test_temp_status_accumulate() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();

        // First temp action
        let action1 = PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx,
                row: 0,
                col: 0,
                content: String::from("1"),
            })],
            undoable: true,
            init: false,
        };
        wb.handle_action_in_temp_status(action1);
        assert!(wb.is_in_temp_mode());

        // Second temp action on same branch
        let action2 = PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx,
                row: 1,
                col: 0,
                content: String::from("2"),
            })],
            undoable: true,
            init: false,
        };
        wb.handle_action_in_temp_status(action2);
        assert!(wb.is_in_temp_mode());

        // Both cells should be set
        let cell_id0 = wb.status.navigator.fetch_cell_id(&sheet_id, 0, 0).unwrap();
        let cell_id1 = wb.status.navigator.fetch_cell_id(&sheet_id, 1, 0).unwrap();
        let cell0 = wb.status.container.get_cell(sheet_id, &cell_id0).unwrap();
        let cell1 = wb.status.container.get_cell(sheet_id, &cell_id1).unwrap();
        assert!(matches!(cell0.value, CellValue::Number(1.0)));
        assert!(matches!(cell1.value, CellValue::Number(2.0)));

        // Undo second action
        wb.undo();
        let cell1_gone = wb.status.container.get_cell(sheet_id, &cell_id1);
        assert!(cell1_gone.is_none());
        let cell0_still = wb.status.container.get_cell(sheet_id, &cell_id0).unwrap();
        assert!(matches!(cell0_still.value, CellValue::Number(1.0)));

        // Undo first action
        wb.undo();
        let cell0_gone = wb.status.container.get_cell(sheet_id, &cell_id0);
        assert!(cell0_gone.is_none());

        // At fork point, undo should stop
        assert!(!wb.undo());

        // Clean: restore fork state
        wb.redo(); // restore action1 to test clean
        wb.redo(); // restore action2
        wb.clean_temp_status();
        assert!(!wb.is_in_temp_mode());
        let cell0_cleaned = wb.status.container.get_cell(sheet_id, &cell_id0);
        assert!(cell0_cleaned.is_none());
    }

    #[test]
    fn test_non_temp_write_is_refused_while_branch_open() {
        let mut wb = Controller::default();
        wb.handle_action_in_temp_status(input_a1("1", true));
        assert!(wb.is_in_temp_mode());

        // The committed write is refused, not applied, and the branch — with
        // everything on it — survives. It used to discard the branch silently.
        let effect = wb.handle_action(EditAction::Payloads(input_a1("2", true)));
        assert!(matches!(effect.status, StatusCode::Err(_)));
        assert_eq!(
            effect.error_message.as_deref(),
            Some(TEMP_MODE_OPEN_REFUSAL)
        );
        assert!(wb.is_in_temp_mode());
        assert_eq!(wb.temp_steps().len(), 1);
        assert!(matches!(a1_value(&wb), Some(CellValue::Number(1.0))));

        // Once the branch is closed, the same write goes through.
        wb.clean_temp_status();
        let effect = wb.handle_action(EditAction::Payloads(input_a1("2", true)));
        assert!(matches!(effect.status, StatusCode::Ok(_)));
        assert!(matches!(a1_value(&wb), Some(CellValue::Number(2.0))));
    }

    fn input_at(row: usize, content: &str) -> PayloadsAction {
        PayloadsAction {
            payloads: vec![EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row,
                col: 0,
                content: String::from(content),
            })],
            undoable: true,
            init: false,
        }
    }

    fn value_at(wb: &Controller, row: usize) -> Option<CellValue> {
        let sheet_id = wb.get_sheet_id_by_idx(0)?;
        let cell_id = wb.status.navigator.fetch_cell_id(&sheet_id, row, 0).ok()?;
        wb.status
            .container
            .get_cell(sheet_id, &cell_id)
            .map(|c| c.value.clone())
    }

    fn meta(author: &str, label: &str) -> StepMeta {
        StepMeta {
            author: Some(author.to_string()),
            label: Some(label.to_string()),
        }
    }

    #[test]
    fn test_temp_steps_record_author_label_and_follow_undo() {
        let mut wb = Controller::default();
        wb.handle_action_in_temp_status_with(input_at(0, "1"), meta("user", "a"));
        wb.handle_action_in_temp_status_with(input_at(1, "2"), meta("ai", "b"));
        let steps = wb.temp_steps();
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].meta.author.as_deref(), Some("user"));
        assert_eq!(steps[1].meta.label.as_deref(), Some("b"));

        // Undo moves the last step out of the live list; redo brings it back.
        assert!(wb.undo());
        assert_eq!(wb.temp_steps().len(), 1);
        assert!(wb.redo());
        assert_eq!(wb.temp_steps().len(), 2);
        assert_eq!(wb.temp_steps()[1].meta.author.as_deref(), Some("ai"));

        // A new step after an undo drops the redo branch.
        assert!(wb.undo());
        wb.handle_action_in_temp_status_with(input_at(2, "3"), meta("craft:x", "c"));
        assert_eq!(wb.temp_steps().len(), 2);
        assert!(!wb.redo());
    }

    #[test]
    fn test_commit_after_branch_undo_records_only_live_steps() {
        let mut wb = Controller::default();
        let main_version = wb.version();
        wb.handle_action_in_temp_status(input_at(0, "1"));
        wb.handle_action_in_temp_status(input_at(1, "2"));
        assert!(wb.undo());
        wb.commit_temp_status();

        assert_eq!(wb.version(), main_version + 1);
        assert!(matches!(value_at(&wb, 0), Some(CellValue::Number(1.0))));
        assert!(value_at(&wb, 1).is_none());
        // The undone step's payload used to ride along in the merged log.
        let sheet_id = wb.get_sheet_id_by_idx(0).unwrap();
        let diff = wb
            .version_manager
            .current_diffs
            .get(&sheet_id)
            .expect("the committed step's diff");
        assert_eq!(diff.data.len(), 1, "only the live step is recorded");
    }

    #[test]
    fn test_commit_with_every_step_undone_records_nothing() {
        let mut wb = Controller::default();
        let main_version = wb.version();
        wb.handle_action_in_temp_status(input_at(0, "1"));
        assert!(wb.undo());
        wb.commit_temp_status();
        assert!(!wb.is_in_temp_mode());
        assert_eq!(wb.version(), main_version);
    }

    #[test]
    fn test_rollback_keeps_a_prefix() {
        let mut wb = Controller::default();
        wb.handle_action(EditAction::Payloads(input_at(0, "5")));
        wb.handle_action_in_temp_status(input_at(0, "1"));
        wb.handle_action_in_temp_status(input_at(1, "2"));
        wb.handle_action_in_temp_status(input_at(2, "3"));

        // Keeping everything (or more) changes nothing.
        assert!(!wb.rollback_temp_status(3));
        assert!(!wb.rollback_temp_status(9));

        assert!(wb.rollback_temp_status(1));
        assert!(wb.is_in_temp_mode());
        assert_eq!(wb.temp_steps().len(), 1);
        assert!(matches!(value_at(&wb, 0), Some(CellValue::Number(1.0))));
        assert!(value_at(&wb, 1).is_none());
        assert!(value_at(&wb, 2).is_none());

        // Dropped steps are gone, not on the redo stack…
        assert!(!wb.redo());
        // …and undo walks back through exactly what was kept.
        assert!(wb.undo());
        assert!(matches!(value_at(&wb, 0), Some(CellValue::Number(5.0))));
        assert!(!wb.undo());
        assert!(wb.redo());

        // Committing the kept prefix is one main step.
        let main_version = wb.version();
        wb.commit_temp_status();
        assert_eq!(wb.version(), main_version + 1);
        assert!(matches!(value_at(&wb, 0), Some(CellValue::Number(1.0))));
    }

    #[test]
    fn test_rollback_to_zero_discards() {
        let mut wb = Controller::default();
        wb.handle_action(EditAction::Payloads(input_at(0, "5")));
        wb.handle_action_in_temp_status(input_at(0, "1"));
        assert!(wb.rollback_temp_status(0));
        assert!(!wb.is_in_temp_mode());
        assert!(matches!(value_at(&wb, 0), Some(CellValue::Number(5.0))));
        assert!(!wb.rollback_temp_status(0), "no branch: nothing to do");
    }

    #[test]
    fn test_rollback_past_branch_history_cap() {
        // The branch's own undo history keeps 50 snapshots; a rollback must
        // still land on a step older than that.
        let mut wb = Controller::default();
        for i in 0..60 {
            wb.handle_action_in_temp_status(input_at(0, &i.to_string()));
        }
        assert!(wb.rollback_temp_status(2));
        assert!(matches!(value_at(&wb, 0), Some(CellValue::Number(1.0))));
        assert!(wb.undo());
        assert!(matches!(value_at(&wb, 0), Some(CellValue::Number(0.0))));
    }

    #[test]
    fn test_save_writes_the_fork_while_branch_open() {
        let mut wb = Controller::default();
        wb.handle_action(EditAction::Payloads(input_at(0, "5")));
        wb.handle_action_in_temp_status(input_at(0, "1"));

        let saved = wb.save().expect("save");
        let reopened = Controller::from_file(String::from("x"), &saved).expect("load");
        assert!(matches!(
            value_at(&reopened, 0),
            Some(CellValue::Number(5.0))
        ));
        // Saving does not touch the branch.
        assert!(wb.is_in_temp_mode());
        assert!(matches!(value_at(&wb, 0), Some(CellValue::Number(1.0))));
    }

    #[test]
    fn insert_rows_action_effect() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();

        let action = PayloadsAction {
            payloads: vec![EditPayload::InsertRows(InsertRows {
                sheet_idx,
                start: 2,
                count: 3,
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));

        assert_eq!(result.row_inserted.len(), 3);
        assert!(result.row_inserted.iter().all(|r| r.sheet_id == sheet_id));
        assert!(result.row_removed.is_empty());
        assert!(result.col_inserted.is_empty());
        assert!(result.col_removed.is_empty());
    }

    #[test]
    fn delete_rows_action_effect() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();

        let action = PayloadsAction {
            payloads: vec![EditPayload::DeleteRows(DeleteRows {
                sheet_idx,
                start: 1,
                count: 2,
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));

        assert_eq!(result.row_removed.len(), 2);
        assert!(result.row_removed.iter().all(|r| r.sheet_id == sheet_id));
        assert!(result.row_inserted.is_empty());
        assert!(result.col_inserted.is_empty());
        assert!(result.col_removed.is_empty());
    }

    #[test]
    fn insert_cols_action_effect() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();

        let action = PayloadsAction {
            payloads: vec![EditPayload::InsertCols(InsertCols {
                sheet_idx,
                start: 0,
                count: 2,
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));

        assert_eq!(result.col_inserted.len(), 2);
        assert!(result.col_inserted.iter().all(|c| c.sheet_id == sheet_id));
        assert!(result.col_removed.is_empty());
        assert!(result.row_inserted.is_empty());
        assert!(result.row_removed.is_empty());
    }

    #[test]
    fn delete_cols_action_effect() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();

        let action = PayloadsAction {
            payloads: vec![EditPayload::DeleteCols(DeleteCols {
                sheet_idx,
                start: 0,
                count: 1,
            })],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));

        assert_eq!(result.col_removed.len(), 1);
        assert!(result.col_removed.iter().all(|c| c.sheet_id == sheet_id));
        assert!(result.col_inserted.is_empty());
        assert!(result.row_inserted.is_empty());
        assert!(result.row_removed.is_empty());
    }

    #[test]
    fn mixed_insert_delete_action_effect() {
        let mut wb = Controller::default();
        let sheet_idx = 0;
        let sheet_id = wb.get_sheet_id_by_idx(sheet_idx).unwrap();

        // Insert 2 rows then delete 1 col in a single action
        let action = PayloadsAction {
            payloads: vec![
                EditPayload::InsertRows(InsertRows {
                    sheet_idx,
                    start: 0,
                    count: 2,
                }),
                EditPayload::DeleteCols(DeleteCols {
                    sheet_idx,
                    start: 0,
                    count: 1,
                }),
            ],
            undoable: true,
            init: false,
        };
        let result = wb.handle_action(EditAction::Payloads(action));

        assert_eq!(result.row_inserted.len(), 2);
        assert_eq!(result.col_removed.len(), 1);
        assert!(result.row_inserted.iter().all(|r| r.sheet_id == sheet_id));
        assert!(result.col_removed.iter().all(|c| c.sheet_id == sheet_id));
        assert!(result.row_removed.is_empty());
        assert!(result.col_inserted.is_empty());
    }

    /// Reproduces the user-reported flow: create a block + bind a schema,
    /// save to .xlsx bytes, load back, verify both block geometry and
    /// schema survive the round-trip.
    #[test]
    fn save_load_block_and_schema_round_trip() {
        let mut wb = Controller::default();

        // Create a 3x3 block on sheet 0.
        let action = PayloadsAction {
            payloads: vec![EditPayload::CreateBlock(CreateBlock {
                sheet_idx: 0,
                id: 1,
                master_row: 0,
                master_col: 0,
                row_cnt: 3,
                col_cnt: 3,
                owner: None,
                modify_policy: None,
                permissions: None,
                description: None,
                analyzes: None,
                pivot: None,
            })],
            undoable: true,
            init: false,
        };
        wb.handle_action(EditAction::Payloads(action));

        // Bind a row schema to the block.
        let action = PayloadsAction {
            payloads: vec![EditPayload::BindFormSchema(BindFormSchema {
                ref_name: "materials".to_string(),
                sheet_idx: 0,
                block_id: 1,
                field_from: 1,
                key_idx: 0,
                fields: vec![
                    SchemaFieldSpec::new("qty", "r1"),
                    SchemaFieldSpec::new("name", "r2"),
                ],
                row: true,
                header_idx: None,
                unique_together: None,
            })],
            undoable: true,
            init: false,
        };
        wb.handle_action(EditAction::Payloads(action));

        // Pre-save snapshot.
        let sheet_id_before = wb.status.sheet_id_manager.get_id("Sheet1").unwrap();
        let blocks_before = wb
            .status
            .navigator
            .sheet_navs
            .get(sheet_id_before)
            .expect("sheet nav present before save")
            .data
            .blocks
            .len();
        let schemas_before = wb.status.block_schema_manager.schemas.len();
        assert!(blocks_before > 0, "block should be present before save");
        assert!(schemas_before > 0, "schema should be present before save");

        // Save → bytes.
        let bytes = wb.save().expect("save should succeed");
        assert!(!bytes.is_empty(), "saved bytes should be non-empty");

        // Load → new controller.
        let restored =
            Controller::from_file("rt".to_string(), &bytes).expect("load should succeed");

        // Post-load: sheet name preserved? Look up by name.
        let sheet_id_after = restored
            .status
            .sheet_id_manager
            .get_id("Sheet1")
            .expect("Sheet1 should be present after load");
        let blocks_after = restored
            .status
            .navigator
            .sheet_navs
            .get(sheet_id_after)
            .expect("sheet nav present after load")
            .data
            .blocks
            .len();
        let schemas_after = restored.status.block_schema_manager.schemas.len();

        assert_eq!(
            blocks_after, blocks_before,
            "block count should match across save/load"
        );
        assert_eq!(
            schemas_after, schemas_before,
            "schema count should match across save/load"
        );
        assert_eq!(
            restored
                .status
                .block_schema_manager
                .refs
                .get("materials")
                .map(|(_, b)| *b),
            Some(1),
            "ref-name index should be rebuilt and point to block 1"
        );
    }

    /// Mirrors the frontend's render path AND verifies the block's
    /// `info.schema` survives — without that field, the host's
    /// BlockInterfaceComponent silently soft-skips every block (treats
    /// the missing schema as the transient craft-rebind race) and the
    /// user sees no block UI even though the geometry persisted.
    #[test]
    fn save_load_display_window_includes_block() {
        let mut wb = Controller::default();
        wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads: vec![EditPayload::CreateBlock(CreateBlock {
                sheet_idx: 0,
                id: 7,
                master_row: 1,
                master_col: 1,
                row_cnt: 4,
                col_cnt: 3,
                owner: None,
                modify_policy: None,
                permissions: None,
                description: None,
                analyzes: None,
                pivot: None,
            })],
            undoable: true,
            init: false,
        }));
        // Bind a schema so the frontend's BlockInterface would actually render.
        wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads: vec![EditPayload::BindFormSchema(BindFormSchema {
                ref_name: "scenarios".to_string(),
                sheet_idx: 0,
                block_id: 7,
                field_from: 1,
                key_idx: 0,
                fields: vec![SchemaFieldSpec::new("amount", "render-amount")],
                row: true,
                header_idx: None,
                unique_together: None,
            })],
            undoable: true,
            init: false,
        }));

        let bytes = wb.save().expect("save");

        // The host renders via `Workbook::get_sheet_by_idx(...)` →
        // `get_display_window` (the same path WASM exposes to the worker
        // RPC). Round-trip through the public Workbook API to mirror that.
        let workbook = crate::Workbook::from_file(&bytes, "rt".to_string()).expect("load");
        let ws = workbook.get_sheet_by_idx(0).expect("sheet 0 worksheet");
        let window = ws.get_display_window(0, 0, 20, 20).expect("display window");
        let block_ids: Vec<_> = window.blocks.iter().map(|b| b.info.block_id).collect();
        assert!(
            block_ids.contains(&7),
            "loaded block id=7 should appear in display window, got {:?}",
            block_ids
        );

        // The host's BlockInterfaceComponent reads `info.schema`. If this
        // is None after load, the soft-skip drops the block from the UI
        // and the user sees nothing where the block should be.
        let block_with_schema = window
            .blocks
            .iter()
            .find(|b| b.info.block_id == 7)
            .expect("block 7 should be in display window");
        assert!(
            block_with_schema.info.schema.is_some(),
            "loaded block's info.schema should be populated after load — got None, which would \
             cause the host's soft-skip to hide the block in the UI"
        );
    }
}
