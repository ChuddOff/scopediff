from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from json import dumps
from threading import Barrier
from uuid import UUID, uuid4

from alembic import command
from api_helpers import API, assert_error, auth, issue_token
from fastapi.testclient import TestClient
from sqlalchemy import MetaData, Table, select, text

from app import main
from app.db import create_database_engine
from app.models import sessions

ORDERS = f"{API}/orders"
SERVICES = f"{API}/services"
ORDER_INPUT = {"serviceId": None, "title": "Ролик", "agreements": "", "completedWork": "", "deadline": None}
ORDER_FIELDS = set(ORDER_INPUT) | {"id", "serviceSnapshot", "externalUrl", "status", "revision", "createdAt", "updatedAt"}


def add_service(client, headers, name="Монтаж", description="Два раунда правок"):
    response = client.post(SERVICES, headers=headers, json={"name": name, "description": description})
    assert response.status_code == 201
    return response.json()


def add_order(client, headers, **fields):
    response = client.post(ORDERS, headers=headers, json={**ORDER_INPUT, **fields})
    assert response.status_code == 201
    order = response.json()
    assert order.keys() == ORDER_FIELDS
    assert UUID(order["id"]).version == 4
    assert order["status"] == "active"
    assert order["revision"] == 1
    assert order["createdAt"] == order["updatedAt"]
    assert datetime.fromisoformat(order["createdAt"]).utcoffset() == timedelta(0)
    return order


def insert_legacy_order(connection, service, **fields):
    # The running API requires the latest schema, so seed the old table directly.
    orders = Table("orders", MetaData(), autoload_with=connection)
    return connection.execute(orders.insert().values(
        id=uuid4(), session_id=connection.execute(select(sessions.c.id)).scalar_one(),
        service_id=UUID(service["id"]), service_snapshot=service, title="Ролик", **fields,
    ).returning(*orders.c)).mappings().one()


def test_upgrade_existing_catalog_and_restart(database_schema):
    command.upgrade(database_schema, "0001_sessions_and_services")
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        service = add_service(client, headers)

    command.upgrade(database_schema, "head")
    command.upgrade(database_schema, "head")
    command.check(database_schema)
    engine = create_database_engine()
    try:
        with engine.connect() as connection:
            assert connection.scalar(text("SELECT version_num FROM alembic_version")) == "0005_order_external_url"
    finally:
        engine.dispose()

    with TestClient(main.app) as client:
        assert client.get(f"{API}/health").json() == {"status": "ok"}
        assert client.get(SERVICES, headers=headers).json() == [service]
        assert client.get(ORDERS, headers=headers).json() == []
        order = add_order(client, headers, serviceId=service["id"])
        assert order["serviceSnapshot"] == service

    with TestClient(main.app) as client:
        assert client.get(SERVICES, headers=headers).json() == [service]
        assert client.get(ORDERS, headers=headers).json() == [{**order, "openProposalStatus": None}]
        assert client.get(f"{ORDERS}/{order['id']}", headers=headers).json() == {"order": order, "proposals": []}


