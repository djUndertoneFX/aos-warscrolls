// Alternate (non-official-replacement) rules for specific warscrolls, shown
// in the warscroll popup as a choice next to the official rules.
// Keyed by unit name in lower case (as stored in warscrolls.name).
// Each version lists the abilities it replaces, by ability name; abilities
// it doesn't name stay as they are on the official warscroll.

const CHRISTMAS_COUNTDOWN_2026 = {
  id: 'christmas-countdown-2026',
  label: 'Christmas Countdown',
  source: 'Warhammer Community, Christmas Countdown 6 (6 Dec 2026)',
  url: 'https://www.warhammer-community.com/en-gb/articles/qgljrhcp/christmas-countdown-6-an-endless-spells-update/',
};

export const ALTERNATE_RULES = {
  'chronomantic cogs': [{
    ...CHRISTMAS_COUNTDOWN_2026,
    replaces: {
      'MECHANISMS OF TIME': {
        name: 'MECHANISMS OF TIME',
        timing: 'Once Per Turn (Army), Your Hero Phase',
        lore_text: '',
        declare: '',
        effect: 'Pick a friendly WIZARD within 6" of this MANIFESTATION to be the fulcrum, then remove this MANIFESTATION from the battlefield and set it up within 6" of the fulcrum. Then, pick 1 of the following effects: Increase Time Flow: Until the start of your next turn, add 2 to run rolls and add 1 to charge rolls for units (friendly and enemy) while they are wholly within 12" of this MANIFESTATION. Decrease Time Flow: Until the start of your next turn, subtract 1 from hit rolls for attacks that target the fulcrum while it is wholly within 12" of this MANIFESTATION.',
        bullets: [],
        phase_key: null,
      },
    },
  }],
  'purple sun of shyish': [{
    ...CHRISTMAS_COUNTDOWN_2026,
    replaces: {
      'END GIVEN FORM': {
        name: 'END GIVEN FORM',
        timing: 'End of Any Turn',
        lore_text: '',
        declare: 'You must use this ability. Pick the closest unit (friendly or enemy) within 6" of this MANIFESTATION to be the target.',
        effect: 'If the target is within 3" of this MANIFESTATION, inflict 3 mortal damage on the target. Otherwise, inflict D3 mortal damage on the target.',
        bullets: [],
        phase_key: null,
      },
    },
  }],
};

const storeKey = (unitName) => `aos-alt-rules-${String(unitName || '').toLowerCase()}`;

export function alternatesFor(unit) {
  return ALTERNATE_RULES[String(unit?.name || '').toLowerCase()] || [];
}

export function loadAltChoice(unit) {
  try { return localStorage.getItem(storeKey(unit?.name)) || ''; } catch { return ''; }
}

export function saveAltChoice(unit, id) {
  try {
    if (id) localStorage.setItem(storeKey(unit?.name), id);
    else localStorage.removeItem(storeKey(unit?.name));
  } catch { /* storage unavailable */ }
}

// Official abilities with the chosen version's replacements swapped in.
export function applyAlternate(abilities, version) {
  if (!version) return abilities;
  return abilities.map((ab) => {
    const rep = version.replaces[String(ab.name || '').toUpperCase()];
    return rep ? { ...rep, _alt: version.label } : ab;
  });
}
