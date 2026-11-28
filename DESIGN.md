# Technical design: pi-team

**Status:** Implemented. Version 0.2.1 adds a notification outbox. Version 0.2.0 added cumulative teammate cost accounting.
**Target:** Pi 1.0.0 (`@earendil-works/pi-coding-agent`).
**Repository:** `~/src/github.com/alanly/pi-team`

## Summary

Pi-team is a Pi extension. The extension lets the main agent start sub-agents. The sub-agents are "teammates". The main agent gives tasks to teammates. It monitors their progress. It steers them during a task. It receives their deliverables as events. It stops them when it decides. Only the main agent interacts with teammates. The human user does not interact with a teammate directly.

A status line shows teammate counts and cumulative Pi-reported child cost in USD. The line starts with the 🤖 emoji. It remains visible after teammates stop if recorded cost is positive.

## Abbreviations and terms

### Abbreviations

| Abbreviation | Meaning |
|---|---|
| API | application programming interface |
| CLI | command-line interface |
| LLM | large language model |
| RPC | remote procedure call |
| TDD | test-driven development |
| TUI | terminal user interface |
| v1 | version 1, the first release of this extension |

### Terms

| Term | Definition |
|---|---|
| parent | the main pi session that runs the pi-team extension |
| child | the pi process that the extension starts for one teammate |
| teammate | a child process that works on tasks for the parent agent |
| deliverable | the result data that a teammate reports at the end of a task |
| persona | optional system prompt text that gives a teammate a role |
| turn | one complete model exchange. The turn starts with an input and ends after the final model output. |
| disposition | the response of the child to a prompt, steer, or followUp command. prompt returns "started", "queued", or "handled". steer and followUp return "queued" or "handled". |
| status line | a text line at the bottom of the TUI. Pi shows the status lines that extensions set. |
| notify-and-pull | the delivery mode of this extension. A short notification starts a parent turn. The parent reads each full deliverable with `team_result`. |
| notification outbox | a list of pending task completions in memory. The extension sends them in one message when the parent is idle. |
| dispatch guard | a check that prevents a second notification while Pi starts the turn for the first notification. |
| health probe | a periodic `getState()` request that checks that a teammate is alive |
| registry | the in-memory map of teammates that the extension keeps |
| stuck | a teammate is alive but does not make progress |
| idempotent | an operation that gives the same result after two or more executions |
| ring buffer | a fixed-size buffer that keeps the newest items and discards the oldest items |
| frozen stub | a registry entry without a live process. The entry holds stored data only. |
| allowlist | a list that permits only the named items |
| orphan process | a child process that continues to run after its parent process stops |
| smoke test | a test that verifies that the basic functions operate |

## 1. Purpose and requirements

### 1.1 Requirements and design items

| Requirement | Design item |
|---|---|
| Only the main agent shall interact with the sub-agents. | No teammate interface for the human user exists in v1. All teammate data flows through parent tools. Children run in RPC mode without a user interface. The autonomy instruction tells the model this. (§5.3) |
| The main agent shall start a sub-agent with an arbitrarily defined task. | The `team_spawn` tool takes the task text and an optional persona. No profile files exist. (§5, §8.1) |
| The main agent shall monitor the progress of each sub-agent asynchronously. The main agent shall inspect the progress at any point. | The extension buffers the live RPC event stream for each teammate. The `team_status` tool gives a snapshot. (§6, §8.2) |
| A sub-agent shall communicate its deliverable back to the main agent via an event. | The `report_result` tool in the child reports the deliverable. The parent captures the tool arguments from the RPC event stream. The extension holds completions in the outbox while the parent is busy. When the parent is idle, one notification starts a turn. The parent pulls each full deliverable with `team_result`. (§4, §7) |
| The main agent shall stop a sub-agent at any time. The main agent shall give additional tasks to an idle sub-agent. | Teammates are long-lived. After a task, a teammate becomes idle and stays alive. `team_stop` stops it. `team_steer` gives a new task. (§3, §8.4, §8.5) |
| The main agent shall steer a sub-agent whenever necessary. | The `team_steer` tool supports interrupt mode and queue mode. (§8.4) |
| A status line shall show teammate counts and total child cost, including stopped teammates. The line shall start with the 🤖 emoji. | The extension calls `ctx.ui.setStatus("pi-team", text)`. It passes undefined only when no teammates and no positive recorded cost remain. Failed counts appear only when larger than zero. (§9) |

### 1.2 Confirmed user decisions (October 2026)

1. **Result delivery: notify and pull.** The extension records each completion immediately. It sends one notification for the pending completions when the parent is idle. The notification starts a parent turn without user input. The parent calls `team_result` for each result it needs.

2. **Teammate definition: task and optional persona, all inline.** No profile files exist. Each spawn call contains the task and optional name, system prompt, tools, and model.

