//! The menu bar item a key shortcut stands for. An app in the background has no key window, so AppKit disables the
//! menu items that act on a window's content (Bold, Close, Save) and their shortcuts do nothing. A key sent to the
//! process still arrives, so without this check such a press succeeds and changes nothing.

use crate::ax::{self, Element, Value};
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

/// Finds the item of `pid`'s menu bar whose shortcut is Command with `character` and the `modifiers` bits
/// (`input::MENU_SHIFT`, `MENU_OPTION`, `MENU_CONTROL`): the first enabled one, else the first disabled one, since
/// AppKit passes a key over a disabled item to the next item that lists it. `None` when no item lists it, the app has
/// no menu bar, a read fails, or `deadline` passes first: the key is then sent as before, since this check only
/// explains a key that would do nothing.
pub(super) fn find(pid: i32, character: char, modifiers: i64, deadline: Instant) -> Option<MenuItem> {
    let bar = Element::application(pid).element("AXMenuBar")?;
    let mut search = Search { character, modifiers, deadline, disabled: None };
    // The first item is the Apple menu, which lists no shortcut of the app's.
    for top in bar.elements("AXChildren", MENUS).ok()?.iter().skip(1) {
        let mut path = vec![top.text("AXTitle").unwrap_or_default()];
        match search.walk(top, &mut path, DEPTH) {
            Walk::Enabled(found) => return Some(found),
            Walk::Unread => return None,
            Walk::Done => {}
        }
    }
    search.disabled
}

/// A walk of the menu bar for one shortcut, holding the first disabled item that lists it.
struct Search {
    character: char,
    modifiers: i64,
    deadline: Instant,
    disabled: Option<MenuItem>,
}

/// How a walk of one menu ended.
enum Walk {
    /// An enabled item lists the shortcut.
    Enabled(MenuItem),
    /// A read failed or the deadline passed: what was found so far proves nothing.
    Unread,
    /// The menu was read whole.
    Done,
}

impl Search {
    /// Looks through the menu `parent` opens, and the submenus below it down to `depth` levels.
    fn walk(&mut self, parent: &Element, path: &mut Vec<String>, depth: usize) -> Walk {
        if depth == 0 {
            return Walk::Done;
        }
        let menu = match parent.elements("AXChildren", 1) {
            Ok(menus) => menus.into_iter().next(),
            // The app did not answer, or the item went away: what it holds is unknown.
            Err(ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT) => return Walk::Unread,
            // Any other error is an item with no submenu, as the snapshot reads one.
            Err(_) => None,
        };
        let Some(menu) = menu else { return Walk::Done };
        let Ok(items) = menu.elements("AXChildren", ITEMS) else { return Walk::Unread };
        for item in items {
            if Instant::now() >= self.deadline {
                return Walk::Unread;
            }
            let Ok(values) = item.attributes(&["AXTitle", "AXMenuItemCmdChar", "AXMenuItemCmdModifiers", "AXEnabled"]) else {
                return Walk::Unread;
            };
            let title = values[0].as_ref().and_then(|value| value.text().map(str::to_string)).unwrap_or_default();
            let equivalent = Equivalent {
                character: values[1].as_ref().and_then(Value::text),
                modifiers: match values[2] {
                    Some(Value::Number(bits)) => bits as i64,
                    _ => 0,
                },
            };
            path.push(title);
            if matches(&equivalent, self.character, self.modifiers) {
                let found = MenuItem { path: path.clone(), enabled: values[3].as_ref().and_then(Value::boolean) != Some(false) };
                if found.enabled {
                    return Walk::Enabled(found);
                }
                self.disabled.get_or_insert(found);
            }
            match self.walk(&item, path, depth - 1) {
                Walk::Done => {}
                ended => return ended,
            }
            path.pop();
        }
        Walk::Done
    }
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
