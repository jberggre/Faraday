// The Faraday eye from the V1 console, as a still logo. Art and colour mask are V1's
// (faraday_ops/tui/widgets/emblem.py).

import { PALETTE, paint } from "./theme.ts";
import type { ColorDepth } from "./theme.ts";

const ART = ["   .-=-.   ", " .' (O) '. ", "   '-=-'   "];
const MASK = ["   bbbbb   ", " bb ooo bb ", "   bbbbb   "];
const COLOURS: Record<string, string> = { b: PALETTE.eyeBlue, o: PALETTE.eyeOrange };

export function renderEye(depth: ColorDepth): string[] {
  return ART.map((line, row) => {
    const mask = MASK[row];
    let out = "";
    let start = 0;
    for (let i = 1; i <= line.length; i++) {
      if (i < line.length && mask[i] === mask[start]) continue;
      const run = line.slice(start, i);
      const colour = COLOURS[mask[start] ?? " "];
      out += colour ? paint(run, colour, depth) : run;
      start = i;
    }
    return out;
  });
}
