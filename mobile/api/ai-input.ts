import type { AiInput } from "./client";

export const maxScreenshots = 10;
export const maxScreenshotBytes = 5 * 1024 * 1024;
export const maxBinaryBytes = 9_500_000;
export const maxRequestBytes = 10_000_000;
// The SDK chooses the boundary and part headers. Reserve space for those and the HTTP envelope.
export const requestHeaderReserve = 4096;

export function utf8Bytes(value: string) {
  let size = 0;
  for (const character of value) {
    const point = character.codePointAt(0)!;
    size += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }
  return size;
}

export function uploadBytes(files: readonly File[]) {
  return files.reduce((sum, file) => sum + file.size, 0);
}

export function fitsMultipart(files: readonly File[], fields: Record<string, string>) {
  const binary = uploadBytes(files);
  const text = Object.entries(fields).reduce((sum, [key, value]) =>
    sum + utf8Bytes(key) + utf8Bytes(value.replace(/\r\n|\r|\n/g, "\r\n")) + 1024, 0);
  const fileHeaders = files.reduce((sum, file) => sum + 1024 + utf8Bytes(file.name) * 3, 0);
  return binary <= maxBinaryBytes && binary + text + fileHeaders + requestHeaderReserve <= maxRequestBytes;
}

export function uploadLimit(message: string) {
  return { status: 413, error: { code: "FILE_TOO_LARGE", message } };
}

export function validateAudio(audio: File, fields: Record<string, string>) {
  if (!Number.isSafeInteger(audio.size) || audio.size <= 0) {
    throw { status: 400, error: { code: "BAD_INPUT", message: "Запись пуста. Запишите аудио ещё раз или введите текст." } };
  }
  if (!fitsMultipart([audio], fields)) {
    throw uploadLimit("Запись и текст превышают допустимый размер. Запишите более короткий фрагмент или продолжите текстом.");
  }
}

export function validateScreenshots(files: readonly File[], fields: Record<string, string>) {
  if (files.length > maxScreenshots) throw uploadLimit("Добавьте не более 10 скриншотов.");
  if (files.some((file) => !/\.(png|jpe?g|webp)$/i.test(file.name) || !Number.isSafeInteger(file.size) || file.size <= 0)) {
    throw { status: 400, error: { code: "BAD_INPUT", message: "Выберите изображения в формате PNG, JPEG или WebP." } };
  }
  if (files.some((file) => file.size > maxScreenshotBytes)) {
    throw uploadLimit("Каждый скриншот должен занимать не более 5 МиБ. Удалите или замените крупные изображения.");
  }
  if (!fitsMultipart(files, fields)) {
    throw uploadLimit(files.length
      ? "Лимит файлов — 9,5 МБ. С учётом текста запрос должен поместиться в 10 МБ. Удалите или замените часть изображений."
      : "Текст превышает размер запроса в 10 МБ. Сократите его и попробуйте снова.");
  }
}

export function validateAiInput(input: AiInput, extra: Record<string, string> = {}) {
  const text = input.text?.trim() ?? "";
  const files = input.files ?? [];
  if (!text && !files.length) {
    throw { status: 400, error: { code: "BAD_INPUT", message: "Добавьте текст или хотя бы один скриншот." } };
  }
  validateScreenshots(files, text ? { ...extra, text } : extra);
  return { text, files };
}
