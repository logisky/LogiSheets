use imbl::hashset::HashSet;
use std::hash::Hash;

/// How many edges a vertex keeps inline.
const INLINE: usize = 3;
/// How many it keeps in a shared slice before its set becomes a HashSet.
const FEW: usize = 16;

/// One vertex's edges. Nearly every vertex has a few (a formula cell reads a
/// handful of cells and ranges; a data cell is read by a few formulas), and an
/// imbl HashSet costs ~900 bytes even for one entry: a block of 220k formulas
/// spent ~2 KB a cell on these alone. So up to `INLINE` edges live inline (no
/// allocation), up to `FEW` in a shared slice (one allocation of their size),
/// and only a vertex with more gets a HashSet. All three clone cheaply, which
/// matters: undo history shares the graph's nodes, and a write copies the
/// entries of the node it touches.
#[derive(Debug, Clone)]
pub enum EdgeSet<V: Hash + Eq + Clone> {
    /// `items[..len]` are the edges; the rest repeat `items[0]` to fill.
    Inline {
        len: u8,
        items: [V; INLINE],
    },
    /// More than `INLINE`, at most `FEW`. Changed by copying: never long.
    Few(std::sync::Arc<[V]>),
    Set(HashSet<V>),
}

impl<V: Hash + Eq + Clone> Default for EdgeSet<V> {
    fn default() -> Self {
        EdgeSet::Set(HashSet::new())
    }
}

impl<V: Hash + Eq + Clone> EdgeSet<V> {
    pub fn unit(v: V) -> Self {
        EdgeSet::Inline {
            len: 1,
            items: std::array::from_fn(|_| v.clone()),
        }
    }

    pub fn len(&self) -> usize {
        match self {
            EdgeSet::Inline { len, .. } => *len as usize,
            EdgeSet::Few(f) => f.len(),
            EdgeSet::Set(s) => s.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn contains(&self, v: &V) -> bool {
        match self {
            EdgeSet::Inline { len, items } => items[..*len as usize].contains(v),
            EdgeSet::Few(f) => f.contains(v),
            EdgeSet::Set(s) => s.contains(v),
        }
    }

    pub fn iter(&self) -> Iter<'_, V> {
        match self {
            EdgeSet::Inline { len, items } => Iter::Inline(items[..*len as usize].iter()),
            EdgeSet::Few(f) => Iter::Inline(f.iter()),
            EdgeSet::Set(s) => Iter::Set(s.iter()),
        }
    }

    pub fn insert(&mut self, v: V) {
        if self.contains(&v) {
            return;
        }
        match self {
            EdgeSet::Inline { len, items } if (*len as usize) < INLINE => {
                items[*len as usize] = v;
                *len += 1;
            }
            EdgeSet::Inline { items, .. } => {
                *self = EdgeSet::Few(items.iter().cloned().chain([v]).collect());
            }
            EdgeSet::Few(f) if f.len() < FEW => {
                *self = EdgeSet::Few(f.iter().cloned().chain([v]).collect());
            }
            EdgeSet::Few(f) => {
                *self = EdgeSet::Set(f.iter().cloned().chain([v]).collect());
            }
            EdgeSet::Set(s) if s.is_empty() => *self = EdgeSet::unit(v),
            EdgeSet::Set(s) => {
                s.insert(v);
            }
        }
    }

    pub fn remove(&mut self, v: &V) {
        match self {
            EdgeSet::Inline { len, items } => {
                let n = *len as usize;
                let Some(i) = items[..n].iter().position(|x| x == v) else {
                    return;
                };
                if n == 1 {
                    *self = EdgeSet::default();
                    return;
                }
                items.swap(i, n - 1);
                items[n - 1] = items[0].clone();
                *len -= 1;
            }
            EdgeSet::Few(f) => {
                if !f.contains(v) {
                    return;
                }
                let rest: Vec<V> = f.iter().filter(|x| *x != v).cloned().collect();
                *self = if rest.len() <= INLINE {
                    let first = rest[0].clone();
                    EdgeSet::Inline {
                        len: rest.len() as u8,
                        items: std::array::from_fn(|i| rest.get(i).unwrap_or(&first).clone()),
                    }
                } else {
                    EdgeSet::Few(rest.into())
                };
            }
            EdgeSet::Set(s) => {
                s.remove(v);
            }
        }
    }

    pub fn without(&self, v: &V) -> Self {
        let mut out = self.clone();
        out.remove(v);
        out
    }
}

pub enum Iter<'a, V> {
    Inline(std::slice::Iter<'a, V>),
    Set(imbl::hashset::Iter<'a, V, imbl::shared_ptr::DefaultSharedPtr>),
}

impl<'a, V> Iterator for Iter<'a, V> {
    type Item = &'a V;
    fn next(&mut self) -> Option<&'a V> {
        match self {
            Iter::Inline(i) => i.next(),
            Iter::Set(i) => i.next(),
        }
    }
}

impl<'a, V: Hash + Eq + Clone> IntoIterator for &'a EdgeSet<V> {
    type Item = &'a V;
    type IntoIter = Iter<'a, V>;
    fn into_iter(self) -> Iter<'a, V> {
        self.iter()
    }
}

