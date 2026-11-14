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
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  api,
  ApiError,
  bytes,
  fileUrl,
  setSession,
  type Health,
  type LibraryEntry,
  type Progress,
  type Resource,
  type Session,
  type Storage,
  type TorrentFile,
  type ActivityItem,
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
const settingsSection = {
  id: "settings" as Page,
  label: "Settings",
  icon: "settings" as IconName,
};
const limitLabels: Record<string, string> = {
  streams: "Stream limit",
  downloads: "Download limit",
  transcodes: "Transcode limit",
  torrents: "Torrent limit",
  cacheBytes: "Cache limit",
  minFreeBytes: "Reserved free space",
};
const INTRO_KEY = "torrently.intro.dismissed";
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
  const [checks, setChecks] = useState<HealthCheck[]>([]);
  const [openedCount, setOpenedCount] = useState(0);
  const [introHidden, setIntroHidden] = useState(() => {
    try {
      return localStorage.getItem(INTRO_KEY) === "1";
    } catch {
      return false;
    }
  });
  const hideIntro = () => {
    setIntroHidden(true);
    try {
      localStorage.setItem(INTRO_KEY, "1");
    } catch {
      // storage blocked: hidden until the page reloads
    }
  };
  const [checking, setChecking] = useState(false);
  const [storage, setStorage] = useState<Storage | null>(null);
  const [activity, setActivity] = useState<ActivityItem[] | null>(null);
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  const operation = useRef<AbortController | null>(null);
  const currentEntry = library.find(
    (entry) => entry.resourceId === resource?.id,
  );

  const loadLibrary = useCallback(async () => {
    const [saved, opened] = await Promise.all([
      api<LibraryEntry[]>("/api/library"),
      api<unknown[]>("/api/recent"),
    ]);
    setLibrary(saved);
    setOpenedCount(opened.length);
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
    setChecking(true);
    // a check that answers at once still shows its turn
    const shown = new Promise((resolve) => setTimeout(resolve, 600));
    let check: HealthCheck;
    try {
      const [value] = await Promise.all([api<Health>("/api/health"), shown]);
      setHealth(value);
      check = { at: Date.now(), health: value, reached: true };
    } catch (e) {
      setHealth(null);
      // an ApiError means the server answered, just not well
      check = { at: Date.now(), health: null, reached: e instanceof ApiError };
    }
    setChecks((list) => [...list, check].slice(-HEARTBEAT_LENGTH));
    setChecking(false);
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
  // the dashboard's disk and activity panels: administrators only, quietly
  useEffect(() => {
    if (page !== "open" || !session) return;
    const update = () =>
      void api<ActivityItem[]>("/api/activity")
        .then(setActivity)
        .catch(() => {});
    update();
    const timer = setInterval(update, 3000);
    return () => clearInterval(timer);
  }, [page, session]);
  useEffect(() => {
    if (page !== "open" || !session?.user.admin) return;
    const update = () =>
      void api<Storage>("/api/admin/storage")
        .then(setStorage)
        .catch(() => {});
    update();
    const timer = setInterval(update, 30000);
    return () => clearInterval(timer);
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
      className={`app-shell ${page === "resource" && selected ? "" : "fit"}`}
    >
      <aside className="sidebar">
        <nav aria-label="Main navigation">
          <LiquidGlass className="dock-glass" bezel={14} refraction={14} />
          {[...sections, settingsSection].map((item) => (
            <button
              key={item.id}
              className={`nav-item ${item.id === "settings" ? "nav-settings" : ""} ${page === item.id ? "active" : ""}`}
              title={item.label}
              onClick={() => navigate(item.id)}
            >
              <Icon name={item.icon} size={19} />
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
            title={theme === "dark" ? "Light theme" : "Dark theme"}
            onClick={toggleTheme}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} size={18} />
            <span className="nav-label">
              {theme === "dark" ? "Light" : "Dark"}
            </span>
          </button>
          <button
            className="nav-item nav-exit"
            aria-label="Sign out"
            title="Sign out"
            onClick={signOut}
          >
            <Icon name="logout" size={18} />
          </button>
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
            <>
              <div className="dash-title">
                <div className="page-heading">
                  <h1>Make yourself at home.</h1>
                </div>
              </div>
              <TorrentInput busy={busy} onSubmit={submit} />
              {/* a first-run hint, gone once a torrent has been added */}
              {!introHidden && library.length === 0 && openedCount === 0 && (
                <div className="intro-line" role="note">
                  <ol>
                    <li>Add a torrent</li>
                    <li>Pick a file</li>
                    <li>Watch or download it through your server</li>
                  </ol>
                  <button
                    className="round-button small"
                    aria-label="Dismiss these steps"
                    title="Dismiss"
                    onClick={hideIntro}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              )}
              <ServerResources
                storage={storage}
                admin={session.user.admin}
                activity={activity}
              />
              <div className="dash-row">
                <section className="dash-panel" aria-labelledby="recent-title">
                  <header className="dash-head">
                    <h2 id="recent-title">Recently downloaded</h2>
                    <button
                      className="round-button"
                      aria-label="View all downloads"
                      title="View all downloads"
                      onClick={() => navigate("downloads")}
                    >
                      <Icon name="arrow" size={17} />
                    </button>
                  </header>
                  {downloads.length ? (
                    <div className="dash-table-wrap">
                      <table className="dash-table">
                        <thead>
                          <tr>
                            <th>Name</th>
                            <th>Kind</th>
                            <th>Requested</th>
                            <th>
                              <span className="sr-only">Actions</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {downloads.slice(0, 3).map((item) => {
                            const archive = item.id.endsWith(":archive");
                            return (
                              <tr key={item.id}>
                                <td className="dash-name">{item.name}</td>
                                <td>
                                  <span
                                    className={`dash-pill ${archive ? "coral" : ""}`}
                                  >
                                    {archive ? "ZIP" : "File"}
                                  </span>
                                </td>
                                <td className="muted">
                                  {requestedAt(item.at)}
                                </td>
                                <td>
                                  <a
                                    className="round-button"
                                    href={item.url}
                                    download={item.name}
                                    aria-label={`Download ${item.name} again`}
                                    title="Download again"
                                  >
                                    <Icon name="download" size={16} />
                                  </a>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <Empty
                      icon="download"
                      title="Nothing downloaded yet"
                      detail="Files you download from a torrent show up here."
                      compact
                    />
                  )}
                </section>
                <ServerPanel
                  checks={checks}
                  checking={checking}
                  onCheck={() => void checkHealth()}
                  onDetails={() => navigate("settings")}
                />
              </div>
            </>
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
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!/^magnet:\?/i.test(magnet.trim())) {
      setError("Paste a magnet link beginning with magnet:?.");
      return;
    }
    setError("");
    void onSubmit(magnet);
  }
  function fileSelected(file?: File) {
    if (file && !busy) {
      setError("");
      void onSubmit(undefined, file);
    }
  }
  return (
    <section
      className={`torrent-input ${dragging ? "dragging" : ""}`}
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
      <div className="input-heading">
        <div>
          <h2>Start with a torrent</h2>
          <p>Paste a magnet link or drop a .torrent file.</p>
        </div>
      </div>
      <form onSubmit={submit}>
        <label className="sr-only" htmlFor="magnet">
          Magnet link
        </label>
        <div className="magnet-field">
          <input
            id="magnet"
            type="text"
            value={magnet}
            onChange={(event) => setMagnet(event.target.value)}
            placeholder="magnet:?xt=urn:btih:…"
            autoComplete="off"
            spellCheck="false"
            disabled={busy}
          />
          <button
            className={`button ${magnet.trim() ? "primary" : "secondary"}`}
            type="submit"
            disabled={busy}
          >
            Open torrent
            <Icon name="arrow" size={18} />
          </button>
        </div>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </form>
      <div className="upload-line">
        <button
          className="text-button"
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          <Icon name="upload" size={17} />
          Upload a .torrent file
        </button>
        <span>
          or drag it anywhere here <span className="dot-divider">·</span> up to
          2 MB
        </span>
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
      </div>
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
// ── Disk space and what the server is doing right now ──
/** Disk figures to two decimals where a rounding would hide gigabytes. */
function preciseBytes(value: number) {
  if (value >= 1e12)
    return `${(value / 1e12).toFixed(value >= 1e13 ? 1 : 2).replace(/\.?0+$/, "")} TB`;
  return bytes(value);
}
/** "40 s left", "12 min left", "1 h 5 min left" */
function timeLeft(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.ceil(seconds)} s left`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}
function ServerResources({
  storage,
  admin,
  activity,
}: {
  storage: Storage | null;
  admin: boolean;
  activity: ActivityItem[] | null;
}) {
  return (
    <div className="dash-row res-row">
      {admin ? (
        <DiskGlance storage={storage} />
      ) : (
        <section className="dash-panel res-note" aria-label="Disk space">
          <Icon name="server" size={17} />
          <p>Disk space is visible to the server's administrator.</p>
        </section>
      )}
      <ActiveNow items={activity} />
    </div>
  );
}
function DiskGlance({ storage }: { storage: Storage | null }) {
  if (!storage)
    return (
      <section className="dash-panel disk-glance" aria-labelledby="disk-title">
        <header className="dash-head">
          <h2 id="disk-title">Disk space</h2>
        </header>
        <p className="muted">Reading disk space…</p>
      </section>
    );
  const used = Math.max(0, storage.total - storage.free);
  const torrents = Math.min(storage.cacheBytes ?? 0, used);
  const pct = (n: number) => `${(n / (storage.total || 1)) * 100}%`;
  const [value, unit] = preciseBytes(storage.free).split(" ");
  const reserve = storage.limits?.minFreeBytes;
  const low =
    typeof reserve === "number" && storage.free < Math.max(reserve * 5, 100e9);
  return (
    <section
      className={`dash-panel disk-glance ${low ? "low" : ""}`}
      aria-labelledby="disk-title"
    >
      <header className="dash-head">
        <h2 id="disk-title">Disk space</h2>
      </header>
      <p className="glance-big">
        {value}
        <small>{unit}</small>
      </p>
      <p className="glance-cap">
        available of {preciseBytes(storage.total)}
        {low && typeof reserve === "number" && (
          <> · new torrents need {bytes(reserve)} free</>
        )}
      </p>
      <div
        className="glance-bar"
        role="img"
        aria-label={`${bytes(torrents)} torrents, ${bytes(used - torrents)} other files, ${preciseBytes(storage.free)} free`}
      >
        <span className="torrents" style={{ width: pct(torrents) }} />
        <span className="other" style={{ width: pct(used - torrents) }} />
      </div>
      <ul className="glance-key">
        <li className="torrents">Torrents {bytes(torrents)}</li>
        <li className="other">Other {bytes(used - torrents)}</li>
      </ul>
    </section>
  );
}
function ActiveNow({ items }: { items: ActivityItem[] | null }) {
  const shown = (items ?? []).slice(0, 3);
  return (
    <section className="dash-panel active-now" aria-labelledby="active-title">
      <header className="dash-head">
        <h2 id="active-title">Active now</h2>
        {shown.length > 0 && <span className="live-pill">Live</span>}
      </header>
      {shown.length ? (
        <ul className="active-items">
          {shown.map((item) => {
            const progress =
              item.kind === "download" && item.total
                ? Math.min(1, item.done / item.total)
                : null;
            const left =
              progress !== null && item.rate > 0 && item.total
                ? timeLeft((item.total - item.done) / item.rate)
                : "";
            return (
              <li key={item.id}>
                <span className="active-icon" aria-hidden="true">
                  <Icon
                    name={item.kind === "download" ? "download" : "play"}
                    size={15}
                  />
                </span>
                <span className="active-main">
                  <span className="active-name" title={item.name}>
                    {item.name}
                  </span>
                  {progress !== null && (
                    <span
                      className="active-progress"
                      role="progressbar"
                      aria-label={`${item.name} downloaded`}
                      aria-valuenow={Math.round(progress * 100)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <span style={{ transform: `scaleX(${progress})` }} />
                    </span>
                  )}
                </span>
                <span className="active-meta">
                  <span>
                    {item.rate > 0 ? `${bytes(item.rate)}/s` : "Waiting"}
                  </span>
                  <small>
                    {progress !== null
                      ? left || `${Math.round(progress * 100)}%`
                      : "Streaming"}
                  </small>
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="active-empty">
          {items === null
            ? "Checking…"
            : "Nothing is downloading or streaming right now."}
        </p>
      )}
    </section>
  );
}

// ── Your server: the last few health checks, then what each part is doing ──
interface HealthCheck {
  at: number;
  health: Health | null;
  /** the server answered, even if with an error */
  reached: boolean;
}
const HEARTBEAT_LENGTH = 24;
const shortNames: Record<string, string> = {
  Application: "App",
  "Torrent engine": "Engine",
};
const healthy = (value: string | boolean | undefined) =>
  value === "ok" || value === true;
const checkOk = (check: HealthCheck) => check.health?.status === "ok";
/** what is wrong, in one phrase, and what it means */
function diagnose(check: HealthCheck): { title: string; why: string } | null {
  const h = check.health;
  if (!h)
    return check.reached
      ? {
          title: "Server error",
          why: "Your server answered with an error, so your library may not load until it recovers.",
        }
      : {
          title: "Can't reach server",
          why: "This browser can't reach your server. Check that it's running and that you're online.",
        };
  if (!healthy(h.database))
    return {
      title: "Database not answering",
      why: "Your library can't load or save until the database is back.",
    };
  if (h.upstream === "unconfigured")
    return {
      title: "Engine not configured",
      why: "Torrents can't open until the engine is set up in the server's configuration.",
    };
  if (!healthy(h.upstream))
    return {
      title: "Engine unavailable",
      why: "The engine isn't answering. Torrents can't open until it's back.",
    };
  return null;
}
const minutes = (ms: number) => Math.floor(ms / 60000);
function since(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 3) return "just now";
  if (s < 60) return `${s}s ago`;
  return `${minutes(ms)} min ago`;
}
/** "Checked 14s ago", kept current */
function CheckedAgo({ at }: { at?: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!at) return null;
  return <span className="muted">Checked {since(Date.now() - at)}</span>;
}
function ServerPanel({
  checks,
  checking,
  onCheck,
  onDetails,
}: {
  checks: HealthCheck[];
  checking: boolean;
  onCheck: () => void;
  onDetails: () => void;
}) {
  const last = checks[checks.length - 1];
  const problem = last ? diagnose(last) : null;
  // how long the current state has held: back to the first check that agrees
  let streak = checks.length - 1;
  while (streak > 0 && checkOk(checks[streak - 1]) === checkOk(last)) streak--;
  const held = last ? minutes(last.at - checks[streak].at) : 0;
  const headline = !last
    ? "Checking…"
    : problem
      ? problem.title + (held >= 1 ? ` for ${held} min` : "")
      : held >= 1
        ? `Healthy for ${held} min`
        : "Healthy";
  const failed = checks.filter((check) => !checkOk(check)).length;
  const h = last?.health;
  // a part the app can't see (server unreachable) is unknown, not failed
  type Tone = "ok" | "bad" | "wait" | "unknown";
  const state = (ok: boolean, word: string): [Tone, string] =>
    ok ? ["ok", "Running"] : ["bad", word];
  const cells: Array<[string, Tone, string]> = !last
    ? ["Application", "Torrent engine", "Database"].map((name) => [
        name,
        "wait",
        "Checking",
      ])
    : [
        ["Application", ...state(last.reached, "Not reachable")],
        [
          "Torrent engine",
          ...(h
            ? state(
                healthy(h.upstream),
                h.upstream === "unconfigured"
                  ? "Not configured"
                  : "Not answering",
              )
            : (["unknown", "Unknown"] as [Tone, string])),
        ],
        [
          "Database",
          ...(h
            ? state(healthy(h.database), "Not answering")
            : last.reached
              ? (["bad", "Not answering"] as [Tone, string])
              : (["unknown", "Unknown"] as [Tone, string])),
        ],
      ];
  const oldest = checks[0];
  return (
    <section
      className="dash-panel dash-overview server-panel"
      aria-labelledby="server-title"
    >
      <header className="dash-head">
        <h2 id="server-title">Your server</h2>
        <button
          className="check-now"
          onClick={onCheck}
          disabled={checking}
          data-busy={checking}
          aria-label={
            checking ? "Checking your server" : "Check your server now"
          }
        >
          <span className="check-icon">
            <Icon name="refresh" size={14} />
          </span>
          {checking ? "Checking…" : "Check now"}
        </button>
      </header>
      <p className="hb-state" role="status">
        <strong className={!last ? "wait" : problem ? "bad" : "ok"}>
          {headline}
        </strong>
        <CheckedAgo at={last?.at} />
      </p>
      <ol
        className="hb-strip"
        role="img"
        aria-label={
          checks.length
            ? `Last ${checks.length} checks: ${checks.length - failed} healthy, ${failed} with problems.`
            : "No checks yet."
        }
      >
        {Array.from({ length: HEARTBEAT_LENGTH }, (_, i) => {
          const check = checks[i - (HEARTBEAT_LENGTH - checks.length)];
          return (
            <li
              key={i}
              className={!check ? "slot-idle" : checkOk(check) ? "ok" : "bad"}
              title={
                check
                  ? `${new Date(check.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })} · ${diagnose(check)?.title ?? "Healthy"}`
                  : undefined
              }
            />
          );
        })}
      </ol>
      <div className="hb-scale" aria-hidden="true">
        <span>{oldest ? since(Date.now() - oldest.at) : ""}</span>
        <span>now</span>
      </div>
      {/* one bar, three thirds; a failing third widens and carries its fix */}
      {/* three equal thirds; a failing third turns red and opens connection details */}
      <ul className="hc-bar" aria-label="Health checks">
        {cells.map(([name, tone, word]) => (
          <li key={name} className={tone} title={`${name}: ${word}`}>
            {tone === "bad" ? (
              <button
                className="hc-open"
                onClick={onDetails}
                aria-label={`${name}: ${word}. Open connection details`}
              >
                {shortNames[name] ?? name}
              </button>
            ) : (
              <>
                <span className="hc-name">{shortNames[name] ?? name}</span>
                <span className="sr-only">: {word}</span>
              </>
            )}
          </li>
        ))}
      </ul>
      {problem && <p className="hc-why">{problem.why}</p>}
      <p className="privacy-note">
        <Icon name="server" size={15} />
        <span>
          Files travel through your server. Its IP address participates in the
          torrent swarm.
        </span>
      </p>
    </section>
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
                ? `Resume at ${Math.floor(entry.progress.position / 60)}:${String(Math.floor(entry.progress.position % 60)).padStart(2, "0")}`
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
