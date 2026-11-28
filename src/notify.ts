import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TeamMateProcess } from "./process.ts";
import type { TeamRegistry } from "./registry.ts";
import { CT_TEAM_NOTIFY, CT_TEAM_RESULT, type Deliverable, type TeamNotifyDetails, type TeamNotifyItem } from "./types.ts";

export const OUTBOX_RECHECK_MS = 1_000;
export const DISPATCH_STALE_MS = 5_000;
export const SUMMARY_PREVIEW_MAX = 200;

export class ParentActivity {
	busy = false;

	markBusy(): void {
		this.busy = true;
	}

	markIdle(): void {
		this.busy = false;
	}
}

export interface TeamNotifyDeps {
	pi: ExtensionAPI;
	registry: TeamRegistry;
	activity: ParentActivity;
	recheckMs?: number;
	dispatchStaleMs?: number;
	now?: () => number;
	setInterval?: typeof setInterval;
	clearInterval?: typeof clearInterval;
	setTimeout?: typeof setTimeout;
	clearTimeout?: typeof clearTimeout;
}

export function previewText(text: string, max: number = SUMMARY_PREVIEW_MAX): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function captureCompletion(mate: TeamMateProcess, completedAt: number): TeamNotifyItem {
	const d = mate.result();
	const status = d?.reported ? d.status : undefined;
	const summaryPreview = previewText(d?.summary ?? d?.text ?? "");
	return Object.freeze({ teammate: mate.name, ...(status ? { status } : {}), summaryPreview, completedAt });
}

export function formatNotifyContent(items: readonly TeamNotifyItem[]): string {
	if (items.length === 0) return "";
	if (items.length === 1) {
		const item = items[0];
		return item.status
			? `🔔 team: "${item.teammate}" finished its task (${item.status}). Use team_result to pull the deliverable.`
			: `🔔 team: "${item.teammate}" finished its task. Use team_result to pull the summary.`;
	}
	return [
		`🔔 team: ${items.length} teammates finished their tasks. Use team_result for each one:`,
		...items.map((item) => item.status
			? `- "${item.teammate}" (${item.status}): pull the deliverable.`
			: `- "${item.teammate}": pull the summary.`),
	].join("\n");
}

export function buildNotificationText(mate: TeamMateProcess): string {
	return formatNotifyContent([captureCompletion(mate, 0)]);
}

export function buildNotifyDetails(items: readonly TeamNotifyItem[], deliveredAt: number): TeamNotifyDetails {
	if (items.length === 1) {
		const item = items[0];
		return {
			teammate: item.teammate,
			...(item.status ? { status: item.status } : {}),
			summaryPreview: item.summaryPreview,
			deliveredAt,
			items: [item],
		};
	}
	return { deliveredAt, items: [...items] };
}

export type NotifyFg = (color: "accent" | "success" | "error" | "warning" | "dim", text: string) => string;

export type DisplayItem = { teammate: string; status?: string; summaryPreview: string };

