// A picture for a model that cannot see: a model on this computer that can looks first, and its description goes on in
// the picture's place. The picture itself is never passed to anything else.
import type { AgentRole, AttachmentRef, FarConfig, Workspace } from "@faraday/protocol";
import { ATTACHMENT_LIMITS, pictureToDescribe, saveDescription } from "../attachments.ts";
import { listOllamaModels, OllamaAdapter } from "../models.ts";
import { assertMaySend, hideSecrets, isLocalModel } from "../reach.ts";

/** The first installed model on this computer that reads pictures, or null. */
export async function findPictureReader(models: FarConfig["models"]): Promise<OllamaAdapter | null> {
  try {
    for (const { name } of await listOllamaModels(models.ollamaUrl)) {
      const adapter = new OllamaAdapter(models.ollamaUrl, name, { timeoutMs: models.localTimeoutMs });
      if (isLocalModel(adapter) && (await adapter.seesImages())) return adapter;
    }
  } catch {
    // Ollama did not answer, so nothing here can look.
  }
  return null;
}

/** Has each picture described once, and keeps the description beside it for later turns. */
export async function describePictures(dataDir: string, refs: readonly AttachmentRef[], reader: OllamaAdapter, role: AgentRole, workspace: Workspace, signal?: AbortSignal): Promise<void> {
  for (const ref of refs.slice(0, ATTACHMENT_LIMITS.images)) {
    const picture = pictureToDescribe(dataDir, ref.id);
    if (!picture) continue;
    const messages = [
      { role: "system" as const, content: `You are the ${role.name}. ${role.mandate}` },
      { role: "user" as const, content: "Describe this picture for someone who cannot see it. Say only what is visible, and copy out any words in it.", images: [picture] },
    ];
    assertMaySend(reader, messages);
    const response = await reader.chat({ messages, tools: [], workspace, mode: "ask", privateMode: true, ...(signal ? { signal } : {}) });
    const text = response.text.trim();
    if (text) saveDescription(dataDir, ref.id, { by: reader.model, text: hideSecrets(text).slice(0, 4000) });
  }
}
