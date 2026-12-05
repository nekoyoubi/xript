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
 * Says, once per crossing site, that a value crossed the host boundary as less than it was. Each
 * notice goes to the console handler at warn severity; a handler that throws changes nothing.
 *
 * Going out, a built-in whose contents live in internal slots crosses as a plain object. Coming
 * in, an object whose prototype carries methods arrives as a plain object without them, and a
 * callback whose binding call has ended arrives as `undefined`.
 */
export class CrossingNotices {
	private readonly said = new Set<string>();

	constructor(private readonly warn: (message: string) => void) {}

	report(loss: InboundLoss, site: string): void {
		if (loss.kind === "function") this.say(site, `xript: a function ${site} could not be delivered and arrived as undefined`);
		else if (loss.kind === "lost") this.say(site, `xript: ${article(loss.type)} ${loss.type} ${site} crossed as a plain object ${CROSSES}`);
		else this.say(site, `xript: ${article(loss.type)} ${loss.type} ${site} crossed as a plain object without its methods ${CROSSES}`);
	}

	/** Reports a built-in that crossed out of the sandbox at `site` as a plain object. */
	lost(type: string, site: string): void {
		this.report({ kind: "lost", type }, site);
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

/** A loss found while a host value crossed into the sandbox. */
export type InboundLoss = { kind: "function" } | { kind: "lost" | "methods"; type: string };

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
 * What a host object the realm bridge copies by its own enumerable properties loses: a weak
 * collection's contents, or a class instance's methods. Objects the bridge re-creates as
 * themselves (dates, maps, sets, errors, buffers) never reach this.
 */
export function copiedObjectLoss(value: object): InboundLoss | null {
	if (Array.isArray(value)) return null;
	const proto = Object.getPrototypeOf(value);
	if (proto === Object.prototype || proto === null) return null;
	if (value instanceof WeakMap) return { kind: "lost", type: "WeakMap" };
	if (value instanceof WeakSet) return { kind: "lost", type: "WeakSet" };
	if (typeof WeakRef === "function" && value instanceof WeakRef) return { kind: "lost", type: "WeakRef" };
	return carriesMethods(proto) ? { kind: "methods", type: constructorName(value) } : null;
}
