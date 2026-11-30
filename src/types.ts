/** Options for a registered compensation. */
export type RollbackOperationOptions = Pick<
	RollbackOptions,
	"stopOnFailure" | "undoTimeout"
>;

/** Options for a forward step and its compensation. */
export type StepOptions = RollbackOperationOptions & {
	/** Time in milliseconds for the forward step. Defaults to unlimited. */
	timeout?: number;
};

/** A compensation, including one returned for manual retry in `pending`. */
export type RollbackOperation = RollbackOperationOptions & {
	description: string;
	rollback: (signal: AbortSignal) => Promise<void>;
};

/** A failed or timed-out compensation. */
export type RollbackFailure = {
	description: string;
	error: unknown;
};

/** A snapshot of the rollback outcome. */
export type RollbackResult = {
	/** Compensations that threw, rejected or timed out. */
	failures: readonly RollbackFailure[];
	/** Unattempted compensations, in registration order. */
	pending: readonly RollbackOperation[];
	/**
	 * Descriptions of forward steps still running when rollback returned. A
	 * result they produce later is not compensated.
	 */
	unsettled: readonly string[];
};

/** Controls for manual or scoped rollback. Times are in milliseconds. */
export type RollbackOptions = {
	/** Halt sequential unwinding on failure. Defaults to false. */
	stopOnFailure?: boolean;
	/** Wait for original forward promises. Defaults to unlimited. Zero skips settling. */
	settleTimeout?: number;
	/** Time allowed per compensation. Defaults to unlimited. Zero times out before invocation. */
	undoTimeout?: number;
};

/** Options for observing incomplete recovery. */
export type CreateRollbackOptions = {
	/**
	 * Observes incomplete recovery. Called with any result that has failures,
	 * pending operations or unsettled steps, including when the compensation for
	 * a timed-out step fails. Not awaited, so it may still be running when the
	 * scope settles. It may be async; thrown errors and rejections are ignored.
	 */
	onFailures?: (result: RollbackResult) => void;
};

/** A rollback instance with progressive commits and one-shot rollback. */
export type Rollback = {
	/** Register a compensation. Throws after rollback has started. */
	add: (
		description: string,
		rollback: RollbackOperation["rollback"],
		options?: RollbackOperationOptions,
	) => void;
	/**
	 * Cancel active steps, settle their original promises and unwind in reverse
	 * registration order. Subsequent calls return an empty result. Do not call it
	 * from inside a step's `run` or a compensation: settling would wait on the
	 * caller. Throw instead.
	 */
	rollback: (options?: RollbackOptions) => Promise<RollbackResult>;
	/** Seal registered work and leave the instance open for the next batch. */
	commit: () => void;
	/**
	 * Run a step and pair its result with a compensation. The forward signal
	 * aborts on timeout or rollback. A success that arrives after the step's
	 * timeout or during rollback is compensated once, or returned in `pending`
	 * when the unwind stops first. One that arrives after rollback returned is
	 * left alone and named in `unsettled`. A step timeout only rejects this
	 * call: rollback starts when the error leaves the scope callback.
	 */
	step: <T>(
		description: string,
		run: (signal: AbortSignal) => Promise<T>,
		rollback: (result: T, signal: AbortSignal) => Promise<void>,
		options?: StepOptions,
	) => Promise<T>;
};

/** Controls for the scoped forward action and recovery. */
export type WithRollbackOptions = RollbackOptions &
	CreateRollbackOptions & {
		/** Budget for the scope callback in milliseconds. Defaults to unlimited. */
		timeout?: number;
		/**
		 * Hard limit for the whole lifecycle (callback, settling and rollback) in
		 * milliseconds. When it expires, rollback no longer waits. Running steps
		 * are named in `unsettled`, a compensation in progress is recorded in
		 * `failures` and those not yet started are returned in `pending`. Cleanup
		 * happens between `timeout` and this value, so set both. Defaults to
		 * unlimited.
		 */
		hardTimeout?: number;
	};
