// v2
import React, { useEffect, useState, useRef, useCallback } from 'react';
import axios from 'axios';
import { useSettings } from '../SettingsContext';
import { calcWeaponADO } from '../awoCalc';
import { alternatesFor, loadAltChoice, saveAltChoice, applyAlternate } from '../data/alternateRules';

// Module-level, not per-modal-instance — WarscrollGW's own `rulesCache` used
// to be a fresh `useRef(new Map())` that reset to empty every time the modal
// opened, so even a faction whose purple info you'd just viewed moments
// earlier re-fetched from scratch the next time you opened a different
// unit's detail view (the "first faction loads instantly, the rest take a
// moment or need you to navigate to them" symptom). Hoisting the Map here
// makes it survive across modal open/close cycles for the lifetime of the
// page. `prefetchFactionRules` lets a parent page (e.g. WarscrollsPage, as
// soon as it knows which factions are represented among Friendly/Enemy
// flagged units) kick these fetches off *before* the modal is even opened,
// so by the time the user actually clicks a unit every represented
// faction's rules are already sitting in cache instead of starting a fresh
// race of network requests at modal-open time.
const globalRulesCache = new Map();
const globalRulesLoading = new Set();
export function prefetchFactionRules(slugs) {
  for (const slug of slugs) {
    if (!slug || globalRulesCache.has(slug) || globalRulesLoading.has(slug)) continue;
    globalRulesLoading.add(slug);
    axios.get(`/api/faction-rules/${slug}`)
      .then(r => { globalRulesCache.set(slug, r.data); })
      .catch(() => { globalRulesCache.set(slug, { traits: [], formations: [] }); })
      .finally(() => { globalRulesLoading.delete(slug); });
  }
}

// The warscroll popup binds ←/→ and (dj 2026-11-11) ↑/↓ on `window`, and so do
// some of the pages that open it — BattleBuddy's Fight step steps the battle
// phase with ↑/↓. Both listeners sit on `window`, so neither can stop the other
// by propagation; the page has to stand down instead. Counted rather than a
// boolean so an unmount can never clear the flag for a popup that is still up.
let openPopupCount = 0;
export const isWarscrollPopupOpen = () => openPopupCount > 0;

// ── White-removal canvas image ───────────────────────────────────────────────
// Mattes out a product photo's backdrop in place (RGBA pixels). Photos are
// shot on white but often fade to a light grey towards the middle (e.g.
// Dreadblade Harrows), which a plain "near-white → transparent" cut leaves
// as a grey box. Instead: flood-fill from the image border through pale,
// unsaturated pixels, allowing only gentle steps in brightness, so the whole
// connected backdrop (white or grey) goes but the model's own whites and
// greys, which the fill can't reach through its coloured outline, stay.
// Pixels along the model's edge that are still backdrop-ish get feathered.
// The letters shown inside the units' page dots (dj 2026-11-19, trial): the
// first letter of each name, or — where two units in the same strip share
// that letter — two: the initials of its first two words ("Lord Vitriolic"
// LV, "Lady Olynder" LO; small words like "of"/"the" skipped), or its first
// two letters for a one-word name. Keyed by the list position.
const DOT_SMALL_WORDS = new Set(['of', 'the', 'on', 'and', 'a', 'an', 'in', 'to', 'with']);

// Edge fade on an overflowing page-dot strip. Phones get a tight 14px fade
// (the wide 8–28% fade hid whole dots on a narrow screen); larger screens
// keep the original soft fade.
function dotsFadeMask(atStart, atEnd) {
  const phone = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 600px)').matches;
  if (phone) {
    const l = atStart ? '0px' : '14px', r = atEnd ? '0px' : '14px';
    return `linear-gradient(to right, transparent 0, black ${l}, black calc(100% - ${r}), transparent 100%)`;
  }
  return `linear-gradient(to right, transparent ${atStart ? '0%' : '8%'}, black ${atStart ? '0%' : '28%'}, black ${atEnd ? '100%' : '72%'}, transparent ${atEnd ? '100%' : '92%'})`;
}

function dotLabels(list) {
  const words = u => String(u?.name || '').replace(/[^A-Za-z0-9' -]/g, ' ').split(/[\s-]+/).filter(Boolean);
  const first = list.map(u => (words(u)[0]?.[0] || '').toUpperCase());
  const counts = {};
  first.forEach(l => { counts[l] = (counts[l] || 0) + 1; });
  const sig = u => words(u).filter((w, j) => j === 0 || !DOT_SMALL_WORDS.has(w.toLowerCase()));
  const labels = list.map((u, i) => {
    if (counts[first[i]] < 2) return first[i];
    const ws = sig(u);
    const two = ws.length > 1 ? ws[0][0] + ws[1][0] : (ws[0] || '').slice(0, 2);
    return two.toUpperCase();
  });
  // Still tied ("Knight of Shrouds" / "Knight of Shrouds on Ethereal
  // Steed")? A third initial where the name has one.
  const twoCounts = {};
  labels.forEach(l => { twoCounts[l] = (twoCounts[l] || 0) + 1; });
  return labels.map((l, i) => {
    if (l.length < 2 || twoCounts[l] < 2) return l;
    const ws = sig(list[i]);
    return ws.length > 2 ? (l + ws[2][0]).toUpperCase() : l;
  });
}

export function matteBackground(d, w, h) {
  const n = w * h;
  const lum = new Float32Array(n);
  const pale = new Uint8Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    lum[p] = 0.299 * r + 0.587 * g + 0.114 * b;
    pale[p] = (mx - mn <= 22 && lum[p] >= 150) ? 1 : 0;
  }
  const bg = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0, qt = 0;
  const seed = p => { if (pale[p] && lum[p] >= 175 && !bg[p]) { bg[p] = 1; queue[qt++] = p; } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (qh < qt) {
    const p = queue[qh++];
    const x = p % w, y = (p - x) / w;
    const l = lum[p];
    const visit = q => {
      if (bg[q] || !pale[q]) return;
      if (Math.abs(lum[q] - l) > 9) return; // backdrop shades change slowly
      bg[q] = 1; queue[qt++] = q;
    };
    if (x > 0) visit(p - 1);
    if (x < w - 1) visit(p + 1);
    if (y > 0) visit(p - w);
    if (y < h - 1) visit(p + w);
  }
  for (let p = 0; p < n; p++) {
    const i = p * 4 + 3;
    if (bg[p]) { d[i] = 0; continue; }
    // Near-white anywhere (pockets of backdrop the fill can't reach, e.g.
    // between legs) fades out as before.
    const r = d[i - 3], g = d[i - 2], b = d[i - 1];
    if (r > 220 && g > 220 && b > 220) {
      const k = 1 - (Math.min(r, g, b) - 220) / 35;
      d[i] = Math.min(d[i], Math.round(255 * k * k));
      continue;
    }
    // Feather: a pale pixel touching the backdrop fades by how close it is
    // to the backdrop's brightness there.
    if (!pale[p]) continue;
    const x = p % w, y = (p - x) / w;
    let nb = -1;
    if (x > 0 && bg[p - 1]) nb = p - 1;
    else if (x < w - 1 && bg[p + 1]) nb = p + 1;
    else if (y > 0 && bg[p - w]) nb = p - w;
    else if (y < h - 1 && bg[p + w]) nb = p + w;
    if (nb < 0) continue;
    const t = Math.min(1, Math.abs(lum[p] - lum[nb]) / 40);
    d[i] = Math.round(d[i] * (0.25 + 0.75 * t));
  }
}

export function TransparentImage({ src, alt, className, onError }) {
  const canvasRef = useRef(null);
  const [failed, setFailed] = useState(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // Reset failed state whenever src changes so a new valid image can load
  useEffect(() => { setFailed(false); }, [src]);

  const process = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      canvas.width  = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
      matteBackground(data.data, canvas.width, canvas.height);
      ctx.putImageData(data, 0, 0);
    };
    img.onerror = () => { setFailed(true); onErrorRef.current?.(); };
    img.src = src;
  }, [src]);

  // Run process when src changes OR when failed resets to false.
  // The failed-reset case is critical: it ensures process() fires only after
  // the canvas is mounted (failed=true removes the canvas from the DOM, so
  // calling process() in the same render cycle as setFailed(false) hits null ref).
  useEffect(() => {
    if (!failed) process();
  }, [failed, process]);

  if (failed) return null;
  return <canvas ref={canvasRef} className={className} aria-label={alt} />;
}

// ── Phase colour mapping (GW canonical AoS 4e colors) ────────────────────────
const PHASE_PRESETS = [
  // Explicit per-item overrides (see PHASE_KEY_OVERRIDES in ArmyBuilderPage.js)
  // for confirmed Heroic Trait/Artefact colours that don't match what their
  // literal scraped timing would produce below — e.g. two Idoneth artefacts
  // share the literal timing "Passive" but the book colours them
  // differently (Armour of the Cythai: dark grey: Dritchleech: hero-phase
  // gold, since its effect is themed around disrupting enemy casting).
  // Must come FIRST: matching below is substring-based (t.includes(k)), and
  // e.g. 'ovr-passive-grey' itself contains 'passive' and 'ovr-movement-grey'
  // contains 'movement' — checked in the other order they'd be caught by
  // those generic presets before ever reaching their own override entry.
  { keys: ['ovr-passive-grey'],                                 style: { hdrBg: '#3a3a3a', hdrTxt: '#d8d8d8', border: '#606060' } },
  { keys: ['ovr-movement-grey'],                                style: { hdrBg: '#525252', hdrTxt: '#e0e0e0', border: '#787878' } },
  { keys: ['ovr-eot-purple'],                                   style: { hdrBg: '#500848', hdrTxt: '#f0b8e8', border: '#a01888' } },
  { keys: ['ovr-deploy-black'],                                 style: { hdrBg: '#161616', hdrTxt: '#c8c8c8', border: '#3a3a3a' } },
  { keys: ['passive'],                                          style: { hdrBg: '#3a3220', hdrTxt: '#e8d898', border: '#7a6830' } },
  { keys: ['hero phase'],                                       style: { hdrBg: '#7a6010', hdrTxt: '#ffffff', border: '#c8a020' } },
  { keys: ['movement', 'move phase'],                           style: { hdrBg: '#0e4020', hdrTxt: '#a0f0b8', border: '#208848' } },
  { keys: ['shooting'],                                         style: { hdrBg: '#0c2a60', hdrTxt: '#b8d8ff', border: '#2060c8' } },
  { keys: ['charge'],                                           style: { hdrBg: '#6a2c00', hdrTxt: '#ffd898', border: '#c86010' } },
  { keys: ['any combat', 'combat'],                             style: { hdrBg: '#6a0808', hdrTxt: '#ffd8d8', border: '#c02020' } },
  { keys: ['once per battle round', 'start of battle round', 'start of the battle round'],   style: { hdrBg: '#0a3040', hdrTxt: '#88d8f0', border: '#1878b0' } },
  { keys: ['once per turn'],                                    style: { hdrBg: '#082838', hdrTxt: '#70b8d0', border: '#106880' } },
  { keys: ['once per battle'],                                  style: { hdrBg: '#500848', hdrTxt: '#f0b8e8', border: '#a01888' } },
  { keys: ['deployment'],                                       style: { hdrBg: '#280858', hdrTxt: '#c8b8f8', border: '#6040c0' } },
  { keys: ['end of battle', 'end of turn', 'end of any turn'],  style: { hdrBg: '#202020', hdrTxt: '#c0c0c0', border: '#505050' } },
  { keys: ['reaction', 'any phase'],                            style: { hdrBg: '#1a3830', hdrTxt: '#b0f0d8', border: '#307858' } },
];
const PHASE_DEFAULT = { hdrBg: '#282010', hdrTxt: '#d0c8a0', border: '#504830' };

// Canonical left-to-right order for the specific-phase segments of a
// dynamic split banner — matches BattleBuddyPage.js's BATTLE_PHASES order.
const PHASE_ORDER = ['deployment', 'hero phase', 'movement', 'shooting', 'charge', 'combat', 'end of turn'];

function styleForString(str) {
  if (!str) return PHASE_PRESETS[0].style;
  const t = str.toLowerCase();
  for (const { keys, style } of PHASE_PRESETS) {
    if (keys.some(k => t.includes(k))) return style;
  }
  return PHASE_DEFAULT;
}

// Builds a linear-gradient banner from N style segments (2-4), discovered-
// phase color(s) first in canonical phase order, the ability's own generic
// type (Passive/Reaction/Once Per Turn/etc) last on the right — e.g.
// Sweeping Blows (Reaction, discovered combat) -> combat-red | reaction-teal;
// Surrender to the Sea (Passive, discovered hero+combat+shooting) ->
// hero-gold | combat-red | shooting-blue | passive-brown.
function buildSplitStyle(baseStyle, discoveredStyles) {
  const segments = [...discoveredStyles, baseStyle];
  const n = segments.length;
  const stops = segments.map((s, i) => `${s.hdrBg} ${Math.round((i / n) * 100)}% ${Math.round(((i + 1) / n) * 100)}%`).join(', ');
  return {
    hdrBg: `linear-gradient(to right, ${stops})`,
    hdrTxt: '#e8d898',
    border: discoveredStyles[discoveredStyles.length - 1].border,
  };
}

// ab.phase_key (comma-joined canonical phase name(s), e.g. "combat" or
// "movement,charge") is only ever populated for genuinely ambiguous-timing
// abilities (Passive/Reaction/bare Once-Per-X) whose effect text still ties
// them to one or more specific phases — see backend/phaseKey.js. Abilities
// with an already-unambiguous timing ("Any Combat Phase") never get a
// phase_key at all and fall straight through to the plain timing lookup,
// unchanged from before this ever existed.
export function getPhaseStyle(ab) {
  const timing = ab?.timing;
  const rawKey = ab?.phase_key;
  if (!rawKey) return styleForString(timing);

  const keys = rawKey.split(',').map(k => k.trim()).filter(Boolean);
  if (keys.length === 0) return styleForString(timing);

  // A single explicit "ovr-*" override (see ArmyBuilderPage.js's
  // PHASE_KEY_OVERRIDES, e.g. 'ovr-passive-grey') names one exact preset
  // directly rather than a bare phase name to combine with the base type —
  // use it as-is, don't fold it into the dynamic split-builder below.
  if (keys.length === 1 && keys[0].startsWith('ovr-')) return styleForString(keys[0]);

  // Exactly one discovered phase — this is the common case (a bare stat
  // tweak like "Add 1 to hit rolls" with timing "Passive"), not a genuinely
  // multi-phase ability. Splitting it 50/50 with the generic base type
  // (Passive/Reaction/etc, which carries no phase meaning of its own) reads
  // as a muddy half-brown blend at ability-card header height, not as
  // "colored for its phase" — use the discovered phase's own color solid,
  // same as if the timing text had just named that phase directly. The
  // split-gradient treatment is reserved for 2+ discovered phases below,
  // where showing multiple bands is the actual point.
  if (keys.length === 1) return styleForString(keys[0]);

  const baseStyle = styleForString(timing);
  const discoveredStyles = keys
    .slice()
    .sort((a, b) => PHASE_ORDER.indexOf(a) - PHASE_ORDER.indexOf(b))
    .map(k => styleForString(k));
  return buildSplitStyle(baseStyle, discoveredStyles);
}

