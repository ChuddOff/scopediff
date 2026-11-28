import { proposalExportTitle } from "../proposals/export";
import { card, hint, page, pageBody, pageTitle, primaryButton, secondaryButton } from "../ui/components";
import { field, textArea } from "../ui/fields";
import { colors, space, type } from "../ui/theme";

function copyControl(name: string, read: () => string, success: string) {
  const manual = signal(false);
  const copying = signal(false);
  const input = textArea(name, "", "", 240000, 82);
  async function copy() {
    if (copying.value) return;
    copying.value = true;
    const value = read();
    try {
      clipboard.write(value);
      if (await clipboard.read() !== value) throw new Error("Clipboard mismatch");
      manual.value = false;
      toast(success);
    } catch {
      input.value = read();
      manual.value = true;
    } finally {
      copying.value = false;
    }
  }
  return {
    copy,
    manual,
    update() { input.value = read(); },
    node: UIColumn(
      hint("Скопировать автоматически не удалось. Выделите содержимое поля и скопируйте вручную."),
      field("Для ручного копирования", input),
    ).style({ gap: space.sm, display: () => manual.value ? "flex" : "none" }),
  };
}

export function textExport(markdown: string, plain: string) {
  const format = signal<"markdown" | "plain">("markdown");
  const content = () => format.value === "markdown" ? markdown : plain;
  const document = copyControl("manual-export-text", content, "Текст скопирован");
  const email = `mailto:?subject=${encodeURIComponent(proposalExportTitle)}&body=${encodeURIComponent(plain)}`;
  return page("proposal-export", pageBody(
    pageTitle("Текст для отправки"),
    UIRow(
      secondaryButton("Markdown", "export-markdown-view", () => { format.value = "markdown"; document.update(); }).style({
        flex: 1, backgroundColor: () => format.value === "markdown" ? colors.ai : colors.surface,
      }),
      secondaryButton("Обычный текст", "export-plain-view", () => { format.value = "plain"; document.update(); }).style({
        flex: 1, backgroundColor: () => format.value === "plain" ? colors.ai : colors.surface,
      }),
    ).style({ gap: space.sm }),
    document.node,
    card(UIText(content).style(type.body).named("export-content"))
      .style({ gap: space.md, display: () => document.manual.value ? "none" : "flex" }),
    email.length <= 6000 ? secondaryButton("Отправить текст по почте", "export-email", () => openURL(email)) : null,
  ), {
    onBack: () => Router.pop(),
    action: primaryButton(() => format.value === "markdown" ? "Скопировать Markdown" : "Скопировать текст", "copy-export",
      () => { void document.copy(); }, assetIcon("lucide:copy")),
  });
}

export function urlExport(url: string, pdf: boolean, afterBack: () => void) {
  const link = copyControl("manual-export-link", () => url, "Ссылка скопирована");
  return page("proposal-link", pageBody(
    pageTitle(pdf ? "PDF-документ" : "Интерактивная ссылка"),
    hint(pdf ? "Документ откроется в браузере. Там его можно скачать или переслать." : "Передайте ссылку заказчику, чтобы он мог согласовать условия или предложить изменения."),
    secondaryButton("Скопировать ссылку", "copy-link", () => { void link.copy(); }),
    link.node,
  ), {
    onBack: () => {
      Router.pop();
      afterBack();
    },
    action: primaryButton("Открыть в браузере", "open-export", () => openURL(url), assetIcon("lucide:external-link")),
  });
}
