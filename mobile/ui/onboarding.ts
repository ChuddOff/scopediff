import { completeTour, isTourStep, skipTour, tour, welcome } from "../onboarding";
import { card, dialog, icon, primaryButton, wordmark } from "./components";
import { colors, radius, space, type } from "./theme";

const copy = {
  services_tab: ["Начнём с услуг", "Добавьте услуги, которые вы оказываете. Это поможет ScopeDiff понимать, какие работы обычно входят в ваши договорённости"],
  service_add: ["Добавьте первую услугу", "Расскажите о своих услугах голосом, загрузите описание или создайте услугу вручную"],
  service_method: ["Выберите удобный способ", "Создайте услугу самостоятельно или воспользуйтесь AI, который поможет заполнить её описание"],
  orders_tab: ["Перейдём к заказам", "Здесь будут храниться все ваши заказы, независимо от того, на какой площадке вы работаете"],
  order_add: ["Создайте первый заказ", "Добавьте первоначальные условия работы. ScopeDiff будет сравнивать с ними новые пожелания заказчика"],
  changes: ["Теперь вы готовы", "Когда заказчик попросит что-то изменить, добавьте его новые пожелания. ScopeDiff поможет определить дополнительные работы и подготовить предложение по правкам"],
};

function textButton(label: string, name: string, action: () => void) {
  return UIButton(UIText(label).style({ ...type.label, color: colors.accentInk })).style({
    alignSelf: "flex-start", minHeight: 40, paddingHorizontal: space.xs, borderRadius: radius.control,
    $pressed: { backgroundColor: colors.aiStrong },
  }).named(name).onClick(action);
}

export function welcomeDialog(begin: () => void) {
  return dialog(
    UIRow(wordmark(22), UIButton(icon(assetIcon("lucide:x"), colors.textMuted, 18))
      .style({ width: 40, height: 40, borderRadius: radius.control, $pressed: { backgroundColor: colors.control } })
      .named("welcome-close").onClick(skipTour),
    ).style({ justifyContent: "space-between", alignItems: "center" }),
    UIText("Все заказы. Все договорённости").style({ ...type.page, fontSize: 24, lineHeight: 30, letterSpacing: -0.5 }),
    UIText("Храните заказы с разных площадок в одном месте, фиксируйте условия работы и согласовывайте правки с заказчиками.")
      .style({ ...type.body, color: colors.textMuted }),
    primaryButton("Познакомиться с приложением", "welcome-start", begin),
    textButton("Пропустить", "welcome-skip", skipTour).style({ alignSelf: "center" }),
  ).style({ gap: space.md }).bindShow(welcome).onDismiss(skipTour);
}

export function tourTip(step: keyof typeof copy, visible = () => true, side: "left" | "right" | "center" | "up" = "center") {
  const [heading, description] = copy[step];
  const tab = side === "left" || side === "right";
  const arrow = UIColumn(icon(side === "up" ? assetIcon("lucide:arrow-up") : assetIcon("lucide:arrow-down"), colors.accent, 19)).style({
    width: tab ? "50%" : "100%", alignItems: "center", alignSelf: side === "right" ? "flex-end" : "flex-start",
  });
  return UIColumn(
    side === "up" ? arrow : null,
    card(
      UIText(heading).style({ ...type.card, color: colors.accentInk }),
      UIText(`${description}.`).style(type.small),
      step === "changes" ? textButton("Понятно", "tour-complete", completeTour) : null,
    ).style({ backgroundColor: colors.ai, borderColor: colors.aiStrong, paddingHorizontal: space.md,
      width: tab ? "calc(100% - 40px)" : "100%", maxWidth: 520, alignSelf: "center",
      paddingTop: space.md, paddingBottom: space.xs, gap: space.xs }),
    side !== "up" ? arrow : null,
  ).style({ width: "100%", display: () => isTourStep(step) && visible() ? "flex" : "none" }).named(`tour-${step}`);
}

export const isTourOrder = (id: string) => isTourStep("changes") && tour.value?.orderId === id;