impl<V: Hash + Eq + Clone> IntoIterator for EdgeSet<V> {
    type Item = V;
    type IntoIter = std::vec::IntoIter<V>;
    fn into_iter(self) -> Self::IntoIter {
        self.iter().cloned().collect::<Vec<_>>().into_iter()
    }
}

#[derive(Debug, Clone, Default)]
pub struct Graph<V>
where
    V: Hash + Eq + Ord + Clone,
{
    // OrdMap outside: one entry per vertex, and imbl's HashMap costs 6-9x
    // the entry size (32-slot nodes allocated whole) against ~2x.
    pub deps: imbl::OrdMap<V, EdgeSet<V>>,
    pub rdeps: imbl::OrdMap<V, EdgeSet<V>>,
}

impl<V> Graph<V>
where
    V: Hash + Eq + Ord + Clone,
{
    pub fn new() -> Self {
        Graph {
            deps: imbl::OrdMap::new(),
            rdeps: imbl::OrdMap::new(),
        }
    }

    /// Idempotent. Re-adding an edge is common (every formula over one range
    /// re-adds that range's member edges) and stays a lookup: an insert into
    /// these persistent maps copies nodes even when nothing changes.
    pub fn add_dep(&mut self, v: V, dep: V) {
        if self.deps.get(&v).is_some_and(|d| d.contains(&dep)) {
            return;
        }
        match self.deps.get_mut(&v) {
            Some(deps) => {
                deps.insert(dep.clone());
            }
            None => {
                self.deps.insert(v.clone(), EdgeSet::unit(dep.clone()));
            }
        }
        match self.rdeps.get_mut(&dep) {
            Some(rdeps) => {
                rdeps.insert(v);
            }
            None => {
                self.rdeps.insert(dep, EdgeSet::unit(v));
            }
        }
    }

    pub fn remove_dep(&mut self, v: &V, dep: &V) {
        if let Some(deps) = self.deps.get_mut(v) {
            deps.remove(dep);
        }
        if let Some(rdeps) = self.rdeps.get_mut(dep) {
            rdeps.remove(v);
        }
    }

    /// Forget what `v` depends on: its own entry and its place in each
    /// dependency's reverse set, which goes too once it is empty. Whatever
    /// depends on `v` keeps its edges.
    pub fn remove_out_edges(&mut self, v: &V) {
        let Some(deps) = self.deps.remove(v) else {
            return;
        };
        for d in deps.iter() {
            let now_empty = match self.rdeps.get_mut(d) {
                Some(rdeps) => {
                    rdeps.remove(v);
                    rdeps.is_empty()
                }
                None => false,
            };
            if now_empty {
                self.rdeps.remove(d);
            }
        }
    }

    pub fn get_deps(&self, v: &V) -> Option<&EdgeSet<V>> {
        self.deps.get(v)
    }

    pub fn get_rdeps(&self, v: &V) -> Option<&EdgeSet<V>> {
        self.rdeps.get(v)
    }

    pub fn delete_vertex(self, vertex: &V) -> Self {
        let new_rdeps = {
            let mut new_rdeps = self.rdeps.clone();
            if let Some(deps) = self.deps.clone().get(vertex) {
                deps.iter().for_each(|d| {
                    if let Some(drdep) = new_rdeps.get(d) {
                        let new_drdep = drdep.without(vertex);
                        new_rdeps.insert(d.clone(), new_drdep);
                    }
                })
            }
            new_rdeps.without(vertex)
        };
        let new_deps = {
            let mut new_deps = self.deps.clone();
            if let Some(rdeps) = self.rdeps.clone().get(vertex) {
                rdeps.iter().for_each(|r| {
                    if let Some(rdepd) = new_deps.get(r) {
                        let new_rdepd = rdepd.without(vertex);
                        new_deps.insert(r.clone(), new_rdepd);
                    }
                })
            }
            new_deps.without(vertex)
        };
        Graph {
            deps: new_deps,
            rdeps: new_rdeps,
        }
    }
}

#[cfg(test)]
mod tests {

    use super::Graph;

