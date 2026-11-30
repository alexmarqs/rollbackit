import { afterEach, expect, test, vi } from "vitest";
import {
	createRollback,
	type RollbackResult,
	RolledBackError,
	TimeoutError,
	withRollback,
} from "../src";

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
};

afterEach(() => vi.useRealTimers());

test("rollback aborts every active step and waits for original promises by default", async () => {
	const rb = createRollback();
	const order: string[] = [];
	const first = deferred<string>();
	const second = deferred<string>();
	const signals: AbortSignal[] = [];
	const start = (description: string, gate: Promise<string>) =>
		rb.step(
			description,
			(signal) => {
				signals.push(signal);
				return gate;
			},
			async (value) => {
				order.push(value);
			},
		);

	rb.add("older", async () => {
		order.push("older");
	});
	const a = start("first", first.promise);
	const b = start("second", second.promise);
	await Promise.resolve();

	const rollback = rb.rollback();
	expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
	await expect(a).rejects.toBeInstanceOf(RolledBackError);
	await expect(b).rejects.toBeInstanceOf(RolledBackError);
	expect(order).toEqual([]);
	expect(await rb.rollback()).toEqual({
		failures: [],
		pending: [],
		unsettled: [],
	});

	second.resolve("second");
	await Promise.resolve();
	expect(order).toEqual([]);
	first.resolve("first");
	expect(await rollback).toEqual({ failures: [], pending: [], unsettled: [] });
	expect(order).toEqual(["first", "second", "older"]);
});

test("scope failure cancels detached steps and drops a result that lands after a skipped settle", async () => {
	const gate = deferred<string>();
	const original = new Error("forward");
	const onFailures = vi.fn();
	const undo = vi.fn(async () => {});
	let scopeSignal: AbortSignal | undefined;
	let stepSignal: AbortSignal | undefined;

	await expect(
		withRollback(
			async (rb, signal) => {
				scopeSignal = signal;
				void rb.step(
					"late",
					(signal) => {
						stepSignal = signal;
						return gate.promise;
					},
					undo,
				);
				await Promise.resolve();
				throw original;
			},
			{ settleTimeout: 0, onFailures },
		),
	).rejects.toBe(original);

	expect(scopeSignal?.reason).toBe(original);
	expect(stepSignal?.reason).toBe(original);
	expect(onFailures).toHaveBeenCalledExactlyOnceWith({
		failures: [],
		pending: [],
		unsettled: ["late"],
	});

	gate.resolve("resource");
	await new Promise((resolve) => setTimeout(resolve));
	expect(undo).not.toHaveBeenCalled();
	expect(onFailures).toHaveBeenCalledOnce();
});

test("a caught step timeout is compensated once when its result lands before a progressive commit", async () => {
	vi.useFakeTimers();
	const late = deferred<number>();
	const compensation = deferred<void>();
	const committedUndo = vi.fn(async () => {});
	const undo = vi.fn(async () => {
		compensation.resolve();
	});
	const scope = withRollback(async (rb) => {
		await rb.step("committed", async () => 1, committedUndo);
		const slow = rb.step("slow", () => late.promise, undo, { timeout: 5 });
		await expect(slow).rejects.toMatchObject({
			timeout: 5,
			phase: "step",
			description: "slow",
		});
		late.resolve(42);
		await compensation.promise;
		rb.commit();
		return "continued";
	});

	await vi.advanceTimersByTimeAsync(5);
	await expect(scope).resolves.toBe("continued");
	expect(undo).toHaveBeenCalledExactlyOnceWith(42, expect.any(AbortSignal));
	expect(committedUndo).not.toHaveBeenCalled();
});

test("a late undo that becomes ready during unwind waits for the active undo", async () => {
	const rb = createRollback();
	const late = deferred<number>();
	const releaseUndo = deferred<void>();
	const unwindStarted = deferred<void>();
	const lateDone = deferred<void>();
	const undo = vi.fn(async () => {
		lateDone.resolve();
	});
	rb.add("registered", async () => {
		unwindStarted.resolve();
		await releaseUndo.promise;
	});
	void rb.step("late", () => late.promise, undo);
	await Promise.resolve();

	const rollback = rb.rollback({ settleTimeout: 0 });
	await unwindStarted.promise;
	late.resolve(42);
	// A full event-loop turn: long enough for the late result to reach an undo
	// if the unwind did not wait for the active one.
	await new Promise((resolve) => setTimeout(resolve));
	expect(undo).not.toHaveBeenCalled();
	releaseUndo.resolve();
	await rollback;
	await lateDone.promise;
	expect(undo).toHaveBeenCalledOnce();
});

