import { useLayoutEffect, useRef, useState, useEffect } from "react";
import { LivingNebula, measureLivingCell } from "@faraday/nebula";
import type { LivingPointer } from "@faraday/nebula";

// The Faraday eye as a still logo: one frame, no animation and no pointer tracking.

const NO_POINTER: LivingPointer = { active: false, wx: 0, wy: 0, vx: 0, vy: 0, down: false, strength: 0 };

export function LogoMark({
  width,
  height,
  fontPx,
  small = false,
  label,
  className = "",
}: {
  /** Grid size in glyph cells. */
  width: number;
  height: number;
  fontPx: number;
  /** The tight sidebar framing, on a transparent background. */
  small?: boolean;
  label: string;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [fontEpoch, setFontEpoch] = useState(0);

  // Web fonts can arrive after the first paint; draw again once they are ready.
  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts) return;
    let alive = true;
    const bump = () => {
      if (alive) setFontEpoch((n) => n + 1);
    };
    if (fonts.status === "loading") void fonts.ready.then(bump).catch(() => {});
    fonts.addEventListener("loadingdone", bump);
    window.addEventListener("resize", bump);
    return () => {
      alive = false;
      fonts.removeEventListener("loadingdone", bump);
      window.removeEventListener("resize", bump);
    };
  }, []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const cell = measureLivingCell(ctx, fontPx, "dense");
    if (!(cell.cellW > 0 && cell.cellH > 0)) return;
    const cssW = width * cell.cellW;
    const cssH = height * cell.cellH;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(cssW * dpr));
    canvas.height = Math.max(1, Math.round(cssH * dpr));
    canvas.style.width = `${cssW}px`;
    ctx.setTransform(canvas.width / cssW, 0, 0, canvas.height / cssH, 0, 0);
    const particles = small ? 1200 : Math.min(3200, Math.max(1200, Math.round(width * height * 1.05)));
    const framing = small ? "avatar" : "hero";
    const eye = new LivingNebula("nebula", framing, particles, 42);
    eye.stepAndRender(
      ctx,
      Math.max(0.5, cssW - 0.02),
      Math.max(0.5, cssH - 0.02),
      0,
      {
        form: "nebula",
        framing,
        charset: "dense",
        mood: "idle",
        particles,
        glyphSize: fontPx,
        glowIntensity: small ? 0.42 : 0.45,
        morphDuration: 0,
        paused: true,
        compact: small,
        transparentBg: small,
        reducedMotion: true,
      },
      NO_POINTER,
    );
  }, [width, height, fontPx, small, fontEpoch]);

  return (
    <span className={`fa-nebula is-canvas ${className}`} role="img" aria-label={label} title={label}>
      <canvas ref={canvasRef} className="fa-nebula-canvas" aria-hidden="true" />
    </span>
  );
}
