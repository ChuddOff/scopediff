import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime, timedelta
from threading import Barrier
from uuid import UUID, uuid4

import anyio
import pytest
from api_helpers import API, assert_error, auth, issue_token
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.exc import SQLAlchemyError
from test_proposal_drafts import completion, provider
from test_proposal_workflow import action, draft
from test_public_approval import public_address, publish, respond

from app import main, proposal_events

WS = f"{API}/ws"


async def receive_bounded(socket, timeout):
    # TestClient has no timeout parameter on receive(). Read its ASGI output on the app loop.
    with anyio.fail_after(timeout):
        return await socket._send_rx.receive()


def read_event(socket):
    frame = socket.portal.call(receive_bounded, socket, 2)
    assert frame["type"] == "websocket.send"
    return json.loads(frame["text"])


def expect_silence(socket):
    with pytest.raises(TimeoutError):
        socket.portal.call(receive_bounded, socket, 0.15)


def wait_for_connections(client, count):
    async def wait():
        registry = client.app.state.proposal_connections
        with anyio.fail_after(2):
            while sum(map(len, registry._subscriptions.values())) != count:
                await anyio.sleep(0.01)

    client.portal.call(wait)


def subscribe(stack, client, token):
    socket = stack.enter_context(client.websocket_connect(WS))
    socket.send_json({"type": "auth", "token": token})
    return socket


def check_event(message, kind, order, path, version_id):
    assert message == {
        "type": kind, "orderId": order["id"], "proposalId": path.rsplit("/", 1)[-1],
        "versionId": version_id, "eventId": str(UUID(message["eventId"])), "occurredAt": message["occurredAt"],
    }
    assert datetime.fromisoformat(message["occurredAt"]).utcoffset() == timedelta(0)


def test_first_message_and_timeout(migrated_database, provider, public_address, monkeypatch):
    provider(completion())
    monkeypatch.setattr(proposal_events, "AUTH_TIMEOUT", 0.15)
    with TestClient(main.app) as client:
        token = issue_token(client)
        _, path, version = draft(client, auth(token))
        _, public = publish(client, auth(token), path, version)
        public_token = public.rsplit("/", 1)[-1]
        with client.websocket_connect(WS):
            pass
        for frame, reason in (
            (None, "auth_timeout"),
            (b'{"type":"auth"}', "invalid_auth_message"),
            ("{", "invalid_auth_message"),
            ('{"type":"auth","token":52}', "invalid_auth_message"),
            (json.dumps({"type": "auth", "token": token, "sessionId": str(uuid4())}), "invalid_auth_message"),
            (json.dumps({"type": "auth", "token": "A" * 43}), "invalid_token"),
            (json.dumps({"type": "auth", "token": public_token}), "invalid_token"),
        ):
            with client.websocket_connect(WS) as socket:
                if isinstance(frame, bytes):
                    socket.send_bytes(frame)
                elif isinstance(frame, str):
                    socket.send_text(frame)
                closed = socket.portal.call(receive_bounded, socket, 2)
                assert (closed["type"], closed["code"], closed["reason"]) == ("websocket.close", 1008, reason)
            wait_for_connections(client, 0)
        assert client.get(path, headers=auth(token)).status_code == 200
        assert client.get(public).status_code == 200


def test_fanout_isolation_and_transitions(migrated_database, provider, public_address):
    provider(completion(), completion())
    with TestClient(main.app) as client, ExitStack() as other_sockets:
        token_a, token_b = issue_token(client), issue_token(client)
        owner, other = auth(token_a), auth(token_b)
        order, path, version = draft(client, owner)
        _, public = publish(client, owner, path, version)
        order_b, path_b, version_b = draft(client, other)
        _, public_b = publish(client, other, path_b, version_b)
        a2 = subscribe(other_sockets, client, token_a)
        b = subscribe(other_sockets, client, token_b)
        with ExitStack() as first_socket:
            a1 = subscribe(first_socket, client, token_a)
            wait_for_connections(client, 3)
            response = respond(client, public, version, action="counter", content={
                "items": [{key: value for key, value in dict(version["items"][0], price=4200).items()
                           if key in ("id", "title", "description", "price")}],
                "deadline": None, "conditions": "", "comment": "",
            })
            assert response.status_code == 200
            message = read_event(a1)
            assert read_event(a2) == message
            history = client.get(path, headers=owner).json()
            counter = next(v for v in history["versions"] if v["id"] == message["versionId"])
            assert history["proposal"]["status"] == "countered"
            assert history["proposal"]["currentVersionId"] == counter["id"]
            assert counter["author"] == "client" and counter["items"][0]["price"] == 4200
            check_event(message, "proposal.countered", order, path, counter["id"])
            expect_silence(b)
        wait_for_connections(client, 2)
        approval = action(client, path, owner, counter["id"], "approve")
        assert approval.status_code == 200
        approved = read_event(a2)
        history = client.get(path, headers=owner).json()
        check_event(approved, "proposal.approved", order, path, history["proposal"]["approvedVersionId"])
        assert approved["versionId"] == counter["id"] and approved["eventId"] != message["eventId"]
        assert action(client, path, owner, counter["id"], "approve").json() == approval.json()
        expect_silence(a2)

        assert respond(client, public_b, version_b, action="approve").status_code == 200
        control = read_event(b)
        check_event(control, "proposal.approved", order_b, path_b, version_b["id"])
        assert client.get(path_b, headers=other).json()["proposal"]["approvedVersionId"] == version_b["id"]
        assert client.get(path, headers=other).status_code == 404
        expect_silence(a2)


