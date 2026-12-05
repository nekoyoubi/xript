//! The two error sinks a host can listen on: handler failures the runtime
//! swallows ([`HookError`]) and promise rejections no handler took
//! ([`UnhandledRejection`]). Both are held to shared corpora,
//! `spec/hook-error-tests.json` and `spec/rejection-tests.json`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use rquickjs::{qjs, Ctx, Function, JsLifetime, Object, Persistent, Value};

use crate::caller_context::CallerContext;
use crate::error::{Result, XriptError};

/// What kind of handler threw.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookErrorKind {
    /// A hook handler or a hook fill.
    Hook,
    /// An `events` subscriber.
    Event,
    /// A fragment lifecycle handler.
    Fragment,
}

impl HookErrorKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Hook => "hook",
            Self::Event => "event",
            Self::Fragment => "fragment",
        }
    }

    fn parse(text: &str) -> Self {
        match text {
            "event" => Self::Event,
            "fragment" => Self::Fragment,
            _ => Self::Hook,
        }
    }
}

/// One handler failure the runtime swallowed. The fire's results are the same
/// with or without a sink: the handler's result still reads as `undefined`.
#[derive(Debug, Clone, PartialEq)]
pub struct HookError {
    pub kind: HookErrorKind,
    /// The hook id, the event id the handler subscribed to, or the fragment id.
    pub id: String,
    /// The hook phase the fire named, or the fragment lifecycle (`mount`,
    /// `update`, ...); otherwise `None`.
    pub phase: Option<String>,
    /// The mod that registered the handler, or `None` for host code.
    pub mod_id: Option<String>,
    /// The thrown value's `name`; `"Error"` when it has none.
    pub name: String,
    /// The thrown value's `message`, or the value itself as text when a
    /// non-object was thrown.
    pub message: String,
    /// The thrown value's `stack`, when it carries one. Engine-specific text.
    pub stack: Option<String>,
}

/// Receives every [`HookError`]. A panicking sink is contained and changes
/// nothing the runtime does.
pub type HookErrorSink = Arc<dyn Fn(&HookError) + Send + Sync>;

/// A promise in the sandbox that rejected and still had no handler once the
/// host call that queued it had finished, its jobs drained.
#[derive(Debug, Clone, PartialEq)]
pub struct UnhandledRejection {
    /// The mod whose code was running when the promise rejected, or `None`
    /// for host code.
    pub mod_id: Option<String>,
    pub name: String,
    pub message: String,
    pub stack: Option<String>,
}

/// Receives every [`UnhandledRejection`]. A panicking sink is contained and
/// changes nothing the runtime does.
pub type UnhandledRejectionSink = Arc<dyn Fn(&UnhandledRejection) + Send + Sync>;

/// Hands a failure to the sink, containing a panic.
pub(crate) fn send(sink: Option<&HookErrorSink>, error: &HookError) {
    if let Some(sink) = sink {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink(error)));
    }
}

fn send_rejection(sink: &UnhandledRejectionSink, rejection: &UnhandledRejection) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink(rejection)));
}

/// The name reported for a hook handler whose promise a synchronous fire
/// could not settle.
pub(crate) const ASYNC_HANDLER_ERROR: &str = "AsyncHandlerError";

const DESCRIBE: &str = r#"
    var protoOf = Object.getPrototypeOf;
    var reflectGet = Reflect.get;
    var sharedProtos = [Object.prototype, Array.prototype, protoOf(function () {})];
    function field(e, key) {
        for (var target = e; target !== null; target = protoOf(target)) {
            if (target === sharedProtos[0] || target === sharedProtos[1] || target === sharedProtos[2]) return undefined;
            if (ownDescriptor(target, key) !== undefined) return reflectGet(target, key, e);
        }
        return undefined;
    }
    internals.describeFailure = function (e) {
        var name = "Error", message = "", stack = null;
        if (e !== null && (typeof e === "object" || typeof e === "function")) {
            try { var n = field(e, "name"); if (typeof n === "string") name = n; } catch (ignored) {}
            try { var m = field(e, "message"); if (typeof m === "string") message = m; } catch (ignored) {}
            try { var s = field(e, "stack"); if (typeof s === "string") stack = s; } catch (ignored) {}
        } else {
            try { message = toText(e); } catch (ignored) {}
        }
        var out = objectCreate(null);
        put(out, "name", name);
        put(out, "message", message);
        put(out, "stack", stack);
        return out;
    };
