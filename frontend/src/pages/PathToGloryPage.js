import React, { useState, useEffect, useCallback, useRef } from 'react';
import ReactDOM from 'react-dom';
import axios from 'axios';
import { useNavigate } from 'react-router-dom';
import { MobileFilters, standardFilterChips, useIsPhone } from '../phone';
import WarscrollGW from '../components/WarscrollGW';
import ImageLightbox, { nameSlug } from '../components/ImageLightbox';
import PathToGloryWizard from '../components/PathToGloryWizard';
import ImportListModal from '../components/ImportListModal';
import { useAppDialog } from '../components/AppDialog';
import { parseArmyList, resolveArmyList } from '../importList';
import { buildWizardState } from '../importToWizard';
import BATTLEPACKS from '../components/ptgBattlepacks';
import { useSettings } from '../SettingsContext';
import { useAuth } from '../AuthContext';
import { calcWeaponADO, resolveWeaponLoadout } from '../awoCalc';
import VoiceControlWidget from '../components/VoiceControlWidget';
import { createAndCopyShareLink, getShareParam, getShareView, clearShareParam, ShareToast, ShareButton, readShareMode } from '../shareLink';

function sumADO(weapons, unitSize, save, ward, rounding) {
  let total = 0, any = false;
  for (const w of weapons) {
    const v = calcWeaponADO(w, unitSize || 1, save, ward, rounding);
    if (v !== null) { total += v; any = true; }
  }
  return any ? total : null;
}

// Tri-state cycle: false → true → false (left-click), false → 'exclude' → false (right-click)
function nextTriState(cur, isRight) {
  if (isRight) return cur === 'exclude' ? false : 'exclude';
  return cur === true ? false : true;
}
function triParam(val) {
  if (val === true)      return '1';
  if (val === 'exclude') return '-1';
  return undefined;
}

function TriCheckbox({ value, onChange, label }) {
  const isExclude = value === 'exclude';
  const isInclude = value === true;
  return (
    <span
      className={`cb-item tri-checkbox${isExclude ? ' cb-exclude' : ''}`}
      onClick={() => onChange(nextTriState(value, false))}
      onContextMenu={e => { e.preventDefault(); onChange(nextTriState(value, true)); }}
    >
      <span className={`tri-check${isInclude ? ' tri-include' : isExclude ? ' tri-exclude' : ''}`}>
        {isInclude ? '✓' : isExclude ? '✕' : ''}
      </span>
      <span>{label}</span>
    </span>
  );
}

const SORTABLE_COLS = [
  { key: 'name',          label: 'Unit Name', abbr: null },
  { key: 'faction',       label: 'Faction',   abbr: null },
  { key: 'grand_alliance',label: 'Alliance',  abbr: null },
  { key: 'points',        label: 'Points',    abbr: 'Pts' },
  { key: 'unit_size',     label: 'Models',    abbr: 'Mdl' },
  { key: 'move',          label: 'Move',      abbr: 'Mv',   statGroup: 'start' },
  { key: 'health',        label: 'Health',    abbr: 'HP',   statGroup: true },
  { key: 'control',       label: 'Control',   abbr: 'Ctrl', statGroup: true },
  { key: 'save',          label: 'Save',      abbr: 'Sv',   statGroup: 'end' },
  { key: 'ward',          label: 'Ward',      abbr: 'Wd',   statGroup: false },
];

