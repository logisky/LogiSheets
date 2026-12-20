//! A set of cells as the history keeps it: packed, without duplicates, with
//! no spare room.
//!
//! Every step records the cells it changed, and a step of a big transaction
//! changes hundreds of thousands. As a `HashSet` an entry costs ~72 bytes
//! (spare buckets, growth headroom kept by `clone`); packed it costs its own
//! size, ~32. The history only ever builds these, iterates them and merges
//! one into another, so it gives up nothing for the saving: a lookup is a
//! binary search per run.
//!
//! The set is a few sorted runs, disjoint, each at most half the size of the
//! one before it. A run of non-undoable writes is ONE step that grows once
//! per write: kept as a single array, every growth reallocated all of it, and
//! in wasm the chain of ever larger blocks fragmented the heap. With runs, a
//! growth adds a small run and only merges runs of like size, so the large
//! ones are rarely copied (each key O(log n) times in all).

use std::collections::HashSet;

use logisheets_base::{CellId, SheetId};

pub type CellKey = (SheetId, CellId);

#[derive(Debug, Clone, Default)]
pub struct CellSet {
    runs: Vec<Box<[CellKey]>>,
}

impl CellSet {
    pub fn len(&self) -> usize {
        self.runs.iter().map(|r| r.len()).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.runs.is_empty()
    }

    pub fn contains(&self, key: &CellKey) -> bool {
        self.runs.iter().any(|r| r.binary_search(key).is_ok())
    }

    /// Every key once, in no particular order.
    pub fn iter(&self) -> std::iter::Flatten<std::slice::Iter<'_, Box<[CellKey]>>> {
        self.runs.iter().flatten()
    }

    /// Add `keys`: those not held yet become a run of their own, then runs
    /// of like size merge.
    pub fn extend(&mut self, keys: impl IntoIterator<Item = CellKey>) {
        let mut new: Vec<CellKey> = keys.into_iter().collect();
        new.sort_unstable();
        new.dedup();
        if !self.runs.is_empty() {
            new.retain(|k| !self.contains(k));
        }
        if new.is_empty() {
            return;
        }
        self.runs.push(new.into_boxed_slice());
        while let [.., a, b] = self.runs.as_slice() {
            if a.len() > b.len() * 2 {
                break;
            }
            let b = self.runs.pop().unwrap();
            let a = self.runs.pop().unwrap();
            self.runs.push(merge(&a, &b));
        }
    }

    /// Drop every key in `keys`. A run none of them is in is left as it is.
    pub fn remove_all(&mut self, keys: &HashSet<CellKey>) {
        if keys.is_empty() {
            return;
        }
        for run in self.runs.iter_mut() {
            if run.iter().any(|k| keys.contains(k)) {
                *run = run.iter().filter(|k| !keys.contains(k)).copied().collect();
            }
        }
        self.runs.retain(|r| !r.is_empty());
    }

    fn sorted(&self) -> Vec<CellKey> {
        let mut v: Vec<CellKey> = self.iter().copied().collect();
        v.sort_unstable();
        v
    }
}

/// Two sorted, disjoint runs as one.
fn merge(a: &[CellKey], b: &[CellKey]) -> Box<[CellKey]> {
    let mut out = Vec::with_capacity(a.len() + b.len());
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i] < b[j] {
            out.push(a[i]);
            i += 1;
        } else {
            out.push(b[j]);
            j += 1;
        }
    }
    out.extend_from_slice(&a[i..]);
    out.extend_from_slice(&b[j..]);
    out.into_boxed_slice()
}

impl PartialEq for CellSet {
    fn eq(&self, other: &Self) -> bool {
        self.len() == other.len() && self.sorted() == other.sorted()
    }
}

impl Eq for CellSet {}

impl FromIterator<CellKey> for CellSet {
    fn from_iter<I: IntoIterator<Item = CellKey>>(iter: I) -> Self {
        let mut s = CellSet::default();
        s.extend(iter);
        s
    }
}

impl<'a> FromIterator<&'a CellKey> for CellSet {
    fn from_iter<I: IntoIterator<Item = &'a CellKey>>(iter: I) -> Self {
        iter.into_iter().copied().collect()
    }
}

impl<'a> IntoIterator for &'a CellSet {
    type Item = &'a CellKey;
    type IntoIter = std::iter::Flatten<std::slice::Iter<'a, Box<[CellKey]>>>;
    fn into_iter(self) -> Self::IntoIter {
        self.runs.iter().flatten()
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
    fn extend_keeps_each_key_once() {
        let mut s: CellSet = [k(1, 5), k(1, 1), k(1, 5)].into_iter().collect();
        assert_eq!(s.len(), 2);
        s.extend([k(1, 3), k(1, 1), k(0, 9), k(2, 0)]);
        assert_eq!(
            s.sorted(),
            vec![k(0, 9), k(1, 1), k(1, 3), k(1, 5), k(2, 0)]
        );
        assert!(s.contains(&k(1, 3)));
        assert!(!s.contains(&k(1, 4)));
    }

    #[test]
    fn many_small_growths_stay_few_runs() {
        let mut s = CellSet::default();
        for i in 0..1000u32 {
            s.extend([k(0, i * 2), k(0, i * 2 + 1), k(0, i)]);
        }
        assert_eq!(s.len(), 2000);
        assert!(s.runs.len() <= 12, "{} runs", s.runs.len());
        let want: Vec<_> = (0..2000).map(|i| k(0, i)).collect();
        assert_eq!(s.sorted(), want);
    }

    #[test]
    fn remove_all_drops_only_the_given_keys() {
        let mut s: CellSet = [k(1, 1), k(1, 2), k(1, 3)].into_iter().collect();
        s.extend([k(1, 9)]);
        s.remove_all(&HashSet::from([k(1, 2), k(1, 9)]));
        assert_eq!(s.sorted(), vec![k(1, 1), k(1, 3)]);
    }
}
