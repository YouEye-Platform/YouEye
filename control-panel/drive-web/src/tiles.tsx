import { useEffect, useRef, useState } from 'react';
import { downloadURL } from './api';
import { kindOf } from './format';
import { KindIcon } from './icons';
import { thumbnailURL, tileKind, type MediaFile } from './media';

function pool(limit: number) {
  const waiting = new Set<() => void>();
  let running = 0;
  function run() {
    const first = waiting.values().next().value;
    if (first && running < limit) {
      waiting.delete(first);
      running++;
      first();
    }
  }
  return (job: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    const start = () => {
      void job(controller.signal).catch(() => { /* Keep the file icon. */ }).finally(() => { running--; run(); });
    };
    waiting.add(start);
    run();
    return () => { waiting.delete(start); controller.abort(); };
  };
}

const pictures = pool(6);
const videos = pool(4);

async function thumbnail(url: string, signal: AbortSignal) {
  let response = await fetch(url, { signal });
  if (response.status === 503) {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 2000);
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    response = await fetch(url, { signal });
  }
  if (response.ok && response.headers.get('Content-Type')?.startsWith('image/')) return response.blob();
}

// Keep a still, never a running decoder, for each visible video.
function firstFrame(url: string, signal: AbortSignal): Promise<Blob | null> {
  return new Promise(resolve => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    const timer = setTimeout(() => finish(null), 15000);
    function finish(frame: Blob | null) {
      clearTimeout(timer);
      video.onloadedmetadata = video.onseeked = video.onerror = null;
      signal.removeEventListener('abort', stop);
      video.removeAttribute('src');
      video.load();
      resolve(frame);
    }
    const stop = () => finish(null);
    signal.addEventListener('abort', stop, { once: true });
    video.onerror = stop;
    video.onloadedmetadata = () => {
      if (!video.videoWidth) return stop();
      video.currentTime = Math.min(0.01, video.duration / 2);
    };
    video.onseeked = () => {
      const canvas = document.createElement('canvas');
      const factor = Math.min(1, 256 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * factor));
      canvas.height = Math.max(1, Math.round(video.videoHeight * factor));
      canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(finish, 'image/jpeg', 0.8);
    };
    video.src = url;
  });
}

export function TilePicture({ file }: { file: MediaFile }) {
  const box = useRef<HTMLSpanElement>(null);
  const [picture, setPicture] = useState<{ source: string; url: string }>();
  const kind = tileKind(file.entry);
  const source = kind === 'frame'
    ? downloadURL(file.path, true, file.entry.id) + '&' + new URLSearchParams({ person: file.person, v: `${file.entry.size}-${file.entry.modified}` })
    : thumbnailURL(file, 's');
  useEffect(() => {
    if (kind === 'icon' || !box.current) return;
    let cancel: (() => void) | undefined;
    let url = '';
    const hide = () => {
      cancel?.();
      cancel = undefined;
      if (url) URL.revokeObjectURL(url);
      url = '';
    };
    const observer = new IntersectionObserver(([item]) => {
      if (!item.isIntersecting) {
        hide();
        setPicture(undefined);
      } else if (!cancel) {
        const enqueue = kind === 'frame' ? videos : pictures;
        cancel = enqueue(async signal => {
          const blob = await (kind === 'frame' ? firstFrame(source, signal) : thumbnail(source, signal));
          if (!signal.aborted && blob) {
            url = URL.createObjectURL(blob);
            setPicture({ source, url });
          }
        });
      }
    });
    observer.observe(box.current);
    return () => { observer.disconnect(); hide(); };
  }, [source, kind]);
  return <span ref={box} className="tile-picture">{picture?.source === source
    ? <img src={picture.url} alt="" /> : <KindIcon kind={kindOf(file.entry.name, file.entry.dir)} size={42} />}</span>;
}
