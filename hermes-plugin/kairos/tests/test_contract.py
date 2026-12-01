"""Golden-contract test (F10).

``tests/contract.json`` is the machine-readable cross-process contract; the TS sidecar
mirrors the same bytes at ``src/hermes-bridge/contract.json``. This module asserts the
plugin's ACTUAL behavior (constants, payload dicts, auth/content-type checks, nonce
handshake) against that fixture, so a drift on either side breaks a test.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

PLUGIN_DIR = Path(__file__).resolve().parent.parent
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import bridge  # noqa: E402

CONTRACT_PATH = Path(__file__).resolve().parent / "contract.json"
CONTRACT = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))


def test_contract_fixture_shape():
    assert CONTRACT["version"] == 4
    for section in ("transport", "auth", "routes", "nonce", "sidecarArgv", "speakPayloads", "eventPayloads", "pidfile"):
        assert section in CONTRACT


def test_transport_constants_match_fixture():
    transport = CONTRACT["transport"]
    assert bridge.REQUIRED_CONTENT_TYPE == transport["contentType"] == "application/json"
    assert bridge.MAX_BODY_BYTES == transport["maxBodyBytes"] == 1024 * 1024
    assert bridge.STATUS_UNSUPPORTED_MEDIA_TYPE == transport["unsupportedContentTypeStatus"] == 415
    assert bridge.STATUS_PAYLOAD_TOO_LARGE == transport["payloadTooLargeStatus"] == 413


def test_auth_rule_matches_fixture():
    auth = CONTRACT["auth"]
    assert bridge.AUTH_HEADER == auth["header"]
    assert bridge.AUTH_SCHEME == auth["scheme"]
    assert auth["emptyTokenMeansDisabled"] is True
    assert bridge.TOKEN_DISABLED_VALUE == auth["disabledTokenLiteral"]
    assert tuple(auth["exemptRoutes"]) == bridge.AUTH_EXEMPT_ROUTES

    # Empty token => auth off: a well-formed request is accepted without any header.
    server = bridge.CallbackServer(
        port=0, on_inject=lambda content, session: True, on_send=lambda content, session: True,
        token="", log=lambda _m: None,
    )
    status, body = server.dispatch(
        bridge.SPEAK_ROUTE, {"Content-Type": "application/json"},
        b'{"kind":"inject","sessionId":"s","directive":"hi"}',
    )
    assert status == 200 and body["injected"] is True
    # /health is exempt from auth: GET is not bearer-gated even with a token configured.
    assert bridge.HEALTH_ROUTE in auth["exemptRoutes"]


def test_routes_match_fixture():
    routes = CONTRACT["routes"]
    assert routes["health"]["path"] == bridge.HEALTH_ROUTE
    assert routes["events"]["path"] == bridge.EVENTS_ROUTE
    assert routes["speak"]["path"] == bridge.SPEAK_ROUTE

    posted = {}

    class _Opener:
        def __call__(self, request, timeout=None):
            posted["url"] = request.full_url
            return _Response()

    class _Response:
        status = 200

        def read(self):
            return b"{}"

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    bridge.forward_event(9999, "", {"type": "user-message", "sessionId": "s"},
                         opener=_Opener(), log=lambda _m: None)
    assert posted["url"] == f"http://127.0.0.1:9999{bridge.EVENTS_ROUTE}"


def test_sidecar_argv_flags_match_fixture():
    assert tuple(CONTRACT["sidecarArgv"]["flags"]) == bridge.SIDECAR_ARGV_FLAGS
    assert CONTRACT["sidecarArgv"]["allOptional"] is True


def test_speak_payload_kinds_match_fixture():
    assert tuple(CONTRACT["speakPayloads"].keys()) == bridge.SUPPORTED_SPEAK_KINDS
    for kind, spec in CONTRACT["speakPayloads"].items():
        assert spec["kind"] == kind
        assert "sessionId" in spec["required"]


def test_speak_inject_marker_matches_fixture():
    """The callback's ``marker`` is what the echo guard keys on: a directive headed
    by the documented line, injected for a session, makes that session's echo."""
    inject = CONTRACT["speakPayloads"]["inject"]
    assert "marker" in inject["optional"]
    assert inject["fieldTypes"]["marker"] == "string"
    prefix = inject["marker"]["directiveFirstLinePrefix"]

    bridge.clear_injections()
    directive = f"{prefix}ab12cd34]\nReach out to the user now"
    server = bridge.CallbackServer(
        port=0, on_inject=lambda content, session: True, on_send=lambda content, session: True,
        log=lambda _m: None,
    )
    status, body = server.dispatch(
        bridge.SPEAK_ROUTE, {"Content-Type": "application/json"},
        json.dumps({"kind": "inject", "sessionId": "s", "directive": directive, "marker": "ab12cd34"}).encode(),
    )
    assert status == 200 and body["injected"] is True
    assert bridge.is_echo("s", directive) is True
    bridge.clear_injections()


