import type { CaseTransform, RenameMode, RenameRule, RenameTarget } from "../types";
import { COLUMN_BY_ID, DEFAULT_VISIBLE, type ColumnId } from "./columns";
import { DEFAULT_PHRASES } from "./rename";
import { parseMaxDim, parseQuality } from "./cover";
import type { SortDir } from "./sort";

export type Theme = "system" | "light" | "dark";
/** A Power Rename rule saved under a name. The portable-names warning is a setting, not part of the rule. */
export type PresetRule = Omit<RenameRule, "portable_warnings">;
export interface Preset {
  name: string;
  rule: PresetRule;
}

export interface Settings {
  theme: Theme;
  /** Table row height in px; the cover thumbnail grows with it. */
  rowHeight: number;
  /** Visible columns, in display order. */
  columns: ColumnId[];
  widths: Partial<Record<ColumnId, number>>;
  sort: { column: ColumnId; dir: SortDir } | null;
  lastFolder: string | null;
  safeMode: boolean;
  coverMaxDim: number;
  coverQuality: number;
  portableWarnings: boolean;
  cleanupPhrases: string[];
  presets: Preset[];
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  rowHeight: 26,
  columns: DEFAULT_VISIBLE,
  widths: {},
  sort: null,
  lastFolder: null,
  safeMode: false,
  coverMaxDim: 1200,
  coverQuality: 85,
  portableWarnings: true,
  cleanupPhrases: DEFAULT_PHRASES,
  presets: [],
};

export const MIN_WIDTH = 24;
export const MAX_WIDTH = 2000;
export const MIN_ROW_HEIGHT = 22;
export const MAX_ROW_HEIGHT = 96;

const TARGETS: RenameTarget[] = ["file_name", "title", "artists", "album", "album_artist", "date", "genres", "track_no", "disc_no"];
const MODES: RenameMode[] = ["replace_text", "replace_regex", "keep_match", "remove_match", "pattern"];
const CASES: CaseTransform[] = ["none", "lower", "upper", "title", "sentence"];

type Obj = Record<string, unknown>;
const isColumn = (v: unknown): v is ColumnId => typeof v === "string" && Object.hasOwn(COLUMN_BY_ID, v);
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = <T>(v: unknown, all: readonly T[], fallback: T): T => (all.includes(v as T) ? (v as T) : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
const str = (v: unknown, fallback: string) => (typeof v === "string" ? v : fallback);

function parseRule(v: unknown): PresetRule | null {
  if (!isObj(v)) return null;
  return {
    target: oneOf(v.target, TARGETS, "file_name"),
    mode: oneOf(v.mode, MODES, "replace_text"),
    find: str(v.find, ""),
    replace: str(v.replace, ""),
    regex: bool(v.regex, false),
    case_sensitive: bool(v.case_sensitive, false),
    trim: bool(v.trim, false),
    collapse_spaces: bool(v.collapse_spaces, false),
    case: oneOf(v.case, CASES, "none"),
    dedupe: bool(v.dedupe, false),
  };
}

/**
 * Reads saved settings. Anything missing or invalid takes its default, one
 * value at a time, so a hand-edited or old file never stops the app.
 */
export function parseSettings(raw: unknown): Settings {
  const d = DEFAULT_SETTINGS;
  if (!isObj(raw)) return { ...d };
  const columns = Array.isArray(raw.columns)
    ? [...new Set(raw.columns.filter(isColumn))]
    : [];
  const widths: Partial<Record<ColumnId, number>> = {};
  if (isObj(raw.widths)) {
    for (const [id, w] of Object.entries(raw.widths)) {
      if (isColumn(id) && typeof w === "number" && Number.isFinite(w)) {
        widths[id] = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(w)));
      }
    }
  }
  const s = raw.sort;
  const sort =
    isObj(s) && isColumn(s.column) && (s.dir === "asc" || s.dir === "desc")
      ? { column: s.column, dir: s.dir as SortDir }
      : null;
  const maxDim = parseMaxDim(String(raw.coverMaxDim ?? ""));
  const quality = parseQuality(String(raw.coverQuality ?? ""));
  const phrases = Array.isArray(raw.cleanupPhrases) ? raw.cleanupPhrases.filter((p): p is string => typeof p === "string" && p.trim() !== "") : null;
  const presets: Preset[] = [];
  if (Array.isArray(raw.presets)) {
    for (const p of raw.presets) {
      const rule = isObj(p) ? parseRule(p.rule) : null;
      const name = isObj(p) && typeof p.name === "string" ? p.name.trim() : "";
      if (rule && name && !presets.some((q) => q.name === name)) presets.push({ name, rule });
    }
  }
  return {
    theme: oneOf(raw.theme, ["system", "light", "dark"] as const, d.theme),
    rowHeight: parseRowHeight(raw),
    columns: columns.length ? columns : d.columns,
    widths,
    sort,
    lastFolder: typeof raw.lastFolder === "string" && raw.lastFolder ? raw.lastFolder : null,
    safeMode: bool(raw.safeMode, d.safeMode),
    coverMaxDim: "error" in maxDim ? d.coverMaxDim : maxDim.value,
    coverQuality: "error" in quality ? d.coverQuality : quality.value,
    portableWarnings: bool(raw.portableWarnings, d.portableWarnings),
    cleanupPhrases: phrases ?? d.cleanupPhrases,
    presets,
  };
}

/** The saved row height; files from before the slider kept a density, which maps to its old height. */
function parseRowHeight(raw: Obj): number {
  const h = raw.rowHeight;
  if (typeof h === "number" && Number.isFinite(h)) return Math.min(MAX_ROW_HEIGHT, Math.max(MIN_ROW_HEIGHT, Math.round(h)));
  return raw.density === "comfortable" ? 32 : DEFAULT_SETTINGS.rowHeight;
}

export const MAX_PRESET_NAME = 60;

/** Why a preset name cannot be used, or null. */
export function presetNameError(name: string): string | null {
  const n = name.trim();
  if (!n) return "Enter a name.";
  if (n.length > MAX_PRESET_NAME) return `Use at most ${MAX_PRESET_NAME} characters.`;
  return null;
}

/** Saves a preset; a preset with the same name is replaced in place. */
export function savePreset(presets: readonly Preset[], name: string, rule: PresetRule): Preset[] {
  const n = name.trim();
  const p = { name: n, rule: { ...rule } };
  const i = presets.findIndex((q) => q.name === n);
  return i < 0 ? [...presets, p] : presets.map((q, j) => (j === i ? p : q));
}

export function deletePreset(presets: readonly Preset[], name: string): Preset[] {
  return presets.filter((p) => p.name !== name);
}
