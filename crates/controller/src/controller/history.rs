//! The workbook's history: every transaction, recorded as it ran, so it can be
//! browsed — who did what, where, and how the workbook looked after it.
//!
//! One kind of record, [`Step`], serves both the main history and the temp
//! branch under review. A temp branch, once committed, joins the main history
//! as ONE step (one undo reverts it) that keeps the branch's steps as its
//! `children`.
//!
//! Undo itself still runs on `VersionManager`; [`History`] moves in lockstep
//! with it. Every record is written at execution time and costs what the
//! transaction changed: nothing here ever walks a sheet.

use std::collections::{HashMap, HashSet};

use logisheets_base::{BlockId, CellId, SheetId};

use super::cell_input::{self, BlockHeld, StepCells};
use super::cell_set::CellSet;
use super::status::Status;
use super::step_props::PropKey;
use super::{LineEvent, StepMeta};
use crate::edit_action::EditPayload;
use crate::navigator::BlockEvent;
use crate::version_manager::HISTORY_SIZE;

/// A step's stable id. Indices shift as old steps fall off the front of the
/// history; ids never do. They start at 1: [`BASE_STEP`] names the state
/// before the oldest step still kept.
pub type StepId = u32;

/// The state before the oldest step the history still holds.
pub const BASE_STEP: StepId = 0;

/// One transaction, as the history and the review show it.
#[derive(Debug, Clone)]
pub struct Step {
    pub id: StepId,
    pub meta: StepMeta,
    /// The reviewer's note on a pending step — what to change, or why it is
    /// being sent back. Not the writer's (that is `meta`), and not an edit:
    /// setting it moves no undo stack. Saved with the review, so the agent
    /// that proposed the step reads it in the next round.
    pub feedback: Option<String>,
    /// Whether undo stops here. A non-undoable write (a game's move) is
    /// recorded too, so the history shows it, but undo passes over it: it
    /// goes back and forth with the undoable step before it.
    pub undoable: bool,
    /// How many transactions this record stands for: consecutive non-undoable
    /// writes by the same author fold into one, so a game's moves do not
    /// flood the list.
    pub merged: u32,
    /// Kept for temp steps only, which a commit merges into one main-history
    /// transaction. Empty on main-history steps.
    pub payloads: Vec<EditPayload>,
    /// Every cell whose value changed, recalculated dependents included.
    pub updated_cells: CellSet,
    pub style_updated: CellSet,
    /// `updated_cells` judged against `status_before`: which were written,
    /// how many only recalculated. Kept current as the step's state moves (an
    /// amend, an async result), so readers never re-judge.
    pub cells: StepCells,
    /// The rows and columns this step inserted or removed, written when it
    /// ran and never changed after (see [`LineEvent`]).
    pub lines: Vec<LineEvent>,
    /// The blocks this step created, removed or moved.
    pub blocks: Vec<BlockEvent>,
    /// For each block this step removed, what it held just before.
    pub held: HashMap<(SheetId, BlockId), BlockHeld>,
    /// The sheets, merges, sizes and block settings this step touched, in
    /// order (see `step_props`).
    pub props: Vec<PropKey>,
    /// The state the step began from. Usually the previous step's
    /// `status_after`, but derived bookkeeping that is no step of its own can
    /// land in between. `Status` is persistent: a snapshot per step costs
    /// what the step changed.
    pub status_before: Status,
    pub status_after: Status,
    /// For a committed temp branch: its steps, oldest first. Their records
    /// are concatenated into this step's own, so the step reads as the branch
    /// did when it was committed; the children are there to be browsed.
    pub children: Vec<Step>,
}

impl Step {
    /// Fold a later step into this one, as if both had run as one: records
    /// appended (they are append-only, so order is all that matters), state
    /// moved to the later one's, cells judged again.
    pub fn absorb(&mut self, later: Step) {
        self.payloads.extend(later.payloads);
        self.cells.judge_again(
            &self.status_before,
            &later.status_after,
            &later.updated_cells,
        );
        self.updated_cells
            .extend(later.updated_cells.iter().copied());
        self.style_updated
            .extend(later.style_updated.iter().copied());
        self.lines.extend(later.lines);
        self.blocks.extend(later.blocks);
        self.held.extend(later.held);
        self.props.extend(later.props);
        self.status_after = later.status_after;
        self.merged += later.merged;
        if later.meta.at.is_some() {
            self.meta.at = later.meta.at;
        }
    }