function asDetails(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function displayItem(details: Record<string, unknown> | undefined): DisplayItem {
	const teammate = typeof details?.teammate === "string" ? previewText(details.teammate) : "";
	const status = typeof details?.status === "string" && details.status.length > 0 ? details.status : undefined;
	const summaryPreview = typeof details?.summaryPreview === "string" ? previewText(details.summaryPreview) : "";
	return { teammate, ...(status ? { status } : {}), summaryPreview };
}

export function notifyItemsFromDetails(details: unknown): DisplayItem[] {
	const d = asDetails(details);
	if (Array.isArray(d?.items)) {
		const items = d.items.map((item) => displayItem(asDetails(item))).filter((item) => item.teammate.length > 0);
		if (items.length > 0) return items;
	}
	const legacy = displayItem(d);
	return [{ ...legacy, teammate: legacy.teammate || "teammate" }];
}

export function formatNotifyDisplay(details: unknown, fg: NotifyFg): string {
	const items = notifyItemsFromDetails(details);
	function formatItem(item: DisplayItem): string {
		const name = fg("accent", item.teammate);
		const status = item.status
			? ` ${fg(item.status === "success" ? "success" : item.status === "failure" ? "error" : "warning", `(${item.status})`)}`
			: "";
		const preview = item.summaryPreview ? fg("dim", ` ${item.summaryPreview}`) : "";
		return `${name}${status}${preview}`;
	}
	if (items.length === 1) return `🔔 team ${formatItem(items[0])}`;
	return `🔔 team ${fg("accent", `${items.length} teammates`)} finished\n${items.map((item) => `  ${formatItem(item)}`).join("\n")}`;
}

interface PendingCompletion {
	item: TeamNotifyItem;
	mate: TeamMateProcess;
	deliverable: Deliverable | undefined;
}

export class TeamNotify {
	private items: PendingCompletion[] = [];
	private disposed = false;
	private flushing = false;
	private awaitingRun?: { sentAt: number };
	private timer?: ReturnType<typeof setInterval>;
	private recheck?: ReturnType<typeof setTimeout>;
	private readonly recheckMs: number;
	private readonly dispatchStaleMs: number;
	private readonly now: () => number;
	private readonly setIntervalFn: typeof setInterval;
	private readonly clearIntervalFn: typeof clearInterval;
	private readonly setTimeoutFn: typeof setTimeout;
	private readonly clearTimeoutFn: typeof clearTimeout;

	constructor(private deps: TeamNotifyDeps) {
		this.recheckMs = deps.recheckMs ?? OUTBOX_RECHECK_MS;
		this.dispatchStaleMs = deps.dispatchStaleMs ?? DISPATCH_STALE_MS;
		this.now = deps.now ?? (() => Date.now());
		this.setIntervalFn = deps.setInterval ?? setInterval;
		this.clearIntervalFn = deps.clearInterval ?? clearInterval;
		this.setTimeoutFn = deps.setTimeout ?? setTimeout;
		this.clearTimeoutFn = deps.clearTimeout ?? clearTimeout;
	}

	get pendingCount(): number {
		if (this.disposed) return 0;
		return this.items.length;
	}

	pending(): TeamNotifyItem[] {
		if (this.disposed) return [];
		return this.items.map((e) => e.item);
	}

	deliver(mate: TeamMateProcess): void {
		if (this.disposed || this.deps.registry.closed || mate.closed || mate.delivered || mate.state !== "idle") return;
		mate.delivered = true;
		const completedAt = this.now();
		const deliverable = mate.result();
		try {
			this.deps.pi.appendEntry(CT_TEAM_RESULT, { name: mate.name, task: mate.getTask(), deliverable, completedAt });
		} catch {}
		this.items = this.items.filter((e) => e.item.teammate !== mate.name);
		this.items.push({ item: captureCompletion(mate, completedAt), mate, deliverable });
		try {
			const ctx = this.deps.registry.getContext();
			if (ctx && ctx.mode === "tui") ctx.ui.notify(`team "${mate.name}" finished its task`);
		} catch {}
		this.scheduleRecheck();
	}

	onRunStart(): void {
		if (this.disposed) return;
		this.awaitingRun = undefined;
	}

	onSettled(): void {
		if (this.disposed) return;
		if (this.deps.registry.closed) {
			this.dispose();
			return;
		}
		this.awaitingRun = undefined;
		this.prune();
		if (this.items.length === 0) {
			this.stopTimers();
			return;
		}
		this.scheduleRecheck();
	}

	scheduleRecheck(): void {
		if (this.disposed || this.deps.registry.closed || this.items.length === 0 || this.recheck !== undefined) return;
		this.recheck = this.setTimeoutFn(() => {
			this.recheck = undefined;
			this.flush();
		}, 0);
		(this.recheck as { unref?: () => void }).unref?.();
	}

	drop(mate: TeamMateProcess): void {
		if (this.disposed) return;
		this.items = this.items.filter((e) => e.mate !== mate);
		if (this.items.length === 0) this.stopTimers();
	}

	acknowledge(mate: TeamMateProcess, deliverable: Deliverable): void {
		if (this.disposed) return;
		this.items = this.items.filter((e) => e.mate !== mate || e.deliverable !== deliverable);
		if (this.items.length === 0) this.stopTimers();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.items = [];
		this.awaitingRun = undefined;
		this.stopTimers();
	}

	flush(): boolean {
		if (this.disposed || this.flushing) return false;
		if (this.deps.registry.closed) {
			this.dispose();
			return false;
		}
		this.prune();
		if (this.items.length === 0) {
			this.stopTimers();
			return false;
		}
		const idle = this.parentIdle();
		if (this.disposed) return false;
		if (!idle || (this.awaitingRun && this.now() - this.awaitingRun.sentAt < this.dispatchStaleMs)) {
			this.ensureTimer();
			return false;
		}
		const batch = this.items.map((e) => e.item);
		this.items = [];
		const deliveredAt = this.now();
		// Pi can emit agent_start synchronously inside sendMessage.
		this.awaitingRun = { sentAt: deliveredAt };
		this.flushing = true;
		try {
			this.deps.pi.sendMessage<TeamNotifyDetails>({
				customType: CT_TEAM_NOTIFY,
				display: true,
				content: formatNotifyContent(batch),
				details: buildNotifyDetails(batch, deliveredAt),
			}, { triggerTurn: true, deliverAs: "followUp" });
		} catch {
			this.dispose();
			return false;
		} finally {
			this.flushing = false;
		}
		if (this.items.length === 0) this.stopTimers();
		else if (!this.disposed) {
			this.ensureTimer();
			this.scheduleRecheck();
		}
		return true;
	}

	private prune(): void {
		this.items = this.items.filter((entry) => this.isCurrent(entry));
	}

	private isCurrent(entry: PendingCompletion): boolean {
		const { mate } = entry;
		if (!mate.delivered) return false;
		if (mate.state !== "idle" && mate.state !== "failed") return false;
		if (mate.result() !== entry.deliverable) return false;
		const current = this.deps.registry.get(entry.item.teammate);
		if (current === mate) return !mate.closed || mate.state === "failed";
		return current === undefined && !mate.closed;
	}

	private parentIdle(): boolean {
		const ctx = this.deps.registry.getContext();
		if (!ctx) return false;
		let idle: boolean;
		// Probe ctx.isIdle before checking activity.busy so an invalidated runtime disposes the outbox even mid-turn.
		try {
			const isIdle = (ctx as { isIdle?: unknown }).isIdle;
			idle = typeof isIdle === "function" ? (isIdle as () => unknown).call(ctx) === true : true;
		} catch {
			this.dispose();
			return false;
		}
		return idle && !this.deps.activity.busy;
	}

	private ensureTimer(): void {
		if (this.disposed || this.deps.registry.closed || this.timer !== undefined) return;
		this.timer = this.setIntervalFn(() => this.flush(), this.recheckMs);
		(this.timer as { unref?: () => void }).unref?.();
	}

	private stopTimers(): void {
		if (this.timer !== undefined) {
			this.clearIntervalFn(this.timer);
			this.timer = undefined;
		}
		if (this.recheck !== undefined) {
			this.clearTimeoutFn(this.recheck);
			this.recheck = undefined;
		}
	}
}
