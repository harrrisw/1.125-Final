import { COMMUNITY } from "@/lib/config";
import { formatWhen } from "@/lib/format";
import { USER_AGENT } from "@/lib/web/agent";

/**
 * The weather for the community's area from Open-Meteo (no key; weather data
 * by Open-Meteo.com under CC BY 4.0). Hour by hour for a window of up to a day
 * and a half, day by day beyond that. A forecast is reused for 15 minutes.
 */

const ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const CACHE_MS = 15 * 60_000;
const HOURLY_UP_TO_MS = 36 * 3_600_000;

const WMO: Record<number, string> = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "freezing fog",
  51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 56: "freezing drizzle", 57: "freezing drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains",
  80: "light showers", 81: "showers", 82: "heavy showers", 85: "snow showers", 86: "heavy snow showers",
  95: "thunderstorms", 96: "thunderstorms with hail", 99: "thunderstorms with hail",
};
export const describeCode = (code: number | null | undefined) => (code === null || code === undefined ? "unknown" : (WMO[code] ?? "unsettled"));

export interface OpenMeteoForecast {
  current?: { time: number; temperature_2m: number; apparent_temperature: number; weather_code: number; wind_speed_10m: number; precipitation: number };
  hourly?: { time: number[]; temperature_2m: number[]; apparent_temperature: number[]; precipitation_probability: (number | null)[]; weather_code: number[]; wind_speed_10m: number[] };
  daily?: { time: number[]; sunrise: number[]; sunset: number[]; temperature_2m_max: number[]; temperature_2m_min: number[]; precipitation_probability_max: (number | null)[]; weather_code: number[] };
}

let cached: { at: number; data: OpenMeteoForecast } | null = null;

async function loadForecast(now: number): Promise<OpenMeteoForecast> {
  if (cached && now - cached.at < CACHE_MS) return cached.data;
  const params = new URLSearchParams({
    latitude: String(COMMUNITY.center.lat),
    longitude: String(COMMUNITY.center.lng),
    current: "temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation",
    hourly: "temperature_2m,apparent_temperature,precipitation_probability,weather_code,wind_speed_10m",
    daily: "sunrise,sunset,temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code",
    timezone: COMMUNITY.timezone,
    timeformat: "unixtime",
    temperature_unit: "fahrenheit",
    wind_speed_unit: "mph",
    forecast_days: "10",
  });
  const res = await fetch(`${ENDPOINT}?${params.toString()}`, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`The weather service answered with an error (${res.status}).`);
  const data = (await res.json()) as OpenMeteoForecast;
  cached = { at: now, data };
  return data;
}

const f = (n: number | null | undefined) => (typeof n === "number" ? `${Math.round(n)}°F` : null);
const iso = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString();

export interface WeatherReport {
  note: string;
  now?: { conditions: string; temperature: string | null; feels_like: string | null; wind_mph: number };
  hours?: { at: string | null; conditions: string; temperature: string | null; feels_like: string | null; chance_of_rain: string | null }[];
  days?: { day: string | null; conditions: string; high: string | null; low: string | null; chance_of_rain: string | null; sunset: string | null }[];
  sunset?: string | null;
}

/** The forecast for a window, shaped for the companion to read. */
export function summarizeForecast(data: OpenMeteoForecast, from: Date, to: Date, now: Date): WeatherReport {
  const report: WeatherReport = { note: "Forecast for the Boston area from Open-Meteo. Times are local." };
  const start = from.getTime();
  const end = to.getTime();

  if (data.current && start <= now.getTime() + 3_600_000) {
    report.now = {
      conditions: describeCode(data.current.weather_code),
      temperature: f(data.current.temperature_2m),
      feels_like: f(data.current.apparent_temperature),
      wind_mph: Math.round(data.current.wind_speed_10m),
    };
  }

  if (end - start <= HOURLY_UP_TO_MS && data.hourly) {
    const h = data.hourly;
    const inWindow = h.time.map((t, i) => ({ t: t * 1000, i })).filter(({ t }) => t >= start - 3_600_000 && t <= end);
    // At most a dozen entries: every hour for a short window, every few hours for a long one.
    const step = Math.max(1, Math.ceil(inWindow.length / 12));
    report.hours = inWindow
      .filter((_, n) => n % step === 0)
      .map(({ i }) => ({
        at: formatWhen(iso(h.time[i])),
        conditions: describeCode(h.weather_code[i]),
        temperature: f(h.temperature_2m[i]),
        feels_like: f(h.apparent_temperature[i]),
        chance_of_rain: typeof h.precipitation_probability[i] === "number" ? `${h.precipitation_probability[i]}%` : null,
      }));
    const d = data.daily;
    if (d) {
      // The day the window starts in; none when the window is past the forecast.
      const day = d.time.findIndex((t, i) => t * 1000 <= end && (d.time[i + 1] ?? t + 86_400) * 1000 > start);
      if (day >= 0) report.sunset = formatWhen(iso(d.sunset[day]));
    }
  } else if (data.daily) {
    const d = data.daily;
    report.days = d.time
      .map((t, i) => ({ t: t * 1000, i }))
      .filter(({ t }) => t + 86_400_000 > start && t <= end)
      .map(({ i }) => ({
        day: new Intl.DateTimeFormat("en-US", { timeZone: COMMUNITY.timezone, weekday: "long", month: "short", day: "numeric" }).format(
          new Date(d.time[i] * 1000),
        ),
        conditions: describeCode(d.weather_code[i]),
        high: f(d.temperature_2m_max[i]),
        low: f(d.temperature_2m_min[i]),
        chance_of_rain: typeof d.precipitation_probability_max[i] === "number" ? `${d.precipitation_probability_max[i]}%` : null,
        sunset: formatWhen(iso(d.sunset[i])),
      }));
  }
  if (!report.hours?.length && !report.days?.length && !report.now) {
    report.note += " The forecast does not reach that far ahead (about ten days).";
  }
  return report;
}

export async function getWeather(from: Date, to: Date, now = new Date()): Promise<WeatherReport> {
  return summarizeForecast(await loadForecast(now.getTime()), from, to, now);
}

/** For tests: forget the cached forecast. */
export function clearWeatherCache(): void {
  cached = null;
}
