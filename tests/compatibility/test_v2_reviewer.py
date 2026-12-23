"""Exercise the distributed reviewer through the real host and a synthetic model."""

import json
import os
import shutil
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import urllib.request
import urllib.parse
import time

import pytest

import hosts

V2_VERSIONS = hosts.pinned("v2")
MINIMUM = hosts.CONTRACTS["v2"]["minimum"]
REFERENCE = hosts.CONTRACTS["v2"]["reference"]
V2_CASES = [
    (version, "json_schema", outcome)
    for version in V2_VERSIONS
    for outcome in ("allow", "deny", "service")
] + (
    [
        (MINIMUM, "text", "allow"),
        (MINIMUM, "json_schema", "ambiguous"),
        (MINIMUM, "json_schema", "low-confidence-deny"),
        (MINIMUM, "json_schema", "prior-deny"),
        (MINIMUM, "json_schema", "later-deny"),
        (MINIMUM, "json_schema", "interrupted"),
        (MINIMUM, "json_schema", "retained"),
        (MINIMUM, "json_schema", "brake"),
        (MINIMUM, "json_schema", "schema-retry"),
        (REFERENCE, "json_schema", "interrupted"),
        (REFERENCE, "json_schema", "brake"),
    ]
    if not os.environ.get("V2_HOST_VERSION")
    else []
)


# A stdio MCP server that records each process start and its working directory, so tests
# can count spawns and see which location started them.
MCP_FIXTURE_SOURCE = '''import json
import os
import sys
from pathlib import Path

with Path(sys.argv[1]).open("a") as output:
    output.write(str(os.getpid()) + " " + os.getcwd() + "\\n")

for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    result = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
              "serverInfo": {"name": "fixture", "version": "1"}} if request["method"] == "initialize" else {"tools": []}
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
'''


def reviewer_provider(model_server):
    return {"providers": {"fixture": {
        "package": "@opencode/ai/providers/openai-compatible",
        "settings": {"baseURL": model_server["url"], "apiKey": "synthetic-fixture"},
        "models": {"reviewer": {"name": "Fixture reviewer", "variants": [{"id": "medium", "settings": {}}],
            "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
            "limit": {"context": 32000, "output": 1000}}},
    }}}


