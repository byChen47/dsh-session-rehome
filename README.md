# dsh-session-rehome

Move one DeepSeek Harness conversation **into another workspace, in place**: history, title, archive
state and the **session id** all stay the same. Nothing is copied and no new conversation is created.

Entry point: the **…** menu on a conversation row in the sidebar → **Move to another workspace…** →
pick a target → move.

> DSH has no single API to move a conversation between workspaces. This plugin performs the real
> relocation — move the log, rewrite the header `cwd`, switch the workspace accounting, and retarget
> the saved environment the conversation follows. See [How it works](#how-it-works).

中文说明见 [README.zh.md](README.zh.md) · one-line install: `dsh plugin --profile <profile> add dsh-session-rehome`

## Install

```bash
dsh plugin --profile <profile> add dsh-session-rehome
```

In DSH Desktop you can also use **Plugins → Add plugin** and enter `dsh-session-rehome` (or this
repo's local path).

Restart DSH once afterwards — the host half is a Node module and is not loaded until then — then
refresh the page so the menu item appears.

## Use

1. Hover a conversation in the sidebar and click **…**;
2. Click **Move to another workspace…** — the dialog lists only the *other* workspaces;
3. Pick one and confirm. The sidebar updates and the conversation appears under the target;
4. Open it and keep chatting: its `cwd`, file-sandbox root and tool working directory are now the
   new folder, and the conversation follows the target workspace's saved environment (0.4).

If you moved the conversation that is currently open on screen, **refresh the page once** before
opening it again — the browser still holds the old copy.

## Bringing the files along

A conversation's work usually lands in the workspace folder, not in its log. When you pick a target
workspace the dialog also asks the Host **which files that conversation changed**, and offers three
choices:

- **Move them** (default) — copy each file into the target workspace, then delete the original;
- **Copy them** — leave the originals where they are;
- **Session only** — do not touch any file.

The list has two sources, merged:

1. **The conversation's own log** (primary, durable) — every `write` / `edit`-style tool call records its
   target path, and every file the conversation *delivered* (`present`) is recorded by name. That covers
   a conversation from last week as well as one from a minute ago, even after a restart — including files
   a shell script produced, as long as the conversation delivered them.
2. **DSH's per-turn change record** (`ctx.workspaceChanges`, supplementary) — git working-tree snapshots
   around each turn plus whole-file captures, which also catch files a shell command changed.

Neither list is guessed at. The one gap is files a shell command created that the conversation never
delivered: they appear only through source 2, which lives in memory and therefore covers only turns
since DSH last started.

Rules, all enforced on the Host:

| Situation | Result |
|---|---|
| The file is outside the old workspace (absolute path, `..`, or a symlink pointing elsewhere) | skipped |
| The file no longer exists | skipped |
| The same relative path already exists in the target | **skipped — a target file is never overwritten** |
| Not a regular file (directory, symlink) | skipped |
| Larger than 32 MiB, or beyond 200 files / 256 MiB total | skipped |
| The session move fails | files are left untouched (the session moves first) |

Every skip is reported with a reason, and the copy mode keeps the source until its copy is durable.

After the files move, the plugin also does two things to the conversation itself:

- **rewrites the paths recorded inside the conversation** — but only for the files that actually moved or
  were copied, so a skipped file keeps its old (still true) path;
- **switches the session's working directory** through the supported `workspace-root/change` event (0.4;
  older builds called it `working-directory/change`), so later work lands in the new folder instead of
  the old one. Only an already-running agent has a directory to switch; a conversation that is merely
  open picks the new one up when it is next materialized;
- **retargets the saved environment** a 0.4 conversation follows: an existing `environment/change` event
  is rewritten to the target workspace's `defaultEnvironmentId`, and a live session receives a new
  event through `session.append()`. A conversation that has never recorded an environment is left
  alone — DSH records the target workspace's default environment when it starts its next turn.

The conversation on screen still holds its in-memory copy of the old history: **reopen it** (or refresh
the page) to see the rewritten paths. The next turn's tool calls already use the new directory.

## What it refuses

Each of these returns a stable error code and touches no bytes:

| Situation | Code |
|---|---|
| The conversation is mid-turn (agent status `running`) | `session-running` |
| Never written to disk (no message sent yet) | `session-not-stored` |
| A subagent session (`origin: subagent` or `delegationDepth > 0`) | `subagent-session` |
| The same id appears in more than one project directory | `duplicate-log` |
| The session directory holds several generations, or unknown extra files | `multiple-generations` / `session-dir-has-extras` |
| The target workspace directory does not exist | `workspace-missing` |
| Buffered writes could not be flushed | `flush-failed` |

**A conversation that is mid-turn is refused rather than moved.** That turn can append at any
moment, and relocating the directory inside that window makes it write to a path that no longer
exists. This is the central trade-off against plugins that move running conversations.

## How it works

DSH 0.4 separates three different things:

- a workspace's **main directory** lives in its default environment
  (`environments[defaultEnvironmentId].resources[0].path`); the workspace record has no `path`;
- workspace **membership is explicit accounting** in `workspace.sessionIds`, changed through
  `attachSession()` / `detachSession()` — it no longer follows header `cwd`;
- the **conversation log's directory** is still derived from `header.cwd` (`projectKey`), and the
  session records the **environment it follows** as `environment/change`.

A relocation therefore does all of these:

1. move the log from `<sessions root>/<projectKey(old cwd)>/<session id>/` to
   `<sessions root>/<projectKey(new cwd)>/<session id>/`;
2. rewrite the header `cwd` in the first frame — **only that frame is re-compressed; every event
   frame after it stays byte-for-byte identical**;
3. rewrite recorded file paths and any `environment/change` event (the event's other fields and
   unrelated frames stay byte-identical), and append the target environment to a live session;
4. `attachSession` on the target workspace and `detachSession` on the source;
5. update a live agent's working directory through `ctx.workingDirectory.set(agent, path)`.

If the session is currently resident (`ctx.sessions` has it, or it holds an open write handle), the
in-memory `header.cwd` and the write handle's header are updated too, so later writes land in the new
place.

These orderings cannot be swapped:

- **Drain and flush the write handle before moving files.** In 0.4 a live session's appended events are
  routed into `handle.buffered` with a short batch timer; `handle.flush()` only materializes the
  header and does **not** drain that buffer. The plugin calls `handle.drainLive()` first, then moves
  the log and flushes again at the end so the new environment/working-directory events land in the
  new file.
- **Detach before attaching.** Otherwise the id is accounted by both workspaces at once and
  `validateStoredState` throws `accounted by both` on the next start — **the whole app fails to boot**.
- **Rewrite the stored log before appending live events.** Raw log rewriting does not change event
  counts; code then appends `environment/change` and `workspace-root/change` as new events. Cold
  sessions (no live Session/agent) only get their stored log rewritten; their projections read the
  new header and environment on next open.
- **Re-index headers after rewriting cwd.** The workspace registry's header cache is rebuilt with
  `replaceHeaderIndex(listStoredHeaders())` so listings and later membership operations see the new
  header. (0.4's `attachSession` itself no longer validates cwd.)
- **Use the Peer the WebServer already admitted.** The routes are registered with `auth: 'required'`;
  in 0.4 the handler receives the authenticated Peer as its third argument and checks
  `principal.kind === 'owner'`. Do **not** call `ctx.connection.admit(request)` again: that reaches the
  associated `connection:authentication` service and throws unless the caller injects it, which turned
  every route into a 500. The same applies to all three endpoints.

### Publishing is a three-step rename, not a single `rename`

1. write the new log into the target directory as `<generation>.relocate-tmp` — not a canonical
   generation name, so the backend cannot see it yet;
2. rename the source log to `<generation>.relocate-old`;
3. rename the temp file to its canonical name, then delete the old one and remove the empty directory.

That guarantees **there are never two canonical-name logs at the same time** (the backend aborts the
entire listing when it finds one id in two project directories).

### If a move is interrupted

Should the process die between steps 2 and 3, both files still exist:

- new data: `<target dir>/session.v4.jsonl.zstd.relocate-tmp`
- old data: `<source dir>/session.v4.jsonl.zstd.relocate-old`

Renaming each back to `session.v4.jsonl.zstd` recovers it. The plugin log records both paths.

## Log and endpoints

Plugin log: `$DSH_HOME/logs/session-rehome.log` (default `~/.dsh/logs/session-rehome.log`) — one line
per event: client-bundle state at mount, source/target paths and byte counts per move, the error code
of every refusal.

Same-origin, owner only. Failures are always `{"ok": false, "code": "...", "message": "..."}`.

| Endpoint | Method | Body | Result |
|---|---|---|---|
| `/session-rehome/workspaces` | GET | — | `{ ok, workspaces: [{ id, title, path, environmentId, sessionIds }] }` (`path` is the main directory of the default environment) |
| `/session-rehome/move` | POST | `{ sessionId, workspaceId, files?: "none" \| "copy" \| "move" }` | `{ ok, sessionId, from, to, workspace, storage, memory, files, ... }` |
| `/session-rehome/file-plan` | POST | `{ sessionId, workspaceId }` | `{ ok, available, files, skipped, totalBytes, reason? }` — preview only |

## Tests

```bash
npm test    # rehome + files + environment + move
```

116 assertions across four suites, all against synthetic data — no real session or workspace is
touched:

- `rehome.test.mjs` (27): frame structure, byte preservation, the header's closed key set and key
  order, the `projectKey(cwd)` ↔ directory-name invariant, and every refusal condition;
- `files.test.mjs` (30): path containment (`..`, absolute, symlink), missing files, **no overwrite**
  of an existing target file, `copy` keeps the source, `move` deletes only after a durable copy,
  nested target directories, directories skipped;
- `environment.test.mjs` (32): resolving a 0.4 workspace directory from its default environment,
  rewriting only `environment/change` events, preserving unrelated frames/fields and byte identity
  when nothing changes, plus route admission from the WebServer-provided Peer without a second
  `connection.admit` call;
- `move.test.mjs` (27): the full `moveSession` orchestration against real temporary logs and a fake
  Host — log relocation, ownership swap, environment rewrite/append, `drainLive` ordering, the
  attach-only branch, and refusing a target with no resolvable directory.

## Known limits

- **A conversation that is mid-turn cannot be moved** — wait for it to finish.
- **Shell-only side effects are the blind spot.** A file a shell command created *and* the conversation
  never delivered is listed only through the in-memory record, i.e. for turns since DSH last started.
  Delivering it (`present`) is what makes it durable.
- A session belongs to exactly one workspace; that is DSH's model, not the plugin's choice.
- It uses a few package-private entry points (`sessionPersistence.tracker.writers`,
  `workspaceRegistry.headers`, `replaceHeaderIndex`, the write handle's `header`/`drainLive`). Each is
  feature-detected: when it is missing the plugin degrades or aborts instead of half-finishing.
  These may change between DSH rc releases.
- **Verified against DSH 0.4.0-rc.2** (Windows / Node 24.22.3). This release targets the v3 workspace
  domain and `environment/change`; `engines.dsh` is `^0.4.0-rc.2`.
- Requires Node `^24.22.3 || >=26.13.1` (the DSH 0.4 requirement) for built-in zstd.

## Related plugins

Two mature implementations already exist; pick by need:

- [`dsh-session-relocate`](https://www.npmjs.com/package/dsh-session-relocate) — also moves
  **running** conversations, plus drag-and-drop, batch moves and subagent cascades. The most complete.
- [`dsh-move-to-workspace`](https://www.npmjs.com/package/dsh-move-to-workspace) — copies the
  transcript into a new session and archives the original (**the session id changes**).

`dsh-session-rehome` is deliberately the minimal one: a real move, same session id, running
conversations refused, small enough to audit line by line.

## License

MIT
