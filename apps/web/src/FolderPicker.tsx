// "Browse…" beside a folder box: walk the folders on this computer and take one, so no path has to be typed.
import { useState } from "react";
import { apiGet } from "./api.ts";
import { Button } from "./ui.tsx";

interface Listing {
  path: string;
  parent: string | null;
  folders: string[];
}

export function FolderPicker({ value, onPick }: { value: string; onPick: (path: string) => void }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [failed, setFailed] = useState("");
  const go = async (path: string) => {
    try {
      setListing(await apiGet<Listing>(`/folders?path=${encodeURIComponent(path)}`));
      setFailed("");
    } catch (error) {
      // A box holding half a path still opens the picker, at the home folder.
      if (!listing && path) return go("");
      setFailed(error instanceof Error ? error.message : String(error));
    }
  };
  if (!listing) {
    return (
      <div>
        <Button variant="subtle" size="sm" onClick={() => void go(value)}>
          Browse…
        </Button>
        {failed && <p className="fa-muted fa-small">{failed}</p>}
      </div>
    );
  }
  return (
    <div className="fa-folder-picker">
      <p className="fa-small">{listing.path}</p>
      {failed && <p className="fa-muted fa-small">{failed}</p>}
      <ul>
        {listing.parent && (
          <li>
            <button type="button" onClick={() => void go(listing.parent!)}>
              ↑ Up one folder
            </button>
          </li>
        )}
        {listing.folders.map((name) => (
          <li key={name}>
            <button type="button" onClick={() => void go(`${listing.path.replace(/\/$/, "")}/${name}`)}>
              {name}
            </button>
          </li>
        ))}
      </ul>
      <div className="fa-form-actions">
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            onPick(listing.path);
            setListing(null);
          }}
        >
          Use this folder
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setListing(null)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