"#;

const REPORT: &str = r#"
    var describeFailure = internals.describeFailure;
    internals.reportFailure = function (kind, id, phase, owner, e) {
        var described = describeFailure(e);
        try {
            reportRaw(kind, id, typeof phase === "string" ? phase : null, typeof owner === "string" && owner !== "" ? owner : null,
                described.name, described.message, described.stack);
        } catch (ignored) {}
    };
"#;

/// Installs `internals.describeFailure`, and with a sink
/// `internals.reportFailure`, which sandbox-side handler loops call with a
/// caught value. Without a sink no handler loop reads a thrown value.
pub(crate) fn install(ctx: &Ctx<'_>, sink: Option<&HookErrorSink>) -> Result<()> {
    let engine = |e: rquickjs::Error| XriptError::Engine(e.to_string());
    crate::internals::run::<_, ()>(ctx, "", DESCRIBE, ()).map_err(engine)?;
    let Some(sink) = sink.cloned() else {
        return Ok(());
    };
    let report = Function::new(
        ctx.clone(),
        move |kind: String, id: String, phase: Option<String>, owner: Option<String>, name: String, message: String, stack: Option<String>| {
            send(
                Some(&sink),
                &HookError {
                    kind: HookErrorKind::parse(&kind),
                    id,
                    phase,
                    mod_id: owner,
                    name,
                    message,
                    stack,
                },
            );
        },
    )
    .map_err(engine)?;
    crate::internals::run::<_, ()>(ctx, "reportRaw", REPORT, (report,)).map_err(engine)
}

/// A thrown or rejected value's `(name, message, stack)`.
pub(crate) type Described = (String, String, Option<String>);

/// A sandbox function that reads the value it is called with into `slot`.
pub(crate) fn keeper<'js>(ctx: &Ctx<'js>, slot: Arc<Mutex<Option<Described>>>) -> rquickjs::Result<Function<'js>> {
    Function::new(ctx.clone(), move |ctx: Ctx<'js>, value: Value<'js>| {
        *slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(describe(&ctx, value));
    })
}

/// A thrown or rejected value read into `(name, message, stack)` by the
/// corpus rules. Reading it may run script getters; none can escape.
pub(crate) fn describe<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> Described {
    let fallback = || ("Error".to_string(), String::new(), None);
    let Ok(describe) = crate::internals::get::<Function>(ctx, "describeFailure") else {
        return fallback();
    };
    let Ok(described) = describe.call::<_, Object>((value,)) else {
        let _ = ctx.catch();
        return fallback();
    };
    let text = |key: &str| described.get::<_, Option<String>>(key).ok().flatten();
    (
        text("name").unwrap_or_else(|| "Error".to_string()),
        text("message").unwrap_or_default(),
        text("stack"),
    )
}

/// A value's identity, as `Value`'s own equality reads it.
fn identity(value: &Value<'_>) -> (i32, u64) {
    let raw = value.as_raw();
    // SAFETY: reading the tag and payload bits of a live value never touches
    // the heap.
    unsafe { (qjs::JS_VALUE_GET_TAG(raw), qjs::JS_VALUE_GET_FLOAT64(raw).to_bits()) }
}

struct Held {
    key: (i32, u64),
    promise: Option<Persistent<Value<'static>>>,
    reason: Persistent<Value<'static>>,
    mod_id: Option<String>,
}

// SAFETY: a held promise and reason are only restored or dropped on the
// runtime they came from, under its lock: the tracker runs inside the engine,
// and `flush` and `clear` run inside a call or under `with_context`.
unsafe impl Send for Held {}

