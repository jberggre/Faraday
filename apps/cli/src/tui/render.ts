// Pure console renderer: state in, ANSI lines out. Kept separate from the
// interactive loop so layout and colour can be tested without a terminal.

import type { Approval, OwnerQuestion, RunMode, AccessMode, RouteName } from "@faraday/protocol";
import type { NebulaMood } from "@faraday/nebula";
import { PALETTE, paint, paintBg, padAnsi, truncateAnsi, visibleWidth, wrapPlain, sideBySide } from "./theme.ts";
import type { ColorDepth } from "./theme.ts";
import { cleanText, columns, showHidden, takeColumns } from "./text.ts";
import { renderEye } from "./emblem.ts";
import { COMPACT_MIN_WIDTH, renderCompactBrand, renderWordmark } from "./wordmark.ts";

export interface TranscriptItem {
  id: string;
  role: "you" | "faraday" | "tool" | "system" | "plan";
  text: string;
  name?: string;
  status?: "running" | "ok" | "failed" | "denied";
  meta?: string;
}

export interface OverlayItem {
  label: string;
  hint?: string;
  active?: boolean;
}

export interface OverlayState {
  kind: "nav" | "inspector" | "palette" | "history" | "settings" | "help" | "approval" | "question" | "plan" | "view";
  title: string;
  lines?: string[];
  items?: OverlayItem[];
  selected?: number;
  footer?: string;
  approval?: Approval;
  question?: OwnerQuestion;
  input?: string;
  tab?: string;
  /** Lines scrolled down in a long overlay. */
  scroll?: number;
}

export interface ConsoleRenderState {
  width: number;
  height: number;
  depth: ColorDepth;
  reducedMotion: boolean;
  time: number;
  mood: NebulaMood;
  sessionId: string;
  sessionTitle: string;
  workspaceName: string;
  mode: RunMode;
  access: AccessMode;
  route: RouteName;
  model: string;
  busy: boolean;
  liveText: string;
  items: TranscriptItem[];
  composer: string;
  overlay: OverlayState | null;
  planGoal?: string;
  planSteps?: Array<{ title: string; status: string }>;
  message?: string;
  stopped?: boolean;
  viewLabel?: string;
  /** Position in the composer, in characters; the end when not given. */
  cursor?: number;
  /** Lines scrolled up from the newest. */
  scroll?: number;
}

function topbar(state: ConsoleRenderState): string[] {
  const width = state.width;
  if (width < 34) {
    return [
      paint("FARADAY", PALETTE.accentLight, state.depth, { bold: true }),
      paint("// Local Command Center", PALETTE.muted, state.depth),
      "",
      "",
    ];
  }
  const emblem = renderEye(state.depth);
  const brand = width >= COMPACT_MIN_WIDTH ? renderWordmark(state.depth) : renderCompactBrand(state.depth);
  return sideBySide(emblem, brand, 12, 2).slice(0, 4);
}

function headerLine(state: ConsoleRenderState): string {
  const view = state.viewLabel ?? "CHAT";
  const title = state.sessionTitle || "New session";
  const text = `// ${view}  session ${state.sessionId.slice(-8)}  ${title}`;
  return paint(truncateAnsi(text, state.width), PALETTE.accent, state.depth, { bold: true });
}

function statusLine(state: ConsoleRenderState): string {
  const mode = `[${state.mode.toUpperCase()}]`;
  const access = `[${state.access.toUpperCase()}]`;
  const left = `${mode} ${access} ${state.route} · ${state.model}  ◉ ${state.mood}`;
  const right = state.stopped ? "STOP on" : state.busy ? "working…" : "";
  const room = Math.max(0, state.width - visibleWidth(right) - 1);
  const leftText = truncateAnsi(left, room);
  const styled = [
    paint(mode, PALETTE.accent, state.depth, { bold: true }),
    paint(` ${access}`, PALETTE.muted, state.depth),
    paint(` ${state.route} · ${state.model}`, PALETTE.muted, state.depth),
    paint(`  ◉ ${state.mood}`, state.mood === "alert" ? PALETTE.danger : PALETTE.ember, state.depth),
  ].join("");
  const cleanLeft = truncateAnsi(leftText, room);
  const gap = Math.max(0, state.width - visibleWidth(cleanLeft) - visibleWidth(right));
  const shownLeft = visibleWidth(left) <= room ? styled : paint(cleanLeft, PALETTE.muted, state.depth);
  return `${shownLeft}${" ".repeat(gap)}${right ? paint(right, state.stopped ? PALETTE.danger : PALETTE.warning, state.depth) : ""}`;
}