function AllianceBadge({ alliance, onClick, onContextMenu }) {
  return (
    <span
      className={`alliance-badge alliance-${alliance}${onClick ? ' filter-clickable' : ''}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      title={onClick ? 'Left-click to filter · Right-click to exclude' : undefined}
    >{alliance}</span>
  );
}

function unitTypeLabel(row) {
  if (row.is_hero)          return 'Heroes';
  if (row.is_infantry)      return 'Infantry';
  if (row.is_cavalry)       return 'Cavalry';
  if (row.is_beast)         return 'Beasts';
  if (row.is_monster)       return 'Monsters';
  if (row.is_war_machine)   return 'War Machines';
  if (row.is_terrain)       return 'Faction Terrain';
  if (row.is_manifestation) return 'Manifestations';
  return 'Other';
}

const TYPE_TAG_FILTER_KEY = {
  'Hero': 'hero', 'Infantry': 'infantry', 'Cavalry': 'cavalry', 'Beast': 'beast',
  'Monster': 'monster', 'War Machine': 'warmachine', 'Faction Terrain': 'terrain',
  'Manifestation': 'manifestation',
};

const KEYWORD_TYPE_MAP = {
  'HERO': 'hero', 'INFANTRY': 'infantry', 'CAVALRY': 'cavalry', 'BEAST': 'beast',
  'MONSTER': 'monster', 'WAR MACHINE': 'warmachine', 'FACTION TERRAIN': 'terrain',
  'MANIFESTATION': 'manifestation',
};

function TypeTags({ row, onFilter }) {
  const tags = [];
  if (row.is_hero)          tags.push('Hero');
  if (row.is_infantry)      tags.push('Infantry');
  if (row.is_cavalry)       tags.push('Cavalry');
  if (row.is_beast)         tags.push('Beast');
  if (row.is_monster)       tags.push('Monster');
  if (row.is_war_machine)   tags.push('War Machine');
  if (row.is_terrain)       tags.push('Faction Terrain');
  if (row.is_manifestation) tags.push('Manifestation');
  if (row.is_unique)        tags.push('Unique');
  return (
    <div className="type-tags">
      {tags.map(t => {
        const filterKey = TYPE_TAG_FILTER_KEY[t];
        return (
          <span
            key={t}
            className={`type-tag${onFilter && filterKey ? ' filter-clickable' : ''}`}
            title={onFilter && filterKey ? 'Left-click to filter · Right-click to exclude' : undefined}
            onClick={onFilter && filterKey ? e => { e.stopPropagation(); onFilter(filterKey, false); } : undefined}
            onContextMenu={onFilter && filterKey ? e => { e.stopPropagation(); e.preventDefault(); onFilter(filterKey, true); } : undefined}
          >{t}</span>
        );
      })}
      {row.is_legends ? <span className="type-tag legends">Legends</span> : null}
    </div>
  );
}

// Reorders an already-alphabetized list into column-major order for a 2-col
// grid: first half fills column 1 top-to-bottom, second half fills column 2 —
// achieved by interleaving the two halves since the grid itself fills row-major.
function toTwoColumnOrder(arr) {
  const half = Math.ceil(arr.length / 2);
  const out = [];
  for (let i = 0; i < half; i++) {
    out.push(arr[i]);
    if (arr[i + half]) out.push(arr[i + half]);
  }
  return out;
}

function FactionDropdown({ factions, value, onChange, liveCount, align }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const selected = factions.find(f => f.faction_slug === value);
  const displayCount = (selected && liveCount != null) ? liveCount : selected?.unit_count;
  const label = selected ? `${selected.faction} (${displayCount})` : 'All Factions';
  const isPhone = useIsPhone();
  const [q, setQ] = useState('');
  const colMajorFactions = React.useMemo(() => {
    if (!isPhone) return toTwoColumnOrder(factions);
    const n = q.trim().toLowerCase();
    return n ? factions.filter(f => f.faction.toLowerCase().includes(n)) : factions;
  }, [factions, isPhone, q]);

  useEffect(() => {
    if (!open) return;
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const pick = (slug) => { onChange(slug); setOpen(false); };

  return (
    <div className="faction-dropdown" ref={ref}>
      <button className="faction-dropdown-trigger" onClick={() => setOpen(o => !o)}>
        <span>{label}</span>
        <span className="faction-dropdown-arrow">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className={`faction-dropdown-menu faction-dropdown-menu-2col${align === 'right' ? ' faction-dropdown-menu-right' : ''}`}>
          {isPhone && (
            <div className="fdd-phone-head">
              <input className="filter-input" type="text" placeholder="Find a faction…" value={q} onChange={e => setQ(e.target.value)} />
              <button type="button" onMouseDown={() => setOpen(false)}>Close</button>
            </div>
          )}
          <div className={`faction-dropdown-item faction-dropdown-item-all${value === '' ? ' selected' : ''}`} onMouseDown={() => pick('')}>
            All Factions
          </div>
          {colMajorFactions.map(f => (
            <div
              key={f.faction_slug}
              className={`faction-dropdown-item${value === f.faction_slug ? ' selected' : ''}`}
              onMouseDown={() => pick(f.faction_slug)}
            >
              {f.faction} ({f.unit_count})
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const TEXT_SORT_COLS = new Set(['faction','name','types','keywords','alliance','spearhead']);
function SortIcon({ col, sortBy, sortDir }) {
  if (sortBy !== col) return <span className="sort-icon">↕</span>;
  const asc = sortDir === 'asc';
  const up = TEXT_SORT_COLS.has(col) ? !asc : asc;
  return <span className="sort-icon">{up ? '↑' : '↓'}</span>;
}

function makeAdoTooltip(includeSaveWard, save, ward, type = '') {
  const title = type === 'ranged' ? 'Average Damage Output — Ranged'
              : type === 'melee'  ? 'Average Damage Output — Melee'
              : 'Average Damage Output';
  if (!includeSaveWard) {
    return `${title}\n  Hit and wound rolls only (save/ward not applied). Shows raw offensive potential regardless of target defences. Crit abilities factored in; conditional (Anti-X) ignored.`;
  }
  return `${title}\n  vs ${save}+ save${ward ? `, ${ward}+ ward` : ', no ward'}. Includes hit, wound, save${ward ? ', and ward' : ''} rolls. Crit abilities factored in; conditional (Anti-X) ignored.`;
}

function makeAdoKTooltip(includeSaveWard, save, ward) {
  const context = includeSaveWard
    ? `vs ${save}+ save${ward ? `, ${ward}+ ward` : ', no ward'}`
    : 'hit/wound only (save/ward not applied)';
  return `Average Damage Output Efficiency\n  (ADO-R + ADO-M) ÷ Points × 1000, ${context}. Higher = more damage per point. Sort descending for best-value units.`;
}

// Shared saved-roster pulldown — used for both "My Roster" and "Enemy
// Roster" since a build isn't intrinsically one or the other, just
// whichever slot picks it. Same list, same actions, in both places.
function RosterDropdown({ label, rosters, onLoad, onRename, onDuplicate, onDelete, onStartFromScratch, onSaveCurrent, activeId = null, enemy = false, onClear = null }) {
  const [open, setOpen] = useState(false);
  const [renamingId, setRenamingId] = useState(null);
  const [renameValue, setRenameValue] = useState('');
  const ref = useRef(null);
  const renameInputRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    const handler = e => { if (ref.current && !ref.current.contains(e.target)) { setOpen(false); setRenamingId(null); } };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  // Focusing/selecting explicitly once the input mounts — React's autoFocus
  // doesn't reliably land the select() before the browser settles the cursor.
  // Same reason as ListManager on the Army Builder page.
  useEffect(() => {
    if (renamingId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingId]);

  const startRename = (id, name) => { setRenamingId(id); setRenameValue(name); };
  const commitRename = () => {
    if (renamingId && renameValue.trim()) onRename(renamingId, renameValue.trim());
    setRenamingId(null);
  };

  return (
    <div className={`faction-dropdown ptg-roster-dropdown${enemy ? ' ptg-roster-dropdown-enemy' : ''}${enemy && activeId != null ? ' ptg-roster-dropdown-set' : ''}`} ref={ref}>
      <button className="faction-dropdown-trigger" onClick={() => setOpen(o => !o)}>
        <span>{label}</span>
        <span className="faction-dropdown-arrow">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="faction-dropdown-menu">
          {rosters.length === 0 ? (
            <div className="faction-dropdown-item ptg-roster-empty">No saved rosters yet</div>
          ) : rosters.map(r => (
            <div
              key={r.id}
              className={`faction-dropdown-item ptg-roster-item${activeId != null && String(activeId) === String(r.id) ? ' ptg-roster-item-active' : ''}`}
              onMouseDown={() => { if (renamingId === r.id) return; onLoad(r.id); setOpen(false); }}
              title={renamingId === r.id ? '' : (enemy ? `Make "${r.name}" your enemy and open it` : `Load "${r.name}"`)}
            >
              {renamingId === r.id ? (
                <input
                  ref={renameInputRef}
                  className="ptg-roster-rename-input"
                  value={renameValue}
                  onFocus={e => e.target.select()}
                  onChange={e => setRenameValue(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') commitRename(); if (e.key === 'Escape') setRenamingId(null); }}
                  onBlur={commitRename}
                  onMouseDown={e => e.stopPropagation()}
                  onClick={e => e.stopPropagation()}
                />
              ) : (
                <span className="ptg-roster-item-name">{r.name}{r.faction_name ? ` — ${r.faction_name}` : ''}</span>
              )}
              <span className="ptg-roster-item-icons">
                {/* Same thing clicking the name does — the row is clickable,
                    but with the icon buttons sitting next to it that isn't
                    obvious, so the way in gets an icon of its own. */}
                <button
                  className="ptg-roster-icon-btn"
                  title={enemy ? `Edit "${r.name}" as your enemy` : `Edit "${r.name}" in the wizard`}
                  onMouseDown={e => { e.stopPropagation(); onLoad(r.id); setOpen(false); }}
                >✎</button>
                {/* Rename is also available by clicking the roster's name in
                    the wizard banner; this renames without opening it. ✎ is
                    already "open" here, so the name button gets its own mark. */}
                <button
                  className="ptg-roster-icon-btn"
                  title="Rename this roster"
                  // preventDefault as well as stopPropagation: without it the
                  // button takes focus on mouse-up, which blurs the input that
                  // just mounted and commits the rename before you can type.
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault(); startRename(r.id, r.name); }}
                >Aa</button>
                <button
                  className="ptg-roster-icon-btn"
                  title="Duplicate this roster"
                  onMouseDown={e => { e.stopPropagation(); onDuplicate(r.id); }}
                >⧉</button>
                <button
                  className="ptg-roster-icon-btn ptg-roster-icon-btn-danger"
                  title="Delete this roster"
                  onMouseDown={e => { e.stopPropagation(); onDelete(r.id); }}
                >✕</button>
              </span>
            </div>
          ))}
          {onSaveCurrent && <div className="faction-dropdown-item ptg-roster-action" onMouseDown={() => { setOpen(false); onSaveCurrent(); }}>{enemy ? '+ Save Enemy as a Copy' : '+ Save Current Roster'}</div>}
          <div className="faction-dropdown-item ptg-roster-action ptg-roster-action-reset" onMouseDown={() => { setOpen(false); onStartFromScratch(); }}>{enemy ? 'New Enemy from Scratch' : 'Start from Scratch'}</div>
          {onClear && <div className="faction-dropdown-item ptg-roster-action ptg-roster-action-reset" onMouseDown={() => { setOpen(false); onClear(); }}>Clear Enemy</div>}
        </div>
      )}
    </div>
  );
}

export default function PathToGloryPage({ headerCollapsed }) {
  const { presumedSave, presumedWard, roundingMode, includeSaveWardInADO } = useSettings();
  const { logout } = useAuth();
  const [ptgView, setPtgView] = useState('recruit'); // 'recruit' | 'battle' — stub for now, no behavior wired yet
  const [showRecruitWizard, setShowRecruitWizard] = useState(false);
  const RECRUIT_WIZARD_KEY = 'aos-ptg-recruit-wizard';

  // In-app confirm/prompt/alert — titled "AoS Warscrolls" instead of the
  // browser's "<origin> says". Render {dialog} once, near the other modals.
  const { confirm, prompt, alert, dialog } = useAppDialog();

  // ── Saved Path to Glory rosters (shared list for both My/Enemy Roster dropdowns) ──
  const [ptgRosters, setPtgRosters] = useState([]);
  // Bumping this remounts <PathToGloryWizard>, forcing it to re-read localStorage
  // from scratch — used both for "Start from Scratch" and for loading a saved roster.
  const [wizardResetKey, setWizardResetKey] = useState(0);
  const fetchPtgRosters = () => axios.get('/api/ptg-rosters').then(res => {
    setPtgRosters(res.data);
    // The server's is_enemy flag is the source of truth for which roster is
    // the enemy (so it follows you between devices); keep the local label in step.
    const srv = res.data.find(r => r.is_enemy);
    setEnemyRoster(prev => {
      const next = srv ? { id: srv.id, name: srv.name, faction_slug: srv.faction_slug } : null;
      if (JSON.stringify(prev) === JSON.stringify(next)) return prev;
      try { next ? localStorage.setItem('aos-ptg-enemy-roster', JSON.stringify(next)) : localStorage.removeItem('aos-ptg-enemy-roster'); } catch {}
      return next;
    });
    return res.data;
  }).catch(() => {});
  useEffect(() => { fetchPtgRosters(); }, []);

  // ── Autosave: your own roster ──
  // The Recruit wizard is always tied to a saved roster (CURRENT_ROSTER_KEY)
  // and every change is written back to it (debounced), so nothing lives
  // only in this browser. A fresh wizard creates its roster on the first
  // real change (a campaign, faction, warlord or army name picked). There
  // is no "Save Current Roster" any more (dj 2026-11-16).
  const CURRENT_ROSTER_KEY = 'aos-ptg-current-roster';
  const [currentRosterId, setCurrentRosterIdState] = useState(() => {
    try { return JSON.parse(localStorage.getItem(CURRENT_ROSTER_KEY)); } catch { return null; }
  });
  const currentRosterRef = useRef(currentRosterId);
  const setCurrentRoster = (id) => {
    currentRosterRef.current = id;
    setCurrentRosterIdState(id);
    try { id != null ? localStorage.setItem(CURRENT_ROSTER_KEY, JSON.stringify(id)) : localStorage.removeItem(CURRENT_ROSTER_KEY); } catch {}
  };
  const lastOwnSaved = useRef(null);
  const ownSaveTimer = useRef(null);
  const ownPendingSnap = useRef(null); // queued by the debounce, not sent yet
  // Saves run one at a time, so a change made while the roster is still
  // being created is PUT to it afterwards instead of creating a second one.
  const ownSaveChain = useRef(Promise.resolve());
  const saveOwnSnapshot = async (snap) => {
    const json = JSON.stringify(snap);
    if (json === lastOwnSaved.current) return;
    const slug = rosterFactionSlug(snap);
    const factionObj = factions.find(f => f.faction_slug === slug);
    const fields = { faction_slug: slug, faction_name: factionObj ? factionObj.faction : null, data: snap };
    if (currentRosterRef.current != null) {
      try {
        await axios.put(`/api/ptg-rosters/${currentRosterRef.current}`, fields);
        lastOwnSaved.current = json;
        fetchPtgRosters();
        return;
      } catch (err) {
        if (err.response?.status !== 404) return; // offline etc. — the next change retries
        setCurrentRoster(null); // deleted elsewhere — save it as a new roster
      }
    }
    try {
      const { data: res } = await axios.post('/api/ptg-rosters', { name: snap.armyName || snap.warlordName || 'My Roster', ...fields });
      setCurrentRoster(res.id);
      lastOwnSaved.current = json;
      fetchPtgRosters();
    } catch { /* retried on the next change */ }
  };
  const handleOwnSnapshot = (snap) => {
    if (currentRosterRef.current == null && !snap.campaign && !snap.selectedFaction && !snap.warlordName && !snap.armyName) return;
    if (JSON.stringify(snap) === lastOwnSaved.current) return;
    if (ownSaveTimer.current) clearTimeout(ownSaveTimer.current);
    ownPendingSnap.current = snap;
    ownSaveTimer.current = setTimeout(() => {
      ownPendingSnap.current = null;
      ownSaveChain.current = ownSaveChain.current.then(() => saveOwnSnapshot(snap));
    }, 800);
  };
  useEffect(() => () => { if (ownSaveTimer.current) clearTimeout(ownSaveTimer.current); }, []);

  const handleLoadRoster = async (id) => {
    try {
      const res = await axios.get(`/api/ptg-rosters/${id}`);
      if (ownSaveTimer.current) clearTimeout(ownSaveTimer.current);
      ownPendingSnap.current = null;
      localStorage.setItem(RECRUIT_WIZARD_KEY, JSON.stringify(res.data.data));
      setCurrentRoster(res.data.id ?? id);
      lastOwnSaved.current = JSON.stringify(res.data.data);
      setWizardResetKey(k => k + 1);
      setShowEnemyWizard(false);
      setPtgView('recruit');
      setShowRecruitWizard(true);
    } catch { /* roster fetch failed — leave current wizard state untouched */ }
  };
  // Prompts for the copy's name the same way "Save a Copy" does, so a
  // duplicate arrives already named rather than as "<original> (Copy)"
  // waiting to be renamed.
  const handleDuplicateRoster = async (id) => {
    const existing = ptgRosters.find(r => String(r.id) === String(id));
    const name = await prompt('Name the copy:', `${existing?.name || 'Roster'} (Copy)`);
    if (name === null) return;
    try {
      await axios.post(`/api/ptg-rosters/${id}/duplicate`, { name: name.trim() });
      fetchPtgRosters();
    } catch { /* ignore */ }
  };
  const handleRenameRoster = async (id, name) => {
    const existing = ptgRosters.find(r => String(r.id) === String(id));
    if (!name || name === existing?.name) return;
    // Optimistic — the dropdown's label updates as you leave the input
    // rather than a round-trip later; fetchPtgRosters() then reconciles
    // (and re-syncs the Enemy Roster label if this was the enemy).
    setPtgRosters(prev => prev.map(r => (String(r.id) === String(id) ? { ...r, name } : r)));
    setEnemyRoster(prev => (prev && String(prev.id) === String(id) ? { ...prev, name } : prev));
    try {
      await axios.put(`/api/ptg-rosters/${id}`, { name });
    } catch { /* ignore */ }
    fetchPtgRosters();
  };
  const handleDeleteRoster = async (id) => {
    if (!await confirm('Delete this saved roster? This cannot be undone.', { confirmLabel: 'Delete', danger: true })) return;
    try {
      await axios.delete(`/api/ptg-rosters/${id}`);
      if (currentRosterRef.current != null && String(currentRosterRef.current) === String(id)) {
        // The roster open in Recruit Your Forces is gone — clear the wizard
        // too, or its next autosave would bring it straight back.
        if (ownSaveTimer.current) clearTimeout(ownSaveTimer.current);
        ownPendingSnap.current = null;
        setCurrentRoster(null);
        lastOwnSaved.current = null;
        localStorage.removeItem(RECRUIT_WIZARD_KEY);
        setWizardResetKey(k => k + 1);
      }
      fetchPtgRosters();
      if (enemyRoster && String(enemyRoster.id) === String(id)) handleClearEnemy();
    } catch { /* ignore */ }
  };

  // ── Enemy Roster ──
  // The enemy's build lives in its own wizard slot (ENEMY_WIZARD_KEY), so
  // loading, viewing or editing it never touches your own roster. The slot is
  // tied to one saved roster (enemyRoster.id): edits made in the enemy wizard
  // autosave back to that roster. "Face Thy Enemies" opens it; its faction
  // also becomes the page's Enemy Faction filter (which drives the E-side
  // sort and the split warscroll view).
  const ENEMY_ROSTER_KEY = 'aos-ptg-enemy-roster';
  const ENEMY_WIZARD_KEY = 'aos-ptg-enemy-wizard';
  const [enemyRoster, setEnemyRoster] = useState(() => {
    try { return JSON.parse(localStorage.getItem(ENEMY_ROSTER_KEY)) || null; } catch { return null; }
  });
  const setEnemyRosterPersist = (r, { sync = true } = {}) => {
    const done = sync ? axios.put('/api/ptg-enemy', { id: r ? r.id : null }).catch(() => {}) : Promise.resolve();
    setEnemyRoster(r);
    try { r ? localStorage.setItem(ENEMY_ROSTER_KEY, JSON.stringify(r)) : localStorage.removeItem(ENEMY_ROSTER_KEY); } catch {}
    if (!r) { try { localStorage.removeItem(ENEMY_WIZARD_KEY); } catch {} }
    return done;
  };
  const [showEnemyWizard, setShowEnemyWizard] = useState(false);
  const [enemyWizardKey, setEnemyWizardKey] = useState(0);
  const rosterFactionSlug = (d) => (d && (d.faction || d.selectedFaction)) || null;

  const openEnemyWizard = () => {
    setShowRecruitWizard(false);
    setPtgView('battle');
    setShowEnemyWizard(true);
  };
  // overrides: fields laid over the roster's saved wizard state before the
  // wizard mounts — used by share links to open on the sender's sheet/mode.
  const loadEnemyRoster = async (id, { open = true, overrides = null } = {}) => {
    try {
      const { data: r } = await axios.get(`/api/ptg-rosters/${id}`);
      localStorage.setItem(ENEMY_WIZARD_KEY, JSON.stringify(overrides ? { ...r.data, ...overrides } : r.data));
      lastEnemySaved.current = JSON.stringify(r.data);
      const slug = r.faction_slug || rosterFactionSlug(r.data);
      await setEnemyRosterPersist({ id: r.id, name: r.name, faction_slug: slug });
      if (slug) { setEnemyFaction(slug); setPage(1); }
      setEnemyWizardKey(k => k + 1);
      if (open) openEnemyWizard();
      return r;
    } catch {
      setShareMsg({ text: 'Could not load that roster.' });
      return null;
    }
  };

  // Autosave enemy-wizard edits back to its saved roster (debounced). The
  // wizard reports a snapshot on mount too; identical snapshots are skipped.
  const lastEnemySaved = useRef((() => { try { return localStorage.getItem(ENEMY_WIZARD_KEY); } catch { return null; } })());
  const enemySaveTimer = useRef(null);
  const enemyPendingSave = useRef(null); // queued by the debounce, not sent yet
  const handleEnemySnapshot = (snap) => {
    if (!enemyRoster) return;
    const json = JSON.stringify(snap);
    if (json === lastEnemySaved.current) return;
    if (enemySaveTimer.current) clearTimeout(enemySaveTimer.current);
    const target = enemyRoster;
    const save = () => {
      enemyPendingSave.current = null;
      const slug = rosterFactionSlug(snap) || target.faction_slug || null;
      const factionObj = factions.find(f => f.faction_slug === slug);
      // No `name` in the body: the PUT is a partial update, and a snapshot
      // queued before a rename would otherwise write the old name back.
      return axios.put(`/api/ptg-rosters/${target.id}`, {
        faction_slug: slug, faction_name: factionObj ? factionObj.faction : null, data: snap,
      }).then(() => { lastEnemySaved.current = json; fetchPtgRosters(); })
        .catch(() => {});
    };
    enemyPendingSave.current = save;
    enemySaveTimer.current = setTimeout(save, 800);
  };
  useEffect(() => () => { if (enemySaveTimer.current) clearTimeout(enemySaveTimer.current); }, []);

  // Both armies side by side: hands your current roster and the enemy's to
  // Battle Buddy, which opens on their warscrolls. (Editing the enemy's build
  // is under the Enemy Roster dropdown.)
  const navigate = useNavigate();
  const handleFaceThyEnemies = async () => {
    if (enemyRoster) {
      // Send any edit still waiting on the autosave debounce first.
      if (ownPendingSnap.current) {
        clearTimeout(ownSaveTimer.current);
        const snap = ownPendingSnap.current;
        ownPendingSnap.current = null;
        ownSaveChain.current = ownSaveChain.current.then(() => saveOwnSnapshot(snap));
      }
      if (enemyPendingSave.current) { clearTimeout(enemySaveTimer.current); await enemyPendingSave.current(); }
      await ownSaveChain.current;
      // The open roster is remembered per browser; on a new device fall back
      // to your only other roster, else Battle Buddy asks you to pick.
      const isEnemy = id => String(id) === String(enemyRoster.id);
      let own = currentRosterRef.current;
      if (own == null || isEnemy(own)) {
        const others = ptgRosters.filter(r => !isEnemy(r.id));
        own = others.length === 1 ? others[0].id : null;
      }
      navigate(`/battle-buddy?${own != null ? `ptg=${own}&` : ''}enemy=${enemyRoster.id}`);
      return;
    }
    setPtgView('battle');
    setShareMsg({ text: 'No enemy yet — pick one from Enemy Roster, start one from scratch there, or open a share link from your opponent.' });
  };
  const handleEnemyStartFromScratch = async () => {
    const name = await prompt('Name the enemy roster:', 'Enemy Roster');
    if (!name) return;
    try {
      const { data: res } = await axios.post('/api/ptg-rosters', { name, faction_slug: null, faction_name: null, data: {} });
      await fetchPtgRosters();
      await loadEnemyRoster(res.id);
    } catch { setShareMsg({ text: 'Could not create the enemy roster.' }); }
  };
  // "+ Save Current Roster" from the Enemy side = save a copy of the enemy
  // as a new roster (the enemy itself already autosaves).
  const handleEnemySaveCopy = async () => {
    let data = null; try { data = JSON.parse(localStorage.getItem(ENEMY_WIZARD_KEY)); } catch {}
    if (!enemyRoster || !data) { setShareMsg({ text: 'No enemy roster loaded yet.' }); return; }
    const name = await prompt('Save a copy of the enemy roster as:', `${enemyRoster.name} (Copy)`);
    if (!name) return;
    const slug = rosterFactionSlug(data) || enemyRoster.faction_slug || null;
    const factionObj = factions.find(f => f.faction_slug === slug);
    try {
      await axios.post('/api/ptg-rosters', { name, faction_slug: slug, faction_name: factionObj ? factionObj.faction : null, data });
      fetchPtgRosters();
    } catch {}
  };
  const handleClearEnemy = () => {
    setEnemyRosterPersist(null);
    setShowEnemyWizard(false);
    setEnemyFaction('');
  };
  const [shareMsg, setShareMsg] = useState(null);

  // Opening /path-to-glory?share=TOKEN saves the sender's roster into this
  // account ("Enemy: <name> (<sender>)") and loads it straight into the
  // Enemy Roster slot — your own wizard is left alone.
  const shareHandled = useRef(false);
  useEffect(() => {
    if (shareHandled.current) return;
    const token = getShareParam();
    if (!token) return;
    shareHandled.current = true;
    (async () => {
      try {
        const { data: res } = await axios.post(`/api/share/${encodeURIComponent(token)}/open`);
        // Same view as the sender: ?view=page = they shared from the unit
        // list (don't pop the wizard); ?view=wizard&doc=…&mode=… = open the
        // wizard on that sheet (warlord / army / …) in Image or Replica.
        // Older links with no view open the wizard as before.
        const view = getShareView();
        clearShareParam();
        if (res.kind !== 'ptg') { setShareMsg({ text: 'That link is for an Army Builder list — open it on the Army Builder page.' }); return; }
        await fetchPtgRosters();
        const overrides = {};
        if (view.doc && ['warlord', 'roster', 'oob', 'army'].includes(view.doc)) overrides.activeDoc = view.doc;
        if (view.view === 'wizard' && !view.doc) overrides.activeDoc = null;
        if (view.mode === 'image' || view.mode === 'replica') overrides.presentMode = view.mode;
        const r = await loadEnemyRoster(res.id, { open: view.view !== 'page', overrides: Object.keys(overrides).length ? overrides : null });
        if (r) setShareMsg({ text: res.created
          ? `Loaded ${res.sender}'s roster as your enemy: "${res.name}"`
          : res.refreshed ? `Updated your enemy "${res.name}" to ${res.sender}'s latest version`
          : `Opened your enemy roster "${res.name}"` });
      } catch (err) {
        clearShareParam();
        setShareMsg({ text: err.response?.data?.error || 'Could not open that shared roster.' });
      }
    })();
  }, []); // eslint-disable-line

  // Shares your own roster (the Recruit wizard), or — when the enemy wizard
  // is open — the enemy roster you're looking at.
  const handleShareRoster = async (view = { view: 'page' }, mode = readShareMode()) => {
    const sharingEnemy = showEnemyWizard && enemyRoster;
    const raw = localStorage.getItem(sharingEnemy ? ENEMY_WIZARD_KEY : RECRUIT_WIZARD_KEY);
    let data = null; try { data = JSON.parse(raw); } catch {}
    if (!data) { setShareMsg({ text: 'Nothing to share yet — open Recruit Your Forces first.' }); return; }
    const name = sharingEnemy ? enemyRoster.name : (data.armyName || data.warlordName || 'Path to Glory Roster');
    const factionSlug = data.faction || data.selectedFaction || null;
    const factionObj = factions.find(f => f.faction_slug === factionSlug);
    try {
      const { url, copied } = await createAndCopyShareLink({
        kind: 'ptg', source_key: name, name,
        faction_slug: factionSlug, faction_name: factionObj ? factionObj.faction : null, data,
      }, view, mode);
      const sent = mode === 'preview'
        ? 'Preview link copied — anyone with it can view these sheets, no account needed.'
        : 'Share link copied — send it to your opponent. It opens this roster as their enemy.';
      setShareMsg(copied ? { text: sent } : { text: "Couldn't reach the clipboard — copy this link:", url });
    } catch (err) {
      setShareMsg({ text: err.response?.data?.error || 'Sharing failed — try again.' });
    }
  };
  const handleStartFromScratch = async () => {
    if (!await confirm('Start a new roster from scratch? Your current one stays saved in My Roster.', { confirmLabel: 'Start new' })) return;
    if (ownSaveTimer.current) clearTimeout(ownSaveTimer.current);
    ownPendingSnap.current = null;
    await ownSaveChain.current;
    setCurrentRoster(null);
    lastOwnSaved.current = null;
    localStorage.removeItem(RECRUIT_WIZARD_KEY);
    setWizardResetKey(k => k + 1);
    setShowEnemyWizard(false);
    setPtgView('recruit');
    setShowRecruitWizard(true);
  };
  // ── Import List ───────────────────────────────────────────────────────
  // Reads a New Recruit export and fills in as much of the wizard as the
  // list actually states: campaign, faction, formation, points limit,
  // starting units (Grand Alliance allies included), Order of Battle rows,
  // regiments, and — for an "Anvil of Apotheosis:" hero — its destiny
  // point tier, archetype, origin/flaw, upgrades and Path rank abilities.
  // Saved as a new roster rather than overwriting whatever is open, then
  // opened in the wizard.
  // Which roster slot an in-progress import lands in: 'own' opens it in the
  // Recruit wizard, 'enemy' saves it and makes it your Enemy Roster. null
  // while the dialog is closed.
  const [importTarget, setImportTarget] = useState(null);
  const handleImportList = async (text) => {
    const parsed = parseArmyList(text);

    // Allies from elsewhere in the Grand Alliance are legal in Path to
    // Glory, so units are matched against the whole alliance, not just the
    // named faction.
    const factionObj = factions.find(f =>
      f.faction.toLowerCase() === (parsed.faction || '').toLowerCase()
      || f.faction_slug === (parsed.faction || '').toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    const alliance = factionObj?.grand_alliance;
    const pool = alliance ? factions.filter(f => f.grand_alliance === alliance).map(f => f.faction_slug) : [];
    let warscrolls = [];
    for (const slug of pool) {
      try {
        const { data } = await axios.get('/api/warscrolls', { params: { faction: slug, pageSize: 9999 } });
        warscrolls = warscrolls.concat(data.data || []);
      } catch { /* a faction we can't fetch just can't contribute matches */ }
    }

    const resolved = resolveArmyList(parsed, factions, warscrolls);

    let apotheosisSteps = [];
    if (resolved.factionSlug) {
      try {
        const { data } = await axios.get(`/api/apotheosis/${resolved.factionSlug}`);
        apotheosisSteps = data.steps || [];
      } catch { /* unsourced faction — the Anvil picks stay as notes */ }
    }
    let factionRules = {};
    if (resolved.factionSlug) {
      try { factionRules = (await axios.get(`/api/faction-rules/${resolved.factionSlug}`)).data || {}; } catch { /* enhancements stay unplaced */ }
    }
    const paths = Object.values(BATTLEPACKS).flatMap(b => b.paths || []);

    const { state, report } = buildWizardState(parsed, resolved, { factions, apotheosisSteps, paths, factionRules });

    const name = parsed.listName || 'Imported List';
    const { data: created } = await axios.post('/api/ptg-rosters', {
      name,
      faction_slug: resolved.factionSlug,
      faction_name: factionObj ? factionObj.faction : null,
      data: state,
    });
    await fetchPtgRosters();
    if (importTarget === 'enemy') {
      // loadEnemyRoster does the rest: enemy wizard slot, Enemy Faction
      // filter, the server-side is_enemy flag, and opening the wizard on it.
      await loadEnemyRoster(created.id);
      return { ...report, filled: [`Saved as roster "${name}" (#${created.id}) and set as your enemy`, ...report.filled] };
    }
    if (ownSaveTimer.current) clearTimeout(ownSaveTimer.current);
    ownPendingSnap.current = null;
    localStorage.setItem(RECRUIT_WIZARD_KEY, JSON.stringify(state));
    setCurrentRoster(created.id);
    lastOwnSaved.current = JSON.stringify(state);
    setWizardResetKey(k => k + 1);
    setShowEnemyWizard(false);
    setPtgView('recruit');
    setShowRecruitWizard(true);
    return { ...report, filled: [`Saved as roster "${name}" (#${created.id})`, ...report.filled] };
  };

  const [data, setData]           = useState(null);
  const [factions, setFactions]   = useState([]);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState('');
  const [imgExistIds, setImgExistIds] = useState(null); // Set of unit ids with a resolvable image, for the lightbox's skip-nav

  // ── Persisted filter state ───────────────────────────────────────────────
  const FILTER_KEY = 'aos-ptg-filters';
  const saved = (() => { try { return JSON.parse(localStorage.getItem(FILTER_KEY)) || {}; } catch { return {}; } })();

  const [search, setSearch]             = useState(saved.search       ?? '');
  const [faction, setFaction]           = useState(saved.faction      ?? '');
  const [enemyFaction, setEnemyFaction] = useState(saved.enemyFaction ?? '');
  const [alliance, setAlliance]         = useState(saved.alliance     ?? '');
  const [isHero, setIsHero]             = useState(saved.isHero       ?? false);
  const [isMonster, setIsMonster]       = useState(saved.isMonster    ?? false);
  const [isInfantry, setIsInfantry]     = useState(saved.isInfantry   ?? false);
  const [isCavalry, setIsCavalry]       = useState(saved.isCavalry    ?? false);
  const [isBeast, setIsBeast]           = useState(saved.isBeast       ?? false);
  const [isWarMachine, setIsWarMachine] = useState(saved.isWarMachine ?? false);
  const [isTerrain, setIsTerrain]       = useState(saved.isTerrain    ?? false);
  const [isManifestation, setIsManifestation] = useState(saved.isManifestation ?? false);
  const [hideLegends, setHideLegends]                 = useState(saved.hideLegends           ?? true);
  const [hideOtherFactions, setHideOtherFactions]     = useState(saved.hideOtherFactions     ?? false);
  // Scourge of Ghyran / Aqshy units are matched-play only — Path to Glory
  // never shows them (dj 2026-11-14), so this is always on and has no toggle.
  const hideScourgeOfGhyran = true;
  const [hideRoR, setHideRoR]                         = useState(saved.hideRoR               ?? false);
  const [showFriendly, setShowFriendly] = useState(saved.showFriendly ?? false);
  const [showEnemy, setShowEnemy]       = useState(saved.showEnemy    ?? false);
  const [sortBy, setSortBy]             = useState(saved.sortBy       ?? 'faction');
  const [sortDir, setSortDir]           = useState(saved.sortDir      ?? 'asc');

  // Persist filters to localStorage whenever they change
  useEffect(() => {
    localStorage.setItem(FILTER_KEY, JSON.stringify({
      search, faction, enemyFaction, alliance,
      isHero, isMonster, isInfantry, isCavalry, isBeast, isWarMachine, isTerrain, isManifestation,
      hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR, showFriendly, showEnemy, sortBy, sortDir,
    }));
  }, [search, faction, enemyFaction, alliance, isHero, isMonster, isInfantry, isCavalry,
      isBeast, isWarMachine, isTerrain, isManifestation, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR, showFriendly, showEnemy, sortBy, sortDir]);

  // Per-faction filtered counts when hideOtherFactions is active
  const [filteredCounts, setFilteredCounts] = useState({});
  useEffect(() => {
    if (!hideOtherFactions) { setFilteredCounts({}); return; }
    const slugs = [faction, enemyFaction].filter(Boolean);
    if (slugs.length === 0) { setFilteredCounts({}); return; }
    Promise.all(
      slugs.map(slug =>
        axios.get('/api/warscrolls', { params: { faction: slug, hideOtherFactions: '1', pageSize: 1, page: 1, ...(hideLegends ? { isLegends: '0' } : {}), ...(hideScourgeOfGhyran ? { hideScourgeOfGhyran: '1' } : {}) } })
          .then(r => [slug, r.data.total])
          .catch(() => [slug, null])
      )
    ).then(entries => setFilteredCounts(Object.fromEntries(entries)));
  }, [hideOtherFactions, faction, enemyFaction, hideLegends, hideScourgeOfGhyran]);

  // User unit flags: { [warscrollId]: { is_friendly, is_enemy } }
  const [userUnits, setUserUnits] = useState({});

  const [expandedIds, setExpandedIds] = useState(new Set());
  const [fullExpandedIds, setFullExpandedIds] = useState(new Set());
  const [detailUnit, setDetailUnit] = useState(null);
  const [lightboxUnit, setLightboxUnit] = useState(null);
  const [thumbHover, setThumbHover] = useState(null); // { id, x, y }
  const tableWrapperRef = useRef(null);
  const scrollAnchorRef = useRef(null);

  const [page, setPage] = useState(1);
  const PAGE_SIZE = 9999;
  const pendingNavUnitId = useRef(null); // id to restore on next data load, or 'first'
  const savedFriendlyUnitId = useRef(null);
  const savedEnemyUnitId = useRef(null);

  // Debounced search
  const [searchInput, setSearchInput] = useState(saved.search ?? '');
  useEffect(() => {
    const t = setTimeout(() => { setSearch(searchInput); setPage(1); }, 350);
    return () => clearTimeout(t);
  }, [searchInput]);

  const fetchFactions = useCallback(async () => {
    try {
      const res = await axios.get('/api/factions');
      setFactions(res.data);
    } catch {}
  }, []);

  // Stable booleans derived from userUnits — used in fetchData deps (avoids object ref churn)
  const hasFriendlyMarks = Object.values(userUnits).some(u => u.is_friendly);
  const hasEnemyMarks    = Object.values(userUnits).some(u => u.is_enemy);

  // Split-view data: an override, independent of the Friendly/Enemy checkbox
  // filters and the main table's current search/pagination. Each side uses
  // its flagged units (fetched by id, full data) if any exist anywhere,
  // else falls back to every unit of that side's selected Faction/Enemy
  // Faction dropdown — so split view always has something to show as long
  // as either flags or a faction pick exist for that side.
  const friendlyIds = React.useMemo(
    () => Object.entries(userUnits).filter(([, u]) => u.is_friendly).map(([id]) => id),
    [userUnits]
  );
  const enemyIds = React.useMemo(
    () => Object.entries(userUnits).filter(([, u]) => u.is_enemy).map(([id]) => id),
    [userUnits]
  );
  const [friendlyFlaggedFull, setFriendlyFlaggedFull] = useState([]);
  const [enemyFlaggedFull, setEnemyFlaggedFull] = useState([]);
  const [friendlyFactionFallback, setFriendlyFactionFallback] = useState([]);
  const [enemyFactionFallback, setEnemyFactionFallback] = useState([]);

  useEffect(() => {
    if (friendlyIds.length === 0) { setFriendlyFlaggedFull([]); return; }
    let cancelled = false;
    axios.get('/api/warscrolls', { params: { ids: friendlyIds.join(','), pageSize: 300, sortBy: 'faction', hideScourgeOfGhyran: '1' } })
      .then(res => { if (!cancelled) setFriendlyFlaggedFull(res.data.data ?? []); })
      .catch(() => { if (!cancelled) setFriendlyFlaggedFull([]); });
    return () => { cancelled = true; };
  }, [friendlyIds]);

  useEffect(() => {
    if (enemyIds.length === 0) { setEnemyFlaggedFull([]); return; }
    let cancelled = false;
    axios.get('/api/warscrolls', { params: { ids: enemyIds.join(','), pageSize: 300, sortBy: 'faction', hideScourgeOfGhyran: '1' } })
      .then(res => { if (!cancelled) setEnemyFlaggedFull(res.data.data ?? []); })
      .catch(() => { if (!cancelled) setEnemyFlaggedFull([]); });
    return () => { cancelled = true; };
  }, [enemyIds]);

  useEffect(() => {
    if (friendlyIds.length > 0 || !faction) { setFriendlyFactionFallback([]); return; }
    let cancelled = false;
    axios.get('/api/warscrolls', { params: { faction, pageSize: 300, sortBy: 'faction', hideScourgeOfGhyran: '1' } })
      .then(res => { if (!cancelled) setFriendlyFactionFallback(res.data.data ?? []); })
      .catch(() => { if (!cancelled) setFriendlyFactionFallback([]); });
    return () => { cancelled = true; };
  }, [friendlyIds, faction]);

  useEffect(() => {
    if (enemyIds.length > 0 || !enemyFaction) { setEnemyFactionFallback([]); return; }
    let cancelled = false;
    axios.get('/api/warscrolls', { params: { faction: enemyFaction, pageSize: 300, sortBy: 'faction', hideScourgeOfGhyran: '1' } })
      .then(res => { if (!cancelled) setEnemyFactionFallback(res.data.data ?? []); })
      .catch(() => { if (!cancelled) setEnemyFactionFallback([]); });
    return () => { cancelled = true; };
  }, [enemyIds, enemyFaction]);

  const splitFriendlyNavList = friendlyIds.length > 0 ? friendlyFlaggedFull : friendlyFactionFallback;
  const splitEnemyNavList    = enemyIds.length > 0    ? enemyFlaggedFull    : enemyFactionFallback;

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {

      // "byFaction" = filter on but no marks → show the whole faction from the dropdown
      const friendlyByFaction = showFriendly && !hasFriendlyMarks;
      const enemyByFaction    = showEnemy    && !hasEnemyMarks;

      // Control which faction slugs reach the backend
      // If only one side is a faction-filter, suppress the other so it doesn't bleed through
      let qFaction      = faction;
      let qEnemyFaction = enemyFaction;
      if (friendlyByFaction && !enemyByFaction && !showEnemy) qEnemyFaction = '';
      if (enemyByFaction    && !friendlyByFaction && !showFriendly) qFaction = '';

      const params = {
        search,
        faction: qFaction,
        enemyFaction: qEnemyFaction,
        alliance,
        sortBy: ['ado_ranged','ado_melee','ado_pct'].includes(sortBy) ? 'faction' : sortBy, sortDir, page,
        pageSize: PAGE_SIZE,
        ...(triParam(isHero)          ? { isHero:          triParam(isHero)          } : {}),
        ...(triParam(isMonster)       ? { isMonster:       triParam(isMonster)       } : {}),
        ...(triParam(isInfantry)      ? { isInfantry:      triParam(isInfantry)      } : {}),
        ...(triParam(isCavalry)       ? { isCavalry:       triParam(isCavalry)       } : {}),
        ...(triParam(isBeast)         ? { isBeast:         triParam(isBeast)         } : {}),
        ...(triParam(isWarMachine)    ? { isWarMachine:    triParam(isWarMachine)    } : {}),
        ...(triParam(isTerrain)       ? { isTerrain:       triParam(isTerrain)       } : {}),
        ...(triParam(isManifestation) ? { isManifestation: triParam(isManifestation) } : {}),
        ...(hideLegends          ? { isLegends: '0' }             : {}),
        ...(hideOtherFactions    ? { hideOtherFactions: '1' }    : {}),
        ...(hideScourgeOfGhyran  ? { hideScourgeOfGhyran: '1' }  : {}),
        ...(hideRoR              ? { hideRoR: '1' }               : {}),
        // Only send mark-based filters to backend when marks actually exist
        ...(showFriendly && hasFriendlyMarks ? { showFriendly: '1' } : {}),
        ...(showEnemy    && hasEnemyMarks    ? { showEnemy: '1' }    : {}),
      };
      const res = await axios.get('/api/warscrolls', { params });
      setData(res.data);
    } catch (err) {
      if (err.response?.status === 401) {
        setError('Session expired. Please sign out and log back in.');
      } else {
        setError('Failed to load warscrolls. Is the backend running?');
      }
    } finally {
      setLoading(false);
    }
  }, [search, faction, enemyFaction, alliance, sortBy, sortDir, page, isHero, isMonster, isInfantry, isCavalry, isBeast, isWarMachine, isTerrain, isManifestation, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR, showFriendly, showEnemy, hasFriendlyMarks, hasEnemyMarks]);

  // Load user's friendly/enemy flags once on mount
  useEffect(() => {
    axios.get('/api/user-units').then(res => {
      const map = {};
      res.data.forEach(r => { map[r.warscroll_id] = { is_friendly: r.is_friendly, is_enemy: r.is_enemy }; });
      setUserUnits(map);
    }).catch(() => {});
  }, []);

  // Bulk-check which units in the current result set have a resolvable image,
  // so the image lightbox can skip units with no image (and duplicate images
  // like cross-faction units such as Kragnos) while paging with the arrows.
  useEffect(() => {
    if (!data?.data?.length) return;
    setImgExistIds(null);
    axios.post('/api/unit-images-exist', { ids: data.data.map(r => r.id) })
      .then(res => setImgExistIds(new Set(res.data.ids)))
      .catch(() => setImgExistIds(null));
  }, [data]);

  // Units the lightbox may land on: has a resolvable image, and is the first
  // occurrence of its image slug in the current list (skips repeated cross-faction
  // units like Kragnos — deduped by image identity, not raw name-string equality,
  // since faction entries can have slightly different name text but the same image).
  const lightboxPlayableIds = React.useMemo(() => {
    const rows = data?.data ?? [];
    const seenSlugs = new Set();
    const ids = new Set();
    for (const r of rows) {
      const slug = nameSlug(r.name);
      if (seenSlugs.has(slug)) continue;
      seenSlugs.add(slug);
      if (imgExistIds && !imgExistIds.has(r.id)) continue;
      ids.add(r.id);
    }
    return ids;
  }, [data, imgExistIds]);

  const toggleFlag = useCallback(async (warscrollId, flag) => {
    const current = userUnits[warscrollId] || { is_friendly: 0, is_enemy: 0 };
    const updated = { ...current, [flag]: current[flag] ? 0 : 1 };
    setUserUnits(prev => ({ ...prev, [warscrollId]: updated }));
    try {
      await axios.post(`/api/user-units/${warscrollId}`, updated);
    } catch {
      setUserUnits(prev => ({ ...prev, [warscrollId]: current }));
    }
  }, [userUnits]);

  // Right-click on the Friendly/Enemy filter checkbox: clear all marks in that column
  const clearFlagColumn = useCallback(async (flag) => {
    const prev = userUnits;
    setUserUnits(u => {
      const next = {};
      for (const [id, v] of Object.entries(u)) next[id] = { ...v, [flag]: 0 };
      return next;
    });
    try {
      await axios.post('/api/user-units/clear-flag', { flag });
    } catch {
      setUserUnits(prev);
    }
  }, [userUnits]);

  useEffect(() => { fetchFactions(); }, [fetchFactions]);
  useEffect(() => { fetchData(); }, [fetchData]);

  // Capture the 5 closest unit rows to center before a filter-triggered refetch
  const isFirstRender = useRef(true);
  useEffect(() => {
    if (isFirstRender.current) { isFirstRender.current = false; return; }
    const wrapper = tableWrapperRef.current;
    if (!wrapper) return;
    const wrapperRect = wrapper.getBoundingClientRect();
    const centerY = wrapperRect.top + wrapperRect.height / 2;
    const candidates = [];
    wrapper.querySelectorAll('tr[data-unit-id]').forEach(tr => {
      const rect = tr.getBoundingClientRect();
      const dist = Math.abs((rect.top + rect.height / 2) - centerY);
      candidates.push({ unitId: tr.dataset.unitId, offsetFromTop: rect.top - wrapperRect.top, dist });
    });
    candidates.sort((a, b) => a.dist - b.dist);
    scrollAnchorRef.current = candidates.slice(0, 5);
  }, [search, faction, enemyFaction, alliance, isHero, isMonster, isInfantry, isCavalry, isBeast, isWarMachine, isTerrain, isManifestation, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR, showFriendly, showEnemy, sortBy, sortDir]);

  // Restore scroll after new data renders — try candidates in order, use first still present
  useEffect(() => {
    const candidates = scrollAnchorRef.current;
    if (!candidates?.length || !tableWrapperRef.current) return;
    scrollAnchorRef.current = null;
    const wrapper = tableWrapperRef.current;
    for (const { unitId, offsetFromTop } of candidates) {
      const tr = wrapper.querySelector(`tr[data-unit-id="${unitId}"]`);
      if (tr) {
        const currentOffset = tr.getBoundingClientRect().top - wrapper.getBoundingClientRect().top;
        wrapper.scrollTop += currentOffset - offsetFromTop;
        break;
      }
    }
  }, [data]);

  // When data refreshes after a filter swap, restore the saved unit or fall back to first
  useEffect(() => {
    if (pendingNavUnitId.current === null) return;
    const targetId = pendingNavUnitId.current;
    pendingNavUnitId.current = null;
    const rows = data?.data ?? [];
    if (!rows.length) return;
    const found = targetId !== 'first' ? rows.find(r => r.id === targetId) : null;
    setDetailUnit(found ?? rows[0]);
  }, [data]);

  useEffect(() => {
    if (!detailUnit || !tableWrapperRef.current) return;
    const wrapper = tableWrapperRef.current;
    const tr = wrapper.querySelector(`tr[data-unit-id="${detailUnit.id}"]`);
    if (!tr) return;
    const currentOffset = tr.getBoundingClientRect().top - wrapper.getBoundingClientRect().top;
    const targetOffset = (wrapper.clientHeight - tr.offsetHeight) / 2;
    wrapper.scrollTop += currentOffset - targetOffset;
  }, [detailUnit]);

  const handleSort = (col, e, reset = false) => {
    if (reset || (e && e.ctrlKey)) {
      setSortBy('faction');
      setSortDir('asc');
    } else if (sortBy === col) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(col);
      setSortDir(['ado_ranged','ado_melee','ado_pct','control','move','unit_size','points','health'].includes(col) ? 'desc' : 'asc');
    }
    setPage(1);
  };

  const handleAllianceChange = (val) => {
    setAlliance(val);
    setFaction('');
    setEnemyFaction('');
    setPage(1);
  };

  const handleFilterFromRow = (type, value, exclude) => {
    setPage(1);
    const triVal = exclude ? 'exclude' : true;
    if (type === 'alliance')      { handleAllianceChange(exclude ? '' : value); }
    else if (type === 'faction')  { setFaction(exclude ? '' : value); }
    else if (type === 'hero')          setIsHero(triVal);
    else if (type === 'monster')       setIsMonster(triVal);
    else if (type === 'infantry')      setIsInfantry(triVal);
    else if (type === 'cavalry')       setIsCavalry(triVal);
    else if (type === 'beast')         setIsBeast(triVal);
    else if (type === 'warmachine')    setIsWarMachine(triVal);
    else if (type === 'terrain')       setIsTerrain(triVal);
    else if (type === 'manifestation') setIsManifestation(triVal);
    else if (type === 'search') {
      const term = exclude ? `-"${value}"` : value;
      setSearch(s => s.includes(term) ? s : (s + ' ' + term).trim());
      setSearchInput(s => s.includes(term) ? s : (s + ' ' + term).trim());
    }
  };

  const filteredFactions = (alliance
    ? factions.filter(f => f.grand_alliance === alliance)
    : factions
  ).slice().sort((a, b) => a.faction.localeCompare(b.faction));

  const alliances = ['Order', 'Chaos', 'Death', 'Destruction'];

  // ── Column resizing ──────────────────────────────────────────────────────
  const DEFAULT_COL_WIDTHS = {
    rownum: 22, friendly: 24, enemy: 24, expand: 22, thumb: 44,
    name: 190, faction: 110, alliance: 66, models: 42,
    move: 42, health: 42, control: 42, save: 42, ward: 38, points: 48,
    types: 68, keywords: 130,
    ado_ranged: 54, ado_melee: 54, ado_pct: 56,
  };
  const STORAGE_KEY = 'aos-ptg-col-widths-v9';
  const [colWidths, setColWidths] = useState(() => {
    try { return { ...DEFAULT_COL_WIDTHS, ...JSON.parse(localStorage.getItem(STORAGE_KEY)) }; }
    catch { return DEFAULT_COL_WIDTHS; }
  });
  const dragRef = useRef(null);

  const startResize = useCallback((e, colKey) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = colWidths[colKey];
    dragRef.current = { colKey, startX, startW };

    const onMove = (ev) => {
      const { colKey: k, startX: sx, startW: sw } = dragRef.current;
      const newW = Math.max(30, sw + ev.clientX - sx);
      setColWidths(prev => {
        const next = { ...prev, [k]: newW };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        return next;
      });
    };
    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [colWidths]);

  const thStyle = (key) => ({ width: colWidths[key], position: 'relative' });

  const toggleBothBtn = (
    <button
      className={`btn-both-toggle${showFriendly !== showEnemy ? ' active' : ''}`}
      title="Toggle both Friendly and Enemy"
      onClick={() => { setShowFriendly(showEnemy); setShowEnemy(showFriendly); setPage(1); }}
    >⇔</button>
  );

  const [navbarExtrasEl, setNavbarExtrasEl] = useState(null);
  useEffect(() => {
    setNavbarExtrasEl(headerCollapsed ? document.getElementById('navbar-extras') : null);
  }, [headerCollapsed]);

  const phoneChips = standardFilterChips({
    factions, alliance, setAlliance: v => { setAlliance(v); setPage(1); }, faction, setFaction, enemyFaction, setEnemyFaction,
    showFriendly, setShowFriendly, showEnemy, setShowEnemy, onChange: () => setPage(1),
    types: [['Heroes', isHero, setIsHero], ['Infantry', isInfantry, setIsInfantry], ['Cavalry', isCavalry, setIsCavalry],
      ['Beast', isBeast, setIsBeast], ['Monsters', isMonster, setIsMonster], ['War Machine', isWarMachine, setIsWarMachine],
      ['Faction Terrain', isTerrain, setIsTerrain], ['Manifestation', isManifestation, setIsManifestation]],
  });

  return (
    <>
    {thumbHover && ReactDOM.createPortal(
      <div className="thumb-popup-fixed" style={{ left: thumbHover.x + 16, top: thumbHover.y + 16 }}>
        <img
          src={`${axios.defaults.baseURL || ''}/api/unit-image/${thumbHover.id}`}
          alt=""
          onError={e => { e.target.style.display = 'none'; }}
        />
      </div>,
      document.body
    )}
    {navbarExtrasEl && ReactDOM.createPortal(toggleBothBtn, navbarExtrasEl)}
    <div className="table-page">
      {!headerCollapsed && (
      <>
      <div className="page-header ptg-page-header">
        <div className="page-title">
          Path to Glory
          <span>Age of Sigmar 4th Edition</span>
        </div>

        {/* "Battle Buddy" — takes your roster + the enemy roster (if any) and acts as
            both a quick-reference for every unit's warscroll (Path to Glory-aware) and
            a per-phase advisor stepping through each unit's available abilities. Same
            concept will be reused on the future Army Builder page. Stubbed for now. */}
        <div className="ptg-header-section ptg-header-dobattle">
          {/* title lives on this wrapper, not the <button> — disabled elements
              don't receive hover/pointer events, so a title on the button
              itself never shows a tooltip (you just get the "not-allowed"
              cursor and nothing else). */}
          <span title="You must 'Recruit your forces' before you can 'Do Battle!!!' Don't get ahead of yourself!">
            <button className="ptg-action-btn ptg-do-battle-btn" disabled>
              Do Battle!!!
            </button>
          </span>
        </div>

        {/* "PTG army builder" — My Roster / Recruit Your Forces / Face Thy
            Enemies / Enemy Roster. The center column, given 50% of the
            header's total width. */}
        <div className="ptg-header-section ptg-header-rosters">
          <div className="ptg-stagger-item">
            <RosterDropdown
              label="My Roster"
              rosters={ptgRosters}
              onLoad={handleLoadRoster}
              onRename={handleRenameRoster}
              onDuplicate={handleDuplicateRoster}
              onDelete={handleDeleteRoster}
              onStartFromScratch={handleStartFromScratch}
              activeId={currentRosterId}
            />
          </div>
          <div className="ptg-stagger-item">
            <button
              className={`ptg-action-btn${ptgView === 'recruit' ? ' ptg-action-active' : ''}`}
              onClick={() => { setShowEnemyWizard(false); setPtgView('recruit'); setShowRecruitWizard(true); }}
            >
              Recruit Your Forces
            </button>
          </div>
          <div className="ptg-stagger-item">
            <button
              className="ptg-action-btn"
              onClick={() => setImportTarget('own')}
              title="Paste an army list exported from New Recruit"
            >
              Import List
            </button>
          </div>
          <div className="ptg-stagger-item">
            <button className={`ptg-action-btn${ptgView === 'battle' ? ' ptg-action-active' : ''}`} onClick={handleFaceThyEnemies}
              title={enemyRoster ? `See both armies: yours vs ${enemyRoster.name}` : 'Pick an Enemy Roster first'}>
              Face Thy Enemies
            </button>
          </div>
          <div className="ptg-stagger-item">
            <RosterDropdown
              label={enemyRoster ? enemyRoster.name : 'Enemy Roster'}
              rosters={ptgRosters}
              activeId={enemyRoster?.id}
              enemy
              onLoad={id => loadEnemyRoster(id)}
              onRename={handleRenameRoster}
              onDuplicate={handleDuplicateRoster}
              onDelete={handleDeleteRoster}
              onStartFromScratch={handleEnemyStartFromScratch}
              onSaveCurrent={handleEnemySaveCopy}
              onClear={enemyRoster ? handleClearEnemy : null}
            />
          </div>
        </div>

        <div className="ptg-header-section ptg-header-levelup">
          <button className="ptg-action-btn ptg-action-btn-secondary" onClick={() => {}}>
            Level Up!
          </button>
          <ShareButton onShare={mode => handleShareRoster({ view: 'page' }, mode)} />
          <ShareToast msg={shareMsg} onClose={() => setShareMsg(null)} />
        </div>

        {data && (
          <div className="unit-count">
            {data.total.toLocaleString()} units found
          </div>
        )}

        <VoiceControlWidget />
      </div>

      {/* ── Filters ── */}
      <MobileFilters
        top={<input className="filter-input mf-search" type="text" placeholder="Search units…" value={searchInput} onChange={e => setSearchInput(e.target.value)} />}
        chips={phoneChips}
        count={phoneChips.length}
      >
      <div className="filters">
        <div className="filter-group">
          <div className="filter-label">Search</div>
          <input
            className="filter-input"
            type="text"
            placeholder="Name, faction, keyword…"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
          />
        </div>

        <div className="filter-group">
          <div className="filter-label">Grand Alliance</div>
          <select
            className="filter-select"
            value={alliance}
            onChange={e => handleAllianceChange(e.target.value)}
          >
            <option value="">All Alliances</option>
            {alliances.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
        </div>

        <div className="filter-group">
          <div className="filter-label">Faction</div>
          <FactionDropdown
            factions={filteredFactions}
            value={faction}
            onChange={v => { setFaction(v); setPage(1); }}
            liveCount={faction ? (enemyFaction ? filteredCounts[faction] : data?.total) : undefined}
          />
        </div>

        <div className="filter-group">
          <div className="filter-label">Enemy Faction</div>
          <FactionDropdown
            factions={filteredFactions}
            value={enemyFaction}
            onChange={v => { setEnemyFaction(v); setPage(1); }}
            liveCount={enemyFaction ? (faction ? filteredCounts[enemyFaction] : data?.total) : undefined}
            align="right"
          />
        </div>

        <div className="filter-checkboxes">
          <div className="cb-group cb-group-left">
            <label className="cb-item" onContextMenu={e => { e.preventDefault(); clearFlagColumn('is_friendly'); }} title="Left-click to filter · Right-click to clear all Friendly marks">
              <input type="checkbox" id="cb-friendly" checked={showFriendly} onChange={e => { setShowFriendly(e.target.checked); setPage(1); }} />
              <span style={{color:'var(--friendly-color)'}}>Friendly</span>
            </label>
            <button
              className={`btn-both-toggle${showFriendly !== showEnemy ? ' active' : ''}`}
              title="Toggle both Friendly and Enemy"
              onClick={() => {
                setShowFriendly(showEnemy); setShowEnemy(showFriendly); setPage(1);
              }}
            >⇔</button>
            <label className="cb-item" onContextMenu={e => { e.preventDefault(); clearFlagColumn('is_enemy'); }} title="Left-click to filter · Right-click to clear all Enemy marks">
              <input type="checkbox" id="cb-enemy" checked={showEnemy} onChange={e => { setShowEnemy(e.target.checked); setPage(1); }} />
              <span style={{color:'var(--enemy-color)'}}>Enemy</span>
            </label>
          </div>
          <div className="cb-group cb-group-center">
            <div className="cb-group-header">Filter:</div>
            <TriCheckbox value={isHero}          onChange={v => { setIsHero(v);          setPage(1); }} label="Heroes"         />
            <TriCheckbox value={isInfantry}      onChange={v => { setIsInfantry(v);      setPage(1); }} label="Infantry"       />
            <TriCheckbox value={isCavalry}       onChange={v => { setIsCavalry(v);       setPage(1); }} label="Cavalry"        />
            <TriCheckbox value={isBeast}         onChange={v => { setIsBeast(v);         setPage(1); }} label="Beast"          />
            <TriCheckbox value={isMonster}       onChange={v => { setIsMonster(v);       setPage(1); }} label="Monsters"       />
            <TriCheckbox value={isWarMachine}    onChange={v => { setIsWarMachine(v);    setPage(1); }} label="War Machine"    />
            <TriCheckbox value={isTerrain}       onChange={v => { setIsTerrain(v);       setPage(1); }} label="Faction Terrain"/>
            <TriCheckbox value={isManifestation} onChange={v => { setIsManifestation(v); setPage(1); }} label="Manifestation"  />
          </div>
          <div className="cb-group cb-group-right">
            <div className="cb-group-header">Hide:</div>
            <label className="cb-item">
              <input type="checkbox" id="cb-other-factions" checked={hideOtherFactions} onChange={e => { setHideOtherFactions(e.target.checked); setPage(1); }} />
              <span>Other Factions</span>
            </label>
            <label className="cb-item">
              <input type="checkbox" id="cb-ror" checked={hideRoR} onChange={e => { setHideRoR(e.target.checked); setPage(1); }} />
              <span>Regiments of Renown</span>
            </label>
            <label className="cb-item">
              <input type="checkbox" id="cb-legends" checked={hideLegends} onChange={e => { setHideLegends(e.target.checked); setPage(1); }} />
              <span>Legends</span>
            </label>
          </div>
        </div>
      </div>
      </MobileFilters>
      </>
      )}

      {/* ── Table ── */}
      {error && (
        <div className="error-msg" style={{marginBottom:'1rem'}}>
          {error.includes('expired')
            ? <>{error.replace('Please sign out and log back in.', '')} <button className="error-logout-link" onClick={logout}>Sign out and log back in.</button></>
            : error}
        </div>
      )}

      {loading ? (
        <div className="loading-state">
          <span className="loading-rune">⚙</span>
          Consulting the Grand Conclave…
        </div>
      ) : data && data.data.length === 0 ? (
        <div className="empty-state">
          No warscrolls found. Try adjusting your filters, or run <code>npm run scrape</code> to populate the database.
        </div>
      ) : (
        <>
          <div className="table-wrapper" ref={tableWrapperRef}>
            <table data-sort={sortBy}>
              {/* ADO-R, ADO-M, ADO% sorts are client-side since they're computed values.
                  Units with no value ('—' in the cell, null here) always sort last, in either direction. */}
              {['ado_ranged','ado_melee','ado_pct'].includes(sortBy) && data?.data && (() => {
                data.data.sort((a, b) => {
                  const getVal = row => {
                    const ws = (() => { try { return JSON.parse(row.weapons || '[]'); } catch { return []; } })();
                    const sv = includeSaveWardInADO ? (presumedSave ?? 5) : 7; const wd = includeSaveWardInADO ? (presumedWard ?? null) : null;
                    const rw = resolveWeaponLoadout(ws, row.options_text, row.unit_size, sv, wd, roundingMode) ?? ws;
                    const aR = sumADO(rw.filter(w => w.type === 'ranged'), row.unit_size, sv, wd, roundingMode);
                    const aM = sumADO(rw.filter(w => w.type === 'melee'),  row.unit_size, sv, wd, roundingMode);
                    if (sortBy === 'ado_ranged') return aR;
                    if (sortBy === 'ado_melee')  return aM;
                    return (aR !== null || aM !== null) && row.points ? ((aR ?? 0) + (aM ?? 0)) / row.points : null;
                  };
                  const vA = getVal(a), vB = getVal(b);
                  if (vA === null && vB === null) return 0;
                  if (vA === null) return 1;
                  if (vB === null) return -1;
                  return sortDir === 'asc' ? vA - vB : vB - vA;
                });
                return null;
              })()}
              <thead>
                <tr>
                  <th style={{...thStyle('rownum'), textAlign:'right'}} title="Row number"><span className="th-abbr" style={{color:'var(--text-dim)'}}>#</span><span className="col-resize-handle" onMouseDown={e => startResize(e,'rownum')} /></th>
                  <th style={{...thStyle('friendly'), color:'var(--friendly-color)'}} title="Friendly"><span className="th-abbr" style={{color:'var(--friendly-color)'}}>F</span><span className="col-resize-handle" onMouseDown={e => startResize(e,'friendly')} /></th>
                  <th style={{...thStyle('enemy'), color:'var(--enemy-color)'}} title="Enemy"><span className="th-abbr" style={{color:'var(--enemy-color)'}}>E</span><span className="col-resize-handle" onMouseDown={e => startResize(e,'enemy')} /></th>
                  <th style={thStyle('expand')}><span className="col-resize-handle" onMouseDown={e => startResize(e,'expand')} /></th>
                  {SORTABLE_COLS.map(col => {
                    const keyMap = { name:'name', faction:'faction', grand_alliance:'alliance', move:'move', health:'health', control:'control', save:'save', ward:'ward', points:'points', unit_size:'models' };
                    const wKey = keyMap[col.key] || col.key;
                    return (
                      <React.Fragment key={col.key}>
                        <th
                          style={thStyle(wKey)}
                          className={`sortable${col.statGroup === 'start' ? ' stat-group stat-group-start' : col.statGroup === 'end' ? ' stat-group stat-group-end' : col.statGroup ? ' stat-group' : ''}${col.key === 'ward' ? ' col-ward' : ''} ${sortBy === col.key ? 'sort-active' : ''}`}
                          title={col.abbr ? col.label : undefined}
                          onClick={e => handleSort(col.key, e)}
                          onContextMenu={e => { e.preventDefault(); handleSort(col.key, e, true); }}
                        >
                          {col.abbr ? <span className="th-abbr">{col.abbr}</span> : col.label}
                          <SortIcon col={col.key} sortBy={sortBy} sortDir={sortDir} />
                          <span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e, wKey); }} />
                        </th>
                        {col.key === 'name' && (
                          <th style={thStyle('thumb')}><span className="col-resize-handle" onMouseDown={e => startResize(e,'thumb')} /></th>
                        )}
                      </React.Fragment>
                    );
                  })}
                  <th style={thStyle('types')} className="col-types-hdr">Types<span className="col-resize-handle" onMouseDown={e => startResize(e,'types')} /></th>
                  <th style={thStyle('keywords')} className="col-keywords-hdr">Keywords<span className="col-resize-handle" onMouseDown={e => startResize(e,'keywords')} /></th>
                  {(() => {
                    const mkBox = str => { const [title, ...rest] = str.split('\n'); return <div className="ado-tip-box"><div className="ado-tip-title">{title}</div><div className="ado-tip-body">{rest.join('\n').trim()}</div></div>; };
                    const adoRBox = mkBox(makeAdoTooltip(includeSaveWardInADO, presumedSave ?? 5, presumedWard ?? null, 'ranged'));
                    const adoMBox = mkBox(makeAdoTooltip(includeSaveWardInADO, presumedSave ?? 5, presumedWard ?? null, 'melee'));
                    const adoKBox = mkBox(makeAdoKTooltip(includeSaveWardInADO, presumedSave ?? 5, presumedWard ?? null));
                    return (<>
                  <th style={{...thStyle('ado_ranged'), textAlign:'center'}} className="col-ado-hdr sortable" onClick={e => handleSort('ado_ranged', e)} onContextMenu={e => { e.preventDefault(); handleSort('ado_ranged', e, true); }}><span className="ado-tip">{adoRBox}ADO-R</span><SortIcon col="ado_ranged" sortBy={sortBy} sortDir={sortDir} /><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'ado_ranged'); }} /></th>
                  <th style={{...thStyle('ado_melee'),  textAlign:'center'}} className="col-ado-hdr sortable" onClick={e => handleSort('ado_melee', e)} onContextMenu={e => { e.preventDefault(); handleSort('ado_melee', e, true); }}><span className="ado-tip">{adoMBox}ADO-M</span><SortIcon col="ado_melee" sortBy={sortBy} sortDir={sortDir} /><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'ado_melee'); }} /></th>
                  <th style={{...thStyle('ado_pct'),    textAlign:'center'}} className="col-ado-hdr sortable" onClick={e => handleSort('ado_pct', e)} onContextMenu={e => { e.preventDefault(); handleSort('ado_pct', e, true); }}><span className="ado-tip">{adoKBox}ADO/e</span><SortIcon col="ado_pct" sortBy={sortBy} sortDir={sortDir} /><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'ado_pct'); }} /></th>
                  </>); })()}
                </tr>
              </thead>
              <tbody>
                {data?.data.map((row, idx) => {
                  const rowNum = (page - 1) * PAGE_SIZE + idx + 1;
                  const isExpanded = expandedIds.has(row.id);
                  const isFullExpanded = fullExpandedIds.has(row.id);
                  const weapons = (() => { try { return JSON.parse(row.weapons || '[]'); } catch { return []; } })();
                  const save = includeSaveWardInADO ? (presumedSave ?? 5) : 7;
                  const ward = includeSaveWardInADO ? (presumedWard ?? null) : null;
                  const resolved = resolveWeaponLoadout(weapons, row.options_text, row.unit_size, save, ward, roundingMode);
                  const resolvedWeapons = resolved ?? weapons;
                  const hasSpecialADO = resolved !== null;
                  const ranged = resolvedWeapons.filter(w => w.type === 'ranged');
                  const melee  = resolvedWeapons.filter(w => w.type === 'melee');
                  const adoRanged = sumADO(ranged, row.unit_size, save, ward, roundingMode);
                  const adoMelee  = sumADO(melee,  row.unit_size, save, ward, roundingMode);
                  const adoTotal  = (adoRanged ?? 0) + (adoMelee ?? 0);
                  const adoPct    = (adoRanged !== null || adoMelee !== null) && row.points
                    ? Math.round(adoTotal / row.points * 1000)
                    : null;
                  const prev = data.data[idx - 1];
                  const factionChanged = !prev || prev.faction !== row.faction;
                  const typeChanged    = !prev || prev.faction !== row.faction || unitTypeLabel(prev) !== unitTypeLabel(row);
                  const colSpan = 20;
                  return (
                    <React.Fragment key={row.id}>
                      {factionChanged && sortBy === 'faction' && (
                        <tr className="separator-faction">
                          <td colSpan={colSpan}>{row.faction}</td>
                        </tr>
                      )}
                      {typeChanged && (sortBy === 'faction' || faction) && (
                        <tr className="separator-type">
                          <td colSpan={colSpan}>{unitTypeLabel(row)}</td>
                        </tr>
                      )}
                      <tr
                        className={`unit-row${(isExpanded || isFullExpanded) ? ' expanded' : ''}${isFullExpanded ? ' full-expanded' : ''}${detailUnit?.id === row.id ? ' active-detail' : ''}`}
                        data-unit-id={row.id}
                        onClick={() => {
                          if (isFullExpanded) { setFullExpandedIds(prev => { const s = new Set(prev); s.delete(row.id); return s; }); return; }
                          setExpandedIds(prev => { const s = new Set(prev); isExpanded ? s.delete(row.id) : s.add(row.id); return s; });
                        }}
                        onContextMenu={e => {
                          e.preventDefault();
                          if (isFullExpanded) { setFullExpandedIds(prev => { const s = new Set(prev); s.delete(row.id); return s; }); return; }
                          setExpandedIds(prev => { const s = new Set(prev); s.delete(row.id); return s; });
                          setFullExpandedIds(prev => { const s = new Set(prev); s.add(row.id); return s; });
                        }}
                        style={{cursor:'pointer'}}
                      >
                        <td className="col-rownum">{rowNum}</td>
                        <td className="col-flag" onClick={e => { e.stopPropagation(); toggleFlag(row.id, 'is_friendly'); }}>
                          <span className={`flag-check friendly${(userUnits[row.id]?.is_friendly) ? ' active' : ''}`}>✓</span>
                        </td>
                        <td className="col-flag" onClick={e => { e.stopPropagation(); toggleFlag(row.id, 'is_enemy'); }}>
                          <span className={`flag-check enemy${(userUnits[row.id]?.is_enemy) ? ' active' : ''}`}>✓</span>
                        </td>
                        <td>
                          <span className="row-expand-hint">{isFullExpanded ? '◆' : isExpanded ? '▲' : '▼'}</span>
                        </td>
                        <td className="col-name" onClick={e => { e.stopPropagation(); setDetailUnit(row); }}>
                          <span className="unit-name-link">{row.name}</span>
                        </td>
                        <td className="col-thumb" onClick={e => { e.stopPropagation(); setThumbHover(null); setLightboxUnit(row); }}>
                          <img
                            src={`${axios.defaults.baseURL || ''}/api/unit-image/${row.id}`}
                            alt=""
                            className="thumb-img"
                            loading="lazy"
                            onMouseEnter={e => setThumbHover({ id: row.id, x: e.clientX, y: e.clientY })}
                            onMouseMove={e => setThumbHover(h => h ? { ...h, x: e.clientX, y: e.clientY } : h)}
                            onMouseLeave={() => setThumbHover(null)}
                            onError={e => { e.target.style.display = 'none'; }}
                          />
                        </td>
                        <td className="col-faction">{row.faction}</td>
                        <td onClick={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}>
                          {row.grand_alliance && (
                            <AllianceBadge
                              alliance={row.grand_alliance}
                              onClick={e => { e.stopPropagation(); handleFilterFromRow('alliance', row.grand_alliance, false); }}
                              onContextMenu={e => { e.stopPropagation(); e.preventDefault(); handleFilterFromRow('alliance', row.grand_alliance, true); }}
                            />
                          )}
                        </td>
                        <td className="col-stat">{row.points || '—'}</td>
                        <td className="col-stat">{row.unit_size || '—'}</td>
                        <td className="col-stat stat-group stat-group-start">{row.move || '—'}</td>
                        <td className="col-stat stat-group">{row.health || '—'}</td>
                        <td className="col-stat stat-group">{row.control || '—'}</td>
                        <td className="col-stat stat-group">{row.save || '—'}</td>
                        <td className="col-stat col-ward">{row.ward || '—'}</td>
                        <td className="col-types" onClick={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}>
                          <TypeTags row={row} onFilter={(type, exclude) => handleFilterFromRow(type, null, exclude)} />
                        </td>
                        <td className="col-keywords" onClick={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}><span className="kw-clamp">
                          {row.keywords ? row.keywords.split(',').slice(0, 6).map((kw, i, arr) => (
                            <span
                              key={kw}
                              className="kw-chip filter-clickable"
                              title="Left-click to filter · Right-click to exclude"
                              onClick={e => { e.stopPropagation(); const tk = KEYWORD_TYPE_MAP[kw.trim().toUpperCase()]; tk ? handleFilterFromRow(tk, null, false) : handleFilterFromRow('search', kw.trim(), false); }}
                              onContextMenu={e => { e.stopPropagation(); e.preventDefault(); const tk = KEYWORD_TYPE_MAP[kw.trim().toUpperCase()]; tk ? handleFilterFromRow(tk, null, true) : handleFilterFromRow('search', kw.trim(), true); }}
                            >{kw.trim()}{i < arr.length - 1 ? ', ' : ''}</span>
                          )) : '—'}
                        </span></td>
                        <td className="col-ado">{adoRanged !== null ? `${adoRanged}${hasSpecialADO ? '*' : ''}` : '—'}</td>
                        <td className="col-ado">{adoMelee  !== null ? `${adoMelee}${hasSpecialADO ? '*' : ''}` : '—'}</td>
                        <td className="col-ado col-ado-pct">{adoPct !== null ? `${adoPct}${hasSpecialADO ? '*' : ''}` : '—'}</td>
                      </tr>
                      {(isExpanded || isFullExpanded) && (
                        <tr className="weapons-expand-row">
                          <td colSpan={16}>
                            <div className="weapons-expand-inner" onClick={e => e.stopPropagation()}>
                              {weapons.length === 0 && <span style={{color:'var(--text-dim)', fontStyle:'italic'}}>No weapon data available.</span>}
                              {ranged.length > 0 && (
                                <div className="inline-weapon-block">
                                  <div className="inline-weapon-section-header">⊕ Ranged Weapons</div>
                                  <table className="inline-weapon-table">
                                    <thead><tr>
                                      <th className="iwt-th-name">Weapon</th>
                                      <th className="iwt-th-stat">Rng</th><th className="iwt-th-stat">Atk</th><th className="iwt-th-stat">Hit</th><th className="iwt-th-stat">Wnd</th><th className="iwt-th-stat">Rnd</th><th className="iwt-th-stat">Dmg</th>
                                      <th className="iwt-th-ability">Ability</th>
                                      <th className="iwt-th-ado">AWO</th>
                                    </tr></thead>
                                    <tbody>
                                      {ranged.map((w, i) => (
                                        <tr key={i}>
                                          <td className="iwt-td-name">{w.name}</td>
                                          <td className="iwt-td-stat">{w.range}</td><td className="iwt-td-stat">{w.attacks}</td>
                                          <td className="iwt-td-stat">{w.hit}</td><td className="iwt-td-stat">{w.wound}</td>
                                          <td className="iwt-td-stat">{w.rend || '—'}</td><td className="iwt-td-stat">{w.damage}</td>
                                          <td className="iwt-td-ability">{w.ability || '—'}</td>
                                          <td className="iwt-td-ado">{(() => { const v = calcWeaponADO(w, row.unit_size || 1, save, ward, roundingMode); const sp = w.model_count != null && w.model_count < (parseInt(row.unit_size) || 1); return v !== null ? `${v}${sp ? '*' : ''}` : '—'; })()}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                              {melee.length > 0 && (
                                <div className="inline-weapon-block">
                                  <div className="inline-weapon-section-header">✕ Melee Weapons</div>
                                  <table className="inline-weapon-table">
                                    <thead><tr>
                                      <th className="iwt-th-name">Weapon</th>
                                      <th className="iwt-th-stat">Atk</th><th className="iwt-th-stat">Hit</th><th className="iwt-th-stat">Wnd</th><th className="iwt-th-stat">Rnd</th><th className="iwt-th-stat">Dmg</th>
                                      <th className="iwt-th-ability">Ability</th>
                                      <th className="iwt-th-ado">AWO</th>
                                    </tr></thead>
                                    <tbody>
                                      {melee.map((w, i) => (
                                        <tr key={i}>
                                          <td className="iwt-td-name">{w.name}</td>
                                          <td className="iwt-td-stat">{w.attacks}</td>
                                          <td className="iwt-td-stat">{w.hit}</td><td className="iwt-td-stat">{w.wound}</td>
                                          <td className="iwt-td-stat">{w.rend || '—'}</td><td className="iwt-td-stat">{w.damage}</td>
                                          <td className="iwt-td-ability">{w.ability || '—'}</td>
                                          <td className="iwt-td-ado">{(() => { const v = calcWeaponADO(w, row.unit_size || 1, save, ward, roundingMode); const sp = w.model_count != null && w.model_count < (parseInt(row.unit_size) || 1); return v !== null ? `${v}${sp ? '*' : ''}` : '—'; })()}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                              {isFullExpanded && (() => {
                                const abilities = (() => { try { return JSON.parse(row.abilities || '[]'); } catch { return []; } })();
                                if (!abilities.length) return null;
                                return (
                                  <div className="inline-abilities-block">
                                    <div className="inline-weapon-section-header">◆ Abilities</div>
                                    {abilities.map((ab, i) => (
                                      <div key={i} className="inline-ability-card">
                                        <div className="inline-ability-header">
                                          <span className="inline-ability-name">{ab.name}</span>
                                          {ab.timing && <span className="inline-ability-timing">{ab.timing}</span>}
                                        </div>
                                        {ab.declare && <div className="inline-ability-section"><span className="inline-ability-label">Declare:</span> {ab.declare}</div>}
                                        {ab.effect && <div className="inline-ability-section"><span className="inline-ability-label">Effect:</span> {ab.effect}</div>}
                                        {ab.bullets?.map((b, j) => <div key={j} className="inline-ability-bullet">• {b}</div>)}
                                      </div>
                                    ))}
                                  </div>
                                );
                              })()}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

        </>
      )}
    </div>

    {dialog}
    {importTarget && (
      <ImportListModal
        title={importTarget === 'enemy' ? 'Import Enemy List' : 'Import List'}
        onClose={() => setImportTarget(null)}
        onImport={handleImportList}
      />
    )}
    {showRecruitWizard && (
      <PathToGloryWizard
        key={wizardResetKey}
        factions={factions}
        onImport={() => setImportTarget('own')}
        onSnapshot={handleOwnSnapshot}
        onShare={handleShareRoster}
        onClose={() => setShowRecruitWizard(false)}
      />
    )}
    {showEnemyWizard && enemyRoster && (
      <PathToGloryWizard
        key={`enemy-${enemyWizardKey}`}
        factions={factions}
        storageKey={ENEMY_WIZARD_KEY}
        enemyName={enemyRoster.name}
        onRename={name => handleRenameRoster(enemyRoster.id, name)}
        onImport={() => setImportTarget('enemy')}
        onSnapshot={handleEnemySnapshot}
        onShare={handleShareRoster}
        onClose={() => setShowEnemyWizard(false)}
      />
    )}

    {lightboxUnit && (() => {
      const rows = data?.data ?? [];
      const idx = rows.findIndex(u => u.id === lightboxUnit.id);
      const findPlayable = dir => {
        for (let i = idx + dir; i >= 0 && i < rows.length; i += dir) {
          if (lightboxPlayableIds.has(rows[i].id)) return rows[i];
        }
        return null;
      };
      const prevUnit = findPlayable(-1);
      const nextUnit = findPlayable(1);
      return (
        <ImageLightbox
          unit={lightboxUnit}
          hasPrev={!!prevUnit}
          hasNext={!!nextUnit}
          onClose={() => setLightboxUnit(null)}
          onPrev={() => prevUnit && setLightboxUnit(prevUnit)}
          onNext={() => nextUnit && setLightboxUnit(nextUnit)}
        />
      );
    })()}

    {detailUnit && (() => {
      const rows = data?.data ?? [];
      const idx = rows.findIndex(u => u.id === detailUnit.id);
      return (
      <WarscrollGW
        unit={detailUnit}
        factions={factions}
        navIndex={idx}
        navList={rows}
        sortBy={sortBy}
        friendlyNavList={splitFriendlyNavList}
        enemyNavList={splitEnemyNavList}
        onEnterSplitView={() => { setShowFriendly(true); setShowEnemy(true); }}
        onJumpToUnit={u => setDetailUnit(u)}
        onClose={() => setDetailUnit(null)}
        onPrev={() => { if (idx > 0) setDetailUnit(rows[idx - 1]); }}
        onNext={() => { if (idx < rows.length - 1) setDetailUnit(rows[idx + 1]); }}
        onJump={i => setDetailUnit(rows[i])}
        onFilterApply={(type, value, exclude) => {
          setDetailUnit(null);
          setPage(1);
          const triVal = exclude ? 'exclude' : true;
          if (type === 'alliance') { handleAllianceChange(exclude ? '' : value); if (exclude) setSearch(s => { const term = `-alliance:${value}`; return s.includes(term) ? s : (s + ' ' + term).trim(); }); }
          else if (type === 'faction') { setFaction(exclude ? '' : value); if (exclude) setSearch(s => { const f = factions.find(fc => fc.faction_slug === value); const term = f ? `-"${f.faction}"` : ''; return term && !s.includes(term) ? (s + ' ' + term).trim() : s; }); }
          else if (type === 'hero')          setIsHero(triVal);
          else if (type === 'monster')       setIsMonster(triVal);
          else if (type === 'infantry')      setIsInfantry(triVal);
          else if (type === 'cavalry')       setIsCavalry(triVal);
          else if (type === 'beast')         setIsBeast(triVal);
          else if (type === 'warmachine')    setIsWarMachine(triVal);
          else if (type === 'manifestation') setIsManifestation(triVal);
          else if (type === 'search') {
            const term = exclude ? `-"${value}"` : `"${value}"`;
            setSearch(s => s.includes(term) ? s : (s + ' ' + term).trim());
            setSearchInput(s => s.includes(term) ? s : (s + ' ' + term).trim());
          }
        }}
        {...(hasFriendlyMarks && hasEnemyMarks ? {
          // Jump instantly using the already-loaded splitFriendlyNavList/
          // splitEnemyNavList instead of waiting on the table's own refetch —
          // see the matching fix in WarscrollsPage.js for the full rationale.
          onSwapFriendlyEnemy: () => {
            const id = detailUnit?.id ?? null;
            let targetList, savedId;
            if (showFriendly && !showEnemy) {
              savedFriendlyUnitId.current = id;
              targetList = splitEnemyNavList; savedId = savedEnemyUnitId.current;
            } else if (showEnemy && !showFriendly) {
              savedEnemyUnitId.current = id;
              targetList = splitFriendlyNavList; savedId = savedFriendlyUnitId.current;
            } else {
              targetList = splitFriendlyNavList; savedId = null;
            }
            const target = (savedId && targetList.find(u => u.id === savedId)) || targetList[0];
            if (target) setDetailUnit(target);
            pendingNavUnitId.current = null;
            setShowFriendly(e => !e); setShowEnemy(f => !f); setPage(1);
          },
          onShowFriendlyOnly: () => {
            savedEnemyUnitId.current = detailUnit?.id ?? null;
            const savedId = savedFriendlyUnitId.current;
            const target = (savedId && splitFriendlyNavList.find(u => u.id === savedId)) || splitFriendlyNavList[0];
            if (target) setDetailUnit(target);
            pendingNavUnitId.current = null;
            setShowFriendly(true); setShowEnemy(false); setPage(1);
          },
          onShowEnemyOnly: () => {
            savedFriendlyUnitId.current = detailUnit?.id ?? null;
            const savedId = savedEnemyUnitId.current;
            const target = (savedId && splitEnemyNavList.find(u => u.id === savedId)) || splitEnemyNavList[0];
            if (target) setDetailUnit(target);
            pendingNavUnitId.current = null;
            setShowFriendly(false); setShowEnemy(true); setPage(1);
          },
        } : {})}
      />
      );
    })()}
    </>
  );
}
