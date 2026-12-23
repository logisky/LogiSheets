//! Record on a block how it came to be.
//!
//! A payload carries no trace of who sent it, but the transaction's `StepMeta`
//! does, and the host signs that. So the executor calls [`stamp`] after each
//! payload rather than letting `createBlock` carry an author of its own.

use crate::edit_action::{BlockOrigin, EditPayload};
use crate::navigator::Navigator;

use super::StepMeta;
use super::status::Status;

/// Stamp the block `payload` just created, converted or described the sources
/// of. `before` is the navigator the whole transaction started from.
pub fn stamp(status: &mut Status, before: &Navigator, payload: &EditPayload, meta: &StepMeta) {
    let (sheet_idx, block_id) = match payload {
        EditPayload::CreateBlock(p) => (p.sheet_idx, p.id),
        EditPayload::ConvertBlock(p) => (p.sheet_idx, p.id),
        EditPayload::SetBlockSources(p) => (p.sheet_idx, p.block_id),
        _ => return,
    };
    let Some(sheet_id) = status.sheet_info_manager.get_sheet_id(sheet_idx) else {
        return;
    };
    let sheet_nav = status.navigator.get_sheet_nav_mut(&sheet_id);
    let Some(place) = sheet_nav.data.blocks.get(&block_id) else {
        return;
    };

    let origin = if let EditPayload::SetBlockSources(_) = payload {
        let mut origin = place.origin.as_deref().cloned().unwrap_or_default();
        for s in &mut origin.sources {
            s.author = meta.author.clone();
            s.at = s.at.or(meta.at);
            s.query_id = None;
        }
        origin
    } else {
        let mut origin = BlockOrigin {
            author: meta.author.clone(),
            label: meta.label.clone(),
            description: meta.description.clone(),
            at: meta.at,
            rebuilt_at: None,
            converted: matches!(payload, EditPayload::ConvertBlock(_)),
            sources: vec![],
        };
        // A refresh that removes the block and creates it again under its id
        // has not made a new block. Someone else reusing the id has.
        let replaced = before
            .get_block_place(&sheet_id, &block_id)
            .ok()
            .and_then(|p| p.origin.clone())
            .filter(|old| old.author.is_some() && old.author == meta.author);
        if let Some(old) = replaced {
            origin.at = old.at;
            origin.rebuilt_at = meta.at;
        }
        origin
    };
    let origin = (origin != BlockOrigin::default()).then_some(origin);
    let place = place.clone().with_origin(origin);
    sheet_nav.data.blocks.insert(block_id, place);
}

#[cfg(test)]
mod tests {
    use crate::Workbook;
    use crate::controller::StepMeta;
    use crate::edit_action::{
        BlockOrigin, BlockSource, CellInput, ConvertBlock, CreateBlock, EditAction, EditPayload,
        PayloadsAction, RemoveBlock, ResizeBlock, SetBlockSources,
    };

    const SQL: &str = "  SELECT region, SUM(amt) -- by region\n\tFROM sales\nWHERE amt > 1 AND \"note\" <> 'a & b'\n";

    fn create() -> EditPayload {
        EditPayload::CreateBlock(CreateBlock {
            sheet_idx: 0,
            id: 1,
            master_row: 0,
            master_col: 0,
            row_cnt: 2,
            col_cnt: 2,
            owner: None,
            modify_policy: None,
            permissions: None,
            description: None,
            analyzes: None,
            pivot: None,
        })
    }

    fn remove() -> EditPayload {
        EditPayload::RemoveBlock(RemoveBlock {
            sheet_idx: 0,
            id: 1,
        })
    }

    fn sql() -> EditPayload {
        EditPayload::SetBlockSources(SetBlockSources {
            sheet_idx: 0,
            block_id: 1,
            sources: vec![BlockSource {
                kind: "sql".into(),
                name: Some("Sales <prod>".into()),
                system: Some("postgres".into()),
                location: Some("sales".into()),
                statement: Some(SQL.into()),
                params: Some("[1]".into()),
                row_count: Some(1),
                truncated: Some(false),
                at: None,
                observed: Some(true),
                query_id: Some("q1".into()),
                author: Some("user".into()),
            }],
        })
    }

    fn action(payloads: Vec<EditPayload>) -> PayloadsAction {
        PayloadsAction {
            payloads,
            undoable: true,
            init: false,
        }
    }

    fn by(author: &str, at: f64) -> StepMeta {
        StepMeta {
            author: Some(author.into()),
            label: Some("Load sales".into()),
            description: Some("First line\nsecond line".into()),
            at: Some(at),
        }
    }

    fn write(wb: &mut Workbook, meta: StepMeta, payloads: Vec<EditPayload>) {
        let effect = wb.handle_action_with(action(payloads), meta);
        assert!(effect.error_message.is_none(), "{effect:?}");
    }

    fn origin(wb: &Workbook) -> Option<BlockOrigin> {
        wb.get_sheet_by_idx(0)
            .unwrap()
            .get_block_info(1)
            .unwrap()
            .origin
    }