test("an undo timeout aborts its signal, respects per-operation stopOnFailure and observes late rejection", async () => {
	vi.useFakeTimers();
	const rb = createRollback();
	const older = vi.fn(async () => {});
	const hung = deferred<void>();
	let undoSignal: AbortSignal | undefined;
	rb.add("older", older);
	rb.add(
		"hung",
		(signal) => {
			undoSignal = signal;
			return hung.promise;
		},
		{ undoTimeout: 5, stopOnFailure: true },
	);

	const result = rb.rollback({ undoTimeout: 100 });
	await vi.advanceTimersByTimeAsync(5);
	const { failures, pending } = await result;
	expect(failures).toEqual([
		{
			description: "hung",
			error: expect.objectContaining({
				timeout: 5,
				phase: "undo",
				description: "hung",
			}),
		},
	]);
	expect(undoSignal?.reason).toBe(failures[0]?.error);
	expect(pending.map((op) => op.description)).toEqual(["older"]);
	expect(older).not.toHaveBeenCalled();
	hung.reject(new Error("cleanup rejected after deadline"));
	await Promise.resolve();
});

test("positive settleTimeout bounds waiting and rollback continues while a step is unsettled", async () => {
	vi.useFakeTimers();
	const rb = createRollback();
	const slow = deferred<void>();
	const undo = vi.fn(async () => {});
	rb.add("registered", undo);
	void rb.step(
		"slow",
		() => slow.promise,
		async () => {},
	);
	await Promise.resolve();
	const result = rb.rollback({ settleTimeout: 10 });
	await vi.advanceTimersByTimeAsync(9);
	expect(undo).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(await result).toEqual({
		failures: [],
		pending: [],
		unsettled: ["slow"],
	});
	expect(undo).toHaveBeenCalledOnce();
	slow.reject(new Error("forward rejected after settling"));
});

test("the overall deadline caps settling and reports pending and unsettled work without undo failures", async () => {
	vi.useFakeTimers();
	const original = new Error("forward");
	const slow = deferred<void>();
	const onFailures = vi.fn();
	const undo = vi.fn(async () => {});
	const run = withRollback(
		async (rb) => {
			rb.add("registered", undo);
			void rb.step(
				"slow",
				() => slow.promise,
				async () => {},
			);
			await Promise.resolve();
			throw original;
		},
		{ totalTimeout: 20, settleTimeout: 100, onFailures },
	);
	const assertion = expect(run).rejects.toBe(original);

	await vi.advanceTimersByTimeAsync(20);
	await assertion;
	expect(onFailures).toHaveBeenCalledExactlyOnceWith({
		failures: [],
		pending: [
			expect.objectContaining({ description: "registered", rollback: undo }),
		],
		unsettled: ["slow"],
	});
	expect(undo).not.toHaveBeenCalled();
});

test("forward and undo consume the same overall budget even with longer phase limits", async () => {
	vi.useFakeTimers();
	const onFailures = vi.fn();
	const original = new Error("forward");
	const older = vi.fn(async () => {});
	const run = withRollback(
		async (rb) => {
			rb.add("older", older);
			rb.add("hung undo", () => new Promise(() => {}));
			await new Promise((resolve) => setTimeout(resolve, 15));
			throw original;
		},
		{ totalTimeout: 20, timeout: 100, undoTimeout: 100, onFailures },
	);
	const assertion = expect(run).rejects.toBe(original);
	await vi.advanceTimersByTimeAsync(20);
	await assertion;
	expect(onFailures).toHaveBeenCalledExactlyOnceWith({
		failures: [
			{
				description: "hung undo",
				error: expect.objectContaining({
					timeout: 20,
					phase: "undo",
					description: "hung undo",
				}),
			},
		],
		pending: [expect.objectContaining({ description: "older" })],
		unsettled: [],
	});
	expect(older).not.toHaveBeenCalled();
});

