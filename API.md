# r2d2box API

Reference for an application embedding r2d2box. It covers the Python API, the
JavaScript API, the WebSocket messages between them, and what an app with its
own agent chat has to replace to migrate onto this one.

Where something here reads as arbitrary, the module docstring for it carries
the reasoning — most of this library's rules exist because an earlier
implementation got them wrong.

**Contents:** [Install](#install) · [Standalone server](#standalone-server) · [Quick start](#quick-start) ·
[Python API](#python-api) · [Structured questions](#structured-questions) · [JavaScript API](#javascript-api) ·
[WebSocket protocol](#websocket-protocol) · [Session REST](#session-rest) ·
[Failure behavior](#failure-behavior) · [Migrating an existing app](#migrating-an-existing-app)

---

## Install

Install from PyPI using uv or pip:

```bash
uv add r2d2box                    # library in a uv project
python -m pip install r2d2box     # library in another Python environment
uvx r2d2box                      # standalone server
uv tool install r2d2box          # persistent standalone command
```

Python 3.11 or newer is required. r2d2box installs
[`thinkeryzu-agent-proxy>=0.3.3`](https://pypi.org/project/thinkeryzu-agent-proxy/),
Uvicorn and WebSocket support automatically. At spawn, the default proxy is
resolved from the current Python environment's scripts directory before PATH,
so uv tool installations work without activating their environment.
`AgentConfig(proxy_bin=...)` overrides that selection.

Install and sign in to an agent CLI separately:

| Needs | Why |
|---|---|
| `claude` on `$PATH`, Claude Code 2.1.316 or newer | the default agent |
| or `codex` on `$PATH`, signed in with ChatGPT | selected with `AgentConfig(agent="codex")` |

For Claude, agent-proxy defaults to `--autocompact 1m` to prevent the optional
context-window dialog from blocking queued prompts. An explicit `--autocompact`
in `AgentConfig.extra_args` overrides that default. The default test suite
uses stand-ins and does not need an agent CLI.

The browser half ships **inside** the Python package and is served by the router
you mount. There is no build step, no copy step, and nothing is fetched from a
CDN at runtime — `marked` and DOMPurify are vendored beside the box.

A WebSocket-capable server is also required. r2d2box installs `uvicorn` and
`websockets` for its standalone server; embedded hosts can use those too.

## Standalone server

Run `r2d2box` (or `python -m r2d2box`) to serve sessions at
<http://127.0.0.1:8790/> without writing a host application. The page supplies
topic and session controls, while the same router below serves REST and
WebSocket access under `/chat`. See the [CLI guide](README.md#standalone-session-server)
for launch options, persistence, agent requirements and permission policy.

## Quick start

The server side is one object and one `include_router`:

```python
from pathlib import Path

from fastapi import FastAPI
from r2d2box import AgentConfig, FileTranscriptStore, R2D2Box

def agent_config(topic: str, session: str) -> AgentConfig:
    return AgentConfig(append_system_prompt=f"You are helping with {topic}.")

box = R2D2Box(agent_config, store=FileTranscriptStore(Path.home() / ".myapp/chat"))

app = FastAPI(lifespan=box.lifespan)
app.include_router(box.router, prefix="/chat")
```

That prefix now carries three things:

| Path | What |
|---|---|
| `/chat/ws` | the WebSocket the box talks to |
| `/chat/sessions/…` | session REST, for your own furniture |
| `/chat/static/…` | the box, its stylesheet, and the two vendored scripts |

The page side is four files and one `mount`:

```html
<link rel="stylesheet" href="/chat/static/r2d2box.css">
<div id="chat"></div>
<script src="/chat/static/vendor/marked.min.js"></script>
<script src="/chat/static/vendor/purify.min.js"></script>
<script src="/chat/static/r2d2box.js"></script>
<script>
  const box = R2D2Box.mount(document.getElementById('chat'), {
    endpoint: '/chat', topic: 'bug-1992198', session: 's1',
  });
</script>
```

`demo/app.py` and `demo/index.html` are a complete host application built this
way, in about 100 lines. Run it with:

```bash
python -m uvicorn demo.app:app --port 8790
```

### Topics and sessions

A **topic** is your key string for the thing being talked about. Under it sit
**sessions**, each one conversation with one agent-proxy process behind it. You
decide what a topic means; r2d2box only uses it to scope session names and
transcripts.

| An app that | A topic is | Sessions under it |
|---|---|---|
| assists on one bug at a time | one bug (`bug-1992198`) | the conversations held about that bug |
| sits beside a document viewer | one project | the entries in its session picker |

Every client attached to the same `(topic, session)` sees the same stream. Two
browser tabs on one conversation are two views of it, not two conversations —
and a turn started in either blocks the composer in both.

---

## Python API

### `R2D2Box`

```python
R2D2Box(
    agent_config,           # or host=<a prebuilt AgentHost>
    *,
    build_prompt=None,
    opening_prompt=None,
    on_activity=None,
    store=None,
    idle_timeout_s=1200,
    pending_evict_cap_s=14400,
    task_evict_cap_s=14400,
    endless_evict_cap_s=None,
    sweep_interval_s=60,
    static_dir=None,
    client_queue_limit=512,
)
```

| Parameter | Default | Purpose |
|---|---|---|
| `agent_config` | required | callback returning the `AgentConfig` for one session |
| `host` | — | a prebuilt `AgentHost` instead of `agent_config`; exactly one of the two |
| `build_prompt` | identity | callback turning typed text plus context into the real prompt |
| `opening_prompt` | none | callback giving a *new* conversation its first turn |
| `on_activity` | none | callback told when a session starts working and when it stops |
| `store` | `MemoryTranscriptStore()` | where finished turns go |
| `idle_timeout_s` | 1200 | stop the agent behind a session idle this long |
| `pending_evict_cap_s` | 14400 | stop it even with a turn in flight past this |
| `task_evict_cap_s` | 14400 | the same cap for a background task that is meant to end |
| `endless_evict_cap_s` | none | the same cap for a monitor; `None` means never stop one |
| `sweep_interval_s` | 60 | how often the idle sweep runs |
| `static_dir` | the packaged one | serve a modified front-end instead |
| `client_queue_limit` | 512 | messages one client may fall behind by before it is dropped |

Four members matter to a host:

| Member | Does |
|---|---|
| `box.router` | what you `include_router`, under any prefix or none |
| `box.host` | the `AgentHost`, for driving agents outside a request |
| `box.lifespan` | `FastAPI(lifespan=box.lifespan)` — sweeper up, host closed |
| `await box.aclose()` | stop every session and every agent-proxy; safe twice |

Wire the lifespan, or call `aclose` from whatever shutdown hook you already
have. Nothing else terminates the agent-proxy processes.

### The three callbacks that shape a turn

These three decide what the agent is and what it is asked. The fourth,
`on_activity`, runs the other way and is [below](#knowing-when-a-session-is-working).

All may be sync or async — return a coroutine and it is awaited, so a callback
that queries a database does not have to block the event loop.

**`agent_config(topic, session) -> AgentConfig`** is called at every spawn, not
once at mount. That includes the respawn after an idle eviction or a crash, so
a system prompt built from live data is never stale:

```python
async def agent_config(topic: str, session: str) -> AgentConfig:
    bug_id = int(topic.removeprefix("bug-"))
    return AgentConfig(
        cwd=Path("/home/dev/project"),
        append_system_prompt=await summarize_bug(bug_id),
        allowed_tools=["mcp__notes__worklog_append", "mcp__notes__item_metadata"],
        mcp_config={"mcpServers": {"notes": {
            "command": sys.executable,
            "args": ["-m", "myapp.mcp_server", "--bug-id", str(bug_id)],
        }}},
    )
```

**`build_prompt(topic, session, text, context) -> str`** turns what the person
typed into what the agent is asked. `context` is the arbitrary JSON the box
attached with `setContext`:

```python
def build_prompt(topic, session, text, context):
    if not context:
        return text
    return f"The reader has selected this from {context['file']}:\n\n{context['selectedText']}\n\n{text}"
```

The transcript records `text`, not the assembled prompt — what is shown is what
was asked. A hook that raises fails the submit rather than sending the bare
text, because half a prompt gets a confident answer to a question nobody asked.
Returning anything but a non-empty string is a `ValueError`.

**`opening_prompt(topic, session) -> str | None`** is called once for a session
that is new, and never for one that is resuming. Its result becomes that
conversation's first turn:

```python
async def opening_prompt(topic: str, session: str) -> str | None:
    if not topic.startswith("bug-"):
        return None                      # this conversation starts empty
    return f"Here is the bug you are helping with:\n\n{await summarize(topic)}"
```

Three things about it are worth knowing:

- It covers every path that creates a session — your own code, the REST
  endpoint, and the chat box attaching with no session named. That last one is
  the case you cannot get in front of yourself, because you never learn the
  session exists.
- It runs in the background, so attaching does not wait out a process spawn. A
  question typed the instant the panel appears queues *behind* the opening turn
  rather than racing ahead of it.
- It does not go through `build_prompt`. The opening is your own words, not a
  person's question.

### Knowing when a session is working

Nothing else on the server side tells you a conversation is busy. The turn's
messages go to the attached browsers and to the transcript; if your application
wants to show a busy light on a list of conversations, throttle something while
an agent is running, or write "in progress" to a row of its own, it needs the
same fact.

There are two ways to ask, and they answer the same question:

**`on_activity(topic, session, active)`** is called once each time a session
crosses between working and idle — never twice for the same state, and never at
all for a session that stays quiet. It may be sync or async.

```python
async def on_activity(topic: str, session: str, active: bool) -> None:
    await db.execute(
        "UPDATE conversations SET working = ? WHERE topic = ? AND session = ?",
        (active, topic, session),
    )

box = R2D2Box(agent_config, on_activity=on_activity)
```

**`session.active`** is the same value read rather than pushed, for an
application that would rather ask at a moment of its own choosing:

```python
busy = [s.name for s in box.host.live_sessions("bug-1992198") if s.active]
```

A session is **working** when any of four things is true:

| Working because | From | Until |
|---|---|---|
| a submit is in flight | the moment `submit` is called | agent-proxy acknowledges it, or it fails |
| a turn has started and not ended | its `ack` | its `turn_end` |
| a background task is running | `task_start` | `task_end` |
| a question awaits an answer or delivery | `input_request` | `input_resolved` or process exit |

A background task is any of agent-proxy's kinds — a `run_in_background` shell
command, a monitor, or a subagent — and all three count.

The first is why the signal goes up before there is a turn to point at:
assembling the prompt and spawning a process are the slow part of a submit, and
a signal that waited for the ack would show nothing during the seconds a reader
is most likely to be watching. The third is why this is broader than
`turn_active` — a background task outliving its turn frees the composer but is
still work.

A live agent-proxy process is **not** working, and neither is an attached
browser. A conversation nobody has spoken to in an hour is idle however many
tabs are open on it.

Three things about the callback are worth knowing before you write one:

- **It is level-triggered, not a log of edges.** What you are told is true at
  the moment you are told it. A session that goes busy and idle again while
  your callback is still running collapses to nothing rather than arriving
  backwards.
- **A callback that raises costs its own notification and nothing else.** The
  failure is logged and the conversation carries on — your status hook cannot
  end a turn.
- **It is awaited, so a slow one delays that session's own message stream** —
  the same way a slow `build_prompt` delays its submit. It does not hold the
  session lock, so attaching, `status` and every other session are unaffected.
- **Do not drive the session from inside it.** Reading state is fine; calling
  `submit`, `close` or `stop_process` waits on a lock the notification is
  holding.

The signal is the server's alone. Nothing about it goes on the wire, and a
browser learns the same thing from `turn_active` and `task_ids`.

### `AgentConfig`

Every field is optional. A default-constructed `AgentConfig` runs
`agent-proxy --user-input`, with permission bypass enabled.

| Field | Becomes |
|---|---|
| `cwd` | the subprocess working directory |
| `append_system_prompt` | `--append-system-prompt` |
| `allowed_tools` | `--allowedTools` |
| `mcp_config` | `--mcp-config`, with the dict serialized to JSON |
| `extra_args` | appended verbatim |
| `proxy_bin` | the binary to run; defaults to the installed dependency, then `agent-proxy` on `$PATH` |
| `bypass_permissions` | defaults to true; false adds `--no-bypass-permissions`. `--user-input` is always sent |
| `agent` | `--agent`, first: `"claude"` or `"codex"`. `None`, the default, passes no flag and runs claude |

There is no `resume` field. The session owns the agent's session id and adds
`--resume` itself, ahead of `extra_args`. Putting a session flag in
`extra_args` — `--resume`, `--session-id`, `-r`, `--continue`, `-c`,
`--fork-session`, or their `=` forms — raises `ValueError` at spawn rather than
silently running the wrong conversation.

Agent-proxy supplies permission bypass by default. Set `bypass_permissions=False`
to request native checks and approvals. Questions are always enabled by r2d2box.
Do not pass `--agent` in `extra_args` either; it raises `ValueError`, because
the session records which agent its id belongs to.

#### Running codex

`AgentConfig(agent="codex")` runs `agent-proxy --agent codex`, which drives
`codex app-server`. The stream is the same one, so nothing above `AgentConfig`
changes: the box, the router, the transcripts and idle eviction all work as
they do for claude. What a host has to know is what codex will not take:

| Field or argument | Under codex |
|---|---|
| `append_system_prompt` | the thread's developer instructions |
| `allowed_tools`, `mcp_config` | **`ValueError` from `build_argv`**: codex has no per-session equivalent of either |
| `extra_args`: `--model`, `--sandbox`, `-c key=value` | accepted. `-c` is codex's config override here, where under claude it is `--continue` and is refused |
| `extra_args`: anything else | refused by agent-proxy at startup, which `submit` reports as a `ProxyStartError` |

The session id is a codex thread id, and `session.agent` says which agent the
id in `session.agent_session_id` belongs to. If `agent_config` returns a
different agent for a session than the one it was started under, the next
spawn starts a new conversation rather than hand one agent's id to the other.
The transcript is kept and stays on screen; the new agent just does not
remember it.

What the reader sees differs in the details agent-proxy reports differently
(its API.md, § The codex agent). Tool calls are named by codex's item types —
`commandExecution`, `fileChange`, `mcpToolCall`, `webSearch` — and the box
summarizes each by its command, its files, `server.tool` or its query. Codex
keeps no list of background commands, so the `background` and `monitor`
counts stay at 0. A turn codex reports as failed carries codex's reason in
`turn_end.error`, which the box shows.

#### Running OpenCode

`AgentConfig(agent="opencode")` selects OpenCode 2.6.1 or later. OpenCode uses
its configured providers and billing by default. For a loopback model, use
`extra_args=["--opencode-local-only", "--model", "llama3.1:8b"]`. You can also
set the local model name with `AGENTPROXY_OPENCODE_MODEL`. Use
`bypass_permissions=False` to relay native approval requests.
Configure tool rules, MCP servers, and system instructions in OpenCode's own
project configuration. `build_argv` rejects `allowed_tools`, `mcp_config`,
and `append_system_prompt` for OpenCode. The live host keeps the backend name
with the OpenCode session ID when the proxy process is stopped or evicted.

### Structured questions

Questions are always enabled for the selected backend: every launch passes
`--user-input`. There is no `AgentConfig.user_input` field or demo question toggle.
The former `AgentConfig(user_input=True)` setting should be removed from callers.
Questions are supported by the installed `thinkeryzu-agent-proxy>=0.3.3` dependency.
Claude requires Claude Code **2.1.316 or newer**. Codex input support is
validated upstream on 0.163.0.

The shipped box shows active requests in normal flow inside the conversation.
Forms, operation details and action buttons scroll with the messages. There
is no floating prompt panel, separate height cap or sticky action row. Long
text and paths wrap within the host width. Each question keeps its header,
text, option labels and descriptions. Radio buttons allow one
choice, checkboxes allow several, and text is offered only when permitted.
Secret text uses a password field. Nothing is preselected. **Submit answers**
sends the whole batch; **Dismiss** returns no selection. Neither creates a new
user turn. While a request awaits delivery, controls are disabled in every tab.

Reloading or reconnecting restores live forms from `input_requests` in
`attached` and `status`. Transcript events never restore actionable historical
forms. A question may remain live after its turn ends; resolution does not
reopen that turn. A waiting question counts as `Session.active` and is exempt
from idle eviction until the proxy resolves it. The proxy enforces the deadline,
24 hours by default, configurable with `AGENTPROXY_INPUT_TIMEOUT_S` in the host
process's environment. The request carries its actual `expires_at` timestamp.

For custom clients, send either:

```json
{"type":"answer","request":"<request.id>","answers":{"q-1":{"choices":["o-2"]}}}
{"type":"answer","request":"<request.id>","answers":{"q-1":{"text":"Another answer"}}}
{"type":"answer","request":"<request.id>","dismiss":true}
```

Use the ids delivered by r2d2box, including every question in one batch. Option
ids are scoped to their question. Requests are given opaque ids that cannot
answer a new process's question after a restart. Invalid, duplicate or stale
answers return a connection-scoped `error` with `request` and no `seq`.
Agent-proxy validates the batch before any partial answer is delivered.

An `input_answering` broadcast with `request` means acceptance for delivery;
`input_resolved` with `request` and `reason` means the form has closed. Reasons
are `answered`, `dismissed`, `expired`, `cancelled`, `backend_closed` and `error`.
Wait for resolution rather than treating acceptance as completed delivery.
`input_request.request` contains `id`, `blocking`, `expires_at`, `questions`
and any backend metadata. Each question has `id`, `header`, `question`,
`options` (`id`, `label`, `description`), `multi_select`, `allow_text` and `secret`.
Snapshot entries add the localized `turn` and `state` (`pending` or `answering`).

The library does not add answer contents to transcripts or broadcasts. The
proxy's own diagnostic logging and ordinary backend tool-result messages retain
their upstream behavior; secret input masking is a display feature.

### Permission approvals

`AgentConfig(bypass_permissions=True)` is the default and keeps agent-proxy's
existing permission bypass. Set `bypass_permissions=False` to pass
`--no-bypass-permissions` before host arguments, including on resume. This
is supported by the installed proxy dependency. It does not change saved agent
settings, and does not require a different question setting.

Claude uses native permission checks (manual mode unless a non-bypass mode is
explicitly supplied). Codex uses `workspace-write`, on-request approvals and
the user reviewer; an explicit `read-only` sandbox is preserved. The proxy
rejects flags that conflict with restricted operation. Already-permitted
operations need not ask for approval.

Permission requests are ordinary `input_request` messages with
`request.kind: "permission"` and a `request.permission` object. The box labels
them **Permission requested**, displays the complete operation metadata as
plain text (commands, paths, changes, requested access and working directory),
and renders the supplied choices. Do not assume Allow is offered. The reader
selects a choice and clicks **Submit decision**, or clicks **Deny request** to
dismiss. No option is preselected and reconnect never grants approval.

The existing batched `answer` command, request ids, shared answering state,
expiry and `input_resolved` lifecycle are used unchanged. Dismissal, expiry,
cancellation and disconnect of the proxy's input transport deny pending
permission requests. A browser disconnect merely detaches that tab and the
request stays available to other tabs and reconnects. Each operation needs its
own decision; no saved rule or session grant is created. An `answered`
resolution confirms delivery of either Allow or Deny, not successful execution.
Unsupported native approval variants are rejected explicitly by agent-proxy.

### Transcript stores

`store=` takes anything implementing `TranscriptStore`. Two ship:

| Store | Keeps | Use for |
|---|---|---|
| `MemoryTranscriptStore()` | a dict, lost on restart | tests, and a host that wants nothing on disk |
| `FileTranscriptStore(root)` | one JSON-lines file per session, one directory per topic | everything else |

`FileTranscriptStore` slugs both keys into the path, so a topic may be any
string — `Bug 1992198: crash on resize` included — without deciding where the
file lands or how far up the tree it goes. Two processes sharing a root append
to the same files without coordinating.

The interface is four async methods:

```python
class TranscriptStore(ABC):
    async def append_turn(self, topic: str, session: str, turn: Turn) -> None: ...
    async def read_turns(self, topic: str, session: str) -> list[Turn]: ...
    async def list_sessions(self, topic: str) -> list[SessionInfo]: ...
    async def clear(self, topic: str, session: str) -> None: ...
```

A store holds *completed* turns; the turn in flight lives in the session until
its `turn_end`. Reading a session that was never written is an empty list, not
an error. A `Turn` carries `id`, `kind`, `user` (the text typed, or `None` for a
turn nobody submitted), `by_host` (the text is your application's own words —
an opening prompt — rather than a person's question), `events`, `started_at`,
`ended_at` and `outcome`; its `to_dict()` is exactly what the `attached` message
sends.

`list_sessions` returns a `SessionInfo` per session: `session`, `last_active`,
`turns` and `preview`, as `GET /sessions/{topic}` passes them on. The last two
have defaults, so a store of your own may return the first two alone and list
every conversation as empty and unlabelled. `preview_of(turns)` is the shipped
stores' own helper, exported so yours can produce the same string.

If your session picker needs more than that — titles, tags — keep that metadata
yourself alongside the store rather than subclassing one; r2d2box does not model
it.

### Below the router

`box.host` is an `AgentHost`, usable with no HTTP at all — a cron job, a CLI, a
test:

```python
session = await box.host.session("bug-1992198", "s1")
await session.attach(my_subscriber)      # anything with `async def send(message)`
turn_id = await session.submit("why does it crash?")
```

`AgentHost`:

| Member | Does |
|---|---|
| `await session(topic, name)` | the live session, created if this is the first ask |
| `await create_session(topic)` | a new session with a name nothing else is using |
| `await list_sessions(topic)` | `SessionInfo` for every session, stored or live, newest first |
| `await close_session(topic, name, clear=False)` | stop its agent and drop it; `clear` discards the transcript too |
| `live_sessions(topic=None)` | the sessions being held, process or not |
| `await evict_idle()` | run one idle sweep by hand; returns how many were evicted |
| `start_sweeper(interval_s)` / `await stop_sweeper()` | the sweep loop |
| `await close()` | stop everything; also `async with` |
| `.store` | the store it was given |

`Session`:

| Member | Does |
|---|---|
| `await submit(text, context=None)` | assemble the prompt, spawn if needed, return the turn id |
| `input_requests` | complete live question forms, copied on read |
| `await answer(request, answers=None, *, dismiss=False)` | answer or dismiss a live request; returns on acceptance and raises `ValueError` on rejection |
| `await cancel(turn_id)` | take that turn back — withdrawn if queued, interrupted if running; returns once agent-proxy has taken the request, and `turn_end` says what came of it |
| `await attach(subscriber)` / `await detach(subscriber)` | subscribe and unsubscribe |
| `await snapshot()` / `await status()` | the `attached` and `status` payloads |
| `await report_error(text)` | broadcast a session-wide error of your own |
| `active` | whether this session has any work in flight |
| `agent_session_id`, `agent` | the id a respawn resumes, and the agent (`"claude"` or `"codex"`) that minted it; both `None` until the first process starts |
| `turn_active`, `pending_turns`, `submits_in_flight`, `open_turns`, `process_alive`, `subscriber_count` | live state, derived rather than latched |
| `task_ids`, `tasks`, `has_endless_work` | outstanding background work; `tasks` maps each id to agent-proxy's kind |
| `await stop_process()` / `await close()` / `await clear()` | evict the agent / end the session / discard the transcript |

Two properties of `submit` shape everything above it. It returns when
agent-proxy **acknowledges** the prompt — before the turn has been typed and
long before it has run — so a turn id in hand means the turn will happen, not
that it has. And the turn's messages arrive on the subscriber stream like
everything else, never as a return value.

A `Subscriber` is anything with `async def send(message)`. Its `send` is awaited
**under the session lock**, so an implementation must queue rather than wait on
its peer: a subscriber that blocks holds up the read pump for every other client
on that session. Raising from `send` unsubscribes you.

`submit` raises `SubmitRejected` if agent-proxy refused the prompt,
`ConnectionError` if the process died or never answered within 30s,
`ProxyStartError` if no process could be started, and whatever `build_prompt`
raised, unchanged.

### Idle eviction

A session idle past `idle_timeout_s` has its agent-proxy stopped. The session
itself survives — it keeps the agent's session id — so the next `submit` spawns
a replacement with `--resume` and continues the conversation. Nobody attached
sees anything but a `process_exited`.

**A session with work outstanding is spared.** The idle clock only moves when
agent-proxy says something, and work that has gone quiet says nothing — a turn
keeps running with nobody listening, and a background task is silent from
`task_start` until `task_end`. Evicting either kills it: the task is a child of
the agent process, so a build stopped this way never reports, and the turn
agent-proxy would have woken to tell you about it never happens.

How long a session is spared depends on what it is waiting for:

| Outstanding | Spared until | Because |
|---|---|---|
| a turn, or a submit not yet acknowledged | `pending_evict_cap_s` | a `turn_end` that never arrives would otherwise make the session immortal |
| a shell command or a subagent | `task_evict_cap_s` | the same, for a `task_end` that never arrives |
| a monitor | `endless_evict_cap_s`, by default never | a monitor watches until something stops it, so there is no deadline it should be failing to meet |

A session holding several kinds is spared for the longest of them. A task kind
this version does not recognize — agent-proxy may add one — still spares its
session, under `task_evict_cap_s`: an unbounded exemption for something unknown
is the more expensive way to be wrong, since it would hold a process for the
life of the server.

Set `endless_evict_cap_s` if you would rather bound the process a long-lived
monitor holds. Nothing else has to change to get the old behavior back.

---

## JavaScript API

### Mounting

```js
const box = R2D2Box.mount(document.getElementById('chat'), {
  endpoint: '/chat',
  topic: 'bug-1992198',
  session: 's1',
});
```

The element becomes the box's root; anything already in it is cleared.

| Option | Default | Purpose |
|---|---|---|
| `endpoint` | `''` | the prefix the router was mounted under; the box appends `/ws` |
| `topic` | required | the conversation's key |
| `session` | none | leave it out to be given a new one, named in the `attached` event |
| `attach` | `true` | `false` builds the box without opening a socket |
| `describeContext` | a built-in | turns a context object into the badge's one-line label |
| `marked`, `DOMPurify`, `WebSocket` | the page's globals | overrides, for a test or an unusual host |

An absolute `ws://` or `wss://` `endpoint` is used as given, which is what a
cross-origin host passes. Otherwise the scheme and host come from the page.

### Methods

| Call | Does |
|---|---|
| `box.setContext(value)` | attach arbitrary JSON to the next submit, and show a badge for it |
| `box.cancel()` | what the Stop button does: ask the session to take back every open turn a person started |
| `box.on(type, handler)` / `box.off(type, handler)` | subscribe to a message type |
| `box.attach(topic, session)` | switch conversations in place; omit `session` for a new one |
| `box.destroy()` | close the socket, stop the timers, empty the element |

`setContext` is for the text a reader has selected in a document, and anything
else the next question needs as background. Whatever you pass reaches
`build_prompt` as its fourth argument, and is cleared once a submit carries
it:

```js
box.setContext({ file: 'DESIGN.md', startLine: 12, selectedText: '…' });
```

`destroy` touches only the browser. A turn in flight runs to completion
server-side and is waiting in the transcript for whoever attaches next.

### Events

`on` accepts any server→client message type, plus `connected` and
`disconnected`. Handlers get the message exactly as delivered — there is nothing
to unwrap:

```js
box.on('tool_result', (message) => {
  if (message.tool === 'mcp__notes__worklog_append' && !message.is_error) {
    refreshWorklog();                        // the host's own side of the tool
  }
});

box.on('attached', (message) => {
  history.replaceState(null, '', `?session=${message.session}`);
});
```

A handler that throws is logged to the console; the rest still run, and the box
keeps drawing.

### Theming

Links use the same light blue as user role names (`--r2d2-user-accent`,
default `#4fc1ff`), including visited links.

Every class the box emits is prefixed `r2d2-`, and every color, font and gap is
a custom property on `.r2d2-box`. Retheme by setting them on your own mount
element:

```css
#chat {
  --r2d2-bg: #ffffff;
  --r2d2-fg: #222222;
  --r2d2-surface: #f3f3f3;
  --r2d2-user-bg: #e8f0fe;
  --r2d2-font-size: 14px;
}
```

All twenty-two are declared in one block at the top of `static/r2d2box.css`:
six neutrals (`--r2d2-bg`, `--r2d2-fg`, `--r2d2-muted`, `--r2d2-border`,
`--r2d2-surface`, `--r2d2-sunken`), eleven accents for the user, agent,
background turn, thinking, tool, error and button states, and five for
typography and spacing (`--r2d2-font`, `--r2d2-mono`, `--r2d2-font-size`,
`--r2d2-gap`, `--r2d2-radius`).

There is no shadow root, so a page rule can reach inside the box. That is
deliberate: it is also what lets a DOM-driven UI test see the panel's internals.
The structure those tests can rely on:

| Selector | Is |
|---|---|
| `.r2d2-messages` | the scrolling list |
| `.r2d2-message[data-turn="…"]` | one turn's block; `.r2d2-message-user` for the question |
| `.r2d2-content` | the rendered prose |
| `.r2d2-tool` | one tool call, with `-running`, `-ok` or `-error` |
| `.r2d2-task` | one background task, with `-running`, `-ok` or `-error`; neither of the last two for a killed or stopped one |
| `.r2d2-thinking` | a collapsed thinking block |
| `.r2d2-fold` | the container older blocks fold into |
| `.r2d2-status` | the working indicator at the foot of the list |
| `.r2d2-input`, `.r2d2-send`, `.r2d2-stop` | the composer; the two buttons share one slot and the box sets `display` on both — Stop has it while there is a turn to stop, Send otherwise |
| `.r2d2-turn-cancelled` | a turn that ended because someone pressed Stop |

### Rendering, and what the box does not draw

Assistant text goes through `marked` then DOMPurify before it reaches
`innerHTML`. If either vendored script is missing the box shows the text
verbatim instead — unsanitized Markdown never reaches the DOM. That is the only
reason the two `<script>` tags are recommended rather than required.

The box draws the message list, the tool and thinking blocks, the status
indicator and the prompt input. It does **not** draw session pickers, close
buttons, titles or panel headers. Those differ too much between applications to
be worth standardizing, and each is one REST call plus one `box.attach` —
`demo/index.html` builds all of them in about forty lines.

Consecutive `thinking` events in the same turn appear in one expandable
Thinking block. Each fragment keeps its original whitespace. An intervening
conversation event starts a new block for the next `thinking` event. This
grouping applies both to live messages and to transcript replay.

A background task is drawn the moment it starts, and unlike a tool call it
starts **open**: its kind (`Shell command`, `Monitor`, `Subagent`, or the
generic label for one this box predates) and its command are what a reader
needs while it is still the reason the composer is blocked, not something
worth a click to find. Its `task_end` folds it and adds whatever output came
back — a `completed` task reads as a success, `failed` as an error, and
`killed` or `stopped` as neither, since a monitor being told to stop is not a
failure. The box finds a task by id wherever it was drawn, because a `task_end`
often carries no turn at all by the time it arrives.

**Stop** takes Send's place in the composer's one button slot whenever there is
a turn it could stop, and sends one `cancel` per open turn a person started — a prompt queued behind the running one would
otherwise start the moment it stopped. The click itself draws nothing. The
session broadcasts `turn_cancel` once agent-proxy has taken the request, and
that is what turns the indicator to "Stopping" in every tab, this one included;
the turn's own `turn_end` then frees the composer, and the turn is marked
cancelled rather than failed. A Stop the agent did not act on — one `Esc` on a
busy pty is occasionally missed — ends with the ordinary outcome, and the
button is back for another press. Background tasks are not stopped: `Esc`
does not reach them, and a task the cancelled turn launched runs to its
`task_end`.

**Which button the slot holds** is the one thing to know if you restyle the
composer. Stop is there only when pressing it would do something; in every
other state the slot holds Send, greyed out whenever the session is busy. So a
disabled Send, and no Stop, is what you see while a background task runs with no
turn behind it, while an unowned turn the agent started is running, and between
a Stop being pressed and the turn actually ending — the indicator beneath says
"Working" or "Stopping". The two buttons are separate elements with separate
handlers, sized to match so the slot does not change width when they swap; a
click that lands mid-swap reaches whichever one is there and does that one's
job.

---

## WebSocket protocol

Only relevant if you are writing your own renderer. The shipped box speaks all
of this already.

One connection per box, at `{prefix}/ws`, attached to at most one session at a
time.

### Client → server

| Type | Payload | Answered by |
|---|---|---|
| `attach` | `topic`, optional `session` | `attached`. With no `session`, one is created and named in the answer |
| `submit` | `text`, optional `context` | nothing directly — the turn arrives as broadcasts |
| `answer` | `request` and `answers`, or `dismiss: true` | `input_answering`, then `input_resolved`; see [Structured questions](#structured-questions) |
| `cancel` | `turn` | nothing directly — `turn_cancel` is broadcast once the request is taken, and the turn's `turn_end` says what came of it |
| `status_query` | — | `status` |
| `detach` | — | `detached` |

A second `attach` switches sessions in place. Anything else — a frame that is
not a JSON object, an unknown type, a `submit` before any `attach` — comes back
as a connection-scoped `error` rather than being dropped, because a silent drop
reads as a hung server from the browser.

`cancel` names a turn by the id every message of it carries. A queued turn is
withdrawn and ends at once; a running one gets one `Esc`, and ends when the
agent is seen to stop — which can take seconds while a tool is aborted. Only a
person's turn can be cancelled, and only while it is open: an unowned turn, a
turn that has ended, or one whose process has since exited is refused with a
connection-scoped `error`, and nothing is sent to the agent. A cancel affects
the turn it names and nothing else — turns queued behind it still run, and
background tasks are untouched.

### Server → client

Every message carries `topic` and `session`. Messages sent to every attached
client also carry `seq`; messages aimed at one connection carry
`scope: "connection"` and no `seq`.

| Type | Source | Meaning |
|---|---|---|
| `attached` | r2d2box | the transcript plus current state, in one message |
| `status` | r2d2box | turn in flight, outstanding tasks, process alive |
| `detached` | r2d2box | the `detach` is done |
| `turn_prompt` | r2d2box | what was asked, and the turn id answering it |
| `turn_cancel` | r2d2box | a `cancel` for this turn was taken; the turn is stopping, and its `turn_end` is still to come |
| `text`, `thinking`, `tool_use`, `tool_result` | agent-proxy | turn content |
| `turn_start`, `turn_end` | agent-proxy | turn boundaries, with `turn.kind` |
| `input_request`, `input_resolved` | agent-proxy | question lifecycle; request ids are localized by r2d2box |
| `input_answering` | r2d2box | answer accepted for delivery; carries `request`, without answer contents |
| `task_start`, `task_end` | agent-proxy | background task lifecycle, with `task.kind` |
| `error` | either | a session failure, or — with `scope: "connection"` — this client's command refused |
| `process_exited` | r2d2box | the agent-proxy behind this session is gone |
| `session_closed` | r2d2box | this conversation is over; the last message a session sends |

Forwarded messages preserve agent-proxy's vocabulary, with an envelope added —
see agent-proxy's own `API.md § Message types` for their fields. Some
fields cannot survive as they are. `ref` is r2d2box's internal correlation
token and is dropped. The sequence and turn id are numbered per process, and a session
outlives its process, so both are renumbered for the conversation and the
proxy's own value is kept beside the new one:

| agent-proxy's field | becomes | its own value is kept as |
|---|---|---|
| `seq` | the session's broadcast number | `proxy_seq` |
| `turn.id` | the session's turn id | `proxy_turn_id` |

So a turn id is yours to group by: it identifies one turn for the whole life of
the conversation, and is never handed out again after that turn ends — not
after an idle eviction, an agent that died, or a server restart, all of which
put a fresh agent-proxy behind a session that is numbering from `t-1` again.
Use `proxy_turn_id` only to match a turn against the agent's own log lines.

`ack` and `ready` are not forwarded at all, and neither is the `error` that
answers a refused `cancel` — that goes back to the one client that asked.

`turn_end.outcome` is agent-proxy's: `success`, `error`, or `cancelled` when a
`cancel` took effect. A cancelled turn's `basis` is `marker:interrupted` (the
agent had produced something and was interrupted), `cancel:restored` (it had
produced nothing and handed the prompt back), or `cancel:withdrawn` (it was
still queued). A turn r2d2box ended itself, because its process exited, has
`basis` and `outcome` both `error`.

An `attached` message looks like this:

```json
{"type": "attached", "topic": "bug-1992198", "session": "s1", "seq": 41,
 "turns": [{"id": "t-3", "kind": "user", "user": "why does it crash?",
            "events": [{"type": "turn_start", "…": "…"}],
            "started_at": 1755300000.0, "ended_at": 1755300012.0, "outcome": "ok"}],
 "turn_active": true, "process_alive": true, "input_requests": [],
 "task_ids": ["bash_3", "mon_1"],
 "tasks": [{"id": "bash_3", "kind": "shell"}, {"id": "mon_1", "kind": "monitor"}],
 "outstanding": {"user": 1, "unowned": 0, "background": 1, "monitor": 1, "agent": 0}}
```

`tasks` and `task_ids` hold the same tasks; `tasks` adds agent-proxy's kind for
each. `input_requests` carries the complete live question forms and is empty
when none are pending. `outstanding.input`, when enabled, overlaps the turn
count and is not an additional turn. `outstanding` is agent-proxy's own count
vector, forwarded as it arrives.
**do not hard-code its keys.** They are agent-proxy's to add to and are
complete, so `any(outstanding.values())` answers "is anything running" even
for a count added after you wrote this. Between a process exiting and its replacement's first message the counts
are the last ones seen, zeroed; a session that has never run a process reports
`{}`.

### Four rules a renderer has to get right

**A message with no `seq` is about this connection, not the conversation.** It
carries `scope: "connection"` and is how a refused command comes back. Show it
and forget it — recording it would put one tab's complaint into a transcript
every tab shares.

**`seq` counts broadcasts only, and is gapless.** `attached` and `status` carry
the last broadcast number rather than consuming one, so the next message after
an `attached` with `seq: 41` is `42`. A real gap means a lost message — and so
does a `status` whose `seq` is ahead of what you have read. Both are repaired by
re-attaching, not by patching: the `attached` that answers replaces the screen,
which is correct only because the transcript is authoritative. Do not merge it.
`seq` restarts at 1 if a `Session` object is rebuilt for the same
`(topic, session)`, so every `attached` is also a reset point.

**The composer's disabled state belongs to the session, not the tab.**
`turn_active` and the task set arrive from `attached` and `status`; replace your
own with them, never accumulate. A turn another tab started disables this tab's
input, and a background task that finished while the socket was down cannot
leave it stuck.

Block on a task only if it is going to end. A shell command and a subagent will;
a **monitor** watches until something stops it, so a renderer that waits for one
disables its input for the rest of the conversation. That is what `tasks` gives
you the kind for, and what the shipped box does with it.

**The question is a broadcast too.** `turn_prompt` carries what was asked to
every attached client, so draw nothing locally when you submit. A "helpful"
local render doubles every question the moment the broadcast arrives. The same
goes for Stop: `turn_cancel` is the session telling every tab the turn is
stopping, so a renderer marks the turn from that and not from its own click —
and a turn is open from its `turn_prompt`, not its `turn_start`, so a Stop
before the turn has started is a withdrawal rather than a no-op.

### One turn, across two tabs

<svg viewBox="0 0 800 400" style="max-width:100%;height:auto" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Tab A submits; the session broadcasts turn_prompt, turn_start, text and turn_end to both tab A and tab B; the finished turn is appended to the store.">
<defs>
<marker id="ap-tip" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
<path d="M 0 0 L 10 5 L 0 10 z" fill="#334155"/>
</marker>
</defs>
<rect x="0" y="0" width="800" height="400" fill="#ffffff"/>
<text x="60" y="28" font-family="sans-serif" font-size="12" font-weight="bold" fill="#334155" text-anchor="middle">tab A</text>
<text x="300" y="28" font-family="sans-serif" font-size="12" font-weight="bold" fill="#334155" text-anchor="middle">session</text>
<text x="540" y="28" font-family="sans-serif" font-size="12" font-weight="bold" fill="#334155" text-anchor="middle">agent-proxy</text>
<text x="720" y="28" font-family="sans-serif" font-size="12" font-weight="bold" fill="#334155" text-anchor="middle">tab B</text>
<line x1="60" y1="38" x2="60" y2="380" stroke="#94a3b8" stroke-width="1.5"/>
<line x1="300" y1="38" x2="300" y2="380" stroke="#94a3b8" stroke-width="1.5"/>
<line x1="540" y1="38" x2="540" y2="380" stroke="#94a3b8" stroke-width="1.5"/>
<line x1="720" y1="38" x2="720" y2="380" stroke="#94a3b8" stroke-width="1.5"/>
<line x1="60" y1="62" x2="296" y2="62" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<text x="178" y="56" font-family="sans-serif" font-size="11" fill="#1e3a8a" text-anchor="middle">submit "why does it crash?"</text>
<line x1="300" y1="94" x2="536" y2="94" stroke="#16a34a" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<text x="418" y="88" font-family="sans-serif" font-size="11" fill="#14532d" text-anchor="middle">the assembled prompt, with a ref</text>
<line x1="540" y1="126" x2="304" y2="126" stroke="#16a34a" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<text x="422" y="120" font-family="sans-serif" font-size="11" fill="#14532d" text-anchor="middle">ack — that ref is turn t-4</text>
<text x="300" y="152" font-family="sans-serif" font-size="10" fill="#64748b" text-anchor="middle">ack is not forwarded; the ref is internal</text>
<rect x="20" y="168" width="740" height="146" rx="5" fill="#f8fafc" stroke="#60a5fa" stroke-width="1.5" stroke-dasharray="5 3"/>
<text x="390" y="186" font-family="sans-serif" font-size="11" font-weight="bold" fill="#1e3a8a" text-anchor="middle">broadcast to every attached client, seq gapless</text>
<line x1="296" y1="212" x2="64" y2="212" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<line x1="304" y1="212" x2="716" y2="212" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<text x="180" y="206" font-family="sans-serif" font-size="11" fill="#1e3a8a" text-anchor="middle">turn_prompt (seq 42)</text>
<line x1="296" y1="244" x2="64" y2="244" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<line x1="304" y1="244" x2="716" y2="244" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<text x="180" y="238" font-family="sans-serif" font-size="11" fill="#1e3a8a" text-anchor="middle">turn_start (43)</text>
<line x1="296" y1="276" x2="64" y2="276" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<line x1="304" y1="276" x2="716" y2="276" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<text x="180" y="270" font-family="sans-serif" font-size="11" fill="#1e3a8a" text-anchor="middle">text, tool_use, tool_result (44-46)</text>
<line x1="296" y1="304" x2="64" y2="304" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<line x1="304" y1="304" x2="716" y2="304" stroke="#2563eb" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<text x="180" y="298" font-family="sans-serif" font-size="11" fill="#1e3a8a" text-anchor="middle">turn_end (47)</text>
<line x1="300" y1="340" x2="300" y2="366" stroke="#334155" stroke-width="1.5" marker-end="url(#ap-tip)"/>
<text x="312" y="360" font-family="sans-serif" font-size="11" fill="#334155">the finished turn goes to the store, prompt and events together</text>
</svg>

Both tabs draw the same conversation from the same messages. Tab A draws
nothing of its own: it cleared its input on submit and waited for
`turn_prompt` like everyone else.

---

## Session REST

For your own furniture, mounted under the same prefix:

| Method | Path | Returns |
|---|---|---|
| `GET` | `/sessions/{topic}` | `{"topic": …, "sessions": [{"session": …, "last_active": …, "turns": …, "preview": …}]}`, newest first |
| `POST` | `/sessions/{topic}` | `{"topic": …, "session": …}`, 201; no process starts until a submit |
| `DELETE` | `/sessions/{topic}/{session}` | `{"topic": …, "session": …, "existed": bool}` |

A `GET` gives you what a session picker needs without reading any transcripts:

| Field | Is |
|---|---|
| `last_active` | epoch seconds |
| `turns` | how many exchanges the conversation holds — turns, not the messages inside them |
| `preview` | the first thing a **person** asked, on one line and cut to 120 characters, or `null` for a conversation nobody has spoken in yet |

A turn your application submitted itself — an `opening_prompt`, or any
`Session.submit(..., assemble=False)` — is never the preview. It is your words
rather than a person's, and it would otherwise label every conversation with the
same line. Transcripts written before r2d2box recorded this distinction preview
their opening turn.

The listing covers both halves of a topic and combines them per session: a
conversation whose transcript is on disk but whose process was evicted, and one
created a moment ago whose first turn is still running. `turns` counts the
stored turns plus the running ones, and a session with nothing stored yet
previews from the turn in flight.

**What it costs.** `FileTranscriptStore` opens every transcript under the topic
to count its turns, since one turn is one line. It never parses past the
preview, so the cost is I/O rather than JSON. A topic holding many long
conversations pays for its listing; if that is your shape, back `list_sessions`
with a store that keeps the two numbers alongside the transcript.

`DELETE` ends a conversation for good — it stops the agent and clears the
transcript — and announces itself over the socket. Every attached client gets
`session_closed` before its subscription is dropped. The shipped box answers by
clearing itself and attaching to a fresh session under the same topic; to choose
the next conversation yourself, listen for `session_closed` and call `attach`
from the handler.

Both keys are path segments here. A host whose topic keys can contain a slash
should reach `AgentHost` directly instead — the WebSocket carries topics in a
JSON body and has no such limit.

---

## Failure behavior

What r2d2box does when things go wrong, so you know what not to build.

| Failure | What happens |
|---|---|
| A `tool_result` bigger than 16 MiB | one synthetic `error` message; the stream continues and the turn finishes |
| agent-proxy dies mid-turn | every open turn is stored with an error outcome, and `process_exited` is broadcast; the next submit respawns and resumes |
| A resume that fails | retried once against the same id, then a fresh conversation with a warning logged |
| The client disconnects mid-turn | the turn runs to completion and keeps appending to the transcript |
| A background task finishes with nobody connected | the server-side task set is updated anyway; the next `attached` reports it |
| A session idle past the timeout | its agent is stopped, the conversation is kept, the next submit resumes it |
| A client that stops reading | dropped after 512 queued messages, with one last message saying why |
| A socket that drops | the box reconnects on a 0.5s→10s backoff and re-attaches, and the transcript in `attached` covers what it missed |
| `marked` or DOMPurify missing | assistant text is shown verbatim; unsanitized HTML never reaches the DOM |
| `build_prompt` raises | the submit fails with that exception; no prompt is sent |
| A `cancel` the agent does not act on | the turn ends with its ordinary outcome and no `cancelled`; the request left no trace, and can be repeated |

Two of these are worth planning around. A dropped socket is currently
**silent** — the box fires a `disconnected` event but draws nothing, so a server
restart looks like a conversation that has gone quiet. Draw your own indicator
from `connected`/`disconnected` if that matters. And a client dropped for
falling behind gets a connection-scoped `error` with `fatal: true` before the
socket closes; reconnecting is the recovery, and the transcript makes it whole.

---

## Migrating an existing app

r2d2box was extracted from two applications that had each built this machinery
separately, so a migration is mostly deletion. What follows is the inventory,
grouped by the part of your app it touches. Not every row will apply — the two
originals differed on transport, on how many agents they ran, and on what they
did to a prompt before sending it.

### What goes, whatever your app looks like

| Delete | Replaced by |
|---|---|
| the agent-proxy subprocess manager (spawn, `ready`, 16 MiB limit, stderr drain, terminate-then-kill) | `AgentConfig` plus the mounted router |
| the `ref` → `ack.turn.id` correlation | `Session.submit`, which returns the turn id |
| the session registry and its resume logic | topics and sessions, with `--resume` handled inside |
| the transcript file handling and its replay | a `TranscriptStore` and the `attached` message |
| the chat renderer: Markdown, tool folding, thinking blocks, scroll anchoring, Enter/Shift+Enter | `R2D2Box.mount` |

You also gain three things a hand-rolled implementation rarely has: an opening
turn for a new conversation, a transcript that survives the host process, and
fan-out — two tabs on one conversation see one stream.

### Transport

| Today | After |
|---|---|
| SSE, one request per turn | the WebSocket at `{prefix}/ws` |
| a keepalive keeping a quiet SSE connection from being reaped | **delete it** — a WebSocket is not what a browser prunes for idleness |
| chat multiplexed onto a WebSocket you already have | a second socket, r2d2box's own; keep yours for everything else |
| a handshake answering chat and non-chat questions together | only the non-chat half stays yours |

SSE-per-turn is the one that forces the most change, and the reason is
structural rather than stylistic: it cannot deliver anything *between* turns,
which is exactly how unowned turns and background-task completions arrive. An
app on SSE is usually dropping both without having decided to.

### The agent registry

| Today | After |
|---|---|
| a registry keyed by whatever you are talking about | one topic key per thing; sessions under it are the library's |
| one agent for the whole app | one topic, with sessions for whatever your picker lists |
| a process per browser tab, each resuming the same conversation id | one session, fanned out — the tabs are views |
| displacing a second client and closing its socket | fan-out; a second tab is a view, not an error |
| terminate-on-idle while keeping the session id | the idle sweeper, which does exactly this |
| a 20-minute idle timeout and a cap for turns still running | `idle_timeout_s=1200`, `pending_evict_cap_s=14400` — the defaults |
| nothing sparing a session whose background work is still running | spared already, and a monitor indefinitely — see *Idle eviction* |

The third row is a silent bug worth checking for. Two tabs that each spawn a
process while resuming one conversation id will each write turns the other's
process never sees, and nothing surfaces the divergence.

### Configuration and prompts

| Today | After |
|---|---|
| a system prompt built per item from your own data | the same read, inside `agent_config` — and now re-read at every spawn |
| `--mcp-config` mounting your MCP server for one item | `AgentConfig.mcp_config`, built in the same callback |
| prepending selected text or other context to every prompt | `box.setContext(…)` plus `build_prompt` |
| a host-side effect after a particular tool succeeds | `box.on('tool_result', …)` |
| a server-side flag saying this conversation has an agent running | `on_activity`, or `session.active` |

### The front-end

| Today | After |
|---|---|
| `{role: …}` re-encoding of the message stream | forwarded messages, each naming the turn it belongs to — switch on `type` |
| a client-side set of outstanding background task ids | `tasks` from `attached` and `status`; **delete the client-side set** |
| `marked.parse()` output assigned straight to `innerHTML` | sanitized with DOMPurify first, always |
| your own session picker and close button | still yours, on `GET /sessions/{topic}` and `box.attach` — `demo/index.html` shows the shape |
| an idle inhibitor or similar held for the length of a turn | still yours — drive it from `box.on('turn_start')` and `box.on('turn_end')` |

### Storage

| Today | After |
|---|---|
| server-side JSON-lines transcripts | `FileTranscriptStore`, which is the same shape |
| one JSON file per session | `FileTranscriptStore`; keep picker titles and timestamps yourself |
| a close-session button posting to your own route | `DELETE /sessions/{topic}/{session}` |

### What your users will notice

Two changes are visible rather than internal. The panel takes r2d2box's
appearance — role-labelled blocks, folded tool history, a status indicator at
the foot of the list — so a migration is a visual change even where it is not a
behavioral one. And turns the agent starts on its own appear as "Background
task" blocks; an app that drained them silently starts showing them.

---

## See also

[README.md](README.md) is the shortest path to a running box, `demo/` is a
whole host application in about 100 lines, and the module docstrings carry the
reasoning for anything here that reads as arbitrary.

The one document outside this repository that matters is agent-proxy's own
`API.md`. It defines the message types r2d2box forwards, and is fixed input to
everything above.
