use crate::calc_engine::calculator::calc_vertex::Value;
use crate::calc_engine::calculator::compare::cmp_text;
use std::cmp::Ordering;

#[derive(Debug, Clone)]
pub enum Condition<'a> {
    Logical(LogicalCondition),
    TextPattern(&'a str),
}
#[derive(Debug, Clone)]
pub struct LogicalCondition {
    pub op: Op,
    pub value: ConditionValue,
}

#[derive(Debug, Clone)]
pub enum Op {
    Eq,
    Ge,
    Gt,
    Le,
    Lt,
    Neq,
}

#[derive(Debug, Clone)]
pub enum ConditionValue {
    Number(f64),
    Text(String), // todo if using reference is available
}

pub fn parse_condition(text: &str) -> Option<Condition<'_>> {
    let text = text.trim();
    let mut chars = text.chars().peekable();
    let first = chars.next()?;
    let op: Option<Op> = match first {
        '>' => {
            if let Some('=') = chars.peek() {
                chars.next();
                Some(Op::Ge)
            } else {
                Some(Op::Gt)
            }
        }
        '<' => {
            let next = chars.peek();
            if let Some('=') = next {
                chars.next();
                Some(Op::Le)
            } else if let Some('>') = next {
                chars.next();
                Some(Op::Neq)
            } else {
                Some(Op::Lt)
            }
        }
        '=' => Some(Op::Eq),
        _ => None,
    };
    if let Some(op) = op {
        let s = chars.collect::<String>();
        let num = s.parse::<f64>();
        match num {
            Ok(n) => Some(Condition::Logical(LogicalCondition {
                op,
                value: ConditionValue::Number(n),
            })),
            Err(_) => Some(Condition::Logical(LogicalCondition {
                op,
                value: ConditionValue::Text(s),
            })),
        }
    } else {
        Some(Condition::TextPattern(&text))
    }
}

pub fn get_condition_value(value: &Value) -> ConditionValue {
    match value {
        Value::Blank => ConditionValue::Text(String::from("")),
        Value::Number(n) => ConditionValue::Number(n.clone()),
        Value::Text(t) => ConditionValue::Text(t.clone()),
        Value::Boolean(b) => {
            let value = if *b {
                String::from("TRUE")
            } else {
                String::from("FALSE")
            };
            ConditionValue::Text(value)
        }
        Value::Error(e) => ConditionValue::Text(e.get_err_str().to_string()),
    }
}

/// The tested value as `match_condition` reads it, borrowed: the same mapping
/// as `get_condition_value` (blank is `""`, booleans and errors their text)
/// without copying a cell's string for every comparison.
enum Lhs<'a> {
    Number(f64),
    Text(&'a str),
}

pub fn match_condition(cond: &Condition, value: &Value) -> bool {
    let v = match value {
        Value::Number(n) => Lhs::Number(*n),
        Value::Text(t) => Lhs::Text(t.as_str()),
        Value::Blank => Lhs::Text(""),
        Value::Boolean(true) => Lhs::Text("TRUE"),
        Value::Boolean(false) => Lhs::Text("FALSE"),
        Value::Error(e) => Lhs::Text(e.get_err_str()),
    };
    match (cond, v) {
        (Condition::Logical(l), Lhs::Number(lhs)) => match &l.value {
            ConditionValue::Number(rhs) => match &l.op {
                Op::Eq => lhs == *rhs,
                Op::Ge => lhs >= *rhs,
                Op::Gt => lhs > *rhs,
                Op::Le => lhs <= *rhs,
                Op::Lt => lhs < *rhs,
                Op::Neq => lhs != *rhs,
            },
            ConditionValue::Text(_) => match l.op {
                Op::Neq => true,
                _ => false,
            },
        },
        (Condition::Logical(l), Lhs::Text(lhs)) => match &l.value {
            ConditionValue::Number(_) => match &l.op {
                Op::Neq => true,
                _ => false,
            },
            ConditionValue::Text(rhs) => match &l.op {
                Op::Eq => match_text_pattern(rhs, lhs),
                Op::Neq => !match_text_pattern(rhs, lhs),
                // Ordering folds case too, so ">a" admits "B".
                Op::Ge => cmp_text(lhs, rhs) != Ordering::Less,
                Op::Gt => cmp_text(lhs, rhs) == Ordering::Greater,
                Op::Le => cmp_text(lhs, rhs) != Ordering::Greater,
                Op::Lt => cmp_text(lhs, rhs) == Ordering::Less,
            },
        },
        (Condition::TextPattern(_), Lhs::Number(_)) => false,
        (Condition::TextPattern(p), Lhs::Text(t)) => match_text_pattern(p, t),
    }
}

