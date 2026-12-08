import test from "node:test";
import assert from "node:assert/strict";
import {
  streamNumbers,
  parseRelease,
  streamTags,
  toDetail,
  toItems,
  torrentStreams,
  torznabStreams,
} from "../server/posters.js";
import { configuration } from "../server/config.js";

test("lists keep only films already out", () => {
  const film = (id: number, release_date?: string) => ({
    id,
    title: `Film ${id}`,
    poster_path: "/poster.jpg",
    release_date,
  });
  const out = toItems([
    film(1, "2001-04-01"),
    film(2, new Date().toISOString().slice(0, 10)),
    film(3, "2999-12-31"),
    film(4),
  ]);
  assert.deepEqual(
    out.map((item) => item.id),
    [1, 2],
  );
});

test("addon streams keep only torrents with a valid infohash", () => {
  const hash = "A".repeat(40);
  assert.deepEqual(
    torrentStreams({
      streams: [
        {
          name: "Addon\n1080p",
          title: "Movie.2026.1080p\n👤 12",
          infoHash: hash,
        },
        { name: "Direct", url: "https://example.test/movie.mp4" },
        { infoHash: "not-a-hash" },
        null,
      ],
    }),
    [
      {
        infoHash: "a".repeat(40),
        name: "Addon\n1080p",
        title: "Movie.2026.1080p\n👤 12",
        tags: ["addon:Addon", "quality:1080p"],
        seeds: 12,
        bytes: undefined,
      },
    ],
  );
  assert.deepEqual(torrentStreams({ streams: "nope" }), []);
  assert.deepEqual(torrentStreams(null), []);
});

test("STREAM_ADDONS keeps commas inside an addon URL", () => {
  const { STREAM_ADDONS } = configuration({
    ADMIN_PASSWORD: "x".repeat(12),
    SESSION_SECRET: "x".repeat(32),
    STREAM_ADDONS:
      "https://torrentio.strem.fun/qualityfilter=scr,cam,unknown/manifest.json, https://b.test/manifest.json",
  });
  assert.deepEqual(STREAM_ADDONS, [
    "https://torrentio.strem.fun/qualityfilter=scr,cam,unknown/manifest.json",
    "https://b.test/manifest.json",
  ]);
});

test("stream tags come from the addon's release text", () => {
  assert.deepEqual(
    streamTags(
      "Torrentio\n4k DV | HDR",
      "Movie.2160p.UHD.Blu-Ray.DV.HEVC.HDR\n👤 13 ⚙️ 1337x\n🇬🇧 / 🇷🇺",
    ),
    [
      "addon:Torrentio",
      "quality:4K",
      "video:DV",
      "video:HDR",
      "video:HEVC",
      "source:BluRay",
      "lang:English",
      "lang:Russian",
    ],
  );
  // DS4K is a 1080p encode, HDRip is not HDR, DVDRip is not Dolby Vision
  assert.deepEqual(
    streamTags("Torrentio\n1080p", "Movie (1080p DS4K HDRip x265) DVDRip"),
    ["addon:Torrentio", "quality:1080p", "video:HEVC", "source:DVDRip"],
  );
  // channels from the release name, not from the size on the stats line
  assert.deepEqual(
    streamTags(
      "Torrentio\n1080p",
      "Movie 1080p WEB-DL DDP5 1 H 264\n💾 5.1 GB",
    ),
    [
      "addon:Torrentio",
      "quality:1080p",
      "video:H.264",
      "audio:5.1",
      "source:WEB-DL",
    ],
  );
  assert.deepEqual(streamTags("", "Movie 720p\n👤 4 💾 7.1 GB"), [
    "quality:720p",
  ]);
});

test("seeds and size come from the addon's stats line", () => {
  assert.deepEqual(streamNumbers("Movie.1080p\n👤 61 💾 2.5 GB ⚙️ 1337x"), {
    seeds: 61,
    bytes: 2.5 * 1000 ** 3,
  });
  assert.deepEqual(streamNumbers("Movie\n👤 3 💾 900 MB"), {
    seeds: 3,
    bytes: 900 * 1000 ** 2,
  });
  assert.deepEqual(streamNumbers("Movie.720p"), {
    seeds: undefined,
    bytes: undefined,
  });
});

