# pi-team

Pi extension. The main agent starts long-lived sub-agent teammates. The main agent gives them tasks, monitors their progress, steers them during a task, receives their deliverables as events, and stops them.

Only the main agent interacts with a teammate. The human user does not interact with a teammate directly.

## Requirements

- Pi 1.0.0 or later. The notification integration tests use Pi 1.0.0. The notification API and lifecycle behavior were also checked in the Pi 1.7.0 distribution source.
- Node.js. The test suite uses Node.js 26.

## Install

Add the package to the pi settings:

```json
{
  "packages": ["../../src/github.com/alanly/pi-team"]
}
```

## Tools

| Tool | Purpose |
|---|---|
| `team_spawn` | Start a teammate with a task. Optional `tools` allowlist, `extensions` paths, `model`, and `thinking` overrides. |
| `team_status` | Read the state of one teammate or of all teammates. |
| `team_result` | Pull the stored deliverable of a teammate. |
| `team_steer` | Steer a running teammate, or give a new task to an idle teammate. |
| `team_stop` | Stop one teammate or all teammates. |

## Configuration

The extension reads the `piTeam` block. Pi merges the global settings and the project settings.

```json
{
  "piTeam": {
    "maxTeammates": 8,
    "livenessIntervalMs": 30000,
    "childExtensions": []
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `maxTeammates` | `8` | The maximum number of teammates at one time. |
| `livenessIntervalMs` | `30000` | The interval of the health probe, in milliseconds. |
| `childExtensions` | `[]` | Extra child extensions (`-e` paths). An empty list enables automatic detection. |

Automatic detection adds `~/.pi/agent/npm/node_modules/pi-ollama-cloud/index.ts` when the file exists. Reason: the default parent provider comes from an extension, and a clean child cannot resolve it.

The `extensions` parameter of `team_spawn` loads extra extensions in one child. The paths merge with the resolved list above (duplicates drop). File paths resolve against the workspace and must exist, or the spawn fails with a clear error. `builtin:<name>` values pass through without a file check.

## Result delivery

The extension uses the notify-and-pull mode.

1. The teammate calls `report_result` at the end of a task. If it does not call `report_result`, the extension uses the last assistant text as the result.
2. The extension stores the result. In TUI mode, it shows a short message immediately. If the parent is busy, the extension waits before it notifies the parent agent.
3. When the parent is idle, one notification starts a turn. No user input is necessary. If two or more results are pending, the notification lists all finished teammates in completion order.
4. The parent calls `team_result` for each teammate in the notification. The notification does not contain the full deliverable.

## Behavior notes

- If the parent reads a result before the notification, the extension does not send that notification. The parent can read the same result again.
- If the parent stops a teammate or gives it a new task, the old pending notification does not apply. Stopping all teammates removes all their pending notifications.
- After Esc, a pending notification can start a turn when the parent is idle. Manual `/compact` and `/tree` can delay the notification. If the session ends or changes, the extension discards pending notifications. Stored results can still be available after a restore.
- An idle teammate continues to run until `team_stop` or the session end. Pi can make background cache-warming requests, depending on its settings.
- The status line shows `🤖 2 running · 1 idle · $0.138`. The failed segment appears only when the count is larger than zero.
- A teammate does not continue to run after a parent stop or a parent failure. This is a v1 restriction.
- Children run with `--no-extensions` and `PI_TEAMMATE=1`. A teammate cannot start teammates.

## Teammate cost

The status line shows the cumulative Pi-reported cost in USD for all teammates in the parent session. It includes follow-up tasks and running, idle, failed, and stopped teammates. It excludes the parent agent's usage. The amount uses three decimal places, without a label.

The total updates after completed assistant responses. Additional usage, including tool, compaction, and cache-warm costs, is reconciled at task settlement and before stopping a live child. Final accounting can add up to one second before termination. A failed accounting request does not prevent termination.

After all teammates stop, a positive total remains visible, for example `🤖 $0.138`. An empty session with zero cost has no status line. Reloading or resuming restores recorded costs. A fork can inherit the same historical spend as its source; this is a session total, not a global billing total.

Costs use Pi's configured model prices. Subscription or OAuth usage can be estimated at API rates, not actual subscription charges. Zero-priced models and teammates restored from legacy snapshots can show `$0.000`; this does not guarantee free usage. Abrupt child termination can lose unreported response usage. A hard parent kill can lose costs since the last persisted snapshot.

## Development

```bash
npm install
npm test          # vitest
npm run typecheck # tsc --noEmit
```

## Manual end-to-end checklist

1. Start a slow task. The status line shows `🤖 1 running · $0.000`. Completed responses update the cost.
2. Call `team_status` during the task. It shows the current tool.
3. Steer during the task. The teammate processes the message.
4. Let a teammate report while the parent is idle. Verify that one notification starts a turn without user input. Pull the deliverable with `team_result`.
5. Let two teammates report while the parent is busy. Verify that no notification enters the conversation during that turn. When the turn ends, verify that one notification lists both teammates. Send a new prompt. Verify that no old notification appears again.
6. Press Esc while the parent is busy and a completion is pending. Verify that Esc finishes before the notification starts a turn. Repeat and run `/compact` or `/tree` immediately. Verify that the command finishes before the notification arrives.
7. Pull a result while the parent is busy and before its notification. Verify that it does not start a notification turn when the parent becomes idle. Read the result again and compare it with the first read.
8. Give a new task to an idle teammate. The teammate keeps its context.
9. Stop all teammates. A positive total remains as a cost-only line. A zero total clears the line.
10. Reload or resume the parent session. The recorded cost remains available. A notification pending in the old runtime does not start a turn.
11. Stop the parent. No orphan processes remain.