3. **Idle policy: until stopped or session end.** An idle teammate continues to run until `team_stop` stops it or the session ends. Pi can make background cache-warming requests, depending on its settings.

4. **Status line: failures are visible.** The line shows "· N failed" when N is larger than zero. The parent always sees a failed teammate.

5. **Cumulative cost (0.2.0).** The line appends an unlabeled USD total, including follow-up tasks and stopped teammates. A positive total remains visible after all teammates stop.

## 2. Architecture

One Pi extension. Single-directory TypeScript, loaded with jiti. No build step exists. This is the same pattern as pi-bg-tasks and the official subagent example.

```
┌──────────────────────────── parent pi process ────────────────────────────┐
│                                                                           │
│  pi-team extension (src/index.ts factory)                                 │
│  ┌───────────────┐   ┌──────────┐   ┌──────────┐   ┌───────────────┐     │
│  │ TeamRegistry  │◄──│ tools.ts │──►│ notify.ts │   │ statusline.ts │     │
│  └───────┬───────┘   └──────────┘   └──────────┘   └───────────────┘     │
│          │            team_spawn/status/result/steer/stop                │
│  ┌───────▼────────┐        ┌──────────────┐                             │
│  │ TeamMateProcess│───────►│ RpcClient     │  (pi --mode rpc)            │
│  │  per teammate  │ onEvent│ (child proc) │                             │
│  └────────────────┘        └──────────────┘                             │
│         ▲                                                            ▲    │
│         │ pi.sendMessage("team-notify") + registerMessageRenderer    │    │
│  ┌──────┴────────┐            ┌──────────────────────┐                 │    │
│  │ report-result  │◄─ -e ───── │  child pi process    │─────────────────┘    │
│  │ .ts companion  │            │  (headless teammate)│                     │
│  └────────────────┘            └────────────────────┘                     │
└───────────────────────────────────────────────────────────────────────────┘
```

Main architectural choice: each teammate is a live RPC child process. The parent holds one `RpcClient` connection per teammate. The design reuses the live-RPC architecture of the pi-children project. Detached print-mode runners are not used.

This choice gives three properties:

- Progress in real time. The parent reads the RPC event stream of each teammate. The events contain the current tool, recent activity, turn count, and token count. The extension does not read the disk for progress data.
- Immediate control. The steer operation interrupts the current turn. The followUp operation queues a message for after the current turn.
- Persistent teammates. The child process continues to run between tasks. The teammate keeps its conversation context. A new task on the same teammate starts immediately and uses this context.

Restriction accepted for v1: a teammate does not continue to run after a parent stop or parent failure. The child process and the RPC connection terminate with the parent. Restart recovery is a future phase (§12).

## 3. Teammate state machine

```
     team_spawn                  team_steer (idle: new task)
  ───────────▶ starting ──▶ running ◀─────────────┐
                              │     ▲             │
                              │     │ followUp queued while running
                              │     │ (stays running)
                              │     └─────────────┘
                              │
                              │ agent_settled + empty queue
                              ▼
                             idle ─┘
                              │
                              │ process exit or probe timeout
                              ▼
                            failed

  team_stop: any state → remove the entry
```

The states exist in `src/types.ts`:

- `starting`: The RpcClient starts and the extension sends the first prompt. The first `agent_start` event has not arrived. The status line counts this state as running.
- `running`: A task is active. A model turn is in progress, or the queue holds steer or follow-up inputs. The `queue_update` events give the pending count. An `agent_end` event with `willRetry: true` keeps the state running. A retry follows.
- `idle`: The child sent `agent_settled` and the event queue is empty. The task result is stored. The process continues to run. It stays in this state until `team_stop` or session shutdown. The stored deliverable remains readable with `team_result` until the next task replaces it.
- `failed`: The process terminated, or the health probe failed (see §6.3 for the probe rules). The registry keeps the entry. The parent can read the last activity and the partial result. `team_stop` removes the entry. This acknowledges the failure.

`team_stop` on any state stops the process, removes the entry, and refreshes the status line. Removal is the only exit from `failed`.

## 4. Deliverable contract

### 4.1 The report_result companion tool (child side)

`src/report-result.ts` is a small standalone extension. Each child loads it with `-e <absolute path>/src/report-result.ts`. It registers one tool:

```ts
parameters: Type.Object({
  status: Type.Union([Type.Literal("success"), Type.Literal("failure"), Type.Literal("blocked")]),
  summary: Type.String({ description: "Concise outcome description for the coordinator" }),
  data: Type.Optional(Type.Any({ description: "Structured JSON payload (findings, metrics)" })),
  artifacts: Type.Optional(Type.Array(Type.String(), { description: "Paths of files produced" })),
}),
async execute(_id, params) {
  return { content: [{ type: "text", text: `Reported: ${params.status}` }], terminate: true };
}
```