// ── Known AoS keywords that appear in ability text ───────────────────────────
const UNIVERSAL_KW = new Set([
  'HERO','MONSTER','CAVALRY','INFANTRY','BEAST','WAR MACHINE','FLY',
  'WIZARD','PRIEST','UNIQUE','CHAMPION','MUSICIAN','STANDARD BEARER',
  'FACTION TERRAIN','MANIFESTATION','REINFORCED','WARMASTER',
  'ORDER','CHAOS','DEATH','DESTRUCTION',
  'FRIENDLY','ENEMY',
]);

// Compound rule patterns — matched before simple terms so the full form is captured.
// src: regex source (case-insensitive, no flags), fmt: (matchedStr) => displayStr
const RULE_PATTERNS = [
  { src: 'ward\\s*\\(\\d+\\+\\)',     fmt: m => m.charAt(0).toUpperCase() + m.slice(1) },
  { src: 'heal\\s*\\([^)]+\\)',        fmt: m => 'Heal' + m.replace(/^heal/i, '') },
  { src: 'crit\\s*\\([^)]+\\)',        fmt: m => 'Crit' + m.replace(/^crit/i, '') },
  { src: 'charge\\s*\\(\\+?[^)]*\\)', fmt: m => 'Charge' + m.replace(/^charge/i, '') },
];

// AoS 4e special rules phrases — bolded as written (not uppercased)
// key = lowercase for matching, value = canonical display form
const RULE_TERMS = new Map([
  ['strike-first',   'Strike-first'],
  ['strike-last',    'Strike-last'],
  ['mortal damage',  'mortal damage'],
  ['mortal wounds',  'mortal wounds'],
  ['retreat',        'Retreat'],
  ['garrison',       'Garrison'],
  ['reinforcements', 'Reinforcements'],
  ['ward',           'Ward'],
  ['heal',           'Heal'],
  ['crit',           'Crit'],
  ['charge',         'Charge'],
  ['fight',          'Fight'],
  ['shoot',          'Shoot'],
  ['run',            'Run'],
  ['fly',            'Fly'],
]);

function _reEsc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function FormatText({ text, keywords = [] }) {
  if (!text) return null;
  const kwSet = new Set([...UNIVERSAL_KW, ...keywords.map(k => k.trim().toUpperCase())]);
  const kwList = [...kwSet].sort((a, b) => b.length - a.length);
  const rtList = [...RULE_TERMS.keys()].sort((a, b) => b.length - a.length);

  // Compound patterns listed first so they win over the simple fallback term.
  // \b at start + (?![a-zA-Z]) at end prevents partial-word matches.
  const cpEsc = RULE_PATTERNS.map(p => `\\b(?:${p.src})`);
  const kwEsc = kwList.map(k => `\\b${_reEsc(k)}(?![a-zA-Z])`);
  const rtEsc = rtList.map(t => `\\b${_reEsc(t)}(?![a-zA-Z])`);

  const regex = new RegExp(`(${[...cpEsc, ...kwEsc, ...rtEsc].join('|')})`, 'gi');
  const tokens = text.split(regex);

  return (
    <>{tokens.map((tok, i) => {
      if (!tok) return null;
      for (const { src, fmt } of RULE_PATTERNS) {
        if (new RegExp(`^(?:${src})$`, 'i').test(tok))
          return <strong key={i} className="gw-kw-inline">{fmt(tok)}</strong>;
      }
      if (kwSet.has(tok.toUpperCase()))
        return <strong key={i} className="gw-kw-inline">{tok.toUpperCase()}</strong>;
      const rt = RULE_TERMS.get(tok.toLowerCase());
      if (rt !== undefined)
        return <strong key={i} className="gw-kw-inline">{rt}</strong>;
      return tok;
    })}</>
  );
}

function BoldTerm({ text, keywords }) {
  if (!text) return null;
  const m = text.match(/^([^:]+:)\s*([\s\S]+)$/);
  if (m) {
    return (
      <>
        <strong className="gw-effect-term">{m[1]}</strong>{' '}
        <FormatText text={m[2]} keywords={keywords} />
      </>
    );
  }
  return <FormatText text={text} keywords={keywords} />;
}

function splitEffectParts(text) {
  if (!text) return [];
  const result = [];
  // First split on em-dash (used in AoS rules to introduce a list of named effects)
  const emSegments = text.split(/\s*—\s*/);
  for (const seg of emSegments) {
    if (!seg.trim()) continue;
    // Split on "Term: " patterns (allow hyphens, apostrophes, ! in term names)
    const subParts = seg
      .split(/ (?=[A-Z][-A-Za-z0-9''!]{1,20}(?:\s[-A-Za-z0-9''!]{1,20}){0,3}:)/)
      .map(p => p.trim()).filter(Boolean);
    const merged = [];
    for (let i = 0; i < subParts.length; i++) {
      if (i < subParts.length - 1 && !subParts[i].includes(':')) {
        merged.push(subParts[i] + ' ' + subParts[i + 1]);
        i++;
      } else {
        merged.push(subParts[i]);
      }
    }
    result.push(...merged);
  }
  return result;
}

// ── Stats Wheel (SVG) ────────────────────────────────────────────────────────
function StatsWheel({ move, health, save, control }) {
  const S = 140, cx = 70, cy = 70, r = 62;
  const gold = '#c8a840';
  const d45 = Math.round(r * 0.7071);
  const statTxt    = { fill: '#f0ead8', fontSize: 26, fontWeight: 700, fontFamily: "'Palatino Linotype', Georgia, serif" };
  const statTxtTop = { ...statTxt, dominantBaseline: 'hanging' };
  const statTxtBot = { ...statTxt, dominantBaseline: 'auto' };
  const lblTxt  = { fill: gold, fontSize: 9, letterSpacing: 0.8, fontFamily: 'Arial, sans-serif' };

  const quadrants = [
    `M${cx},${cy} L${cx-d45},${cy-d45} A${r},${r} 0 0,1 ${cx+d45},${cy-d45} Z`,
    `M${cx},${cy} L${cx+d45},${cy-d45} A${r},${r} 0 0,1 ${cx+d45},${cy+d45} Z`,
    `M${cx},${cy} L${cx+d45},${cy+d45} A${r},${r} 0 0,1 ${cx-d45},${cy+d45} Z`,
    `M${cx},${cy} L${cx-d45},${cy+d45} A${r},${r} 0 0,1 ${cx-d45},${cy-d45} Z`,
  ];

  return (
    <svg width={S} height={S} viewBox={`0 0 ${S} ${S}`} className="gw-stats-wheel" aria-label="Unit stats">
      <circle cx={cx} cy={cy} r={r + 5} fill="#0c0a08" />
      {quadrants.map((d, i) => (
        <path key={i} d={d} fill={i === 1 ? '#2b5d00' : i % 2 === 0 ? '#1e1a14' : '#181410'} />
      ))}
      <line x1={cx-d45} y1={cy-d45} x2={cx+d45} y2={cy+d45} stroke={gold} strokeWidth="1.5" />
      <line x1={cx+d45} y1={cy-d45} x2={cx-d45} y2={cy+d45} stroke={gold} strokeWidth="1.5" />
      <circle cx={cx} cy={cy} r={r} fill="none" stroke={gold} strokeWidth="2.2" />
      <circle cx={cx} cy={cy} r="5" fill={gold} />
      <circle cx={cx} cy={cy} r="3" fill="#0c0a08" />
      <text x={cx} y={cy - 49} textAnchor="middle" dominantBaseline="middle" {...lblTxt}>MOVE</text>
      <text x={cx} y={cy - 42} textAnchor="middle" {...statTxtTop}>{move || '—'}</text>
      <text x={cx - 39} y={cy}      textAnchor="middle" {...statTxtBot}>{health || '—'}</text>
      <text x={cx - 37} y={cy + 14} textAnchor="middle" dominantBaseline="middle" {...lblTxt}>HEALTH</text>
      <text x={cx + 40} y={cy}      textAnchor="middle" {...statTxtBot}>{save || '—'}</text>
      <text x={cx + 40} y={cy + 14} textAnchor="middle" dominantBaseline="middle" {...lblTxt}>SAVE</text>
      <text x={cx} y={cy + 35} textAnchor="middle" {...statTxtBot}>{control || '—'}</text>
      <text x={cx} y={cy + 48} textAnchor="middle" dominantBaseline="middle" {...lblTxt}>CONTROL</text>
    </svg>
  );
}

