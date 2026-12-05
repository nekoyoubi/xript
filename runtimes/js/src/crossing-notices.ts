import type { QuickJSAsyncContext, QuickJSContext } from "quickjs-emscripten-core";

type Context = QuickJSContext | QuickJSAsyncContext;

/** Where a value crossed the host boundary, as a crossing notice names it. */
export const crossingSite = {
	argument: (binding: string): string => `passed to binding '${binding}'`,
	callback: (binding: string): string => `returned from a callback passed to binding '${binding}'`,
	execute: (): string => "returned from execute()",
	export: (name: string): string => `returned from export '${name}'`,
	hook: (name: string): string => `returned from a '${name}' hook handler`,
	event: (id: string): string => `returned from a '${id}' event subscriber`,
	answer: (binding: string): string => `returned from binding '${binding}'`,
};

const CROSSES = "(only plain objects, arrays and primitives cross)";

function article(type: string): string {
	return /^[AEIO]/.test(type) ? "an" : "a";
}

/**
 * Says, once per crossing site, that a value crossed the host boundary as less than it was: a
 * built-in whose contents live outside its own properties arriving as a plain object, a class
 * instance arriving without its methods, or a function that could not be delivered. Each notice
 * goes to the console handler at warn severity; a handler that throws changes nothing.
 */
export class CrossingNotices {
	private readonly said = new Set<string>();

	constructor(private readonly warn: (message: string) => void) {}

	lost(type: string, site: string): void {
		this.say(site, `xript: ${article(type)} ${type} ${site} crossed as a plain object ${CROSSES}`);
	}

	withoutMethods(type: string, site: string): void {
		this.say(site, `xript: ${article(type)} ${type} ${site} crossed as a plain object without its methods ${CROSSES}`);
	}

	undeliveredFunction(site: string): void {
		this.say(site, `xript: a function ${site} could not be delivered and arrived as undefined`);
	}

	private say(site: string, message: string): void {
		if (this.said.has(site)) return;
		this.said.add(site);
		try {
			this.warn(message);
		} catch {
			// a console handler that throws never changes what a crossing does
		}
	}
}

const noticesByContext = new WeakMap<Context, CrossingNotices>();

export function installCrossingNotices(context: Context, notices: CrossingNotices): void {
	noticesByContext.set(context, notices);
}

/** Reports to the context's notices a built-in that crossed out of the sandbox at `site`. */
export function lostAt(context: Context, site: string): ((type: string) => void) | undefined {
	const notices = noticesByContext.get(context);
	return notices ? (type) => notices.lost(type, site) : undefined;
}

export function crossingNotices(context: Context): CrossingNotices | undefined {
	return noticesByContext.get(context);
}

/** A loss found while a host value crossed into the sandbox. */
export type InboundLoss = { kind: "function" } | { kind: "lost" | "methods"; type: string };

const HOST_BUILTINS: Array<[string, (value: object) => boolean]> = [
	["Map", (v) => v instanceof Map],
	["Set", (v) => v instanceof Set],
	["WeakMap", (v) => v instanceof WeakMap],
	["WeakSet", (v) => v instanceof WeakSet],
	["WeakRef", (v) => typeof WeakRef === "function" && v instanceof WeakRef],
	["Date", (v) => v instanceof Date],
	["RegExp", (v) => v instanceof RegExp],
	["ArrayBuffer", (v) => v instanceof ArrayBuffer],
	["DataView", (v) => v instanceof DataView],
];

function constructorName(value: object): string {
	try {
		const ctor = (value as { constructor?: unknown }).constructor;
		if (typeof ctor === "function" && ctor.name) return ctor.name;
	} catch {}
	return "Object";
}

function carriesMethods(proto: object | null): boolean {
	for (let at = proto; at !== null && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
		for (const key of Reflect.ownKeys(at)) {
			if (key === "constructor") continue;
			const descriptor = Object.getOwnPropertyDescriptor(at, key);
			if (descriptor && (descriptor.get || descriptor.set || typeof descriptor.value === "function")) return true;
		}
	}
	return false;
}

/**
 * What a host object loses crossing into the sandbox as a plain object of its own enumerable
 * properties: a built-in's contents, or a class instance's methods. A plain object, an array, and
 * an instance with nothing on its prototypes lose nothing and answer `null`.
 */
export function inboundLoss(value: object): InboundLoss | null {
	if (Array.isArray(value)) return null;
	const proto = Object.getPrototypeOf(value);
	if (proto === Object.prototype || proto === null) return null;
	if (ArrayBuffer.isView(value) || value instanceof Error) return { kind: "lost", type: constructorName(value) };
	for (const [name, matches] of HOST_BUILTINS) {
		if (matches(value)) return { kind: "lost", type: name };
	}
	return carriesMethods(proto) ? { kind: "methods", type: constructorName(value) } : null;
}

/** Reports an inbound loss at `site`. */
export function reportInbound(notices: CrossingNotices | undefined, loss: InboundLoss | null, site: string): void {
	if (!notices || !loss) return;
	if (loss.kind === "function") notices.undeliveredFunction(site);
	else if (loss.kind === "lost") notices.lost(loss.type, site);
	else notices.withoutMethods(loss.type, site);
}
