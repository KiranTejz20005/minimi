import { DateTime } from "luxon";
import { z } from "zod";
import { getClock } from "../../clock.js";
import { UNTRUSTED, block, clip, defineTool, failure, num } from "../define.js";
import { esc, requestJson } from "../http-json.js";
import { countryCode, countryName, distanceKm, findPlaces, placeLabel } from "./places.js";

const HOUR = 3600_000;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD").refine((s) => DateTime.fromISO(s).isValid, "not a real date");
const place = z.string().trim().min(2).max(100);
const today = (tz = "utc") => DateTime.fromJSDate(getClock().now(), { zone: tz });

export const findPlaceTool = defineTool({
  name: "find_place",
  title: "Find a place",
  category: "world",
  hint: "coordinates, time zone and population of a city, or the straight-line distance between two",
  description:
    "Look up a city or town: country, region, coordinates, time zone, population. With distance_to, also the straight-line distance between the two. " +
    "Not driving distance or travel time, and not for businesses or street addresses.",
  input: {
    place: place.describe('City, optionally with region or country: "Pune", "Portland, OR", "Paris, France".'),
    distance_to: place.optional().describe("Second city, to measure the distance."),
  },
  approval: "network",
  service: "Open-Meteo geocoding",
  cacheTtlMs: 24 * HOUR,
  label: (r) => `${r.place ?? ""}${r.distance_to ? ` to ${r.distance_to}` : ""}`,
  run: async ({ place: a, distance_to: b }, ctx) => {
    const [first, second] = await Promise.all([findPlaces(a, ctx.signal), b ? findPlaces(b, ctx.signal) : null]);
    if (!first.places.length) return failure("find_place", first.error!);
    if (second && !second.places.length) return failure("find_place", second.error!);
    const p = first.places[0]!;
    const q = second?.places[0];
    const line = (x: typeof p) =>
      `${esc(placeLabel(x))}: ${x.latitude}, ${x.longitude}; time zone ${esc(x.timezone ?? "unknown")}${x.population ? `; population ${num(x.population)}` : ""}${x.elevation !== undefined ? `; elevation ${num(x.elevation)} m` : ""}`;
    const km = q ? distanceKm(p, q) : 0;
    const others = first.places.slice(1).filter((x) => x.name === p.name).slice(0, 3).map(placeLabel);
    return {
      label: q ? `${placeLabel(p)} to ${placeLabel(q)}` : placeLabel(p),
      content: block("place", { source: "Open-Meteo geocoding (GeoNames)", note: UNTRUSTED }, [
        line(p),
        q && line(q),
        q && `straight-line distance: ${num(km, 0)} km (${num(km / 1.609344, 0)} miles)`,
        others.length > 0 && `other places with this name: ${esc(others.join("; "))}`,
      ]),
    };
  },
});

function aqiWord(aqi: number): string {
  if (aqi <= 50) return "good";
  if (aqi <= 100) return "moderate";
  if (aqi <= 150) return "unhealthy for sensitive groups";
  if (aqi <= 200) return "unhealthy";
  if (aqi <= 300) return "very unhealthy";
  return "hazardous";
}

export const airQualityTool = defineTool({
  name: "get_air_quality",
  title: "Air quality",
  category: "world",
  hint: "current AQI, particulates, ozone and UV index for a place",
  description: "Current air quality for a place: US AQI with its category, PM2.5, PM10, ozone, NO2 and UV index. Model data, not a reading from a street-level sensor.",
  input: { location: place.describe('City, optionally with country: "Delhi", "Paris, France".') },
  approval: "network",
  service: "Open-Meteo air quality",
  cacheTtlMs: HOUR / 2,
  run: async ({ location }, ctx) => {
    const { places, error } = await findPlaces(location, ctx.signal);
    const p = places[0];
    if (!p) return failure("get_air_quality", error!);
    const r = await requestJson<{ timezone?: string; current?: Record<string, number | string | null> }>(
      `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${p.latitude}&longitude=${p.longitude}&current=us_aqi,pm2_5,pm10,ozone,nitrogen_dioxide,uv_index&timezone=auto`,
      { signal: ctx.signal },
    );
    const c = r.current;
    if (!c || typeof c.us_aqi !== "number") return failure("get_air_quality", `no air-quality data for ${placeLabel(p)}`);
    const v = (k: string, unit = "") => (typeof c[k] === "number" ? `${c[k]}${unit}` : "n/a");
    return {
      label: placeLabel(p),
      content: block("air_quality", { location: placeLabel(p), time: `${c.time} ${r.timezone ?? ""}`.trim(), source: "Open-Meteo / CAMS", note: "model data, not a sensor reading" }, [
        `US AQI ${c.us_aqi} (${aqiWord(c.us_aqi)})`,
        `PM2.5 ${v("pm2_5", " µg/m³")}, PM10 ${v("pm10", " µg/m³")}, ozone ${v("ozone", " µg/m³")}, NO2 ${v("nitrogen_dioxide", " µg/m³")}, UV index ${v("uv_index")}`,
      ]),
    };
  },
});

