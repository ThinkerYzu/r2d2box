"""Exercise a real OpenCode session through the shared host and transcript store."""

import os
import shutil
import subprocess

import pytest

from r2d2box import AgentConfig, AgentHost, FileTranscriptStore
from test_live_codex import run_turn

pytestmark = pytest.mark.live


async def test_opencode_chat_and_resume(tmp_path):
    if os.environ.get("R2D2BOX_RUN_LIVE") != "1":
        pytest.skip("set R2D2BOX_RUN_LIVE=1 to test an OpenCode chat")
    if not os.environ.get("AGENTPROXY_OPENCODE_MODEL"):
        pytest.skip("set AGENTPROXY_OPENCODE_MODEL to a local model")
    proxy = os.environ.get("R2D2BOX_TEST_PROXY_BIN", "agent-proxy")
    opencode = os.environ.get("AGENTPROXY_OPENCODE_BIN", "opencode")
    if not shutil.which(proxy) or not shutil.which(opencode):
        pytest.skip("requires agent-proxy and OpenCode")
    usage = subprocess.run([proxy, "--help"], capture_output=True, text=True, timeout=10)
    if "opencode" not in usage.stdout:
        pytest.skip("agent-proxy predates the OpenCode backend")

    work = tmp_path / "work"
    work.mkdir()
    store = FileTranscriptStore(tmp_path / "transcripts")

    def config(topic, name):
        return AgentConfig(
            agent="opencode",
            cwd=work,
            proxy_bin=proxy,
            bypass_permissions=False,
            extra_args=["--opencode-local-only"],
        )

    host = AgentHost(config, store=store)
    try:
        session = await host.session("live-opencode", "s1")
        await run_turn(session, "Reply PONG and stop. Do not run tools.")
        assert session.agent == "opencode"
        session_id = session.agent_session_id
        assert session_id
        await session.stop_process()
        assert not session.process_alive
        await run_turn(session, "Reply PONG again and stop. Do not run tools.")
        assert session.agent_session_id == session_id
        turns = (await session.snapshot())["turns"]
        assert [turn["outcome"] for turn in turns] == ["success", "success"]
        for turn in turns:
            reply = "".join(event.get("text", "") for event in turn["events"] if event["type"] == "text")
            assert "PONG" in reply.upper()
    finally:
        await host.close()
