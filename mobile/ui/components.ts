import { colors, radius, space, type } from "./theme";
import { liveNotice, openLiveNotice } from "../api/realtime";
import { skipTour, tour } from "../onboarding";
import { bindKeyboardScroll } from "./form-focus";
import { goToWorkspace, wideWorkspace, workspaceTab, type WorkspaceTab } from "./workspace-layout";

const contentWidth = 520;

export const cardStyle = {
  backgroundColor: colors.surface,
  borderColor: colors.border,
  borderWidth: 1,
  borderRadius: radius.card,
};

export function icon(source: SvgSource, color: string, size = 20) {
  return UIImage(source).style({ width: size, height: size, tintColor: color, flexShrink: 0 });
}

export function iconTile(source: SvgSource) {
  return UIBox(icon(source, colors.accentInk)).style({
    width: 42,
    height: 42,
    flexShrink: 0,
    backgroundColor: colors.aiStrong,
    borderRadius: radius.control,
  });
}

export function pageTitle(title: string | (() => string)) {
  return UIText(title).style(type.page);
}

export function recordTitle(title: string, subtitle?: string) {
  const heading = pageTitle(title);
  const compactTitle = title.length > 90;
  const compactSubtitle = (subtitle?.length ?? 0) > 60;
  const expanded = signal(false);
  if (title.length > 55) heading.style({ fontSize: 24, lineHeight: 31, letterSpacing: -0.5 });
  if (compactTitle) heading.style({ lineClamp: () => expanded.value ? 0 : 4 });
  const caption = subtitle ? hint(subtitle) : null;
  if (compactSubtitle) caption?.style({ lineClamp: () => expanded.value ? 0 : 2 });
  return UIColumn(
    heading,
    caption,
    compactTitle || compactSubtitle ? secondaryButton(
      () => expanded.value ? "Свернуть заголовок" : "Развернуть заголовок",
      "toggle-record-title",
      () => { expanded.value = !expanded.value; },
    ).style({ alignSelf: "flex-start" }) : null,
  ).style({ gap: space.sm });
}

export function recordHeader(heading: UINodeChild, record: "order" | "service", onEdit: () => void, onMenu: () => void) {
  return UIRow(
    UIColumn(heading).style({ flex: 1, minWidth: 0 }),
    UIColumn(
      UIButton(icon(assetIcon("lucide:pencil"), colors.accentInk, 18))
        .style({ ...cardStyle, width: 44, height: 44, borderRadius: radius.control, $pressed: { backgroundColor: colors.ai } })
        .named(`edit-${record}`).onClick(onEdit),
      UIButton(icon(assetIcon("lucide:ellipsis"), colors.text, 20))
        .style({ width: 44, height: 44, borderRadius: radius.control, $pressed: { backgroundColor: colors.control } })
        .named(`${record}-menu`).onClick(onMenu),
    ).style({ gap: space.xs }),
  ).style({ gap: space.md, alignItems: "flex-start" });
}

export function card(...children: UINodeChild[]) {
  return UIColumn(children).style({ ...cardStyle, padding: space.lg, gap: space.xs });
}

export function primaryButton(label: string | (() => string), name: string, onClick: () => void, source?: SvgSource) {
  return UIButton(
    source && icon(source, colors.surface, 18),
    UIText(label).style({ ...type.button, color: colors.surface }),
  ).style({
    minHeight: 48,
    paddingHorizontal: space.lg,
    gap: space.sm,
    borderRadius: radius.control,
    backgroundColor: colors.accent,
    $pressed: { backgroundColor: colors.accentPressed },
  }).named(name).onClick(onClick);
}

export function secondaryButton(label: string | (() => string), name: string, onClick: () => void, danger = false) {
  return UIButton(UIText(label).style({ ...type.button, color: danger ? colors.danger : colors.accentInk, flexShrink: 1, minWidth: 0, textAlign: "center" }))
    .style({
      ...cardStyle, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.control,
      $pressed: { backgroundColor: danger ? colors.dangerSurface : colors.ai },
    }).named(name).onClick(onClick);
}

export function arrow() {
  return icon(assetIcon("lucide:chevron-right"), colors.textMuted, 18);
}

export function hint(text: string | (() => string)) {
  return UIText(text).style({ ...type.body, color: colors.textMuted });
}

export function progressBar(fraction: () => number) {
  return UIRow(UIBox().style({
    height: 4, borderRadius: 2,
    width: () => `${Math.min(100, Math.max(0, fraction() * 100))}%`,
    backgroundColor: () => fraction() > 1 ? colors.danger : colors.accent,
  })).style({
    width: "100%", height: 4, borderRadius: 2, backgroundColor: colors.aiStrong, overflow: "hidden",
    justifyContent: "flex-start", alignItems: "center",
  });
}

