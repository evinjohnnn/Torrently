import { AppError } from "./errors.js";
import { boundedJson } from "./http.js";
import type { DiscoverItem } from "../shared/contracts.js";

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

export async function discover(key: string, list: ListName) {
  const hit = cache.get(list);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.items;
  const url = new URL(`https://api.themoviedb.org/3${lists[list]}`);
  url.searchParams.set("language", "en-US");
  // v4 read tokens are JWTs and go in a header; v3 keys go in the query
  const headers: Record<string, string> = { Accept: "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set("api_key", key);
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!response?.ok)
    throw new AppError(502, "TMDB", "Movie recommendations are unavailable.");
  const { results = [] } = await boundedJson<{ results?: Movie[] }>(response);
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
