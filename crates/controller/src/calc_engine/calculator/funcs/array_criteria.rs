//! Array criteria for the conditional aggregates (COUNTIF, SUMIF, AVERAGEIF
//! and the *IFS family).
//!
//! Each of those functions is written for one criterion per range and returns
//! one number. Excel also accepts a criterion that is itself an ARRAY —
//! `COUNTIFS(A:A, "x", B:B, D2:D5)` — and then answers once per element,
//! returning an array the same shape as the criterion:
//!
//! ```text
//! SUMPRODUCT((holder="Li")*COUNTIFS(confA,"cashier",confB,posts))
//! ```
//!
//! asks "does any post Li holds conflict with cashier" in one formula, and is
//! the idiom spreadsheets use for a set-membership join.
//!
//! Rather than teach every implementation about arrays, this wraps them: when a
//! criterion argument evaluates to a range, the scalar implementation runs once
//! per element with that element substituted, and the answers are assembled
//! into a matrix. The implementations keep their one-criterion-one-number shape.
//!
//! Shape follows Excel's broadcasting: the result is as large as the largest
//! array criterion in each dimension; a criterion one row (or one column) wide
//! repeats along that dimension; a position past the end of a larger array
//! criterion is `#N/A`. A 1×1 result collapses to a scalar, so a criterion that
//! arrives as a one-cell range behaves exactly as it did before.
//!
//! A cell does not spill (see the no-spill-arrays decision): an array result
//! stored straight into a cell becomes `#VALUE!`, the same as any other array a
//! formula produces. The array is for an enclosing function — SUMPRODUCT, SUM,
//! MAX — to consume.

use logisheets_base::matrix_value::MatrixValue;
use logisheets_parser::ast;

use super::{CalcValue, CalcVertex, Value};
use crate::calc_engine::connector::Connector;

/// Run `scalar` once per element of any array criterion among `args`.
///
/// `is_criterion(i)` says which argument positions hold criteria; only those
/// broadcast. Range arguments (the ranges being tested, the range being summed)
/// are never broadcast — they are meant to be whole ranges.
pub fn broadcast_criteria<C, P, F>(
    args: Vec<CalcVertex>,
    fetcher: &mut C,
    is_criterion: P,
    scalar: F,
) -> CalcVertex
where
    C: Connector,
    P: Fn(usize) -> bool,
    F: Fn(Vec<CalcVertex>, &mut C) -> CalcVertex,
{
    // Evaluate every argument once, up front: the per-element calls below
    // receive values, not references, so the ranges are fetched one time no
    // matter how many elements the criterion has.
    let values: Vec<CalcValue> = args
        .into_iter()
        .map(|a| fetcher.get_calc_value(a))
        .collect();

    // The dimensions of each array criterion, keyed by argument position.
    let arrays: Vec<(usize, (usize, usize))> = values
        .iter()
        .enumerate()
        .filter(|(i, _)| is_criterion(*i))
        .filter_map(|(i, v)| match v {
            CalcValue::Range(m) => Some((i, m.get_avail_size())),
            _ => None,
        })
        .collect();

    let as_vertices = |vs: Vec<CalcValue>| vs.into_iter().map(CalcVertex::Value).collect();

    if arrays.is_empty() {
        return scalar(as_vertices(values), fetcher);
    }

    let rows = arrays.iter().map(|(_, (r, _))| *r).max().unwrap_or(0);
    let cols = arrays.iter().map(|(_, (_, c))| *c).max().unwrap_or(0);
    if rows == 0 || cols == 0 {
        return CalcVertex::from_error(ast::Error::Value);
    }

    let mut out: Vec<Vec<Value>> = Vec::with_capacity(rows);
    for r in 0..rows {
        let mut row = Vec::with_capacity(cols);
        for c in 0..cols {
            row.push(element_result(&values, &arrays, r, c, fetcher, &scalar));
        }
        out.push(row);
    }

    if rows == 1 && cols == 1 {
        let v = out.pop().and_then(|mut r| r.pop()).unwrap_or(Value::Blank);
        return CalcVertex::Value(CalcValue::Scalar(v));
    }
    CalcVertex::Value(CalcValue::Range(MatrixValue::from(out)))
}

/// The scalar answer for one position of the broadcast result.
fn element_result<C, F>(
    values: &[CalcValue],
    arrays: &[(usize, (usize, usize))],
    r: usize,
    c: usize,
    fetcher: &mut C,
    scalar: &F,
) -> Value
where
    C: Connector,
    F: Fn(Vec<CalcVertex>, &mut C) -> CalcVertex,
{
    let mut call_args: Vec<CalcVertex> = Vec::with_capacity(values.len());
    for (i, v) in values.iter().enumerate() {
        let Some((_, (ar, ac))) = arrays.iter().find(|(idx, _)| *idx == i) else {
            call_args.push(CalcVertex::Value(v.clone()));
            continue;
        };
        // A one-wide array repeats along that dimension; past the end of a
        // longer one there is nothing to pair with.
        let ri = if *ar == 1 { 0 } else { r };
        let ci = if *ac == 1 { 0 } else { c };
        if ri >= *ar || ci >= *ac {
            return Value::Error(ast::Error::Na);
        }
        // Only ranges are recorded as array criteria.
        let CalcValue::Range(m) = v else {
            return Value::Error(ast::Error::Value);
        };
        let element = match m.visit(ri, ci) {
            Ok(e) => e.clone(),
            Err(e) => e,
        };
        call_args.push(CalcVertex::Value(CalcValue::Scalar(element)));
    }
    let answer = scalar(call_args, fetcher);
    match fetcher.get_calc_value(answer) {
        CalcValue::Scalar(v) => v,
        // The scalar implementations return one number; anything else is a
        // malformed answer for this position, not a reason to fail the rest.
        _ => Value::Error(ast::Error::Value),
    }
}
