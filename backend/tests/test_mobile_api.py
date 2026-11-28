import json
from base64 import b64decode
from datetime import datetime, timedelta, timezone
from io import BytesIO
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx2
import starlette.formparsers
from api_helpers import API, assert_error, auth, issue_token
from fastapi.testclient import TestClient
from PIL import Image
from PIL.PngImagePlugin import PngInfo
from pypdf import PdfReader
from sqlalchemy import text
from test_manual_orders import ORDERS, SERVICES, add_order, add_service
from test_proposal_drafts import CHANGE, CONTENT, assert_record_counts, completion, provider, submit
from test_proposal_workflow import action, content_of, draft, patch

from app import ai, main, pdf
from app.ai_forms import MAX_FILE, MAX_FILES_BYTES, MAX_IMAGE_SIDE, MAX_REQUEST

ORDER_AI = {
    "title": "Ролик для кофейни", "suggestedServiceId": None,
    "agreements": "Вертикальный ролик", "completedWork": "Отправлен черновик",
    "deadline": "2026-12-04", "detectedStage": "in_progress", "proposal": None,
}
SERVICES_AI = {"services": [{"name": "Монтаж", "description": "Два раунда"}, {"name": "Дизайн", "description": ""}]}
DICTATION = {"title": "", "currentText": "Один раунд правок.", "dictation": "Добавь сдачу в MP4.", "context": ""}


def test_import_orders_services_and_session_isolation(migrated_database, provider):
    def order_reply(service_id):
        return completion(dict(ORDER_AI, suggestedServiceId=service_id))

    async def suggested_order():
        return order_reply(catalog[0]["id"])

    async def explicit_order():
        return completion(dict(ORDER_AI, suggestedServiceId=catalog[0]["id"], detectedStage="changes_requested", proposal=CONTENT))

    calls = provider(completion(SERVICES_AI), suggested_order, explicit_order, order_reply(str(uuid4())), order_reply(str(uuid4())))
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        other = auth(issue_token(client))
        foreign_id = add_service(client, other)["id"]
        imported = submit(client, f"{SERVICES}/import", headers)
        assert imported.status_code == 201
        catalog = imported.json()
        assert [{k: service[k] for k in ("name", "description")} for service in catalog] == SERVICES_AI["services"]
        assert client.get(f"{SERVICES}/{catalog[1]['id']}", headers=headers).json() == catalog[1]
        assert_error(client.get(f"{SERVICES}/{catalog[1]['id']}", headers=other), 404, "NOT_FOUND")

        url = f"{ORDERS}/import"
        rejected = client.post(url, headers=headers, files={"text": (None, "Заказ"), "serviceId": (None, foreign_id)})
        assert_error(rejected, 404, "NOT_FOUND")
        response = submit(client, url, headers)
        assert response.status_code == 201
        plain = response.json()
        assert plain["proposal"] is None and plain["version"] is None
        assert plain["order"]["serviceSnapshot"] == catalog[0]
        assert plain["order"]["externalUrl"] is None
        saved = client.get(f"{ORDERS}/{plain['order']['id']}", headers=headers)
        assert saved.status_code == 200 and saved.json()["order"]["externalUrl"] is None
        response = client.post(
            url, headers=headers, files={"text": (None, "Заказ и правки"), "serviceId": (None, catalog[1]["id"])},
        )
        assert response.status_code == 201
        result = response.json()
        order, proposal, version = result["order"], result["proposal"], result["version"]
        assert order["externalUrl"] is None
        assert order["serviceSnapshot"] == catalog[1]
        assert order["agreements"] == ORDER_AI["agreements"] and order["completedWork"] == ORDER_AI["completedWork"]
        assert proposal["status"] == "draft" and version["version"] == 1 and version["items"][0]["price"] is None
        assert client.get(f"{ORDERS}/{order['id']}", headers=headers).json() == {"order": order, "proposals": [proposal]}
        assert client.get(f"{API}/proposals/{proposal['id']}", headers=headers).json()["versions"] == [version]
        assert_error(client.get(f"{ORDERS}/{order['id']}", headers=other), 404, "NOT_FOUND")
        assert_error(submit(client, url, headers), 502, "AI_FAILED")
        assert len(client.get(ORDERS, headers=headers).json()) == 2
    available = json.loads(calls[1]["messages"][1]["content"])["availableServices"]
    assert {service["id"] for service in available} == {service["id"] for service in catalog}
    assert json.loads(calls[2]["messages"][1]["content"])["selectedService"] == catalog[1]