The tool result sets `terminate: true`. This ends the teammate turn immediately after the report. The pattern is verified in `examples/extensions/structured-output.ts`. The tool result does not contain the deliverable. The parent reads the deliverable from the `tool_execution_start` event arguments. The event stream transmits the arguments without the size limits of a tool result. The tool uses `promptSnippet` and `promptGuidelines` so that the model can find it.

### 4.2 Capture (parent side)

The `onEvent` listener of the teammate processes the RPC event stream:

- `tool_execution_start` with `toolName === "report_result"`: the extension stores the arguments as the deliverable of this task. The record has {reported: true, status, summary, data, artifacts, capturedAt}.
- `agent_start`: the state changes to running.
- `tool_execution_*` and `message_end`: the extension appends each event to the ring buffer (10 items).
- `queue_update`: the extension tracks the count of pending steer and follow-up inputs. A queue that is not empty keeps the teammate in running state. A teammate has an empty queue before the first `queue_update` event arrives.
- `agent_end`: the turn ended. The event carries `willRetry`. With `willRetry: true`, a retry follows and the state stays running. The extension counts turns with this event.
- `agent_settled`: the child has no active run, no retry, and no queued continuation. The extension checks the last `queue_update` (both arrays empty) and the deliverable. If the extension captured a report_result, the state changes to idle and the completion sequence starts (§7). If no report_result was captured, the fallback deliverable is `client.getLastAssistantText()` with `reported: false`. In both cases, the extension adds the completion to the notification outbox.

The listener ignores events from a teammate in the failed state. Reason: a failed teammate has no valid transition. The extension stops the child when a probe sets the state to failed (§6.3).

### 4.3 Autonomy instruction

The extension appends this instruction to every teammate system prompt:

> You are an autonomous teammate. No human answers questions during this task. Make reasonable decisions. Note your assumptions and open questions in your report. Call `report_result` when your task is complete. Give the status: success, failure, or blocked. Write a summary for your coordinator. Add optional structured data and optional artifact paths. This ends your turn. Your coordinator may assign follow-up tasks later. Use your prior context for these tasks.

### 4.4 Command dispositions

The child returns a disposition for each prompt, steer, and followUp command. The extension checks every disposition:

- `prompt()` on an idle teammate: the extension requires the value "started".
- `steer()` and `followUp()`: the extension requires the value "queued".
- The value "handled" means that the child did not start and did not queue the input. The tool returns an explicit error. The state stays unchanged.

One exception exists: the first prompt. If the first prompt does not return "started", the extension stops the child, removes the registry entry, and returns an explicit error (the §8.1 error path). Reason: the teammate is in the starting state. A child in the starting state has no active turn and no path to a result.

## 5. Child invocation

Each teammate starts through the exported `RpcClient`:

```ts
new RpcClient({
  cliPath: <pi>/dist/cli.js,        // require.resolve("@earendil-works/pi-coding-agent") → dirname
  cwd: parentCwd,                   // all teammates work in the parent workspace
  env: { PI_TEAMMATE: "1" },        // recursion guard (RpcClient merges process.env itself)
  provider: <resolved>.provider,    // only when a model is resolved
  model: <resolved>.id,
  args: [
    "--no-session",               // ephemeral; the registry on the parent side persists the state
    "--no-extensions",             // clean child: no parent extensions (incl. pi-team) - explicit -e still works
    "--no-skills", "--no-prompt-templates", "--no-context-files",
    "-e", <abs path to src/report-result.ts>,
    ...childExtensions.flatMap(p => ["-e", p]),   // resolved (§5.2) + parent-provided (§8.1) extensions, deduped
    "--append-system-prompt", <tmp persona file>, // persona + §4.3 instruction; tmp file (long text)
    "--thinking", <level>,        // inherited with the model when applicable
    ...(tools ? ["--tools", tools.join(",") + ",report_result"] : []),
  ],
})
```

`RpcClient` prepends `--mode rpc` itself. Verified: the constructor spawns `node [cliPath, --mode rpc, ...]`.

### 5.1 Model resolution

The default is the parent model (`ctx.model`) plus the parent thinking level (`ctx.thinkingLevel`). This is a confirmed preference from an earlier project. Resolution order:

1. The `model` parameter of `team_spawn`, if present.
2. The active parent model and the parent thinking level.
3. If neither exists, the extension omits the model arguments. The child then uses its default from settings.

v1 has no model:thinking suffix. `team_spawn` takes separate `model` and `thinking` parameters. When level data is available, the extension validates the thinking level. Otherwise it passes the value through.

### 5.2 Provider restriction

Problem: the default parent provider (`ollama-cloud`) comes from an extension. The child runs with `--no-extensions`. Because of this, the child cannot resolve the inherited model.

