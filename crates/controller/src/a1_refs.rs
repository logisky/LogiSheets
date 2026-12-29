//! Rewrite the A1 references inside a formula's text.
//!
//! Three features move a formula without moving through the parser: a
//! conditional-formatting or data-validation rule is authored once and
//! re-anchored for every cell it covers, a pasted formula takes its relative
//! references along, and cutting cells makes every formula that read them read
//! their new place. The rewritten text is then parsed like any other formula,
//! so the references become engine ids and track later edits on their own.
//! That is why a textual pass is enough: it only has to produce the right
//! *starting* text.

use crate::navigator::sheet_nav::{MAX_COL_CNT, MAX_ROW_CNT};
use crate::sqref::{col_to_idx, col_to_letters};
use logisheets_parser::unparse::quote_sheet_prefix;

/// The size of a sheet, as in Excel.
pub(crate) const MAX_ROWS: usize = MAX_ROW_CNT as usize;
pub(crate) const MAX_COLS: usize = MAX_COL_CNT as usize;

/// One coordinate of a reference: whether it carries a `$`, and its index.
type Part = (bool, usize);

/// One corner. `A:B` has no rows and `1:3` no columns.
#[derive(Clone, Copy)]
struct Corner {
    col: Option<Part>,
    row: Option<Part>,
}

/// What stands before the `!`.
enum Prefix {
    None,
    /// A sheet of this workbook, unquoted.
    Sheet(String),
    /// Several sheets (`Sheet1:Sheet3!`) or another workbook (`[1]Sheet1!`).
    Other,
}

struct Reference<'a> {
    prefix: Prefix,
    /// The prefix as written, `!` included; empty when there is none.
    prefix_text: &'a str,
    start: Corner,
    end: Option<Corner>,
}

/// Offset every relative reference in `formula` by `(dr, dc)`. Absolute parts
/// (`$`-prefixed) are left alone, as are string literals, sheet names and
/// function names. A reference pushed off the sheet becomes `#REF!`, matching
/// Excel.
pub(crate) fn shift_formula(formula: &str, dr: i32, dc: i32) -> String {
    if dr == 0 && dc == 0 {
        return formula.to_string();
    }
    rewrite(formula, |r| {
        let moved = render(
            r,
            |(abs, i)| {
                if abs {
                    Some(i)
                } else {
                    offset(i, dr, MAX_ROWS)
                }
            },
            |(abs, i)| {
                if abs {
                    Some(i)
                } else {
                    offset(i, dc, MAX_COLS)
                }
            },
        );
        Some(format!("{}{}", r.prefix_text, moved))
    })
}

/// A rectangle of cells (0-based, inclusive) cut from one place and put down
/// in another.
pub(crate) struct Moved<'a> {
    pub sheet: &'a str,
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
    pub dst_sheet: &'a str,
    pub dst_row: usize,
    pub dst_col: usize,
}

/// Rewrite `formula` for cells having been moved: a reference lying entirely
/// inside the moved rectangle follows it, `$` or not, and every other one keeps
/// pointing where it did. `home` is the sheet the formula was written on and
/// `new_home` the one it will be on, for references without a sheet name.
pub(crate) fn follow_move(formula: &str, home: &str, new_home: &str, moved: &Moved) -> String {
    let dr = moved.dst_row as i64 - moved.start_row as i64;
    let dc = moved.dst_col as i64 - moved.start_col as i64;
    let on = |sheet: &str| {
        if same_sheet(sheet, new_home) {
            String::new()
        } else {
            format!("{}!", quote_sheet_prefix(sheet))
        }
    };
    rewrite(formula, |r| {
        let sheet = match &r.prefix {
            Prefix::None => home,
            Prefix::Sheet(s) => s,
            Prefix::Other => return None,
        };
        if same_sheet(sheet, moved.sheet) && covers(moved, r) {
            let text = render(
                r,
                |(_, i)| offset(i, dr, MAX_ROWS),
                |(_, i)| offset(i, dc, MAX_COLS),
            );
            return Some(format!("{}{}", on(moved.dst_sheet), text));
        }
        match r.prefix {
            Prefix::None => Some(format!(
                "{}{}",
                on(home),
                render(r, |p| Some(p.1), |p| Some(p.1))
            )),
            _ => None,
        }
    })
}

