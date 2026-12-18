import { betterName, matchPerson, rankPeople, type NamedFace } from './match';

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

  it('uses the limits of the engine that made the face', () => {
    const unit = (i: number) =>
      Array.from({ length: 512 }, (_, k) => (k === i ? 1 : 0));
    const ana = { personName: 'Ana', encodings: [unit(0)] };
    // Two unit vectors at 90° are √2 ≈ 1.41 apart: too far for 512 too.
    expect(matchPerson(unit(1), [ana])).toBeUndefined();
    const close = unit(0).map((v, k) => (k === 1 ? 0.9 : v));
    const n = Math.hypot(...close);
    // ≈0.72 apart: names under the 512 limit (1.0), over the 128 one (0.45).
    expect(
      matchPerson(
        close.map((v) => v / n),
        [ana],
      ),
    ).toBe('Ana');
  });

  it('never compares old 128-number faces with new 512-number ones', () => {
    const ana = { personName: 'Ana', encodings: [enc(0.1)] };
    const new512 = Array.from({ length: 512 }, () => 0.1);
    expect(rankPeople(new512, [ana])).toEqual([]);
    expect(matchPerson(new512, [ana])).toBeUndefined();
    expect(
      matchPerson(new512, [
        { personName: 'Ana', encodings: [enc(0.1), new512] },
      ]),
    ).toBe('Ana');
  });
});

describe('betterName', () => {
  let n = 0;
  const face = (
    personName: string,
    encoding: number[],
    photoId = `p${n++}`,
  ): NamedFace => ({
    id: `f${n++}`,
    photoId,
    personName,
    encoding,
  });
  const dante = [0, 0.01, 0.02].map((d) => face('Dante', enc(0.5, d)));
  const julieta = [0, 0.01, 0.02].map((d) => face('Julieta', enc(0.1, d)));

  it('says who a misnamed face really looks like', () => {
    const wrong = face('Julieta', enc(0.5, 0.005));
    expect(betterName(wrong, [...dante, ...julieta, wrong])).toBe('Dante');
  });

  it('leaves a well named face alone', () => {
    const right = face('Julieta', enc(0.1, 0.005));
    expect(betterName(right, [...dante, ...julieta, right])).toBeUndefined();
  });

  it('does not doubt on the word of faces in the same photo', () => {
    const wrong = face('Julieta', enc(0.5, 0.005), 'group');
    const twins = (photoId: string) =>
      [0, 0.01, 0.02].map((d) => face('Dante', enc(0.5, d), photoId));
    expect(
      betterName(wrong, [...julieta, wrong, ...twins('group')]),
    ).toBeUndefined();
    expect(betterName(wrong, [...julieta, wrong, ...twins('other')])).toBe(
      'Dante',
    );
  });

  it('does not offer someone who is not close enough to suggest', () => {
    const stranger = face('Julieta', enc(0.3));
    // 11.3 × 0.2 ≈ 2.3 from Dante and from Julieta's others: far past the 0.55 suggestion limit
    expect(betterName(stranger, [...dante, stranger])).toBeUndefined();
  });
});
