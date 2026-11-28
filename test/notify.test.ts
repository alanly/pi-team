import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as helpers from "../src/notify.ts";
import { ParentActivity, TeamNotify, buildNotificationText, type TeamNotifyDeps } from "../src/notify.ts";
import { TeamMateProcess, type TeamMateInit } from "../src/process.ts";
import { TeamRegistry } from "../src/registry.ts";
import { CT_TEAM_NOTIFY, CT_TEAM_RESULT, type TeamNotifyItem } from "../src/types.ts";
import { deferred, FakeClient, mockContext, mockIdleContext, mockPi, notifyMessages } from "./fakes.ts";

function idleMate(overrides: Partial<TeamMateInit> = {}) {
	return new TeamMateProcess({
		name: "alpha", task: "the task", state: "idle",
		deliverable: { reported: true, status: "success", summary: "all done", capturedAt: 1 },
		...overrides,
	});
}

const alpha = { teammate: "alpha", status: "success", summaryPreview: "all done", completedAt: 1 } as const;
const beta = { teammate: "beta", summaryPreview: "", completedAt: 2 } as const;
const singleReport = '🔔 team: "alpha" finished its task (success). Use team_result to pull the deliverable.';
const singleSummary = '🔔 team: "beta" finished its task. Use team_result to pull the summary.';
const combined = [
	"🔔 team: 2 teammates finished their tasks. Use team_result for each one:",
	'- "alpha" (success): pull the deliverable.',
	'- "beta": pull the summary.',
].join("\n");

function fg(color: string, text: string) {
	return `<${color}>${text}</${color}>`;
}

