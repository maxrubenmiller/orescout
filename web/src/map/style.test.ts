import { describe, expect, it } from 'vitest';
import type { LayerSpecification, VectorSourceSpecification } from 'maplibre-gl';
import { buildStyle, CLAIMS_MINZOOM, LOWZOOM_SPLIT, MRDS_MINZOOM, WATERWAYS_MINZOOM } from './style';

const style = buildStyle('topo');
const vectorSources = Object.entries(style.sources).filter(([, s]) => s.type === 'vector') as
  [string, VectorSourceSpecification][];
const layersOf = (source: string) =>
  style.layers.filter((l): l is LayerSpecification & { source: string } => 'source' in l && l.source === source);
const minLayerZoom = (source: string) => Math.min(...layersOf(source).map((l) => l.minzoom ?? 0));

describe('tile source zoom ranges', () => {
  it('no vector source starts below the earliest zoom any of its layers can draw', () => {
    for (const [id, src] of vectorSources) {
      expect(layersOf(id).length, `${id} has layers`).toBeGreaterThan(0);
      expect(src.minzoom ?? 0, id).toBeLessThanOrEqual(minLayerZoom(id));
    }
  });

  it('claims, waterways and MRDS start exactly where their layers do (no hidden parent fetches)', () => {
    for (const [id, want] of [['claims', CLAIMS_MINZOOM], ['waterways', WATERWAYS_MINZOOM], ['mrds', MRDS_MINZOOM]] as const) {
      const src = style.sources[id] as VectorSourceSpecification;
      expect(src.minzoom, id).toBe(want);
      expect(minLayerZoom(id), id).toBe(want);
    }
    expect([CLAIMS_MINZOOM, WATERWAYS_MINZOOM, MRDS_MINZOOM]).toEqual([9, 10, 8]);
  });

  it('keeps the legality split at zoom 9: generalized below, detailed from 9', () => {
    expect(LOWZOOM_SPLIT).toBe(9);
    for (const id of ['legality_lowzoom', 'legality_outline_lowzoom']) {
      const src = style.sources[id] as VectorSourceSpecification;
      expect([src.minzoom, src.maxzoom], id).toEqual([0, 9]);
      for (const l of layersOf(id)) expect(l.maxzoom, l.id).toBe(9);
    }
    for (const id of ['legality', 'legality_outline']) {
      const src = style.sources[id] as VectorSourceSpecification;
      expect([src.minzoom, src.maxzoom], id).toEqual([9, 14]);
      for (const l of layersOf(id)) expect(l.minzoom, l.id).toBe(9);
    }
  });
});