// ── Weapon table section ─────────────────────────────────────────────────────
function WeaponSection({ weapons, type, unitSize }) {
  const { calculateDynamicAWO, presumedSave, presumedWard, roundingMode, includeSaveWardInADO } = useSettings();
  const rows = weapons.filter(w => w.type === type);
  if (!rows.length) return null;
  const isRanged = type === 'ranged';
  const save = includeSaveWardInADO ? (presumedSave ?? 5) : 7;
  const ward = includeSaveWardInADO ? (presumedWard ?? null) : null;

  return (
    <div className="gw-weapon-section">
      <div className="gw-weapon-header">
        <span className="gw-weapon-icon">{isRanged ? '⊕' : '✕'}</span>
        {isRanged ? 'RANGED WEAPONS' : 'MELEE WEAPONS'}
      </div>
      <table className="gw-weapon-table">
        <thead>
          <tr>
            <th className="gw-th-name">Weapon</th>
            {isRanged && <th className="gw-th-range">Rng</th>}
            <th className="gw-th-stat">Atk</th>
            <th className="gw-th-stat">Hit</th>
            <th className="gw-th-stat">Wnd</th>
            <th className="gw-th-stat">Rnd</th>
            <th className="gw-th-stat">Dmg</th>
            <th className="gw-th-ability">Ability</th>
            <th className="gw-th-ado">
              <span className="ado-tip" data-tip={includeSaveWardInADO ? `Average Damage Output. Full unit damage on average with this weapon vs ${presumedSave ?? 5}+ save${presumedWard ? `, ${presumedWard}+ ward` : ', no ward'}. Crit (Mortal) and Crit (Auto-Wound) factored in; conditional (Anti-X) ignored.` : 'Average Damage Output — hit and wound rolls only (save/ward not applied). Shows raw per-weapon offensive potential. Crit (Mortal) and Crit (Auto-Wound) factored in; conditional (Anti-X) ignored.'}>ADO</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w, i) => {
            const awo = calcWeaponADO(w, unitSize || 1, save, ward, roundingMode);
            return (
              <tr key={i} className={i % 2 === 0 ? 'gw-row-a' : 'gw-row-b'}>
                <td className="gw-td-name">{w.name}</td>
                {isRanged && <td className="gw-td-stat">{w.range}</td>}
                <td className="gw-td-stat">{w.attacks}</td>
                <td className="gw-td-stat">{w.hit}</td>
                <td className="gw-td-stat">{w.wound}</td>
                <td className="gw-td-stat">{w.rend || '—'}</td>
                <td className="gw-td-stat">{w.damage}</td>
                <td className="gw-td-ability">{w.ability || '-'}</td>
                <td className="gw-td-ado">{awo !== null ? awo : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ── Ability card ─────────────────────────────────────────────────────────────
export function AbilityCard({ ab, keywords }) {
  const { showFlavorText } = useSettings();
  // Many ambiguous-timing abilities (Battle Formations, and any Passive/
  // Reaction Battle Trait/Heroic Trait/Artefact/Lore whose effect text ties
  // it to a specific phase) carry a pre-computed phase_key (see
  // backend/phaseKey.js) that builds a split banner without changing the
  // displayed timing text below.
  const ps      = getPhaseStyle(ab);
  const bullets = Array.isArray(ab.bullets) ? ab.bullets : [];
  // Casting/chanting value badge (top-right corner). Scraped spells, prayers
  // and unit abilities carry it as casting_value; hand-entered Spearhead
  // enhancements don't, but their effect text opens with the target
  // ("Effect: On a 7+, ..."), so derive it from that.
  let castingValue = ab.casting_value;
  if (!castingValue && /\b(casting|chanting) roll\b/i.test(ab.declare || '')) {
    const m = (ab.effect || '').match(/^\s*On a (\d+)\+/i);
    if (m) castingValue = m[1];
  }
  const isPrayer = /\bchanting roll\b/i.test(ab.declare || '');

  return (
    <div className="gw-ability-card" style={{ borderColor: ps.border }}>
      {castingValue && (
        <div className="gw-ability-casting-value" title={isPrayer ? 'Chanting value' : 'Casting value'}>{castingValue}</div>
      )}
      {ab.timing && (
        <div className="gw-ability-hdr" style={{ background: ps.hdrBg }}>
          <div className="gw-ability-timing">{ab.timing.toUpperCase()}</div>
        </div>
      )}
      <div className="gw-ability-body">
        <div className="gw-ability-name">
          {ab.name}
          {ab.cost && (
            <span className={`gw-ability-cost${ab.cost.trim().startsWith('+') ? ' gw-ability-cost-refund' : ''}`}>{ab.cost}</span>
          )}
          {ab.source_note && (
            <span className="gw-ability-source-note" title="Source">({ab.source_note})</span>
          )}
          {ab.assigned_unit_name && (
            <span className="gw-ability-source-note gw-ability-assigned-note" title="Assigned to">({ab.assigned_unit_name})</span>
          )}
        </div>
        {showFlavorText && ab.lore_text && (
          <p className="gw-ability-lore">{ab.lore_text}</p>
        )}
        {ab.declare && (
          <p className="gw-ability-para">
            <span className="gw-ability-lbl">Declare: </span>
            <FormatText text={ab.declare} keywords={keywords} />
          </p>
        )}
        {(ab.effect || bullets.length > 0) && (() => {
          const effectParts = splitEffectParts(ab.effect);
          const allParts = effectParts.length > 1 ? effectParts : (ab.effect ? [ab.effect] : []);
          return (
            <div className="gw-ability-para">
              <span className="gw-ability-lbl">Effect: </span>
              {allParts.map((part, i) => (
                <p key={i} className={i === 0 ? 'gw-ability-effect-first' : 'gw-ability-bullet'}>
                  {i === 0 && allParts.length > 1
                    ? <FormatText text={part} keywords={keywords} />
                    : <BoldTerm text={part} keywords={keywords} />}
                </p>
              ))}
              {bullets.length > 0 && (
                <div className="gw-ability-bullets">
                  {bullets.map((b, i) => (
                    <p key={i} className="gw-ability-bullet"><BoldTerm text={b} keywords={keywords} /></p>
                  ))}
                </div>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
}

// ── Faction slide (Battle Traits or Battle Formations) ───────────────────────
function parseBullets(raw) {
  try { return JSON.parse(raw || '[]'); } catch { return []; }
}

// Mirrors the "Faction Info" checkboxes in Settings — same show/hide toggles,
// just reachable directly from whichever purple-bullet page you're already on.
const FACTION_INFO_TOGGLES = [
  { key: 'traits',             setting: 'showBattleTraits',      label: 'BT',   title: 'Battle Traits' },
  { key: 'formations',         setting: 'showBattleFormations',  label: 'BF',   title: 'Battle Formations' },
  { key: 'heroic_traits',      setting: 'showHeroicTraits',      label: 'HT',   title: 'Heroic Traits' },
  { key: 'artefacts',          setting: 'showArtefacts',         label: 'AoP',  title: 'Artefacts of Power' },
  { key: 'spell_lore',         setting: 'showSpellLore',         label: 'S/PL', title: 'Spell / Prayer Lore' },
  { key: 'manifestation_lore', setting: 'showManifestationLore', label: 'ML',   title: 'Manifestation Lore' },
];

function FactionInfoToggleRow({ activeKey }) {
  const settings = useSettings();
  return (
    <div className="gw-faction-toggle-row">
      {FACTION_INFO_TOGGLES.map(t => (
        <button
          key={t.key}
          type="button"
          className={`gw-faction-toggle-btn${settings[t.setting] ? '' : ' gw-faction-toggle-btn-off'}${activeKey === t.key ? ' gw-faction-toggle-btn-active' : ''}`}
          onClick={() => settings.setSetting(t.setting, !settings[t.setting])}
          title={`${t.title}${settings[t.setting] ? ' (shown — click to hide)' : ' (hidden — click to show)'}`}
        >{t.label}</button>
      ))}
    </div>
  );
}

// Most traits/heroic-traits/artefacts/etc. stand alone (group_name null) and
// render in the existing flat 2-col grid. Some (confirmed: Idoneth Deepkin's
// "Tides" battle traits) are grouped under a shared column-header label
// instead — each group renders as its own vertical column, header on top,
// its abilities stacked below, one column per group.
function TraitGroupColumn({ group, gi }) {
  return (
    <div className="gw-trait-group" data-col={gi % 2 === 0 ? 'a' : 'b'}>
      <div className="gw-trait-group-header">{group.name}</div>
      <div className="gw-abilities-grid">
        {group.items.map((ab, i) => (
          <AbilityCard key={i} ab={{ ...ab, bullets: parseBullets(ab.bullets) }} keywords={[]} />
        ))}
      </div>
    </div>
  );
}

function FactionTraitsSlide({ faction, grandAlliance, title, traits, slideKey }) {
  const ungrouped = traits.filter(t => !t.group_name);
  const groups = [];
  const nameToGroup = {};
  for (const t of traits) {
    if (!t.group_name) continue;
    if (!nameToGroup[t.group_name]) {
      nameToGroup[t.group_name] = { name: t.group_name, items: [] };
      groups.push(nameToGroup[t.group_name]);
    }
    nameToGroup[t.group_name].items.push(t);
  }

  return (
    <div className="gw-faction-slide">
      <div className="gw-faction-slide-header">
        <FactionInfoToggleRow activeKey={slideKey} />
        <div className="gw-header-type">
          {grandAlliance?.toUpperCase()}{grandAlliance && faction ? ' · ' : ''}{faction?.toUpperCase()}
        </div>
        <div className="gw-faction-slide-title">{(title ?? 'Battle Traits').toUpperCase()}</div>
      </div>
      <div className="gw-faction-slide-body">
        {/* Grouped traits (e.g. Idoneth's Tides columns) are the faction's
            signature named mechanic and read as "core" — shown first.
            Ungrouped traits are comparatively "additional" and follow a
            divider (confirmed with Idoneth: Twin Tides isn't part of either
            Tides column). Wahapedia doesn't mark this distinction with an
            expansion icon the way it does for Battle Formations, so it's
            inferred structurally — factions with no grouped traits at all
            (the vast majority) just render the flat list as before, no
            divider, since there's nothing to call "core" vs "additional". */}
        {groups.length > 0 && (
          <div className="gw-trait-groups" style={{ gridTemplateColumns: `repeat(${groups.length}, 1fr)` }}>
            {groups.map((group, gi) => <TraitGroupColumn key={gi} group={group} gi={gi} />)}
          </div>
        )}
        {groups.length > 0 && ungrouped.length > 0 && (
          <div className="gw-formation-divider" />
        )}
        {ungrouped.length > 0 && (
          <div className="gw-abilities-grid gw-sp-grid-2col">
            {ungrouped.map((ab, i) => (
              <AbilityCard key={i} ab={{ ...ab, bullets: parseBullets(ab.bullets) }} keywords={[]} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Reorders a 4-item (or any even-ish) array so a row-major 2-col CSS grid
// reads as column-major: item0/item1 fill the left column top-to-bottom,
// item2/item3 fill the right column — matching the printed battle formation
// pages' actual left/right quadrant pairing. Same helper as ArmyBuilderPage's
// BattleFormationStage/toTwoColumnOrder.
function toTwoColumnOrder(arr) {
  const half = Math.ceil(arr.length / 2);
  const out = [];
  for (let i = 0; i < half; i++) {
    out.push(arr[i]);
    if (arr[i + half]) out.push(arr[i + half]);
  }
  return out;
}

function FormationGroupCard({ group, isSelected, onToggle }) {
  return (
    <div className="gw-formation-group">
      <div className="gw-formation-group-header-row">
        <button
          className={`gw-ab-checkbox${isSelected ? ' gw-ab-checkbox-on' : ''}`}
          onClick={() => onToggle(group.name)}
          title={isSelected ? 'Deselect' : 'Select (mark as in play)'}
        >{isSelected ? '☑' : '☐'}</button>
        {group.name !== 'General' && (
          <div className="gw-formation-group-header">
            {group.name}
            {group.sourceNote && <span className="gw-formation-source-note"> ({group.sourceNote})</span>}
          </div>
        )}
      </div>
      <div className="gw-abilities-grid">
        {group.items.map((ab, i) => (
          <AbilityCard key={i} ab={{ ...ab, bullets: parseBullets(ab.bullets) }} keywords={[]} />
        ))}
      </div>
    </div>
  );
}

function FactionFormationsSlide({ faction, grandAlliance, formations, selected, filterSelected, onToggle, onToggleFilter }) {
  // Group by formation_name, preserving insertion order
  const groups = [];
  const nameToGroup = {};
  for (const item of formations) {
    const gName = item.formation_name || 'General';
    if (!nameToGroup[gName]) {
      nameToGroup[gName] = { name: gName, sourceNote: item.source_note || null, items: [] };
      groups.push(nameToGroup[gName]);
    }
    nameToGroup[gName].items.push(item);
  }

  const hasSelected = selected.size > 0;
  // Names compare case-insensitively: a formation preset from an army list
  // ("Death Stalkers") may differ in case from the rules' formation_name.
  const selLower = new Set([...selected].map(n => String(n).toLowerCase()));
  const isSel = name => selected.has(name) || selLower.has(String(name).toLowerCase());
  const visibleGroups = filterSelected ? groups.filter(g => isSel(g.name)) : groups;

  // Primary = core-battletome formations (no source_note), always laid out
  // in the book's fixed 2x2 quadrant order. Additional = formations added by
  // a later supplement/expansion (Scourge of Ghyran, etc.) — no fixed book
  // position, so they're just listed below a divider in document order.
  const primaryGroups    = visibleGroups.filter(g => !g.sourceNote);
  const additionalGroups = visibleGroups.filter(g => g.sourceNote);
  const primaryGridOrder = toTwoColumnOrder(primaryGroups);

  return (
    <div className="gw-faction-slide">
      <div className="gw-faction-slide-header">
        <FactionInfoToggleRow activeKey="formations" />
        <div className="gw-header-type">
          {grandAlliance?.toUpperCase()}{grandAlliance && faction ? ' · ' : ''}{faction?.toUpperCase()}
        </div>
        <div className="gw-faction-slide-title">BATTLE FORMATIONS</div>
      </div>
      <div className="gw-faction-slide-body">
        {/* One checkbox per formation (not per faction) — mark which
            formations you and your opponent are actually using, then filter
            the list down to just those. Which factions show up here at all
            is already decided by the Friendly/Enemy unit filters upstream. */}
        <div className="gw-sp-filter-bar">
          <button
            className={`gw-sp-filter-btn${filterSelected ? ' active' : ''}`}
            onClick={onToggleFilter}
            disabled={!hasSelected}
            title="Show only the formations you've checked"
          >{filterSelected ? 'Show All' : 'Show Selected'}</button>
        </div>
        <div className="gw-formation-groups-2col">
          {primaryGridOrder.map((group, gi) => (
            <FormationGroupCard key={gi} group={group} isSelected={isSel(group.name)} onToggle={onToggle} />
          ))}
        </div>
        {additionalGroups.length > 0 && (
          <>
            <div className="gw-formation-divider" />
            <div className="gw-formation-groups-2col">
              {additionalGroups.map((group, gi) => (
                <FormationGroupCard key={gi} group={group} isSelected={isSel(group.name)} onToggle={onToggle} />
              ))}
            </div>
          </>
        )}
        {filterSelected && visibleGroups.length === 0 && (
          <p style={{ color: 'var(--text-dim)', fontStyle: 'italic', padding: '1rem' }}>No selected formations to show.</p>
        )}
      </div>
    </div>
  );
}

// ── Warscroll body (stats/weapons/abilities/keywords) ───────────────────────
// Extracted so it can be instantiated twice side-by-side in split-pane view —
// each instance owns its own weapons/abilities/image-url/keyword computation
// for whichever unit it's given.
const KW_TYPE_MAP = {
  'HERO': 'hero', 'MONSTER': 'monster', 'INFANTRY': 'infantry',
  'CAVALRY': 'cavalry', 'BEAST': 'beast', 'WAR MACHINE': 'warmachine',
  'MANIFESTATION': 'manifestation',
};
const ROLE_KW = new Set([
  'HERO','MONSTER','CAVALRY','INFANTRY','BEAST','UNIQUE','WAR MACHINE',
  'FACTION TERRAIN','MANIFESTATION','CHAMPION','MUSICIAN','STANDARD BEARER',
  'FLY','FLAMMABLE','UNDERDOG',
]);

// Pure — splits a unit's comma-separated keyword string into the two display
// lines (role/type keywords vs. flavor keywords). Shared by WarscrollBodyMain
// (for AbilityCard's inline keyword-bolding) and WarscrollKeywordsFooter (for
// the clickable keywords bar), which are separate components so the footer
// can be pinned outside the scrollable body in both single- and split-pane view.
function splitKeywordsForUnit(unit) {
  const allKeywords = unit.keywords ? unit.keywords.split(',').map(k => k.trim()).filter(Boolean) : [];
  const kwLine1 = [];
  const kwLine2 = [];
  for (const kw of allKeywords) {
    const up = kw.toUpperCase();
    if (ROLE_KW.has(up) || /^WIZARD(\s*\(\d+\))?$/i.test(kw) || /^PRIEST(\s*\(\d+\))?$/i.test(kw) || /^WARD\s*\(\d+\+?\)$/i.test(kw)) {
      kwLine1.push(kw);
    } else {
      kwLine2.push(kw);
    }
  }
  return { allKeywords, kwLine1, kwLine2 };
}

function makeKwClickHandler(factions, onFilterApply) {
  return (kw, exclude, e) => {
    if (!onFilterApply) return;
    e.preventDefault();
    const up = kw.replace(/\s*\(.*\)$/, '').trim().toUpperCase();
    if (KW_TYPE_MAP[up]) {
      onFilterApply(KW_TYPE_MAP[up], true, exclude);
    } else {
      const matchedFaction = factions.find(f => f.faction.toUpperCase() === up);
      if (matchedFaction) {
        onFilterApply('faction', matchedFaction.faction_slug, exclude);
      } else {
        onFilterApply('search', kw, exclude);
      }
    }
  };
}

// Pinned footer — rendered as a flex sibling outside the scrollable body (in
// both single-pane and split-pane layouts) so it never scrolls out of view.
function WarscrollKeywordsFooter({ unit, factions = [], onFilterApply }) {
  const { allKeywords, kwLine1, kwLine2 } = splitKeywordsForUnit(unit);
  if (allKeywords.length === 0) return null;
  const handleKwClick = makeKwClickHandler(factions, onFilterApply);
  return (
    <div className="gw-keywords-bar">
      <span className="gw-kw-label">KEYWORDS</span>
      <div className="gw-kw-lines">
        {kwLine1.length > 0 && (
          <div className="gw-kw-line">
            {kwLine1.map((k, i) => (
              <React.Fragment key={k}>
                {i > 0 && <span className="gw-kw-sep">·</span>}
                <span
                  className={`gw-kw${onFilterApply ? ' gw-kw-clickable' : ''}`}
                  title={onFilterApply ? 'Left-click to filter · Right-click to exclude' : undefined}
                  onClick={onFilterApply ? e => handleKwClick(k, false, e) : undefined}
                  onContextMenu={onFilterApply ? e => handleKwClick(k, true, e) : undefined}
                >{k.toUpperCase()}</span>
              </React.Fragment>
            ))}
          </div>
        )}
        {kwLine2.length > 0 && (
          <div className="gw-kw-line gw-kw-line2">
            {kwLine2.map((k, i) => (
              <React.Fragment key={k}>
                {i > 0 && <span className="gw-kw-sep">·</span>}
                <span
                  className={`gw-kw${onFilterApply ? ' gw-kw-clickable' : ''}`}
                  title={onFilterApply ? 'Left-click to filter · Right-click to exclude' : undefined}
                  onClick={onFilterApply ? e => handleKwClick(k, false, e) : undefined}
                  onContextMenu={onFilterApply ? e => handleKwClick(k, true, e) : undefined}
                >{k.toUpperCase()}</span>
              </React.Fragment>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function WarscrollBodyMain({ unit, factions = [], onFilterApply }) {
  const { showFlavorText, useSpearheadAbilities } = useSettings();
  const weapons = React.useMemo(() => { try { return JSON.parse(unit.weapons || '[]'); } catch { return []; } }, [unit]);
  const spName = unit?._spName;
  const officialAbilities = React.useMemo(() => {
    try {
      if (useSpearheadAbilities && spName && unit?.spearhead_abilities) {
        const spMap = JSON.parse(unit.spearhead_abilities);
        if (spMap[spName] && spMap[spName].length > 0) return spMap[spName];
      }
      return JSON.parse(unit.abilities || '[]');
    } catch { return []; }
  }, [unit, useSpearheadAbilities, spName]); // eslint-disable-line
  // Alternate rules versions (e.g. Christmas Countdown endless spells):
  // the viewer picks Official or a version; remembered per unit.
  const altVersions = React.useMemo(() => alternatesFor(unit), [unit]);
  const [altId, setAltId] = useState(() => loadAltChoice(unit));
  useEffect(() => { setAltId(loadAltChoice(unit)); }, [unit]);
  const altVersion = altVersions.find((v) => v.id === altId) || null;
  const abilities = React.useMemo(() => applyAlternate(officialAbilities, altVersion), [officialAbilities, altVersion]);
  const pickAlt = (id) => { setAltId(id); saveAltChoice(unit, id); };
  const [imageUrl, setImageUrl] = useState(null);
  // A unit without a picture (the preview's Anvil Warlord: _noImage) or
  // whose picture fails to load gives its column back to the abilities.
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageFailed(false);
    if (!unit?.id || unit._noImage) { setImageUrl(null); return; }
    const base = axios.defaults.baseURL || '';
    setImageUrl(`${base}/api/unit-image/${unit.id}`);
  }, [unit?.id, unit?._noImage]);
  const showImage = !!imageUrl && !imageFailed;

  const { allKeywords } = splitKeywordsForUnit(unit);

  const hasRanged  = weapons.some(w => w.type === 'ranged');
  const hasMelee   = weapons.some(w => w.type === 'melee');
  const hasWeapons = hasRanged || hasMelee;

  return (
    <>
      {/* Top band: wheel | centered name | right meta */}
      <div className="gw-top-band">
        <div className="gw-wheel-col">
          <StatsWheel move={unit.move} health={unit.health} save={unit.save} control={unit.control} />
          {unit.ward && (
            <div className="gw-ward-pip">
              <span className="gw-ward-pip-val">{unit.ward}</span>
              <span className="gw-ward-pip-lbl">WARD</span>
            </div>
          )}
        </div>

        <div className="gw-header-center">
          <div className="gw-header-text-col">
            <div className="gw-header-type">
              {unit.grand_alliance && onFilterApply ? (
                <span
                  className="gw-filter-chip gw-filter-chip-alliance"
                  title="Left-click to filter by alliance · Right-click to exclude"
                  onClick={e => { onFilterApply('alliance', unit.grand_alliance, false); e.stopPropagation(); }}
                  onContextMenu={e => { e.preventDefault(); onFilterApply('alliance', unit.grand_alliance, true); }}
                >{unit.grand_alliance.toUpperCase()}</span>
              ) : (unit.grand_alliance ? <span>{unit.grand_alliance.toUpperCase()}</span> : null)}
              {' '}·{unit.faction && onFilterApply ? (
                <>
                  {' '}
                  <span
                    className="gw-filter-chip"
                    title="Left-click to filter by faction · Right-click to exclude"
                    onClick={e => { const f = factions.find(fc => fc.faction === unit.faction); f && onFilterApply('faction', f.faction_slug, false); e.stopPropagation(); }}
                    onContextMenu={e => { e.preventDefault(); const f = factions.find(fc => fc.faction === unit.faction); f && onFilterApply('faction', f.faction_slug, true); }}
                  >{unit.faction.toUpperCase()}</span>{' '}
                </>
              ) : (unit.faction ? ' ' + unit.faction.toUpperCase() + ' ' : ' ')}<span className="gw-header-warscroll-label">{spName ? 'SPEARHEAD WARSCROLL ·' : 'WARSCROLL ·'}</span>
            </div>
            <div className="gw-header-name">{unit.name}</div>
          </div>
          {showImage && (
            <TransparentImage src={imageUrl} alt={unit.name} className="gw-header-thumb" onError={() => setImageFailed(true)} />
          )}
        </div>

        <div className="gw-header-right">
          {unit.points && (
            <div className="gw-meta-pip gw-meta-pip-pts">
              <span className="gw-meta-pip-val">{unit.points}</span>
              <span className="gw-meta-pip-lbl">PTS</span>
            </div>
          )}
          {unit.unit_size && (
            <div className="gw-meta-pip">
              <span className="gw-meta-pip-val">{unit.unit_size}</span>
              <span className="gw-meta-pip-lbl">SIZE</span>
            </div>
          )}
          {unit.base_size && (
            <div className="gw-meta-pip gw-meta-pip-base">
              <span className="gw-meta-pip-val">{unit.base_size}</span>
              <span className="gw-meta-pip-lbl">BASE</span>
            </div>
          )}
        </div>
      </div>

      {showFlavorText && unit.flavor_text && (
        <div className="gw-flavor-text"><p>{unit.flavor_text}</p></div>
      )}

      <div className="gw-weapons-row">
        {hasWeapons ? (
          <>
            {hasRanged && <WeaponSection weapons={weapons} type="ranged" unitSize={unit.unit_size} />}
            {hasMelee  && <WeaponSection weapons={weapons} type="melee"  unitSize={unit.unit_size} />}
          </>
        ) : (
          <div className="gw-no-weapons">No weapon data available.</div>
        )}
      </div>

      {unit.options_text && (
        <div className="gw-options-text">
          {unit.options_text.split(/\.\s+/).map((sentence, i, arr) => (
            <p key={i}>{i < arr.length - 1 ? sentence + '.' : sentence}</p>
          ))}
        </div>
      )}

      {abilities.length > 0 && (
        <div className="gw-abilities-section">
          <div className="gw-section-rule"><span>ABILITIES</span></div>
          {altVersions.length > 0 && (
            <div className="gw-alt-rules">
              <span className="gw-alt-rules-label">Rules:</span>
              <button type="button" className={`gw-alt-rules-btn${altVersion ? '' : ' active'}`} onClick={() => pickAlt('')}>Official</button>
              {altVersions.map((v) => (
                <button key={v.id} type="button" className={`gw-alt-rules-btn${altVersion?.id === v.id ? ' active' : ''}`} onClick={() => pickAlt(v.id)} title={v.source}>{v.label}</button>
              ))}
              {altVersion && (
                <a className="gw-alt-rules-src" href={altVersion.url} target="_blank" rel="noopener noreferrer">{altVersion.source}</a>
              )}
            </div>
          )}
          <div className="gw-abilities-row">
            <div className={`gw-abilities-grid${showImage ? '' : ' gw-abilities-grid-full'}`}>
              {abilities.map((ab, i) => <AbilityCard key={i} ab={ab} keywords={allKeywords} />)}
            </div>
            {showImage && (
              <div className="gw-abilities-img-col">
                <TransparentImage src={imageUrl} alt={unit.name} className="gw-unit-img" onError={() => setImageFailed(true)} />
              </div>
            )}
          </div>
        </div>
      )}

      {unit.url && (
        <div className="gw-source">
          <a href={unit.url} target="_blank" rel="noopener noreferrer">Source ↗</a>
        </div>
      )}
    </>
  );
}

// ── Main component ───────────────────────────────────────────────────────────
function getPrimaryType(u) {
  if (u.is_hero)          return 'Hero';
  if (u.is_monster)       return 'Monster';
  if (u.is_infantry)      return 'Infantry';
  if (u.is_cavalry)       return 'Cavalry';
  if (u.is_beast)         return 'Beast';
  if (u.is_war_machine)   return 'War Machine';
  if (u.is_manifestation) return 'Manifestation';
  if (u.is_terrain)       return 'Terrain';
  return 'Other';
}

// Touch swipe: left=next, right=prev. Axis-locked: once the gesture direction
// is determined (H vs V), we commit. Horizontal swipes call preventDefault to
// prevent frame shift / scroll interference. Reusable so each split-pane side
// can page through its own list independently, in addition to the single-pane
// modal itself.
function useSwipeNav(ref, onPrev, onNext, enabled) {
  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;
    let startX = null, startY = null, startT = null, axis = null; // axis: null | 'h' | 'v'

    const onStart = e => {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startT = Date.now();
      axis = null;
    };
    const onMove = e => {
      if (startX === null) return;
      if (axis === null) {
        const dx = Math.abs(e.touches[0].clientX - startX);
        const dy = Math.abs(e.touches[0].clientY - startY);
        // Vertical wins at 8px with any vertical lean — preserves natural scroll/pan.
        // Horizontal only locks when clearly dominant (2:1 ratio + 14px) to avoid
        // diagonal micro-movements stealing scroll and causing squirly vertical feel.
        if (dy > 8) axis = 'v';
        else if (dx > 14 && dx > dy * 2) axis = 'h';
      }
      if (axis === 'h') e.preventDefault(); // stop scroll/frame-shift on horizontal
    };
    const onEnd = e => {
      if (startX !== null && axis === 'h') {
        const dx = e.changedTouches[0].clientX - startX;
        const velocity = Math.abs(dx) / (Date.now() - startT); // px/ms
        // Require either a fast flick (≥0.4 px/ms) or a long deliberate swipe (≥120px).
        // This lets slow content-panning on iPhone coexist with navigation gestures.
        if (Math.abs(dx) > 50 && (velocity >= 0.4 || Math.abs(dx) >= 120)) {
          dx < 0 ? onNext() : onPrev();
        }
      }
      startX = null; startY = null; startT = null; axis = null;
    };

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false }); // non-passive so preventDefault works
    el.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
    };
  }, [ref, onPrev, onNext, enabled]);
}

// Auto-centers the active dot in a horizontally-scrollable dot strip and
// masks the edges when it overflows — the same mechanic the main modal's
// nav-dots row uses, extracted so split-pane dot strips can reuse it.
function useDotsAutoCenter(activeIndex, itemCount, extraKey) {
  const outerRef = useRef(null);
  const innerRef = useRef(null);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(false);
  const [translate, setTranslate] = useState(0);

  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const raf = requestAnimationFrame(() => {
      try {
        const outerW = outer.clientWidth;
        const innerW = inner.scrollWidth;
        if (innerW <= outerW + 4) {
          setHasOverflow(false);
          setAtStart(true);
          setAtEnd(true);
          setTranslate((outerW - innerW) / 2);
          return;
        }
        setHasOverflow(true);
        const activeDot = inner.querySelector('.gw-nav-dot-active, .gw-nav-dot-faction-active');
        if (!activeDot) return;
        const dotMid = activeDot.offsetLeft + activeDot.offsetWidth / 2;
        const minTx  = -(innerW - outerW);
        const tx = Math.min(0, Math.max(minTx, outerW / 2 - dotMid));
        setTranslate(tx);
        setAtStart(tx >= -4);
        setAtEnd(tx <= minTx + 4);
      } catch (_) {}
    });
    return () => cancelAnimationFrame(raf);
  }, [activeIndex, itemCount, extraKey]);

  return { outerRef, innerRef, hasOverflow, atStart, atEnd, translate };
}

const SPLIT_SLIDE_LABELS = { traits: 'Battle Traits', formations: 'Battle Formations', heroic_traits: 'Heroic Traits', artefacts: 'Artefacts of Power', spell_lore: 'Spell / Prayer Lore', manifestation_lore: 'Manifestation Lore' };

// Battle Formations' checkbox/filter selection, keyed by faction slug and
// persisted to localStorage — same scheme the main single-pane view uses,
// but instantiated independently per split pane so left/right formation
// pages (which may be different factions) never clobber each other.
function useFormationSelection(factionSlug) {
  const [selected, setSelected] = useState(new Set());
  const [filterSelected, setFilterSelected] = useState(false);

  useEffect(() => {
    if (!factionSlug) { setSelected(new Set()); setFilterSelected(false); return; }
    try { setSelected(new Set(JSON.parse(localStorage.getItem(`formation-selected-${factionSlug}`) || '[]'))); }
    catch { setSelected(new Set()); }
    setFilterSelected(localStorage.getItem(`formation-filter-${factionSlug}`) === '1');
  }, [factionSlug]);

  const toggle = useCallback((name) => {
    setSelected(prev => {
      const next = new Set(prev);
      next.has(name) ? next.delete(name) : next.add(name);
      if (factionSlug) localStorage.setItem(`formation-selected-${factionSlug}`, JSON.stringify([...next]));
      return next;
    });
  }, [factionSlug]);

  const toggleFilter = useCallback(() => {
    setFilterSelected(prev => {
      const next = !prev;
      if (factionSlug) localStorage.setItem(`formation-filter-${factionSlug}`, next ? '1' : '0');
      return next;
    });
  }, [factionSlug]);

  return { selected, filterSelected, toggle, toggleFilter };
}

// Spearhead's own Battle Traits / Regiment Abilities & Enhancements slide.
// Split-pane equivalent of the inline spearhead-slide rendering inside the
// single-pane modal (WarscrollGW's own activePage.factionSlug === '__sp__'
// branch) — kept as its own component (with its own selection/filter state)
// so the split pane can show a spearhead's rules instead of the full
// battle-tome faction slides (Battle Formations, Heroic Traits, Artefacts of
// Power, Spell/Prayer Lore, Manifestation Lore) that don't apply here.
function SpearheadSlideBody({ spName, slideKey, slide, grandAlliance, faction }) {
  const [selectedAbs, setSelectedAbs] = useState(new Set());
  const [filterSelected, setFilterSelected] = useState(false);

  useEffect(() => {
    try { setSelectedAbs(new Set(JSON.parse(localStorage.getItem(`sp-selected-${spName}-${slideKey}`) || '[]'))); }
    catch { setSelectedAbs(new Set()); }
    setFilterSelected(localStorage.getItem(`sp-filter-${spName}-${slideKey}`) === '1');
  }, [spName, slideKey]);

  const toggleSelected = (name) => {
    setSelectedAbs(prev => {
      const next = new Set(prev);
      next.has(name) ? next.delete(name) : next.add(name);
      localStorage.setItem(`sp-selected-${spName}-${slideKey}`, JSON.stringify([...next]));
      return next;
    });
  };
  const toggleFilter = () => {
    setFilterSelected(prev => {
      const next = !prev;
      localStorage.setItem(`sp-filter-${spName}-${slideKey}`, next ? '1' : '0');
      return next;
    });
  };

  const title = slideKey === 'sp_traits' ? 'Battle Traits' : 'Regiment Abilities & Enhancements';

  const splitAbilityText = (ab) => {
    let { text, declare, effect, ...rest } = ab;
    if (text && !effect) {
      const effMatch = text.match(/^(.*?)\bEffect:\s*/s);
      if (effMatch) {
        const before = effMatch[1].trim();
        const declMatch = before.match(/^Declare:\s*([\s\S]*)/);
        if (declMatch) { declare = declMatch[1].trim() || undefined; effect = text.slice(effMatch[0].length).trim(); }
        else { declare = undefined; const afterEffect = text.slice(effMatch[0].length).trim(); effect = before ? `${before} ${afterEffect}` : afterEffect; }
      } else { effect = text; }
    }
    return { ...rest, declare, effect, bullets: parseBullets(ab.bullets) };
  };

  const renderSelectableCard = (ab, i) => {
    const isSelected = selectedAbs.has(ab.name);
    if (filterSelected && !isSelected) return null;
    return (
      <div key={i} className="gw-ab-selectable">
        <button
          className={`gw-ab-checkbox${isSelected ? ' gw-ab-checkbox-on' : ''}`}
          onClick={() => toggleSelected(ab.name)}
          title={isSelected ? 'Deselect' : 'Select (mark as in use)'}
        >{isSelected ? '☑' : '☐'}</button>
        <AbilityCard ab={splitAbilityText(ab)} keywords={[]} />
      </div>
    );
  };

  const header = (
    <div className="gw-spearhead-slide-header">
      <div className="gw-header-type" style={{color:'#c8a0f0'}}>{grandAlliance?.toUpperCase()}{grandAlliance && faction ? ' · ' : ''}{faction?.toUpperCase()}</div>
      <div className="gw-spearhead-slide-name">{spName}</div>
      <div className="gw-spearhead-slide-title">{title.toUpperCase()}</div>
    </div>
  );

  if (slideKey === 'sp_regiment') {
    const ra = slide?.regimentAbilities ?? [];
    const en = slide?.enhancements ?? [];
    const hasSelected = selectedAbs.size > 0;
    return (
      <div className="gw-faction-slide gw-spearhead-slide">
        {header}
        <div className="gw-faction-slide-body">
          <div className="gw-sp-filter-bar">
            <button
              className={`gw-sp-filter-btn${filterSelected ? ' active' : ''}`}
              onClick={toggleFilter}
              disabled={!hasSelected}
              title="Show only selected abilities"
            >{filterSelected ? 'Show All' : 'Show Selected'}</button>
          </div>
          {ra.length > 0 && (
            <>
              <div className="gw-sp-section-hdr">Regiment Abilities</div>
              <div className="gw-abilities-grid gw-sp-grid-2col">{ra.map((ab, i) => renderSelectableCard(ab, i))}</div>
            </>
          )}
          {en.length > 0 && (
            <>
              <div className="gw-sp-section-sep" />
              <div className="gw-sp-section-hdr">Enhancements</div>
              <div className="gw-abilities-grid gw-sp-grid-2col">{en.map((ab, i) => renderSelectableCard(ab, `e${i}`))}</div>
            </>
          )}
        </div>
      </div>
    );
  }

  // sp_traits — no checkboxes or filter, all traits always visible
  const data = slide?.data ?? [];
  return (
    <div className="gw-faction-slide gw-spearhead-slide">
      {header}
      <div className="gw-faction-slide-body">
        {data.length === 0
          ? <p style={{color:'var(--text-dim)',fontStyle:'italic',padding:'1rem'}}>No data available.</p>
          : <div className="gw-abilities-grid">
              {data.map((ab, i) => <AbilityCard key={i} ab={splitAbilityText(ab)} keywords={[]} />)}
            </div>
        }
      </div>
    </div>
  );
}

// One side of the split-pane view: gold unit dots + purple faction-info dots
// (Battle Traits/Formations/etc.), a scrollable body, and a pinned keywords
// footer — the same nav-dot language and page types as the single-pane view,
// scoped to just this side's own unit list.
const SplitPane = React.forwardRef(function SplitPane({ label, labelClass, list, activeIdx, setActiveIdx, factions, paneRef, isFocused, onFocus, getSlidesForSlug, isSpMode, getSpSlides }, apiRef) {
  const [activeSlide, setActiveSlide] = useState(null); // { factionSlug, groupStartIdx, slideKey } | null

  // In spearhead mode, group by spearhead name instead of faction slug (each
  // pane is already scoped to one side, so this is normally a single group)
  // and reuse the `faction_slug` field on the group to hold that key — every
  // other reference to `group.faction_slug` below just treats it as an
  // opaque lookup key, so nothing else needs to branch on isSpMode.
  const listLabels = React.useMemo(() => dotLabels(list || []), [list]);
  const factionGroups = React.useMemo(() => {
    const groups = [];
    for (let i = 0; i < list.length; i++) {
      const u = list[i];
      const groupKey = isSpMode ? (u._spName ?? (u.spearhead || '').split('|')[0].trim()) : u.faction_slug;
      const last = groups[groups.length - 1];
      if (last && last.faction_slug === groupKey) last.endIdx = i;
      else groups.push({ faction_slug: groupKey, faction: u.faction, grand_alliance: u.grand_alliance, startIdx: i, endIdx: i });
    }
    return groups;
  }, [list, isSpMode]);

  // Slides for a group's key — spearhead rules (Battle Traits / Regiment
  // Abilities & Enhancements) in spearhead mode, full battle-tome faction
  // rules otherwise.
  const slidesFor = useCallback((key) => isSpMode ? getSpSlides(key) : getSlidesForSlug(key), [isSpMode, getSpSlides, getSlidesForSlug]);

  const formationState = useFormationSelection(activeSlide?.slideKey === 'formations' ? activeSlide.factionSlug : null);

  // Prev/Next that step through this pane's own purple faction-info slides at
  // faction-group boundaries, mirroring the single-pane modal's handlePrev/
  // handleNext — exposed to the parent (for arrow-key routing) via ref.
  const paneHandlePrev = useCallback(() => {
    if (activeSlide) {
      const slides = slidesFor(activeSlide.factionSlug);
      const idx = slides.findIndex(s => s.key === activeSlide.slideKey);
      if (idx > 0) {
        setActiveSlide(prev => ({ ...prev, slideKey: slides[idx - 1].key }));
      } else if (activeIdx > 0) {
        setActiveSlide(null);
        setActiveIdx(i => Math.max(0, i - 1));
      }
      return;
    }
    const group = factionGroups.find(g => activeIdx >= g.startIdx && activeIdx <= g.endIdx);
    if (group && activeIdx === group.startIdx) {
      const slides = slidesFor(group.faction_slug);
      if (slides.length > 0) {
        setActiveSlide({ factionSlug: group.faction_slug, groupStartIdx: group.startIdx, slideKey: slides[slides.length - 1].key });
        return;
      }
    }
    setActiveIdx(i => Math.max(0, i - 1));
  }, [activeSlide, activeIdx, factionGroups, slidesFor, setActiveIdx]);

  const paneHandleNext = useCallback(() => {
    if (activeSlide) {
      const slides = slidesFor(activeSlide.factionSlug);
      const idx = slides.findIndex(s => s.key === activeSlide.slideKey);
      if (idx < slides.length - 1) {
        setActiveSlide(prev => ({ ...prev, slideKey: slides[idx + 1].key }));
      } else {
        const grp = factionGroups.find(g => g.startIdx === activeSlide.groupStartIdx)
          ?? factionGroups.find(g => g.faction_slug === activeSlide.factionSlug);
        setActiveSlide(null);
        if (grp) setActiveIdx(grp.startIdx);
      }
      return;
    }
    const groupIdx = factionGroups.findIndex(g => activeIdx >= g.startIdx && activeIdx <= g.endIdx);
    const group = factionGroups[groupIdx];
    const nextGroup = factionGroups[groupIdx + 1];
    if (group && nextGroup && activeIdx === group.endIdx) {
      const slides = slidesFor(nextGroup.faction_slug);
      if (slides.length > 0) {
        setActiveSlide({ factionSlug: nextGroup.faction_slug, groupStartIdx: nextGroup.startIdx, slideKey: slides[0].key });
        return;
      }
    }
    setActiveIdx(i => Math.min(list.length - 1, i + 1));
  }, [activeSlide, activeIdx, factionGroups, slidesFor, list.length, setActiveIdx]);

  React.useImperativeHandle(apiRef, () => ({ prev: paneHandlePrev, next: paneHandleNext }), [paneHandlePrev, paneHandleNext]);

  useSwipeNav(paneRef, paneHandlePrev, paneHandleNext, true);

  const activeKey = activeSlide ? `slide:${activeSlide.factionSlug}:${activeSlide.slideKey}` : `unit:${activeIdx}`;
  const { outerRef, innerRef, hasOverflow, atStart, atEnd, translate } = useDotsAutoCenter(activeIdx, list.length, activeKey);

  const jumpUnit = (i) => { setActiveSlide(null); setActiveIdx(i); onFocus(); };
  const jumpSlide = (factionSlug, groupStartIdx, slideKey) => { setActiveSlide({ factionSlug, groupStartIdx, slideKey }); onFocus(); };

  const unit = list[activeIdx];
  const activeGroup = activeSlide ? factionGroups.find(g => g.startIdx === activeSlide.groupStartIdx) : null;
  const activeSlideDef = activeSlide ? slidesFor(activeSlide.factionSlug).find(s => s.key === activeSlide.slideKey) : null;

  return (
    <div className={`gw-split-pane${isFocused ? ' gw-split-pane-focused' : ''}`} ref={paneRef} onMouseEnter={onFocus} onMouseDown={onFocus}>
      <div className="gw-split-pane-nav">
        <span className={`gw-split-pane-label ${labelClass}`}>{label}</span>
        <div
          className="gw-nav-dots gw-split-nav-dots"
          ref={outerRef}
          style={hasOverflow ? {
            WebkitMaskImage: dotsFadeMask(atStart, atEnd),
            maskImage:       dotsFadeMask(atStart, atEnd),
          } : undefined}
        >
          <div
            className="gw-nav-dots-inner"
            ref={innerRef}
            style={{ transform: `translateX(${translate}px)`, transition: hasOverflow ? 'transform 0.25s ease' : 'none' }}
          >
            {factionGroups.map((group, gi) => {
              const slides = slidesFor(group.faction_slug);
              return (
                <React.Fragment key={group.faction_slug + '-' + gi}>
                  {gi > 0 && <span className="gw-nav-faction-sep" title={isSpMode ? group.faction_slug : group.faction} />}
                  {slides.map(s => (
                    <span key={s.key}
                      className={`${isSpMode ? 'gw-nav-dot-sp' : 'gw-nav-dot-faction'}${activeSlide?.groupStartIdx === group.startIdx && activeSlide?.slideKey === s.key ? (isSpMode ? ' gw-nav-dot-sp-active' : ' gw-nav-dot-faction-active') : ''}`}
                      title={isSpMode
                        ? `${group.faction_slug} — ${s.key === 'sp_traits' ? 'Battle Traits' : 'Regiment Abilities & Enhancements'}`
                        : `${group.faction} — ${SPLIT_SLIDE_LABELS[s.key] ?? s.key}`}
                      onClick={() => jumpSlide(group.faction_slug, group.startIdx, s.key)}
                    />
                  ))}
                  {slides.length > 0 && <span className="gw-nav-sep" />}
                  {list.slice(group.startIdx, group.endIdx + 1).map((u2, localI) => {
                    const i = group.startIdx + localI;
                    const dotLabel = listLabels[i];
                    const type = getPrimaryType(u2);
                    const prevType = localI > 0 ? getPrimaryType(list[i - 1]) : null;
                    return (
                      <React.Fragment key={u2.id ?? i}>
                        {localI > 0 && prevType !== type && <span className="gw-nav-sep" />}
                        <span
                          className={`gw-nav-dot${!activeSlide && i === activeIdx ? ' gw-nav-dot-active' : ''}`}
                          title={u2.name}
                          onClick={() => jumpUnit(i)}
                        >{dotLabel}</span>
                      </React.Fragment>
                    );
                  })}
                </React.Fragment>
              );
            })}
          </div>
        </div>
      </div>
      <div className="gw-split-pane-body">
        {activeSlide && activeSlideDef ? (
          <div className="gw-split-pane-scroll">
            {isSpMode ? (
              <SpearheadSlideBody
                spName={activeSlide.factionSlug}
                slideKey={activeSlide.slideKey}
                slide={activeSlideDef}
                grandAlliance={activeGroup?.grand_alliance ?? ''}
                faction={activeGroup?.faction ?? ''}
              />
            ) : activeSlide.slideKey === 'formations' ? (
              <FactionFormationsSlide
                faction={activeGroup?.faction ?? activeSlide.factionSlug}
                grandAlliance={activeGroup?.grand_alliance ?? ''}
                formations={activeSlideDef.data}
                selected={formationState.selected}
                filterSelected={formationState.filterSelected}
                onToggle={formationState.toggle}
                onToggleFilter={formationState.toggleFilter}
              />
            ) : (
              <FactionTraitsSlide
                faction={activeGroup?.faction ?? activeSlide.factionSlug}
                grandAlliance={activeGroup?.grand_alliance ?? ''}
                title={SPLIT_SLIDE_LABELS[activeSlide.slideKey] ?? activeSlide.slideKey}
                traits={activeSlideDef.data}
                slideKey={activeSlide.slideKey}
              />
            )}
          </div>
        ) : unit ? (
          <>
            <div className="gw-split-pane-scroll">
              <WarscrollBodyMain unit={unit} factions={factions} />
            </div>
            <WarscrollKeywordsFooter unit={unit} factions={factions} />
          </>
        ) : null}
      </div>
    </div>
  );
});

// hideViewToggle: no single / split-pane buttons (the share preview has one
// army, so there's no friendly + enemy view). renderExtras(unit): extra
// content under the warscroll body, above the keywords footer (the preview's
// per-unit Path rows). A navList entry with _anvilWarlord gets a green dot.
// ruleFilter(key, items): narrows a purple faction page's items (the preview
// keeps only the Heroic Traits / Artefacts the army actually took).
export default function WarscrollGW({ unit, onClose, onPrev, onNext, onJump, onFilterApply, factions = [], navIndex, navList, sortBy, spearheadData, allSpearheadRulesMap, onSwapFriendlyEnemy, onShowFriendlyOnly, onShowEnemyOnly, friendlyNavList, enemyNavList, onEnterSplitView, onJumpToUnit, hideViewToggle, renderExtras, ruleFilter, allFactionPages, onSwapSides }) {
  const navTotal = navList ? navList.length : 0;
  const settings = useSettings();
  const { showFlavorText, useSpearheadAbilities } = settings;
  // allFactionPages (share previews): every purple faction page shows, not
  // just the kinds the viewer's own Settings turn on — someone opening a
  // shared link has their own (often default) settings, which hide most.
  const showBattleTraits      = allFactionPages || settings.showBattleTraits;
  const showBattleFormations  = allFactionPages || settings.showBattleFormations;
  const showHeroicTraits      = allFactionPages || settings.showHeroicTraits;
  const showArtefacts         = allFactionPages || settings.showArtefacts;
  const showSpellLore         = allFactionPages || settings.showSpellLore;
  const showManifestationLore = allFactionPages || settings.showManifestationLore;
  const modalRef = useRef(null);
  const scrollRef = useRef(null); // the actual scrolling element (.gw-modal-scroll), single-pane mode only
  const dotsRef      = useRef(null);
  const dotsInnerRef = useRef(null);
  const [dotsAtStart,    setDotsAtStart]    = useState(true);
  const [dotsAtEnd,      setDotsAtEnd]      = useState(false);
  const [dotsHasOverflow, setDotsHasOverflow] = useState(false);
  const [dotsTranslate,  setDotsTranslate]  = useState(0);

  // activePage: null = show unit; { factionSlug, slideKey } = show that faction's rule page
  // factionSlug '__sp__' = spearhead mode slides
  const [activePage, setActivePage] = useState(null);

  // Spearhead slide checkbox/filter state — kept at top level to avoid hook-in-conditional violation
  const [spSlideSelectedAbs, setSpSlideSelectedAbs] = useState(new Set());
  const [spSlideFilterSelected, setSpSlideFilterSelected] = useState(false);

  // Battle Formation select/filter state — one shared column per faction (no
  // separate friendly/enemy split; the Friendly/Enemy unit filters upstream
  // already determine which factions' formation slides are reachable here).
  // Persisted per faction slug so it survives closing/reopening the popup.
  const [formationSelected, setFormationSelected] = useState(new Set());
  const [formationFilterSelected, setFormationFilterSelected] = useState(false);

  // Last slide visited per spearhead — restored only when switching to a different spearhead
  const lastSpSlide = useRef({}); // spName → slideKey
  const prevUnitSpName = useRef(null); // tracks previous spearhead name to detect side-switches
  const prevActivePage = useRef(null); // tracks previous activePage for slide-clear logic
  const unitChangeClear = useRef(false); // true when activePage→null came from unit change (not user nav)

  // Per-faction rules cache (populated for all slugs in navList) — points at
  // the module-level globalRulesCache (see top of file) so it survives
  // across modal open/close instead of resetting to empty every time.
  const rulesCache = useRef(globalRulesCache);
  const [loadedSlugs, setLoadedSlugs] = useState(new Set());

  // Compute contiguous faction groups from navList
  const navLabels = React.useMemo(() => dotLabels(navList || []), [navList]);
  const factionGroups = React.useMemo(() => {
    if (!navList?.length) return [];
    const groups = [];
    for (let i = 0; i < navList.length; i++) {
      const u = navList[i];
      const last = groups[groups.length - 1];
      if (last && last.faction_slug === u.faction_slug) {
        last.endIdx = i;
      } else {
        groups.push({ faction_slug: u.faction_slug, faction: u.faction, grand_alliance: u.grand_alliance, startIdx: i, endIdx: i });
      }
    }
    return groups;
  }, [navList]);

  const isSpMode = !!(spearheadData || allSpearheadRulesMap);

  // Build slides for a named spearhead from allSpearheadRulesMap (or fall back to spearheadData)
  const getSpSlides = useCallback((spName) => {
    if (!spName) return [];
    const rules = allSpearheadRulesMap?.[spName]
      ?? (spearheadData?.spearheadName === spName ? spearheadData : null);
    if (!rules) return [];
    const slides = [];
    if ((rules.battleTraits ?? []).length > 0)
      slides.push({ key: 'sp_traits', isSpearhead: true, data: rules.battleTraits });
    if ((rules.regimentAbilities ?? []).length > 0 || (rules.enhancements ?? []).length > 0)
      slides.push({ key: 'sp_regiment', isSpearhead: true, regimentAbilities: rules.regimentAbilities ?? [], enhancements: rules.enhancements ?? [] });
    return slides;
  }, [allSpearheadRulesMap, spearheadData]);

  // Group navList by spearhead name (sequential, using _spName tag added by SpearheadPage)
  const spearheadNavGroups = React.useMemo(() => {
    if (!isSpMode || !navList?.length) return [];
    const groups = [];
    for (let i = 0; i < navList.length; i++) {
      const u = navList[i];
      const spName = u._spName ?? (u.spearhead || '').split('|')[0].trim();
      const last = groups[groups.length - 1];
      if (last && last.spearheadName === spName) {
        last.endIdx = i;
      } else {
        groups.push({ spearheadName: spName, faction: u.faction, grand_alliance: u.grand_alliance, startIdx: i, endIdx: i });
      }
    }
    return groups;
  }, [navList, isSpMode]);

  const ruleFilterRef = useRef(ruleFilter);
  ruleFilterRef.current = ruleFilter;
  const narrowRules = (key, items, slug) => (ruleFilterRef.current ? ruleFilterRef.current(key, items, slug) : items);

  // Build slides for a given faction slug from the cache
  // Purple faction-rule slides only make sense when browsing in faction-sorted order —
  // any other sort scatters units from the same faction, so suppress the slides there.
  const getSlidesForSlug = useCallback((slug) => {
    if (sortBy !== 'faction') return [];
    const rules = rulesCache.current.get(slug);
    if (!rules) return [];
    const spellPrayerData = [...(rules.spell_lore ?? []), ...(rules.prayer_lore ?? [])];
    return [
      { key: 'traits',             enabled: showBattleTraits,      data: rules.traits ?? [] },
      { key: 'formations',         enabled: showBattleFormations,  data: rules.formations ?? [] },
      { key: 'heroic_traits',      enabled: showHeroicTraits,      data: narrowRules('heroic_traits', rules.heroic_traits ?? [], slug) },
      { key: 'artefacts',          enabled: showArtefacts,         data: narrowRules('artefacts', rules.artefacts ?? [], slug) },
      { key: 'spell_lore',         enabled: showSpellLore,         data: spellPrayerData },
      { key: 'manifestation_lore', enabled: showManifestationLore, data: rules.manifestation_lore ?? [] },
    ].filter(s => s.enabled && s.data.length > 0);
  }, [loadedSlugs, sortBy, showBattleTraits, showBattleFormations, showHeroicTraits, showArtefacts, showSpellLore, showManifestationLore]); // eslint-disable-line

  // Same as getSlidesForSlug but without the sortBy==='faction' gate — split
  // panes always show purple faction-info dots for their own list, regardless
  // of what the main modal/table is currently sorted by.
  const getSlidesForSlugAlways = useCallback((slug) => {
    const rules = rulesCache.current.get(slug);
    if (!rules) return [];
    const spellPrayerData = [...(rules.spell_lore ?? []), ...(rules.prayer_lore ?? [])];
    return [
      { key: 'traits',             enabled: showBattleTraits,      data: rules.traits ?? [] },
      { key: 'formations',         enabled: showBattleFormations,  data: rules.formations ?? [] },
      { key: 'heroic_traits',      enabled: showHeroicTraits,      data: narrowRules('heroic_traits', rules.heroic_traits ?? [], slug) },
      { key: 'artefacts',          enabled: showArtefacts,         data: narrowRules('artefacts', rules.artefacts ?? [], slug) },
      { key: 'spell_lore',         enabled: showSpellLore,         data: spellPrayerData },
      { key: 'manifestation_lore', enabled: showManifestationLore, data: rules.manifestation_lore ?? [] },
    ].filter(s => s.enabled && s.data.length > 0);
  }, [loadedSlugs, showBattleTraits, showBattleFormations, showHeroicTraits, showArtefacts, showSpellLore, showManifestationLore]); // eslint-disable-line

  // Fetch rules for every unique faction slug in navList (skip in spearhead mode, or when not faction-sorted)
  useEffect(() => {
    if (isSpMode || !navList?.length || sortBy !== 'faction') return;
    const slugs = [...new Set(navList.map(u => u.faction_slug).filter(Boolean))];
    slugs.forEach(slug => {
      // rulesCache.current is the shared module-level cache — also check
      // globalRulesLoading so this doesn't fire a redundant fetch for a slug
      // a page-level prefetchFactionRules() call already has in flight.
      if (rulesCache.current.has(slug) || globalRulesLoading.has(slug)) return;
      globalRulesLoading.add(slug);
      axios.get(`/api/faction-rules/${slug}`)
        .then(r => {
          rulesCache.current.set(slug, r.data);
          setLoadedSlugs(prev => new Set([...prev, slug]));
        })
        // A failed fetch isn't cached (it used to cache empty rules, which
        // hid the purple pages for good) — the next open tries again.
        .catch(() => {})
        .finally(() => { globalRulesLoading.delete(slug); });
    });
  }, [navList, spearheadData]);

  // Same fetch, but for the split-pane friendly/enemy lists — independent of
  // sortBy, since split panes always want their own purple dots. Skipped in
  // spearhead mode: there the split panes show each side's spearhead rules
  // (Battle Traits / Regiment Abilities & Enhancements) via getSpSlides
  // instead of these full battle-tome faction rules, so fetching them here
  // would just be wasted requests.
  useEffect(() => {
    if (isSpMode) return;
    const slugs = [...new Set([...(friendlyNavList || []), ...(enemyNavList || [])].map(u => u.faction_slug).filter(Boolean))];
    slugs.forEach(slug => {
      if (rulesCache.current.has(slug) || globalRulesLoading.has(slug)) return;
      globalRulesLoading.add(slug);
      axios.get(`/api/faction-rules/${slug}`)
        .then(r => {
          rulesCache.current.set(slug, r.data);
          setLoadedSlugs(prev => new Set([...prev, slug]));
        })
        // A failed fetch isn't cached (it used to cache empty rules, which
        // hid the purple pages for good) — the next open tries again.
        .catch(() => {})
        .finally(() => { globalRulesLoading.delete(slug); });
    });
  }, [friendlyNavList, enemyNavList, isSpMode]);

  useEffect(() => {
    const outer = dotsRef.current;
    const inner = dotsInnerRef.current;
    if (!outer || !inner) return;
    const raf = requestAnimationFrame(() => {
      try {
        const outerW = outer.clientWidth;
        const innerW = inner.scrollWidth;
        if (innerW <= outerW + 4) {
          setDotsHasOverflow(false);
          setDotsAtStart(true);
          setDotsAtEnd(true);
          setDotsTranslate((outerW - innerW) / 2);
          return;
        }
        setDotsHasOverflow(true);
        const activeDot = inner.querySelector('.gw-nav-dot-active, .gw-nav-dot-faction-active, .gw-nav-dot-sp-active');
        if (!activeDot) return;
        const dotMid = activeDot.offsetLeft + activeDot.offsetWidth / 2;
        const minTx  = -(innerW - outerW);
        // Always center the active dot; clamping handles the left/right extremes naturally
        const tx = Math.min(0, Math.max(minTx, outerW / 2 - dotMid));
        setDotsTranslate(tx);
        setDotsAtStart(tx >= -4);
        setDotsAtEnd(tx <= minTx + 4);
      } catch (_) {}
    });
    return () => cancelAnimationFrame(raf);
  }, [navIndex, activePage, navTotal, loadedSlugs, spearheadNavGroups]); // eslint-disable-line

  // When unit changes, restore the last slide they were on for this spearhead (or carry
  // When unit changes: restore last slide only when switching spearheads (side-swap).
  // Left/right nav within the same spearhead always returns to the unit warscroll view.
  useEffect(() => {
    const newSpName = unit?._spName ?? (unit?.spearhead || '').split('|')[0].trim();
    const spNameChanged = newSpName !== prevUnitSpName.current;
    prevUnitSpName.current = newSpName;

    if (newSpName && spNameChanged) {
      // Switching to a different spearhead — restore slide only if user was ON that slide
      // when they last left this spearhead (lastSpSlide cleared when user returns to unit view)
      const savedKey = lastSpSlide.current[newSpName];
      if (savedKey) {
        const spSlides = getSpSlides(newSpName);
        const valid = spSlides.find(s => s.key === savedKey);
        if (valid) {
          setActivePage({ factionSlug: '__sp__', spearheadName: newSpName, slideKey: savedKey });
          return;
        }
        const fSlug = unit?.faction_slug;
        if (fSlug) {
          const fSlides = getSlidesForSlug(fSlug);
          const fValid = fSlides.find(s => s.key === savedKey);
          if (fValid) {
            const grp = factionGroups.find(g => g.faction_slug === fSlug);
            setActivePage({ factionSlug: fSlug, slideKey: savedKey, groupStartIdx: grp?.startIdx ?? 0 });
            return;
          }
        }
      }
    }
    // Same spearhead (left/right nav) or no saved slide: show unit warscroll.
    // Mark that this null came from a unit change, not user navigation.
    unitChangeClear.current = true;
    setActivePage(null);
  }, [unit?.id]); // eslint-disable-line

  // Track last slide per spearhead.
  // When user navigates FROM a spearhead slide TO the unit warscroll, clear the saved slide
  // so that switching sides later doesn't unexpectedly restore it.
  // When the transition to null was caused by a unit change (not user), preserve it.
  useEffect(() => {
    const fromUnitChange = unitChangeClear.current;
    unitChangeClear.current = false;

    if (!fromUnitChange && prevActivePage.current?.factionSlug === '__sp__' && !activePage) {
      // User explicitly left the slide — clear saved slide for that spearhead
      delete lastSpSlide.current[prevActivePage.current.spearheadName];
    }
    if (activePage?.factionSlug === '__sp__' && activePage.spearheadName && activePage.slideKey) {
      lastSpSlide.current[activePage.spearheadName] = activePage.slideKey;
    }
    prevActivePage.current = activePage;
  }, [activePage]);

  // Scroll to top when switching slides or units
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [activePage, unit?.id]);

  // Load spearhead slide checkbox + filter state from localStorage when slide changes
  useEffect(() => {
    if (!activePage || activePage.factionSlug !== '__sp__') return;
    const spName = activePage.spearheadName ?? spearheadData?.spearheadName ?? '';
    const storageKey = `sp-selected-${spName}-${activePage.slideKey}`;
    const filterKey  = `sp-filter-${spName}-${activePage.slideKey}`;
    try { setSpSlideSelectedAbs(new Set(JSON.parse(localStorage.getItem(storageKey) || '[]'))); }
    catch { setSpSlideSelectedAbs(new Set()); }
    setSpSlideFilterSelected(localStorage.getItem(filterKey) === '1');
  }, [activePage?.slideKey, spearheadData?.spearheadName]); // eslint-disable-line

  // Load Battle Formation checkbox + filter state from localStorage when the
  // formations slide for a (possibly new) faction becomes active.
  useEffect(() => {
    if (!activePage || activePage.factionSlug === '__sp__' || activePage.slideKey !== 'formations') return;
    const storageKey = `formation-selected-${activePage.factionSlug}`;
    const filterKey  = `formation-filter-${activePage.factionSlug}`;
    try { setFormationSelected(new Set(JSON.parse(localStorage.getItem(storageKey) || '[]'))); }
    catch { setFormationSelected(new Set()); }
    setFormationFilterSelected(localStorage.getItem(filterKey) === '1');
  }, [activePage?.factionSlug, activePage?.slideKey]); // eslint-disable-line

  // Resolve slides for a given context (spearhead or faction slug)
  const resolveSlidesFor = useCallback((factionSlug, spName) => {
    if (factionSlug === '__sp__') return getSpSlides(spName);
    return getSlidesForSlug(factionSlug);
  }, [getSpSlides, getSlidesForSlug]);

  // Find which faction group the current navIndex belongs to
  const currentGroupIdx = React.useMemo(() =>
    factionGroups.findIndex(g => navIndex >= g.startIdx && navIndex <= g.endIdx),
  [factionGroups, navIndex]);

  const handlePrev = useCallback(() => {
    if (activePage !== null) {
      const slides = resolveSlidesFor(activePage.factionSlug, activePage.spearheadName);
      const idx = slides.findIndex(s => s.key === activePage.slideKey);
      if (idx > 0) {
        setActivePage({ ...activePage, slideKey: slides[idx - 1].key });
      } else if (navIndex > 0) {
        // Only cross left past a slide boundary if there's content to the left
        setActivePage(null);
        onPrev?.();
      }
      // else: already at the very start, stay on this slide
      return;
    }
    if (isSpMode) {
      const spGrp = spearheadNavGroups.find(g => navIndex >= g.startIdx && navIndex <= g.endIdx);
      if (spGrp && navIndex === spGrp.startIdx) {
        const slides = getSpSlides(spGrp.spearheadName);
        if (slides.length > 0) {
          setActivePage({ factionSlug: '__sp__', spearheadName: spGrp.spearheadName, slideKey: slides[slides.length - 1].key });
          return;
        }
      }
      onPrev?.();
      return;
    }
    const group = factionGroups[currentGroupIdx];
    if (group && navIndex === group.startIdx) {
      const slides = getSlidesForSlug(group.faction_slug);
      if (slides.length > 0) {
        setActivePage({ factionSlug: group.faction_slug, slideKey: slides[slides.length - 1].key, groupStartIdx: group.startIdx });
        return;
      }
    }
    onPrev?.();
  }, [activePage, navIndex, factionGroups, currentGroupIdx, isSpMode, spearheadNavGroups, getSpSlides, resolveSlidesFor, getSlidesForSlug, onPrev]);

  const handleNext = useCallback(() => {
    if (activePage !== null) {
      const slides = resolveSlidesFor(activePage.factionSlug, activePage.spearheadName);
      const idx = slides.findIndex(s => s.key === activePage.slideKey);
      if (idx < slides.length - 1) {
        setActivePage({ ...activePage, slideKey: slides[idx + 1].key });
      } else {
        if (activePage.factionSlug === '__sp__') {
          const spGrp = spearheadNavGroups.find(g => g.spearheadName === activePage.spearheadName);
          setActivePage(null);
          if (spGrp) onJump?.(spGrp.startIdx);
        } else {
          // Use groupStartIdx to uniquely identify the group (works regardless of navIndex position)
          const grp = factionGroups.find(g => g.startIdx === activePage.groupStartIdx)
            ?? factionGroups.find(g => g.faction_slug === activePage.factionSlug);
          setActivePage(null);
          if (grp) onJump?.(grp.startIdx);
        }
      }
      return;
    }
    if (isSpMode) {
      const spGrp = spearheadNavGroups.find(g => navIndex >= g.startIdx && navIndex <= g.endIdx);
      const spGrpIdx = spearheadNavGroups.indexOf(spGrp);
      const nextSpGrp = spearheadNavGroups[spGrpIdx + 1];
      if (spGrp && nextSpGrp && navIndex === spGrp.endIdx) {
        const slides = getSpSlides(nextSpGrp.spearheadName);
        if (slides.length > 0) {
          setActivePage({ factionSlug: '__sp__', spearheadName: nextSpGrp.spearheadName, slideKey: slides[0].key });
          return;
        }
      }
    } else {
      const group = factionGroups[currentGroupIdx];
      const nextGroup = factionGroups[currentGroupIdx + 1];
      if (group && nextGroup && navIndex === group.endIdx) {
        const slides = getSlidesForSlug(nextGroup.faction_slug);
        if (slides.length > 0) {
          setActivePage({ factionSlug: nextGroup.faction_slug, slideKey: slides[0].key, groupStartIdx: nextGroup.startIdx });
          return;
        }
      }
    }
    onNext?.();
  }, [activePage, navIndex, factionGroups, currentGroupIdx, isSpMode, spearheadNavGroups, getSpSlides, resolveSlidesFor, getSlidesForSlug, onNext, onJump]);

  // Split-pane view: independently browse a friendly unit and an enemy unit
  // side by side. Only offered when the parent page can supply both lists
  // (i.e. the user has flagged at least one unit on each side, or a Faction/
  // Enemy Faction is selected as a fallback — see parent pages).
  const canSplit = !!(friendlyNavList?.length && enemyNavList?.length);
  // Remembered across popup opens/closes (localStorage) — but only actually
  // rendered once canSplit is true, so a restored "split" preference doesn't
  // show broken empty panes before that side's data has loaded.
  const [splitView, setSplitViewRaw] = useState(() => {
    try { return localStorage.getItem('aos-warscroll-split-view') === '1'; } catch { return false; }
  });
  const setSplitView = (val) => {
    setSplitViewRaw(val);
    try { localStorage.setItem('aos-warscroll-split-view', val ? '1' : '0'); } catch {}
  };
  const showSplit = splitView && canSplit;
  const [splitLeftIdx, setSplitLeftIdx] = useState(0);
  const [splitRightIdx, setSplitRightIdx] = useState(0);
  const splitLeftRef  = useRef(null);
  const splitRightRef = useRef(null);
  // Each SplitPane exposes { prev, next } (which step through that pane's own
  // purple faction-info slides at faction-group boundaries, same as the
  // single-pane view) via these refs, for arrow-key routing below.
  const leftPaneApiRef  = useRef(null);
  const rightPaneApiRef = useRef(null);
  // Which pane the Left/Right arrow-key hotkeys apply to. Defaults to
  // whichever side the unit being viewed belonged to before splitting.
  const [focusedPane, setFocusedPane] = useState('left');

  const enterSplitView = () => setSplitView(true);

  // Fires on every transition into split view — whether from clicking the
  // split-pane toggle, or from restoring a remembered "split" preference on
  // mount once canSplit becomes true. Initializes each pane's starting unit
  // (same unit you were viewing, on whichever side it belongs to) and asks
  // the parent page to check both Friendly/Enemy filters so the table stays
  // in sync with what the popup is now showing.
  const prevShowSplitRef = useRef(false);
  useEffect(() => {
    if (showSplit && !prevShowSplitRef.current) {
      const li = friendlyNavList.findIndex(u => u.id === unit.id);
      const ri = enemyNavList.findIndex(u => u.id === unit.id);
      setSplitLeftIdx(li >= 0 ? li : 0);
      setSplitRightIdx(ri >= 0 ? ri : 0);
      setFocusedPane(li >= 0 ? 'left' : ri >= 0 ? 'right' : 'left');
      onEnterSplitView?.();
    }
    prevShowSplitRef.current = showSplit;
  }, [showSplit]); // eslint-disable-line

  // Leaving split view carries the focused pane's current unit back to the
  // single-pane view (mirroring the single→dual carry-over above), so
  // whichever unit you were just looking at stays selected either way.
  const leaveSplitView = () => {
    const focusedUnit = focusedPane === 'left' ? friendlyNavList[splitLeftIdx] : enemyNavList[splitRightIdx];
    if (focusedUnit && focusedUnit.id !== unit.id) onJumpToUnit?.(focusedUnit);
    setSplitView(false);
  };

  // Keyboard: Escape=close, ←=prev, →=next, ↑/PageUp=friendly, ↓/PageDown=enemy.
  // dj 2026-11-11: ↑/↓ swap which side you are looking at, the same move as
  // PageUp/PageDown and the ⇔ button in the nav bar — ←/→ keep walking the unit
  // pages within that side. Only while a single faction is on screen: in split
  // view both sides are already shown, and ←/→ belong to the focused pane.
  useEffect(() => {
    const h = e => {
      if (e.key === 'Escape')      onClose();
      if (e.key === 'ArrowLeft')  {
        e.preventDefault();
        if (showSplit) { (focusedPane === 'left' ? leftPaneApiRef : rightPaneApiRef).current?.prev(); }
        else handlePrev();
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (showSplit) { (focusedPane === 'left' ? leftPaneApiRef : rightPaneApiRef).current?.next(); }
        else handleNext();
      }
      if (e.key === 'ArrowUp' && !showSplit)   { e.preventDefault(); onShowFriendlyOnly?.(); }
      if (e.key === 'ArrowDown' && !showSplit) { e.preventDefault(); onShowEnemyOnly?.(); }
      if (e.key === 'PageUp')     { e.preventDefault(); onShowFriendlyOnly?.(); }
      if (e.key === 'PageDown')   { e.preventDefault(); onShowEnemyOnly?.(); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose, handlePrev, handleNext, onShowFriendlyOnly, onShowEnemyOnly, showSplit, focusedPane]);

  // Touch swipe navigation for single-pane mode; split panes handle their
  // own swipe internally (see SplitPane).
  useSwipeNav(scrollRef, handlePrev, handleNext, !showSplit);

  // See `openPopupCount` at the top of the file: while this modal is up, pages
  // with their own window-level arrow-key hotkeys yield to it.
  useEffect(() => {
    openPopupCount++;
    return () => { openPopupCount--; };
  }, []);

  // Lock viewport zoom while modal is open; scroll to top on orientation change
  useEffect(() => {
    const meta = document.querySelector('meta[name=viewport]');
    const orig = meta?.content;
    if (meta) meta.content = 'width=device-width, initial-scale=1, maximum-scale=1, minimum-scale=1';
    const scrollTop = () => setTimeout(() => { if (scrollRef.current) scrollRef.current.scrollTop = 0; }, 300);
    window.addEventListener('orientationchange', scrollTop);
    return () => {
      if (meta && orig) meta.content = orig;
      window.removeEventListener('orientationchange', scrollTop);
    };
  }, []);

  // Click outside: close
  useEffect(() => {
    const h = e => {
      if (modalRef.current?.contains(e.target)) return;
      if (e.target.closest('.unit-name-link')) return;
      onClose();
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [onClose]);

  return (
    <>
      <div className="gw-overlay" />
      <div className={`gw-modal${showSplit ? ' gw-modal-split' : ''}`} ref={modalRef} role="dialog" aria-modal="true" aria-label={unit.name}>

        {!hideViewToggle && <div className="gw-view-toggle">
          {/* onSwapSides (Battle Buddy): flip the single pane between the
              Friendly and Enemy armies. Only in single pane — split already
              shows both. */}
          {onSwapSides && !showSplit && (
            <button type="button" className="gw-view-mode-btn gw-view-swap-btn" onClick={onSwapSides} title="Swap Friendly / Enemy">⇄</button>
          )}
          <button
            type="button"
            className={`gw-view-mode-btn${!showSplit ? ' gw-view-mode-btn-active' : ''}`}
            onClick={leaveSplitView}
            title="Single pane"
          ><span className="gw-view-icon gw-view-icon-single"><i /></span></button>
          <span title={canSplit ? 'Split pane — friendly + enemy side by side' : 'Flag at least one Friendly unit and one Enemy unit to use split view'}>
            <button
              type="button"
              className={`gw-view-mode-btn${showSplit ? ' gw-view-mode-btn-active' : ''}`}
              onClick={enterSplitView}
              disabled={!canSplit}
            ><span className="gw-view-icon gw-view-icon-split"><i /><i /></span></button>
          </span>
        </div>}
        <button className="gw-close" onClick={onClose} title="Close (Esc)">✕</button>

        {/* ── Scrollable region: nav dots, faction-info slide, or the unit's
             warscroll body — the keywords footer below is pinned outside it ── */}
        {!showSplit && (
        <div className="gw-modal-scroll" ref={scrollRef}>
        {/* ── Nav dots ── */}
        {navTotal > 0 && (
          <div
            className="gw-nav-dots"
            ref={dotsRef}
            style={dotsHasOverflow ? {
              WebkitMaskImage: dotsFadeMask(dotsAtStart, dotsAtEnd),
              maskImage:       dotsFadeMask(dotsAtStart, dotsAtEnd),
            } : undefined}
          >
          <div
            className="gw-nav-dots-inner"
            ref={dotsInnerRef}
            style={{ transform: `translateX(${dotsTranslate}px)`, transition: dotsHasOverflow ? 'transform 0.25s ease' : 'none' }}
          >
            {onSwapFriendlyEnemy && (
              <button className="gw-nav-swap-btn" onClick={onSwapFriendlyEnemy} title="Swap friendly / enemy filter">⇔</button>
            )}
            {isSpMode ? (
              /* ── Spearhead mode: per-spearhead group (rule dots + unit dots + separator) ── */
              spearheadNavGroups.map((grp, gi) => {
                const slides = getSpSlides(grp.spearheadName);
                const isFactionBreak = gi > 0 && spearheadNavGroups[gi - 1].faction !== grp.faction;
                return (
                  <React.Fragment key={grp.spearheadName + '-' + gi}>
                    {gi > 0 && <span className={isFactionBreak ? 'gw-nav-faction-sep' : 'gw-nav-sp-grp-sep'} title={grp.spearheadName} />}
                    {slides.map(s => (
                      <span key={s.key}
                        className={`gw-nav-dot-sp${activePage?.spearheadName === grp.spearheadName && activePage?.slideKey === s.key ? ' gw-nav-dot-sp-active' : ''}`}
                        title={`${grp.spearheadName} — ${s.key === 'sp_traits' ? 'Battle Traits' : 'Regiment Abilities & Enhancements'}`}
                        onClick={() => { onJump?.(grp.startIdx); setActivePage({ factionSlug: '__sp__', spearheadName: grp.spearheadName, slideKey: s.key }); }}
                      />
                    ))}
                    {slides.length > 0 && <span className="gw-nav-sep" />}
                    {navList.slice(grp.startIdx, grp.endIdx + 1).map((u, localI) => {
                      const i = grp.startIdx + localI;
                      return (
                        <span key={u.id ?? i}
                          className={`gw-nav-dot${activePage === null && i === navIndex ? ' gw-nav-dot-active' : ''}`}
                          title={u.name}
                          onClick={() => { setActivePage(null); onJump?.(i); }}>{navLabels[i]}</span>
                      );
                    })}
                  </React.Fragment>
                );
              })
            ) : (
              /* ── Normal mode: per-faction rule dots + units, with faction separators ── */
              factionGroups.map((group, gi) => {
                const slides = getSlidesForSlug(group.faction_slug);
                const SLIDE_LABELS = { traits: 'Battle Traits', formations: 'Battle Formations', heroic_traits: 'Heroic Traits', artefacts: 'Artefacts of Power', spell_lore: 'Spell / Prayer Lore', manifestation_lore: 'Manifestation Lore' };
                return (
                  <React.Fragment key={group.faction_slug + '-' + gi}>
                    {/* Bold faction-change separator between groups */}
                    {gi > 0 && <span className="gw-nav-faction-sep" title={group.faction} />}
                    {/* Purple rule slide dots for this faction */}
                    {slides.map(s => (
                      <span key={s.key}
                        className={`gw-nav-dot-faction${activePage?.groupStartIdx === group.startIdx && activePage?.slideKey === s.key ? ' gw-nav-dot-faction-active' : ''}`}
                        title={`${group.faction} — ${SLIDE_LABELS[s.key] ?? s.key}`}
                        onClick={() => setActivePage({ factionSlug: group.faction_slug, slideKey: s.key, groupStartIdx: group.startIdx })}
                      />
                    ))}
                    {slides.length > 0 && <span className="gw-nav-sep" />}
                    {/* Unit dots for this faction group */}
                    {navList.slice(group.startIdx, group.endIdx + 1).map((u, localI) => {
                      const i = group.startIdx + localI;
                      const type = getPrimaryType(u);
                      const prevType = localI > 0 ? getPrimaryType(navList[i - 1]) : null;
                      return (
                        <React.Fragment key={u.id ?? i}>
                          {localI > 0 && prevType !== type && <span className="gw-nav-sep" />}
                          <span className={`gw-nav-dot${u._anvilWarlord ? ' gw-nav-dot-warlord' : ''}${activePage === null && i === navIndex ? ' gw-nav-dot-active' : ''}`}
                                title={u._anvilWarlord ? `${u.name} (Warlord)` : u.name}
                                onClick={() => { setActivePage(null); onJump?.(i); }}>{navLabels[i]}</span>
                        </React.Fragment>
                      );
                    })}
                  </React.Fragment>
                );
              })
            )}
          </div>
          </div>
        )}

        {/* ── Slide content (spearhead or faction, replaces warscroll when active) ── */}
        {activePage !== null && (() => {
          const { factionSlug, slideKey } = activePage;

          // Spearhead slides
          if (factionSlug === '__sp__') {
            const spName = activePage.spearheadName ?? spearheadData?.spearheadName ?? '';
            const slide = getSpSlides(spName).find(s => s.key === slideKey);
            if (!slide) return null;
            const title = slideKey === 'sp_traits' ? 'Battle Traits' : 'Regiment Abilities & Enhancements';

            // Checkbox + filter state (top-level state, loaded via useEffect on slide change)
            const storageKey = `sp-selected-${spName}-${slideKey}`;
            const selectedAbs = spSlideSelectedAbs;
            const filterSelected = spSlideFilterSelected;

            const toggleSelected = (name) => {
              setSpSlideSelectedAbs(prev => {
                const next = new Set(prev);
                next.has(name) ? next.delete(name) : next.add(name);
                localStorage.setItem(storageKey, JSON.stringify([...next]));
                return next;
              });
            };
            const setFilterSelected = (updater) => {
              setSpSlideFilterSelected(prev => {
                const next = typeof updater === 'function' ? updater(prev) : updater;
                localStorage.setItem(`sp-filter-${spName}-${slideKey}`, next ? '1' : '0');
                return next;
              });
            };

            const renderAbilityCard = (ab, i) => {
              let { text, declare, effect, ...rest } = ab;
              if (text && !effect) {
                const effMatch = text.match(/^(.*?)\bEffect:\s*/s);
                if (effMatch) {
                  const before = effMatch[1].trim();
                  const declMatch = before.match(/^Declare:\s*([\s\S]*)/);
                  if (declMatch) {
                    declare = declMatch[1].trim() || undefined;
                    effect = text.slice(effMatch[0].length).trim();
                  } else {
                    declare = undefined;
                    const afterEffect = text.slice(effMatch[0].length).trim();
                    effect = before ? `${before} ${afterEffect}` : afterEffect;
                  }
                } else {
                  effect = text;
                }
              }
              const isSelected = selectedAbs.has(ab.name);
              if (filterSelected && !isSelected) return null;
              return (
                <div key={i} className="gw-ab-selectable">
                  <button
                    className={`gw-ab-checkbox${isSelected ? ' gw-ab-checkbox-on' : ''}`}
                    onClick={() => toggleSelected(ab.name)}
                    title={isSelected ? 'Deselect' : 'Select (mark as in use)'}
                  >{isSelected ? '☑' : '☐'}</button>
                  <AbilityCard ab={{ ...rest, declare, effect, bullets: parseBullets(ab.bullets) }} keywords={[]} />
                </div>
              );
            };

            const hasSelected = selectedAbs.size > 0;

            if (slideKey === 'sp_regiment') {
              const ra  = slide.regimentAbilities ?? [];
              const en  = slide.enhancements ?? [];
              const raFiltered = filterSelected ? ra.filter(a => selectedAbs.has(a.name)) : ra;
              const enFiltered = filterSelected ? en.filter(a => selectedAbs.has(a.name)) : en;
              return (
                <div className="gw-faction-slide gw-spearhead-slide">
                  <div className="gw-spearhead-slide-header">
                    <div className="gw-header-type" style={{color:'#c8a0f0'}}>{unit.grand_alliance?.toUpperCase()}{unit.grand_alliance && unit.faction ? ' · ' : ''}{unit.faction?.toUpperCase()}</div>
                    <div className="gw-spearhead-slide-name">{spName}</div>
                    <div className="gw-spearhead-slide-title">{title.toUpperCase()}</div>
                  </div>
                  <div className="gw-faction-slide-body">
                    <div className="gw-sp-filter-bar">
                      <button
                        className={`gw-sp-filter-btn${filterSelected ? ' active' : ''}`}
                        onClick={() => setFilterSelected(f => !f)}
                        disabled={!hasSelected}
                        title="Show only selected abilities"
                      >{filterSelected ? 'Show All' : 'Show Selected'}</button>
                    </div>
                    {ra.length > 0 && (
                      <>
                        <div className="gw-sp-section-hdr">Regiment Abilities</div>
                        <div className="gw-abilities-grid gw-sp-grid-2col">
                          {ra.map((ab, i) => renderAbilityCard(ab, i))}
                        </div>
                      </>
                    )}
                    {en.length > 0 && (
                      <>
                        <div className="gw-sp-section-sep" />
                        <div className="gw-sp-section-hdr">Enhancements</div>
                        <div className="gw-abilities-grid gw-sp-grid-2col">
                          {en.map((ab, i) => renderAbilityCard(ab, `e${i}`))}
                        </div>
                      </>
                    )}
                    {filterSelected && raFiltered.length === 0 && enFiltered.length === 0 && (
                      <p style={{color:'var(--text-dim)',fontStyle:'italic',padding:'1rem'}}>No selected abilities to show.</p>
                    )}
                  </div>
                </div>
              );
            }

            // Battle Traits slide — no checkboxes or filter, all traits always visible
            return (
              <div className="gw-faction-slide gw-spearhead-slide">
                <div className="gw-spearhead-slide-header">
                  <div className="gw-header-type" style={{color:'#c8a0f0'}}>{unit.grand_alliance?.toUpperCase()}{unit.grand_alliance && unit.faction ? ' · ' : ''}{unit.faction?.toUpperCase()}</div>
                  <div className="gw-spearhead-slide-name">{spName}</div>
                  <div className="gw-spearhead-slide-title">{title.toUpperCase()}</div>
                </div>
                <div className="gw-faction-slide-body">
                  {(slide.data ?? []).length === 0
                    ? <p style={{color:'var(--text-dim)',fontStyle:'italic',padding:'1rem'}}>No data available.</p>
                    : <div className="gw-abilities-grid">
                        {(slide.data ?? []).map((ab, i) => {
                          let { text, declare, effect, ...rest } = ab;
                          if (text && !effect) {
                            const effMatch = text.match(/^(.*?)\bEffect:\s*/s);
                            if (effMatch) {
                              const before = effMatch[1].trim();
                              const declMatch = before.match(/^Declare:\s*([\s\S]*)/);
                              if (declMatch) { declare = declMatch[1].trim() || undefined; effect = text.slice(effMatch[0].length).trim(); }
                              else { declare = undefined; const afterEffect = text.slice(effMatch[0].length).trim(); effect = before ? `${before} ${afterEffect}` : afterEffect; }
                            } else { effect = text; }
                          }
                          return <AbilityCard key={i} ab={{ ...rest, declare, effect, bullets: parseBullets(ab.bullets) }} keywords={[]} />;
                        })}
                      </div>
                  }
                </div>
              </div>
            );
          }

          // Faction slides
          const slides = getSlidesForSlug(factionSlug);
          const slide = slides.find(s => s.key === slideKey);
          if (!slide) return null;
          const group = factionGroups.find(g => g.faction_slug === factionSlug);
          const factionName     = group?.faction ?? factionSlug;
          const grandAlliance   = group?.grand_alliance ?? '';
          const SLIDE_TITLES = { traits: 'Battle Traits', formations: 'Battle Formations', heroic_traits: 'Heroic Traits', artefacts: 'Artefacts of Power', spell_lore: 'Spell / Prayer Lore', manifestation_lore: 'Manifestation Lore' };

          if (slideKey === 'formations') {
            const toggleFormation = (name) => {
              setFormationSelected(prev => {
                const next = new Set(prev);
                next.has(name) ? next.delete(name) : next.add(name);
                localStorage.setItem(`formation-selected-${factionSlug}`, JSON.stringify([...next]));
                return next;
              });
            };
            const toggleFormationFilter = () => {
              setFormationFilterSelected(prev => {
                const next = !prev;
                localStorage.setItem(`formation-filter-${factionSlug}`, next ? '1' : '0');
                return next;
              });
            };
            return (
              <FactionFormationsSlide
                faction={factionName}
                grandAlliance={grandAlliance}
                formations={slide.data}
                selected={formationSelected}
                filterSelected={formationFilterSelected}
                onToggle={toggleFormation}
                onToggleFilter={toggleFormationFilter}
              />
            );
          }
          return <FactionTraitsSlide faction={factionName} grandAlliance={grandAlliance} title={SLIDE_TITLES[slideKey] ?? slideKey} traits={slide.data} slideKey={slideKey} />;
        })()}

        {/* ── Warscroll content (hidden when on a rule slide or in split view) ── */}
        {activePage === null && (
          <WarscrollBodyMain unit={unit} factions={factions} onFilterApply={onFilterApply} />
        )}
        {activePage === null && renderExtras && renderExtras(unit)}
        </div>
        )}
        {!showSplit && activePage === null && (
          <WarscrollKeywordsFooter unit={unit} factions={factions} onFilterApply={onFilterApply} />
        )}

        {/* ── Split view: browse a friendly unit and an enemy unit side by side,
             each with its own gold/purple nav dots, scrollable body, and
             pinned keywords footer ── */}
        {showSplit && (
          <div className="gw-split-view">
            <SplitPane
              ref={leftPaneApiRef}
              label="FRIENDLY"
              labelClass="gw-split-pane-label-friendly"
              list={friendlyNavList}
              activeIdx={splitLeftIdx}
              setActiveIdx={setSplitLeftIdx}
              factions={factions}
              paneRef={splitLeftRef}
              isFocused={focusedPane === 'left'}
              onFocus={() => setFocusedPane('left')}
              getSlidesForSlug={getSlidesForSlugAlways}
              isSpMode={isSpMode}
              getSpSlides={getSpSlides}
            />
            <SplitPane
              ref={rightPaneApiRef}
              label="ENEMY"
              labelClass="gw-split-pane-label-enemy"
              list={enemyNavList}
              activeIdx={splitRightIdx}
              setActiveIdx={setSplitRightIdx}
              factions={factions}
              paneRef={splitRightRef}
              isFocused={focusedPane === 'right'}
              onFocus={() => setFocusedPane('right')}
              getSlidesForSlug={getSlidesForSlugAlways}
              isSpMode={isSpMode}
              getSpSlides={getSpSlides}
            />
          </div>
        )}
      </div>
    </>
  );
}
