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
import { createPortal, flushSync } from "react-dom";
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
  "open" | "library" | "favorites" | "downloads" | "settings" | "resource";
const sections: Array<{ id: Page; label: string; icon: IconName }> = [
  { id: "open", label: "Open torrent", icon: "plus" },
  { id: "library", label: "Library", icon: "library" },
  { id: "favorites", label: "Favorites", icon: "star" },
  { id: "downloads", label: "Downloads", icon: "download" },
];
const settingsSection: (typeof sections)[number] = {
  id: "settings",
  label: "Settings",
  icon: "settings",
};
// the desktop rail magnifies like the macOS dock. Each tile's size is a
// raised cosine of the pointer's distance from where the tile sits at rest,
// so a pointer in a gap grows both sides alike. Tiles grow in real width and
// height and push each other along; each group of tiles then slides so the
// spot under the pointer (a tile, or a gap) stays under it.
const DOCK_BASE = 44;
const DOCK_MAX = 56;
const DOCK_RANGE = 140;
const dockSize = (distance: number) =>
  distance < DOCK_RANGE
    ? DOCK_BASE +
      ((DOCK_MAX - DOCK_BASE) * (Math.cos((Math.PI * distance) / DOCK_RANGE) + 1)) /
        2
    : DOCK_BASE;
