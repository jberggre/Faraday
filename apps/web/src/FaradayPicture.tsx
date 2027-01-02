// The picture that stands for Faraday in the large spots, and where it is chosen. It is the same on a paired phone.
// With none chosen, and in tiny spots and the tab icon, it is the simple eye.
import { useEffect, useState, useSyncExternalStore } from "react";
import { apiGet, apiPut } from "./api.ts";
import { LogoMark } from "./LogoMark.tsx";
import type { NotifyFn } from "./types.ts";
import { Button, Card } from "./ui.tsx";

interface Picture {
  choice: "a" | "b" | "c" | "custom";
  url?: string;
}

// Faraday's own pictures, phone/faraday-a.jpg, -b and -c: each is offered once its file is there.
const BUILT_IN: Record<string, string> = Object.fromEntries(
  Object.entries(import.meta.glob<string>("./phone/faraday-[abc].jpg", { eager: true, query: "?url", import: "default" })).map(([path, url]) => [path.slice(-5, -4), url]),
);

let current: Picture | undefined;
const listeners = new Set<() => void>();
const set = (picture: Picture | undefined): void => {
  current = picture;
  for (const tell of listeners) tell();
};

function usePicture(): Picture | undefined {
  useEffect(() => {
    apiGet<{ picture?: Picture }>("/faraday-picture")
      .then((body) => set(body.picture))
      // The eye stays when Faraday cannot be asked.
      .catch(() => undefined);
  }, []);
  return useSyncExternalStore((tell) => {
    listeners.add(tell);
    return () => void listeners.delete(tell);
  }, () => current);
}

/** `width` is the eye's; a picture is square and a little narrower. */
export function FaradayFace({ width, label }: { width: number; label: string }) {
  const picture = usePicture();
  const source = picture?.choice === "custom" ? picture.url : BUILT_IN[picture?.choice ?? ""];
  const side = Math.round(width * 0.72);
  return source ? <img className="fa-face" src={source} alt={label} width={side} height={side} /> : <LogoMark width={width} label={label} />;
}

/** The middle square of any picture the browser can read, at most 384 pixels, as a JPEG under 200 KB. */
async function squareJpeg(file: File): Promise<string> {
  const image = await createImageBitmap(file);
  const from = Math.min(image.width, image.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = Math.min(384, from);
  const draw = canvas.getContext("2d")!;
  // JPEG has no see-through parts.
  draw.fillStyle = "#fff";
  draw.fillRect(0, 0, canvas.width, canvas.height);
  draw.drawImage(image, (image.width - from) / 2, (image.height - from) / 2, from, from, 0, 0, canvas.width, canvas.height);
  image.close();
  // At this size even the best quality stays far below 200 KB for all but pure noise.
  const url = canvas.toDataURL("image/jpeg", 0.9);
  return url.length < 260_000 ? url : canvas.toDataURL("image/jpeg", 0.7);
}

export function FaradayPictureCard({ notify }: { notify: NotifyFn }) {
  const picture = usePicture();
  const [busy, setBusy] = useState(false);
  const save = async (next: () => Promise<{ choice: string | null; url?: string }>) => {
    setBusy(true);
    try {
      set((await apiPut<{ picture?: Picture }>("/faraday-picture", await next())).picture);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };
  const options: Array<[string | null, string]> = [[null, "Simple eye"], ...Object.keys(BUILT_IN).sort().map((id): [string, string] => [id, `Picture ${id.toUpperCase()}`])];

  return (
    <Card title="Faraday's picture" subtitle="Shown here and on your paired phone.">
      <div className="fa-stack-sm">
        <FaradayFace width={132} label="Faraday's picture now" />
        <div className="fa-card-actions">
          {options.map(([id, name]) => (
            <Button key={name} size="sm" variant={(picture?.choice ?? null) === id ? "primary" : "ghost"} disabled={busy} onClick={() => void save(async () => ({ choice: id }))}>
              {name}
            </Button>
          ))}
        </div>
        <label className="fa-small">
          Your own picture. The middle square of it is used.{" "}
          <input
            type="file"
            accept="image/*"
            disabled={busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void save(async () => ({ choice: "custom", url: await squareJpeg(file) }));
            }}
          />
        </label>
      </div>
    </Card>
  );
}
