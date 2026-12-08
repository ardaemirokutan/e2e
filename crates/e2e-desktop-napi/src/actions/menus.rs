//! The menu bar item a key shortcut stands for. An app in the background has no key window, so AppKit disables the
//! menu items that act on a window's content (Bold, Close, Save) and their shortcuts do nothing. A key sent to the
//! process still arrives, so without this check such a press succeeds and changes nothing.

use crate::ax::{Element, Value};
use std::time::Instant;

/// A menu item's key equivalent bit that says Command is not held (`kAXMenuItemModifierNoCommand`); the others are
/// `input::MENU_SHIFT`, `MENU_OPTION`, and `MENU_CONTROL`.
const NO_COMMAND: i64 = 8;

/// How deep the walk goes below a menu bar item: Format › Font › Bold is two levels below Format.
const DEPTH: usize = 3;
/// At most this many menus in the bar, and items in one menu, are read.
const MENUS: usize = 32;
const ITEMS: usize = 200;

/// A menu item found for a shortcut: its titles from the menu bar down, and whether it is enabled.
#[derive(Debug, PartialEq)]
pub(super) struct MenuItem {
    pub path: Vec<String>,
    pub enabled: bool,
}

/// One item's key equivalent as accessibility reads it: its character and modifier bits.
struct Equivalent<'a> {
    character: Option<&'a str>,
    modifiers: i64,
}

/// Whether an item's key equivalent is Command with `character` and the `modifiers` bits, the character compared
/// without case (a menu lists `B` for Command-B).
fn matches(equivalent: &Equivalent, character: char, modifiers: i64) -> bool {
    let Some(listed) = equivalent.character else { return false };
    let mut chars = listed.chars();
    let (Some(first), None) = (chars.next(), chars.next()) else { return false };
    equivalent.modifiers & NO_COMMAND == 0 && first.to_lowercase().eq(character.to_lowercase()) && equivalent.modifiers == modifiers
}

/// Finds the first item of `pid`'s menu bar whose shortcut is Command with `character` and the `modifiers` bits
/// (`input::MENU_SHIFT`, `MENU_OPTION`, `MENU_CONTROL`). `None` when no item lists it, the app has no menu bar, a read fails, or `deadline`
/// passes first: the key is then sent as before, since this check only explains a key that would do nothing.
pub(super) fn find(pid: i32, character: char, modifiers: i64, deadline: Instant) -> Option<MenuItem> {
    let bar = Element::application(pid).element("AXMenuBar")?;
    // The first item is the Apple menu, which lists no shortcut of the app's.
    for top in bar.elements("AXChildren", MENUS).ok()?.iter().skip(1) {
        let mut path = vec![top.text("AXTitle").unwrap_or_default()];
        if let Some(found) = walk(top, character, modifiers, &mut path, DEPTH, deadline) {
            return Some(found);
        }
    }
    None
}

/// Looks through the menu `parent` opens, and the submenus below it down to `depth` levels.
fn walk(parent: &Element, character: char, modifiers: i64, path: &mut Vec<String>, depth: usize, deadline: Instant) -> Option<MenuItem> {
    if depth == 0 || Instant::now() >= deadline {
        return None;
    }
    let menu = parent.elements("AXChildren", 1).ok()?.into_iter().next()?;
    for item in menu.elements("AXChildren", ITEMS).ok()? {
        let values = item.attributes(&["AXTitle", "AXMenuItemCmdChar", "AXMenuItemCmdModifiers", "AXEnabled"]).ok()?;
        let title = values[0].as_ref().and_then(|value| value.text().map(str::to_string)).unwrap_or_default();
        let equivalent = Equivalent {
            character: values[1].as_ref().and_then(Value::text),
            modifiers: match values[2] {
                Some(Value::Number(bits)) => bits as i64,
                _ => 0,
            },
        };
        path.push(title);
        if matches(&equivalent, character, modifiers) {
            return Some(MenuItem { path: path.clone(), enabled: values[3].as_ref().and_then(Value::boolean) != Some(false) });
        }
        if let Some(found) = walk(&item, character, modifiers, path, depth - 1, deadline) {
            return Some(found);
        }
        path.pop();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::{MENU_OPTION as OPTION, MENU_SHIFT as SHIFT};

    fn listed(character: Option<&str>, modifiers: i64) -> Equivalent<'_> {
        Equivalent { character, modifiers }
    }

    #[test]
    fn matches_a_shortcut_by_its_character_without_case_and_its_exact_modifiers() {
        assert!(matches(&listed(Some("B"), 0), 'b', 0));
        assert!(matches(&listed(Some("T"), SHIFT), 't', SHIFT));
        assert!(matches(&listed(Some("W"), OPTION), 'w', OPTION));
        assert!(!matches(&listed(Some("W"), OPTION), 'w', 0));
        assert!(!matches(&listed(Some("W"), 0), 'w', OPTION));
        assert!(!matches(&listed(Some("S"), SHIFT | OPTION), 's', SHIFT));
    }

    #[test]
    fn ignores_an_item_with_no_shortcut_or_one_without_command() {
        assert!(!matches(&listed(None, 0), 'b', 0));
        assert!(!matches(&listed(Some(""), 0), 'b', 0));
        assert!(!matches(&listed(Some("B"), NO_COMMAND), 'b', 0));
        assert!(!matches(&listed(Some("AB"), 0), 'a', 0));
    }
}