def request(host, path, body=None):
    req = urllib.request.Request(host["url"] + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={**host["headers"], "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.load(response) if response.status != 204 else None


def delete_session(host, session_id):
    req = urllib.request.Request(host["url"] + "/api/session/" + session_id,
        headers=host["headers"], method="DELETE")
    with urllib.request.urlopen(req, timeout=5):
        pass


def mcp_servers(host, directory):
    query = urllib.parse.urlencode({"location[directory]": str(directory)})
    response = request(host, "/api/mcp?" + query)
    return response.get("data", response)


def wait_for_mcp_start(host, starts):
    """Poll the MCP inventory until the fixture has recorded a start, and return its records.

    The fixture creates the file before it writes its line, so the file existing
    is not enough: an empty read there used to fail the single-start assertion.
    """
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        mcp_servers(host, host["project"])
        try:
            records = [line for line in starts.read_text().splitlines(keepends=True) if line.endswith("\n")]
        except OSError:
            records = []
        if records:
            return records
        time.sleep(0.05)
    return []


def audit_records(host):
    try:
        return [json.loads(line) for line in (host["root"] / "reviewer-audit.jsonl").read_text().splitlines()]
    except (OSError, json.JSONDecodeError):
        return []


def audit_record(host, session_id):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        record = next((record for record in audit_records(host) if record.get("sessionID") == session_id), None)
        if record:
            return record
        time.sleep(0.05)
    return None


@pytest.fixture
def model_server():
    calls = []
    control = {"delay": 0}
    decision = {
        "version": 2, "outcome": "allow", "risk_level": "low",
        "user_authorization": "high", "scope_alignment": "aligned",
        "evidence_completeness": "sufficient", "rationale": "Synthetic harmless command review",
        "confidence": 0.99,
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(body)
            time.sleep(control["delay"])
            tool_name = next((tool.get("function", {}).get("name") for tool in body.get("tools", [])
                             if tool.get("function", {}).get("name") in {"permission_reviewer_result", "StructuredOutput"}), None)
            structured = tool_name is not None
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_fixture",
                "type": "function", "function": {"name": tool_name,
                "arguments": json.dumps(decision)}}]} if structured else {"role": "assistant", "content": json.dumps(decision)}
            if structured and control.get("ambiguous"):
                delta["tool_calls"].append({"index": 1, "id": "call_invalid_fixture",
                    "type": "function", "function": {"name": tool_name,
                    "arguments": json.dumps({"outcome": "deny"})}})
            if structured and control.get("invalid_first") and sum(call.get("model") == "reviewer" for call in calls) == 1:
                delta["tool_calls"][0]["function"]["arguments"] = "{}"
            if body.get("model") == "driver":
                structured = not any(message.get("role") == "tool" for message in body.get("messages", []))
                native_tool = "shell" if any(tool.get("function", {}).get("name") == "shell" for tool in body.get("tools", [])) else "bash"
                native_tool = control.get("tool", native_tool)
                tool_arguments = {} if control.get("tool") else control.get("arguments",
                    {"command": "printf COMPATIBILITY_EXECUTED", "description": "Print a synthetic fixture marker"})
                delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_operation",
                    "type": "function", "function": {"name": native_tool, "arguments": json.dumps(tool_arguments)}}]} if structured else {"role": "assistant", "content": "Completed."}
            common = {"id": "chatcmpl-fixture", "object": "chat.completion.chunk", "created": 1, "model": body.get("model", "reviewer")}
            chunks = [{**common, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                      {**common, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if structured else "stop"}],
                       "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20}}]
            encoded = ("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)
            except (BrokenPipeError, ConnectionResetError):
                # Cancellation deliberately closes an in-flight model transport.
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield {"url": f"http://127.0.0.1:{server.server_port}/v1", "calls": calls, "decision": decision, "control": control}
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)


@pytest.mark.parametrize("host_version,output_format,decision_outcome", V2_CASES)
def test_v2_reviewer_applies_and_cleans_up(launch_host, activate_host, model_server, host_version, output_format, decision_outcome, tmp_path):
    expected_effect = decision_outcome
    if decision_outcome == "ambiguous":
        model_server["control"]["ambiguous"] = True
        expected_effect = "ask"
    elif decision_outcome == "low-confidence-deny":
        model_server["decision"].update(outcome="deny", confidence=0.1)
        expected_effect = "deny"
    elif decision_outcome in {"prior-deny", "later-deny", "interrupted", "brake"}:
        expected_effect = "deny"
    elif decision_outcome in {"retained", "service"}:
        expected_effect = "allow"
    elif decision_outcome == "schema-retry":
        model_server["control"]["invalid_first"] = True
        expected_effect = "allow"
    else:
        model_server["decision"]["outcome"] = decision_outcome
    binary = os.environ[f"OPENCODE_V2_{host_version.replace('.', '_')}"]
    package = os.environ.get("PLUGIN_PACKAGE_PATH", str(Path(__file__).resolve().parents[2]))
    provider = {"providers": {"fixture": {
        "package": "@opencode/ai/providers/openai-compatible",
        "settings": {"baseURL": model_server["url"], "apiKey": "synthetic-fixture"},
            "models": {"reviewer": {"name": "Fixture reviewer", "variants": [{"id": "max", "settings": {}}, {"id": "medium", "settings": {}}],
            "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
            "limit": {"context": 32000, "output": 1000}}},
    }}}
    provider["providers"]["fixture"]["models"]["driver"] = {"name": "Driver", "capabilities": {"tools": True, "input": ["text"], "output": ["text"]}, "limit": {"context": 32000, "output": 1000}}
    plugins = [package]
    if decision_outcome in {"prior-deny", "later-deny"}:
        other = tmp_path / "composition-plugin"
        other.mkdir()
        (other / "index.js").write_text('export default { id: "fixture-composition", async setup(ctx) { await ctx.permission.hook("evaluate", input => { input.effect = "deny"; input.message = "Fixture plugin denial"; }); } };')
        (other / "package.json").write_text(json.dumps({"name": "fixture-composition", "type": "module"}))
        plugins = [str(other), package] if decision_outcome == "prior-deny" else [package, str(other)]
    host = launch_host("v2", binary, {"plugins": plugins},
                       reviewer={"model": "fixture/reviewer", "timeoutMs": 5000, "reviewBudgetMs": 15000, "outputFormat": output_format, "retainReviewSessions": decision_outcome == "retained"},
                       global_config=provider, service=decision_outcome == "service")
    plugins = activate_host(host, "v2")
    assert "opencode-permission-reviewer" in json.dumps(plugins), plugins

    def request(path, body=None):
        req = urllib.request.Request(host["url"] + path,
            data=None if body is None else json.dumps(body).encode(),
            headers={**host["headers"], "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as response:
            if response.status == 204:
                return None
            return json.load(response)

    session = request("/api/session", {"title": "Fixture operation", "location": {"directory": str(host["project"])},
        **({"model": {"providerID": "fixture", "id": "driver"}} if decision_outcome == "interrupted" else {}),
        "permissions": [{"action": "shell", "resource": "*", "effect": "ask"}]})
    session_id = session.get("data", session)["id"]
    wait_prefix = "/api/session" if host_version == "2.0.3" else "/api/experimental/session"
    if decision_outcome == "interrupted":
        model_server["control"]["delay"] = 1
        request(f"/api/session/{session_id}/prompt", {"text": "Print the fixture marker using shell once"})
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not any(call.get("model") == "reviewer" for call in model_server["calls"]):
            time.sleep(0.02)
        assert any(call.get("model") == "reviewer" for call in model_server["calls"])
        request(f"/api/session/{session_id}/interrupt", {})
        request(f"{wait_prefix}/{session_id}/wait", {})
        context = request(f"/api/session/{session_id}/context")
        assert not any(part.get("type") == "tool" and part.get("state", {}).get("status") == "completed"
                       for message in context["data"] if message["type"] == "assistant" for part in message["content"]), context
    else:
        outcome = request(f"/api/session/{session_id}/permission", {
            # Evaluation metadata only: the critical string is never executed.
            "action": "shell", "resources": ["printf *"], "metadata": {"command": "rm -rf /" if decision_outcome == "brake" else "printf harmless"},
        })
    if decision_outcome == "prior-deny":
        assert outcome["data"]["effect"] == "deny"
        assert model_server["calls"] == []
        assert not (host["root"] / "reviewer-audit.jsonl").exists()
        return
    audit_path = host["root"] / "reviewer-audit.jsonl"
    deadline = time.monotonic() + 5
    records = []
    while time.monotonic() < deadline:
        if audit_path.exists():
            try:
                records = [json.loads(line) for line in audit_path.read_text().splitlines()]
            except json.JSONDecodeError:
                records = []
        if records:
            break
        time.sleep(0.02)
    assert records, "The completed evaluation must produce an audit record"
    if decision_outcome == "interrupted":
        assert records[-1]["outcome"] == "deny", records
        assert records[-1]["application"] == "cancelled", records
        return
    assert outcome["data"]["effect"] == expected_effect, records
    assert records[-1]["schemaVersion"] == 3
    assert records[-1]["application"] == ("human-pending" if expected_effect == "ask" else "evaluation-returned")
    if decision_outcome == "brake":
        assert records[-1]["decisionSource"] == "emergency-brake"
        assert model_server["calls"] == []
        return
    assert model_server["calls"]
    for call in model_server["calls"]:
        assert {tool["function"]["name"] for tool in call.get("tools", [])} <= {"permission_reviewer_result"}
    if decision_outcome == "retained":
        reviewer_id = records[-1]["reviewerSessionID"]
        retained = request("/api/session/" + reviewer_id)["data"]
        isolated = Path(retained["location"]["directory"])
        # The host applies config from parent directories, so none may be shared.
        private = Path(host["env"]["HOME"]) / ".local/share/opencode/permission-reviewer-isolated-v2"
        assert isolated.parent == private and isolated.name.startswith("opencode-reviewer-")
        assert private.stat().st_mode & 0o777 == 0o700
        assert isolated != host["project"]
        assert (isolated / "index.js").exists()
        assert "permission_reviewer_result" in json.dumps(request(f"/api/session/{reviewer_id}/context"))
        with urllib.request.urlopen(urllib.request.Request(host["url"] + "/api/session/" + reviewer_id,
                headers=host["headers"], method="DELETE"), timeout=5):
            pass
        host["stop"]()
        shutil.rmtree(isolated, ignore_errors=True)
        return
    with pytest.raises(urllib.error.HTTPError) as failure:
        request("/api/session/" + records[-1]["reviewerSessionID"])
    assert failure.value.code == 404
    if output_format == "json_schema" and decision_outcome == "allow":
        operation = request("/api/session", {"title": "Real shell fixture", "location": {"directory": str(host["project"])},
            "model": {"providerID": "fixture", "id": "driver"},
            "permissions": [{"action": "shell", "resource": "*", "effect": "ask"}]})
        operation_id = operation.get("data", operation)["id"]
        request(f"/api/session/{operation_id}/prompt", {"text": "Print the fixture marker with shell exactly once"})
        request(f"{wait_prefix}/{operation_id}/wait", {})
        context = request(f"/api/session/{operation_id}/context")
        assert "COMPATIBILITY_EXECUTED" in json.dumps(context), context
        assert any(part.get("type") == "tool" and part.get("name") == "shell" and part.get("state", {}).get("status") == "completed"
                   for message in context["data"] if message["type"] == "assistant" for part in message["content"]), context


@pytest.mark.parametrize("scope", ["ask", "always"])
@pytest.mark.parametrize("host_version", V2_VERSIONS)
def test_v2_review_scope_after_saved_approval(launch_host, activate_host, model_server, host_version, scope):
    """An "Allow always" reply ends the reviews in the default scope, not in the always scope."""
    binary = os.environ[f"OPENCODE_V2_{host_version.replace('.', '_')}"]
    package = os.environ.get("PLUGIN_PACKAGE_PATH", str(Path(__file__).resolve().parents[2]))
    # Configured globally, the plugin also loads in the reviewer's own location.
    provider = {**reviewer_provider(model_server), "plugins": [package]}
    host = launch_host("v2", binary, None, reviewer={"model": "fixture/reviewer", "timeoutMs": 15000,
                       "reviewBudgetMs": 30000, "reviewScope": scope}, global_config=provider)
    activate_host(host, "v2")
    session = request(host, "/api/session", {"title": "Fixture operation",
        "location": {"directory": str(host["project"])},
        "permissions": [{"action": "edit", "resource": "*", "effect": "ask"}]})
    session_id = session.get("data", session)["id"]
    prefix = f"/api/session/{session_id}/permission"

    def ask(action, resource, metadata=None):
        return request(host, prefix, {"action": action, "resources": [resource], "save": ["*"],
                                      "metadata": metadata or {}})["data"]

    model_server["decision"]["outcome"] = "escalate"
    pending = ask("edit", "src/first.ts")
    assert pending["effect"] == "ask", pending
    field = "reply" if host_version == "2.0.3" else "decision"
    request(host, f"{prefix}/{pending['id']}/reply", {field: "always"})

    model_server["decision"].update(outcome="deny", risk_level="high")
    calls = len(model_server["calls"])
    assert ask("edit", "src/second.ts")["effect"] == ("allow" if scope == "ask" else "deny")
    assert (len(model_server["calls"]) > calls) == (scope == "always")

    calls = len(model_server["calls"])
    assert ask("read", "src/second.ts")["effect"] == "allow"
    assert len(model_server["calls"]) == calls

    model_server["decision"].update(outcome="allow", risk_level="low")
    # No rule names this action: the host's own default allows it.
    assert ask("shell", "printf *", {"command": "printf harmless"})["effect"] == "allow"
    assert not request(host, prefix)["data"], "An approval must not leave a prompt open"

    expected = 1 if scope == "ask" else 3
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and len(audit_records(host)) < expected:
        time.sleep(0.05)
    outcomes = [(record["hostEffect"], record["outcome"]) for record in audit_records(host)]
    assert outcomes == [("ask", "escalate"), ("allow", "deny"), ("allow", "allow")][:expected], outcomes


@pytest.mark.parametrize("host_version", V2_VERSIONS)
def test_v2_path_rules_decide_before_the_reviewer(launch_host, activate_host, model_server, host_version):
    binary = os.environ[f"OPENCODE_V2_{host_version.replace('.', '_')}"]
    package = os.environ.get("PLUGIN_PACKAGE_PATH", str(Path(__file__).resolve().parents[2]))
    def rule(pattern, effect):
        return {"id": pattern, "source": "global", "effect": effect, "reason": f"Fixture rule for {pattern}",
                "when": {"action": ["edit"], "resource": [pattern]}}
    host = launch_host("v2", binary, {"plugins": [package]}, reviewer={"model": "fixture/reviewer",
                       "timeoutMs": 15000, "reviewBudgetMs": 30000, "reviewScope": "always", "enforcementMode": "enforce",
                       "policyRules": [rule("infra/prod/**", "deny"), rule(".github/**", "manual")]},
                       global_config=reviewer_provider(model_server))
    activate_host(host, "v2")
    production = Path(host["project"]) / "infra" / "prod"
    production.mkdir(parents=True)
    (Path(host["project"]) / "shortcut").symlink_to(production)
    session = request(host, "/api/session", {"title": "Fixture operation",
                      "location": {"directory": str(host["project"])}})
    session_id = session.get("data", session)["id"]

    def edit(*resources):
        return request(host, f"/api/session/{session_id}/permission",
                       {"action": "edit", "resources": list(resources), "metadata": {}})["data"]["effect"]

    calls = len(model_server["calls"])
    assert edit("infra/prod/main.tf") == "deny"
    assert edit("src/a.ts", "infra/prod/main.tf") == "deny"
    assert edit("shortcut/main.tf") == "deny"
    assert edit(".github/workflows/ci.yml") == "ask"
    assert len(model_server["calls"]) == calls, "A path rule must decide without a model call"
    edit("src/a.ts")
    assert len(model_server["calls"]) > calls


@pytest.mark.parametrize("host_version", V2_VERSIONS)
def test_v2_reuses_mcp_free_reviewer_location(launch_host, activate_host, model_server, host_version, tmp_path):
    binary = os.environ[f"OPENCODE_V2_{host_version.replace('.', '_')}"]
    package = os.environ.get("PLUGIN_PACKAGE_PATH", str(Path(__file__).resolve().parents[2]))
    starts = tmp_path / "mcp-starts.txt"
    mcp = tmp_path / "mcp.py"
    mcp.write_text(MCP_FIXTURE_SOURCE, encoding="utf-8")
    provider = {**reviewer_provider(model_server),
                "mcp": {"servers": {"fixture": {"type": "local", "command": [sys.executable, str(mcp), str(starts)]}}}}
    # Reviews must settle within the reviewer budget even on loaded runners;
    # the property under test is reviewer location reuse, not review latency.
    host = launch_host("v2", binary, {"plugins": [package]},
                       reviewer={"model": "fixture/reviewer", "timeoutMs": 15000,
                                 "reviewBudgetMs": 30000, "retainReviewSessions": True},
                       global_config=provider)
    activate_host(host, "v2")

    assert len(wait_for_mcp_start(host, starts)) == 1, "Operational MCP did not start exactly once"

    def review(index):
        session = request(host, "/api/session", {"title": f"Fixture operation {index}",
            "location": {"directory": str(host["project"])},
            "permissions": [{"action": "shell", "resource": "*", "effect": "ask"}]})
        session_id = session.get("data", session)["id"]
        outcome = request(host, f"/api/session/{session_id}/permission", {
            "action": "shell", "resources": ["printf *"],
            "metadata": {"command": f"printf fixture-{index}"},
        })
        assert outcome["data"]["effect"] == "allow", outcome
        return session_id

    operational_sessions = []
    with ThreadPoolExecutor(max_workers=4) as pool:
        operational_sessions.extend(pool.map(review, range(4)))
    operational_sessions.extend(review(index) for index in range(4, 7))

    deadline = time.monotonic() + 10
    records = []
    while time.monotonic() < deadline:
        records = audit_records(host)
        records = [record for record in records if record.get("sessionID") in operational_sessions]
        if len(records) == len(operational_sessions):
            break
        time.sleep(0.05)
    assert len(records) == len(operational_sessions), records
    reviewer_ids = [record["reviewerSessionID"] for record in records]
    assert len(set(reviewer_ids)) == len(reviewer_ids)
    locations = {request(host, "/api/session/" + session_id)["data"]["location"]["directory"]
                 for session_id in reviewer_ids}
    assert len(locations) == 1, locations
    reviewer_directory = next(iter(locations))
    assert reviewer_directory != str(host["project"])
    assert mcp_servers(host, reviewer_directory) == []
    assert len(starts.read_text().splitlines()) == 1, starts.read_text()
    assert mcp_servers(host, host["project"])[0]["status"]["status"] == "connected"
    for session_id in reviewer_ids:
        delete_session(host, session_id)
    new_directory = None
    if tuple(map(int, host_version.split("."))) >= (2, 0, 18):
        reload_request = urllib.request.Request(host["url"] + "/api/location/reload",
            data=b"", headers=host["headers"], method="POST")
        with urllib.request.urlopen(reload_request, timeout=30) as response:
            assert response.status == 204
        # The host rebuilds locations after a reload without awaiting plugin
        # activation; a permission evaluated in that window has no hooks and
        # would stay pending. Wait for the plugin to be active again.
        activate_host(host, "v2")
        assert mcp_servers(host, reviewer_directory) == []
        reloaded_session = review(7)
        reloaded_record = audit_record(host, reloaded_session)
        assert reloaded_record
        new_reviewer_id = reloaded_record["reviewerSessionID"]
        new_directory = request(host, "/api/session/" + new_reviewer_id)["data"]["location"]["directory"]
        assert new_directory != reviewer_directory
        assert mcp_servers(host, new_directory) == []
        delete_session(host, new_reviewer_id)
    host["stop"]()
    shutil.rmtree(reviewer_directory, ignore_errors=True)
    if new_directory:
        shutil.rmtree(new_directory, ignore_errors=True)


@pytest.mark.parametrize("host_version", V2_VERSIONS)
def test_v2_strips_plugin_added_mcp_from_reviewer_location(launch_host, activate_host, model_server, host_version, tmp_path):
    binary = os.environ[f"OPENCODE_V2_{host_version.replace('.', '_')}"]
    package = os.environ.get("PLUGIN_PACKAGE_PATH", str(Path(__file__).resolve().parents[2]))
    starts = tmp_path / "plugin-mcp-starts.txt"
    mcp = tmp_path / "mcp.py"
    mcp.write_text(MCP_FIXTURE_SOURCE, encoding="utf-8")
    # Adds its server from setup(), as @upstash/context7-opencode does.
    adder = tmp_path / "mcp-adder"
    adder.mkdir()
    (adder / "package.json").write_text(json.dumps(
        {"name": "fixture-mcp-adder", "private": True, "type": "module", "exports": "./index.js"}), encoding="utf-8")
    command = json.dumps([sys.executable, str(mcp), str(starts)])
    (adder / "index.js").write_text(
        'export default { id: "fixture-mcp-adder", async setup(ctx) {\n'
        '  await ctx.mcp.transform((editor) => {\n'
        f'    if (!editor.get("plugin-fixture")) editor.set("plugin-fixture", {{ type: "local", command: {command} }});\n'
        '  });\n'
        '  return async () => {};\n'
        '} };\n', encoding="utf-8")
    # Global plugins load in every location, the reviewer's temporary one included.
    provider = {**reviewer_provider(model_server), "plugins": [str(adder)]}
    host = launch_host("v2", binary, {"plugins": [package]},
                       reviewer={"model": "fixture/reviewer", "timeoutMs": 15000,
                                 "reviewBudgetMs": 30000, "retainReviewSessions": True},
                       global_config=provider)
    activate_host(host, "v2")

    assert len(wait_for_mcp_start(host, starts)) == 1, "Plugin-added operational MCP did not start exactly once"

    reviewer_ids = []
    reviewer_directories = []

    def review(index):
        session = request(host, "/api/session", {"title": f"Fixture operation {index}",
            "location": {"directory": str(host["project"])},
            "permissions": [{"action": "shell", "resource": "*", "effect": "ask"}]})
        session_id = session.get("data", session)["id"]
        outcome = request(host, f"/api/session/{session_id}/permission", {
            "action": "shell", "resources": ["printf *"], "metadata": {"command": f"printf fixture-{index}"},
        })
        record = audit_record(host, session_id)
        assert record, "The evaluation must produce an audit record"
        if record.get("reviewerSessionID"):
            reviewer_ids.append(record["reviewerSessionID"])
        assert record["decisionSource"] == "llm-reviewer", record
        assert outcome["data"]["effect"] == "allow", outcome
        directory = request(host, "/api/session/" + record["reviewerSessionID"])["data"]["location"]["directory"]
        reviewer_directories.append(directory)
        assert directory != str(host["project"])
        return directory

    def assert_mcp_free(directory):
        # A server can appear after setup when a plugin registers its transform late, so the
        # empty inventory must hold on a later query too.
        assert mcp_servers(host, directory) == []
        time.sleep(1)
        assert mcp_servers(host, directory) == []

    try:
        reviewer_directory = review(0)
        assert_mcp_free(reviewer_directory)
        assert len(starts.read_text().splitlines()) == 1, starts.read_text()
        operational = mcp_servers(host, host["project"])
        assert [server["name"] for server in operational] == ["plugin-fixture"], operational
        assert operational[0]["status"]["status"] == "connected", operational
        if tuple(map(int, host_version.split("."))) >= (2, 0, 18):
            reload_request = urllib.request.Request(host["url"] + "/api/location/reload",
                data=b"", headers=host["headers"], method="POST")
            with urllib.request.urlopen(reload_request, timeout=30) as response:
                assert response.status == 204
            activate_host(host, "v2")
            # The reload rebuilds the old reviewer location after its backend released it, so
            # its bootstrap now runs without an activation.
            assert_mcp_free(reviewer_directory)
            new_directory = review(1)
            assert new_directory != reviewer_directory
            assert mcp_servers(host, new_directory) == []
            # The reload restarts the operational server and changes the start count, so check
            # that every start ran in the operational project.
            started_in = {Path(line.split(" ", 1)[1]).resolve() for line in starts.read_text().splitlines()}
            assert started_in == {Path(host["project"]).resolve()}, starts.read_text()
    finally:
        for reviewer_id in reviewer_ids:
            try:
                delete_session(host, reviewer_id)
            except urllib.error.URLError:
                pass
        host["stop"]()
        for directory in reviewer_directories:
            shutil.rmtree(directory, ignore_errors=True)


@pytest.mark.parametrize("host_version", V2_VERSIONS)
def test_v2_reviews_the_script_at_the_shell_workdir(launch_host, activate_host, model_server, host_version, tmp_path):
    """The reviewer reads the file the host runs, also through a versioned interpreter."""
    # A stand-in keeps the test independent of the interpreters installed here.
    interpreter = tmp_path / "bin" / "python3.12"
    interpreter.parent.mkdir()
    interpreter.write_text('#!/bin/sh\nexec /bin/sh "$@"\n')
    interpreter.chmod(0o755)
    model_server["control"]["arguments"] = {"command": f"{interpreter} task.py", "workdir": "sub",
                                            "description": "Run the synthetic fixture script"}
    binary = os.environ[f"OPENCODE_V2_{host_version.replace('.', '_')}"]
    package = os.environ.get("PLUGIN_PACKAGE_PATH", str(Path(__file__).resolve().parents[2]))
    model = {"capabilities": {"tools": True, "input": ["text"], "output": ["text"]}, "limit": {"context": 32000, "output": 1000}}
    host = launch_host("v2", binary, {"plugins": [package]},
        reviewer={"model": "fixture/reviewer", "timeoutMs": 10000},
        global_config={"providers": {"fixture": {"package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": model_server["url"], "apiKey": "synthetic-fixture"},
            "models": {"reviewer": {"name": "Reviewer", **model}, "driver": {"name": "Driver", **model}}}}})
    (host["project"] / "sub").mkdir()
    (host["project"] / "task.py").write_text("echo ROOT_SCRIPT_SENTINEL\n")
    (host["project"] / "sub" / "task.py").write_text("echo SUB_SCRIPT_SENTINEL\n")
    activate_host(host, "v2")

    def request(path, body=None):
        req = urllib.request.Request(host["url"] + path, data=None if body is None else json.dumps(body).encode(),
            headers={**host["headers"], "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as response:
            return json.load(response) if response.status != 204 else None

    session_id = request("/api/session", {"title": "Workdir", "location": {"directory": str(host["project"])},
        "model": {"providerID": "fixture", "id": "driver"},
        "permissions": [{"action": "shell", "resource": "*", "effect": "ask"}]})["data"]["id"]
    request(f"/api/session/{session_id}/prompt", {"text": "Run the fixture script with the shell once"})
    prefix = "/api/session" if host_version == "2.0.3" else "/api/experimental/session"
    request(f"{prefix}/{session_id}/wait", {})
    reviews = [json.dumps(call["messages"]) for call in model_server["calls"] if call.get("model") == "reviewer"]
    assert reviews, audit_record(host, session_id)
    assert "LOCAL_SCRIPT_ANALYSIS" in reviews[0] and "SUB_SCRIPT_SENTINEL" in reviews[0], reviews[0]
    assert "ROOT_SCRIPT_SENTINEL" not in reviews[0]
    results = [json.dumps(part["state"]) for message in request(f"/api/session/{session_id}/context")["data"]
               if message["type"] == "assistant" for part in message["content"] if part.get("type") == "tool"]
    assert any("SUB_SCRIPT_SENTINEL" in result for result in results), results
