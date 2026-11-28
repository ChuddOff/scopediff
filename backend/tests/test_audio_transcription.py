import json
import tempfile
from io import BytesIO
from pathlib import Path
from struct import pack
from threading import Event
from typing import get_args
from wave import open as wave_open

import anyio
import httpx2
import pytest
from api_helpers import API, assert_error, auth, issue_token
from fastapi.testclient import TestClient
from openai import AsyncOpenAI
from test_proposal_drafts import completion

from app import ai, audio, main

TRANSCRIBE = f"{API}/ai/transcribe"
ENHANCE = f"{API}/ai/enhance-description"
FIELDS = {"kind": "service", "title": "", "context": "", "currentText": ""}
ORIGINAL = "Вертикальный ролик 9:16. Два раунда правок. Обложка в PNG."
ASR_TEXT = "Замени два раунда правок на три"


def wave_bytes(seconds=1, *, rate=16_000, extra_samples=0):
    result = BytesIO()
    with wave_open(result, "wb") as output:
        output.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        output.writeframes(bytes((rate * seconds + extra_samples) * 2))
    return result.getvalue()


def upload(recording, name="speech.wav", **fields):
    return [("audio", (name, recording, "application/octet-stream")), *[
        (key, (None, value)) for key, value in dict(FIELDS, **fields).items()
    ]]


@pytest.fixture
def upstream(monkeypatch):
    requests = []

    def configure(*responses):
        async def handle(request):
            await request.aread()
            requests.append(request)
            response = responses[len(requests) - 1]
            return await response() if callable(response) else response

        monkeypatch.setattr(ai, "create_deepseek_client", lambda timeout: AsyncOpenAI(
            base_url=ai.BASE_URL, api_key="test-only", timeout=timeout, max_retries=0,
            http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handle)),
        ))
        return requests

    return configure


def asr(text=ASR_TEXT):
    return httpx2.Response(200, json={"request_id": "test", "text": text, "duration_ms": 1000})


def test_transcribe_all_kinds_and_reuses_context_without_executing_command(migrated_database, upstream, monkeypatch):
    kinds = get_args(audio.TranscribeFields.model_fields["kind"].annotation)
    monkeypatch.setenv("AI_RATE_LIMIT_PER_SESSION_MINUTE", "10")
    requests = upstream(*[asr() for _ in kinds], completion({"text": ASR_TEXT + "."}))
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        assert_error(client.post(TRANSCRIBE, files=upload(wave_bytes())), 401, "UNAUTHORIZED")
        assert_error(client.post(TRANSCRIBE, headers=auth("invalid"), files=upload(wave_bytes())), 401, "UNAUTHORIZED")
        for kind in kinds:
            fields = {"kind": kind}
            if kind == "comment":
                fields.update(title="Ролик", context="Кофейня", currentText=ORIGINAL)
            response = client.post(TRANSCRIBE, headers=headers, files=upload(wave_bytes(), "recording.bin", **fields))
            expected = ASR_TEXT + "." if kind == "comment" else ASR_TEXT
            assert response.status_code == 200 and response.json() == {"text": expected}
    for request in requests[:-1]:
        assert request.url.path == "/v1/tools/asr"
        content_type, boundary = request.headers["Content-Type"].split("; boundary=")
        assert content_type == "multipart/form-data"
        assert request.content.startswith(f"--{boundary}\r\n".encode("ascii"))
        assert b'name="file"; filename="speech.wav"' in request.content
        assert b"RIFF" in request.content and b"WAVE" in request.content
    context_message = json.loads(requests[-1].content)["messages"][1]["content"]
    assert json.loads(context_message) == {
        "kind": "comment", "title": "Ролик", "context": "Кофейня", "currentText": ORIGINAL, "transcript": ASR_TEXT,
    }


