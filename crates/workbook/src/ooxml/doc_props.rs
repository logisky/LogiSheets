use crate::Unparsed;
use xmlserde_derives::{XmlDeserialize, XmlSerialize};

/// Default for the text of a doc property.
///
/// Excel writes properties it has no value for as empty elements —
/// `<dc:creator></dc:creator>`, `<cp:lastModifiedBy></cp:lastModifiedBy>` — and
/// an empty element yields no text event, so a text field without a default
/// was left unset and the derived deserializer unwrapped `None`: the whole
/// file failed to load (in wasm, a panic) over metadata nobody reads.
fn empty_text() -> String {
    String::new()
}

#[derive(Debug, Clone, XmlSerialize, XmlDeserialize)]
#[xmlserde(root = b"cp:coreProperties")]
#[xmlserde(with_custom_ns(
    b"cp",
    b"http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
))]
#[xmlserde(with_custom_ns(b"dc", b"http://purl.org/dc/elements/1.1/"))]
#[xmlserde(with_custom_ns(b"dcterms", b"http://purl.org/dc/terms/"))]
#[xmlserde(with_custom_ns(b"dcmitype", b"http://purl.org/dc/dcmitype/"))]
#[xmlserde(with_custom_ns(b"xsi", b"http://www.w3.org/2001/XMLSchema-instance"))]
pub struct DocPropCore {
    // Every one of these is optional in practice. openpyxl writes a core.xml
    // with only a creator and the two timestamps, and required children here
    // meant the generated deserializer unwrapped a None and took the whole
    // load down — over metadata that the loader discards anyway.
    //
    // The Dublin Core fields below are the ones Excel and every other producer
    // actually write. They were absent from this struct, so "preserve the doc
    // props verbatim" quietly dropped a file's author and title: the round trip
    // can only keep what the model has a field for.
    #[xmlserde(name = b"dc:title", ty = "child")]
    pub title: Option<TextProp>,
    #[xmlserde(name = b"dc:subject", ty = "child")]
    pub subject: Option<TextProp>,
    #[xmlserde(name = b"dc:creator", ty = "child")]
    pub creator: Option<TextProp>,
    #[xmlserde(name = b"cp:keywords", ty = "child")]
    pub keywords: Option<TextProp>,
    #[xmlserde(name = b"dc:description", ty = "child")]
    pub description: Option<TextProp>,
    #[xmlserde(name = b"cp:category", ty = "child")]
    pub category: Option<TextProp>,
    #[xmlserde(name = b"cp:contentStatus", ty = "child")]
    pub content_status: Option<TextProp>,
    #[xmlserde(name = b"cp:revision", ty = "child")]
    pub revision: Option<TextProp>,
    #[xmlserde(name = b"cp:lastModifiedBy", ty = "child")]
    pub last_modified_by: Option<ModifiedBy>,
    #[xmlserde(name = b"dcterms:created", ty = "child")]
    pub created: Option<Time>,
    #[xmlserde(name = b"dcterms:modified", ty = "child")]
    pub modified: Option<Time>,
}

#[derive(Debug, Clone, XmlSerialize, XmlDeserialize)]
#[xmlserde(root = b"Properties")]
#[xmlserde(with_ns = b"http://schemas.openxmlformats.org/officeDocument/2006/extended-properties")]
#[xmlserde(with_custom_ns(
    b"vt",
    b"http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"
))]
pub struct DocPropApp {
    // Same story: openpyxl's app.xml carries an Application and an AppVersion
    // and nothing else.
    #[xmlserde(name = b"Application", ty = "child")]
    pub application: Option<Application>,
    #[xmlserde(name = b"HeadingPairs", ty = "child")]
    pub heading_pairs: Option<Unparsed>,
    #[xmlserde(name = b"TitlesOfParts", ty = "child")]
    pub title_of_parts: Option<Unparsed>,
}

