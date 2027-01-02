// Faraday's picture, shared with the computer: one of three that ship with the page, the owner's own, or the simple eye.
import type { SharedPicture } from "./phoneTypes.ts";
import pictureA from "./faraday-a.jpg";
import pictureB from "./faraday-b.jpg";
import pictureC from "./faraday-c.jpg";

export const PICTURES = [
  { id: "a", src: pictureA },
  { id: "b", src: pictureB },
  { id: "c", src: pictureC },
] as const;

const SIZE = 384;

/** The image to show. With nothing chosen the computer sends no picture, and both show the simple eye. */
export function pictureSrc(shared: SharedPicture | undefined): string {
  if (!shared?.choice) return "/favicon.svg";
  if (shared?.choice === "custom" && shared.url?.startsWith("data:image/")) return shared.url;
  return PICTURES.find((picture) => picture.id === shared?.choice)?.src ?? pictureA;
}

/** Centre-crops a picked file to a square and shrinks it to a 384px JPEG. A blob URL is used, as the page cannot fetch() data: URLs. */
export function shrinkToJpeg(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      try {
        URL.revokeObjectURL(url);
        const side = Math.min(image.naturalWidth, image.naturalHeight);
        const canvas = document.createElement("canvas");
        canvas.width = SIZE;
        canvas.height = SIZE;
        const context = canvas.getContext("2d");
        if (!side || !context) return reject(new Error("That file could not be used as a picture."));
        // JPEG has no see-through parts.
        context.fillStyle = "#fff";
        context.fillRect(0, 0, SIZE, SIZE);
        context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, SIZE, SIZE);
        resolve(canvas.toDataURL("image/jpeg", 0.85));
      } catch {
        reject(new Error("That file could not be used as a picture."));
      }
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("That file could not be opened as a picture."));
    };
    image.src = url;
  });
}
