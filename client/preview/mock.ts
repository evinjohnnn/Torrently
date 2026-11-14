// Answers the app's /api requests inside the page so the real interface can
// be previewed without a server. The titles are Blender Foundation open
// movies, freely shareable under Creative Commons.
import type { Health, LibraryEntry, Resource, Session, Storage } from "../api";
// a 20-second test pattern with a tone, generated with ffmpeg, so Play has
// something real to stream in the preview
import sampleVideo from "./sample.mp4?url";
import sampleZip from "./sample.zip?url";

const GB = 1e9,
  MB = 1e6;
const day = (n: number) => new Date(Date.now() - n * 864e5).toISOString();

// fifteen Blender Studio open movies, each with English subtitles: 30 files
const collection: Array<[string, number]> = [
  ["Elephants.Dream.2006", 815],
  ["Big.Buck.Bunny.2008", 263],
  ["Sintel.2010", 1180],
  ["Tears.of.Steel.2012", 568],
  ["Caminandes.Llama.Drama.2013", 92],
  ["Caminandes.Gran.Dillama.2013", 118],
  ["Cosmos.Laundromat.2015", 1420],
  ["Glass.Half.2015", 164],
  ["Caminandes.Llamigos.2016", 141],
  ["Agent.327.2017", 410],
  ["The.Daily.Dweebs.2017", 96],
  ["Hero.2018", 238],
  ["Spring.2019", 512],
  ["Coffee.Run.2020", 187],
  ["Sprite.Fright.2021", 1030],
];
const resources: Resource[] = [
  {
    id: "08ada5a7a6183aae1e09d831df6748d566095a10",
    name: "Sintel (2010)",
    size: 1.27 * GB,
    files: [
      {
        id: "1",
        path: "Sintel/Sintel.2010.1080p.mkv",
        name: "Sintel.2010.1080p.mkv",
        size: 1.18 * GB,
        kind: "video",
      },
      {
        id: "2",
        path: "Sintel/Sintel.2010.Soundtrack.flac",
        name: "Sintel.2010.Soundtrack.flac",
        size: 62 * MB,
        kind: "audio",
      },
      {
        id: "3",
        path: "Sintel/Subtitles/sintel_en.srt",
        name: "sintel_en.srt",
        size: 1.6e3,
        kind: "subtitle",
      },
      {
        id: "4",
        path: "Sintel/Subtitles/sintel_de.srt",
        name: "sintel_de.srt",
        size: 1.7e3,
        kind: "subtitle",
      },
      {
        id: "5",
        path: "Sintel/Extras/Making.of.Sintel.mp4",
        name: "Making.of.Sintel.mp4",
        size: 24 * MB,
        kind: "video",
      },
      {
        id: "6",
        path: "Sintel/poster.jpg",
        name: "poster.jpg",
        size: 2.1 * MB,
        kind: "file",
      },
    ],
  },
  {
    id: "dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c",
    name: "Big Buck Bunny (2008)",
    size: 276 * MB,
    files: [
      {
        id: "1",
        path: "Big.Buck.Bunny.mp4",
        name: "Big.Buck.Bunny.mp4",
        size: 263 * MB,
        kind: "video",
      },
      {
        id: "2",
        path: "Big.Buck.Bunny.en.srt",
        name: "Big.Buck.Bunny.en.srt",
        size: 1.1e3,
        kind: "subtitle",
      },
      {
        id: "3",
        path: "poster.jpg",
        name: "poster.jpg",
        size: 13 * MB,
        kind: "file",
      },
    ],
  },
  {
    id: "209c8226b299b308beaf2b9cd3fb49212dbd13ec",
    name: "Tears of Steel (2012)",
    size: 571 * MB,
    files: [
      {
        id: "1",
        path: "Tears.of.Steel.2012.1080p.mov",
        name: "Tears.of.Steel.2012.1080p.mov",
        size: 568 * MB,
        kind: "video",
      },
      {
        id: "2",
        path: "Tears.of.Steel.en.srt",
        name: "Tears.of.Steel.en.srt",
        size: 3.4e3,
        kind: "subtitle",
      },
    ],
  },
  {
    id: "5c3f1e0b8a7d4e2f9b6a1c0d3e5f7a9b2c4d6e8f",
    name: "Blender Studio Open Movies",
    size: collection.reduce((sum, [, mb]) => sum + mb * MB, 0),
    files: collection.flatMap(([title, mb], i) => [
      {
        id: `${i * 2 + 1}`,
        path: `Blender.Studio.Open.Movies/${title}.1080p.mkv`,
        name: `${title}.1080p.mkv`,
        size: mb * MB,
        kind: "video" as const,
      },
      {
        id: `${i * 2 + 2}`,
        path: `Blender.Studio.Open.Movies/${title}.en.srt`,
        name: `${title}.en.srt`,
        size: 2.4e3,
        kind: "subtitle" as const,
      },
    ]),
  },
];

