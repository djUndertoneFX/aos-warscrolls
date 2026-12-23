// Extracts a faction's Armies of Renown from a saved Wahapedia faction page
// (https://wahapedia.ru/aos4/factions/<slug>/) into backend/data/armies-of-renown.json,
// replacing that faction's entries. An AoR is an h2 section whose content has a
// "ROSTER OPTIONS" box; its h3 subsections (Battle Traits, Heroic Traits, Artefacts of
// Power, "<AoR> Spell Lore", ...) hold the ability cards.
//
//   node tools/extractArmiesOfRenown.js <slug> <page.html> [--dry]
const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const { parseAbilityBlock, normalizeText } = require('../scrapeRules');

const [slug, file] = process.argv.slice(2);
const dry = process.argv.includes('--dry');
if (!slug || !file) { console.error('Usage: node tools/extractArmiesOfRenown.js <slug> <page.html> [--dry]'); process.exit(1); }
const html = fs.readFileSync(file, 'utf8');
const $ = cheerio.load(html);

const SECTION_NAMES = ['Battle Traits', 'Heroic Traits', 'Artefacts of Power', 'Spell Lore', 'Prayer Lore', 'Manifestation Lore'];
const sectionKey = (t) => SECTION_NAMES.find(s => t === s || t.endsWith(' ' + s)) || t;

const h2s = $('h2').toArray();
const aors = [];
for (let i = 0; i < h2s.length; i++) {
  const name = normalizeText($(h2s[i]).text());
  // Everything between this h2 and the next one.
  const nodes = [];
  for (let n = h2s[i].nextSibling; n && n !== h2s[i + 1]; n = n.nextSibling) nodes.push(n);
  // h2s can be nested at different depths; fall back to document order between the two.
  let chunk = cheerio.load('<div id="x"></div>');
  const start = html.indexOf($.html(h2s[i]));
  const end = h2s[i + 1] ? html.indexOf($.html(h2s[i + 1]), start + 1) : html.length;
  if (start < 0 || end < 0) continue;
  const part = html.slice(start, end);
  if (!/ROSTER OPTIONS/i.test(part)) continue;
  const $p = cheerio.load(part);
  const rosterBox = $p('.Corner22_9').filter((_, e) => /ROSTER OPTIONS/i.test($p(e).text())).first();
  const rosterLines = [];
  rosterBox.find('li, b, div, br').each(() => {});
  rosterBox.clone().find('br').replaceWith('\n').end().find('li, div, p').each((_, e) => { $p(e).append('\n'); });
  const rosterText = rosterBox.clone().find('br').replaceWith('\n').end().text();
  rosterBox.find('li').each((_, e) => rosterLines.push(normalizeText($p(e).text())));
  rosterBox.find('.hi_custom, b').each((_, e) => { const t = normalizeText($p(e).text()); if (/^(REGIMENT OPTIONS|ROSTER OPTIONS)$/i.test(t) || /cannot include/i.test(t)) rosterLines.push(t); });
  // Intro: paragraphs before the first h3.
  const intro = normalizeText($p.root().clone().find('h3').nextAll().remove().end().end().find('h3').remove().end()
    .find('.Corner22, table, h2').remove().end().text()).replace(/^.*?\b/, '');
  const sections = {};
  let errata = '';
  // Section = the last h3 before the ability card in document order. Ability cards are the
  // innermost div.BreakInsideAvoid holding one .abBody (wrappers repeat the same card).
  const order = $p('*').toArray();
  const pos = new Map(order.map((e, i) => [e, i]));
  const h3s = $p('h3').toArray();
  const seen = new Set();
  $p('div.BreakInsideAvoid').each((_, el) => {
    if ($p(el).find('.abBody').length !== 1) return;
    if ($p(el).find('div.BreakInsideAvoid').filter((__, d) => $p(d).find('.abBody').length).length) return;
    const at = pos.get(el);
    const h3 = h3s.filter(h => pos.get(h) < at).pop();
    if (!h3) return;
    const current = sectionKey(normalizeText($p(h3).text()));
    if (/^(Errata|FAQ)/i.test(current)) return;
    const ab = parseAbilityBlock($p, el, true);
    if (!ab) return;
    const k = current + '|' + ab.name;
    if (seen.has(k)) return;
    seen.add(k);
    (sections[current] ||= []).push({
      name: ab.name, timing: ab.timing || '', declare: ab.declare || '', effect: ab.effect || '',
      bullets: Array.isArray(ab.bullets) ? ab.bullets : JSON.parse(ab.bullets || '[]'),
      keywords: ab.keywords || '', lore_text: ab.lore_text || ab.loreText || '', casting_value: ab.casting_value ?? null,
    });
  });
  $p('h3').filter((_, h) => /^(Errata|FAQ)/i.test(normalizeText($p(h).text()))).each((_, h) => {
    errata += normalizeText($p(h).next().text()).replace(/^(Show\s*)+/, '') + ' ';
  });
  aors.push({ faction_slug: slug, name, intro, roster_options: normalizeText(rosterText), errata: errata.trim(),
    sections, roster_lines: [...new Set(rosterLines.filter(Boolean))] });
}
for (const a of aors) console.log(a.name, Object.fromEntries(Object.entries(a.sections).map(([k, v]) => [k, v.length])), a.roster_lines.length + ' roster lines');
if (!dry && aors.length) {
  const fn = path.join(__dirname, '..', 'data', 'armies-of-renown.json');
  const all = JSON.parse(fs.readFileSync(fn, 'utf8')).filter(a => a.faction_slug !== slug);
  fs.writeFileSync(fn, JSON.stringify([...all, ...aors], null, 1) + '\n');
  console.log(`Wrote ${aors.length} for ${slug} (${all.length + aors.length} total)`);
}
