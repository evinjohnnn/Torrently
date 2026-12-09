import {
  StrictMode,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  api,
  ApiError,
  bytes,
  fileUrl,
  setSession,
  type Health,
  type DiscoverItem,
  type LibraryEntry,
  type MovieDetail,
  type MovieStream,
  type Progress,
  type Resource,
  type Session,
  type Storage,
  type TorrentFile,
} from "./api";
import { Icon, type IconName } from "./icons";
import { AppBackdrop } from "./AppBackdrop";
import { LiquidGlass } from "./LiquidGlass";
import { gel } from "./gel";
import "./glass";
import type {
  AbuseReport,
  BannedTorrent,
  StreamSources,
  UserAddon,
} from "../shared/contracts";
import {
  AddonWizard,
  findStreams,
  readAddon,
  setAddons,
  useAddons,
} from "./addons";
import { LANGUAGES } from "../shared/languages";
import { parseRelease } from "../shared/release";
const Player = lazy(() =>
  import("./Player").then((module) => ({ default: module.Player })),
);
import "@fontsource/doto/latin-900.css";
import "@fontsource/space-grotesk/latin-400.css";
import "@fontsource/space-grotesk/latin-500.css";
import "@fontsource/space-grotesk/latin-600.css";
import "@fontsource/space-grotesk/latin-700.css";
import "@fontsource/space-mono/latin-400.css";
import "@fontsource/space-mono/latin-700.css";
import "./style.css";

type Page =
  | "open"
  | "library"
  | "favorites"
  | "settings"
  | "resource"
  | "movie"
  | "streams";
