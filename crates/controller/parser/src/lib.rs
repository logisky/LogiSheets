//! Excel formula parser: turns `logisheets_lexer` pairs into an id-based AST
//! ([`ast::Node`]) and back ([`unparse`]).
//!
//! Parsing resolves every sheet, cell, range, name, function and block
//! reference to the engine's stable ids through a [`context::ContextTrait`]
//! (the controller implements it), minting ids as needed — so parsing mutates
//! the context and the AST survives rows moving and sheets being renamed.
//! Operator precedence and associativity follow Excel (see `CLIMBER`).
//!
//! Entry point: [`Parser::parse`]. Block-schema templates with `#KEY`,
//! `#FIELD(...)` and `#PLACEHOLDER` go through [`Parser::scan_placeholders`]
//! and [`Parser::parse_with_substitutes`].

pub mod ast;
mod climber;
pub mod context;
pub mod errors;
mod reference;
#[cfg(test)]
mod test_utils;
pub mod unparse;

#[macro_use]
extern crate lazy_static;
use crate::climber::{Assoc, Climber, ClimberBuilder, Operator};
use context::ContextTrait;
use errors::ParseError;
use logisheets_base::{SheetId, id_fetcher::IdFetcherTrait};
use logisheets_lexer::*;
use pest::iterators::Pair;
use reference::build_cell_reference;
use regex::Regex;
use std::collections::HashSet;

type Result<T> = std::result::Result<T, ParseError>;
lazy_static! {
    // Precedence tiers (low binds looser). Operators in the SAME tier share a
    // level so they evaluate left-to-right — the previous code auto-incremented
    // per `.op()`, giving `*` a tighter bind than `/` (and `+` looser than `-`,
    // etc.), so `a/b*c` wrongly parsed as `a/(b*c)`. Tiers match Excel.
    static ref CLIMBER: Climber<Rule> = ClimberBuilder::new()
        .op(Operator::new(Rule::comma, 0, Assoc::Left))
        // comparison operators — all equal
        .op(Operator::new(Rule::ge_op, 1, Assoc::Left))
        .op(Operator::new(Rule::gt_op, 1, Assoc::Left))
        .op(Operator::new(Rule::le_op, 1, Assoc::Left))
        .op(Operator::new(Rule::lt_op, 1, Assoc::Left))
        .op(Operator::new(Rule::neq_op, 1, Assoc::Left))
        .op(Operator::new(Rule::eq_op, 1, Assoc::Left))
        .op(Operator::new(Rule::concat_op, 2, Assoc::Left))
        // addition / subtraction — equal
        .op(Operator::new(Rule::minus_op, 3, Assoc::Left))
        .op(Operator::new(Rule::plus_op, 3, Assoc::Left))
        // multiplication / division — equal
        .op(Operator::new(Rule::div_op, 4, Assoc::Left))
        .op(Operator::new(Rule::multiply_op, 4, Assoc::Left))
        .op(Operator::new(Rule::exp_op, 5, Assoc::Left))
        .op(Operator::new(Rule::postfix_op, 6, Assoc::Postfix))
        .op(Operator::new(Rule::prefix_op, 7, Assoc::Prefix))
        .op(Operator::new(Rule::space_op, 8, Assoc::Left))
        .op(Operator::new(Rule::colon_op, 9, Assoc::Left))
        .build();
    static ref WORKSHEET_PREIFX_REGEX: Regex =
        Regex::new(r#"'?(\[(.+?)\])?((.+?):)?(.+?)'?!"#).unwrap();
    static ref COLUMN_REGEX: Regex = Regex::new(r#"(\$)?([A-Z]+)"#).unwrap();
    static ref ROW_REGEX: Regex = Regex::new(r#"(\$)?([0-9]+)"#).unwrap();
}

/// One of the three template-placeholder kinds that
/// [`Parser::parse_with_substitutes`] can substitute. The resolver
/// closure receives a borrowed view (so `FieldRef` carries the field
/// name without re-allocating).
pub enum PlaceholderKind<'a> {
    /// Validation-style `#PLACEHOLDER`.
    Placeholder,
    /// Template `#KEY` — this row's key value.
    Key,
    /// Template `#FIELD("name")` — a field of this cell's own block:
    /// the same row when the key is `None`, otherwise the row carrying
    /// that key.
    FieldRef(&'a str, Option<&'a str>),
}

/// Owned counterpart of [`PlaceholderKind`], usable as a map key.
/// [`Parser::scan_placeholders`] reports what a template needs in
/// this form so a caller can resolve every placeholder up front — with
/// full `&mut context` access — and then hand `parse_with_substitutes` a
/// plain lookup. A key-addressed `#FIELD` has to mint a range id to
/// build its replacement node, which the single-pass resolver cannot do
/// while the parser still holds the context.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Placeholder {
    Placeholder,
    Key,
    FieldRef(String, Option<String>),
}

impl PlaceholderKind<'_> {
    pub fn to_owned(&self) -> Placeholder {
        match self {
            PlaceholderKind::Placeholder => Placeholder::Placeholder,
            PlaceholderKind::Key => Placeholder::Key,
            PlaceholderKind::FieldRef(name, key) => {
                Placeholder::FieldRef(name.to_string(), key.map(str::to_string))
            }
        }
    }
}

/// Stateless; all state lives in the context passed to each call.
pub struct Parser {}