def test_upgrade_preserves_existing_order_and_legacy_client(database_schema):
    command.upgrade(database_schema, "0004_public_approval")
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        service = add_service(client, headers)

    engine = create_database_engine()
    try:
        with engine.begin() as connection:
            before = insert_legacy_order(
                connection, service,
                agreements="Смонтировать ролик", completed_work="Ролик готов", deadline=date(2028, 2, 29),
                revision=2, status="completed",
            )
            assert "external_url" not in before
            order_id = before["id"]

        command.upgrade(database_schema, "head")

        with engine.connect() as connection:
            orders = Table("orders", MetaData(), autoload_with=connection)
            column = orders.c.external_url
            assert column.type.length == 2048
            assert column.nullable and column.server_default is None
            after = connection.execute(select(orders).where(orders.c.id == order_id)).mappings().one()
            assert dict(after) == {**before, "external_url": None}
    finally:
        engine.dispose()

    path = f"{ORDERS}/{order_id}"
    saved = {
        "id": str(order_id), "serviceId": service["id"], "serviceSnapshot": service, "title": before["title"],
        "agreements": before["agreements"], "completedWork": before["completed_work"], "externalUrl": None,
        "deadline": before["deadline"].isoformat(), "revision": before["revision"], "status": before["status"],
        "createdAt": before["created_at"].isoformat().replace("+00:00", "Z"),
        "updatedAt": before["updated_at"].isoformat().replace("+00:00", "Z"),
    }
    with TestClient(main.app) as client:
        assert client.get(path, headers=headers).json() == {"order": saved, "proposals": []}
        assert client.get(ORDERS, headers=headers).json() == [{**saved, "openProposalStatus": None}]
        response = client.patch(path, headers=headers, json={"title": "Новый заголовок"})
        assert response.status_code == 200
        assert response.json() == {**saved, "title": "Новый заголовок", "updatedAt": response.json()["updatedAt"]}


def test_order_lifecycle_and_service_snapshots(migrated_database):
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        plain = add_order(client, headers)
        assert plain["serviceId"] is plain["serviceSnapshot"] is None
        service = add_service(client, headers)
        order = add_order(client, headers, serviceId=service["id"], deadline="2028-02-29")
        order_path = f"{ORDERS}/{order['id']}"
        plain_path = f"{ORDERS}/{plain['id']}"
        service_path = f"{SERVICES}/{service['id']}"
        assert order["serviceSnapshot"] == service
        assert order["deadline"] == "2028-02-29"
        listing = client.get(ORDERS, headers=headers)
        assert listing.status_code == 200
        assert listing.json() == [{**item, "openProposalStatus": None} for item in (order, plain)]

        renamed = client.patch(plain_path, headers=headers, json={"title": "Новая обложка"})
        assert renamed.status_code == 200
        assert renamed.json() == {**plain, "title": "Новая обложка", "updatedAt": renamed.json()["updatedAt"]}
        assert datetime.fromisoformat(renamed.json()["updatedAt"]) > datetime.fromisoformat(plain["updatedAt"])
        assert client.get(ORDERS, headers=headers).json()[0]["id"] == plain["id"]

        patch = {"agreements": "Смонтировать ролик", "completedWork": "Есть черновик", "deadline": None}
        edited = client.patch(order_path, headers=headers, json=patch)
        assert edited.status_code == 200
        assert edited.json() == {**order, **patch, "revision": 2, "updatedAt": edited.json()["updatedAt"]}
        current = edited.json()
        for no_op in ({}, patch, {"serviceId": service["id"]}):
            assert client.patch(order_path, headers=headers, json=no_op).json() == current

        updated_service = client.patch(service_path, headers=headers, json={"description": "Один раунд правок"})
        assert updated_service.status_code == 200
        assert updated_service.json()["description"] == "Один раунд правок"
        assert client.get(order_path, headers=headers).json() == {"order": current, "proposals": []}
        assert client.patch(order_path, headers=headers, json={"serviceId": service["id"]}).json() == current
        assert client.delete(service_path, headers=headers).status_code == 204
        current = {**current, "serviceId": None}
        assert client.get(order_path, headers=headers).json() == {"order": current, "proposals": []}

        cleared = client.patch(order_path, headers=headers, json={"serviceId": None})
        assert cleared.status_code == 200
        assert cleared.json() == {**current, "serviceSnapshot": None, "revision": 3, "updatedAt": cleared.json()["updatedAt"]}
        assert client.patch(order_path, headers=headers, json={"serviceId": None}).json() == cleared.json()

        first = add_service(client, headers, "Съёмка", "Съёмочный день")
        second = add_service(client, headers, "Дизайн", "Один макет")
        attached = client.patch(order_path, headers=headers, json={"serviceId": first["id"]}).json()
        assert attached["serviceSnapshot"] == first and attached["revision"] == 4
        changed = client.patch(order_path, headers=headers, json={"serviceId": second["id"], "deadline": "2030-01-02"}).json()
        assert changed["serviceId"] == second["id"] and changed["serviceSnapshot"] == second
        assert changed["revision"] == 5 and changed["deadline"] == "2030-01-02"
        detached = client.patch(order_path, headers=headers, json={"serviceId": None}).json()
        assert detached["serviceId"] is detached["serviceSnapshot"] is None
        assert detached["revision"] == 6
        assert detached["createdAt"] == order["createdAt"]

        for status in ("completed", "active"):
            response = client.patch(order_path, headers=headers, json={"status": status})
            assert response.status_code == 200
            assert response.json() == {**detached, "status": status, "updatedAt": response.json()["updatedAt"]}
            assert datetime.fromisoformat(response.json()["updatedAt"]) > datetime.fromisoformat(detached["updatedAt"])
            assert client.get(ORDERS, headers=headers).json()[0]["status"] == status
            detached = response.json()


