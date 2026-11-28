import type { ChangeItem, ProposalStatus, ProposalVersion } from "../../shared/types";
import { compareVersions } from "../proposals/diff";
import { categoryLabels, formatDate, formatMoney, formatPrice, priceSummary, proposalStatus } from "../proposals/model";
import { card, hint, icon, wordmark } from "./components";
import { colors, radius, space, type } from "./theme";

function stamp(label: string, ink: string, background: string) {
  return UIText(label).style({ ...type.label, color: ink, backgroundColor: background,
    alignSelf: "flex-start", paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.control });
}

export function statusStamp(status: ProposalStatus) {
  if (status === "approved") return stamp(proposalStatus[status], colors.successInk, colors.successSurface);
  if (status === "countered") return stamp(proposalStatus[status], colors.warningInk, colors.warningSurface);
  if (status === "rejected") return stamp(proposalStatus[status], colors.danger, colors.dangerSurface);
  return stamp(proposalStatus[status], colors.accentInk, colors.ai);
}

function categoryStamp(category: ChangeItem["category"]) {
  const label = categoryLabels[category];
  if (category === "included") return stamp(label, colors.successInk, colors.successSurface);
  if (category === "unclear") return stamp(label, colors.warningInk, colors.warningSurface);
  return stamp(label, colors.accentInk, colors.ai);
}

function documentItem(item: ChangeItem, index: number) {
  const reasonOpen = signal(false);
  return UIColumn(
    UIText(`${index + 1}. ${item.title}`).style(type.card),
    item.description && item.description !== item.title ? hint(item.description) : null,
    UIRow(categoryStamp(item.category), UIText(formatPrice(item.price))
      .style({ ...type.label, color: item.price === null ? colors.textMuted : colors.text }))
      .style({ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: space.sm }),
    item.reason ? UIButton(
      icon(assetIcon("lucide:sparkles"), colors.accentInk, 14),
      UIText(() => reasonOpen.value ? "Скрыть пояснение" : "Пояснение AI").style({ ...type.label, color: colors.accentInk }),
    ).style({ alignSelf: "flex-start", minHeight: 44, gap: space.xs })
      .named(`reason-${index + 1}`).onClick(() => { reasonOpen.value = !reasonOpen.value; }) : null,
    item.reason ? UIText(item.reason).style({ ...type.small, padding: space.md, borderRadius: radius.control,
      color: colors.accentInk, backgroundColor: colors.ai, display: () => reasonOpen.value ? "flex" : "none" }) : null,
  ).style({ gap: space.sm });
}

function line() { return UIBox().style({ height: 1, backgroundColor: colors.border }); }

const diffStyle = {
  added: { label: "Добавлено", ink: "#15803D", surface: "#F0FDF4", border: "#BBF7D0" },
  changed: { label: "Изменено", ink: "#B45309" },
  removed: { label: "Удалено", ink: "#DC2626", surface: "#FEF2F2", border: "#FECACA" },
};

function diffBadge(kind: keyof typeof diffStyle) {
  const { label, ink } = diffStyle[kind];
  const glyph = kind === "added" ? assetIcon("lucide:plus") : kind === "removed" ? assetIcon("lucide:minus") : assetIcon("lucide:pencil");
  return UIRow(icon(glyph, ink, 14), UIText(label).style({ ...type.label, color: ink }))
    .style({ gap: space.xs, alignItems: "center" });
}

function beforeAfter(label: string, before: string, after: string) {
  return UIColumn(
    UIText(label).style(type.label),
    UIColumn(UIText("Было").style({ ...type.label, color: colors.danger }), UIText(before || "Не указано").style(type.body))
      .style({ backgroundColor: diffStyle.removed.surface, borderRadius: radius.control, padding: space.md, gap: space.xs }),
    UIColumn(UIText("Стало").style({ ...type.label, color: diffStyle.added.ink }), UIText(after || "Не указано").style(type.body))
      .style({ backgroundColor: diffStyle.added.surface, borderRadius: radius.control, padding: space.md, gap: space.xs }),
  ).style({ gap: space.xs });
}

function amountChange(before: string, after: string, total = false) {
  return UIRow(
    UIText(before).style({ ...type.label, color: colors.danger, textDecoration: "line-through" }),
    UIText("→").style({ ...type.label, color: colors.textMuted }),
    UIText(after).style({ ...(total ? type.card : type.label), color: diffStyle.added.ink }),
  ).style({ alignItems: "center", gap: space.sm, flexWrap: "wrap" });
}