fn same_sheet(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

fn covers(m: &Moved, r: &Reference) -> bool {
    let end = r.end.unwrap_or(r.start);
    let within = |a: Option<Part>, b: Option<Part>, lo: usize, hi: usize, max: usize| {
        let (a, b) = match (a, b) {
            (Some(a), Some(b)) => (a.1.min(b.1), a.1.max(b.1)),
            // A whole row or column is moved only when all of it is.
            _ => (0, max - 1),
        };
        lo <= a && b <= hi
    };
    within(r.start.row, end.row, m.start_row, m.end_row, MAX_ROWS)
        && within(r.start.col, end.col, m.start_col, m.end_col, MAX_COLS)
}

fn offset(i: usize, d: impl Into<i64>, max: usize) -> Option<usize> {
    let n = i as i64 + d.into();
    (0..max as i64).contains(&n).then_some(n as usize)
}

/// The reference without its prefix, each index mapped; `#REF!` when any of
/// them falls off the sheet.
fn render(
    r: &Reference,
    row: impl Fn(Part) -> Option<usize>,
    col: impl Fn(Part) -> Option<usize>,
) -> String {
    let dollar = |abs: bool| if abs { "$" } else { "" };
    let corner = |c: &Corner| -> Option<String> {
        let mut out = String::new();
        if let Some(p) = c.col {
            out.push_str(dollar(p.0));
            out.push_str(&col_to_letters(col(p)?));
        }
        if let Some(p) = c.row {
            out.push_str(dollar(p.0));
            out.push_str(&(row(p)? + 1).to_string());
        }
        Some(out)
    };
    let text = match &r.end {
        None => corner(&r.start),
        Some(end) => corner(&r.start)
            .zip(corner(end))
            .map(|(a, b)| format!("{}:{}", a, b)),
    };
    text.unwrap_or_else(|| "#REF!".to_string())
}

/// Copy `formula`, handing every reference to `f`; `None` keeps it as written.
fn rewrite(formula: &str, mut f: impl FnMut(&Reference) -> Option<String>) -> String {
    let mut out = String::with_capacity(formula.len());
    let mut i = 0;
    while i < formula.len() {
        let rest = &formula[i..];
        let len = if rest.starts_with('"') {
            quoted_len(rest, '"')
        } else if let Some(tail) = rest.strip_prefix('#') {
            // An error value or placeholder (`#REF!`, `#FIELD`): not a sheet
            // named REF.
            let word = word_len(tail);
            1 + word + usize::from(tail[word..].starts_with('!'))
        } else if let Some((len, r)) = scan_reference(rest) {
            if let Some(text) = f(&r) {
                out.push_str(&text);
                i += len;
                continue;
            }
            len
        } else if rest.starts_with('\'') {
            quoted_len(rest, '\'')
        } else {
            // A whole name, number or function at a time, so nothing is ever
            // read from the middle of one (`LOG10`).
            word_len(rest).max(rest.chars().next().map_or(1, char::len_utf8))
        };
        out.push_str(&rest[..len]);
        i += len;
    }
    out
}

/// Length of the quoted run `s` starts with, a doubled quote being an escape.
fn quoted_len(s: &str, quote: char) -> usize {
    let mut i = 1;
    while let Some(p) = s[i..].find(quote) {
        i += p + 1;
        if !s[i..].starts_with(quote) {
            return i;
        }
        i += 1;
    }
    s.len()
}

fn word_len(s: &str) -> usize {
    s.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '.'))
        .unwrap_or(s.len())
}

fn scan_reference(s: &str) -> Option<(usize, Reference<'_>)> {
    let (at, prefix) = scan_prefix(s).unwrap_or((0, Prefix::None));
    let (len, start, end) = scan_area(&s[at..])?;
    Some((
        at + len,
        Reference {
            prefix,
            prefix_text: &s[..at],
            start,
            end,
        },
    ))
}

