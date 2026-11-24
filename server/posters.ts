import { AppError } from "./errors.js";
import { boundedJson } from "./http.js";
import type {
  DiscoverItem,
  MovieDetail,
  MovieStream,
} from "../shared/contracts.js";

const IMAGE_BYTES = 4_000_000;
const LIST_TTL = 60 * 60 * 1000;
export const IMAGE_FILE = /^[\w-]+\.(jpg|png)$/;
export const IMAGE_SIZES = ["w342", "w1280"] as const;
export const lists = {
  trending: "/trending/movie/week",
  top_rated: "/movie/top_rated",
  now_playing: "/movie/now_playing",
} as const;
export type ListName = keyof typeof lists;

interface Movie {
  id: number;
  title?: string;
  overview?: string;
  release_date?: string;
  vote_average?: number;
  poster_path?: string | null;
  backdrop_path?: string | null;
}

// ponytail: in-memory, per-process cache of each list for an hour
const cache = new Map<ListName, { at: number; items: DiscoverItem[] }>();

async function tmdb<T>(key: string, path: string, params = {}) {
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  url.searchParams.set("language", "en-US");
  for (const [name, value] of Object.entries(params))
    url.searchParams.set(name, String(value));
  // v4 read tokens are JWTs and go in a header; v3 keys go in the query
  const headers: Record<string, string> = { Accept: "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set("api_key", key);
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (response?.status === 404)
    throw new AppError(404, "NO_MOVIE", "That movie is not on TMDB.");
  if (!response?.ok)
    throw new AppError(502, "TMDB", "Movie recommendations are unavailable.");
  return boundedJson<T>(response);
}

export async function discover(key: string, list: ListName) {
  const hit = cache.get(list);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.items;
  const { results = [] } = await tmdb<{ results?: Movie[] }>(key, lists[list]);
  const items = results
    .flatMap((movie): DiscoverItem[] => {
      const poster = movie.poster_path?.slice(1) ?? "";
      const backdrop = movie.backdrop_path?.slice(1) ?? "";
      if (!movie.title || !IMAGE_FILE.test(poster)) return [];
      return [
        {
          id: movie.id,
          title: movie.title,
          year: movie.release_date?.slice(0, 4) || undefined,
          rating: Math.round((movie.vote_average ?? 0) * 10) / 10,
          overview: movie.overview ?? "",
          poster,
          backdrop: IMAGE_FILE.test(backdrop) ? backdrop : undefined,
        },
      ];
    })
    .slice(0, 16);
  cache.set(list, { at: Date.now(), items });
  return items;
}

interface Credits {
  cast?: { name: string }[];
  crew?: { name: string; job: string }[];
}
interface Reviews {
  results?: {
    author: string;
    content: string;
    author_details?: { rating?: number | null };
  }[];
}
// ponytail: same hourly cache, capped by dropping the oldest entry
const details = new Map<number, { at: number; movie: MovieDetail }>();

export async function movieDetail(key: string, id: number) {
  const hit = details.get(id);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.movie;
  const movie = await tmdb<
    Movie & {
      imdb_id?: string | null;
      runtime?: number | null;
      genres?: { name: string }[];
      credits?: Credits;
      reviews?: Reviews;
    }
  >(key, `/movie/${id}`, { append_to_response: "credits,reviews" });
  const poster = movie.poster_path?.slice(1) ?? "";
  const detail: MovieDetail = {
    id: movie.id,
    title: movie.title ?? "Untitled",
    year: movie.release_date?.slice(0, 4) || undefined,
    rating: Math.round((movie.vote_average ?? 0) * 10) / 10,
    overview: movie.overview ?? "",
    poster: IMAGE_FILE.test(poster) ? poster : "",
    runtime: movie.runtime || undefined,
    genres: (movie.genres ?? []).map((genre) => genre.name),
    director: movie.credits?.crew
      ?.filter((person) => person.job === "Director")
      .map((person) => person.name)
      .join(", "),
    cast: (movie.credits?.cast ?? []).slice(0, 6).map((person) => person.name),
    imdbId: /^tt\d{7,9}$/.test(movie.imdb_id ?? "")
      ? movie.imdb_id!
      : undefined,
    reviews: (movie.reviews?.results ?? []).slice(0, 10).map((review) => ({
      author: review.author,
      rating: review.author_details?.rating ?? undefined,
      content: review.content.slice(0, 2000),
    })),
  };
  if (details.size >= 500) details.delete(details.keys().next().value!);
  details.set(id, { at: Date.now(), movie: detail });
  return detail;
}

// release-name conventions; the first matching quality wins
const QUALITIES: [string, RegExp][] = [
  ["4K", /\b(2160p|4k|uhd)\b/i],
  ["1080p", /\b1080p\b/i],
  ["720p", /\b720p\b/i],
  ["480p", /\b(480p|576p)\b/i],
];
const FEATURES: [string, RegExp][] = [
  ["video:DV", /\b(dv|dovi|dolby[ .]?vision)\b/i],
  ["video:HDR", /\bhdr(10\+?)?\b/i],
  ["video:HEVC", /\b(hevc|x265|h\.?265)\b/i],
  ["source:WEB-DL", /\bweb-?(dl|rip)\b/i],
  ["source:BluRay", /\b(blu-?ray|bd-?(rip|remux)|br-?rip)\b/i],
  ["source:DVDRip", /\bdvd/i],
];
// addons mark audio languages with country flags
const LANGUAGES: Record<string, string> = {
  gb: "English",
  us: "English",
  jp: "Japanese",
  ru: "Russian",
  it: "Italian",
  br: "Portuguese",
  pt: "Portuguese",
  es: "Spanish",
  mx: "Latino",
  kr: "Korean",
  cn: "Chinese",
  tw: "Chinese",
  fr: "French",
  de: "German",
  nl: "Dutch",
  pl: "Polish",
  cz: "Czech",
  hu: "Hungarian",
  bg: "Bulgarian",
  hr: "Croatian",
  ua: "Ukrainian",
  dk: "Danish",
  se: "Swedish",
  no: "Norwegian",
  fi: "Finnish",
  tr: "Turkish",
  sa: "Arabic",
  il: "Hebrew",
  id: "Indonesian",
  my: "Malay",
  th: "Thai",
  in: "Hindi",
  vn: "Vietnamese",
  gr: "Greek",
  ro: "Romanian",
  rs: "Serbian",
  sk: "Slovak",
  ir: "Persian",
  lt: "Lithuanian",
  lv: "Latvian",
  ee: "Estonian",
  si: "Slovenian",
};
/** "group:label" tags the stream filters are built from */
export function streamTags(name: string, title: string) {
  const text = `${name}\n${title}`;
  const tags = new Set<string>();
  const addon = name.split("\n")[0].trim();
  if (addon) tags.add(`addon:${addon}`);
  const quality = QUALITIES.find(([, pattern]) => pattern.test(text));
  if (quality) tags.add(`quality:${quality[0]}`);
  for (const [tag, pattern] of FEATURES) if (pattern.test(text)) tags.add(tag);
  for (const [flag] of text.matchAll(/\p{RI}\p{RI}/gu)) {
    const code = String.fromCharCode(
      ...[...flag].map((c) => c.codePointAt(0)! - 0x1f1e6 + 97),
    );
    tags.add(`lang:${LANGUAGES[code] ?? code.toUpperCase()}`);
  }
  return [...tags];
}

const UNITS: Record<string, number> = { KB: 1, MB: 2, GB: 3, TB: 4 };
/** seeds and size from Torrentio-style "👤 61 💾 2.4 GB" lines */
export function streamNumbers(title: string) {
  const seeds = /👤\s*(\d+)/u.exec(title);
  const size = /💾\s*([\d.]+)\s*([KMGT]B)/iu.exec(title);
  return {
    seeds: seeds ? Number(seeds[1]) : undefined,
    bytes: size
      ? Math.round(Number(size[1]) * 1000 ** UNITS[size[2].toUpperCase()])
      : undefined,
  };
}

/** Stremio addon stream lists, kept to torrents (an infohash, not a URL). */
export function torrentStreams(body: unknown): MovieStream[] {
  const streams = (body as { streams?: unknown })?.streams;
  if (!Array.isArray(streams)) return [];
  return streams.flatMap((stream): MovieStream[] => {
    const { infoHash, name, title, description } = stream ?? {};
    if (typeof infoHash !== "string" || !/^[a-f\d]{40}$/i.test(infoHash))
      return [];
    const text = typeof title === "string" ? title : description;
    const label = typeof name === "string" ? name.slice(0, 120) : "";
    const release = typeof text === "string" ? text.slice(0, 500) : "";
    return [
      {
        infoHash: infoHash.toLowerCase(),
        name: label,
        title: release,
        tags: streamTags(label, release),
        ...streamNumbers(release),
      },
    ];
  });
}

// addons are operator-configured (STREAM_ADDONS); the browser never picks
// where the server fetches
export async function streams(addons: string[], imdbId: string) {
  const lists = await Promise.all(
    addons.map(async (addon) => {
      const base = addon.replace(/\/(manifest\.json)?$/, "");
      const response = await fetch(`${base}/stream/movie/${imdbId}.json`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      if (!response?.ok) return [];
      return torrentStreams(
        await boundedJson<unknown>(response, 2_000_000).catch(() => null),
      );
    }),
  );
  const seen = new Set<string>();
  return lists
    .flat()
    .filter((stream) => !seen.has(stream.infoHash) && seen.add(stream.infoHash))
    .slice(0, 500);
}

export async function tmdbImage(
  size: (typeof IMAGE_SIZES)[number],
  file: string,
) {
  const image = await fetch(`https://image.tmdb.org/t/p/${size}/${file}`, {
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  const type = image?.headers.get("content-type") ?? "";
  if (!image?.ok || !/^image\/(jpeg|png)$/.test(type))
    throw new AppError(502, "TMDB_IMAGE", "Movie image unavailable.");
  const body = Buffer.from(await image.arrayBuffer());
  if (body.length > IMAGE_BYTES)
    throw new AppError(502, "TMDB_IMAGE", "Movie image is too large.");
  return { type, body };
}
