import { AppError } from "./errors.js";
import { boundedJson, boundedText } from "./http.js";
import { LANGUAGES } from "../shared/languages.js";
import { magnet } from "./validation.js";
import { parseRelease } from "../shared/release.js";
import type {
  DiscoverItem,
  MovieDetail,
  MovieStream,
} from "../shared/contracts.js";

const IMAGE_BYTES = 4_000_000;
const LIST_TTL = 60 * 60 * 1000;
export const IMAGE_FILE = /^[\w-]+\.(jpg|png)$/;
// w185 is the largest cast photo below "original", w500 the logo's
export const IMAGE_SIZES = ["w185", "w342", "w500", "w780", "w1280"] as const;
const genre = (id: number) => ({
  path: "/discover/movie",
  params: {
    with_genres: id,
    sort_by: "popularity.desc",
    "vote_count.gte": 100,
  },
});
export const lists = {
  trending: { path: "/trending/movie/week" },
  // every film, most popular first: the ground a language filter stands on
  all: {
    path: "/discover/movie",
    params: { sort_by: "popularity.desc", "vote_count.gte": 50 },
  },
  popular: { path: "/movie/popular" },
  top_rated: { path: "/movie/top_rated" },
  now_playing: { path: "/movie/now_playing" },
  // TMDB's movie genre ids, from /genre/movie/list
  action: genre(28),
  comedy: genre(35),
  science_fiction: genre(878),
  horror: genre(27),
  animation: genre(16),
  drama: genre(18),
  thriller: genre(53),
  adventure: genre(12),
  fantasy: genre(14),
  crime: genre(80),
  mystery: genre(9648),
  romance: genre(10749),
  family: genre(10751),
  documentary: genre(99),
} satisfies Record<string, { path: string; params?: object }>;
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

// ponytail: in-memory, per-process cache of each list page for an hour
const cache = new Map<string, { at: number; items: DiscoverItem[] }>();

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

// TMDB's list entries as cards; ones without a title or poster are dropped,
// and so is anything not out yet (or with no date at all): no film to find
// torrents for, so it has no place in any list, search or "more like this"
export const toItems = (results: Movie[]) => {
  const today = new Date().toISOString().slice(0, 10);
  return results.flatMap((movie): DiscoverItem[] => {
    const poster = movie.poster_path?.slice(1) ?? "";
    const backdrop = movie.backdrop_path?.slice(1) ?? "";
    if (!movie.title || !IMAGE_FILE.test(poster)) return [];
    if (!movie.release_date || movie.release_date > today) return [];
    return [
      {
        id: movie.id,
        title: movie.title,
        year: movie.release_date?.slice(0, 4) || undefined,
        released: movie.release_date || undefined,
        rating: Math.round((movie.vote_average ?? 0) * 10) / 10,
        overview: movie.overview ?? "",
        poster,
        backdrop: IMAGE_FILE.test(backdrop) ? backdrop : undefined,
      },
    ];
  });
};

/** `lang` is an ISO 639-1 original language; only /discover lists honour it. */
export async function discover(
  key: string,
  list: ListName,
  page = 1,
  lang?: string,
) {
  const slot = `${list}:${page}:${lang ?? ""}`;
  const hit = cache.get(slot);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.items;
  const { path, params } = lists[list] as { path: string; params?: object };
  const { results = [] } = await tmdb<{ results?: Movie[] }>(key, path, {
    ...params,
    page,
    // one language is a far smaller pool, so the vote floor comes down
    ...(lang ? { with_original_language: lang, "vote_count.gte": 20 } : {}),
  });
  const items = toItems(results).slice(0, 20);
  cache.set(slot, { at: Date.now(), items });
  return items;
}

export async function search(
  key: string,
  query: string,
  page = 1,
  year?: number,
) {
  const { results = [] } = await tmdb<{ results?: Movie[] }>(
    key,
    "/search/movie",
    {
      query,
      include_adult: false,
      page,
      ...(year ? { primary_release_year: year } : {}),
    },
  );
  return toItems(results);
}