def test_failed_imports_leave_no_partial_records(migrated_database, provider):
    provider(
        completion(SERVICES_AI), completion(dict(ORDER_AI, detectedStage="changes_requested", proposal=CONTENT)),
        completion({"services": []}), httpx2.Response(503),
    )
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        with client.app.state.engine.begin() as connection:
            connection.execute(text("ALTER TABLE services ADD CHECK (name <> 'Дизайн')"))
            connection.execute(text("ALTER TABLE proposal_versions ADD CHECK (version <> 1)"))
        assert_error(submit(client, f"{SERVICES}/import", headers), 503, "SERVICE_UNAVAILABLE")
        assert_error(submit(client, f"{ORDERS}/import", headers), 503, "SERVICE_UNAVAILABLE")
        assert_error(submit(client, f"{SERVICES}/import", headers), 422, "VALIDATION_ERROR")
        assert_error(submit(client, f"{ORDERS}/import", headers), 502, "AI_FAILED")
        assert client.get(SERVICES, headers=headers).json() == []
        assert client.get(ORDERS, headers=headers).json() == []
        assert_record_counts(client, 0)


def test_enhance_description_contract_permissions_and_limits(migrated_database, provider, monkeypatch):
    enhanced = {"text": "Один раунд правок. Сдача в MP4."}
    calls = provider(*[completion(enhanced) for _ in range(4)], httpx2.Response(503))
    monkeypatch.setenv("AI_RATE_LIMIT_PER_SESSION_MINUTE", "5")
    path = f"{API}/ai/enhance-description"
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        service = add_service(client, headers, description=DICTATION["currentText"])
        assert_error(client.post(path, json=dict(DICTATION, kind="service")), 401, "UNAUTHORIZED")
        for invalid in (dict(DICTATION, kind="other"), dict(DICTATION, kind="service", dictation="  ")):
            assert_error(client.post(path, headers=headers, json=invalid), 422, "VALIDATION_ERROR")
        for kind in ("service", "order", "change_item", "conditions"):
            payload = dict(DICTATION, kind=kind)
            if kind == "change_item":
                payload["currentText"] = ""
            result = client.post(path, headers=headers, json=payload)
            assert result.status_code == 200 and result.json() == enhanced
        assert client.get(f"{SERVICES}/{service['id']}", headers=headers).json() == service
        assert_error(client.post(path, headers=headers, json=payload), 502, "AI_FAILED")
        limited = client.post(path, headers=headers, json=payload)
        assert_error(limited, 429, "RATE_LIMITED")
        assert int(limited.headers["Retry-After"]) > 0
        assert len(calls) == 5
        assert json.loads(calls[2]["messages"][1]["content"])["currentText"] == ""


def screenshot(format_name="PNG", *, color="navy", width=16, size=None):
    image = BytesIO()
    source = Image.new("RGB", (width, 16), color)
    source.save(image, format=format_name)
    if size is not None:
        padding = PngInfo()
        padding.add(b"npAd", bytes(size - image.tell() - 12))
        image = BytesIO()
        source.save(image, format="PNG", pnginfo=padding)
        assert image.tell() == size
    return image.getvalue()


