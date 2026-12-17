import { boxesOverlap, pairByContainment } from './faces.service';

const box = (boxX: number, boxY: number, boxWidth = 100, boxHeight = 100) => ({
  boxX,
  boxY,
  boxWidth,
  boxHeight,
});

describe('boxesOverlap', () => {
  it('matches the same face detected slightly shifted', () => {
    expect(boxesOverlap(box(100, 100), box(110, 105, 95, 98))).toBe(true);
  });

  it('keeps separate faces apart', () => {
    expect(boxesOverlap(box(100, 100), box(180, 100))).toBe(false);
    expect(boxesOverlap(box(0, 0), box(300, 300))).toBe(false);
  });
});

describe('pairByContainment', () => {
  it('pairs a loose old box with the small face inside it, and leaves an old box with no face alone', () => {
    const loose = box(100, 100, 300, 300);
    const onADog = box(600, 600);
    const face = box(180, 150, 90, 110);
    const elsewhere = box(900, 0, 40, 40);
    expect(pairByContainment([loose, onADog], [face, elsewhere])).toEqual([
      [loose, face],
    ]);
  });

  it('gives each face to one old box only, the tighter one', () => {
    const huge = box(0, 0, 800, 800);
    const tight = box(90, 90, 120, 120);
    const face = box(100, 100);
    expect(pairByContainment([huge, tight], [face])).toEqual([[tight, face]]);
  });
});
