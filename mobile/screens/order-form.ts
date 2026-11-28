import type { Service } from "../../shared/types";
import { api, errorMessage, isConflict, isOutcomeUnknown, type LinkedOrder, type LinkedOrderInput, type OrderPatch } from "../api/client";
import { maxOrderUrl, normalizedOrderUrl } from "../orders/link";
import { errorNotice, mutation } from "../ui/async";
import { aiNote, hint, icon, page, pageBody, pageTitle, primaryButton } from "../ui/components";
import { dictationField } from "../ui/dictation-field";
import { dateField, field, fieldLabel, textInput } from "../ui/fields";
import { trackFormFocus } from "../ui/form-focus";
import { servicePicker } from "../ui/service-picker";
import { colors, space } from "../ui/theme";

export function orderForm(order: LinkedOrder | null, preset: Service | null, onSaved: (value: LinkedOrder) => void, onReview = () => Router.pop()) {
  const save = mutation();
  const needsReview = signal(false);
  const title = textInput("order-title", "Например, лендинг для студии", order?.title ?? "", 160);
  const externalUrl = textInput("order-external-url", "https://...", order?.externalUrl ?? "", maxOrderUrl * 2)
    .style({ type: "url", paddingLeft: 38 });
  const linkError = signal("");
  externalUrl.onChange(() => { linkError.value = ""; });
  trackFormFocus(externalUrl);
  const deadline = dateField("Срок", "order-deadline", "clear-deadline", order?.deadline ?? null);

  const initialService = order?.serviceSnapshot
    ? { ...order.serviceSnapshot, id: order.serviceId }
    : preset;
  const picker = servicePicker(initialService);
  const description = dictationField("order-agreements", "Подробное описание",
    "Опишите задачу, требования и условия", order?.agreements ?? "", {
      kind: "order", title: () => title.value,
      context: () => {
        const service = picker.selected.value;
        return [
          service ? `Услуга: ${service.name}. ${service.description}` : "",
          order?.completedWork ? `Выполненная работа только для контекста, не часть исходного задания: ${order.completedWork}` : "",
        ].filter(Boolean).join("\n");
      },
    });

  function submit() {
    let link: string | null;
    try { link = normalizedOrderUrl(externalUrl.value); } catch (error) { linkError.value = errorMessage(error); return; }
    const input: LinkedOrderInput = {
      title: title.value, agreements: description.input.value, completedWork: "",
      deadline: deadline.value(), serviceId: picker.selected.value?.id ?? null,
      ...(link ? { externalUrl: link } : {}),
    };
    const patch: OrderPatch = { title: input.title, agreements: input.agreements, deadline: input.deadline, serviceId: input.serviceId };
    if (order && link !== (order.externalUrl ?? null)) patch.externalUrl = link;
    const removesArchivedService = order?.serviceId === null && order.serviceSnapshot && !picker.selected.value;
    if (order?.serviceId === input.serviceId && !removesArchivedService) delete patch.serviceId;
    void save.run(() => order ? api.updateOrder(order.id, patch) : api.createOrder(input), onSaved, (error) => {
      needsReview.value = isConflict(error) || isOutcomeUnknown(error);
    });
  }

  return page("order-form", pageBody(
    pageTitle(order ? "Редактировать заказ" : "Новый заказ"),
    field("Название", title, true),
    UIColumn(fieldLabel("Услуга"), picker.control).style({ gap: space.sm }),
    description.node,
    aiNote("Помогите AI понять задачу", "Опишите задачу, требования и условия работы. Это поможет AI точнее анализировать правки заказчика."),
    UIColumn(
      fieldLabel("Ссылка на заказ"),
      UIBox(externalUrl, UIBox(icon(assetIcon("lucide:link"), colors.textMuted, 16)).style({
        position: "absolute", left: space.md, top: 16, pointerEvents: "none",
      })).style({ position: "relative", alignItems: "stretch" }),
      hint("Для быстрого перехода к заказу на исходной площадке"),
    ).style({ gap: space.xs }),
    deadline.node,
  ), {
    feedback: errorNotice(() => linkError.value || save.error.value).named("external-link-error"),
    action: primaryButton(() => save.pending.value ? "Сохраняем…" : needsReview.value ? "Проверить данные" : "Сохранить заказ", "save-order", () => {
      if (description.busy()) return;
      if (needsReview.value) {
        needsReview.value = false;
        onReview();
      } else submit();
    }),
    onBack: () => { if (!save.pending.value) Router.pop(); },
  }).widgets(picker.modal).onClose(description.cancel);
}
