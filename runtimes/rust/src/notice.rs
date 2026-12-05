//! Crossing notices: a warning, once per crossing site, through the console
//! handler, when a value crosses the host boundary as less than it was. A
//! built-in whose contents live in internal slots (a `Map`, a `Set`, a typed
//! array, ...) crossing out arrives at the host as a plain object of its own
//! properties; a callback marker in a binding's answer that names no live
//! function arrives in the sandbox as `undefined`. Both are reported, never
//! changed.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use rquickjs::{Ctx, JsLifetime};

use crate::sandbox::{ConsoleHandler, LogSeverity};

/// Where a value crossed the host boundary, as a crossing notice names it.
#[derive(Clone, Copy)]
pub(crate) enum Site<'a> {
    /// An argument passed to a binding.
    Argument(&'a str),
    /// What a callback passed to a binding returned.
    Callback(&'a str),
    /// A script's result.
    Execute,
    /// What an export returned.
    Export(&'a str),
    /// What a hook handler returned.
    Hook(&'a str),
    /// What an event subscriber returned.
    Event(&'a str),
    /// A binding's answer.
    Answer(&'a str),
}

impl Site<'_> {
    fn phrase(&self) -> String {
        match self {
            Site::Argument(binding) => format!("passed to binding '{binding}'"),
            Site::Callback(binding) => format!("returned from a callback passed to binding '{binding}'"),
            Site::Execute => "returned from execute()".to_string(),
            Site::Export(name) => format!("returned from export '{name}'"),
            Site::Hook(name) => format!("returned from a '{name}' hook handler"),
            Site::Event(id) => format!("returned from a '{id}' event subscriber"),
            Site::Answer(binding) => format!("returned from binding '{binding}'"),
        }
    }
}

struct Notices {
    console: Arc<ConsoleHandler>,
    said: Mutex<HashSet<String>>,
}

// SAFETY: `Notices` holds no JS values, so it has no `'js` lifetime to change.
unsafe impl<'js> JsLifetime<'js> for Notices {
    type Changed<'to> = Notices;
}

/// Sends the context's crossing notices to `console`.
pub(crate) fn install(ctx: &Ctx<'_>, console: Arc<ConsoleHandler>) {
    let _ = ctx.store_userdata(Notices { console, said: Mutex::new(HashSet::new()) });
}

/// A built-in named `type_name` crossed at `site` as a plain object.
pub(crate) fn lost(ctx: &Ctx<'_>, type_name: &str, site: Site<'_>) {
    let phrase = site.phrase();
    let article = if type_name.starts_with(['A', 'E', 'I', 'O']) { "an" } else { "a" };
    let message = format!(
        "xript: {article} {type_name} {phrase} crossed as a plain object (only plain objects, arrays and primitives cross)"
    );
    say(ctx, phrase, message);
}

/// A function crossing in at `site` could not be delivered.
pub(crate) fn undelivered_function(ctx: &Ctx<'_>, site: Site<'_>) {
    let phrase = site.phrase();
    let message = format!("xript: a function {phrase} could not be delivered and arrived as undefined");
    say(ctx, phrase, message);
}

fn say(ctx: &Ctx<'_>, phrase: String, message: String) {
    let console = {
        let Some(notices) = ctx.userdata::<Notices>() else {
            return;
        };
        let Ok(mut said) = notices.said.lock() else {
            return;
        };
        if !said.insert(phrase) {
            return;
        }
        notices.console.clone()
    };
    console.dispatch(LogSeverity::Warn, &message);
}