fn scan_prefix(s: &str) -> Option<(usize, Prefix)> {
    if s.starts_with('\'') {
        let end = quoted_len(s, '\'');
        if end < 2 || !s[end..].starts_with('!') {
            return None;
        }
        let name = s[1..end - 1].replace("''", "'");
        let prefix = if name.contains([':', '[']) {
            Prefix::Other
        } else {
            Prefix::Sheet(name)
        };
        return Some((end + 1, prefix));
    }
    let book = if s.starts_with('[') {
        s.find(']')? + 1
    } else {
        0
    };
    let mut end = book + word_len(&s[book..]);
    if end == book {
        return None;
    }
    let mut several = false;
    if s[end..].starts_with(':') {
        let second = word_len(&s[end + 1..]);
        if second > 0 && s[end + 1 + second..].starts_with('!') {
            end += 1 + second;
            several = true;
        }
    }
    if !s[end..].starts_with('!') {
        return None;
    }
    let prefix = if book > 0 || several {
        Prefix::Other
    } else {
        Prefix::Sheet(s[..end].to_string())
    };
    Some((end + 1, prefix))
}

fn scan_area(s: &str) -> Option<(usize, Corner, Option<Corner>)> {
    let (len, start) = scan_corner(s)?;
    let whole = start.row.is_none() || start.col.is_none();
    let second = s[len..]
        .strip_prefix(':')
        .and_then(scan_corner)
        .filter(|(_, c)| {
            c.row.is_some() == start.row.is_some() && c.col.is_some() == start.col.is_some()
        });
    match second {
        Some((n, end)) => Some((len + 1 + n, start, Some(end))),
        // `A` or `12` alone is a name or a number.
        None if whole => None,
        None => Some((len, start, None)),
    }
}