def test_transcribe_invalid_forms_keep_provider_unused(migrated_database, upstream):
    requests = upstream()
    file, *fields = upload(wave_bytes())
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        assert_error(client.post(TRANSCRIBE, headers=headers, json=FIELDS), 400, "BAD_INPUT")
        bad_forms = (fields, upload(b""), upload(b"not audio"), upload(b"ID3" + bytes(4000), "lied.wav"))
        for form in bad_forms:
            assert_error(client.post(TRANSCRIBE, headers=headers, files=form), 400, "BAD_INPUT")
        assert_error(client.post(TRANSCRIBE, headers=headers, files=[file, file, *fields]), 413, "FILE_TOO_LARGE")

        invalid_fields = (
            [file, *fields[1:]], [file, *fields, fields[0]],
            upload(wave_bytes(), kind="invalid"), upload(wave_bytes(), title="я" * 161),
            upload(wave_bytes(), context="а" * 48_001), upload(wave_bytes(), currentText="я" * 12_001),
            upload(wave_bytes(), title="\x00"),
        )
        for form in invalid_fields:
            assert_error(client.post(TRANSCRIBE, headers=headers, files=form), 422, "VALIDATION_ERROR")

        valid = client.build_request("POST", TRANSCRIBE, headers=headers, files=upload(wave_bytes()))
        headers["Content-Type"] = valid.headers["Content-Type"]
        assert_error(client.post(TRANSCRIBE, headers=headers, content=valid.read()[:-3]), 400, "BAD_INPUT")
    assert requests == []


def test_transcribe_inclusive_byte_and_duration_limits(migrated_database, upstream, monkeypatch):
    monkeypatch.setenv("AI_RATE_LIMIT_PER_SESSION_MINUTE", "10")
    requests = upstream(asr(), asr(), asr(), completion({"text": ASR_TEXT}))
    source = wave_bytes()
    # Pad with a valid RIFF JUNK chunk without changing the decoded duration.
    junk_size = audio.MAX_AUDIO_BYTES - len(source) - 8
    exact_file = source[:4] + pack("<I", audio.MAX_AUDIO_BYTES - 8) + source[8:]
    exact_file += b"JUNK" + pack("<I", junk_size) + bytes(junk_size)
    assert len(exact_file) == audio.MAX_AUDIO_BYTES
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        response = client.post(TRANSCRIBE, headers=headers, files=upload(exact_file))
        assert response.status_code == 200, response.text
        assert_error(client.post(TRANSCRIBE, headers=headers, files=upload(exact_file + b"\x00")), 413, "FILE_TOO_LARGE")

        request = client.build_request("POST", TRANSCRIBE, headers=headers, files=upload(source))
        boundary_headers = dict(headers, **{"Content-Type": request.headers["Content-Type"]})
        body = request.read()
        # Use a streamed MIME epilogue so the server has to count bytes without Content-Length.
        def chunks(size):
            yield body
            yield bytes(size - len(body))

        streamed = client.build_request("POST", TRANSCRIBE, headers=boundary_headers, content=chunks(audio.MAX_BODY_BYTES))
        assert "content-length" not in streamed.headers
        assert client.send(streamed).status_code == 200
        assert_error(
            client.post(TRANSCRIBE, headers=boundary_headers, content=chunks(audio.MAX_BODY_BYTES + 1)),
            413, "FILE_TOO_LARGE",
        )
        accepted = upload(wave_bytes(120), title="я" * 160, context="я" * 48_000, currentText="я" * 12_000)
        assert client.post(TRANSCRIBE, headers=headers, files=accepted).status_code == 200
        for recording in (wave_bytes(121), wave_bytes(120, rate=32_000, extra_samples=1)):
            assert_error(client.post(TRANSCRIBE, headers=headers, files=upload(recording)), 422, "VALIDATION_ERROR")
    assert [request.url.path for request in requests] == ["/v1/tools/asr"] * 3 + ["/chat/completions"]


def test_transcribe_unavailable(migrated_database, monkeypatch):
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        assert_error(client.post(TRANSCRIBE, headers=headers, files=upload(wave_bytes())), 503, "SERVICE_UNAVAILABLE")