export function aiNote(title: string, description: string) {
  return UIRow(
    iconTile(assetIcon("lucide:sparkles")),
    UIColumn(UIText(title).style({ ...type.card, color: colors.accentInk }), hint(description))
      .style({ flex: 1, minWidth: 0, gap: space.xs }),
  ).style({ ...cardStyle, backgroundColor: colors.ai, borderColor: colors.aiStrong, padding: space.lg, gap: space.md });
}

export function emptyState(title: string, description: string) {
  return card(UIText(title).style(type.card), hint(description)).style({ padding: space.xl, gap: space.sm });
}

export function dialog(...children: UINodeChild[]) {
  return UIModal(children).style({
    ...cardStyle, width: "calc(100% - 40px)", maxWidth: 420, padding: space.xl, gap: space.md,
    overlayColor: "rgba(17,24,39,.38)",
  });
}

export function actionMenu(title: string, closeName: string, contents: UINodeChild, canClose = () => true) {
  const close = () => { if (canClose()) modal.hide(); };
  const modal = dialog(
    UIRow(
      UIText(title).style({ ...type.card, flex: 1, minWidth: 0 }),
      UIButton(icon(assetIcon("lucide:x"), colors.textMuted, 18)).style({
        width: 40, height: 40, borderRadius: radius.control, $pressed: { backgroundColor: colors.control },
      }).named(closeName).onClick(close),
    ).style({ alignItems: "center", gap: space.sm }),
    UIScrollable(contents).style({ flexShrink: 1, minHeight: 0 }),
  ).style({ gap: space.sm, maxHeight: "85%" });
  return modal.onDismiss(close);
}

export function menuAction(label: string | (() => string), name: string, source: SvgSource, onClick: () => void, danger = false) {
  const color = danger ? colors.danger : colors.text;
  return UIButton(icon(source, color, 18), UIText(label).style({ ...type.label, color, flex: 1, minWidth: 0 }))
    .style({
      ...cardStyle, borderColor: "#DFE2EA", borderRadius: radius.control, minHeight: 46,
      paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.md,
      boxShadow: "0 1px 2px rgba(17,24,39,.04)",
      $pressed: { backgroundColor: danger ? colors.dangerSurface : colors.bg },
    }).named(name).onClick(onClick);
}

export function aiAction(title: string, description: string, name: string, source: SvgSource, onClick: () => void) {
  return UIButton(
    iconTile(source),
    UIColumn(UIText(title).style({ ...type.card, color: colors.accentInk }), hint(description))
      .style({ flex: 1, minWidth: 0, gap: space.xs }),
    arrow(),
  ).style({
    ...cardStyle, backgroundColor: colors.ai, borderColor: colors.aiStrong, padding: space.lg, gap: space.md,
    $pressed: { backgroundColor: colors.aiStrong },
  }).named(name).onClick(onClick);
}

export function wordmark(fontSize = 24) {
  return UIText("scope", UIText(".").style({ color: colors.accent }), "diff").style({
    fontSize, lineHeight: fontSize + 6, fontWeight: 800, letterSpacing: -0.9,
  });
}

function header(onBack?: () => void) {
  const back = onBack && UIButton(
    icon(assetIcon("lucide:arrow-left"), colors.text, 18),
    UIText("Назад").style(type.label),
  )
    .style({
      position: "absolute",
      left: "max(safe-left, 12px)",
      top: 6,
      height: 44,
      paddingHorizontal: space.sm,
      gap: space.xs,
      borderRadius: radius.control,
      $pressed: { backgroundColor: colors.control },
    })
    .named("back")
    .onClick(onBack);

  return UIColumn(
    UIBox(
      wordmark().style({ display: () => wideWorkspace.value ? "none" : "flex" }).named("wordmark"),
      back,
      UIButton(UIText("Пропустить").style({ ...type.small, color: colors.accentInk })).style({
        position: "absolute", right: "max(safe-right, 12px)", top: 6, height: 44, paddingHorizontal: space.xs,
        borderRadius: radius.control, $pressed: { backgroundColor: colors.ai },
        display: () => tour.value ? "flex" : "none",
      }).named("tour-skip").onClick(skipTour),
    ).style({ width: "100%", maxWidth: () => wideWorkspace.value ? 1120 : contentWidth, height: 56, alignSelf: "center" }),
  ).style({
    paddingTop: "safe-top",
    flexShrink: 0,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    display: () => wideWorkspace.value && !onBack && !tour.value ? "none" : "flex",
  });
}

function scrollBody(desktopWidth: number, children: UINodeChild[]) {
  return UIScrollable(
    UIColumn(children).style({
      width: "100%",
      maxWidth: () => wideWorkspace.value ? desktopWidth : contentWidth,
      alignSelf: "center",
      gap: space.lg,
      paddingTop: space.xxl,
      paddingBottom: "max(safe-bottom, 16px)",
    }),
  ).style({ flex: 1, minHeight: 0, paddingHorizontal: "comfort-x" }).named("page-scroll");
}