let dockNav: HTMLElement | null = null;
let dockY: number | null = null; // the pointer's clientY, null once it leaves
let dockFrame = 0;
function dockLayout() {
  dockFrame = 0;
  const nav = dockNav;
  if (!nav) return;
  const items = [...nav.querySelectorAll<HTMLElement>(".nav-item")];
  // settings starts the rail's second group, pinned to its foot
  const split = items.findIndex((el) => el.classList.contains("nav-settings"));
  const groups = split > 0 ? [items.slice(0, split), items.slice(split)] : [items];

  // every read first: the gap, the pointer, and each group's anchor (the top
  // group's top edge, the foot group's bottom edge), which no tile's growth
  // moves; offsetTop ignores the slide's transform
  const gap = parseFloat(getComputedStyle(nav).rowGap) || 0;
  const y = dockY === null ? null : dockY - nav.getBoundingClientRect().top;
  const anchors = groups.map((group, k) => {
    const edge = k === 0 ? group[0] : group[group.length - 1];
    return k === 0 ? edge.offsetTop : edge.offsetTop + edge.offsetHeight;
  });

  const writes: Array<[HTMLElement, number, number]> = [];
  groups.forEach((group, k) => {
    const n = group.length;
    const pitch = DOCK_BASE + gap;
    const restTop = (i: number) =>
      k === 0 ? anchors[k] + i * pitch : anchors[k] - (n - i) * pitch + gap;
    const sizes = group.map((_, i) =>
      y === null ? DOCK_BASE : dockSize(Math.abs(y - restTop(i) - DOCK_BASE / 2)),
    );
    // where each grown tile's top lands before the slide
    const tops: number[] = [];
    let edge = anchors[k];
    if (k === 0)
      for (const size of sizes) {
        tops.push(edge);
        edge += size + gap;
      }
    else
      for (let i = n - 1; i >= 0; i--) {
        edge -= sizes[i];
        tops[i] = edge;
        edge -= gap;
      }
    // carry the pointer's spot from the rest column into the grown one
    let shift = 0;
    if (y !== null) {
      let i = 0;
      while (i < n - 1 && y >= restTop(i + 1)) i++;
      const into = y - restTop(i);
      const grown =
        into < 0
          ? tops[i] + into
          : into <= DOCK_BASE
            ? tops[i] + (into * sizes[i]) / DOCK_BASE
            : tops[i] + sizes[i] + (into - DOCK_BASE);
      shift = y - grown;
    }
    group.forEach((el, i) => writes.push([el, sizes[i], shift]));
  });

  // then every write
  for (const [el, size, shift] of writes) {
    if (dockY === null) {
      el.style.removeProperty("--dock-size");
      el.style.removeProperty("--dock-shift");
    } else {
      el.style.setProperty("--dock-size", `${size.toFixed(2)}px`);
      el.style.setProperty("--dock-shift", `${shift.toFixed(2)}px`);
    }
  }
}
const dockSchedule = () => {
  if (!dockFrame) dockFrame = requestAnimationFrame(dockLayout);
};
const dockMove = (e: ReactPointerEvent<HTMLElement>) => {
  if (
    e.pointerType !== "mouse" ||
    !matchMedia("(min-width: 761px) and (prefers-reduced-motion: no-preference)")
      .matches
  )
    return;
  dockNav = e.currentTarget;
  dockY = e.clientY;
  dockSchedule();
};
const dockLeave = () => {
  dockY = null;
  dockSchedule();
};
const limitLabels: Record<string, string> = {
  streams: "Stream limit",
  downloads: "Download limit",
  transcodes: "Transcode limit",
  torrents: "Torrent limit",
  cacheBytes: "Cache limit",
  minFreeBytes: "Reserved free space",
};
type Theme = "light" | "dark";
const THEME_KEY = "torrently.theme";
function initialTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // storage blocked: fall back to the system setting
  }
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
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
  const [page, setPage] = useState<Page>("open");
  const [theme, setTheme] = useState<Theme>(initialTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const toggleTheme = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    const apply = () => {
      // set the root now so the crossfade's "after" snapshot already has it
      document.documentElement.dataset.theme = next;
      flushSync(() => setTheme(next));
    };
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // storage blocked: the choice lasts until the page reloads
    }
    if (
      document.startViewTransition &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      document.startViewTransition(apply);
    else apply();
  };
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [library, setLibrary] = useState<LibraryEntry[]>([]);
  const [resource, setResource] = useState<Resource | null>(null);
  const [selected, setSelected] = useState<TorrentFile | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyMessage, setBusyMessage] = useState("");
  const [health, setHealth] = useState<Health | null>(null);
  const [storage, setStorage] = useState<Storage | null>(null);
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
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

  async function perform(action: () => Promise<void>) {
    setError("");
    try {
      await action();
    } catch (e) {
      setError(message(e));
    }
  }
  function navigate(next: Page) {
    setPage(next);
    setError("");
    setSelected(null);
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
      setResource(value);
      setSelected(null);
      setPage("resource");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function submit(magnet?: string, torrent?: File) {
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
      setResource(value);
      setSelected(null);
      setPage("resource");
      await loadLibrary();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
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
  async function progress(value: Progress) {
    if (!resource) return;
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
            item.id === entry!.id ? { ...item, progress: value } : item,
          ),
        );
      }
    } catch (e) {
      setError(`Playback progress could not be saved: ${message(e)}`);
    }
  }
  function download(file?: TorrentFile) {
    if (!resource) return;
    const url = file
      ? fileUrl(resource.id, file.id)
      : `/api/torrents/${encodeURIComponent(resource.id)}/archive`;
    const id = `${resource.id}:${file?.id ?? "archive"}`;
    const userId = session?.user.id;
    setDownloads((items) => {
      const next = [
        {
          id,
          name: file?.name ?? `${resource.name}.zip`,
          url,
          at: new Date().toISOString(),
        },
        ...items.filter((item) => item.id !== id),
      ].slice(0, MAX_SAVED_DOWNLOADS);
      if (userId) saveDownloads(userId, next);
      return next;
    });
    const link = document.createElement("a");
    link.href = url;
    link.download = file?.name ?? `${resource.name}.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setNotice(
      "Download requested. Follow its progress in your browser’s downloads.",
    );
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
      setSelected(null);
    });

  return (
    <div
      // a playing video gets the page to itself: the page scrolls normally
      // the open page scrolls like a catalogue; the others hold to one screen
      className={`app-shell ${page === "open" || (page === "resource" && selected) ? "" : "fit"}`}
    >
      <aside className="sidebar">
        <nav
          aria-label="Main navigation"
          onPointerMove={dockMove}
          onPointerLeave={dockLeave}
        >
          <LiquidGlass className="dock-glass" bezel={14} refraction={14} />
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
            >
              <Icon name={item.icon} size={20} />
              <span className="nav-label">{item.label}</span>
              {item.id === "library" && library.length > 0 && (
                <span className="nav-count">{library.length}</span>
              )}
            </button>
          ))}
          <button
            className="nav-item nav-theme"
            aria-label={
              theme === "dark"
                ? "Switch to light theme"
                : "Switch to dark theme"
            }
            onClick={toggleTheme}
            onMouseEnter={(e) =>
              showNavTip(theme === "dark" ? "Light" : "Dark", e.currentTarget)
            }
            onFocus={(e) =>
              showNavTip(theme === "dark" ? "Light" : "Dark", e.currentTarget)
            }
            onMouseLeave={hideNavTip}
            onBlur={hideNavTip}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} size={20} />
            <span className="nav-label">
              {theme === "dark" ? "Light" : "Dark"}
            </span>
          </button>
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
              className="round-button topbar-theme"
              aria-label={
                theme === "dark"
                  ? "Switch to light theme"
                  : "Switch to dark theme"
              }
              title={theme === "dark" ? "Light" : "Dark"}
              onClick={toggleTheme}
            >
              <Icon name={theme === "dark" ? "sun" : "moon"} size={17} />
            </button>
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
            <Discover
              userId={session.user.id}
              onOpen={(link) => void submit(link)}
            >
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
                <TorrentInput busy={busy} onSubmit={submit} />
              </section>
            </Discover>
          )}
          {(page === "library" || page === "favorites") && (
            <>
              <div className="page-heading compact-heading">
                <h1>{page === "library" ? "Library" : "Favorites"}</h1>
                <p>Saved torrents and the place you left off.</p>
              </div>
              <LibraryView
                entries={
                  page === "favorites"
                    ? library.filter((item) => item.favorite)
                    : library
                }
                onOpen={openResource}
                onFavorite={(entry) => void perform(() => favorite(entry))}
                onRemove={(entry) => void perform(() => remove(entry))}
              />
            </>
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
              {selected && (
                <Suspense
                  fallback={<p className="muted">Loading media player…</p>}
                >
                  <Player
                    key={`${resource.id}:${selected.id}`}
                    resource={resource}
                    file={selected}
                    resume={currentEntry?.progress}
                    onProgress={(value) => void progress(value)}
                    onClose={() => setSelected(null)}
                  />
                </Suspense>
              )}
              <FileBrowser
                resource={resource}
                selected={selected?.id}
                onPlay={setSelected}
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
                      setSelected(null);
                      setResource(null);
                      setPage("open");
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
          {page === "downloads" && (
            <>
              <div className="page-heading compact-heading">
                <h1>Downloads</h1>
                <p>Files you have requested in this browser.</p>
              </div>
              {downloads.length ? (
                <DownloadsList items={downloads} onClear={clearDownloads} />
              ) : (
                <Empty
                  icon="download"
                  title="No downloads requested"
                  detail="Open a torrent and download any file, or the entire archive."
                />
              )}
            </>
          )}
          {page === "settings" && (
            <>
              <div className="page-heading compact-heading">
                <h1>Settings</h1>
                <p>Account, connection, and server storage.</p>
              </div>
              <div className="settings-grid">
                <section className="settings-section dash-panel">
                  <h2>Account</h2>
                  <div className="setting-row">
                    <span>Signed in as</span>
                    <strong>{session.user.email}</strong>
                  </div>
                  <div className="setting-row">
                    <span>Session</span>
                    <button className="button quiet" onClick={signOut}>
                      <Icon name="logout" size={16} />
                      Sign out
                    </button>
                  </div>
                  <p className="fine-print">
                    Account credentials and server limits are managed by the
                    administrator in the deployment configuration.
                  </p>
                </section>
                <section className="settings-section dash-panel">
                  <h2>Connection</h2>
                  {(
                    [
                      ["Application", health?.status],
                      ["Torrent engine", health?.upstream],
                      ["Database", health?.database],
                    ] as Array<[string, string | boolean | undefined]>
                  ).map(([label, value]) => (
                    <div className="setting-row" key={label}>
                      <span>{label}</span>
                      <span
                        className={`dash-pill ${value === "ok" || value === true ? "" : "coral"}`}
                      >
                        {value === undefined ? "Unavailable" : String(value)}
                      </span>
                    </div>
                  ))}
                </section>
                <section className="settings-section dash-panel settings-wide">
                  <h2>Storage and capacity</h2>
                  {storage ? (
                    <>
                      <div className="storage-summary">
                        {(
                          [
                            ["Free space", storage.free],
                            ["Disk capacity", storage.total],
                            ["Torrent cache", storage.cacheBytes],
                          ] as Array<[string, number | null]>
                        ).map(([label, value]) => (
                          <div key={label}>
                            <small>{label}</small>
                            <strong>{bytes(value)}</strong>
                          </div>
                        ))}
                      </div>
                      {storage.total > 0 && (
                        <meter
                          className="storage-meter"
                          min="0"
                          max={storage.total}
                          value={storage.total - storage.free}
                          aria-label="Disk usage"
                        />
                      )}
                      <div className="settings-rows">
                        <div className="setting-row">
                          <span>Active streams</span>
                          <strong>{storage.activeStreams}</strong>
                        </div>
                        <div className="setting-row">
                          <span>Active downloads</span>
                          <strong>{storage.activeDownloads}</strong>
                        </div>
                        {Object.entries(storage.limits ?? {}).map(
                          ([key, value]) => (
                            <div className="setting-row" key={key}>
                              <span>
                                {limitLabels[key] ??
                                  key.replace(/([A-Z])/g, " $1")}
                              </span>
                              <strong>
                                {/Bytes$/.test(key) && typeof value === "number"
                                  ? bytes(value)
                                  : value}
                              </strong>
                            </div>
                          ),
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="muted">
                      Storage information is unavailable. Administrator access
                      may be required.
                    </p>
                  )}
                </section>
              </div>
            </>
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
const ROW_HEIGHT = { library: 76, file: 60 };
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
type LibrarySort = "recent" | "oldest" | "name" | "name-desc";
const librarySorts: Array<[LibrarySort, string]> = [
  ["recent", "Recently saved"],
  ["oldest", "Oldest first"],
  ["name", "Name A–Z"],
  ["name-desc", "Name Z–A"],
];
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
}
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
function DownloadsList({
  items,
  onClear,
}: {
  items: DownloadItem[];
  onClear: () => void;
}) {
  const paged = usePages(items, ROW_HEIGHT.file);
  const [confirming, setConfirming] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  // asking moves focus to the safe answer
  useEffect(() => {
    if (confirming) cancel.current?.focus();
  }, [confirming]);
  const count = `${items.length} ${items.length === 1 ? "download" : "downloads"}`;
  return (
    <>
      <div className="list-toolbar">
        <span className="muted">{count}</span>
        {confirming ? (
          <div
            className="confirm-clear"
            role="group"
            aria-label="Confirm clearing the download list"
            onKeyDown={(event) => {
              if (event.key === "Escape") setConfirming(false);
            }}
          >
            <span>Clear {count} from this list?</span>
            <button
              ref={cancel}
              className="button quiet"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
            <button
              className="button danger"
              onClick={() => {
                setConfirming(false);
                onClear();
              }}
            >
              Clear
            </button>
          </div>
        ) : (
          <div className="toolbar-tools">
            <button
              className="button quiet"
              onClick={() => exportDownloads(items)}
            >
              <Icon name="upload" size={16} />
              Export list
            </button>
            <button
              className="button quiet"
              onClick={() => setConfirming(true)}
            >
              <Icon name="close" size={16} />
              Clear list
            </button>
          </div>
        )}
      </div>
      <div className="paged" ref={paged.box}>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>File</th>
                <th>Requested</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {paged.rows.map((item) => (
                <tr key={item.id}>
                  <td>
                    <span className="file-title">
                      <Icon name="file" />
                      {item.name}
                    </span>
                  </td>
                  <td className="muted">{requestedAt(item.at)}</td>
                  <td>
                    <a
                      className="button quiet"
                      href={item.url}
                      download={item.name}
                    >
                      <Icon name="download" size={16} />
                      Retry
                    </a>
                  </td>
                </tr>
              ))}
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
      <p className="fine-print">
        Your browser manages download progress, pause, resume, and completion.
        Requests listed here are not completion confirmations.
      </p>
    </>
  );
}
function LibraryView(props: {
  entries: LibraryEntry[];
  onOpen: (id: string) => void;
  onFavorite: (entry: LibraryEntry) => void;
  onRemove: (entry: LibraryEntry) => void;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<LibrarySort>("recent");
  const entries = props.entries
    .filter((item) => item.name.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) =>
      sort === "name"
        ? byName(a.name, b.name)
        : sort === "name-desc"
          ? byName(b.name, a.name)
          : sort === "oldest"
            ? a.updatedAt.localeCompare(b.updatedAt)
            : b.updatedAt.localeCompare(a.updatedAt),
    );
  const paged = usePages(entries, ROW_HEIGHT.library);
  return (
    <>
      <div className="list-toolbar">
        <span className="muted">{props.entries.length} saved torrents</span>
        <div className="toolbar-tools">
          <SortSelect
            value={sort}
            options={librarySorts}
            onChange={(value) => {
              setSort(value);
              paged.setPage(0);
            }}
          />
          <label className="search-field">
            <Icon name="search" size={17} />
            <input
              aria-label="Search library"
              placeholder="Search library"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                paged.setPage(0);
              }}
            />
          </label>
        </div>
      </div>
      {entries.length ? (
        <>
          <div className="paged" ref={paged.box}>
            <LibraryList {...props} entries={paged.rows} />
          </div>
          <Pager
            page={paged.page}
            pages={paged.pages}
            perPage={paged.perPage}
            total={entries.length}
            onPage={paged.setPage}
          />
        </>
      ) : (
        <Empty
          icon="library"
          title={
            query ? "No matching torrents" : "A little room for your favorites"
          }
          detail={
            query
              ? "Try a different search."
              : "Open a torrent and save it to keep it here."
          }
        />
      )}
    </>
  );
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
// a billboard of this week's top movie with the torrent bar in it, then
// poster rows; without TMDB it is just the heading and the bar
function Discover({
  children,
  userId,
  onOpen,
}: {
  children: ReactNode;
  userId: string;
  onOpen: (magnet: string) => void;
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
          onOpen={onOpen}
        />
      )}
    </div>
  );
}
function PosterRow({
  title,
  items,
  onSelect,
}: {
  title: string;
  items?: DiscoverItem[];
  onSelect: (movie: DiscoverItem) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const page = (direction: 1 | -1) =>
    track.current?.scrollBy({
      left: direction * track.current.clientWidth * 0.9,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  return (
    <section className="poster-row" aria-label={title}>
      <h2>{title}</h2>
      <div className="poster-row-frame">
        <button
          className="poster-row-arrow prev"
          aria-label={`Scroll ${title} back`}
          onClick={() => page(-1)}
        >
          <Icon name="chevron" size={22} />
        </button>
        <div className="poster-row-track" ref={track} aria-busy={!items}>
          {items
            ? items.map((movie) => (
                <button
                  type="button"
                  key={movie.id}
                  className="open-card"
                  onClick={() => onSelect(movie)}
                >
                  <Poster
                    title={movie.title}
                    year={movie.year}
                    src={`/api/image/w342/${movie.poster}`}
                  >
                    <span className="poster-rating">
                      <Icon name="star" size={11} />
                      {movie.rating.toFixed(1)}
                    </span>
                  </Poster>
                  <span className="open-card-text">
                    <strong>{movie.title}</strong>
                    <small>{movie.year ?? "Upcoming"}</small>
                  </span>
                </button>
              ))
            : Array.from({ length: 7 }, (_, i) => (
                <span key={i} className="open-card skeleton" aria-hidden="true">
                  <span className="poster" />
                </span>
              ))}
        </div>
        <button
          className="poster-row-arrow next"
          aria-label={`Scroll ${title} forward`}
          onClick={() => page(1)}
        >
          <Icon name="chevron" size={22} />
        </button>
      </div>
    </section>
  );
}
// Watched, rating and watchlist are remembered per account in this browser
// ponytail: localStorage like downloads; a table when they need to sync
interface MovieMark {
  watched?: boolean;
  watchlist?: boolean;
  rating?: number;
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
// an addon title is a release name, then a line or two of seeds/size/source
const streamLines = (stream: MovieStream) =>
  (stream.title || stream.name).split("\n").filter(Boolean);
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
// the stream list with its filter bar: dropdowns, size, HEVC/HDR, sort
function StreamsPanel({
  streams,
  fallback,
  onPick,
}: {
  streams: MovieStream[];
  fallback: string;
  onPick: (stream: MovieStream, release: string) => void;
}) {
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
    (showHevc || !hevc(stream)) &&
    (showHdr || !hdr(stream)) &&
    (skip.includes("size") || !sizeOn || inSize(stream)) &&
    filterGroups.every((name) => {
      if (skip.includes(name)) return true;
      const wanted = picked.filter((tag) => group(tag) === name);
      return !wanted.length || wanted.some((tag) => stream.tags.includes(tag));
    });
  const shown = streams
    .filter((stream) => passes(stream))
    .sort(streamSorts[sort].compare);
  const toggle = (tag: string) =>
    setPicked(
      picked.includes(tag) ? picked.filter((t) => t !== tag) : [...picked, tag],
    );
  const clearAll = () => {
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
        <ul className="movie-streams">
          {shown.map((stream) => {
            const [release = fallback, ...meta] = streamLines(stream);
            return (
              <li key={stream.infoHash}>
                <button onClick={() => onPick(stream, release)}>
                  <Icon name="play" size={14} />
                  <span>
                    <strong>{release}</strong>
                    {meta.length > 0 && <small>{meta.join(" · ")}</small>}
                  </span>
                  {stream.bytes !== undefined && (
                    <span className="movie-size">{bytes(stream.bytes)}</span>
                  )}
                  {stream.name && stream.title && (
                    <em>{stream.name.replace(/\s+/g, " ")}</em>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
// a movie's details, the viewer's marks, and torrents the addons found for it
function MovieDialog({
  movie,
  userId,
  onClose,
  onOpen,
}: {
  movie: DiscoverItem;
  userId: string;
  onClose: () => void;
  onOpen: (magnet: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [detail, setDetail] = useState<MovieDetail | "failed">();
  // "off" means the server has no stream addons configured
  const [found, setFound] = useState<MovieStream[] | "off" | "failed">();
  const [tab, setTab] = useState<"streams" | "reviews">("streams");
  const [expanded, setExpanded] = useState(false);
  const [rating, setRating] = useState(false);
  const [mark, setMark] = useState<MovieMark>(
    () => loadMarks(userId)[movie.id] ?? {},
  );
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    const cancel = new AbortController();
    const live = () => !cancel.signal.aborted;
    api<MovieDetail>(`/api/movie/${movie.id}`, {}, cancel.signal)
      .then((value) => {
        setDetail(value);
        if (!value.imdbId) return setFound([]);
        api<MovieStream[]>(`/api/streams/${value.imdbId}`, {}, cancel.signal)
          .then(setFound)
          .catch((e) => {
            if (live())
              setFound(
                e instanceof ApiError && e.status === 404 ? "off" : "failed",
              );
          });
      })
      .catch(() => {
        if (live()) {
          setDetail("failed");
          setFound("failed");
        }
      });
    return () => cancel.abort();
  }, [movie.id]);
  const update = (next: MovieMark) => {
    setMark(next);
    const marks = loadMarks(userId);
    if (next.watched || next.watchlist || next.rating) marks[movie.id] = next;
    else delete marks[movie.id];
    try {
      localStorage.setItem(marksKey(userId), JSON.stringify(marks));
    } catch {
      // storage blocked: the mark lasts until the dialog closes
    }
  };
  const info = typeof detail === "object" ? detail : undefined;
  const streamList = Array.isArray(found) ? found : [];
  const reviews = info?.reviews ?? [];
  const close = () => dialog.current?.close();
  const facts = [
    info?.genres.join(", "),
    info?.runtime ? runtimeLabel(info.runtime) : "",
  ].filter(Boolean);
  return (
    <dialog
      ref={dialog}
      className="movie-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      // a click on the dimmed backdrop lands on the dialog itself
      onClick={(event) => event.target === event.currentTarget && close()}
    >
      <div className="movie-sheet">
        <button className="movie-close" aria-label="Close" onClick={close}>
          <Icon name="close" size={18} />
        </button>
        <div className="movie-head">
          <img
            className="movie-poster"
            src={`/api/image/w342/${movie.poster}`}
            alt=""
          />
          <div className="movie-info">
            <h2 id={titleId}>{movie.title}</h2>
            <p className="movie-facts">
              {movie.year && <span>{movie.year}</span>}
              <span className="movie-score">
                <Icon name="star" size={12} />
                {movie.rating.toFixed(1)}
              </span>
              {facts.map((fact) => (
                <span key={fact}>{fact}</span>
              ))}
            </p>
            <div className="movie-marks">
              <button
                aria-pressed={!!mark.watched}
                onClick={() => update({ ...mark, watched: !mark.watched })}
              >
                <Icon name="check" size={14} />
                Watched
              </button>
              <button
                aria-pressed={!!mark.rating}
                aria-expanded={rating}
                onClick={() => setRating(!rating)}
              >
                <Icon name="star" size={14} />
                {mark.rating ? `${mark.rating}/5` : "Rate"}
              </button>
              <button
                aria-pressed={!!mark.watchlist}
                onClick={() => update({ ...mark, watchlist: !mark.watchlist })}
              >
                <Icon name="plus" size={14} />
                Watchlist
              </button>
            </div>
            {rating && (
              <div
                className="movie-stars"
                role="group"
                aria-label="Your rating"
              >
                {[1, 2, 3, 4, 5].map((stars) => (
                  <button
                    key={stars}
                    aria-label={`${stars} of 5`}
                    aria-pressed={mark.rating === stars}
                    className={stars <= (mark.rating ?? 0) ? "on" : ""}
                    onClick={() => {
                      update({
                        ...mark,
                        rating: mark.rating === stars ? undefined : stars,
                      });
                      setRating(false);
                    }}
                  >
                    <Icon name="star" size={18} />
                  </button>
                ))}
              </div>
            )}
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
            {info?.director && (
              <p className="movie-credit">
                <span>Director</span> {info.director}
              </p>
            )}
            {!!info?.cast.length && (
              <p className="movie-credit">
                <span>Cast</span> {info.cast.join(", ")}
              </p>
            )}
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
        <div className="movie-tabs">
          <div role="tablist">
            <button
              role="tab"
              aria-selected={tab === "streams"}
              onClick={() => setTab("streams")}
            >
              Streams ({streamList.length})
            </button>
            <button
              role="tab"
              aria-selected={tab === "reviews"}
              onClick={() => setTab("reviews")}
            >
              Reviews ({reviews.length})
            </button>
          </div>
        </div>
        <div className="movie-panel" role="tabpanel">
          {tab === "streams" ? (
            found === undefined ? (
              <p className="movie-empty">Looking for streams…</p>
            ) : found === "off" ? (
              <p className="movie-empty">
                No stream addons are set up.
                <small>
                  Add Stremio addon URLs to STREAM_ADDONS on the server to list
                  torrents here.
                </small>
              </p>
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
                onPick={(stream, release) => {
                  close();
                  onOpen(
                    `magnet:?xt=urn:btih:${stream.infoHash}&dn=${encodeURIComponent(release)}`,
                  );
                }}
              />
            )
          ) : !info ? (
            <p className="movie-empty">
              {detail === "failed"
                ? "Reviews could not be loaded."
                : "Loading reviews…"}
            </p>
          ) : !reviews.length ? (
            <p className="movie-empty">No reviews yet.</p>
          ) : (
            <ul className="movie-reviews">
              {reviews.map((review, i) => (
                <li key={i}>
                  <strong>
                    {review.author}
                    {review.rating !== undefined && (
                      <span className="movie-score">
                        <Icon name="star" size={11} />
                        {review.rating}/10
                      </span>
                    )}
                  </strong>
                  <p>{review.content}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </dialog>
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
function LibraryList({
  entries,
  onOpen,
  onFavorite,
  onRemove,
}: {
  entries: LibraryEntry[];
  onOpen: (id: string) => void;
  onFavorite: (entry: LibraryEntry) => void;
  onRemove: (entry: LibraryEntry) => void;
}) {
  return (
    <div className="library-list">
      {entries.map((entry) => (
        <div className="library-row" key={entry.id}>
          <span className="library-file-icon">
            <Icon name="folder" size={23} />
          </span>
          <button
            className="library-open"
            onClick={() => onOpen(entry.resourceId)}
          >
            <strong>{entry.name}</strong>
            <small>
              {entry.progress
                ? `Resume at ${resumeAt(entry.progress.position)}`
                : "Saved torrent"}
              <span className="dot-divider">·</span>
              {new Date(entry.updatedAt).toLocaleDateString(undefined, {
                month: "short",
                day: "numeric",
              })}
            </small>
            {entry.progress && entry.progress.duration > 0 && (
              <progress
                max={entry.progress.duration}
                value={entry.progress.position}
                aria-label="Playback progress"
              />
            )}
          </button>
          <button
            className={`icon-button ${entry.favorite ? "favorite" : ""}`}
            aria-label={`${entry.favorite ? "Unfavorite" : "Favorite"} ${entry.name}`}
            onClick={() => onFavorite(entry)}
          >
            <Icon name="star" size={18} />
          </button>
          <button
            className="icon-button"
            aria-label={`Remove ${entry.name} from library`}
            onClick={() => onRemove(entry)}
          >
            <Icon name="close" size={17} />
          </button>
        </div>
      ))}
    </div>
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
