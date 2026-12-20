pub mod ctx;
mod executors;
pub mod graph;

use graph::Graph;
use imbl::HashMap;
use logisheets_base::{BlockFieldId, BlockId, CubeId, ExtRefId, NameId, RangeId, SheetId};
use logisheets_parser::ast;

use crate::CellId;

use self::ctx::FormulaExecCtx;
use self::executors::{add_ast_node, get_all_vertices_from_ast, rebuild_range_deps};
pub use executors::FormulaExecutor;

#[derive(Debug, Clone)]
pub struct FormulaManager {
    pub graph: Graph<Vertex>,
    // OrdMap, not HashMap: one entry per cell, and imbl's HashMap costs
    // 6-9x the entry size (32-slot nodes allocated whole) against ~2x.
    pub formulas: imbl::OrdMap<(SheetId, CellId), ast::Node>,
    pub names: HashMap<NameId, ast::Node>,
}

impl FormulaManager {
    pub fn new() -> Self {
        FormulaManager {
            graph: Graph::<Vertex>::new(),
            formulas: imbl::OrdMap::new(),
            names: HashMap::new(),
        }
    }

    // Only used in loading a file. In a loading file process, we do not
    // need to find out the dirty vertex.
    pub fn add_ast_node(
        &mut self,
        sheet_id: SheetId,
        cell_id: CellId,
        range_id: RangeId,
        ast: ast::Node,
    ) {
        add_ast_node(self, sheet_id, cell_id, range_id, ast)
    }

    /// Rebuild Range→member-cell dependency edges for all formulas after a file
    /// load (see `executors::rebuild_range_deps`). Call once, after every cell
    /// and range is registered, so range formulas recompute correctly.
    pub fn rebuild_range_deps<C: FormulaExecCtx>(&mut self, ctx: &C) {
        rebuild_range_deps(self, ctx)
    }

    /// Install `ast` as what defined name `id` refers to.
    ///
    /// `Vertex::Name(id)` is wired to every vertex the definition reads, the
    /// same way a formula cell is, so a change under the name reaches every
    /// formula that uses it through the ordinary rdeps walk. The caller dirties
    /// `Vertex::Name(id)` when the definition itself changed.
    pub fn set_name<C: FormulaExecCtx>(&mut self, id: NameId, ast: ast::Node, ctx: &C) {
        self.unlink_name(id);
        let this = Vertex::Name(id);
        let mut deps = std::collections::HashSet::<Vertex>::new();
        get_all_vertices_from_ast(&ast, &mut deps);
        for dep in deps {
            self.graph.add_dep(this.clone(), dep.clone());
            for range_dep in ctx.get_range_deps(&dep) {
                self.graph.add_dep(dep.clone(), range_dep);
            }
        }
        self.names.insert(id, ast);
    }

    /// Drop a name's definition. Formulas using it keep their edge to
    /// `Vertex::Name(id)`, so defining it again brings them back.
    pub fn remove_name(&mut self, id: NameId) -> bool {
        self.unlink_name(id);
        self.names.remove(&id).is_some()
    }

    fn unlink_name(&mut self, id: NameId) {
        let this = Vertex::Name(id);
        if let Some(deps) = self.graph.get_deps(&this).cloned() {
            deps.iter().for_each(|d| self.graph.remove_dep(&this, d));
        }
    }

    /// True when `ast`, followed through the definitions of the names it
    /// uses, reaches name `target`. Defining `target` as `ast` would then make
    /// it refer to itself, which has no value.
    pub fn name_reaches(&self, ast: &ast::Node, target: NameId) -> bool {
        let mut stack = vec![];
        collect_names(ast, &mut stack);
        let mut seen = std::collections::HashSet::new();
        while let Some(n) = stack.pop() {
            if n == target {
                return true;
            }
            if !seen.insert(n) {
                continue;
            }
            if let Some(def) = self.names.get(&n) {
                collect_names(def, &mut stack);
            }
        }
        false
    }
}

fn collect_names(ast: &ast::Node, out: &mut Vec<NameId>) {
    match &ast.pure {
        ast::PureNode::Func(func) => func.args.iter().for_each(|a| collect_names(a, out)),
        ast::PureNode::Reference(ast::CellReference::Name(n)) => out.push(*n),
        ast::PureNode::BlockRef(b) => match &**b {
            ast::BlockRefNode::Single { key, .. } => collect_names(key, out),
            ast::BlockRefNode::Window { key, count, .. } => {
                collect_names(key, out);
                collect_names(count, out);
            }
            ast::BlockRefNode::Multi {
                key_condition,
                field_condition,
                ..
            } => {
                collect_names(key_condition, out);
                collect_names(field_condition, out);
            }
        },
        _ => {}
    }
}