test("exhausting the overall budget in forward execution leaves registered undo pending", async () => {
	vi.useFakeTimers();
	const onFailures = vi.fn();
	const undo = vi.fn(async () => {});
	const run = withRollback(
		async (rb) => {
			rb.add("registered", undo);
			await new Promise(() => {});
		},
		{ totalTimeout: 10, onFailures },
	);
	const assertion = expect(run).rejects.toMatchObject({
		timeout: 10,
		phase: "forward",
	});
	await vi.advanceTimersByTimeAsync(10);
	await assertion;
	expect(undo).not.toHaveBeenCalled();
	expect(onFailures).toHaveBeenCalledExactlyOnceWith({
		failures: [],
		pending: [expect.objectContaining({ description: "registered" })],
		unsettled: [],
	});
});

test("accepts the maximum timer value", async () => {
	await expect(
		withRollback(
			async (rb) => {
				return rb.step(
					"max",
					async () => "ok",
					async () => {},
					{ timeout: 2_147_483_647 },
				);
			},
			{ totalTimeout: 2_147_483_647 },
		),
	).resolves.toBe("ok");
});

test("an immediate forward timeout rejects with a structured TimeoutError", async () => {
	const work = vi.fn(async () => {});
	const result = withRollback(work, { timeout: 0 });
	await expect(result).rejects.toBeInstanceOf(TimeoutError);
	await expect(result).rejects.toMatchObject({ timeout: 0, phase: "forward" });
	expect(work).not.toHaveBeenCalled();
});

test("a caught timeout can be compensated while the scope continues", async () => {
	vi.useFakeTimers();
	const late = deferred<number>();
	const undoDone = deferred<void>();
	const undo = vi.fn(async () => {
		undoDone.resolve();
	});
	const scope = withRollback(async (rb) => {
		await expect(
			rb.step("slow", () => late.promise, undo, { timeout: 5 }),
		).rejects.toBeInstanceOf(TimeoutError);
		late.resolve(7);
		await undoDone.promise;
		rb.commit();
		throw new Error("later failure");
	});
	const assertion = expect(scope).rejects.toThrow("later failure");

	await vi.advanceTimersByTimeAsync(5);
	await assertion;
	expect(undo).toHaveBeenCalledExactlyOnceWith(7, expect.any(AbortSignal));
});

test("an immediate undo timeout records a failure without invoking the undo", async () => {
	const rb = createRollback();
	const older = vi.fn(async () => {});
	const undo = vi.fn(async () => {});
	rb.add("older", older);
	rb.add("undo", undo, { undoTimeout: 0, stopOnFailure: true });

	const result = await rb.rollback();
	expect(result.failures[0]?.error).toMatchObject({
		timeout: 0,
		phase: "undo",
		description: "undo",
	});
	expect(result.pending.map((op) => op.description)).toEqual(["older"]);
	expect(undo).not.toHaveBeenCalled();
	expect(older).not.toHaveBeenCalled();
});

test("a late result observed during settling remains pending if settling exhausts the budget", async () => {
	vi.useFakeTimers();
	const ready = deferred<string>();
	const undo = vi.fn(async () => {});
	const onFailures = vi.fn<(result: RollbackResult) => void>();
	const original = new Error("forward");
	const run = withRollback(
		async (rb) => {
			void rb.step("ready during settling", () => ready.promise, undo);
			void rb.step(
				"still hung",
				() => new Promise(() => {}),
				async () => {},
			);
			await Promise.resolve();
			throw original;
		},
		{ totalTimeout: 20, onFailures },
	);
	const assertion = expect(run).rejects.toBe(original);
	await vi.advanceTimersByTimeAsync(5);
	ready.resolve("resource");
	await vi.advanceTimersByTimeAsync(14);
	expect(undo).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	await assertion;
	expect(undo).not.toHaveBeenCalled();
	expect(onFailures).toHaveBeenCalledExactlyOnceWith({
		failures: [],
		pending: [
			expect.objectContaining({ description: "ready during settling" }),
		],
		unsettled: ["still hung"],
	});
	const result = onFailures.mock.calls[0]?.[0];
	await result?.pending[0]?.rollback(new AbortController().signal);
	expect(undo).toHaveBeenCalledExactlyOnceWith(
		"resource",
		expect.any(AbortSignal),
	);
});