    /// The state moved on without a step of its own (an amend, an async
    /// result, derived bookkeeping): carry it, and the cells it changed.
    pub fn touch(&mut self, status: Status, cells: impl IntoIterator<Item = (SheetId, CellId)>) {
        let cells: HashSet<(SheetId, CellId)> = cells.into_iter().collect();
        self.cells.judge_again(&self.status_before, &status, &cells);
        self.updated_cells.extend(cells);
        self.status_after = status;
    }

    pub fn rejudge(&mut self) {
        self.cells = cell_input::StepCells::judge(
            &self.status_before,
            &self.status_after,
            &self.updated_cells,
        );
    }

    /// A committed temp branch as one step: the branch's records end to
    /// end, judged against the fork.
    pub fn group(id: StepId, mut meta: StepMeta, children: Vec<Step>, fork: Status) -> Step {
        if meta.author.is_none() {
            let mut authors = children.iter().map(|c| &c.meta.author);
            if let Some(first) = authors.next() {
                if authors.all(|a| a == first) {
                    meta.author = first.clone();
                }
            }
        }
        if meta.at.is_none() {
            meta.at = children.iter().rev().find_map(|c| c.meta.at);
        }
        let status_after = children
            .last()
            .map(|c| c.status_after.clone())
            .unwrap_or_else(|| fork.clone());
        let mut group = Step {
            id,
            meta,
            undoable: true,
            merged: 1,
            payloads: vec![],
            updated_cells: CellSet::default(),
            style_updated: CellSet::default(),
            cells: StepCells::default(),
            lines: vec![],
            blocks: vec![],
            held: HashMap::new(),
            props: vec![],
            status_before: fork,
            status_after,
            children: vec![],
            feedback: None,
        };
        group.updated_cells = children
            .iter()
            .flat_map(|c| c.updated_cells.iter())
            .collect();
        group.style_updated = children
            .iter()
            .flat_map(|c| c.style_updated.iter())
            .collect();
        for c in &children {
            group.lines.extend(c.lines.iter().cloned());
            group.blocks.extend(c.blocks.iter().cloned());
            group
                .held
                .extend(c.held.iter().map(|(k, v)| (*k, v.clone())));
            group.props.extend(c.props.iter().copied());
        }
        group.rejudge();
        // The merged payloads went to the main undo history; the children
        // only need to be browsed.
        group.children = children
            .into_iter()
            .map(|mut c| {
                c.payloads = vec![];
                c
            })
            .collect();
        group
    }
}

/// The main history: the steps undo can reach, plus those undone and not yet
/// replaced, oldest first. `steps[..cursor]` are in effect; the rest can be
/// redone.
///
/// Kept in lockstep with `VersionManager`, which still does the undoing: it
/// holds `HISTORY_SIZE` undoable steps, and so does this.
#[derive(Debug, Clone, Default)]
pub struct History {
    /// The state before `steps[0]` — the earliest the history can show.
    pub base: Status,
    pub steps: Vec<Step>,
    pub cursor: usize,
}

impl History {
    /// Forget everything; `status` becomes the base.
    pub fn reset(&mut self, status: Status) {
        self.base = status;
        self.steps.clear();
        self.cursor = 0;
    }

    /// The state the history says is current.
    pub fn current(&self) -> &Status {
        match self.cursor {
            0 => &self.base,
            n => &self.steps[n - 1].status_after,
        }
    }

    /// Record a new step after the cursor, dropping whatever had been undone.
    /// Returns whether undone steps were dropped. A non-undoable step by the
    /// same author, with the same name, as a non-undoable step just before
    /// it folds into that one.
    pub fn record(&mut self, step: Step) -> bool {
        let dropped = self.cursor < self.steps.len();
        self.steps.truncate(self.cursor);
        match self.steps.last_mut() {
            Some(last)
                if !last.undoable
                    && !step.undoable
                    && last.children.is_empty()
                    && last.meta.author == step.meta.author
                    && last.meta.label == step.meta.label =>
            {
                last.absorb(step)
            }
            _ => self.steps.push(step),
        }
        self.cursor = self.steps.len();
        self.cap();
        dropped
    }

    /// The state moved without a step of its own: it belongs to the step at
    /// the cursor (or the base).
    pub fn touch(&mut self, status: Status, cells: impl IntoIterator<Item = (SheetId, CellId)>) {
        match self.cursor {
            0 => self.base = status,
            n => self.steps[n - 1].touch(status, cells),
        }
    }

    /// Mirror one undo: the last undoable step in effect, and the
    /// non-undoable ones after it, are no longer in effect.
    pub fn undo(&mut self) {
        let mut c = self.cursor;
        while c > 0 && !self.steps[c - 1].undoable {
            c -= 1;
        }
        if c > 0 {
            self.cursor = c - 1;
        }
    }

