//! A block's origin, to and from its XML. Both directions in one place, so a
//! field added to one cannot be forgotten in the other.

use logisheets_workbook::logisheets::{BlockOriginXml, BlockSourceXml, OriginTextXml};

use crate::edit_action::{BlockOrigin, BlockSource};

fn text(s: &Option<String>) -> Option<OriginTextXml> {
    s.as_ref().map(|s| OriginTextXml { text: s.clone() })
}

fn read(t: &Option<OriginTextXml>) -> Option<String> {
    t.as_ref().map(|t| t.text.clone())
}

pub fn to_xml(o: &BlockOrigin) -> BlockOriginXml {
    BlockOriginXml {
        author: o.author.clone(),
        label: o.label.clone(),
        at: o.at,
        rebuilt_at: o.rebuilt_at,
        converted: o.converted.then_some(true),
        description: text(&o.description),
        sources: o
            .sources
            .iter()
            .map(|s| BlockSourceXml {
                kind: s.kind.clone(),
                name: s.name.clone(),
                system: s.system.clone(),
                location: s.location.clone(),
                row_count: s.row_count,
                truncated: s.truncated,
                at: s.at,
                observed: s.observed,
                author: s.author.clone(),
                statement: text(&s.statement),
                params: text(&s.params),
            })
            .collect(),
    }
}

pub fn from_xml(o: &BlockOriginXml) -> BlockOrigin {
    BlockOrigin {
        author: o.author.clone(),
        label: o.label.clone(),
        description: read(&o.description),
        at: o.at,
        rebuilt_at: o.rebuilt_at,
        converted: o.converted.unwrap_or(false),
        sources: o
            .sources
            .iter()
            .map(|s| BlockSource {
                kind: s.kind.clone(),
                name: s.name.clone(),
                system: s.system.clone(),
                location: s.location.clone(),
                statement: read(&s.statement),
                params: read(&s.params),
                row_count: s.row_count,
                truncated: s.truncated,
                at: s.at,
                observed: s.observed,
                query_id: None,
                author: s.author.clone(),
            })
            .collect(),
    }
}
