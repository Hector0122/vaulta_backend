import { matchPerson, rankPeople } from './match';

/** A 128-number face: `base` everywhere, shifted by `delta` in the first numbers. */
const enc = (base: number, delta = 0): number[] =>
  Array.from({ length: 128 }, (_, i) => base + (i < 16 ? delta : 0));

describe('matchPerson', () => {
  it('names someone with hundreds of varied photos from the few that look like this one', () => {
    // 500 photos spread far apart (ages, angles): the face is far from their average…
    const hector = {
      personName: 'Héctor',
      encodings: Array.from({ length: 500 }, (_, i) => enc(0.1, i * 0.01)),
    };
    const face = enc(0.1, 0.005);
    const toAll =
      hector.encodings.reduce(
        (s, ref) => s + Math.hypot(...ref.map((v, i) => v - face[i])),
        0,
      ) / hector.encodings.length;
    expect(toAll).toBeGreaterThan(0.45); // …so the old average rule left it for review
    expect(matchPerson(face, [hector])).toBe('Héctor');
  });

  it('does not name a face that is far from everyone, or about as close to two people', () => {
    const ana = { personName: 'Ana', encodings: [enc(0.1), enc(0.1)] };
    const luis = { personName: 'Luis', encodings: [enc(0.5)] };
    expect(matchPerson(enc(0.11), [ana, luis])).toBe('Ana');
    expect(matchPerson(enc(0.3), [ana, luis])).toBeUndefined();
    const sister = { personName: 'Eva', encodings: [enc(0.12)] };
    expect(matchPerson(enc(0.11), [ana, sister])).toBeUndefined();
    expect(matchPerson(enc(0.11), [])).toBeUndefined();
  });

  it('one wrongly named photo is not enough to name a stranger', () => {
    const stranger = enc(0.9);
    const ana = {
      personName: 'Ana',
      encodings: [enc(0.1), enc(0.1), enc(0.1), enc(0.1), stranger],
    };
    expect(matchPerson(stranger, [ana])).toBeUndefined();
  });

  it('ranks people from most to least similar', () => {
    const people = [
      { personName: 'Luis', encodings: [enc(0.5)] },
      { personName: 'Ana', encodings: [enc(0.1)] },
      { personName: 'Nadie', encodings: [] },
    ];
    expect(rankPeople(enc(0.12), people).map((r) => r.personName)).toEqual([
      'Ana',
      'Luis',
    ]);
  });
});