function composerLines(state: ConsoleRenderState): string[] {
  const width = Math.max(20, state.width);
  const inner = width - 4;
  const border = state.overlay ? PALETTE.border : PALETTE.accent;
  const top = paint(`╭${"─".repeat(width - 2)}╮`, border, state.depth);
  const bottom = paint(`╰${"─".repeat(width - 2)}╯`, border, state.depth);
  const prompt = "> ";
  const room = Math.max(2, inner - prompt.length - 1);
  const chars = [...state.composer].map((ch) => (ch === "\n" ? "⏎" : ch));
  const at = Math.max(0, Math.min(chars.length, state.cursor ?? chars.length));
  const before = chars.slice(0, at).join("");
  const after = chars.slice(at).join("");
  let head = before;
  if (columns(before) > room - Math.min(columns(after), Math.floor(room / 2))) {
    const keep = [...before];
    while (keep.length && columns(keep.join("")) > room - Math.min(columns(after), Math.floor(room / 2)) - 1) keep.shift();
    head = `…${keep.join("")}`;
  }
  const cursor = state.overlay ? "" : "▌";
  const content = `${prompt}${head}${cursor}${takeColumns(after, Math.max(0, room - columns(head)))}`;
  const padded = padAnsi(content, inner);
  const middle = `${paint("│", border, state.depth)} ${paint(padded, PALETTE.bright, state.depth)} ${paint("│", border, state.depth)}`;
  return [top, middle, bottom];
}

const HINTS = ["Ctrl+Q quit", "Ctrl+K palette", "Ctrl+B nav", "Ctrl+X cancel", "PgUp scroll", "Ctrl+O history", "Ctrl+R inspect", "Ctrl+E editor"];

function helpLine(state: ConsoleRenderState): string {
  let text = "";
  for (const hint of HINTS) {
    const next = text ? `${text} · ${hint}` : hint;
    if (columns(next) > state.width) break;
    text = next;
  }
  return paint(truncateAnsi(text || "^Q quit", state.width), PALETTE.muted, state.depth);
}

function renderItem(item: TranscriptItem, width: number, depth: ColorDepth): string[] {
  const out: string[] = [];
  if (item.role === "tool") {
    const colour = item.status === "ok" ? PALETTE.success : item.status === "failed" || item.status === "denied" ? PALETTE.danger : PALETTE.accent;
    const label = `[tool] ${item.name ?? "tool"}${item.meta ? ` · ${item.meta}` : ""}`;
    const body = item.text.trim();
    const lines = body ? wrapPlain(body, Math.max(10, width - 4)) : [];
    out.push(`${paint("│", colour, depth)} ${paint(truncateAnsi(label, width - 2), colour, depth, { bold: true })}`);
    for (const line of lines.slice(0, 6)) out.push(`${paint("│", colour, depth)} ${paint(truncateAnsi(line, width - 2), PALETTE.muted, depth)}`);
    if (lines.length > 6) out.push(`${paint("│", colour, depth)} ${paint(`… ${lines.length - 6} more line(s)`, PALETTE.muted, depth)}`);
    out.push("");
    return out;
  }
  if (item.role === "plan") {
    for (const line of wrapPlain(item.text, width)) out.push(paint(truncateAnsi(line, width), PALETTE.accent, depth, { bold: true }));
    out.push("");
    return out;
  }
  if (item.role === "system") {
    for (const line of wrapPlain(item.text, width)) out.push(paint(truncateAnsi(line, width), PALETTE.muted, depth));
    out.push("");
    return out;
  }
  const isYou = item.role === "you";
  const label = isYou ? "YOU" : item.name ? `FARADAY · ${item.name}` : "FARADAY";
  const colour = isYou ? PALETTE.accent : PALETTE.ember;
  out.push(paint(label, colour, depth, { bold: true }));
  for (const line of wrapPlain(item.text, Math.max(10, width - 2))) {
    out.push(paint(truncateAnsi(line, width), PALETTE.text, depth));
  }
  out.push("");
  return out;
}

