import {
  Archive, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Download, File, FileSpreadsheet, FileText, Film, Folder,
  FolderInput, FolderOpen, FolderPlus, Grid3x3, House, Image, Laptop, LogOut, Ellipsis, Music, Pencil, Plus,
  RotateCcw, Search, Settings, Trash2, Upload, Users, X, Camera, Check, Store, LayoutGrid, ExternalLink, Send, Bell, Clock, ArrowLeft, AppWindow,
  Baby, Book, BookOpen, Clapperboard, Disc3, Eye, Gamepad2, GraduationCap, Headphones, Images, Library, Mic, Newspaper, Podcast,
  HandHelping, History, TriangleAlert, Tv, TvMinimal, UserRound, UserRoundPlus, UserRoundX, Video, type LucideIcon,
} from 'lucide-react';
import type { FileKind } from './format';

export {
  Archive, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Download, File, Folder, FolderInput, FolderOpen, FolderPlus,
  Grid3x3, House, Image, Laptop, LogOut, Ellipsis, Pencil, Plus, RotateCcw, Search, Settings, Trash2, Upload,
  Users, X, Camera, Check, Store, LayoutGrid, ExternalLink, Send, Bell, Clock, ArrowLeft, AppWindow, Eye, HandHelping, History,
  TriangleAlert, UserRound, UserRoundPlus, UserRoundX,
};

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

/** An app's icon: an image the Control Panel gave (data: or https), else a folder. */
export function AppIcon({ icon, size = 20 }: { icon?: string; size?: number }) {
  if (icon && (icon.startsWith('data:image/') || icon.startsWith('https://'))) {
    return <img className="app" src={icon} width={size} height={size} alt="" />;
  }
  return <span className="app none" style={{ width: size, height: size }}><LayoutGrid size={size * 0.7} aria-hidden="true" /></span>;
}
