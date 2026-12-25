//! Keeping the ranges inside a block right when its lines change.
//!
//! A block range is held by the ids of its corner cells, and a block's rows
//! and columns come, go and trade places under those ids. Left alone, a corner
//! that was deleted takes the whole reference with it, and a sort can put the
//! last corner above the first.

use std::collections::HashMap;
use std::hash::Hash;

use logisheets_base::{BlockCellId, BlockId, BlockRange, RangeId, SheetId};

use super::RangeManager;
use crate::navigator::BlockPlace;

/// What happened to a block's lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineChange {
    /// Lines were added or removed. A range keeps the lines it covered that
    /// are still there; one that covered a whole column still does.
    Edited,
    /// The block was given another size, by lines at its end. As `Edited`,
    /// except that a range reaching into what was cut off is lost (`#REF!`)
    /// rather than shortened.
    Resized,
    /// The same lines in another order. A range of several cells keeps its
    /// PLACE, as when sorting in Excel: `SUM(B2:B4)` over the sorted rows is
    /// still their sum. A single cell is followed to where it went.
    Reordered,
}

#[derive(Debug, Default)]
pub struct AffectedRanges {
    pub dirty: Vec<RangeId>,
    pub removed: Vec<RangeId>,
}

/// Bring every range on `block` from the lines of `before` to those of `after`.
pub fn follow_block_lines(
    manager: &mut RangeManager,
    sheet: SheetId,
    block: BlockId,
    before: &BlockPlace,
    after: &BlockPlace,
    change: LineChange,
) -> AffectedRanges {
    let manager = manager.get_sheet_range_manager(&sheet);
    let old_rows = Lines::new(before.rows.iter().copied());
    let old_cols = Lines::new(before.cols.iter().copied());
    let new_rows = Lines::new(after.rows.iter().copied());
    let new_cols = Lines::new(after.cols.iter().copied());

    let mut result = AffectedRanges::default();
    let mut moved: Vec<(RangeId, BlockRange)> = Vec::new();
    for (id, range) in manager.id_to_block_range.iter() {
        let (start, end) = match range {
            BlockRange::Single(c) => (c, c),
            BlockRange::AddrRange(s, e) => (s, e),
        };
        if start.block_id != block || end.block_id != block {
            continue;
        }
        if range.is_single() {
            if !new_rows.has(&start.row) || !new_cols.has(&start.col) {
                result.removed.push(*id);
            }
            continue;
        }
        let corners = match change {
            LineChange::Reordered => old_rows
                .same_place(&new_rows, start.row, end.row)
                .zip(old_cols.same_place(&new_cols, start.col, end.col)),
            LineChange::Resized if !new_rows.has(&end.row) || !new_cols.has(&end.col) => None,
            LineChange::Edited | LineChange::Resized => {
                let whole_column = start.col == end.col && old_rows.is_all(&start.row, &end.row);
                let rows = if whole_column {
                    new_rows.all()
                } else {
                    old_rows.surviving(&new_rows, start.row, end.row)
                };
                rows.zip(old_cols.surviving(&new_cols, start.col, end.col))
            }
        };
        let Some(((r0, r1), (c0, c1))) = corners else {
            result.removed.push(*id);
            continue;
        };
        result.dirty.push(*id);
        let cell = |row, col| BlockCellId {
            block_id: block,
            row,
            col,
        };
        let new_range = if r0 == r1 && c0 == c1 {
            BlockRange::Single(cell(r0, c0))
        } else {
            BlockRange::AddrRange(cell(r0, c0), cell(r1, c1))
        };
        if new_range != *range {
            moved.push((*id, new_range));
        }
    }

    // All out before any goes in: one range's new corners can be another's old.
    for id in result.removed.iter().chain(moved.iter().map(|(id, _)| id)) {
        manager.remove_block_range(id);
    }
    for (id, range) in moved {
        manager.set_block_range(id, range);
    }
    result
}

/// A block's rows or columns, by position and by id.
struct Lines<T> {
    ids: Vec<T>,
    index: HashMap<T, usize>,
}

impl<T: Copy + Eq + Hash> Lines<T> {
    fn new(ids: impl Iterator<Item = T>) -> Self {
        let ids: Vec<T> = ids.collect();
        let index = ids.iter().enumerate().map(|(i, id)| (*id, i)).collect();
        Self { ids, index }
    }

    fn has(&self, id: &T) -> bool {
        self.index.contains_key(id)
    }

    fn span(&self, a: T, b: T) -> Option<(usize, usize)> {
        let (a, b) = (*self.index.get(&a)?, *self.index.get(&b)?);
        Some((a.min(b), a.max(b)))
    }

    fn all(&self) -> Option<(T, T)> {
        Some((*self.ids.first()?, *self.ids.last()?))
    }

    fn is_all(&self, a: &T, b: &T) -> bool {
        self.all() == Some((*a, *b))
    }

    fn same_place(&self, after: &Self, a: T, b: T) -> Option<(T, T)> {
        let (a, b) = self.span(a, b)?;
        Some((*after.ids.get(a)?, *after.ids.get(b)?))
    }

    /// The first and last of the lines from `a` to `b` that `after` still has.
    fn surviving(&self, after: &Self, a: T, b: T) -> Option<(T, T)> {
        let (a, b) = self.span(a, b)?;
        let mut left = self.ids[a..=b].iter().filter(|id| after.has(id));
        let first = *left.next()?;
        Some((first, left.next_back().copied().unwrap_or(first)))
    }
}