export function comparisonDocument(before: ProposalVersion, after: ProposalVersion, onlyChanges: boolean) {
  const diff = compareVersions(before, after);
  const changed = new Map(diff.changed.map((entry) => [entry.after.id, entry]));
  const added = new Set(diff.added.map((item) => item.id));
  const oldTotal = priceSummary(before.items);
  const newTotal = priceSummary(after.items);
  const totalChanged = oldTotal.total !== newTotal.total;
  const knownBefore = oldTotal.total === null && oldTotal.unknown < before.items.length ? oldTotal.known : null;
  const knownAfter = newTotal.total === null && newTotal.unknown < after.items.length ? newTotal.known : null;
  const knownChanged = oldTotal.total === null && newTotal.total === null && knownBefore !== knownAfter;
  const hasChanges = added.size || changed.size || diff.removed.length || diff.title || diff.deadline || diff.conditions || diff.comment;
  const dateLabel = (value: string | null) => value ? formatDate(value) : "";
  const condition = (label: string, oldValue: string, newValue: string, wasChanged: boolean) =>
    wasChanged ? card(beforeAfter(label, oldValue, newValue)) : !onlyChanges && newValue ? card(UIText(label).style(type.label), hint(newValue)) : null;

  return UIColumn(
    !onlyChanges && !diff.title ? UIText(after.title).style(type.card) : null,
    !hasChanges ? hint("Содержание версий совпадает.").named("no-proposal-changes") : null,
    after.items.map((item, index) => {
      if (added.has(item.id)) return card(
        diffBadge("added"), UIText(item.title).style(type.card), item.description ? hint(item.description) : null,
        UIText(formatPrice(item.price)).style(type.label),
      ).style({ gap: space.sm, backgroundColor: diffStyle.added.surface, borderColor: diffStyle.added.border }).named("diff-added-item");
      const edit = changed.get(item.id);
      if (edit) return card(
        diffBadge("changed"),
        edit.fields.title ? beforeAfter("Название", edit.before.title, item.title) : UIText(item.title).style(type.card),
        edit.fields.description ? beforeAfter("Описание", edit.before.description, item.description) : null,
        edit.fields.price ? UIColumn(UIText("Доплата").style(type.label), amountChange(formatPrice(edit.before.price), formatPrice(item.price)))
          .style({ gap: space.xs }) : null,
        edit.fields.category ? beforeAfter("Категория", categoryLabels[edit.before.category], categoryLabels[item.category]) : null,
      ).style({ gap: space.md }).named("diff-changed-item");
      return onlyChanges ? null : card(documentItem(item, index)).named("diff-unchanged-item");
    }),
    diff.removed.map((item) => card(
      diffBadge("removed"),
      UIText(item.title).style({ ...type.card, color: colors.danger, textDecoration: "line-through" }),
      item.description ? hint(item.description) : null,
      UIText(formatPrice(item.price)).style({ ...type.label, color: colors.danger, textDecoration: "line-through" }),
    ).style({ gap: space.sm, backgroundColor: diffStyle.removed.surface, borderColor: diffStyle.removed.border }).named("diff-removed-item")),
    UIColumn(
      UIText("Итого к доплате").style(type.card),
      totalChanged ? amountChange(formatPrice(oldTotal.total), formatPrice(newTotal.total), true)
        : UIText(formatPrice(newTotal.total)).style({ ...type.card, color: colors.accentInk }),
      knownChanged ? UIColumn(hint("Работы с указанной стоимостью"),
        amountChange(knownBefore === null ? "Не указано" : formatMoney(knownBefore), knownAfter === null ? "Не указано" : formatMoney(knownAfter)))
        .style({ gap: space.xs })
        : knownAfter !== null ? hint(`Работы с указанной стоимостью: ${formatMoney(knownAfter)}`) : null,
    ).style({ padding: space.lg, borderRadius: radius.control, backgroundColor: colors.ai, gap: space.xs }).named("proposal-total"),
    diff.title ? condition("Название предложения", before.title, after.title, true) : null,
    condition("Срок выполнения", dateLabel(before.deadline), dateLabel(after.deadline), diff.deadline),
    condition("Дополнительные условия", before.conditions, after.conditions, diff.conditions),
    condition(after.author === "client" ? "Комментарий заказчика" : "Комментарий", before.comment ?? "", after.comment ?? "", diff.comment),
  ).style({ gap: space.sm }).named("proposal-comparison");
}

export function proposalDocument(version: ProposalVersion) {
  const totals = priceSummary(version.items);
  return card(
    UIRow(wordmark(19), UIText(formatDate(version.createdAt)).style({ ...type.small, color: colors.textMuted }))
      .style({ justifyContent: "space-between", alignItems: "center", gap: space.sm }),
    line(),
    UIText(version.title).style({ fontSize: 25, lineHeight: 31, fontWeight: 700, letterSpacing: -0.5 }),
    UIColumn(
      UIText("Перечень работ").style({ ...type.label, color: colors.textMuted }),
      version.items.flatMap((item, index) => index ? [line(), documentItem(item, index)] : [documentItem(item, index)]),
    ).style({ gap: space.md }),
    UIColumn(
      UIText(totals.total === null ? "Итого к доплате: уточняется" : "Итого к доплате").style(type.card),
      totals.total !== null ? UIText(formatPrice(totals.total)).style({ fontSize: 24, lineHeight: 30, fontWeight: 700, color: colors.accentInk }) : null,
      totals.total === null && totals.unknown < version.items.length ? hint(`Работы с указанной стоимостью: ${formatMoney(totals.known)}`) : null,
    ).style({ padding: space.md, borderRadius: radius.control, backgroundColor: colors.ai, gap: space.xs }).named("proposal-total"),
    version.deadline ? UIColumn(UIText("Новый срок").style(type.label), hint(formatDate(version.deadline))).style({ gap: space.xs }) : null,
    version.conditions ? UIColumn(UIText("Дополнительные условия").style(type.label), hint(version.conditions)).style({ gap: space.xs }) : null,
    version.comment ? UIColumn(UIText("Комментарий").style(type.label), hint(version.comment)).style({ gap: space.xs }) : null,
  ).style({ padding: space.xl, gap: space.lg, boxShadow: "0 3px 12px rgba(17,24,39,.06)" }).named("proposal-document");
}
