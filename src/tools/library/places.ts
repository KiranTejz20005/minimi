import { getJson } from "../http-json.js";

/** Place and country lookup shared by the weather and location tools. */

export type Place = {
  name: string;
  admin1?: string;
  admin2?: string;
  country?: string;
  country_code?: string;
  latitude: number;
  longitude: number;
  timezone?: string;
  population?: number;
  elevation?: number;
};

const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const US_STATES: Record<string, string> = Object.fromEntries(
  ("al Alabama|ak Alaska|az Arizona|ar Arkansas|ca California|co Colorado|ct Connecticut|de Delaware|dc District of Columbia|fl Florida|ga Georgia|hi Hawaii|id Idaho|il Illinois|in Indiana|ia Iowa|ks Kansas|ky Kentucky|la Louisiana|me Maine|md Maryland|ma Massachusetts|mi Michigan|mn Minnesota|ms Mississippi|mo Missouri|mt Montana|ne Nebraska|nv Nevada|nh New Hampshire|nj New Jersey|nm New Mexico|ny New York|nc North Carolina|nd North Dakota|oh Ohio|ok Oklahoma|or Oregon|pa Pennsylvania|ri Rhode Island|sc South Carolina|sd South Dakota|tn Tennessee|tx Texas|ut Utah|vt Vermont|va Virginia|wa Washington|wv West Virginia|wi Wisconsin|wy Wyoming")
    .split("|")
    .map((s) => [s.slice(0, 2), norm(s.slice(3))]),
);

const COUNTRY_ALIASES: Record<string, string> = {
  usa: "US", "united states of america": "US", america: "US", "u s": "US", "u s a": "US", uk: "GB", "great britain": "GB", britain: "GB", england: "GB", scotland: "GB", wales: "GB",
  uae: "AE", emirates: "AE", korea: "KR", "czech republic": "CZ", holland: "NL", burma: "MM", "ivory coast": "CI", turkey: "TR", turkiye: "TR", russia: "RU", vietnam: "VN",
};

let byName: Map<string, string> | null = null;
const regionNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

/** ISO 3166 two-letter code for a code or an English country name; null when it is neither. */
export function countryCode(text: string): string | null {
  if (!byName) {
    byName = new Map();
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        const name = regionNames.of(code);
        // Not countries: EU, ZZ and the like. Retired codes share a name with their successor ("DD" is also Germany).
        const current = new Intl.Locale(`und-${code}`).region === code;
        if (name && current && !["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"].includes(code)) byName.set(norm(name), code);
      }
    }
  }
  const t = norm(text);
  if (COUNTRY_ALIASES[t]) return COUNTRY_ALIASES[t]!;
  if (byName.has(t)) return byName.get(t)!;
  const up = text.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(up) && [...byName.values()].includes(up) ? up : null;
}

export const countryName = (code: string): string => regionNames.of(code) ?? code;

export const placeLabel = (p: Place): string => [...new Set([p.name, p.admin1, p.country].filter(Boolean))].join(", ");

function matches(p: Place, qualifier: string): boolean {
  const q = norm(qualifier);
  if (!q) return true;
  if ([p.admin1, p.admin2, p.country].some((x) => x && norm(x) === q)) return true;
  if (p.country_code === "US" && US_STATES[q] && norm(p.admin1 ?? "") === US_STATES[q]) return true;
  return !!p.country_code && countryCode(qualifier) === p.country_code;
}

async function search(name: string, count: number, signal?: AbortSignal): Promise<Place[]> {
  if (name.trim().length < 2) return [];
  const r = await getJson<{ results?: Place[] }>(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name.trim())}&count=${count}&language=en&format=json`,
    signal,
  );
  return r.results ?? [];
}

/**
 * Places matching "Paris", "Paris, France", "Portland, OR" or "Paris France", best first. The geocoder only knows bare
 * names, so the qualifiers are applied here. `error` says what was found instead when the qualifier rules everything out.
 */
export async function findPlaces(query: string, signal?: AbortSignal): Promise<{ places: Place[]; error?: string }> {
  const [name = "", ...qualifiers] = query.split(",").map((s) => s.trim()).filter(Boolean);
  let found = await search(name, qualifiers.length ? 50 : 5, signal);
  let wanted = qualifiers;
  const words = name.split(/\s+/);
  if (!found.length && !qualifiers.length && words.length > 1) {
    wanted = [words.at(-1)!];
    found = await search(words.slice(0, -1).join(" "), 50, signal);
  }
  const places = found.filter((p) => wanted.every((q) => matches(p, q)));
  if (places.length) return { places };
  if (!found.length) return { places: [], error: `could not find a place called "${query}"` };
  return { places: [], error: `could not find "${query}"; places called ${name}: ${found.slice(0, 4).map(placeLabel).join("; ")}` };
}

/** Great-circle distance in km. */
export function distanceKm(a: Place, b: Place): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(h)));
}
