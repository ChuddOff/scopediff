import type { ChangeItem, Order, Proposal, ProposalEvent, ProposalVersion } from "../../shared/types";
import type { ProposalSocket } from "../api/client";
import { mockApi } from "../api/mock";
import { compareVersions, comparisonBase } from "../proposals/diff";
import { proposalText } from "../proposals/export";
import { startApp } from "../start-app";

const createdAt = "2026-11-28T12:00:00Z";
const order: Order = {
  id: "diff-order", title: "Дизайн лендинга", agreements: "Основной лендинг", completedWork: "", status: "active",
  serviceId: null, serviceSnapshot: null, deadline: null, externalUrl: null, revision: 1, createdAt, updatedAt: createdAt,
};
const redesign: ChangeItem = { id: "redesign", title: "Экран отзывов", description: "Три текстовых отзыва", price: 2000, category: "extra", reason: "" };
const original: ChangeItem = { id: "original", title: "Подбор шрифта", description: "Проверить кириллицу", price: 0, category: "included", reason: "Из исходных договорённостей" };
const archived: ChangeItem = { id: "removed", title: "Интерактивная карта", description: "Показать адрес офиса", price: 3500, category: "extra", reason: "" };
const fixed: ChangeItem = { id: "fixed", title: "Экспорт макетов", description: "Отдельно для мобильного", price: 400, category: "extra", reason: "" };
const before: ProposalVersion = {
  id: "diff-published", proposalId: "diff-proposal", title: "Правки лендинга", version: 2, author: "freelancer",
  baseOrderRevision: 1, createdAt, items: [redesign, original, fixed, archived], deadline: "2026-12-04",
  conditions: "Передать макеты одним файлом", comment: null,
};
const earlier: ProposalVersion = { ...before, id: "diff-first-draft", title: "Первый черновик", version: 1, items: [fixed] };
const after: ProposalVersion = {
  ...before, id: "diff-customer", version: 3, author: "client", title: "Правки главной страницы",
  deadline: "2026-12-10", conditions: "Передать исходники отдельно", comment: "Сначала покажите мобильный вариант",
  items: [
    { ...redesign, title: "Экран с кейсами", description: "Два кейса со скриншотами", price: 1500, category: "unclear" },
    { ...original, price: null },
    { id: "new", title: "Мобильная навигация", description: "Добавить закреплённое меню", price: 900, category: "unclear", reason: "" },
    { ...fixed, category: "unclear", reason: "" },
  ],
};

let proposal: Proposal = {
  id: before.proposalId, orderId: order.id, title: before.title, status: "pending", currentVersionId: before.id,
  publishedVersionId: before.id, approvedVersionId: null, shareUrl: "https://example.com/share/review", createdAt, updatedAt: createdAt,
};

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const onlyTerms = compareVersions(before, { ...before, author: "client", deadline: after.deadline, conditions: after.conditions });
check(onlyTerms.deadline && onlyTerms.conditions && !onlyTerms.changed.length, "Field-only changes must leave item comparisons empty");
const onlyMetadata = compareVersions(before, { ...before, author: "client", comment: "", items: [redesign, original, { ...fixed, category: "unclear", reason: "" }, archived] });
check(!onlyMetadata.comment && !onlyMetadata.changed.length, "Customer-inaccessible changes do not count");
const newPublish = { ...before, id: "diff-later-published", version: 4 };
check(comparisonBase({ ...proposal, publishedVersionId: newPublish.id }, after, [newPublish, after, before, earlier], true)?.id === before.id,
  "Historic reply must be compared to the version it answered even after publishing another draft");
check(!comparisonBase({ ...proposal, publishedVersionId: "wrong-round" }, after,
  [{ ...before, id: "wrong-round", proposalId: "other-round" }], false), "Comparison crossed rounds");
check(comparisonBase(proposal, after, [after, earlier, before], false)?.id === before.id, "Active comparison must use the published ID");
const exports = [proposalText(order.title, after, true), proposalText(order.title, after, false)];
check(exports.every((str) => str.includes("Предложение по правкам") && !str.includes(archived.title) && !str.includes("3\u202f500 ₽")),
  "Export contains an obsolete title or removed work");

const client = {
  ...mockApi, demo: false, demoExamples: undefined,
  async listOrders() { return [{ ...order, openProposalStatus: proposal.status === "approved" ? null : proposal.status }]; },
  async getOrder() { return { order, proposals: [proposal] }; },
  async getProposal() { return { proposal, versions: proposal.status === "pending" ? [before, earlier] : [after, earlier, before] }; },
  async publishProposal(_id: string, { expectedVersionId }: { expectedVersionId: string }) {
    check(expectedVersionId === proposal.currentVersionId, "Export used an outdated version");
    return { proposal, version: proposal.status === "pending" ? before : after };
  },
  async temporaryPdfUrl(versionId: string) {
    check(versionId === proposal.currentVersionId, "PDF used an outdated version");
    return `https://example.com/pdf/${versionId}.pdf`;
  },
  async updateProposal() { throw { status: 409, error: { code: "VERSION_CONFLICT", message: "Версия успела измениться." } }; },
  async openProposalSocket(): Promise<ProposalSocket> {
    const listeners: Partial<{ open: () => void; close: (code?: number) => void; error: () => void; message: (data: unknown) => void }> = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let approval: ReturnType<typeof setTimeout> | undefined;
    const emit = (type: ProposalEvent["type"]) => listeners.message?.(JSON.stringify({
      type, eventId: type, orderId: order.id, proposalId: proposal.id, versionId: after.id, occurredAt: createdAt,
    } satisfies ProposalEvent));
    return {
      socket: {
        addEventListener(event, listener) {
          listeners[event] = listener;
          if (event === "open") setTimeout(() => listeners.open?.(), 0);
        },
        close() {
          if (timer !== undefined) clearTimeout(timer);
          if (approval !== undefined) clearTimeout(approval);
        },
      },
      authenticate() {
        timer = setTimeout(() => {
          proposal = { ...proposal, status: "countered", currentVersionId: after.id };
          emit("proposal.countered");
        }, 15_000);
        approval = setTimeout(() => {
          proposal = { ...proposal, status: "approved", approvedVersionId: after.id, currentVersionId: after.id };
          emit("proposal.approved");
        }, 70_000);
      },
    };
  },
};

startApp(client);
