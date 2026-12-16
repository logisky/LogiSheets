use imbl::hashset::HashSet;
use std::hash::Hash;

#[derive(Debug, Clone, Default)]
pub struct Graph<V>
where
    V: Hash + Eq + Ord + Clone,
{
    // OrdMap outside: one entry per vertex, and imbl's HashMap costs 6-9x
    // the entry size (32-slot nodes allocated whole) against ~2x.
    pub deps: imbl::OrdMap<V, HashSet<V>>,
    pub rdeps: imbl::OrdMap<V, HashSet<V>>,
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
                self.deps.insert(v.clone(), HashSet::unit(dep.clone()));
            }
        }
        match self.rdeps.get_mut(&dep) {
            Some(rdeps) => {
                rdeps.insert(v);
            }
            None => {
                self.rdeps.insert(dep, HashSet::unit(v));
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

    pub fn get_deps(&self, v: &V) -> Option<&HashSet<V>> {
        self.deps.get(v)
    }

    pub fn get_rdeps(&self, v: &V) -> Option<&HashSet<V>> {
        self.rdeps.get(v)
    }

    pub fn delete_vertex(self, vertex: &V) -> Self {
        let new_rdeps = {
            let mut new_rdeps = self.rdeps.clone();
            if let Some(deps) = self.deps.clone().get(vertex) {
                deps.iter().for_each(|d| {
                    if let Some(drdep) = new_rdeps.get(d) {
                        let new_drdep = drdep.clone().without(vertex);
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
                        let new_rdepd = rdepd.clone().without(vertex);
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
