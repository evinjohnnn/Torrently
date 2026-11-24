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
  cast: string[];
  imdbId?: string;
  reviews: { author: string; rating?: number; content: string }[];
}
/** GET /api/streams/:imdbId — torrents found by the configured addons. */
export interface MovieStream {
  infoHash: string;
  name: string;
  title: string;
  /** "group:label", e.g. quality:1080p, video:HEVC, lang:French */
  tags: string[];
  seeds?: number;
  bytes?: number;
}
