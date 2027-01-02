import { useRef, useState } from "react";
import { Icon } from "./PhoneIcons.tsx";
import { PhoneSheet } from "./PhoneSheet.tsx";
import { PICTURES, pictureSrc, shrinkToJpeg } from "./phonePicture.ts";
import type { SharedPicture } from "./phoneTypes.ts";

/** Faraday's picture: the simple eye, one of three, or the owner's own. `onSave` sends it to the computer and throws when that fails. */
export function PhonePictureSheet({ value, onSave, onClose }: { value: SharedPicture | undefined; onSave: (value: SharedPicture) => Promise<void>; onClose: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const save = async (next: SharedPicture) => {
    try {
      await onSave(next);
      setError("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  const upload = async (picked: File | undefined) => {
    if (!picked) return;
    setBusy(true);
    try {
      await save({ choice: "custom", url: await shrinkToJpeg(picked) });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PhoneSheet title="Faraday's picture" onClose={onClose}>
      <div className="ph-picture-preview">
        <img className="ph-pic" src={pictureSrc(value)} alt="Faraday's current picture" width={132} height={132} />
      </div>
      <div className="ph-picture-choices">
        <button type="button" className={`ph-choice${value?.choice ? "" : " is-chosen"}`} aria-pressed={!value?.choice} aria-label="Simple eye" title="Simple eye" onClick={() => void save({ choice: null })}>
          <img className="ph-pic" src="/favicon.svg" alt="" width={57} height={57} />
        </button>
        {PICTURES.map((picture, index) => (
          <button type="button" key={picture.id} className={`ph-choice${value?.choice === picture.id ? " is-chosen" : ""}`} aria-pressed={value?.choice === picture.id} aria-label={`Picture ${index + 1}`} onClick={() => void save({ choice: picture.id })}>
            <img className="ph-pic" src={picture.src} alt="" width={57} height={57} />
          </button>
        ))}
      </div>
      <p className="ph-muted ph-center">The computer shows the same picture.</p>
      {error && (
        <p className="ph-note is-bad" role="alert">
          {error}
        </p>
      )}
      <input ref={file} type="file" accept="image/*" hidden onChange={(event) => {
        const picked = event.target.files?.[0];
        event.target.value = "";
        void upload(picked);
      }} />
      <div className="ph-stack-sm">
        <button type="button" className="ph-pill-btn" aria-label="Upload your own picture" disabled={busy} onClick={() => file.current?.click()}>
          <Icon name="upload" size={18} />
          <span>{busy ? "Getting it ready…" : "Upload your own"}</span>
        </button>
        <button type="button" className="ph-pill-btn is-primary" aria-label="Done" onClick={onClose}>
          Done
        </button>
      </div>
    </PhoneSheet>
  );
}
