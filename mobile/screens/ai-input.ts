import type { ID, Service } from "../../shared/types";
import { maxBinaryBytes, maxScreenshots, uploadBytes, validateScreenshots, validateScreenshotResolution } from "../api/ai-input";
import { api, errorMessage, isConflict, isOutcomeUnknown, type AiInput, type TranscriptionKind } from "../api/client";
import { errorNotice, mutation } from "../ui/async";
import { aiNote, cardStyle, hint, icon, page, pageBody, pageTitle, primaryButton, progressBar, secondaryButton } from "../ui/components";
import { dictationField } from "../ui/dictation-field";
import { field, fieldLabel, textArea } from "../ui/fields";
import { servicePicker } from "../ui/service-picker";
import { screenshotOptimizer } from "../ui/screenshot-files";
import { audioInput, lastVoiceRecording, maxRecordingSeconds, recordingDetails, recordingTime, type Recorder } from "../ui/speech";
import { colors, radius, space, type } from "../ui/theme";

export type AiMode = "voice" | "screenshots" | "text";
type AiScreenOptions<T> = {
  entity: "service" | "order" | "changes";
  mode: AiMode;
  title: string;
  button: string;
  preset?: Service;
  context?: string;
  contextTitle?: string;
  voiceKind?: TranscriptionKind;
  recorder?: () => Recorder | null;
  submit: (input: AiInput, serviceId?: ID) => Promise<T>;
  onSaved: (result: T) => void;
  onReview?: () => Promise<void> | void;
};

