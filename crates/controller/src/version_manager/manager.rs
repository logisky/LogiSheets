use std::collections::VecDeque;

#[derive(Debug, Default)]
pub struct VersionManagerHelper<S: Clone, const SIZE: usize> {
    pub(crate) version: u32,
    /// Monotonic counter bumped on EVERY committed write (undoable or not),
    /// unlike `version` which tracks only the undo history. Used as a cheap
    /// optimistic-concurrency token: a reader snapshots it, and if it has
    /// advanced by write time the reader knows the state changed underneath it.
    pub(crate) revision: u32,
    pub(crate) undo_stack: VecDeque<S>,
    pub(crate) redo_stack: VecDeque<S>,
    pub(crate) current_status: S,
}

impl<S: Clone, const SIZE: usize> VersionManagerHelper<S, SIZE> {
    pub fn version(&self) -> u32 {
        self.version
    }

    /// The current revision — a monotonic count of committed writes.
    pub fn revision(&self) -> u32 {
        self.revision
    }

    /// Bump the revision. Call once per committed mutation of the workbook.
    pub fn bump_revision(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }

    pub fn set_init_status(&mut self, current: S) {
        self.undo_stack.clear();
        self.redo_stack.clear();
        self.current_status = current;
    }

    /// Drop what could be redone: a write that is no undo step of its own
    /// still replaces the future undo had kept.
    pub fn clear_redo(&mut self) {
        self.redo_stack.clear();
    }

    pub fn add_status(&mut self, current: S) {
        self.redo_stack.clear();

        if self.undo_stack.len() >= SIZE {
            self.undo_stack.pop_front();
        }

        let previous = std::mem::replace(&mut self.current_status, current);
        self.undo_stack.push_back(previous);
    }

    pub fn undo(&mut self) -> Option<S> {
        let status = self.undo_stack.pop_back()?;
        let undone = std::mem::replace(&mut self.current_status, status);
        self.redo_stack.push_back(undone);
        Some(self.current_status.clone())
    }

    pub fn redo(&mut self) -> Option<S> {
        let status = self.redo_stack.pop_back()?;
        let redone = std::mem::replace(&mut self.current_status, status);
        self.undo_stack.push_back(redone);
        Some(self.current_status.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::VersionManagerHelper;

    pub type VersionManagerHelperTest = VersionManagerHelper<u16, 3>;

    #[test]
    fn test_undo_redo() {
        let mut manager = VersionManagerHelperTest::default();
        manager.add_status(1);
        manager.add_status(2);
        manager.undo();
        assert_eq!(manager.current_status, 1);
        manager.redo();
        assert_eq!(manager.current_status, 2);
        // Nothing to redo, should remain current status
        manager.redo();
        assert_eq!(manager.current_status, 2);
    }

    #[test]
    fn test_set_init_status() {
        let mut manager = VersionManagerHelperTest::default();
        manager.set_init_status(4);
        manager.undo();
        assert_eq!(manager.current_status, 4);
        manager.redo();
        assert_eq!(manager.current_status, 4);
        manager.add_status(12);
        manager.undo();
        assert_eq!(manager.current_status, 4);
        manager.redo();
        assert_eq!(manager.current_status, 12);
        manager.undo();
        manager.undo();
        manager.undo();
        manager.undo();
        manager.undo();
        assert_eq!(manager.current_status, 4);
        manager.redo();
        assert_eq!(manager.current_status, 12);
    }

    #[test]
    fn test_exceed_limit_history_size() {
        let mut manager = VersionManagerHelperTest::default();
        manager.add_status(1);
        manager.add_status(2);
        manager.add_status(3);
        manager.add_status(4);
        manager.add_status(5);
        manager.undo();
        manager.undo();
        manager.undo();
        manager.undo();
        manager.undo();
        manager.undo();
        manager.undo();
        manager.undo();
        assert_eq!(manager.current_status, 2);
    }
}
