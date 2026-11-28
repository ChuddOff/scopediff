import { api, errorMessage, type TranscriptionContext } from "../api/client";
import { validateAudio } from "../api/ai-input";

export type Recorder = Pick<AudioRecorder, "addEventListener" | "start" | "stop" | "cancel">;
export const maxRecordingSeconds = 120;
type Phase = "idle" | "starting" | "recording" | "finishing" | "transcribing" | "processing";
type Clip = Omit<Recording, "file"> & { file: File; context: TranscriptionContext };
// Keep one native buffer in memory so it can be shared even after automatic navigation.
export const lastVoiceRecording = signal<Pick<Clip, "file" | "mimeType" | "duration"> | null>(null);
let microphone: Recorder | null = null;

export function audioInput(
  context: () => TranscriptionContext,
  process: (text: string, context: TranscriptionContext, isCurrent: () => boolean) => Promise<void>,
  options: { create?: () => Recorder | null; onError?: (error: unknown) => void; beforeSend?: () => void } = {},
) {
  const phase = signal<Phase>("idle");
  const elapsed = signal(0);
  const message = signal("");
  const clip = signal<Clip | null>(null);
  const transcript = signal("");
  const create = options.create ?? (() => AudioRecorder.supported ? new AudioRecorder() : null);
  let active: Recorder | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;

  function stopClock() {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  async function send() {
    const recording = clip.value;
    if (phase.value !== "idle" || !recording) return;
    const attempt = ++generation;
    const isCurrent = () => generation === attempt;
    message.value = "";
    options.beforeSend?.();
    phase.value = transcript.value ? "processing" : "transcribing";
    try {
      if (!transcript.value) {
        validateAudio(recording.file, recording.context);
        const data = await api.transcribe({ ...recording.context, audio: recording.file });
        if (!isCurrent()) return;
        transcript.value = data.text;
      }
      phase.value = "processing";
      await process(transcript.value, recording.context, isCurrent);
      if (isCurrent()) discard();
    } catch (error) {
      if (!isCurrent()) return;
      message.value = errorMessage(error);
      options.onError?.(error);
    } finally {
      if (isCurrent()) phase.value = "idle";
    }
  }

  async function finish(reason?: EndReason) {
    const recorder = active;
    if (!recorder || phase.value !== "recording") return;
    phase.value = "finishing";
    stopClock();
    const metadata = context();
    try {
      const recording = await recorder.stop();
      if (active !== recorder) return;
      if (!recording.file?.size) throw new Error("Empty audio");
      clip.value = { ...recording, file: recording.file, context: metadata };
    } catch {
      if (active === recorder) message.value = "Не удалось сохранить аудио. Запишите ещё раз или введите текст.";
    } finally {
      if (microphone === recorder) microphone = null;
      if (active === recorder) {
        active = null;
        phase.value = "idle";
      }
    }
    if (!clip.value || clip.value.context !== metadata) return;
    if (!reason || reason === "maxDuration") void send();
    else message.value = "Запись прервалась. Сохранённую часть можно отправить.";
  }

  async function toggle() {
    if (phase.value === "recording") { await finish(); return; }
    if (phase.value !== "idle" || clip.value) return;
    const recorder = create();
    if (!recorder || microphone) {
      message.value = microphone ? "Сначала завершите текущую запись." : "Запись здесь недоступна. Введите текст вручную.";
      return;
    }
    active = microphone = recorder;
    phase.value = "starting";
    message.value = "";
    elapsed.value = 0;
    recorder.addEventListener("ended", (reason) => {
      if (active === recorder) void finish(reason);
    });
    try {
      await recorder.start({ maxDuration: maxRecordingSeconds * 1000, bitrate: 64 });
      if (active !== recorder) { recorder.cancel(); return; }
      const started = Date.now();
      phase.value = "recording";
      timer = setInterval(() => {
        elapsed.value = Math.min(maxRecordingSeconds, Math.floor((Date.now() - started) / 1000));
        if (elapsed.value === maxRecordingSeconds) void finish("maxDuration");
      }, 250);
    } catch (error) {
      if (active !== recorder) return;
      const details = error as { code?: string; message?: string } | null;
      message.value = error === "denied" || details?.code === "denied" || details?.message === "denied"
        ? "Разрешите доступ к микрофону в настройках или введите текст."
        : "Не удалось начать запись. Попробуйте снова или введите текст.";
      active = null;
      phase.value = "idle";
      recorder.cancel();
    } finally {
      if (active !== recorder && microphone === recorder) microphone = null;
    }
  }

  function discard() {
    clip.value = null;
    transcript.value = "";
    message.value = "";
  }

  function cancel(keepClip = false) {
    const recorder = active;
    const awaitingRecorder = phase.value === "starting" || phase.value === "finishing";
    active = null;
    generation++;
    stopClock();
    recorder?.cancel();
    if (!awaitingRecorder && microphone === recorder) microphone = null;
    phase.value = "idle";
    if (!keepClip) discard();
  }

  return { phase, elapsed, clip, transcript, message, busy: () => phase.value !== "idle", toggle, send, cancel, discard };
}

export function recordingDetails(clip: Pick<Clip, "file" | "mimeType" | "duration">) {
  return `${clip.file.name} · ${clip.mimeType || "MIME не указан"} · ${clip.file.size} байт · ${clip.duration.toFixed(1)} с`;
}

export function recordingTime(seconds: number) {
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
