import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from threading import Event
from uuid import uuid4

import anyio
import httpx2
import pytest
from api_helpers import assert_error, auth, issue_token
from fastapi.testclient import TestClient
from test_audio_transcription import asr, upstream, wave_bytes
from test_proposal_drafts import CHANGE, completion
from test_proposal_workflow import action, content_of, draft, patch
from test_public_approval import ORIGIN, public_address, publish, respond

from app import ai, audio, main

PUBLIC_HEADERS = {"Origin": ORIGIN}
DICTATION = "Замени два раунда правок на три"


@pytest.fixture
def customer():
    @contextmanager
    def open_customer():
        with TestClient(main.app) as owner:
            headers = auth(issue_token(owner))
            _, path, version = draft(owner, headers, agreements="PRIVATE_AGREEMENTS", completedWork="PRIVATE_WORK")
            _, public = publish(owner, headers, path, version)
            form = {
                "items": [
                    {**{key: version["items"][0][key] for key in ("id", "title", "description")},
                     "rowKey": "existing", "price": 4200},
                    {"rowKey": "new", "id": None, "title": "Вертикальный монтаж",
                     "description": "Два раунда правок", "price": 0},
                    {"rowKey": "blank", "id": None, "title": "", "description": "", "price": None},
                ],
                "deadline": "2026-12-15", "conditions": "Передать MP4", "comment": "Сначала черновик",
            }
            payload = {"expectedVersionId": version["id"], "field": {"name": "description", "rowKey": "new"}, "form": form}
            yield owner, headers, path, public, version, payload

    return open_customer


def transcribe(browser, public, payload, *, headers=PUBLIC_HEADERS, data=None):
    return browser.post(public + "/ai/transcribe", headers=headers, files=[
        ("payload", (None, json.dumps(payload, ensure_ascii=False))),
        ("audio", ("sample", wave_bytes() if data is None else data, "application/octet-stream")),
    ])


def enhance(browser, public, payload, *, headers=PUBLIC_HEADERS):
    return browser.post(public + "/ai/enhance-description", headers=headers, json={
        "payload": payload, "dictation": DICTATION,
    })


def test_public_context_and_only_submitting_creates_a_version(migrated_database, upstream, customer):
    updated = "Три раунда правок"
    calls = upstream(completion(), asr(DICTATION), completion({"text": DICTATION}), completion({"text": updated}))
    with customer() as (owner, headers, path, public, version, payload):
        browser = TestClient(main.app)
        baseline = owner.get(path, headers=headers).json()
        assert transcribe(browser, public, payload).json() == {"text": DICTATION}
        result = enhance(browser, public, payload)
        assert result.status_code == 200 and result.json() == {"text": updated}
        assert result.headers["cache-control"] == "no-store"
        assert result.headers["referrer-policy"] == "no-referrer"
        assert owner.get(path, headers=headers).json() == baseline
        assert len(calls) == 4 and calls[1].url.path == "/v1/tools/asr"
        for call in calls[2:]:
            user = json.loads(json.loads(call.content)["messages"][1]["content"])
            context = json.loads(user["context"])
            assert context["orderTitle"] == browser.get(public).json()["orderTitle"]
            assert context["title"] == version["title"]
            assert context["items"] == [
                {key: row[key] for key in ("title", "description", "price")} for row in payload["form"]["items"]
            ]
            assert all(context[key] == payload["form"][key] for key in ("conditions", "comment", "deadline"))
            assert user["kind"] == "change_item" and user["currentText"] == "Два раунда правок"
            for secret in ("PRIVATE_AGREEMENTS", "PRIVATE_WORK", CHANGE["reason"], version["items"][0]["id"]):
                assert secret not in user["context"]

        form = payload["form"]
        form["items"].pop()
        form["items"][1]["description"] = updated
        for item in form["items"]:
            item.pop("rowKey")
        assert respond(browser, public, version, action="counter", content=form).status_code == 200
        assert_error(respond(browser, public, version, action="counter", content=form), 409, "VERSION_CONFLICT")
        history = owner.get(path, headers=headers).json()
        assert history["proposal"]["status"] == "countered"
        counter, original = sorted(history["versions"], key=lambda value: -value["version"])
        assert original == version and counter["author"] == "client"
        assert counter["items"][1]["description"] == updated and counter["items"][1]["price"] == 0


