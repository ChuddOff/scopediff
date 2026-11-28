import type { EnhanceDescriptionInput } from "../../shared/types";
import { api, type TranscriptionKind } from "../api/client";
import { cardStyle, hint, icon, secondaryButton } from "./components";
import { field, fieldLabel, textArea } from "./fields";
import { trackFormFocus } from "./form-focus";
import { audioInput, maxRecordingSeconds, recordingTime, type Recorder } from "./speech";
import { colors, radius, space, type } from "./theme";

type Options = {
  kind: EnhanceDescriptionInput["kind"];
  title: () => string;
  context: () => string;
  minHeight?: number;
  audioKind?: TranscriptionKind;
};

export function dictationField(name: string, label: string, placeholder: string, initial: string, options: Options,
  recorder?: () => Recorder | null) {
  const input = textArea(name, placeholder, initial, 12000, options.minHeight ?? 92)
    .style({ borderWidth: 0, backgroundColor: "transparent", $focused: { borderColor: "transparent" } });
  const focused = signal(false);
  const undo = signal<{ previous: string; applied: string; dictation?: string } | null>(null);
  const fullTranscript = signal("");
  let revision = 0;
  let expectedRevision = 0;
  let currentText = initial;
  const capture = audioInput(
    () => ({ kind: options.audioKind ?? options.kind, title: options.title(), context: options.context(), currentText: input.value }),
    async (dictation, _, isCurrent) => {
      const checkRevision = () => {
        if (revision !== expectedRevision || input.value !== currentText) {
          throw { error: { message: "Текст изменился во время обработки. Ваши правки сохранены." } };
        }
      };
      checkRevision();
      const text = options.audioKind === "comment" ? dictation : (await api.enhanceDescription({
        kind: options.kind, title: options.title(), currentText, dictation, context: options.context(),
      })).text;
      if (!isCurrent()) return;
      checkRevision();
      if (text.trim() === currentText.trim()) {
        throw { error: { message: "AI оставил описание прежним. Расшифровку можно вставить вручную." } };
      }
      const previous = currentText;
      input.value = text;
      undo.value = { previous, applied: text, dictation };
    },
    { create: recorder, beforeSend: () => { expectedRevision = revision; currentText = input.value; } },
  );
  const busy = capture.busy;
  input.onChange(() => { revision++; undo.value = null; });

  function insertTranscript(previous: string, transcript: string) {
    const applied = [previous.trimEnd(), transcript].filter(Boolean).join("\n");
    if (applied.length > 12000) {
      fullTranscript.value = transcript;
      capture.message.value = "Расшифровка не помещается в описание. Скопируйте нужный фрагмент из поля ниже.";
      return false;
    }
    input.value = applied;
    undo.value = { previous, applied };
    fullTranscript.value = "";
    return true;
  }

  const status = () => {
    switch (capture.phase.value) {
      case "starting": return "Включаем микрофон…";
      case "recording": return `Идёт запись · ${recordingTime(capture.elapsed.value)} / ${recordingTime(maxRecordingSeconds)}`;
      case "finishing": return "Сохраняем запись…";
      case "transcribing": return "Отправляем аудио на распознавание…";
      case "processing": return api.demo ? "Демо: обрабатываем диктовку…" : "Обрабатываем с AI…";
      default: return capture.message.value;
    }
  };

  const mic = UIButton(UIColumn(() => [
    icon(capture.phase.value === "recording" ? assetIcon("lucide:square") : assetIcon("lucide:mic"),
      capture.phase.value === "recording" ? colors.danger : colors.accentInk, 16),
  ])).style({
    width: 36, height: 36, borderRadius: radius.control,
    backgroundColor: () => capture.phase.value === "recording" ? colors.dangerSurface : colors.ai,
    $pressed: { backgroundColor: colors.aiStrong },
    opacity: () => (busy() && capture.phase.value !== "recording") || capture.clip.value ? 0.5 : 1,
  }).named(`${name}-mic`).onClick(() => {
    if (busy() && capture.phase.value !== "recording") return;
    input.blur();
    void capture.toggle();
  });
  const control = UIColumn(
    input,
    UIRow(
      UIText(status).style({ ...type.small, color: colors.textMuted, flex: 1, minWidth: 0 }),
      mic,
    ).style({ alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, paddingBottom: space.sm }),
  ).style({ ...cardStyle, borderRadius: radius.control, borderColor: () => focused.value ? colors.accent : colors.border });
  trackFormFocus(input, (value) => { focused.value = value; }, control);

  return {
    input,
    busy,
    cancel: () => capture.cancel(),
    node: UIColumn(
      fieldLabel(label),
      control,
      secondaryButton("Отменить запись", `${name}-cancel-recording`, () => capture.cancel())
        .style({ display: () => capture.phase.value === "recording" || capture.phase.value === "starting" ? "flex" : "none" }),
      UIColumn(
        secondaryButton(() => capture.transcript.value ? "Повторить обработку" : "Повторить отправку аудио",
          `${name}-retry`, () => { void capture.send(); }),
        secondaryButton("Вставить расшифровку", `${name}-use-transcript`, () => {
          if (insertTranscript(input.value, capture.transcript.value)) capture.discard();
        }).style({ display: () => capture.transcript.value ? "flex" : "none" }),
        secondaryButton("Удалить запись", `${name}-discard-recording`, capture.discard),
      ).style({ gap: space.xs, display: () => capture.clip.value && !busy() ? "flex" : "none" }),
      UIColumn(() => undo.value ? [
        api.demo ? hint("Демо: текст обработан локально.") : null,
        undo.value.dictation ? UIButton(UIText("Вставить исходную расшифровку").style({ ...type.label, color: colors.accentInk }))
          .style({ minHeight: 36, alignSelf: "flex-start" }).named(`${name}-use-original-transcript`).onClick(() => {
            const change = undo.value;
            if (!busy() && change?.dictation && input.value === change.applied) insertTranscript(change.previous, change.dictation);
          }) : null,
        UIButton(UIText("Отменить изменение AI").style({ ...type.label, color: colors.accentInk }))
          .style({ minHeight: 36, alignSelf: "flex-start" }).named(`${name}-undo`).onClick(() => {
            const change = undo.value;
            if (busy() || !change || input.value !== change.applied) return;
            input.value = change.previous;
            undo.value = null;
            revision++;
          }),
      ] : []).style({ gap: space.xs, display: () => undo.value ? "flex" : "none" }),
      UIColumn(() => fullTranscript.value
        ? [field("Расшифровка", textArea(`${name}-transcript`, "", fullTranscript.value, 250000, 72))]
        : []).style({ display: () => fullTranscript.value ? "flex" : "none" }),
    ).style({ gap: space.sm }),
  };
}