impl Parser {
    /// Parse a formula body — WITHOUT the leading `=`; surrounding whitespace
    /// is trimmed. `curr_sheet` is the sheet unqualified references resolve
    /// against.
    ///
    /// `None` only when the text does not lex. A reference that lexes but
    /// cannot be resolved (e.g. a range covering part of a block) does not
    /// fail the parse: it becomes a `#REF!` value node, so the formula is
    /// stored and evaluates to an error.
    pub fn parse<T>(&self, f: &str, curr_sheet: SheetId, context: &mut T) -> Option<ast::Node>
    where
        T: ContextTrait,
    {
        let pair = lex(f.trim())?;
        let formula = pair.into_inner().next()?;
        Some(self.parse_from_pair(formula, curr_sheet, context, false))
    }

    /// Report every template placeholder a formula body mentions, without
    /// resolving any references — this is a lex-only pass, so it needs no
    /// context. Callers use it to resolve the placeholders they care about
    /// up front (which for a key-addressed `#FIELD` means minting range
    /// ids, hence `&mut context`) and then feed the results to
    /// [`Parser::parse_with_substitutes`] as a plain lookup.
    ///
    /// Returns `None` only when the body does not lex at all.
    pub fn scan_placeholders(&self, f: &str) -> Option<HashSet<Placeholder>> {
        let top = lex(f.trim())?;
        let mut out = HashSet::new();
        for pair in top.into_inner().flatten() {
            match pair.as_rule() {
                Rule::key_placeholder => {
                    out.insert(Placeholder::Key);
                }
                Rule::field_placeholder => {
                    let mut args = pair.into_inner().map(|inner| {
                        let raw = inner.as_str();
                        if raw.len() >= 2 {
                            raw[1..raw.len() - 1].replace("\"\"", "\"")
                        } else {
                            String::new()
                        }
                    });
                    let name = args.next().unwrap_or_default();
                    out.insert(Placeholder::FieldRef(name, args.next()));
                }
                Rule::error_constant => {
                    if pair.as_str() == "#PLACEHOLDER" {
                        out.insert(Placeholder::Placeholder);
                    }
                }
                _ => {}
            }
        }
        Some(out)
    }

    /// [`Parser::parse_with_substitutes`] specialised to `#PLACEHOLDER` only,
    /// replacing each occurrence with a clone of `substitude`.
    pub fn parse_with_substitude<T>(
        &self,
        f: &str,
        substitude: &ast::Node,
        curr_sheet: SheetId,
        context: &mut T,
    ) -> Option<ast::Node>
    where
        T: ContextTrait,
    {
        let sub = substitude.clone();
        self.parse_with_substitutes(f, curr_sheet, context, &|kind| match kind {
            PlaceholderKind::Placeholder => Some(sub.clone()),
            _ => None,
        })
    }