def test_public_checks_origin_version_context_and_media_type_before_ai(migrated_database, upstream, customer):
    calls = upstream(completion(), completion())
    with customer() as (owner, headers, path, public, version, payload):
        foreign_id = draft(owner, headers, title="OTHER_ORDER")[2]["items"][0]["id"]
        for operation in (transcribe, enhance):
            assert_error(operation(owner, public, payload, headers={"Origin": "https://other.example"}), 403, "FORBIDDEN")
            assert_error(operation(owner, public.rsplit("/", 1)[0] + "/" + "A" * 43, payload), 404, "NOT_FOUND")
            assert_error(operation(owner, public, dict(payload, expectedVersionId=str(uuid4()))), 409, "VERSION_CONFLICT")
            pointer = dict(payload, field={"name": "description", "rowKey": "missing"})
            assert_error(operation(owner, public, pointer), 422, "VALIDATION_ERROR")
            foreign = deepcopy(payload)
            foreign["form"]["items"][0]["id"] = foreign_id
            assert_error(operation(owner, public, foreign), 422, "VALIDATION_ERROR")
            over = deepcopy(payload)
            over["form"]["conditions"] = over["form"]["comment"] = "я" * 12_000
            for row in over["form"]["items"]:
                row["description"] = "я" * 12_000
            assert_error(operation(owner, public, over), 422, "VALIDATION_ERROR")
        assert_error(owner.post(public + "/ai/transcribe", headers=PUBLIC_HEADERS, json=payload), 415, "VALIDATION_ERROR")
        assert_error(owner.post(public + "/respond", headers=PUBLIC_HEADERS, files={"audio": b"wave"}), 415, "VALIDATION_ERROR")
        assert_error(transcribe(owner, public, payload, data=bytes(audio.MAX_AUDIO_BYTES + 1)), 413, "FILE_TOO_LARGE")
        assert_error(transcribe(owner, public, payload, data=wave_bytes(121)), 422, "VALIDATION_ERROR")
        assert respond(owner, public, version, action="approve").status_code == 200
        for operation in (transcribe, enhance):
            assert_error(operation(owner, public, payload), 409, "VERSION_CONFLICT")
    assert len(calls) == 2


@pytest.mark.parametrize("change,operation", [("revoke", enhance), ("republish", transcribe)])
def test_public_rechecks_after_provider_and_blocks_parallel_tabs(
    migrated_database, upstream, customer, change, operation,
):
    entered, release = Event(), Event()

    async def wait_for_owner():
        entered.set()
        assert await anyio.to_thread.run_sync(release.wait, 8)
        return completion({"text": DICTATION}) if change == "revoke" else asr(DICTATION)

    calls = upstream(completion(), wait_for_owner, completion({"text": DICTATION}))
    with customer() as (owner, headers, path, public, version, payload), ThreadPoolExecutor(1) as pool:
        first = pool.submit(operation, owner, public, payload)
        try:
            assert entered.wait(5)
            # The second browser has another IP and no owner credentials.
            tab = TestClient(main.app, client=("203.0.113.2", 123))
            assert_error(enhance(tab, public, payload), 429, "RATE_LIMITED")
            if change == "revoke":
                assert action(owner, path, headers, version["id"], "revoke-link").status_code == 200
            else:
                revised = patch(owner, path, headers, version["id"], content_of(version, title="Новая версия")).json()
                assert publish(owner, headers, path, revised["version"])[1] == public
        finally:
            release.set()
        code, error = (404, "NOT_FOUND") if change == "revoke" else (409, "VERSION_CONFLICT")
        assert_error(first.result(timeout=10), code, error)
    assert len(calls) == (2 if change == "revoke" else 3)


