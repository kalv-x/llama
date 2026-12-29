import type { PlanDay, Stop } from "./planner";

export const stopsOf = (day: PlanDay): Stop[] => [day.morning, day.afternoon, day.evening].filter((stop) => stop.title);

/** Opens Google Maps with the day's stops in order. Needs no account or key. */
export function googleMapsLink(day: PlanDay, place: string): string {
  const stops = stopsOf(day).map((stop) => `${stop.title}, ${place}`);
  if (stops.length === 1) return `https://www.google.com/maps/search/?${new URLSearchParams({ api: "1", query: stops[0] })}`;
  const params = new URLSearchParams({ api: "1", origin: stops[0], destination: stops.at(-1)! });
  if (stops.length > 2) params.set("waypoints", stops.slice(1, -1).join("|"));
  return `https://www.google.com/maps/dir/?${params}`;
}

/** A drawing that stands in for a real map. Pins land in a made-up spot that stays the same for each place name. */
export function DayMap({ day }: { day: PlanDay }) {
  const pins = stopsOf(day).map((stop, i) => {
    const seed = [...stop.title].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) % 9973, 7);
    return { x: 35 + i * 72 + (seed % 26), y: 34 + (seed % 83) };
  });
  return (
    <figure class="map">
      <svg viewBox="0 0 240 150" aria-hidden="true">
        <rect width="240" height="150" fill="#e1eef9" />
        <path d="M0 48H240M0 104H240M46 0V150M118 0V150M190 0V150M0 140L96 0" stroke="#fff" stroke-width="5" fill="none" />
        <path d="M-5 84C50 60 90 128 140 92S210 60 245 78" stroke="#a9cdeb" stroke-width="11" fill="none" />
        <polyline points={pins.map((p) => `${p.x},${p.y}`).join(" ")} fill="none" stroke="#1b2559" stroke-width="2.5" stroke-dasharray="6 5" />
        {pins.map((p, i) => (
          <g>
            <rect class="pin" x={p.x - 11} y={p.y - 11} width="22" height="22" rx="2" />
            <text x={p.x} y={p.y + 5} text-anchor="middle" fill="#fff" font-size="14" font-weight="700">{i + 1}</text>
          </g>
        ))}
      </svg>
      <figcaption>Placeholder map</figcaption>
    </figure>
  );
}