    // Undo keeps earlier versions of the graph as clones that share nodes
    // with the live one. Adding an edge (to a vertex that has deps, and to
    // one that has none) must not reach into a clone.
    #[test]
    fn add_dep_leaves_an_earlier_clone_alone() {
        let mut graph = Graph::<u32>::new();
        for d in 0..200 {
            graph.add_dep(1, d + 10);
        }
        let before = graph.clone();
        graph.add_dep(1, 5);
        graph.add_dep(3, 10);
        graph.add_dep(1, 10); // already there: no change at all
        assert!(graph.get_deps(&1).unwrap().contains(&5));
        assert!(graph.get_rdeps(&10).unwrap().contains(&3));
        assert_eq!(graph.get_deps(&1).unwrap().len(), 201);

        assert_eq!(before.get_deps(&1).unwrap().len(), 200);
        assert!(!before.get_deps(&1).unwrap().contains(&5));
        assert!(before.get_deps(&3).is_none());
        assert_eq!(before.get_rdeps(&10).unwrap().len(), 1);
        assert!(before.get_rdeps(&5).is_none());
    }

    // Inline and HashSet forms must agree, through growth, removal from
    // either end, and a clone taken partway that must not move.
    #[test]
    fn edge_set_matches_a_plain_set() {
        use super::EdgeSet;
        use std::collections::BTreeSet;
        let mut e = EdgeSet::<u32>::default();
        let mut want = BTreeSet::new();
        let mut ops: Vec<(bool, u32)> = vec![
            (true, 5),
            (true, 5),
            (true, 7),
            (false, 5),
            (true, 9),
            (true, 1),
            (true, 2),
            (false, 9),
            (false, 1),
            (false, 2),
            (false, 7),
            (true, 3),
            (false, 4),
            (true, 4),
            (true, 6),
            (false, 3),
        ];
        // Through every tier and back: inline, shared slice, HashSet.
        ops.extend((10..30).map(|v| (true, v)));
        ops.extend((10..28).map(|v| (false, v)));
        ops.extend((10..14).map(|v| (true, v)));
        let mut snap = None;
        for (i, (add, v)) in ops.into_iter().enumerate() {
            if add {
                e.insert(v);
                want.insert(v);
            } else {
                e.remove(&v);
                want.remove(&v);
            }
            let got: BTreeSet<u32> = e.iter().copied().collect();
            assert_eq!(got, want, "after op {i}");
            assert_eq!(e.len(), want.len());
            for x in 0..32 {
                assert_eq!(e.contains(&x), want.contains(&x));
            }
            if i == 6 {
                snap = Some((e.clone(), want.clone()));
            }
        }
        let (s, w) = snap.unwrap();
        assert_eq!(s.iter().copied().collect::<BTreeSet<u32>>(), w);
    }

    #[test]
    fn remove_dep() {
        //    1    5
        //   / \  / \
        //  2   4    6
        //   \ / \
        //    3   7
        let mut graph = Graph::<u32>::new();
        graph.add_dep(1, 2);
        graph.add_dep(2, 3);
        graph.add_dep(1, 4);
        graph.add_dep(5, 4);
        graph.add_dep(4, 3);
        graph.add_dep(4, 7);
        graph.add_dep(5, 6);

        graph.remove_dep(&4, &7);

        if let Some(d) = graph.get_deps(&4) {
            assert_eq!(d.len(), 1);
            assert!(d.contains(&3));
        } else {
            panic!();
        }

        if let Some(d) = graph.get_rdeps(&7) {
            assert_eq!(d.len(), 0);
        }
    }

    #[test]
    fn delete_vertex_in_graph() {
        //    1    5
        //   / \  / \
        //  2   4    6
        //   \ / \
        //    3   7
        let mut graph = Graph::<u32>::new();
        graph.add_dep(1, 2);
        graph.add_dep(2, 3);
        graph.add_dep(1, 4);
        graph.add_dep(5, 4);
        graph.add_dep(4, 3);
        graph.add_dep(4, 7);
        graph.add_dep(5, 6);
        let new_graph = graph.delete_vertex(&4);
        if let Some(d) = new_graph.deps.get(&1) {
            assert_eq!(d.len(), 1);
            assert!(d.contains(&2));
        } else {
            panic!()
        }
        if let Some(d) = new_graph.deps.get(&5) {
            assert_eq!(d.len(), 1);
            assert!(d.contains(&6));
        } else {
            panic!()
        }
        if let Some(d) = new_graph.rdeps.get(&7) {
            assert_eq!(d.len(), 0);
        } else {
            panic!()
        }
        if let Some(d) = new_graph.rdeps.get(&3) {
            assert_eq!(d.len(), 1);
            assert!(d.contains(&2));
        } else {
            panic!()
        }
    }
}
