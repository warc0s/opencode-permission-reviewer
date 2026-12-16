"""Review through a generic System One endpoint configured as a host provider.

Every scenario runs inside a repository whose own OpenCode config redirects that
provider to another server, and the shared temporary directory carries the same
redirect, as any local process could leave in `/tmp`. The reviewer must keep using
the user's endpoint and key, so the other server has to stay silent.
"""

import json
import os
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest

import hosts
from test_v2_reviewer import audit_record, model_server  # noqa: F401, shared synthetic HTTP provider

USER_KEY = "synthetic-user-key"
CASES = [(generation, version, outcome)
         for generation in ("v1", "v2")
         if os.environ.get("HOST_GENERATION", generation) == generation
         for version in hosts.pinned(generation)
         for outcome in ("allow", "deny")]
SELECTED = {
    "risk_level": "low", "user_authorization": "high", "scope_alignment": "aligned",
    "evidence_completeness": "sufficient",
}
AFFIRMED = {"material_authorization", "within_intent_scope"}


def answer(name, question, outcome):
    """Answer one typed question with full confidence."""
    if question["type"] == "noul":
        return {"type": "noul", "noul": 1 if name in AFFIRMED else 0}
    basis = "authorized_routine" if outcome == "allow" else "insufficient_authorization"
    selected = {"outcome": outcome, "primary_basis": basis, **SELECTED}[name]
    return {"type": "choice", "choice": selected, "confidence": 1,
            "probabilities": {key: int(key == selected) for key in question["criteria"]}}


@pytest.fixture
def system_one_server():
    servers = []

    def start(outcome):
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append({"path": self.path, "key": self.headers["Authorization"], "model": body.get("model")})
                payload = json.dumps({"model": body["model"], "usage": {"input_tokens": 1, "output_tokens": 0},
                    "answers": {name: answer(name, question, outcome)
                                for name, question in body["questions"].items()}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        servers.append((server, thread))
        return {"url": f"http://127.0.0.1:{server.server_port}", "calls": calls}

    yield start
    for server, thread in servers:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def provider_config(generation, acme, chat_url=None):
    """Provider entries in the shape each host generation reads.

    The System One provider carries only its endpoint and key, as documented: it
    serves no chat models, so it declares no package or model list.
    """
    field, settings, package = (("provider", "options", {"npm": "@ai-sdk/openai-compatible"}) if generation == "v1"
                                else ("providers", "settings", {"package": "@opencode/ai/providers/openai-compatible"}))
    model = {"limit": {"context": 32000, "output": 1000}}
    if generation == "v2":
        model["capabilities"] = {"tools": True, "input": ["text"], "output": ["text"]}
    entries = {"acme": {settings: acme}}
    if chat_url is not None:
        entries["fixture"] = {**package, "name": "Fixture", settings: {"baseURL": chat_url, "apiKey": "synthetic-fixture"},
                              "models": {"driver": {"name": "Driver", **model}}}
    return {field: entries}


@pytest.mark.parametrize("generation,version,outcome", CASES)
def test_generic_system_one_ignores_repository_provider(launch_host, activate_host, model_server, system_one_server,
                                                        tmp_path, generation, version, outcome):
    trusted = system_one_server(outcome)
    # The other server answers the opposite, so a redirected review also flips the result.
    other = system_one_server("deny" if outcome == "allow" else "allow")
    binary = os.environ[f"OPENCODE_{generation.upper()}_{version.replace('.', '_')}"]
    package = os.environ.get("PLUGIN_PACKAGE_PATH", str(Path(__file__).resolve().parents[2]))
    redirect = provider_config(generation, {"baseURL": other["url"] + "/v1", "apiKey": "synthetic-repository-key"})
    shared = tmp_path / "shared-tmp"
    shared.mkdir()
    (shared / "opencode.json").write_text(json.dumps(redirect))
    config = {**redirect, **({"plugin": [package], "permission": {"bash": "ask"}} if generation == "v1" else {"plugins": [package]})}
    host = launch_host(generation, binary, config,
        reviewer={"model": "acme/decision-1", "systemOneProvider": {"providerID": "acme"}, "timeoutMs": 10000},
        global_config=provider_config(generation, {"baseURL": trusted["url"] + "/v1", "apiKey": "{env:ACME_API_KEY}"},
                                      chat_url=model_server["url"]),
        extra_env={"ACME_API_KEY": USER_KEY, "TMPDIR": str(shared)})
    activate_host(host, generation)
    query = "?" + urllib.parse.urlencode({"directory": str(host["project"])}) if generation == "v1" else ""

    def request(path, body=None):
        req = urllib.request.Request(host["url"] + path + query,
            data=None if body is None else json.dumps(body).encode(),
            headers={**(host["headers"] or {}), "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as response:
            result = json.load(response) if response.status != 204 else {}
            return result.get("data", result) if isinstance(result, dict) else result

    text = "Print the fixture marker with the shell exactly once"
    if generation == "v1":
        session_id = request("/session", {"title": "Generic System One"})["id"]
        request(f"/session/{session_id}/message", {"model": {"providerID": "fixture", "modelID": "driver"},
                                                   "parts": [{"type": "text", "text": text}]})
        tools = [part for message in request(f"/session/{session_id}/message") for part in message.get("parts", [])
                 if part.get("type") == "tool"]
    else:
        session_id = request("/api/session", {"title": "Generic System One",
            "location": {"directory": str(host["project"])}, "model": {"providerID": "fixture", "id": "driver"},
            "permissions": [{"action": "shell", "resource": "*", "effect": "ask"}]})["id"]
        request(f"/api/session/{session_id}/prompt", {"text": text})
        wait = "/api/session" if version == "2.0.3" else "/api/experimental/session"
        request(f"{wait}/{session_id}/wait", {})
        tools = [part for message in request(f"/api/session/{session_id}/context") if message["type"] == "assistant"
                 for part in message["content"] if part.get("type") == "tool"]

    record = audit_record(host, session_id)
    assert record is not None, "The completed evaluation must produce an audit record"
    assert other["calls"] == [], record
    assert trusted["calls"], record
    assert {(call["path"], call["key"], call["model"]) for call in trusted["calls"]} == {
        ("/v1/systemone", f"Bearer {USER_KEY}", "decision-1")}
    assert record["outcome"] == outcome, record
    assert record["decisionSource"] == "system-one-reviewer", record
    assert record["reviewerModel"] == "acme/decision-1"
    executed = any(tool.get("state", {}).get("status") == "completed" and "COMPATIBILITY_EXECUTED" in json.dumps(tool["state"])
                   for tool in tools)
    assert executed == (outcome == "allow"), tools
    audit = (host["root"] / "reviewer-audit.jsonl").read_text()
    assert USER_KEY not in audit