def test_order_session_isolation_and_atomic_errors(migrated_database):
    with TestClient(main.app) as client:
        owner = auth(issue_token(client))
        other = auth(issue_token(client))
        service = add_service(client, other)
        order = add_order(client, owner)
        path = f"{ORDERS}/{order['id']}"
        assert client.get(ORDERS, headers=other).json() == []
        for service_id in (service["id"], str(uuid4())):
            rejected = {**ORDER_INPUT, "serviceId": service_id, "title": "Посторонний заказ"}
            assert_error(client.post(ORDERS, headers=owner, json=rejected), 404, "NOT_FOUND")
            assert_error(client.patch(path, headers=owner, json=rejected), 404, "NOT_FOUND")
            assert client.get(path, headers=owner).json()["order"] == order
            assert client.get(ORDERS, headers=owner).json() == [{**order, "openProposalStatus": None}]

        for method, url, kwargs in (
            ("get", ORDERS, {}), ("post", ORDERS, {"json": ORDER_INPUT}),
            ("get", path, {}), ("patch", path, {"json": {"title": "Другое"}}), ("delete", path, {}),
        ):
            assert_error(client.request(method, url, headers=auth("invalid"), **kwargs), 401, "UNAUTHORIZED")
            if url == path:
                assert_error(client.request(method, url, headers=other, **kwargs), 404, "NOT_FOUND")

        response = client.delete(path, headers=owner)
        assert response.status_code == 204 and response.content == b""
        assert_error(client.get(path, headers=owner), 404, "NOT_FOUND")
        assert_error(client.delete(path, headers=owner), 404, "NOT_FOUND")
        assert client.get(ORDERS, headers=owner).json() == []


def test_order_validation_boundaries(migrated_database):
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        bounds = {"title": "А" * 160, "agreements": "а" * 12000, "completedWork": "б" * 12000}
        order = add_order(client, headers, **bounds)
        path = f"{ORDERS}/{order['id']}"
        for field, value in (
            ("title", ""), ("title", "А" * 161), ("title", None),
            ("agreements", "а" * 12001), ("completedWork", "б" * 12001),
            ("agreements", None), ("completedWork", None), ("completedWork", "\x00"),
            ("deadline", "2027-02-29"), ("deadline", "2028-2-29"),
            ("deadline", "2028-02-29T00:00:00Z"), ("deadline", 0), ("deadline", "0"),
            ("serviceId", "invalid"), ("completed_work", "snake_case"), ("revision", 5),
        ):
            assert_error(client.post(ORDERS, headers=headers, json={**ORDER_INPUT, field: value}), 422, "VALIDATION_ERROR")
            assert_error(client.patch(path, headers=headers, json={field: value}), 422, "VALIDATION_ERROR")
        minimal = client.post(ORDERS, headers=headers, json={"title": "Неполный"})
        assert minimal.status_code == 201
        assert minimal.json().keys() == ORDER_FIELDS
        assert {field: minimal.json()[field] for field in ORDER_INPUT} == {**ORDER_INPUT, "title": "Неполный"}
        assert_error(client.post(ORDERS, headers=headers, json={**ORDER_INPUT, "status": "completed"}), 422, "VALIDATION_ERROR")
        for value in (None, "draft"):
            assert_error(client.patch(path, headers=headers, json={"status": value}), 422, "VALIDATION_ERROR")
        assert_error(client.get(f"{ORDERS}/invalid", headers=headers), 422, "VALIDATION_ERROR")
        assert client.get(path, headers=headers).json()["order"] == order
        shortest = client.patch(path, headers=headers, json={"title": "А", "agreements": "", "completedWork": ""})
        assert shortest.status_code == 200


