"""How a host describes an agent, and the agent-proxy argv that description becomes.

`AgentConfig` is what the host's `agent_config(topic, session)` callback
returns, and `build_argv` is the only place in r2d2box that knows how its
fields map onto agent-proxy's command line.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_PROXY_BIN = "agent-proxy"

# The inner agent agent-proxy runs when no `--agent` is given.
DEFAULT_AGENT = "claude"
CODEX_AGENT = "codex"
OPENCODE_AGENT = "opencode"

# Flags by which the caller would pick the conversation. The session layer owns
# that choice, so `build_argv` refuses them in `extra_args` rather than letting
# one silently win — see `_reject_session_flags`.
_SESSION_FLAGS = frozenset(
    {"--session-id", "--resume", "-r", "--continue", "-c", "--fork-session"}
)
_SESSION_FLAG_PREFIXES = ("--session-id=", "--resume=")

# Under codex, `-c` is codex's `-c key=value` config override rather than
# claude's short `--continue`, so it is a host's to pass.
_CODEX_SESSION_FLAGS = _SESSION_FLAGS - {"-c"}

# The flag that picks the inner agent. `AgentConfig.agent` owns it, for the same
# reason the session owns `--resume`: two places choosing would let the wrong
# one win, and the session records the agent next to its id.
_AGENT_FLAG = "--agent"


@dataclass(frozen=True)
class AgentConfig:
    """One agent's spawn-time configuration: everything the host chooses, and nothing else.

    Every field is optional, and every one maps to an agent-proxy argument or to
    the subprocess itself. A default-constructed `AgentConfig` is valid and runs
    `agent-proxy --user-input`, with permission bypass enabled by default.

    `agent` picks agent-proxy's inner agent, `"claude"`, `"codex"`, or `"opencode"`; `None`
    passes no `--agent` at all, which is claude. Codex takes no tool allowlist
    or MCP config. OpenCode also takes its system instructions from project
    configuration. `build_argv` rejects unsupported fields before spawn.

    Structured questions are always enabled with `--user-input`.
    `bypass_permissions=False` adds `--no-bypass-permissions`, restoring native
    checks and relaying approvals through the same choice interface. Both
    features are supplied by the installed thinkeryzu-agent-proxy dependency.

    There is deliberately no `resume` field. The agent's session id belongs to
    the session, which adds `--resume` itself; a host that writes one into
    `extra_args` gets a `ValueError` from `build_argv` instead of a conversation
    that is quietly the wrong one.
    """

    cwd: Path | None = None
    append_system_prompt: str | None = None
    allowed_tools: Sequence[str] = ()
    mcp_config: dict[str, Any] | None = None
    extra_args: Sequence[str] = ()
    proxy_bin: str | None = None
    agent: str | None = None
    bypass_permissions: bool = True


def agent_of(config: AgentConfig) -> str:
    """The inner agent `config` runs, naming the default rather than leaving it `None`."""
    return config.agent or DEFAULT_AGENT


def build_argv(config: AgentConfig, resume: str | None = None) -> list[str]:
    """The command line that runs one agent-proxy for `config`, resuming `resume` if given.

    `resume` is the agent's session id from a previous process's `ready`, and
    comes from the session rather than from `config`. Raises `ValueError` if
    `config.extra_args` carries a session-control flag or `--agent`, or if a
    configured backend cannot honor a requested field.

    Questions are always enabled. Permission bypass is agent-proxy's default;
    only an explicit opt-out is sent. The proxy owns backend-specific native
    permission policy and rejects conflicting host arguments.
    """
    codex = config.agent == CODEX_AGENT
    if config.agent in (CODEX_AGENT, OPENCODE_AGENT):
        unsupported = ("allowed_tools", "mcp_config")
        if config.agent == OPENCODE_AGENT:
            unsupported += ("append_system_prompt",)
        _reject_unsupported(config, unsupported)
    _reject_session_flags(
        config.extra_args, _CODEX_SESSION_FLAGS if codex else _SESSION_FLAGS
    )

    argv = [config.proxy_bin or DEFAULT_PROXY_BIN]
    if config.agent:
        argv += [_AGENT_FLAG, config.agent]
    argv += ["--user-input"]
    if not config.bypass_permissions:
        argv += ["--no-bypass-permissions"]
    if config.append_system_prompt:
        argv += ["--append-system-prompt", config.append_system_prompt]
    if config.allowed_tools:
        argv += ["--allowedTools", *config.allowed_tools]
    if config.mcp_config:
        # Serialized here, from a dict, so a host cannot hand us malformed JSON
        # that only fails once the subprocess is already running.
        argv += ["--mcp-config", json.dumps(config.mcp_config)]

    # `--resume` goes ahead of `extra_args`, never after it.
    #
    # agent-proxy stops parsing session flags at a `--` and treats the rest as
    # the inner claude's positional arguments. A host whose extra_args ends in
    # `--` would therefore turn an appended `--resume <id>` into prompt text,
    # and silently start a new conversation instead of continuing one.
    if resume:
        argv += ["--resume", resume]
    argv += list(config.extra_args)
    return argv


def _reject_unsupported(config: AgentConfig, fields: Sequence[str]) -> None:
    """Raise early for fields the selected backend cannot apply."""
    for name in fields:
        if getattr(config, name):
            raise ValueError(
                f"AgentConfig.{name} has no {config.agent} equivalent; leave it empty "
                f"for an agent={config.agent!r} config"
            )


def _reject_session_flags(extra_args: Sequence[str], session_flags: frozenset[str]) -> None:
    """Raise `ValueError` if `extra_args` tries to pick the conversation or the agent.

    agent-proxy resolves session flags left to right and lets the last one win,
    so a `--resume` in `extra_args` would override the session's own — and
    r2d2box would go on recording turns against an id the agent is not running.
    The failure is invisible at spawn and shows up later as a conversation that
    lost its history, which is worth refusing outright. `--agent` is refused for
    the same reason: the session records which agent its id belongs to.
    """
    for arg in extra_args:
        if arg == _AGENT_FLAG or arg.startswith(_AGENT_FLAG + "="):
            raise ValueError(
                "AgentConfig.extra_args must not carry --agent; set AgentConfig.agent"
            )
        if arg in session_flags or arg.startswith(_SESSION_FLAG_PREFIXES):
            raise ValueError(
                f"AgentConfig.extra_args must not carry the session flag {arg!r}; "
                "r2d2box owns the agent's session id and passes --resume itself"
            )