Solution: the `childExtensions` config supplies extra `-e` paths. Default: the extension checks for `~/.pi/agent/npm/node_modules/pi-ollama-cloud/index.ts`. If the file exists, the extension adds it. The `piTeam.childExtensions` config overrides the list. The extension uses the installed path, not the npm: specifier. This avoids questions about downloads.

The `extensions` parameter of `team_spawn` (§8.1) adds per-spawn paths on top of this resolved list. The merge keeps the resolved order first and drops duplicates. File paths resolve against the spawn cwd and must exist, or the spawn fails before the child process starts. `builtin:<name>` values pass through without a disk check.

### 5.3 Headless guarantees

The child is not interactive by design:

- The child runs in RPC mode. This mode has no user interface.
- The child runs with `--no-extensions`. No ask-user style extension tools can load.
- The autonomy instruction tells the model that no human is available.

v1 does not bridge child UI requests to the parent (§12). With a clean child and a tool allowlist, this situation cannot occur. Future contributors who add interactive child extensions shall read this section.

## 6. Progress data

### 6.1 Activity buffer (parent side, one per teammate)

The extension keeps a ring buffer of the last 10 notable events for each teammate. The buffer stores `tool_execution_*` and `message_end` events only. Each entry has {ts, kind, name, preview}. The kind is "tool" or "message". The extension does not buffer `message_update` events. These events fire once per token. The extension reads the cumulative usage from each `message_update` event and derives the token counters: tokens in, tokens out. Other derived counters: turns, currentTool, lastEventAgeMs, queuedInputs. All progress data comes from the RPC event stream. The extension does not read the disk.

### 6.2 The team_status snapshot

`team_status` answers from the memory buffer without delay. The parent can call this tool at any time. With `detail: true`, the tool also calls `getState()` and `getSessionStats()` over RPC for deep inspection.

### 6.3 Health probe

The RpcClient class does not expose the child process handle. Because of this, the extension detects a terminated child with a health probe, not with events.

A timer runs every livenessIntervalMs (default 30 seconds). The timer runs only while the registry is not empty. Each probe calls `getState()`. The extension races the call with a 5-second limit (`Promise.race`). Reason: an RPC request waits up to 30 seconds before the client rejects it. The probe has two failure modes:

- The call rejects with a process exit error. The child process is dead. The extension sets the state to failed on the first probe.
- The race times out, or the call rejects for another reason. Two consecutive failures set the state to failed.

When a probe sets the state to failed, the extension calls `client.stop()` with a timeout. The extension ignores a stop error on this path. Reason: the child process can still be alive after a probe timeout. The event listener ignores events from a teammate in the failed state (§4.2).

The extension wraps every RPC call with a timeout, not only the probes. Reason: `client.stop()` clears the internal request map and does not reject pending calls. A call without a timeout can wait forever. The extension attaches an empty catch handler to the inner request of each race. Reason: the race leaves the inner request alive. A late rejection shall not produce an unhandled rejection.

A stuck teammate stays in running state. `team_status` shows lastEventAgeMs and currentTool. The parent uses this data to decide. It stops a stuck teammate with `team_stop`. The extension clears the timer when the registry becomes empty. It also clears the timer on session shutdown.

### 6.4 Lifetime cost accounting

Each finalized assistant `message_end` contributes `message.usage.cost.total` once. Streaming usage and repeated aggregate events do not contribute. Follow-up tasks retain prior cost. Only finite non-negative numeric values are accepted.

The child tracks finalized assistant cost `E` and additional cost `A`. At settlement, a nonblocking `getSessionStats()` request reconciles tool, compaction, cache-warm, and other session usage with `A = max(A, sessionCost - E_at_request, 0)`. A cost epoch rejects statistics if an assistant response was processed during the request. The total is `E + A`; cumulative statistics are never added directly. Accounting requests have a one-second limit and do not delay completion notifications.

Stopping first seals the child and unsubscribes from events, which freezes `E`. A live non-failed child gets one bounded final statistics request before transport shutdown. Concurrent stops share one operation. Failed children retain the last known cost without another accounting request. Late callbacks cannot revive a stopped child or call a closed parent runtime.

The registry retains removed costs separately from current entries. Its total is retired cost plus the sum of current teammate costs. Parent-agent usage is excluded.

## 7. Task completion (notify and pull)

### 7.1 Record and queue the completion

1. The teammate stores the deliverable and becomes idle. The status line updates.
2. The extension sets a flag on the teammate to prevent duplicate completions for the same task. It appends a `pi-team-result` custom entry with the teammate name, task, deliverable, and completion time. The LLM does not see this entry.
3. The extension puts a copy of the name, optional report status, summary preview, and completion time in the outbox. A new completion replaces an older one for the same name. In TUI mode, the extension shows a short message immediately. If the entry write or TUI message fails, the outbox can still send the notification.