export const weatherHistoryTool = defineTool({
  name: "get_weather_history",
  title: "Past weather",
  category: "world",
  hint: "what the weather was on past dates (get_weather is only current and forecast)",
  description:
    "Daily temperatures and rain for past dates (from 1940; the last few days may be missing) with averages over the range. Up to 366 days per call; days are listed one by one for ranges up to 31 days. For today or the future use get_weather.",
  input: {
    location: place.describe('City, optionally with country.'),
    start_date: day.describe("First day, YYYY-MM-DD."),
    end_date: day.optional().describe("Last day, YYYY-MM-DD. Default: start_date."),
    units: z.enum(["metric", "imperial"]).optional(),
  },
  check: ({ start_date: a, end_date: b = a }) =>
    b < a ? "end_date is before start_date" : a < "1940-01-01" ? "start_date must be 1940-01-01 or later" : DateTime.fromISO(b).diff(DateTime.fromISO(a), "days").days > 365 ? "the range is longer than 366 days" : undefined,
  approval: "network",
  service: "Open-Meteo archive",
  cacheTtlMs: 24 * HOUR,
  label: (r) => `${r.location ?? ""}, ${r.start_date ?? ""}${r.end_date && r.end_date !== r.start_date ? ` to ${r.end_date}` : ""}`,
  run: async ({ location, start_date, end_date = start_date, units }, ctx) => {
    if (end_date >= today(ctx.tz).toISODate()!) return failure("get_weather_history", "only past dates are available here; use get_weather for today and the future");
    const { places, error } = await findPlaces(location, ctx.signal);
    const p = places[0];
    if (!p) return failure("get_weather_history", error!);
    const imperial = units === "imperial";
    const q = new URLSearchParams({
      latitude: String(p.latitude),
      longitude: String(p.longitude),
      start_date,
      end_date,
      daily: "temperature_2m_max,temperature_2m_min,precipitation_sum",
      timezone: "auto",
      ...(imperial ? { temperature_unit: "fahrenheit", precipitation_unit: "inch" } : {}),
    });
    const r = await requestJson<{ daily?: { time?: string[]; temperature_2m_max?: (number | null)[]; temperature_2m_min?: (number | null)[]; precipitation_sum?: (number | null)[] } }>(
      `https://archive-api.open-meteo.com/v1/archive?${q}`,
      { signal: ctx.signal },
    );
    const d = r.daily;
    const rows = (d?.time ?? [])
      .map((date, i) => ({ date, hi: d!.temperature_2m_max?.[i], lo: d!.temperature_2m_min?.[i], rain: d!.precipitation_sum?.[i] }))
      .filter((x): x is { date: string; hi: number; lo: number; rain: number | null | undefined } => typeof x.hi === "number" && typeof x.lo === "number");
    if (!rows.length) return failure("get_weather_history", `no records yet for ${placeLabel(p)} on those dates (the archive is a few days behind)`);
    const t = imperial ? "°F" : "°C";
    const mm = imperial ? " in" : " mm";
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const hottest = rows.reduce((a, b) => (b.hi > a.hi ? b : a));
    const coldest = rows.reduce((a, b) => (b.lo < a.lo ? b : a));
    const rain = rows.map((x) => x.rain).filter((x): x is number => typeof x === "number");
    return {
      label: `${placeLabel(p)}, ${start_date}${end_date === start_date ? "" : ` to ${end_date}`}`,
      content: block("weather_history", { location: placeLabel(p), days_with_data: rows.length, source: "Open-Meteo archive (reanalysis)", note: "modelled from observations; a local station may differ" }, [
        rows.length > 1 &&
          `average high ${num(mean(rows.map((x) => x.hi)), 1)}${t}, average low ${num(mean(rows.map((x) => x.lo)), 1)}${t}; highest ${hottest.hi}${t} (${hottest.date}), lowest ${coldest.lo}${t} (${coldest.date})${rain.length ? `; total rain and snow ${num(rain.reduce((a, b) => a + b, 0), 1)}${mm}` : ""}`,
        ...(rows.length <= 31 ? rows.map((x) => `${x.date}: ${x.lo} to ${x.hi}${t}, precipitation ${typeof x.rain === "number" ? `${x.rain}${mm}` : "n/a"}`) : []),
      ]),
    };
  },
});

