// Pure helpers shared by the Edge Function (Deno) and the Node unit tests.

/** Our photo organ vocabulary -> Pl@ntNet organ values (leaf, flower, fruit, bark, auto). */
export function plantnetOrgan(organ) {
  return { leaf: 'leaf', flower: 'flower', fruit: 'fruit', bark: 'bark', trunk_at_1_37m: 'bark' }[organ] ?? 'auto';
}

/**
 * Pl@ntNet /v2/identify response -> contract v1 candidates (top `max`), plus genus-level
 * candidates whose summed species scores reach `genusThreshold` when no species does.
 * Scores are the service's own ranking scores, not probabilities.
 */
export function toCandidates(body, { max = 5, genusThreshold = 0.5 } = {}) {
  const results = Array.isArray(body?.results) ? body.results : [];
  const clip = (s, n) => (typeof s === 'string' ? s.slice(0, n) : undefined);
  const round = (x) => Math.max(0, Math.min(1, Math.round(Number(x) * 1e4) / 1e4));
  const species = results
    .filter((r) => r?.species?.scientificNameWithoutAuthor && Number.isFinite(Number(r.score)))
    .map((r) => {
      const c = {
        scientific_name: clip(r.species.scientificNameWithoutAuthor, 200),
        rank: 'species',
        score: round(r.score),
        family: clip(r.species.family?.scientificNameWithoutAuthor, 100),
        genus: clip(r.species.genus?.scientificNameWithoutAuthor, 100),
        authorship: clip(r.species.scientificNameAuthorship, 200)
      };
      const names = (r.species.commonNames ?? []).filter((n) => typeof n === 'string').slice(0, 10).map((n) => n.slice(0, 100));
      if (names.length) c.common_names = names;
      if (r.gbif?.id && /^[0-9]+$/.test(String(r.gbif.id))) c.gbif_key = String(r.gbif.id);
      for (const k of Object.keys(c)) if (c[k] === undefined || c[k] === '') delete c[k];
      return c;
    });
  const out = species.slice(0, max);
  if (!species.length || species[0].score >= genusThreshold) return out;
  const genera = new Map();
  for (const s of species) if (s.genus) {
    const g = genera.get(s.genus) ?? { scientific_name: s.genus, rank: 'genus', score: 0, family: s.family };
    g.score = round(g.score + s.score); genera.set(s.genus, g);
  }
  const strong = [...genera.values()].filter((g) => g.score >= genusThreshold).sort((a, b) => b.score - a.score);
  for (const g of strong) { if (!g.family) delete g.family; }
  return [...strong, ...out].slice(0, 10);
}