test("a result observed during an undo remains pending when the overall deadline expires", async () => {
	vi.useFakeTimers();
	const ready = deferred<string>();
	const undo = vi.fn(async () => {});
	const onFailures = vi.fn();
	const original = new Error("forward");
	const run = withRollback(
		async (rb) => {
			void rb.step("ready during unwind", () => ready.promise, undo);
			rb.add("hung undo", () => new Promise(() => {}));
			await Promise.resolve();
			throw original;
		},
		{ totalTimeout: 20, settleTimeout: 0, onFailures },
	);
	const assertion = expect(run).rejects.toBe(original);
	await vi.advanceTimersByTimeAsync(5);
	ready.resolve("resource");
	await vi.advanceTimersByTimeAsync(15);
	await assertion;

	expect(undo).not.toHaveBeenCalled();
	expect(onFailures).toHaveBeenCalledExactlyOnceWith({
		failures: [expect.objectContaining({ description: "hung undo" })],
		pending: [expect.objectContaining({ description: "ready during unwind" })],
		unsettled: [],
	});
});

test("a forward timeout without a total budget still undoes registered work", async () => {
	vi.useFakeTimers();
	const undo = vi.fn(async () => {});
	const run = withRollback(
		async (rb) => {
			rb.add("registered", undo);
			await new Promise(() => {});
		},
		{ timeout: 10 },
	);
	const assertion = expect(run).rejects.toMatchObject({
		timeout: 10,
		phase: "forward",
	});
	await vi.advanceTimersByTimeAsync(10);
	await assertion;
	expect(undo).toHaveBeenCalledOnce();
});

test("rollback waits for a background undo that is already running before it unwinds", async () => {
	vi.useFakeTimers();
	const rb = createRollback();
	const late = deferred<number>();
	const releaseLateUndo = deferred<void>();
	const order: string[] = [];
	rb.add("registered", async () => {
		order.push("registered");
	});
	const slow = rb.step(
		"slow",
		() => late.promise,
		async () => {
			order.push("late:start");
			await releaseLateUndo.promise;
			order.push("late:end");
		},
		{ timeout: 5 },
	);
	const caught = expect(slow).rejects.toMatchObject({ phase: "step" });
	await vi.advanceTimersByTimeAsync(5);
	await caught;
	late.resolve(42);
	await vi.advanceTimersByTimeAsync(0);
	expect(order).toEqual(["late:start"]);

	const rollback = rb.rollback();
	await vi.advanceTimersByTimeAsync(0);
	expect(order).toEqual(["late:start"]);
	releaseLateUndo.resolve();
	await rollback;
	expect(order).toEqual(["late:start", "late:end", "registered"]);
});

test("a result that lands after rollback returned is not undone", async () => {
	const onFailures = vi.fn();
	const rb = createRollback({ onFailures });
	const late = deferred<number>();
	const undo = vi.fn(async () => {});
	void rb.step("slow", () => late.promise, undo);
	await Promise.resolve();

	const result = await rb.rollback({ settleTimeout: 0 });
	expect(result.unsettled).toEqual(["slow"]);
	late.resolve(42);
	await new Promise((resolve) => setTimeout(resolve));
	expect(undo).not.toHaveBeenCalled();
	expect(onFailures).toHaveBeenCalledOnce();
});

test("a scope that succeeds with a step still running reports it and drops its late result", async () => {
	const onFailures = vi.fn();
	const late = deferred<number>();
	const undo = vi.fn(async () => {});
	const result = await withRollback(
		async (rb) => {
			void rb.step("detached", () => late.promise, undo);
			await Promise.resolve();
			return "done";
		},
		{ onFailures },
	);
	expect(result).toBe("done");
	expect(onFailures).toHaveBeenCalledExactlyOnceWith({
		failures: [],
		pending: [],
		unsettled: ["detached"],
	});
	late.resolve(42);
	await new Promise((resolve) => setTimeout(resolve));
	expect(undo).not.toHaveBeenCalled();
});

test("a step that succeeds after its caught timeout is undone while the scope is open", async () => {
	vi.useFakeTimers();
	const rb = createRollback();
	const late = deferred<number>();
	const undo = vi.fn(async () => {});
	const kept = vi.fn(async () => {});
	rb.add("kept", kept);
	const slow = rb.step("slow", () => late.promise, undo, { timeout: 5 });
	const caught = expect(slow).rejects.toMatchObject({ phase: "step" });
	await vi.advanceTimersByTimeAsync(5);
	await caught;

	late.resolve(42);
	await vi.advanceTimersByTimeAsync(0);
	expect(undo).toHaveBeenCalledExactlyOnceWith(42, expect.any(AbortSignal));
	expect(kept).not.toHaveBeenCalled();
	rb.commit();
	expect((await rb.rollback()).unsettled).toEqual([]);
});