#[derive(Debug, Clone, XmlSerialize, XmlDeserialize)]
#[xmlserde(root = b"Properties")]
#[xmlserde(with_ns = b"http://schemas.openxmlformats.org/officeDocument/2006/custom-properties")]
#[xmlserde(with_custom_ns(
    b"vt",
    b"http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"
))]
pub struct DocPropCustom {
    #[xmlserde(name = b"property", ty = "child")]
    pub properties: Vec<Unparsed>,
}

#[derive(Debug, Clone, XmlSerialize, XmlDeserialize)]
pub struct Application {
    #[xmlserde(ty = "text", default = "empty_text")]
    pub val: String,
}

/// A core property whose whole content is its text — `<dc:creator>Jane</dc:creator>`.
#[derive(Debug, Clone, XmlSerialize, XmlDeserialize)]
pub struct TextProp {
    #[xmlserde(ty = "text", default = "empty_text")]
    pub val: String,
}

#[derive(Debug, Clone, XmlSerialize, XmlDeserialize)]
pub struct ModifiedBy {
    #[xmlserde(ty = "text", default = "empty_text")]
    pub val: String,
}

#[derive(Debug, Clone, XmlSerialize, XmlDeserialize)]
pub struct Time {
    #[xmlserde(name = b"xsi:type", ty = "attr")]
    pub ty: String,
    #[xmlserde(ty = "text", default = "empty_text")]
    pub time: String,
}

#[cfg(test)]
mod tests {
    use super::{DocPropApp, DocPropCore, DocPropCustom};
    use crate::ooxml::test_utils::*;
    use crate::xml_deserialize_from_str;
    #[test]
    fn doc_prop_core_prop_test() {
        let xml = include_str!("../../examples/doc_prop_core.xml");
        let r = xml_deserialize_from_str::<DocPropCore>(xml);
        match r {
            Ok(core) => {
                use crate::xml_serialize_with_decl;
                let actual = xml_serialize_with_decl(core);
                let r = in_one_line(&xml);
                assert_eq!(actual, r);
            }
            Err(e) => panic!("{:?}", e),
        }
    }

    #[test]
    fn doc_props_with_empty_text_load() {
        // What Excel writes when the author fields are blank.
        let core = r#"<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator></dc:creator><cp:lastModifiedBy></cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">2015-06-05T18:19:34Z</dcterms:created></cp:coreProperties>"#;
        let parsed = xml_deserialize_from_str::<DocPropCore>(core).unwrap();
        assert_eq!(parsed.creator.as_ref().unwrap().val, "");
        assert_eq!(parsed.last_modified_by.as_ref().unwrap().val, "");
        // And what we write back reads again.
        use crate::xml_serialize_with_decl;
        let again = xml_serialize_with_decl(parsed);
        xml_deserialize_from_str::<DocPropCore>(&again).unwrap();

        let app = r#"<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application></Application></Properties>"#;
        xml_deserialize_from_str::<DocPropApp>(app).unwrap();
    }

    #[test]
    fn doc_prop_app_test() {
        let xml = include_str!("../../examples/doc_prop_app.xml");
        let r = xml_deserialize_from_str::<DocPropApp>(xml);
        match r {
            Ok(core) => {
                use crate::xml_serialize_with_decl;
                let actual = xml_serialize_with_decl(core);
                let r = in_one_line(&xml);
                assert_eq!(actual, r);
            }
            Err(e) => panic!("{:?}", e),
        }
    }

    #[test]
    fn doc_prop_custom_test() {
        let xml = include_str!("../../examples/doc_prop_custom.xml");
        let r = xml_deserialize_from_str::<DocPropCustom>(xml);
        match r {
            Ok(core) => {
                use crate::xml_serialize_with_decl;
                let actual = xml_serialize_with_decl(core);
                let r = in_one_line(&xml);
                assert_eq!(actual, r);
            }
            Err(e) => panic!("{:?}", e),
        }
    }
}
