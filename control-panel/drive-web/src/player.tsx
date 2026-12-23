import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Music, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react';
import { flushSync } from 'react-dom';
import { downloadURL } from './api';
import { t } from './i18n';
import { neighbour, thumbnailURL, tracks, type MediaFile } from './media';
import { useSecondTry } from './second-try';

type Queue = { files: MediaFile[]; index: number };
interface PlaybackActions {
  play: (file: MediaFile, files: MediaFile[]) => void;
  pause: () => void;
  setVideo: (active: boolean) => void;
}

const Actions = createContext<PlaybackActions | null>(null);
const PlaybackContext = createContext<{ file?: MediaFile; controls: ReactNode }>({ controls: null });
export function usePlayerActions() {
  return useContext(Actions)!;
}
export function usePlayback() {
  return useContext(PlaybackContext)!;
}

function time(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}

/** A song's cover: a new picture for each song, or the last song's would stay until the new one is there. */
export function Artwork({ file }: { file: MediaFile }) {
  const url = thumbnailURL(file, 's');
  return file.entry.thumb ? <Cover key={url} url={url} /> : <NoCover />;
}

function NoCover() {
  return <Music className="cover" aria-hidden="true" />;
}

function Cover({ url }: { url: string }) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const { waiting, onError } = useSecondTry(useCallback(() => setFailed(true), []));
  return <>
    {!loaded && <NoCover />}
    {!failed && !waiting && <img className="cover" src={url} alt="" hidden={!loaded} onLoad={() => setLoaded(true)} onError={onError} />}
  </>;
}

/** Runs a change that swaps the seek bar for the "can't play" link or back: the one keeps the other's focus. */
function keepFocus(change: () => void) {
  const progress = document.activeElement?.closest('.progress');
  flushSync(change);
  if (progress && !progress.contains(document.activeElement)) progress.querySelector<HTMLElement>('a,input')?.focus();
}

/** The audio element lives above folder navigation. The queue snapshots the order at play time. */
export function Player({ children }: { children: ReactNode }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [queue, setQueue] = useState<Queue>();
  const [video, setVideo] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [duration, setDuration] = useState(0);
  const [failed, setFailed] = useState(false);
  const file = queue?.files[queue.index];
  const play = useCallback((next: MediaFile, all: MediaFile[]) => {
    const files = tracks(all);
    const index = files.findIndex(item => item.path === next.path);
    if (index >= 0) setQueue({ files, index });
  }, []);
  const pause = useCallback(() => audio.current?.pause(), []);
  const resume = useCallback(() => {
    const element = audio.current;
    if (!element) return;
    void element.play().catch(error => {
      if (audio.current === element && error.name !== 'AbortError' && error.name !== 'NotAllowedError') keepFocus(() => setFailed(true));
    });
  }, []);
  const step = useCallback((delta: number) => {
    setQueue(q => q && neighbour(q.files, q.index, delta) ? { ...q, index: q.index + delta } : q);
  }, []);

  // The bar goes with its button: the focus goes to the page behind it.
  const stop = () => {
    pause();
    setQueue(undefined);
    const page = document.querySelector('main');
    if (page) page.tabIndex = -1;
    page?.focus({ preventScroll: true });
  };

  const actions = useMemo(() => ({ play, pause, setVideo }), [play, pause]);
  useEffect(() => { if (queue) resume(); }, [queue, resume]);
  useEffect(() => {
    if (!queue || video || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const current = queue.files[queue.index];
    const session = navigator.mediaSession;
    session.metadata = new MediaMetadata({
      title: current.entry.name, artwork: current.entry.thumb ? [{ src: thumbnailURL(current, 's'), type: 'image/jpeg' }] : [],
    });
    const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', resume], ['pause', pause], ['nexttrack', () => step(1)], ['previoustrack', () => step(-1)],
      ['seekto', action => {
        if (audio.current && action.seekTime !== undefined) audio.current.currentTime = action.seekTime;
      }],
    ];
    for (const [name, handler] of actions) {
      try { session.setActionHandler(name, handler); } catch { /* Some platforms offer only play and pause. */ }
    }
    return () => {
      for (const [name] of actions) {
        try { session.setActionHandler(name, null); } catch { /* Unsupported action. */ }
      }
      session.metadata = null;
    };
  }, [queue, resume, pause, step, video]);

  // Never `disabled`: that would drop the keyboard's focus when a track ends or the last one is reached.
  const controls = file && queue && (
    <div className="playback">
      <div className="transport">
        <button className="ib" aria-disabled={queue.index === 0} aria-label={t('previousTrack')} onClick={() => step(-1)}><SkipBack size={18} /></button>
        <button className="ib" aria-label={t(playing ? 'pause' : 'play')} onClick={playing ? pause : resume}>
          {playing ? <Pause size={22} /> : <Play size={22} />}
        </button>
        <button className="ib" aria-disabled={queue.index === queue.files.length - 1} aria-label={t('nextTrack')} onClick={() => step(1)}><SkipForward size={18} /></button>
      </div>
      <div className="progress">{failed ? <a className="lnk" href={downloadURL(file.path, false, file.entry.id)} download>{t('cannotPlay')} {t('download')}</a> :
        <label className="seek small num">{time(elapsed)}
          <input type="range" min="0" max={duration} value={Math.min(elapsed, duration)} step="0.1" aria-label={t('seek')}
            aria-valuetext={time(elapsed)} aria-disabled={!duration} onChange={event => {
              if (audio.current) {
                const to = Number(event.currentTarget.value);
                audio.current.currentTime = to;
                setElapsed(to);
              }
            }} />
          {time(duration)}</label>}</div>
    </div>
  );
  return <Actions.Provider value={actions}><PlaybackContext.Provider value={{ file, controls }}>
    {children}
    {file && <aside className="player" aria-label={t('musicPlayer')}>
      <audio ref={audio} src={downloadURL(file.path, true, file.entry.id)}
        onLoadStart={event => {
          const { paused } = event.currentTarget;
          keepFocus(() => { setElapsed(0); setDuration(0); setFailed(false); setPlaying(!paused); });
        }}
        onPlay={() => setPlaying(true)} onPlaying={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onDurationChange={event => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onTimeUpdate={event => setElapsed(event.currentTarget.currentTime)}
        onError={() => keepFocus(() => { setPlaying(false); setFailed(true); })} onEnded={() => { setPlaying(false); step(1); }} />
      <Artwork file={file} /><span className="nm">{file.entry.name}</span>{controls}
      <button className="ib" aria-label={t('stopMusic')} onClick={stop}><X size={18} /></button>
    </aside>}
  </PlaybackContext.Provider></Actions.Provider>;
}