/// The rejections a call has seen and not yet seen handled.
pub(crate) struct RejectionLog {
    held: Mutex<Vec<Held>>,
    sink: UnhandledRejectionSink,
    idling: AtomicBool,
}

impl RejectionLog {
    pub(crate) fn new(sink: UnhandledRejectionSink) -> Arc<Self> {
        Arc::new(Self {
            held: Mutex::new(Vec::new()),
            sink,
            idling: AtomicBool::new(false),
        })
    }

    /// Makes `ctx`'s job failures reach this log, read as the mod `caller`
    /// says is running.
    pub(crate) fn watch_jobs(self: &Arc<Self>, ctx: &Ctx<'_>, caller: CallerContext) {
        let _ = ctx.store_userdata(JobFailures { log: self.clone(), caller });
    }

    /// Marks the runtime as settling leftover work, until the guard drops: a
    /// job that throws out of the engine then, as a stopped continuation
    /// does, is held to report, since no call is left to fail with it.
    pub(crate) fn idling(self: &Arc<Self>) -> Idling {
        self.idling.store(true, Ordering::Relaxed);
        Idling(self.clone())
    }

    /// The engine's rejection tracker over this log: a rejection with no
    /// handler is held, with the mod running when it rejected, and dropped
    /// again if it gains one.
    pub(crate) fn tracker(self: &Arc<Self>, caller: CallerContext) -> rquickjs::runtime::RejectionTracker {
        let log = self.clone();
        Box::new(move |ctx: Ctx<'_>, promise: Value<'_>, reason: Value<'_>, is_handled: bool| {
            let key = identity(&promise);
            let mut held = log.held.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if is_handled {
                held.retain(|entry| entry.key != key);
                return;
            }
            held.push(Held {
                key,
                promise: Some(Persistent::save(&ctx, promise)),
                reason: Persistent::save(&ctx, reason),
                mod_id: caller.current(),
            });
        })
    }

    /// Reports every rejection still unhandled, in the order they rejected,
    /// and forgets them. Each reason is read as the mod it rejected under.
    pub(crate) fn flush(&self, ctx: &Ctx<'_>, caller: &CallerContext) {
        let held: Vec<Held> = std::mem::take(&mut *self.held.lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
        for entry in held {
            if let Some(promise) = entry.promise {
                drop(promise.restore(ctx));
            }
            let Ok(reason) = entry.reason.restore(ctx) else {
                continue;
            };
            let (name, message, stack) = {
                let _caller = caller.enter(entry.mod_id.clone());
                describe(ctx, reason)
            };
            send_rejection(
                &self.sink,
                &UnhandledRejection {
                    mod_id: entry.mod_id,
                    name,
                    message,
                    stack,
                },
            );
        }
    }

    /// Releases every held value without reporting, for a runtime going away.
    pub(crate) fn clear(&self) {
        self.held.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
    }
}

/// Ends the idling mark [`RejectionLog::idling`] set.
pub(crate) struct Idling(Arc<RejectionLog>);

impl Drop for Idling {
    fn drop(&mut self) {
        self.0.idling.store(false, Ordering::Relaxed);
    }
}

struct JobFailures {
    log: Arc<RejectionLog>,
    caller: CallerContext,
}

// SAFETY: `JobFailures` holds no JS values, so it has no `'js` lifetime to change.
unsafe impl<'js> JsLifetime<'js> for JobFailures {
    type Changed<'to> = JobFailures;
}

/// A job on `ctx` just threw out of the engine. While the runtime is idling
/// the thrown value is held as an unhandled rejection of the running mod;
/// inside a call it is left for that call to end with.
pub(crate) fn job_threw(ctx: &Ctx<'_>) {
    let Some(failures) = ctx.userdata::<JobFailures>() else {
        return;
    };
    if !failures.log.idling.load(Ordering::Relaxed) {
        return;
    }
    let reason = ctx.catch();
    let mod_id = failures.caller.current();
    failures.log.held.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(Held {
        key: (i32::MIN, 0),
        promise: None,
        reason: Persistent::save(ctx, reason),
        mod_id,
    });
}
