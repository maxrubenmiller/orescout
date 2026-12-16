import type { Assessment, RuleSetAssessment } from './types';

/** The Mining Law rule set: gold and the other locatable minerals. The only one modelled today. */
export const LOCATABLE = 'locatable';

/**
 * The rule set the result card and map pin are drawn from. Today every assessment carries exactly
 * one rule set ('locatable'). When rockhound rule sets arrive, the card and pin show ALL of them as a
 * split badge (one segment per rule set) — this helper is the place that stops being enough.
 */
export function primaryRuleSet(a: Assessment): RuleSetAssessment {
  return a.rules.find((r) => r.regime === LOCATABLE) ?? a.rules[0];
}

/** True when any rule set saved in `snapshot` now has a different verdict in `live`. */
export function verdictChanged(snapshot: Assessment, live: Assessment): boolean {
  return snapshot.rules.some((s) => {
    const l = live.rules.find((r) => r.regime === s.regime);
    return l == null || l.collectingStatus !== s.collectingStatus || l.ambiguityType !== s.ambiguityType;
  });
}
