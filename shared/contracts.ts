export interface TorrentFile {
  id: string;
  path: string;
  name: string;
  size: number;
  kind: "video" | "audio" | "subtitle" | "file";
  mimeType?: string;
}
export interface Torrent {
  id: string;
  name: string;
  size: number;
  files: TorrentFile[];
}
export interface Progress {
  fileId: string;
  position: number;
  duration: number;
}
export interface LibraryItem {
  id: string;
  resourceId: string;
  name: string;
  favorite: boolean;
  updatedAt: string;
  progress: Progress | null;
}
export interface User {
  id: string;
  email: string;
  admin: boolean;
}
export interface Playback {
  session?: boolean;
  duration?: number;
  url: string;
  type: "hls" | "direct";
  subtitles: { url: string; label: string; language: string }[];
  audioTracks: { id: string; name: string }[];
}
export type Response<T> =
  { data: T } | { error: { code: string; message: string } };
/** A TMDB movie on the open page (GET /api/discover/:list). */
export interface DiscoverItem {
  id: number;
  title: string;
  year?: string;
  /** YYYY-MM-DD; later than today means the movie is not out yet */
  released?: string;
  rating: number;
  overview: string;
  /** image file names for GET /api/image/:size/:file */
  poster: string;
  backdrop?: string;
}
/** GET /api/movie/:id — a DiscoverItem plus credits and reviews. */
export interface MovieDetail extends Omit<DiscoverItem, "backdrop"> {
  runtime?: number;
  genres: string[];
  director?: string;
  /** photo is an image file name, like poster */
  cast: { name: string; role?: string; photo?: string }[];
  imdbId?: string;
  /** a YouTube video id */
  trailer?: string;
  /** the title treatment as a transparent PNG image file name */
  logo?: string;
  /** the US rating, e.g. PG-13 */
  certification?: string;
  reviews: { author: string; rating?: number; content: string }[];
}
/** a torrent an addon or indexer found; GET /api/streams/:imdbId sends the
 * indexers' ones, the browser asks the user's addons itself */
export interface MovieStream {
  infoHash: string;
  name: string;
  title: string;
  /** "group:label", e.g. quality:1080p, video:HEVC, lang:French */
  tags: string[];
  seeds?: number;
  bytes?: number;
}
/** GET /api/admin/sources — the admin's Torznab indexers, in order. */
export interface StreamSource {
  id: string;
  url: string;
  name: string;
  /** the API key itself never leaves the server */
  hasKey: boolean;
  enabled: boolean;
}
export interface StreamSources {
  sources: StreamSource[];
}
/** GET /api/addons — the user's own Stremio addons, in order. */
export interface UserAddon {
  id: string;
  /** the manifest address, …/manifest.json */
  url: string;
  name: string;
  enabled: boolean;
}
/** GET /api/admin/bans — torrents an admin removed after a report. */
export interface BannedTorrent {
  /** the infohash */
  id: string;
  name: string | null;
  reason: string;
  createdAt: string;
  bannedBy: string | null;
}
/** GET /api/admin/reports — what users reported, newest first. */
export interface AbuseReport {
  id: string;
  resourceId: string | null;
  name: string | null;
  reason: string;
  createdAt: string;
  banned: boolean;
}
