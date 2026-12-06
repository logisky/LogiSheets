use imbl::{Vector, hashmap::HashMap};
use logisheets_base::{ExtBookId, FuncId, SheetId, TextId};
use num::{Num, NumCast};
use std::hash::Hash;
use std::ops::AddAssign;

pub const BLOCKREF_ID: FuncId = 0;
pub const BLOCKREFS_ID: FuncId = 1;

pub type SheetIdManager = IdManager<SheetId>;
pub type BookIdManager = IdManager<ExtBookId>;
pub type TextIdManager = IdManager<TextId>;
pub type FuncIdManager = IdManager<FuncId>;
pub type NameIdManager = name_id_manager::NameIdManager;

mod name_id_manager;

impl SheetIdManager {
    pub fn new_with_default_sheet() -> Self {
        let mut ids = HashMap::new();
        ids.insert("Sheet1".to_string(), 0);
        let mut names = HashMap::new();
        names.insert(0, "Sheet1".to_string());
        Self {
            next_available: 1,
            ids,
            names,
            reserved_ids: Vector::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct IdManager<T>
where
    T: Copy + Num + AddAssign + NumCast + Eq + Hash,
{
    next_available: T,
    ids: HashMap<String, T>,
    /// The reverse of `ids`, kept in step by every method that writes `ids`.
    ///
    /// `get_string` used to find an id by scanning `ids`, so reading any text
    /// cell cost a pass over every distinct string in the workbook. Under a
    /// block column read (BLOCKREFSB) inside a per-row `unique` rule that one
    /// scan compounded to O(n⁴) per edit: a 400-row unique field took a minute
    /// to accept a keystroke.
    names: HashMap<T, String>,
    reserved_ids: Vector<T>,
}

impl<T> IdManager<T>
where
    T: Copy + Num + AddAssign + NumCast + Eq + Hash,
{
    pub fn new(start: T) -> Self {
        IdManager {
            next_available: start,
            ids: HashMap::new(),
            names: HashMap::new(),
            reserved_ids: Vector::new(),
        }
    }

    pub fn new_with_reserved_ids(start: T, reserved: Vec<(T, String)>) -> Self {
        let mut ids = HashMap::new();
        let mut names = HashMap::new();
        let mut reserved_ids = Vector::new();
        for (id, name) in reserved {
            names.insert(id, name.clone());
            ids.insert(name, id);
            reserved_ids.push_back(id);
        }
        IdManager {
            next_available: start,
            ids,
            names,
            reserved_ids,
        }
    }

    pub fn has(&self, name: &str) -> Option<T> {
        match self.ids.get(name) {
            Some(id) => Some(id.clone()),
            None => None,
        }
    }

    fn registry(&mut self, name: String) -> T {
        let r = self.next_available;
        self.names.insert(r, name.clone());
        self.ids.insert(name, self.next_available);
        let _1: T = NumCast::from(1usize).unwrap();
        self.next_available += _1;
        while self.reserved_ids.contains(&self.next_available) {
            self.next_available += _1;
        }
        r
    }

    pub fn rename(&mut self, old_name: &str, new_name: String) {
        let result = self.ids.get(old_name);
        if result.is_none() {
            return;
        }
        let id = result.unwrap().clone();
        self.ids.remove(old_name);
        self.names.insert(id, new_name.clone());
        self.ids.insert(new_name, id);
    }

    /// Release a `name -> id` entry so the name becomes available for
    /// registration again. This is the removal half of `rename` without the
    /// re-insert. Only the name mapping is dropped; the numeric id is
    /// intentionally NOT recycled, because ids are stable identities that
    /// other managers and formulas may still reference. Returns the released
    /// id, if the name was registered.
    pub fn remove_name(&mut self, name: &str) -> Option<T> {
        let id = self.ids.remove(name)?;
        // Only drop the reverse entry if it still names this string: a later
        // rename may have pointed the id elsewhere.
        if self.names.get(&id).map(|n| n == name).unwrap_or(false) {
            self.names.remove(&id);
        }
        Some(id)
    }

    pub fn get_or_register_id(&mut self, name: &str) -> T {
        match self.ids.get(name) {
            Some(r) => r.clone(),
            None => self.registry(name.to_owned()),
        }
    }

    pub fn get_id(&self, name: &str) -> Option<&T> {
        self.ids.get(name)
    }

    pub fn get_string(&self, id: &T) -> Option<String> {
        self.names.get(id).cloned()
    }

    pub fn get_all_ids(&self) -> Vec<T> {
        self.ids.iter().map(|(_, id)| id.clone()).collect()
    }
}

impl FuncIdManager {
    pub fn get_func_id(&mut self, name: &str) -> FuncId {
        let s = name.to_uppercase();
        self.get_or_register_id(&s)
    }

    pub fn init() -> Self {
        Self::new_with_reserved_ids(
            2,
            vec![
                (BLOCKREF_ID, "BLOCKREF".to_string()),
                (BLOCKREFS_ID, "BLOCKREFS".to_string()),
            ],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_string_follows_register_rename_and_remove() {
        let mut m = TextIdManager::new(0);
        let a = m.get_or_register_id("alpha");
        let b = m.get_or_register_id("beta");
        assert_eq!(m.get_string(&a).as_deref(), Some("alpha"));
        assert_eq!(m.get_string(&b).as_deref(), Some("beta"));

        m.rename("alpha", "gamma".to_string());
        assert_eq!(m.get_string(&a).as_deref(), Some("gamma"));
        assert_eq!(m.get_id("alpha"), None);

        assert_eq!(m.remove_name("beta"), Some(b));
        assert_eq!(m.get_string(&b), None);
        // The id is not recycled: a new name gets a fresh one.
        let c = m.get_or_register_id("beta");
        assert_ne!(c, b);
        assert_eq!(m.get_string(&c).as_deref(), Some("beta"));
    }

    #[test]
    fn reserved_and_default_ids_resolve_back_to_their_names() {
        let f = FuncIdManager::init();
        assert_eq!(f.get_string(&BLOCKREF_ID).as_deref(), Some("BLOCKREF"));
        let s = SheetIdManager::new_with_default_sheet();
        assert_eq!(s.get_string(&0).as_deref(), Some("Sheet1"));
    }
}
