import { api, configureApi } from "../api/client";
import { mockApi } from "../api/mock";
import { aiInputScreen } from "../screens/ai-input";
import { page, pageBody, secondaryButton } from "../ui/components";
import { dictationField } from "../ui/dictation-field";
import type { Recorder } from "../ui/speech";

function fakeRecorder(): Recorder {
  const listeners: Partial<AudioRecorderEvents> = {};
  return {
    addEventListener(channel, callback) { listeners[channel] = callback; },
    async start(options) {
      if (options?.maxDuration !== 120_000 || options.bitrate !== 64) {
        throw new Error("Expected 120 seconds of compressed recording");
      }
    },
    async stop() {
      return { file: new File(0, "recording.webm", 4000), mimeType: "audio/webm", duration: 120 };
    },
    cancel() {},
  };
}

const attempts = signal(0);
const savedVoice = signal("");
let voiceUploads = 0;
let releaseResponse: (() => void) | undefined;
const localEnhance = mockApi.enhanceDescription;
configureApi({
  ...mockApi,
  async transcribe(input) {
    if (input.audio.name !== "recording.webm") throw new Error("Audio file lost");
    if (input.kind === "service_import") {
      if (++voiceUploads === 1) throw { error: { message: "Тестовая ошибка сети при отправке аудио." } };
      return { text: "Монтаж видео — Adobe Premiere Pro, 1500 рублей." };
    }
    if (input.currentText !== "Исходный текст." || input.context !== "Описание заказа") throw new Error("Audio context lost");
    return { text: "алло-алло, раз-два-три" };
  },
  async enhanceDescription(input) {
    if (input.kind !== "change_item" || input.title !== "Правка" || input.context !== "Описание заказа" ||
      input.currentText !== "Исходный текст." || input.dictation !== "алло-алло, раз-два-три") {
      throw { error: { message: "Некорректный контекст запроса." } };
    }
    attempts.value++;
    if (attempts.value === 2) throw { error: { message: "Тестовый сбой обработки." } };
    if (attempts.value === 3) await new Promise<void>((resolve) => { releaseResponse = resolve; });
    return localEnhance(input);
  },
});

const example = dictationField("test-description", "Описание", "Текст", "Исходный текст.", {
  kind: "change_item", title: () => "Правка", context: () => "Описание заказа",
}, fakeRecorder);
Router.init(page("dictation-test", pageBody(
  example.node,
  secondaryButton("Завершить тестовый запрос", "finish-request", () => releaseResponse?.()),
  UIText(() => `Запросов: ${attempts.value}`),
  secondaryButton("Открыть голосовой импорт", "voice-test", () => Router.push(aiInputScreen({
    entity: "service", mode: "voice", title: "Услуги голосом", button: "Импортировать услуги",
    recorder: fakeRecorder, submit: api.importServices,
    onSaved: ([service]) => { savedVoice.value = service.description; Router.pop(); },
  }))),
  UIText(() => savedVoice.value),
)), { showDefaultBackButton: false });
