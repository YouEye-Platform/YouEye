import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type TouchEvent } from 'react';
import { ChevronLeft, ChevronRight, Download, Ellipsis, X } from 'lucide-react';
import { downloadURL } from './api';
import { extension } from './format';
import { currentLanguage, t } from './i18n';
import { neighbour, previewKind, thumbnailURL, type MediaFile } from './media';
import { Artwork, usePlayback, usePlayerActions } from './player';
import { useSecondTry } from './second-try';
import { Menu, type MenuItem } from './ui';

const textMax = 1 << 20;

/** The start of an answer, and whether it had more: an app's file whose size isn't known comes whole, not as the part asked for. */
export async function firstBytes(response: Response, max: number) {
  const reader = response.body!.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  let more = false;
  while (!more) {
    const { done, value } = await reader.read();
    if (done) break;
    more = value.length > max - length;
    parts.push(value.subarray(0, max - length));
    length += parts[parts.length - 1].length;
  }
  if (more) void reader.cancel().catch(() => { /* The rest isn't wanted. */ });
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return { bytes, more };
}

type Encoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1251' | 'windows-1252';

/** Bytes as text; `cut`: they end where the reading stopped, perhaps inside a letter, which is left out. */
export function decoded(bytes: Uint8Array, encoding: Encoding, cut = false): string {
  return new TextDecoder(encoding).decode(bytes, { stream: cut });
}

/**
 * How a text file is written: what its mark says, else UTF-8 where it is that, else the old Windows letters of the
 * page's language (nothing in the file says which).
 */
export function encodingOf(bytes: Uint8Array, language: string, cut = false): Encoding {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut });
    return 'utf-8';
  } catch {
    return language === 'ru' ? 'windows-1251' : 'windows-1252';
  }
}