    /// Generalized AST-level substitution. After a normal parse, walks
    /// the AST and replaces every template-placeholder node (the three
    /// dedicated `ast::Error` variants — `Placeholder`, `Key`,
    /// `FieldRef(name)`) with whatever the resolver returns. Resolvers
    /// can selectively handle a subset; nodes left untouched stay as
    /// the original Error value (and would surface as `#NAME?` at
    /// evaluation time).
    pub fn parse_with_substitutes<T, R>(
        &self,
        f: &str,
        curr_sheet: SheetId,
        context: &mut T,
        resolver: &R,
    ) -> Option<ast::Node>
    where
        T: ContextTrait,
        R: Fn(PlaceholderKind<'_>) -> Option<ast::Node>,
    {
        let formula = self.parse(f, curr_sheet, context)?;

        let visitor = |node: ast::Node| match &node.pure {
            ast::PureNode::Value(ast::Value::Error(error)) => match error {
                ast::Error::Placeholder => resolver(PlaceholderKind::Placeholder).unwrap_or(node),
                ast::Error::Key => resolver(PlaceholderKind::Key).unwrap_or(node),
                ast::Error::FieldRef(b) => {
                    let (name, key) = &**b;
                    resolver(PlaceholderKind::FieldRef(name, key.as_deref())).unwrap_or(node)
                }
                _ => node,
            },
            _ => node,
        };
        Some(formula.accept(&visitor))
    }

    fn parse_from_pair<T>(
        &self,
        formula: Pair<Rule>,
        curr_sheet: SheetId,
        context: &mut T,
        bracket: bool,
    ) -> ast::Node
    where
        T: ContextTrait,
    {
        let ast = CLIMBER.climb(
            formula.into_inner(),
            |pair: Pair<Rule>| self.primary(pair, curr_sheet, context),
            |lhs: ast::Node, pair: Pair<Rule>, rhs: ast::Node| -> ast::Node {
                let infix_op = match pair.as_rule() {
                    Rule::colon_op => ast::InfixOperator::Colon,
                    Rule::space_op => ast::InfixOperator::Space,
                    Rule::exp_op => ast::InfixOperator::Exp,
                    Rule::multiply_op => ast::InfixOperator::Multiply,
                    Rule::div_op => ast::InfixOperator::Divide,
                    Rule::plus_op => ast::InfixOperator::Plus,
                    Rule::minus_op => ast::InfixOperator::Minus,
                    Rule::concat_op => ast::InfixOperator::Concat,
                    Rule::eq_op => ast::InfixOperator::Eq,
                    Rule::neq_op => ast::InfixOperator::Neq,
                    Rule::lt_op => ast::InfixOperator::Lt,
                    Rule::le_op => ast::InfixOperator::Le,
                    Rule::gt_op => ast::InfixOperator::Gt,
                    Rule::ge_op => ast::InfixOperator::Ge,
                    _ => unreachable!(),
                };
                let op = ast::Operator::Infix(infix_op);
                let args = vec![lhs, rhs];
                let pure = ast::PureNode::Func(ast::Func {
                    op,
                    args: args.into(),
                });
                ast::Node { pure, bracket }
            },
            |pair: Pair<Rule>, rhs: ast::Node| -> ast::Node {
                match pair.as_rule() {
                    Rule::prefix_op => {
                        let op = match pair.as_str().trim() {
                            "-" => ast::Operator::Prefix(ast::PrefixOperator::Minus),
                            "+" => ast::Operator::Prefix(ast::PrefixOperator::Plus),
                            _ => ast::Operator::Prefix(ast::PrefixOperator::Minus),
                        };
                        let args = vec![rhs];
                        let func = ast::Func {
                            op,
                            args: args.into(),
                        };
                        let pure = ast::PureNode::Func(func);
                        ast::Node { pure, bracket }
                    }
                    _ => unreachable!(),
                }
            },
            |lhs: ast::Node, pair: Pair<Rule>| -> ast::Node {
                match pair.as_rule() {
                    Rule::postfix_op => {
                        let op = ast::Operator::Postfix(ast::PostfixOperator::Percent);
                        let args = vec![lhs];
                        let func = ast::Func {
                            op,
                            args: args.into(),
                        };
                        let pure = ast::PureNode::Func(func);
                        ast::Node { pure, bracket }
                    }
                    _ => unreachable!(),
                }
            },
        );
        ast
    }

    fn primary<T>(&self, pair: Pair<Rule>, curr_sheet: SheetId, context: &mut T) -> ast::Node
    where
        T: ContextTrait,
    {
        match pair.as_rule() {
            Rule::expression => self.parse_from_pair(pair, curr_sheet, context, false),
            Rule::logical_constant => {
                let pure = build_bool(pair);
                ast::Node {
                    pure,
                    bracket: false,
                }
            }
            Rule::error_constant => {
                let pure = build_error(pair);
                ast::Node {
                    pure,
                    bracket: false,
                }
            }
            // Template placeholders — produced as Error::Key /
            // Error::FieldRef(name) nodes. `parse_with_substitutes`
            // visits the AST and replaces them with concrete nodes
            // (Reference / Text) when called by template-aware sites
            // (e.g. block-cell formula input). If left in place they
            // surface as #NAME? at evaluation time.
            Rule::key_placeholder => ast::Node {
                pure: ast::PureNode::Value(ast::Value::Error(ast::Error::Key)),
                bracket: false,
            },
            Rule::field_placeholder => {
                // One string_constant for `#FIELD("name")`, two for the
                // key-addressed `#FIELD("name", "key")`.
                let mut args = pair.into_inner().map(|inner| {
                    let raw = inner.as_str();
                    // Strip the surrounding quotes and unescape `""` → `"`.
                    if raw.len() >= 2 {
                        raw[1..raw.len() - 1].replace("\"\"", "\"")
                    } else {
                        String::new()
                    }
                });
                let name = args.next().unwrap_or_default();
                let key = args.next();
                ast::Node {
                    pure: ast::PureNode::Value(ast::Value::Error(ast::Error::FieldRef(Box::new(
                        (name, key),
                    )))),
                    bracket: false,
                }
            }
            Rule::string_constant => {
                let pure = build_string_constant(pair);
                ast::Node {
                    pure,
                    bracket: false,
                }
            }
            Rule::numerical_constant => {
                let pure = build_numerical_constant(pair);
                ast::Node {
                    pure,
                    bracket: false,
                }
            }
            Rule::cell_reference => {
                let pure = build_cell_reference(pair, curr_sheet, context)
                    .unwrap_or(ast::PureNode::Value(ast::Value::Error(ast::Error::Ref)));
                ast::Node {
                    pure,
                    bracket: false,
                }
            }
            Rule::expression_bracket => {
                let rule = pair.into_inner().next().unwrap();
                self.parse_from_pair(rule, curr_sheet, context, true)
            }
            Rule::function_call => {
                let pure = self.build_func_call(pair, curr_sheet, context);
                ast::Node {
                    pure,
                    bracket: false,
                }
            }
            Rule::name => {
                let n = build_name_with_prefix(pair, context);
                let pure = match n {
                    Some(r) => ast::PureNode::Reference(r),
                    None => ast::PureNode::Value(ast::Value::Error(ast::Error::Ref)),
                };
                ast::Node {
                    pure,
                    bracket: false,
                }
            }
            Rule::array_constant => ast::Node {
                pure: build_array_constant(pair),
                bracket: false,
            },
            _ => {
                println!("{:?}", pair.as_str());
                println!("{:?}", pair.as_rule());
                unimplemented!()
            }
        }
    }

    fn build_func_call<T>(
        &self,
        pair: Pair<Rule>,
        curr_sheet: SheetId,
        context: &mut T,
    ) -> ast::PureNode
    where
        T: ContextTrait,
    {
        let mut iter = pair.into_inner();
        let func_name = iter.next().unwrap().as_str().to_string();
        let mut args: Vec<ast::Node> = vec![];
        while iter.peek().is_some() {
            let arg = iter.next().unwrap();
            let arg_node = self.build_arg(arg, curr_sheet, context);
            args.push(arg_node);
        }

        // BLOCKREF / BLOCKREFS / BLOCKREFB / BLOCKREFSB get folded into a
        // dedicated BlockRef AST node with stable ids. Parse-time substitution
        // is what makes these formulas survive ref-name and field renames.
        let upper = func_name.to_uppercase();
        match upper.as_str() {
            "BLOCKREF" => {
                if let Some(node) = build_blockref_by_name(&args, false, context) {
                    return node;
                }
            }
            "BLOCKREFS" => {
                if let Some(node) = build_blockrefs_by_name(args.clone(), context) {
                    return node;
                }
            }
            "BLOCKREFB" => {
                if let Some(node) = build_blockref_by_id(&args, context) {
                    return node;
                }
            }
            "BLOCKREFSB" => {
                if let Some(node) = build_blockrefs_by_id(args.clone(), context) {
                    return node;
                }
            }
            "BLOCKWINDOW" => {
                if let Some(node) = build_blockwindow(&args, context) {
                    return node;
                }
            }
            _ => {}
        }

        let op = ast::Operator::Function(context.fetch_func_id(&func_name));
        let func = ast::Func {
            op,
            args: args.into(),
        };
        ast::PureNode::Func(func)
    }

    fn build_arg<T>(&self, pair: Pair<Rule>, curr_sheet: SheetId, context: &mut T) -> ast::Node
    where
        T: ContextTrait,
    {
        match pair.as_rule() {
            Rule::expression => self.parse_from_pair(pair, curr_sheet, context, false),
            Rule::comma_node => {
                let mut args = Vec::<ast::Node>::new();
                pair.into_inner().for_each(|p| match p.as_rule() {
                    Rule::expression => {
                        let n = self.build_arg(p, curr_sheet, context);
                        args.push(n);
                    }
                    Rule::comma_node => {
                        let n = self.build_arg(p, curr_sheet, context);
                        args.push(n);
                    }
                    _ => {}
                });
                let op = ast::Operator::Comma;
                let func = ast::Func {
                    op,
                    args: args.into(),
                };
                ast::Node {
                    pure: ast::PureNode::Func(func),
                    bracket: false,
                }
            }
            Rule::empty_arg => ast::Node {
                pure: ast::PureNode::Value(ast::Value::Blank),
                bracket: false,
            },
            _ => unreachable!(),
        }
    }
}

/// A numeric literal's value, read from the whole literal at once.
///
/// It used to be reassembled from the pieces the grammar splits out —
/// `(integer as i32 as f64 + ".frac".parse()) * 10^exponent` — which is wrong
/// three separate ways:
///
/// * the integer part went through `i32`, so `3000000000` silently became `0`
///   (`parse::<i32>().unwrap_or(0)`) and `12345678901.5` became `0.5`;
/// * the exponent was applied as a multiply, so `1.7976931348623157E308`
///   overflowed to infinity and `1e-320` flushed to zero, neither of which is
///   what the literal denotes;
/// * even in range, adding the two halves rounds twice. `4.778` came out as
///   4.7780000000000005 — one ulp above the correctly rounded double — and one
///   ulp in an exponent is not small: `566.5^4.778` landed 41 ulps away from
///   the true power, which `MOD(...,1)` then magnified into the whole answer
///   (0.2637 against 0.3438).
///
/// `str::parse::<f64>` is correctly rounded and handles every shape the grammar
/// admits (`1.5`, `1.`, `.5`, `1e-3`, `1.5E+3`), so hand it the literal whole.
fn parse_number(s: &str) -> Option<f64> {
    // `parse` also accepts `inf`/`NaN`, which the grammar never produces, and
    // reports an out-of-range literal as infinity; neither is a value a cell
    // should hold, so they become an error rather than a number.
    s.trim().parse::<f64>().ok().filter(|v| v.is_finite())
}

fn build_name_with_prefix<T>(pair: Pair<Rule>, id_fetcher: &mut T) -> Option<ast::CellReference>
where
    T: IdFetcherTrait,
{
    let mut p_iter = pair.into_inner();
    let first = p_iter.next().unwrap();
    match first.as_rule() {
        Rule::workbook_name => {
            let book_name = &Some(first.as_str());
            let second = p_iter.next().unwrap().as_str();
            let name_id = id_fetcher.fetch_name_id(book_name, second);
            Some(ast::CellReference::Name(name_id))
        }
        Rule::name_characters => {
            let n = first.as_str();
            let name_id = id_fetcher.fetch_name_id(&None, n);
            Some(ast::CellReference::Name(name_id))
        }
        _ => unreachable!(),
    }
}

fn build_bool(pair: Pair<Rule>) -> ast::PureNode {
    // The grammar matches TRUE / FALSE in any case.
    if pair.as_str().eq_ignore_ascii_case("TRUE") {
        let value = ast::Value::Boolean(true);
        ast::PureNode::Value(value)
    } else {
        let value = ast::Value::Boolean(false);
        ast::PureNode::Value(value)
    }
}

fn build_error(pair: Pair<Rule>) -> ast::PureNode {
    let error = match pair.as_str() {
        "#DIV/0!" => ast::Error::Div0,
        "#N/A" => ast::Error::Na,
        "#NAME?" => ast::Error::Name,
        "#NULL!" => ast::Error::Null,
        "#NUM!" => ast::Error::Num,
        "#REF!" => ast::Error::Ref,
        "#VALUE!" => ast::Error::Value,
        "#GETTING_DATA" => ast::Error::GettingData,
        "#PLACEHOLDER" => ast::Error::Placeholder,
        _ => unreachable!(),
    };
    ast::PureNode::Value(ast::Value::Error(error))
}

fn build_string_constant(pair: Pair<Rule>) -> ast::PureNode {
    let v = pair.as_str().trim_matches('"').to_string();
    ast::PureNode::Value(ast::Value::Text(v.into()))
}

// Below: BlockRef parse-time helpers. They take the already-parsed argument
// nodes, peel off the literal `ref_name`/`field` strings (or sheet/block id
// numbers for the *B variants), call the resolver to get stable ids, and emit
// a `PureNode::BlockRef` if everything resolves. On failure we return `None`
// so the caller falls back to the generic function call path — that surfaces
// as `#NAME?` at calc time, which is the expected UX for a typo or for a
// formula typed before the schema was bound.

fn extract_string_literal(node: &ast::Node) -> Option<String> {
    match &node.pure {
        ast::PureNode::Value(ast::Value::Text(s)) => Some(s.to_string()),
        _ => None,
    }
}

fn extract_number_literal(node: &ast::Node) -> Option<f64> {
    match &node.pure {
        ast::PureNode::Value(ast::Value::Number(n)) => Some(*n),
        _ => None,
    }
}

fn build_blockref_by_name<T>(
    args: &[ast::Node],
    by_block: bool,
    context: &T,
) -> Option<ast::PureNode>
where
    T: ContextTrait,
{
    if by_block || args.len() != 3 {
        return None;
    }
    let ref_name = extract_string_literal(args.get(0)?)?;
    let field = extract_string_literal(args.get(2)?)?;
    let (sheet_id, block_id) = context.resolve_block_ref_name(&ref_name)?;
    let field_id = context.resolve_block_field(sheet_id, block_id, &field)?;
    let key = args.get(1)?.clone();
    Some(ast::PureNode::BlockRef(Box::new(
        ast::BlockRefNode::Single {
            sheet_id,
            block_id,
            field_id,
            by_block: false,
            key: Box::new(key),
        },
    )))
}

/// BLOCKWINDOW(ref, key, field, count). Like BLOCKREF, the ref name and the
/// field must be literals: they become ids here.
fn build_blockwindow<T>(args: &[ast::Node], context: &T) -> Option<ast::PureNode>
where
    T: ContextTrait,
{
    if args.len() != 4 {
        return None;
    }
    let ref_name = extract_string_literal(args.get(0)?)?;
    let field = extract_string_literal(args.get(2)?)?;
    let (sheet_id, block_id) = context.resolve_block_ref_name(&ref_name)?;
    let field_id = context.resolve_block_field(sheet_id, block_id, &field)?;
    Some(ast::PureNode::BlockRef(Box::new(
        ast::BlockRefNode::Window {
            sheet_id,
            block_id,
            field_id,
            key: Box::new(args.get(1)?.clone()),
            count: Box::new(args.get(3)?.clone()),
        },
    )))
}

fn build_blockref_by_id<T>(args: &[ast::Node], context: &T) -> Option<ast::PureNode>
where
    T: ContextTrait,
{
    // BLOCKREFB(sheet_id, block_id, key, field) — sheet/block come in as
    // numeric literals from the formula bar; field still resolves to id.
    if args.len() != 4 {
        return None;
    }
    let sheet_id = extract_number_literal(args.get(0)?)? as logisheets_base::SheetId;
    let block_id = extract_number_literal(args.get(1)?)? as logisheets_base::BlockId;
    let field = extract_string_literal(args.get(3)?)?;
    let field_id = context.resolve_block_field(sheet_id, block_id, &field)?;
    let key = args.get(2)?.clone();
    Some(ast::PureNode::BlockRef(Box::new(
        ast::BlockRefNode::Single {
            sheet_id,
            block_id,
            field_id,
            by_block: true,
            key: Box::new(key),
        },
    )))
}

fn build_blockrefs_by_name<T>(args: Vec<ast::Node>, context: &T) -> Option<ast::PureNode>
where
    T: ContextTrait,
{
    if args.len() != 3 {
        return None;
    }
    let mut iter = args.into_iter();
    let ref_node = iter.next()?;
    let key_condition = iter.next()?;
    let field_condition = iter.next()?;
    let ref_name = extract_string_literal(&ref_node)?;
    let (sheet_id, block_id) = context.resolve_block_ref_name(&ref_name)?;
    Some(ast::PureNode::BlockRef(Box::new(
        ast::BlockRefNode::Multi {
            sheet_id,
            block_id,
            by_block: false,
            key_condition: Box::new(key_condition),
            field_condition: Box::new(field_condition),
        },
    )))
}

fn build_blockrefs_by_id<T>(args: Vec<ast::Node>, _context: &T) -> Option<ast::PureNode>
where
    T: ContextTrait,
{
    if args.len() != 4 {
        return None;
    }
    let mut iter = args.into_iter();
    let sheet_node = iter.next()?;
    let block_node = iter.next()?;
    let key_condition = iter.next()?;
    let field_condition = iter.next()?;
    let sheet_id = extract_number_literal(&sheet_node)? as logisheets_base::SheetId;
    let block_id = extract_number_literal(&block_node)? as logisheets_base::BlockId;
    Some(ast::PureNode::BlockRef(Box::new(
        ast::BlockRefNode::Multi {
            sheet_id,
            block_id,
            by_block: true,
            key_condition: Box::new(key_condition),
            field_condition: Box::new(field_condition),
        },
    )))
}

/// Build `{1,2;3,4}` into a row-major matrix of literal values.
///
/// This used to keep only the first element and discard the rest, so
/// `=SUM({1,2,3})` quietly evaluated to 1 — a wrong number rather than an
/// error, which is the worst way for a calculation engine to fail.
///
/// An array constant contains only constants by grammar, so every element
/// resolves to a literal `Value` here and nothing can reference a cell. Excel
/// requires the rows to be the same width; a ragged literal is padded with
/// `Blank` so the matrix stays rectangular for the calc layer. A nested array
/// (`{1,{2,3}}`) is not legal in Excel and becomes `#VALUE!`.
fn build_array_constant(pair: Pair<Rule>) -> ast::PureNode {
    let mut rows: Vec<Vec<ast::Value>> = Vec::new();
    for list in pair.into_inner() {
        // `array_constant` wraps a single `constant_list_rows`.
        if list.as_rule() != Rule::constant_list_rows {
            continue;
        }
        for row in list.into_inner() {
            // The `comma` separators are visible nodes in the tree, so keep
            // only the elements themselves.
            rows.push(
                row.into_inner()
                    .filter(|p| p.as_rule() != Rule::comma)
                    .map(array_element)
                    .collect(),
            );
        }
    }
    let width = rows.iter().map(|r| r.len()).max().unwrap_or(0);
    if rows.is_empty() || width == 0 {
        return ast::PureNode::Value(ast::Value::Error(ast::Error::Value));
    }
    for row in rows.iter_mut() {
        row.resize(width, ast::Value::Blank);
    }
    ast::PureNode::ArrayConstant(rows)
}

/// One element of an array constant, as a literal value.
fn array_element(pair: Pair<Rule>) -> ast::Value {
    let pure = match pair.as_rule() {
        Rule::numerical_constant => build_numerical_constant(pair),
        Rule::logical_constant => build_bool(pair),
        Rule::error_constant => build_error(pair),
        Rule::string_constant => build_string_constant(pair),
        // Anything else (a nested array, a stray placeholder) has no meaning
        // inside a literal array.
        _ => ast::PureNode::Value(ast::Value::Error(ast::Error::Value)),
    };
    match pure {
        ast::PureNode::Value(v) => v,
        _ => ast::Value::Error(ast::Error::Value),
    }
}

fn build_numerical_constant(pair: Pair<Rule>) -> ast::PureNode {
    let num = parse_number(pair.as_str());
    num.map_or(
        ast::PureNode::Value(ast::Value::Error(ast::Error::Unspecified)),
        |v| ast::PureNode::Value(ast::Value::Number(v)),
    )
}

#[cfg(test)]
mod tests {
    use super::Parser;
    use super::ast;
    use super::parse_number;
    use crate::context::Context;
    use crate::test_utils::TestIdFetcher;
    use crate::test_utils::TestVertexFetcher;

