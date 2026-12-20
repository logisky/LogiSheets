use logisheets_base::{
    BlockFieldId, BlockId, CellId, ColId, CubeId, ExtBookId, ExtRefId, FuncId, NameId, RangeId,
    RefAbs, RowId, SheetId,
};
use std::hash::{Hash, Hasher};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    Unspecified,
    Div0,
    Na,
    Name,
    Null,
    Num,
    Ref,
    Value,
    GettingData,
    Placeholder,
    /// `#KEY` template placeholder. Substituted at parse time (inside a
    /// templated block-cell context) with this row's key value as a
    /// string literal. If this variant reaches evaluation it means the
    /// formula was inputted without template context — surfaces as
    /// `#NAME?` to the user.
    Key,
    /// `#FIELD("name")` template placeholder. Substituted at parse time
    /// with a reference to a cell in the formula's own block: the same
    /// row's sibling field, or — when the optional second argument is
    /// present, `#FIELD("name", "key")` — the field on the row carrying
    /// that key.
    ///
    /// The other row is addressed by KEY, never by position: rows can be
    /// reordered and inserted into, so a positional address would come
    /// to mean a different row without the formula changing.
    ///
    /// Carries both through `unparse`; surfaces as `#NAME?` at eval time
    /// if unsubstituted (same fallback as `Key`).
    ///
    /// Boxed: two Strings inline would make every `Value`, and so every AST
    /// node, 48 bytes for a variant almost no formula holds.
    FieldRef(Box<(String, Option<String>)>),
}

impl Error {
    pub fn get_err_str(&self) -> &'static str {
        match self {
            Error::Unspecified => "#UNKNOWN!",
            Error::Div0 => "#DIV/0!",
            Error::Na => "#N/A",
            Error::Name => "#NAME?",
            Error::Null => "#NULL!",
            Error::Num => "#NUM!",
            Error::Ref => "#REF!",
            Error::Value => "#VALUE!",
            Error::GettingData => "#GETTING_DATA",
            Error::Placeholder => "#PLACEHOLDER",
            Error::Key => "#KEY",
            // The dynamic field-name part is appended in the Stringify
            // impl (see unparse.rs); this static prefix is only used by
            // paths that don't go through unparse.
            Error::FieldRef(..) => "#FIELD",
        }
    }

    pub fn from_err_str(t: &str) -> Self {
        match t {
            "#UNKNOWN!" => Error::Unspecified,
            "#DIV/0!" => Error::Div0,
            "#N/A" => Error::Na,
            "#NAME?" => Error::Name,
            "#NULL!" => Error::Null,
            "#NUM!" => Error::Num,
            "#REF!" => Error::Ref,
            "#VALUE!" => Error::Value,
            "#GETTING_DATA" => Error::GettingData,
            _ => Error::Unspecified,
        }
    }
}

#[derive(Debug, Clone)]
pub enum InfixOperator {
    Colon,
    Space,
    Exp,
    Multiply,
    Divide,
    Plus,
    Minus,
    Concat,
    Eq,
    Neq,
    Lt,
    Le,
    Gt,
    Ge,
}

#[derive(Debug, Clone)]
pub enum PrefixOperator {
    Minus,
    Plus,
}

#[derive(Debug, Clone)]
pub enum PostfixOperator {
    Percent,
}

#[derive(Debug, Clone)]
pub enum Value {
    Blank,
    Number(f64),
    /// `Box<str>`, not `String`: no capacity word, so a `Node` stays small.
    Text(Box<str>),
    Boolean(bool),
    Error(Error),
}

#[derive(Debug, Clone)]
pub enum Operator {
    Function(FuncId),
    Infix(InfixOperator),
    Postfix(PostfixOperator),
    Prefix(PrefixOperator),
    Comma,
}

#[derive(Debug, Clone)]
pub struct Func {
    pub op: Operator,
    /// A boxed slice, not a `Vec`: arguments never grow after parsing, and
    /// the capacity word would be paid in every function node.
    pub args: Box<[Node]>,
}

#[derive(Debug, Clone)]
pub enum PureNode {
    Func(Func),
    Value(Value),
    Reference(CellReference),
    /// Boxed: the BLOCKREF family is rare and its node is the largest.
    BlockRef(Box<BlockRefNode>),
    /// An inline array constant: `{1,2;3,4}`.
    ///
    /// Row-major, so the outer vec is rows and the inner one columns —
    /// `,` separates columns, `;` separates rows. Excel requires every row to
    /// be the same length; short rows are padded so the matrix stays
    /// rectangular, which is what the calc layer expects.
    ///
    /// Held as literal `Value`s rather than `Node`s: an array constant contains
    /// only constants by grammar, so nothing here can reference a cell and it
    /// never contributes a dependency.
    ArrayConstant(Vec<Vec<Value>>),
}

