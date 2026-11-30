import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { createTeamExtension, type TeamExtension } from "../src/index.ts";
import { CT_TEAM_NOTIFY, CT_TEAM_RESULT } from "../src/types.ts";
import { deferred, FakeClient } from "./fakes.ts";

let session: AgentSession | undefined;
let cwd: string | undefined;
let shutDown = false;
const gates: Array<() => void> = [];

function gate() {
	const wait = deferred<void>();
	gates.push(() => wait.resolve());
	return wait;
}

afterEach(async () => {
	try {
		for (const release of gates.splice(0)) release();
		if (session && !shutDown) {
			await session.abort();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}
	} finally {
		session?.dispose();
		session = undefined;
		shutDown = false;
		vi.unstubAllEnvs();
		if (cwd) await rm(cwd, { recursive: true, force: true });
		cwd = undefined;
	}
});

function syntheticCompaction(before?: () => Promise<void>): ExtensionFactory {
	return (pi) => {
		pi.on("session_before_compact", async (event) => {
			await before?.();
			return { compaction: {
				summary: "Test compaction summary",
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			} };
		});
	};
}

async function setup(extra?: ExtensionFactory) {
	vi.stubEnv("PI_TEAMMATE", undefined);
	cwd = await mkdtemp(join(tmpdir(), "pi-team-session-"));
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsPath: null, modelsStorePath: join(cwd, "catalog.json"),
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } });
	const sessionManager = SessionManager.inMemory(cwd);
	const clients: FakeClient[] = [];
	let ext!: TeamExtension;
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [(pi) => {
			ext = createTeamExtension(pi, {
				createClient: () => {
					const client = new FakeClient();
					clients.push(client);
					return client;
				},
				writePersona: async () => "/tmp/pi-team-test/persona.md",
				removePersona: async () => undefined,
			});
		}, ...(extra ? [extra] : [])],
	});
	await resourceLoader.reload();
	const { session: active } = await createAgentSession({
		cwd, agentDir: cwd, modelRuntime, model: faux.getModel(), settingsManager, sessionManager, resourceLoader,
		noTools: "builtin",
	});
	session = active;
	const errors: unknown[] = [];
	await active.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
	const entries = () => sessionManager.getEntries();
	const notifications = () => entries().filter((entry) => entry.type === "custom_message" && entry.customType === CT_TEAM_NOTIFY);
	const callCount = () => faux.state.callCount;
	async function spawn(...names: string[]) {
		for (const name of names) {
			const result = await ext.tools.spawn({ name, task: `Task for ${name}` }, ext.registry.getContext()!);
			expect(result.isError, result.content[0]?.text).toBeFalsy();
		}
	}
	function complete(index = 0) {
		const client = clients[index]!;
		const count = entries().filter((entry) => entry.type === "custom" && entry.customType === CT_TEAM_RESULT).length;
		client.emit({ type: "agent_start" });
		client.emit({ type: "tool_execution_start", toolName: "report_result", args: { status: "success", summary: "Done" } });
		client.emit({ type: "agent_settled" });
		expect(entries().filter((entry) => entry.type === "custom" && entry.customType === CT_TEAM_RESULT)).toHaveLength(count + 1);
	}
	async function busyPrompt() {
		const started = deferred<void>();
		const release = gate();
		faux.setResponses([async (_context, options) => {
			const signal = options?.signal;
			const abort = () => release.resolve();
			signal?.addEventListener("abort", abort, { once: true });
			started.resolve();
			try {
				await release.promise;
				return fauxAssistantMessage("First turn done");
			} finally {
				signal?.removeEventListener("abort", abort);
			}
		}, fauxAssistantMessage("Notification turn done"), fauxAssistantMessage("User follow-up done")]);
		const prompt = active.prompt("Start the busy turn");
		await Promise.race([started.promise, prompt.then(() => { throw new Error("Prompt finished before the provider gate"); })]);
		expect(active.isIdle).toBe(false);
		return { prompt, release: () => release.resolve() };
	}
	async function seed() {
		faux.appendResponses([fauxAssistantMessage("First assistant reply")]);
		await active.prompt("A completed turn before the test");
		const assistant = entries().find((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(assistant).toBeDefined();
		return assistant!.id;
	}
	async function waitForNotify(expectedCalls: number) {
		await vi.waitFor(() => {
			expect(errors).toEqual([]);
			expect(notifications()).toHaveLength(1);
			expect(callCount()).toBe(expectedCalls);
			expect(active.isIdle).toBe(true);
		}, { timeout: 3_000, interval: 10 });
	}
	async function shutdown(reason: "new" | "quit") {
		await active.extensionRunner.emit({ type: "session_shutdown", reason });
		shutDown = true;
		active.dispose();
	}
	return { active, entries, notifications, callCount, spawn, complete, busyPrompt, seed, waitForNotify, shutdown, ext, faux };
}

it("starts a notification turn without user input and leaves no nextTurn residue", async () => {
	const h = await setup();
	await h.spawn("alpha");
	const { prompt, release } = await h.busyPrompt();
	h.complete();
	expect(h.notifications()).toHaveLength(0);
	release();
	await prompt;
	expect(h.callCount()).toBe(1);
	await h.waitForNotify(2);
	await h.active.prompt("User follow-up");
	expect(h.notifications()).toHaveLength(1);
	expect(h.callCount()).toBe(3);
});

it("delivers two busy completions in a single notification turn", async () => {
	const h = await setup();
	await h.spawn("alpha", "beta");
	const { prompt, release } = await h.busyPrompt();
	h.complete(1);
	h.complete(0);
	expect(h.notifications()).toHaveLength(0);
	release();
	await prompt;
	await h.waitForNotify(2);
	expect(h.notifications()[0]).toMatchObject({
		content: expect.stringMatching(/^🔔 team: 2 teammates finished their tasks\./u),
		details: { items: [{ teammate: "beta" }, { teammate: "alpha" }] },
	});
});

it("lets Esc abort resolve before starting the notification turn", async () => {
	const h = await setup();
	await h.spawn("alpha");
	const { prompt } = await h.busyPrompt();
	h.complete();
	await h.active.abort();
	expect(h.callCount()).toBe(1);
	expect(h.notifications()).toHaveLength(0);
	await prompt;
	await h.waitForNotify(2);
});

it("cancels pending notification after abort and teardown", async () => {
	const h = await setup();
	await h.spawn("alpha");
	const { prompt } = await h.busyPrompt();
	h.complete();
	await delay(20);
	await h.active.abort();
	await h.shutdown("new");
	await prompt;
	await delay(1_050);
	expect(h.notifications()).toHaveLength(0);
	expect(h.callCount()).toBe(1);
});

it("appends the compaction before the notification when /compact aborts a busy turn", async () => {
	const h = await setup(syntheticCompaction());
	await h.seed();
	await h.spawn("alpha");
	const { prompt } = await h.busyPrompt();
	h.complete();
	await h.active.compact();
	await prompt;
	await h.waitForNotify(3);
	const entries = h.entries();
	const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
	expect(compactionIndex).toBeGreaterThanOrEqual(0);
	expect(entries.indexOf(h.notifications()[0]!)).toBeGreaterThan(compactionIndex);
});

it("delivers on the new branch when /tree follows an abort", async () => {
	const h = await setup();
	const firstAssistantId = await h.seed();
	await h.spawn("alpha");
	const { prompt } = await h.busyPrompt();
	h.complete();
	await h.active.abort();
	await h.active.navigateTree(firstAssistantId, {});
	await prompt;
	await h.waitForNotify(3);
	const [notification] = h.notifications();
	expect(notification?.parentId).toBe(firstAssistantId);
	expect(h.active.sessionManager.getBranch()).toContainEqual(notification);
});

it("holds a completion that arrives during manual compaction of an idle session", async () => {
	const entered = deferred<void>();
	const release = gate();
	const h = await setup(syntheticCompaction(async () => {
		entered.resolve();
		await release.promise;
	}));
	await h.seed();
	h.faux.appendResponses([fauxAssistantMessage("Notification turn done")]);
	await h.spawn("alpha");
	const compaction = h.active.compact();
	await Promise.race([entered.promise, compaction.then(() => { throw new Error("Compaction did not reach its gate"); })]);
	h.complete();
	await delay(20);
	expect(h.notifications()).toHaveLength(0);
	expect(h.callCount()).toBe(1);
	release.resolve();
	await compaction;
	await h.waitForNotify(2);
	const entries = h.entries();
	const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
	expect(compactionIndex).toBeGreaterThanOrEqual(0);
	expect(entries.indexOf(h.notifications()[0]!)).toBeGreaterThan(compactionIndex);
});

it("does not start a notification turn on shutdown while busy", async () => {
	const h = await setup();
	await h.spawn("alpha");
	const { prompt, release } = await h.busyPrompt();
	h.complete();
	await h.shutdown("quit");
	release();
	await prompt;
	await delay(30);
	expect(h.notifications()).toHaveLength(0);
	expect(h.callCount()).toBe(1);
});

it("starts one notification turn when a teammate completes while idle", async () => {
	const h = await setup();
	h.faux.appendResponses([fauxAssistantMessage("Notification turn done")]);
	await h.spawn("alpha");
	h.complete();
	await h.waitForNotify(1);
});

it("does not notify after the busy parent has pulled the result", async () => {
	const h = await setup();
	await h.spawn("alpha");
	const { prompt, release } = await h.busyPrompt();
	h.complete();
	const result = await h.ext.tools.result({ teammate: "alpha" });
	expect(result.structuredContent).toMatchObject({ resultReady: true, summary: "Done" });
	release();
	await prompt;
	await delay(30);
	expect(h.notifications()).toHaveLength(0);
	expect(h.callCount()).toBe(1);
	await h.active.prompt("Check for a queued notification");
	expect(h.notifications()).toHaveLength(0);
	expect(h.callCount()).toBe(2);
});

it("delivers on the fallback timer when tree navigation is cancelled", async () => {
	const entered = deferred<void>();
	const release = gate();
	const h = await setup((pi) => {
		pi.on("session_before_tree", async () => {
			entered.resolve();
			await release.promise;
			return { cancel: true };
		});
	});
	const firstAssistantId = await h.seed();
	await h.spawn("alpha");
	const { prompt } = await h.busyPrompt();
	h.complete();
	await h.active.abort();
	await prompt;
	const navigation = h.active.navigateTree(firstAssistantId, {});
	await Promise.race([entered.promise, navigation.then(() => { throw new Error("Navigation did not reach its gate"); })]);
	await delay(20);
	expect(h.notifications()).toHaveLength(0);
	const oldLeafId = h.active.sessionManager.getLeafId();
	release.resolve();
	expect(await navigation).toMatchObject({ cancelled: true });
	await delay(30);
	expect(h.notifications()).toHaveLength(0);
	await h.waitForNotify(3);
	expect(h.notifications()[0]?.parentId).toBe(oldLeafId);
});
