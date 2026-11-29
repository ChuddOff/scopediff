"""Run the PNG import through the public LeCodes Player and clean up the test order.

Run with Python, Playwright, Chrome and a synthetic PNG containing an order brief.
Use --bundle to exercise a local candidate in the same Player before publishing.
Set SCOPEDIFF_QA_SESSION to reuse an empty test session if session creation is rate-limited.
"""

import argparse
import os
from pathlib import Path

from playwright.sync_api import sync_playwright


ORIGIN = "https://oegpwopq.le.codes"
API = "https://scopediff-api-andor.msk1.amvera.tech/api/v1"
VIEWPORT = {"width": 600, "height": 850}


def verify_import(page, screenshot, bundle, proof, test_session):
    if bundle:
        page.route(ORIGIN + "/app.js", lambda route: route.fulfill(
            path=bundle, content_type="application/javascript",
        ))
    if test_session:
        page.route(API + "/session", lambda route: route.fulfill(status=201,
            headers={"Access-Control-Allow-Origin": ORIGIN}, json={"token": test_session}))

    def is_response(path, method):
        return lambda response: response.url == API + path and response.request.method == method

    session = None
    order_url = None
    try:
        with page.expect_response(is_response("/session", "POST"), timeout=20_000) as opened:
            page.goto(ORIGIN + "/player/?src=/app.js", wait_until="domcontentloaded")
            assert opened.value.status == 201, f"Session returned HTTP {opened.value.status}"
            with page.expect_response(is_response("/orders", "GET"), timeout=20_000) as initial:
                session = opened.value.json()["token"]
        assert initial.value.status == 200 and initial.value.json() == [], "Use an empty QA session"
        page.wait_for_timeout(800)
        # The Web Player draws the app on a canvas without DOM controls.
        for position in ((304, 557), (306, 750), (200, 399)):
            page.mouse.click(*position)
            page.wait_for_timeout(250)
        with page.expect_file_chooser() as chooser:
            page.mouse.click(300, 333)
        chooser.value.set_files(str(screenshot.resolve()))
        page.wait_for_timeout(500)
        with page.expect_response(lambda response: response.url.startswith(API + "/orders/")
                                  and response.request.method == "GET", timeout=110_000) as card:
            with page.expect_response(is_response("/orders/import", "POST"), timeout=100_000) as saved:
                page.mouse.click(300, 813)
            assert saved.value.status == 201, f"Import returned HTTP {saved.value.status}"
            order = saved.value.json()["order"]
            order_path = "/orders/" + order["id"]
            order_url = API + order_path
        assert card.value.status == 200 and card.value.url == order_url, "Imported order did not open"
        assert order["title"].strip(), "Order title is empty"
        request = saved.value.request
        assert request.header_value("authorization") == f"Bearer {session}", "Missing session on import"
        content_type = request.header_value("content-type") or ""
        assert content_type.startswith("multipart/form-data;") and "boundary=" in content_type
        page.wait_for_timeout(800)
        if proof:
            page.screenshot(path=str(proof / "web-import-card.png"))

        # Reload the Player, then open the saved order from the list.
        with page.expect_response(is_response("/orders", "GET")) as loaded:
            page.reload(wait_until="domcontentloaded")
        assert any(row["id"] == order["id"] for row in loaded.value.json())
        page.wait_for_timeout(900)
        with page.expect_response(is_response(order_path, "GET")) as reopened:
            page.mouse.click(300, 240)
        assert reopened.value.status == 200
        assert reopened.value.json()["order"]["id"] == order["id"]
        if proof:
            page.wait_for_timeout(650)
            page.screenshot(path=str(proof / "web-import-reopened.png"))
    except Exception:
        if proof:
            page.screenshot(path=str(proof / "web-import-failure.png"))
        raise
    finally:
        if order_url:
            headers = {"Authorization": f"Bearer {session}"}
            assert page.request.delete(order_url, headers=headers).status == 204
            assert page.request.get(order_url, headers=headers).status == 404


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("screenshot", type=Path, help="PNG of a synthetic order brief")
    parser.add_argument("--bundle", type=Path, help="candidate app.js to serve in the Player")
    parser.add_argument("--proof", type=Path, help="directory for browser screenshots")
    args = parser.parse_args()
    if args.proof:
        args.proof.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        with playwright.chromium.launch(channel="chrome") as browser:
            verify_import(browser.new_page(viewport=VIEWPORT), args.screenshot, args.bundle, args.proof,
                          os.environ.get("SCOPEDIFF_QA_SESSION"))
    print("Player: multipart with Bearer, import 201, reopened 200, cleanup 204/404.")
