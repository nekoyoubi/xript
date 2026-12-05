import type { QuickJSAsyncContext, QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";

type Context = QuickJSContext | QuickJSAsyncContext;

/** How a watched promise came out: its value, its rejection reason, or still pending when the watch was released. */
export type Settlement = Outcome | { pending: true; value?: undefined; error?: undefined };

/** A watch the caller never releases, so it settles only with a value or a reason. */
export type Outcome = { value: QuickJSHandle; error?: undefined; pending?: undefined } | { error: QuickJSHandle; value?: undefined; pending?: undefined };

export interface PromiseWatch {
	settled: Promise<Settlement>;
	/** Stops watching. A promise still pending then settles the watch as `{ pending: true }`. */
	release(): void;
}

interface Watch {
	handle: QuickJSHandle;
	settle: (settlement: Settlement) => void;
}

const watchesByContext = new WeakMap<Context, Set<Watch>>();

function watchesOf(context: Context): Set<Watch> {
	let watches = watchesByContext.get(context);
	if (!watches) {
		watches = new Set();
		watchesByContext.set(context, watches);
	}
	return watches;
}

/**
 * The state of `handle` read from the engine's own promise slots, so no script runs: no `then`,
 * `constructor`, or `Promise` a script planted is looked up. A value that is not a native
 * promise settles as itself. The handle a settlement carries is the caller's to release.
 */
function settlementOf(context: Context, handle: QuickJSHandle): Outcome | null {
	const state = context.getPromiseState(handle);
	if (state.type === "pending") return null;
	if (state.type === "rejected") return { error: state.error };
	if (state.notAPromise) return { value: handle.dup() };
	return { value: state.value };
}

/**
 * Watches a sandbox promise for the host. A promise settles only while the engine runs, and the
 * runtime runs {@link sweepPromises} after every drain of its job queue, which is where a watched
 * promise's settlement is noticed. The caller keeps ownership of `handle`.
 */
export function watchPromise(context: Context, handle: QuickJSHandle): PromiseWatch {
	const now = settlementOf(context, handle);
	if (now) return { settled: Promise.resolve(now), release() {} };
	let settle: (settlement: Settlement) => void = () => undefined;
	const settled = new Promise<Settlement>((resolve) => {
		settle = resolve;
	});
	const watch: Watch = { handle: handle.dup(), settle };
	const watches = watchesOf(context);
	watches.add(watch);
	return {
		settled,
		release() {
			if (!watches.delete(watch)) return;
			if (watch.handle.alive) watch.handle.dispose();
			settle({ pending: true });
		},
	};
}

/** {@link watchPromise} for a call that waits as long as the promise does and never releases it. */
export function outcomeOf(context: Context, handle: QuickJSHandle): Promise<Outcome> {
	return watchPromise(context, handle).settled as Promise<Outcome>;
}

const checksByContext = new WeakMap<Context, Set<() => boolean>>();

/** Runs `check` after every sweep from now on, until it answers `true`. */
export function afterSweep(context: Context, check: () => boolean): void {
	let checks = checksByContext.get(context);
	if (!checks) {
		checks = new Set();
		checksByContext.set(context, checks);
	}
	checks.add(check);
}

/** Settles every watch whose promise has settled since the last sweep, then runs the checks waiting on sweeps. */
export function sweepPromises(context: Context): void {
	if (!context.alive) return;
	const watches = watchesByContext.get(context);
	if (watches && watches.size > 0) {
		for (const watch of [...watches]) {
			const outcome = settlementOf(context, watch.handle);
			if (!outcome) continue;
			watches.delete(watch);
			watch.handle.dispose();
			watch.settle(outcome);
		}
	}
	const checks = checksByContext.get(context);
	if (checks) for (const check of [...checks]) if (check()) checks.delete(check);
}

/** Drops every watch's handle before the context is disposed; their promises never settle. */
export function releasePromiseWatches(context: Context): void {
	checksByContext.delete(context);
	const watches = watchesByContext.get(context);
	watchesByContext.delete(context);
	if (!watches) return;
	for (const watch of watches) if (watch.handle.alive) watch.handle.dispose();
	watches.clear();
}