/// Stable, id-keyed AST node for `BLOCKREF / BLOCKREFS / BLOCKREFB / BLOCKREFSB`.
///
/// The textual `ref_name` and `field` arguments are resolved into stable ids at
/// parse time, so dependency tracking (and rename safety) does not depend on
/// the strings the user typed. Both unparse and calc consume these ids
/// directly. The runtime expressions (`key`, `key_condition`, `field_condition`)
/// stay as `Node` because they may reference cells.
#[derive(Debug, Clone)]
pub enum BlockRefNode {
    /// Single (BLOCKREF / BLOCKREFB): pick one block-cell by key/field.
    Single {
        sheet_id: SheetId,
        block_id: BlockId,
        field_id: BlockFieldId,
        /// Whether the source form was `BLOCKREFB` (sheet/block id literals)
        /// or `BLOCKREF` (string ref-name). Only affects unparse.
        by_block: bool,
        key: Box<Node>,
    },
    /// Window (BLOCKWINDOW): one field over the `count` records that end at
    /// the record keyed `key`, oldest first, in the block's record order.
    ///
    /// What a rolling window is in a block: records in order, read by key
    /// and field, never by position. It depends on the field, the key column
    /// and the block's structure — a handful of graph edges however long the
    /// window — where `AVERAGE(B5:B24)` makes a range of its own per cell
    /// and links every cell in it.
    Window {
        sheet_id: SheetId,
        block_id: BlockId,
        field_id: BlockFieldId,
        key: Box<Node>,
        count: Box<Node>,
    },
    /// Multi (BLOCKREFS / BLOCKREFSB): scan a block under filters.
    Multi {
        sheet_id: SheetId,
        block_id: BlockId,
        by_block: bool,
        key_condition: Box<Node>,
        field_condition: Box<Node>,
    },
}

#[derive(Debug, Clone)]
pub struct Node {
    pub pure: PureNode,
    pub bracket: bool,
}

impl Node {
    pub fn accept<F>(self, visitor: &F) -> Node
    where
        F: Fn(Node) -> Node,
    {
        match self.pure {
            PureNode::Func(func) => {
                let args = func
                    .args
                    .into_iter()
                    .map(|arg| arg.accept(visitor))
                    .collect();
                Node {
                    pure: PureNode::Func(Func { op: func.op, args }),
                    bracket: self.bracket,
                }
            }
            PureNode::Value(v) => visitor(Node {
                pure: PureNode::Value(v),
                bracket: self.bracket,
            }),
            PureNode::BlockRef(b) => Node {
                pure: PureNode::BlockRef(Box::new(match *b {
                    BlockRefNode::Single {
                        sheet_id,
                        block_id,
                        field_id,
                        by_block,
                        key,
                    } => BlockRefNode::Single {
                        sheet_id,
                        block_id,
                        field_id,
                        by_block,
                        key: Box::new((*key).accept(visitor)),
                    },
                    BlockRefNode::Window {
                        sheet_id,
                        block_id,
                        field_id,
                        key,
                        count,
                    } => BlockRefNode::Window {
                        sheet_id,
                        block_id,
                        field_id,
                        key: Box::new((*key).accept(visitor)),
                        count: Box::new((*count).accept(visitor)),
                    },
                    BlockRefNode::Multi {
                        sheet_id,
                        block_id,
                        by_block,
                        key_condition,
                        field_condition,
                    } => BlockRefNode::Multi {
                        sheet_id,
                        block_id,
                        by_block,
                        key_condition: Box::new((*key_condition).accept(visitor)),
                        field_condition: Box::new((*field_condition).accept(visitor)),
                    },
                })),
                bracket: self.bracket,
            },
            _ => self,
        }
    }
}

#[derive(Debug, Clone, Eq)]
pub struct Address {
    pub cell_id: CellId,
    pub row_abs: bool,
    pub col_abs: bool,
}

impl Hash for Address {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.cell_id.hash(state);
    }
}

impl PartialEq for Address {
    fn eq(&self, other: &Self) -> bool {
        self.cell_id.eq(&other.cell_id)
    }
}