/** A text and, under it, the choice of how to read it: for what is on screen only, nothing is written. */
export function TextPage({ bytes, cut }: { bytes: Uint8Array; cut: boolean }) {
  const found = useMemo(() => encodingOf(bytes, currentLanguage(), cut), [bytes, cut]);
  const [chosen, setChosen] = useState<Encoding>();
  const encoding = chosen ?? found;
  const text = useMemo(() => decoded(bytes, encoding, cut), [bytes, encoding, cut]);
  const marked = found.startsWith('utf-16') ? [[found, 'UTF-16']] : [];
  return <>
    <div className="reading">
      {cut && <p className="muted">{t('firstPart')}</p>}
      <pre>{text}</pre>
    </div>
    <label className="encoding small muted"><span>{t('encoding')}</span>
      <select className="input" value={encoding} onChange={event => setChosen(event.target.value as Encoding)}>
        {[...marked, ['utf-8', 'UTF-8'], ['windows-1252', t('encodingWestern')], ['windows-1251', t('encodingCyrillic')]]
          .map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
  </>;
}

function PlainText({ file, fail }: { file: MediaFile; fail: () => void }) {
  const [read, setRead] = useState<{ bytes: Uint8Array; cut: boolean }>();
  const url = downloadURL(file.path, true, file.entry.id);
  useEffect(() => {
    const request = new AbortController();
    if (!file.entry.size) return;
    void fetch(url, { headers: { Range: `bytes=0-${textMax - 1}` }, signal: request.signal })
      .then(async response => {
        if (!response.ok || !response.headers.get('Content-Type')?.startsWith('text/plain')) throw Error();
        const start = await firstBytes(response, textMax);
        setRead({ bytes: start.bytes, cut: start.more || file.entry.size > textMax });
      }).catch(() => { if (!request.signal.aborted) fail(); });
    return () => request.abort();
  }, [url, fail, file.entry.size]);
  return <div className="text">
    {read ? <TextPage {...read} /> : <div className="reading"><pre>{file.entry.size ? t('loading') : ''}</pre></div>}
  </div>;
}

function distance(touches: React.TouchList) {
  return Math.hypot(touches[1].clientX - touches[0].clientX, touches[1].clientY - touches[0].clientY);
}

function Photo({ file, fail }: { file: MediaFile; fail: () => void }) {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number } | null>(null);
  const gesture = useRef({ distance: 0, scale: 1, x: 0, y: 0, tap: 0 });
  const converted = ['heic', 'heif', 'tif', 'tiff'].includes(extension(file.entry.name));
  const { waiting, onError } = useSecondTry(fail);
  const toggle = () => {
    setOffset({ x: 0, y: 0 });
    setScale(scale > 1 ? 1 : 2);
  };
  const start = (event: TouchEvent) => {
    const touches = event.touches;
    const now = Date.now();
    if (touches.length === 1 && now - gesture.current.tap < 300) toggle();
    gesture.current = { x: touches[0].clientX - offset.x, y: touches[0].clientY - offset.y,
      distance: touches.length === 2 ? distance(touches) : 0, scale, tap: touches.length === 1 ? now : 0 };
  };
  const pan = (target: Element, x: number, y: number) => {
    const img = target.querySelector('img');
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    const fit = Math.min(target.clientWidth / img.naturalWidth, target.clientHeight / img.naturalHeight);
    const limit = (value: number, pixels: number, space: number) =>
      Math.sign(value) * Math.min(Math.abs(value), Math.max(0, pixels * fit * scale - space) / 2);
    setOffset({ x: limit(x, img.naturalWidth, target.clientWidth), y: limit(y, img.naturalHeight, target.clientHeight) });
  };
  const move = (event: TouchEvent) => {
    const { touches } = event;
    const origin = gesture.current;
    origin.tap = 0;
    if (touches.length === 2 && origin.distance) {
      setScale(Math.max(1, Math.min(5, origin.scale * distance(touches) / origin.distance)));
      setOffset({ x: 0, y: 0 });
    } else if (scale > 1 && touches.length === 1 && !origin.distance) {
      pan(event.currentTarget, touches[0].clientX - origin.x, touches[0].clientY - origin.y);
    }
  };
  return <div className="photo" data-zoomed={scale > 1} onTouchStart={start} onTouchMove={move}
    onPointerDown={event => {
      if (event.pointerType !== 'mouse' || scale === 1) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { x: event.clientX - offset.x, y: event.clientY - offset.y };
    }}
    onPointerMove={event => {
      if (drag.current) pan(event.currentTarget, event.clientX - drag.current.x, event.clientY - drag.current.y);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onDoubleClick={event => { if (!gesture.current.tap || Date.now() - gesture.current.tap > 400) toggle(); event.preventDefault(); }}>
    {waiting ? <p className="muted">{t('loading')}</p> : <img draggable="false" src={converted ? thumbnailURL(file, 'm') : downloadURL(file.path, true, file.entry.id)} alt={file.entry.name}
      style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }} onError={converted ? onError : fail} />}
  </div>;
}

function Content({ file }: { file: MediaFile }) {
  const [failed, setFailed] = useState(false);
  const fail = useCallback(() => setFailed(true), []);
  const player = usePlayback();
  const { pause, setVideo } = usePlayerActions();
  const kind = previewKind(file.entry);
  useEffect(() => {
    if (kind !== 'video') return;
    setVideo(true);
    return () => setVideo(false);
  }, [kind, setVideo]);
  if (failed) return <div className="preview-error" role="alert"><p>{t(kind === 'video' ? 'cannotPlay' : 'cannotPreview')}</p>
    <a className="btn" href={downloadURL(file.path, false, file.entry.id)} download>{t('download')}</a></div>;
  if (kind === 'text') return <PlainText file={file} fail={fail} />;
  if (kind === 'video') return <video controls playsInline autoPlay src={downloadURL(file.path, true, file.entry.id)}
    onPlay={pause} onError={fail} />;
  if (kind === 'audio') return <div className="now-playing"><Artwork file={file} />{player.controls}</div>;
  return <Photo file={file} fail={fail} />;
}

