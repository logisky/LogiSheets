use logisheets_parser::ast;

use super::{CalcValue, Value};

pub enum ConditionResult {
    True,
    False,
    Error(ast::Error),
}

pub fn get_condition_result(calc_value: CalcValue) -> ConditionResult {
    match calc_value {
        CalcValue::Scalar(s) => match s {
            Value::Blank => ConditionResult::False,
            Value::Number(num) => {
                if num.abs() < 1e-10 {
                    ConditionResult::False
                } else {
                    ConditionResult::True
                }
            }
            Value::Text(_) => ConditionResult::Error(ast::Error::Value),
            Value::Boolean(b) => {
                if b {
                    ConditionResult::True
                } else {
                    ConditionResult::False
                }
            }
            Value::Error(e) => ConditionResult::Error(e),
        },
        CalcValue::Union(_) => ConditionResult::Error(ast::Error::Value),
        // WPS neither support this.
        CalcValue::Range(_) => ConditionResult::Error(ast::Error::Value),
        CalcValue::Cube(_) => ConditionResult::Error(ast::Error::Ref),
    }
}

/// Flatten a value into a positional `Vec<f64>` (blank → 0, bool → 1/0, numeric
/// text parsed). Order is preserved so paired series — e.g. XNPV/XIRR values and
/// dates — stay aligned by position.
/// What a value contributes when it is passed as a **direct argument** to one
/// of the counting aggregates — SUM, COUNT, AVERAGE and their relatives.
///
/// `None` means "does not participate". The interesting case is the boolean:
/// Excel counts a logical **typed into the argument list** (`SUM(1,TRUE)` is
/// 2) and ignores one **sitting in a referenced range** (`SUM(A1:A2)` over the
/// same values is 1). Someone who writes TRUE as an argument meant it; a
/// boolean that merely happens to be inside a range being totalled almost
/// never is.
///
/// The range half is each function's own business — they already agree on it.
/// This exists so the argument half is written once: it was previously spelled
/// out separately in sum.rs, count.rs and average.rs, and only sum.rs was
/// right, so `SUM` and `COUNT` disagreed about the same cell.
pub fn scalar_arg_as_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => Some(*n),
        Value::Boolean(b) => Some(if *b { 1_f64 } else { 0_f64 }),
        _ => None,
    }
}

pub fn collect_f64_series(value: CalcValue) -> Result<Vec<f64>, ast::Error> {
    match value {
        CalcValue::Scalar(v) => Ok(vec![convert_f64(v)?]),
        CalcValue::Range(r) => r.into_iter().map(convert_f64).collect(),
        CalcValue::Cube(c) => c.into_iter().map(convert_f64).collect(),
        CalcValue::Union(u) => u.into_iter().try_fold(Vec::new(), |mut acc, cv| {
            acc.extend(collect_f64_series(*cv)?);
            Ok(acc)
        }),
    }
}

pub fn convert_f64(value: Value) -> Result<f64, ast::Error> {
    match value {
        Value::Blank => Ok(0_f64),
        Value::Number(n) => Ok(n),
        Value::Text(t) => match t.parse::<f64>() {
            Ok(n) => Ok(n),
            Err(_) => Err(ast::Error::Value),
        },
        Value::Boolean(b) => {
            if b {
                Ok(1.)
            } else {
                Ok(0.)
            }
        }
        Value::Error(e) => Err(e),
    }
}

pub fn is_na_error(value: &CalcValue) -> bool {
    match value {
        CalcValue::Scalar(s) => match s {
            Value::Error(e) => *e == ast::Error::Na,
            _ => false,
        },
        CalcValue::Range(_) => false,
        CalcValue::Cube(_) => true,
        CalcValue::Union(_) => false,
    }
}

pub fn is_error(value: &CalcValue) -> bool {
    match value {
        CalcValue::Scalar(s) => match s {
            Value::Error(_) => true,
            _ => false,
        },
        CalcValue::Range(_) => false,
        CalcValue::Cube(_) => true,
        CalcValue::Union(_) => false,
    }
}

fn get_f64(v: Value) -> Result<Option<f64>, ast::Error> {
    match v {
        Value::Number(f) => Ok(Some(f)),
        Value::Boolean(b) => {
            if b {
                Ok(Some(1.))
            } else {
                Ok(Some(0.))
            }
        }
        Value::Error(e) => Err(e),
        _ => Ok(None),
    }
}

pub fn get_nums_from_value(value: CalcValue) -> Result<Vec<f64>, ast::Error> {
    match value {
        CalcValue::Scalar(v) => match get_f64(v) {
            Ok(num) => {
                if let Some(f) = num {
                    Ok(vec![f])
                } else {
                    Ok(vec![])
                }
            }
            Err(e) => Err(e),
        },
        CalcValue::Range(r) => r.into_iter().fold(Ok(vec![]), |prev, curr| {
            if prev.is_err() {
                return prev;
            }
            let num = get_f64(curr);
            match num {
                Ok(f) => {
                    if let Some(n) = f {
                        let mut v = prev.unwrap();
                        v.push(n);
                        Ok(v)
                    } else {
                        prev
                    }
                }
                Err(e) => Err(e),
            }
        }),
        CalcValue::Cube(c) => c.into_iter().fold(Ok(vec![]), |prev, curr| {
            if prev.is_err() {
                return prev;
            }
            let num = get_f64(curr);
            match num {
                Ok(f) => {
                    if let Some(n) = f {
                        let mut v = prev.unwrap();
                        v.push(n);
                        Ok(v)
                    } else {
                        prev
                    }
                }
                Err(e) => Err(e),
            }
        }),
        CalcValue::Union(_) => Err(ast::Error::Unspecified),
    }
}

