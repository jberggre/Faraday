import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { Locked } from "./Locked.tsx";
import { letIn, type Browser } from "./letIn.ts";
import "./styles.css";
import { PairPhone } from "./phone/PairPhone.tsx";
import { PhoneApp } from "./phone/PhoneApp.tsx";
import { isPairedDevice } from "./phone/device.ts";

const browser: Browser = {
  location: window.location,
  storage: {
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
    removeItem: (key) => window.localStorage.removeItem(key),
  },
  fetch: (path, init) => window.fetch(path, init),
  forgetHash: () => window.history.replaceState(null, "", window.location.pathname + window.location.search),
  goTo: (url) => window.location.replace(url),
};

const root = createRoot(document.getElementById("root") as HTMLElement);
const show = (inside: boolean, phone = false): void =>
  root.render(<StrictMode>{inside ? phone ? <PhoneApp /> : <App /> : <Locked browser={browser} onIn={() => void enter()} />}</StrictMode>);
// A paired device's key gets the phone screens. This computer's own key gets everything.
const enter = async (): Promise<void> => show(true, await isPairedDevice());

// A link pasted into a tab that is already here only changes the part after "#".
window.addEventListener("hashchange", () => {
  if (/^#(enter|pair)=/.test(window.location.hash)) window.location.reload();
});

const pairing = /^#pair=([A-Za-z0-9]+)$/.exec(window.location.hash)?.[1];
if (pairing) {
  browser.forgetHash();
  root.render(<StrictMode><PairPhone code={pairing} /></StrictMode>);
} else {
  void letIn(browser).then((state) => {
    if (state === "in") void enter();
    else if (state !== "moved") show(false);
  });
}
