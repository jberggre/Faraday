// Taking a phone's way in away, the same from the page, the phone and the command line.
import type { FaradayService } from "@faraday/kernel";
import type { DeviceRecord } from "@faraday/protocol";
import { setSubscription } from "./phonePush.ts";
import { changeCopies } from "./safetyCopy.ts";

export const startedBy = (service: FaradayService, deviceId: string): string[] =>
  JSON.parse(service.store.getMeta(`phone_runs:${deviceId}`) ?? "[]") as string[];

/** Stops every job the phone started, however old, and the programs those jobs left running. */
export function stopPhoneWork(service: FaradayService, deviceId: string): void {
  const started = startedBy(service, deviceId);
  for (const id of started) service.runControl.cancelRun(id);
  service.stopRunBackgrounds(new Set(started));
}

export function revokePhone(service: FaradayService, deviceId: string): DeviceRecord[] {
  const devices = service.registry.revokeDevice(deviceId);
  stopPhoneWork(service, deviceId);
  // And a safety copy put back by hand does not let it in again.
  changeCopies(service.dataDir, (store) => {
    const held = JSON.parse(store.getMeta("devices") ?? "[]") as DeviceRecord[];
    if (held.some((item) => item.id === deviceId)) store.setMeta("devices", JSON.stringify(held.map((item) => (item.id === deviceId ? { ...item, revoked: true } : item))));
  });
  setSubscription(service, deviceId, null);
  return devices;
}