    /// Exact equality on purpose. A literal has one correctly rounded double,
    /// and a tolerance here would have accepted the old reassembly-from-parts
    /// that put `4.778` one ulp too high.
    #[test]
    fn parse_number_test() {
        for (input, expected) in [
            ("3.14", 3.14),
            ("3.14e+11", 3.14e+11),
            ("3e+11", 3e+11),
            (".3", 0.3),
            ("3", 3.0),
            ("3.2", 3.2),
            ("3.", 3.0),
            ("3.14E11", 3.14e11),
            ("1.5e-3", 1.5e-3),
            // One ulp apart: reconstructing the value from its pieces rounds
            // twice and cannot tell these two literals apart.
            ("4.778", 4.778),
            ("1.0000000000000002", 1.0000000000000002),
            // Wider than i32, which the integer part used to be squeezed into.
            ("3000000000", 3e9),
            ("12345678901.5", 12345678901.5),
            ("123456789012345678", 123456789012345678.0),
            // Applying the exponent as a multiply overflowed / flushed these.
            ("1.7976931348623157E308", 1.7976931348623157e308),
            ("1e-320", 1e-320),
        ] {
            assert_eq!(parse_number(input), Some(expected), "parsing {input}");
        }
        // Out of range, and the shapes `parse` accepts but the grammar does not.
        for input in ["1e400", "inf", "NaN", ""] {
            assert_eq!(parse_number(input), None, "parsing {input}");
        }
    }