test("a failing undo for a caught step timeout is reported and does not close the scope", async () => {
	vi.useFakeTimers();
	const onFailures = vi.fn();
	const rb = createRollback({ onFailures });
	const late = deferred<number>();
	const undoError = new Error("late cleanup");
	const slow = rb.step(
		"slow",
		() => late.promise,
		async () => {
			throw undoError;
		},
		{ timeout: 5 },
	);
	const caught = expect(slow).rejects.toMatchObject({ phase: "step" });
	await vi.advanceTimersByTimeAsync(5);
	await caught;

	late.resolve(42);
	await vi.advanceTimersByTimeAsync(0);
	expect(onFailures).toHaveBeenCalledExactlyOnceWith({
		failures: [{ description: "slow", error: undoError }],
		pending: [],
		unsettled: [],
	});
	expect(() => rb.add("next", async () => {})).not.toThrow();
});

test("a scope that succeeds waits for a late undo that is already running", async () => {
	vi.useFakeTimers();
	const onFailures = vi.fn();
	const late = deferred<number>();
	const restored = deferred<void>();
	const events: string[] = [];
	const run = withRollback(
		async (rb) => {
			const slow = rb.step(
				"redeem coupon",
				() => late.promise,
				async () => {
					events.push("undo started");
					await restored.promise;
					events.push("undo finished");
				},
				{ timeout: 5 },
			);
			await slow.catch(() => {});
			late.resolve(42);
			await Promise.resolve();
			return "done";
		},
		{ onFailures },
	).then((value) => {
		events.push("scope returned");
		return value;
	});
	await vi.advanceTimersByTimeAsync(5);
	expect(events).toEqual(["undo started"]);

	restored.resolve();
	await expect(run).resolves.toBe("done");
	expect(events).toEqual(["undo started", "undo finished", "scope returned"]);
	expect(onFailures).not.toHaveBeenCalled();
});

test("an onFailures hook that awaits rollback does not deadlock a failing late undo", async () => {
	vi.useFakeTimers();
	const late = deferred<number>();
	const older = vi.fn(async () => {});
	const rollbacks: Promise<RollbackResult>[] = [];
	const rb = createRollback({
		onFailures: async (result) => {
			if (result.failures.length) {
				const run = rb.rollback();
				rollbacks.push(run);
				await run;
			}
		},
	});
	rb.add("older", older);
	const slow = rb.step(
		"slow",
		() => late.promise,
		async () => {
			throw new Error("late cleanup");
		},
		{ timeout: 5 },
	);
	const caught = expect(slow).rejects.toMatchObject({ phase: "step" });
	await vi.advanceTimersByTimeAsync(5);
	await caught;

	late.resolve(42);
	await vi.advanceTimersByTimeAsync(0);
	expect(rollbacks).toHaveLength(1);
	await expect(rollbacks[0]).resolves.toEqual({
		failures: [],
		pending: [],
		unsettled: [],
	});
	expect(older).toHaveBeenCalledOnce();
});

test("a detached step committed by scope success is not reported as unsettled", async () => {
	let committed = 0;
	let reported = 0;
	for (let ticks = 0; ticks <= 12; ticks++) {
		const onFailures = vi.fn();
		let outcome: unknown;
		await withRollback(
			async (rb) => {
				rb.step(
					"detached",
					async () => {
						for (let i = 0; i < 6; i++) await Promise.resolve();
						return 42;
					},
					async () => {},
				).then(
					(value) => {
						outcome = value;
					},
					(error) => {
						outcome = error;
					},
				);
				for (let i = 0; i < ticks; i++) await Promise.resolve();
			},
			{ onFailures },
		);
		await new Promise((resolve) => setTimeout(resolve));
		// The step's result reaches the caller in the same microtask batch that
		// registers its undo, so a resolved step was committed with the scope.
		if (outcome === 42) {
			committed++;
			expect(onFailures, `after ${ticks} ticks`).not.toHaveBeenCalled();
		} else {
			reported++;
			expect(outcome).toBeInstanceOf(RolledBackError);
			expect(onFailures).toHaveBeenCalledExactlyOnceWith({
				failures: [],
				pending: [],
				unsettled: ["detached"],
			});
		}
	}
	expect(committed).toBeGreaterThan(0);
	expect(reported).toBeGreaterThan(0);
});

