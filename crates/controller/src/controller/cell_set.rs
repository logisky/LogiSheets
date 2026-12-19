//! A set of cells as the history keeps it: sorted, without duplicates, with
//! no spare room.
//!
//! Every step records the cells it changed, and a step of a big transaction
//! changes hundreds of thousands. As a `HashSet` an entry costs ~72 bytes
//! (spare buckets, growth headroom kept by `clone`); packed it costs its own
//! size, ~20. The history only ever builds these, iterates them and merges
//! one into another, so it gives up nothing for the saving: a lookup is a
//! binary search.

use std::collections::HashSet;

use logisheets_base::{CellId, SheetId};

pub type CellKey = (SheetId, CellId);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CellSet(Box<[CellKey]>);

impl CellSet {
    fn from_vec(mut v: Vec<CellKey>) -> Self {
        v.sort_unstable();
        v.dedup();
        CellSet(v.into_boxed_slice())
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn contains(&self, key: &CellKey) -> bool {
        self.0.binary_search(key).is_ok()
    }

    pub fn iter(&self) -> std::slice::Iter<'_, CellKey> {
        self.0.iter()
    }

    /// Add `keys`. Sorts only the new keys, then merges: a run of writes
    /// folded into one step grows it many times, and each growth must cost
    /// what it adds plus one pass, not a sort of everything held.
    pub fn extend(&mut self, keys: impl IntoIterator<Item = CellKey>) {
        let mut new: Vec<CellKey> = keys.into_iter().collect();
        if new.is_empty() {
            return;
        }
        new.sort_unstable();
        new.dedup();
        if self.0.is_empty() {
            self.0 = new.into_boxed_slice();
            return;
        }
        let old = std::mem::take(&mut self.0);
        let mut out = Vec::with_capacity(old.len() + new.len());
        let (mut a, mut b) = (old.iter().peekable(), new.into_iter().peekable());
        loop {
            match (a.peek(), b.peek()) {
                (Some(x), Some(y)) if **x < *y => out.push(*a.next().unwrap()),
                (Some(x), Some(y)) if **x > *y => out.push(b.next().unwrap()),
                (Some(_), Some(_)) => {
                    out.push(*a.next().unwrap());
                    b.next();
                }
                (Some(_), None) => out.push(*a.next().unwrap()),
                (None, Some(_)) => out.push(b.next().unwrap()),
                (None, None) => break,
            }
        }
        self.0 = out.into_boxed_slice();
    }

    /// Drop every key in `keys`.
    pub fn remove_all(&mut self, keys: &HashSet<CellKey>) {
        if keys.is_empty() || self.0.is_empty() {
            return;
        }
        let kept: Vec<CellKey> = self
            .0
            .iter()
            .filter(|k| !keys.contains(k))
            .copied()
            .collect();
        if kept.len() != self.0.len() {
            self.0 = kept.into_boxed_slice();
        }
    }
}

impl FromIterator<CellKey> for CellSet {
    fn from_iter<I: IntoIterator<Item = CellKey>>(iter: I) -> Self {
        CellSet::from_vec(iter.into_iter().collect())
    }
}

impl<'a> FromIterator<&'a CellKey> for CellSet {
    fn from_iter<I: IntoIterator<Item = &'a CellKey>>(iter: I) -> Self {
        CellSet::from_vec(iter.into_iter().copied().collect())
    }
}

impl<'a> IntoIterator for &'a CellSet {
    type Item = &'a CellKey;
    type IntoIter = std::slice::Iter<'a, CellKey>;
    fn into_iter(self) -> Self::IntoIter {
        self.0.iter()
    }
}

#[cfg(test)]
mod tests {
    use logisheets_base::NormalCellId;

    use super::*;

    fn k(sheet: SheetId, row: u32) -> CellKey {
        (sheet, CellId::NormalCell(NormalCellId { row, col: 0 }))
    }

    #[test]
    fn extend_merges_sorted_without_duplicates() {
        let mut s: CellSet = [k(1, 5), k(1, 1), k(1, 5)].into_iter().collect();
        assert_eq!(s.len(), 2);
        s.extend([k(1, 3), k(1, 1), k(0, 9), k(2, 0)]);
        let got: Vec<_> = s.iter().copied().collect();
        assert_eq!(got, vec![k(0, 9), k(1, 1), k(1, 3), k(1, 5), k(2, 0)]);
        assert!(s.contains(&k(1, 3)));
        assert!(!s.contains(&k(1, 4)));
    }

    #[test]
    fn remove_all_drops_only_the_given_keys() {
        let mut s: CellSet = [k(1, 1), k(1, 2), k(1, 3)].into_iter().collect();
        s.remove_all(&HashSet::from([k(1, 2), k(1, 9)]));
        let got: Vec<_> = s.iter().copied().collect();
        assert_eq!(got, vec![k(1, 1), k(1, 3)]);
    }
}
