// Armies of Renown: /api/faction-rules/:slug returns `armies_of_renown`,
// one entry per AoR of that faction with its own Battle Traits, Heroic
// Traits, Artefacts and lores. A list "is" an AoR when its battle formation
// is the AoR's name (the official app's "Faction | <AoR>" line lands there).
// While it is, the AoR's enhancement and lore tables stand in for the
// faction's; a table the AoR doesn't print falls back to the faction's.
const norm = s => String(s || '').toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9']+/g, ' ').trim();

export function findArmyOfRenown(rules, name) {
  if (!rules || !name) return null;
  return (rules.armies_of_renown || []).find(a => norm(a.name) === norm(name)) || null;
}

const SWAP = ['heroic_traits', 'artefacts', 'spell_lore', 'prayer_lore', 'manifestation_lore'];

export function applyArmyOfRenown(rules, battleFormation) {
  const aor = findArmyOfRenown(rules, battleFormation);
  if (!aor) return rules;
  const out = { ...rules, activeArmyOfRenown: aor };
  for (const k of SWAP) if ((aor[k] || []).length) out[k] = aor[k];
  return out;
}
