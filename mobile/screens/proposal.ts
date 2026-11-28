import type { ID, Order, Proposal, ProposalVersion, ShareFormat } from "../../shared/types";
import { api, isConflict, isOutcomeUnknown } from "../api/client";
import { acknowledgeProposal, liveNotice, observeOrder } from "../api/realtime";
import { comparisonBase } from "../proposals/diff";
import { prepareExport } from "../proposals/export";
import { currentRound, isOpen } from "../proposals/model";
import { errorNotice, mutation, resource } from "../ui/async";
import { actionMenu, aiAction, cardStyle, dialog, hint, icon, menuAction, page, pageBody, pageTitle,
  primaryButton, secondaryButton } from "../ui/components";
import { comparisonDocument, proposalDocument, statusStamp } from "../ui/proposal-document";
import { colors, radius, space, type } from "../ui/theme";
import type { AiMode } from "./ai-input";
import { proposalEditor } from "./proposal-editor";
import { textExport, urlExport } from "./proposal-export";
import { comparisonScreen, versionHistory } from "./proposal-history";

type Confirm = "approve" | "reject" | "revoke-link";

const confirmationCopy = {
  approve: { title: "Зафиксировать согласование?", body: "Эта версия будет добавлена к договорённостям заказа.", button: "Подтвердить согласование" },
  reject: { title: "Отклонить правки?", body: "Раунд завершится. Договорённости заказа сохранятся.", button: "Подтвердить отклонение" },
  "revoke-link": { title: "Отозвать ссылку?", body: "Заказчик потеряет доступ по этой ссылке.", button: "Отозвать ссылку" },
};

