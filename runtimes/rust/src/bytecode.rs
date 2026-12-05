//! Compiling script to QuickJS bytecode and running it back.
//!
//! Two users share this. The runtime's own sandbox-side code (the event bus
//! kernel, the bridge kit, the console formatter, the install snippets) is
//! fixed text, so each piece is compiled once per process and every later
//! runtime reads the bytecode instead of parsing the source again.
//!
//! A host can also compile its own scripts ahead of time
//! ([`XriptRuntime::compile`](crate::XriptRuntime::compile)). QuickJS does not
//! validate bytecode as it reads it: malformed bytes can corrupt memory. So a
//! compiled script travels in an envelope naming the build that wrote it and
//! carrying a checksum of the payload, and nothing is handed to QuickJS unless
//! the envelope matches this build exactly and the checksum holds. That
//! refuses a stale cache or another build's output; it does not make bytes
//! from anyone but the host itself safe to load.

use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::sync::{Arc, Mutex, OnceLock};

use rquickjs::{qjs, Ctx, FromJs, Value};

use crate::error::{Result, XriptError};

/// The file name `Ctx::eval` gives a script, kept so a stack trace reads the
/// same whether its frame came from source or from bytecode.
const FILE_NAME: &CStr = c"eval_script";

/// Compiles `source` as a strict global script, exactly as `Ctx::eval` would
/// compile it, and serializes the result without running anything.
pub(crate) fn compile(ctx: &Ctx<'_>, source: &str) -> rquickjs::Result<Vec<u8>> {
    compile_with(ctx, source, true)
}

/// Evaluates script code a host or a mod supplies as a sloppy-mode global
/// script, as every other runtime evaluates a classic entry and `execute()`
/// code. `Ctx::eval` would force strict mode.
pub(crate) fn eval_script<'js, V: FromJs<'js>>(ctx: &Ctx<'js>, source: &str) -> rquickjs::Result<V> {
    let mut options = rquickjs::context::EvalOptions::default();
    options.strict = false;
    ctx.eval_with_options(source, options)
}

/// [`compile`], in strict mode or the sloppy mode [`eval_script`] runs code in.
fn compile_with(ctx: &Ctx<'_>, source: &str, strict: bool) -> rquickjs::Result<Vec<u8>> {
    let text = CString::new(source)?;
    let raw = ctx.as_raw().as_ptr();
    let mode = if strict { qjs::JS_EVAL_FLAG_STRICT } else { 0 };
    let flags = (qjs::JS_EVAL_TYPE_GLOBAL | mode | qjs::JS_EVAL_FLAG_COMPILE_ONLY) as i32;
    // SAFETY: `raw` is the live context `ctx` borrows; `text` is NUL-terminated
    // and outlives the call; the compiled function is freed exactly once.
    unsafe {
        let function = qjs::JS_Eval(raw, text.as_ptr(), source.len() as _, FILE_NAME.as_ptr(), flags);
        if qjs::JS_IsException(function) {
            return Err(rquickjs::Error::Exception);
        }
        let mut length: qjs::size_t = 0;
        let buffer = qjs::JS_WriteObject(raw, &mut length, function, qjs::JS_WRITE_OBJ_BYTECODE as i32);
        qjs::JS_FreeValue(raw, function);
        if buffer.is_null() {
            return Err(rquickjs::Error::Exception);
        }
        let bytes = std::slice::from_raw_parts(buffer, length as usize).to_vec();
        qjs::js_free(raw, buffer.cast());
        Ok(bytes)
    }
}

/// Reads bytecode [`compile`] wrote and runs it, returning the script's
/// completion value as `Ctx::eval` would.
///
/// # Safety
///
/// `bytes` must be bytecode this build of QuickJS wrote. QuickJS trusts what
/// it reads, so anything else can corrupt memory.
unsafe fn run<'js, V: FromJs<'js>>(ctx: &Ctx<'js>, bytes: &[u8]) -> rquickjs::Result<V> {
    let raw = ctx.as_raw().as_ptr();
    // SAFETY: the caller vouches for `bytes`; `JS_EvalFunction` takes
    // ownership of the function it is given.
    let value = unsafe {
        let function = qjs::JS_ReadObject(raw, bytes.as_ptr(), bytes.len() as _, qjs::JS_READ_OBJ_BYTECODE as i32);
        if qjs::JS_IsException(function) {
            return Err(rquickjs::Error::Exception);
        }
        let value = qjs::JS_EvalFunction(raw, function);
        if qjs::JS_IsException(value) {
            return Err(rquickjs::Error::Exception);
        }
        Value::from_raw(ctx.clone(), value)
    };
    V::from_js(ctx, value)
}