const sections: Array<{ id: Page; label: string; icon: IconName }> = [
  { id: "open", label: "Home", icon: "home" },
  { id: "streams", label: "Streams", icon: "play" },
  { id: "library", label: "Library", icon: "library" },
  { id: "favorites", label: "Watch list", icon: "bookmark" },
];
const settingsSection: (typeof sections)[number] = {
  id: "settings",
  label: "Settings",
  icon: "settings",
};
// the address bar mirrors the page; the movie or torrent it shows rides in
// history.state, so reload and back/forward bring it back without refetching.
// ponytail: a pasted /movie/… link (no state) lands on the home page;
// rebuild it from /api/movie/:id and /api/streams/:imdbId if links get shared
interface Route {
  page: Page;
  watching?: Watching;
  resource?: Resource;
}
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
function pathOf({ page, watching, resource }: Route) {
  // a pasted link's page is named by its torrent, a picked stream's by its film
  if (page === "movie" && watching?.resource)
    return `/torrent/${encodeURIComponent(watching.resource.id)}`;
  if (page === "movie" && watching?.movie)
    return `/movie/${watching.movie.id}-${slug(watching.movie.title)}`;
  if (page === "resource" && resource)
    return `/torrent/${encodeURIComponent(resource.id)}`;
  return page === "open" ? "/" : `/${page}`;
}
function currentRoute(): Route {
  const saved = history.state as Route | null;
  // Downloads moved into Streams: an old link or history entry lands there
  if (
    (saved?.page as string) === "downloads" ||
    location.pathname === "/downloads"
  )
    return { page: "streams" };
  if (
    saved?.page &&
    (saved.page !== "movie" || saved.watching) &&
    (saved.page !== "resource" || saved.resource)
  )
    return saved;
  const name = location.pathname.slice(1);
  return {
    page:
      [...sections, settingsSection].find((item) => item.id === name)?.id ??
      "open",
  };
}
const limitLabels: Record<string, string> = {
  streams: "Stream limit",
  downloads: "Download limit",
  transcodes: "Transcode limit",
  torrents: "Torrent limit",
  cacheBytes: "Cache limit",
  minFreeBytes: "Reserved free space",
};
function message(error: unknown) {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please retry.";
}
function Logo() {
  return (
    <div className="brand">
      <span className="brand-word">Torrently</span>
    </div>
  );
}
function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 10000);
    return () => clearInterval(timer);
  }, []);
  const [hours, minutes] = [now.getHours(), now.getMinutes()].map((part) =>
    String(part).padStart(2, "0"),
  );
  return (
    <time
      className="clock"
      dateTime={now.toISOString()}
      aria-label={now.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}
    >
      {hours}
      {/* Doto's own middle dot, twice, so the colon's dots match the digits' */}
      <span className="clock-colon">
        <span aria-hidden="true">·</span>
        <span aria-hidden="true">·</span>
        <span className="clock-colon-text">:</span>
      </span>
      {minutes}
    </time>
  );
}
function App() {
  const [session, setSessionState] = useState<Session | null>(null);
  const [booting, setBooting] = useState(true);
  const [route] = useState(currentRoute);
  const [page, setPage] = useState<Page>(route.page);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [library, setLibrary] = useState<LibraryEntry[]>([]);
  const [resource, setResource] = useState<Resource | null>(
    route.resource ?? null,
  );
  // what the Streams tab plays; it outlives tab switches
  const [now, setNow] = useState<NowPlaying | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyMessage, setBusyMessage] = useState("");
  const [health, setHealth] = useState<Health | null>(null);
  const [storage, setStorage] = useState<Storage | null>(null);
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  const [watching, setWatching] = useState<Watching | null>(
    route.watching ?? null,
  );
  const operation = useRef<AbortController | null>(null);
  const currentEntry = library.find(
    (entry) => entry.resourceId === resource?.id,
  );

  const loadLibrary = useCallback(async () => {
    setLibrary(await api<LibraryEntry[]>("/api/library"));
  }, []);
  useEffect(() => {
    const cancel = new AbortController();
    api<Session>("/api/session", {}, cancel.signal)
      .then((value) => {
        setSession(value);
        setSessionState(value);
      })
      .catch((e) => {
        if (
          !cancel.signal.aborted &&
          (!(e instanceof ApiError) || e.status !== 401)
        )
          setError(message(e));
      })
      .finally(() => {
        if (!cancel.signal.aborted) setBooting(false);
      });
    return () => cancel.abort();
  }, []);
  useEffect(() => {
    if (session) void loadLibrary().catch((e) => setError(message(e)));
  }, [session, loadLibrary]);
  useEffect(() => {
    setDownloads(session ? loadDownloads(session.user.id) : []);
  }, [session]);
  // the page can't see the browser's own downloads, but the server knows when
  // it has sent a file's last byte: ask it while any is under way
  const [liveDownloads, setLiveDownloads] = useState<
    Record<string, DownloadLive>
  >({});
  const downloadsNow = useRef(downloads);
  downloadsNow.current = downloads;
  const watchedTags = downloads
    .filter(
      (item) =>
        item.tag &&
        !item.ended &&
        Date.now() - Date.parse(item.at) < DOWNLOAD_WATCH,
    )
    .map((item) => item.tag)
    .join(",");
  useEffect(() => {
    if (!watchedTags || !session) return;
    const userId = session.user.id;
    const check = async () => {
      const states = await api<Record<string, DownloadState>>(
        `/api/downloads?tags=${watchedTags}`,
      ).catch(() => null);
      if (!states) return;
      const live: Record<string, DownloadLive> = {};
      const ended: DownloadItem[] = [];
      for (const [tag, state] of Object.entries(states)) {
        if (state.state === "sending") live[tag] = state;
        else {
          const item = downloadsNow.current.find((each) => each.tag === tag);
          if (item)
            ended.push({ ...item, ended: state.state, endedAt: state.at });
        }
      }
      setLiveDownloads(live);
      if (!ended.length) return;
      const next = downloadsNow.current.map(
        (item) => ended.find((each) => each.id === item.id) ?? item,
      );
      saveDownloads(userId, next);
      setDownloads(next);
      const last = ended[ended.length - 1];
      setNotice(
        last.ended === "done"
          ? `“${last.name}” has finished downloading.`
          : `“${last.name}” stopped before it finished.`,
      );
    };
    void check();
    const timer = setInterval(check, 2000);
    return () => clearInterval(timer);
  }, [watchedTags, session]);
  const checkHealth = useCallback(async () => {
    try {
      setHealth(await api<Health>("/api/health"));
    } catch {
      setHealth(null);
    }
  }, []);
  useEffect(() => {
    if (!session) return;
    void checkHealth();
    const timer = setInterval(checkHealth, 30000);
    return () => clearInterval(timer);
  }, [session, checkHealth]);
  useEffect(() => {
    if (page !== "settings" || !session) return;
    void api<Storage>("/api/admin/storage")
      .then(setStorage)
      .catch((e) => setError(message(e)));
  }, [page, session]);
  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  // messages sit at the top of the page; a button far below (the movie
  // page's panel) would otherwise fail or wait out of sight
  useEffect(() => {
    if (error || notice || busy)
      document
        .querySelector(".message")
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [error, notice, busy]);

  async function perform(action: () => Promise<void>) {
    setError("");
    try {
      await action();
    } catch (e) {
      setError(message(e));
    }
  }
  // the first entry gets its state too, and a stateless /movie/… becomes /
  useEffect(() => {
    history.replaceState(route, "", pathOf(route));
    const restore = () => {
      const back = currentRoute();
      if (back.watching) setWatching(back.watching);
      if (back.resource) setResource(back.resource);
      setPage(back.page);
      setError("");
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [route]);
  function navigate(next: Page, data: Omit<Route, "page"> = {}) {
    setPage(next);
    setError("");
    const state = { page: next, ...data };
    const path = pathOf(state);
    // a new page opens at its top, not at the last one's scroll depth
    if (path !== location.pathname) window.scrollTo({ top: 0 });
    try {
      // the same page again replaces, so the sidebar doesn't stack history
      if (path === location.pathname) history.replaceState(state, "", path);
      else history.pushState(state, "", path);
    } catch {
      // state too big to keep (a huge streams list): the URL just stays put
    }
  }
  /** plays a file on the Streams tab; `movie` remembers its artwork there */
  function play(resource: Resource, file: TorrentFile, movie?: DiscoverItem) {
    if (movie && session) saveArt(session.user.id, resource.id, movie);
    setNow({ resource, file });
    navigate("streams");
    window.scrollTo({ top: 0 });
  }
  // from history: the torrent again, at the file it was left on
  async function resume(entry: LibraryEntry) {
    setBusy(true);
    setBusyMessage("Opening torrent…");
    setError("");
    try {
      const value = await api<Resource>(
        `/api/torrents/${encodeURIComponent(entry.resourceId)}`,
      );
      const file =
        value.files.find((item) => item.id === entry.progress?.fileId) ??
        largestVideo(value);
      if (!file) throw new Error("This torrent has no video to play.");
      play(value, file);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function openResource(id: string) {
    setBusy(true);
    setBusyMessage("Opening torrent…");
    setError("");
    operation.current?.abort();
    operation.current = new AbortController();
    try {
      const value = await api<Resource>(
        `/api/torrents/${encodeURIComponent(id)}`,
        {},
        operation.current.signal,
      );
      await openTorrent(value);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  // an opened torrent gets its film's page when its name matches one on
  // TMDB, and the file list when it doesn't
  async function openTorrent(value: Resource) {
    setResource(value);
    const match = await api<{
      movie: DiscoverItem | null;
      tags: string[];
      title: string;
      year?: number;
    }>(`/api/torrents/${encodeURIComponent(value.id)}/match`).catch(() => null);
    // no film found still gets the page, made from the torrent alone
    watch({
      movie: match?.movie ?? undefined,
      named: { title: match?.title || value.name, year: match?.year },
      stream: {
        infoHash: value.id,
        name: "",
        title: value.name,
        tags: match?.tags ?? [],
        bytes: value.size,
      },
      release: value.name,
      streams: [],
      resource: value,
    });
  }
  /** with `stay`, the torrent resolves without leaving the current page */
  async function submit(magnet?: string, torrent?: File, stay = false) {
    setBusy(true);
    setBusyMessage("Resolving torrent metadata from peers…");
    setError("");
    operation.current?.abort();
    operation.current = new AbortController();
    try {
      if (
        torrent &&
        (!/\.torrent$/i.test(torrent.name) || torrent.size > 2_000_000)
      )
        throw new Error("Choose a .torrent file smaller than 2 MB.");
      const value = await api<Resource>(
        "/api/torrents",
        torrent
          ? {
              method: "POST",
              headers: { "Content-Type": "application/x-bittorrent" },
              body: await torrent.arrayBuffer(),
            }
          : {
              method: "POST",
              body: JSON.stringify({ magnet: magnet?.trim() }),
            },
        operation.current.signal,
      );
      if (!stay) await openTorrent(value);
      await loadLibrary();
      return value;
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function watch(pick: Watching) {
    setWatching(pick);
    navigate("movie", { watching: pick });
    window.scrollTo({ top: 0 });
  }
  // the movie page's buttons work on its torrent: the one already open, or
  // the picked stream, resolved first
  function resolve(stream: MovieStream, release: string) {
    const open = watching?.resource;
    return open?.id === stream.infoHash
      ? Promise.resolve(open)
      : submit(magnetOf(stream, release), undefined, true);
  }
  async function streamMovie(stream: MovieStream, release: string) {
    const value = await resolve(stream, release);
    if (!value) return;
    const file = largestVideo(value);
    if (file) play(value, file, watching?.movie);
    else setError("This torrent has no video to stream.");
  }
  async function downloadMovie(stream: MovieStream, release: string) {
    const value = await resolve(stream, release);
    if (value) download(largestVideo(value), value);
  }
  async function torrentFile(stream: MovieStream, release: string) {
    const value = await resolve(stream, release);
    if (!value) return;
    const link = document.createElement("a");
    link.href = `/api/torrents/${encodeURIComponent(value.id)}/torrent`;
    link.download = `${value.name}.torrent`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }
  async function saveResource(favorite = false) {
    if (!resource) return;
    await api("/api/library", {
      method: "POST",
      body: JSON.stringify({
        resourceId: resource.id,
        name: resource.name,
        favorite,
      }),
    });
    await loadLibrary();
    setNotice("Saved to your library.");
  }
  async function progress(value: Progress, resource: Resource) {
    try {
      let entry = library.find((item) => item.resourceId === resource.id);
      if (!entry) {
        await api("/api/library", {
          method: "POST",
          body: JSON.stringify({
            resourceId: resource.id,
            name: resource.name,
          }),
        });
        const list = await api<LibraryEntry[]>("/api/library");
        setLibrary(list);
        entry = list.find((item) => item.resourceId === resource.id);
      }
      if (entry) {
        await api(`/api/library/${encodeURIComponent(entry.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ progress: value }),
        });
        setLibrary((items) =>
          items.map((item) =>
            // the server bumps updatedAt too; history is ordered by it
            item.id === entry!.id
              ? {
                  ...item,
                  progress: value,
                  updatedAt: new Date().toISOString(),
                }
              : item,
          ),
        );
      }
    } catch (e) {
      setError(`Playback progress could not be saved: ${message(e)}`);
    }
  }
  function download(file?: TorrentFile, from = resource) {
    const resource = from;
    if (!resource) return;
    const url = file
      ? fileUrl(resource.id, file.id)
      : `/api/torrents/${encodeURIComponent(resource.id)}/archive`;
    startDownload({
      id: `${resource.id}:${file?.id ?? "archive"}`,
      name: file?.name ?? `${resource.name}.zip`,
      url,
    });
  }
  /** hands a file to the browser, tagged so the server can say when it's done */
  function startDownload({
    id,
    name,
    url,
  }: Pick<DownloadItem, "id" | "name" | "url">) {
    const tag = crypto.randomUUID();
    const userId = session?.user.id;
    setDownloads((items) => {
      const next = [
        { id, name, url, tag, at: new Date().toISOString() },
        ...items.filter((item) => item.id !== id),
      ].slice(0, MAX_SAVED_DOWNLOADS);
      if (userId) saveDownloads(userId, next);
      return next;
    });
    const link = document.createElement("a");
    link.href = `${url}${url.includes("?") ? "&" : "?"}dl=${tag}`;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setNotice("Download started. Streams shows when it has finished.");
  }
  function clearDownloads() {
    setDownloads([]);
    if (session) saveDownloads(session.user.id, []);
    setNotice(
      "Download list cleared. Files already saved stay on your device.",
    );
  }
  async function favorite(entry: LibraryEntry) {
    await api(`/api/library/${encodeURIComponent(entry.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ favorite: !entry.favorite }),
    });
    await loadLibrary();
  }
  async function remove(entry: LibraryEntry) {
    await api(`/api/library/${encodeURIComponent(entry.id)}`, {
      method: "DELETE",
    });
    await loadLibrary();
    setNotice("Removed from your library.");
  }

  // one shared tooltip glides between sidebar icons instead of popping a
  // fresh one per icon; its width is measured from the label each time so it
  // morphs to fit instead of truncating or overflowing
  const [navTip, setNavTip] = useState<{
    label: string;
    top: number;
    left: number;
    // the label it is rolling away from, and 1 when moving down the rail
    prev?: string;
    dir: 1 | -1;
  } | null>(null);
  const [navTipWidth, setNavTipWidth] = useState(0);
  // the phone dock's glass lens sits under the open tab and slides to the
  // next one; measured, since the tabs reorder visually on phones
  const dockRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    const place = () => {
      const tab = dock.querySelector<HTMLElement>(".nav-item.active");
      // Home's own clear glass marks it; the lens would fog it, so it steps aside
      dock.dataset.lens = tab && !tab.matches(".nav-open") ? "on" : "off";
      if (!tab) return;
      dock.style.setProperty("--lens-x", `${tab.offsetLeft}px`);
      dock.style.setProperty("--lens-w", `${tab.offsetWidth}px`);
    };
    place();
    const sizes = new ResizeObserver(place);
    sizes.observe(dock);
    return () => sizes.disconnect();
    // the dock mounts only once someone is signed in
  }, [page, session?.user.id]);
  const navTipTextRef = useRef<HTMLSpanElement>(null);
  const navTipHideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    if (navTip && navTipTextRef.current)
      setNavTipWidth(navTipTextRef.current.getBoundingClientRect().width);
  }, [navTip?.label]);
  const showNavTip = (label: string, el: HTMLElement) => {
    clearTimeout(navTipHideTimer.current);
    // viewport coordinates straight from the icon's own rect, so the
    // tooltip never has to guess the rail's flex-box width
    const rect = el.getBoundingClientRect();
    const top = rect.top + rect.height / 2;
    setNavTip((cur) =>
      cur?.label === label
        ? cur
        : {
            label,
            top,
            left: rect.right + 14,
            prev: cur?.label,
            dir: cur && top < cur.top ? -1 : 1,
          },
    );
  };
  const hideNavTip = () => {
    navTipHideTimer.current = setTimeout(() => setNavTip(null), 80);
  };

  if (booting)
    return (
      <div className="boot">
        <Logo />
        <p>Connecting to your server…</p>
      </div>
    );
  if (!session)
    return (
      <Login
        error={error}
        onLogin={async (email, password) => {
          setError("");
          try {
            const value = await api<Session>("/api/login", {
              method: "POST",
              body: JSON.stringify({ email, password }),
            });
            setSession(value);
            setSessionState(value);
          } catch (e) {
            setError(message(e));
          }
        }}
      />
    );

  const signOut = () =>
    void perform(async () => {
      await api("/api/logout", { method: "POST" });
      setSessionState(null);
      setLibrary([]);
      setResource(null);
      setNow(null);
    });

  return (
    <div
      // a playing video gets the page to itself: the page scrolls normally
      // the open page scrolls like a catalogue, settings outgrew one screen;
      // the others hold to one screen
      className={`app-shell ${page === "open" || page === "library" || page === "favorites" || page === "settings" || page === "movie" || page === "streams" ? "" : "fit"}`}
    >
      <aside className="sidebar">
        <nav aria-label="Main navigation" ref={dockRef}>
          <LiquidGlass
            className="dock-glass"
            bezel={12}
            refraction={8}
            blur={0.6}
          />
          <span className="dock-lens" aria-hidden="true" />
          {[...sections, settingsSection].map((item) => (
            <button
              key={item.id}
              className={`nav-item nav-${item.id} ${page === item.id ? "active" : ""}`}
              aria-label={item.label}
              onClick={() => navigate(item.id)}
              onMouseEnter={(e) => showNavTip(item.label, e.currentTarget)}
              onFocus={(e) => showNavTip(item.label, e.currentTarget)}
              onMouseLeave={hideNavTip}
              onBlur={hideNavTip}
              // on phones Home is a drop of clear glass that handles like gel
              {...(item.id === "open" ? gel : {})}
            >
              {item.id === "open" && (
                <LiquidGlass
                  className="home-glass"
                  bezel={16}
                  refraction={18}
                  blur={0.6}
                  aberration={0.09}
                />
              )}
              <Icon name={item.icon} size={20} />
              <span className="nav-label">{item.label}</span>
            </button>
          ))}
          <button
            className="nav-item nav-exit"
            aria-label="Sign out"
            onClick={signOut}
            onMouseEnter={(e) => showNavTip("Sign out", e.currentTarget)}
            onFocus={(e) => showNavTip("Sign out", e.currentTarget)}
            onMouseLeave={hideNavTip}
            onBlur={hideNavTip}
          >
            <Icon name="logout" size={20} />
          </button>
          {navTip &&
            createPortal(
              // a portal, not a child of .sidebar: the sidebar's own
              // backdrop-filter makes it a containing block for anything
              // position:fixed inside it, which would hijack these
              // viewport coordinates
              <div
                className="nav-tip"
                aria-hidden="true"
                style={{
                  top: navTip.top,
                  left: navTip.left,
                  width: navTipWidth || undefined,
                  ["--dir" as string]: navTip.dir,
                }}
              >
                {navTip.prev && (
                  <span
                    key={`${navTip.prev}>${navTip.label}`}
                    className="nav-tip-text nav-tip-out"
                  >
                    {navTip.prev}
                  </span>
                )}
                <span
                  key={navTip.label}
                  ref={navTipTextRef}
                  className={
                    navTip.prev ? "nav-tip-text nav-tip-roll" : "nav-tip-text"
                  }
                >
                  {navTip.label}
                </span>
              </div>,
              document.body,
            )}
        </nav>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <LiquidGlass />
          <Logo />
          <span className="topbar-right">
            <Clock />
            <button
              className="round-button topbar-exit"
              aria-label="Sign out"
              title="Sign out"
              onClick={signOut}
            >
              <Icon name="logout" size={17} />
            </button>
          </span>
        </header>
        <main id="main-content" key={page}>
          {error && (
            <div className="message error" role="alert">
              <span>{error}</span>
              <button
                className="icon-button"
                aria-label="Dismiss error"
                onClick={() => setError("")}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          )}
          {notice && (
            <div className="message success" role="status">
              <Icon name="check" size={17} />
              {notice}
            </div>
          )}
          {busy && (
            <div className="message working" role="status">
              <span className="spinner" />
              <span>
                {busyMessage}
                <small>
                  Metadata availability depends on reachable torrent peers.
                </small>
              </span>
              <button
                className="button quiet"
                onClick={() => operation.current?.abort()}
              >
                Cancel
              </button>
            </div>
          )}
          {page === "open" && (
            <Discover userId={session.user.id} onWatch={watch}>
              <section className="open-intro" aria-labelledby="open-title">
                <h1 id="open-title">
                  Stream &amp; download
                  <span>torrents in your browser</span>
                </h1>
                <p>
                  Paste a magnet link or infohash, or upload a .torrent file, to
                  start watching or downloading through your own server. No
                  torrent client required.
                </p>
                <TorrentInput
                  busy={busy}
                  onSubmit={async (magnet, file) => {
                    await submit(magnet, file);
                  }}
                />
              </section>
            </Discover>
          )}
          {page === "library" && (
            <Browse userId={session.user.id} onWatch={watch} />
          )}
          {page === "favorites" && (
            <div className="streams">
              <WatchList
                userId={session.user.id}
                onWatch={watch}
                onBrowse={() => navigate("library")}
              />
              {library.some((item) => item.favorite) && (
                <section
                  className="flix-activity"
                  aria-labelledby="starred-torrents"
                >
                  <h2 id="starred-torrents">Starred torrents</h2>
                  <ul>
                    {library
                      .filter((item) => item.favorite)
                      .map((entry) => (
                        <li key={entry.id}>
                          <span className="flix-date">
                            {playedAt(entry.updatedAt)}
                          </span>
                          <button
                            className="flix-activity-title"
                            title={entry.name}
                            onClick={() => void openResource(entry.resourceId)}
                          >
                            {cleanName(entry.name)}
                            <small>
                              {entry.progress
                                ? `Resume at ${resumeAt(entry.progress.position)}`
                                : "Not started"}
                            </small>
                          </button>
                          {entry.progress ? (
                            <span className="flix-bar">
                              <i
                                style={{
                                  width: `${Math.min(100, (entry.progress.position / entry.progress.duration) * 100)}%`,
                                }}
                              />
                            </span>
                          ) : (
                            <span />
                          )}
                          <button
                            className="flix-remove"
                            aria-label={`Unstar ${cleanName(entry.name)}`}
                            title="Unstar"
                            onClick={() => void perform(() => favorite(entry))}
                          >
                            <Icon name="close" size={15} />
                          </button>
                        </li>
                      ))}
                  </ul>
                </section>
              )}
            </div>
          )}
          {page === "movie" && watching && (
            <MoviePage
              key={`${watching.movie?.id ?? ""}:${watching.resource?.id ?? ""}`}
              pick={watching}
              userId={session.user.id}
              busy={busy}
              onStream={(stream, release) => void streamMovie(stream, release)}
              onDownload={(stream, release) =>
                void downloadMovie(stream, release)
              }
              onTorrent={(stream, release) => void torrentFile(stream, release)}
              onPlayFile={(open, file) => play(open, file, watching.movie)}
              onDownloadFile={(open, file) => download(file, open)}
              onFiles={(open) => {
                setResource(open);
                navigate("resource", { resource: open });
              }}
            />
          )}
          {page === "streams" && (
            <StreamsPage
              userId={session.user.id}
              now={now}
              library={library}
              onProgress={(value, playing) => void progress(value, playing)}
              onClose={() => setNow(null)}
              onFiles={(playing) => {
                setResource(playing);
                navigate("resource", { resource: playing });
              }}
              onResume={(entry) => void resume(entry)}
              onBrowse={() => navigate("library")}
              onPaste={() => {
                navigate("open");
                // Home renders in this same click, so its field is there now
                requestAnimationFrame(() =>
                  document.getElementById("magnet")?.focus(),
                );
              }}
              onWatch={watch}
              downloads={downloads}
              liveDownloads={liveDownloads}
              onDownloadAgain={startDownload}
              onClearDownloads={clearDownloads}
              onRemove={(entry) =>
                void perform(async () => {
                  // a starred torrent stays starred; only its place is forgotten
                  await api(
                    `/api/library/${encodeURIComponent(entry.id)}`,
                    entry.favorite
                      ? {
                          method: "PATCH",
                          body: JSON.stringify({ progress: null }),
                        }
                      : { method: "DELETE" },
                  );
                  await loadLibrary();
                  setNotice("Removed from your history.");
                })
              }
            />
          )}
          {page === "resource" && resource && (
            <>
              <div className="page-heading compact-heading resource-heading">
                <div>
                  <h1>{resource.name}</h1>
                  <p>
                    {resource.files.length.toLocaleString()} files{" "}
                    <span className="dot-divider">·</span>
                    {bytes(resource.size)}
                  </p>
                </div>
                <div className="heading-actions">
                  <button
                    className="button"
                    onClick={() =>
                      void perform(() =>
                        currentEntry ? favorite(currentEntry) : saveResource(),
                      )
                    }
                  >
                    <Icon name={currentEntry ? "star" : "plus"} size={17} />
                    {currentEntry
                      ? currentEntry.favorite
                        ? "Unfavorite"
                        : "Favorite"
                      : "Save to library"}
                  </button>
                  <button className="button" onClick={() => download()}>
                    <Icon name="download" size={17} />
                    Download ZIP
                  </button>
                </div>
              </div>
              <FileBrowser
                resource={resource}
                selected={
                  now?.resource.id === resource.id ? now.file.id : undefined
                }
                onPlay={(file) => play(resource, file)}
                onDownload={download}
              />
              <div className="resource-management">
                <ReportForm
                  resourceId={resource.id}
                  onSuccess={() =>
                    setNotice("Report saved for the administrator.")
                  }
                  onError={setError}
                />
                <button
                  className="text-button remove-resource"
                  onClick={() =>
                    void perform(async () => {
                      await api(
                        `/api/torrents/${encodeURIComponent(resource.id)}`,
                        { method: "DELETE" },
                      );
                      if (now?.resource.id === resource.id) setNow(null);
                      setResource(null);
                      navigate("open");
                      await loadLibrary();
                      setNotice(
                        "Torrent removed from your workspace. Shared cached data is managed by the server.",
                      );
                    })
                  }
                >
                  Remove from workspace
                </button>
              </div>
            </>
          )}
          {page === "settings" && (
            <div className="settings-page">
              <div className="page-heading compact-heading">
                <h1>Settings</h1>
              </div>
              <div className="settings-list">
                <SettingsSection
                  title="Account"
                  hint="Credentials and server limits are set in the server's configuration."
                >
                  <div className="label-rows">
                    <div>
                      <span className="label-grow">
                        {session.user.email}
                        <small>
                          {session.user.admin ? "Administrator" : "Member"}
                        </small>
                      </span>
                      <button className="label-button" onClick={signOut}>
                        Sign out
                      </button>
                    </div>
                  </div>
                </SettingsSection>
                <SettingsSection
                  title="Connection"
                  hint="Checked every 30 seconds."
                >
                  <div className="label-rows">
                    {(
                      [
                        ["Application", health?.status],
                        ["Torrent engine", health?.upstream],
                        ["Database", health?.database],
                      ] as Array<[string, string | boolean | undefined]>
                    ).map(([label, value]) => (
                      <div key={label}>
                        <span className="label-grow">{label}</span>
                        <span
                          className={`status-dot ${
                            value === "ok" || value === true
                              ? "good"
                              : value === "degraded"
                                ? "warn"
                                : "bad"
                          }`}
                        >
                          {value === undefined ? "unavailable" : String(value)}
                        </span>
                      </div>
                    ))}
                  </div>
                </SettingsSection>
                <StreamPrefsSettings userId={session.user.id} />
                <AddonSettings userId={session.user.id} />
                {session.user.admin && <StreamSourcesSettings />}
                {session.user.admin && <BanSettings />}
                <StorageSettings
                  storage={storage}
                  admin={session.user.admin}
                  onReserve={(bytes) =>
                    setStorage(
                      (s) =>
                        s && {
                          ...s,
                          limits: { ...s.limits, minFreeBytes: bytes },
                        },
                    )
                  }
                />
              </div>
            </div>
          )}
          {/* one banner closes every page; Streams carries its own mid-page */}
          {page !== "streams" && (
            <AdSlot slot={`page-${page}`} size="leaderboard" />
          )}
        </main>
        <footer>
          TORRENTLY <span>Made for your own server.</span>
          <span className="footer-right">
            Use content you have permission to share.
          </span>
        </footer>
      </div>
    </div>
  );
}

// one settings section: its name and a short note on the left, controls right
function SettingsSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="label-section">
      <div className="label-head">
        <h2>{title}</h2>
        {hint && <p>{hint}</p>}
      </div>
      <div className="label-body">{children}</div>
    </section>
  );
}
function StorageSettings({
  storage,
  admin,
  onReserve,
}: {
  storage: Storage | null;
  admin: boolean;
  onReserve: (bytes: number) => void;
}) {
  const [limits, setLimits] = useState(false);
  // null until edited, so the field shows the server's current reserve
  const [reserveGb, setReserveGb] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reserveNote, setReserveNote] = useState("");
  const currentGb = String(Number(storage?.limits.minFreeBytes ?? 0) / 1e9);
  return (
    <SettingsSection title="Storage">
      {storage ? (
        <>
          <div className="label-disk">
            <p>
              <span>
                <b>{bytes(storage.free)}</b> free
              </span>
              <span>of {bytes(storage.total)}</span>
            </p>
            {storage.total > 0 && (
              <meter
                className="storage-meter"
                min="0"
                max={storage.total}
                value={storage.total - storage.free}
                aria-label="Disk usage"
              />
            )}
          </div>
          {admin && (
            <>
              <form
                className="source-add"
                onSubmit={async (event) => {
                  event.preventDefault();
                  setSaving(true);
                  setReserveNote("");
                  try {
                    const bytes = Math.round(
                      Number(reserveGb ?? currentGb) * 1e9,
                    );
                    await api("/api/admin/storage/reserve", {
                      method: "PUT",
                      body: JSON.stringify({ bytes }),
                    });
                    onReserve(bytes);
                    setReserveGb(null);
                    setReserveNote(
                      `Saved. New torrents now keep ${bytes ? bytes / 1e9 : 0} GB free.`,
                    );
                  } catch (e) {
                    setReserveNote(message(e));
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                <input
                  id="reserve-gb"
                  type="number"
                  min="0"
                  step="any"
                  required
                  value={reserveGb ?? currentGb}
                  onChange={(event) => setReserveGb(event.target.value)}
                  aria-label="Free space to keep, in GB"
                />
                <button className="label-add" disabled={saving}>
                  {saving ? "Saving…" : "Save"}
                </button>
              </form>
              <p className="label-muted" role="status">
                {reserveNote ||
                  "GB of disk to keep free. New torrents are refused below this; 0 turns the check off."}
              </p>
            </>
          )}
          <button
            className="label-link"
            aria-expanded={limits}
            onClick={() => setLimits(!limits)}
          >
            {limits ? "Hide server limits" : "Server limits"}
          </button>
          {limits && (
            <dl className="label-limits">
              {(
                [
                  ["Active streams", storage.activeStreams],
                  ["Active downloads", storage.activeDownloads],
                  ["Torrent cache", bytes(storage.cacheBytes)],
                  ...Object.entries(storage.limits ?? {}).map(
                    ([key, value]) => [
                      limitLabels[key] ?? key.replace(/([A-Z])/g, " $1"),
                      /Bytes$/.test(key) && typeof value === "number"
                        ? bytes(value)
                        : value,
                    ],
                  ),
                ] as Array<[string, string | number]>
              ).map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
        </>
      ) : (
        <p className="label-muted">
          Storage information is unavailable. Administrator access may be
          required.
        </p>
      )}
    </SettingsSection>
  );
}
const moveItem = <T,>(list: T[], from: number, to: number) => {
  const next = [...list];
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
};
// a list the viewer orders by dragging a row's handle (mouse or touch), or
// with the arrow keys on the focused handle; `onMove(next, false)` previews
// mid-drag, `true` is the final order
function Reorder<T>({
  items,
  id,
  label,
  onMove,
  children,
}: {
  items: T[];
  id: (item: T) => string;
  label: (item: T) => string;
  onMove: (next: T[], done: boolean) => void;
  children: (item: T) => ReactNode;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  // where the pointer holds the dragged row, and where the pointer is now
  const drag = useRef<{ id: string; grab: number; y: number } | null>(null);
  // each row's top last render, so moved rows can slide from where they were
  const tops = useRef(new Map<string, number>());
  const rows = () => [...(list.current?.children ?? [])] as HTMLElement[];
  // the dragged row follows the pointer 1:1 from wherever layout put it
  const place = () => {
    const held = drag.current;
    const row = rows().find((el) => el.dataset.id === held?.id);
    if (!held || !row || !list.current) return;
    const top = held.y - list.current.getBoundingClientRect().top - held.grab;
    row.style.transform = `translateY(${top - row.offsetTop}px)`;
  };
  useLayoutEffect(() => {
    for (const row of rows()) {
      const key = row.dataset.id!;
      const was = tops.current.get(key);
      tops.current.set(key, row.offsetTop);
      if (key === drag.current?.id || was === undefined) continue;
      const shift = was - row.offsetTop;
      if (!shift) continue;
      row.style.transition = "none";
      row.style.transform = `translateY(${shift}px)`;
      void row.offsetHeight;
      row.style.transition = "";
      row.style.transform = "";
    }
    place();
  });
  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const held = drag.current;
    if (!held || !list.current) return;
    held.y = event.clientY;
    const all = rows();
    const from = items.findIndex((item) => id(item) === held.id);
    const me = all[from];
    // the slot is where the dragged row's centre now sits among the others
    const centre =
      held.y -
      list.current.getBoundingClientRect().top -
      held.grab +
      me.offsetHeight / 2;
    const to = all.filter(
      (row, i) => i !== from && row.offsetTop + row.offsetHeight / 2 < centre,
    ).length;
    if (to !== from) onMove(moveItem(items, from, to), false);
    else place();
  };
  const drop = () => {
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    setDragging(null);
    const row = rows().find((el) => el.dataset.id === held.id);
    if (row) row.style.transform = "";
    onMove(items, true);
  };
  return (
    <ul className="reorder" ref={list}>
      {items.map((item, i) => (
        <li
          key={id(item)}
          data-id={id(item)}
          className={dragging === id(item) ? "dragging" : ""}
        >
          <button
            className="reorder-handle"
            aria-label={`Reorder ${label(item)}`}
            title="Drag to reorder, or use the arrow keys"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              const row = event.currentTarget.closest("li")!;
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = {
                id: id(item),
                grab: event.clientY - row.getBoundingClientRect().top,
                y: event.clientY,
              };
              setDragging(id(item));
            }}
            onPointerMove={move}
            onPointerUp={drop}
            onPointerCancel={drop}
            onKeyDown={(event) => {
              const step =
                event.key === "ArrowUp"
                  ? -1
                  : event.key === "ArrowDown"
                    ? 1
                    : 0;
              const to = i + step;
              if (!step || to < 0 || to >= items.length) return;
              event.preventDefault();
              onMove(moveItem(items, i, to), true);
              // the handle keeps focus as its row moves
              const handle = event.currentTarget;
              requestAnimationFrame(() => handle.focus());
            }}
          >
            <span aria-hidden="true" />
          </button>
          {children(item)}
        </li>
      ))}
    </ul>
  );
}
function Switch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <input
      className="switch"
      type="checkbox"
      role="switch"
      aria-label={label}
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}
const LANGUAGE_NAMES = [...new Set(Object.values(LANGUAGES))].sort();
// quality order and language, for this account in this browser
function StreamPrefsSettings({ userId }: { userId: string }) {
  const [prefs, setPrefs] = useState(() => loadPrefs(userId));
  const change = (next: StreamPrefs) => {
    setPrefs(next);
    try {
      localStorage.setItem(prefsKey(userId), JSON.stringify(next));
    } catch {
      // storage blocked: the change lasts until the page reloads
    }
  };
  return (
    <SettingsSection
      title="Stream preferences"
      hint="Hidden qualities stay out of a movie's streams, and Best quality follows this order. Saved in this browser."
    >
      <Reorder
        items={prefs.qualities}
        id={(q) => q.id}
        label={(q) => q.id}
        onMove={(qualities) => change({ ...prefs, qualities })}
      >
        {(quality) => (
          <>
            <span className="reorder-name">
              {quality.id}
              {quality.id === "Other" && <small>480p and unlabelled</small>}
            </span>
            <Switch
              label={`Show ${quality.id}`}
              checked={quality.on}
              onChange={(on) =>
                change({
                  ...prefs,
                  qualities: prefs.qualities.map((q) =>
                    q.id === quality.id ? { ...q, on } : q,
                  ),
                })
              }
            />
          </>
        )}
      </Reorder>
      <label className="label-language" htmlFor="stream-language">
        <span className="label-grow">
          Language
          <small>Streams that name no language always stay.</small>
        </span>
        <select
          id="stream-language"
          value={prefs.language}
          onChange={(event) =>
            change({ ...prefs, language: event.target.value })
          }
        >
          <option value="">Any</option>
          {LANGUAGE_NAMES.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
    </SettingsSection>
  );
}
// the user's own Stremio addons: every account has its own list
function AddonSettings({ userId }: { userId: string }) {
  const addons = useAddons(userId);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const list = Array.isArray(addons) ? addons : [];
  const run = async (key: string, request: () => Promise<UserAddon[]>) => {
    setBusy(key);
    setError("");
    try {
      setAddons(await request());
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const send = (path: string, method: string, body?: object) =>
    api<UserAddon[]>(path, { method, body: body && JSON.stringify(body) });
  return (
    <SettingsSection
      title="Stremio addons"
      hint="Your own list: your browser asks these addons for streams. Paste a manifest URL or browse the catalogues."
    >
      <form
        className="source-add"
        onSubmit={async (event) => {
          event.preventDefault();
          const added = await run("add", async () =>
            send("/api/addons", "POST", { addons: [await readAddon(draft)] }),
          );
          if (added) setDraft("");
        }}
      >
        <input
          id="source-addon"
          type="url"
          required
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="https://addon.example.com/manifest.json"
          aria-label="Addon manifest URL"
        />
        <button className="label-add" disabled={busy === "add"}>
          {busy === "add" ? "Checking…" : "Add"}
        </button>
      </form>
      <button className="addon-browse" onClick={() => setPicker(true)}>
        <Icon name="search" size={15} />
        Browse addons
      </button>
      {error && (
        <p className="source-error" role="alert">
          {error}
        </p>
      )}
      {list.length > 0 ? (
        <Reorder
          items={list}
          id={(addon) => addon.id}
          label={(addon) => addon.name}
          onMove={(next, done) => {
            setAddons(next);
            if (done)
              void run("order", () =>
                send("/api/addons/order", "PUT", {
                  ids: next.map((addon) => addon.id),
                }),
              );
          }}
        >
          {(addon) => (
            <>
              <span className="reorder-name">
                {addon.name}
                <small>{addon.url}</small>
              </span>
              <Switch
                label={`Use ${addon.name}`}
                checked={addon.enabled}
                onChange={(enabled) =>
                  void run(addon.id, () =>
                    send(`/api/addons/${addon.id}`, "PATCH", { enabled }),
                  )
                }
              />
              <button
                className="source-icon danger"
                aria-label={`Remove ${addon.name}`}
                title="Remove"
                disabled={busy === addon.id}
                onClick={() =>
                  void run(addon.id, () =>
                    send(`/api/addons/${addon.id}`, "DELETE"),
                  )
                }
              >
                <Icon name="close" size={16} />
              </button>
            </>
          )}
        </Reorder>
      ) : (
        <p className="source-empty">
          {addons === undefined
            ? "Loading…"
            : addons === "failed"
              ? "Your addons could not be loaded."
              : "No addons added yet"}
        </p>
      )}
      {picker && (
        <AddonWizard
          installed={list.map((addon) => addon.url)}
          onClose={() => setPicker(false)}
        />
      )}
    </SettingsSection>
  );
}
// reports from users, and the ban list that acts on them: a banned torrent
// leaves the server for every account and is refused from then on
function BanSettings() {
  const [reports, setReports] = useState<AbuseReport[]>();
  const [bans, setBans] = useState<BannedTorrent[]>();
  const [draft, setDraft] = useState({ target: "", reason: "" });
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ error?: boolean; text: string }>();
  const load = () =>
    Promise.all([
      api<AbuseReport[]>("/api/admin/reports").then(setReports),
      api<BannedTorrent[]>("/api/admin/bans").then(setBans),
    ]).catch((e) => setNote({ error: true, text: message(e) }));
  useEffect(() => {
    void load();
  }, []);
  const ban = async (key: string, body: object) => {
    setBusy(key);
    setNote(undefined);
    try {
      const result = await api<{ cacheRemoved: boolean }>("/api/admin/bans", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setNote({
        text: result.cacheRemoved
          ? "Banned. It's gone from every account and from the engine's cache."
          : "Banned and gone from every account. The engine couldn't delete its cache, which expires on its own.",
      });
      await load();
      return true;
    } catch (e) {
      setNote({ error: true, text: message(e) });
      return false;
    } finally {
      setBusy(null);
    }
  };
  const date = (value: string) =>
    new Date(value).toLocaleDateString(undefined, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  return (
    <SettingsSection
      title="Reports and bans"
      hint="A banned torrent is removed for every account, its cached data is deleted, and it can't be added again."
    >
      <form
        className="source-add"
        onSubmit={async (event) => {
          event.preventDefault();
          if (await ban("add", draft)) setDraft({ target: "", reason: "" });
        }}
      >
        <input
          required
          value={draft.target}
          onChange={(event) =>
            setDraft({ ...draft, target: event.target.value })
          }
          placeholder="Infohash or magnet link"
          aria-label="Torrent to ban: infohash or magnet link"
          autoComplete="off"
        />
        <input
          required
          minLength={3}
          maxLength={500}
          className="source-key"
          value={draft.reason}
          onChange={(event) =>
            setDraft({ ...draft, reason: event.target.value })
          }
          placeholder="Reason"
          aria-label="Reason for the ban"
        />
        <button className="label-add" disabled={busy === "add"}>
          {busy === "add" ? "Banning…" : "Ban"}
        </button>
      </form>
      {note && (
        <p
          className={note.error ? "source-error" : "label-muted"}
          role={note.error ? "alert" : "status"}
        >
          {note.text}
        </p>
      )}
      <h3 className="ban-heading">Reports</h3>
      {!reports ? (
        <p className="source-empty">Loading…</p>
      ) : !reports.length ? (
        <p className="source-empty">No reports yet</p>
      ) : (
        <div className="label-rows">
          {reports.map((report) => (
            <div key={report.id}>
              <span className="label-grow">
                {report.name ??
                  (report.resourceId
                    ? report.resourceId.slice(0, 12) + "…"
                    : "No torrent attached")}
                <small title={report.reason}>
                  {date(report.createdAt)} · {report.reason}
                </small>
              </span>
              {report.banned ? (
                <span className="label-muted">Banned</span>
              ) : (
                report.resourceId && (
                  <button
                    className="label-button"
                    disabled={busy === report.id}
                    onClick={() =>
                      void ban(report.id, {
                        target: report.resourceId,
                        reason: report.reason.slice(0, 500),
                        reportId: report.id,
                      })
                    }
                  >
                    {busy === report.id ? "Banning…" : "Ban"}
                  </button>
                )
              )}
            </div>
          ))}
        </div>
      )}
      <h3 className="ban-heading">Banned</h3>
      {!bans ? (
        <p className="source-empty">Loading…</p>
      ) : !bans.length ? (
        <p className="source-empty">Nothing banned</p>
      ) : (
        <div className="label-rows">
          {bans.map((item) => (
            <div key={item.id}>
              <span className="label-grow">
                {item.name ?? item.id}
                <small title={item.reason}>
                  {date(item.createdAt)}
                  {item.bannedBy && ` · ${item.bannedBy}`} · {item.reason}
                </small>
              </span>
              <button
                className="label-button"
                disabled={busy === item.id}
                onClick={async () => {
                  setBusy(item.id);
                  setNote(undefined);
                  try {
                    setBans(
                      await api<BannedTorrent[]>(`/api/admin/bans/${item.id}`, {
                        method: "DELETE",
                      }),
                    );
                    await load();
                  } catch (e) {
                    setNote({ error: true, text: message(e) });
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                Unban
              </button>
            </div>
          ))}
        </div>
      )}
    </SettingsSection>
  );
}
// the server's Torznab indexers; only an admin sees or changes them
function StreamSourcesSettings() {
  const [data, setData] = useState<StreamSources>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [drafts, setDrafts] = useState({ url: "", key: "" });
  useEffect(() => {
    api<StreamSources>("/api/admin/sources")
      .then(setData)
      .catch((e) => setError(message(e)));
  }, []);
  const run = async (key: string, request: () => Promise<StreamSources>) => {
    setBusy(key);
    setError("");
    try {
      setData(await request());
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const send = (path: string, method: string, body?: object) =>
    api<StreamSources>(path, {
      method,
      body: body && JSON.stringify(body),
    });
  const sources = data?.sources ?? [];
  return (
    <SettingsSection
      title="Torrent indexers"
      hint="Jackett, Prowlarr or any Torznab feed, for every account. This server does the searching, so LAN addresses work."
    >
      <form
        className="source-add"
        onSubmit={async (event) => {
          event.preventDefault();
          const added = await run("add", () =>
            send("/api/admin/sources", "POST", {
              url: drafts.url,
              apiKey: drafts.key,
            }),
          );
          if (added) setDrafts({ url: "", key: "" });
        }}
      >
        <input
          id="source-torznab"
          type="url"
          required
          value={drafts.url}
          onChange={(event) =>
            setDrafts({ ...drafts, url: event.target.value })
          }
          placeholder="https://jackett.example.com/api/v2.0/indexers/all/results/torznab/api"
          aria-label="Torznab feed URL"
        />
        <input
          id="source-key"
          className="source-key"
          value={drafts.key}
          onChange={(event) =>
            setDrafts({ ...drafts, key: event.target.value })
          }
          placeholder="API key (optional)"
          aria-label="Indexer API key"
          autoComplete="off"
        />
        <button className="label-add" disabled={busy === "add"}>
          {busy === "add" ? "Checking…" : "Add"}
        </button>
      </form>
      {error && (
        <p className="source-error" role="alert">
          {error}
        </p>
      )}
      {sources.length > 0 ? (
        <Reorder
          items={sources}
          id={(s) => s.id}
          label={(s) => s.name}
          onMove={(next, done) => {
            setData((d) => d && { ...d, sources: next });
            if (done)
              void run("order", () =>
                send("/api/admin/sources/order", "PUT", {
                  ids: next.map((s) => s.id),
                }),
              );
          }}
        >
          {(source) => (
            <>
              <span className="reorder-name">
                {source.name}
                <small>
                  {source.url}
                  {source.hasKey && " · API key set"}
                </small>
              </span>
              <Switch
                label={`Use ${source.name}`}
                checked={source.enabled}
                onChange={(enabled) =>
                  void run(source.id, () =>
                    send(`/api/admin/sources/${source.id}`, "PATCH", {
                      enabled,
                    }),
                  )
                }
              />
              <button
                className="source-icon danger"
                aria-label={`Remove ${source.name}`}
                title="Remove"
                disabled={busy === source.id}
                onClick={() =>
                  void run(source.id, () =>
                    send(`/api/admin/sources/${source.id}`, "DELETE"),
                  )
                }
              >
                <Icon name="close" size={16} />
              </button>
            </>
          )}
        </Reorder>
      ) : (
        <p className="source-empty">
          {data ? "No indexers added yet" : "Loading…"}
        </p>
      )}
    </SettingsSection>
  );
}
function Login({
  error,
  onLogin,
}: {
  error: string;
  onLogin: (email: string, password: string) => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      await onLogin(email, password);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="login-layout">
      <div className="login-top">
        <LiquidGlass />
        <Logo />
        <span className="private-label">Private instance</span>
      </div>
      <main className="login-main">
        <h1>
          Your library.
          <br />
          On your terms.
        </h1>
        <p>Sign in to your Torrently server.</p>
        <form className="login-form" onSubmit={submit}>
          {error && (
            <div role="alert" className="message error">
              {error}
            </div>
          )}
          <label>
            Email address
            <input
              name="email"
              autoComplete="username"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              placeholder="you@example.com"
            />
          </label>
          <label>
            Password
            <input
              name="password"
              autoComplete="current-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          <button className="button primary" disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
            <Icon name="arrow" size={18} />
          </button>
        </form>
        <p className="fine-print">
          Use the account configured by your server administrator.
        </p>
      </main>
      <footer>
        TORRENTLY<span>Your private streaming workspace.</span>
      </footer>
    </div>
  );
}
function TorrentInput({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (magnet?: string, file?: File) => Promise<void>;
}) {
  const [magnet, setMagnet] = useState("");
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const value = magnet.trim();
  // a bare v1 infohash (hex or base32) becomes the magnet link it stands for
  const link = /^([a-f\d]{40}|[a-z2-7]{32})$/i.test(value)
    ? `magnet:?xt=urn:btih:${value}`
    : value;
  const ready = /^magnet:\?/i.test(link);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) {
      setError("Paste a magnet link (magnet:?…) or a 40-character infohash.");
      return;
    }
    setError("");
    void onSubmit(link);
  }
  function fileSelected(file?: File) {
    if (file && !busy) {
      setError("");
      void onSubmit(undefined, file);
    }
  }
  return (
    <section
      className={`open-bar ${dragging ? "dragging" : ""}`}
      aria-label="Open a torrent"
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        fileSelected(event.dataTransfer.files[0]);
      }}
    >
      <form onSubmit={submit}>
        <label className="sr-only" htmlFor="magnet">
          Magnet link or infohash
        </label>
        <div className="magnet-field">
          <Icon name="magnet" size={20} />
          <input
            id="magnet"
            type="text"
            value={magnet}
            onChange={(event) => setMagnet(event.target.value)}
            placeholder="Paste a magnet link or infohash"
            autoComplete="off"
            spellCheck="false"
            disabled={busy}
          />
          <button
            className={`magnet-submit ${ready ? "ready" : ""}`}
            type="submit"
            aria-label="Open"
            disabled={busy}
          >
            <Icon name="arrow" size={18} />
          </button>
        </div>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </form>
      <button
        type="button"
        className="file-pick"
        disabled={busy}
        onClick={() => input.current?.click()}
      >
        <Icon name="file" size={18} />
        Choose a .torrent file…
        <small>up to 2 MB</small>
      </button>
      <input
        ref={input}
        type="file"
        accept=".torrent,application/x-bittorrent"
        hidden
        onChange={(event) => {
          fileSelected(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
    </section>
  );
}
function Empty({
  icon,
  title,
  detail,
  compact = false,
}: {
  icon: IconName;
  title: string;
  detail: string;
  compact?: boolean;
}) {
  return (
    <div className={`empty ${compact ? "compact-empty" : ""}`}>
      <span className="empty-icon">
        <Icon name={icon} size={26} />
      </span>
      <div>
        <h3>{title}</h3>
        <p>{detail}</p>
      </div>
    </div>
  );
}
function ReportForm({
  resourceId,
  onSuccess,
  onError,
}: {
  resourceId: string;
  onSuccess: () => void;
  onError: (message: string) => void;
}) {
  const [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false);
  return (
    <details className="report-form">
      <summary>Report content</summary>
      <p className="fine-print">
        This report is saved privately for your server administrator.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          void api("/api/abuse", {
            method: "POST",
            body: JSON.stringify({ resourceId, reason }),
          })
            .then(() => {
              setReason("");
              onSuccess();
            })
            .catch((e) => onError(message(e)))
            .finally(() => setBusy(false));
        }}
      >
        <label htmlFor="report-reason">
          Reason
          <textarea
            id="report-reason"
            minLength={10}
            maxLength={4000}
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            required
          />
        </label>
        <button className="button" disabled={busy}>
          {busy ? "Submitting…" : "Submit report"}
        </button>
      </form>
    </details>
  );
}
// Long lists page instead of scrolling. On desktop a page holds as many rows
// as fit the space left on screen; on phones, where the page scrolls, ten.
const FITS_SCREEN = "(min-width: 761px) and (min-height: 640px)";
const ROW_HEIGHT = { file: 60 };
function usePages<T>(items: T[], rowHeight: number) {
  const box = useRef<HTMLDivElement>(null);
  const [perPage, setPerPage] = useState(10);
  const [page, setPage] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => {
      if (!matchMedia(FITS_SCREEN).matches || !el.closest(".fit"))
        return setPerPage(10);
      // the panel's own padding and a table's header row are not rows
      const head =
        el.querySelector("thead")?.getBoundingClientRect().height ?? 0;
      setPerPage(
        Math.max(3, Math.floor((el.clientHeight - head - 14) / rowHeight)),
      );
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, [rowHeight, items.length > 0]);
  const pages = Math.max(1, Math.ceil(items.length / perPage));
  const current = Math.min(page, pages - 1);
  return {
    box,
    page: current,
    pages,
    setPage,
    perPage,
    rows: items.slice(current * perPage, (current + 1) * perPage),
  };
}
/** first, last, and the pages either side of the current one */
function pageNumbers(page: number, pages: number) {
  const keep = new Set([0, pages - 1, page - 1, page, page + 1]);
  const out: Array<number | null> = [];
  let last = -1;
  for (let n = 0; n < pages; n++)
    if (keep.has(n)) {
      if (n - last > 1) out.push(null);
      out.push(n);
      last = n;
    }
  return out;
}
function Pager({
  page,
  pages,
  perPage,
  total,
  onPage,
}: {
  page: number;
  pages: number;
  perPage: number;
  total: number;
  onPage: (page: number) => void;
}) {
  if (pages <= 1) return null;
  return (
    <nav className="pager" aria-label="Pages">
      <span className="pager-count">
        {page * perPage + 1}–{Math.min(total, (page + 1) * perPage)} of {total}
      </span>
      <span className="pager-pages">
        <button
          className="round-button small"
          aria-label="Previous page"
          disabled={page === 0}
          onClick={() => onPage(page - 1)}
        >
          <Icon name="chevron" size={16} style={{ transform: "scaleX(-1)" }} />
        </button>
        {pageNumbers(page, pages).map((n, i) =>
          n === null ? (
            <span key={`gap${i}`} className="pager-gap">
              …
            </span>
          ) : (
            <button
              key={n}
              className={`pager-number ${n === page ? "active" : ""}`}
              aria-label={`Page ${n + 1}`}
              aria-current={n === page ? "page" : undefined}
              onClick={() => onPage(n)}
            >
              {n + 1}
            </button>
          ),
        )}
        <button
          className="round-button small"
          aria-label="Next page"
          disabled={page === pages - 1}
          onClick={() => onPage(page + 1)}
        >
          <Icon name="chevron" size={16} />
        </button>
      </span>
    </nav>
  );
}
function SortSelect<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<[T, string]>;
  onChange: (value: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const selected = Math.max(
    0,
    options.findIndex(([option]) => option === value),
  );
  useEffect(() => {
    if (!open) return;
    list.current?.focus();
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    addEventListener("pointerdown", close);
    return () => removeEventListener("pointerdown", close);
  }, [open]);
  const show = () => {
    setActive(selected);
    setOpen(true);
  };
  const choose = (index: number) => {
    onChange(options[index][0]);
    setOpen(false);
    button.current?.focus();
  };
  const onKey = (event: KeyboardEvent) => {
    const last = options.length - 1;
    const move: Record<string, number> = {
      ArrowDown: Math.min(last, active + 1),
      ArrowUp: Math.max(0, active - 1),
      Home: 0,
      End: last,
    };
    if (event.key in move) setActive(move[event.key]);
    else if (event.key === "Enter" || event.key === " ") choose(active);
    else if (event.key === "Escape") {
      setOpen(false);
      button.current?.focus();
    } else if (event.key === "Tab") setOpen(false);
    else return;
    event.preventDefault();
  };
  return (
    <div className="sort-menu" ref={root}>
      <button
        ref={button}
        type="button"
        className="sort-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            show();
          }
        }}
      >
        <span className="sort-label">Sort</span>
        {options[selected][1]}
        <Icon
          name="chevron"
          size={15}
          style={{ transform: `rotate(${open ? -90 : 90}deg)` }}
        />
      </button>
      {open && (
        <ul
          ref={list}
          id={`${id}-list`}
          className="sort-list"
          role="listbox"
          aria-label="Sort by"
          tabIndex={-1}
          aria-activedescendant={`${id}-${active}`}
          onKeyDown={onKey}
        >
          {options.map(([option, label], index) => (
            <li
              key={option}
              id={`${id}-${index}`}
              role="option"
              aria-selected={option === value}
              className={index === active ? "active" : ""}
              onPointerEnter={() => setActive(index)}
              onClick={() => choose(index)}
            >
              {label}
              {option === value && <Icon name="check" size={16} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
const byName = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
type FileSort = "name" | "size-desc" | "size-asc" | "type";
const fileSorts: Array<[FileSort, string]> = [
  ["name", "Name A–Z"],
  ["size-desc", "Largest first"],
  ["size-asc", "Smallest first"],
  ["type", "Type"],
];

interface DownloadItem {
  id: string;
  name: string;
  url: string;
  /** ISO time it was requested */
  at: string;
  /** the name the server knows this request by, to ask how it went */
  tag?: string;
  /** how it ended, once the server said */
  ended?: "done" | "stopped";
  endedAt?: string;
}
/** GET /api/downloads: a tagged download still sending, or how it ended */
type DownloadState =
  | { state: "sending"; done: number; total: number | null; rate: number }
  | { state: "done" | "stopped"; at: string };
type DownloadLive = Extract<DownloadState, { state: "sending" }>;
// a download not heard of in this long (the server restarted, or the browser
// never started it) stops being asked about
const DOWNLOAD_WATCH = 6 * 3600 * 1000;
// Downloads are remembered per account in this browser. The URLs are app
// routes that still need the session cookie, so nothing secret is stored.
const MAX_SAVED_DOWNLOADS = 200;
const downloadsKey = (userId: string) => `torrently.downloads.${userId}`;
function loadDownloads(userId: string): DownloadItem[] {
  try {
    const saved = JSON.parse(
      localStorage.getItem(downloadsKey(userId)) ?? "[]",
    );
    return Array.isArray(saved)
      ? saved.filter(
          (item): item is DownloadItem =>
            typeof item?.id === "string" &&
            typeof item.name === "string" &&
            typeof item.url === "string" &&
            item.url.startsWith("/api/") &&
            !Number.isNaN(Date.parse(item.at)),
        )
      : [];
  } catch {
    return [];
  }
}
function saveDownloads(userId: string, items: DownloadItem[]) {
  try {
    localStorage.setItem(downloadsKey(userId), JSON.stringify(items));
  } catch {
    // storage full or blocked: the list still works until the page reloads
  }
}
/** Saves the list as a spreadsheet file to look over, print or keep. */
function exportDownloads(items: DownloadItem[]) {
  const cell = (value: string) => {
    // a leading = + - @ would run as a formula when the file is opened
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const rows = [
    ["File", "Kind", "Requested", "Link"],
    ...items.map((item) => [
      item.name,
      item.id.endsWith(":archive") ? "ZIP" : "File",
      new Date(item.at).toLocaleString(),
      new URL(item.url, location.origin).href,
    ]),
  ];
  // the byte-order mark tells Excel the file is UTF-8
  const csv = "﻿" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
  const url = URL.createObjectURL(
    new Blob([csv], { type: "text/csv;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = `torrently-downloads-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** today: the time; earlier: the date and time */
function requestedAt(iso: string) {
  const date = new Date(iso);
  const time = date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}
const resumeAt = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const discoverLists = [
  { id: "trending", label: "Trending now" },
  { id: "top_rated", label: "Top rated" },
  { id: "now_playing", label: "In theaters" },
] as const;
type DiscoverList = (typeof discoverLists)[number]["id"];
const tmdbPage = (movie: DiscoverItem) =>
  `https://www.themoviedb.org/movie/${movie.id}`;
// not out yet, so no torrents and no real score: say when instead
function comingOn(movie: DiscoverItem) {
  const today = new Date().toISOString().slice(0, 10);
  if (movie.released && movie.released <= today) return null;
  if (!movie.released)
    return movie.year ? null : <span className="coming">Upcoming</span>;
  const date = new Date(`${movie.released}T00:00`);
  const label = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year:
      date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
  return <span className="coming">Coming {label}</span>;
}
// a billboard of this week's top movie with the torrent bar in it, then
// poster rows; without TMDB it is just the heading and the bar
function Discover({
  children,
  userId,
  onWatch,
}: {
  children: ReactNode;
  userId: string;
  onWatch: (pick: Watching) => void;
}) {
  const [movie, setMovie] = useState<DiscoverItem | null>(null);
  const [rows, setRows] = useState<
    Partial<Record<DiscoverList, DiscoverItem[] | "failed">>
  >({});
  useEffect(() => {
    const cancel = new AbortController();
    for (const { id } of discoverLists)
      api<DiscoverItem[]>(`/api/discover/${id}`, {}, cancel.signal)
        .then((items) => setRows((now) => ({ ...now, [id]: items })))
        .catch(() => {
          if (!cancel.signal.aborted)
            setRows((now) => ({ ...now, [id]: "failed" }));
        });
    return () => cancel.abort();
  }, []);
  const [backdropReady, setBackdropReady] = useState(false);
  const trending = rows.trending;
  const hero = Array.isArray(trending)
    ? trending.find((movie) => movie.backdrop)
    : undefined;
  // every poster the rows hold, once each, for the wall behind the intro
  const settled = discoverLists.every(({ id }) => rows[id] !== undefined);
  const posters = [
    ...new Set(
      discoverLists.flatMap(({ id }) => {
        const list = rows[id];
        return Array.isArray(list) ? list.map((item) => item.poster) : [];
      }),
    ),
  ]
    .filter(Boolean)
    // ponytail: 24 is a request budget, not a look: a first visit fetches
    // these before the rows would, under the 120-a-minute per-user limit;
    // raise it if that limit goes up
    .slice(0, 24);
  // dark while the lists load, like the billboard; gone if TMDB is off
  const drifting = !settled || posters.length > 0;
  // the wall goes at the end of the shell: after its wash, so it paints over
  // that, and outside main and .discover, whose page-in transform and
  // container query would trap an absolute layer. Spans the window from
  // #root, under the rail and top bar. The shell is there once this mounts.
  const [shell, setShell] = useState<Element | null>(null);
  useEffect(() => setShell(document.querySelector(".app-shell")), []);
  return (
    <div className={`discover ${drifting ? "drifting" : ""}`}>
      {drifting &&
        shell &&
        createPortal(
          <div className="poster-drift" aria-hidden="true">
            {settled && (
              <div className="poster-drift-cols">
                {Array.from({ length: 9 }, (_, column) => {
                  const strip = Array.from(
                    { length: 7 },
                    (_, row) =>
                      posters[(column * 7 + row * 3) % posters.length],
                  );
                  return (
                    <div key={column} className="poster-drift-col">
                      {/* the strip twice over, so the loop has no seam */}
                      {[...strip, ...strip].map((poster, index) => (
                        <img
                          key={index}
                          src={`/api/image/w342/${poster}`}
                          alt=""
                          decoding="async"
                        />
                      ))}
                    </div>
                  );
                })}
              </div>
            )}
          </div>,
          shell,
        )}
      {children}
      {/* this week's top movie; an empty dark frame holds its place while
          the list loads, and nothing shows if TMDB is off */}
      {(trending === undefined || hero) && (
        <section
          className={`billboard ${backdropReady ? "ready" : ""}`}
          aria-label={
            hero ? `Featured: ${hero.title}` : "Loading featured movie"
          }
          aria-busy={!hero}
        >
          {hero && (
            <>
              <img
                className="billboard-img"
                src={`/api/image/w1280/${hero.backdrop}`}
                alt=""
                onLoad={() => setBackdropReady(true)}
              />
              <div className="billboard-body">
                <span className="billboard-kicker">#1 trending this week</span>
                <h2 className="billboard-title">{hero.title}</h2>
                <p className="billboard-meta">
                  <span className="billboard-rating">
                    <Icon name="star" size={13} />
                    {hero.rating.toFixed(1)}
                  </span>
                  {hero.year && <span>{hero.year}</span>}
                  <button type="button" onClick={() => setMovie(hero)}>
                    More info
                    <Icon name="arrow" size={14} />
                  </button>
                </p>
                {hero.overview && (
                  <p className="billboard-overview">{hero.overview}</p>
                )}
              </div>
            </>
          )}
        </section>
      )}
      {discoverLists.map(({ id, label }) =>
        rows[id] === "failed" ? null : (
          <PosterRow
            key={id}
            title={label}
            items={rows[id] as DiscoverItem[] | undefined}
            onSelect={setMovie}
          />
        ),
      )}
      {movie && (
        <MovieDialog
          key={movie.id}
          movie={movie}
          userId={userId}
          onClose={() => setMovie(null)}
          onWatch={onWatch}
          onMore={setMovie}
        />
      )}
    </div>
  );
}
// movies saved with the bookmark in the movie sheet, newest first
// a billboard that takes turns, Netflix-style: which one shows, which stills
// have loaded (one ahead of the furthest shown, never the whole reel), and a
// hold while a pointer or focus is on it. Reduced motion never auto-advances.
function useReel(count: number, every = 8000) {
  const [turn, setTurn] = useState(0);
  const [reached, setReached] = useState(0);
  const [loaded, setLoaded] = useState<Record<string, boolean>>({});
  const [holding, setHolding] = useState(false);
  const at = count ? turn % count : 0;
  const show = (next: number) => {
    setTurn(next);
    setReached((far) => Math.max(far, next));
  };
  useEffect(() => {
    if (holding || count < 2 || matchMedia(REDUCE).matches) return;
    const timer = setInterval(() => {
      if (!document.hidden) show((at + 1) % count);
    }, every);
    return () => clearInterval(timer);
  }, [holding, count, at, every]);
  return {
    at,
    show,
    /** whether still `i` should be in the page yet */
    near: (i: number) => i <= reached + 1,
    loaded: (key: string | number) => !!loaded[key],
    markLoaded: (key: string | number) =>
      setLoaded((now) => ({ ...now, [key]: true })),
    hold: {
      onPointerEnter: () => setHolding(true),
      onPointerLeave: () => setHolding(false),
      onFocus: () => setHolding(true),
      onBlur: () => setHolding(false),
    },
  };
}
type ListSort = "added" | "title" | "rating" | "year";
const listSorts: Array<[ListSort, string]> = [
  ["added", "Recently added"],
  ["title", "Title A–Z"],
  ["rating", "Highest rated"],
  ["year", "Newest release"],
];
const listSortKey = (userId: string) => `torrently.listSort.${userId}`;
function WatchList({
  userId,
  onWatch,
  onBrowse,
}: {
  userId: string;
  onWatch: (pick: Watching) => void;
  onBrowse: () => void;
}) {
  const [marks, setMarks] = useState(() => loadMarks(userId));
  const [movie, setMovie] = useState<{
    item: DiscoverItem;
    start?: "streams";
  } | null>(null);
  // the viewer's last choice, kept in this browser like the marks
  const [sort, setSort] = useState<ListSort>(() => {
    try {
      const value = localStorage.getItem(listSortKey(userId));
      return listSorts.some(([id]) => id === value)
        ? (value as ListSort)
        : "added";
    } catch {
      return "added";
    }
  });
  const pickSort = (next: ListSort) => {
    setSort(next);
    try {
      localStorage.setItem(listSortKey(userId), next);
    } catch {
      // storage blocked: the order holds until the page is left
    }
  };
  const saved = Object.values(marks)
    .filter((mark) => mark.watchlist && mark.movie)
    .map((mark) => mark.movie!)
    .reverse();
  // the newest saves with a still take turns at the top, Netflix-style
  const reel = saved.filter((item) => item.backdrop).slice(0, 6);
  const turns = useReel(reel.length);
  const featured = reel[turns.at];
  const sorted =
    sort === "added"
      ? saved
      : [...saved].sort((a, b) =>
          sort === "title"
            ? byName(a.title, b.title)
            : sort === "rating"
              ? b.rating - a.rating
              : (b.released ?? b.year ?? "").localeCompare(
                  a.released ?? a.year ?? "",
                ),
        );
  const unsave = (item: DiscoverItem) => {
    const mark = loadMarks(userId)[item.id] ?? {};
    saveMark(userId, item, { ...mark, watchlist: false });
    setMarks(loadMarks(userId));
  };
  return (
    <>
      {featured ? (
        <section
          className="flix-billboard"
          aria-labelledby="watchlist-featured"
          {...turns.hold}
        >
          {reel.map(
            (item, i) =>
              turns.near(i) && (
                <img
                  key={item.id}
                  className={`flix-billboard-art fade ${i === turns.at && turns.loaded(item.id) ? "active" : ""}`}
                  src={`/api/image/w1280/${item.backdrop}`}
                  alt=""
                  onLoad={() => turns.markLoaded(item.id)}
                />
              ),
          )}
          {/* a new key per film, so its words rise in again */}
          <div className="flix-billboard-copy" key={featured.id}>
            <p className="flix-kicker">On your watch list</p>
            <h1 id="watchlist-featured">{featured.title}</h1>
            <p className="watch-meta">
              {featured.rating > 0 && (
                <span className="watch-score">
                  <Icon name="star" size={14} />
                  {featured.rating.toFixed(1)}
                </span>
              )}
              {featured.year && <span>{featured.year}</span>}
            </p>
            {featured.overview && (
              <p className="flix-overview">{featured.overview}</p>
            )}
            <div className="flix-actions">
              <button
                className="flix-button white"
                onClick={() => setMovie({ item: featured, start: "streams" })}
              >
                <Icon name="play" size={20} />
                Find streams
              </button>
              <button
                className="flix-button grey"
                onClick={() => setMovie({ item: featured })}
              >
                <Icon name="info" size={19} />
                Details
              </button>
            </div>
          </div>
          {reel.length > 1 && (
            <div
              className="hero-dots flix-dots"
              role="tablist"
              aria-label="On your watch list"
            >
              {reel.map((item, i) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={i === turns.at}
                  aria-label={item.title}
                  onClick={() => turns.show(i)}
                />
              ))}
            </div>
          )}
        </section>
      ) : saved.length ? (
        <div className="page-heading compact-heading">
          <h1>Watch list</h1>
          <p>Movies you saved, and the torrents you starred.</p>
        </div>
      ) : (
        // nothing saved: an invitation, its posters one tap from the bookmark
        <Welcome
          id="watchlist-welcome"
          heading={
            <>
              Save it now. <span>Watch it later.</span>
            </>
          }
          lede="Tap the bookmark on any film and it waits here, ready when you are."
          userId={userId}
          onWatch={onWatch}
          onClosed={() => setMarks(loadMarks(userId))}
          actions={
            <button className="welcome-button primary" onClick={onBrowse}>
              <Icon name="library" size={18} />
              Browse the library
            </button>
          }
        />
      )}
      {saved.length > 0 && (
        <section className="flix-row" aria-labelledby="watchlist-saved">
          <div className="flix-row-head">
            <h2 id="watchlist-saved">
              My list <span className="flix-count">{saved.length}</span>
            </h2>
            {saved.length > 1 && (
              <SortSelect
                value={sort}
                options={listSorts}
                onChange={pickSort}
              />
            )}
          </div>
          <div className="flix-grid">
            {sorted.map((item) => (
              <div className="flix-card" key={item.id}>
                <button
                  className="flix-card-main"
                  aria-label={`${item.title}, details`}
                  onClick={() => setMovie({ item })}
                >
                  <span className="flix-card-art">
                    <img
                      src={
                        item.backdrop
                          ? `/api/image/w780/${item.backdrop}`
                          : `/api/image/w342/${item.poster}`
                      }
                      alt=""
                      loading="lazy"
                    />
                    <span className="flix-card-play" aria-hidden="true">
                      <Icon name="play" size={18} />
                    </span>
                  </span>
                  <strong>{item.title}</strong>
                  <small>
                    {comingOn(item) ?? item.year}
                    {!comingOn(item) && item.rating > 0 && (
                      <> · ★ {item.rating.toFixed(1)}</>
                    )}
                  </small>
                </button>
                <button
                  className="flix-card-remove"
                  aria-label={`Remove ${item.title} from your watch list`}
                  title="Remove from watch list"
                  onClick={() => unsave(item)}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
      {movie && (
        <MovieDialog
          key={movie.item.id}
          movie={movie.item}
          start={movie.start}
          userId={userId}
          onClose={() => {
            setMovie(null);
            // an unsave in the sheet takes the movie off the list
            setMarks(loadMarks(userId));
          }}
          onWatch={onWatch}
        />
      )}
    </>
  );
}
function MovieCard({
  movie,
  rank,
  style,
  onSelect,
}: {
  movie: DiscoverItem;
  /** a top-ten place: a big numeral beside the poster, no caption */
  rank?: number;
  style?: CSSProperties;
  onSelect: (movie: DiscoverItem) => void;
}) {
  const coming = comingOn(movie);
  return (
    <button
      type="button"
      className="open-card"
      style={style}
      aria-label={rank ? `${rank}. ${movie.title}` : undefined}
      onClick={() => onSelect(movie)}
    >
      {rank && (
        <span className="rank" aria-hidden="true">
          {rank}
        </span>
      )}
      <Poster
        title={movie.title}
        year={movie.year}
        src={`/api/image/w342/${movie.poster}`}
      />
      {!rank && (
        <span className="open-card-text">
          <strong>{movie.title}</strong>
          <small>
            {coming ?? movie.year}
            {!coming && movie.rating > 0 && (
              <span className="open-card-rating">
                <Icon name="star" size={11} />
                {movie.rating.toFixed(1)}
              </span>
            )}
          </small>
        </span>
      )}
    </button>
  );
}
function PosterRow({
  title,
  items,
  ranked = false,
  wide = false,
  onSelect,
  onMore,
}: {
  title: string;
  items?: DiscoverItem[];
  ranked?: boolean;
  /** landscape stills instead of posters */
  wide?: boolean;
  onSelect: (movie: DiscoverItem) => void;
  /** opens the whole list as a grid */
  onMore?: () => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  // an arrow with nowhere to go steps out, or its invisible strip would
  // swallow clicks on the first (or last) poster
  const [ends, setEnds] = useState({ start: true, end: true });
  const measure = () => {
    const row = track.current;
    if (!row) return;
    // mandatory snap parks the row a couple of pixels off its true ends
    const start = row.scrollLeft <= 8,
      end = row.scrollLeft + row.clientWidth >= row.scrollWidth - 8;
    setEnds((now) =>
      now.start === start && now.end === end ? now : { start, end },
    );
  };
  useEffect(() => {
    measure();
    const row = track.current;
    if (!row) return;
    const resize = new ResizeObserver(measure);
    resize.observe(row);
    return () => resize.disconnect();
  }, [items]);
  const page = (direction: 1 | -1) =>
    track.current?.scrollBy({
      left: direction * track.current.clientWidth * 0.9,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  return (
    <section
      className={`poster-row ${ranked ? "ranked" : ""} ${wide ? "wide" : ""}`}
      aria-label={title}
    >
      <div className="poster-row-head">
        <h2>{title}</h2>
        {onMore && (
          <button type="button" className="poster-row-more" onClick={onMore}>
            View all
            <Icon name="arrow" size={13} />
          </button>
        )}
      </div>
      <div className="poster-row-frame">
        <button
          className="poster-row-arrow prev"
          aria-label={`Scroll ${title} back`}
          hidden={ends.start}
          onClick={() => page(-1)}
        >
          <Icon name="chevron" size={34} />
        </button>
        <div
          className="poster-row-track"
          ref={track}
          aria-busy={!items}
          onScroll={measure}
        >
          {items
            ? items.map((movie, index) =>
                wide ? (
                  <WideCard key={movie.id} movie={movie} onSelect={onSelect} />
                ) : (
                  <MovieCard
                    key={movie.id}
                    movie={movie}
                    rank={ranked ? index + 1 : undefined}
                    onSelect={onSelect}
                  />
                ),
              )
            : Array.from({ length: 7 }, (_, i) =>
                wide ? (
                  <span
                    key={i}
                    className="wide-card skeleton"
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    key={i}
                    className="open-card skeleton"
                    aria-hidden="true"
                  >
                    <span className="poster" />
                  </span>
                ),
              )}
        </div>
        <button
          className="poster-row-arrow next"
          aria-label={`Scroll ${title} forward`}
          hidden={ends.end}
          onClick={() => page(1)}
        >
          <Icon name="chevron" size={34} />
        </button>
      </div>
    </section>
  );
}
// the library page: a catalogue to find films in, not a shelf of saved
// torrents. A hero of the week's top film leads; search and genres sit
// under it and narrow the page to one grid that keeps going; the rows are
// for the nights you do not know what you want yet
const browseRows = [
  { id: "popular", label: "Popular on Torrently" },
  { id: "now_playing", label: "In theaters now" },
  { id: "top_rated", label: "Critically acclaimed" },
] as const;
const genres = [
  { id: "action", label: "Action" },
  { id: "adventure", label: "Adventure" },
  { id: "science_fiction", label: "Sci-fi" },
  { id: "fantasy", label: "Fantasy" },
  { id: "thriller", label: "Thriller" },
  { id: "crime", label: "Crime" },
  { id: "mystery", label: "Mystery" },
  { id: "horror", label: "Horror" },
  { id: "comedy", label: "Comedy" },
  { id: "romance", label: "Romance" },
  { id: "drama", label: "Drama" },
  { id: "animation", label: "Animation" },
  { id: "family", label: "Family" },
  { id: "documentary", label: "Documentary" },
] as const;
type Genre = (typeof genres)[number]["id"];
type BrowseList =
  "trending" | "all" | (typeof browseRows)[number]["id"] | Genre;
// original languages worth a filter, by ISO 639-1 code
const languages = [
  ["en", "English"],
  ["hi", "Hindi"],
  ["ta", "Tamil"],
  ["te", "Telugu"],
  ["ml", "Malayalam"],
  ["kn", "Kannada"],
  ["bn", "Bengali"],
  ["mr", "Marathi"],
  ["pa", "Punjabi"],
  ["ko", "Korean"],
  ["ja", "Japanese"],
  ["zh", "Chinese"],
  ["th", "Thai"],
  ["id", "Indonesian"],
  ["tl", "Filipino"],
  ["es", "Spanish"],
  ["pt", "Portuguese"],
  ["fr", "French"],
  ["de", "German"],
  ["it", "Italian"],
  ["ru", "Russian"],
  ["tr", "Turkish"],
  ["ar", "Arabic"],
  ["fa", "Persian"],
] as const;
const REDUCE = "(prefers-reduced-motion: reduce)";
const PAGE = 20;
// a grid that grows a TMDB page at a time: the first page is the row's own
// list; "Show more" appends the next until a short page says that is all
interface Pile {
  items: DiscoverItem[];
  page: number;
  done: boolean;
  busy: boolean;
}
function Browse({
  userId,
  onWatch,
}: {
  userId: string;
  onWatch: (pick: Watching) => void;
}) {
  const [movie, setMovie] = useState<{
    item: DiscoverItem;
    start?: "streams";
  } | null>(null);
  const open = (item: DiscoverItem) => setMovie({ item });
  // keyed by list, or "list|lang" once a language narrows it
  const [rows, setRows] = useState<Record<string, DiscoverItem[] | "failed">>(
    {},
  );
  // lists load when first needed: the rows at once, a genre when chosen
  const cancel = useRef(new AbortController());
  // the lists already asked for; a ref, since asking is a side effect and
  // a state updater may run twice
  const asked = useRef(new Set<string>());
  const load = useCallback((id: BrowseList, lang = "") => {
    const slot = lang ? `${id}|${lang}` : id;
    if (asked.current.has(slot)) return;
    asked.current.add(slot);
    // the request keeps its own signal: a later mount's controller is not it
    const { signal } = cancel.current;
    api<DiscoverItem[]>(
      `/api/discover/${id}${lang ? `?lang=${lang}` : ""}`,
      {},
      signal,
    )
      .then((items) => setRows((next) => ({ ...next, [slot]: items })))
      .catch(() => {
        if (!signal.aborted) setRows((next) => ({ ...next, [slot]: "failed" }));
      });
  }, []);
  useEffect(() => {
    // a fresh controller per mount: in development React mounts twice, and
    // reusing the one the first unmount aborted cancelled every request
    // after it, leaving the page empty
    const controller = new AbortController();
    cancel.current = controller;
    load("trending");
    for (const { id } of browseRows) load(id);
    return () => {
      controller.abort();
      asked.current.clear();
    };
  }, [load]);
  // what the grid shows: a genre from the chips, or a row's "View all"
  const [pick, setPick] = useState<{ id: BrowseList; label: string } | null>(
    null,
  );
  // the original language, over whatever genre or row is picked; with
  // nothing picked it opens the whole catalogue in that language
  const [lang, setLang] = useState("");
  const langName = languages.find(([code]) => code === lang)?.[1];
  useEffect(() => {
    if (pick) load(pick.id, lang);
    else if (lang) load("all", lang);
  }, [pick, lang, load]);
  const [query, setQuery] = useState("");
  const typed = query.trim();
  // the last answer stays up, dimmed, while the next one is on its way
  const [found, setFound] = useState<{
    query: string;
    items: DiscoverItem[] | "failed";
  }>();
  useEffect(() => {
    if (!typed) {
      setFound(undefined);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        api<DiscoverItem[]>(
          `/api/search?q=${encodeURIComponent(typed)}`,
          {},
          controller.signal,
        )
          .then((items) => setFound({ query: typed, items }))
          .catch(() => {
            if (!controller.signal.aborted)
              setFound({ query: typed, items: "failed" });
          }),
      250,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [typed]);
  // pages two and up, per list or search, appended under the first
  const [piles, setPiles] = useState<Record<string, Pile>>({});
  const more = (key: string, url: (page: number) => string) => {
    const pile = piles[key] ?? { items: [], page: 1, done: false, busy: false };
    if (pile.busy || pile.done) return;
    setPiles((now) => ({ ...now, [key]: { ...pile, busy: true } }));
    const page = pile.page + 1;
    const { signal } = cancel.current;
    api<DiscoverItem[]>(url(page), {}, signal)
      .then((items) =>
        setPiles((now) => ({
          ...now,
          [key]: {
            items: [...pile.items, ...items],
            page,
            done: items.length < PAGE,
            busy: false,
          },
        })),
      )
      .catch(() => {
        if (!signal.aborted)
          setPiles((now) => ({ ...now, [key]: { ...pile, busy: false } }));
      });
  };
  // "/" anywhere on the page goes to the search, like GitHub and YouTube
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        event.key !== "/" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        target?.closest("input, textarea, [contenteditable]")
      )
        return;
      event.preventDefault();
      input.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const trending = rows.trending;
  const featured = Array.isArray(trending)
    ? trending.filter((item) => item.backdrop).slice(0, 5)
    : [];
  const offline =
    trending === "failed" &&
    browseRows.every(({ id }) => rows[id] === "failed");
  // a language with no pick browses everything in that language
  const shown = pick ?? (lang ? { id: "all" as const, label: "" } : null);
  const focused = !!typed || !!shown;
  // the grid: its key for paging, its first page, and the pile under it
  const slot = shown ? (lang ? `${shown.id}|${lang}` : shown.id) : undefined;
  const key = typed ? `search:${found?.query ?? typed}` : slot;
  const first = typed ? found?.items : slot ? rows[slot] : undefined;
  const heading = typed
    ? "Results"
    : [langName, shown?.label || (lang ? "movies" : "")]
        .filter(Boolean)
        .join(" ");
  const pile = key ? piles[key] : undefined;
  const gridItems = Array.isArray(first)
    ? [...first, ...(pile?.items ?? [])]
    : undefined;
  const showMore = Array.isArray(first) && first.length >= PAGE && !pile?.done;
  const moreUrl = (page: number) =>
    typed
      ? `/api/search?q=${encodeURIComponent(found!.query)}&page=${page}`
      : `/api/discover/${shown!.id}?page=${page}${lang ? `&lang=${lang}` : ""}`;
  const genre =
    pick && genres.some((item) => item.id === pick.id)
      ? (pick.id as Genre)
      : null;
  const viewAll = (id: BrowseList, label: string) => {
    setPick({ id, label });
    scrollTo({
      top: 0,
      behavior: matchMedia(REDUCE).matches ? "auto" : "smooth",
    });
  };
  return (
    <div className={`browse ${focused ? "focused" : ""}`}>
      <h1 className="sr-only">Library</h1>
      {/* the hero folds away while the page is being used */}
      {(trending === undefined || featured.length > 0) && (
        <div className="hero-fold" aria-hidden={focused || undefined}>
          <div>
            <Hero
              items={featured}
              paused={!!movie || focused}
              onPlay={(item) => setMovie({ item, start: "streams" })}
              onInfo={open}
            />
          </div>
        </div>
      )}
      <div className="browse-bar">
        <label className="finder">
          <Icon name="search" size={18} />
          <input
            ref={input}
            type="search"
            aria-label="Search movies"
            placeholder="Search titles"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setQuery("");
                event.currentTarget.blur();
              }
            }}
            autoComplete="off"
            spellCheck={false}
          />
          {typed ? (
            <button
              type="button"
              className="finder-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                input.current?.focus();
              }}
            >
              <Icon name="close" size={14} />
            </button>
          ) : (
            <kbd aria-hidden="true">/</kbd>
          )}
        </label>
        <LangMenu value={lang} onChange={setLang} />
        <GenreChips
          value={genre}
          onChange={(next) =>
            setPick(
              next
                ? { id: next, label: genres.find((g) => g.id === next)!.label }
                : null,
            )
          }
        />
      </div>
      {typed || shown ? (
        <section
          key={key}
          className="browse-section"
          aria-label={typed ? `Results for ${typed}` : heading}
          aria-busy={typed ? found?.query !== typed : first === undefined}
        >
          {first === "failed" ? (
            <Empty
              icon="search"
              title={
                typed ? "Search is unavailable" : `${heading} is unavailable`
              }
              detail="TMDB did not answer. Try again in a moment."
            />
          ) : typed && gridItems?.length === 0 ? (
            <Empty
              icon="search"
              title={`No movies match “${found!.query}”`}
              detail="Check the spelling, or try fewer words."
            />
          ) : (
            <>
              <div className="browse-head">
                <h2>{heading}</h2>
                {gridItems && (
                  <small>
                    {gridItems.length}
                    {showMore ? "+" : ""}
                    {typed ? ` for “${found!.query}”` : " titles"}
                  </small>
                )}
                {!typed && genre === null && (
                  <button
                    type="button"
                    className="browse-back"
                    onClick={() => {
                      setPick(null);
                      setLang("");
                    }}
                  >
                    <Icon name="close" size={14} />
                    Back
                  </button>
                )}
              </div>
              <WideGrid
                items={gridItems}
                stale={!!typed && !!found && found.query !== typed}
                onSelect={open}
              />
              {showMore && (
                <button
                  type="button"
                  className="button show-more"
                  disabled={pile?.busy}
                  onClick={() => more(key!, moreUrl)}
                >
                  {pile?.busy ? "Loading…" : "Show more"}
                </button>
              )}
            </>
          )}
        </section>
      ) : offline ? (
        <Empty
          icon="search"
          title="Nothing to browse right now"
          detail="Movie listings come from TMDB, which is not configured or not answering on this server."
        />
      ) : (
        <>
          {trending !== "failed" && (
            <PosterRow
              title="Top 10 movies this week"
              ranked
              items={trending?.slice(0, 10)}
              onSelect={open}
            />
          )}
          {browseRows.map(({ id, label }) =>
            rows[id] === "failed" ? null : (
              <PosterRow
                key={id}
                title={label}
                wide
                items={rows[id] as DiscoverItem[] | undefined}
                onSelect={open}
                onMore={() => viewAll(id, label)}
              />
            ),
          )}
        </>
      )}
      {movie && (
        <MovieDialog
          key={movie.item.id}
          movie={movie.item}
          start={movie.start}
          userId={userId}
          onClose={() => setMovie(null)}
          onWatch={onWatch}
          onMore={open}
        />
      )}
    </div>
  );
}
// the week's top films, one at a time, full width and fading into the
// page below; the copy sits bottom-left over its own shadow, with Play and
// More info. It turns every ten seconds unless a hand or a dialog holds it.
function Hero({
  items,
  paused,
  onPlay,
  onInfo,
}: {
  items: DiscoverItem[];
  paused: boolean;
  onPlay: (movie: DiscoverItem) => void;
  onInfo: (movie: DiscoverItem) => void;
}) {
  const [index, setIndex] = useState(0);
  // one backdrop ahead of the furthest shown, never all five at once
  const [reached, setReached] = useState(0);
  const [loaded, setLoaded] = useState<Record<number, boolean>>({});
  const show = (next: number) => {
    setIndex(next);
    setReached((far) => Math.max(far, next));
  };
  useEffect(() => {
    if (paused || items.length < 2 || matchMedia(REDUCE).matches) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      show((index + 1) % items.length);
    }, 10000);
    return () => clearInterval(timer);
  }, [paused, items.length, index]);
  const movie = items[index];
  const coming = movie ? comingOn(movie) : null;
  return (
    <section
      className="hero"
      aria-label={
        movie ? `Featured: ${movie.title}` : "Loading featured movies"
      }
      aria-busy={!movie}
    >
      {items.map(
        (item, i) =>
          i <= reached + 1 && (
            <img
              key={item.id}
              className={`hero-img ${i === index && loaded[item.id] ? "active" : ""}`}
              src={`/api/image/w1280/${item.backdrop}`}
              alt=""
              onLoad={() => setLoaded((now) => ({ ...now, [item.id]: true }))}
            />
          ),
      )}
      {movie && (
        <div className="hero-copy" key={movie.id}>
          <h2 className="hero-title">{movie.title}</h2>
          <p className="hero-meta">
            <span className="hero-rank">#{index + 1} in movies this week</span>
            {coming ?? (
              <>
                {movie.rating > 0 && (
                  <span className="open-card-rating">
                    <Icon name="star" size={13} />
                    {movie.rating.toFixed(1)}
                  </span>
                )}
                {movie.year && <span>{movie.year}</span>}
              </>
            )}
          </p>
          {movie.overview && <p className="hero-overview">{movie.overview}</p>}
          <div className="hero-actions">
            <button
              type="button"
              className="hero-play"
              onClick={() => onPlay(movie)}
            >
              <Icon name="play" size={18} />
              Play
            </button>
            <button
              type="button"
              className="hero-info"
              onClick={() => onInfo(movie)}
            >
              <Icon name="info" size={18} />
              More info
            </button>
          </div>
        </div>
      )}
      {items.length > 1 && (
        <div className="hero-dots" role="tablist" aria-label="Featured">
          {items.map((item, i) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={i === index}
              aria-label={item.title}
              onClick={() => show(i)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
// genre pills in a scrolling row; a white pill slides between the chosen
// ones instead of each chip recolouring on its own
function GenreChips({
  value,
  onChange,
}: {
  value: Genre | null;
  onChange: (genre: Genre | null) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ x: number; w: number }>();
  useLayoutEffect(() => {
    const active = track.current?.querySelector<HTMLElement>(
      '[aria-pressed="true"]',
    );
    if (!active) return;
    setPill({ x: active.offsetLeft, w: active.offsetWidth });
    active.scrollIntoView({
      block: "nearest",
      inline: "center",
      behavior: matchMedia(REDUCE).matches ? "auto" : "smooth",
    });
  }, [value]);
  const chips: Array<{ id: Genre | null; label: string }> = [
    { id: null, label: "All" },
    ...genres,
  ];
  return (
    <div className="genres" role="group" aria-label="Genre">
      <div className="genres-track" ref={track}>
        {pill && (
          <span
            className="genres-pill"
            aria-hidden="true"
            style={
              { "--x": `${pill.x}px`, "--w": `${pill.w}px` } as CSSProperties
            }
          />
        )}
        {chips.map((chip) => (
          <button
            key={chip.id ?? "all"}
            type="button"
            className="chip"
            aria-pressed={chip.id === value}
            onClick={() => onChange(chip.id)}
          >
            {chip.label}
          </button>
        ))}
      </div>
    </div>
  );
}
// the language, in the same glass menu as the stream filters: one pick, a
// search over the list, Escape or a click away to close
function LangMenu({
  value,
  onChange,
}: {
  value: string;
  onChange: (code: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    // opened from the foot of the first screen, the list would hang below it
    wrap.current?.querySelector(".dd-pop")?.scrollIntoView({
      block: "nearest",
      behavior: matchMedia(REDUCE).matches ? "auto" : "smooth",
    });
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const name = languages.find(([code]) => code === value)?.[1];
  const query = search.trim().toLowerCase();
  const pick = (code: string) => {
    onChange(code);
    setOpen(false);
    setSearch("");
  };
  return (
    <div
      className="dd-wrap lang"
      ref={wrap}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        wrap.current?.querySelector<HTMLElement>(".dd")?.focus();
      }}
    >
      <button
        type="button"
        className={`dd ${value ? "set" : ""} ${open ? "open" : ""}`}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen(!open)}
      >
        {name ? <b>{name}</b> : "Any language"}
        <Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="dd-pop">
          <label className="dd-search">
            <Icon name="search" size={14} />
            <input
              autoFocus
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={`Search ${languages.length} languages`}
              aria-label="Search languages"
            />
          </label>
          <div role="listbox" aria-label="Language">
            {[["", "Any language"] as const, ...languages]
              .filter(([, label]) => label.toLowerCase().includes(query))
              .map(([code, label]) => (
                <button
                  key={code || "any"}
                  type="button"
                  role="option"
                  aria-selected={code === value}
                  className="dd-opt"
                  onClick={() => pick(code)}
                >
                  <span className="dd-box" aria-hidden="true">
                    <Icon name="check" size={10} />
                  </span>
                  <span className="dd-label">{label}</span>
                </button>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}
// a landscape card: the backdrop with the title on it, the poster when a
// film has no backdrop
function WideCard({
  movie,
  style,
  onSelect,
}: {
  movie: DiscoverItem;
  style?: CSSProperties;
  onSelect: (movie: DiscoverItem) => void;
}) {
  const coming = comingOn(movie);
  return (
    <button
      type="button"
      className={`wide-card ${movie.backdrop ? "" : "tall"}`}
      style={style}
      onClick={() => onSelect(movie)}
    >
      <img
        src={
          movie.backdrop
            ? `/api/image/w780/${movie.backdrop}`
            : `/api/image/w342/${movie.poster}`
        }
        alt=""
        loading="lazy"
        decoding="async"
      />
      <span className="wide-card-text">
        <strong>{movie.title}</strong>
        <small>
          {coming ?? movie.year}
          {!coming && movie.rating > 0 && (
            <span className="open-card-rating">
              <Icon name="star" size={11} />
              {movie.rating.toFixed(1)}
            </span>
          )}
        </small>
      </span>
    </button>
  );
}
function WideGrid({
  items,
  stale = false,
  onSelect,
}: {
  items?: DiscoverItem[];
  stale?: boolean;
  onSelect: (movie: DiscoverItem) => void;
}) {
  return (
    <div className={`wide-grid ${stale ? "stale" : ""}`}>
      {items
        ? items.map((item, i) => (
            <WideCard
              key={item.id}
              movie={item}
              style={{ "--i": Math.min(i % PAGE, 11) } as CSSProperties}
              onSelect={onSelect}
            />
          ))
        : Array.from({ length: 12 }, (_, i) => (
            <span key={i} className="wide-card skeleton" aria-hidden="true" />
          ))}
    </div>
  );
}
// Watched, rating and watchlist are remembered per account in this browser
// ponytail: localStorage like downloads; a table when they need to sync
interface MovieMark {
  watched?: boolean;
  watchlist?: boolean;
  rating?: number;
  /** a copy of the card, so the watch list can show it without TMDB */
  movie?: DiscoverItem;
}
const marksKey = (userId: string) => `torrently.movies.${userId}`;
function loadMarks(userId: string): Record<string, MovieMark> {
  try {
    const saved = JSON.parse(localStorage.getItem(marksKey(userId)) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved)
      ? saved
      : {};
  } catch {
    return {};
  }
}
function saveMark(userId: string, movie: DiscoverItem, next: MovieMark) {
  const marks = loadMarks(userId);
  if (next.watched || next.watchlist || next.rating)
    marks[movie.id] = { ...next, movie };
  else delete marks[movie.id];
  try {
    localStorage.setItem(marksKey(userId), JSON.stringify(marks));
  } catch {
    // storage blocked: the mark lasts until the page is left
  }
}
/** a stream picked in the movie sheet, and what the sheet had loaded */
interface Watching {
  /** none when a pasted link's name matched nothing on TMDB */
  movie?: DiscoverItem;
  /** the title and year read from the torrent's name */
  named?: { title: string; year?: number };
  stream: MovieStream;
  release: string;
  detail?: MovieDetail;
  streams: MovieStream[];
  /** set when the page is for a torrent already opened from a magnet link */
  resource?: Resource;
}
const magnetOf = (stream: MovieStream, release: string) =>
  `magnet:?xt=urn:btih:${stream.infoHash}&dn=${encodeURIComponent(release)}`;
/** a file on the Streams tab */
interface NowPlaying {
  resource: Resource;
  file: TorrentFile;
}
// the film a torrent was streamed for, so history shows its poster, kept
// per account in this browser like the marks
const artKey = (userId: string) => `torrently.art.${userId}`;
function loadArt(userId: string): Record<string, DiscoverItem> {
  try {
    const saved = JSON.parse(localStorage.getItem(artKey(userId)) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved)
      ? saved
      : {};
  } catch {
    return {};
  }
}
function saveArt(userId: string, resourceId: string, movie: DiscoverItem) {
  try {
    localStorage.setItem(
      artKey(userId),
      JSON.stringify({ ...loadArt(userId), [resourceId]: movie }),
    );
  } catch {
    // storage blocked: history falls back to the torrent name
  }
}
// the film itself, past samples and extras
const largestVideo = (resource: Resource) =>
  resource.files
    .filter((file) => file.kind === "video")
    .sort((a, b) => b.size - a.size)[0];
// an addon title is a release name, then a line or two of seeds/size/source
const streamLines = (stream: MovieStream) =>
  (stream.title || stream.name).split("\n").filter(Boolean);
// every version is the same film, so name one by what differs: "1080p WEB-DL"
const tagLabels = (stream: MovieStream, name: string) =>
  stream.tags
    .filter((tag) => tag.startsWith(`${name}:`))
    .map((tag) => tag.slice(name.length + 1));
const versionName = (stream: MovieStream) =>
  [...tagLabels(stream, "quality"), ...tagLabels(stream, "source")].join(" ");
const audioLine = (stream: MovieStream) => {
  const langs = tagLabels(stream, "lang");
  const lead =
    langs.length === 2
      ? "Dual audio — "
      : langs.length > 2
        ? "Multi audio — "
        : "";
  return langs.length ? lead + langs.join(", ") : undefined;
};
// Torrentio-style "⚙️ 1337x" names the tracker
const tracker = (stream: MovieStream) =>
  /⚙️?\s*([^\n]+)/u.exec(stream.title)?.[1].trim();
const codecName = (stream: MovieStream) =>
  tagLabels(stream, "video").find((label) => /HEVC|H\.264/.test(label));
// Apple TV-style format badges; the first is the resolution class
const formats = (stream: MovieStream) => {
  const [quality] = tagLabels(stream, "quality");
  const video = tagLabels(stream, "video");
  return [
    quality && (quality === "4K" ? "4K" : quality === "480p" ? "SD" : "HD"),
    video.includes("DV") && "Dolby Vision",
    video.includes("HDR") && "HDR",
    codecName(stream),
    tagLabels(stream, "audio")[0],
  ].filter((badge): badge is string => !!badge);
};
// seeds as signal bars, read at a glance like the status bar
function SeedBars({ seeds }: { seeds: number }) {
  const on = seeds >= 300 ? 4 : seeds >= 150 ? 3 : seeds >= 50 ? 2 : 1;
  return (
    <span className={`seed-bars ${on === 1 ? "weak" : ""}`} aria-hidden="true">
      {[1, 2, 3, 4].map((bar) => (
        <i key={bar} className={bar <= on ? "on" : undefined} />
      ))}
    </span>
  );
}
// the top stream under the current sort, as one glass card whose title plays it
function BestMatch({
  stream,
  why,
  fallback,
  onPick,
}: {
  stream: MovieStream;
  why: string;
  fallback: string;
  onPick: (stream: MovieStream, release: string) => void;
}) {
  const [release = fallback] = streamLines(stream);
  const badges = formats(stream);
  const where = tracker(stream);
  return (
    <section className="movie-best" aria-label="Best match">
      <span className="movie-best-why">
        <Icon name="star" size={12} />
        Best match · {why.toLowerCase()}
      </span>
      <h3 title={release}>
        <button type="button" onClick={() => onPick(stream, release)}>
          {versionName(stream) || release}
        </button>
      </h3>
      {audioLine(stream) && <p>{audioLine(stream)}</p>}
      {badges.length > 0 && (
        <span className="movie-formats">
          {badges.map((badge) => (
            <span key={badge}>{badge}</span>
          ))}
        </span>
      )}
      <span className="movie-best-stats">
        {stream.bytes !== undefined && <b>{bytes(stream.bytes)}</b>}
        {stream.seeds !== undefined && (
          <span>
            <SeedBars seeds={stream.seeds} />
            <b>{stream.seeds}</b> seeds
          </span>
        )}
        {where && <span>{where}</span>}
      </span>
    </section>
  );
}
// stream tags are "group:label" from the server; picks OR within a group and
// AND across groups
const filterGroups = ["addon", "quality", "video", "source", "lang"];
const group = (tag: string) => tag.slice(0, tag.indexOf(":"));
const hevc = (stream: MovieStream) => stream.tags.includes("video:HEVC");
const hdr = (stream: MovieStream) =>
  stream.tags.includes("video:HDR") || stream.tags.includes("video:DV");
const runtimeLabel = (minutes: number) =>
  minutes >= 60
    ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    : `${minutes}m`;
const filterMenus = [
  // Dolby Vision sits with quality but filters as its own group
  {
    id: "quality",
    label: "Quality",
    has: (tag: string) => group(tag) === "quality" || tag === "video:DV",
  },
  {
    id: "source",
    label: "Source",
    has: (tag: string) => group(tag) === "source",
  },
  { id: "lang", label: "Audio", has: (tag: string) => group(tag) === "lang" },
  { id: "addon", label: "Addon", has: (tag: string) => group(tag) === "addon" },
];
// size steps in GB (the slider moves between them, so small files get room)
const SIZE_STEPS = [0, 0.5, 1, 2, 4, 8, 16, 32, 64, Infinity];
const ANY_SIZE: [number, number] = [0, SIZE_STEPS.length - 1];
const sizePresets: [number, number][] = [
  ANY_SIZE,
  [0, 2],
  [2, 4],
  [4, 6],
  [6, 9],
];
const gbLabel = (gb: number) => (gb < 1 ? `${gb * 1000} MB` : `${gb} GB`);
const sizeLabel = ([lo, hi]: [number, number]) =>
  lo === 0 && hi === 9
    ? "Any size"
    : hi === 9
      ? `${gbLabel(SIZE_STEPS[lo])}+`
      : lo === 0
        ? `Under ${gbLabel(SIZE_STEPS[hi])}`
        : `${SIZE_STEPS[lo]}–${gbLabel(SIZE_STEPS[hi])}`;
const qualityRank = (stream: MovieStream) => {
  const tag = stream.tags.find((t) => group(t) === "quality");
  return tag ? ["4K", "1080p", "720p", "480p"].indexOf(tag.slice(8)) : 9;
};
const bySeeds = (a: MovieStream, b: MovieStream) =>
  (b.seeds ?? -1) - (a.seeds ?? -1);
const streamSorts = {
  seeds: { label: "Most seeds", compare: bySeeds },
  small: {
    label: "Smallest",
    compare: (a: MovieStream, b: MovieStream) =>
      (a.bytes ?? Infinity) - (b.bytes ?? Infinity),
  },
  large: {
    label: "Largest",
    compare: (a: MovieStream, b: MovieStream) =>
      (b.bytes ?? -1) - (a.bytes ?? -1),
  },
  quality: {
    label: "Best quality",
    compare: (a: MovieStream, b: MovieStream) =>
      qualityRank(a) - qualityRank(b) || bySeeds(a, b),
  },
};
// the viewer's stream preferences from Settings, kept in this browser per
// account like the movie marks
const QUALITY_PREFS = ["4K", "1080p", "720p", "Other"] as const;
type QualityPref = (typeof QUALITY_PREFS)[number];
interface StreamPrefs {
  qualities: { id: QualityPref; on: boolean }[];
  /** "" shows every language */
  language: string;
}
const prefsKey = (userId: string) => `torrently.streamPrefs.${userId}`;
function loadPrefs(userId: string): StreamPrefs {
  let saved: Partial<StreamPrefs> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(prefsKey(userId)) ?? "null");
  } catch {
    // unreadable or blocked storage: the defaults below
  }
  const known = (Array.isArray(saved?.qualities) ? saved.qualities : [])
    .filter((q) => QUALITY_PREFS.includes(q?.id))
    .map((q) => ({ id: q.id, on: q.on !== false }));
  return {
    // a quality an older save lacks joins at the end, switched on
    qualities: [
      ...known,
      ...QUALITY_PREFS.filter((id) => !known.some((q) => q.id === id)).map(
        (id) => ({ id, on: true }),
      ),
    ],
    language: typeof saved?.language === "string" ? saved.language : "",
  };
}
const qualityOf = (stream: MovieStream): QualityPref => {
  const tag = stream.tags.find((t) => group(t) === "quality")?.slice(8);
  return tag === "4K" || tag === "1080p" || tag === "720p" ? tag : "Other";
};
// streams that name no language are kept: most English releases carry no flag
const prefersStream = (prefs: StreamPrefs, stream: MovieStream) =>
  prefs.qualities.some((q) => q.on && q.id === qualityOf(stream)) &&
  (!prefs.language ||
    !stream.tags.some((t) => group(t) === "lang") ||
    stream.tags.includes(`lang:${prefs.language}`));
// the stream list with its filter bar: dropdowns, size, HEVC/HDR, sort
type Review = MovieDetail["reviews"][number];
const reviewTone = (rating: number) =>
  rating >= 7 ? "high" : rating >= 4 ? "mid" : "low";
const reviewScore = (rating: number) =>
  Number.isInteger(rating) ? String(rating) : rating.toFixed(1);
// a review long enough that four lines won't hold it gets "Read more"
// ponytail: guessed from its length, measure the clamp if it misfires
function ReviewCard({ review, tone }: { review: Review; tone?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <li className={`review-card ${tone ?? ""}`}>
      <header>
        <strong>{review.author}</strong>
        {review.rating !== undefined && (
          <span
            className={`review-score ${reviewTone(review.rating)}`}
            aria-label={`${reviewScore(review.rating)} out of 10`}
          >
            {reviewScore(review.rating)}
          </span>
        )}
      </header>
      <p className={open ? "open" : ""}>{review.content}</p>
      {review.content.length > 240 && (
        <button className="review-more" onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Read more"}
        </button>
      )}
    </li>
  );
}
// the reviews page: who loved it beside who didn't, a bar of the split over
// both, and the reviews with no score set apart under them
function ReviewsPanel({ reviews }: { reviews: Review[] }) {
  const ids = useId();
  const byScore = (a: Review, b: Review) => b.rating! - a.rating!;
  const scored = reviews.filter((r) => r.rating !== undefined);
  const loved = scored.filter((r) => r.rating! >= 7).sort(byScore);
  const critical = scored.filter((r) => r.rating! < 7).sort(byScore);
  const mixed = critical.filter((r) => r.rating! >= 4).length;
  const unscored = reviews.filter((r) => r.rating === undefined);
  const verdict = !scored.length
    ? null
    : !critical.length
      ? ["Loved,", "across the board."]
      : !loved.length
        ? ["It didn't land.", "Not with these viewers."]
        : loved.length > critical.length
          ? ["Mostly won over.", "Not everyone."]
          : loved.length < critical.length
            ? ["Mostly unconvinced.", "A few fans."]
            : ["Split right down", "the middle."];
  const groups = [
    { key: "loved", title: "Loved it", tone: "high", list: loved },
    { key: "critical", title: "Didn't land", tone: "low", list: critical },
  ].filter((group) => group.list.length);
  return (
    <div className="review-split">
      {verdict && (
        <section className="review-verdict" aria-label="How reviewers split">
          <h3>
            {verdict[0]} <span>{verdict[1]}</span>
          </h3>
          <div className="review-bar" aria-hidden="true">
            {[
              ["high", loved.length],
              ["mid", mixed],
              ["low", critical.length - mixed],
            ].map(
              ([tone, count]) =>
                !!count && (
                  <span
                    key={tone}
                    className={tone as string}
                    style={{ flex: count }}
                  />
                ),
            )}
          </div>
          <p className="review-legend">
            <span>
              <strong className="high">{loved.length}</strong> scored it 7 or
              more
            </span>
            <span>
              <strong className="low">{critical.length}</strong> scored it under
              7
            </span>
          </p>
        </section>
      )}
      {groups.length > 0 && (
        <div className="review-columns">
          {groups.map((group) => (
            <section
              key={group.key}
              className="review-group"
              aria-labelledby={`${ids}-${group.key}`}
            >
              <h4 id={`${ids}-${group.key}`} className={group.tone}>
                {group.title}
              </h4>
              <ul>
                {group.list.map((review, i) => (
                  <ReviewCard key={i} review={review} tone={group.tone} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {unscored.length > 0 && (
        <section
          className="review-unscored"
          aria-labelledby={`${ids}-unscored`}
        >
          <h4 id={`${ids}-unscored`}>No score given</h4>
          <ul>
            {unscored.map((review, i) => (
              <ReviewCard key={i} review={review} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
function StreamsPanel({
  streams,
  fallback,
  prefs,
  onPick,
}: {
  streams: MovieStream[];
  fallback: string;
  prefs: StreamPrefs;
  onPick: (stream: MovieStream, release: string) => void;
}) {
  // preferences apply until the viewer drops their token for this movie
  const [usePrefs, setUsePrefs] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  const [size, setSize] = useState<[number, number]>(ANY_SIZE);
  const [showHevc, setShowHevc] = useState(true);
  const [showHdr, setShowHdr] = useState(true);
  const [sort, setSort] = useState<keyof typeof streamSorts>("seeds");
  const [menu, setMenu] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const away = (event: PointerEvent) => {
      if (!(event.target as Element).closest?.(".dd-wrap")) setMenu(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menu]);
  // a menu that would spill past the dialog opens leftward from its button
  useLayoutEffect(() => {
    const pop = bar.current?.querySelector<HTMLElement>(".dd-pop");
    const edge = bar.current?.getBoundingClientRect().right;
    if (pop && edge && pop.getBoundingClientRect().right > edge)
      pop.classList.add("flip");
  }, [menu]);
  const sizeOn = size[0] !== ANY_SIZE[0] || size[1] !== ANY_SIZE[1];
  const inSize = (stream: MovieStream) =>
    stream.bytes !== undefined &&
    stream.bytes >= SIZE_STEPS[size[0]] * 1e9 &&
    stream.bytes < SIZE_STEPS[size[1]] * 1e9;
  // `skip` leaves one menu's own picks out, so its counts show what a pick adds
  const passes = (stream: MovieStream, skip: string[] = []) =>
    (!usePrefs || prefersStream(prefs, stream)) &&
    (showHevc || !hevc(stream)) &&
    (showHdr || !hdr(stream)) &&
    (skip.includes("size") || !sizeOn || inSize(stream)) &&
    filterGroups.every((name) => {
      if (skip.includes(name)) return true;
      const wanted = picked.filter((tag) => group(tag) === name);
      return !wanted.length || wanted.some((tag) => stream.tags.includes(tag));
    });
  // "Best quality" follows the order the viewer set in Settings
  const preferred = (stream: MovieStream) =>
    prefs.qualities.findIndex((q) => q.id === qualityOf(stream));
  const shown = streams
    .filter((stream) => passes(stream))
    .sort(
      sort === "quality"
        ? (a, b) => preferred(a) - preferred(b) || bySeeds(a, b)
        : streamSorts[sort].compare,
    );
  const toggle = (tag: string) =>
    setPicked(
      picked.includes(tag) ? picked.filter((t) => t !== tag) : [...picked, tag],
    );
  const clearAll = () => {
    setUsePrefs(false);
    setPicked([]);
    setSize(ANY_SIZE);
    setShowHevc(true);
    setShowHdr(true);
  };
  const open = (id: string) => {
    setSearch("");
    setMenu(menu === id ? null : id);
  };
  const allTags = [...new Set(streams.flatMap((stream) => stream.tags))];
  const label = (tag: string) => tag.slice(tag.indexOf(":") + 1);
  const tokens = [
    ...(usePrefs && streams.some((stream) => !prefersStream(prefs, stream))
      ? [
          {
            key: "prefs",
            text: "Your preferences",
            off: () => setUsePrefs(false),
          },
        ]
      : []),
    ...picked.map((tag) => ({
      key: tag,
      text: label(tag),
      off: () => toggle(tag),
    })),
    ...(sizeOn
      ? [{ key: "size", text: sizeLabel(size), off: () => setSize(ANY_SIZE) }]
      : []),
    ...(showHevc
      ? []
      : [{ key: "hevc", text: "No HEVC", off: () => setShowHevc(true) }]),
    ...(showHdr
      ? []
      : [{ key: "hdr", text: "No HDR", off: () => setShowHdr(true) }]),
  ];
  const chevron = <Icon name="chevron" size={14} />;
  // size histogram: streams per step, counted without the size filter itself
  const bins = SIZE_STEPS.slice(0, -1).map(
    (low, i) =>
      streams.filter(
        (stream) =>
          passes(stream, ["size"]) &&
          stream.bytes !== undefined &&
          stream.bytes >= low * 1e9 &&
          stream.bytes < SIZE_STEPS[i + 1] * 1e9,
      ).length,
  );
  const tallest = Math.max(1, ...bins);
  return (
    <>
      <div
        className="movie-filters"
        ref={bar}
        onKeyDown={(event) => {
          // Escape closes the open menu, not the whole dialog
          if (event.key !== "Escape" || !menu) return;
          event.preventDefault();
          event.stopPropagation();
          bar.current?.querySelector<HTMLElement>(".dd.open")?.focus();
          setMenu(null);
        }}
      >
        {filterMenus.map(({ id, label: name, has }) => {
          const options = allTags.filter(has);
          if (!options.length) return null;
          const chosen = picked.filter(has);
          const skip = [...new Set(options.map(group))];
          const query = search.trim().toLowerCase();
          return (
            <div className="dd-wrap" key={id}>
              <button
                className={`dd ${chosen.length ? "set" : ""} ${menu === id ? "open" : ""}`}
                aria-expanded={menu === id}
                aria-haspopup="listbox"
                onClick={() => open(id)}
              >
                {name}
                {chosen.length > 0 && <b>{chosen.map(label).join(", ")}</b>}
                {chevron}
              </button>
              {menu === id && (
                <div className="dd-pop">
                  {options.length > 8 && (
                    <label className="dd-search">
                      <Icon name="search" size={14} />
                      <input
                        autoFocus
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        placeholder={`Search ${options.length} ${name === "Audio" ? "languages" : "options"}`}
                        aria-label={`Search ${name.toLowerCase()}`}
                      />
                    </label>
                  )}
                  <div
                    role="listbox"
                    aria-multiselectable="true"
                    aria-label={name}
                  >
                    {options
                      .filter((tag) => label(tag).toLowerCase().includes(query))
                      .map((tag) => {
                        const count = streams.filter(
                          (stream) =>
                            passes(stream, skip) && stream.tags.includes(tag),
                        ).length;
                        return (
                          <button
                            key={tag}
                            role="option"
                            aria-selected={picked.includes(tag)}
                            className="dd-opt"
                            onClick={() => toggle(tag)}
                          >
                            <span className="dd-box" aria-hidden="true">
                              <Icon name="check" size={10} />
                            </span>
                            <span className="dd-label">
                              {tag === "video:DV" ? "Dolby Vision" : label(tag)}
                            </span>
                            <small>{count}</small>
                          </button>
                        );
                      })}
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {streams.some((stream) => stream.bytes !== undefined) && (
          <div className="dd-wrap">
            <button
              className={`dd ${sizeOn ? "set" : ""} ${menu === "size" ? "open" : ""}`}
              aria-expanded={menu === "size"}
              onClick={() => open("size")}
            >
              Size
              {sizeOn && <b>{sizeLabel(size)}</b>}
              {chevron}
            </button>
            {menu === "size" && (
              <div
                className="dd-pop size-pop"
                role="group"
                aria-label="File size"
              >
                <div className="size-bars" aria-hidden="true">
                  {bins.map((count, i) => (
                    <span
                      key={i}
                      className={i >= size[0] && i < size[1] ? "on" : ""}
                      style={{
                        height: `${Math.max(4, (count / tallest) * 100)}%`,
                      }}
                    />
                  ))}
                </div>
                <div className="size-range">
                  <input
                    type="range"
                    min={0}
                    max={SIZE_STEPS.length - 1}
                    value={size[0]}
                    aria-label="Smallest size"
                    aria-valuetext={gbLabel(SIZE_STEPS[size[0]])}
                    onChange={(event) =>
                      setSize([
                        Math.min(+event.target.value, size[1] - 1),
                        size[1],
                      ])
                    }
                  />
                  <input
                    type="range"
                    min={0}
                    max={SIZE_STEPS.length - 1}
                    value={size[1]}
                    aria-label="Largest size"
                    aria-valuetext={
                      size[1] === 9 ? "No limit" : gbLabel(SIZE_STEPS[size[1]])
                    }
                    onChange={(event) =>
                      setSize([
                        size[0],
                        Math.max(+event.target.value, size[0] + 1),
                      ])
                    }
                  />
                </div>
                <p className="size-now">
                  {sizeLabel(size)}
                  <small>
                    {streams.filter((stream) => passes(stream)).length} match
                  </small>
                </p>
                <div className="size-presets">
                  {sizePresets.map((range) => (
                    <button
                      key={range.join()}
                      aria-pressed={
                        range[0] === size[0] && range[1] === size[1]
                      }
                      onClick={() => setSize(range)}
                    >
                      {range === ANY_SIZE ? "Any" : sizeLabel(range)}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
        <span className="movie-filters-gap" />
        <span className="movie-switches">
          {(
            [
              [
                "HEVC",
                hevc,
                showHevc,
                setShowHevc,
                "may not play in every browser",
              ],
              [
                "HDR",
                hdr,
                showHdr,
                setShowHdr,
                "looks washed out on SDR screens",
              ],
            ] as const
          ).map(
            ([name, test, on, set, why]) =>
              streams.some(test) && (
                <label
                  key={name}
                  className="movie-switch"
                  title={`${name} ${why}`}
                >
                  <input
                    type="checkbox"
                    role="switch"
                    checked={on}
                    onChange={() => set(!on)}
                  />
                  {name}
                </label>
              ),
          )}
        </span>
      </div>
      {tokens.length > 0 && (
        <div className="movie-tokens">
          {tokens.map((token) => (
            <button
              key={token.key}
              onClick={token.off}
              aria-label={`Remove ${token.text}`}
            >
              {token.text}
              <Icon name="close" size={11} />
            </button>
          ))}
          <button className="movie-more" onClick={clearAll}>
            Clear all
          </button>
        </div>
      )}
      <div className="movie-results">
        <span>
          <b>{shown.length}</b> of {streams.length} streams
        </span>
        <div className="movie-sort" role="radiogroup" aria-label="Sort streams">
          {Object.entries(streamSorts).map(([id, { label: name }]) => (
            <button
              key={id}
              role="radio"
              aria-checked={sort === id}
              onClick={() => setSort(id as keyof typeof streamSorts)}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      {!shown.length ? (
        <p className="movie-empty">
          No streams match these filters.
          <button className="movie-more" onClick={clearAll}>
            Clear filters
          </button>
        </p>
      ) : (
        <>
          <BestMatch
            stream={shown[0]}
            why={streamSorts[sort].label}
            fallback={fallback}
            onPick={onPick}
          />
          {shown.length > 1 && (
            <>
              <h3 className="movie-others">Other versions</h3>
              <ul className="movie-streams">
                {shown.slice(1).map((stream) => {
                  const [release = fallback] = streamLines(stream);
                  const name = versionName(stream);
                  const codec = codecName(stream);
                  return (
                    <li key={stream.infoHash}>
                      <button
                        title={release}
                        onClick={() => onPick(stream, release)}
                      >
                        <span className="movie-version">
                          <strong>
                            {name
                              ? codec
                                ? `${name} · ${codec}`
                                : name
                              : release}
                          </strong>
                          <small>
                            {audioLine(stream) ?? "Audio not listed"}
                          </small>
                        </span>
                        <span className="movie-stream-stats">
                          {stream.bytes !== undefined && bytes(stream.bytes)}
                          {stream.seeds !== undefined && (
                            <span>
                              <SeedBars seeds={stream.seeds} />
                              {stream.seeds}
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </>
      )}
    </>
  );
}
// a movie's details, the viewer's marks, and torrents the addons found for it
function MovieDialog({
  movie,
  userId,
  onClose,
  onWatch,
  onMore,
  start,
}: {
  movie: DiscoverItem;
  userId: string;
  onClose: () => void;
  onWatch: (pick: Watching) => void;
  /** a pick from "More like this": the caller swaps the dialog to it */
  onMore?: (movie: DiscoverItem) => void;
  /** "Play" on the billboard lands on the streams page */
  start?: "streams";
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  // undefined while loading: the row holds its place with blank posters
  const [related, setRelated] = useState<DiscoverItem[] | "failed">();
  useEffect(() => {
    if (!onMore) return;
    const cancel = new AbortController();
    api<DiscoverItem[]>(`/api/movie/${movie.id}/related`, {}, cancel.signal)
      .then(setRelated)
      .catch(() => {
        if (!cancel.signal.aborted) setRelated("failed");
      });
    return () => cancel.abort();
  }, [movie.id, onMore]);
  const titleId = useId();
  // the streams page pushes over the details, like a navigation stack
  const [view, setView] = useState<"details" | "streams" | "reviews">(
    start ?? "details",
  );
  const [moved, setMoved] = useState(false);
  const [detail, setDetail] = useState<MovieDetail | "failed">();
  // "off" means the user has no addons and the server no indexers
  const [found, setFound] = useState<MovieStream[] | "off" | "failed">();
  const [expanded, setExpanded] = useState(false);
  // the art settles in when it arrives, not on a timer that may finish first
  const [artReady, setArtReady] = useState(false);
  const [mark, setMark] = useState<MovieMark>(
    () => loadMarks(userId)[movie.id] ?? {},
  );
  const [prefs] = useState(() => loadPrefs(userId));
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    const cancel = new AbortController();
    api<MovieDetail>(`/api/movie/${movie.id}`, {}, cancel.signal)
      .then(setDetail)
      .catch(() => {
        if (cancel.signal.aborted) return;
        setDetail("failed");
        setFound("failed");
      });
    return () => cancel.abort();
  }, [movie.id]);
  // the user's own addons, asked by this browser; an install from the
  // picker changes the list and the sheet looks again
  const addons = useAddons(userId);
  const [picker, setPicker] = useState(false);
  const imdbId = typeof detail === "object" ? detail.imdbId : undefined;
  useEffect(() => {
    if (typeof detail !== "object" || addons === undefined) return;
    if (!imdbId) return setFound([]);
    if (addons === "failed") return setFound("failed");
    const cancel = new AbortController();
    setFound(undefined);
    findStreams(addons, imdbId, cancel.signal)
      .then((value) => !cancel.signal.aborted && setFound(value))
      .catch(() => !cancel.signal.aborted && setFound("failed"));
    return () => cancel.abort();
  }, [detail, imdbId, addons]);
  const update = (next: MovieMark) => {
    setMark(next);
    saveMark(userId, movie, next);
  };
  const info = typeof detail === "object" ? detail : undefined;
  const streamList = Array.isArray(found) ? found : [];
  const reviews = info?.reviews ?? [];
  const close = () => dialog.current?.close();
  const facts = [
    info?.genres.slice(0, 2).join(" · "),
    info?.runtime ? runtimeLabel(info.runtime) : "",
  ].filter(Boolean);
  const go = (next: typeof view) => {
    // hold the sheet's height so a shorter page doesn't jump it mid-slide
    const sheet = dialog.current;
    if (sheet && !moved) sheet.style.minHeight = `${sheet.offsetHeight}px`;
    setView(next);
    setMoved(true);
    dialog.current?.scrollTo({ top: 0 });
  };
  const closeButton = (
    <button className="movie-close" aria-label="Close" onClick={close}>
      <Icon name="close" size={16} />
    </button>
  );
  // the streams and reviews pages step back to the details instead
  const backButton = (
    <button
      className="movie-close movie-back"
      aria-label="Back to details"
      title="Back to details"
      onClick={() => go("details")}
    >
      <Icon name="back" size={18} />
    </button>
  );
  return (
    <dialog
      ref={dialog}
      className="movie-dialog"
      // the poster, blurred by the sheets, tints the whole dialog
      style={
        { "--art": `url(/api/image/w342/${movie.poster})` } as CSSProperties
      }
      aria-labelledby={titleId}
      onClose={onClose}
      // Escape on the streams page steps back instead of closing
      onCancel={(event) => {
        if (view === "details") return;
        event.preventDefault();
        go("details");
      }}
      // a click on the dimmed backdrop lands on the dialog itself
      onClick={(event) => event.target === event.currentTarget && close()}
    >
      {/* both pages stay mounted so the stream filters survive a trip back */}
      <div
        className="movie-sheet movie-view back"
        hidden={view !== "details"}
        data-moved={moved || undefined}
      >
        {closeButton}
        <div className="movie-hero">
          {/* without a backdrop the poster fills the frame */}
          <img
            src={
              movie.backdrop
                ? `/api/image/w1280/${movie.backdrop}`
                : `/api/image/w342/${movie.poster}`
            }
            alt=""
            data-ready={artReady || undefined}
            onLoad={() => setArtReady(true)}
          />
          <div className="movie-title">
            <p>Movie{movie.year && ` · ${movie.year}`}</p>
            <h2 id={view === "details" ? titleId : undefined}>{movie.title}</h2>
          </div>
        </div>
        <div className="movie-actions">
          <button className="movie-play" onClick={() => go("streams")}>
            <Icon name="play" size={15} />
            Find streams
            {/* the badge holds its place while loading so the pill never jumps */}
            {(found === undefined || Array.isArray(found)) && (
              <small
                // a fresh element per state, so the count fades in
                key={found === undefined ? "wait" : "count"}
                className={found === undefined ? "wait" : ""}
                aria-label={
                  found === undefined ? "Looking for streams" : undefined
                }
              >
                {Array.isArray(found) && found.length}
              </small>
            )}
          </button>
          <button
            className="movie-round movie-save"
            aria-label={
              mark.watchlist ? "Saved to watch list" : "Save to watch list"
            }
            title={
              mark.watchlist ? "Saved to watch list" : "Save to watch list"
            }
            aria-pressed={!!mark.watchlist}
            onClick={() => update({ ...mark, watchlist: !mark.watchlist })}
          >
            <Icon name="bookmark" size={18} />
          </button>
          <button className="movie-pill" onClick={() => go("reviews")}>
            Reviews
            {!!info?.reviews.length && <small>{info.reviews.length}</small>}
          </button>
          <p className="movie-facts">
            {movie.rating > 0 ? (
              <span className="movie-score">
                <Icon name="star" size={12} />
                {movie.rating.toFixed(1)}
              </span>
            ) : (
              <span className="movie-badge" title="Not yet rated">
                NR
              </span>
            )}
            {facts.map((fact) => (
              <span key={fact}>{fact}</span>
            ))}
          </p>
        </div>
        <div className="movie-body">
          <div>
            {movie.overview && (
              <p className={`movie-overview ${expanded ? "open" : ""}`}>
                {movie.overview}
              </p>
            )}
            {movie.overview.length > 240 && (
              <button
                className="movie-more"
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? "Less" : "More"}
              </button>
            )}
          </div>
          <div className="movie-credits">
            <dl>
              {/* the credits hold their room while they load, so the sheet
                  doesn't grow under the viewer a moment after it opens */}
              {detail === undefined && (
                <>
                  <div aria-hidden="true">
                    <dt>Director</dt>
                    <dd>
                      <span className="credit-line" style={{ width: "55%" }} />
                    </dd>
                  </div>
                  <div aria-hidden="true">
                    <dt>Cast</dt>
                    <dd className="movie-cast">
                      <span className="credit-line" />
                      <span className="credit-line" />
                      <span className="credit-line" style={{ width: "70%" }} />
                    </dd>
                  </div>
                </>
              )}
              {/* both rows stay once loaded, even empty, so a film without
                  a listed director or cast doesn't shrink the sheet */}
              {detail !== undefined && (
                <>
                  <div>
                    <dt>Director</dt>
                    <dd>{info?.director || "—"}</dd>
                  </div>
                  <div>
                    <dt>Cast</dt>
                    <dd className="movie-cast">
                      {info?.cast.map((person) => person.name).join(", ") ||
                        "—"}
                    </dd>
                  </div>
                </>
              )}
            </dl>
            <a
              className="movie-tmdb"
              href={tmdbPage(movie)}
              target="_blank"
              rel="noreferrer"
            >
              View on TMDB
              <Icon name="arrow" size={13} />
            </a>
          </div>
        </div>
        {onMore && related !== "failed" && related?.length !== 0 && (
          <section
            className="movie-related"
            aria-label="More like this"
            aria-busy={!related}
          >
            <h3>More like this</h3>
            <div className="movie-related-track">
              {!related &&
                Array.from({ length: 7 }, (_, i) => (
                  <span key={i} className="related-card skeleton" />
                ))}
              {related?.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="related-card"
                  onClick={() => onMore?.(item)}
                >
                  <img
                    src={`/api/image/w342/${item.poster}`}
                    alt=""
                    loading="lazy"
                  />
                  <span>{item.title}</span>
                  <small>
                    {item.year}
                    {item.rating > 0 && ` · ${item.rating.toFixed(1)}`}
                  </small>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
      <div
        className="movie-sheet movie-view"
        hidden={view !== "streams"}
        data-moved={moved || undefined}
      >
        {/* no title bar or heading: a back arrow, and Escape, return to the
            details */}
        {backButton}
        <h2 className="sr-only" id={view === "streams" ? titleId : undefined}>
          Streams for {movie.title}
        </h2>
        <div className="movie-panel movie-page-panel">
          {found === undefined ? (
            <p className="movie-empty">Looking for streams…</p>
          ) : found === "off" ? (
            // the Streams page's welcome, centred on this one film
            <div className="movie-nostreams">
              <img src={`/api/image/w342/${movie.poster}`} alt="" />
              <h3>
                No streams <span>for this one yet.</span>
              </h3>
              <p>
                Install streaming addons to get torrent streams for{" "}
                {movie.title}.
              </p>
              <button onClick={() => setPicker(true)}>
                <Icon name="plus" size={18} />
                Set up addons
              </button>
            </div>
          ) : found === "failed" ? (
            <p className="movie-empty">Streams could not be loaded.</p>
          ) : !streamList.length ? (
            <p className="movie-empty">
              No streams found for this title.
              <small>Paste a magnet link above if you have one.</small>
            </p>
          ) : (
            <StreamsPanel
              streams={streamList}
              fallback={movie.title}
              prefs={prefs}
              onPick={(stream, release) => {
                close();
                // what the sheet already loaded rides along, so the page
                // opens without a second wait on TMDB and the addons
                onWatch({
                  movie,
                  stream,
                  release,
                  detail: info,
                  streams: streamList,
                });
              }}
            />
          )}
        </div>
      </div>
      {/* the reviews are a page of their own, pushed like the streams */}
      <div
        className="movie-sheet movie-view"
        hidden={view !== "reviews"}
        data-moved={moved || undefined}
      >
        {backButton}
        <h2 className="sr-only" id={view === "reviews" ? titleId : undefined}>
          Reviews of {movie.title}
        </h2>
        <div className="movie-panel movie-page-panel">
          {!info ? (
            <p className="movie-empty">
              {detail === "failed"
                ? "Reviews could not be loaded."
                : "Loading reviews…"}
            </p>
          ) : !reviews.length ? (
            <p className="movie-empty">No reviews yet.</p>
          ) : (
            <ReviewsPanel reviews={reviews} />
          )}
        </div>
      </div>
      {picker && (
        <AddonWizard
          installed={Array.isArray(addons) ? addons.map((a) => a.url) : []}
          onClose={() => setPicker(false)}
        />
      )}
    </dialog>
  );
}
const YOUTUBE = "https://www.youtube-nocookie.com";
// a picked stream's own page: the trailer (or the backdrop) up top, the film
// beside the release it will play, and the streams list to change version
function MoviePage({
  pick,
  userId,
  busy,
  onStream,
  onDownload,
  onTorrent,
  onPlayFile,
  onDownloadFile,
  onFiles,
}: {
  pick: Watching;
  userId: string;
  busy: boolean;
  onStream: (stream: MovieStream, release: string) => void;
  onDownload: (stream: MovieStream, release: string) => void;
  onTorrent: (stream: MovieStream, release: string) => void;
  onPlayFile: (resource: Resource, file: TorrentFile) => void;
  onDownloadFile: (resource: Resource, file: TorrentFile) => void;
  onFiles: (resource: Resource) => void;
}) {
  const { movie } = pick;
  // a pasted link arrives without the addons' list; Change version fetches it
  const [streams, setStreams] = useState(pick.streams);
  const [choice, setChoice] = useState({
    stream: pick.stream,
    release: pick.release,
  });
  const [changing, setChanging] = useState(false);
  const [detail, setDetail] = useState(pick.detail);
  const [mark, setMark] = useState<MovieMark>(() =>
    movie ? (loadMarks(userId)[movie.id] ?? {}) : {},
  );
  const title = movie?.title ?? pick.named?.title ?? pick.release;
  const [prefs] = useState(() => loadPrefs(userId));
  const [muted, setMuted] = useState(true);
  const [playing, setPlaying] = useState(false);
  // the trailer plays once, then the still takes over again
  const [ended, setEnded] = useState(false);
  const [copied, setCopied] = useState(false);
  // the trailer is motion the viewer didn't ask for; reduced motion keeps the still
  const [still] = useState(
    () => matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const frame = useRef<HTMLIFrameElement>(null);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (detail || !movie) return;
    const cancel = new AbortController();
    api<MovieDetail>(`/api/movie/${movie.id}`, {}, cancel.signal)
      .then(setDetail)
      .catch(() => {
        // the page stands on the card alone
      });
    return () => cancel.abort();
  }, [movie, detail]);
  const imdbId = detail?.imdbId;
  useEffect(() => {
    if (streams.length || !imdbId) return;
    const cancel = new AbortController();
    api<MovieStream[]>(`/api/streams/${imdbId}`, {}, cancel.signal)
      .then(setStreams)
      .catch(() => {
        // no sources, or they failed: the page keeps its one version
      });
    return () => cancel.abort();
  }, [imdbId, streams.length]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  // the still holds until YouTube says the trailer is playing, so a blocked
  // or broken video never covers it, and comes back over any moment the
  // player would show its own controls
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone: ReturnType<typeof setTimeout> | undefined;
    const heard = (event: MessageEvent) => {
      if (
        event.origin !== YOUTUBE ||
        event.source !== frame.current?.contentWindow
      )
        return;
      let data: { event?: string; info?: { playerState?: number } | number };
      try {
        data = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const state =
        typeof data.info === "number" ? data.info : data.info?.playerState;
      // 1 is playing; YouTube's title and pause button show for the first
      // few seconds of play, so the still holds until they have faded
      if (state === 1 && !timer)
        timer = setTimeout(() => setPlaying(true), 4500);
      // 0 ended, 2 paused, 3 buffering: each brings up YouTube's pause button,
      // spinner or end screen, so the still fades back over them
      if (state === 0 || state === 2 || state === 3) {
        clearTimeout(timer);
        timer = undefined;
        setPlaying(false);
      }
      // once the fade is done the player goes, sound and all
      if (state === 0) gone = setTimeout(() => setEnded(true), 1300);
    };
    addEventListener("message", heard);
    return () => {
      removeEventListener("message", heard);
      clearTimeout(timer);
      clearTimeout(gone);
    };
  }, []);
  const { stream, release } = choice;
  const magnet = magnetOf(stream, release);
  // the version on screen is the torrent already open: its files are known
  const open =
    pick.resource?.id === stream.infoHash ? pick.resource : undefined;
  const film = open && largestVideo(open);
  // the film first, then the rest by name; a big pack shows its first few
  const files = open
    ? [...open.files]
        .sort((a, b) =>
          a === film ? -1 : b === film ? 1 : byName(a.path, b.path),
        )
        .slice(0, 8)
    : [];
  const trailer = !still && !ended && detail?.trailer;
  const video = tagLabels(stream, "video").filter(
    (label) => label !== "H.264" && label !== "HEVC",
  );
  const facts: [string, ReactNode][] = [
    ["Version", versionName(stream) || "Not listed"],
    [
      "Video",
      [
        codecName(stream),
        ...video.map((label) => (label === "DV" ? "Dolby Vision" : label)),
      ]
        .filter(Boolean)
        .join(" · ") || "Not listed",
    ],
    [
      "Audio",
      [tagLabels(stream, "audio")[0], audioLine(stream)]
        .filter(Boolean)
        .join(" · ") || "Not listed",
    ],
    ["Size", stream.bytes !== undefined ? bytes(stream.bytes) : "Not listed"],
    ...(open
      ? ([["From", "Your magnet link"]] as [string, ReactNode][])
      : ([
          [
            "Seeds",
            stream.seeds !== undefined ? (
              <span className="watch-seeds">
                <SeedBars seeds={stream.seeds} />
                {stream.seeds}
              </span>
            ) : (
              "Not listed"
            ),
          ],
          [
            "Found by",
            tracker(stream) ?? tagLabels(stream, "addon")[0] ?? "Not listed",
          ],
        ] as [string, ReactNode][])),
  ];
  const change = (next: boolean) => {
    setChanging(next);
    // keep the panel's top in view when it swaps for a much taller one
    requestAnimationFrame(() =>
      panel.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    );
  };
  const mute = () => {
    frame.current?.contentWindow?.postMessage(
      JSON.stringify({
        event: "command",
        func: muted ? "unMute" : "mute",
        args: [],
      }),
      YOUTUBE,
    );
    setMuted(!muted);
  };
  const meta = [
    detail?.genres.slice(0, 2).join(" · "),
    detail?.runtime ? runtimeLabel(detail.runtime) : "",
  ].filter(Boolean);
  return (
    <article className="watch" aria-labelledby="watch-title">
      {/* without a film there is no still: a shorter, quiet hero */}
      <section className={`watch-hero ${movie ? "" : "bare"}`}>
        {movie && (
          <img
            className="watch-cover"
            src={
              movie.backdrop
                ? `/api/image/w1280/${movie.backdrop}`
                : `/api/image/w780/${movie.poster}`
            }
            alt=""
          />
        )}
        {trailer && (
          <iframe
            ref={frame}
            className={`watch-trailer ${playing ? "on" : ""}`}
            src={`${YOUTUBE}/embed/${trailer}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0&disablekb=1&iv_load_policy=3&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`}
            title={`${title} trailer`}
            allow="autoplay; encrypted-media"
            // YouTube refuses embeds without a referrer (error 153), and the
            // app's own policy sends none
            referrerPolicy="strict-origin-when-cross-origin"
            tabIndex={-1}
            aria-hidden="true"
            // ask the player to report its state; see the listener above
            onLoad={(event) =>
              event.currentTarget.contentWindow?.postMessage(
                JSON.stringify({
                  event: "listening",
                  id: 1,
                  channel: "widget",
                }),
                YOUTUBE,
              )
            }
          />
        )}
        <div className="watch-hero-copy">
          <div className="watch-heading">
            <h1 id="watch-title">
              {detail?.logo ? (
                <img src={`/api/image/w500/${detail.logo}`} alt={title} />
              ) : (
                title
              )}
            </h1>
            <p className="watch-meta">
              {!!movie?.rating && (
                <span className="watch-score">
                  <Icon name="star" size={14} />
                  {movie.rating.toFixed(1)}
                </span>
              )}
              {(movie?.year ?? pick.named?.year) && (
                <span>{movie?.year ?? pick.named?.year}</span>
              )}
              {!movie && pick.resource && (
                <>
                  <span>
                    {pick.resource.files.length.toLocaleString()}{" "}
                    {pick.resource.files.length === 1 ? "file" : "files"}
                  </span>
                  <span>{bytes(pick.resource.size)}</span>
                </>
              )}
              {meta.map((fact) => (
                <span key={fact}>{fact}</span>
              ))}
              {detail?.certification && (
                <span className="watch-cert">{detail.certification}</span>
              )}
            </p>
          </div>
          <div className="watch-hero-actions">
            {trailer && (
              <button
                className="watch-round"
                aria-label={muted ? "Unmute trailer" : "Mute trailer"}
                title={muted ? "Unmute trailer" : "Mute trailer"}
                onClick={mute}
              >
                <Icon name={muted ? "muted" : "sound"} size={18} />
              </button>
            )}
            {movie && (
              <button
                className="watch-save"
                aria-pressed={!!mark.watchlist}
                onClick={() => {
                  const next = { ...mark, watchlist: !mark.watchlist };
                  setMark(next);
                  saveMark(userId, movie, next);
                }}
              >
                <Icon name="bookmark" size={17} />
                {mark.watchlist ? "Saved" : "Save"}
              </button>
            )}
          </div>
        </div>
      </section>
      <div className="watch-body">
        <div className="watch-about">
          {movie?.overview && (
            <p className="watch-overview">{movie.overview}</p>
          )}
          {!movie && (
            <div className="watch-unmatched">
              <span className="watch-label">Not on TMDB</span>
              <p>
                No film on TMDB matched this torrent&rsquo;s name, so this page
                shows what the torrent itself says.
              </p>
              <span className="watch-unmatched-name">{pick.release}</span>
            </div>
          )}
          {!!detail?.cast.length && (
            <section aria-labelledby="watch-cast">
              <h2 id="watch-cast" className="watch-label">
                Cast
              </h2>
              <ul className="watch-cast">
                {detail.cast.map((person) => (
                  <li key={person.name}>
                    {person.photo ? (
                      <img
                        src={`/api/image/w185/${person.photo}`}
                        alt=""
                        loading="lazy"
                      />
                    ) : (
                      <span className="watch-initial" aria-hidden="true">
                        {person.name[0]}
                      </span>
                    )}
                    <strong>{person.name}</strong>
                    {person.role && <span>{person.role}</span>}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {detail?.director && (
            <p className="watch-director">
              <span className="watch-label">Director</span>
              {detail.director}
            </p>
          )}
        </div>
        <section
          ref={panel}
          className="watch-panel"
          aria-label={changing ? "Change version" : "Your version"}
        >
          {changing ? (
            <>
              <header className="watch-panel-head">
                <h2>Change version</h2>
                <button
                  className="watch-round small"
                  aria-label="Keep this version"
                  title="Keep this version"
                  onClick={() => change(false)}
                >
                  <Icon name="close" size={15} />
                </button>
              </header>
              <StreamsPanel
                streams={streams}
                fallback={title}
                prefs={prefs}
                onPick={(next, name) => {
                  setChoice({ stream: next, release: name });
                  change(false);
                }}
              />
            </>
          ) : (
            <>
              <div className="watch-release">
                <span className="watch-release-name" title={release}>
                  {release}
                </span>
                {formats(stream).length > 0 && (
                  <span className="movie-formats">
                    {formats(stream).map((badge) => (
                      <span key={badge}>{badge}</span>
                    ))}
                  </span>
                )}
                {/* a pasted link's own version isn't in the list, so any
                    other one is a change */}
                {streams.length > (open ? 0 : 1) && (
                  <button className="watch-change" onClick={() => change(true)}>
                    <Icon name="swap" size={15} />
                    Change version
                  </button>
                )}
              </div>
              <div className="watch-actions">
                <button
                  className="watch-stream"
                  disabled={busy}
                  onClick={() => onStream(stream, release)}
                >
                  <Icon name="play" size={17} />
                  Stream
                </button>
                <button
                  className="watch-button"
                  disabled={busy}
                  onClick={() => onDownload(stream, release)}
                >
                  <Icon name="download" size={17} />
                  Download
                  {/* the film itself is what Download fetches */}
                  {(film?.size ?? stream.bytes) !== undefined && (
                    <small>{bytes(film?.size ?? stream.bytes!)}</small>
                  )}
                </button>
              </div>
              <dl className="watch-facts">
                {facts.map(([name, value]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              {open && (
                <section className="watch-files" aria-labelledby="watch-files">
                  <header>
                    <h3 id="watch-files">
                      Files <span>· {open.files.length.toLocaleString()}</span>
                    </h3>
                    <button
                      className="watch-change"
                      onClick={() => onFiles(open)}
                    >
                      <Icon name="folder" size={15} />
                      All files
                    </button>
                  </header>
                  <ul>
                    {files.map((file) => (
                      <li key={file.id}>
                        <Icon
                          name={
                            file.kind === "video"
                              ? "video"
                              : file.kind === "audio"
                                ? "audio"
                                : "file"
                          }
                          size={17}
                        />
                        <span title={file.path}>{file.name}</span>
                        <small>{bytes(file.size)}</small>
                        {(file.kind === "video" || file.kind === "audio") && (
                          <button
                            className="watch-file-button"
                            aria-label={`Play ${file.name}`}
                            title="Play"
                            onClick={() => onPlayFile(open, file)}
                          >
                            <Icon name="play" size={15} />
                          </button>
                        )}
                        <button
                          className="watch-file-button"
                          aria-label={`Download ${file.name}`}
                          title="Download"
                          onClick={() => onDownloadFile(open, file)}
                        >
                          <Icon name="download" size={15} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <div className="watch-links">
                <div className="watch-magnet">
                  <Icon name="magnet" size={17} />
                  <input
                    readOnly
                    value={magnet}
                    aria-label="Magnet link"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <button
                    onClick={() =>
                      void navigator.clipboard
                        ?.writeText(magnet)
                        .then(() => setCopied(true))
                        .catch(() => {
                          // clipboard blocked: the field is selectable instead
                        })
                    }
                  >
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>
                <button
                  className="watch-button"
                  disabled={busy}
                  onClick={() => onTorrent(stream, release)}
                >
                  <Icon name="download" size={17} />
                  .torrent
                </button>
              </div>
            </>
          )}
        </section>
      </div>
    </article>
  );
}
// a space held open for an ad, so the page never jumps when one loads.
// ponytail: an empty, labelled box; an ad network's tag goes in here, in
// this one component, when there is one
function AdSlot({
  slot,
  size,
}: {
  /** names the placement for the ad network */
  slot: string;
  /** leaderboard 728 × 90 (320 × 100 on a phone), rectangle 300 × 250 */
  size: "leaderboard" | "rectangle";
}) {
  return (
    <aside
      className={`ad-slot ad-${size}`}
      data-ad-slot={slot}
      aria-label="Advertisement"
    >
      <span>Advertisement</span>
    </aside>
  );
}
// how long ago, the way a history reads: a time today, a weekday this week
function playedAt(iso: string) {
  const at = new Date(iso);
  const days = Math.round(
    (new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) /
      86400000,
  );
  const time = at.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  if (days < 7) return at.toLocaleDateString(undefined, { weekday: "long" });
  return at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
// a release name as a title ("Some.Film.2019.1080p-GRP" → "Some Film")
const cleanName = (name: string) => parseRelease(name).title || name;
// a steady hue per title, so a film without artwork keeps its colour
const hueOf = (text: string) =>
  [...text].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 360, 7);
const minutesLeft = ({ position, duration }: Progress) =>
  Math.max(1, Math.round((duration - position) / 60));
// the fan's seats, outer left to outer right: trending #1 sits in the middle
const FAN = [
  { pick: 3, w: 196, x: -160, r: -15, z: 1, d: 380 },
  { pick: 1, w: 220, x: -92, r: -7.5, z: 2, d: 290 },
  { pick: 0, w: 252, x: 0, r: 0, z: 3, d: 200 },
  { pick: 2, w: 220, x: 92, r: 7.5, z: 2, d: 320 },
  { pick: 4, w: 196, x: 160, r: 15, z: 1, d: 420 },
];
// a page with nothing in it yet: an invitation, with this week's trending
// films fanned out to start from
function Welcome({
  id,
  heading,
  lede,
  actions,
  start,
  userId,
  onWatch,
  onClosed,
}: {
  id: string;
  heading: ReactNode;
  lede: string;
  actions: ReactNode;
  /** where a poster's movie sheet opens */
  start?: "streams";
  userId: string;
  onWatch: (pick: Watching) => void;
  /** the sheet closed: it may have saved or rated the film */
  onClosed?: () => void;
}) {
  const [trending, setTrending] = useState<DiscoverItem[]>([]);
  const [movie, setMovie] = useState<DiscoverItem | null>(null);
  useEffect(() => {
    const cancel = new AbortController();
    api<DiscoverItem[]>("/api/discover/trending", {}, cancel.signal)
      // only films already out: an unreleased one has no streams to find
      .then((items) =>
        setTrending(items.filter((item) => item.poster && !comingOn(item))),
      )
      // no fan is fine: the invitation stands on its own
      .catch(() => {});
    return () => cancel.abort();
  }, []);
  const seats = trending.length >= FAN.length ? FAN : [];
  return (
    <section className="welcome" aria-labelledby={id}>
      <div className="welcome-copy">
        <h1 id={id}>{heading}</h1>
        <p className="welcome-lede">{lede}</p>
        <div className="welcome-actions">{actions}</div>
      </div>
      <div className="welcome-fan" role="group" aria-label="Trending this week">
        {seats.length > 0 && (
          <>
            <div className="welcome-stage">
              <div className="welcome-glow" aria-hidden="true">
                {seats.map((seat, i) => (
                  <img
                    key={seat.pick}
                    className={`g${i + 1}`}
                    src={`/api/image/w185/${trending[seat.pick].poster}`}
                    alt=""
                  />
                ))}
              </div>
              <div className="welcome-floor" aria-hidden="true" />
              {seats.map((seat, i) => {
                const item = trending[seat.pick];
                return (
                  <button
                    key={item.id}
                    className={`welcome-slot s${i + 1}`}
                    aria-label={`${item.title}, ${start ? "find streams" : "details"}`}
                    style={
                      {
                        // board units: the stylesheet scales them to the column
                        "--w": `${seat.w}`,
                        "--x": `${seat.x}`,
                        "--r": `${seat.r}deg`,
                        "--z": seat.z,
                        "--d": `${seat.d}ms`,
                      } as CSSProperties
                    }
                    onClick={() => setMovie(item)}
                  >
                    <img src={`/api/image/w500/${item.poster}`} alt="" />
                  </button>
                );
              })}
            </div>
            {/* under the cards, not over them: the words never shrink with
                the fan, so on a phone they would run into its feet */}
            <div className="welcome-captions">
              {seats.map((seat, i) => {
                const item = trending[seat.pick];
                return (
                  <div
                    key={item.id}
                    className={`welcome-caption c${i + 1}`}
                    aria-hidden="true"
                  >
                    <strong>{item.title}</strong>
                    <span>
                      {[
                        item.year,
                        item.rating > 0 && `★ ${item.rating.toFixed(1)}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
      {movie && (
        <MovieDialog
          key={movie.id}
          movie={movie}
          start={start}
          userId={userId}
          onClose={() => {
            setMovie(null);
            onClosed?.();
          }}
          onWatch={onWatch}
        />
      )}
    </section>
  );
}
// what is playing now, what was left part-way, and everything watched
function StreamsPage({
  userId,
  now,
  library,
  onProgress,
  onClose,
  onFiles,
  onResume,
  onRemove,
  onBrowse,
  onPaste,
  onWatch,
  downloads,
  liveDownloads,
  onDownloadAgain,
  onClearDownloads,
}: {
  userId: string;
  now: NowPlaying | null;
  library: LibraryEntry[];
  onProgress: (value: Progress, resource: Resource) => void;
  onClose: () => void;
  onFiles: (resource: Resource) => void;
  onResume: (entry: LibraryEntry) => void;
  onRemove: (entry: LibraryEntry) => void;
  onBrowse: () => void;
  onPaste: () => void;
  onWatch: (pick: Watching) => void;
  downloads: DownloadItem[];
  liveDownloads: Record<string, DownloadLive>;
  onDownloadAgain: (item: DownloadItem) => void;
  onClearDownloads: () => void;
}) {
  // read on every render: a Stream from the movie page writes to it
  const art = loadArt(userId);
  const watched = library
    .filter((entry) => entry.progress)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // started, not finished, and not the one already on screen
  const unfinished = watched.filter((entry) => {
    const { position, duration } = entry.progress!;
    return (
      position / duration > 0.02 &&
      position / duration < 0.95 &&
      entry.resourceId !== now?.resource.id
    );
  });
  const title = (entry: LibraryEntry) =>
    art[entry.resourceId]?.title ?? cleanName(entry.name);
  const playing = now ? art[now.resource.id] : undefined;
  const percent = ({ position, duration }: Progress) =>
    `${Math.min(100, (position / duration) * 100)}%`;
  // nothing on screen: the most recent unfinished films with artwork take
  // turns at the top; a bare name on an empty screen is no billboard
  const reel = now
    ? []
    : unfinished.filter((entry) => art[entry.resourceId]).slice(0, 6);
  const turns = useReel(reel.length);
  const featured = reel[turns.at];
  const featuredArt = featured && art[featured.resourceId];
  const still = (entry: LibraryEntry) => {
    const movie = art[entry.resourceId];
    return movie.backdrop
      ? `/api/image/w1280/${movie.backdrop}`
      : `/api/image/w780/${movie.poster}`;
  };
  return (
    <div className="streams">
      {now ? (
        <section className="flix-stage" aria-labelledby="streams-now">
          <div className="flix-watch-main">
            <Suspense fallback={<p className="muted">Loading media player…</p>}>
              <Player
                key={`${now.resource.id}:${now.file.id}`}
                resource={now.resource}
                file={now.file}
                title={playing?.title ?? cleanName(now.resource.name)}
                resume={
                  library.find((entry) => entry.resourceId === now.resource.id)
                    ?.progress
                }
                onProgress={(value) => onProgress(value, now.resource)}
                onClose={onClose}
              />
            </Suspense>
            <header className="flix-now">
              <div>
                <p className="flix-kicker">Now playing</p>
                <h1 id="streams-now">
                  {playing?.title ?? cleanName(now.resource.name)}
                </h1>
                <span className="flix-meta">
                  {playing?.year && (
                    <>
                      {playing.year}
                      <span className="dot-divider">·</span>
                    </>
                  )}
                  <span title={now.file.path}>{now.file.name}</span>
                </span>
              </div>
              <button
                className="flix-button grey"
                onClick={() => onFiles(now.resource)}
              >
                <Icon name="folder" size={18} />
                All files
              </button>
            </header>
            {playing?.overview && (
              <p className="flix-now-overview">{playing.overview}</p>
            )}
          </div>
          <aside className="flix-watch-rail" aria-label="Beside the player">
            <AdSlot slot="streams-player-rail" size="rectangle" />
            {unfinished.length > 0 && (
              <section className="flix-upnext" aria-labelledby="streams-upnext">
                <h2 id="streams-upnext">Up next</h2>
                <ul>
                  {unfinished.slice(0, 4).map((entry) => {
                    const movie = art[entry.resourceId];
                    return (
                      <li key={entry.id}>
                        <button onClick={() => onResume(entry)}>
                          <span
                            className={`flix-upnext-art ${movie ? "" : "blank"}`}
                            style={
                              movie
                                ? undefined
                                : ({
                                    "--hue": hueOf(title(entry)),
                                  } as CSSProperties)
                            }
                          >
                            {movie && (
                              <img
                                src={
                                  movie.backdrop
                                    ? `/api/image/w780/${movie.backdrop}`
                                    : `/api/image/w342/${movie.poster}`
                                }
                                alt=""
                                loading="lazy"
                              />
                            )}
                            <span className="flix-bar">
                              <i style={{ width: percent(entry.progress!) }} />
                            </span>
                          </span>
                          <span className="flix-upnext-text">
                            <strong>{title(entry)}</strong>
                            <small>
                              {minutesLeft(entry.progress!)} min left
                            </small>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </aside>
        </section>
      ) : featured ? (
        <section
          className="flix-billboard"
          aria-labelledby="streams-featured"
          {...turns.hold}
        >
          {reel.map(
            (entry, i) =>
              turns.near(i) && (
                <img
                  key={entry.id}
                  className={`flix-billboard-art fade ${i === turns.at && turns.loaded(entry.id) ? "active" : ""}`}
                  src={still(entry)}
                  alt=""
                  onLoad={() => turns.markLoaded(entry.id)}
                />
              ),
          )}
          {/* a new key per film, so its words rise in again */}
          <div className="flix-billboard-copy" key={featured.id}>
            <p className="flix-kicker">Continue watching</p>
            <h1 id="streams-featured">{title(featured)}</h1>
            {featuredArt?.overview && (
              <p className="flix-overview">{featuredArt.overview}</p>
            )}
            <div className="flix-progress">
              <span className="flix-bar">
                <i style={{ width: percent(featured.progress!) }} />
              </span>
              <span>{minutesLeft(featured.progress!)} min left</span>
            </div>
            <div className="flix-actions">
              <button
                className="flix-button white"
                onClick={() => onResume(featured)}
              >
                <Icon name="play" size={20} />
                Resume
              </button>
            </div>
          </div>
          {reel.length > 1 && (
            <div
              className="hero-dots flix-dots"
              role="tablist"
              aria-label="Continue watching"
            >
              {reel.map((entry, i) => (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={i === turns.at}
                  aria-label={title(entry)}
                  onClick={() => turns.show(i)}
                />
              ))}
            </div>
          )}
        </section>
      ) : watched.length || downloads.length ? (
        <div className="page-heading compact-heading">
          <h1>Streams</h1>
          <p>What is playing, what you watched, and what you downloaded.</p>
        </div>
      ) : (
        // the first visit: one invitation, not two empty boxes
        <Welcome
          id="streams-welcome"
          heading={
            <>
              Press play on <span>something good.</span>
            </>
          }
          lede="Pick a film and press Stream. It plays here, and remembers where you stopped."
          start="streams"
          userId={userId}
          onWatch={onWatch}
          actions={
            <>
              <button className="welcome-button primary" onClick={onBrowse}>
                <Icon name="library" size={18} />
                {/* phones keep the short label, so both buttons fit one row */}
                Browse <span className="welcome-long">the </span>library
              </button>
              <button className="welcome-button" onClick={onPaste}>
                <Icon name="magnet" size={18} />
                Paste <span className="welcome-long">a </span>magnet
                <span className="welcome-long"> link</span>
              </button>
            </>
          }
        />
      )}
      {!now && unfinished.length > 0 && (
        <section className="flix-row" aria-labelledby="streams-continue">
          <h2 id="streams-continue">Continue watching</h2>
          <div className="flix-track">
            {unfinished.slice(0, 12).map((entry) => {
              const movie = art[entry.resourceId];
              return (
                <div className="flix-card" key={entry.id}>
                  <button
                    className="flix-card-main"
                    aria-label={`Resume ${title(entry)}`}
                    onClick={() => onResume(entry)}
                  >
                    <span
                      className={`flix-card-art ${movie ? "" : "blank"}`}
                      style={
                        movie
                          ? undefined
                          : ({ "--hue": hueOf(title(entry)) } as CSSProperties)
                      }
                    >
                      {movie ? (
                        <img
                          src={
                            movie.backdrop
                              ? `/api/image/w780/${movie.backdrop}`
                              : `/api/image/w342/${movie.poster}`
                          }
                          alt=""
                          loading="lazy"
                        />
                      ) : (
                        <span className="flix-card-name">{title(entry)}</span>
                      )}
                      <span className="flix-card-play" aria-hidden="true">
                        <Icon name="play" size={18} />
                      </span>
                    </span>
                    <span className="flix-bar">
                      <i style={{ width: percent(entry.progress!) }} />
                    </span>
                    <strong>{title(entry)}</strong>
                    <small>{minutesLeft(entry.progress!)} min left</small>
                  </button>
                  <button
                    className="flix-card-remove"
                    aria-label={`Remove ${title(entry)} from history`}
                    title="Remove from history"
                    onClick={() => onRemove(entry)}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}
      <AdSlot slot="streams-leaderboard" size="leaderboard" />
      {watched.length > 0 && (
        <section className="flix-activity" aria-labelledby="streams-history">
          <h2 id="streams-history">History</h2>
          <ul>
            {watched.map((entry) => {
              const { position, duration } = entry.progress!;
              return (
                <li key={entry.id}>
                  <span className="flix-date">{playedAt(entry.updatedAt)}</span>
                  <button
                    className="flix-activity-title"
                    title={entry.name}
                    onClick={() => onResume(entry)}
                  >
                    {title(entry)}
                    <small>
                      {position / duration >= 0.95
                        ? "Watched"
                        : `Resume at ${resumeAt(position)}`}
                    </small>
                  </button>
                  <span className="flix-bar">
                    <i style={{ width: percent(entry.progress!) }} />
                  </span>
                  <button
                    className="flix-remove"
                    aria-label={`Remove ${title(entry)} from history`}
                    onClick={() => onRemove(entry)}
                  >
                    <Icon name="close" size={15} />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {downloads.length > 0 && (
        <StreamsDownloads
          items={downloads}
          live={liveDownloads}
          onAgain={onDownloadAgain}
          onClear={onClearDownloads}
        />
      )}
    </div>
  );
}
// files asked for in this browser, below History: the browser itself shows
// their progress, so this is a record to fetch again, export or clear
function StreamsDownloads({
  items,
  live,
  onAgain,
  onClear,
}: {
  items: DownloadItem[];
  live: Record<string, DownloadLive>;
  onAgain: (item: DownloadItem) => void;
  onClear: () => void;
}) {
  const [all, setAll] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  // asking moves focus to the safe answer
  useEffect(() => {
    if (confirming) cancel.current?.focus();
  }, [confirming]);
  const shown = all ? items : items.slice(0, 8);
  return (
    <section className="flix-activity" aria-labelledby="streams-downloads">
      <div className="flix-row-head">
        <h2 id="streams-downloads">
          Downloads <span className="flix-count">{items.length}</span>
        </h2>
        {confirming ? (
          <div
            className="flix-tools"
            role="group"
            aria-label="Confirm clearing the download list"
            onKeyDown={(event) => {
              if (event.key === "Escape") setConfirming(false);
            }}
          >
            <span className="flix-tools-ask">Clear the list?</span>
            <button
              ref={cancel}
              className="flix-tool"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
            <button
              className="flix-tool danger"
              onClick={() => {
                setConfirming(false);
                onClear();
              }}
            >
              Clear
            </button>
          </div>
        ) : (
          <div className="flix-tools">
            <button
              className="flix-tool"
              onClick={() => exportDownloads(items)}
            >
              <Icon name="upload" size={15} />
              Export
            </button>
            <button className="flix-tool" onClick={() => setConfirming(true)}>
              <Icon name="close" size={15} />
              Clear
            </button>
          </div>
        )}
      </div>
      <ul>
        {shown.map((item) => {
          const sending = item.tag ? live[item.tag] : undefined;
          const share =
            sending?.total && Math.min(1, sending.done / sending.total);
          const kind = item.id.endsWith(":archive") ? "ZIP" : "File";
          const waiting =
            item.tag &&
            !item.ended &&
            !sending &&
            Date.now() - Date.parse(item.at) < DOWNLOAD_WATCH;
          return (
            <li key={item.id}>
              <span className="flix-date">{requestedAt(item.at)}</span>
              <button
                className="flix-activity-title"
                title={`${item.name}: download again`}
                onClick={() => onAgain(item)}
              >
                <span className="flix-activity-name">{item.name}</span>
                {sending ? (
                  <small className="flix-download-state">
                    Downloading
                    {share !== undefined && share !== null
                      ? ` · ${Math.floor(share * 100)}%`
                      : ` · ${bytes(sending.done)}`}
                    {sending.rate > 0 && ` · ${bytes(sending.rate)}/s`}
                  </small>
                ) : item.ended === "done" ? (
                  <small className="flix-download-state done">
                    <Icon name="check" size={13} />
                    {kind} · Downloaded{" "}
                    {item.endedAt && requestedAt(item.endedAt)}
                  </small>
                ) : item.ended === "stopped" ? (
                  <small className="flix-download-state stopped">
                    {kind} · Stopped before it finished
                  </small>
                ) : (
                  <small>
                    {waiting
                      ? `${kind} · Waiting to start`
                      : item.id.endsWith(":archive")
                        ? "Whole torrent, as a ZIP"
                        : "File"}
                  </small>
                )}
              </button>
              {sending ? (
                <span className="flix-bar" aria-hidden="true">
                  <i style={{ width: `${(share ?? 0) * 100}%` }} />
                </span>
              ) : (
                <span className="flix-spacer" aria-hidden="true" />
              )}
              <button
                className="flix-remove"
                aria-label={`Download ${item.name} again`}
                title="Download again"
                onClick={() => onAgain(item)}
              >
                <Icon name="download" size={16} />
              </button>
            </li>
          );
        })}
      </ul>
      {items.length > shown.length && (
        <button className="flix-more" onClick={() => setAll(true)}>
          Show all {items.length}
        </button>
      )}
      <p className="flix-fine">
        “Downloaded” means this server sent the whole file. Your browser has the
        final word on where it saved it.
      </p>
    </section>
  );
}
function Poster({
  title,
  year,
  src,
  children,
}: {
  title: string;
  year?: string;
  src: string;
  children?: ReactNode;
}) {
  let hash = 0;
  for (const char of title) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  const hue = Math.abs(hash) % 360;
  const [real, setReal] = useState(false);
  return (
    <span
      className={`poster ${real ? "has-image" : ""}`}
      style={
        {
          "--h": hue,
          "--h2": (hue + 30 + (Math.abs(hash >> 9) % 70)) % 360,
        } as CSSProperties
      }
    >
      <img
        className="poster-img"
        src={src}
        alt=""
        loading="lazy"
        onLoad={() => setReal(true)}
      />
      {year && <span className="poster-year">{year}</span>}
      <span className="poster-title">{title}</span>
      {children}
    </span>
  );
}
function FileBrowser({
  resource,
  selected,
  onPlay,
  onDownload,
}: {
  resource: Resource;
  selected?: string;
  onPlay: (file: TorrentFile) => void;
  onDownload: (file: TorrentFile) => void;
}) {
  const [query, setQuery] = useState("");
  const [folder, setFolder] = useState("");
  const [sort, setSort] = useState<FileSort>("name");
  const files = resource.files.filter((file) =>
    file.path.toLowerCase().includes(query.toLowerCase()),
  );
  const inFolder = query
    ? files
    : files.filter((file) => file.path.startsWith(folder));
  const folders = query
    ? []
    : [
        ...new Set(
          inFolder
            .map((file) => file.path.slice(folder.length))
            .filter((path) => path.includes("/"))
            .map((path) => path.split("/")[0]),
        ),
      ].sort();
  const visible = (
    query
      ? files
      : inFolder.filter((file) => !file.path.slice(folder.length).includes("/"))
  ).sort((a, b) =>
    sort === "size-desc"
      ? b.size - a.size
      : sort === "size-asc"
        ? a.size - b.size
        : sort === "type"
          ? byName(a.kind, b.kind) || byName(a.name, b.name)
          : byName(query ? a.path : a.name, query ? b.path : b.name),
  );
  // folders lead every listing, then the files, paged together
  const items: Array<{ folder: string } | { file: TorrentFile }> = [
    ...folders.map((name) => ({ folder: name })),
    ...visible.map((file) => ({ file })),
  ];
  const paged = usePages(items, ROW_HEIGHT.file);
  const crumbs = folder.split("/").filter(Boolean);
  const open = (path: string) => {
    setFolder(path);
    paged.setPage(0);
  };
  return (
    <section className="file-browser">
      <div className="list-toolbar">
        <div className="folder-breadcrumbs">
          {folder && (
            <button
              className="round-button small"
              aria-label="Up one folder"
              title="Up one folder"
              onClick={() => {
                const up = crumbs.slice(0, -1).join("/");
                open(up ? up + "/" : "");
              }}
            >
              <Icon name="back" size={16} />
            </button>
          )}
          <button className="text-button" onClick={() => open("")}>
            All files
          </button>
          {crumbs.map((part, i) => (
            <span key={i}>
              /
              <button
                className="text-button"
                onClick={() => open(crumbs.slice(0, i + 1).join("/") + "/")}
              >
                {part}
              </button>
            </span>
          ))}
        </div>
        <div className="toolbar-tools">
          <SortSelect
            value={sort}
            options={fileSorts}
            onChange={(value) => {
              setSort(value);
              paged.setPage(0);
            }}
          />
          <label className="search-field">
            <Icon name="search" size={17} />
            <input
              aria-label="Search torrent files"
              placeholder="Search files"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                paged.setPage(0);
              }}
            />
          </label>
        </div>
      </div>
      <div className="paged" ref={paged.box}>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Size</th>
                <th>Type</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {paged.rows.map((item) =>
                "folder" in item ? (
                  <tr key={`folder:${item.folder}`} className="folder-row">
                    <td colSpan={4}>
                      <button
                        className="file-title folder-button"
                        onClick={() => open(folder + item.folder + "/")}
                      >
                        <Icon name="folder" />
                        {item.folder}
                        <span className="folder-arrow">
                          <Icon name="chevron" size={16} />
                        </span>
                      </button>
                    </td>
                  </tr>
                ) : (
                  <FileRow
                    key={item.file.id}
                    file={item.file}
                    fullPath={Boolean(query)}
                    selected={selected === item.file.id}
                    onPlay={onPlay}
                    onDownload={onDownload}
                  />
                ),
              )}
            </tbody>
          </table>
        </div>
      </div>
      <Pager
        page={paged.page}
        pages={paged.pages}
        perPage={paged.perPage}
        total={items.length}
        onPage={paged.setPage}
      />
      {!visible.length && !folders.length && (
        <Empty
          icon="search"
          title="No files found"
          detail="Try another search or open a different folder."
        />
      )}
      <p className="fine-print">
        {resource.files.length.toLocaleString()} files in this torrent.
        Availability depends on reachable peers.
      </p>
    </section>
  );
}
function FileRow({
  file,
  fullPath,
  selected,
  onPlay,
  onDownload,
}: {
  file: TorrentFile;
  fullPath: boolean;
  selected: boolean;
  onPlay: (file: TorrentFile) => void;
  onDownload: (file: TorrentFile) => void;
}) {
  return (
    <tr key={file.id} className={selected ? "selected-file" : ""}>
      <td>
        <span className="file-title">
          <Icon
            name={
              file.kind === "video"
                ? "video"
                : file.kind === "audio"
                  ? "audio"
                  : "file"
            }
            size={20}
          />
          <span className="file-name">{fullPath ? file.path : file.name}</span>
        </span>
      </td>
      <td className="muted numeric">{bytes(file.size)}</td>
      <td>
        <span className="file-type">
          {file.kind === "file"
            ? file.name.split(".").pop()?.toUpperCase().slice(0, 8) || "FILE"
            : file.kind.toUpperCase()}
        </span>
      </td>
      <td>
        <div className="file-actions">
          {(file.kind === "video" || file.kind === "audio") && (
            <button
              className="button quiet play-button"
              onClick={() => onPlay(file)}
              aria-label={`Play ${file.name}`}
            >
              <Icon name="play" size={15} />
              <span>Play</span>
            </button>
          )}
          <button
            className="icon-button"
            aria-label={`Download ${file.name}`}
            onClick={() => onDownload(file)}
          >
            <Icon name="download" size={18} />
          </button>
        </div>
      </td>
    </tr>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppBackdrop />
    <App />
  </StrictMode>,
);