def test_event_payload_schema_matches_build_event():
    """Every event a hook produces is exactly the documented shape.

    ``turn-end`` is the one type whose optional fields are genuinely optional
    (a turn with no id, or no text), so its full form is built here and the
    minimal form is checked separately.
    """
    payloads = CONTRACT["eventPayloads"]

    user_event = bridge.build_event("pre_llm_call", {"session_id": "s", "user_message": "hi"})
    turn_event = bridge.build_event(
        "post_llm_call",
        {"session_id": "s", "turn_id": "t-1", "user_message": "hi", "assistant_response": "hello"},
    )
    legacy_event = bridge.build_event("on_session_end", {"session_id": "s"})
    assert user_event is not None and turn_event is not None and legacy_event is not None

    for event, spec in (
        (user_event, payloads["user-message"]),
        (turn_event, payloads["turn-end"]),
        (legacy_event, payloads["turn-end"]),
    ):
        assert event["type"] == spec["type"]
        assert set(spec["required"]) <= set(event.keys())
        assert set(event.keys()) <= set(spec["required"]) | set(spec["optional"])
        for field, field_type in spec["fieldTypes"].items():
            if field not in event:
                continue
            value = event[field]
            if field_type == "string":
                assert isinstance(value, str)
            elif field_type == "number":
                assert isinstance(value, (int, float))

    # The minimal turn-end (old host, no id, no text) is the fallback marker.
    assert legacy_event["origin"] == "unknown"
    assert "turnId" not in legacy_event and "assistantResponse" not in legacy_event
    # A reply is classified as one; ours as an outreach.
    assert turn_event["origin"] == "reply"
    assert payloads["turn-end"]["originValues"] == ["reply", "outreach", "unknown"]

    # The deprecated type is still accepted by the lane (version-mismatch path).
    #
    # `SUPPORTED_EVENT_TYPES` lists what *this* lane forwards to the sidecar.
    # Contract v4 added `external-event`, which travels the other way (sidecar in,
    # never plugin out), so it is a contract event but not a forwarding type here.
    assert set(payloads.keys()) == set(bridge.SUPPORTED_EVENT_TYPES) | {"external-event"}
    assert "external-event" not in bridge.SUPPORTED_EVENT_TYPES
    assert set(payloads["external-event"]["required"]) == {"type", "sessionId", "kind", "summary"}
    assert "deprecated" in payloads["agent-message"]
    assert "deprecated" not in payloads["turn-end"]


def test_nonce_handshake_matches_fixture(monkeypatch):
    nonce_spec = CONTRACT["nonce"]
    assert nonce_spec["perBoot"] is True
    assert nonce_spec["field"] == "nonce"
    assert nonce_spec["healthRoute"] == bridge.HEALTH_ROUTE

    class _Response:
        status = 200

        def __init__(self, body):
            self._body = body

        def read(self):
            return self._body

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    sidecar = bridge.SidecarProcess(["node", "main.js"], 1, nonce="good", log=lambda _m: None)
    assert sidecar.nonce == "good"
    monkeypatch.setattr(bridge.urllib.request, "urlopen",
                        lambda request, timeout=None: _Response(b'{"ok":true,"nonce":"bad"}'))
    assert sidecar.is_healthy() is False
    monkeypatch.setattr(bridge.urllib.request, "urlopen",
                        lambda request, timeout=None: _Response(b'{"ok":true,"nonce":"good"}'))
    assert sidecar.is_healthy() is True


def test_pidfile_and_datadir_fields_match_fixture():
    assert CONTRACT["pidfile"]["filename"] == bridge.PIDFILE_NAME
    assert CONTRACT["pidfile"]["writer"] == "sidecar"
    data_dir = CONTRACT["dataDir"]
    assert data_dir["envOverride"] == "HERMES_HOME"
    assert data_dir["hermesHomeSuffix"] == bridge.DEFAULT_DATA_DIR_NAME
    assert bridge.default_data_dir({"HERMES_HOME": "/srv/hermes"}).endswith(
        bridge.DEFAULT_DATA_DIR_NAME
    )


def test_contract_mirror_is_byte_identical():
    ts_mirror = PLUGIN_DIR.parent.parent / "src" / "hermes-bridge" / "contract.json"
    assert ts_mirror.is_file(), f"missing TS mirror: {ts_mirror}"
    assert ts_mirror.read_bytes() == CONTRACT_PATH.read_bytes()


def test_pidfile_body_format_matches_fixture(tmp_path):
    """The plugin's orphan-recovery read must accept the body the sidecar actually
    writes: the canonical JSON shape named by the contract, plus the legacy forms."""
    body = CONTRACT["pidfile"]["body"]
    assert body["format"] == "json"
    canonical = body["canonicalExample"]

    def read_pid(raw: str):
        pid_file = tmp_path / "sidecar.pid"
        pid_file.write_text(raw, encoding="utf-8")
        sidecar = bridge.SidecarProcess(
            ["node", "main.js"], 8671, log=lambda _m: None, pid_file=str(pid_file),
        )
        return sidecar._read_pidfile()

    assert read_pid(canonical) == 1234
    for legacy in body["legacyTolerated"]:
        assert read_pid(legacy.replace("<pid>", "1234").replace("<nonce>", "abc")) == 1234
    assert read_pid('{"pid": -5, "nonce": "x"}') is None
    assert read_pid('{"pid": "4242", "nonce": "x"}') is None
    assert read_pid("{ not json") is None
    assert read_pid("garbage") is None
    assert read_pid("") is None


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(pytest.main([__file__, "-q"]))