export { parseRelease };

const matches = new Map<string, { at: number; movie: DiscoverItem | null }>();
/** The film a torrent name is for, or null when nothing fits well enough. */
export async function matchRelease(key: string, name: string) {
  const hit = matches.get(name);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.movie;
  const { title, year } = parseRelease(name);
  let movie: DiscoverItem | null = null;
  if (title.length >= 2) {
    // the year narrows a common title; a year off by a festival run
    // finds nothing, so the plain title is the fallback
    const found =
      (year ? await search(key, title, 1, year) : []).at(0) ??
      (await search(key, title)).find(
        (item) => !year || Math.abs(Number(item.year) - year) <= 1,
      );
    movie = found ?? null;
  }
  if (matches.size >= 500) matches.delete(matches.keys().next().value!);
  matches.set(name, { at: Date.now(), movie });
  return movie;
}

/** TMDB's picks for people who liked this one; its "similar" list when it has none. */
export async function related(key: string, id: number) {
  const slot = `related:${id}`;
  const hit = cache.get(slot);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.items;
  // both at once: waiting on recommendations before asking for similar
  // doubled the wait for films with no recommendations
  const [picks, alike] = await Promise.all(
    ["recommendations", "similar"].map((list) =>
      tmdb<{ results?: Movie[] }>(key, `/movie/${id}/${list}`),
    ),
  );
  const results = picks.results?.length ? picks.results : (alike.results ?? []);
  const items = toItems(results).slice(0, 20);
  cache.set(slot, { at: Date.now(), items });
  return items;
}

interface Credits {
  cast?: { name: string; character?: string; profile_path?: string | null }[];
  crew?: { name: string; job: string }[];
}
interface Reviews {
  results?: {
    author: string;
    content: string;
    author_details?: { rating?: number | null };
  }[];
}
export type TmdbMovie = Movie & {
  imdb_id?: string | null;
  runtime?: number | null;
  genres?: { name: string }[];
  credits?: Credits;
  reviews?: Reviews;
  videos?: {
    results?: {
      key: string;
      site: string;
      type: string;
      official?: boolean;
      iso_639_1?: string;
    }[];
  };
  images?: { logos?: { file_path: string; iso_639_1?: string | null }[] };
  release_dates?: {
    results?: {
      iso_3166_1: string;
      release_dates?: { certification?: string }[];
    }[];
  };
};
// ponytail: same hourly cache, capped by dropping the oldest entry
const details = new Map<number, { at: number; movie: MovieDetail }>();

const imageFile = (path?: string | null) => {
  const file = path?.slice(1) ?? "";
  return IMAGE_FILE.test(file) ? file : undefined;
};
/** TMDB's movie with credits, reviews, videos, images and release dates appended. */
export function toDetail(movie: TmdbMovie): MovieDetail {
  // an official English YouTube trailer first, then any YouTube trailer; the
  // key lands in an iframe src, so it must look like a YouTube id
  const trailers = (movie.videos?.results ?? []).filter(
    (video) =>
      video.site === "YouTube" &&
      video.type === "Trailer" &&
      /^[\w-]{11}$/.test(video.key),
  );
  const trailer =
    trailers.find((video) => video.official && video.iso_639_1 === "en") ??
    trailers[0];
  const logos = movie.images?.logos ?? [];
  const logo = [
    ...logos.filter((image) => image.iso_639_1 === "en"),
    ...logos,
  ].find((image) => imageFile(image.file_path));
  const certification = movie.release_dates?.results
    ?.find((country) => country.iso_3166_1 === "US")
    ?.release_dates?.map((release) => release.certification?.trim() ?? "")
    .find((rating) => /^[\w-]{1,10}$/.test(rating));
  return {
    id: movie.id,
    title: movie.title ?? "Untitled",
    year: movie.release_date?.slice(0, 4) || undefined,
    rating: Math.round((movie.vote_average ?? 0) * 10) / 10,
    overview: movie.overview ?? "",
    poster: imageFile(movie.poster_path) ?? "",
    runtime: movie.runtime || undefined,
    genres: (movie.genres ?? []).map((genre) => genre.name),
    director: movie.credits?.crew
      ?.filter((person) => person.job === "Director")
      .map((person) => person.name)
      .join(", "),
    cast: (movie.credits?.cast ?? []).slice(0, 8).map((person) => ({
      name: person.name,
      role: person.character || undefined,
      photo: imageFile(person.profile_path),
    })),
    imdbId: /^tt\d{7,9}$/.test(movie.imdb_id ?? "")
      ? movie.imdb_id!
      : undefined,
    trailer: trailer?.key,
    logo: logo && imageFile(logo.file_path),
    certification,
    reviews: (movie.reviews?.results ?? []).slice(0, 10).map((review) => ({
      author: review.author,
      rating: review.author_details?.rating ?? undefined,
      content: review.content.slice(0, 2000),
    })),
  };
}

