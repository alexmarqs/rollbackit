import type { Rollback, WithRollbackOptions } from "../types";
import { createRollbackScope } from "./operations";
import { deadline, earlier, wait } from "./timeouts";

/** Runs a scoped operation, committing on success or rethrowing its error after rollback. */
export const withRollback = async <T>(
	fn: (rollback: Rollback, signal: AbortSignal) => Promise<T>,
	options: WithRollbackOptions = {},
): Promise<T> => {
	options = { ...options };

	const overall = deadline(options.totalTimeout);
	const scope = createRollbackScope(options, overall);
	// Aborted by a forward timeout only. A callback may roll back manually and
	// still return a result, so this stays separate from the scope signal.
	const forward = new AbortController();
	const task = Promise.resolve().then(() => {
		forward.signal.throwIfAborted();
		return fn(scope.instance, scope.controller.signal);
	});
	try {
		const result = await wait(
			task,
			earlier(overall, deadline(options.timeout)),
			"forward",
			forward,
		);
		await scope.finish();
		return result;
	} catch (error) {
		await scope.rollback(error);
		throw error;
	}
};