def test_public_title_comment_and_atomic_quota_on_retries(migrated_database, upstream, customer, monkeypatch):
    clock = [1000]
    monkeypatch.setattr(ai, "monotonic", lambda: clock[0])
    monkeypatch.setattr(ai.AiRateLimiter, "PUBLIC_MINUTE", 4)
    monkeypatch.setattr(ai.AiRateLimiter, "PUBLIC_DAY", 5)
    calls = upstream(
        completion(), completion({"text": "я" * 161}), completion({"text": "Обложка"}),
        httpx2.Response(503), asr(), completion({"text": DICTATION}),
    )
    with customer() as (owner, _, _, public, version, payload):
        title = dict(payload, field={"name": "title", "rowKey": "new"})
        comment = dict(payload, field={"name": "comment", "rowKey": None})
        assert_error(enhance(owner, public, title), 502, "AI_FAILED")
        assert enhance(owner, public, title).json() == {"text": "Обложка"}
        assert_error(enhance(owner, public, comment), 502, "AI_FAILED")
        assert_error(transcribe(owner, public, payload), 429, "RATE_LIMITED")  # Two calls cannot fit.
        assert len(calls) == 4
        clock[0] += 61
        assert transcribe(owner, public, comment).json() == {"text": DICTATION}
        other_ip = TestClient(main.app, client=("203.0.113.3", 123))
        assert_error(enhance(other_ip, public, comment), 429, "RATE_LIMITED")
        assert respond(owner, public, version, action="approve").status_code == 200
    assert len(calls) == 6


def test_public_asr_and_correction_share_global_budget_with_private_ai(migrated_database, upstream, customer, monkeypatch):
    monkeypatch.setenv("AI_RATE_LIMIT_GLOBAL_DAY", "3")
    calls = upstream(completion(), asr(), completion({"text": DICTATION}))
    with customer() as (owner, headers, _, public, version, payload):
        assert transcribe(owner, public, payload).json() == {"text": DICTATION}
        assert_error(enhance(owner, public, payload), 429, "RATE_LIMITED")
        assert_error(owner.post("/api/v1/ai/enhance-description", headers=headers, json={
            "kind": "conditions", "title": "", "context": "", "currentText": "", "dictation": DICTATION,
        }), 429, "RATE_LIMITED")
        content = dict(payload["form"], items=[
            {key: value for key, value in row.items() if key != "rowKey"}
            for row in payload["form"]["items"] if row["title"]
        ])
        assert respond(owner, public, version, action="counter", content=content).status_code == 200
    assert len(calls) == 3


def test_public_disconnect_reaches_provider_and_releases_link_slot(migrated_database, upstream, customer):
    entered, cancelled = Event(), Event()

    async def blocked():
        entered.set()
        try:
            await anyio.sleep_forever()
        finally:
            cancelled.set()

    calls = upstream(completion(), blocked, completion({"text": "После повтора"}))
    with customer() as (owner, _, _, public, _, payload):
        path = public + "/ai/enhance-description"
        request = owner.build_request("POST", path, headers=PUBLIC_HEADERS, json={
            "payload": payload, "dictation": DICTATION,
        })
        raw = request.read()

        async def disconnect_during_ai():
            delivered = False

            async def receive():
                nonlocal delivered
                if not delivered:
                    delivered = True
                    return {"type": "http.request", "body": raw, "more_body": False}
                assert await anyio.to_thread.run_sync(entered.wait, 5)
                return {"type": "http.disconnect"}

            async def send(message):
                pass

            await main.app({
                "type": "http", "method": "POST", "path": path, "root_path": "",
                "scheme": "https", "query_string": b"",
                "headers": [(name.lower(), value) for name, value in request.headers.raw],
                "client": ("127.0.0.1", 12345), "server": ("scope.example", 443),
            }, receive, send)

        owner.portal.call(disconnect_during_ai)
        assert cancelled.is_set()
        assert enhance(owner, public, payload).json() == {"text": "После повтора"}
    assert len(calls) == 3