function emptyHero(state: ConsoleRenderState, bodyHeight: number): string[] {
  const width = state.width;
  const hero = bodyHeight >= 8 ? renderEye(state.depth) : [];
  const lines: string[] = [];
  for (let i = 0; i < Math.min(3, Math.floor((bodyHeight - hero.length - 3) / 2)); i++) lines.push("");
  const pad = Math.max(0, Math.floor((width - 11) / 2));
  for (const line of hero) lines.push(`${" ".repeat(pad)}${line}`);
  lines.push("");
  const title = "Ask Faraday to build, plan or review.";
  lines.push(paint(padAnsi(truncateAnsi(title, width), width, "center"), PALETTE.text, state.depth, { bold: true }));
  const hint = "Type a request, or /help for commands. Ctrl+K opens the palette.";
  lines.push(paint(padAnsi(truncateAnsi(hint, width), width, "center"), PALETTE.muted, state.depth));
  return lines;
}

function allTranscriptLines(state: ConsoleRenderState, bodyHeight: number): string[] {
  const width = state.width;
  const lines: string[] = [];
  if (state.items.length === 0 && !state.liveText && !state.busy) {
    lines.push(...emptyHero(state, bodyHeight));
  } else {
    for (const item of state.items) lines.push(...renderItem(item, width, state.depth));
    if (state.liveText || state.busy) {
      lines.push(paint("FARADAY", PALETTE.ember, state.depth, { bold: true }));
      const text = state.liveText || "…";
      for (const line of wrapPlain(text, Math.max(10, width - 2))) {
        lines.push(paint(truncateAnsi(line, width), PALETTE.text, state.depth));
      }
      if (state.busy) lines.push(paint("▌", PALETTE.accent, state.depth));
      lines.push("");
    }
  }
  if (state.message) {
    for (const line of wrapPlain(state.message, width)) lines.push(paint(truncateAnsi(line, width), PALETTE.warning, state.depth));
  }
  return lines;
}

function transcriptLines(state: ConsoleRenderState, bodyHeight: number): string[] {
  const lines = allTranscriptLines(state, bodyHeight);
  if (lines.length <= bodyHeight) return lines;
  const scroll = Math.max(0, Math.min(state.scroll ?? 0, lines.length - bodyHeight));
  const start = lines.length - bodyHeight - scroll;
  const visible = lines.slice(start, start + bodyHeight);
  const mark = (text: string): string => paint(truncateAnsi(text, state.width), PALETTE.muted, state.depth);
  if (start > 0) visible[0] = mark(`… ${start + 1} earlier line(s) · PgUp`);
  if (scroll > 0) visible[visible.length - 1] = mark(`… ${scroll + 1} newer line(s) · PgDn`);
  return visible;
}