### 7.2 Wait for the parent to become idle

The extension tracks parent activity from `agent_start` to `agent_settled`. It does not use `agent_end`. A retry or a continuation can follow `agent_end`. The extension also checks `ctx.isIdle()` to detect manual compaction and tree navigation. If this method is not available, the extension uses the activity flag alone. If no context is available, the extension waits.

The extension schedules a zero-delay timer on completion and after parent settlement, including after Esc. Session start, manual compaction success or failure, and completed tree navigation also schedule a check. One timer serves all requests before it runs. The timer lets Pi finish the current operation before the extension checks again. It also gives Pi time to start a command such as `/compact` after an abort. If the parent is not idle, a one-second interval checks again. This interval also covers cancelled tree navigation, which has no `session_tree` event. The timers do not keep the parent process alive.

### 7.3 Send one notification

Before a send, the extension removes completions for tasks that changed or for teammates that stopped or were replaced. It keeps a completed result if the same teammate later fails and still has that result. A successful result pull also removes the matching pending completion (§8.3).

The extension sends the remaining completions in one `team-notify` message, in completion order. It calls `pi.sendMessage` with `display: true`, `triggerTurn: true`, and `deliverAs: "followUp"`. It does not use `nextTurn`. No user input is necessary to start the turn.

The dispatch guard starts before the send. Pi can emit `agent_start` during the send. A parent start or settlement clears the guard. If neither event arrives, the guard expires after five seconds. If `pi.sendMessage` or `ctx.isIdle()` throws synchronously (for example, on an invalidated runtime), the extension discards the outbox and stops its timers. Asynchronous failures inside `pi.sendMessage` go to Pi's extension error channel and are not visible to the extension; the sent batch is not retried, and the guard expires after five seconds so later completions can flush. Shutdown also discards the outbox and stops both timers. An empty outbox needs no timer.

A single-item message keeps the 0.2.0 text and detail fields. Each new message has `details.items` and a delivery time. A combined message names each teammate on a separate line. The renderer also accepts legacy details. It reduces whitespace in names and previews to single spaces and limits each preview to 200 characters.

The notification tells the parent to call `team_result` for each teammate it names. The extension does not send full deliverables into the conversation automatically.

## 8. Tools

The extension registers all tools with `pi.registerTool`. All tools use `executionMode: "sequential"`. The tool descriptions tell the model when to use each tool. They also document the `team_steer` behavior table and the asynchronous workflow.

### 8.1 team_spawn: give a task

| Param | Type | Description |
|---|---|---|
| `task` | string (required) | The task text. It shall contain all context that the teammate needs. |
| `name` | string? | Unique name. Default: `teammate-<n>`. The tool rejects duplicates. |
| `systemPrompt` | string? | Persona text. The extension appends it to the child system prompt. |
| `tools` | string[]? | Tool allowlist. The extension appends `report_result`. Omit the list to permit all default tools. The child ignores a name that it does not know. Pass exact tool names. |
| `extensions` | string[]? | Extension paths the child loads with `-e`, in addition to the resolved child extensions (§5.2). Absolute or cwd-relative file paths, or `builtin:<name>`. File paths resolve against the spawn cwd. The spawn fails with a clear error when a file path does not exist; this happens before the child process starts. The merge drops duplicates. |
| `model` | string? | Model override. Default: the active parent model. |
| `thinking` | string? | Thinking level override. Default: the parent thinking level. |

The tool returns immediately. The result contains name, state, and model. It also contains this guidance text: "The extension sends a notification when this teammate reports. Use team_status to check the progress." The tool enforces maxTeammates (default 8). The tool writes the persona to a temporary file, builds the child arguments (§5), starts the RpcClient, and sends the first prompt. The tool checks the disposition of the first prompt (§4.4). The task continues in the background.

Three error cases exist:

- The child fails at startup. Example: an unknown `--model` value. `client.start()` throws after its internal 100-millisecond check. The tool catches the error, removes the registry entry, and returns a clear error text.
- The first prompt returns a disposition other than "started" (§4.4). The tool stops the child, removes the registry entry, and returns a clear error text.
- The extensions parameter names a file that does not exist. The tool returns a clear error text that lists the missing paths, before it starts any child process.
- The tools parameter can name a tool that the clean child does not have. The child ignores unknown names without an error. The tool description warns the model: pass exact tool names only.

### 8.2 team_status: check progress

