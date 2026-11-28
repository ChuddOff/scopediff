import { textExport, urlExport } from "../screens/proposal-export";
import { page, pageBody, secondaryButton } from "../ui/components";
import { field, textArea } from "../ui/fields";

Router.init(page("clipboard-check", pageBody(
  secondaryButton("Текст и Markdown", "test-copy-text", () => {
    Router.push(textExport("# Предложение по правкам\n\n**Монтаж** · 1 500 ₽", "Предложение по правкам\n\nМонтаж · 1 500 ₽"));
  }),
  secondaryButton("Интерактивная ссылка", "test-copy-link", () => {
    Router.push(urlExport("https://example.com/share/clipboard-test", false, () => {}));
  }),
  field("Контрольная вставка", textArea("clipboard-destination", "Вставьте сюда", "")),
)), { showDefaultBackButton: false });
