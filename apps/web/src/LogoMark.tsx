// The Faraday eye, drawn after the command line's: an orange (O) in a light blue ring of characters.
// One still drawing, favicon.svg, is used here, on a paired phone and in the tab, so the three cannot drift apart.

/** A square tile, sized like the other pictures: a little narrower than `width`. */
export function LogoMark({ width, label, className = "" }: { width: number; label: string; className?: string }) {
  const side = Math.round(width * 0.72);
  return <img className={`fa-eye ${className}`} src="/favicon.svg" alt={label} title={label} width={side} height={side} />;
}
