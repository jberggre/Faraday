// The suggested models for each Fleet card, best sources as of the date below. A judgement from published results,
// not a measurement in Faraday. Check it again when a provider releases a model, or after 60 days.
import type { RoleTarget } from "@faraday/protocol";

export interface SuggestedLine extends RoleTarget {
  /** free: nothing to pay; plan: inside a subscription; units: included Colab units; key: paid by use. */
  cost: "free" | "plan" | "units" | "key";
  /** Words a listed model id must contain, each as a whole part of the id. */
  match: string[];
  /** false: shown as a suggestion and never put in a starting list. */
  auto?: false;
  note: string;
}

type Cost = SuggestedLine["cost"];
const line = (level: 1 | 2 | 3, provider: string, model: string, cost: Cost, match: string[], note: string): SuggestedLine => ({ provider, model, level, cost, match, note });
const byHand = (entry: SuggestedLine): SuggestedLine => ({ ...entry, auto: false });

/** "@main" follows the main local model setting; "@vision" is the first installed local model that reads pictures. */
const MAIN = line(1, "ollama", "@main", "free", [], "The main model on this computer");
const FABLE = line(1, "ollama", "fable5", "free", ["fable5"], "A second model on this computer");

const carbon = line(2, "agy", "gemini-4-carbon-high", "plan", ["4", "carbon", "high"], "Antigravity: Gemini 4 Carbon");
const agyOpus = line(3, "agy", "claude-opus-5-5-high", "plan", ["claude", "opus", "high"], "Antigravity: Claude Opus, its own allowance apart from Gemini's");
const claudeSonnet = line(3, "claude", "sonnet", "plan", ["sonnet"], "Claude Code: Sonnet");
const claudeOpus = line(3, "claude", "opus", "plan", ["opus"], "Claude Code: Opus");
const astra = line(3, "codex", "gpt-6.3-astra", "plan", ["6.3", "astra"], "Codex: GPT-6.3 Astra");
const codexSol = line(2, "codex", "gpt-6.2-sol", "plan", ["6.2", "sol"], "Codex: GPT-6.2 Sol");
const kimi = line(2, "moonshot", "kimi-k3.1-pro", "key", ["kimi"], "Kimi K3.1 Pro, through a proven helper");
const neonForPictures = byHand(line(2, "agy", "gemini-4-neon-high", "plan", ["4", "neon", "high"], "A photo can be personal without Faraday knowing"));
const assistantNote = "Off until you add it: this position sees mail and files";

export const SUGGESTED: { asOf: string; roles: Record<string, SuggestedLine[]> } = {
  asOf: "2026-12-31",
  roles: {
    builder: [
      MAIN, FABLE,
      line(2, "colab", "qwen3.8-27b", "units", ["qwen3.8"], "Google graphics card: Qwen 3.8 27B with thinking"),
      carbon,
      line(2, "agy", "gemini-4-neon-high", "plan", ["4", "neon", "high"], "Antigravity: Gemini 4 Neon"),
      codexSol, kimi,
      line(2, "deepseek", "deepseek-v4.1-flash", "key", ["deepseek"], "DeepSeek V4.1 Flash, through a proven helper"),
      claudeSonnet, claudeOpus, astra,
      line(3, "copilot", "fusion", "plan", ["fusion"], "Copilot: Fusion"),
    ],
    architect: [MAIN, FABLE, carbon, kimi, agyOpus, claudeOpus, astra, line(3, "claude", "fable", "plan", ["fable"], "Claude Code: Fable 5.2, twice Opus's price")],
    reviewer: [
      FABLE, MAIN, carbon, codexSol,
      line(2, "openrouter", "z-ai/glm-5.3:free", "free", ["glm", "5.3"], "GLM-5.3 through OpenRouter, 50 requests a day, reads only"),
      agyOpus, claudeSonnet,
    ],
    "front-desk": [
      MAIN, FABLE,
      byHand(line(2, "agy", "gemini-helium-high", "plan", ["helium"], assistantNote)),
      byHand(line(2, "claude", "haiku", "plan", ["haiku"], assistantNote)),
      byHand(line(2, "codex", "gpt-6.1-luna", "plan", ["6.1", "luna"], assistantNote)),
    ],
    vision: [line(1, "ollama", "@vision", "free", [], "A model on this computer that reads pictures"), neonForPictures],
  },
};