/// Match a criterion against a cell's text, wildcards and all.
///
/// Case-insensitive, like every other text comparison a spreadsheet makes:
/// `COUNTIF(A:A,"apple")` counts "Apple", and so does `COUNTIF(A:A,"a*")`.
/// This used to be the odd one out — `MATCH` folded case and this did not, so
/// the answer depended on which function you asked.
///
/// Called once per cell a criterion is tested against, so the common shapes
/// skip building a matcher: `*` matches everything, a pattern with no wildcard
/// is a case-folded equality, and a real wildcard pattern reuses the matcher
/// compiled for the previous call when the pattern is the same — which it is
/// for every cell of one COUNTIF. Compiling it per cell was a third of the time
/// a 1000-row `unique` field spent re-validating after one edit.
pub fn match_text_pattern(pattern: &str, text: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    if !pattern.contains(['*', '?', '~']) {
        return eq_fold(pattern, text);
    }
    thread_local! {
        static LAST: std::cell::RefCell<Option<(String, wildescape::WildMatch)>> =
            const { std::cell::RefCell::new(None) };
    }
    let text = text.to_lowercase();
    LAST.with(|cell| {
        let mut last = cell.borrow_mut();
        if let Some((p, matcher)) = &*last {
            if p == pattern {
                return matcher.matches(&text);
            }
        }
        // Folded before the matcher is built, because the wildcards have to
        // be matched against the folded text too.
        let matcher = wildescape::WildMatch::new(&pattern.to_lowercase());
        let hit = matcher.matches(&text);
        *last = Some((pattern.to_string(), matcher));
        hit
    })
}

/// Case-insensitive equality with the same folding as `str::to_lowercase`,
/// without allocating when both sides are ASCII.
fn eq_fold(a: &str, b: &str) -> bool {
    if a.is_ascii() && b.is_ascii() {
        a.eq_ignore_ascii_case(b)
    } else {
        a.to_lowercase() == b.to_lowercase()
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Condition, ConditionValue, LogicalCondition, Op, match_condition, match_text_pattern,
        parse_condition,
    };
    use crate::calc_engine::calculator::calc_vertex::Value;

    #[test]
    fn parse_number_condition_test1() {
        let text = ">5.4";
        let res = parse_condition(text);
        if let Some(Condition::Logical(LogicalCondition { op, value })) = res {
            assert!(matches!(op, Op::Gt));
            if let ConditionValue::Number(num) = value {
                assert!((num - 5.4).abs() < 1e-10);
            } else {
                panic!()
            }
        } else {
            panic!()
        }
    }

    #[test]
    fn parse_number_condition_test2() {
        let text = ">=5.4";
        let res = parse_condition(text);
        if let Some(Condition::Logical(LogicalCondition { op, value })) = res {
            assert!(matches!(op, Op::Ge));
            if let ConditionValue::Number(num) = value {
                assert!((num - 5.4).abs() < 1e-10);
            } else {
                panic!()
            }
        } else {
            panic!()
        }
    }

    #[test]
    fn parse_number_condition_test3() {
        let text = "=5";
        let res = parse_condition(text);
        if let Some(Condition::Logical(LogicalCondition { op, value })) = res {
            assert!(matches!(op, Op::Eq));
            if let ConditionValue::Number(num) = value {
                assert!((num - 5_f64).abs() < 1e-10);
            } else {
                panic!()
            }
        } else {
            panic!()
        }
    }

    #[test]
    fn parse_number_condition_test4() {
        let text = "<5";
        let res = parse_condition(text);
        if let Some(Condition::Logical(LogicalCondition { op, value })) = res {
            assert!(matches!(op, Op::Lt));
            if let ConditionValue::Number(num) = value {
                assert!((num - 5_f64).abs() < 1e-10);
            } else {
                panic!()
            }
        } else {
            panic!()
        }
    }

    #[test]
    fn parse_number_condition_test5() {
        let text = "<=5";
        let res = parse_condition(text);
        if let Some(Condition::Logical(LogicalCondition { op, value })) = res {
            assert!(matches!(op, Op::Le));
            if let ConditionValue::Number(num) = value {
                assert!((num - 5_f64).abs() < 1e-10);
            } else {
                panic!()
            }
        } else {
            panic!()
        }
    }

    #[test]
    fn parse_number_condition_test6() {
        let text = "<>5";
        let res = parse_condition(text);
        if let Some(Condition::Logical(LogicalCondition { op, value })) = res {
            assert!(matches!(op, Op::Neq));
            if let ConditionValue::Number(num) = value {
                assert!((num - 5_f64).abs() < 1e-10);
            } else {
                panic!()
            }
        } else {
            panic!()
        }
    }

    #[test]
    fn match_text_pattern_fast_paths_agree_with_the_matcher() {
        // `*` matches anything, empty included.
        assert!(match_text_pattern("*", ""));
        assert!(match_text_pattern("*", "Anything"));
        // No wildcard: case-folded whole-string equality, ASCII or not.
        assert!(match_text_pattern("Apple", "aPPLE"));
        assert!(!match_text_pattern("Apple", "Apples"));
        assert!(match_text_pattern("出纳", "出纳"));
        assert!(!match_text_pattern("出纳", "会计"));
        assert!(match_text_pattern("ÄBC", "äbc"));
        // The cached matcher must follow the pattern when it changes, even
        // when two patterns alternate call by call.
        for _ in 0..3 {
            assert!(match_text_pattern("a*", "apple"));
            assert!(!match_text_pattern("b*", "apple"));
            assert!(match_text_pattern("?pple", "Apple"));
        }
        // `~` escapes a wildcard, so it takes the matcher path, not equality.
        assert!(match_text_pattern("a~*", "a*"));
        assert!(!match_text_pattern("a~*", "ab"));
    }

    #[test]
    fn match_text_pattern_test1() {
        let p = "*123?5";
        let t = "44412365";
        let r = match_text_pattern(p, t);
        assert!(r);
        let t = "444123657";
        let r = match_text_pattern(p, t);
        assert!(!r);
    }

    #[test]
    fn match_condition_test1() {
        let cond = ">5";
        let condition = parse_condition(cond).unwrap();
        assert!(match_condition(&condition, &Value::Number(8_f64)));
    }
}
