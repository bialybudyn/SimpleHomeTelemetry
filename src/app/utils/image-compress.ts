/**
 * Kompresja zdjęcia w przeglądarce przed wysyłką: skalowanie do maksymalnego wymiaru i zapis jako JPEG.
 * Oszczędza transfer i miejsce na serwerze. Przy błędzie albo gdy nie pomaga — zwraca oryginał.
 */
export interface CompressedImage {
  blob: Blob;
  mime: string;
  name: string;
}

export async function compressImage(file: File, maxDim = 1600, quality = 0.72): Promise<CompressedImage> {
  const fallback: CompressedImage = { blob: file, mime: file.type || 'application/octet-stream', name: file.name };
  if (!file.type.startsWith('image/') || typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
    return fallback;
  }
  // GIF-y (często animowane) zostawiamy — kompresja do JPEG zabiłaby animację.
  if (file.type === 'image/gif') return fallback;
  try {
    const bitmap = await createImageBitmap(file);
    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = Math.min(1, maxDim / longest);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return fallback;
    }
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || blob.size >= file.size) return fallback;
    const base = file.name.replace(/\.[^.]+$/, '') || 'zdjecie';
    return { blob, mime: 'image/jpeg', name: `${base}.jpg` };
  } catch {
    return fallback;
  }
}