export function proposalScreen(orderId: ID, historical: { proposalId: ID; versionId: ID } | undefined,
  change: (order: Order, proposal?: Proposal, mode?: AiMode, version?: ProposalVersion) => void,
  openVersion: (proposalId: ID, versionId: ID) => void) {
  const historyOnly = historical !== undefined;
  const document = resource(async () => {
    const data = await api.getOrder(orderId);
    observeOrder(data);
    const { order, proposals } = data;
    const id = historical?.proposalId ?? currentRound(proposals)?.id;
    if (!id) throw { error: { code: "NOT_FOUND", message: "Правки не найдены." } };
    const detail = await api.getProposal(id);
    const targetId = historical?.versionId ?? detail.proposal.currentVersionId;
    const version = detail.versions.find((entry) => entry.id === targetId);
    if (!version) throw { error: { code: "NOT_FOUND", message: "Версия правок не найдена." } };
    const previous = comparisonBase(detail.proposal, version, detail.versions, historyOnly);
    return { proposal: detail.proposal, order, version, previous };
  });
  const action = mutation();
  const confirm = signal<{ kind: Confirm; proposalId: ID; versionId: ID } | null>(null);
  const confirmationStale = signal(false);
  const changesOnlyFor = signal<ID | null>(null);

  function current() {
    const state = document.state.value;
    return state.status === "ready" ? state.data : null;
  }

  function reloadAfterFailure(error: unknown) { if (isConflict(error) || isOutcomeUnknown(error)) void document.load(); }

  function exportFormat(format: ShareFormat) {
    const data = current();
    if (!data || historyOnly) return;
    void action.run(() => prepareExport(data.order, data.proposal, data.version, format), (result) => {
      exports.hide();
      void document.load();
      Router.push(result.kind === "text" ? textExport(result.markdown, result.plain) :
        urlExport(result.url, format === "pdf", () => { void document.load(); }));
    }, reloadAfterFailure);
  }

  const exports = actionMenu("Поделиться правками", "close-share", UIColumn(
    errorNotice(action.error),
    menuAction("PDF-документ", "share-pdf", assetIcon("lucide:file-text"), () => exportFormat("pdf")),
    menuAction("Текст и Markdown", "share-markdown", assetIcon("lucide:align-left"), () => exportFormat("markdown")),
    menuAction("Интерактивная ссылка", "share-interactive-link", assetIcon("lucide:link"), () => exportFormat("link")),
    hint("Готовим документ…").style({ display: () => action.pending.value ? "flex" : "none" }),
  ).style({ gap: space.sm }), () => !action.pending.value);

  function askConfirmation(kind: Confirm) {
    const data = current();
    if (!data || action.pending.value) return;
    confirm.value = { kind, proposalId: data.proposal.id, versionId: data.version.id };
    confirmationStale.value = false;
    action.error.value = "";
    actions.hide();
    confirmation.show();
  }

  const closeConfirmation = () => {
    if (action.pending.value) return;
    confirmation.hide();
    confirm.value = null;
    action.error.value = "";
  };
  const confirmation = dialog(
    UIText(() => confirm.value ? confirmationCopy[confirm.value.kind].title : "").style(type.card),
    hint(() => confirm.value ? confirmationCopy[confirm.value.kind].body : ""),
    errorNotice(action.error),
    secondaryButton(() => action.pending.value ? "Сохраняем…" : confirm.value ? confirmationCopy[confirm.value.kind].button : "",
      "confirm-proposal-action", () => {
        const operation = confirm.value;
        if (!operation || historyOnly || confirmationStale.value) return;
        const update = operation.kind === "approve" ? api.approveProposal : operation.kind === "reject" ? api.rejectProposal : api.revokeLink;
        if (!update) return;
        void action.run(() => update(operation.proposalId, { expectedVersionId: operation.versionId }), ({ proposal }) => {
          acknowledgeProposal(proposal);
          closeConfirmation();
          void document.load();
        }, (error) => {
          confirmationStale.value = isConflict(error) || isOutcomeUnknown(error);
          reloadAfterFailure(error);
        });
      }).style({ display: () => confirmationStale.value ? "none" : "flex" }),
    secondaryButton("Отмена", "cancel-proposal-action", closeConfirmation),
  ).onDismiss(closeConfirmation);

  function demoCounter(proposal: Proposal, version: ProposalVersion) {
    const respond = api.respondToDemoCounter;
    if (!api.demo || !respond || historyOnly) return;
    void action.run(() => respond(proposal.id, { expectedVersionId: version.id }),
      () => { actions.hide(); void document.load(); }, reloadAfterFailure);
  }

  function prepare(proposal: Proposal, version: ProposalVersion) {
    void action.run(() => api.publishProposal(proposal.id, { expectedVersionId: version.id, format: "text" }),
      () => { actions.hide(); void document.load(); }, reloadAfterFailure);
  }

  const menuItems = UIColumn(() => {
    const data = current();
    if (!data || historyOnly) return [];
    const { order, proposal, version, previous } = data;
    const editable = isOpen(proposal.status);
    return [
      menuAction("История версий", "open-history", assetIcon("lucide:history"), () => {
        if (action.pending.value) return;
        actions.hide();
        Router.push(versionHistory(orderId, openVersion));
      }),
      previous ? menuAction(`Сравнить с версией ${previous.version}`, "compare-versions", assetIcon("lucide:git-compare"), () => {
        if (action.pending.value) return;
        actions.hide();
        Router.push(comparisonScreen(previous, version));
      }) : null,
      order.status === "active" && editable ? menuAction("Изменить правки", "proposal-revise", assetIcon("lucide:pencil-line"), () => {
        if (action.pending.value) return;
        actions.hide();
        change(order, proposal, undefined, version);
      }) : null,
      menuAction(() => document.loading.value ? "Обновляем…" : "Обновить правки", "refresh-proposal", assetIcon("lucide:refresh-cw"), async () => {
        if (action.pending.value || document.loading.value) return;
        await document.refresh();
        actions.hide();
      }),
      editable ? menuAction("Отклонить", "reject-proposal", assetIcon("lucide:circle-x"), () => askConfirmation("reject")) : null,
      proposal.shareUrl && api.revokeLink
        ? menuAction("Отозвать ссылку", "revoke-proposal-link", assetIcon("lucide:unlink"), () => askConfirmation("revoke-link")) : null,
      api.demo && api.respondToDemoCounter && proposal.status === "pending"
        ? menuAction("Демо: встречное предложение", "demo-counter", assetIcon("lucide:message-square"), () => demoCounter(proposal, version)) : null,
    ];
  }).style({ gap: space.sm });

  const actions = actionMenu("Действия с правками", "close-proposal-menu",
    UIColumn(errorNotice(action.error), menuItems).style({ gap: space.sm }), () => !action.pending.value);

  function iconButton(name: string, image: SvgSource, onClick: () => void) {
    return UIButton(icon(image, colors.accentInk, 19)).style({
      ...cardStyle, width: 44, height: 44, borderRadius: radius.control, $pressed: { backgroundColor: colors.ai },
    }).named(name).onClick(onClick);
  }

  function diffTab(versionId: ID, onlyChanges: boolean) {
    return UIButton(UIText(onlyChanges ? "Только изменения" : "Все правки").style({ ...type.label, textAlign: "center" }))
      .style({ flex: 1, minWidth: 0, minHeight: 40, paddingHorizontal: space.xs, borderRadius: radius.control,
        $selected: { backgroundColor: colors.surface, boxShadow: "0 1px 3px rgba(17,24,39,.09)" } })
      .class({ selected: () => (changesOnlyFor.value === versionId) === onlyChanges })
      .named(onlyChanges ? "diff-only" : "diff-all").onClick(() => { changesOnlyFor.value = onlyChanges ? versionId : null; });
  }

  function showShare() {
    if (action.pending.value) return;
    action.error.value = "";
    exports.show();
  }

  const body = document.view(({ order, proposal, version, previous }) => {
    const countered = !historyOnly && proposal.status === "countered";
    const editable = !historyOnly && order.status === "active" && isOpen(proposal.status);
    const edit = () => { if (!action.pending.value) Router.push(proposalEditor(order, proposal, version)); };
    const voiceEdit = () => aiAction("Изменить голосом", "Расскажите, что добавить, изменить или убрать", "revise-by-voice",
      assetIcon("lucide:mic"), () => { if (!action.pending.value) change(order, proposal, "voice", version); });
    return [
      UIRow(
        pageTitle("Правки").style({ flex: 1, minWidth: 0 }),
        editable ? iconButton("edit-proposal", assetIcon("lucide:pencil"), edit) : null,
        !historyOnly ? iconButton("proposal-menu", assetIcon("lucide:ellipsis"), () => { if (!action.pending.value) actions.show(); }) : null,
      ).style({ alignItems: "center", gap: space.sm }),
      hint(order.title),
      countered && previous ? UIRow(diffTab(version.id, false), diffTab(version.id, true))
        .style({ padding: space.xs, gap: space.xs, borderRadius: radius.card, backgroundColor: colors.control }) : null,
      UIRow(
        version.id === proposal.currentVersionId ? statusStamp(proposal.status) : null,
        hint(`Версия ${version.version}${historyOnly ? " · только просмотр" : ""}`),
      ).style({ gap: space.sm, alignItems: "center", flexWrap: "wrap" }),
      !historyOnly ? errorNotice(action.error).style({ display: () => action.error.value && !confirm.value ? "flex" : "none" }) : null,
      editable && !countered ? voiceEdit() : null,
      !historyOnly && !editable && order.status === "active" ? secondaryButton("Дополнить правки", "next-round", () => {
        if (!action.pending.value) change(order);
      }) : null,
      editable && proposal.status === "draft" ? secondaryButton(
        () => action.pending.value ? "Готовим документ…" : "Подготовить к согласованию", "prepare-proposal",
        () => prepare(proposal, version),
      ) : null,
      editable && proposal.status === "pending"
        ? secondaryButton("Зафиксировать согласование", "approve-proposal", () => askConfirmation("approve")) : null,
      countered && previous ? UIColumn(() => [comparisonDocument(previous, version, changesOnlyFor.value === version.id)]) : proposalDocument(version),
      countered && editable ? UIColumn(
        primaryButton("Принять изменения", "accept-counter", () => askConfirmation("approve")),
        secondaryButton("Предложить свои изменения", "edit-counter", edit),
        voiceEdit(),
      ).style({ gap: space.sm }) : null,
      historyOnly && previous ? secondaryButton(`Сравнить с версией ${previous.version}`, "compare-historical-version",
        () => Router.push(comparisonScreen(previous, version))) : null,
    ];
  }, space.md);

  return document.bind(page(historyOnly ? "proposal-version" : "proposal", pageBody(body), {
    onBack: () => { if (!action.pending.value) Router.pop(); },
    actionVisible: () => current() !== null,
    noticeVisible: () => historyOnly || liveNotice.value?.orderId !== orderId || liveNotice.value.type !== "proposal.countered",
    action: historyOnly ? undefined : UIColumn(() => [current()?.proposal.status === "countered"
      ? secondaryButton("Поделиться", "share-proposal", showShare)
      : primaryButton("Поделиться", "share-proposal", showShare, assetIcon("lucide:share-2"))]),
  }).widgets(exports, actions, confirmation), true, { orderId });
}