Params: `teammate?: string`, `detail?: boolean`. No argument gives a snapshot of all teammates. The output uses `outputSchema` and `structuredContent` so that the model can parse the result reliably. Rows: {name, state, taskPreview (80 characters maximum), currentTool, lastEventAgeMs, turns, tokens, queuedInputs, ageMs, resultReady}. `detail: true` adds the full task text, the activity ring (10 events), the last assistant text preview, the live RPC state (`getState()`), and the context percentage (`getSessionStats()`). The memory buffer does not hold the context percentage. The tool fetches it live with `detail: true` only. Unknown name: the tool returns an explicit error.

### 8.3 team_result: pull a deliverable

Param: `teammate: string` (required, explicit). Cases:

- Idle or failed, with result: the tool returns {reported, status, summary, data, artifacts, deliveredAt, task}. The value `reported: false` marks the fallback text.
- Starting: the tool returns the text "The teammate is starting. No result exists yet."
- Running: the tool returns {state: "running", currentTool, lastEventAgeMs} and the text "still working".
- Failed, without result: the tool returns the last activity and the error reason.

A successful pull removes the pending notification for that teammate and that deliverable. It does not remove the result data. Reads are repeatable. The next task replaces the stored result.

### 8.4 team_steer: steer, correct, or give a new task

Params: `teammate: string`, `message: string`, `mode?: "interrupt" | "queue"` (default: `"interrupt"`).

| Teammate state | Behavior |
|---|---|
| `idle` | The extension clears the stored result and resets the delivered flag before it calls `prompt()`. This invalidates the pending completion, even if Pi returns `"handled"`. If Pi returns `"started"`, the state changes to running. |
| `running` + interrupt | `steer()` interrupts the current turn. The teammate processes the message immediately. |
| `running` + queue | `followUp()` queues the message. The teammate processes it after the current turn. |
| `starting` | The tool returns an explicit error: "The teammate is starting. Call team_status, then retry." |
| `failed` | The tool returns an explicit error: "The teammate failed. Use team_stop." |

One tool covers both cases: steer prompts during a task, and new tasks for an idle teammate. The result text states which path was taken. The tool checks the disposition of each command (§4.4).

### 8.5 team_stop: stop a teammate

Params: `teammate?: string`, `all?: boolean`. One of the two is required. The tool removes each selected teammate's pending notification before it waits for cost statistics or a process stop. A live non-failed child gets a final cost-statistics request with a one-second limit before `client.stop()`. Accounting failure does not prevent termination. The client sends SIGTERM, then SIGKILL after an internal 1-second wait. The extension does not send signals itself. The process handle is private. With `all: true`, the tool stops all teammates in parallel (`Promise.all`). Reason: one stop call can take up to 1 second, and sequential stops are too slow for 8 teammates. The operation is idempotent. The tool removes the registry entries. This also clears failed entries. The status line refreshes. If the teammate was running, the result text notes that no deliverable will exist.

## 9. Status line

- API: `ctx.ui.setStatus("pi-team", text)`. The line disappears only when no teammates and no positive recorded cost remain.
- Refresh: event-driven on state and cost changes. Accounting adds no polling timer. A cost-only line does not keep the health probe running.
- Format: the running count includes starting. Zero-count segments are omitted. The final segment is USD with three decimal places and no label, in the dim theme color. Internal amounts retain full precision.

```
🤖 2 running · 1 idle · $0.138
🤖 3 running · $0.000
🤖 1 idle · 2 failed · $0.138
🤖 $0.138
```

Pi reports estimates based on configured model prices. Subscription/OAuth usage can be priced at API rates, not actual subscription charges. Zero-priced models and legacy restored entries can show `$0.000`; that does not guarantee free usage. Additional overhead reconciles at settlement/stop. A hard child exit can lose unreported usage; a hard parent kill can lose spend since the latest persisted snapshot. Forks can display the same inherited historical cost in both sessions.

The line starts with the 🤖 emoji. This identifies the line. The convention matches pi-bg-tasks (🧵 prefix).

The extension guards `ctx.mode === "tui"` around setStatus and notify calls. All tools work in every mode.

## 10. Registry and persistence

`TeamRegistry` (`src/registry.ts`) holds an in-memory map of name to TeamMateProcess. Persistence:

- State and cost changes append `pi.appendEntry("pi-team-registry", {teammates: [...snapshot], totalCost})`. Teammate entries include lifetime `cost`. Custom entries do not go to the LLM. Writes are microtask-batched and identical snapshots are skipped. Queued writes are cancelled by an immediate flush or runtime closure.
- `session_start`: the extension restores the registry from the session file. Live processes do not survive a restart. This is a documented v1 restriction (§12). Restore rules:
  - Read the latest `pi-team-registry` entry with `ctx.sessionManager.getEntries()`.
  - Restore the newest snapshot, including an empty teammate list with historical cost. Never sum snapshots or fall back to an older nonempty list. Missing legacy costs default to zero. Valid per-entry costs are preserved even if the aggregate is absent or lower than their sum.
  - Restore teammate entries as frozen stubs. Keep the task, deliverables, and cost. `team_result` can still read delivered data. Each restored running or starting entry becomes failed. Persist processed states only if changed.
  - The failure note names the reason from the `session_start` event. The notes are: "parent session restarted" (startup), "parent session reloaded" (reload), "parent session resumed" (resume), "forked session" (fork). A new session has no entries and starts at zero. A fork inherits the latest snapshot on the copied path, if one exists.
  - A frozen stub has no live client. `team_result` reads the stored deliverable. `team_stop` removes the stub. `team_steer` returns an explicit error for a stub.
  - The extension does not restore pending notifications. The outbox belongs to one live session runtime.
