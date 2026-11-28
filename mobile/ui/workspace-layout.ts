export type WorkspaceTab = "orders" | "services";

const wideBreakpoint = 840;
export const wideWorkspace = signal(false);
export const workspaceTab = signal<WorkspaceTab>("orders");
let workspace: UITabs | undefined;

export function attachWorkspace(tabs: UITabs) {
  workspace = tabs;
  const measure = (width: number) => {
    wideWorkspace.value = device.platform !== "android" && device.platform !== "ios" && width >= wideBreakpoint;
  };
  device.addEventListener("resize", measure);
  measure(device.width);
  workspaceTab.value = "orders";
  tabs.bar.style({ display: () => wideWorkspace.value ? "none" : "flex" });
  tabs.onSelect((id) => {
    if (id === "orders" || id === "services") workspaceTab.value = id;
  });
}

export function goToWorkspace(id: WorkspaceTab, onBack?: () => void) {
  const tabs = workspace;
  if (!tabs) return;
  const screen = Router.current;
  if (screen === tabs) { tabs.select(id); return; }
  if (!onBack) return;

  // Router.pop reports its new page asynchronously. Wait for it to mount before selecting a tab.
  // Invoke the existing back handler first so a form can keep a pending save on screen.
  const cleanup = () => {
    Router.removeEventListener("change", moved);
    clearTimeout(deadline);
  };
  const moved = (page: Presentable) => {
    if (page === screen) return;
    setTimeout(() => {
      if (Router.current !== page) { cleanup(); return; }
      if (page !== tabs) { Router.pop(0, { transition: "none" }); return; }
      cleanup();
      tabs.select(id);
    }, 0);
  };
  const deadline = setTimeout(cleanup, 1200);
  Router.addEventListener("change", moved);
  onBack();
}
