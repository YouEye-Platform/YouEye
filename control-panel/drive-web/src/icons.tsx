import {
  Archive, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Download, File, FileSpreadsheet, FileText, Film, Folder,
  FolderInput, FolderOpen, FolderPlus, House, Image, Laptop, LogOut, Ellipsis, Music, Pencil, Plus,
  RotateCcw, Search, Settings, Trash2, Upload, Users, X, Camera, Check, Store, LayoutGrid, ExternalLink, Send, Bell, Clock, ArrowLeft, AppWindow,
  Baby, Book, BookOpen, Clapperboard, Disc3, Eye, Gamepad2, GraduationCap, Headphones, Images, Library, Mic, Newspaper, Podcast,
  DraftingCompass, FileType, HandHelping, History, Presentation, Shapes, TriangleAlert, Tv, TvMinimal, UserRound, UserRoundPlus, UserRoundX, Video, Workflow, type LucideIcon,
} from 'lucide-react';
import type { CSSProperties } from 'react';
import type { FileKind } from './format';

export {
  Archive, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Download, File, Folder, FolderInput, FolderOpen, FolderPlus,
  House, Image, Laptop, LogOut, Ellipsis, Pencil, Plus, RotateCcw, Search, Settings, Trash2, Upload,
  Users, X, Camera, Check, Store, LayoutGrid, ExternalLink, Send, Bell, Clock, ArrowLeft, AppWindow, Eye, HandHelping, History,
  DraftingCompass, FileSpreadsheet, FileText, FileType, Presentation, Shapes, TriangleAlert, UserRound, UserRoundPlus, UserRoundX, Workflow,
};

/** Apps: the nine dots of the header's app drawer. */
export function AppsIcon({ size = 18 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" width={size} height={size} aria-hidden="true">
      {[4, 12, 20].map(cy => [4, 12, 20].map(cx => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2" />))}
    </svg>
  );
}

const kinds: Record<FileKind, LucideIcon> = {
  folder: Folder, image: Image, video: Film, audio: Music, sheet: FileSpreadsheet, text: FileText, archive: Archive,
  file: File,
};

export function KindIcon({ kind, size = 18 }: { kind: FileKind; size?: number }) {
  const Icon = kinds[kind];
  return <Icon className={`fic k-${kind}`} size={size} aria-hidden="true" />;
}

/** The pictures a Library folder can have (Lucide's names, from the Market); one that isn't here shows as a folder. */
const folders: Record<string, LucideIcon> = {
  archive: Archive, baby: Baby, book: Book, 'book-open': BookOpen, camera: Camera, clapperboard: Clapperboard, 'disc-3': Disc3,
  download: Download, 'file-text': FileText, film: Film, 'gamepad-2': Gamepad2, 'graduation-cap': GraduationCap, headphones: Headphones,
  image: Image, images: Images, library: Library, mic: Mic, music: Music, newspaper: Newspaper, podcast: Podcast, tv: Tv,
  'tv-minimal': TvMinimal, video: Video,
};

/** A Library folder's own picture. */
export function PlaceIcon({ icon, size = 18, className }: { icon?: string; size?: number; className?: string }) {
  const Icon = icon && Object.hasOwn(folders, icon) ? folders[icon] : Folder;
  return <Icon className={className} size={size} aria-hidden="true" />;
}

const isPicture = (icon: string | undefined): icon is string => !!icon && (icon.startsWith('data:image/') || icon.startsWith('https://'));

/**
 * An app's icon, as everywhere in YouEye: the picture the Control Panel gave (data: or https) as it is, in dark mode its
 * dark one or, when nobody checked it there, the same one on a light tile. No picture: a plain mark.
 */
export function AppIcon({ app: { icon, icon_dark: dark }, size = 20 }: { app: { icon?: string; icon_dark?: string }; size?: number }) {
  if (isPicture(icon)) {
    const picture = { width: size, height: size, style: { '--app-size': `${size}px`, width: size, height: size } as CSSProperties, alt: '' };
    if (!isPicture(dark)) return <img className={dark === 'tile' ? 'app on-tile' : 'app'} src={icon} {...picture} />;
    return <><img className="app for-light" src={icon} {...picture} /><img className="app for-dark" src={dark} {...picture} /></>;
  }
  return <span className="app none" style={{ width: size, height: size }}><LayoutGrid size={size * 0.7} aria-hidden="true" /></span>;
}
