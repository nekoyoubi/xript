import vm from "node:vm";
import { randomBytes } from "node:crypto";
import { grantedSatisfies } from "./capabilities.js";
import type { CallerContext } from "./caller-context.js";
import { UNTIMED, type HandlerClock } from "./deprecations.js";
import { BindingError } from "./errors.js";
import { EVENT_BUS_KERNEL } from "./event-bus-kernel.js";
import type { RealmBridge } from "./realm.js";
import { deliver, type HookErrorListener } from "./hook-errors.js";

/** One handler's result from a host emit, tagged with the mod that subscribed it. */
export interface EmitResult {
	owner: string | null;
	value: unknown;
}

/** The host's side of the events bus installed in one sandbox. */
export interface EventBus {
	/** Emits an event; `readResult` reads each subscriber's result for the host. */
	emit(eventId: string, args: unknown[], readResult?: (value: unknown) => unknown): EmitResult[];
	cancelOwned(owner: string | null): number;
	declare(entry: unknown): unknown;
	/** Notes the bus as a load of `owner` begins; `rollback` undoes what it adds, `release` keeps it. */
	checkpoint(owner: string): number;
	rollback(checkpoint: number): number;
	release(checkpoint: number): void;
}

interface KernelApi {
	emit(token: string, id: string, args: unknown): Array<{ owner: string | null; value: unknown }>;
	cancelOwned(token: string, owner: string | null): number;
	declare(token: string, entry: unknown): unknown;
	checkpoint(token: string, owner: string): number;
	rollback(token: string, checkpoint: number): number;
	release(token: string, checkpoint: number): void;
}

function asHostError(error: unknown): unknown {
	const err = error as { name?: unknown; message?: unknown; binding?: unknown } | null;
	if (err && err.name === "BindingError" && typeof err.binding === "string") {
		const message = String(err.message);
		const prefix = `${err.binding}(): `;
		return new BindingError(err.binding, message.startsWith(prefix) ? message.slice(prefix.length) : message);
	}
	return error;
}

/**
 * Installs the events bus into a `vm` context: evaluates the shared kernel in the context's
 * realm, hands it the host object through the realm bridge, and keeps the host API it returns.
 * The kernel defines the `events` global.
 */
export function installEventBus(
	context: vm.Context,
	realm: RealmBridge,
	manifestEvents: unknown[] | undefined,
	granted: Set<string>,
	caller: CallerContext,
	clock: HandlerClock = UNTIMED,
	installGlobal = true,
	onHookError?: HookErrorListener,
	keepsHandler: () => boolean = () => false,
	afterHostHandler: () => void = () => undefined,
): EventBus {
	// Indexed by caller depth, so a handler stopped before its `leave` cannot shift the others.
	const kept: boolean[] = [];
	const token = randomBytes(16).toString("hex");
	const kernel = vm.runInContext(EVENT_BUS_KERNEL, context, { filename: "xript-event-bus.js" }) as (host: unknown) => KernelApi;
	const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
	const report = onHookError
		? {
			report: (event: unknown, owner: unknown, name: unknown, message: unknown, stack: unknown) =>
				deliver(onHookError, {
					kind: "event" as const,
					id: text(event) ?? "",
					phase: null,
					mod: text(owner),
					name: text(name) ?? "Error",
					message: text(message) ?? "",
					stack: text(stack),
				}),
		}
		: {};
	const host = realm.toContext({
		...report,
		token,
		installGlobal,
		events: JSON.stringify(manifestEvents ?? []),
		caller: () => caller.current(),
		enter: (owner: unknown) => {
			const keeps = keepsHandler();
			caller.enter(typeof owner === "string" ? owner : null, keeps);
			kept[caller.depth] = keeps;
			clock.start(caller.depth);
		},
		leave: () => {
			clock.stop(caller.depth);
			if (kept[caller.depth]) afterHostHandler();
			kept[caller.depth] = false;
			caller.leave();
		},
		satisfies: (capability: unknown) => typeof capability === "string" && grantedSatisfies(granted, capability),
	});
	const api = kernel(host);

	return {
		emit(eventId: string, args: unknown[], readResult: (value: unknown) => unknown = (value) => realm.toHost(value)): EmitResult[] {
			const results = api.emit(token, eventId, realm.toContext(args));
			const tagged: EmitResult[] = [];
			for (let index = 0; index < results.length; index++) {
				const result = results[index];
				tagged.push({ owner: result.owner, value: readResult(result.value) });
			}
			return tagged;
		},
		cancelOwned(owner: string | null): number {
			return api.cancelOwned(token, owner);
		},
		declare(entry: unknown): unknown {
			try {
				return realm.toHost(api.declare(token, realm.toContext(entry)));
			} catch (error) {
				throw asHostError(error);
			}
		},
		checkpoint(owner: string): number {
			return api.checkpoint(token, owner);
		},
		rollback(checkpoint: number): number {
			return api.rollback(token, checkpoint);
		},
		release(checkpoint: number): void {
			api.release(token, checkpoint);
		},
	};
}