    /// Malformed formulas must come back as `None`, never as a panic.
    ///
    /// The climber used to `panic!()` on four "cannot happen" states — an
    /// expression starting with an infix operator, a non-operator where an
    /// operator was expected, and so on. Those are unreachable through the
    /// grammar, but a bare panic in the formula path takes down the whole engine
    /// instance, and an agent writing formulas hits this path constantly. This
    /// pins the contract: parsing is total over arbitrary input.
    #[test]
    fn malformed_formulas_do_not_panic() {
        let parser = Parser {};
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };

        // Operators in positions the grammar does not allow, unbalanced
        // delimiters, stray tokens, empty and degenerate input.
        let cases = [
            "*5",
            "+",
            ")",
            "(",
            "%",
            "%5",
            "5%%",
            "--5",
            "1 2",
            "1++2",
            "1**2",
            ",",
            "1,,2",
            "SUM(,)",
            "SUM(1,)",
            "^2",
            "2^",
            "<",
            "<>",
            "1<>",
            "&",
            "1&",
            "A1:",
            ":A1",
            "A1::A2",
            "(1",
            "1)",
            "((1)",
            "(1))",
            "SUM(",
            "SUM)",
            "IF(",
            "\"",
            "'",
            ".",
            "..",
            "1..2",
            "-",
            "!",
            "@",
            "~",
            "`",
            "[",
            "]",
            "{",
            "}",
            ";",
            "?",
            "A1!B1",
            "!A1",
            "Sheet1!!A1",
            "BLOCKREF()",
            "BLOCKREFS(1,2)",
            "",
            " ",
            "1 +",
            "+ 1",
            // 3D and external ranges, which unwrapped their endpoints one
            // grammar level too deep.
            "Sheet1:Sheet3!A1:B2",
            "[Book2.xlsx]Sheet1!A1:B2",
            "[Book2.xlsx]Sheet1:Sheet2!A1:B2",
        ];
        for case in cases {
            // The contract is "no panic"; `None` or an AST are both fine.
            let _ = parser.parse(case, 1, &mut context);
        }

