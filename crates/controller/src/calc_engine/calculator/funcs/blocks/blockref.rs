use logisheets_base::matrix_value::MatrixValue;
use logisheets_parser::ast;

use crate::calc_engine::{
    calculator::calc_vertex::{CalcValue, CalcVertex, Value},
    connector::Connector,
};

use super::blockrefs;

/// Entry point for `PureNode::BlockRef` evaluation. Both `Single` (BLOCKREF /
/// BLOCKREFB) and `Multi` (BLOCKREFS / BLOCKREFSB) forms now share one
/// dispatch — the legacy distinction between `*` and `*B` was just a parsing
/// convention and disappears once ids are resolved at parse time.
pub fn calc_block_ref<C>(node: &ast::BlockRefNode, fetcher: &mut C) -> CalcVertex
where
    C: Connector,
{
    match node {
        ast::BlockRefNode::Single {
            sheet_id,
            block_id,
            field_id,
            key,
            ..
        } => calc_single(*sheet_id, *block_id, *field_id, key, fetcher),
        ast::BlockRefNode::Window {
            sheet_id,
            block_id,
            field_id,
            key,
            count,
        } => calc_window(*sheet_id, *block_id, *field_id, key, count, fetcher),
        ast::BlockRefNode::Multi {
            sheet_id,
            block_id,
            key_condition,
            field_condition,
            ..
        } => blockrefs::calc_multi(
            *sheet_id,
            *block_id,
            key_condition,
            field_condition,
            fetcher,
        ),
    }
}

fn calc_single<C>(
    sheet_id: logisheets_base::SheetId,
    block_id: logisheets_base::BlockId,
    field_id: logisheets_base::BlockFieldId,
    key: &ast::Node,
    fetcher: &mut C,
) -> CalcVertex
where
    C: Connector,
{
    let Some(key_text) = key_text(key, fetcher) else {
        return CalcVertex::from_error(ast::Error::Value);
    };

    let result = fetcher.resolve_by_block_field_id(sheet_id, block_id, &key_text, field_id);
    let (resolved_sheet, cell_id) = match result {
        Some(v) => v,
        None => return CalcVertex::from_error(ast::Error::Value),
    };
    match fetcher.get_block_cell_value(resolved_sheet, cell_id) {
        Some(value) => CalcVertex::Value(value),
        None => CalcVertex::from_error(ast::Error::Value),
    }
}

/// The runtime `key` expression as the text a block's keys are compared
/// with. It might be a literal string or a cell reference like `A1`.
fn key_text<C: Connector>(key: &ast::Node, fetcher: &mut C) -> Option<String> {
    let key_vertex = crate::calc_engine::calculator::calculator::calc_node(key, fetcher);
    match fetcher.get_calc_value(key_vertex) {
        CalcValue::Scalar(Value::Text(t)) => Some(t),
        CalcValue::Scalar(Value::Number(n)) => Some(n.to_string()),
        CalcValue::Scalar(Value::Boolean(b)) => Some(if b { "TRUE" } else { "FALSE" }.to_string()),
        _ => None,
    }
}

/// BLOCKWINDOW: a column of the field's values over the window, oldest first.
/// A record with no value in the field reads as blank, as an empty cell in a
/// range does, so the window keeps its length and COUNT sees the gap.
fn calc_window<C>(
    sheet_id: logisheets_base::SheetId,
    block_id: logisheets_base::BlockId,
    field_id: logisheets_base::BlockFieldId,
    key: &ast::Node,
    count: &ast::Node,
    fetcher: &mut C,
) -> CalcVertex
where
    C: Connector,
{
    let Some(key_text) = key_text(key, fetcher) else {
        return CalcVertex::from_error(ast::Error::Value);
    };
    let count_vertex = crate::calc_engine::calculator::calculator::calc_node(count, fetcher);
    let count = match fetcher.get_calc_value(count_vertex) {
        CalcValue::Scalar(Value::Number(n)) if n >= 1. => n.trunc() as usize,
        CalcValue::Scalar(Value::Error(e)) => return CalcVertex::from_error(e),
        _ => return CalcVertex::from_error(ast::Error::Value),
    };
    let Some(cells) = fetcher.block_window(sheet_id, block_id, field_id, &key_text, count) else {
        return CalcVertex::from_error(ast::Error::Value);
    };
    let column = cells
        .into_iter()
        .map(|c| match fetcher.get_block_cell_value(sheet_id, c) {
            Some(CalcValue::Scalar(v)) => vec![v],
            _ => vec![Value::Blank],
        })
        .collect::<Vec<_>>();
    CalcVertex::Value(CalcValue::Range(MatrixValue::from(column)))
}
