// a release name read as a film: shared so the server matches with it and
// the client shows the same title where no film matched
// where a release name stops being the title: the year, or the first
// resolution, source or codec token
const RELEASE_STOP =
  /(?:^|\s)(?:(?:19|20)\d{2}|2160p|1080p|720p|576p|480p|4k|uhd|blu-?ray|bdrip|brrip|web-?dl|web-?rip|hdrip|dvdrip|hdtv|x264|x265|h\.?264|h\.?265|hevc|remux)(?=\s|$)/i;
const SITE_STAMP =
  /^\s*(?:www\.[\w-]+(?:\.[\w-]+)*|[\w-]+\.(?:com|net|org|co|io|to|me|cc|ws|in|info|biz|xyz|company|club|site|online|live|tv|link|mx|bz|gg|ag|nz|lol|pro|top|vip|one))\s+-\s+/i;
/** "The.Odyssey.2026.1080p.BluRay-GRP" → { title: "The Odyssey", year: 2026 } */
export function parseRelease(name: string) {
  const flat = name
    // a leading "www.site.tld - " stamp from where it was posted
    .replace(SITE_STAMP, "")
    // [YTS.MX] tags; a (2026) year survives as plain text first
    .replace(/\((\d{4})\)/g, " $1 ")
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    // a trailing video extension, then dots and underscores as spaces
    .replace(/\.(mkv|mp4|m4v|avi|mov|wmv|webm|ts)$/i, "")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // a title can itself be a year ("1917"), so a stop at the very start
  // doesn't count
  const stop = [...flat.matchAll(new RegExp(RELEASE_STOP, "gi"))].find(
    (match) => match.index > 0,
  );
  const title = (stop ? flat.slice(0, stop.index) : flat)
    .replace(/\s+-\s*[\w]+$/, "")
    .replace(/[\s-]+$/, "")
    .trim();
  const year = /(?:^|\s)((?:19|20)\d{2})(?=\s|$)/.exec(flat.slice(title.length));
  return { title, year: year ? Number(year[1]) : undefined };
}