def test_external_url_order_lifecycle(migrated_database):
    http_url = "http://example.com:8080/tasks/42?tab=files#latest"
    https_url = "https://пример.рф/заказы/42?tab=%20#обзор"
    longest = http_url + "а" * (2048 - len(http_url))
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        other = auth(issue_token(client))
        plain = add_order(client, headers)
        explicit_null = add_order(client, headers, externalUrl=None)
        linked = add_order(client, headers, externalUrl=f" \t{http_url}\r\n ")
        maximum = add_order(client, headers, externalUrl=f" {longest} ")
        assert plain["externalUrl"] is explicit_null["externalUrl"] is None
        assert linked["externalUrl"] == http_url
        assert maximum["externalUrl"] == longest
        path = f"{ORDERS}/{linked['id']}"

        assert client.get(ORDERS, headers=headers).json() == [
            {**order, "openProposalStatus": None} for order in (maximum, linked, explicit_null, plain)
        ]
        assert client.get(path, headers=headers).json() == {"order": linked, "proposals": []}
        assert client.get(ORDERS, headers=other).json() == []
        assert_error(client.get(path, headers=other), 404, "NOT_FOUND")
        assert_error(client.patch(path, headers=other, json={"externalUrl": https_url}), 404, "NOT_FOUND")
        assert client.patch(path, headers=headers, json={}).json() == linked
        assert client.patch(path, headers=headers, json={"externalUrl": f" {http_url} "}).json() == linked

        for value in (https_url, longest, None):
            response = client.patch(path, headers=headers, json={"externalUrl": value})
            assert response.status_code == 200
            changed = response.json()
            assert changed == {**linked, "externalUrl": value, "updatedAt": changed["updatedAt"]}
            assert datetime.fromisoformat(changed["updatedAt"]) > datetime.fromisoformat(linked["updatedAt"])
            assert client.get(path, headers=headers).json() == {"order": changed, "proposals": []}
            assert client.get(ORDERS, headers=headers).json()[0] == {**changed, "openProposalStatus": None}
            linked = changed

        context = client.patch(path, headers=headers, json={"agreements": "ТЗ принято", "externalUrl": https_url})
        assert context.status_code == 200
        assert context.json()["revision"] == linked["revision"] + 1
        assert context.json()["externalUrl"] == https_url
        omitted = client.patch(path, headers=headers, json={"title": "Новое название"})
        assert omitted.status_code == 200
        assert omitted.json()["externalUrl"] == https_url


def test_invalid_external_urls_are_rejected_by_post_and_patch(migrated_database):
    url = "https://example.com/"
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        order = add_order(client, headers, externalUrl=url)
        path = f"{ORDERS}/{order['id']}"
        for value in (
            url + "x" * (2049 - len(url)), "", " \t ", "/order/10", "//example.com/",
            "https:///order/10", "https://bad_host/", "https://-example.com/", "https://example..com/",
            "https://127.0.0.256/", "https://[:::1]/", "https://example.com:abc/", "https://example.com:65536/",
            "https://example.com:/", "https://user@example.com/", "https://example.com/x\ny", "https://example.com/%PQ",
            "https://example.com/\x00", "https://example.com/\ud800", 5,
            "javascript:alert(1)", "data:text/plain,hello", "file:///etc/hosts",
        ):
            # Escaped JSON also exercises an unpaired surrogate that the HTTP client cannot encode directly.
            payload = dumps({"title": "Изменённое название", "externalUrl": value})
            for method, target in (("POST", ORDERS), ("PATCH", path)):
                response = client.request(method, target, headers={**headers, "Content-Type": "application/json"}, content=payload)
                assert_error(response, 422, "VALIDATION_ERROR")
                assert "ссылку на заказ" in response.json()["error"]["message"]
            assert client.get(path, headers=headers).json() == {"order": order, "proposals": []}
        assert client.get(ORDERS, headers=headers).json() == [{**order, "openProposalStatus": None}]


