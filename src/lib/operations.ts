import type {
	CreateRollbackOptions,
	Rollback,
	RollbackFailure,
	RollbackOperation,
	RollbackOptions,
	RollbackResult,
	WithRollbackOptions,
} from "../types";
import { RolledBackError } from "./errors";
import { deadline, earlier, expired, wait } from "./timeouts";

type InFlight = {
	description: string;
	controller: AbortController;
	/** Set while the late result of a timed-out step is being undone. */
	undo?: AbortController;
	/** Rollback stopped waiting for that undo and recorded it as a failure. */
	abandoned?: boolean;
};

const emptyResult = (): RollbackResult => ({
	failures: [],
	pending: [],
	unsettled: [],
});

export const createRollbackScope = (
	options: WithRollbackOptions = {},
	overall?: ReturnType<typeof deadline>,
) => {
	const scope = new AbortController();
	const ops: RollbackOperation[] = [];
	const inFlight = new Map<Promise<unknown>, InFlight>();
	let state: "open" | "rollingBack" | "closed" = "open";
	let activeRollback: Promise<RollbackResult> | undefined;
	let undoTimeout = options.undoTimeout;
	// Failures of the single rollback, including late undos that fail during it.
	const failures: RollbackFailure[] = [];

	const report = async (result: RollbackResult) => {
		if (
			result.failures.length ||
			result.pending.length ||
			result.unsettled.length
		) {
			try {
				await options.onFailures?.(result);
			} catch {
				// An observer cannot replace the forward error.
			}
		}
	};

	const compensate = (
		op: RollbackOperation,
		limit: ReturnType<typeof deadline>,
		controller = new AbortController(),
	) => {
		const timeout = op.undoTimeout ?? undoTimeout;
		const task = Promise.resolve().then(() => {
			controller.signal.throwIfAborted();
			return op.rollback(controller.signal);
		});
		return wait(
			task,
			earlier(limit, deadline(timeout)),
			"undo",
			controller,
			op.description,
		);
	};

	const unsettled = (entries = Array.from(inFlight.values())) =>
		entries.map(({ description }) => description);

	// The caller of a timed-out step already saw it fail, so a result that
	// still arrives is undone at once. A failure is never thrown: during
	// rollback it joins the rollback result, otherwise it is reported. The hook
	// is not awaited: it may call rollback(), which settles this step.
	const undoLate = (op: RollbackOperation, entry: InFlight) => {
		entry.undo = new AbortController();
		return compensate(op, overall, entry.undo).catch((error) => {
			if (entry.abandoned) return;
			const failure = { description: op.description, error };
			if (state === "rollingBack") failures.push(failure);
			else void report({ ...emptyResult(), failures: [failure] });
		});
	};

	const cancel = (reason: unknown) => {
		for (const { controller } of inFlight.values()) controller.abort(reason);
		scope.abort(reason);
	};

	const unwind = async (
		runOptions: RollbackOptions,
	): Promise<RollbackResult> => {
		if (inFlight.size) {
			try {
				await wait(
					Promise.allSettled(inFlight.keys()),
					earlier(overall, deadline(runOptions.settleTimeout)),
					"settle",
				);
			} catch (error) {
				// Rollback stops waiting. A late undo still running is asked to stop
				// and counts as a failed compensation; forward steps still running
				// are reported as unsettled.
				for (const [tracked, entry] of inFlight) {
					if (!entry.undo) continue;
					entry.abandoned = true;
					inFlight.delete(tracked);
					failures.push({ description: entry.description, error });
					entry.undo.abort(error);
				}
			}
		}

		while (ops.length && !expired(overall)) {
			const op = ops.pop();
			if (!op) break;
			try {
				await compensate(op, overall);
			} catch (error) {
				failures.push({ description: op.description, error });
				if (runOptions.stopOnFailure || op.stopOnFailure) break;
			}
		}

		state = "closed";
		const result = {
			failures: [...failures],
			pending: ops.splice(0),
			unsettled: unsettled(),
		};
		void report(result);
		return result;
	};

	const rollback = (
		reason: unknown,
		runOptions = options,
	): Promise<RollbackResult> => {
		if (activeRollback) return activeRollback;
		if (state !== "open") return Promise.resolve(emptyResult());

		state = "rollingBack";
		undoTimeout = runOptions.undoTimeout;
		activeRollback = Promise.resolve().then(() => unwind(runOptions));
		cancel(reason);
		return activeRollback;
	};

	const requireOpen = () => {
		if (state !== "open") throw new RolledBackError();
	};

	const instance: Rollback = {
		add: (description, rollback, operationOptions) => {
			requireOpen();
			ops.push({ ...operationOptions, description, rollback });
		},
		step: (description, run, undo, stepOptions) => {
			const start = async () => {
				requireOpen();
				const { timeout, undoTimeout, stopOnFailure } = stepOptions ?? {};
				const controller = new AbortController();
				const entry: InFlight = { description, controller };
				const original = Promise.resolve().then(() => {
					controller.signal.throwIfAborted();
					return run(controller.signal);
				});
				const result = wait(
					original,
					earlier(overall, deadline(timeout)),
					"step",
					controller,
					description,
				);
				// Tracked until the result is registered or, after the step's own
				// timeout, undone. Rollback settles this before it unwinds. The entry
				// is removed in the same callback that registers the undo, so finish()
				// never reports a committed step as unsettled.
				const untrack = () => {
					inFlight.delete(tracked);
				};
				const tracked: Promise<void> = original.then((value) => {
					// Nothing is undone once the scope has closed.
					if (state !== "closed") {
						const op = {
							description,
							rollback: (signal: AbortSignal) => undo(value, signal),
							stopOnFailure,
							undoTimeout,
						};
						const timedOut = state === "open" && controller.signal.aborted;
						if (timedOut && !expired(overall)) {
							return undoLate(op, entry).finally(untrack);
						}
						ops.push(op);
					}
					untrack();
				}, untrack);
				inFlight.set(tracked, entry);
				return result;
			};
			// Keep detached steps observed even when cancellation rejects their wait.
			const result = start();
			void result.catch(() => {});
			return result;
		},
		commit: () => {
			if (state === "open") ops.length = 0;
		},
		rollback: async (runOptions) => {
			if (state !== "open") return emptyResult();
			return rollback(new RolledBackError(), { ...options, ...runOptions });
		},
	};

	return {
		instance,
		controller: scope,
		rollback,
		finish: async () => {
			instance.commit();
			if (state === "open") {
				state = "closed";
				// An undo already running for a timed-out step is awaited, so no
				// compensation outlives the scope. Forward steps are left behind.
				const undos: Promise<unknown>[] = [];
				const running: InFlight[] = [];
				for (const [tracked, entry] of inFlight) {
					if (entry.undo) undos.push(tracked);
					else running.push(entry);
				}
				if (inFlight.size) cancel(new RolledBackError());
				if (running.length) {
					void report({ ...emptyResult(), unsettled: unsettled(running) });
				}
				await Promise.allSettled(undos);
			}
			return activeRollback;
		},
	};
};

/** Creates a manually controlled rollback instance. */
export const createRollback = (options?: CreateRollbackOptions): Rollback =>
	createRollbackScope({ ...options }).instance;
