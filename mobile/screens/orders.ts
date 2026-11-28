import type { OrderStatus } from "../../shared/types";
import { api, type LinkedOrderSummary } from "../api/client";
import { observeOrderList, observeOrder } from "../api/realtime";
import { isTourStep, onboardingRootOpened, recheckWelcome } from "../onboarding";
import { resource } from "../ui/async";
import { cardStyle, emptyState, icon, page, pageTitle, primaryButton, workspaceBody, workspaceHeading } from "../ui/components";
import { orderLinkButton } from "../ui/order-link";
import { tourTip } from "../ui/onboarding";
import { wideWorkspace } from "../ui/workspace-layout";
import { colors, radius, space, type } from "../ui/theme";

const statusLabels = { active: "В работе", completed: "Завершён" };

export function orderStatus(status: OrderStatus) {
  const completed = status === "completed";
  const color = completed ? colors.successInk : colors.accentInk;
  const background = completed ? colors.successSurface : colors.ai;
  return UIText(statusLabels[status]).style({
    ...type.label, color, backgroundColor: background, paddingHorizontal: space.sm,
    paddingVertical: space.xs, borderRadius: radius.control, flexShrink: 0, alignSelf: "flex-start",
  });
}

function orderCardStatus(order: LinkedOrderSummary) {
  if (order.status !== "active" || !order.openProposalStatus) return orderStatus(order.status);
  const pending = order.openProposalStatus === "pending";
  const text = pending ? "На согласовании" : order.openProposalStatus === "countered" ? "Встречное предложение" : "Черновик";
  return UIText(text).style({ ...type.label, color: pending ? colors.warningInk : colors.accentInk,
    backgroundColor: pending ? colors.warningSurface : colors.ai, paddingHorizontal: space.sm, paddingVertical: space.xs,
    borderRadius: radius.control, minWidth: 0, flexShrink: 1 });
}

export function orderCard(order: LinkedOrderSummary, onOpen: () => void) {
  const deadline = order.deadline ? date(`${order.deadline}T00:00:00`).format("D MMMM", "ru") : null;
  return UIColumn(
    UIRow(
      UIButton(
        UIText(order.title).style({ ...type.card, lineClamp: 3 }),
        UIText(order.serviceSnapshot?.name ?? "Услуга не выбрана").style({ ...type.small, color: colors.textMuted, lineClamp: 1 }),
      ).style({ flex: 1, minWidth: 0, flexDirection: "column", alignItems: "stretch", justifyContent: "flex-start",
        minHeight: 44, gap: 3, $pressed: { opacity: 0.75 } }).named(`order-${order.id}`).onClick(onOpen),
      orderLinkButton(order.externalUrl, `order-link-${order.id}`),
    ).style({ gap: space.sm, alignItems: "flex-start" }),
    UIButton(
      orderCardStatus(order),
      deadline ? UIRow(icon(assetIcon("lucide:calendar-days"), colors.textMuted, 13),
        UIText(deadline).style({ ...type.small, color: colors.textMuted })).style({ alignItems: "center", gap: space.xs, flexShrink: 0 }) : null,
    ).style({ width: "100%", alignItems: "center", justifyContent: "space-between", gap: space.xs,
      $pressed: { opacity: 0.75 } }).named(`order-status-${order.id}`).onClick(onOpen),
  ).style({ ...cardStyle, padding: space.md, gap: space.sm });
}

function activeCount(count: () => number | null) {
  return UIRow(
    UIBox().style({ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent }),
    UIText(() => `${count() ?? 0} в работе`).style({ ...type.label, color: colors.accentInk }),
  ).style({
    alignItems: "center",
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    gap: space.sm,
    backgroundColor: colors.ai,
    borderRadius: radius.control,
    flexShrink: 0,
    display: () => count() === null ? "none" : "flex",
  }).named("active-count");
}

export function ordersScreen(onCreate: () => void, onOpen: (id: string) => void, onBack?: () => void) {
  const filter = signal<OrderStatus>("active");
  const orders = resource(async () => {
    const list = await api.listOrders();
    recheckWelcome();
    for (const id of observeOrderList(list)) void api.getOrder(id).then((detail) => observeOrder(detail, true)).catch(() => {});
    return list;
  });

  function filterButton(status: OrderStatus, label: string) {
    return UIButton(UIText(label).style({
      ...type.label,
      color: colors.textMuted,
      textAlign: "center",
      $selected: { color: colors.text },
    })).style({
      flex: 1,
      minHeight: 42,
      borderRadius: radius.control,
      $selected: { backgroundColor: colors.surface, boxShadow: "0 1px 3px rgba(17,24,39,.09)" },
    }).class({ selected: () => filter.value === status })
      .named(`filter-${status}`)
      .onClick(() => { filter.value = status; });
  }

  const filters = UIRow(
    filterButton("active", "Активные"),
    filterButton("completed", "Завершённые"),
  ).style({ padding: space.xs, gap: space.xs, borderRadius: radius.card, backgroundColor: colors.control,
    width: "100%", maxWidth: () => wideWorkspace.value ? 420 : "100%" });

  const heading = UIRow(pageTitle("Заказы"), activeCount(() => {
    const state = orders.state.value;
    return state.status === "ready" ? state.data.filter((order) => order.status === "active").length : null;
  })).style({ alignItems: "center", justifyContent: () => wideWorkspace.value ? "flex-start" : "space-between", gap: space.md });

  const list = orders.view((items) => {
    const visible = items.filter((order) => order.status === filter.value);
    if (visible.length) return visible.map((order) => orderCard(order, () => onOpen(order.id)));
    return filter.value === "active"
      ? [emptyState("Нет активных заказов", "Создайте заказ, чтобы сохранить договорённости с заказчиком.")]
      : [emptyState("Нет завершённых заказов", "Здесь появятся заказы, которые вы завершите.")];
  }, space.md);

  const ready = () => orders.state.value.status === "ready";
  const create = (name: string) => primaryButton("Новый заказ", name, onCreate, assetIcon("lucide:plus")).style({
    boxShadow: () => !onBack && isTourStep("order_add") ? "0 0 0 3px rgba(99,91,255,.25)" : "none",
  });
  return orders.bind(page("orders", workspaceBody(workspaceHeading(heading, create("new-order-top"),
    !onBack ? tourTip("order_add", () => wideWorkspace.value && ready(), "up") : null), filters, list), {
    actionVisible: () => !wideWorkspace.value,
    actionHint: !onBack ? tourTip("order_add", ready) : null,
    tabHint: !onBack ? tourTip("services_tab", ready, "right") : null,
    sidebarTip: !onBack ? { tab: "services", node: tourTip("services_tab", () => wideWorkspace.value && ready(), "up") } : undefined,
    action: create("new-order"),
    onBack,
  }).onOpen(() => { if (!onBack) onboardingRootOpened("orders"); }), true, {});
}
