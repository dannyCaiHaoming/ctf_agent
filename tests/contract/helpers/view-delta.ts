import { WORKBOOK_SLOTS } from '../../../apps/launcher/src/experience-store.js';

/** The challenge list a visible base turns into once an entry-level delta is applied (headers, removals, upserts). */
export function applyViewDelta(base: any, delta: any): any[] {
  const removed = new Set<number>(delta.removed), headers = new Map<string, any>((delta.challenges ?? []).map((h: any) => [h.challenge, h]));
  const gone = new Set<string>(delta.removed_challenges ?? []);
  const names = [...base.challenges.map((c: any) => c.challenge), ...[...headers.keys()].filter(k => !base.challenges.some((c: any) => c.challenge === k))].filter(k => !gone.has(k));
  return names.map(name => {
    const old = base.challenges.find((c: any) => c.challenge === name) ?? {challenge: name};
    const {slots: oldSlots, ...oldHeader} = old;
    const header = headers.get(name) ?? oldHeader;
    if (header.collapsed) return header;
    const slots = Object.fromEntries(WORKBOOK_SLOTS.map(slot => {
      const kept = (oldSlots?.[slot] ?? []).filter((e: any) => !removed.has(e.id));
      for (const {challenge, slot: s, ...e} of delta.upserted) if (challenge === name && s === slot) { const i = kept.findIndex((k: any) => k.id === e.id); if (i >= 0) kept[i] = e; else kept.push(e); }
      return [slot, kept];
    }));
    return {...header, slots};
  });
}