def test_files_only_and_revise_command_preserve_version_history(migrated_database, provider, monkeypatch):
    commands = "Удали второй пункт, за первый поставь 1500 рублей, добавь анимацию при прокрутке"
    original = dict(CONTENT, items=[CHANGE, dict(CHANGE, title="Титр", price=0)], conditions="Два раунда")

    async def revised_command():
        kept, removed = v1["items"]
        return completion(dict(original, items=[
            dict(kept, price=1500, priceEvidence="за первый поставь 1500 рублей"),
            dict(CHANGE, title="Анимация при прокрутке", id=None),
        ], removedItems=[{"id": removed["id"], "evidence": "Удали второй пункт"}]))

    failed = httpx2.Response(503)
    calls = provider(
        failed, completion(SERVICES_AI), failed,
        completion(dict(ORDER_AI, detectedStage="changes_requested", proposal=CONTENT)), failed, completion(original),
        completion({"text": commands}), failed, completion({"text": commands}), revised_command,
        completion(CONTENT),
    )
    monkeypatch.setenv("AI_RATE_LIMIT_PER_SESSION_MINUTE", "15")
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        other = auth(issue_token(client))
        formats = ["PNG", "JPEG", "WEBP"] * 3 + ["PNG"]
        images = [
            ("files", (f"{index}", screenshot(fmt, color=(index * 20, 100, 200)),
                       "application/octet-stream" if index == 0 else f"image/{fmt.lower()}"))
            for index, fmt in enumerate(formats)
        ]
        assert len({part[1][1] for part in images}) == 10
        corrupt = images[:9] + [("files", ("last.png", b"invalid", "image/png"))]

        def reject_before_save(path, fields=(), *, ai_failure=True):
            count = len(calls)
            assert_error(client.post(path, files=images + list(fields)), 401, "UNAUTHORIZED")
            assert_error(client.post(path, headers=headers, files=corrupt + list(fields)), 400, "BAD_INPUT")
            assert len(calls) == count
            if ai_failure:
                assert_error(client.post(path, headers=headers, files=images + list(fields)), 502, "AI_FAILED")

        service_import = f"{SERVICES}/import"
        reject_before_save(service_import)
        assert client.get(SERVICES, headers=headers).json() == []
        assert client.post(service_import, headers=headers, files=images).status_code == 201
        assert len(client.get(SERVICES, headers=headers).json()) == len(SERVICES_AI["services"])
        assert client.get(SERVICES, headers=other).json() == []

        order_import = f"{ORDERS}/import"
        extra = [("text", (None, "Заказ и правки"))]
        reject_before_save(order_import, extra)
        assert client.get(ORDERS, headers=headers).json() == []
        assert_record_counts(client, 0)
        imported = client.post(order_import, headers=headers, files=images + extra)
        assert imported.status_code == 201
        saved = imported.json()
        assert saved["order"]["serviceId"] is None
        assert client.get(f"{ORDERS}/{saved['order']['id']}", headers=headers).json()["proposals"] == [saved["proposal"]]
        assert client.get(f"{API}/proposals/{saved['proposal']['id']}", headers=headers).json()["versions"] == [saved["version"]]
        assert client.get(ORDERS, headers=other).json() == []

        order_path = f"{ORDERS}/{add_order(client, headers)['id']}"
        create_path = f"{order_path}/proposals"
        assert_error(client.post(create_path, headers=other, files=images), 404, "NOT_FOUND")
        reject_before_save(create_path)
        assert client.get(create_path, headers=headers).json() == []
        assert_record_counts(client, 1)
        response = client.post(create_path, headers=headers, files=images)
        assert response.status_code == 201
        v1 = response.json()["version"]
        count = len(calls)
        assert client.post(create_path, headers=headers, files=images).status_code == 409
        assert len(calls) == count
        path = f"{API}/proposals/{v1['proposalId']}"
        revise_path = f"{path}/revise"
        version_field = [("expectedVersionId", (None, v1["id"]))]
        assert_error(client.post(revise_path, headers=other, files=images + version_field), 404, "NOT_FOUND")
        assert_error(client.post(revise_path, headers=headers, files=images), 422, "VALIDATION_ERROR")
        assert len(calls) == count
        reject_before_save(revise_path, version_field)
        assert client.get(path, headers=headers).json()["versions"] == [v1]
        response = client.post(revise_path, headers=headers, files=images + version_field)
        assert response.status_code == 200
        v2 = response.json()["version"]
        assert v2["version"] == 2 and v2["conditions"] == v1["conditions"]
        assert v2["items"][0] == dict(v1["items"][0], price=1500)
        assert v2["items"][1]["id"] not in {item["id"] for item in v1["items"]}
        assert v2["items"][1]["title"] == "Анимация при прокрутке" and v2["items"][1]["price"] is None
        assert client.get(path, headers=headers).json()["versions"] == [v1, v2]
        count = len(calls)
        assert_error(client.post(revise_path, headers=headers, files=images + version_field), 409, "VERSION_CONFLICT")
        assert len(calls) == count
        assert client.get(path, headers=headers).json()["versions"] == [v1, v2]
        assert action(client, path, headers, v2["id"], "publish", format="text").status_code == 200
        assert action(client, path, headers, v2["id"], "approve").status_code == 200
        assert submit(client, f"{order_path}/proposals", headers).status_code == 201
    for index in (0, 1, 2, 3, 4, 5, 6, 8):
        parts = calls[index]["messages"][1]["content"]
        urls = [part["image_url"]["url"] for part in parts[1:]]
        assert [url.split(";")[0] for url in urls] == [f"data:image/{fmt.lower()}" for fmt in formats]
        assert [b64decode(url.split(",", 1)[1], validate=True) for url in urls] == [part[1][1] for part in images]
    assert json.loads(calls[3]["messages"][1]["content"][0]["text"])["text"] == "Заказ и правки"
    assert json.loads(calls[9]["messages"][1]["content"])["screenshotText"] == commands