export function pageBody(...children: UINodeChild[]) { return scrollBody(760, children); }
export function workspaceBody(...children: UINodeChild[]) { return scrollBody(1120, children); }

export function workspaceHeading(heading: UINodeChild, action: UIButton, tip: UINodeChild = null) {
  return UIRow(
    UIColumn(heading).style({ flex: 1, minWidth: 0 }),
    UIColumn(action, tip).style({ maxWidth: 320, alignItems: "flex-end", gap: space.xs,
      display: () => wideWorkspace.value ? "flex" : "none" }),
  ).style({ alignItems: "flex-start", gap: () => wideWorkspace.value ? space.lg : 0 });
}

function workspaceSidebar(onBack?: () => void, tip?: { tab: WorkspaceTab; node: UINodeChild }) {
  const item = (tab: WorkspaceTab, label: string, image: SvgSource) => UIButton(
    icon(image, colors.accentInk, 19),
    UIText(label).style(type.button),
  ).style({
    minHeight: 48, paddingHorizontal: space.md, justifyContent: "flex-start", gap: space.md, borderRadius: radius.control,
    $selected: { backgroundColor: colors.ai }, $pressed: { backgroundColor: colors.aiStrong },
  }).class({ selected: () => workspaceTab.value === tab }).named(`sidebar-${tab}`).onClick(() => goToWorkspace(tab, onBack));

  return UIColumn(
    wordmark().style({ alignSelf: "flex-start", marginBottom: space.lg }),
    item("orders", "Заказы", assetIcon("lucide:briefcase-business")),
    tip?.tab === "orders" ? tip.node : null,
    item("services", "Услуги", assetIcon("lucide:layers")),
    tip?.tab === "services" ? tip.node : null,
  ).style({
    width: 232, flexShrink: 0, gap: space.sm, padding: space.lg, paddingTop: space.xxl,
    backgroundColor: colors.surface, borderRightWidth: 1, borderRightColor: colors.border,
    display: () => wideWorkspace.value ? "flex" : "none",
  }).named("workspace-sidebar");
}

export function page(name: string, body: UIScrollable, options: {
  action?: UIButton | UIColumn;
  actionVisible?: () => boolean;
  actionHint?: UINodeChild;
  tabHint?: UINodeChild;
  sidebarTip?: { tab: WorkspaceTab; node: UINodeChild };
  noticeVisible?: () => boolean;
  feedback?: UIText;
  onBack?: () => void;
} = {}) {
  const footer = options.action && UIColumn(
    UIColumn(UIColumn(options.feedback, options.actionHint, options.action).style({
      width: "100%", maxWidth: () => wideWorkspace.value ? 760 : contentWidth, alignSelf: "center", gap: space.sm,
    })).style({ paddingHorizontal: "comfort-x" }),
    options.tabHint,
  ).style({
    flexShrink: 0,
    paddingTop: space.sm,
    paddingBottom: "max(safe-bottom, 12px)",
    gap: space.sm,
    backgroundColor: colors.bg,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    display: () => options.actionVisible?.() === false ? "none" : "flex",
  });

  const notification = UIColumn(
    UIRow(
      UIButton(
        icon(assetIcon("lucide:bell"), colors.accentInk, 18),
        UIColumn(
          UIText(() => liveNotice.value?.title ?? "").style({ ...type.label, color: colors.accentInk }),
          UIText(() => liveNotice.value?.detail ?? "").style({ ...type.small, color: colors.textMuted, lineClamp: 2 }),
        ).style({ flex: 1, minWidth: 0 }),
      ).style({ flex: 1, minWidth: 0, gap: space.sm, padding: space.sm, minHeight: 44 })
        .named("open-live-order").onClick(openLiveNotice),
      UIButton(icon(assetIcon("lucide:x"), colors.textMuted, 16)).style({ width: 40, height: 44 })
        .named("dismiss-live-notice").onClick(() => { liveNotice.value = null; }),
    ).style({ ...cardStyle, alignItems: "center", backgroundColor: colors.ai, borderColor: colors.aiStrong }),
  ).style({ paddingHorizontal: "comfort-x", paddingTop: space.sm, flexShrink: 0,
    display: () => liveNotice.value && options.noticeVisible?.() !== false ? "flex" : "none" });
  const screen = UIScreen(UIRow(
    workspaceSidebar(options.onBack, options.sidebarTip),
    UIColumn(header(options.onBack), notification, body, footer).style({ flex: 1, minWidth: 0, minHeight: 0 }),
  ).style({ flex: 1, minHeight: 0, alignItems: "stretch" }))
    .style({ backgroundColor: colors.bg })
    .named(name);
  bindKeyboardScroll(screen, body);
  return options.onBack ? screen.onBack(options.onBack) : screen;
}
