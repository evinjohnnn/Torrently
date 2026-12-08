// Stream lists as Stremio addons send them. Shared: the browser fetches the
// user's own addons, the server reads the admin's Torznab indexers, and both
// tag releases the same way for the filters.
import { LANGUAGES } from "./languages.js";
import type { MovieStream } from "./contracts.js";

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
/** seeds and size from the common "👤 61 💾 2.4 GB" addon lines */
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

/** an addon's address without "/manifest.json", the base its routes hang off */
export const addonBase = (url: string) =>
  url.replace(/\/(manifest\.json)?$/, "");
