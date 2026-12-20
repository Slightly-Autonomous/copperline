import type { Board } from '@copperline/kicad-format';

export type Author = { kind: 'agent'; name: string } | { kind: 'person' } | { kind: 'outside' };
export type Op =
  | { kind: 'move_part'; ref: string; x_mm: number; y_mm: number; rot_deg: number; side?: 'top' | 'bottom' }
  | { kind: 'delete_track'; uuid: string }
  | { kind: 'add_track'; x1_mm: number; y1_mm: number; x2_mm: number; y2_mm: number; width_mm: number; layer: string; net: string }
  | { kind: 'set_lock'; ref: string; locked: boolean }
  | { kind: 'add_via'; x_mm: number; y_mm: number; size_mm: number; drill_mm: number; net: string }
  | { kind: 'delete_via'; uuid: string }
  /** Rewire a part's pins (an ECO): pad number -> net name, new nets included. Tracks and vias stay as they are. */
  | { kind: 'set_pins'; ref: string; pins: Record<string, string> }
  /** Where a part's reference is printed; layer moves it (e.g. to F.Fab when the silkscreen has no room). */
  | { kind: 'move_ref_text'; ref: string; x_mm: number; y_mm: number; layer?: string }
  /** Replace the drawings tagged `tag` (housing and keep-out marks) with these rectangles. */
  | { kind: 'set_marks'; tag: string; layer: string; rects: { x0_mm: number; y0_mm: number; x1_mm: number; y1_mm: number; label?: string }[] }
  /** Put a library part on the board: mod is its .kicad_mod text, pins maps pad numbers to nets. */
  | { kind: 'add_part'; ref: string; footprint: string; value: string; mod: string; pins: Record<string, string>; x_mm: number; y_mm: number; rot_deg: number }
  /** Replace the board outline with one rectangle. */
  | { kind: 'set_outline'; x0_mm: number; y0_mm: number; x1_mm: number; y1_mm: number }
  /** A copper pour; KiCad fills it (and every other pour) when the change applies. */
  | { kind: 'add_zone'; net: string; layers: string[]; outline: [number, number][]; clearance_mm: number; min_width_mm: number;
      thermal_gap_mm: number; thermal_bridge_mm: number; connect: 'thermal' | 'solid'; priority?: number }
  /** Refill every pour with KiCad (after routing changed what they flow around). Changes no other copper. */
  | { kind: 'fill_zones' };
export type Mode = 'watch' | 'takeover';
export type ChangeState = 'proposed' | 'applied' | 'rejected' | 'out_of_date';
export interface Change {
  id: string;
  author: Author;
  ops: Op[];
  summary: string;
  state: ChangeState;
  base_commit: string;
  commit?: string;
  created_ms: number;
  reason?: string;
  /** The thread whose action button created this proposal. */
  thread?: string;
  /** This change takes back that one. */
  undoes?: string;
  /** That change took this one back. */
  undone_by?: string;
  /** An agent accepted this proposal for the person, on their word (quoted as they said it). */
  accepted_for?: { agent: string; person_said: string };
}
export type EngineEvent =
  | { type: 'change'; change: Change }
  | { type: 'board'; board: Board }
  | { type: 'mode'; mode: Mode }
  /** What an agent points at (by: its name). address: anything; check/finding open a result; layer/select change the view. */
  | { type: 'focus'; note: string; by?: string; address?: string; x_mm?: number; y_mm?: number; ref?: string; check?: string; item?: number;
      finding?: string; layer?: 'all' | 'top' | 'bottom'; select?: string[] }
  | { type: 'thread'; thread: import('./threads.js').Thread };
