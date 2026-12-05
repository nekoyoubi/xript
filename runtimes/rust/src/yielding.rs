//! Machinery behind [`RuntimeMode::Async`](crate::sandbox::RuntimeMode::Async):
//! host futures surfaced to script as genuinely pending promises, and the
//! execution budget enforced across the awaits a yielding call makes.
//!
//! The sync runtime's interrupt frames are pushed for the length of a call on
//! the thread running it. A yielding call is not contiguous: between polls it
//! holds neither the runtime lock nor the thread, and other calls on the same
//! runtime interleave with it. So here a frame is pushed for the length of one
//! poll, and a [`Watch`] carries the deadline and the cancellation tokens
//! across the gaps, where no bytecode runs and the interrupt handler cannot see
//! them.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context as TaskContext, Poll, Waker};
use std::time::{Duration, Instant};

use crate::error::XriptError;
use crate::pending::CallToken;
use crate::sandbox::{CancellationToken, InterruptFrame, XriptRuntime};

/// How often a watcher thread re-checks a parked call's deadline and tokens.
/// Cancellation of a call that is awaiting a host future is observed within
/// this interval.
#[cfg(feature = "threads")]
const WATCH_TICK: Duration = Duration::from_millis(5);

/// Marks a value `Send` that never actually leaves the thread it was created
/// on. Used only where a closure or result is handed to an rquickjs entry point
/// that demands `Send` for the parallel feature while the work is driven to
/// completion on the calling thread.
pub(crate) struct AssertSend<T>(pub(crate) T);

// SAFETY: every use site drives the wrapped value to completion with
// `pollster::block_on` on the thread that created it, so it is never touched
// from another thread.
unsafe impl<T> Send for AssertSend<T> {}

impl<T> AssertSend<T> {
    pub(crate) fn into_inner(self) -> T {
        self.0
    }
}

/// Waits for a native promise to settle, reading its state natively and
/// waking through `internals.watchSettle`, so no `then` or `constructor` a
/// script planted runs. With `give_up` it resolves to `None` once nothing is
/// left that could settle the promise: no job is queued and no async host
/// work is outstanding.
pub(crate) struct Settling<'js> {
    promise: rquickjs::Promise<'js>,
    waker: Option<std::rc::Rc<std::cell::RefCell<Waker>>>,
    give_up: bool,
}

impl<'js> Settling<'js> {
    pub(crate) fn new(promise: rquickjs::Promise<'js>, give_up: bool) -> Self {
        Self { promise, waker: None, give_up }
    }

    fn quiet(&self) -> bool {
        let ctx = self.promise.ctx();
        !crate::dispatch::jobs_pending(ctx)
            && !crate::sandbox::HostWork::of(ctx).is_some_and(|work| work.outstanding())
    }
}

impl<'js> Future for Settling<'js> {
    type Output = Option<rquickjs::Result<rquickjs::Value<'js>>>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Self::Output> {
        if let Some(result) = self.promise.result::<rquickjs::Value<'js>>() {
            return Poll::Ready(Some(result));
        }
        match self.waker {
            Some(ref waker) => waker.borrow_mut().clone_from(cx.waker()),
            None => {
                let shared = std::rc::Rc::new(std::cell::RefCell::new(cx.waker().clone()));
                let wake_from = shared.clone();
                let ctx = self.promise.ctx().clone();
                if let (Ok(wake), Ok(watch)) = (
                    rquickjs::Function::new(ctx.clone(), move || wake_from.borrow().wake_by_ref()),
                    crate::internals::get::<rquickjs::Function>(&ctx, "watchSettle"),
                ) {
                    let _ = watch.call::<_, rquickjs::Value>((self.promise.clone(), wake));
                }
                self.waker = Some(shared);
            }
        }
        if self.give_up && self.quiet() {
            return Poll::Ready(None);
        }
        Poll::Pending
    }
}

/// [`Settling`] that waits however long the promise takes.
pub(crate) fn settled(promise: rquickjs::Promise<'_>) -> Settled<'_> {
    Settled(Settling::new(promise, false))
}

pub(crate) struct Settled<'js>(Settling<'js>);

impl<'js> Future for Settled<'js> {
    type Output = rquickjs::Result<rquickjs::Value<'js>>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Self::Output> {
        match Pin::new(&mut self.0).poll(cx) {
            Poll::Ready(Some(result)) => Poll::Ready(result),
            _ => Poll::Pending,
        }
    }
}