type InternalCache = Mutex<HashMap<Box<str>, Arc<[u8]>>>;

fn internal_cache() -> &'static InternalCache {
    static CACHE: OnceLock<InternalCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Evaluates the runtime's own fixed source text, as `Ctx::eval` would,
/// compiling it on first use in this process and reading the cached bytecode
/// every time after. Only for text the runtime itself ships: nothing a host
/// or a mod supplies may reach it, since every distinct text stays cached for
/// the life of the process.
pub(crate) fn eval_internal<'js, V: FromJs<'js>>(ctx: &Ctx<'js>, source: &str) -> rquickjs::Result<V> {
    let cached = internal_cache().lock().unwrap_or_else(|p| p.into_inner()).get(source).cloned();
    let bytes = match cached {
        Some(bytes) => bytes,
        None => {
            let bytes: Arc<[u8]> = compile(ctx, source)?.into();
            internal_cache()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(source.into(), bytes.clone());
            bytes
        }
    };
    // SAFETY: `bytes` was written by `compile` in this process, from text the
    // runtime ships.
    unsafe { run(ctx, &bytes) }
}

const MAGIC: &[u8; 8] = b"XRIPTBC\0";
const FORMAT_VERSION: u32 = 1;

/// Which call a compiled script was compiled for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    /// Run by `execute_compiled`, as `execute` runs source.
    Script = 0,
    /// Run by `execute_compiled_async`, as `execute_async` runs source: the
    /// body of an async function.
    AsyncBody = 1,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Kind::Script => "compile (run it with execute_compiled)",
            Kind::AsyncBody => "compile_async (run it with execute_compiled_async)",
        }
    }
}

/// A probe compiled once per process whose bytecode stands in for the build:
/// two builds that number opcodes, lay out functions, or version their
/// bytecode differently write different bytes for it.
const FINGERPRINT_PROBE: &str = r#"(function (a, b) {
    var list = [a, b, 1.5, "s", null, undefined, true, 10n, /x+/g];
    let { length } = list;
    const object = { a, b, [a]: b, get g() { return a; }, set s(v) { b = v; } };
    for (const item of list) { if (typeof item === "number") a += item; else if (item) b = item; }
    try { throw new Error(String(length)); } catch (e) { b = e.message; } finally { a = a | 0; }
    class C extends Array { #p = 1; static s = 2; m() { return this.#p + super.length; } }
    return async function* () { yield* [await a, b?.c ?? object, new C().m(), `${a}${b}`]; };
})"#;

fn quickjs_version() -> String {
    // SAFETY: `JS_GetVersion` returns a pointer to a static NUL-terminated string.
    unsafe { CStr::from_ptr(qjs::JS_GetVersion()) }.to_string_lossy().into_owned()
}

/// The build a compiled script must come from to be read here, worked out
/// once per process.
fn identity(ctx: &Ctx<'_>) -> rquickjs::Result<&'static str> {
    static IDENTITY: OnceLock<String> = OnceLock::new();
    if let Some(identity) = IDENTITY.get() {
        return Ok(identity);
    }
    let fingerprint = checksum(&compile(ctx, FINGERPRINT_PROBE)?);
    let endian = if cfg!(target_endian = "little") { "le" } else { "be" };
    Ok(IDENTITY.get_or_init(|| {
        format!(
            "xript-runtime {}, QuickJS {}, {}-{}-{}, bytecode {fingerprint:016x}",
            env!("CARGO_PKG_VERSION"),
            quickjs_version(),
            std::env::consts::ARCH,
            usize::BITS,
            endian,
        )
    }))
}

/// A 64-bit checksum of `bytes`. Every step is a bijection of the running
/// state, so changing any one 8-byte word always changes the result. It
/// detects corruption; it authenticates nothing.
fn checksum(bytes: &[u8]) -> u64 {
    const MULTIPLIER: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut state = 0xcbf2_9ce4_8422_2325 ^ (bytes.len() as u64).wrapping_mul(MULTIPLIER);
    let (words, rest) = bytes.as_chunks::<8>();
    for word in words {
        state = (state ^ u64::from_le_bytes(*word)).wrapping_mul(MULTIPLIER).rotate_left(29);
    }
    for &byte in rest {
        state = (state ^ u64::from(byte)).wrapping_mul(MULTIPLIER).rotate_left(29);
    }
    state ^ (state >> 32)
}

/// Compiles `source` for `kind` and wraps it in the envelope [`open`] checks.
pub(crate) fn seal(ctx: &Ctx<'_>, source: &str, kind: Kind) -> rquickjs::Result<Vec<u8>> {
    let identity = identity(ctx)?.as_bytes();
    let payload = compile_with(ctx, source, false)?;
    let mut out = Vec::with_capacity(MAGIC.len() + 4 + 1 + 2 + identity.len() + 16 + payload.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
    out.push(kind as u8);
    out.extend_from_slice(&(identity.len() as u16).to_le_bytes());
    out.extend_from_slice(identity);
    out.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    out.extend_from_slice(&checksum(&payload).to_le_bytes());
    out.extend_from_slice(&payload);
    Ok(out)
}

/// A compiled script's payload whose envelope matched this build and whose
/// checksum held. Only [`open`] makes one.
#[derive(Clone, Copy)]
pub(crate) struct Payload<'a>(&'a [u8]);

impl Payload<'_> {
    /// Runs the payload as a script and returns its completion value.
    pub(crate) fn run<'js>(self, ctx: &Ctx<'js>) -> rquickjs::Result<Value<'js>> {
        // SAFETY: `open` checked that this build wrote these bytes and that
        // they arrived intact.
        unsafe { run(ctx, self.0) }
    }
}

