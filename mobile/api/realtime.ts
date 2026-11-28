import type { ID, OrderDetail, OrderSummary, Proposal, ProposalEvent } from "../../shared/types";
import type { ApiClient, ProposalSocket } from "./client";

type Update = { orderId?: ID; proposalId?: ID; versionId?: ID };
type Listener = (update: Update) => void;
type Notice = { orderId: ID; type: ProposalEvent["type"]; title: string; detail: string };
const listeners = new Set<{ orderId?: ID; refresh: Listener }>();
const mentionedVersions = new Set<string>();
const orderNames = new Map<ID, string>();
const proposalStates = new Map<ID, string>();
const orderStatuses = new Map<ID, OrderSummary["openProposalStatus"]>();
export const liveNotice = signal<Notice | null>(null);
let openOrder: ((id: ID) => void) | undefined;
let enabled = false;

function remember(set: Set<string>, value: string) {
  if (set.has(value)) return false;
  set.add(value);
  if (set.size > 256) set.delete(set.values().next().value!);
  return true;
}

function decode(value: unknown): ProposalEvent | null {
  let data: Partial<ProposalEvent>;
  try { data = typeof value === "string" ? JSON.parse(value) : value; } catch { return null; }
  return data && (data.type === "proposal.countered" || data.type === "proposal.approved") &&
    typeof data.occurredAt === "string" && Number.isFinite(Date.parse(data.occurredAt)) &&
    [data.eventId, data.orderId, data.proposalId, data.versionId].every((id) => typeof id === "string" && id.length > 0 && id.length < 128)
    ? data as ProposalEvent : null;
}