- `session_shutdown`: close ordinary callbacks and queued persistence. Stop the health probe and discard the outbox before waiting for any child. Stop all teammates in parallel. Preserve the entries until final accounting completes. Append one changed full snapshot with cost and pre-stop metadata before clearing memory, never a post-clear empty snapshot. An unchanged or pristine session needs no write. Clear the health probe and status line. Concurrent shutdown calls share cleanup. Pi invalidates the old runtime afterward; late callbacks must not touch it. The factory starts no processes or timers.
- `counts()`: {running (starting + running), idle, failed}. The registry is the only data source for the status line counts.

## 11. Recursion prevention

Two layers prevent recursion:

1. Children run with `--no-extensions`. The child cannot load pi-team.
2. The child environment sets PI_TEAMMATE=1. The first line of the factory checks this variable. If the value is 1, the factory returns an empty extension. This protects the child even if a user adds pi-team through childExtensions.

v1 does not permit teammates that start teammates.

## 12. Not in v1 (future phases)

- Parent restart recovery. Detached runner, on-disk status, reattach. v1: teammates terminate with the parent.
- Questions from child to parent during a task. Transport of child UI requests to the parent over RPC. v1 teammates are autonomous by instruction.
- Recursive teammates with a depth limit.
- Profile files for reusable teammate roles. The user chose inline personas.
- A `/team` dashboard command for the human user.
- Model fallover chains and per-provider token budgets.
- Automatic delivery of the full deliverable into the parent conversation. Use `team_result` to read it.
- Delivery of pending notifications across parent restarts or session changes. Stored results remain available after restore.

## 13. Assumptions from earlier projects

Approve or reject these assumptions now. Otherwise they stay in the design.

1. The child model defaults to the active parent model and the parent thinking level.
2. Session shutdown stops all teammates.
3. All teammates use the parent working directory (shared workspace).
4. `team_result` reads do not delete data.
5. Spawns are asynchronous only. No tool waits for the completion of a task. The specification requires that the parent can check progress at any time.

## 14. Modules and test plan

```
pi-team/
  package.json          # name pi-team, private, type: module
  tsconfig.json
  DESIGN.md
  src/
    index.ts            # factory: guard, config load, tool registrations,
                        #   parent activity, lifecycle events, notification renderer
    types.ts            # teammate state, deliverable, registry, and notification types
    config.ts           # settings.json "piTeam" block, global + project merge (auto-title pattern)
    child-args.ts       # build RpcClientOptions: flags, persona tmp file, model and thinking resolution,
                        #   childExtensions detection, autonomy instruction composition
    process.ts          # TeamMateProcess: RpcClient wrapper, event buffer, state machine,
                        #   deliverable capture, steer/prompt/stop operations (client injected for tests)
    registry.ts         # TeamRegistry: map, counts, appendEntry persistence, restore, stopAll
    notify.ts           # completion capture, outbox, idle checks, and notification format
    statusline.ts       # formatStatusLine(counts, totalCost, fg) + setStatus glue
    tools.ts            # team_spawn / team_status / team_result / team_steer / team_stop
    report-result.ts    # companion extension loaded into children (§4.1)
  test/                 # vitest
    session-integration.test.ts  # real AgentSession with fauxProvider
```

Test plan (TDD, vitest, same stack as pi-bg-tasks):