describe("notification helpers", () => {
	it("captures and freezes a reported result with a flattened preview", () => {
		const mate = idleMate({ deliverable: { reported: true, status: "success", summary: " all\n done\t ", capturedAt: 7 } });
		const item = helpers.captureCompletion(mate, 1);
		expect(item).toStrictEqual(alpha);
		expect(Object.isFrozen(item)).toBe(true);
		mate.result()!.summary = "changed";
		expect(item).toStrictEqual(alpha);
	});

	it("captures fallback assistant text or an empty preview without status", () => {
		const mate = idleMate({ name: "beta", deliverable: { reported: false, status: "failure", text: " raw\n text ", capturedAt: 1 } });
		expect(helpers.captureCompletion(mate, 2)).toStrictEqual({ ...beta, summaryPreview: "raw text" });
		expect(helpers.captureCompletion(idleMate({ name: "beta", deliverable: undefined }), 2)).toStrictEqual(beta);
	});

	it("flattens before truncating to 200 characters with an ellipsis", () => {
		const text = "x".repeat(199);
		const mate = idleMate({ deliverable: { reported: false, text: ` \n${text}\n\t end `, capturedAt: 1 } });
		expect(helpers.captureCompletion(mate, 2).summaryPreview).toBe(`${text}…`);
		expect(helpers.previewText(`${text}y`)).toBe(`${text}y`);
		expect(helpers.previewText(" abc\n  def ", 5)).toBe("abc …");
	});

	it("keeps the exact single-item wording and formats a batch in order", () => {
		expect(buildNotificationText(idleMate())).toBe(singleReport);
		expect(buildNotificationText(idleMate({ name: "beta", deliverable: undefined }))).toBe(singleSummary);
		expect(helpers.formatNotifyContent([])).toBe("");
		expect(helpers.formatNotifyContent([alpha])).toBe(singleReport);
		expect(helpers.formatNotifyContent([beta])).toBe(singleSummary);
		expect(helpers.formatNotifyContent([alpha, beta])).toBe(combined);
	});

	it("keeps legacy fields only on a single-item message and omits undefined status", () => {
		expect(helpers.buildNotifyDetails([alpha], 4)).toStrictEqual({ teammate: "alpha", status: "success", summaryPreview: "all done", deliveredAt: 4, items: [alpha] });
		expect(helpers.buildNotifyDetails([beta], 4)).toStrictEqual({ teammate: "beta", summaryPreview: "", deliveredAt: 4, items: [beta] });
		const items = [alpha, beta];
		const details = helpers.buildNotifyDetails(items, 4);
		expect(details).toStrictEqual({ deliveredAt: 4, items });
		expect(details.items).not.toBe(items);
		expect(helpers.buildNotifyDetails([], 4)).toStrictEqual({ deliveredAt: 4, items: [] });
	});

	it("normalizes legacy names and raw previews from 0.1.0 and 0.2.0", () => {
		expect(helpers.notifyItemsFromDetails({ teammate: "alpha", deliveredAt: 1 })).toStrictEqual([{ teammate: "alpha", summaryPreview: "" }]);
		expect(helpers.formatNotifyDisplay({ teammate: " alpha ", status: "success", summaryPreview: " \nall\n\tdone " }, fg))
			.toBe("🔔 team <accent>alpha</accent> <success>(success)</success><dim> all done</dim>");
	});

	it.each([undefined, null, 123, { teammate: "" }, { teammate: " \n\t " }])("uses a generic name for malformed or blank details: %j", (details) => {
		expect(helpers.notifyItemsFromDetails(details)).toStrictEqual([{ teammate: "teammate", summaryPreview: "" }]);
		expect(helpers.formatNotifyDisplay(details, fg)).toBe("🔔 team <accent>teammate</accent>");
	});

	it("ignores malformed items and falls back to legacy details if no valid item remains", () => {
		const invalid = [null, 3, {}, { teammate: 4 }, { teammate: "" }, { teammate: " \n " }];
		expect(helpers.notifyItemsFromDetails({ teammate: " legacy ", status: "", summaryPreview: 7, items: invalid }))
			.toStrictEqual([{ teammate: "legacy", summaryPreview: "" }]);
		expect(helpers.notifyItemsFromDetails({ teammate: "ignored", items: [
			...invalid,
			{ teammate: " be\n ta ", status: "", summaryPreview: 7 },
			{ teammate: "x".repeat(201), status: "other", summaryPreview: " test\n preview " },
		] })).toStrictEqual([
			{ teammate: "be ta", summaryPreview: "" },
			{ teammate: `${"x".repeat(199)}…`, status: "other", summaryPreview: "test preview" },
		]);
	});

	it("colors every status and displays each completion on one line", () => {
		expect(helpers.formatNotifyDisplay({ items: [alpha, { ...beta, status: "failure" }, { teammate: "gamma", status: "blocked" }, { teammate: "delta" }] }, fg))
			.toBe([
				"🔔 team <accent>4 teammates</accent> finished",
				"  <accent>alpha</accent> <success>(success)</success><dim> all done</dim>",
				"  <accent>beta</accent> <error>(failure)</error>",
				"  <accent>gamma</accent> <warning>(blocked)</warning>",
				"  <accent>delta</accent>",
			].join("\n"));
	});
});

function setup({ busy = false, idle = true, overrides = {}, timers = {} }: {
	busy?: boolean; idle?: boolean; overrides?: Record<string, unknown>; timers?: Partial<TeamNotifyDeps>;
} = {}) {
	const { pi, calls } = mockPi();
	const registry = new TeamRegistry(pi);
	const activity = new ParentActivity();
	activity.busy = busy;
	const context = mockIdleContext(idle, overrides);
	registry.captureContext(context.ctx);
	const notify = new TeamNotify({ pi, registry, activity, ...timers });
	function complete(mate = idleMate()) {
		registry.add(mate);
		notify.deliver(mate);
		return mate;
	}
	function sent() {
		return notifyMessages(calls);
	}
	function settle() {
		activity.markIdle();
		notify.onSettled();
	}
	return { pi, calls, registry, activity, notify, ...context, complete, sent, settle };
}

function advance(ms = 0) {
	vi.advanceTimersByTime(ms);
}

