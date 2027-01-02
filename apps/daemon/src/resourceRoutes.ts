// What can answer a chat, and the one a chat is set to.

import { listResources, type FaradayService } from "@faraday/kernel";

export async function routeResources(service: FaradayService): Promise<{ status: number; body: unknown }> {
  return { status: 200, body: await listResources(service, new Date().toISOString()) };
}

export function routeSessionTarget(service: FaradayService, sessionId: string, body: unknown): { status: number; body: unknown } {
  if (!service.sessions.getSession(sessionId)) return { status: 404, body: { ok: false, error: "Session not found." } };
  return { status: 200, body: service.sessions.setTarget(sessionId, body) };
}
