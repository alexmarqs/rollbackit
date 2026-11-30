import { TimeoutError, type TimeoutPhase } from "./errors";

type Deadline = { at: number; timeout: number };

export const deadline = (timeout: number | undefined): Deadline | undefined =>
	timeout === undefined
		? undefined
		: { at: performance.now() + timeout, timeout };

export const earlier = (overall?: Deadline, local?: Deadline) =>
	overall && (!local || overall.at <= local.at) ? overall : local;

export const expired = (limit?: Deadline) =>
	limit !== undefined && performance.now() >= limit.at;

export const wait = <T>(
	task: Promise<T>,
	limit: Deadline | undefined,
	phase: TimeoutPhase,
	controller?: AbortController,
	description?: string,
): Promise<T> => {
	const signal = controller?.signal;
	if (!limit && !signal) return task;
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let done = false;
		const cleanup = () => {
			done = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			cleanup();
			reject(signal?.reason);
		};
		const timeOut = (timeout: number) => {
			cleanup();
			const error = new TimeoutError(timeout, phase, description);
			reject(error);
			controller?.abort(error);
		};
		const finish = (complete: () => void) => {
			if (done) return;
			if (limit && expired(limit)) {
				timeOut(limit.timeout);
			} else {
				cleanup();
				complete();
			}
		};

		task.then(
			(value) => finish(() => resolve(value)),
			(error) => finish(() => reject(error)),
		);
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		if (!limit) return;

		// The timer is authoritative. Node's timer clock can lag performance.now(),
		// and fake timers may not fake it at all, so when the timer fires the
		// deadline is pulled back to now. Phases sharing this deadline then agree
		// through `expired` that it has passed.
		const onTimeout = () => {
			limit.at = Math.min(limit.at, performance.now());
			timeOut(limit.timeout);
		};
		const remaining = limit.at - performance.now();
		if (remaining <= 0) onTimeout();
		else timer = setTimeout(onTimeout, Math.ceil(remaining));
	});
};
