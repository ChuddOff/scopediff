import type { ProposalSocket } from "../api/client";
import { createProposalUpdates } from "../api/realtime";
import { page, pageBody, secondaryButton } from "../ui/components";

type Events = { open: () => void; close: () => void; error: () => void; message: (payload: unknown) => void };
let events: Partial<Events> = {};
let available = true;
const connects = signal(0);
const authorizations = signal(0);
const reads = signal(0);
const notices = signal(0);
const state = signal(false);
const update = {
  type: "proposal.countered", eventId: "event-a", orderId: "order-a", proposalId: "proposal-a", versionId: "version-b",
  occurredAt: "2026-11-28T12:00:00Z",
};
const realtime = createProposalUpdates(async () => {
  connects.value++;
  if (!available) throw new Error("Offline fixture");
  events = {};
  const socket: ProposalSocket["socket"] = {
    addEventListener(channel, listener) { events[channel] = listener; },
    close() {},
  };
  return { socket, authenticate() { authorizations.value++; } };
}, {
  refresh: () => { reads.value++; },
  event: () => { notices.value++; },
  state: (connected) => { state.value = connected; },
});

page("realtime-test", pageBody(
  UIText(() => `Соединений: ${connects.value} · Авторизаций: ${authorizations.value}`),
  UIText(() => `Обновлений: ${reads.value} · Событий: ${notices.value}`),
  UIText(() => state.value ? "Сокет подключён" : "Сокет недоступен"),
  secondaryButton("Открыть сокет", "fixture-open", () => events.open?.()),
  secondaryButton("Отправить два одинаковых события", "fixture-events", () => {
    events.message?.(JSON.stringify(update));
    events.message?.(update);
  }),
  secondaryButton("Потерять сеть", "fixture-drop", () => { available = false; events.error?.(); }),
  secondaryButton("Вернуть сеть", "fixture-restore", () => { available = true; }),
  secondaryButton("Свернуть", "fixture-pause", realtime.pause),
)).onOpen(realtime.resume).onClose(realtime.pause).open();
