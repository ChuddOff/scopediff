import { fitsMultipart, maxScreenshotBytes } from "../api/ai-input";

async function smallerScreenshot(file: File) {
  if (!/\.(png|jpe?g|webp)$/i.test(file.name) || !file.size) return file;
  let canvas: Canvas | undefined;
  let bitmap: Bitmap | undefined;
  try {
    canvas = new Canvas(1, 1);
    bitmap = await canvas.loadImage(file);
    // Keep the original pixel dimensions and encode losslessly so small text stays legible.
    const encoded = await bitmap.toFile(file.name.replace(/\.[^.]+$/, ".png"), "image/png");
    return encoded.size > 0 && encoded.size < file.size ? encoded : file;
  } catch {
    return file;
  } finally {
    bitmap?.destroy();
    canvas?.destroy();
  }
}

export function screenshotOptimizer() {
  const tried = new WeakMap<File, File>();
  return async (files: readonly File[], fields: Record<string, string>) => {
    const fits = (list: readonly File[]) => list.every((file) => file.size <= maxScreenshotBytes) && fitsMultipart(list, fields);
    if (device.platform === "web" || fits(files)) return files;
    const chosen = [...files];
    const largestFirst = files.map((file, slot) => ({ file, slot })).sort((a, b) => b.file.size - a.file.size);
    for (const { file, slot } of largestFirst) {
      const smaller = tried.get(file) ?? await smallerScreenshot(file);
      tried.set(file, smaller);
      tried.set(smaller, smaller);
      chosen[slot] = smaller;
      if (fits(chosen)) break;
    }
    return chosen;
  };
}