        // Deep nesting, to be sure the recursion bottoms out rather than
        // blowing up on a shape no human would write but an agent might.
        let deep = format!("{}1{}", "(".repeat(64), ")".repeat(64));
        let _ = parser.parse(&deep, 1, &mut context);
        let long = format!("1{}", "+1".repeat(256));
        let _ = parser.parse(&long, 1, &mut context);
    }

    #[test]
    fn parse_index_func_test() {
        let parser = Parser {};
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let f1 = "INDEX((A1:B2, C3:D4), 1, 2, 2)";
        let r1 = parser.parse(f1, 1, &mut context).unwrap().pure;
        match r1 {
            ast::PureNode::Func(f) => {
                assert_eq!(f.args.len(), 4);
                let arg1 = f.args.get(0).unwrap();
                match &arg1.pure {
                    ast::PureNode::Func(comma) => match &comma.op {
                        ast::Operator::Comma => {
                            assert_eq!(comma.args.len(), 2);
                        }
                        _ => panic!(),
                    },
                    _ => panic!(),
                }
            }
            _ => panic!(),
        }
    }

    // `*` and `/` (and `+`/`-`) are the same tier and must be left-associative:
    // `10/2*5` is `(10/2)*5`, NOT `10/(2*5)`. Regression for the precedence bug
    // where each operator got its own increasing precedence.
    #[test]
    fn same_tier_operators_are_left_associative() {
        let parser = Parser {};
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        // Return (root infix op, left-arg infix op) for a binary formula.
        let ops = |n: &ast::Node| -> (ast::InfixOperator, ast::InfixOperator) {
            let (rootop, args) = match &n.pure {
                ast::PureNode::Func(f) => match &f.op {
                    ast::Operator::Infix(op) => (op, &f.args),
                    _ => panic!("root not infix"),
                },
                _ => panic!("root not a func"),
            };
            let leftop = match &args[0].pure {
                ast::PureNode::Func(f) => match &f.op {
                    ast::Operator::Infix(op) => op,
                    _ => panic!("left not infix"),
                },
                _ => panic!("left not a func"),
            };
            (rootop.clone(), leftop.clone())
        };
        // 10/2*5 must be (10/2)*5 → root Multiply, left Divide.
        let (root, left) = ops(&parser.parse("10/2*5", 1, &mut context).unwrap());
        assert!(
            matches!(root, ast::InfixOperator::Multiply),
            "root of 10/2*5 must be *"
        );
        assert!(
            matches!(left, ast::InfixOperator::Divide),
            "left of 10/2*5 must be /"
        );
        // 10-2+3 must be (10-2)+3 → root Plus, left Minus.
        let (root, left) = ops(&parser.parse("10-2+3", 1, &mut context).unwrap());
        assert!(
            matches!(root, ast::InfixOperator::Plus),
            "root of 10-2+3 must be +"
        );
        assert!(
            matches!(left, ast::InfixOperator::Minus),
            "left of 10-2+3 must be -"
        );
    }

