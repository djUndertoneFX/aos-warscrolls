import React, { useState, useEffect, useCallback, useRef } from 'react';
import ReactDOM from 'react-dom';
import axios from 'axios';
import { MobileFilters, standardFilterChips, useIsPhone } from '../phone';
import WarscrollGW, { prefetchFactionRules } from '../components/WarscrollGW';
import ImageLightbox, { nameSlug } from '../components/ImageLightbox';
import { useSettings } from '../SettingsContext';
import { useAuth } from '../AuthContext';
import { calcWeaponADO, resolveWeaponLoadout } from '../awoCalc';
import VoiceControlWidget from '../components/VoiceControlWidget';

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
      onClick={e => onChange(nextTriState(value, e.ctrlKey || e.metaKey))}
      onContextMenu={e => { e.preventDefault(); onChange(nextTriState(value, true)); }}
      title="Click to filter · Ctrl-click or right-click to exclude"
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
      title={onClick ? 'Click to filter · Ctrl-click or right-click to exclude' : undefined}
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
            title={onFilter && filterKey ? 'Click to filter · Ctrl-click or right-click to exclude' : undefined}
            onClick={onFilter && filterKey ? e => { e.stopPropagation(); onFilter(filterKey, e.ctrlKey || e.metaKey); } : undefined}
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

