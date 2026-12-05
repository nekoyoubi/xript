const NOTHING = (): void => undefined;

/**
 * Time spent in host code on a runtime that does not charge it to the script: every
 * synchronous host binding call, less the script the binding calls back into. Frames read how
 * much accrued while they were live and push their deadline back by that much.
 */
export class HostClock {
	private banked = 0;
	private readonly open: (number | null)[] = [];

	/** Host time accrued so far, an open binding call included. */
	total(now = Date.now()): number {
		const since = this.open[this.open.length - 1];
		return this.banked + (since === null || since === undefined ? 0 : now - since);
	}

	/** Starts timing a host binding call; the returned function stops it. */
	enter(): () => void {
		this.open.push(Date.now());
		return () => {
			const since = this.open.pop();
			if (since !== null && since !== undefined) this.banked += Date.now() - since;
		};
	}

	/**
	 * Stops timing the binding call in progress while script runs inside it (a callback it
	 * calls, a call that re-enters the runtime); the returned function resumes it.
	 */
	suspend(): () => void {
		const at = this.open.length - 1;
		const since = this.open[at];
		if (since === null || since === undefined) return NOTHING;
		this.banked += Date.now() - since;
		this.open[at] = null;
		return () => {
			if (this.open.length > at) this.open[at] = Date.now();
		};
	}
}

/**
 * Time one async call spends parked on the async bindings it called: from a binding starting
 * until it settles, less any time the call's own code runs meanwhile.
 */
export class Park {
	private outstanding = 0;
	private running = 0;
	private since: number | null = null;
	private banked = 0;

	/** The call's code starts running. */
	enter(): void {
		if (this.running++ === 0) this.close();
	}

	/** The call's code stops running. */
	leave(): void {
		if (--this.running === 0 && this.outstanding > 0) this.since = Date.now();
	}

	/** An async binding the call reached starts. */
	start(): void {
		this.outstanding++;
		if (this.running === 0 && this.since === null) this.since = Date.now();
	}

	/** An async binding the call reached settles. */
	settle(): void {
		if (this.outstanding > 0 && --this.outstanding === 0) this.close();
	}

	/** Time parked so far. */
	total(now = Date.now()): number {
		return this.banked + (this.since === null ? 0 : now - this.since);
	}

	private close(): void {
		if (this.since === null) return;
		this.banked += Date.now() - this.since;
		this.since = null;
	}
}