/// Pending once, then ready: parks the task until something that holds its
/// waker (a spawned host future the engine just polled) wakes it.
#[derive(Default)]
pub(crate) struct UntilWoken {
    parked: bool,
}

impl Future for UntilWoken {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, _cx: &mut TaskContext<'_>) -> Poll<()> {
        if self.parked {
            return Poll::Ready(());
        }
        self.parked = true;
        Poll::Pending
    }
}

/// The budget of one yielding call, shared between the poll wrapper, the
/// in-context abort check, and the watcher thread.
pub(crate) struct Watch {
    deadline: Instant,
    debug_clock: Option<Arc<AtomicU64>>,
    host: Mutex<Option<crate::host_time::FrameHost>>,
    token: Option<CancellationToken>,
    call_token: Mutex<Option<CallToken>>,
    interrupted: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    waker: Mutex<Option<Waker>>,
    done: AtomicBool,
    #[cfg(feature = "threads")]
    watching: AtomicBool,
}

impl Watch {
    pub(crate) fn new(frame: &InterruptFrame) -> Arc<Self> {
        Arc::new(Self {
            deadline: frame.deadline,
            debug_clock: frame.debug_clock.clone(),
            host: Mutex::new(frame.host.clone()),
            token: frame.token.clone(),
            call_token: Mutex::new(frame.call_token.clone()),
            interrupted: frame.interrupted.clone(),
            cancelled: frame.cancelled.clone(),
            waker: Mutex::new(None),
            done: AtomicBool::new(false),
            #[cfg(feature = "threads")]
            watching: AtomicBool::new(false),
        })
    }

    fn call_token(&self) -> Option<CallToken> {
        self.call_token
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Charges the call only for its own running time from here on; see
    /// [`crate::host_time`].
    pub(crate) fn adopt_host(&self, host: crate::host_time::FrameHost) {
        *self.host.lock().unwrap_or_else(|p| p.into_inner()) = Some(host);
    }

    fn adopt_call_token(&self, token: Option<CallToken>) {
        let mut slot = self.call_token.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_none() {
            *slot = token;
        }
    }

    /// The error a parked call should settle with now, if its budget is spent
    /// or it was cancelled. Also latches the matching flag, so a classifier
    /// reading the flags afterwards agrees.
    pub(crate) fn tripped(&self) -> Option<XriptError> {
        let cancelled = self.cancelled.load(Ordering::Relaxed)
            || self.token.as_ref().map(|t| t.is_cancelled()).unwrap_or(false)
            || self.call_token().map(|t| t.is_cancelled()).unwrap_or(false);
        if cancelled {
            self.cancelled.store(true, Ordering::Relaxed);
            return Some(XriptError::Cancelled);
        }
        let paused = self
            .debug_clock
            .as_ref()
            .map(|c| Duration::from_millis(c.load(Ordering::Relaxed)))
            .unwrap_or_default();
        let host = self
            .host
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(crate::host_time::FrameHost::credit)
            .unwrap_or_default();
        if self.interrupted.load(Ordering::Relaxed) || Instant::now() >= self.deadline + paused + host {
            self.interrupted.store(true, Ordering::Relaxed);
            return Some(XriptError::ExecutionLimit {
                limit: "timeout_ms".into(),
            });
        }
        None
    }

    /// Remembers who to wake and makes sure a watcher is running, so a call
    /// parked on a host future that never settles still times out or observes
    /// cancellation.
    ///
    /// Without the `threads` feature there is no watcher thread to do that, so
    /// the call wakes itself instead and is re-polled straight away, re-checking
    /// its deadline and tokens each time: still bounded, at the cost of spinning
    /// while it waits.
    fn arm(self: &Arc<Self>, waker: &Waker) {
        *self.waker.lock().unwrap_or_else(|p| p.into_inner()) = Some(waker.clone());
        #[cfg(not(feature = "threads"))]
        waker.wake_by_ref();
        #[cfg(feature = "threads")]
        if !self.watching.swap(true, Ordering::SeqCst) {
            self.spawn_watcher();
        }
    }

    #[cfg(feature = "threads")]
    fn spawn_watcher(self: &Arc<Self>) {
        let watch = self.clone();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(WATCH_TICK);
                if watch.done.load(Ordering::SeqCst) {
                    return;
                }
                if watch.tripped().is_some() {
                    if let Some(waker) = watch.waker.lock().unwrap_or_else(|p| p.into_inner()).take() {
                        waker.wake();
                    }
                    return;
                }
            }
        });
    }

    pub(crate) fn finish(&self) {
        self.done.store(true, Ordering::SeqCst);
    }
}