#[derive(Debug, Clone, Eq)]
pub struct RowRange {
    pub start: RowId,
    pub start_abs: bool,
    pub end: RowId,
    pub end_abs: bool,
}

impl Hash for RowRange {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.start.hash(state);
        self.end.hash(state);
    }
}

impl PartialEq for RowRange {
    fn eq(&self, other: &Self) -> bool {
        self.start == other.start && self.end == other.end
    }
}

#[derive(Debug, Clone, Eq)]
pub struct ColRange {
    pub start: ColId,
    pub start_abs: bool,
    pub end: ColId,
    pub end_abs: bool,
}

impl Hash for ColRange {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.start.hash(state);
        self.end.hash(state);
    }
}

impl PartialEq for ColRange {
    fn eq(&self, other: &Self) -> bool {
        self.start == other.start && self.end == other.end
    }
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub enum A1Reference {
    A1ColumnRange(ColRange),
    A1RowRange(RowRange),
    Addr(Address),
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct A1ReferenceRange {
    pub start: Address,
    pub end: Address,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub enum CellReference {
    Mut(RangeDisplay),
    UnMut(CubeDisplay),
    Ext(ExtRefDisplay),
    Name(NameId),
    RefErr,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct RangeDisplay {
    pub sheet_id: SheetId,
    pub range_id: RangeId,
    pub ref_abs: RefAbs,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct CubeDisplay {
    pub cube_id: CubeId,
    pub ref_abs: RefAbs,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct ExtRefDisplay {
    pub ext_ref_id: ExtRefId,
    pub ref_abs: RefAbs,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct MutRefWithPrefix {
    pub sheet_id: SheetId,
    pub reference: MutRef,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub enum MutRef {
    A1ReferenceRange(A1ReferenceRange),
    A1Reference(A1Reference),
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct UnMutRefWithPrefix {
    pub prefix: UnMutRefPrefix,
    pub reference: UnMutRef,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub enum UnMutRefPrefix {
    Local(LocalSheetToSheet),
    External(ExternalPrefix),
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct LocalSheetToSheet {
    pub from_sheet: SheetId,
    pub to_sheet: SheetId,
}
#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct ExternalPrefix {
    pub workbook: ExtBookId,
    pub from_sheet: Option<SheetId>,
    pub to_sheet: SheetId,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub enum UnMutRef {
    A1ReferenceRange(UnMutA1ReferenceRange),
    A1Reference(UnMutA1Reference),
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub enum UnMutA1Reference {
    A1ColumnRange(UnMutColRange),
    A1RowRange(UnMutRowRange),
    Addr(UnMutAddress),
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct UnMutA1ReferenceRange {
    pub start: UnMutAddress,
    pub end: UnMutAddress,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnMutAddress {
    pub row: usize,
    pub row_abs: bool,
    pub col: usize,
    pub col_abs: bool,
}

impl Hash for UnMutAddress {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.row.hash(state);
        self.col.hash(state);
    }
}

#[derive(Debug, Clone, Eq)]
pub struct UnMutRowRange {
    pub start: usize,
    pub start_abs: bool,
    pub end: usize,
    pub end_abs: bool,
}

impl Hash for UnMutRowRange {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.start.hash(state);
        self.end.hash(state);
    }
}

impl PartialEq for UnMutRowRange {
    fn eq(&self, other: &Self) -> bool {
        self.start == other.start && self.end == other.end
    }
}

#[derive(Debug, Clone, Eq)]
pub struct UnMutColRange {
    pub start: usize,
    pub start_abs: bool,
    pub end: usize,
    pub end_abs: bool,
}

impl Hash for UnMutColRange {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.start.hash(state);
        self.end.hash(state);
    }
}

impl PartialEq for UnMutColRange {
    fn eq(&self, other: &Self) -> bool {
        self.start == other.start && self.end == other.end
    }
}

#[cfg(test)]
mod tests {
    use super::RowRange;
    use std::collections::HashMap;

    #[test]
    fn row_range_hash() {
        let rr1 = RowRange {
            start: 2,
            start_abs: false,
            end: 1,
            end_abs: true,
        };
        let rr2 = RowRange {
            start: 2,
            start_abs: true,
            end: 1,
            end_abs: false,
        };
        let mut data = HashMap::<RowRange, u32>::new();
        data.insert(rr1, 10);
        if let Some(r) = data.get(&rr2) {
            assert_eq!(r.clone(), 10);
        } else {
            panic!()
        }
    }
}