def test_screenshot_limits_and_corrupt_image(migrated_database, provider, monkeypatch):
    calls = provider(*(completion(SERVICES_AI) for _ in range(5)))
    monkeypatch.setenv("AI_RATE_LIMIT_PER_SESSION_MINUTE", "10")
    opened = []
    spool = starlette.formparsers.SpooledTemporaryFile

    def track_file(*args, **kwargs):
        file = spool(*args, **kwargs)
        opened.append(file)
        return file

    monkeypatch.setattr(starlette.formparsers, "SpooledTemporaryFile", track_file)
    png = screenshot()

    def upload(data):
        return ("files", ("image.png", data, "application/octet-stream"))

    exact_total = [upload(screenshot(size=MAX_FILES_BYTES // 2))] * 2
    above_total = [exact_total[0], upload(screenshot(size=MAX_FILES_BYTES // 2 + 1))]
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        path = f"{SERVICES}/import"
        for files in ([upload(png)] * 10, [upload(screenshot(size=MAX_FILE))], exact_total):
            assert client.post(path, headers=headers, files=files).status_code == 201
            assert opened and all(file.closed for file in opened)
            calls[-1] = None
        for files in ([upload(png)] * 11, [upload(screenshot(size=MAX_FILE + 1))], above_total,
                      [upload(screenshot(width=MAX_IMAGE_SIDE + 1))]):
            assert_error(client.post(path, headers=headers, files=files), 413, "FILE_TOO_LARGE")
            assert all(file.closed for file in opened)
        assert_error(client.post(path, headers=headers, files=[upload(png[:40])]), 400, "BAD_INPUT")
        assert len(calls) == 3

        request = client.build_request("POST", path, headers=headers, files=[upload(png)])
        stream_headers = dict(headers, **{"Content-Type": request.headers["Content-Type"]})
        body = request.read()
        # A MIME epilogue extends the whole body without changing any file.
        exact_body = body.ljust(MAX_REQUEST, b" ")
        above_body = exact_body + b" "
        assert client.post(path, headers=stream_headers, content=exact_body).status_code == 201
        assert_error(client.post(path, headers=stream_headers, content=above_body), 413, "FILE_TOO_LARGE")

        def stream(raw):
            for offset in range(0, len(raw), 262_144):
                yield raw[offset:offset + 262_144]

        for raw, status in ((exact_body, 201), (above_body, 413)):
            streamed = client.build_request("POST", path, headers=stream_headers, content=stream(raw))
            assert "content-length" not in streamed.headers
            response = client.send(streamed)
            assert response.status_code == status
            if status == 413:
                assert_error(response, 413, "FILE_TOO_LARGE")
            assert all(file.closed for file in opened)
        request = client.build_request("POST", path, headers=headers, files=[exact_total[0]])
        stream_headers["Content-Type"] = request.headers["Content-Type"]
        body = request.read()
        assert_error(client.post(path, headers=stream_headers, content=body[:-8]), 400, "BAD_INPUT")
        assert all(file.closed for file in opened)

        async def disconnect():
            messages = iter((
                {"type": "http.request", "body": body[:1_200_000], "more_body": True},
                {"type": "http.disconnect"},
            ))

            async def receive():
                return next(messages)

            async def send(message):
                if message["type"] == "http.response.start":
                    assert message["status"] == 400

            await main.app({
                "type": "http", "method": "POST", "path": path, "root_path": "", "scheme": "http",
                "query_string": b"", "headers": [(k.lower().encode(), v.encode()) for k, v in stream_headers.items()],
                "client": ("127.0.0.1", 12345), "server": ("testserver", 80),
            }, receive, send)

        count = len(opened)
        client.portal.call(disconnect)
        assert len(opened) == count + 1 and opened[-1].closed
        assert len(calls) == 5
        assert len(client.get(SERVICES, headers=headers).json()) == 5 * len(SERVICES_AI["services"])


def test_oversize_provider_json_is_rejected_without_saving(migrated_database, provider, monkeypatch):
    calls = provider()
    monkeypatch.setattr(ai, "VISION_MAX_BODY_BYTES", 400)
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        response = client.post(f"{SERVICES}/import", headers=headers, files={"files": ("image.png", screenshot())})
        assert_error(response, 413, "FILE_TOO_LARGE")
        assert client.get(SERVICES, headers=headers).json() == []
    assert calls == []


def test_screenshot_openapi():
    paths = main.app.openapi()["paths"]
    for path, field, status in (
        ("/services/import", None, "201"),
        ("/orders/import", "serviceId", "201"),
        ("/orders/{order_id}/proposals", None, "201"),
        ("/proposals/{proposal_id}/revise", "expectedVersionId", "200"),
    ):
        operation = paths[API + path]["post"]
        schema = operation["requestBody"]["content"]["multipart/form-data"]["schema"]
        fields = schema["properties"]
        assert fields["text"]["maxLength"] == 12_000
        assert fields["files"]["maxItems"] == 10
        assert fields["files"]["items"] == {"type": "string", "format": "binary"}
        assert set(fields) == {"text", "files"} | ({field} if field else set())
        assert schema.get("required", []) == ([field] if field == "expectedVersionId" else [])
        if field:
            assert fields[field]["format"] == "uuid"
        assert {status, "400", "401", "413", "422", "502"} <= operation["responses"].keys()


def test_pdf_download_signed_access_and_draft_publication(migrated_database, provider, monkeypatch):
    provider(completion())
    monkeypatch.setenv("PUBLIC_API_BASE_URL", "https://scope.test/api/v1")
    monkeypatch.setenv("PDF_SIGNING_KEY", "test-only-pdf-signing-key-for-integration")
    with TestClient(main.app) as client:
        owner = auth(issue_token(client))
        other = auth(issue_token(client))
        order, proposal_path, version = draft(client, owner, title="Кириллица и переносы")
        version_path = f"{API}/versions/{version['id']}"
        content = content_of(version, conditions="Сдать в MP4.\nПредусмотреть два раунда.", comment="Скрытый комментарий")
        content["items"].append(dict(
            CHANGE, id=None, title="Титры", description="Длинная строка с пробелами. " * 380 + "Последние слова.", price=0,
        ))
        version = patch(client, proposal_path, owner, version["id"], content).json()["version"]

        assert_error(client.get(f"{version_path}/pdf"), 401, "UNAUTHORIZED")
        assert_error(client.get(f"{version_path}/pdf", headers=other), 404, "NOT_FOUND")
        assert_error(client.post(f"{version_path}/pdf-link", headers=other), 404, "NOT_FOUND")
        response = client.post(f"{version_path}/pdf-link", headers=owner)
        assert response.status_code == 200
        url = urlsplit(response.json()["url"])
        expires = datetime.fromisoformat(response.json()["expiresAt"])
        assert url.scheme == "https" and expires.utcoffset() == timedelta(0)
        assert 595 < (expires - datetime.now(timezone.utc)).total_seconds() <= 600

        signed = f"{url.path}?{url.query}"
        parameters = {key: values[0] for key, values in parse_qs(url.query).items()}
        original = parameters["signature"]
        altered = ("1" if original[0] == "0" else "0") + original[1:]
        assert_error(client.get(url.path, params=dict(parameters, signature=altered)), 404, "NOT_FOUND")
        wrong_version = url.path.replace(version["id"], str(uuid4()))
        assert_error(client.get(wrong_version, params=parameters), 404, "NOT_FOUND")

        newer = dict(content, conditions=content["conditions"] + "\nНужны исходники.")
        version = patch(client, proposal_path, owner, version["id"], newer).json()["version"]
        assert_error(client.get(signed), 404, "NOT_FOUND")
        url = urlsplit(client.post(f"{version_path}/pdf-link", headers=owner).json()["url"])
        signed = f"{url.path}?{url.query}"
        published = action(client, proposal_path, owner, version["id"], "publish", format="pdf")
        assert published.status_code == 200 and published.json()["proposal"]["status"] == "pending"
        assert action(client, proposal_path, owner, version["id"], "publish", format="pdf").json() == published.json()

        for response in (client.get(signed), client.get(f"{version_path}/pdf", headers=owner)):
            assert response.status_code == 200 and response.headers["Content-Type"] == "application/pdf"
            assert response.headers["Content-Disposition"] == 'inline; filename="scopediff-v1.pdf"'
            assert response.headers["Cache-Control"] == "private, no-store"
            pages = PdfReader(BytesIO(response.content)).pages
            assert len(pages) > 1
            texts = [page.extract_text() for page in pages]
            assert "Длинная строка с пробелами." in texts[0]
            assert "Последние слова." in texts[-1]
            assert all("Наименование работ" in text for text in texts)
            assert all("Документ сформирован в ScopeDiff" in text for text in texts)
            extracted = " ".join("\n".join(texts).split())
            for expected in (
                order["title"], "Смета на дополнительные работы", f"Дата формирования: {datetime.fromisoformat(version['createdAt']):%d.%m.%Y}",
                "Без доплаты", "Уточняется", "Работы с указанной стоимостью: 0 ₽", "Итого к доплате: уточняется",
                "Сдать в MP4.", "Нужны исходники.",
            ):
                assert expected in extracted
            assert extracted.count("Без доплаты") == 1
            assert "Версия 1" not in texts[0].splitlines()
            for hidden in ("Известная доплата", "Скрытый комментарий", CHANGE["reason"]):
                assert hidden not in extracted

        edited = patch(client, proposal_path, owner, version["id"], content_of(version, conditions="Заменённые условия")).json()["version"]
        assert edited["id"] != version["id"]
        assert action(client, proposal_path, owner, edited["id"], "publish", format="pdf").status_code == 200
        old_signed = client.get(signed)
        assert old_signed.status_code == 200
        old_text = " ".join(page.extract_text() for page in PdfReader(BytesIO(old_signed.content)).pages)
        assert "Нужны исходники." in old_text and "Заменённые условия" not in old_text

        class AfterExpiration(datetime):
            @classmethod
            def now(cls, tz=None):
                return expires + timedelta(seconds=5)

        monkeypatch.setattr(pdf, "datetime", AfterExpiration)
        assert_error(client.get(signed), 404, "NOT_FOUND")
