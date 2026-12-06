use logisheets_base::matrix_value::MatrixValue;
use logisheets_parser::ast;

use crate::calc_engine::{
    calculator::{
        calc_vertex::{CalcValue, CalcVertex, Value},
        funcs::condition::{match_condition, parse_condition},
    },
    connector::Connector,
};

/// Multi-cell block reference. The textual ref-name has already been
/// resolved to `(sheet_id, block_id)` at parse time, so this just evaluates
/// the runtime conditions and gathers the matching cells.
pub fn calc_multi<C>(
    sheet_id: logisheets_base::SheetId,
    block_id: logisheets_base::BlockId,
    key_condition: &ast::Node,
    field_condition: &ast::Node,
    fetcher: &mut C,
) -> CalcVertex
where
    C: Connector,
{
    let key_condition_str = match calc_text_arg(key_condition, fetcher) {
        Some(s) => s,
        None => return CalcVertex::from_error(ast::Error::Value),
    };
    let field_condition_str = match calc_text_arg(field_condition, fetcher) {
        Some(s) => s,
        None => return CalcVertex::from_error(ast::Error::Value),
    };

    let cache_key = (
        sheet_id,
        block_id,
        key_condition_str.clone(),
        field_condition_str.clone(),
    );
    if let Some(m) = fetcher.cached_block_range(&cache_key) {
        return CalcVertex::Value(CalcValue::Range(m));
    }

    // Each key arrives with its own key-cell id; rows are resolved by that id
    // below rather than by looking the key text up again (see
    // `resolve_by_key_cell`).
    //
    // `*` takes every row whatever its key, so the key text is never needed:
    // skip rendering it. The text is still fetched for a real key pattern.
    let keys: Vec<(
        String,
        (logisheets_base::SheetId, logisheets_base::BlockCellId),
    )> = if key_condition_str.trim() == "*" {
        fetcher
            .get_all_key_cells_by_block(sheet_id, block_id)
            .into_iter()
            .map(|row| (String::new(), row))
            .collect()
    } else {
        fetcher
            .get_all_keys_by_block(sheet_id, block_id)
            .into_iter()
            .map(|(t, sid, id)| (t, (sid, id)))
            .collect()
    };
    let keys = keys.into_iter();
    let fields = fetcher
        .get_all_fields_by_block(sheet_id, block_id)
        .into_iter();

    let result = calc_matrix(
        fetcher,
        keys,
        fields,
        key_condition_str,
        field_condition_str,
        |fetcher, &(sid, key_cell), field| {
            fetcher.resolve_by_key_cell(sid, block_id, key_cell, field)
        },
    );
    if let CalcVertex::Value(CalcValue::Range(m)) = &result {
        fetcher.cache_block_range(cache_key, m.clone());
    }
    result
}

fn calc_text_arg<C: Connector>(node: &ast::Node, fetcher: &mut C) -> Option<String> {
    let v = crate::calc_engine::calculator::calculator::calc_node(node, fetcher);
    match fetcher.get_calc_value(v) {
        CalcValue::Scalar(Value::Text(t)) => Some(t),
        CalcValue::Scalar(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

pub(crate) fn calc_matrix<C, IKeys, IFields, F>(
    fetcher: &mut C,
    keys: IKeys,
    fields: IFields,
    key_condition_str: String,
    field_condition_str: String,
    resolve: F,
) -> CalcVertex
where
    C: Connector,
    IKeys: Iterator<
        Item = (
            String,
            (logisheets_base::SheetId, logisheets_base::BlockCellId),
        ),
    >,
    IFields: Iterator<Item = String>,
    F: Fn(
        &mut C,
        &(logisheets_base::SheetId, logisheets_base::BlockCellId),
        &String,
    ) -> Option<(logisheets_base::SheetId, logisheets_base::BlockCellId)>,
{
    let key_condition =
        parse_condition(&key_condition_str).ok_or(CalcVertex::from_error(ast::Error::Unspecified));
    if let Err(e) = key_condition {
        return e;
    }
    let key_condition = key_condition.unwrap();
    let key_values = keys
        .filter(|(key, _)| match_condition(&key_condition, &Value::Text(key.clone())))
        .collect::<Vec<_>>();

    let field_condition = parse_condition(&field_condition_str)
        .ok_or(CalcVertex::from_error(ast::Error::Unspecified));
    if let Err(e) = field_condition {
        return e;
    }
    let field_condition = field_condition.unwrap();
    let field_values = fields
        .filter(|field| match_condition(&field_condition, &Value::Text(field.clone())))
        .collect::<Vec<_>>();

    let mut result = vec![];
    for (_, row) in key_values.into_iter() {
        let mut values = vec![];
        for f in field_values.iter() {
            let v = resolve(fetcher, &row, f);
            if let Some((sheet_id, cell_id)) = v {
                let value = fetcher.get_block_cell_value(sheet_id, cell_id);
                if let Some(value) = value {
                    match value {
                        CalcValue::Scalar(value) => values.push(value),
                        _ => {}
                    }
                }
            }
        }
        result.push(values);
    }
    let matrix = MatrixValue::from(result);
    CalcVertex::Value(CalcValue::Range(matrix))
}
