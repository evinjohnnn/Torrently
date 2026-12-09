// A user's own Stremio addons: the list every movie sheet and Settings share,
// the browser-side stream lookup, and the picker that installs them from the
// public addon catalogues. The server stores the addresses but never fetches
// one; each user's browser asks their addons itself.
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api } from "./api";
import { Icon } from "./icons";
import { addonBase, torrentStreams } from "../shared/streams";
import type { MovieStream, UserAddon } from "../shared/contracts";

// one list for the whole page, so an install in the picker shows in an open
// sheet without it having to ask again
let owner = "",
  current: UserAddon[] | "failed" | undefined;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export function setAddons(list: UserAddon[]) {
  current = list;
  emit();
}
/** the signed-in user's addons; undefined while they load */
export function useAddons(userId: string) {
  const list = useSyncExternalStore(subscribe, () =>
    owner === userId ? current : undefined,
  );
  useEffect(() => {
    if (owner === userId) return;
    owner = userId;
    current = undefined;
    emit();
    api<UserAddon[]>("/api/addons")
      .then((list) => owner === userId && setAddons(list))
      .catch(() => {
        if (owner !== userId) return;
        current = "failed";
        emit();
      });
  }, [userId]);
  return list;
}

const MAX_BODY = 2_000_000;
async function addonJson(url: string, signal?: AbortSignal) {
  const response = await fetch(url, {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
      : AbortSignal.timeout(10000),
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`The addon answered ${response.status}.`);
  const text = await response.text();
  if (text.length > MAX_BODY) throw new Error("The addon's answer is too big.");
  return JSON.parse(text) as unknown;
}

/** Torrents for a film from the user's enabled addons and the server's
 * indexers, one copy of each. "off" when there is nowhere to look. */
export async function findStreams(
  addons: UserAddon[],
  imdbId: string,
  signal: AbortSignal,
): Promise<MovieStream[] | "off"> {
  const mine = addons.filter((addon) => addon.enabled);
  const [indexers, ...answers] = await Promise.allSettled([
    api<MovieStream[]>(`/api/streams/${imdbId}`, {}, signal),
    ...mine.map(async (addon) =>
      torrentStreams(
        await addonJson(
          `${addonBase(addon.url)}/stream/movie/${imdbId}.json`,
          signal,
        ),
      ),
    ),
  ]);
  // the user's addons first, then the indexers, as Webtor merges them
  const found = [...answers, indexers].flatMap((answer) =>
    answer.status === "fulfilled" ? [answer.value] : [],
  );
  if (!found.length) throw new Error("Streams could not be loaded.");
  if (!mine.length && indexers.status === "fulfilled" && !indexers.value.length)
    return "off";
  const seen = new Set<string>();
  return found
    .flat()
    .filter((stream) => !seen.has(stream.infoHash) && seen.add(stream.infoHash))
    .slice(0, 500);
}

interface Manifest {
  id?: string;
  name?: string;
  description?: string;
  logo?: string;
  types?: string[];
  resources?: (string | { name?: string; types?: string[] })[];
  behaviorHints?: { adult?: boolean; configurationRequired?: boolean };
}
/** whether an addon answers stream requests for films */
function streamsMovies(manifest: Manifest) {
  const resources = Array.isArray(manifest.resources) ? manifest.resources : [];
  const stream = resources.find(
    (r) => (typeof r === "string" ? r : r?.name) === "stream",
  );
  const types = [
    ...(Array.isArray(manifest.types) ? manifest.types : []),
    ...(typeof stream === "object" && Array.isArray(stream?.types)
      ? stream.types
      : []),
  ];
  return !!stream && types.includes("movie");
}
const addonName = (manifest: Manifest, url: string) =>
  (typeof manifest.name === "string" && manifest.name.trim().slice(0, 80)) ||
  new URL(url).hostname;

/** Reads an addon's manifest from the browser for "Add by URL": its name,
 * and an error when it can't stream films. */
export async function readAddon(input: string) {
  const url = input.trim().replace(/^stremio:\/\//i, "https://");
  if (!/^https?:\/\//i.test(url))
    throw new Error("Paste the addon's https:// manifest address.");
  const manifest = (await addonJson(`${addonBase(url)}/manifest.json`).catch(
    () => {
      throw new Error("That address didn't return an addon manifest.");
    },
  )) as Manifest;
  if (!streamsMovies(manifest))
    throw new Error("That addon doesn't provide movie streams.");
  const manifestUrl = `${addonBase(url)}/manifest.json`;
  return { url: manifestUrl, name: addonName(manifest, manifestUrl) };
}

type SourceKey = "official" | "community";
const SOURCES: Record<
  SourceKey,
  { label: string; description: string; url: string }
> = {
  official: {
    label: "Official Stremio",
    description: "Curated addons from the Stremio team",
    url: "https://api.strem.io/addonscollection.json",
  },
  community: {
    label: "Community",
    description: "Community-curated addons from stremio-addons.net",
    url: "https://stremio-addons.net/api/addon_catalog/all/stremio-addons.net.json",
  },
};
interface CatalogAddon {
  url: string;
  manifest: Manifest;
  source: SourceKey;
}
async function catalog(source: SourceKey): Promise<CatalogAddon[]> {
  const data = (await addonJson(SOURCES[source].url)) as
    | { transportUrl?: string; manifest?: Manifest }[]
    | { addons?: { transportUrl?: string; manifest?: Manifest }[] };
  const list = Array.isArray(data) ? data : data?.addons;
  if (!Array.isArray(list)) throw new Error("The catalogue looks different.");
  return list.flatMap((addon) =>
    typeof addon?.transportUrl === "string" &&
    /^https:\/\//i.test(addon.transportUrl) &&
    addon.manifest
      ? [{ url: addon.transportUrl, manifest: addon.manifest, source }]
      : [],
  );
}
// the same addon often sits in both catalogues, or once per hosted instance
// ("stremio.comet.fast.twaD"); the official copy wins
const plainId = (id = "") => id.replace(/\.[A-Za-z0-9]{3,5}$/, "");
const plainName = (name = "") =>
  name
    .toLowerCase()
    .replace(/\s*\|.*$/, "")
    .trim();
function unique(addons: CatalogAddon[]) {
  const kept: CatalogAddon[] = [];
  for (const addon of addons) {
    const twin = kept.findIndex(
      (k) =>
        plainId(k.manifest.id) === plainId(addon.manifest.id) ||
        (!!addon.manifest.name &&
          plainName(k.manifest.name) === plainName(addon.manifest.name)),
    );
    if (twin < 0) kept.push(addon);
    else if (addon.source === "official" && kept[twin].source !== "official")
      kept[twin] = addon;
  }
  return kept;
}

/** Two steps: which catalogues to look in, then which addons to install. */
export function AddonWizard({
  installed,
  onClose,
}: {
  /** manifest addresses already installed, shown as such */
  installed: string[];
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<1 | 2>(1);
  const [sources, setSources] = useState<Record<SourceKey, boolean>>({
    official: false,
    community: false,
  });
  const [addons, setList] = useState<CatalogAddon[]>();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [adult, setAdult] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    // the sheet itself takes focus, so the × doesn't open with a ring on it
    dialog.current?.focus();
  }, []);
  const keys = Object.keys(SOURCES) as SourceKey[];
  const all = keys.every((key) => sources[key]);
  const next = async () => {
    setStep(2);
    setList(undefined);
    setError("");
    const chosen = keys.filter((key) => sources[key]);
    // official first, so a duplicate keeps its official copy
    const answers = await Promise.allSettled(chosen.map(catalog));
    const failed = answers.flatMap((answer, i) =>
      answer.status === "rejected" ? [SOURCES[chosen[i]].label] : [],
    );
    if (failed.length) setError(`${failed.join(" and ")} could not be loaded.`);
    setList(
      unique(
        answers.flatMap((answer) =>
          answer.status === "fulfilled" ? answer.value : [],
        ),
      ).filter(
        (addon) =>
          streamsMovies(addon.manifest) &&
          // these do nothing until set up on their own site first
          !addon.manifest.behaviorHints?.configurationRequired,
      ),
    );
  };
  const adultCount = addons?.filter(
    (addon) => addon.manifest.behaviorHints?.adult,
  ).length;
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();
    return (addons ?? []).filter(
      (addon) =>
        (adult || !addon.manifest.behaviorHints?.adult) &&
        (!words ||
          `${addon.manifest.name ?? ""} ${addon.manifest.description ?? ""}`
            .toLowerCase()
            .includes(words)),
    );
  }, [addons, adult, query]);
  const install = async () => {
    setSaving(true);
    setError("");
    try {
      const chosen = (addons ?? []).filter((addon) => picked.has(addon.url));
      setAddons(
        await api<UserAddon[]>("/api/addons", {
          method: "POST",
          body: JSON.stringify({
            addons: chosen.map((addon) => ({
              url: addon.url,
              name: addonName(addon.manifest, addon.url),
            })),
          }),
        }),
      );
      dialog.current?.close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };
  const chosen = keys.filter((key) => sources[key]).length;
  return (
    <dialog
      ref={dialog}
      className="addon-wizard"
      aria-labelledby="addon-wizard-title"
      aria-describedby="addon-wizard-sub"
      tabIndex={-1}
      // React passes a dialog's close and cancel up its tree: kept here, so
      // closing the picker doesn't close the movie sheet it opened from
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
      onCancel={(event) => event.stopPropagation()}
      // a stray click on the backdrop never loses a selection
      onClick={(event) => event.stopPropagation()}
    >
      <header className="addon-head">
        <div className="addon-steps">
          {step === 2 && (
            <button
              type="button"
              className="addon-icon"
              aria-label="Back to sources"
              onClick={() => setStep(1)}
            >
              <Icon name="back" size={16} />
            </button>
          )}
          <span>Step {step} of 2</span>
          <span className="addon-progress" aria-hidden="true">
            <i className="on" />
            <i className={step === 2 ? "on" : ""} />
          </span>
          <button
            type="button"
            className="addon-icon addon-close"
            aria-label="Close"
            onClick={() => dialog.current?.close()}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
        <h2 id="addon-wizard-title">
          {step === 1 ? "Pick where to find addons" : "Choose your addons"}
        </h2>
        <p id="addon-wizard-sub">
          {step === 1
            ? "Torrently lists addons from the catalogues you choose. You can add or remove addons later in Settings."
            : "Your browser asks the addons you install for a film's streams."}
        </p>
      </header>
      {step === 1 ? (
        <>
          <div className="addon-label-row">
            <span>Catalogues</span>
            <button
              type="button"
              className="addon-text"
              onClick={() => setSources({ official: !all, community: !all })}
            >
              {all ? "Clear" : "Select both"}
            </button>
          </div>
          <div className="addon-sources">
            {keys.map((key) => (
              <label
                key={key}
                className={`addon-tile ${sources[key] ? "on" : ""}`}
              >
                <input
                  className="sr-only"
                  type="checkbox"
                  checked={sources[key]}
                  onChange={() =>
                    setSources((now) => ({ ...now, [key]: !now[key] }))
                  }
                />
                <span className="addon-tile-text">
                  <strong>{SOURCES[key].label}</strong>
                  <small>{SOURCES[key].description}</small>
                </span>
                <span className="addon-tick" aria-hidden="true">
                  <Icon name="check" size={13} />
                </span>
              </label>
            ))}
          </div>
          <div className="addon-foot">
            <span>
              {chosen
                ? `${chosen} catalogue${chosen === 1 ? "" : "s"} selected`
                : "Pick at least one"}
            </span>
            <button
              type="button"
              className="addon-primary"
              disabled={!chosen}
              onClick={() => void next()}
            >
              Browse addons
              <Icon name="arrow" size={16} />
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="addon-tools">
            <label className="addon-search">
              <Icon name="search" size={16} />
              <input
                type="search"
                placeholder="Search addons"
                aria-label="Search addons"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            {!!adultCount && (
              <label className={`addon-chip ${adult ? "on" : ""}`}>
                <input
                  className="sr-only"
                  type="checkbox"
                  checked={adult}
                  onChange={() => {
                    setAdult(!adult);
                    // hiding them unpicks them, so nothing hidden installs
                    if (adult)
                      setPicked(
                        (now) =>
                          new Set(
                            [...now].filter(
                              (url) =>
                                !addons?.find((a) => a.url === url)?.manifest
                                  .behaviorHints?.adult,
                            ),
                          ),
                      );
                  }}
                />
                18+ ({adultCount})
              </label>
            )}
          </div>
          {error && (
            <p className="addon-error" role="alert">
              {error}
            </p>
          )}
          {!addons ? (
            <p className="addon-note" role="status">
              Loading addon catalogues…
            </p>
          ) : (
            <ul className="addon-list">
              {!shown.length && (
                <li className="addon-note">No addons match that search.</li>
              )}
              {shown.map((addon) => {
                const have = installed.includes(addon.url);
                return (
                  <li key={addon.url}>
                    <AddonRow
                      addon={addon}
                      have={have}
                      checked={have || picked.has(addon.url)}
                      onToggle={() =>
                        setPicked((now) => {
                          const next = new Set(now);
                          if (!next.delete(addon.url)) next.add(addon.url);
                          return next;
                        })
                      }
                    />
                  </li>
                );
              })}
            </ul>
          )}
          <div className="addon-foot">
            <span>
              {picked.size} selected · {shown.length} shown
            </span>
            <button
              type="button"
              className="addon-primary"
              disabled={!picked.size || saving}
              onClick={() => void install()}
            >
              {saving
                ? "Installing…"
                : `Install ${picked.size || ""} ${picked.size === 1 ? "addon" : "addons"}`}
            </button>
          </div>
        </>
      )}
      <p className="addon-disclaimer">
        <Icon name="info" size={14} />
        <span>
          Addons and their catalogues are third-party services, not part of
          Torrently. Torrently doesn't run, review or endorse them; you choose
          what to install and are responsible for what you watch through them.
        </span>
      </p>
    </dialog>
  );
}

function AddonRow({
  addon,
  have,
  checked,
  onToggle,
}: {
  addon: CatalogAddon;
  have: boolean;
  checked: boolean;
  onToggle: () => void;
}) {
  const [broken, setBroken] = useState(false);
  const { manifest } = addon;
  const logo =
    typeof manifest.logo === "string" && /^https:\/\//i.test(manifest.logo)
      ? manifest.logo
      : "";
  return (
    <label
      className={`addon-tile addon-row ${checked ? "on" : ""} ${have ? "have" : ""}`}
    >
      <input
        className="sr-only"
        type="checkbox"
        checked={checked}
        disabled={have}
        onChange={onToggle}
      />
      {logo && !broken ? (
        <img
          className="addon-mark"
          src={logo}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
        />
      ) : (
        <span className="addon-mark" aria-hidden="true">
          {(manifest.name || "?")[0]}
        </span>
      )}
      <span className="addon-tile-text">
        <strong>
          {manifest.name || "Unnamed addon"}
          <em className={addon.source}>
            {addon.source === "official" ? "Official" : "Community"}
          </em>
          {have && <em>Installed</em>}
        </strong>
        {manifest.description && <small>{manifest.description}</small>}
      </span>
      <span className="addon-tick" aria-hidden="true">
        <Icon name="check" size={13} />
      </span>
    </label>
  );
}