/** One file full screen, with the rest of its list (`files`, a folder's or Recent's) before and after it. */
export function Viewer({ files, current, open, follow, close, items, star }: {
  files: MediaFile[]; current: MediaFile; open: (file: MediaFile) => void; follow: (file: MediaFile) => void;
  close: () => void; items: (file: MediaFile) => Array<MenuItem | 'separator'>;
  /** Its star, where it can have one. */
  star?: (path: string) => React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [anchor, setMenu] = useState<{ element: HTMLElement; path: string } | null>(null);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const player = usePlayback();
  // Music goes on to the next track by itself: the viewer shows the one playing.
  const file = previewKind(current.entry) === 'audio'
    ? files.find(item => item.path === player.file?.path) ?? current : current;
  const { name } = file.entry;
  const menu = anchor?.path === file.path ? anchor.element : null;
  if (anchor && !menu) setMenu(null);
  const index = files.findIndex(item => item.path === file.path);
  const previous = neighbour(files, index, -1);
  const next = neighbour(files, index, 1);
  useEffect(() => { if (file.path !== current.path) follow(file); });
  // Closed while it is still in the page: only then the browser puts the focus back on the file it was opened from.
  useLayoutEffect(() => {
    const layer = dialog.current!;
    layer.showModal();
    return () => layer.close();
  }, []);
  // On the document: a press on the picture, or on an arrow that ends there, leaves the focus outside the dialog.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (menu || (event.target as HTMLElement).matches('input,select,video')) return;
      if (event.key === 'ArrowRight' && next) open(next);
      if (event.key === 'ArrowLeft' && previous) open(previous);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });
  // The second click of a double-click that opened the viewer lands in it: it is not one of the viewer's own.
  const clicked = useRef(false);
  const ownClick = (event: MouseEvent) => {
    if (event.detail === 1) clicked.current = true;
    if (event.detail < 2 || clicked.current) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return <dialog ref={dialog} className="viewer" aria-label={name}
    onClickCapture={ownClick} onDoubleClickCapture={ownClick}
    onCancel={event => { event.preventDefault(); if (menu) setMenu(null); else close(); }}>
    <div className="viewer-bar">
      <button className="ib" onClick={close} aria-label={t('close')}><X /></button>
      <span className="nm grow" aria-live="polite">{name}</span>
      {star?.(file.path)}
      <a className="ib" href={downloadURL(file.path, false, file.entry.id)} download aria-label={t('download')}><Download size={20} /></a>
      <button className="ib" onClick={event => setMenu(menu ? null : { element: event.currentTarget, path: file.path })} aria-haspopup="menu"
        aria-label={t('actions', { name })}><Ellipsis /></button>
    </div>
    {/* One player for all tracks: a new one per track would drop the keyboard's focus. */}
    <div key={previewKind(file.entry) === 'audio' ? 'audio' : file.path} className="viewer-content"
      onTouchStart={event => {
        const touch = event.touches[0];
        const target = event.target as HTMLElement;
        // Native video controls retarget touches to the video. Leave their seek area alone.
        const seeking = target instanceof HTMLVideoElement && touch.clientY >= target.getBoundingClientRect().bottom - 88;
        swipe.current = event.touches.length === 1 && !seeking && !target.closest('input,button,select,[data-zoomed=true]')
          ? { x: touch.clientX, y: touch.clientY } : null;
      }}
      onTouchCancel={() => { swipe.current = null; }}
      onTouchEnd={event => {
        if (!swipe.current) return;
        const dx = event.changedTouches[0].clientX - swipe.current.x;
        const dy = event.changedTouches[0].clientY - swipe.current.y;
        swipe.current = null;
        const dest = dx > 0 ? previous : next;
        if (dest && Math.abs(dx) > Math.max(55, Math.abs(dy) * 2)) open(dest);
      }}>
      <Content file={file} />
    </div>
    <div className="viewer-nav">
      <button className="ib" aria-disabled={!previous} onClick={() => previous && open(previous)} aria-label={t('previousFile')}><ChevronLeft /></button>
      <span className="num">{index + 1} / {files.length}</span>
      <button className="ib" aria-disabled={!next} onClick={() => next && open(next)} aria-label={t('nextFile')}><ChevronRight /></button>
    </div>
    {menu && <Menu anchor={menu} onClose={() => setMenu(null)} label={t('actions', { name })}
      items={items(file).map(item => item === 'separator' || !item.onSelect ? item :
        { ...item, onSelect: () => { close(); item.onSelect?.(); } })} />}
  </dialog>;
}