def test_concurrent_patches_keep_both_context_changes(migrated_database):
    with TestClient(main.app) as client:
        headers = auth(issue_token(client))
        order = add_order(client, headers)
        path = f"{ORDERS}/{order['id']}"
        start = Barrier(2, timeout=5)

        def patch(payload):
            start.wait()
            return client.patch(path, headers=headers, json=payload)

        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(patch, ({"agreements": "Есть ТЗ"}, {"completedWork": "Есть черновик"})))
        assert [response.status_code for response in responses] == [200, 200]
        assert sorted(response.json()["revision"] for response in responses) == [2, 3]
        current = client.get(path, headers=headers).json()["order"]
        assert current["agreements"] == "Есть ТЗ"
        assert current["completedWork"] == "Есть черновик"
        assert current["revision"] == 3


def test_orders_openapi_matches_contract():
    schema = main.app.openapi()
    collection = schema["paths"][ORDERS]
    item = schema["paths"][f"{ORDERS}/{{order_id}}"]
    expected = [
        (collection["get"], {"200", "401", "503"}, "OrderSummary"),
        (collection["post"], {"201", "401", "404", "422", "503"}, "Order"),
        (item["get"], {"200", "401", "404", "422", "503"}, "OrderDetail"),
        (item["patch"], {"200", "401", "404", "409", "422", "503"}, "Order"),
        (item["delete"], {"204", "401", "404", "422", "503"}, None),
    ]
    for operation, statuses, model in expected:
        assert operation["security"] == [{"HTTPBearer": []}]
        assert operation["responses"].keys() == statuses
        response = operation["responses"][min(statuses)]
        if model is None:
            assert "content" not in response
        else:
            output = response["content"]["application/json"]["schema"]
            if model == "OrderSummary":
                assert output["type"] == "array"
                output = output["items"]
            assert output["$ref"] == f"#/components/schemas/{model}"

    models = schema["components"]["schemas"]
    assert models["Order"]["properties"].keys() == ORDER_FIELDS
    assert models["OrderSummary"]["properties"].keys() == ORDER_FIELDS | {"openProposalStatus"}
    assert models["OrderDetail"]["properties"].keys() == {"order", "proposals"}
    assert models["OrderDetail"]["properties"]["order"]["$ref"] == "#/components/schemas/Order"
    assert models["OrderDetail"]["properties"]["proposals"]["items"]["$ref"] == "#/components/schemas/Proposal"
    assert models["OrderInput"]["required"] == ["title"]
    assert set(models["Order"]["required"]) == ORDER_FIELDS
    patch = models["OrderPatch"]
    assert "required" not in patch
    assert patch["properties"].keys() == set(ORDER_INPUT) | {"status", "externalUrl"}
    assert patch["properties"]["deadline"]["anyOf"] == [{"type": "string", "format": "date"}, {"type": "null"}]
    assert patch["properties"]["status"]["enum"] == ["active", "completed"]
    for name in ("Order", "OrderSummary", "OrderInput", "OrderPatch"):
        model = models[name]
        assert model["properties"]["externalUrl"]["anyOf"] == [{"type": "string", "maxLength": 2048}, {"type": "null"}]
        assert ("externalUrl" in model.get("required", ())) == (name in ("Order", "OrderSummary"))