fn refuse(reason: impl std::fmt::Display) -> XriptError {
    XriptError::CompiledScript {
        message: format!("refused to load compiled script: {reason}"),
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
}

impl<'a> Reader<'a> {
    fn take(&mut self, count: usize) -> Result<&'a [u8]> {
        if self.bytes.len() < count {
            return Err(refuse("it is truncated"));
        }
        let (head, rest) = self.bytes.split_at(count);
        self.bytes = rest;
        Ok(head)
    }

    fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().expect("two bytes")))
    }

    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().expect("four bytes")))
    }

    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().expect("eight bytes")))
    }
}

/// Checks `compiled` was written by this build for `kind` and arrived intact,
/// and hands back its payload. Anything else is refused with the reason.
pub(crate) fn open<'a>(ctx: &Ctx<'_>, compiled: &'a [u8], kind: Kind) -> Result<Payload<'a>> {
    let mut reader = Reader { bytes: compiled };
    if reader.take(MAGIC.len()).ok() != Some(MAGIC.as_slice()) {
        return Err(refuse("it is not an xript compiled script"));
    }
    let version = reader.u32()?;
    if version != FORMAT_VERSION {
        return Err(refuse(format!(
            "it uses compiled-script format {version}, and this build reads format {FORMAT_VERSION}"
        )));
    }
    let found_kind = reader.take(1)?[0];
    let identity_length = reader.u16()? as usize;
    let found_identity = reader.take(identity_length)?;
    let expected_identity = identity(ctx).map_err(|e| XriptError::Engine(e.to_string()))?;
    if found_identity != expected_identity.as_bytes() {
        return Err(refuse(format!(
            "it was compiled by a different build ({}); this build is {expected_identity}. Compile it again with this build",
            String::from_utf8_lossy(found_identity)
        )));
    }
    if found_kind != kind as u8 {
        let other = if kind == Kind::Script { Kind::AsyncBody } else { Kind::Script };
        return Err(refuse(if found_kind == other as u8 {
            format!("it was made by {}", other.label())
        } else {
            format!("it names an unknown kind {found_kind}")
        }));
    }
    let length = reader.u64()?;
    let expected_checksum = reader.u64()?;
    if length != reader.bytes.len() as u64 {
        return Err(refuse(format!(
            "its payload should be {length} bytes and is {}",
            reader.bytes.len()
        )));
    }
    if checksum(reader.bytes) != expected_checksum {
        return Err(refuse("its checksum does not match its payload, so it was damaged after it was compiled"));
    }
    Ok(Payload(reader.bytes))
}

#[cfg(test)]
mod tests {
    use super::checksum;

    #[test]
    fn a_changed_word_changes_the_checksum() {
        let original: Vec<u8> = (0..=255u8).cycle().take(1027).collect();
        let base = checksum(&original);
        for index in [0, 7, 8, 500, 1023, 1026] {
            let mut damaged = original.clone();
            damaged[index] ^= 0x10;
            assert_ne!(checksum(&damaged), base, "flipping a bit at {index} went unnoticed");
        }
        assert_ne!(checksum(&original[..1026]), base);
    }
}
