# r2d2box v0.3.1

- Run OpenCode 2.6.1 or later with `r2d2box --agent opencode` or
  `AgentConfig(agent="opencode")`. The host preserves the OpenCode session ID
  so a conversation can resume after its proxy process exits.
- Consecutive Thinking events in the same turn now share one expandable
  block. This applies to live conversations and transcript replay.

## Install or upgrade

```bash
uvx r2d2box@0.3.1
uv tool upgrade r2d2box
uv add r2d2box==0.3.1
```

The installation includes agent-proxy 0.3.3 or newer. Install and configure
the CLI for your chosen agent separately. OpenCode uses
its configured model providers and billing by default. Pass
`--proxy-arg=--opencode-local-only` to use a configured loopback model.