- Unit tests, pure functions: formatStatusLine matrix (all count combinations, zero-segment rules, failed-only-when-nonzero), registry counts, state transitions (idle to running on a new task, failed on termination), deliverable capture from synthetic event streams, name generation, duplicate name rejection, duplicate notification prevention.
- Unit tests with a fake client: TeamMateProcess uses a scripted fake client (interface injection). Tests: report, then idle, then notification. No-report fallback. Steer decision table (idle: prompt; running: steer; running: followUp; starting: error; failed: error). Disposition checks (prompt returns "started"; steer and followUp return "queued"; "handled" returns an error). An `agent_end` event with `willRetry: true` keeps the state running. A `queue_update` with empty arrays arrives after the last queued followUp is consumed, and the state changes to idle. Two consecutive probe failures (or a probe process exit error) call `client.stop()`, and the listener ignores later events from the failed teammate. A first prompt with the disposition "handled" stops the child and removes the registry entry.
- Outbox tests with simulated timers: check the deferred send, combined messages, dispatch guard, stale contexts, and timer cleanup. Check removal on task change, stop, or result pull. Check the single-item, combined, and legacy display formats.
- Factory and tool tests: the factory creates no process or timer. `PI_TEAMMATE=1` disables the extension. Check the lifecycle rechecks, removal before stop, and repeatable reads. Shutdown stops all teammates and cancels the timers.
- Session integration tests: use a real `AgentSession` with `fauxProvider`. Verify automatic turns without user input, combined delivery, Esc, teardown, manual compaction, tree navigation, cancellation, shutdown, and result pull before delivery.
- Manual end-to-end test: use a live Pi session and a live model. Follow the checklist in `README.md`.

## 15. Verified APIs (pi 1.0.0)

The items below apply to the installed Pi 1.0.0 distribution. The session integration tests use that version. The notification API and lifecycle behavior were also checked in the Pi 1.7.0 distribution source.

- `RpcClient` is exported from `@earendil-works/pi-coding-agent`. `RpcClientOptions`: {cliPath?, cwd?, env?, provider?, model?, args?}. The constructor spawns `node [cliPath, --mode rpc, ...]`. Methods used: start, stop, onEvent, prompt, steer, followUp, getState, getSessionStats, getLastAssistantText, waitForIdle, setModel, setThinkingLevel. Internals (verified): `start()` throws after a 100-millisecond check when the child exits early; `stop()` sends SIGTERM, then SIGKILL after an internal 1-second wait, and clears the request map without rejection of pending calls; `send()` rejects after a fixed 30-second request timeout, and rejects immediately after a child process exit.
- Child event stream (verified): `agent_end` carries {messages, willRetry}; `agent_settled` fires only after the post-run loop drains the queue and the retries (source: `_runAgentPrompt`); `queue_update` carries {steering, followUp} string arrays and fires when the child consumes a followUp message (source: `_emitQueueUpdate`); `message_update` carries cumulative usage. `waitForIdle()` resolves on `agent_settled`.
- Session lifecycle (verified): a reload sends session_shutdown with reason "reload" to the old extension runner before the new factory runs. SessionShutdownEvent reasons: quit, reload, new, resume, fork (source: `dist/core/extensions/types.d.ts:610`). `Session.forkFrom` copies every non-header entry to the forked session file (source: `dist/core/session-manager.js`), so a fork restores frozen stubs.
- `--tools` is a true allowlist. The child activates a named tool even when the tool is inactive by default. The child removes default tools that are not named. The child ignores a name that it does not know. Source: `dist/core/agent-session.js`.
- CLI: `--no-session`; `--no-extensions` ("explicit -e paths still work"); `--no-skills`; `--no-prompt-templates`; `--no-context-files`; `--tools`; `--append-system-prompt` (text or file, repeatable); `--thinking`.
- `AgentToolResult.terminate: true` ends the turn. Pattern: `examples/extensions/structured-output.ts`. ToolDefinition supports promptSnippet, promptGuidelines, executionMode ("sequential" | "parallel"), outputSchema and structuredContent.
- `pi.sendMessage` takes {customType, content, display, details} and options {triggerTurn, deliverAs: "steer" | "followUp" | "nextTurn"}. `pi.registerMessageRenderer(customType, renderer)`. `pi.appendEntry(customType, data)`. Custom entries do not go to the LLM. `pi.getThinkingLevel()`. The parent `agent_end` event carries no retry flag. The outbox uses `agent_start`, `agent_settled`, `session_start`, `session_compact`, `session_compact_failed`, `session_tree`, and `session_shutdown`.
- Extension context (verified): `ctx.model`, `ctx.thinkingLevel`, `ctx.sessionManager` (ReadonlySessionManager, with `getEntries()`), `ctx.mode`, `ctx.ui.setStatus(key, text | undefined)`, `ctx.ui.notify(message, type)`. `ctx.isIdle()` is false during a run, manual compaction, or tree navigation.
- The official example `examples/extensions/subagent` is present. `Type` comes from `"typebox"`.

## 16. Completion criteria

1. All tests pass. `tsc --noEmit` reports no errors.
2. One notification starts a turn for the pending completions when the parent becomes idle. No user input is necessary. The next user prompt receives no duplicate notification.
3. Esc resolves before the notification turn starts. Compaction and tree navigation finish before the send. Shutdown does not start a notification turn.
4. The manual end-to-end checklist (§14) passes in a live Pi session with a live model.
5. The status line appears on the first spawn, updates on state and cost changes, and retains a positive total after the last teammate stops. Reload or resume restores the recorded cost.
6. A parent restart leaves no orphan processes.