#[cfg(test)]
pub mod tests_utils {
    use logisheets_base::async_func::{AsyncCalcResult, AsyncFuncCommitTrait, Task};
    use logisheets_base::block_ref::BlockRefTrait;
    use logisheets_base::get_curr_addr::GetCurrAddrTrait;
    use logisheets_base::set_curr_cell::SetCurrCellTrait;
    use logisheets_base::{BlockCellId, SheetId};
    use logisheets_parser::ast;

    use crate::CellId;
    use crate::calc_engine::calculator::calc_vertex::{CalcValue, CalcVertex};
    use crate::calc_engine::connector::Connector;
    use crate::errors::Result;

    pub struct TestFetcher {}
    impl AsyncFuncCommitTrait for TestFetcher {
        fn query_or_commit_task(
            &mut self,
            _sheet_id: logisheets_base::SheetId,
            _cell_id: logisheets_base::CellId,
            _task: Task,
        ) -> Option<AsyncCalcResult> {
            None
        }
    }

    impl GetCurrAddrTrait for TestFetcher {
        fn get_curr_addr(&self) -> logisheets_base::Addr {
            unreachable!()
        }
    }

    impl SetCurrCellTrait for TestFetcher {
        fn set_curr_cell(
            &mut self,
            _active_sheet: logisheets_base::SheetId,
            _addr: logisheets_base::Addr,
        ) {
            unreachable!()
        }
    }

    impl BlockRefTrait for TestFetcher {
        fn get_all_keys(&self, _ref_name: &str) -> Vec<(String, SheetId, BlockCellId)> {
            unreachable!()
        }

        fn get_all_fields(&self, _ref_name: &str) -> Vec<String> {
            unreachable!()
        }

        fn resolve(
            &self,
            _ref_name: &str,
            _key: &String,
            _field: &String,
        ) -> Option<(SheetId, logisheets_base::BlockCellId)> {
            unreachable!()
        }

        fn get_all_keys_by_block(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
        ) -> Vec<(String, SheetId, BlockCellId)> {
            unreachable!()
        }

        fn get_all_key_cells_by_block(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
        ) -> Vec<(SheetId, BlockCellId)> {
            unreachable!()
        }

        fn get_all_fields_by_block(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
        ) -> Vec<String> {
            unreachable!()
        }

        fn resolve_by_block(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
            _key: &String,
            _field: &String,
        ) -> Option<(SheetId, logisheets_base::BlockCellId)> {
            unreachable!()
        }

        fn resolve_by_key_cell(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
            _key_cell: BlockCellId,
            _field: &String,
        ) -> Option<(SheetId, logisheets_base::BlockCellId)> {
            unreachable!()
        }

        fn resolve_by_block_field_id(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
            _key: &String,
            _field_id: logisheets_base::BlockFieldId,
        ) -> Option<(SheetId, logisheets_base::BlockCellId)> {
            unreachable!()
        }

        fn get_all_field_ids_by_block(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
        ) -> Vec<(String, logisheets_base::BlockFieldId)> {
            unreachable!()
        }

        fn resolve_field_id(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
            _field: &str,
        ) -> Option<logisheets_base::BlockFieldId> {
            unreachable!()
        }

        fn fetch_field_name(
            &self,
            _sheet_id: SheetId,
            _block_id: logisheets_base::BlockId,
            _field_id: logisheets_base::BlockFieldId,
        ) -> Option<String> {
            unreachable!()
        }
    }

    impl Connector for TestFetcher {
        fn convert(&mut self, _: &ast::CellReference) -> CalcVertex {
            unreachable!()
        }

        fn get_calc_value(&mut self, vertex: CalcVertex) -> CalcValue {
            match vertex {
                CalcVertex::Value(v) => v,
                CalcVertex::Reference(_) => panic!(),
                CalcVertex::Union(_) => todo!(),
                CalcVertex::Ephemeral(_) => todo!(),
            }
        }

        fn get_func_name(&self, _: &logisheets_base::FuncId) -> Result<String> {
            todo!()
        }

        fn get_cell_idx(
            &self,
            _sheet_id: logisheets_base::SheetId,
            _cell_id: &logisheets_base::CellId,
        ) -> Result<(usize, usize)> {
            Ok((0, 0))
        }

        fn get_cell_id(
            &self,
            _sheet_id: logisheets_base::SheetId,
            _row: usize,
            _col: usize,
        ) -> Result<CellId> {
            unreachable!()
        }

        fn get_sheet_id_by_name(&self, _name: &str) -> Result<SheetId> {
            unreachable!()
        }

        fn get_formula_string(&self, _sheet_id: SheetId, _cell_id: &CellId) -> Option<String> {
            None
        }

        fn has_formula(&self, _sheet_id: SheetId, _cell_id: &CellId) -> bool {
            false
        }

        fn commit_calc_values(&mut self, _vertex: (SheetId, CellId), _result: CalcValue) {
            unreachable!()
        }

        fn is_async_func(&self, _func_name: &str) -> bool {
            false
        }

        fn get_range(
            &self,
            _sheet_id: &logisheets_base::SheetId,
            _range: &logisheets_base::RangeId,
        ) -> Option<logisheets_base::Range> {
            unreachable!()
        }

        fn get_active_sheet(&self) -> SheetId {
            1
        }

        fn set_curr_as_dirty(&mut self) -> Result<()> {
            unreachable!()
        }

        fn get_block_cell_value(
            &mut self,
            _sheet_id: SheetId,
            _cell_id: logisheets_base::BlockCellId,
        ) -> Option<CalcValue> {
            unreachable!()
        }
    }
}
