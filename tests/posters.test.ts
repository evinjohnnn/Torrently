import test from "node:test";
import assert from "node:assert/strict";
import {
  streamNumbers,
  streamTags,
  torrentStreams,
} from "../server/posters.js";
import { configuration } from "../server/config.js";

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
