// Phone use. Two sets of routes. The owner's (`/api/phone-access`) turn it on and make pairing codes, from this
// computer only. A paired device's (`/api/phone/...`) are all a device key can reach: the server refuses it every
// other route, so anything added to Faraday later is closed to phones until it is listed here.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { chatLimits, listResources, noModelMessage, RequestError } from "@faraday/kernel";
import { isAgentProvider } from "../../../packages/kernel/src/chatTarget.ts";
import type { FaradayService } from "@faraday/kernel";
import { isStepLimitError } from "../../../packages/kernel/src/stepLimit.ts";
import { RULES_OPTIONS } from "../../../packages/kernel/src/projectRules.ts";
import { clampText } from "@faraday/protocol";
import type { Approval, DeviceRecord, FaradayEvent } from "@faraday/protocol";
import { cleanPhoneHost, isRemoteRequest, phoneSettings, savePhoneSettings, tailscaleState, type ReadTailscale } from "./phoneAccess.ts";
import { computerOnly } from "./phoneApproval.ts";
import { isPrivateChat } from "./chatDelete.ts";
import { readPicture, savePicture } from "./faradayPicture.ts";
import { toolDetail } from "./phoneDetail.ts";
import { phoneAnswer, phoneToday } from "./phoneToday.ts";
import { hasSubscription, isPushEndpoint, pushKey, setSubscription } from "./phonePush.ts";
import { revokePhone, startedBy, stopPhoneWork } from "./phoneRevoke.ts";

type Json = Record<string, unknown>;
export interface PhoneReply {
  status: number;
  body: unknown;
}

