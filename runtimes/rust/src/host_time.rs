//! Host time a runtime does not charge to scripts.
//!
//! With [`HostTime::Excluded`](crate::sandbox::HostTime::Excluded), time a call
//! spends in host code leaves its `timeout_ms` alone: every sync host binding
//! call, less the script the binding calls back into, and every stretch a
//! yielding call spends parked on its async bindings. A frame moves its
//! deadline back by what accrued while it was live, the way a debugger's
//! paused time does, so only the script's own running time spends the budget.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[derive(Debug, Default)]
struct Clock {
    banked: Duration,
    open: Vec<Option<Instant>>,
}

/// One runtime's host time: the sync binding clock every frame reads, and the
/// time each yielding call has spent parked, by caller lane.
#[derive(Debug, Default)]
pub(crate) struct HostClock {
    clock: Arc<Mutex<Clock>>,
    parks: Mutex<HashMap<u64, Arc<Park>>>,
    key: AtomicUsize,
}

thread_local! {
    /// The clocks of the binding calls running on this thread, innermost last.
    static TIMING: RefCell<Vec<Arc<HostClock>>> = const { RefCell::new(Vec::new()) };
}

impl HostClock {
    /// Ties the clock to the context it times, so script entering that context
    /// pauses the binding call in progress.
    pub(crate) fn bind(&self, key: usize) {
        self.key.store(key, Ordering::Relaxed);
    }

    fn lock(&self) -> MutexGuard<'_, Clock> {
        lock_clock(&self.clock)
    }

    /// Sync binding time accrued so far, an open binding call included.
    pub(crate) fn total(&self) -> Duration {
        sync_total(&self.clock)
    }

    /// Starts timing a sync host binding call until the guard drops.
    pub(crate) fn enter(self: &Arc<Self>) -> HostSegment {
        self.lock().open.push(Some(Instant::now()));
        TIMING.with(|timing| timing.borrow_mut().push(self.clone()));
        HostSegment { clock: self.clone() }
    }

    fn pause(&self) -> Option<usize> {
        let mut clock = self.lock();
        let at = clock.open.len().checked_sub(1)?;
        let since = clock.open[at]?;
        clock.banked += since.elapsed();
        clock.open[at] = None;
        Some(at)
    }

    fn suspend(self: &Arc<Self>) -> Option<Resume> {
        let at = self.pause()?;
        Some(Resume { clock: self.clone(), at })
    }

    /// Called from the interrupt handler, which runs only while bytecode does:
    /// a binding call on this thread still counting host time has reached
    /// script by a path that did not pause it, so it stops counting until it
    /// ends. Whatever host time it has left is charged, never the reverse.
    pub(crate) fn script_ticked(self: &Arc<Self>) {
        let here = TIMING.with(|timing| timing.borrow().iter().any(|clock| Arc::ptr_eq(clock, self)));
        if here {
            self.pause();
        }
    }

    /// A frame's share of host time from here on.
    pub(crate) fn mark(self: &Arc<Self>, lane: Option<u64>) -> FrameHost {
        FrameHost {
            clock: self.clone(),
            mark: self.total(),
            park: lane.map(|lane| self.park(lane)),
        }
    }

    /// The park record of the yielding call running in `lane`.
    pub(crate) fn park(&self, lane: u64) -> Arc<Park> {
        self.parks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entry(lane)
            .or_insert_with(|| Arc::new(Park { state: Mutex::default(), sync: self.clock.clone() }))
            .clone()
    }

    /// The park record of `lane`, if a yielding call there keeps one.
    pub(crate) fn parked(&self, lane: u64) -> Option<Arc<Park>> {
        self.parks.lock().unwrap_or_else(|p| p.into_inner()).get(&lane).cloned()
    }

    /// Forgets a lane's park record once its call is over.
    pub(crate) fn release(&self, lane: u64) {
        self.parks.lock().unwrap_or_else(|p| p.into_inner()).remove(&lane);
    }
}

fn lock_clock(clock: &Mutex<Clock>) -> MutexGuard<'_, Clock> {
    clock.lock().unwrap_or_else(|p| p.into_inner())
}

fn sync_total(clock: &Mutex<Clock>) -> Duration {
    let clock = lock_clock(clock);
    let open = clock.open.last().copied().flatten().map(|since| since.elapsed()).unwrap_or_default();
    clock.banked + open
}