const known = ["Big.Buck.Bunny.2008", "Sintel.2010", "Tears.of.Steel.2012"];
const title = (dotted: string) =>
  dotted.replace(/\.(\d{4})$/, " ($1)").replace(/\./g, " ");
const hash = (n: number) => n.toString(16).padStart(40, "a");
const films = [
  ...collection.filter(([name]) => !known.includes(name)),
  ["Charge.2022", 640],
  ["Wing.It.2023", 210],
] as Array<[string, number]>;
resources.push(
  ...films.map(([name, mb], i) => ({
    id: hash(1000 + i),
    name: title(name),
    size: mb * MB + 2.4e3,
    files: [
      {
        id: "1",
        path: `${name}.1080p.mkv`,
        name: `${name}.1080p.mkv`,
        size: mb * MB,
        kind: "video" as const,
      },
      {
        id: "2",
        path: `${name}.en.srt`,
        name: `${name}.en.srt`,
        size: 2.4e3,
        kind: "subtitle" as const,
      },
    ],
  })),
  ...films.slice(0, 12).map(([name], i) => ({
    id: hash(2000 + i),
    name: `${title(name)} Soundtrack`,
    size: 8 * 38 * MB,
    files: Array.from({ length: 8 }, (_, t) => ({
      id: `${t + 1}`,
      path: `${name}.OST/${String(t + 1).padStart(2, "0")}.flac`,
      name: `${String(t + 1).padStart(2, "0")}.flac`,
      size: 38 * MB,
      kind: "audio" as const,
    })),
  })),
);

let signedIn = new URLSearchParams(location.search).get("signedout") !== "1";
const session: Session = {
  user: { id: "u1", email: "you@torrently.local", admin: true },
  csrfToken: "preview",
};
let library: LibraryEntry[] = [
  {
    id: "l1",
    resourceId: resources[0].id,
    name: resources[0].name,
    favorite: true,
    updatedAt: day(1),
    progress: { fileId: "1", position: 2712, duration: 888 * 4 },
  },
  {
    id: "l2",
    resourceId: resources[1].id,
    name: resources[1].name,
    favorite: false,
    updatedAt: day(4),
    progress: null,
  },
  {
    id: "l3",
    resourceId: resources[2].id,
    name: resources[2].name,
    favorite: false,
    updatedAt: day(9),
    progress: { fileId: "1", position: 402, duration: 734 },
  },
  {
    id: "l4",
    resourceId: resources[3].id,
    name: resources[3].name,
    favorite: true,
    updatedAt: day(12),
    progress: null,
  },
  ...resources.slice(4).map((item, i) => ({
    id: `l${i + 5}`,
    resourceId: item.id,
    name: item.name,
    favorite: i % 4 === 0,
    updatedAt: day(13 + i),
    progress: null,
  })),
];
// A pasted magnet resolves the way the real server would, after a few
// seconds: the same hash opens the same torrent, and its name comes from the
// link's dn= when there is one.
function resolveMagnet(magnet: string): Resource | null {
  let params: URLSearchParams;
  try {
    params = new URL(magnet).searchParams;
  } catch {
    return null;
  }
  const hash = /btih:([a-z0-9]+)/i
    .exec(params.get("xt") ?? "")?.[1]
    ?.toLowerCase();
  if (!hash) return null;
  const known = resources.find((item) => item.id === hash);
  if (known) return known;
  const name = params.get("dn")?.trim() || `Torrent ${hash.slice(0, 8)}`;
  const files: Resource["files"] = [
    {
      id: "1",
      path: `${name}/${name}.1080p.mkv`,
      name: `${name}.1080p.mkv`,
      size: 1.42 * GB,
      kind: "video",
    },
    {
      id: "2",
      path: `${name}/${name}.en.srt`,
      name: `${name}.en.srt`,
      size: 41e3,
      kind: "subtitle",
    },
    {
      id: "3",
      path: `${name}/Sample/${name}.sample.mkv`,
      name: `${name}.sample.mkv`,
      size: 38 * MB,
      kind: "video",
    },
    {
      id: "4",
      path: `${name}/README.txt`,
      name: "README.txt",
      size: 2e3,
      kind: "file",
    },
  ];
  const resource = {
    id: hash,
    name,
    size: files.reduce((sum, f) => sum + f.size, 0),
    files,
  };
  resources.push(resource);
  return resource;
}

const recent = resources.map((item, i) => ({
  id: item.id,
  name: item.name,
  openedAt: day(i * 2 + 1),
}));
const health: Health = { status: "ok", upstream: "ok", database: "ok" };
const storage: Storage = {
  total: 2 * 1e12,
  free: 1.38 * 1e12,
  cacheBytes: 214 * GB,
  limits: {
    streams: 4,
    downloads: 2,
    transcodes: 1,
    torrents: 20,
    cacheBytes: 300 * GB,
    minFreeBytes: 20 * GB,
  },
  activeStreams: 1,
  activeDownloads: 1,
  activeTranscodes: 0,
};