/// Awaits `inner` inside the context unless the call's budget runs out or it
/// is cancelled first. Lives inside the `async_with!` body on purpose: giving
/// up there lets the body return normally while the runtime lock is held, so
/// every JS value it owns is released under the lock rather than dropped from
/// outside it.
pub(crate) struct Abortable<F> {
    inner: F,
    watch: Arc<Watch>,
}

impl<F> Abortable<F> {
    pub(crate) fn new(inner: F, watch: Arc<Watch>) -> Self {
        Self { inner, watch }
    }
}

impl<F: Future + Unpin> Future for Abortable<F> {
    type Output = std::result::Result<F::Output, XriptError>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Self::Output> {
        if let Some(error) = self.watch.tripped() {
            return Poll::Ready(Err(error));
        }
        match Pin::new(&mut self.inner).poll(cx) {
            Poll::Ready(value) => Poll::Ready(Ok(value)),
            Poll::Pending => {
                self.watch.arm(cx.waker());
                Poll::Pending
            }
        }
    }
}

/// Wraps one yielding call so every poll runs inside an interrupt frame on the
/// polling thread, carrying that call's deadline and tokens and nobody else's.
///
/// Dropping it before it completes cancels the call: the call is driven to
/// its cancellation point on the dropping thread instead of being torn down
/// mid-flight, because the suspended body owns JS values that may only be
/// released while the runtime lock is held.
///
/// Each poll also runs in the call's own caller lane, so the mod it is credited
/// to does not depend on what other calls pushed while it was parked, and its
/// frame is registered for that lane, so work resumed in the lane later (a
/// continuation an async binding hands back during another call's poll) runs
/// under this call's budget and no other.
pub(crate) struct Governed<'a, F: Future> {
    runtime: &'a XriptRuntime,
    frame: InterruptFrame,
    watch: Arc<Watch>,
    lane: crate::caller_context::CallerLane,
    inner: Option<Pin<Box<F>>>,
    started: bool,
}

impl<'a, F: Future> Governed<'a, F> {
    pub(crate) fn new(runtime: &'a XriptRuntime, mut frame: InterruptFrame, watch: Arc<Watch>, inner: F) -> Self {
        let lane = runtime.caller_context().fork();
        if let Some(clock) = runtime.probe().host_clock() {
            let host = clock.mark(Some(lane.id()));
            watch.adopt_host(host.clone());
            frame.host = Some(host);
        }
        Self {
            runtime,
            frame,
            watch,
            lane,
            inner: Some(Box::pin(inner)),
            started: false,
        }
    }

    fn poll_governed(&mut self, cx: &mut TaskContext<'_>) -> Poll<F::Output> {
        let Some(inner) = self.inner.as_mut() else {
            return Poll::Pending;
        };
        self.started = true;
        self.watch.adopt_call_token(crate::sandbox::current_call_token());
        let lane = self.lane.id();
        let mut frame = self.frame.clone();
        frame.call_token = self.watch.call_token();
        frame.lane = Some(lane);
        self.runtime.probe().budget_lane(lane, frame.clone());
        let _frame = self.runtime.push_interrupt_frame(frame);
        let _lane = self.runtime.caller_context().activate(lane);
        let _held = crate::reentry::Holding::of(self.runtime.context_key());
        let _running = self.runtime.probe().host_clock().map(|clock| clock.park(lane).running());
        let polled = inner.as_mut().poll(cx);
        if polled.is_ready() {
            self.watch.finish();
            self.inner = None;
            self.runtime.probe().release_lane(lane);
        }
        polled
    }
}

impl<F: Future> Future for Governed<'_, F> {
    type Output = F::Output;

    fn poll(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Self::Output> {
        self.poll_governed(cx)
    }
}

impl<F: Future> Drop for Governed<'_, F> {
    fn drop(&mut self) {
        if self.inner.is_some() && self.started {
            self.watch.cancelled.store(true, Ordering::Relaxed);
            pollster::block_on(std::future::poll_fn(|cx| self.poll_governed(cx)));
        }
        self.watch.finish();
        self.runtime.probe().release_lane(self.lane.id());
        if let Some(clock) = self.runtime.probe().host_clock() {
            clock.release(self.lane.id());
        }
    }
}