export async function movieDetail(key: string, id: number) {
  const hit = details.get(id);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.movie;
  const detail = toDetail(
    await tmdb<TmdbMovie>(key, `/movie/${id}`, {
      append_to_response: "credits,reviews,videos,images,release_dates",
      // logos in English or with no text; the rest of the response ignores it
      include_image_language: "en,null",
    }),
  );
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
  ["video:H.264", /\b(x264|h[ .]?264|avc)\b/i],
  // channels: "DDP5.1", "5 1", never a "💾 5.1 GB" size
  ["audio:Atmos", /\batmos\b/i],
  ["audio:7.1", /(?<![\d.])7[ .]1(?![\d.]|\s*[KMGT]B)/i],
  ["audio:5.1", /(?<![\d.])5[ .]1(?![\d.]|\s*[KMGT]B)/i],
  ["source:WEB-DL", /\bweb-?(dl|rip)\b/i],
  ["source:BluRay", /\b(blu-?ray|bd-?(rip|remux)|br-?rip)\b/i],
  ["source:DVDRip", /\bdvd/i],
];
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

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const xmlText = (value: string) =>
  value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x?[\da-f]+|\w+);/gi, (whole, code: string) =>
      code[0] === "#"
        ? String.fromCodePoint(
            code[1].toLowerCase() === "x"
              ? parseInt(code.slice(2), 16)
              : Number(code.slice(1)),
          )
        : (XML_ENTITIES[code] ?? whole),
    )
    .trim();