function reply(status: number, body: unknown, delay = 120) {
  return new Promise<Response>((resolve) =>
    setTimeout(
      () =>
        resolve(
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      delay,
    ),
  );
}
const ok = (data: unknown, delay?: number) => reply(200, { data }, delay);
const fail = (status: number, message: string) =>
  reply(status, { error: { code: "PREVIEW", message } });

async function route(method: string, path: string, body: string | null) {
  const json = body ? JSON.parse(body) : {};
  if (path === "/api/session")
    return signedIn ? ok(session) : fail(401, "Sign in to continue.");
  if (path === "/api/login") {
    signedIn = true;
    return ok(session, 500);
  }
  if (path === "/api/logout") {
    signedIn = false;
    return ok({});
  }
  if (path === "/api/health") return ok(health);
  if (path === "/api/admin/storage") return ok(storage);
  if (path === "/api/recent") return ok(recent);
  if (path === "/api/activity") {
    // a download that loops every few minutes, and a steady stream
    const total = 1.42 * GB,
      rate = 6.2 * MB,
      done = ((Date.now() / 1000) * rate) % total;
    return ok([
      {
        id: "a1",
        kind: "download",
        name: "Cosmos.Laundromat.2015.1080p.mkv",
        torrent: "Cosmos Laundromat (2015)",
        done,
        total,
        rate: rate + Math.sin(Date.now() / 4000) * 0.8 * MB,
        startedAt: day(0),
      },
      {
        id: "a2",
        kind: "stream",
        name: "Sintel.2010.1080p.mkv",
        torrent: "Sintel (2010)",
        done: 412 * MB,
        total: 1.18 * GB,
        rate: 3.1 * MB,
        startedAt: day(0),
      },
    ]);
  }
  if (path === "/api/library" && method === "GET") return ok(library);
  if (path === "/api/library" && method === "POST") {
    if (!library.some((item) => item.resourceId === json.resourceId))
      library = [
        {
          id: `l${Date.now()}`,
          resourceId: json.resourceId,
          name: json.name,
          favorite: !!json.favorite,
          updatedAt: new Date().toISOString(),
          progress: null,
        },
        ...library,
      ];
    return ok({});
  }
  const entry = path.match(/^\/api\/library\/([^/]+)$/);
  if (entry) {
    const id = decodeURIComponent(entry[1]);
    if (method === "DELETE") library = library.filter((item) => item.id !== id);
    else
      library = library.map((item) =>
        item.id === id ? { ...item, ...json } : item,
      );
    return ok({});
  }
  if (path === "/api/torrents" && method === "POST") {
    // an uploaded .torrent arrives as binary; a magnet arrives as JSON
    const resource = json.magnet
      ? resolveMagnet(json.magnet)
      : resolveMagnet(
          `magnet:?xt=urn:btih:${Date.now().toString(16).padStart(40, "0")}&dn=Uploaded torrent`,
        );
    if (!resource)
      return fail(
        422,
        "That magnet link has no torrent hash. Copy the full link and try again.",
      );
    recent.unshift({
      id: resource.id,
      name: resource.name,
      openedAt: new Date().toISOString(),
    });
    return ok(resource, 2800);
  }
  if (/^\/api\/torrents\/[^/]+\/files\/[^/]+\/playback$/.test(path))
    return ok(
      { type: "direct", url: sampleVideo, subtitles: [], audioTracks: [] },
      700,
    );
  if (path.startsWith("/api/playback/")) return ok({});
  const torrent = path.match(/^\/api\/torrents\/([^/]+)$/);
  if (torrent) {
    if (method === "DELETE") return ok({});
    const found = resources.find(
      (item) => item.id === decodeURIComponent(torrent[1]),
    );
    return found ? ok(found, 400) : fail(404, "Torrent not found.");
  }
  if (path === "/api/abuse") return ok({});
  return fail(
    503,
    "Streaming and downloads need a Torrently server; this is a design preview.",
  );
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url,
    location.href,
  );
  if (url.origin !== location.origin || !url.pathname.includes("/api/"))
    return realFetch(input, init);
  const path = url.pathname.slice(url.pathname.indexOf("/api/"));
  return route(
    init?.method ?? "GET",
    path,
    typeof init?.body === "string" ? init.body : null,
  );
};

// Downloads are plain links, not fetches, so they skip the handler above.
// Point them at the sample files instead: the test video for any single
// file, a small archive for "Download ZIP". This covers the app's own
// programmatic downloads and the Retry links on the Downloads page.
document.addEventListener(
  "click",
  (event) => {
    const link = (event.target as Element | null)?.closest?.("a[download]");
    if (!(link instanceof HTMLAnchorElement)) return;
    const path = new URL(link.href, location.href).pathname;
    if (/\/api\/torrents\/[^/]+\/files\/[^/]+\/download$/.test(path))
      link.href = sampleVideo;
    else if (/\/api\/torrents\/[^/]+\/archive$/.test(path))
      link.href = sampleZip;
  },
  true,
);