const CODE_MS = 10 * 60_000;
// The catalog's own entry for this computer's browser. It holds no key and is not a paired device.
const THIS_BROWSER = "device_local_browser";
const OVER = ["done", "failed", "cancelled"];
const ok = (body: Json = {}): PhoneReply => ({ status: 200, body: { ok: true, ...body } });
const no = (status: number, error: string): PhoneReply => ({ status, body: { ok: false, error } });
const hash = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export function createPhoneDesk(service: FaradayService, options: { read?: ReadTailscale; now?: () => number } = {}) {
  const now = options.now ?? (() => Date.now());
  // At most one pairing code is live. It is kept only as a hash, works once and runs out.
  let pairing: { hash: Buffer; until: number } | null = null;
  const streams = new Map<ServerResponse, string>();

  const device = (id: string): DeviceRecord | undefined => service.registry.listDevices().find((item) => item.id === id && !item.revoked);

  const drop = (deviceId?: string): void => {
    for (const [res, id] of streams) if (deviceId === undefined || id === deviceId) res.end(() => res.req.socket.destroy());
  };

  /** A device's key stops working at once: its open connection is closed and it gets no more notices. */
  const revoke = (deviceId: string): DeviceRecord[] => {
    const devices = revokePhone(service, deviceId);
    drop(deviceId);
    return devices;
  };

  // A removal made from the command line cannot reach the programs this one is running, and a program can be
  // just starting as its job is stopped. Both are caught here.
  const sweep = setInterval(() => {
    try {
      for (const item of service.registry.listDevices()) if (item.revoked) service.stopRunBackgrounds(new Set(startedBy(service, item.id)));
    } catch {
      // The database was busy or is closing. The next turn tries again.
    }
  }, 2000);
  sweep.unref();

  async function owner(method: string, path: string, body: Json, port: number): Promise<PhoneReply | null> {
    const state = async (): Promise<PhoneReply> => {
      const settings = phoneSettings(service);
      return ok({ ...settings, port, tailscale: await tailscaleState(port, options.read), devices: service.registry.listDevices().filter((item) => !item.revoked && item.id !== THIS_BROWSER) });
    };
    if (method === "GET" && path === "/api/phone-access") return state();
    if (method === "PUT" && path === "/api/phone-access") {
      if (typeof body.enabled !== "boolean") return no(400, '"enabled" must be true or false.');
      let host = phoneSettings(service).host;
      if (body.enabled) {
        const asked = text(body.host) || (await tailscaleState(port, options.read)).host || host;
        const clean = cleanPhoneHost(asked);
        if (!clean) return no(400, "Faraday needs this computer's Tailscale name, which ends in .ts.net. Start Tailscale, or type the name.");
        host = clean;
      }
      savePhoneSettings(service, { enabled: body.enabled, host });
      if (!body.enabled) {
        pairing = null;
        drop();
        // What phones started does not go on without them.
        for (const item of service.registry.listDevices()) stopPhoneWork(service, item.id);
      }
      return state();
    }
    if (method === "POST" && path === "/api/phone-access/code") {
      const settings = phoneSettings(service);
      if (!settings.enabled) return no(409, "Turn phone access on first.");
      const code = randomBytes(16).toString("hex");
      pairing = { hash: hash(code), until: now() + CODE_MS };
      return ok({ link: `https://${settings.host}/#pair=${code}`, expiresAt: Math.floor(pairing.until / 1000) });
    }
    return null;
  }

  /** Trades a pairing code for a new device key. The one thing a device may do without a key. */
  function pair(body: Json, login: string): PhoneReply {
    const code = text(body.code);
    if (!pairing || now() > pairing.until || !code || !timingSafeEqual(hash(code), pairing.hash)) {
      return no(401, "That pairing code is wrong, used or too old. Make a new one on your computer.");
    }
    pairing = null;
    const made = service.registry.createPairing(text(body.name).slice(0, 60) || "My phone", "phone", login || undefined);
    return ok({ key: made.token, device: made.device });
  }

  const chatTitle = (sessionId?: string): { chat: string; project: string } => {
    const session = sessionId ? service.store.getSession(sessionId) : undefined;
    const workspace = session ? service.store.getWorkspace(session.workspaceId) : undefined;
    return { chat: session?.title ?? "", project: workspace?.name ?? "" };
  };

  const approvalView = (approval: Approval): Json => {
    const asked = approval.sessionId
      ? service.store.listEvents(approval.sessionId).find((event) => event.type === "approval.requested" && event.data.approvalId === approval.id)
      : undefined;
    const whyNot = computerOnly(approval);
    const { action } = approval;
    return {
      id: approval.id,
      summary: action.summary,
      kind: action.kind,
      tool: action.tool,
      // The same words the computer shows, whole.
      preview: action.preview,
      reversible: action.reversible,
      risk: action.risk,
      reason: text(asked?.data.reason),
      expiresAt: approval.expiresAt,
      canAllow: whyNot === null,
      ...(action.effects.sendOrKeep ? { sendOrKeep: true } : {}),
      ...(whyNot ? { whyNot } : {}),
      ...chatTitle(approval.sessionId),
    };
  };

  const activeRuns = () => service.store.listRuns(50).filter((run) => !OVER.includes(run.status));

  const doing = (event: FaradayEvent | undefined): string => {
    if (!event) return "Starting";
    if (event.type === "approval.requested") return "Waiting for your approval";
    if (event.type === "question.asked") return "Waiting for your answer";
    if (event.type === "tool.started") return `Using ${String(event.data.name ?? "a tool")}`;
    return "Thinking";
  };

  const runView = (run: ReturnType<typeof activeRuns>[number]) => {
    const events = service.store.listEvents(run.sessionId).filter((e) => e.runId === run.id && e.type !== "note");
    const tool = events.findLast((e) => e.type === "tool.started");
    return {
      id: run.id,
      sessionId: run.sessionId,
      prompt: clampText(run.prompt, 300),
      startedAt: run.startedAt,
      step: doing(events.at(-1)),
      ...(tool ? { detail: toolDetail(tool, isPrivateChat(service, run.sessionId)) } : {}),
      ...chatTitle(run.sessionId),
    };
  };

  const overview = (deviceId: string): Json => ({
    picture: readPicture(service),
    device: { id: deviceId, name: device(deviceId)?.name ?? "", notices: hasSubscription(service, deviceId) },
    stopped: service.autonomyState().stopped,
    approvals: service.store.listApprovals("pending", 50).filter((a) => a.expiresAt * 1000 > now()).map(approvalView),
    questions: service.store
      .listQuestions(50)
      .filter((question) => question.status === "pending")
      .map((q) => ({ id: q.id, question: q.question, options: q.options ?? [], ...chatTitle(q.sessionId) })),
    running: activeRuns().map(runView),
    chats: service.store.listSessions(30).map((s) => ({ id: s.id, title: s.title, project: service.store.getWorkspace(s.workspaceId)?.name ?? "", updatedAt: s.updatedAt })),
    projects: service.store.listWorkspaces().map((w) => ({ id: w.id, name: w.name })),
  });

  const chat = (sessionId: string): PhoneReply => {
    const session = service.store.getSession(sessionId);
    if (!session) return no(404, "That chat is gone.");
    const messages = service.store.listEvents(sessionId).flatMap((event) => {
      const say = (who: string, value: unknown) => (text(value) ? [{ seq: event.seq, who, text: clampText(text(value), 20_000), at: event.at }] : []);
      if (event.type === "turn.started") return say("you", event.data.prompt);
      if (event.type === "assistant.message") return say("faraday", event.data.text).map((message) => ({ ...message, model: event.data.model, provider: event.data.provider, kind: event.data.kind }));
      if (event.type === "turn.failed") return say("problem", event.data.error);
      return [];
    });
    return ok({ id: session.id, title: session.title, target: session.target, ...chatLimits(service, session.id), messages: messages.slice(-60), running: activeRuns().find((r) => r.sessionId === sessionId)?.id ?? null });
  };

  async function send(sessionId: string, message: string, deviceId: string, gone: () => boolean): Promise<PhoneReply> {
    const session = service.store.getSession(sessionId);
    if (!session) return no(404, "That chat is gone.");
    if (!message) return no(400, "Type a request first.");
    if (message.length > 8000) return no(400, "That message is too long to send from a phone.");
    if (activeRuns().some((run) => run.sessionId === sessionId)) return no(409, "Faraday is still working in this chat.");
    // As on the computer: with no model chosen, say so instead of answering with the demo one.
    const route = service.runDefaults({}).route;
    const inPrivate = route === "private" || service.store.getWorkspace(session.workspaceId)?.private === true;
    // A chat with its own pick says itself when that pick can't answer.
    if (!session.target && !service.setup.benchRunning() && service.gateway.isUnaskedDemo(await service.gateway.resolve(route, inPrivate), false)) return no(409, noModelMessage(service.config.config.models, inPrivate));
    // The phone may have been removed or shut out while the model was looked up.
    if (gone()) return no(401, "This phone is no longer let in.");
    // A phone chooses the words and nothing else. Every change and command waits for a yes, whatever the computer's
    // settings are, and the model is the one the owner chose there. A "for this chat" or "for this project" yes given
    // at the computer was not given to the phone, so it does not count here either.
    // Continuing a run that used all its steps keeps that run's mode, so a read-only job stays read-only.
    const before = service.store.listSessionRuns(sessionId).at(-1);
    const mode = message.toLowerCase() === "continue" && isStepLimitError(before?.error) ? before?.mode : undefined;
    const handle = service.runControl.startTurn(sessionId, { text: message, ...(mode ? { mode } : {}), access: "ask" }, { noGrants: true });
    service.store.setMeta(`phone_runs:${deviceId}`, JSON.stringify([...startedBy(service, deviceId), handle.runId].slice(-1000)));
    return { status: 202, body: { ok: true, ...handle } };
  }

  /** Everything a paired device may do. `parts` is the path after `/api/phone`. */
  async function deviceRoute(method: string, parts: string[], body: Json, deviceId: string, gone: () => boolean): Promise<PhoneReply> {
    const [what, id, act] = parts;
    // No route is longer than this; a longer path must not pass for a shorter one.
    if (parts.length > 3) return no(403, "Only your computer can do that.");
    const route = `${method} ${what ?? ""}${id ? "/:id" : ""}${act ? `/${act}` : ""}`;
    if (route === "GET me") return ok({ role: "device", id: deviceId, name: device(deviceId)?.name ?? "" });
    if (route === "GET state") return ok(overview(deviceId));
    if (route === "GET chats/:id") return chat(id);
    if (route === "GET today") return ok(phoneToday(service));
    if (route === "POST suggestions/:id/later") return phoneAnswer(service, id, "later");
    if (route === "POST suggestions/:id/discard") return phoneAnswer(service, id, "discard");
    if (route === "PUT picture") {
      const refused = savePicture(service, body);
      return refused ? no(400, refused) : ok();
    }
    if (route === "GET models") return { status: 200, body: await listResources(service, new Date().toISOString()) };
    if (route === "PUT chats/:id/target") {
      if (!service.sessions.getSession(id)) return no(404, "That chat is gone.");
      // An agent app is started at the computer, so a phone can't set a chat to one.
      if (isAgentProvider(text(body.provider))) return no(403, "Choose an agent app on your computer.");
      service.sessions.setTarget(id, body);
      return ok();
    }
    if (route === "POST chats") {
      const session = service.sessions.createSession(text(body.workspaceId));
      return ok({ id: session.id });
    }
    if (route === "POST chats/:id/messages") return send(id, text(body.text), deviceId, gone);
    if (route === "POST approvals/:id") {
      const decision = body.decision;
      // Never "for this session" or "for project": a lasting permission is given at the computer.
      if (decision !== "once" && decision !== "deny") return no(403, "A phone can allow something once, or deny it.");
      const approval = service.store.getApproval(id);
      if (!approval) return no(404, "That approval is gone.");
      if (approval.status !== "pending" || approval.expiresAt * 1000 <= now()) return no(409, "That was already answered or has run out.");
      const whyNot = computerOnly(approval);
      if (decision === "once" && whyNot) return no(403, whyNot);
      const approved = service.runControl.decideApproval(id, decision);
      service.audit("phone.approval", `${approved ? "Allowed once" : "Denied"} from ${device(deviceId)?.name ?? "a phone"}: ${approval.action.summary}`, { sessionId: approval.sessionId, data: { approvalId: id, deviceId } });
      return ok({ approved });
    }
    if (route === "POST questions/:id/answer") {
      // Cut as it will be saved, then compared, so that padding cannot slip a yes past the check.
      const answer = text(body.answer).slice(0, 4000).trim();
      // A lasting yes or no to a project's notes file changes every later job, so it is said at the computer.
      if (answer === RULES_OPTIONS[0] || answer === RULES_OPTIONS[2]) return no(403, "Choose whether to use a project's notes file at your computer.");
      service.runControl.answerQuestion(id, answer);
      return ok();
    }
    if (route === "POST runs/:id/stop") {
      await service.runControl.stopRun(id);
      return ok();
    }
    // A phone can stop everything. Starting again is done at the computer.
    if (route === "POST stop") {
      service.setAutonomyStopped(true);
      for (const run of activeRuns()) service.runControl.cancelRun(run.id);
      return ok();
    }
    if (route === "POST forget") {
      revoke(deviceId);
      return ok();
    }
    if (route === "GET push") return ok({ publicKey: pushKey(service).publicKey });
    if (route === "PUT push") {
      const endpoint = text(body.endpoint);
      if (!isPushEndpoint(endpoint)) return no(400, "This browser's notice service is not one Faraday knows.");
      setSubscription(service, deviceId, endpoint);
      return ok();
    }
    if (route === "DELETE push") {
      setSubscription(service, deviceId, null);
      return ok();
    }
    return no(403, "Only your computer can do that.");
  }

  /** A device's live connection says only that something changed, never what. */
  function watch(res: ServerResponse, deviceId: string): void {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
    res.write(": connected\n\n");
    streams.set(res, deviceId);
    const unsubscribe = service.subscribe((event) => {
      if (event.type !== "assistant.delta" && !res.writableEnded) res.write('data: {"type":"changed"}\n\n');
    });
    const beat = setInterval(() => {
      // A removal made in another process, such as the command line, closes the connection here.
      if (!device(deviceId)) return void res.end(() => res.req.socket.destroy());
      res.write(": keep-alive\n\n");
    }, 15_000);
    res.on("close", () => {
      streams.delete(res);
      clearInterval(beat);
      unsubscribe();
    });
  }

  /** Every request made with a paired device's key ends here. What is not listed is refused. */
  async function serve(req: IncomingMessage, res: ServerResponse, path: string, deviceId: string, readBody: (req: IncomingMessage) => Promise<Json>, reply: (res: ServerResponse, status: number, body: unknown) => void): Promise<void> {
    service.registry.touchDevice(deviceId);
    const method = req.method ?? "";
    const parts = path.split("/").filter(Boolean); // ["api", "phone", ...]
    const read = method === "GET" || method === "DELETE";
    if (method === "GET" && path === "/api/health") return reply(res, 200, { ok: true });
    if (method === "GET" && path === "/api/events") return watch(res, deviceId);
    if (parts[1] !== "phone") return reply(res, 403, { ok: false, error: "Only your computer can do that." });
    const wasOn = phoneSettings(service).enabled;
    const body = read ? {} : await readBody(req);
    // The key was checked when the request began. A sender can hold the rest back, so it is checked again here.
    const gone = (): boolean => (wasOn && !phoneSettings(service).enabled && isRemoteRequest(req)) || !device(deviceId);
    if (gone()) return reply(res, 401, { ok: false, error: "This phone is no longer let in." });
    let out: PhoneReply;
    try {
      out = await deviceRoute(method, parts.slice(2), body, deviceId, gone);
    } catch (error) {
      out = no(error instanceof RequestError ? error.status : 400, error instanceof Error ? error.message : String(error));
    }
    reply(res, out.status, out.body);
  }

  return {
    owner,
    pair,
    revoke,
    serve,
    closeAll: () => {
      clearInterval(sweep);
      drop();
    },
  };
}
