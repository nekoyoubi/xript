import { AsyncLocalStorage } from "node:async_hooks";

interface CallerFrame {
	readonly modId: string | null;
}

/**
 * One logical call's frames, innermost last. The array itself is never mutated: entering a mod
 * makes a new lane, so a continuation that captured a lane still sees the frames it was set up
 * under. Only `frames` is reassigned, when a frame is left that its continuations must not keep.
 */
interface Lane {
	frames: readonly CallerFrame[];
}

/** Where the caller context stood, for `unwindTo`. */
export interface CallerMark {
	readonly lane: Lane | undefined;
	readonly entered: number;
}

interface Entered {
	readonly lane: Lane;
	readonly previous: Lane | undefined;
	readonly keep: boolean;
}

/**
 * Which mod is running right now. One per sandbox, and the single source of that answer: a
 * frame is pushed while a mod's entry runs, while an export it owns is invoked, while one of
 * its hook or event handlers is dispatched, and while one of its retained callbacks is called.
 * `null` means code the host ran directly, on behalf of no mod.
 *
 * The frames in force live in an async context that a promise continuation inherits from the
 * code that set it up, so a continuation runs as the mod whose code queued it, whether it runs
 * once the host's code returns or after an async binding settles long after its call returned.
 * A frame entered with `keep` off (a handler of a fire that a mod started) hands its
 * continuations to no mod once it is left, unless it is the same mod as the frame it was entered
 * from: crediting them to the mod that started the fire would let the handler act as that mod.
 */
export class CallerContext {
	private readonly root: Lane = { frames: [] };
	private readonly lanes = new AsyncLocalStorage<Lane>();
	private readonly entered: Entered[] = [];

	current(): string | null {
		const frames = this.lane().frames;
		return frames.length === 0 ? null : frames[frames.length - 1].modId;
	}

	/** Enters a frame; pair with `leave`. For dispatch that cannot wrap its work in `run`. */
	enter(modId: string | null, keep = true): void {
		const lane: Lane = { frames: [...this.lane().frames, { modId }] };
		this.entered.push({ lane, previous: this.lanes.getStore(), keep: keep || modId === this.current() });
		this.lanes.enterWith(lane);
	}

	/** Leaves the frame the matching `enter` entered. */
	leave(): void {
		const entry = this.entered.pop();
		if (!entry) return;
		if (!entry.keep) entry.lane.frames = this.root.frames;
		this.restore(entry.previous);
	}

	run<T>(modId: string | null, fn: () => T, keep = true): T {
		const kept = keep || modId === this.current();
		const lane: Lane = { frames: [...this.lane().frames, { modId }] };
		try {
			return this.lanes.run(lane, fn);
		} finally {
			if (!kept) lane.frames = this.root.frames;
		}
	}

	/** Runs `fn` as `modId` in a lane of its own, which its continuations carry. */
	runAsync<T>(modId: string | null, fn: () => Promise<T>): Promise<T> {
		return this.lanes.run({ frames: [{ modId }] }, fn);
	}

	/**
	 * Fixes the frames in force now for the rest of the current synchronous run, so the
	 * continuation of an async binding called here resumes as its caller even after a frame
	 * entered with `keep` off has been left.
	 */
	pin(): void {
		const lane = this.lanes.getStore();
		if (lane) this.lanes.enterWith({ frames: lane.frames });
	}

	/** How many frames are open. */
	get depth(): number {
		return this.lane().frames.length;
	}

	/** Where the context stands now, for `unwindTo`. */
	mark(): CallerMark {
		return { lane: this.lanes.getStore(), entered: this.entered.length };
	}

	/**
	 * Restores the context to `mark`. A script stopped by its deadline is terminated without
	 * running the `finally` blocks of host code it was inside, so the outermost caller puts the
	 * context back where it stood before the call.
	 */
	unwindTo(mark: CallerMark): void {
		if (this.entered.length > mark.entered) this.entered.length = mark.entered;
		this.restore(mark.lane);
	}

	private restore(lane: Lane | undefined): void {
		this.lanes.enterWith(lane as Lane);
	}

	private lane(): Lane {
		return this.lanes.getStore() ?? this.root;
	}
}
