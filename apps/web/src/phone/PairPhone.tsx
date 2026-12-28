import { useState } from "react";
import { pairThisDevice } from "./device.ts";
import "./phone.css";

export function PairPhone({ code }: { code: string }) {
  const [name, setName] = useState("My phone");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const pair = async (): Promise<void> => {
    setBusy(true);
    setProblem("");
    try {
      window.localStorage.setItem("faraday.key", await pairThisDevice(code, name));
      window.location.replace("/");
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      setBusy(false);
    }
  };
  return (
    <div className="fa-boot">
      <form
        className="fa-boot-inner"
        onSubmit={(event) => {
          event.preventDefault();
          void pair();
        }}
      >
        <h1>Pair this phone</h1>
        <p>It will be able to chat with Faraday on your computer, see what is running, and allow or deny a waiting step.</p>
        <label className="fa-phone-field">
          Name for this phone
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        </label>
        <button type="submit" className="fa-phone-button is-yes" disabled={busy}>Pair this phone</button>
        {problem ? <p className="fa-boot-error" role="alert">{problem}</p> : null}
      </form>
    </div>
  );
}
