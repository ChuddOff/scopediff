import { createHttpApi } from "../../api/http";
import { page, pageBody, secondaryButton } from "../../ui/components";

const base = "https://scope-diff.invalid/api/v1";
const client = createHttpApi(base, {
  request: (url, options) => fetch(url.replace(base, "http://127.0.0.1:49335/api/v1"), options),
});
const status = signal("");

page("audio-wire-test", pageBody(
  secondaryButton("Передать тестовое вложение", "audio-wire-send", async () => {
    try {
      const [audio] = await openFilePicker({ multiple: true });
      if (!audio) return;
      const result = await client.transcribe({ audio, kind: "comment", title: "", context: "", currentText: "" });
      status.value = result.text;
    } catch { status.value = "Форма транскрипции не принята"; }
  }),
  UIText(() => status.value),
)).open();
