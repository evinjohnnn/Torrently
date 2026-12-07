import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Hls from "hls.js";
import {
  api,
  fileUrl,
  type Playback,
  type Progress,
  type Resource,
  type TorrentFile,
} from "./api";
import { Icon } from "./icons";

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
// a subtitle file's name as a menu reads it: "British (SDH).eng.srt" →
// "British (SDH)"; one named after the whole release is the release's own
function trackName(label: string, index: number) {
  const name = label
    .replace(/\.(srt|vtt|ass|ssa|sub)$/i, "")
    .replace(/[._-](eng|en|spa|es|fre|fra|fr|ger|deu|de|ita|it|por|pt)$/i, "")
    .trim();
  if (!name) return `Subtitles ${index + 1}`;
  if (/(2160p|1080p|720p|480p|web-?rip|web-?dl|blu-?ray|hdrip|x26[45])/i.test(name))
    return "Release subtitles";
  return name.replace(/[._]+/g, " ");
}
const MODES = [
  ["direct", "Original file"],
  ["hls", "HLS, no conversion"],
  ["transcode", "Convert for browser"],
] as const;

export function Player({
  resource,
  file,
  resume,
  title,
  onProgress,
  onClose,
}: {
  resource: Resource;
  file: TorrentFile;
  resume?: Progress | null;
  /** the film's name, shown over the picture in full screen */
  title?: string;
  onProgress: (progress: Progress) => void;
  onClose: () => void;
}) {
  const media = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const [mode, setMode] = useState<"direct" | "hls" | "transcode">("direct");
  const [attempt, setAttempt] = useState(0);
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [error, setError] = useState("");
  const [state, setState] = useState("Preparing playback…");
  const [audioTracks, setAudioTracks] = useState<
    Array<{ id: number; name: string }>
  >([]);
  const [subtitleTracks, setSubtitleTracks] = useState<
    Array<{ id: number; name: string }>
  >([]);
  const [foundSubtitles, setFoundSubtitles] = useState<
    Array<{ url: string; label: string; language: string }>
  >([]);
  const [subtitleSearch, setSubtitleSearch] = useState("");
  const [findingSubtitles, setFindingSubtitles] = useState(false);
  const [caption, setCaption] = useState<{ url: string; label: string } | null>(
    null,
  );
  const [subtitleError, setSubtitleError] = useState("");
  const [offset, setOffset] = useState(0);
  const [position, setPosition] = useState(0);
  const [seekInput, setSeekInput] = useState<number | null>(null);
  const [seeking, setSeeking] = useState(false);
  const [reload, setReload] = useState(0);
  // the player's own controls: what the picture is doing, and what is open
  const [paused, setPaused] = useState(true);
  const [length, setLength] = useState(0);
  const [loaded, setLoaded] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [audio, setAudio] = useState(0);
  const [chrome, setChrome] = useState(true);
  const [menu, setMenu] = useState<"captions" | "settings" | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [captions, setCaptions] = useState<
    Array<{ index: number; label: string; full: string; on: boolean }>
  >([]);
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // a tap that only reveals the controls shouldn't also pause the film
  const revealTap = useRef(false);
  // one click plays or pauses, a double click goes full screen; the single
  // waits a moment so a double doesn't also pause
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const seekOffset = useRef(0);
  const seekLock = useRef(false);
  const pendingTarget = useRef<number | null>(null);
  const resumeAfterSeek = useRef(false);
  const captionBase = useRef(
    new WeakMap<TextTrackCue, { start: number; end: number }>(),
  );
  const lastSave = useRef(0);
  const progressRef = useRef(onProgress);
  progressRef.current = onProgress;
  // leaving the page (another tab, another film) keeps the exact position;
  // a layout cleanup runs while the video element is still attached
  const saveRef = useRef(save);
  saveRef.current = save;
  useLayoutEffect(() => () => saveRef.current(true), []);

  useEffect(() => {
    const cancel = new AbortController();
    setError("");
    setPlayback(null);
    setState("Preparing playback…");
    seekOffset.current = 0;
    pendingTarget.current = null;
    setPosition(0);
    api<Playback>(
      `${fileUrl(resource.id, file.id, "playback")}?mode=${mode}`,
      {},
      cancel.signal,
    )
      .then(setPlayback)
      .catch((e) => {
        if (!cancel.signal.aborted) {
          setError(e.message);
          setState("");
        }
      });
    return () => cancel.abort();
  }, [resource.id, file.id, mode, attempt]);

  useEffect(() => {
    const element = media.current;
    if (!element || !playback) return;
    let hls: Hls | undefined;
    setAudioTracks([]);
    setSubtitleTracks([]);
    if (
      playback.type === "hls" &&
      !element.canPlayType("application/vnd.apple.mpegurl")
    ) {
      if (!Hls.isSupported()) {
        setError(
          "This browser cannot play this HLS stream. Try Safari or a current Chromium browser.",
        );
        return;
      }
      hls = new Hls({ maxBufferLength: 30, maxMaxBufferLength: 60 });
      hlsRef.current = hls;
      hls.loadSource(playback.url);
      hls.attachMedia(element);
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_, data) =>
        setAudioTracks(
          data.audioTracks.map((track, i) => ({
            id: i,
            name: track.name || track.lang || `Track ${i + 1}`,
          })),
        ),
      );
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_, data) =>
        setSubtitleTracks(
          data.subtitleTracks.map((track, i) => ({
            id: i,
            name: track.name || track.lang || `Subtitle ${i + 1}`,
          })),
        ),
      );
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          setError(
            "The stream stopped. Retry playback; torrent peers or the transcoder may be unavailable.",
          );
          setState("");
        }
      });
    } else {
      element.src = playback.url;
    }
    return () => {
      hls?.destroy();
      hlsRef.current = null;
      element.removeAttribute("src");
      element.load();
    };
  }, [playback, reload]);

  useEffect(() => {
    if (!playback) return;
    const ticket = playback.url.split("/").pop()!;
    const release = () => {
      void api(`/api/playback/${encodeURIComponent(ticket)}`, {
        method: "DELETE",
        keepalive: true,
      }).catch(() => {});
    };
    window.addEventListener("pagehide", release);
    return () => {
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [playback]);

  useEffect(() => {
    if (
      playback?.session &&
      resume?.fileId === file.id &&
      resume.position > 0 &&
      resume.position < (playback.duration ?? 0) - 3
    )
      void seekTo(resume.position);
  }, [playback]);

  useEffect(
    () => () => {
      if (caption) URL.revokeObjectURL(caption.url);
    },
    [caption],
  );

  function save(force = false) {
    const element = media.current;
    const duration = playback?.session ? playback.duration : element?.duration;
    if (
      !element ||
      !duration ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      seekLock.current
    )
      return;
    if (force || Date.now() - lastSave.current > 10000) {
      lastSave.current = Date.now();
      progressRef.current({
        fileId: file.id,
        position:
          (playback?.session ? seekOffset.current : 0) + element.currentTime,
        duration,
      });
    }
  }
  async function seekTo(target: number) {
    if (!playback?.session || seekLock.current) return;
    seekLock.current = true;
    setSeeking(true);
    setError("");
    setState("Seeking through the server…");
    resumeAfterSeek.current = media.current ? !media.current.paused : false;
    const targetTime = Math.max(0, Math.min(playback.duration ?? 0, target));
    try {
      const ticket = playback.url.split("/").pop()!;
      const result = await api<{ offset?: number }>(
        `/api/playback/${encodeURIComponent(ticket)}/seek`,
        { method: "POST", body: JSON.stringify({ position: targetTime }) },
      );
      let nextOffset = result.offset;
      if (nextOffset === undefined || !Number.isFinite(nextOffset)) {
        const response = await fetch(playback.url, {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!response.ok)
          throw new Error(
            "The updated stream could not be loaded. Retry seeking.",
          );
        const text = await response.text();
        const match = text.match(/^#EXT-X-SESSION-OFFSET:([\d.]+)/m);
        if (!match)
          throw new Error(
            "The server did not provide the new stream position. Retry playback.",
          );
        nextOffset = Number(match[1]);
      }
      seekOffset.current = nextOffset;
      pendingTarget.current = Math.max(0, targetTime - nextOffset);
      setPosition(targetTime);
      setReload((value) => value + 1);
      applyCaptionTiming(offset);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Seeking failed. Please retry.",
      );
      setState("");
    } finally {
      seekLock.current = false;
      setSeeking(false);
      setSeekInput(null);
    }
  }
  // the full film's length: a converted session knows it before the
  // browser does, since the browser only sees the part from the last seek
  const total = playback?.session ? (playback.duration ?? 0) : length;
  function seek(target: number) {
    const element = media.current;
    if (!element) return;
    const to = Math.max(0, Math.min(total || element.duration || 0, target));
    if (playback?.session) void seekTo(to);
    else {
      element.currentTime = to;
      setPosition(to);
    }
  }
  const skip = (delta: number) => seek(position + delta);
  function togglePlay() {
    const element = media.current;
    if (!element) return;
    if (element.paused) void element.play().catch(() => {});
    else element.pause();
  }
  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void stage.current?.requestFullscreen().catch(() => {});
  }
  // the controls show on any movement and fade after a still moment, unless
  // the film is paused or a menu is open
  function wake() {
    setChrome(true);
    clearTimeout(idle.current);
    idle.current = setTimeout(() => {
      // an open menu keeps them up; the DOM knows, a stale closure wouldn't
      if (
        media.current &&
        !media.current.paused &&
        !stage.current?.querySelector(".player-menu")
      )
        setChrome(false);
    }, 2800);
  }
  function readCaptions() {
    const tracks = Array.from(media.current?.textTracks ?? []);
    setCaptions(
      tracks.flatMap((track, index) =>
        track.kind === "subtitles" || track.kind === "captions"
          ? [
              {
                index,
                label: trackName(track.label || track.language, index),
                full: track.label || track.language,
                on: track.mode === "showing",
              },
            ]
          : [],
      ),
    );
  }
  function showCaption(index: number) {
    Array.from(media.current?.textTracks ?? []).forEach((track, i) => {
      if (track.kind === "subtitles" || track.kind === "captions")
        track.mode = i === index ? "showing" : "disabled";
    });
    readCaptions();
  }
  function keyboard(event: React.KeyboardEvent<HTMLDivElement>) {
    // keys meant for a control (a slider, a menu) stay with it
    const target = event.target as HTMLElement;
    if (target.closest("input, select, .player-menu")) return;
    const key = event.key.toLowerCase();
    // Space on a focused button is that button's own press
    if (key === " " && target.closest("button, a, label")) return;
    if (key === " " || key === "k") togglePlay();
    else if (key === "arrowleft" || key === "j") skip(-10);
    else if (key === "arrowright" || key === "l") skip(10);
    else if (key === "f" && file.kind === "video") toggleFullscreen();
    else if (key === "m" && media.current)
      media.current.muted = !media.current.muted;
    else if (key === "escape" && menu) setMenu(null);
    else return;
    event.preventDefault();
    wake();
  }
  useEffect(() => {
    const element = media.current;
    if (!element) return;
    const tracks = element.textTracks;
    readCaptions();
    tracks.addEventListener("addtrack", readCaptions);
    tracks.addEventListener("removetrack", readCaptions);
    tracks.addEventListener("change", readCaptions);
    const screen = () =>
      setFullscreen(document.fullscreenElement === stage.current);
    document.addEventListener("fullscreenchange", screen);
    return () => {
      tracks.removeEventListener("addtrack", readCaptions);
      tracks.removeEventListener("removetrack", readCaptions);
      tracks.removeEventListener("change", readCaptions);
      document.removeEventListener("fullscreenchange", screen);
      clearTimeout(idle.current);
      clearTimeout(clickTimer.current);
    };
  }, [file.id]);
  // a paused film or an open menu keeps the controls up
  useEffect(() => {
    if (paused || menu) {
      clearTimeout(idle.current);
      setChrome(true);
    } else wake();
  }, [paused, menu]);
  async function uploadCaption(file?: File) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024 || !/\.(srt|vtt)$/i.test(file.name)) {
      setSubtitleError("Choose an SRT or VTT subtitle smaller than 2 MB.");
      return;
    }
    const text = (await file.text()).replace(/^\uFEFF/, "");
    const vtt = /\.srt$/i.test(file.name)
      ? `WEBVTT\n\n${text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")}`
      : text;
    if (!vtt.trimStart().startsWith("WEBVTT")) {
      setSubtitleError("This is not a valid WebVTT subtitle.");
      return;
    }
    setCaption({
      url: URL.createObjectURL(new Blob([vtt], { type: "text/vtt" })),
      label: file.name,
    });
    setOffset(0);
    setSubtitleError("");
  }
  function shiftSubtitles(next: number) {
    applyCaptionTiming(next);
    setOffset(next);
  }
  function applyCaptionTiming(delay: number) {
    const tracks =
      media.current?.querySelectorAll<HTMLTrackElement>("track") ?? [];
    for (const track of Array.from(tracks))
      for (const cue of Array.from(track.track.cues ?? [])) {
        let base = captionBase.current.get(cue);
        if (!base) {
          base = { start: cue.startTime, end: cue.endTime };
          captionBase.current.set(cue, base);
        }
        const shift = delay - (playback?.session ? seekOffset.current : 0);
        cue.startTime = base.start + shift;
        cue.endTime = base.end + shift;
      }
  }
  async function findSubtitles() {
    setFindingSubtitles(true);
    setSubtitleSearch("");
    try {
      const result = await api<{
        tracks: Array<{ url: string; label: string; language: string }>;
        pending: boolean;
        configured: boolean;
      }>(fileUrl(resource.id, file.id, "subtitles"));
      setFoundSubtitles(result.tracks);
      if (!result.configured)
        setSubtitleSearch("OpenSubtitles is not configured on this server.");
      else if (result.pending)
        setSubtitleSearch(
          "The server is searching for subtitles. Try again shortly.",
        );
      else
        setSubtitleSearch(
          result.tracks.length
            ? `${result.tracks.length} subtitle ${result.tracks.length === 1 ? "track" : "tracks"} added. Select a language from the player’s subtitle menu.`
            : "No external subtitles were found for this file. You can upload an SRT or VTT file.",
        );
    } catch (e) {
      setSubtitleSearch(
        e instanceof Error
          ? e.message
          : "Subtitle search failed. Please retry.",
      );
    } finally {
      setFindingSubtitles(false);
    }
  }
  const shown = seekInput ?? position;
  const played = total > 0 ? Math.min(100, (shown / total) * 100) : 0;
  const ahead = total > 0 ? Math.min(100, (loaded / total) * 100) : 0;
  const waiting = !error && state !== "" && state !== "Ready to play";
  const hasSubtitles =
    captions.length > 0 ||
    !!caption ||
    foundSubtitles.length > 0 ||
    (playback?.subtitles?.length ?? 0) > 0;
  // audio keeps the browser's own bar; the stage is for pictures
  const custom = file.kind === "video";
  return (
    <section className="player-panel" aria-label="Media player">
      <div
        ref={stage}
        className={`player-stage ${custom ? "custom" : ""} ${chrome ? "awake" : ""} ${paused ? "paused" : ""}`}
        tabIndex={custom ? 0 : undefined}
        onKeyDown={custom ? keyboard : undefined}
        onPointerMove={custom ? wake : undefined}
        onPointerDown={
          custom
            ? (event) => {
                revealTap.current = event.pointerType === "touch" && !chrome;
                wake();
              }
            : undefined
        }
      >
        <video
          key={file.id}
          ref={media}
          className={file.kind === "audio" ? "media audio-media" : "media"}
          controls={!custom}
          playsInline
          preload="metadata"
          onClick={() => {
            if (!custom) return;
            // a click that closes a menu, or a tap that only shows the
            // controls, doesn't also start or stop the film
            if (menu) return setMenu(null);
            if (revealTap.current) {
              revealTap.current = false;
              return;
            }
            clearTimeout(clickTimer.current);
            clickTimer.current = setTimeout(togglePlay, 220);
          }}
          onDoubleClick={
            custom
              ? () => {
                  clearTimeout(clickTimer.current);
                  toggleFullscreen();
                }
              : undefined
          }
          onPlay={() => setPaused(false)}
          onPause={() => {
            setPaused(true);
            save(true);
          }}
          onWaiting={() => setState("Buffering from torrent peers…")}
          onPlaying={() => setState("")}
          onCanPlay={() => setState("Ready to play")}
          onVolumeChange={() => {
            const el = media.current;
            if (!el) return;
            setVolume(el.volume);
            setMuted(el.muted);
          }}
          onDurationChange={() => setLength(media.current?.duration || 0)}
          onProgress={() => {
            const el = media.current;
            if (!el?.buffered.length) return;
            const base = playback?.session ? seekOffset.current : 0;
            setLoaded(base + el.buffered.end(el.buffered.length - 1));
          }}
          onTimeUpdate={() => {
            const el = media.current;
            if (el)
              setPosition(
                (playback?.session ? seekOffset.current : 0) + el.currentTime,
              );
            save();
          }}
          onEnded={() => save(true)}
          onError={() => {
            setError(
              "This file could not be played. Try another playback mode, or download the original file.",
            );
            setState("");
          }}
          onLoadedMetadata={() => {
            const el = media.current;
            if (el) setLength(el.duration || 0);
            if (el && pendingTarget.current !== null) {
              el.currentTime = pendingTarget.current;
              pendingTarget.current = null;
              if (resumeAfterSeek.current) void el.play().catch(() => {});
            } else if (
              el &&
              !playback?.session &&
              resume?.fileId === file.id &&
              resume.position < el.duration - 3
            )
              el.currentTime = resume.position;
            // a reload (seek, retry) keeps the chosen speed
            if (el) el.playbackRate = speed;
            setState("Ready to play");
            readCaptions();
          }}
        >
          {playback?.subtitles?.map((subtitle, i) => (
            <track
              key={subtitle.url}
              kind="subtitles"
              src={subtitle.url}
              label={subtitle.label}
              srcLang={subtitle.language || `und-${i}`}
              onLoad={() => applyCaptionTiming(offset)}
            />
          ))}
          {foundSubtitles
            .filter(
              (subtitle) =>
                !playback?.subtitles?.some(
                  (existing) => existing.url === subtitle.url,
                ),
            )
            .map((subtitle) => (
              <track
                key={subtitle.url}
                kind="subtitles"
                src={subtitle.url}
                label={subtitle.label}
                srcLang={subtitle.language || "und"}
                onLoad={() => applyCaptionTiming(offset)}
              />
            ))}
          {caption && (
            <track
              key={caption.url}
              data-uploaded="true"
              kind="subtitles"
              src={caption.url}
              label={caption.label}
              srcLang="und"
              default
              onLoad={() => applyCaptionTiming(offset)}
            />
          )}
          Your browser does not support HTML5 media playback.
        </video>
        {custom && (
          <>
            {/* what the stream is doing, in the middle of the picture */}
            {(waiting || error) && (
              <div className="player-center" role="status" aria-live="polite">
                {error ? (
                  <>
                    <p>{error}</p>
                    <button
                      className="player-pill"
                      onClick={() => setAttempt((value) => value + 1)}
                    >
                      Retry
                    </button>
                  </>
                ) : (
                  <>
                    <span className="player-spinner" aria-hidden="true" />
                    <p>{state}</p>
                  </>
                )}
              </div>
            )}
            {paused && !waiting && !error && (
              <button
                className="player-big-play"
                aria-label="Play"
                onClick={togglePlay}
              >
                <Icon name="play" size={34} />
              </button>
            )}
            <div className="player-top">
              <div className="player-title">
                {title && <strong>{title}</strong>}
                <span>{file.name}</span>
              </div>
              <button
                className="player-icon"
                onClick={() => {
                  save(true);
                  if (document.fullscreenElement)
                    void document.exitFullscreen().catch(() => {});
                  onClose();
                }}
                aria-label="Close player"
                title="Close"
              >
                <Icon name="close" size={20} />
              </button>
            </div>
            <div className="player-bottom">
              <div
                className="player-timeline"
                style={
                  {
                    "--played": `${played}%`,
                    "--ahead": `${ahead}%`,
                  } as React.CSSProperties
                }
              >
                <input
                  type="range"
                  aria-label="Seek"
                  aria-valuetext={`${formatTime(shown)} of ${formatTime(total)}`}
                  min={0}
                  max={total || 0}
                  step={1}
                  value={Math.min(shown, total || shown)}
                  disabled={seeking || !total}
                  onChange={(event) => setSeekInput(Number(event.target.value))}
                  onPointerUp={(event) => {
                    seek(Number(event.currentTarget.value));
                    if (!playback?.session) setSeekInput(null);
                  }}
                  onKeyUp={(event) => {
                    if (
                      ["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)
                    ) {
                      seek(Number(event.currentTarget.value));
                      if (!playback?.session) setSeekInput(null);
                    }
                  }}
                />
              </div>
              <div className="player-controls">
                <button
                  className="player-icon"
                  aria-label={paused ? "Play" : "Pause"}
                  title={paused ? "Play (k)" : "Pause (k)"}
                  onClick={togglePlay}
                >
                  <Icon name={paused ? "play" : "pause"} size={22} />
                </button>
                <button
                  className="player-icon"
                  aria-label="Back 10 seconds"
                  title="Back 10 seconds (j)"
                  onClick={() => skip(-10)}
                >
                  <Icon name="rewind" size={21} />
                  <small aria-hidden="true">10</small>
                </button>
                <button
                  className="player-icon"
                  aria-label="Forward 10 seconds"
                  title="Forward 10 seconds (l)"
                  onClick={() => skip(10)}
                >
                  <Icon name="forward" size={21} />
                  <small aria-hidden="true">10</small>
                </button>
                <div className="player-volume">
                  <button
                    className="player-icon"
                    aria-label={muted || volume === 0 ? "Unmute" : "Mute"}
                    title={muted ? "Unmute (m)" : "Mute (m)"}
                    onClick={() => {
                      if (media.current) media.current.muted = !media.current.muted;
                    }}
                  >
                    <Icon name={muted || volume === 0 ? "muted" : "sound"} size={21} />
                  </button>
                  <input
                    type="range"
                    aria-label="Volume"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    style={{ "--level": `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
                    onChange={(event) => {
                      const el = media.current;
                      if (!el) return;
                      el.volume = Number(event.target.value);
                      el.muted = el.volume === 0;
                    }}
                  />
                </div>
                <span className="player-time">
                  {formatTime(shown)}
                  <span> / {formatTime(total)}</span>
                </span>
                <span className="player-spacer" />
                <div className="player-menu-anchor">
                  <button
                    className={`player-icon ${captions.some((track) => track.on) ? "lit" : ""}`}
                    aria-label="Subtitles"
                    aria-expanded={menu === "captions"}
                    title="Subtitles"
                    onClick={() => setMenu(menu === "captions" ? null : "captions")}
                  >
                    <Icon name="captions" size={22} />
                  </button>
                  {menu === "captions" && (
                    <div className="player-menu" role="dialog" aria-label="Subtitles">
                      <p className="player-menu-label">Subtitles</p>
                      <div role="radiogroup" aria-label="Subtitle track" className="player-options column">
                        <button
                          role="radio"
                          aria-checked={!captions.some((track) => track.on)}
                          onClick={() => showCaption(-1)}
                        >
                          Off
                        </button>
                        {captions.map((track) => (
                          <button
                            key={track.index}
                            role="radio"
                            aria-checked={track.on}
                            title={track.full}
                            onClick={() => showCaption(track.index)}
                          >
                            <span>{track.label}</span>
                          </button>
                        ))}
                      </div>
                      {subtitleTracks.length > 0 && (
                        <>
                          <p className="player-menu-label">In the stream</p>
                          <div className="player-options column">
                            {subtitleTracks.map((track) => (
                              <button
                                key={track.id}
                                title={track.name}
                                onClick={() => {
                                  if (hlsRef.current) hlsRef.current.subtitleTrack = track.id;
                                }}
                              >
                                <span>{trackName(track.name, track.id)}</span>
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                      {hasSubtitles && (
                        <>
                          <p className="player-menu-label">Timing</p>
                          <div role="radiogroup" aria-label="Subtitle delay" className="player-options">
                            {[-5, -2, -1, 0, 1, 2, 5].map((value) => (
                              <button
                                key={value}
                                role="radio"
                                aria-checked={offset === value}
                                onClick={() => shiftSubtitles(value)}
                              >
                                {value > 0 ? "+" : ""}
                                {value}s
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                      <div className="player-menu-actions">
                        <button
                          className="player-pill"
                          disabled={findingSubtitles}
                          onClick={() => void findSubtitles()}
                        >
                          <Icon name="search" size={15} />
                          {findingSubtitles ? "Finding…" : "Find online"}
                        </button>
                        <label className="player-pill upload-caption">
                          <Icon name="upload" size={15} />
                          Add a file
                          <input
                            type="file"
                            accept=".vtt,.srt"
                            onChange={(event) => void uploadCaption(event.target.files?.[0])}
                          />
                        </label>
                      </div>
                      {subtitleError && <p className="player-menu-note error" role="alert">{subtitleError}</p>}
                      {subtitleSearch && <p className="player-menu-note" role="status">{subtitleSearch}</p>}
                    </div>
                  )}
                </div>
                <div className="player-menu-anchor">
                  <button
                    className="player-icon"
                    aria-label="Settings"
                    aria-expanded={menu === "settings"}
                    title="Settings"
                    onClick={() => setMenu(menu === "settings" ? null : "settings")}
                  >
                    <Icon name="settings" size={21} />
                  </button>
                  {menu === "settings" && (
                    <div className="player-menu" role="dialog" aria-label="Settings">
                      <p className="player-menu-label">Speed</p>
                      <div role="radiogroup" aria-label="Playback speed" className="player-options">
                        {SPEEDS.map((value) => (
                          <button
                            key={value}
                            role="radio"
                            aria-checked={speed === value}
                            onClick={() => {
                              setSpeed(value);
                              if (media.current) media.current.playbackRate = value;
                            }}
                          >
                            {value}×
                          </button>
                        ))}
                      </div>
                      {audioTracks.length > 1 && (
                        <>
                          <p className="player-menu-label">Audio</p>
                          <div role="radiogroup" aria-label="Audio track" className="player-options column">
                            {audioTracks.map((track) => (
                              <button
                                key={track.id}
                                role="radio"
                                aria-checked={audio === track.id}
                                onClick={() => {
                                  setAudio(track.id);
                                  if (hlsRef.current) hlsRef.current.audioTrack = track.id;
                                }}
                              >
                                <span>{track.name}</span>
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                      <p className="player-menu-label">Playback</p>
                      <div role="radiogroup" aria-label="Playback mode" className="player-options column">
                        {MODES.map(([value, label]) => (
                          <button
                            key={value}
                            role="radio"
                            aria-checked={mode === value}
                            onClick={() => setMode(value)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <p className="player-menu-note">
                        Original plays what your browser can decode. Converting
                        uses the server&rsquo;s CPU and starts only when chosen.
                      </p>
                      <div className="player-menu-actions">
                        <button
                          className="player-pill"
                          onClick={() => setAttempt((value) => value + 1)}
                        >
                          <Icon name="refresh" size={15} />
                          Retry
                        </button>
                        <a
                          className="player-pill"
                          href={fileUrl(resource.id, file.id)}
                          download={file.name}
                        >
                          <Icon name="download" size={15} />
                          Original file
                        </a>
                      </div>
                    </div>
                  )}
                </div>
                {"pictureInPictureEnabled" in document &&
                  document.pictureInPictureEnabled && (
                    <button
                      className="player-icon"
                      aria-label="Picture in picture"
                      title="Picture in picture"
                      onClick={() => {
                        if (document.pictureInPictureElement)
                          void document.exitPictureInPicture().catch(() => {});
                        else void media.current?.requestPictureInPicture().catch(() => {});
                      }}
                    >
                      <Icon name="pip" size={21} />
                    </button>
                  )}
                <button
                  className="player-icon"
                  aria-label={fullscreen ? "Exit full screen" : "Full screen"}
                  title={fullscreen ? "Exit full screen (f)" : "Full screen (f)"}
                  onClick={toggleFullscreen}
                >
                  <Icon name={fullscreen ? "shrink" : "expand"} size={21} />
                </button>
              </div>
            </div>
          </>
        )}
      </div>
      {!custom && (
        <div className="player-status" aria-live="polite">
          {error ? <span className="error-text">{error}</span> : state}
        </div>
      )}
    </section>
  );
}

function formatTime(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 3600) > 0 ? `${Math.floor(whole / 3600)}:` : ""}${String(Math.floor(whole / 60) % 60).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
}
