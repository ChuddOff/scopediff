import type { Proposal, Service } from "../../shared/types";
import type { LinkedOrder } from "../api/client";
import { mockApi } from "../api/mock";
import { orderLink } from "../orders/link";
import { startApp } from "../start-app";
import { page, pageBody, secondaryButton } from "../ui/components";

const fixtureKey = "scope.diff.workspace.fixture";
const mockKey = "scope.diff.mock.v1";
const createdAt = "2026-11-29T12:00:00Z";
const video: Service = { id: "workspace-video", name: "Видеомонтаж", description: "Монтаж роликов и подкастов" };
const design: Service = { id: "workspace-design", name: "Графический дизайн", description: "Превью и макеты" };
const web: Service = { id: "workspace-web", name: "Веб-разработка", description: "Лендинги" };

function sample(id: string, title: string, serviceSnapshot: Service | null, deadline: string | null, externalUrl: string | null): LinkedOrder {
  return { id, title, status: "active", revision: 1, agreements: "Описание тестового заказа", completedWork: "", createdAt, updatedAt: createdAt,
    serviceId: serviceSnapshot?.id ?? null, serviceSnapshot, deadline, externalUrl };
}

const fullUrl = "https://WWW.Kwork.ru/orders/42?ref=scope&via=client#details";
const orders = [
  sample("source-kwork", "Монтаж рекламного ролика", video, "2026-12-02", fullUrl),
  sample("source-telegram", "Дизайн превью для YouTube", design, "2026-12-04", "https://t.me/scope/4"),
  sample("source-fl", "Разработка лендинга", web, "2026-12-07", "https://www.fl.ru/projects/4"),
  sample("source-none", "Монтаж подкаста", video, "2026-12-10", null),
  sample("source-long", "Адаптация модульного дизайна для нескольких витрин и языковых версий большого каталога бренда", null, null,
    "https://podcast-production-and-editing.example.com/brief"),
];
function proposal(id: string, orderId: string, status: Proposal["status"]): Proposal {
  return { id, orderId, status, title: "Правки", currentVersionId: `${id}-v1`, publishedVersionId: `${id}-v1`, approvedVersionId: null,
    shareUrl: null, createdAt, updatedAt: createdAt };
}

const proposals = [proposal("kwork-proposal", "source-kwork", "pending"), proposal("fl-proposal", "source-fl", "countered")];
const client = {
  ...mockApi,
  async importServices(input: Parameters<typeof mockApi.importServices>[0]) {
    if (input.text?.trim() === "Сбой AI") throw { status: 502, error: { code: "AI_FAILED", message: "Тестовый сбой AI" } };
    return mockApi.importServices(input);
  },
};

function check(condition: unknown, label: string) { if (!condition) throw new Error(label); }
const parsed = orderLink(` ${fullUrl} `);
check(parsed?.domain === "kwork.ru" && parsed.url === fullUrl, "Host extraction must preserve the full destination");
check(orderLink("http://[2001:db8::1]:8080/order")?.domain === "[2001:db8::1]", "A valid IPv6 URL must be accepted");
check(orderLink("https://пример.рф/заказ")?.domain === "пример.рф", "A valid internationalized URL must be accepted");
for (const url of ["javascript:alert(1)", "file:///orders/42", "https:///path", "https://user@example.com/path", "https://example.com:99999/", "https://999.1.2.3", "https://a..b", "https://a\\@b/", "https://site.ru/%zz"]) {
  check(!orderLink(url), "An invalid link or unsupported protocol was accepted");
}
const prefix = "https://example.com/";
check(orderLink(prefix + "a".repeat(2048 - prefix.length)) && !orderLink(prefix + "a".repeat(2049 - prefix.length)), "Incorrect URL length limit");

function seed(mode: "new" | "services" | "orders") {
  localStorage.setItem(fixtureKey, mode);
  localStorage.setItem(mockKey, JSON.stringify({ services: mode === "new" ? [] : [video, design, web],
    orders: mode === "orders" ? orders : [], proposals: mode === "orders" ? proposals : [], versions: [] }));
  startApp(client, true);
}

if (localStorage.getItem(fixtureKey)) startApp(client, true);
else Router.init(page("workspace-fixture", pageBody(
  secondaryButton("Новый пользователь", "fixture-new", () => seed("new")),
  secondaryButton("Есть услуги", "fixture-services", () => seed("services")),
  secondaryButton("Есть заказы", "fixture-orders", () => seed("orders")),
)));