    #[test]
    fn parse_prefix_op() {
        let parser = Parser {};
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let f1 = "-A1:B$2";
        let r1 = parser.parse(f1, 1, &mut context).unwrap().pure;
        assert!(matches!(r1, ast::PureNode::Func(_)));
        let f1 = "-A1:B$2+2";
        let r1 = parser.parse(f1, 1, &mut context).unwrap().pure;
        match r1 {
            ast::PureNode::Func(func) => {
                assert!(matches!(
                    func.op,
                    ast::Operator::Infix(ast::InfixOperator::Plus),
                ));
            }
            _ => panic!(),
        };
    }

    #[test]
    fn parse_prefix_op2() {
        let parser = Parser {};
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let f1 = "+K96-K97";
        let r1 = parser.parse(f1, 1, &mut context).unwrap().pure;
        match r1 {
            ast::PureNode::Func(func) => {
                assert!(matches!(
                    func.op,
                    ast::Operator::Infix(ast::InfixOperator::Minus)
                ))
            }
            _ => panic!(),
        }
        let f1 = "BD199/+BD5";
        let r1 = parser.parse(f1, 1, &mut context).unwrap().pure;
        match r1 {
            ast::PureNode::Func(func) => {
                assert!(matches!(
                    func.op,
                    ast::Operator::Infix(ast::InfixOperator::Divide)
                ));
                let mut args = func.args.into_iter();
                args.next().unwrap();
                let second = args.next().unwrap();
                match second.pure {
                    ast::PureNode::Func(_) => {}
                    _ => panic!(),
                }
            }
            _ => panic!(),
        }
    }

