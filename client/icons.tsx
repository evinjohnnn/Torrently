import type { CSSProperties } from "react";
export type IconName =
  | "plus"
  | "library"
  | "star"
  | "download"
  | "settings"
  | "arrow"
  | "file"
  | "magnet"
  | "video"
  | "audio"
  | "folder"
  | "close"
  | "search"
  | "check"
  | "logout"
  | "upload"
  | "play"
  | "chevron"
  | "back"
  | "refresh"
  | "bookmark"
  | "info"
  | "swap"
  | "muted"
  | "sound"
  | "pause"
  | "rewind"
  | "forward"
  | "captions"
  | "expand"
  | "shrink"
  | "pip"
  | "home";
const paths: Record<IconName, string> = {
  plus: "M12 5v14M5 12h14",
  library: "M5 4v16M10 4v16M15 5l4 14",
  star: "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z",
  download: "M12 3v12m-5-5 5 5 5-5M5 17v4h14v-4",
  // eight even teeth: reads as a gear even at 19px
  settings:
    "M9.59 5 10.33 2.55 13.67 2.55 14.41 5 15.24 5.35 17.51 4.14 19.86 6.49 18.65 8.76 19 9.59 21.45 10.33 21.45 13.67 19 14.41 18.65 15.24 19.86 17.51 17.51 19.86 15.24 18.65 14.41 19 13.67 21.45 10.33 21.45 9.59 19 8.76 18.65 6.49 19.86 4.14 17.51 5.35 15.24 5 14.41 2.55 13.67 2.55 10.33 5 9.59 5.35 8.76 4.14 6.49 6.49 4.14 8.76 5.35ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  file: "M14 3H5v18h14V8Zm0 0v5h5M8 13h8m-8 4h5",
  magnet:
    "M5 3.5v8a7 7 0 0 0 14 0v-8h-4.5v8a2.5 2.5 0 0 1-5 0v-8ZM5 8h4.5M14.5 8H19",
  video: "M3 5h18v14H3ZM3 9h18M7 5v4m10-4v4m-6 3 4 2-4 2Z",
  audio:
    "M9 17V5l10-2v12M9 8l10-2M9 17c0 3-6 4-6 1s6-4 6-1Zm10-2c0 3-6 4-6 1s6-4 6-1Z",
  folder: "M3 6h7l2 3h9v11H3Z",
  close: "m6 6 12 12M6 18 18 6",
  info: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM12 16v-5M12 8h.01",
  search: "M10.5 3a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15M16 16l5 5",
  check: "m5 12 4 4L19 6",
  logout: "M9 3H4v18h5m5-15 6 6-6 6M8 12h12",
  upload: "M12 17V3m-5 5 5-5 5 5M4 16v5h16v-5",
  play: "m8 4 12 8-12 8Z",
  chevron: "m9 6 6 6-6 6",
  back: "M20 12H4m6-6-6 6 6 6",
  refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7",
  // Instagram's save: a ribbon with a notch, filled once saved
  bookmark: "M19 21l-7-5-7 5V4.5A1.5 1.5 0 0 1 6.5 3h11A1.5 1.5 0 0 1 19 4.5Z",
  swap: "M4 7h13m0 0-3.5-3.5M17 7l-3.5 3.5M20 17H7m0 0 3.5-3.5M7 17l3.5 3.5",
  muted: "M11 5 6 9H3v6h3l5 4ZM16 9l5 6m0-6-5 6",
  sound: "M11 5 6 9H3v6h3l5 4ZM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13",
  pause: "M8 5v14M16 5v14",
  // ten seconds back and on: a circling arrow, the way players draw a skip
  rewind: "M4 12a8 8 0 1 0 2.3-5.6M4 4v5h5",
  forward: "M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5",
  captions: "M3 6h18v12H3ZM10.5 10.5a2 2 0 1 0 0 3M17 10.5a2 2 0 1 0 0 3",
  expand: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  shrink: "M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5",
  pip: "M3 5h18v14H3ZM12 12h7v5h-7Z",
  home: "M3.5 10.5 12 3.5l8.5 7V20.5h-5.5v-6h-6v6H3.5Z",
};
export function Icon({
  name,
  size = 20,
  style,
}: {
  name: IconName;
  size?: number;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={style}
    >
      <path d={paths[name]} />
    </svg>
  );
}