export const holidaysTool = defineTool({
  name: "get_public_holidays",
  title: "Public holidays",
  category: "world",
  hint: "public holidays of a country in a year",
  description: "Public holidays of a country for one year. Covers about 120 countries, not all (India is missing, for one): when it says a country is not covered, use web_search.",
  input: {
    country: z.string().trim().min(2).max(60).describe('Country name or two-letter code: "Germany", "US".'),
    year: z.number().int().min(1975).max(2075).optional().describe("Default: this year."),
  },
  approval: "network",
  service: "date.nager.at",
  cacheTtlMs: 24 * HOUR,
  label: (r) => `${r.country ?? ""}${r.year ? ` ${r.year}` : ""}`,
  // The default year depends on the date, so it is part of the key.
  dedupeKey: (i) => `${countryCode(i.country) ?? i.country}|${i.year ?? today().year}`,
  run: async ({ country, year }, ctx) => {
    const code = countryCode(country);
    if (!code) return failure("get_public_holidays", `"${country}" is not a country name or code I know`);
    const y = year ?? today(ctx.tz).year;
    let list: { date: string; localName: string; name: string; global: boolean; counties: string[] | null; types?: string[] }[] | undefined;
    try {
      list = await requestJson(`https://date.nager.at/api/v3/PublicHolidays/${y}/${code}`, { signal: ctx.signal });
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e;
    }
    if (!list?.length) return failure("get_public_holidays", `${countryName(code)} is not covered by this service; use web_search`);
    return {
      label: `${countryName(code)} ${y}`,
      content: block("public_holidays", { country: countryName(code), year: y, count: list.length, source: "date.nager.at", note: UNTRUSTED }, list.map((h) =>
        `${h.date} (${DateTime.fromISO(h.date).toFormat("ccc")}): ${esc(h.name)}${h.localName && h.localName !== h.name ? ` / ${esc(h.localName)}` : ""}${h.types && !h.types.includes("Public") ? ` [${esc(h.types.join(", "))}, not a public holiday]` : ""}${h.global ? "" : ` [only in ${esc(clip((h.counties ?? []).join(", ") || "some regions", 120))}]`}`,
      )),
    };
  },
});

export const earthquakesTool = defineTool({
  name: "get_earthquakes",
  title: "Earthquakes",
  category: "world",
  hint: "recent earthquakes worldwide or near a place",
  description: "Recent earthquakes from the USGS catalogue, newest first, worldwide or around a place. Small quakes outside the US are often not listed.",
  input: {
    near: place.optional().describe("City to search around. Default: worldwide."),
    radius_km: z.number().min(10).max(2000).optional().describe("Default 500. Only with near."),
    min_magnitude: z.number().min(0).max(10).optional().describe("Default 5 worldwide, 3 near a place."),
    days: z.number().int().min(1).max(365).optional().describe("How far back. Default 7."),
  },
  approval: "network",
  service: "USGS",
  cacheTtlMs: 5 * 60_000,
  label: (r) => (r.near ? `near ${r.near}` : "worldwide"),
  run: async ({ near, radius_km = 500, min_magnitude, days = 7 }, ctx) => {
    const found = near ? await findPlaces(near, ctx.signal) : null;
    const p = found?.places[0];
    if (found && !p) return failure("get_earthquakes", found.error!);
    const min = min_magnitude ?? (p ? 3 : 5);
    const q = new URLSearchParams({
      format: "geojson",
      orderby: "time",
      limit: "20",
      minmagnitude: String(min),
      starttime: today().minus({ days }).toFormat("yyyy-MM-dd'T'HH:mm:ss"),
      ...(p ? { latitude: String(p.latitude), longitude: String(p.longitude), maxradiuskm: String(radius_km) } : {}),
    });
    const r = await requestJson<{ features?: { properties: { mag: number | null; place: string | null; time: number; tsunami?: number; url: string }; geometry?: { coordinates?: number[] } }[] }>(
      `https://earthquake.usgs.gov/fdsnws/event/1/query?${q}`,
      { signal: ctx.signal },
    );
    const list = r.features ?? [];
    return {
      content: block("earthquakes", { area: p ? `within ${radius_km} km of ${placeLabel(p)}` : "worldwide", min_magnitude: min, last_days: days, count: list.length, limit: 20, source: "USGS", note: UNTRUSTED }, [
        !list.length && "none listed",
        ...list.map((f, i) => `[@${i}] M${f.properties.mag ?? "?"} ${esc(f.properties.place ?? "unknown location")}, ${DateTime.fromMillis(f.properties.time, { zone: "utc" }).toFormat("d MMM yyyy HH:mm 'UTC'")}, depth ${f.geometry?.coordinates?.[2] ?? "?"} km${f.properties.tsunami ? ", tsunami information issued" : ""}`),
      ]),
      sources: list.map((f) => ({ url: f.properties.url, title: `USGS: M${f.properties.mag} ${f.properties.place ?? ""}`.trim(), publishedAt: new Date(f.properties.time).toISOString() })),
    };
  },
});

