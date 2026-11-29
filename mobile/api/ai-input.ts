import type { AiInput, TranscriptionContext } from "./client";

export const maxScreenshots = 10;
export const maxScreenshotBytes = 5 * 1024 * 1024;
export const maxScreenshotSide = 8192;
export const maxAiDescription = 12_000;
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

export function exceedsCharacters(value: string, limit: number) {
  let remaining = limit;
  for (const _character of value) if (--remaining < 0) return true;
  return false;
}

export function validateAiContext({ title, context, currentText }: Omit<TranscriptionContext, "kind">) {
  const fields = [
    { value: title, limit: 160, label: "Название" },
    { value: context, limit: 48_000, label: "Контекст" },
    { value: currentText, limit: maxAiDescription, label: "Текущее описание" },
  ];
  for (const { value, limit, label } of fields) {
    if (value.includes("\0") || exceedsCharacters(value, limit)) {
      throw { status: 422, error: { code: "VALIDATION_ERROR", message: `Проверьте поле «${label}». Допустимо до ${limit} символов без нулевого символа.` } };
    }
  }
}

export function validateAudio(audio: File, fields: TranscriptionContext) {
  if (!Number.isSafeInteger(audio.size) || audio.size <= 0) {
    throw { status: 400, error: { code: "BAD_INPUT", message: "Запись пуста. Запишите аудио ещё раз или введите текст." } };
  }
  if (!fitsMultipart([audio], fields)) {
    throw uploadLimit("Запись и текст превышают допустимый размер. Запишите более короткий фрагмент или продолжите текстом.");
  }
  validateAiContext(fields);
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
  if (text.includes("\0") || exceedsCharacters(text, maxAiDescription)) {
    throw { status: 422, error: { code: "VALIDATION_ERROR", message: "Сократите текст для AI до 12 000 символов и удалите нулевые символы." } };
  }
  return { text, files };
}

type ImageDimensions = { width: number; height: number };
const dimensions = new WeakMap<File, Promise<ImageDimensions>>();

async function readDimensions(file: File): Promise<ImageDimensions> {
  const canvas = new Canvas(1, 1);
  let bitmap: Bitmap | undefined;
  try {
    bitmap = await canvas.loadImage(file);
    return { width: bitmap.pixelWidth, height: bitmap.pixelHeight };
  } finally {
    bitmap?.destroy();
    canvas.destroy();
  }
}

export async function validateScreenshotResolution(
  files: readonly File[],
  inspect = device.platform === "web" ? undefined : readDimensions,
) {
  // The Web Player's Canvas only decodes SVG. Amvera validates the original raster file.
  if (!inspect) return;
  for (const file of files) {
    let size: ImageDimensions;
    try {
      let measured = dimensions.get(file);
      if (!measured) {
        measured = inspect(file);
        dimensions.set(file, measured);
      }
      size = await measured;
    } catch {
      dimensions.delete(file);
      throw { status: 400, error: { code: "BAD_INPUT", message: "Не удалось открыть один из скриншотов. Замените его и повторите попытку." } };
    }
    if (size.width > maxScreenshotSide || size.height > maxScreenshotSide) {
      throw uploadLimit(`Каждая сторона скриншота должна быть не длиннее ${maxScreenshotSide} пикселей. Уменьшите или замените изображение.`);
    }
  }
}