    #[test]
    fn parse_postfix_op() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f1 = "3.14%";
        let r1 = parser.parse(f1, 1, &mut context).unwrap().pure;
        assert!(matches!(r1, ast::PureNode::Func(_)));
    }

    #[test]
    fn parse_infix_op() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f = "3+3.2";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
        let f = "3-3.2";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
        let f = "3*3.2";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
        let f = "3/3.2";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
        let f = "A1:B2 B2:C3";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
    }

    #[test]
    fn func_call() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f = "SUM(1,2)";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
        let f = "SUM(,2)";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
        let f = "SUM(1,)";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
        let f = "SUM(1:2)";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        match r {
            ast::PureNode::Func(f) => {
                assert_eq!(f.args.len(), 1);
                let arg = f.args.into_iter().next().unwrap();
                assert!(matches!(arg.pure, ast::PureNode::Reference(_)))
            }
            _ => panic!(),
        }
    }

    #[test]
    fn prec() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f = "1+2*3";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        match r {
            ast::PureNode::Func(op) => {
                assert!(matches!(
                    op.op,
                    ast::Operator::Infix(ast::InfixOperator::Plus)
                ));
            }
            _ => panic!(),
        };
        let f = "(1+2)*3";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        match r {
            ast::PureNode::Func(op) => {
                assert!(matches!(
                    op.op,
                    ast::Operator::Infix(ast::InfixOperator::Multiply)
                ));
            }
            _ => panic!(),
        };
    }

    #[test]
    fn lower_case_cell_reference() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f = "c1";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Reference(_)));
    }

    #[test]
    fn implicit_whitespace() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f = "1 + 2 * 3";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        match r {
            ast::PureNode::Func(op) => {
                assert!(matches!(
                    op.op,
                    ast::Operator::Infix(ast::InfixOperator::Plus)
                ));
            }
            _ => panic!(),
        };
        let f = "B2 : B3";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Reference(_)));
        let f = "B2  B3";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
        let f = "SUM( 1  , 2, 3 )";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
    }

    #[test]
    fn composite() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f = "-1 + SUM(1+3.14, 2)% * 3e-4";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        match r {
            ast::PureNode::Func(func) => {
                let ast::Func { op, args: _ } = func;
                assert!(matches!(op, ast::Operator::Infix(ast::InfixOperator::Plus)))
            }
            _ => panic!(),
        };
        let f = "1*(2-3)";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        match r {
            ast::PureNode::Func(func) => {
                let ast::Func { op, args: _ } = func;
                assert!(matches!(
                    op,
                    ast::Operator::Infix(ast::InfixOperator::Multiply)
                ))
            }
            _ => panic!(),
        };
    }

    #[test]
    fn name() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f = "\\costum_name.1";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(
            r,
            ast::PureNode::Reference(ast::CellReference::Name(_)),
        ));
        let f = "workbook.xlsx!\\costum_name.1";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(
            r,
            ast::PureNode::Reference(ast::CellReference::Name(_)),
        ));
    }

    #[test]
    fn constant() {
        let mut id_fetcher = TestIdFetcher {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let parser = Parser {};
        let f = "#N/A";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(
            r,
            ast::PureNode::Value(ast::Value::Error(ast::Error::Na))
        ));
        let f = "FALSE";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(
            r,
            ast::PureNode::Value(ast::Value::Boolean(false))
        ));
        let f = "FALSE";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(
            r,
            ast::PureNode::Value(ast::Value::Boolean(false))
        ));
        let f = "123.e-10";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Value(ast::Value::Number(_))));
        let f = ".123e-10";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Value(ast::Value::Number(_))));
        let f = "\"a\"\"b\"";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Value(ast::Value::Text(_))));
        let f = "1";
        let r = parser.parse(f, 1, &mut context).unwrap().pure;
        assert!(matches!(r, ast::PureNode::Value(ast::Value::Number(_))));
    }

    #[test]
    fn func_with_bool_arg() {
        let parser = Parser {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut id_fetcher = TestIdFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let f = "NORM.S.DIST(2,TRUE)";
        let _ = parser.parse(f, 1, &mut context).unwrap().pure;
    }

    #[test]
    fn parse_with_substitude() {
        let parser = Parser {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut id_fetcher = TestIdFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let substitude = parser.parse("B1", 1, &mut context).unwrap();
        let f = "A1 + #PLACEHOLDER > 12";
        let r = parser
            .parse_with_substitude(f, &substitude, 1, &mut context)
            .unwrap()
            .pure;
        assert!(matches!(r, ast::PureNode::Func(_)));
    }

    #[test]
    fn parse_wrong_formula() {
        let parser = Parser {};
        let mut vertext_fetcher = TestVertexFetcher {};
        let mut id_fetcher = TestIdFetcher {};
        let mut context = Context {
            book_name: "book",
            id_fetcher: &mut id_fetcher,
            vertex_fetcher: &mut vertext_fetcher,
        };
        let f = "=SUM(1)+";
        let r = parser.parse(f, 1, &mut context);
        assert!(r.is_none());
    }
}
