const major = Number(process.versions.node.split(".")[0]);
const flags = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/)];

/** Whether this process runs `AsyncLocalStorage` on `AsyncContextFrame`, which `budgetContinuations` needs. */
export const frameActive = !flags.includes("--no-async-context-frame")
	&& (flags.includes("--experimental-async-context-frame") || major >= 24);

/** The flags a child process needs so `budgetContinuations` is available to it. */
export const childFrameFlags = major >= 24 ? [] : ["--experimental-async-context-frame"];

export const frameSkipReason = "budgetContinuations needs AsyncContextFrame: Node 24, or Node 22 with --experimental-async-context-frame";