/// Pauses the binding call in progress on this thread for the context `key`
/// while script runs inside it, until the returned guard drops.
pub(crate) fn script_runs(key: usize) -> Option<Resume> {
    let clock = TIMING.with(|timing| {
        timing.borrow().iter().rev().find(|clock| clock.key.load(Ordering::Relaxed) == key).cloned()
    })?;
    clock.suspend()
}

/// Stops timing its binding call when dropped.
pub(crate) struct HostSegment {
    clock: Arc<HostClock>,
}

impl Drop for HostSegment {
    fn drop(&mut self) {
        TIMING.with(|timing| {
            let mut timing = timing.borrow_mut();
            if let Some(at) = timing.iter().rposition(|clock| Arc::ptr_eq(clock, &self.clock)) {
                timing.remove(at);
            }
        });
        let mut clock = self.clock.lock();
        if let Some(Some(since)) = clock.open.pop() {
            clock.banked += since.elapsed();
        }
    }
}

/// Resumes timing a paused binding call when dropped.
pub(crate) struct Resume {
    clock: Arc<HostClock>,
    at: usize,
}

impl Drop for Resume {
    fn drop(&mut self) {
        let mut clock = self.clock.lock();
        if clock.open.len() > self.at {
            clock.open[self.at] = Some(Instant::now());
        }
    }
}

#[derive(Debug, Default)]
struct ParkState {
    outstanding: u32,
    running: u32,
    /// When the current park began, and the sync binding clock's total then.
    since: Option<(Instant, Duration)>,
    banked: Duration,
}

/// The time one yielding call spends parked on its async bindings: from a
/// binding starting until it settles, less any time the call's own code runs,
/// and less the sync binding time another call spent meanwhile, which every
/// frame already reads from the shared clock.
#[derive(Debug)]
pub(crate) struct Park {
    state: Mutex<ParkState>,
    sync: Arc<Mutex<Clock>>,
}

impl Park {
    fn lock(&self) -> MutexGuard<'_, ParkState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn open(&self, state: &mut ParkState) {
        if state.since.is_none() {
            state.since = Some((Instant::now(), sync_total(&self.sync)));
        }
    }

    fn parked_since(&self, since: Instant, sync_at: Duration) -> Duration {
        let overlap = sync_total(&self.sync).saturating_sub(sync_at);
        since.elapsed().saturating_sub(overlap)
    }

    fn close(&self, state: &mut ParkState) {
        if let Some((since, sync_at)) = state.since.take() {
            state.banked += self.parked_since(since, sync_at);
        }
    }

    /// The call's code runs until the guard drops.
    pub(crate) fn running(self: &Arc<Self>) -> Running {
        let mut state = self.lock();
        state.running += 1;
        if state.running == 1 {
            self.close(&mut state);
        }
        Running { park: self.clone() }
    }

    /// An async binding the call reached starts.
    pub(crate) fn start(&self) {
        let mut state = self.lock();
        state.outstanding += 1;
        if state.running == 0 {
            self.open(&mut state);
        }
    }

    /// An async binding the call reached settles.
    pub(crate) fn settle(&self) {
        let mut state = self.lock();
        state.outstanding = state.outstanding.saturating_sub(1);
        if state.outstanding == 0 {
            self.close(&mut state);
        }
    }

    /// Time parked so far.
    pub(crate) fn total(&self) -> Duration {
        let state = self.lock();
        state.banked + state.since.map(|(since, sync_at)| self.parked_since(since, sync_at)).unwrap_or_default()
    }
}

/// Marks a parked call's code as running; see [`Park::running`].
pub(crate) struct Running {
    park: Arc<Park>,
}

impl Drop for Running {
    fn drop(&mut self) {
        let mut state = self.park.lock();
        state.running = state.running.saturating_sub(1);
        if state.running == 0 && state.outstanding > 0 {
            self.park.open(&mut state);
        }
    }
}

/// How far host time has moved one frame's deadline back.
#[derive(Debug, Clone)]
pub(crate) struct FrameHost {
    clock: Arc<HostClock>,
    mark: Duration,
    park: Option<Arc<Park>>,
}

impl FrameHost {
    /// Marks the frame's yielding call as running, if it keeps a park record.
    pub(crate) fn running(&self) -> Option<Running> {
        self.park.as_ref().map(|park| park.running())
    }

    pub(crate) fn credit(&self) -> Duration {
        let sync = self.clock.total().saturating_sub(self.mark);
        sync + self.park.as_ref().map(|park| park.total()).unwrap_or_default()
    }
}
