// the slice of webtorrent's untyped API the engine uses
declare module "webtorrent" {
  import type { EventEmitter } from "node:events";
  export interface TorrentFile {
    name: string;
    path: string;
    length: number;
    type: string;
    createReadStream(opts?: {
      start?: number;
      end?: number;
    }): NodeJS.ReadableStream & AsyncIterable<Uint8Array> & { destroy(): void };
  }
  export interface Torrent extends EventEmitter {
    infoHash: string;
    name: string;
    length: number;
    files: TorrentFile[];
    torrentFile: Uint8Array;
    destroy(opts?: { destroyStore?: boolean }): void;
  }
  export default class WebTorrent extends EventEmitter {
    torrents: Torrent[];
    add(
      id: string | Uint8Array,
      opts?: {
        path?: string;
        announce?: string[];
        deselect?: boolean;
        destroyStoreOnDestroy?: boolean;
      },
    ): Torrent;
    seed(
      input: Uint8Array,
      opts: { name: string; announce?: string[] },
      onseed: (torrent: Torrent) => void,
    ): Torrent;
    destroy(cb?: (err?: Error) => void): void;
  }
}