/// Reads `$B$2`, `$B` or `$2`. Rejects anything that goes on as a name, a call
/// (`LOG10(`) or a sheet name (`AB12!`).
fn scan_corner(s: &str) -> Option<(usize, Corner)> {
    let b = s.as_bytes();
    let mut i = 0;
    let dollar = |i: &mut usize| {
        let yes = b.get(*i) == Some(&b'$');
        *i += usize::from(yes);
        yes
    };
    let mut abs = dollar(&mut i);
    let letters = i;
    while b.get(i).is_some_and(u8::is_ascii_alphabetic) {
        i += 1;
    }
    let mut col = None;
    if i > letters {
        if i - letters > 3 {
            return None;
        }
        let idx = col_to_idx(&s[letters..i]);
        if idx >= MAX_COLS {
            return None;
        }
        col = Some((abs, idx));
        abs = dollar(&mut i);
    }
    let digits = i;
    while b.get(i).is_some_and(u8::is_ascii_digit) {
        i += 1;
    }
    let mut row = None;
    if i > digits {
        let n: usize = s[digits..i].parse().ok()?;
        if n == 0 || n > MAX_ROWS {
            return None;
        }
        row = Some((abs, n - 1));
    } else if abs && col.is_some() || col.is_none() {
        return None;
    }
    let goes_on = |c: char| c.is_alphanumeric() || matches!(c, '_' | '.' | '(' | '!' | '$');
    if s[i..].starts_with(goes_on) {
        return None;
    }
    Some((i, Corner { col, row }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shifts_relative_keeps_absolute() {
        assert_eq!(shift_formula("$B1>10", 2, 0), "$B3>10");
        // Relative column moves with dc, absolute row ignores dr.
        assert_eq!(shift_formula("B$1>10", 2, 1), "C$1>10");
        assert_eq!(shift_formula("$B$1>10", 2, 3), "$B$1>10");
        assert_eq!(shift_formula("B1>10", 2, 3), "E3>10");
    }

    #[test]
    fn zero_delta_is_identity() {
        assert_eq!(shift_formula("A1+$B$2", 0, 0), "A1+$B$2");
    }

    #[test]
    fn leaves_string_literals_alone() {
        assert_eq!(
            shift_formula("IF(A1=\"B1\",\"C2\",A1)", 1, 0),
            "IF(A2=\"B1\",\"C2\",A2)"
        );
        // An escaped quote must not end the literal early.
        assert_eq!(
            shift_formula("A1&\"say \"\"B1\"\" ok\"", 1, 0),
            "A2&\"say \"\"B1\"\" ok\""
        );
    }

    #[test]
    fn leaves_function_names_and_identifiers_alone() {
        assert_eq!(shift_formula("LOG10(A1)", 1, 0), "LOG10(A2)");
        assert_eq!(shift_formula("SUM(A1:A5)", 1, 0), "SUM(A2:A6)");
        assert_eq!(shift_formula("MYNAME1+A1", 1, 0), "MYNAME1+A2");
        assert_eq!(shift_formula("1E5+1.5*A1", 1, 0), "1E5+1.5*A2");
        assert_eq!(shift_formula("营收A1+A1", 1, 0), "营收A1+A2");
    }

    #[test]
    fn keeps_sheet_qualifier() {
        assert_eq!(shift_formula("Sheet1!A1>0", 1, 0), "Sheet1!A2>0");
        // The sheet's own name can look like a reference.
        assert_eq!(shift_formula("AB12!A1", 1, 0), "AB12!A2");
        assert_eq!(shift_formula("'A1 B2'!A1+C3", 1, 0), "'A1 B2'!A2+C4");
        assert_eq!(shift_formula("'It''s A1'!A1", 1, 0), "'It''s A1'!A2");
        assert_eq!(shift_formula("Q1:Q3!A1", 1, 0), "Q1:Q3!A2");
        assert_eq!(shift_formula("[1]Q1!A1", 1, 0), "[1]Q1!A2");
    }

    #[test]
    fn whole_rows_and_columns() {
        assert_eq!(shift_formula("SUM(A:A)", 3, 1), "SUM(B:B)");
        assert_eq!(shift_formula("SUM($A:C)", 3, 1), "SUM($A:D)");
        assert_eq!(shift_formula("SUM(1:$2)", 3, 1), "SUM(4:$2)");
    }

    #[test]
    fn off_sheet_becomes_ref_error() {
        assert_eq!(shift_formula("B2>0", -5, 0), "#REF!>0");
        assert_eq!(shift_formula("B2>0", 0, -5), "#REF!>0");
        assert_eq!(shift_formula("XFD1", 0, 1), "#REF!");
        assert_eq!(shift_formula("#REF!+A1", 1, 0), "#REF!+A2");
    }

    #[test]
    fn multi_letter_columns() {
        assert_eq!(shift_formula("AA1>0", 1, 1), "AB2>0");
        assert_eq!(shift_formula("ZZ1>0", 0, 1), "AAA1>0");
    }

    /// B2:C3 of `Data` moved to E5 of `dst`.
    fn moved(dst: &str) -> Moved<'_> {
        Moved {
            sheet: "Data",
            start_row: 1,
            start_col: 1,
            end_row: 2,
            end_col: 2,
            dst_sheet: dst,
            dst_row: 4,
            dst_col: 4,
        }
    }

    #[test]
    fn a_move_takes_the_references_inside_it() {
        let m = moved("Data");
        let f = |s: &str| follow_move(s, "Data", "Data", &m);
        assert_eq!(f("B2+$C$3"), "E5+$F$6");
        assert_eq!(f("SUM(B2:C3)"), "SUM(E5:F6)");
        // Only part of it moved, so the range stays.
        assert_eq!(f("SUM(B2:B9)+A1"), "SUM(B2:B9)+A1");
        assert_eq!(f("SUM(B:B)"), "SUM(B:B)");
        assert_eq!(f("Other!B2"), "Other!B2");
    }

    #[test]
    fn a_move_across_sheets_names_the_sheet() {
        let m = moved("My Sheet");
        // A formula staying behind.
        assert_eq!(follow_move("B2+A1", "Data", "Data", &m), "'My Sheet'!E5+A1");
        // One that went along: what it left behind needs a name now.
        assert_eq!(follow_move("B2+A1", "Data", "My Sheet", &m), "E5+Data!A1");
        // One on a third sheet.
        assert_eq!(
            follow_move("data!B2*Data!A1", "Other", "Other", &m),
            "'My Sheet'!E5*Data!A1"
        );
    }
}