def test_failed_transitions_and_racing_public_responses(migrated_database, provider, public_address):
    provider(completion(), completion(), completion())
    with TestClient(main.app) as client, ExitStack() as sockets:
        token = issue_token(client)
        headers = auth(token)
        order, path, version = draft(client, headers)
        _, public = publish(client, headers, path, version)
        order2, path2, version2 = draft(client, headers)
        _, public2 = publish(client, headers, path2, version2)
        _, path3, version3 = draft(client, headers)
        _, public3 = publish(client, headers, path3, version3)
        socket = subscribe(sockets, client, token)
        wait_for_connections(client, 1)

        assert_error(action(client, path, headers, str(uuid4()), "approve"), 409, "VERSION_CONFLICT")
        assert action(client, path3, headers, version3["id"], "revoke-link").status_code == 200
        assert_error(respond(client, public3, version3, action="approve"), 404, "NOT_FOUND")
        changed = client.patch(f"{API}/orders/{order2['id']}", headers=headers, json={"agreements": "Новые условия"})
        assert changed.status_code == 200
        assert_error(respond(client, public2, version2, action="approve"), 409, "ORDER_CHANGED")

        def abort_commit(connection):
            raise SQLAlchemyError("test commit failure")

        engine = client.app.state.engine
        event.listen(engine, "commit", abort_commit)
        try:
            assert_error(action(client, path, headers, version["id"], "approve"), 503, "SERVICE_UNAVAILABLE")
            assert_error(respond(client, public, version, action="approve"), 503, "SERVICE_UNAVAILABLE")
        finally:
            event.remove(engine, "commit", abort_commit)
        assert client.get(path, headers=headers).json()["proposal"]["status"] == "pending"
        expect_silence(socket)

        barrier = Barrier(2, timeout=5)

        def approve():
            barrier.wait()
            return respond(client, public, version, action="approve").status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            decisions = [pool.submit(approve) for _ in range(2)]
            assert sorted(decision.result(timeout=5) for decision in decisions) == [200, 409]
        check_event(read_event(socket), "proposal.approved", order, path, version["id"])
        expect_silence(socket)


def test_delivery_failures_keep_committed_response(migrated_database, provider, public_address, monkeypatch):
    provider(completion(), completion())
    with TestClient(main.app) as client, ExitStack() as sockets:
        token = issue_token(client)
        owner = auth(token)
        order, path, version = draft(client, owner)
        publish(client, owner, path, version)

        real_send = proposal_events.WebSocket.send_text

        async def broken_send(websocket, message):
            if websocket.headers.get("x-test-socket") == "slow":
                await anyio.sleep_forever()
            await real_send(websocket, message)

        monkeypatch.setattr(proposal_events.WebSocket, "send_text", broken_send)
        monkeypatch.setattr(proposal_events, "SEND_TIMEOUT", 0.15)
        slow = sockets.enter_context(client.websocket_connect(WS, headers={"x-test-socket": "slow"}))
        slow.send_json({"type": "auth", "token": token})
        healthy = subscribe(sockets, client, token)
        wait_for_connections(client, 2)
        assert action(client, path, owner, version["id"], "approve").status_code == 200
        check_event(read_event(healthy), "proposal.approved", order, path, version["id"])
        closed = slow.portal.call(receive_bounded, slow, 2)
        assert (closed["code"], closed["reason"]) == (1013, "retry_later")
        wait_for_connections(client, 1)

        _, path2, version2 = draft(client, owner)
        publish(client, owner, path2, version2)

        def fail_dispatch(*args):
            raise RuntimeError("test dispatcher failure")

        monkeypatch.setattr(client.app.state.proposal_connections, "publish", fail_dispatch)
        committed = action(client, path2, owner, version2["id"], "approve")
        assert committed.status_code == 200 and committed.json()["proposal"]["status"] == "approved"
        assert client.get(path2, headers=owner).json()["proposal"]["approvedVersionId"] == version2["id"]
        expect_silence(healthy)