const btih = (magnetUrl: string) => {
  // hex first: 40 hex digits would otherwise pass as 32 base32 ones
  const match = /xt=urn:btih:([a-f\d]{40}|[a-z2-7]{32})(?![a-z\d])/i.exec(
    magnetUrl,
  );
  if (!match) return undefined;
  try {
    return new URL(magnet(`magnet:?xt=urn:btih:${match[1]}`)).searchParams
      .get("xt")!
      .slice(9);
  } catch {
    return undefined;
  }
};
/** Torznab (Jackett, Prowlarr) search results, kept to ones with an infohash. */
export function torznabStreams(xml: string, indexer: string): MovieStream[] {
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].flatMap(
    ([, item]): MovieStream[] => {
      const attrs: Record<string, string> = {};
      for (const [tag] of item.matchAll(/<torznab:attr\b[^>]*>/g)) {
        const name = /\bname="([^"]*)"/.exec(tag)?.[1];
        const value = /\bvalue="([^"]*)"/.exec(tag)?.[1];
        if (name && value !== undefined) attrs[name] = xmlText(value);
      }
      const link = xmlText(/<link>([\s\S]*?)<\/link>/.exec(item)?.[1] ?? "");
      const enclosure = xmlText(
        /<enclosure\b[^>]*\burl="([^"]*)"/.exec(item)?.[1] ?? "",
      );
      // ponytail: results that only offer a .torrent download (no infohash or
      // magnet) are skipped; fetching the .torrent would recover them
      const hash = /^[a-f\d]{40}$/i.test(attrs.infohash ?? "")
        ? attrs.infohash.toLowerCase()
        : (btih(attrs.magneturl ?? "") ?? btih(link) ?? btih(enclosure));
      if (!hash) return [];
      const title = xmlText(
        /<title>([\s\S]*?)<\/title>/.exec(item)?.[1] ?? "",
      ).slice(0, 500);
      const size = Number(
        /<size>(\d+)<\/size>/.exec(item)?.[1] ?? attrs.size ?? NaN,
      );
      const seeds = Number(attrs.seeders ?? NaN);
      return [
        {
          infoHash: hash,
          name: indexer,
          title,
          tags: streamTags(indexer, title),
          seeds: Number.isFinite(seeds) ? seeds : undefined,
          bytes: Number.isFinite(size) && size > 0 ? size : undefined,
        },
      ];
    },
  );
}
const torznabUrl = (
  source: StreamSourceRow,
  params: Record<string, string>,
) => {
  const url = new URL(source.url);
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value);
  if (source.apiKey) url.searchParams.set("apikey", source.apiKey);
  return url;
};
const addonBase = (url: string) => url.replace(/\/(manifest\.json)?$/, "");
export interface StreamSourceRow {
  kind: "addon" | "torznab";
  url: string;
  name: string;
  apiKey: string;
}
/** Checks a new source answers like one and returns the name it goes by. */
export async function probeSource(source: StreamSourceRow) {
  const unreachable = (detail: string) =>
    new AppError(422, "SOURCE_UNREACHABLE", detail);
  if (source.kind === "addon") {
    const response = await fetch(`${addonBase(source.url)}/manifest.json`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    }).catch(() => null);
    if (!response?.ok)
      throw unreachable("That address didn't return an addon manifest.");
    const manifest = await boundedJson<{
      name?: unknown;
      types?: unknown;
      resources?: unknown;
    }>(response).catch(() => null);
    const resources = Array.isArray(manifest?.resources)
      ? manifest.resources
      : [];
    const stream = resources.find(
      (r) => (typeof r === "string" ? r : r?.name) === "stream",
    );
    const types = [
      ...(Array.isArray(manifest?.types) ? manifest.types : []),
      ...(Array.isArray(stream?.types) ? stream.types : []),
    ];
    if (!stream || !types.includes("movie"))
      throw unreachable("That addon doesn't provide movie streams.");
    return typeof manifest?.name === "string" && manifest.name.trim()
      ? manifest.name.trim().slice(0, 80)
      : new URL(source.url).hostname;
  }
  const response = await fetch(torznabUrl(source, { t: "caps" }), {
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  const caps = response?.ok
    ? await boundedText(response, 500_000).catch(() => "")
    : "";
  if (/<error\b/.test(caps))
    throw unreachable(
      xmlText(/\bdescription="([^"]*)"/.exec(caps)?.[1] ?? "") ||
        "The indexer refused the request. Check the API key.",
    );
  if (!/<caps\b/.test(caps))
    throw unreachable("That address didn't answer like a Torznab feed.");
  const title = /<server\b[^>]*\btitle="([^"]*)"/.exec(caps)?.[1];
  return (title && xmlText(title).slice(0, 80)) || new URL(source.url).hostname;
}

// sources come from the admin's settings and STREAM_ADDONS; the browser
// never picks where the server fetches
export async function streams(sources: StreamSourceRow[], imdbId: string) {
  const lists = await Promise.all(
    sources.map(async (source) => {
      if (source.kind === "torznab") {
        // the Torznab spec gives the IMDb id without its "tt"
        const response = await fetch(
          torznabUrl(source, { t: "movie", imdbid: imdbId.slice(2) }),
          { signal: AbortSignal.timeout(15000) },
        ).catch(() => null);
        if (!response?.ok) return [];
        return torznabStreams(
          await boundedText(response, 4_000_000).catch(() => ""),
          source.name,
        );
      }
      const response = await fetch(
        `${addonBase(source.url)}/stream/movie/${imdbId}.json`,
        {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(10000),
        },
      ).catch(() => null);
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