export function aiInputScreen<T>(options: AiScreenOptions<T>) {
  const save = mutation();
  const review = mutation();
  const needsReview = signal(false);
  const example = api.demoExamples?.[options.entity];
  const picker = options.entity === "order" ? servicePicker(options.preset ?? null) : null;
  const screenshots = signal<readonly File[]>([]);
  const optimize = screenshotOptimizer();
  const picking = signal(false);
  const optimizing = signal(false);
  const screenshotInfo = signal("");
  const inputError = signal("");
  const voiceAvailable = options.mode === "voice" && (Boolean(options.recorder) || AudioRecorder.supported);
  const showVoiceText = signal(!voiceAvailable);
  const fullTranscript = signal("");
  const voiceText = options.mode === "voice" ? textArea("ai-text", "Опишите пожелания или вставьте переписку", "") : null;
  const context = () => {
    const service = picker?.selected.value;
    return [options.context ?? (options.entity === "service" ? "Импорт услуг фрилансера: состав работ, ограничения, условия."
      : options.entity === "order" ? "Импорт заказа: задача, условия и выполненная работа." : ""),
    service ? `Услуга: ${service.name}. ${service.description}` : ""].filter(Boolean).join("\n");
  };
  const written = options.mode === "voice" ? null : dictationField(
    "ai-text", options.mode === "screenshots" ? "Комментарий" : options.entity === "service" ? "Описание услуг" : "Пожелания",
    options.mode === "screenshots" ? "Что важно учесть в переписке" : options.entity === "service"
      ? "Вставьте описание услуг или перечислите, что в них входит" : "Вставьте переписку или опишите, что нужно изменить", "",
    {
      kind: options.entity === "changes" ? "change_item" : options.entity,
      audioKind: options.mode === "screenshots" ? "comment" : undefined,
      title: () => options.contextTitle ?? options.title, context,
      minHeight: options.mode === "text" ? 180 : 82,
    },
  );
  const text = voiceText ?? written!.input;
  let visible = false;
  let voiceServiceId: ID | undefined;

  function requireReview(error: unknown) {
    needsReview.value = Boolean(options.onReview) && (isConflict(error) || isOutcomeUnknown(error));
  }

  const capture = audioInput(
    () => {
      voiceServiceId = picker?.selected.value?.id ?? undefined;
      return {
        kind: options.voiceKind ?? (options.entity === "service" ? "service_import"
          : options.entity === "order" ? "order_import" : "proposal_create"),
        title: options.contextTitle ?? picker?.selected.value?.name ?? "",
        context: context(), currentText: text.value,
      };
    },
    async (transcript, recorded, isCurrent) => {
      const result = await options.submit({ text: [recorded.currentText.trim(), transcript].filter(Boolean).join("\n") }, voiceServiceId);
      if (isCurrent()) {
        const clip = capture.clip.value;
        if (clip && !api.demo) lastVoiceRecording.value = { file: clip.file, mimeType: clip.mimeType, duration: clip.duration };
        options.onSaved(result);
      }
    },
    { create: options.recorder, onError: requireReview },
  );

  function screenshotFields() {
    const fields: Record<string, string> = { text: text.value.trim() };
    const selectedService = picker?.selected.value?.id;
    if (selectedService) fields.serviceId = selectedService;
    return fields;
  }

  async function prepareScreenshots() {
    const original = screenshots.value;
    optimizing.value = true;
    try {
      const optimized = await optimize(original, screenshotFields());
      if (!visible) return;
      screenshots.value = optimized;
      const count = optimized.filter((file, index) => file !== original[index]).length;
      if (count) screenshotInfo.value = `Оптимизировано без уменьшения разрешения: ${count}.`;
      validateScreenshots(optimized, screenshotFields());
      await validateScreenshotResolution(optimized);
    } finally {
      optimizing.value = false;
    }
  }

  async function pickScreenshots() {
    if (picking.value || optimizing.value || save.pending.value || screenshots.value.length >= maxScreenshots) return;
    inputError.value = "";
    picking.value = true;
    try {
      const files = await openFilePicker({ accept: "image/png,image/jpeg,image/webp", multiple: true });
      if (!visible || !files.length) return;
      const remaining = maxScreenshots - screenshots.value.length;
      screenshots.value = [...screenshots.value, ...files.slice(0, remaining)];
      screenshotInfo.value = "";
      const overflow = files.length > remaining ? "Помещается до 10 изображений. Остальные файлы не добавлены." : "";
      try { await prepareScreenshots(); } catch (error) { inputError.value = errorMessage(error); }
      if (overflow) inputError.value = [overflow, inputError.value].filter(Boolean).join(" ");
    } catch {
      if (visible) inputError.value = "Не удалось открыть выбор файлов. Попробуйте снова.";
    } finally {
      picking.value = false;
    }
  }

  const recording = () => capture.phase.value === "recording";
  const voiceStatus = () => {
    switch (capture.phase.value) {
      case "starting": return "Включаем микрофон…";
      case "recording": return "Идёт запись";
      case "finishing": return "Сохраняем запись…";
      case "transcribing": return "Отправляем аудио на распознавание…";
      case "processing": return api.demo ? "Демо: обрабатываем запись…" : "Обрабатываем с AI…";
      default: return capture.clip.value ? "Запись сохранена" : "Нажмите, чтобы начать запись";
    }
  };
  const voiceInput = voiceText && UIColumn(
    voiceAvailable ? UIColumn(
      UIButton(UIColumn(() => [icon(recording() ? assetIcon("lucide:square") : assetIcon("lucide:mic"),
        recording() ? colors.danger : colors.accentInk, 30)]))
        .style({
          width: 78, height: 78, borderRadius: 39,
          backgroundColor: () => recording() ? colors.dangerSurface : colors.ai,
          opacity: () => capture.clip.value || (capture.busy() && !recording()) ? 0.55 : 1,
        })
        .named("dictate").onClick(() => {
          if (save.pending.value || review.pending.value) return;
          text.blur();
          void capture.toggle();
        }),
      UIText(() => recordingTime(capture.elapsed.value)).style({
        ...type.card, fontSize: 24, lineHeight: 32, display: () => recording() ? "flex" : "none",
      }),
      UIColumn(
        progressBar(() => capture.elapsed.value / maxRecordingSeconds),
        hint(`Максимум ${recordingTime(maxRecordingSeconds)}`).style({ textAlign: "center" }),
      ).style({ width: "100%", gap: space.sm, display: () => recording() ? "flex" : "none" }),
      UIText(voiceStatus).style({ ...type.card, textAlign: "center" }),
      hint("Нажмите, чтобы завершить").style({ display: () => recording() ? "flex" : "none" }),
    ).style({ alignItems: "center", gap: space.md, paddingVertical: space.xl }) : hint("Запись недоступна. Введите текст вручную."),
    errorNotice(capture.message),
    secondaryButton("Отменить запись", "cancel-audio", () => capture.cancel())
      .style({ display: () => recording() || capture.phase.value === "starting" ? "flex" : "none" }),
    UIColumn(
      hint(() => capture.clip.value ? recordingDetails(capture.clip.value) : ""),
      secondaryButton("Поделиться аудиофайлом", "share-recorded-audio", () => {
        const clip = capture.clip.value;
        if (clip && !capture.busy()) share(clip.file, recordingDetails(clip));
      }),
      secondaryButton(() => capture.transcript.value ? "Повторить обработку" : "Отправить аудио",
        "retry-audio", () => { if (!needsReview.value && !review.pending.value && !save.pending.value) void capture.send(); })
        .style({ display: () => needsReview.value ? "none" : "flex" }),
      secondaryButton("Использовать расшифровку", "use-audio-text", () => {
        const combined = [text.value.trim(), capture.transcript.value].filter(Boolean).join("\n");
        if (combined.length > 12000) {
          capture.message.value = "Расшифровка слишком длинная. Скопируйте нужный фрагмент из поля ниже.";
          fullTranscript.value = capture.transcript.value;
          return;
        }
        text.value = combined;
        fullTranscript.value = "";
        capture.discard();
        showVoiceText.value = true;
      }).style({ display: () => capture.transcript.value ? "flex" : "none" }),
      secondaryButton("Удалить запись", "discard-audio", capture.discard),
    ).style({ gap: space.sm, display: () => capture.clip.value && !capture.busy() ? "flex" : "none" }),
    UIColumn(
      hint(() => lastVoiceRecording.value ? recordingDetails(lastVoiceRecording.value) : ""),
      secondaryButton("Поделиться последней записью", "share-last-recording", () => {
        const recording = lastVoiceRecording.value;
        if (recording) share(recording.file, recordingDetails(recording));
      }),
      secondaryButton("Удалить последнюю запись", "discard-last-recording", () => { lastVoiceRecording.value = null; }),
    ).style({ gap: space.sm, display: () => lastVoiceRecording.value && !capture.clip.value && !capture.busy() ? "flex" : "none" }),
    UIColumn(() => fullTranscript.value
      ? [field("Расшифровка", textArea("voice-transcript", "", fullTranscript.value, 250000, 72))]
      : []).style({ display: () => fullTranscript.value ? "flex" : "none" }),
    field("Текст", voiceText).style({ display: () => showVoiceText.value && !capture.busy() ? "flex" : "none" }),
    voiceAvailable ? secondaryButton("Ввести текст", "voice-use-text", () => {
      if (capture.phase.value === "starting") capture.cancel();
      showVoiceText.value = true;
    }).style({ display: () => !showVoiceText.value &&
      (capture.phase.value === "idle" || capture.phase.value === "starting") ? "flex" : "none" }) : null,
  ).style({ gap: space.sm });

  const fileSlot = (index: number) => UIColumn(() => {
    const file = screenshots.value[index];
    if (!file) return [];
    return [UIColumn(
        UIRow(UIText(String(index + 1)).style(type.label), UIButton(icon(assetIcon("lucide:x"), colors.textMuted, 16))
          .style({ width: 40, height: 40, borderRadius: radius.control, $pressed: { backgroundColor: colors.control } })
          .named(`remove-screenshot-${index + 1}`).onClick(() => {
            if (save.pending.value || picking.value || optimizing.value) return;
            inputError.value = "";
            screenshotInfo.value = "";
            screenshots.value = screenshots.value.filter((_, position) => position !== index);
          })).style({ justifyContent: "space-between", paddingLeft: space.sm, alignItems: "center" }),
        UIImage(file).style({ width: "100%", height: 62, borderRadius: space.xs, objectFit: "contain" }),
        UIText(file.name).style({ ...type.small, lineClamp: 1, paddingHorizontal: space.sm, paddingBottom: space.sm }),
    ).style({ ...cardStyle, minHeight: 105, borderRadius: radius.control })];
  }).style({ flex: 1, minWidth: 0 });

  const fileInput = options.mode === "screenshots" && UIColumn(
    UIRow(UIText("Изображения").style(type.card), hint(() => `${screenshots.value.length} из ${maxScreenshots}`))
      .style({ justifyContent: "space-between", alignItems: "center", gap: space.sm }),
    UIColumn(Array.from({ length: Math.ceil(maxScreenshots / 3) }, (_, row) =>
      UIRow(fileSlot(row * 3), fileSlot(row * 3 + 1), fileSlot(row * 3 + 2)).style({
        gap: space.sm, display: () => row * 3 < screenshots.value.length ? "flex" : "none",
      }))).style({ gap: space.sm }),
    UIRow(hint("Общий размер"), hint(() => {
      const mb = uploadBytes(screenshots.value) / 1_000_000;
      return `${(Math.ceil(mb * 100) / 100).toFixed(2).replace(/0+$/, "").replace(/\.$/, "").replace(".", ",")} / 9,5 МБ`;
    })).style({ justifyContent: "space-between", alignItems: "center" }),
    progressBar(() => uploadBytes(screenshots.value) / maxBinaryBytes),
    UIButton(
      icon(assetIcon("lucide:plus"), colors.accent, 18),
      UIText(() => optimizing.value ? "Оптимизируем изображения…" : picking.value ? "Открываем выбор…" : "Добавить")
        .style({ ...type.label, color: colors.accentInk }),
    ).style({
      ...cardStyle, minHeight: 48, gap: space.sm, display: () => screenshots.value.length < maxScreenshots ? "flex" : "none",
      $pressed: { backgroundColor: colors.ai },
    }).named("pick-screenshots").onClick(() => { void pickScreenshots(); }),
    hint(() => screenshotInfo.value).style({ display: () => screenshotInfo.value ? "flex" : "none" }),
    hint("PNG, JPEG или WebP, до 5 МиБ и 8192 пикселей по каждой стороне."),
  ).style({ gap: space.sm });

  async function submit() {
    if (picking.value || optimizing.value || capture.busy() || written?.busy() || review.pending.value || save.pending.value) return;
    if (needsReview.value && options.onReview) {
      void review.run(async () => options.onReview?.(), () => { needsReview.value = false; });
      return;
    }
    inputError.value = "";
    if (options.mode === "screenshots") {
      try { await prepareScreenshots(); } catch (error) {
        if (visible) inputError.value = errorMessage(error);
        return;
      }
      if (!visible) return;
    }
    const serviceId = picker?.selected.value?.id ?? undefined;
    void save.run(() => options.submit({ text: text.value, files: screenshots.value }, serviceId), options.onSaved, requireReview);
  }

  const screen = page(options.entity === "changes" ? "change-input" : `import-${options.entity}-${options.mode}`, pageBody(
    pageTitle(options.title),
    picker && UIColumn(fieldLabel("Услуга"), picker.control).style({ gap: space.sm }),
    voiceInput,
    fileInput,
    written?.node,
    api.demo ? aiNote("Демонстрационный режим", options.mode === "voice" ? "Запись обрабатывается на демонстрационном примере."
      : options.mode === "screenshots" ? "Для скриншотов используются готовые примеры. Изображения остаются на устройстве."
      : "Текст обрабатывается локально. Перечислите пожелания с новой строки.")
      : aiNote(options.mode === "text" ? "Помогите AI понять пожелания" : "Перед отправкой в AI",
        "Оставьте только нужные фрагменты и уберите личные данные. Материалы будут переданы для обработки AI."),
    example ? secondaryButton("Заполнить пример", "ai-example", () => {
      if (capture.busy() || written?.busy() || save.pending.value) return;
      text.value = example;
      showVoiceText.value = true;
    }) : null,
  ), {
    feedback: errorNotice(() => inputError.value || review.error.value || save.error.value),
    onBack: () => {
      if (save.pending.value || review.pending.value || capture.phase.value === "processing") return;
      Router.pop();
    },
    actionVisible: () => options.mode !== "voice" || !capture.busy() && (showVoiceText.value || needsReview.value),
    action: primaryButton(() => {
      if (save.pending.value) return api.demo ? "Обрабатываем…" : "Обрабатываем с AI…";
      if (review.pending.value) return "Обновляем данные…";
      return needsReview.value ? "Проверить данные" : options.button;
    }, "submit-ai", submit, assetIcon("lucide:sparkles")),
  });
  if (picker) screen.widgets(picker.modal);
  return screen.onOpen(() => { visible = true; }).onClose(() => {
    visible = false;
    capture.cancel(capture.phase.value === "idle");
    written?.cancel();
  });
}