const INDICATORS = {
  gdp: ["NY.GDP.MKTP.CD", "GDP (current US$)"],
  gdp_growth: ["NY.GDP.MKTP.KD.ZG", "GDP growth (annual %)"],
  gdp_per_capita: ["NY.GDP.PCAP.CD", "GDP per capita (current US$)"],
  population: ["SP.POP.TOTL", "Population"],
  inflation: ["FP.CPI.TOTL.ZG", "Inflation, consumer prices (annual %)"],
  unemployment: ["SL.UEM.TOTL.ZS", "Unemployment (% of labour force, ILO estimate)"],
  life_expectancy: ["SP.DYN.LE00.IN", "Life expectancy at birth (years)"],
  literacy: ["SE.ADT.LITR.ZS", "Adult literacy (%)"],
  internet_users: ["IT.NET.USER.ZS", "Internet users (% of population)"],
  co2_per_capita: ["EN.GHG.CO2.PC.CE.AR5", "CO2 emissions per capita (t)"],
} as const;
type Indicator = keyof typeof INDICATORS;

export const countryStatsTool = defineTool({
  name: "get_country_stats",
  title: "Country statistics",
  category: "world",
  hint: "yearly official figures for countries: GDP, growth, population, inflation, unemployment, life expectancy",
  description: "Yearly World Bank figures for up to 5 countries, to look up or compare. The newest year is usually one or two years back: say which year a figure is for. For this month's inflation or the like use web_search.",
  input: {
    countries: z.array(z.string().trim().min(2).max(60)).min(1).max(5).describe('Names or two-letter codes: ["India", "CN"].'),
    indicators: z.array(z.enum(Object.keys(INDICATORS) as [Indicator, ...Indicator[]])).min(1).max(4),
    years: z.number().int().min(1).max(30).optional().describe("How many of the newest years. Default 1."),
  },
  approval: "network",
  service: "World Bank",
  timeoutMs: 20_000,
  cacheTtlMs: 24 * HOUR,
  label: (r) => `${[r.countries].flat().join(", ")}: ${[r.indicators].flat().join(", ")}`,
  run: async ({ countries, indicators, years = 1 }, ctx) => {
    const codes = countries.map((c) => ({ c, code: countryCode(c) }));
    const unknown = codes.filter((x) => !x.code).map((x) => x.c);
    if (unknown.length) return failure("get_country_stats", `not a country name or code I know: ${unknown.join(", ")}`);
    const ids = [...new Set(codes.map((x) => x.code!))];
    const parts = await Promise.all(
      [...new Set(indicators)].map(async (key) => {
        const [id, title] = INDICATORS[key];
        const r = await requestJson<[unknown, { country: { value: string }; date: string; value: number | null }[] | null]>(
          `https://api.worldbank.org/v2/country/${ids.join(";")}/indicator/${id}?format=json&per_page=200&mrnev=${years}`,
          { signal: ctx.signal, timeoutMs: 15_000 },
        );
        const rows = (Array.isArray(r) ? (r[1] ?? []) : []).filter((x) => typeof x.value === "number");
        const by = new Map<string, string[]>();
        for (const x of rows) by.set(x.country.value, [...(by.get(x.country.value) ?? []), `${x.date}: ${num(x.value!, Math.abs(x.value!) >= 1000 ? 0 : 2)}`]);
        return [title, ...(by.size ? [...by].map(([c, v]) => `- ${esc(c)}: ${v.join("; ")}`) : ["- no data"])].join("\n");
      }),
    );
    return { label: ids.map(countryName).join(", "), content: block("country_stats", { source: "World Bank Open Data (data.worldbank.org)", note: "yearly figures; give the year" }, parts) };
  },
});
