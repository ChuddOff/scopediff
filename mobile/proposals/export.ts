import type { Order, Proposal, ProposalVersion, ShareFormat } from "../../shared/types";
import { api } from "../api/client";
import { formatDate, formatMoney, formatPrice, priceSummary } from "./model";

export const proposalExportTitle = "Предложение по правкам";

export function proposalText(orderTitle: string, version: ProposalVersion, markdown: boolean) {
  const text = (value: string) => markdown
    ? value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/[\\`*_{}\[\]()#+\-.!|~]/g, "\\$&")
    : value;
  const heading = proposalExportTitle;
  const lines = [markdown ? `# ${heading}` : heading, `Заказ: ${text(orderTitle)}`, ""];
  version.items.forEach((item, index) => {
    const title = `${index + 1}. ${text(item.title)}`;
    lines.push(markdown ? `### ${title}` : title);
    if (item.description) lines.push(text(item.description));
    lines.push(`Стоимость: ${formatPrice(item.price)}`, "");
  });
  const summary = priceSummary(version.items);
  if (summary.total !== null) lines.push(`Итого к доплате: ${formatPrice(summary.total)}`);
  else {
    if (summary.unknown < version.items.length) lines.push(`Работы с указанной стоимостью: ${formatMoney(summary.known)}`);
    lines.push("Итого к доплате: уточняется");
  }
  if (version.deadline) lines.push(`Срок выполнения: ${formatDate(version.deadline)}`);
  if (version.conditions) lines.push("", markdown ? "## Дополнительные условия" : "Дополнительные условия", text(version.conditions));
  return lines.join("\n");
}

export async function prepareExport(order: Order, proposal: Proposal, version: ProposalVersion, format: ShareFormat) {
  const expectedVersionId = version.id;
  const preparation = { expectedVersionId, format };
  if (format === "link") {
    if (api.demo) throw exportError("Интерактивная ссылка появится после подключения сервера.");
    if (proposal.shareUrl && (proposal.status === "countered" || proposal.status === "approved" || proposal.status === "rejected")) {
      return { kind: "url" as const, url: browserUrl(proposal.shareUrl) };
    }
    if (proposal.status !== "draft" && proposal.status !== "pending") {
      throw exportError("Для этой версии интерактивная ссылка не была создана. Доступен PDF или текст.");
    }
    const published = await api.publishProposal(proposal.id, preparation);
    return { kind: "url" as const, url: browserUrl(published.proposal.shareUrl) };
  }
  if (format === "pdf") {
    if (!api.temporaryPdfUrl) throw exportError(api.demo ? "PDF появится после подключения сервера." : "PDF станет доступен после подключения подписанных ссылок.");
    const url = browserUrl(await api.temporaryPdfUrl(expectedVersionId));
    if (proposal.status === "draft") await api.publishProposal(proposal.id, preparation);
    return { kind: "url" as const, url };
  }
  const exported = proposal.status === "draft" ? (await api.publishProposal(proposal.id, preparation)).version : version;
  return { kind: "text" as const, markdown: proposalText(order.title, exported, true), plain: proposalText(order.title, exported, false) };
}

function exportError(message: string) {
  return { error: { code: "SERVICE_UNAVAILABLE", message } };
}

function browserUrl(value: string | null) {
  if (!value || !/^https:\/\/[^/\s]+(?:\/|$)/i.test(value)) throw exportError("Сервер пока не вернул ссылку для этого документа.");
  return value;
}