describe("TeamNotify outbox", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("persists and toasts synchronously, then sends an idle completion in a macrotask", async () => {
		const h = setup();
		const mate = h.complete();
		expect(mate.delivered).toBe(true);
		expect(h.calls.entries).toEqual([[CT_TEAM_RESULT, { name: "alpha", task: "the task", deliverable: mate.result(), completedAt: 1 }]]);
		expect(h.notifications).toEqual(['team "alpha" finished its task']);
		expect(h.notify.pendingCount).toBe(1);
		const pending = h.notify.pending();
		expect(pending).toStrictEqual([alpha]);
		pending.pop();
		expect(h.notify.pending()).toStrictEqual([alpha]);
		await Promise.resolve();
		expect(h.sent()).toEqual([]);
		advance();
		expect(h.sent()).toStrictEqual([[
			{ customType: CT_TEAM_NOTIFY, display: true, content: singleReport, details: { teammate: "alpha", status: "success", summaryPreview: "all done", deliveredAt: 1, items: [alpha] } },
			{ triggerTurn: true, deliverAs: "followUp" },
		]]);
		expect(h.notify.pendingCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("coalesces idle completions and repeated rechecks into one timeout", () => {
		const h = setup({ timers: { now: vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(2).mockReturnValue(3) } });
		h.complete();
		h.complete(idleMate({ name: "beta", deliverable: undefined }));
		h.notify.scheduleRecheck();
		h.notify.scheduleRecheck();
		expect(vi.getTimerCount()).toBe(1);
		advance();
		expect(h.sent()).toStrictEqual([[
			{ customType: CT_TEAM_NOTIFY, display: true, content: combined, details: { deliveredAt: 3, items: [alpha, beta] } },
			{ triggerTurn: true, deliverAs: "followUp" },
		]]);
	});

	it("holds while busy without sending nextTurn and schedules a flush on settle", () => {
		const h = setup({ busy: true });
		h.complete();
		advance(1_000);
		expect(h.calls.messages).toEqual([]);
		expect(h.notify.pendingCount).toBe(1);
		h.settle();
		expect(h.sent()).toEqual([]);
		advance();
		expect(h.sent()).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("cancels an abort's recheck and fallback interval when disposed", () => {
		const h = setup({ busy: true });
		h.complete();
		advance();
		h.settle();
		expect(vi.getTimerCount()).toBe(2);
		h.notify.dispose();
		advance(10_000);
		expect(h.sent()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("holds through compaction that starts immediately after abort", () => {
		const h = setup({ busy: true });
		h.complete();
		h.settle();
		h.state.idle = false;
		advance(1_000);
		expect(h.sent()).toEqual([]);
		h.state.idle = true;
		h.notify.scheduleRecheck();
		advance();
		expect(h.sent()).toHaveLength(1);
	});

	it("guards a dispatch window even when neither idle signal indicates a run yet", () => {
		const h = setup();
		h.complete();
		advance();
		h.complete(idleMate({ name: "beta" }));
		advance();
		expect(h.sent()).toHaveLength(1);
		h.activity.markBusy();
		h.notify.onRunStart();
		advance(1_000);
		expect(h.sent()).toHaveLength(1);
		h.settle();
		advance();
		expect(h.sent()).toHaveLength(2);
	});

	it("sets the guard before sendMessage so a synchronous agent_start clears it", () => {
		const h = setup();
		const send = vi.mocked(h.pi.sendMessage).getMockImplementation()!;
		vi.mocked(h.pi.sendMessage).mockImplementationOnce((message, options) => {
			send(message, options);
			h.notify.onRunStart();
		});
		h.complete();
		expect(h.notify.flush()).toBe(true);
		h.complete(idleMate({ name: "beta" }));
		advance();
		expect(h.sent()).toHaveLength(2);
		expect(h.notify.pendingCount).toBe(0);
	});

	it("releases the stale dispatch guard after five seconds without a run event", () => {
		const h = setup();
		h.complete();
		advance();
		h.complete(idleMate({ name: "beta" }));
		advance(4_999);
		expect(h.sent()).toHaveLength(1);
		advance(1);
		expect(h.sent()).toHaveLength(2);
	});

	it("clears the dispatch guard on settle even if no run start was seen", () => {
		const h = setup();
		h.complete();
		advance();
		h.complete(idleMate({ name: "beta" }));
		advance();
		expect(h.sent()).toHaveLength(1);
		h.settle();
		advance();
		expect(h.sent()).toHaveLength(2);
	});

	it("uses injected timers, unreferences both handles, and clears both", () => {
		const interval = { unref: vi.fn() };
		const timeout = { unref: vi.fn() };
		const startInterval = vi.fn((_callback: () => void, _ms: number) => interval);
		const startTimeout = vi.fn((_callback: () => void, _ms: number) => timeout);
		const clearInterval = vi.fn();
		const clearTimeout = vi.fn();
		const h = setup({ busy: true, timers: {
			recheckMs: 24, setInterval: startInterval as unknown as typeof setInterval, clearInterval,
			setTimeout: startTimeout as unknown as typeof setTimeout, clearTimeout,
		} });
		h.complete();
		expect(startTimeout).toHaveBeenCalledWith(expect.any(Function), 0);
		expect(timeout.unref).toHaveBeenCalledTimes(1);
		expect(h.notify.flush()).toBe(false);
		expect(startInterval).toHaveBeenCalledWith(expect.any(Function), 24);
		expect(interval.unref).toHaveBeenCalledTimes(1);
		h.notify.dispose();
		expect(clearInterval).toHaveBeenCalledWith(interval);
		expect(clearTimeout).toHaveBeenCalledWith(timeout);
	});

	it("uses the injected dispatch staleness period", () => {
		const h = setup({ timers: { dispatchStaleMs: 25, recheckMs: 5 } });
		h.complete();
		advance();
		h.complete(idleMate({ name: "beta" }));
		advance(24);
		expect(h.sent()).toHaveLength(1);
		advance(1);
		expect(h.sent()).toHaveLength(2);
	});

	it("is inert after disposal even when lifecycle or tool calls arrive late", () => {
		const h = setup({ busy: true });
		h.complete();
		h.notify.dispose();
		const mate = idleMate({ name: "beta" });
		h.notify.onRunStart();
		h.settle();
		h.notify.scheduleRecheck();
		h.notify.deliver(mate);
		h.notify.drop(mate);
		h.notify.acknowledge(mate, mate.result()!);
		h.notify.dispose();
		expect(h.notify.flush()).toBe(false);
		expect(h.notify.pendingCount).toBe(0);
		expect(h.notify.pending()).toEqual([]);
		expect(mate.delivered).toBe(false);
		expect(h.calls.entries).toHaveLength(1);
		expect(h.sent()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["onSettled", "flush"] as const)("disposes on a closed registry during %s", (method) => {
		const h = setup({ busy: true });
		h.complete();
		advance();
		h.registry.close();
		h.notify[method]();
		expect(h.notify.pendingCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		expect(h.sent()).toEqual([]);
	});

	it("keeps a re-entrant completion for a later batch and blocks a recursive flush", () => {
		const h = setup();
		const send = vi.mocked(h.pi.sendMessage).getMockImplementation()!;
		let recursiveResult: boolean | undefined;
		vi.mocked(h.pi.sendMessage).mockImplementationOnce((message, options) => {
			send(message, options);
			h.complete(idleMate({ name: "beta" }));
			recursiveResult = h.notify.flush();
		});
		h.complete();
		advance();
		expect(recursiveResult).toBe(false);
		expect(h.notify.pending().map((item: TeamNotifyItem) => item.teammate)).toEqual(["beta"]);
		expect(h.sent()).toHaveLength(1);
		h.settle();
		advance(1);
		expect(h.sent()).toHaveLength(2);
	});

	it.each(["call", "getter"])("disposes on a stale idle probe (%s) even while busy", (via) => {
		const h = setup({ busy: true });
		const fail = vi.fn(() => { throw new Error("stale ctx"); });
		Object.defineProperty(h.ctx, "isIdle", via === "getter" ? { get: fail } : { value: fail });
		h.complete();
		advance();
		expect(fail).toHaveBeenCalledOnce();
		expect(h.notify.pendingCount).toBe(0);
		expect(h.sent()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("binds the idle method to the context and requires a literal true", () => {
		const h = setup();
		const probe = vi.fn((): unknown => 1).mockReturnValueOnce(1).mockReturnValue(true);
		Object.defineProperty(h.ctx, "isIdle", { value: probe });
		h.complete();
		advance();
		expect(h.sent()).toEqual([]);
		expect(probe.mock.contexts[0]).toBe(h.ctx);
		advance(1_000);
		expect(h.sent()).toHaveLength(1);
	});

	it("disposes without retrying after a synchronous sendMessage error", () => {
		const h = setup();
		vi.mocked(h.pi.sendMessage).mockImplementationOnce(() => { throw new Error("stale pi"); });
		h.complete();
		expect(h.notify.flush()).toBe(false);
		const mate = h.complete(idleMate({ name: "beta" }));
		expect(mate.delivered).toBe(false);
		advance(10_000);
		expect(h.pi.sendMessage).toHaveBeenCalledOnce();
		expect(h.notify.pendingCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("still sends if the result append and toast throw", () => {
		const toast = vi.fn(() => { throw new Error("toast"); });
		const h = setup({ overrides: { ui: { notify: toast } } });
		vi.mocked(h.pi.appendEntry).mockImplementationOnce(() => { throw new Error("append"); });
		expect(() => h.complete()).not.toThrow();
		expect(h.pi.appendEntry).toHaveBeenCalledOnce();
		expect(toast).toHaveBeenCalledOnce();
		advance();
		expect(h.sent()).toHaveLength(1);
	});

	it("waits for a missing context and falls back to the activity flag if isIdle is absent", () => {
		const { pi, calls } = mockPi();
		const registry = new TeamRegistry(pi);
		const activity = new ParentActivity();
		const notify = new TeamNotify({ pi, registry, activity });
		notify.deliver(idleMate());
		advance();
		expect(notifyMessages(calls)).toEqual([]);
		activity.markBusy();
		registry.captureContext(mockContext().ctx);
		advance(1_000);
		expect(notifyMessages(calls)).toEqual([]);
		activity.markIdle();
		advance(1_000);
		expect(notifyMessages(calls)).toHaveLength(1);
	});

	it("prunes a teammate that is stopping even before its RPC stop resolves", async () => {
		const h = setup({ busy: true });
		const client = new FakeClient();
		const stopped = deferred<void>();
		client.stopResponse = stopped.promise;
		const mate = h.complete(idleMate({ client }));
		const stopping = mate.stop();
		try {
			h.settle();
			expect(h.notify.pendingCount).toBe(0);
			advance();
			expect(h.sent()).toEqual([]);
		} finally {
			stopped.resolve();
			await stopping;
		}
	});

	it("drops by mate identity, cancels both timers when empty, and keeps the result", () => {
		const h = setup({ busy: true });
		const mate = h.complete();
		advance();
		h.notify.scheduleRecheck();
		h.notify.drop(idleMate());
		expect(h.notify.pendingCount).toBe(1);
		h.notify.drop(mate);
		expect(h.notify.pendingCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		expect(mate.result()?.summary).toBe("all done");
	});

	it.each(["started", "handled"] as const)("prunes an old result after startTask returns %s", async (disposition) => {
		const h = setup();
		const client = new FakeClient();
		client.promptDisposition = disposition;
		const mate = h.complete(idleMate({ client }));
		await mate.startTask("new task");
		advance();
		expect(h.notify.pendingCount).toBe(0);
		expect(h.sent()).toEqual([]);
	});

	it("prunes an undefined deliverable after a handled task resets the delivered flag", async () => {
		const h = setup();
		const client = new FakeClient();
		client.promptDisposition = "handled";
		const mate = h.complete(idleMate({ client, deliverable: undefined }));
		await mate.startTask("new task");
		expect(mate.state).toBe("idle");
		advance();
		expect(h.sent()).toEqual([]);
		expect(h.notify.pendingCount).toBe(0);
	});

	it("prunes a changed deliverable by reference even if state and flag still match", () => {
		const h = setup();
		const mate = h.complete();
		mate.deliverable = { ...mate.result()! };
		advance();
		expect(h.sent()).toEqual([]);
		expect(h.notify.pendingCount).toBe(0);
	});

	it("prunes a replaced same-name teammate", () => {
		const h = setup();
		h.complete();
		h.registry.remove("alpha");
		h.registry.add(idleMate());
		advance();
		expect(h.sent()).toEqual([]);
	});

	it("keeps the result when an idle teammate fails after completing", () => {
		const h = setup();
		const mate = h.complete();
		mate.markFailed("child exited");
		expect(mate.closed).toBe(true);
		advance();
		expect(h.sent()[0]?.[0]).toMatchObject({ content: singleReport });
	});

	it("keeps a completion that arrived before registry.add", () => {
		const h = setup();
		const mate = idleMate();
		h.notify.deliver(mate);
		expect(h.registry.get(mate.name)).toBeUndefined();
		advance();
		h.registry.add(mate);
		expect(h.sent()).toHaveLength(1);
	});

	it("replaces the earlier task of the same mate and moves the latest result to the end", async () => {
		const h = setup();
		const mate = h.complete(idleMate({ client: new FakeClient() }));
		h.complete(idleMate({ name: "beta" }));
		await mate.startTask("new task");
		mate.handleEvent({ type: "tool_execution_start", toolName: "report_result", args: { status: "blocked", summary: "new result" } });
		mate.handleEvent({ type: "agent_settled" });
		h.notify.deliver(mate);
		advance();
		expect(h.calls.entries).toHaveLength(3);
		expect(h.sent()[0]?.[0]).toMatchObject({ details: { items: [
			{ teammate: "beta" }, { teammate: "alpha", summaryPreview: "new result", status: "blocked" },
		] } });
	});

	it("acknowledges only an exact mate and deliverable match without consuming the result", () => {
		const h = setup();
		const mate = h.complete();
		const result = mate.result()!;
		h.notify.acknowledge(mate, { ...result });
		h.notify.acknowledge(idleMate({ deliverable: result }), result);
		expect(h.notify.pendingCount).toBe(1);
		h.notify.acknowledge(mate, result);
		h.notify.acknowledge(mate, result);
		expect(h.notify.pendingCount).toBe(0);
		expect(mate.result()).toBe(result);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("only records a completion once per task, including after flush", () => {
		const h = setup();
		const mate = h.complete();
		h.notify.deliver(mate);
		advance();
		h.notify.deliver(mate);
		expect(h.calls.entries).toHaveLength(1);
		expect(h.notifications).toHaveLength(1);
		expect(h.sent()).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("ignores non-idle or closed teammates and a closed registry", async () => {
		const h = setup();
		const running = h.complete(idleMate({ state: "running" }));
		const stopped = idleMate({ name: "stopped" });
		await stopped.stop();
		h.complete(stopped);
		h.registry.close();
		const idle = idleMate({ name: "idle" });
		h.notify.deliver(idle);
		expect([running, stopped, idle].every((mate) => !mate.delivered)).toBe(true);
		expect(h.calls.entries).toEqual([]);
		expect(h.notifications).toEqual([]);
		expect(h.calls.messages).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not show a toast outside TUI mode", () => {
		const h = setup({ overrides: { mode: "rpc" } });
		h.complete();
		expect(h.notifications).toEqual([]);
		advance();
		expect(h.sent()).toHaveLength(1);
	});
});