def test_transcribe_provider_failure_timeout_shared_rate_limit_and_cleanup(migrated_database, upstream, monkeypatch, tmp_path):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    monkeypatch.setenv("AI_TIMEOUT_SECONDS", "5")
    monkeypatch.setenv("AI_RATE_LIMIT_PER_SESSION_MINUTE", "4")

    async def delayed():
        await anyio.sleep_forever()

    requests = upstream(httpx2.Response(503), asr(" \n "), delayed, asr())
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        for _ in range(3):
            assert_error(client.post(TRANSCRIBE, headers=headers, files=upload(wave_bytes())), 502, "AI_FAILED")
            assert not list(tmp_path.iterdir())
        assert client.post(TRANSCRIBE, headers=headers, files=upload(wave_bytes())).status_code == 200
        assert not list(tmp_path.iterdir())
        limited = client.post(ENHANCE, headers=headers, json=dict(FIELDS, dictation=ASR_TEXT))
        assert_error(limited, 429, "RATE_LIMITED")
        assert int(limited.headers["Retry-After"]) > 0
    assert len(requests) == 4


def test_disconnected_transcribe_cancels_decode_and_releases_slot(migrated_database, upstream, monkeypatch, tmp_path):
    monkeypatch.setenv("AI_MAX_CONCURRENT_PER_SESSION", "1")
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    started, cleaned = Event(), Event()
    original = audio.run_process
    wav = wave_bytes()

    async def blocked(command, **kwargs):
        assert Path(command[command.index("-i") + 1]).read_bytes() == wav
        started.set()
        try:
            await anyio.sleep_forever()
        finally:
            cleaned.set()

    monkeypatch.setattr(audio, "run_process", blocked)
    requests = upstream(asr())
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        request = client.build_request("POST", TRANSCRIBE, headers=headers, files=upload(wav))
        raw = request.read()

        async def disconnect_during_decode():
            sent = False

            async def receive():
                nonlocal sent
                if not sent:
                    sent = True
                    return {"type": "http.request", "body": raw, "more_body": False}
                assert await anyio.to_thread.run_sync(started.wait, 3)
                return {"type": "http.disconnect"}

            async def send(message):
                pass

            await main.app({
                "type": "http", "method": "POST", "path": TRANSCRIBE, "root_path": "",
                "scheme": "http", "query_string": b"",
                "headers": [(name.lower(), value) for name, value in request.headers.raw],
                "client": ("127.0.0.1", 12345), "server": ("testserver", 80),
            }, receive, send)

        client.portal.call(disconnect_during_decode)
        assert cleaned.is_set() and not list(tmp_path.iterdir()) and requests == []
        monkeypatch.setattr(audio, "run_process", original)
        assert client.post(TRANSCRIBE, headers=headers, files=upload(wav)).status_code == 200
    assert len(requests) == 1


def test_enhance_add_replace_delete_use_the_same_field_and_preserve_context(migrated_database, upstream):
    cases = [
        ("Алло-алло, раз-два-три", ORIGINAL + " Алло-алло, раз-два-три."),
        ("Финальную версию передаём в MP4", ORIGINAL + " Финальную версию передаём в MP4."),
        (ASR_TEXT, ORIGINAL.replace("Два", "Три")),
        ("Удали условие про обложку", "Вертикальный ролик 9:16. Два раунда правок."),
    ]
    calls = upstream(*(completion({"text": expected}) for _, expected in cases))
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        for dictation, expected in cases:
            payload = dict(FIELDS, currentText=ORIGINAL, dictation=dictation)
            response = client.post(ENHANCE, headers=headers, json=payload)
            assert response.status_code == 200 and response.json() == {"text": expected}
    for (dictation, _), call in zip(cases, calls, strict=True):
        system, user = json.loads(call.content)["messages"]
        assert "Обычную\nдиктовку добавляй" in system["content"]
        assert "по явной команде" in system["content"]
        assert json.loads(user["content"]) == dict(FIELDS, currentText=ORIGINAL, dictation=dictation)