test("torznab items need an infohash or a magnet and keep seeds and size", () => {
  const hash = "b".repeat(40);
  const xml = `<rss><channel>
    <item><title>Movie.2026.2160p.WEB-DL &amp; more</title><size>2000000000</size>
      <torznab:attr name="seeders" value="42"/><torznab:attr name="infohash" value="${hash.toUpperCase()}"/></item>
    <item><title><![CDATA[Movie 2026 720p]]></title>
      <torznab:attr value="magnet:?xt=urn:btih:${"c".repeat(40)}&amp;dn=x" name="magneturl"/></item>
    <item><title>Only a torrent file</title><enclosure url="https://indexer.test/dl/1.torrent"/></item>
  </channel></rss>`;
  assert.deepEqual(torznabStreams(xml, "Jackett"), [
    {
      infoHash: hash,
      name: "Jackett",
      title: "Movie.2026.2160p.WEB-DL & more",
      tags: ["addon:Jackett", "quality:4K", "source:WEB-DL"],
      seeds: 42,
      bytes: 2000000000,
    },
    {
      infoHash: "c".repeat(40),
      name: "Jackett",
      title: "Movie 2026 720p",
      tags: ["addon:Jackett", "quality:720p"],
      seeds: undefined,
      bytes: undefined,
    },
  ]);
});

test("movie details pick a safe trailer, logo and US rating", () => {
  const detail = toDetail({
    id: 7,
    title: "Whalefall",
    poster_path: "/poster.jpg",
    credits: {
      cast: [
        { name: "Austin Abrams", character: "Jay", profile_path: "/a.jpg" },
      ],
    },
    videos: {
      results: [
        { key: "bad key <x>", site: "YouTube", type: "Trailer" },
        { key: "teaser00001", site: "YouTube", type: "Teaser" },
        { key: "fanmade0001", site: "YouTube", type: "Trailer" },
        {
          key: "official001",
          site: "YouTube",
          type: "Trailer",
          official: true,
          iso_639_1: "en",
        },
      ],
    },
    images: {
      logos: [
        { file_path: "/logo.svg", iso_639_1: "en" },
        { file_path: "/french.png", iso_639_1: "fr" },
        { file_path: "/english.png", iso_639_1: "en" },
      ],
    },
    release_dates: {
      results: [
        { iso_3166_1: "GB", release_dates: [{ certification: "15" }] },
        {
          iso_3166_1: "US",
          release_dates: [{ certification: "" }, { certification: "PG-13" }],
        },
      ],
    },
  });
  assert.equal(detail.trailer, "official001");
  assert.equal(detail.logo, "english.png");
  assert.equal(detail.certification, "PG-13");
  assert.deepEqual(detail.cast, [
    { name: "Austin Abrams", role: "Jay", photo: "a.jpg" },
  ]);
  // nothing usable leaves the fields out rather than guessing
  const bare = toDetail({
    id: 8,
    videos: { results: [{ key: "x", site: "Vimeo", type: "Trailer" }] },
  });
  assert.equal(bare.trailer, undefined);
  assert.equal(bare.logo, undefined);
  assert.equal(bare.certification, undefined);
});

test("release names read as a title and a year", () => {
  const cases: [string, string, number | undefined][] = [
    [
      "The Odyssey (2026) [1080p] [BluRay] [5.1] [YTS.GG - YTS.BZ]",
      "The Odyssey",
      2026,
    ],
    [
      "Spider.Man.Brand.New.Day.2026.1080p.WEBRip.x264-GRP",
      "Spider Man Brand New Day",
      2026,
    ],
    ["Big.Buck.Bunny.2008.1080p.x264", "Big Buck Bunny", 2008],
    ["Sintel", "Sintel", undefined],
    ["1917.2019.1080p.BluRay.x264", "1917", 2019],
    ["Movie.Title.2008", "Movie Title", 2008],
    ["Whalefall 2026 1080p AMZN WEB-DL DDP5.1 H264-GTM.mkv", "Whalefall", 2026],
    [
      "www.5MovieRulz.company - Scene (2026) 1080p Telugu HDRip - HEVC - x265.mkv",
      "Scene",
      2026,
    ],
    ["Mr.Robot - The Movie 2019 720p", "Mr Robot - The Movie", 2019],
  ];
  for (const [name, title, year] of cases)
    assert.deepEqual(parseRelease(name), { title, year }, name);
});
