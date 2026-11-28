import type { ID } from "../shared/types";
import type { ApiClient, LinkedOrderSummary } from "./api/client";

const storageKey = "scope.diff.onboarding.v1";
const steps = ["services_tab", "service_add", "service_method", "service_create", "orders_tab", "order_add", "order_create", "changes"] as const;
export type TourStep = typeof steps[number];
type Progress = { status: "in_progress"; step: TourStep; orderId?: ID };
type State = { status: "not_started"; welcomeShown?: boolean } | Progress | { status: "completed" | "skipped" };

export const tour = signal<Progress | null>(null);
export const welcome = signal(false);
let retryInitialization: (() => void) | undefined;
let currentState: State | undefined;

function read(): State {
  if (currentState) return currentState;
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? "null") as State | null;
    if (value?.status === "completed" || value?.status === "skipped") return value;
    if (value?.status === "in_progress" && steps.includes(value.step)) return value;
    if (value?.status === "not_started") return value;
  } catch { /* A bad value cannot prevent the app from opening. */ }
  return { status: "not_started" };
}

function save(state: State) {
  currentState = state;
  tour.value = state.status === "in_progress" ? state : null;
  try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch { /* The current session can continue. */ }
}

function move(step: TourStep, orderId?: ID) { save({ status: "in_progress", step, orderId }); }

function finish(status: "completed" | "skipped") {
  welcome.value = false;
  save({ status });
}

export const skipTour = () => finish("skipped");
export const completeTour = () => finish("completed");
export const isTourStep = (step: TourStep) => tour.value?.step === step;
export const recheckWelcome = () => retryInitialization?.();

export function onboardingRootOpened(tab: "orders" | "services") {
  const step = tour.value?.step;
  if (tab === "services" && (step === "services_tab" || step === "service_create" || step === "service_method")) move("service_add");
  if (tab === "orders" && (step === "orders_tab" || step === "order_create")) move("order_add");
}

export function onboardingMethods(entity: "order" | "service") {
  if (entity === "service" && isTourStep("service_add")) move("service_method");
  if (entity === "order" && (isTourStep("order_add") || isTourStep("orders_tab"))) move("order_create");
}

export function onboardingServiceChosen() { if (isTourStep("service_method")) move("service_create"); }

export function onboardingServiceCreated() {
  if (!isTourStep("service_create")) return false;
  move("orders_tab");
  return true;
}

export function onboardingOrderCreated(id: ID) { if (tour.value) move("changes", id); }

export function startOnboarding(client: ApiClient, tabs: UITabs, openOrder: (id: ID) => void) {
  let state = read();
  let checking = false;
  let started = false;
  let hasServices = false;
  const atRoot = () => Router.current === tabs && tabs.pager.depth === 1;

  function resumeStep(existing: LinkedOrderSummary[], previous: Progress) {
    const active = existing.filter((order) => order.status === "active");
    const order = active.find(({ id }) => id === previous.orderId) ?? active.find((entry) => !entry.openProposalStatus) ?? active[0];
    if (order) {
      move("changes", order.id);
      if (atRoot()) {
        if (tabs.tab !== "orders") tabs.select("orders");
        openOrder(order.id);
      }
    } else if (existing.length || previous.step === "changes") completeTour();
    else if (hasServices) move(tabs.tab === "orders" ? "order_add" : "orders_tab");
    else move(tabs.tab === "services" ? "service_add" : "services_tab");
  }

  async function reconcile() {
    if (checking || !atRoot() || welcome.value) return;
    if (started) state = read();
    if (state.status === "completed" || state.status === "skipped") return;
    const pending = state;
    checking = true;
    try {
      const [orders, services] = await Promise.all([client.listOrders(), client.listServices()]);
      if (!atRoot()) return;
      started = true;
      retryInitialization = undefined;
      hasServices = services.length > 0;
      if (pending.status === "in_progress") { resumeStep(orders, pending); return; }
      if (orders.length) completeTour();
      else if (pending.status === "not_started" && pending.welcomeShown) skipTour();
      else {
        save({ status: "not_started", welcomeShown: true });
        welcome.value = true;
      }
    } catch { /* Wait for the next successful load or foreground event. */ }
    finally { checking = false; }
  }

  retryInitialization = () => { if (!started) void reconcile(); };
  tabs.onSelect((id) => {
    if (id === "services" && isTourStep("services_tab")) move("service_add");
    if (id === "orders" && isTourStep("orders_tab")) move("order_add");
    recheckWelcome();
  });
  effect(() => {
    tabs.badge("services", isTourStep("services_tab"));
    tabs.badge("orders", isTourStep("orders_tab"));
  });
  app.addEventListener("resume", () => { void reconcile(); });
  void reconcile();
  return () => {
    welcome.value = false;
    if (hasServices) move(tabs.tab === "orders" ? "order_add" : "orders_tab");
    else move(tabs.tab === "services" ? "service_add" : "services_tab");
  };
}
