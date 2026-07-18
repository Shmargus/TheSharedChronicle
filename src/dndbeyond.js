const ABILITIES = [
  { id: 1, key: 'strength', label: 'STR' },
  { id: 2, key: 'dexterity', label: 'DEX' },
  { id: 3, key: 'constitution', label: 'CON' },
  { id: 4, key: 'intelligence', label: 'INT' },
  { id: 5, key: 'wisdom', label: 'WIS' },
  { id: 6, key: 'charisma', label: 'CHA' }
];

const SKILLS = [
  ['Acrobatics', 'acrobatics', 'DEX'], ['Animal Handling', 'animal-handling', 'WIS'],
  ['Arcana', 'arcana', 'INT'], ['Athletics', 'athletics', 'STR'], ['Deception', 'deception', 'CHA'],
  ['History', 'history', 'INT'], ['Insight', 'insight', 'WIS'], ['Intimidation', 'intimidation', 'CHA'],
  ['Investigation', 'investigation', 'INT'], ['Medicine', 'medicine', 'WIS'], ['Nature', 'nature', 'INT'],
  ['Perception', 'perception', 'WIS'], ['Performance', 'performance', 'CHA'], ['Persuasion', 'persuasion', 'CHA'],
  ['Religion', 'religion', 'INT'], ['Sleight of Hand', 'sleight-of-hand', 'DEX'],
  ['Stealth', 'stealth', 'DEX'], ['Survival', 'survival', 'WIS']
].map(([name, key, ability]) => ({ name, key, ability }));

const ABILITY_CHOICE_IDS = Object.fromEntries(ABILITIES.map((ability, index) => [3520 + index, ability.label]));

const ALIGNMENTS = {
  1: 'Lawful Good',
  2: 'Neutral Good',
  3: 'Chaotic Good',
  4: 'Lawful Neutral',
  5: 'Neutral',
  6: 'Chaotic Neutral',
  7: 'Lawful Evil',
  8: 'Neutral Evil',
  9: 'Chaotic Evil'
};

