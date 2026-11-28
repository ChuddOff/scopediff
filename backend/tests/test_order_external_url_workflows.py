import json
from io import BytesIO
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from api_helpers import API, assert_error, auth, issue_token
from fastapi.testclient import TestClient
from pypdf import PdfReader
from test_manual_orders import ORDERS, add_service
from test_proposal_drafts import CHANGE, REQUESTED, completion, provider
from test_proposal_workflow import action, content_of, draft, revise
from test_public_approval import ORIGIN, publish, respond

from app import main


@pytest.fixture
def external_url():
    return f"https://{uuid4().hex}.private-order.example/brief"


@pytest.fixture
def public_address(monkeypatch):
    monkeypatch.setenv("PUBLIC_API_BASE_URL", ORIGIN + API)
    monkeypatch.setenv("PDF_SIGNING_KEY", "synthetic-stage-019-key-for-local-tests")


@pytest.mark.parametrize("approval_path", ["owner", "public"])
def test_external_url_change_keeps_published_version_approvable(
    migrated_database, provider, public_address, external_url, approval_path,
):
    provider(completion())
    with TestClient(main.app) as owner:
        headers = auth(issue_token(owner))
        order, path, version = draft(owner, headers, externalUrl="https://original.example/brief")
        order_path = f"{ORDERS}/{order['id']}"
        _, public = publish(owner, headers, path, version)

        changed = owner.patch(order_path, headers=headers, json={"externalUrl": external_url})
        assert changed.status_code == 200
        assert changed.json()["externalUrl"] == external_url
        assert changed.json()["revision"] == version["baseOrderRevision"] == order["revision"]

        if approval_path == "owner":
            approval = action(owner, path, headers, version["id"], "approve")
        else:
            browser = TestClient(main.app)
            approval = respond(browser, public, version, action="approve")
        assert approval.status_code == 200, approval.text

        response = owner.get(order_path, headers=headers)
        assert response.status_code == 200
        saved = response.json()
        assert saved["order"]["externalUrl"] == external_url
        assert saved["order"]["revision"] == order["revision"] + 1
        proposal, = saved["proposals"]
        assert proposal["status"] == "approved"
        assert proposal["publishedVersionId"] == proposal["approvedVersionId"] == version["id"]

        edited = owner.patch(order_path, headers=headers, json={"completedWork": "Сдан мастер-файл"})
        assert edited.status_code == 200
        assert edited.json()["completedWork"] == "Сдан мастер-файл"
        assert edited.json()["externalUrl"] == external_url
        completed = owner.patch(order_path, headers=headers, json={"status": "completed"})
        assert completed.status_code == 200
        assert completed.json()["status"] == "completed"
        assert completed.json()["externalUrl"] == external_url
        assert owner.get(order_path, headers=headers).json()["order"] == completed.json()


def test_external_url_and_agreements_patch_conflicts_with_published_version(
    migrated_database, provider, public_address, external_url,
):
    provider(completion())
    with TestClient(main.app) as owner:
        headers = auth(issue_token(owner))
        foreign = auth(issue_token(owner))
        order, path, version = draft(owner, headers, agreements="Вертикальный ролик")
        order_path = f"{ORDERS}/{order['id']}"
        _, public = publish(owner, headers, path, version)

        changes = {"externalUrl": external_url, "agreements": "Вертикальный и квадратный ролики"}
        response = owner.patch(order_path, headers=headers, json=changes)
        assert response.status_code == 200
        updated = response.json()
        assert updated["agreements"] == changes["agreements"]
        assert updated["externalUrl"] == external_url
        assert updated["revision"] == version["baseOrderRevision"] + 1

        assert_error(owner.get(order_path, headers=foreign), 404, "NOT_FOUND")
        replacement = {"externalUrl": "https://replacement.example/brief"}
        assert_error(owner.patch(order_path, headers=foreign, json=replacement), 404, "NOT_FOUND")
        assert_error(action(owner, path, headers, version["id"], "approve"), 409, "ORDER_CHANGED")
        browser = TestClient(main.app)
        assert_error(respond(browser, public, version, action="approve"), 409, "ORDER_CHANGED")

        saved = owner.get(order_path, headers=headers).json()
        assert saved["order"] == updated
        proposal, = saved["proposals"]
        assert proposal["status"] == "pending" and proposal["approvedVersionId"] is None
        assert owner.get(path, headers=headers).json()["versions"] == [version]


def test_external_url_stays_private_in_public_proposal_and_pdf(
    migrated_database, provider, public_address, external_url,
):
    provider(completion())
    with TestClient(main.app) as owner:
        headers = auth(issue_token(owner))
        order, path, version = draft(owner, headers, title="Приёмка ролика", externalUrl=external_url)
        page, public = publish(owner, headers, path, version)
        saved = owner.get(f"{ORDERS}/{order['id']}", headers=headers).json()
        assert saved["order"]["externalUrl"] == external_url

        browser = TestClient(main.app)
        document = browser.get(public)
        assert document.status_code == 200
        assert document.json()["versionId"] == version["id"]
        assert document.json()["orderTitle"] == order["title"]
        html = browser.get(page)
        assert html.status_code == 200
        assert order["title"] in html.text
        private_host = urlsplit(external_url).hostname
        for body in (document.text, html.text):
            assert "externalUrl" not in body and "external_url" not in body
            assert private_host not in body

        pdf_path = f"{API}/versions/{version['id']}"
        pdf_link = owner.post(f"{pdf_path}/pdf-link", headers=headers)
        assert pdf_link.status_code == 200
        signed_url = pdf_link.json()["url"]
        assert private_host not in signed_url
        for pdf in (owner.get(f"{pdf_path}/pdf", headers=headers), browser.get(signed_url)):
            assert pdf.status_code == 200
            assert pdf.headers["content-type"] == "application/pdf"
            pages = PdfReader(BytesIO(pdf.content)).pages
            extracted = " ".join(" ".join(page.extract_text() for page in pages).split())
            assert order["title"] in extracted
            assert private_host not in "".join(extracted.split())


def test_external_url_stays_out_of_proposal_ai_context(migrated_database, provider, external_url):
    async def revised_proposal():
        extra_item = dict(CHANGE, id=None, title="Субтитры")
        return completion(content_of(version, items=[*version["items"], extra_item]))

    calls = provider(completion(), revised_proposal)
    remarks = "Добавьте субтитры"
    with TestClient(main.app) as owner:
        headers = auth(issue_token(owner))
        service = add_service(owner, headers)
        order, path, version = draft(
            owner, headers, serviceId=service["id"], externalUrl=external_url,
            agreements="Один вертикальный ролик", completedWork="Отправлен монтаж", deadline="2028-02-29",
        )
        response = revise(owner, path, headers, version["id"], remarks)
        assert response.status_code == 200, response.text
        result = response.json()["version"]
        assert result["version"] == 2 and result["items"][-1]["title"] == "Субтитры"
        assert owner.get(f"{ORDERS}/{order['id']}", headers=headers).json()["order"]["externalUrl"] == external_url

    assert len(calls) == 2
    for request in calls:
        wire = json.dumps(request)
        assert "externalUrl" not in wire and "external_url" not in wire
        assert urlsplit(external_url).hostname not in wire
    create_context, revise_context = (json.loads(request["messages"][1]["content"]) for request in calls)
    assert create_context == {
        "serviceSnapshot": service,
        "agreements": order["agreements"],
        "completedWork": order["completedWork"],
        "deadline": order["deadline"],
        "approvedVersions": [],
        "requestedChanges": REQUESTED,
    }
    assert revise_context == {**create_context, "requestedChanges": remarks, "currentVersion": version}