function overlayLines(overlay: OverlayState, width: number, height: number, depth: ColorDepth): string[] {
  const inner = Math.max(10, width - 4);
  const lines: string[] = [];
  lines.push(paint(`╭─ ${overlay.title} ${"─".repeat(Math.max(0, width - visibleWidth(overlay.title) - 5))}╮`, PALETTE.accent, depth, { bold: true }));
  const body: string[] = [];
  if (overlay.kind === "approval" && overlay.approval) {
    const action = overlay.approval.action;
    for (const line of wrapPlain(`[approval] ${showHidden(action.summary)}`, inner)) body.push(paint(line, PALETTE.warning, depth, { bold: true }));
    body.push(paint(`risk: ${action.risk}${action.ownerAct ? " · owner act (never covered by a grant)" : ""}`, PALETTE.muted, depth));
    body.push(paint(`tool: ${action.tool} · kind: ${action.kind}`, PALETTE.muted, depth));
    body.push("");
    body.push(paint(`${action.preview.kind}:`, PALETTE.accent, depth));
    for (const line of wrapPlain(showHidden(action.preview.body) || "(no preview)", inner)) body.push(paint(truncateAnsi(line, inner), PALETTE.text, depth));
    body.push("");
    for (const line of wrapPlain("[y] allow once   [s] allow session   [p] allow project   [n] deny", inner)) body.push(paint(line, PALETTE.accentLight, depth, { bold: true }));
  } else if (overlay.kind === "question" && overlay.question) {
    for (const line of wrapPlain(cleanText(overlay.question.question), inner)) body.push(paint(line, PALETTE.text, depth, { bold: true }));
    if (overlay.question.options && overlay.question.options.length > 0) {
      body.push("");
      overlay.question.options.forEach((option, index) => {
        for (const line of wrapPlain(`${index + 1}. ${cleanText(option)}`, inner)) body.push(paint(line, PALETTE.accentLight, depth));
      });
    }
    body.push("");
    const typed = wrapPlain(`Answer: ${cleanText(overlay.input ?? "").replace(/\n/g, "⏎")}▌`, inner);
    for (const line of typed) body.push(paint(line, PALETTE.bright, depth));
  } else if (overlay.items && overlay.items.length > 0) {
    if (overlay.kind === "palette") {
      body.push(paint(`filter: ${overlay.input ?? ""}▌`, PALETTE.accentLight, depth));
      body.push("");
    }
    overlay.items.forEach((item, index) => {
      const selected = index === (overlay.selected ?? 0);
      const label = `${selected ? "› " : "  "}${item.label}${item.hint ? `  ${item.hint}` : ""}`;
      const clean = truncateAnsi(label, inner);
      body.push(selected ? paintBg(padAnsi(clean, inner), PALETTE.ink, PALETTE.accent, depth, true) : paint(clean, item.active ? PALETTE.accentLight : PALETTE.text, depth));
    });
  } else {
    for (const raw of overlay.lines ?? []) {
      for (const line of wrapPlain(raw, inner)) body.push(paint(truncateAnsi(line, inner), PALETTE.text, depth));
    }
  }
  const maxBody = Math.max(1, height - 2);
  // An approval must never look complete when part of it is cut off.
  let shown = body;
  if (body.length > maxBody) {
    const room = Math.max(1, maxBody - 1);
    // A list keeps the selected row in view; a question starts where the answer is typed.
    const selectedRow = (overlay.selected ?? 0) + (overlay.kind === "palette" ? 2 : 0);
    const wanted = overlay.items?.length ? selectedRow - room + 1 : (overlay.scroll ?? (overlay.kind === "question" ? body.length : 0));
    const start = Math.max(0, Math.min(wanted, body.length - room));
    const note = `… ${body.length - room} more lines not shown. PgUp/PgDn scrolls.`;
    shown = [...body.slice(start, start + room), paint(truncateAnsi(note, inner), PALETTE.warning, depth)].slice(-maxBody);
  }
  for (const line of shown) lines.push(`${paint("│", PALETTE.border, depth)} ${padAnsi(line, inner)} ${paint("│", PALETTE.border, depth)}`);
  while (lines.length < height - 1) lines.push(`${paint("│", PALETTE.border, depth)} ${" ".repeat(inner)} ${paint("│", PALETTE.border, depth)}`);
  const footer = overlay.footer ?? "Esc closes";
  lines.push(paint(`╰─ ${truncateAnsi(footer, Math.max(4, width - 6))} ${"─".repeat(Math.max(0, width - visibleWidth(footer) - 6))}╯`, PALETTE.border, depth));
  return lines.slice(0, height);
}

/** How far up the chat can be scrolled at this size. */
export function maxScroll(state: ConsoleRenderState): number {
  const width = Math.max(20, state.width);
  const height = Math.max(10, state.height);
  const top = height < 18 ? 0 : topbar({ ...state, width, height }).length;
  const bodyHeight = Math.max(1, height - (top + 6));
  return Math.max(0, allTranscriptLines({ ...state, width, height, items: state.items.map((item) => ({ ...item, text: cleanText(item.text) })), liveText: cleanText(state.liveText) }, bodyHeight).length - bodyHeight);
}

export function renderConsole(state: ConsoleRenderState): string[] {
  const width = Math.max(20, state.width);
  const height = Math.max(10, state.height);
  const normalized = { ...state, width, height };
  normalized.items = state.items.map((item) => ({ ...item, text: cleanText(item.text), meta: item.meta === undefined ? undefined : cleanText(item.meta).replace(/\n/g, " ") }));
  normalized.liveText = cleanText(state.liveText);
  normalized.message = cleanText(state.message ?? "").replace(/\n/g, " ");
  normalized.sessionTitle = cleanText(state.sessionTitle).replace(/\n/g, " ");
  // A short window gives the logo's rows to the text.
  const top = height < (state.overlay ? 24 : 18) ? [] : topbar(normalized);
  const header = headerLine(normalized);
  const status = statusLine(normalized);
  const composer = composerLines(normalized);
  const help = helpLine(normalized);
  const fixed = top.length + 1 + 1 + composer.length + 1;
  const bodyHeight = Math.max(1, height - fixed);
  let body: string[];
  if (normalized.overlay) {
    body = overlayLines(normalized.overlay, width, bodyHeight, normalized.depth);
  } else {
    body = transcriptLines(normalized, bodyHeight);
  }
  while (body.length < bodyHeight) body.push("");
  body = body.slice(0, bodyHeight);
  const all = [...top, header, ...body, status, ...composer, help];
  while (all.length < height) all.push("");
  return all.slice(0, height);
}
