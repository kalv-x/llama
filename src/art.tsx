// The woven band: llamas drawn one stitch at a time, like a woven strap.

const LLAMA = [
  "...........w.w.....",
  "...........w.w.....",
  "...........wwww....",
  "..........twwew....",
  "..........twwwww...",
  "...........wwww....",
  "...........www.....",
  "...........www.....",
  ".ww........www.....",
  ".www.......www.....",
  "..wwwbbbbwwwww.....",
  "..wwwbyybwwwww.....",
  "..wwwbbbbwwwww.....",
  "..wwwbyybwwwww.....",
  "..wwwwwwwwwwww.....",
  "...wwwwwwwwww......",
  "...ww.ww..ww.ww....",
  "...ww.ww..ww.ww....",
  "...ww.ww..ww.ww....",
];
const HEAD = LLAMA.slice(0, 7).map((row) => row.slice(9, 17));

type Colours = Record<string, string>;

/** Joins neighbouring stitches of one colour into a single rectangle. */
function stitches(rows: string[], colours: Colours, dx = 0, dy = 0) {
  return rows.flatMap((row, y) =>
    [...row.matchAll(/([a-z])\1*/g)].map((run) => (
      <rect x={dx + run.index!} y={dy + y} width={run[0].length} height={1} fill={colours[run[1]]} />
    )),
  );
}

const ink = "#1b2559", white = "#ffffff", red = "#c2143f", yellow = "#f9be1a", green = "#2e7d5b", sky = "#a9cdeb";
const herd: Colours[] = [
  { w: white, e: ink, b: red, y: yellow, t: red },
  { w: yellow, e: ink, b: green, y: white, t: green },
  { w: white, e: ink, b: yellow, y: red, t: yellow },
  { w: sky, e: ink, b: red, y: white, t: red },
];

const TILE = 22;

/** `id` keeps the pattern unique when a page has more than one band. */
export function Band({ id, class: className = "" }: { id: string; class?: string }) {
  const width = TILE * herd.length;
  const checks = Array.from({ length: width / 4 }, (_, i) => i * 4);
  return (
    <svg class={`band ${className}`} aria-hidden="true" shape-rendering="crispEdges">
      <defs>
        <pattern id={id} width={width} height={33} patternUnits="userSpaceOnUse" patternTransform="scale(5)">
          <rect width={width} height={33} fill={ink} />
          <rect width={width} height={2} fill={red} />
          <rect y={2} width={width} height={1} fill={white} />
          {checks.map((x) => <rect x={x} y={3} width={2} height={1} fill={yellow} />)}
          {herd.map((colours, i) => stitches(LLAMA, colours, i * TILE + 2, 7))}
          <rect y={26} width={width} height={2} fill={green} />
          {checks.map((x) => <rect x={x} y={28} width={2} height={1} fill={yellow} />)}
          <rect y={29} width={width} height={1} fill={white} />
          <rect y={30} width={width} height={3} fill={red} />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

/** In dark blue, or in white to go on dark blue. */
export function Llama({ class: className = "", white: isWhite }: { class?: string; white?: boolean }) {
  return (
    <svg class={className} viewBox="0 0 17 19" aria-hidden="true" shape-rendering="crispEdges">
      {stitches(LLAMA, isWhite ? herd[0] : { ...herd[0], w: ink, e: white })}
    </svg>
  );
}

export function Mark({ class: className = "mark" }: { class?: string }) {
  return (
    <svg class={className} viewBox="0 0 8 7" aria-hidden="true" shape-rendering="crispEdges">
      {stitches(HEAD, { w: ink, e: white, t: red })}
    </svg>
  );
}
