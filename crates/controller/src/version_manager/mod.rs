mod manager;

use manager::VersionManagerHelper;

use crate::controller::status::Status;

/// How many undoable steps undo can reach. The history keeps as many.
pub(crate) const HISTORY_SIZE: usize = 100;
/// VersionManager keeps the states undo and redo move between. What each
/// step changed is the history's to record (`controller::history`), once.
pub type VersionManager = VersionManagerHelper<Status, HISTORY_SIZE>;

impl VersionManager {
    pub fn record(&mut self, status: Status) {
        self.add_status(status);
        self.version += 1;
    }

    /// Fold `status` into the most recent step instead of adding one: the
    /// current snapshot is replaced. Neither stack moves and `version` stays
    /// put, so undo goes back past both changes at once and redo restores
    /// both. Used for follow-up layout (row heights, column widths) measured
    /// after the step it fits. With no step recorded yet it amends the
    /// baseline.
    pub fn amend(&mut self, status: Status) {
        self.current_status = status;
    }
}