export default function WarscrollsPage({ headerCollapsed }) {
  const { presumedSave, presumedWard, roundingMode, includeSaveWardInADO, showBaseSize, searchRespectsFilters } = useSettings();
  const { logout } = useAuth();
  const [data, setData]           = useState(null);
  const [factions, setFactions]   = useState([]);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState('');
  const [imgExistIds, setImgExistIds] = useState(null); // Set of unit ids with a resolvable image, for the lightbox's skip-nav

  // ── Persisted filter state ───────────────────────────────────────────────
  const FILTER_KEY = 'aos-filters';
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
  const [hideScourgeOfGhyran, setHideScourgeOfGhyran] = useState(saved.hideScourgeOfGhyran   ?? false);
  const [hideRoR, setHideRoR]                         = useState(saved.hideRoR               ?? false);
  const [showFriendly, setShowFriendly] = useState(saved.showFriendly ?? false);
  const [showEnemy, setShowEnemy]       = useState(saved.showEnemy    ?? false);
  const [sortBy, setSortBy]             = useState(saved.sortBy       ?? 'faction');
  const [sortDir, setSortDir]           = useState(saved.sortDir      ?? 'asc');
  // Default ("faction") ordering can put one group first: null = plain A–Z,
  // 'friendly' / 'enemy' = that side's faction(s) first (F / E header),
  // 'alliance' = grouped by Grand Alliance starting at allianceFirst (Alliance header).
  const [sortPriority, setSortPriority] = useState(saved.sortPriority ?? null);
  const [allianceFirst, setAllianceFirst] = useState(saved.allianceFirst ?? 'Order');
  // "+ Add unit" mode: temporarily lists only the units NOT yet marked for that side
  // (within that side's Faction dropdown, if one is picked), so more units can be
  // ticked without unchecking the Friendly/Enemy filters. Units ticked while in the
  // mode stay listed until it ends, so a mis-click can be undone.
  const [addMode, setAddMode] = useState(null); // null | 'friendly' | 'enemy'
  const [addedIds, setAddedIds] = useState(() => new Set());

  // Persist filters to localStorage whenever they change
  useEffect(() => {
    localStorage.setItem(FILTER_KEY, JSON.stringify({
      search, faction, enemyFaction, alliance,
      isHero, isMonster, isInfantry, isCavalry, isBeast, isWarMachine, isTerrain, isManifestation,
      hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR, showFriendly, showEnemy, sortBy, sortDir,
      sortPriority, allianceFirst,
    }));
  }, [sortPriority, allianceFirst, search, faction, enemyFaction, alliance, isHero, isMonster, isInfantry, isCavalry,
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

  // Same Hide: filters (Legends/Other Factions/Scourge/RoR) the main table
  // sends, so the split-pane nav list can't show a unit the table itself is
  // currently suppressing (confirmed bug: with Regiments of Renown hidden,
  // the table correctly hid Cogfort Raiders, but the popup's nav list still
  // included it since this ids= fetch never sent these params at all).
  const hideFilterParams = {
    ...(hideLegends         ? { isLegends: '0' }            : {}),
    ...(hideOtherFactions   ? { hideOtherFactions: '1' }     : {}),
    ...(hideScourgeOfGhyran ? { hideScourgeOfGhyran: '1' }   : {}),
    ...(hideRoR             ? { hideRoR: '1' }               : {}),
  };

  useEffect(() => {
    if (friendlyIds.length === 0) { setFriendlyFlaggedFull([]); return; }
    let cancelled = false;
    axios.get('/api/warscrolls', { params: { ids: friendlyIds.join(','), pageSize: 300, sortBy: 'faction', ...hideFilterParams } })
      .then(res => { if (!cancelled) setFriendlyFlaggedFull(res.data.data ?? []); })
      .catch(() => { if (!cancelled) setFriendlyFlaggedFull([]); });
    return () => { cancelled = true; };
  }, [friendlyIds, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR]); // eslint-disable-line

  useEffect(() => {
    if (enemyIds.length === 0) { setEnemyFlaggedFull([]); return; }
    let cancelled = false;
    axios.get('/api/warscrolls', { params: { ids: enemyIds.join(','), pageSize: 300, sortBy: 'faction', ...hideFilterParams } })
      .then(res => { if (!cancelled) setEnemyFlaggedFull(res.data.data ?? []); })
      .catch(() => { if (!cancelled) setEnemyFlaggedFull([]); });
    return () => { cancelled = true; };
  }, [enemyIds, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR]); // eslint-disable-line

  useEffect(() => {
    if (friendlyIds.length > 0 || !faction) { setFriendlyFactionFallback([]); return; }
    let cancelled = false;
    axios.get('/api/warscrolls', { params: { faction, pageSize: 300, sortBy: 'faction', ...hideFilterParams } })
      .then(res => { if (!cancelled) setFriendlyFactionFallback(res.data.data ?? []); })
      .catch(() => { if (!cancelled) setFriendlyFactionFallback([]); });
    return () => { cancelled = true; };
  }, [friendlyIds, faction, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR]); // eslint-disable-line

  useEffect(() => {
    if (enemyIds.length > 0 || !enemyFaction) { setEnemyFactionFallback([]); return; }
    let cancelled = false;
    axios.get('/api/warscrolls', { params: { faction: enemyFaction, pageSize: 300, sortBy: 'faction', ...hideFilterParams } })
      .then(res => { if (!cancelled) setEnemyFactionFallback(res.data.data ?? []); })
      .catch(() => { if (!cancelled) setEnemyFactionFallback([]); });
    return () => { cancelled = true; };
  }, [enemyIds, enemyFaction, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR]); // eslint-disable-line

  // When marks AND a Friendly/Enemy Faction dropdown value exist, the main
  // table's backend query ANDs the faction filter against BOTH mark flags
  // together (server.js: `faction_slug = ?` when only one of
  // faction/enemyFaction is set, `faction_slug IN (?, ?)` when both are —
  // either way applied to the single `(is_friendly OR is_enemy)` condition,
  // not scoped per side). So setting only the Friendly Faction dropdown
  // also restricts which Enemy-marked units the table shows, not just
  // Friendly ones. The split-pane nav lists need that exact same combined
  // restriction, not an independent per-side filter, or the warscroll popup
  // shows units that were already filtered out of the table you clicked
  // from (or hides ones the table still shows).
  const activeFactionSlugs = [faction, enemyFaction].filter(Boolean);
  // ...plus units given a temporary assignment to the selected faction via
  // "+ Add unit" (same rule as server.js: that side, that faction only).
  const isAssignedHere = u => {
    const m = userUnits[u.id];
    return !!m && ((faction && m.is_friendly && m.friendly_ally_faction === faction)
      || (enemyFaction && m.is_enemy && m.enemy_ally_faction === enemyFaction));
  };
  const filterByActiveFactions = units => activeFactionSlugs.length > 0
    ? units.filter(u => activeFactionSlugs.includes(u.faction_slug) || isAssignedHere(u))
    : units;
  const splitFriendlyNavList = friendlyIds.length > 0 ? filterByActiveFactions(friendlyFlaggedFull) : friendlyFactionFallback;
  const splitEnemyNavList    = enemyIds.length > 0    ? filterByActiveFactions(enemyFlaggedFull)    : enemyFactionFallback;

  // Kick off /api/faction-rules/:slug for every faction represented among
  // Friendly/Enemy flagged units as soon as they're known — well before the
  // user actually opens a unit's detail view, so by the time WarscrollGW's
  // own fetch effect runs, every represented faction's purple info is
  // already sitting in the shared module-level cache instead of racing a
  // fresh set of network requests at modal-open time.
  useEffect(() => {
    const slugs = [...new Set([...friendlyFlaggedFull, ...enemyFlaggedFull].map(u => u.faction_slug).filter(Boolean))];
    if (slugs.length > 0) prefetchFactionRules(slugs);
  }, [friendlyFlaggedFull, enemyFlaggedFull]);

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
      // Add-unit mode: only that side's faction (if picked), no mark filters.
      if (addMode) {
        qFaction      = addMode === 'friendly' ? faction : enemyFaction;
        qEnemyFaction = '';
      }

      // Search Respects Filters (setting, default off): with it off, a search looks through every unit and
      // only the sort and the search text are sent; the filters come back into play once Search is cleared.
      const searchAll = !!search.trim() && !searchRespectsFilters;
      const params = searchAll ? {
        search,
        sortBy: ['ado_ranged','ado_melee','ado_pct'].includes(sortBy) ? 'faction' : sortBy, sortDir, page,
        pageSize: PAGE_SIZE,
      } : {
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
        ...(!addMode && showFriendly && hasFriendlyMarks ? { showFriendly: '1' } : {}),
        ...(!addMode && showEnemy    && hasEnemyMarks    ? { showEnemy: '1' }    : {}),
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
  }, [search, faction, enemyFaction, alliance, sortBy, sortDir, page, isHero, isMonster, isInfantry, isCavalry, isBeast, isWarMachine, isTerrain, isManifestation, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR, showFriendly, showEnemy, hasFriendlyMarks, hasEnemyMarks, addMode, searchRespectsFilters]);

  // Leave add-unit mode if that side's filter gets unticked.
  useEffect(() => {
    if ((addMode === 'friendly' && !showFriendly) || (addMode === 'enemy' && !showEnemy)) {
      setAddMode(null); setAddedIds(new Set());
    }
  }, [addMode, showFriendly, showEnemy]);
  const toggleAddMode = (side) => {
    setAddedIds(new Set());
    setAddMode(m => (m === side ? null : side));
    setPage(1);
  };

  // Load user's friendly/enemy flags once on mount
  useEffect(() => {
    axios.get('/api/user-units').then(res => {
      const map = {};
      res.data.forEach(r => { map[r.warscroll_id] = { is_friendly: r.is_friendly, is_enemy: r.is_enemy, friendly_ally_faction: r.friendly_ally_faction || null, enemy_ally_faction: r.enemy_ally_faction || null }; });
      setUserUnits(map);
    }).catch(() => {});
  }, []);

  // ── The rows actually shown: server order, then (client side) the add-unit
  // filter, ADO sorts (computed values), and the "who goes first" priority. ──
  const rows = React.useMemo(() => {
    let list = (data?.data ?? []).slice();
    if (addMode) {
      const flag = addMode === 'friendly' ? 'is_friendly' : 'is_enemy';
      list = list.filter(r => !userUnits[r.id]?.[flag] || addedIds.has(r.id));
    }
    if (['ado_ranged','ado_melee','ado_pct'].includes(sortBy)) {
      // Units with no value ('—' in the cell) always sort last, in either direction.
      const sv = includeSaveWardInADO ? (presumedSave ?? 5) : 7;
      const wd = includeSaveWardInADO ? (presumedWard ?? null) : null;
      const getVal = row => {
        const ws = (() => { try { return JSON.parse(row.weapons || '[]'); } catch { return []; } })();
        const rw = resolveWeaponLoadout(ws, row.options_text, row.unit_size, sv, wd, roundingMode) ?? ws;
        const aR = sumADO(rw.filter(w => w.type === 'ranged'), row.unit_size, sv, wd, roundingMode);
        const aM = sumADO(rw.filter(w => w.type === 'melee'),  row.unit_size, sv, wd, roundingMode);
        if (sortBy === 'ado_ranged') return aR;
        if (sortBy === 'ado_melee')  return aM;
        return (aR !== null || aM !== null) && row.points ? ((aR ?? 0) + (aM ?? 0)) / row.points : null;
      };
      const vals = new Map(list.map(r => [r.id, getVal(r)]));
      list.sort((a, b) => {
        const vA = vals.get(a.id), vB = vals.get(b.id);
        if (vA === null && vB === null) return 0;
        if (vA === null) return 1;
        if (vB === null) return -1;
        return sortDir === 'asc' ? vA - vB : vB - vA;
      });
    } else if (sortBy === 'faction' && sortPriority) {
      let rank;
      if (sortPriority === 'alliance') {
        const order = ['Order', 'Chaos', 'Death', 'Destruction'];
        const start = Math.max(0, order.indexOf(allianceFirst));
        const rotated = [...order.slice(start), ...order.slice(0, start)];
        rank = r => { const i = rotated.indexOf(r.grand_alliance); return i < 0 ? rotated.length : i; };
      } else {
        const friendlySlugs = new Set([faction, ...friendlyFlaggedFull.map(u => u.faction_slug)].filter(Boolean));
        const enemySlugs    = new Set([enemyFaction, ...enemyFlaggedFull.map(u => u.faction_slug)].filter(Boolean));
        const [first, second] = sortPriority === 'friendly' ? [friendlySlugs, enemySlugs] : [enemySlugs, friendlySlugs];
        rank = r => first.has(r.faction_slug) ? 0 : second.has(r.faction_slug) ? 1 : 2;
      }
      // Stable: keeps the server's faction / unit-type / name order inside each group.
      list = list.map((r, i) => [rank(r), i, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
    }
    return list;
  }, [data, addMode, userUnits, addedIds, sortBy, sortDir, sortPriority, allianceFirst, faction, enemyFaction,
      friendlyFlaggedFull, enemyFlaggedFull, includeSaveWardInADO, presumedSave, presumedWard, roundingMode]);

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
  }, [rows, imgExistIds]);

  const toggleFlag = useCallback(async (warscrollId, flag, row = null) => {
    const current = userUnits[warscrollId] || { is_friendly: 0, is_enemy: 0 };
    const updated = { ...current, [flag]: current[flag] ? 0 : 1 };
    const allyKey = flag === 'is_friendly' ? 'friendly_ally_faction' : 'enemy_ally_faction';
    if (!updated[flag]) updated[allyKey] = null;
    if (addMode && flag === (addMode === 'friendly' ? 'is_friendly' : 'is_enemy')) {
      setAddedIds(prev => { const n = new Set(prev); n.add(warscrollId); return n; });
      // "+ Add unit" from another faction = temporary assignment to the faction
      // selected for that side right now (Faction / Enemy Faction dropdown).
      // It then shows on that side only while that faction is selected.
      const sideFaction = flag === 'is_friendly' ? faction : enemyFaction;
      if (updated[flag] && sideFaction && row && row.faction_slug !== sideFaction) updated[allyKey] = sideFaction;
    }
    setUserUnits(prev => ({ ...prev, [warscrollId]: updated }));
    try {
      await axios.post(`/api/user-units/${warscrollId}`, updated);
    } catch {
      setUserUnits(prev => ({ ...prev, [warscrollId]: current }));
    }
  }, [userUnits, addMode, faction, enemyFaction]);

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
  // hasFriendlyMarks/hasEnemyMarks must be here too, not just in fetchData's
  // own deps: flagging your first-ever Friendly/Enemy unit flips one of
  // these from false to true, which changes fetchData's identity and
  // triggers a refetch (see fetchData's params — showFriendly/showEnemy
  // behave differently once real marks exist) even though the visible
  // filters didn't change. Without this dependency, that refetch fires with
  // no anchor ever captured, so the restore effect below has nothing to
  // restore and the table snaps to whatever position the fresh render
  // happens to land on (observed: straight to the top).
  }, [search, faction, enemyFaction, alliance, isHero, isMonster, isInfantry, isCavalry, isBeast, isWarMachine, isTerrain, isManifestation, hideLegends, hideOtherFactions, hideScourgeOfGhyran, hideRoR, showFriendly, showEnemy, hasFriendlyMarks, hasEnemyMarks, sortBy, sortDir]);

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

  // Back to the default ordering (faction A–Z), optionally putting a group first.
  const resetSort = (priority = null) => {
    setSortBy('faction');
    setSortDir('asc');
    setSortPriority(priority);
    setPage(1);
  };
  const ALLIANCE_ORDER = ['Order', 'Chaos', 'Death', 'Destruction'];
  // Alliance header: default ordering grouped by Grand Alliance. Clicking again
  // (while already in that mode) rotates which alliance comes first.
  const handleAllianceHeader = (e) => {
    if (e && (e.ctrlKey || e.metaKey)) { resetSort(); return; }
    if (sortBy === 'faction' && sortPriority === 'alliance') {
      setAllianceFirst(a => ALLIANCE_ORDER[(ALLIANCE_ORDER.indexOf(a) + 1) % ALLIANCE_ORDER.length]);
    }
    resetSort('alliance');
  };
  // Press-and-hold (half a second) on any sortable header also clears the sort.
  const holdRef = useRef({ timer: null, fired: false });
  const holdProps = {
    onPointerDown: e => {
      if (e.button !== 0 || e.target.classList.contains('col-resize-handle')) return;
      clearTimeout(holdRef.current.timer);
      holdRef.current.fired = false;
      holdRef.current.timer = setTimeout(() => { holdRef.current.fired = true; resetSort(); }, 500);
    },
    onPointerUp:    () => clearTimeout(holdRef.current.timer),
    onPointerLeave: () => clearTimeout(holdRef.current.timer),
  };
  const holdFired = () => { const f = holdRef.current.fired; holdRef.current.fired = false; return f; };

  const handleSort = (col, e, reset = false) => {
    if (holdFired()) return;
    if (reset || (e && (e.ctrlKey || e.metaKey))) {
      resetSort();
      return;
    } else if (sortBy === col) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(col);
      setSortDir(['ado_ranged','ado_melee','ado_pct','control','move','unit_size','points','health'].includes(col) ? 'desc' : 'asc');
    }
    setSortPriority(null);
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
    name: 190, faction: 110, alliance: 66, models: 42, base: 78,
    move: 42, health: 42, control: 42, save: 42, ward: 38, points: 48,
    types: 68, keywords: 130,
    ado_ranged: 54, ado_melee: 54, ado_pct: 56,
  };
  const STORAGE_KEY = 'aos-col-widths-v9';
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
      <div className="page-header">
        <div className="page-title">
          Warscrolls
          <span>Age of Sigmar 4th Edition</span>
        </div>
        {data && (
          <div className="unit-count">
            {rows.length.toLocaleString()} units found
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
      <div className="filters ws-filters">
        <div className="filter-group fe-group">
          <div className="filter-label">Show marked</div>
          <div className="fe-row">
            <label className="cb-item fe-slot" onContextMenu={e => { e.preventDefault(); clearFlagColumn('is_friendly'); }} title="Left-click to filter · Right-click to clear all Friendly marks">
              <input type="checkbox" id="cb-friendly" checked={showFriendly} onChange={e => { setShowFriendly(e.target.checked); setPage(1); }} />
              <span style={{color:'var(--friendly-color)'}}>Friendly</span>
            </label>
            <button
              className={`btn-both-toggle fe-swap${showFriendly !== showEnemy ? ' active' : ''}`}
              title="Toggle both Friendly and Enemy"
              onClick={() => {
                setShowFriendly(showEnemy); setShowEnemy(showFriendly); setPage(1);
              }}
            >⇔</button>
            <label className="cb-item fe-slot" onContextMenu={e => { e.preventDefault(); clearFlagColumn('is_enemy'); }} title="Left-click to filter · Right-click to clear all Enemy marks">
              <input type="checkbox" id="cb-enemy" checked={showEnemy} onChange={e => { setShowEnemy(e.target.checked); setPage(1); }} />
              <span style={{color:'var(--enemy-color)'}}>Enemy</span>
            </label>
          </div>
          {/* "+ Add unit" sits right under whichever side is ticked, in the same block. */}
          <div className="fe-add-row">
              <span className="fe-slot">
                {showFriendly && (
                  <button type="button" className={`fe-add-btn friendly${addMode === 'friendly' ? ' active' : ''}`}
                    title={addMode === 'friendly' ? 'Back to the Friendly filter' : 'Show only units not yet marked Friendly, to tick more'}
                    onClick={() => toggleAddMode('friendly')}>{addMode === 'friendly' ? '✓ Done' : '+ Add unit'}</button>
                )}
              </span>
              <span className="fe-swap-space" />
              <span className="fe-slot">
                {showEnemy && (
                  <button type="button" className={`fe-add-btn enemy${addMode === 'enemy' ? ' active' : ''}`}
                    title={addMode === 'enemy' ? 'Back to the Enemy filter' : 'Show only units not yet marked Enemy, to tick more'}
                    onClick={() => toggleAddMode('enemy')}>{addMode === 'enemy' ? '✓ Done' : '+ Add unit'}</button>
                )}
              </span>
            </div>
        </div>

        <div className="filter-group">
          <div className="filter-label">Search</div>
          <input
            className="filter-input"
            type="text"
            placeholder="Name, faction, keyword…"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
          />
          {searchInput.trim() && !searchRespectsFilters && (
            <div className="filter-hint" title="Settings → Search Respects Filters makes Search look only within the filters">Searching all units, filters ignored</div>
          )}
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
              <input type="checkbox" id="cb-scourge" checked={hideScourgeOfGhyran} onChange={e => { setHideScourgeOfGhyran(e.target.checked); setPage(1); }} />
              <span>Scourge</span>
            </label>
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
      ) : data && rows.length === 0 ? (
        <div className="empty-state">
          {addMode ? 'Every unit here is already marked — pick another faction or press Done.' : search.trim() ? (
            <>
              <div className="empty-state-title">No units found for &ldquo;{search.trim()}&rdquo;.</div>
              <div className="empty-state-help">
                {searchRespectsFilters && phoneChips.length > 0
                  ? <>Your filters ({phoneChips.map(c => c.label).join(', ')}) also apply to the search. Change your search term, clear the search, or clear the filters to see more units.</>
                  : <>Change your search term or clear the search to see more units.</>}
              </div>
              <div className="empty-state-actions">
                <button type="button" className="empty-state-btn" onClick={() => { setSearchInput(''); setSearch(''); setPage(1); }}>Clear search</button>
                {searchRespectsFilters && phoneChips.length > 0 && (
                  <button type="button" className="empty-state-btn" onClick={() => phoneChips.forEach(c => c.onClear())}>Clear filters</button>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="empty-state-title">No units match your filters.</div>
              <div className="empty-state-help">
                {phoneChips.length > 0
                  ? <>Showing only: {phoneChips.map(c => c.label).join(', ')}. Clear a filter to see more units.</>
                  : <>Clear a filter to see more units.</>}
              </div>
              {phoneChips.length > 0 && (
                <div className="empty-state-actions">
                  <button type="button" className="empty-state-btn" onClick={() => phoneChips.forEach(c => c.onClear())}>Clear filters</button>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          <div className="table-wrapper keep-rownum" ref={tableWrapperRef}>
            <table data-sort={sortBy}>
              <thead>
                <tr>
                  <th style={{...thStyle('rownum'), textAlign:'right'}} className={`sortable${sortBy === 'faction' && !sortPriority && sortDir === 'asc' ? ' sort-active' : ''}`} title="Back to the default order" onClick={() => resetSort()}><span className="th-abbr" style={{color:'var(--text-dim)'}}>#</span><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'rownum'); }} /></th>
                  <th style={{...thStyle('friendly'), color:'var(--friendly-color)'}} className={`sortable${sortBy === 'faction' && sortPriority === 'friendly' ? ' sort-active' : ''}`} title="Friendly · click: default order with the friendly faction first" onClick={() => resetSort('friendly')}><span className="th-abbr" style={{color:'var(--friendly-color)'}}>F</span><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'friendly'); }} /></th>
                  <th style={{...thStyle('enemy'), color:'var(--enemy-color)'}} className={`sortable${sortBy === 'faction' && sortPriority === 'enemy' ? ' sort-active' : ''}`} title="Enemy · click: default order with the enemy faction first" onClick={() => resetSort('enemy')}><span className="th-abbr" style={{color:'var(--enemy-color)'}}>E</span><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'enemy'); }} /></th>
                  <th style={thStyle('expand')}><span className="col-resize-handle" onMouseDown={e => startResize(e,'expand')} /></th>
                  {SORTABLE_COLS.map(col => {
                    const keyMap = { name:'name', faction:'faction', grand_alliance:'alliance', move:'move', health:'health', control:'control', save:'save', ward:'ward', points:'points', unit_size:'models' };
                    const wKey = keyMap[col.key] || col.key;
                    const isAlliance = col.key === 'grand_alliance';
                    const active = isAlliance ? (sortBy === 'faction' && sortPriority === 'alliance') : sortBy === col.key;
                    return (
                      <React.Fragment key={col.key}>
                        <th
                          style={thStyle(wKey)}
                          className={`sortable${col.statGroup === 'start' ? ' stat-group stat-group-start' : col.statGroup === 'end' ? ' stat-group stat-group-end' : col.statGroup ? ' stat-group' : ''}${col.key === 'ward' ? ' col-ward' : ''} ${active ? 'sort-active' : ''}`}
                          title={isAlliance
                            ? `Default order grouped by Grand Alliance${active ? ` (${allianceFirst} first) · click again: next alliance first` : ''}`
                            : `${col.abbr ? col.label + ' · ' : ''}Click to sort, again to reverse · Ctrl-click, right-click or press and hold: default order`}
                          {...holdProps}
                          onClick={e => { if (holdFired()) return; isAlliance ? handleAllianceHeader(e) : handleSort(col.key, e); }}
                          onContextMenu={e => { e.preventDefault(); resetSort(); }}
                        >
                          {col.abbr ? <span className="th-abbr">{col.abbr}</span> : col.label}
                          {isAlliance
                            ? <span className="sort-icon">{active ? `▸${allianceFirst.slice(0, 3)}` : '↕'}</span>
                            : <SortIcon col={col.key} sortBy={sortBy} sortDir={sortDir} />}
                          <span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e, wKey); }} />
                        </th>
                        {col.key === 'name' && (
                          <th style={thStyle('thumb')}><span className="col-resize-handle" onMouseDown={e => startResize(e,'thumb')} /></th>
                        )}
                        {col.key === 'unit_size' && showBaseSize && (
                          <th style={thStyle('base')} title="Base size (Settings → Base Size)"><span className="th-abbr">Base</span><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e, 'base'); }} /></th>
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
                  <th style={{...thStyle('ado_ranged'), textAlign:'center'}} className={`col-ado-hdr sortable${sortBy === 'ado_ranged' ? ' sort-active' : ''}`} {...holdProps} onClick={e => handleSort('ado_ranged', e)} onContextMenu={e => { e.preventDefault(); resetSort(); }}><span className="ado-tip">{adoRBox}ADO-R</span><SortIcon col="ado_ranged" sortBy={sortBy} sortDir={sortDir} /><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'ado_ranged'); }} /></th>
                  <th style={{...thStyle('ado_melee'),  textAlign:'center'}} className={`col-ado-hdr sortable${sortBy === 'ado_melee' ? ' sort-active' : ''}`} {...holdProps} onClick={e => handleSort('ado_melee', e)} onContextMenu={e => { e.preventDefault(); resetSort(); }}><span className="ado-tip">{adoMBox}ADO-M</span><SortIcon col="ado_melee" sortBy={sortBy} sortDir={sortDir} /><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'ado_melee'); }} /></th>
                  <th style={{...thStyle('ado_pct'),    textAlign:'center'}} className={`col-ado-hdr sortable${sortBy === 'ado_pct' ? ' sort-active' : ''}`} {...holdProps} onClick={e => handleSort('ado_pct', e)} onContextMenu={e => { e.preventDefault(); resetSort(); }}><span className="ado-tip">{adoKBox}ADO/e</span><SortIcon col="ado_pct" sortBy={sortBy} sortDir={sortDir} /><span className="col-resize-handle" onMouseDown={e => { e.stopPropagation(); startResize(e,'ado_pct'); }} /></th>
                  </>); })()}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, idx) => {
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
                  const prev = rows[idx - 1];
                  const factionChanged = !prev || prev.faction !== row.faction;
                  const typeChanged    = !prev || prev.faction !== row.faction || unitTypeLabel(prev) !== unitTypeLabel(row);
                  const colSpan = showBaseSize ? 21 : 20;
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
                        <td className="col-flag" onClick={e => { e.stopPropagation(); toggleFlag(row.id, 'is_friendly', row); }}>
                          <span className={`flag-check friendly${(userUnits[row.id]?.is_friendly) ? ' active' : ''}`}>✓</span>
                        </td>
                        <td className="col-flag" onClick={e => { e.stopPropagation(); toggleFlag(row.id, 'is_enemy', row); }}>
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
                              onClick={e => { e.stopPropagation(); handleFilterFromRow('alliance', row.grand_alliance, e.ctrlKey || e.metaKey); }}
                              onContextMenu={e => { e.stopPropagation(); e.preventDefault(); handleFilterFromRow('alliance', row.grand_alliance, true); }}
                            />
                          )}
                        </td>
                        <td className="col-stat">{row.points || '—'}</td>
                        <td className="col-stat">{row.unit_size || '—'}</td>
                        {showBaseSize && <td className="col-stat col-base">{row.base_size || '—'}</td>}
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
                              title="Click to filter · Ctrl-click or right-click to exclude"
                              onClick={e => { e.stopPropagation(); const ex = e.ctrlKey || e.metaKey; const tk = KEYWORD_TYPE_MAP[kw.trim().toUpperCase()]; tk ? handleFilterFromRow(tk, null, ex) : handleFilterFromRow('search', kw.trim(), ex); }}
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
                          <td colSpan={showBaseSize ? 17 : 16}>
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

    {lightboxUnit && (() => {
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
          // splitEnemyNavList (fetched independently of the main table's
          // filters — see split-view data above) instead of waiting on the
          // table's own refetch. The showFriendly/showEnemy/setPage calls
          // still run to keep the table in sync, but the popup no longer
          // blocks on that round trip, so a slow connection can't make the
          // switch feel unresponsive or double-fire on a repeat click.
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