/// Vertex of the formula dependency graph.
///
/// `Block`, `BlockKey`, `BlockAll` are virtual nodes — they don't correspond
/// to a cell that gets recomputed. Instead they fan dirty propagation into
/// the BlockRef formulas that depend on them. Dirtying happens at the
/// formula-executor level, side-channel from cell writes (see
/// `executors/mod.rs::execute`), because the set of cells in a block can
/// change dynamically and we don't want to maintain explicit graph edges for
/// each block-cell.
impl FormulaManager {
    /// Forget a deleted sheet's formulas and what they depend on. Formulas
    /// elsewhere that refer into the sheet keep their edges, as they do for
    /// any deleted cell. Undo is unaffected: the history holds the earlier
    /// version, which still has them.
    ///
    /// Without this, a deleted sheet's formulas and edges stayed for good: a
    /// host that adds and deletes large sheets (factor-lab's trials) ran the
    /// engine out of memory. Vertices order by variant, then sheet, so each
    /// sheet's are a contiguous key range and only they are visited.
    pub fn remove_sheet(&mut self, sheet: SheetId) {
        use logisheets_base::{NormalCellId, RangeId};
        let mut vertices: Vec<Vertex> = vec![];
        let ranges: [(Vertex, Vertex); 4] = [
            (Vertex::Range(sheet, 0), Vertex::Range(sheet, RangeId::MAX)),
            (
                Vertex::Block(sheet, 0, 0),
                Vertex::Block(sheet, BlockId::MAX, BlockFieldId::MAX),
            ),
            (
                Vertex::BlockKey(sheet, 0),
                Vertex::BlockKey(sheet, BlockId::MAX),
            ),
            (
                Vertex::BlockAll(sheet, 0),
                Vertex::BlockAll(sheet, BlockId::MAX),
            ),
        ];
        for (lo, hi) in ranges {
            vertices.extend(self.graph.deps.range(lo..=hi).map(|(v, _)| v.clone()));
        }
        for v in &vertices {
            self.graph.remove_out_edges(v);
        }
        let first = (sheet, CellId::NormalCell(NormalCellId { row: 0, col: 0 }));
        let cells: Vec<(SheetId, CellId)> = self
            .formulas
            .range(first..)
            .take_while(|((s, _), _)| *s == sheet)
            .map(|(k, _)| *k)
            .collect();
        for k in cells {
            self.formulas.remove(&k);
        }
    }
}

// Ord is derived, so it agrees with Eq: vertices key OrdMaps in the graph.
// A hand-written order once ignored the sheet of `Range` and tied every
// block variant, which as a map key merged different vertices (and is not a
// total order, which `sort` may panic on).
#[derive(Debug, Clone, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub enum Vertex {
    Range(SheetId, RangeId),
    Cube(CubeId),
    Ext(ExtRefId),
    Name(NameId),
    /// One field-column (or field-row) of a single block. Dirtied when any
    /// cell in that field changes.
    Block(SheetId, BlockId, BlockFieldId),
    /// The key column/row of a block. Dirtied when any key cell changes —
    /// reorders or relabels can flip which row a `BLOCKREF(_, key, _)`
    /// resolves to.
    BlockKey(SheetId, BlockId),
    /// The entire block. Dirtied on structural changes (bind/rebind, row
    /// or field added/removed). Also used as the catch-all dependency for
    /// `BLOCKREFS` since its filters scan multiple fields.
    BlockAll(SheetId, BlockId),
}

#[cfg(test)]
mod tests {
    use super::Vertex;
    use std::cmp::Ordering;

    /// Vertices key the graph's OrdMaps, so Ord must agree with Eq: two
    /// different vertices are never "equal". Range ids are numbered per
    /// sheet, so `Range(0, 5)` and `Range(1, 5)` both exist.
    #[test]
    fn vertex_order_agrees_with_eq() {
        let vs = [
            Vertex::Range(0, 5),
            Vertex::Range(1, 5),
            Vertex::Range(0, 6),
            Vertex::Cube(5),
            Vertex::Ext(5),
            Vertex::Name(5),
            Vertex::Block(0, 1, 2),
            Vertex::Block(0, 1, 3),
            Vertex::BlockKey(0, 1),
            Vertex::BlockAll(0, 1),
            Vertex::BlockAll(1, 1),
        ];
        for a in &vs {
            for b in &vs {
                assert_eq!(a.cmp(b) == Ordering::Equal, a == b, "{a:?} vs {b:?}");
                assert_eq!(a.cmp(b), b.cmp(a).reverse(), "{a:?} vs {b:?}");
            }
        }
    }
}
