/**
 * Edit home's state on a computer: whether the home is being edited, and which gallery is open down the
 * left side (Add widget or Wallpaper; one at a time). Plain logic, so it is tested without a browser.
 *
 * - The brush starts editing; Done leaves it and closes any gallery.
 * - Add widget and Wallpaper each open their gallery; pressing the open one again closes it, pressing
 *   the other swaps them.
 * - Esc closes the open gallery; with none open it leaves editing.
 * - When the home switches between the phone and computer layouts (a phone turned, a window resized), the
 *   layout that drew the galleries is gone: editing ends, and an unsaved wallpaper pick is put back.
 */

export type HomeGallery = "widgets" | "wallpaper";

export interface EditHomeState {
  editing: boolean;
  gallery: HomeGallery | null;
}

export type EditHomeAction =
  | { type: "start" }
  | { type: "toggle"; gallery: HomeGallery }
  | { type: "open"; gallery: HomeGallery }
  | { type: "close" }
  | { type: "escape" }
  | { type: "done" }
  | { type: "layout" };

export const EDIT_HOME_IDLE: EditHomeState = { editing: false, gallery: null };

export function editHomeReducer(state: EditHomeState, action: EditHomeAction): EditHomeState {
  switch (action.type) {
    case "start":
      return state.editing ? state : { editing: true, gallery: null };
    case "toggle":
      return { editing: true, gallery: state.gallery === action.gallery ? null : action.gallery };
    case "open":
      return state.editing && state.gallery === action.gallery ? state : { editing: true, gallery: action.gallery };
    case "close":
      return state.gallery ? { ...state, gallery: null } : state;
    case "escape":
      if (state.gallery) return { ...state, gallery: null };
      return state.editing ? EDIT_HOME_IDLE : state;
    case "done":
    case "layout":
      return EDIT_HOME_IDLE;
  }
}

/**
 * The wallpaper gallery's save, kept apart from the gallery it came from. Each gallery that opens or closes
 * (Done, Cancel, Esc, the phone's sheet swiped away, the other gallery, a layout switch) ends the last one's
 * turn: a save still under way then stores the wallpaper but neither closes nor locks the gallery that came
 * after it.
 */
export class WallpaperSaveTurn {
  private turn = 0;
  private saving = false;
  /** A save of the open gallery is under way (it takes no new picks meanwhile). */
  get busy(): boolean {
    return this.saving;
  }
  /** A gallery opened or closed: what was under way belongs to the gallery before. */
  next(): void {
    this.turn += 1;
    this.saving = false;
  }
  /** Starts the open gallery's save: its turn, or null while one is already under way. */
  begin(): number | null {
    if (this.saving) return null;
    this.saving = true;
    return this.turn;
  }
  /** Whether the save of `turn` still belongs to the open gallery. */
  owns(turn: number): boolean {
    return turn === this.turn;
  }
  /** The save of `turn` ended; true when it still belonged to the open gallery (now free again). */
  finish(turn: number): boolean {
    if (turn !== this.turn) return false;
    this.saving = false;
    return true;
  }
}
