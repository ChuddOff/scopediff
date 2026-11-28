import type { ID, Service } from "../../shared/types";
import { api } from "../api/client";
import { isTourStep, onboardingRootOpened, recheckWelcome } from "../onboarding";
import { resource } from "../ui/async";
import { cardStyle, emptyState, hint, icon, iconTile, page, pageTitle, primaryButton, workspaceBody, workspaceHeading } from "../ui/components";
import { tourTip } from "../ui/onboarding";
import { wideWorkspace } from "../ui/workspace-layout";
import { colors, space, type } from "../ui/theme";

function serviceCard(service: Service, onOpen: () => void) {
  return UIButton(
    UIText(service.name).style({ ...type.card, lineClamp: 2 }),
    service.description ? UIText(service.description).style({ ...type.body, color: colors.textMuted, lineClamp: 3 }) : null,
  ).style({
    ...cardStyle, flexDirection: "column", alignItems: "stretch", padding: space.lg,
    gap: space.xs, $pressed: { backgroundColor: colors.ai },
  }).named(`service-${service.id}`).onClick(onOpen);
}

function importCard(onCreate: () => void, highlighted: () => boolean) {
  return UIButton(
    iconTile(assetIcon("lucide:sparkles")),
    UIColumn(
      UIText("Импорт услуг с AI").style({ ...type.card, color: colors.accentInk }),
      UIText("Продиктуйте описание или добавьте скриншоты").style({
        ...type.small,
        color: colors.accentInk,
      }),
    ).style({ flexGrow: 1, flexShrink: 1, minWidth: 0, gap: space.xs }),
    icon(assetIcon("lucide:arrow-right"), colors.accentInk, 18),
  ).style({
    ...cardStyle,
    borderColor: () => highlighted() ? colors.accent : colors.aiStrong,
    backgroundColor: colors.ai,
    padding: space.lg,
    gap: space.md,
    $pressed: { backgroundColor: colors.aiStrong },
  }).named("import-services").onClick(onCreate);
}

export function servicesScreen(onCreate: () => void, onOpen: (id: ID) => void, onBack?: () => void) {
  const services = resource(async () => {
    const list = await api.listServices();
    recheckWelcome();
    return list;
  });
  const ready = () => services.state.value.status === "ready";
  const create = (name: string) => primaryButton("Создать услугу", name, onCreate, assetIcon("lucide:plus"));
  return services.bind(page("services", workspaceBody(
    workspaceHeading(UIColumn(
      pageTitle("Мои услуги"),
      hint("Добавьте услуги, которые вы предоставляете, чтобы AI учитывал их условия при анализе правок"),
    ).style({ gap: space.xs }), create("new-service-top")),
    !onBack ? tourTip("service_add", ready) : null,
    importCard(onCreate, () => !onBack && ready() && isTourStep("service_add")),
    services.view((items) => items.length
      ? items.map((service) => serviceCard(service, () => onOpen(service.id)))
      : [emptyState("Услуг пока нет", "Создайте услугу вручную или импортируйте её описание.")], space.md),
  ), { action: create("new-service"), actionVisible: () => !wideWorkspace.value,
    tabHint: !onBack ? tourTip("orders_tab", ready, "left") : null,
    sidebarTip: !onBack ? { tab: "orders", node: tourTip("orders_tab", () => wideWorkspace.value && ready(), "up") } : undefined,
    onBack }).onOpen(() => { if (!onBack) onboardingRootOpened("services"); }));
}