test("a timer that fires before performance.now() reaches the deadline leaves unstarted undos pending", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let now = 1_000;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	try {
		const onFailures = vi.fn();
		const undo = vi.fn(async () => {});
		const forward = new Error("forward");
		const run = withRollback(
			async (rb) => {
				rb.add("registered", undo);
				void rb.step("hang", () => new Promise<never>(() => {}), undo);
				throw forward;
			},
			{ totalTimeout: 10, onFailures },
		);
		const rejected = expect(run).rejects.toBe(forward);
		// Node's timer clock can lag performance.now(), so the settle timer may
		// fire while the shared deadline is still half a millisecond away. The
		// timer wins: the unwind must not start an undo with no time left.
		now = 1_009.5;
		await vi.advanceTimersByTimeAsync(10);
		await rejected;
		expect(undo).not.toHaveBeenCalled();
		expect(onFailures).toHaveBeenCalledOnce();
		const [result] = onFailures.mock.calls[0] as [RollbackResult];
		expect(result.failures).toEqual([]);
		expect(result.pending.map(({ description }) => description)).toEqual([
			"registered",
		]);
		expect(result.unsettled).toEqual(["hang"]);
	} finally {
		clock.mockRestore();
	}
});

test("timeouts fire under fake timers that leave performance.now() real", async () => {
	// Vitest 1.x fakes setTimeout but not performance by default.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	const undo = vi.fn(async () => {});
	const run = withRollback(
		async (rb) => {
			rb.add("registered", undo);
			await new Promise(() => {});
		},
		{ timeout: 10_000 },
	);
	const rejected = expect(run).rejects.toMatchObject({
		phase: "forward",
		timeout: 10_000,
	});
	await vi.advanceTimersByTimeAsync(20_000);
	await rejected;
	expect(undo).toHaveBeenCalledOnce();
});

test("rollback aborts a late undo it stops waiting for and records it as a failure", async () => {
	vi.useFakeTimers();
	const onFailures = vi.fn();
	const rb = createRollback({ onFailures });
	const late = deferred<number>();
	const older = vi.fn(async () => {});
	let undoSignal: AbortSignal | undefined;
	rb.add("older", older);
	const slow = rb.step(
		"slow",
		() => late.promise,
		async (_value, signal) => {
			undoSignal = signal;
			await new Promise(() => {});
		},
		{ timeout: 5 },
	);
	const caught = expect(slow).rejects.toMatchObject({ phase: "step" });
	await vi.advanceTimersByTimeAsync(5);
	await caught;
	late.resolve(42);
	await vi.advanceTimersByTimeAsync(0);
	expect(undoSignal?.aborted).toBe(false);

	const rolling = rb.rollback({ settleTimeout: 10 });
	await vi.advanceTimersByTimeAsync(10);
	const result = await rolling;
	expect(undoSignal?.aborted).toBe(true);
	expect(undoSignal?.reason).toMatchObject({ phase: "settle" });
	expect(older).toHaveBeenCalledOnce();
	expect(result).toEqual({
		failures: [
			{
				description: "slow",
				error: expect.objectContaining({ phase: "settle" }),
			},
		],
		pending: [],
		unsettled: [],
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(onFailures).toHaveBeenCalledExactlyOnceWith(result);
});

test("a late undo that fails during rollback is reported in the rollback result", async () => {
	vi.useFakeTimers();
	const onFailures = vi.fn();
	const rb = createRollback({ onFailures });
	const late = deferred<number>();
	const failUndo = deferred<void>();
	const undoError = new Error("late cleanup");
	const slow = rb.step(
		"slow",
		() => late.promise,
		async () => {
			await failUndo.promise;
			throw undoError;
		},
		{ timeout: 5 },
	);
	const caught = expect(slow).rejects.toMatchObject({ phase: "step" });
	await vi.advanceTimersByTimeAsync(5);
	await caught;
	late.resolve(42);
	await vi.advanceTimersByTimeAsync(0);

	const rolling = rb.rollback();
	await vi.advanceTimersByTimeAsync(0);
	failUndo.resolve();
	const result = await rolling;
	expect(result).toEqual({
		failures: [{ description: "slow", error: undoError }],
		pending: [],
		unsettled: [],
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(onFailures).toHaveBeenCalledExactlyOnceWith(result);
});
