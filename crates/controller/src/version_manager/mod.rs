pub mod ctx;
pub mod diff;
mod manager;

use std::collections::HashSet;

use logisheets_base::{CellId, SheetId};
use manager::VersionManagerHelper;

use crate::{controller::status::Status, edit_action::PayloadsAction};

use self::diff::{SheetDiff, convert_payloads_to_sheet_diff};

/// How many undoable steps undo can reach. The history keeps as many.
pub(crate) const HISTORY_SIZE: usize = 100;
/// VersionManager records the history of a workbook and the payloads. It can help
/// users find out the minimal updates at a certain version.
pub type VersionManager = VersionManagerHelper<Status, SheetDiff, HISTORY_SIZE>;

impl VersionManager {
    pub fn record(
        &mut self,
        mut status: Status,
        processes: PayloadsAction,
        updated_cells: HashSet<(SheetId, CellId)>,
    ) {
        let diffs = convert_payloads_to_sheet_diff(&mut status, processes, updated_cells);
        self.add_status(status, diffs);
        self.version += 1;
    }

    /// Fold `status` into the most recent step instead of adding one: the
    /// current snapshot is replaced and `processes`' diffs join that step's.
    /// Neither stack moves and `version` stays put, so undo goes back past
    /// both changes at once and redo restores both. Used for follow-up
    /// layout (row heights, column widths) measured after the step it fits.
    /// With no step recorded yet it amends the baseline.
    pub fn amend(
        &mut self,
        mut status: Status,
        processes: PayloadsAction,
        updated_cells: HashSet<(SheetId, CellId)>,
    ) {
        let diffs = convert_payloads_to_sheet_diff(&mut status, processes, updated_cells);
        for (sheet_id, diff) in diffs {
            let current = self.current_diffs.entry(sheet_id).or_default();
            diff.data.into_iter().for_each(|d| current.insert_diff(d));
        }
        self.current_status = status;
    }
}