    /// Mirror one redo: the next undoable step, and the non-undoable ones that
    /// followed it, are back in effect.
    pub fn redo(&mut self) {
        if self.cursor >= self.steps.len() {
            return;
        }
        self.cursor += 1;
        while self.cursor < self.steps.len() && !self.steps[self.cursor].undoable {
            self.cursor += 1;
        }
    }

    /// Keep `HISTORY_SIZE` undoable steps in effect, like the undo stack:
    /// past that, the oldest goes, with the non-undoable steps up to the next
    /// undoable one.
    fn cap(&mut self) {
        let undoable = self.steps[..self.cursor]
            .iter()
            .filter(|s| s.undoable)
            .count();
        if undoable <= HISTORY_SIZE {
            return;
        }
        let Some(first) = self.steps.iter().position(|s| s.undoable) else {
            return;
        };
        let mut end = first + 1;
        while end < self.steps.len() && !self.steps[end].undoable {
            end += 1;
        }
        self.base = match self.steps.get(end) {
            Some(s) => s.status_before.clone(),
            None => self.steps[end - 1].status_after.clone(),
        };
        self.steps.drain(..end);
        self.cursor -= end;
    }

    /// Where a step is: its index among the top-level steps, or the group
    /// and its index among that group's children.
    pub fn locate(&self, id: StepId) -> Option<Located> {
        for (i, s) in self.steps.iter().enumerate() {
            if s.id == id {
                return Some(Located::Top(i));
            }
            if let Some(j) = s.children.iter().position(|c| c.id == id) {
                return Some(Located::Child(i, j));
            }
        }
        None
    }

    pub fn get(&self, at: Located) -> &Step {
        match at {
            Located::Top(i) => &self.steps[i],
            Located::Child(i, j) => &self.steps[i].children[j],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Located {
    Top(usize),
    Child(usize, usize),
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(id: StepId, undoable: bool, author: &str) -> Step {
        Step {
            id,
            meta: StepMeta {
                author: Some(author.to_string()),
                ..Default::default()
            },
            undoable,
            merged: 1,
            payloads: vec![],
            updated_cells: CellSet::default(),
            style_updated: CellSet::default(),
            cells: StepCells::default(),
            lines: vec![],
            blocks: vec![],
            held: HashMap::new(),
            props: vec![],
            status_before: Status::default(),
            status_after: Status::default(),
            children: vec![],
            feedback: None,
        }
    }

    fn ids(h: &History) -> Vec<StepId> {
        h.steps.iter().map(|s| s.id).collect()
    }

    #[test]
    fn undo_takes_the_trailing_non_undoable_steps_with_it() {
        let mut h = History::default();
        h.record(step(1, true, "user"));
        h.record(step(2, false, "craft:a"));
        h.record(step(3, true, "user"));
        h.record(step(4, false, "craft:a"));
        assert_eq!(ids(&h), vec![1, 2, 3, 4]);
        h.undo();
        assert_eq!(h.cursor, 2);
        h.undo();
        assert_eq!(h.cursor, 0);
        h.undo();
        assert_eq!(h.cursor, 0);
        h.redo();
        assert_eq!(h.cursor, 2);
        h.redo();
        assert_eq!(h.cursor, 4);
    }

    #[test]
    fn a_new_step_drops_what_was_undone() {
        let mut h = History::default();
        h.record(step(1, true, "user"));
        h.record(step(2, true, "user"));
        h.undo();
        assert!(h.record(step(3, true, "user")));
        assert_eq!(ids(&h), vec![1, 3]);
        assert_eq!(h.cursor, 2);
    }

    #[test]
    fn consecutive_non_undoable_writes_by_one_author_fold() {
        let mut h = History::default();
        h.record(step(1, false, "craft:a"));
        h.record(step(2, false, "craft:a"));
        h.record(step(3, false, "craft:b"));
        assert_eq!(ids(&h), vec![1, 3]);
        assert_eq!(h.steps[0].merged, 2);
    }

    #[test]
    fn the_oldest_undoable_step_falls_off_with_its_followers() {
        let mut h = History::default();
        let mut id = 1;
        h.record(step(id, true, "user"));
        id += 1;
        h.record(step(id, false, "craft:a"));
        for _ in 0..HISTORY_SIZE {
            id += 1;
            h.record(step(id, true, "user"));
        }
        assert_eq!(h.steps.len(), HISTORY_SIZE);
        assert_eq!(h.steps[0].id, 3);
        assert_eq!(h.cursor, HISTORY_SIZE);
        assert!(h.locate(2).is_none());
        assert_eq!(h.locate(3), Some(Located::Top(0)));
    }
}