export function createProposalUpdates(open: () => Promise<ProposalSocket>, callbacks: {
  refresh: Listener; event: (event: ProposalEvent) => void; state?: (connected: boolean) => void; polling?: () => void;
}) {
  const seen = new Set<string>();
  let active = false;
  let socket: ProposalSocket["socket"] | undefined;
  let connecting = false;
  let connected = false;
  let generation = 0;
  let retryDelay = 1000;
  let connectedAt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;

  function disconnect() {
    generation++;
    const prior = socket;
    socket = undefined;
    connecting = false;
    if (deadline !== undefined) clearTimeout(deadline);
    deadline = undefined;
    if (connected) callbacks.state?.(false);
    connected = false;
    prior?.close();
  }

  function reconnect() {
    if (!active || retry !== undefined) return;
    retry = setTimeout(() => {
      retry = undefined;
      void connect();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 30_000);
  }

  async function connect() {
    if (!active || socket || connecting) return;
    const attempt = ++generation;
    const fail = (code?: number) => {
      if (generation !== attempt) return;
      if (connected && Date.now() - connectedAt >= 10_000) retryDelay = 1000;
      disconnect();
      if (code !== 1008 && code !== 1009) reconnect();
    };
    connecting = true;
    deadline = setTimeout(fail, 10_000);
    try {
      const connection = await open();
      if (generation !== attempt) { connection.socket.close(); return; }
      socket = connection.socket;
      socket.addEventListener("close", fail);
      socket.addEventListener("error", fail);
      socket.addEventListener("message", (payload: unknown) => {
        if (generation !== attempt || !connected) return;
        const event = decode(payload);
        if (!event || !remember(seen, event.eventId)) return;
        retryDelay = 1000;
        callbacks.event(event);
        callbacks.refresh(event);
      });
      socket.addEventListener("open", () => {
        if (generation !== attempt) return;
        try { connection.authenticate(); } catch { fail(); return; }
        if (generation !== attempt) return;
        if (deadline !== undefined) clearTimeout(deadline);
        deadline = undefined;
        connected = true;
        connectedAt = Date.now();
        callbacks.state?.(true);
        callbacks.refresh({});
      });
    } catch { fail(); }
  }

  return {
    resume() {
      if (active) return;
      active = true;
      retryDelay = 1000;
      callbacks.refresh({});
      poll = setInterval(() => {
        if (active && !connected) {
          callbacks.polling?.();
          callbacks.refresh({});
        }
      }, 5000);
      void connect();
    },
    pause() {
      active = false;
      if (retry !== undefined) clearTimeout(retry);
      if (poll !== undefined) clearInterval(poll);
      retry = poll = undefined;
      disconnect();
    },
  };
}

function announce(event: Pick<ProposalEvent, "type" | "orderId" | "proposalId" | "versionId">, socketEvent: boolean) {
  if (!remember(mentionedVersions, `${event.type}:${event.proposalId}:${event.versionId}`)) return;
  const name = orderNames.get(event.orderId);
  const countered = event.type === "proposal.countered";
  liveNotice.value = {
    orderId: event.orderId,
    type: event.type,
    title: countered ? "Заказчик предложил изменения" : socketEvent ? "Заказчик согласовал правки" : "Правки согласованы",
    detail: name ? `Заказ «${name}»` : "Открыть заказ",
  };
}

export function acknowledgeProposal(proposal: Proposal) {
  if (!enabled) return;
  proposalStates.set(proposal.id, `${proposal.status}:${proposal.currentVersionId}`);
}

export function observeOrderList(list: readonly OrderSummary[]) {
  const changed: ID[] = [];
  if (!enabled) return changed;
  for (const order of list) {
    orderNames.set(order.id, order.title);
    const before = orderStatuses.get(order.id);
    const status = order.openProposalStatus;
    orderStatuses.set(order.id, status);
    if (before !== undefined && before !== status &&
      (status === "countered" || status === null && (before === "pending" || before === "countered"))) changed.push(order.id);
  }
  return changed;
}

export function observeOrder({ order, proposals }: OrderDetail, fromChangedList = false) {
  if (!enabled) return;
  orderNames.set(order.id, order.title);
  const notice = liveNotice.value;
  if (notice?.orderId === order.id && notice.detail === "Открыть заказ") {
    liveNotice.value = { ...notice, detail: `Заказ «${order.title}»` };
  }
  for (const [index, proposal] of proposals.entries()) {
    const key = `${proposal.status}:${proposal.currentVersionId}`;
    const previous = proposalStates.get(proposal.id);
    proposalStates.set(proposal.id, key);
    if (previous === key || !previous && !(fromChangedList && index === 0)) continue;
    if (proposal.status === "countered" || proposal.status === "approved") {
      announce({
        type: `proposal.${proposal.status}`, orderId: order.id, proposalId: proposal.id, versionId: proposal.currentVersionId,
      }, false);
    }
  }
}

export function watchProposals(refresh: Listener, orderId?: ID) {
  if (!enabled) return () => {};
  const watch = { refresh, orderId };
  listeners.add(watch);
  return () => { listeners.delete(watch); };
}

export function openLiveNotice() {
  const notice = liveNotice.value;
  if (!notice) return;
  liveNotice.value = null;
  openOrder?.(notice.orderId);
}

export function startProposalUpdates(open: () => Promise<ProposalSocket>, navigate: (id: ID) => void,
  api: Pick<ApiClient, "listOrders" | "getOrder">) {
  enabled = true;
  openOrder = navigate;
  const updates = createProposalUpdates(open, {
    refresh(update) {
      const activeOrders = new Set<ID>();
      let listVisible = false;
      for (const watch of listeners) {
        if (watch.orderId) activeOrders.add(watch.orderId);
        else listVisible = true;
        if (!watch.orderId || !update.orderId || watch.orderId === update.orderId) watch.refresh(update);
      }
      const readOrder = (id: ID) => api.getOrder(id).then((detail) => observeOrder(detail, true)).catch(() => {});
      if (update.orderId && !activeOrders.has(update.orderId)) void readOrder(update.orderId);
      if (!listVisible) void api.listOrders().then((orders) => {
        for (const id of observeOrderList(orders)) if (!activeOrders.has(id) && id !== update.orderId) void readOrder(id);
      }).catch(() => {});
    },
    event: (event) => {
      console.info(`[ScopeDiff Sync] WSS received ${event.type}`);
      announce(event, true);
    },
    polling: () => console.info("[ScopeDiff Sync] REST fallback poll"),
  });
  const resume = () => { if (device.online && app.state === "active") updates.resume(); };
  app.addEventListener("resume", resume);
  app.addEventListener("pause", updates.pause);
  device.addEventListener("online", resume);
  device.addEventListener("offline", updates.pause);
  resume();
}