function parseDndBeyondUrl(input) {
  let value = String(input || '').trim();
  if (!value) throw Object.assign(new Error('Paste a D&D Beyond character or monster link first.'), { status: 400 });
  if (/^(?:www\.)?dndbeyond\.com\//i.test(value)) value = `https://${value}`;

  let url;
  try {
    url = new URL(value);
  } catch {
    throw Object.assign(new Error('This is not a valid D&D Beyond link.'), { status: 400 });
  }

  const host = url.hostname.toLowerCase();
  if (host !== 'dndbeyond.com' && host !== 'www.dndbeyond.com') {
    throw Object.assign(new Error('Use a link from dndbeyond.com.'), { status: 400 });
  }

  const characterMatch = url.pathname.match(/^\/characters\/(\d+)(?:\/|$)/i);
  const pdfMatch = url.pathname.match(/^\/sheet-pdfs\/[^/]*_(\d+)\.pdf$/i);
  const monsterMatch = url.pathname.match(/^\/monsters\/(\d+)(?:-[^/]+)?(?:\/|$)/i);
  const characterId = characterMatch?.[1] || pdfMatch?.[1];
  if (characterId) {
    return { id: characterId, sourceType: 'character', sheetUrl: `https://www.dndbeyond.com/characters/${characterId}` };
  }
  if (monsterMatch) {
    return { id: monsterMatch[1], sourceType: 'monster', sheetUrl: `https://www.dndbeyond.com${url.pathname.replace(/\/$/, '')}` };
  }
  throw Object.assign(new Error('Use a D&D Beyond character sheet or monster stat-block link.'), { status: 400 });
}

function parseCharacterUrl(input) {
  const parsed = parseDndBeyondUrl(input);
  if (parsed.sourceType !== 'character') throw Object.assign(new Error('This link points to a monster, not a character sheet.'), { status: 400 });
  return parsed;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function compactText(value, maxLength = 4000) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function unique(values) {
  return [...new Set(values.filter(Boolean).map((value) => String(value).trim()).filter(Boolean))];
}

function decodeHtml(value) {
  const named = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', ndash: '–', mdash: '—', minus: '−', quot: '"' };
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/&([a-z]+);/gi, (match, name) => named[name.toLowerCase()] ?? match);
}

function htmlToText(html) {
  return decodeHtml(String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(?:h[1-6]|p|div|section|article|li|dt|dd)>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .split(/\n+/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

function metaContent(html, property) {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const first = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i'));
  const second = html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i'));
  return decodeHtml(first?.[1] || second?.[1] || '');
}

function lineValue(textValue, label, stops = '') {
  const stopPattern = stops || '\\n';
  return compactText(textValue.match(new RegExp(`(?:^|\\n)${label}\\s+(.+?)(?=${stopPattern}|$)`, 'i'))?.[1], 500);
}

function parseSpeed(speedText) {
  const speed = { walk: 0, fly: 0, swim: 0, climb: 0, burrow: 0 };
  const first = Number(speedText.match(/(\d+)\s*ft/i)?.[1]) || 0;
  speed.walk = first;
  for (const kind of ['fly', 'swim', 'climb', 'burrow']) speed[kind] = Number(speedText.match(new RegExp(`${kind}\\s+(\\d+)\\s*ft`, 'i'))?.[1]) || 0;
  return speed;
}

function parseMonsterActions(statText) {
  const headings = ['Actions', 'Bonus Actions', 'Reactions', 'Legendary Actions'];
  const endHeadings = [...headings, 'Habitat:', 'Treasure:', 'Comments'];
  const actions = [];
  headings.forEach((heading) => {
    const marker = new RegExp(`(?:^|\\n)${heading}\\n`, 'i'); const found = marker.exec(statText); if (!found) return;
    const start = found.index + found[0].length; let end = statText.length;
    endHeadings.filter((candidate) => candidate !== heading).forEach((candidate) => {
      const next = statText.slice(start).search(new RegExp(`(?:^|\\n)${candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\n|\\s)`, 'i'));
      if (next >= 0) end = Math.min(end, start + next);
    });
    statText.slice(start, end).split('\n').forEach((line) => {
      const match = line.match(/^([^.!?]{2,80})\.\s+(.+)$/); if (!match || actions.length >= 10) return;
      actions.push({ category: heading, name: compactText(match[1], 80), description: compactText(match[2], 500) });
    });
  });
  return actions;
}

function summarizeMonster(html, source, importedAt = new Date().toISOString()) {
  const h1 = String(html || '').match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (!h1) throw Object.assign(new Error('D&D Beyond did not return a public monster stat block.'), { status: 502 });
  const name = compactText(htmlToText(h1[1]), 120);
  const commentsIndex = html.search(/<h2\b[^>]*>\s*Comments\s*<\/h2>/i);
  const statHtml = html.slice(h1.index, commentsIndex > h1.index ? commentsIndex : undefined);
  const statText = htmlToText(statHtml);
  const typeLine = compactText(statText.match(/(?:^|\n)(Tiny|Small|Medium|Large|Huge|Gargantuan)\s+([^\n]+)/i)?.[0], 180).replace(/^\s+/, '');
  const typeParts = typeLine.match(/^(Tiny|Small|Medium|Large|Huge|Gargantuan)\s+(.+?)(?:,\s*(.+))?$/i) || [];
  const abilityScores = Object.fromEntries(ABILITIES.map(({ label }) => [label, Number(statText.match(new RegExp(`\\b${label}\\s+(\\d{1,2})\\b`, 'i'))?.[1]) || 0]));
  const speedText = compactText(statText.match(/(?:^|\n)Speed\s+([^\n]+)/i)?.[1], 160);
  const hitPoints = Number(statText.match(/(?:^|\n)HP\s+(\d+)/i)?.[1]) || null;
  const hitPointFormula = compactText(statText.match(/(?:^|\n)HP\s+\d+\s*\(([^)]+)\)/i)?.[1], 80);
  const armorClass = Number(statText.match(/(?:^|\n)AC\s+(\d+)/i)?.[1]) || null;
  const initiative = compactText(statText.match(/\bInitiative\s+([+−-]?\d+)/i)?.[1], 20);
  const challengeRating = compactText(statText.match(/(?:^|\n)CR\s+([^\s(]+)/i)?.[1], 30);
  const skills = lineValue(statText, 'Skills');
  const senses = lineValue(statText, 'Senses');
  const languagesText = lineValue(statText, 'Languages');
  const actions = parseMonsterActions(statText);
  return {
    characterId: String(source.id), sourceType: 'monster', sheetUrl: source.sheetUrl, readonlyUrl: source.sheetUrl,
    importedAt, sourceModifiedAt: null, name,
    avatar: metaContent(html, 'og:image'), themeColor: '', level: 0, classes: [], classesText: challengeRating ? `CR ${challengeRating}` : 'Monster',
    species: [typeParts[1], typeParts[2]].filter(Boolean).join(' '), background: '', alignment: typeParts[3] || '', faith: '', xp: 0,
    proficiencyBonus: Number(statText.match(/\bPB\s+\+(\d+)/i)?.[1]) || null,
    hitPoints, hitPointFormula, temporaryHitPoints: 0, armorClass, initiative, challengeRating, typeLine,
    abilityScores, speeds: parseSpeed(speedText), speedText, skills, senses,
    languages: languagesText && languagesText.toLowerCase() !== 'none' ? languagesText.split(/[,;]/).map((item) => item.trim()).filter(Boolean) : [],
    proficiencies: skills ? skills.split(/[,;]/).map((item) => item.trim()).filter(Boolean) : [],
    inventory: [], spellNames: [], featureNames: [], actionNames: actions.map((action) => action.name), actions,
    conditions: [], appearance: {}, traits: {}, story: {}, counts: { inventory: 0, spells: 0, features: 0, actions: actions.length }
  };
}

function flattenModifiers(modifiers = {}) {
  return Object.values(modifiers).flatMap((group) => list(group));
}

function chosenComponentIds(data) {
  return new Set(Object.values(data.choices || {}).flatMap((group) => list(group)).map((choice) => Number(choice.componentId)).filter(Boolean));
}

function isActiveModifier(modifier, selectedComponents) {
  if (modifier.isGranted === true) return true;
  return modifier.isGranted === false && selectedComponents.has(Number(modifier.componentId));
}

function modifierNumber(modifier) {
  return Number(modifier.fixedValue ?? modifier.value) || 0;
}

function calculateAbilityScores(data, modifiers) {
  const choiceBonuses = Object.fromEntries(ABILITIES.map(({ label }) => [label, 0]));
  Object.values(data.choices || {}).flatMap((group) => list(group)).forEach((choice) => {
    if (!/choose an ability score/i.test(String(choice.label || ''))) return;
    const label = ABILITY_CHOICE_IDS[Number(choice.optionValue)];
    if (label) choiceBonuses[label] += 1;
  });
  return Object.fromEntries(ABILITIES.map((ability) => {
    const base = Number(list(data.stats).find((stat) => stat.id === ability.id)?.value) || 0;
    const manualBonus = Number(list(data.bonusStats).find((stat) => stat.id === ability.id)?.value) || 0;
    const override = list(data.overrideStats).find((stat) => stat.id === ability.id)?.value;
    const modifierBonus = modifiers
      .filter((modifier) => modifier.isGranted === true && modifier.type === 'bonus' && modifier.subType === `${ability.key}-score`)
      .reduce((total, modifier) => total + modifierNumber(modifier), 0);
    const natural = base + manualBonus + modifierBonus + choiceBonuses[ability.label];
    const setScore = modifiers.filter((modifier) => modifier.isGranted === true && modifier.type === 'set' && modifier.subType === `${ability.key}-score`).reduce((score, modifier) => Math.max(score, modifierNumber(modifier)), 0);
    return [ability.label, override !== null && override !== undefined ? Number(override) : Math.max(natural, setScore)];
  }));
}

function signed(value) {
  return `${value >= 0 ? '+' : ''}${value}`;
}

function calculateArmorClass(data, modifiers, abilityModifiers, selectedComponents) {
  const equipped = list(data.inventory).filter((item) => item?.equipped);
  const shields = equipped.filter((item) => /shield/i.test(item?.definition?.type || item?.definition?.name || ''));
  const armor = equipped.find((item) => /armor/i.test(item?.definition?.type || '') && !/shield/i.test(item?.definition?.type || ''));
  let armorClass = 10 + abilityModifiers.DEX;
  if (armor) {
    const base = Number(armor.definition?.armorClass) || 10;
    const type = String(armor.definition?.type || '');
    armorClass = base + (/light/i.test(type) ? abilityModifiers.DEX : /medium/i.test(type) ? Math.min(2, abilityModifiers.DEX) : 0);
  } else {
    const unarmored = modifiers.find((modifier) => isActiveModifier(modifier, selectedComponents) && modifier.type === 'set' && modifier.subType === 'unarmored-armor-class');
    if (unarmored?.statId) armorClass += abilityModifiers[ABILITIES.find((ability) => ability.id === Number(unarmored.statId))?.label] || 0;
    const fixed = modifiers.filter((modifier) => isActiveModifier(modifier, selectedComponents) && modifier.type === 'set' && modifier.subType === 'armor-class').reduce((value, modifier) => Math.max(value, modifierNumber(modifier)), 0);
    if (fixed) armorClass = fixed;
    // D&D Beyond can mark a selected armor loadout through character values while
    // leaving the legacy inventory `equipped` flag false. Its displayed fallback
    // in that case is the armor's base AC, so preserve the higher sheet value.
    const availableArmorBase = list(data.inventory).filter((item) => /armor/i.test(item?.definition?.type || '') && !/shield/i.test(item?.definition?.type || '')).reduce((value, item) => Math.max(value, Number(item.definition?.armorClass) || 0), 0);
    armorClass = Math.max(armorClass, availableArmorBase);
  }
  armorClass += shields.reduce((total, shield) => total + (Number(shield.definition?.armorClass) || 2), 0);
  armorClass += modifiers.filter((modifier) => isActiveModifier(modifier, selectedComponents) && modifier.type === 'bonus' && modifier.subType === 'armor-class' && !compactText(modifier.restriction)).reduce((total, modifier) => total + modifierNumber(modifier), 0);
  return armorClass;
}

function calculateCoreStats(data, modifiers, abilityScores, level, speeds) {
  const selectedComponents = chosenComponentIds(data);
  const active = modifiers.filter((modifier) => isActiveModifier(modifier, selectedComponents));
  const proficiencyBonus = level ? Math.ceil(level / 4) + 1 : 0;
  const abilityModifiers = Object.fromEntries(Object.entries(abilityScores).map(([label, score]) => [label, Math.floor((score - 10) / 2)]));
  const savingThrows = Object.fromEntries(ABILITIES.map((ability) => {
    const proficient = active.some((modifier) => modifier.type === 'proficiency' && modifier.subType === `${ability.key}-saving-throws`);
    const bonus = active.filter((modifier) => modifier.type === 'bonus' && [`${ability.key}-saving-throws`, 'saving-throws'].includes(modifier.subType) && !compactText(modifier.restriction)).reduce((total, modifier) => total + modifierNumber(modifier), 0);
    return [ability.label, { value: abilityModifiers[ability.label] + (proficient ? proficiencyBonus : 0) + bonus, proficient }];
  }));
  const skills = SKILLS.map((skill) => {
    const expertise = active.some((modifier) => modifier.type === 'expertise' && modifier.subType === skill.key);
    const proficient = expertise || active.some((modifier) => modifier.type === 'proficiency' && modifier.subType === skill.key);
    const half = !proficient && active.some((modifier) => modifier.type === 'half-proficiency' && ['ability-checks', skill.key].includes(modifier.subType));
    const bonus = active.filter((modifier) => modifier.type === 'bonus' && [skill.key, `${skill.key}-checks`, 'ability-checks'].includes(modifier.subType) && !compactText(modifier.restriction)).reduce((total, modifier) => total + modifierNumber(modifier), 0);
    const multiplier = expertise ? 2 : proficient ? 1 : half ? 0.5 : 0;
    return { name: skill.name, ability: skill.ability, value: abilityModifiers[skill.ability] + Math.floor(proficiencyBonus * multiplier) + bonus, proficiency: expertise ? 'expertise' : proficient ? 'proficient' : half ? 'half' : 'none' };
  });
  const initiativeBonus = active.filter((modifier) => modifier.type === 'bonus' && modifier.subType === 'initiative' && !compactText(modifier.restriction)).reduce((total, modifier) => total + modifierNumber(modifier), 0);
  const initiativeValue = abilityModifiers.DEX + initiativeBonus;
  const proficiencyNames = (matcher) => unique(active.filter((modifier) => modifier.type === 'proficiency' && matcher(modifier)).map((modifier) => modifier.friendlySubtypeName || modifier.subType));
  return {
    proficiencyBonus,
    abilityModifiers,
    armorClass: calculateArmorClass(data, modifiers, abilityModifiers, selectedComponents),
    initiative: { value: initiativeValue, display: signed(initiativeValue), advantage: active.some((modifier) => modifier.type === 'advantage' && modifier.subType === 'initiative') },
    savingThrows,
    skills,
    passiveSenses: Object.fromEntries(['Perception', 'Investigation', 'Insight'].map((name) => [name, 10 + (skills.find((skill) => skill.name === name)?.value || 0)])),
    speedText: unique(Object.entries(speeds).filter(([, value]) => Number(value)).map(([kind, value]) => `${kind === 'walk' ? '' : `${kind} `}${value} ft.`)).join(', '),
    proficiencies: {
      armor: proficiencyNames((modifier) => /armor/i.test(modifier.subType) || /armor/i.test(modifier.friendlySubtypeName || '')),
      weapons: proficiencyNames((modifier) => /weapon/i.test(modifier.subType) || /weapon/i.test(modifier.friendlySubtypeName || '')),
      tools: proficiencyNames((modifier) => /tool/i.test(modifier.subType) || /tool/i.test(modifier.friendlySubtypeName || ''))
    },
    languages: unique([
      ...active.filter((modifier) => modifier.type === 'language').map((modifier) => modifier.friendlySubtypeName || modifier.subType),
      ...list(data.customProficiencies).filter((item) => /language/i.test(item?.type || item?.group || '')).map((item) => item.name)
    ])
  };
}

function collectDefinitionNames(groups) {
  return unique(list(groups).flatMap((group) => list(group?.spells || group)).map((item) => item?.definition?.name || item?.name));
}

function summarizeCharacter(data, sheetUrl, importedAt = new Date().toISOString()) {
  if (!data || !data.id || !compactText(data.name, 120)) {
    throw Object.assign(new Error('D&D Beyond did not return a complete character.'), { status: 502 });
  }

  const modifiers = flattenModifiers(data.modifiers);
  const classes = list(data.classes).map((entry) => ({
    name: compactText(entry?.definition?.name, 80),
    subclass: compactText(entry?.subclassDefinition?.name, 100),
    level: Number(entry?.level) || 0,
    hitDie: Number(entry?.definition?.hitDice) || null
  })).filter((entry) => entry.name && entry.level);
  const level = classes.reduce((total, entry) => total + entry.level, 0);
  const inventory = list(data.inventory).map((item) => ({
    name: compactText(item?.definition?.name, 160),
    quantity: Number(item?.quantity) || 1,
    equipped: Boolean(item?.equipped),
    attuned: Boolean(item?.isAttuned)
  })).filter((item) => item.name);

  const spellNames = unique([
    ...collectDefinitionNames(Object.values(data.spells || {})),
    ...collectDefinitionNames(data.classSpells)
  ]);
  const featureNames = unique([
    ...list(data.feats).map((item) => item?.definition?.name),
    ...list(data.features).map((item) => item?.definition?.name || item?.name),
    ...list(data.race?.racialTraits).map((item) => item?.definition?.name)
  ]);
  const actionNames = unique(Object.values(data.actions || {}).flatMap((group) => list(group)).map((item) => item?.name || item?.definition?.name));
  const speeds = data.race?.weightSpeeds?.override || data.race?.weightSpeeds?.normal || {};
  const abilityScores = calculateAbilityScores(data, modifiers);
  const normalizedSpeeds = {
    walk: Number(speeds.walk) || 0,
    fly: Number(speeds.fly) || 0,
    swim: Number(speeds.swim) || 0,
    climb: Number(speeds.climb) || 0,
    burrow: Number(speeds.burrow) || 0
  };
  const core = calculateCoreStats(data, modifiers, abilityScores, level, normalizedSpeeds);
  const constitutionModifier = Math.floor(((Number(abilityScores.CON) || 10) - 10) / 2);
  const calculatedHitPoints = (Number(data.baseHitPoints) || 0) + (Number(data.bonusHitPoints) || 0) + (constitutionModifier * level);
  const hitPoints = data.overrideHitPoints ?? calculatedHitPoints;
  const currentHitPoints = Math.max(0, Math.min(Number(hitPoints) || 0, (Number(hitPoints) || 0) - (Number(data.removedHitPoints) || 0)));

  return {
    characterId: String(data.id),
    sheetUrl,
    readonlyUrl: compactText(data.readonlyUrl, 500) || sheetUrl,
    importedAt,
    sourceModifiedAt: data.dateModified || null,
    name: compactText(data.name, 120),
    avatar: compactText(data.decorations?.avatarUrl || data.avatarUrl || data.race?.portraitAvatarUrl || data.race?.avatarUrl, 700),
    themeColor: compactText(data.decorations?.themeColor?.themeColor, 20),
    level,
    classes,
    classesText: classes.map((entry) => `${entry.name} ${entry.level}`).join(' / '),
    species: compactText(data.race?.fullName || data.race?.baseRaceName, 120),
    background: compactText(data.background?.definition?.name, 120),
    alignment: ALIGNMENTS[data.alignmentId] || '',
    faith: compactText(data.faith, 160),
    xp: Number(data.currentXp) || 0,
    proficiencyBonus: core.proficiencyBonus || null,
    hitPoints: Number(hitPoints) || null,
    currentHitPoints: Number(hitPoints) ? currentHitPoints : null,
    temporaryHitPoints: Number(data.temporaryHitPoints) || 0,
    abilityScores,
    abilityModifiers: core.abilityModifiers,
    armorClass: core.armorClass,
    initiative: core.initiative,
    savingThrows: core.savingThrows,
    skills: core.skills,
    passiveSenses: core.passiveSenses,
    speeds: normalizedSpeeds,
    speedText: core.speedText,
    languages: core.languages,
    proficiencies: core.proficiencies,
    inventory,
    spellNames,
    featureNames,
    actionNames,
    conditions: unique(list(data.conditions).map((condition) => condition?.name || condition?.definition?.name)),
    appearance: {
      gender: compactText(data.gender, 80),
      age: data.age ?? null,
      hair: compactText(data.hair, 100),
      eyes: compactText(data.eyes, 100),
      skin: compactText(data.skin, 100),
      height: compactText(data.height, 80),
      weight: data.weight ?? null,
      description: compactText(data.traits?.appearance)
    },
    traits: {
      personality: compactText(data.traits?.personalityTraits),
      ideals: compactText(data.traits?.ideals),
      bonds: compactText(data.traits?.bonds),
      flaws: compactText(data.traits?.flaws)
    },
    story: {
      backstory: compactText(data.notes?.backstory, 8000),
      allies: compactText(data.notes?.allies),
      enemies: compactText(data.notes?.enemies),
      organizations: compactText(data.notes?.organizations),
      otherNotes: compactText(data.notes?.otherNotes, 8000)
    },
    counts: {
      inventory: inventory.length,
      spells: spellNames.length,
      features: featureNames.length,
      actions: actionNames.length
    }
  };
}

async function importCharacter(input, fetchImpl = fetch) {
  const source = parseDndBeyondUrl(input);
  const { id, sheetUrl } = source;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let response;

  try {
    const fetchUrl = source.sourceType === 'monster'
      ? sheetUrl
      : `https://character-service.dndbeyond.com/character/v5/character/${id}?includeCustomItems=true`;
    response = await fetchImpl(fetchUrl, {
      signal: controller.signal,
      headers: {
        Accept: source.sourceType === 'monster' ? 'text/html,application/xhtml+xml' : 'application/json, text/plain, */*',
        Origin: 'https://www.dndbeyond.com',
        Referer: 'https://www.dndbeyond.com/',
        'User-Agent': 'Mozilla/5.0 SharedChronicle/1.0'
      }
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw Object.assign(new Error('D&D Beyond did not respond in time. Please try again.'), { status: 504 });
    }
    throw Object.assign(new Error('D&D Beyond could not be reached.'), { status: 502 });
  } finally {
    clearTimeout(timeout);
  }

  if (response.status === 401 || response.status === 403) {
    throw Object.assign(new Error(source.sourceType === 'monster' ? 'This monster stat block is not publicly available.' : 'This sheet is not public. Set Character Privacy to Public and try again.'), { status: 400 });
  }
  if (response.status === 404) {
    throw Object.assign(new Error(`This D&D Beyond ${source.sourceType} does not exist.`), { status: 404 });
  }
  if (!response.ok) {
    throw Object.assign(new Error(`D&D Beyond could not import the sheet (status ${response.status}).`), { status: 502 });
  }

  if (source.sourceType === 'monster') {
    const html = await response.text().catch(() => '');
    return summarizeMonster(html, source);
  }

  const payload = await response.json().catch(() => null);
  if (!payload?.success || !payload.data) {
    throw Object.assign(new Error(payload?.message || 'D&D Beyond did not return a usable sheet.'), { status: 502 });
  }
  return summarizeCharacter(payload.data, sheetUrl);
}

module.exports = { ABILITIES, importCharacter, parseCharacterUrl, parseDndBeyondUrl, summarizeCharacter, summarizeMonster };