    #[test]
    fn a_created_block_records_who_made_it_and_from_what() {
        let mut wb = Workbook::default();
        write(&mut wb, by("craft:sql-query", 5.0), vec![create(), sql()]);
        let o = origin(&wb).unwrap();
        assert_eq!(o.author.as_deref(), Some("craft:sql-query"));
        assert_eq!(o.label.as_deref(), Some("Load sales"));
        assert_eq!((o.at, o.rebuilt_at, o.converted), (Some(5.0), None, false));
        let s = &o.sources[0];
        // The writer cannot name someone else, and a receipt is not kept.
        assert_eq!(s.author.as_deref(), Some("craft:sql-query"));
        assert_eq!((s.query_id.clone(), s.at), (None, Some(5.0)));
        assert_eq!(s.statement.as_deref(), Some(SQL));
    }

    #[test]
    fn it_survives_the_file_verbatim() {
        let mut wb = Workbook::default();
        write(&mut wb, by("craft:sql-query", 5.0), vec![create(), sql()]);
        let back = Workbook::from_file(&wb.save().unwrap(), "b".into()).unwrap();
        assert_eq!(origin(&back), origin(&wb));
    }

    #[test]
    fn it_survives_a_resize_and_goes_with_undo() {
        let mut wb = Workbook::default();
        write(&mut wb, by("ai", 5.0), vec![create()]);
        let made = origin(&wb);
        write(
            &mut wb,
            by("user", 6.0),
            vec![EditPayload::ResizeBlock(ResizeBlock {
                sheet_idx: 0,
                id: 1,
                new_row_cnt: Some(4),
                new_col_cnt: None,
            })],
        );
        assert_eq!(origin(&wb), made);
        write(&mut wb, by("craft:x", 7.0), vec![sql()]);
        // Whoever refreshes the data signs the source, not the block.
        let o = origin(&wb).unwrap();
        assert_eq!(o.author.as_deref(), Some("ai"));
        assert_eq!(o.sources[0].author.as_deref(), Some("craft:x"));
        wb.handle_action(EditAction::Undo);
        assert_eq!(origin(&wb), made);
    }

    #[test]
    fn rebuilding_in_place_keeps_the_first_time_for_the_same_author_only() {
        let mut wb = Workbook::default();
        write(&mut wb, by("craft:a", 5.0), vec![create(), sql()]);
        write(&mut wb, by("craft:a", 9.0), vec![remove(), create()]);
        let o = origin(&wb).unwrap();
        assert_eq!((o.at, o.rebuilt_at), (Some(5.0), Some(9.0)));
        // The old query does not vouch for the new data.
        assert!(o.sources.is_empty());
        write(&mut wb, by("craft:b", 11.0), vec![remove(), create()]);
        let o = origin(&wb).unwrap();
        assert_eq!((o.at, o.rebuilt_at), (Some(11.0), None));
    }

    #[test]
    fn an_unsigned_write_claims_nobody() {
        let mut wb = Workbook::default();
        write(&mut wb, StepMeta::default(), vec![create()]);
        assert_eq!(origin(&wb), None);
    }

    #[test]
    fn converted_cells_say_so() {
        let mut wb = Workbook::default();
        write(
            &mut wb,
            by("user", 5.0),
            vec![EditPayload::ConvertBlock(ConvertBlock {
                sheet_idx: 0,
                id: 1,
                master_row: 0,
                master_col: 0,
                row_cnt: 2,
                col_cnt: 2,
            })],
        );
        assert!(origin(&wb).unwrap().converted);
    }

    #[test]
    fn a_block_under_review_keeps_its_origin_through_file_and_commit() {
        let mut wb = Workbook::default();
        // A step's description is saved as an attribute, which keeps no line
        // breaks; this test is about the origin.
        let meta = StepMeta {
            description: Some("Asked for it".into()),
            ..by("ai", 5.0)
        };
        let effect = wb.handle_action_in_temp_status_with(action(vec![create(), sql()]), meta);
        assert!(effect.error_message.is_none(), "{effect:?}");
        let made = origin(&wb);
        let mut back = Workbook::from_file(&wb.save().unwrap(), "b".into()).unwrap();
        assert_eq!(origin(&back), made);
        back.commit_temp_status_with(by("user", 9.0));
        assert_eq!(origin(&back), made);
    }

    #[test]
    fn an_amend_signs_as_the_step_it_joins() {
        let mut wb = Workbook::default();
        let cell = EditPayload::CellInput(CellInput {
            sheet_idx: 0,
            row: 9,
            col: 0,
            content: "1".into(),
        });
        write(&mut wb, by("ai", 5.0), vec![cell]);
        let effect = wb.handle_action_amend(action(vec![create()]), false);
        assert!(effect.error_message.is_none(), "{effect:?}");
        assert_eq!(origin(&wb).unwrap().author.as_deref(), Some("ai"));
    }
}
