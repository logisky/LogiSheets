use super::{CalcValue, CalcVertex, Value};
use crate::calc_engine::{calculator::funcs::utils::get_nums_from_value, connector::Connector};
use logisheets_parser::ast;

/// RANK and RANK.EQ: one plus the count of numbers that come before `n` in
/// the chosen order. Numbers compare exactly, as in Excel: two values that
/// differ in their last digits are two ranks, not a tie. (A tolerance here
/// once tied values 1e-6 apart, which reshuffled rankings of small numbers
/// such as daily returns.)
pub fn calc_rank<C>(args: Vec<CalcVertex>, fetcher: &mut C) -> CalcVertex
where
    C: Connector,
{
    let handler = |n: f64, array: &mut [f64], descending: bool| {
        let (before, equal) = before_and_equal(n, array, descending);
        if equal == 0 {
            None
        } else {
            Some(1. + before as f64)
        }
    };
    calc(args, fetcher, handler)
}

/// RANK.AVG: the mean of the ranks the ties of `n` occupy.
pub fn calc_rank_avg<C>(args: Vec<CalcVertex>, fetcher: &mut C) -> CalcVertex
where
    C: Connector,
{
    let handler = |n: f64, array: &mut [f64], descending: bool| {
        let (before, equal) = before_and_equal(n, array, descending);
        if equal == 0 {
            None
        } else {
            Some(before as f64 + (equal as f64 + 1.) / 2.)
        }
    };
    calc(args, fetcher, handler)
}

/// How many numbers come before `n` (greater, if descending) and how many
/// equal it. One pass, no sort.
fn before_and_equal(n: f64, array: &[f64], descending: bool) -> (usize, usize) {
    let mut before = 0;
    let mut equal = 0;
    for &x in array {
        if x == n {
            equal += 1;
        } else if (descending && x > n) || (!descending && x < n) {
            before += 1;
        }
    }
    (before, equal)
}

fn calc<C, F>(args: Vec<CalcVertex>, fetcher: &mut C, func: F) -> CalcVertex
where
    C: Connector,
    F: Fn(f64, &mut [f64], bool) -> Option<f64>,
{
    assert_or_return!(args.len() >= 2 && args.len() <= 3, ast::Error::Unspecified);
    let mut args_iter = args.into_iter();
    let first = args_iter.next().unwrap();
    assert_f64_from_calc_value!(num, fetcher.get_calc_value(first));
    let second = args_iter.next().unwrap();
    let second_value = fetcher.get_calc_value(second);
    let mut collection = match get_nums_from_value(second_value) {
        Ok(v) => v,
        Err(e) => return CalcVertex::from_error(e),
    };
    let third = args_iter.next();
    let descending = match third {
        Some(s) => {
            let third_value = fetcher.get_calc_value(s);
            match third_value {
                CalcValue::Scalar(v) => match v {
                    Value::Number(n) if n == 0. => true,
                    Value::Boolean(b) if !b => true,
                    _ => false,
                },
                _ => false,
            }
        }
        None => true,
    };
    // A number that is not in the list has no rank: #N/A, as in Excel.
    match func(num, &mut collection, descending) {
        Some(r) => CalcVertex::from_number(r),
        None => CalcVertex::from_error(ast::Error::Na),
    }
}
