// Runs against a real Postgres that is NOT production:
//   docker run -d --name vaulta-test-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=vaulta_test -p 127.0.0.1:55432:5432 postgres:17-alpine
//   export DATABASE_URL='postgresql://postgres:test@127.0.0.1:55432/vaulta_test?sslmode=disable'
//   npx prisma migrate deploy && pnpm test:e2e
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { FacesService } from '../src/faces/faces.service';
import * as kernel from '../src/faces/kernel';
import { PrismaService } from '../src/prisma.service';

if (!/@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? ''))
  throw new Error('test:e2e only runs against a local DATABASE_URL');
Object.assign(process.env, {
  JWT_SECRET: 'test-secret',
  R2_ACCOUNT_ID: 'test',
  R2_ACCESS_KEY_ID: 'test',
  R2_SECRET_ACCESS_KEY: 'test',
  R2_BUCKET_NAME: 'test',
  FACE_AUTO_NAME: 'true',
});

/** A 128-number face. Two faces of the same `base` are 4 × |delta difference| apart. */
const enc = (base: number, delta = 0): number[] =>
  Array.from({ length: 128 }, (_, i) => base + (i < 16 ? delta : 0));
const box = { boxX: 0, boxY: 0, boxWidth: 100, boxHeight: 100 };
const HEIDI = 0.5;
const STRANGER = 0.9;

describe('faces: who gets named without asking', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let userId: string;
  let token: string;

  const api = (method: 'get' | 'post' | 'patch', path: string) =>
    request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${token}`);

  async function addUser(): Promise<string> {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, email: `${id}@test.local`, name: 'Test', password: 'x' },
    });
    return id;
  }

  async function addPhoto(owner = userId): Promise<string> {
    const id = randomUUID();
    await prisma.photo.create({
      data: {
        id,
        s3Key: `fotos/${id}.jpg`,
        url: 'x',
        filename: `${id}.jpg`,
        mimeType: 'image/jpeg',
        size: 1,
        userId: owner,
      },
    });
    return id;
  }

  async function addFace(
    encoding: number[],
    data: { personName?: string; ignored?: boolean; owner?: string } = {},
  ): Promise<string> {
    const face = await prisma.face.create({
      data: {
        photoId: await addPhoto(data.owner),
        encoding,
        ...box,
        personName: data.personName,
        confirmed: !!data.personName,
        ignored: data.ignored,
      },
    });
    return face.id;
  }

  const nameOf = async (faceId: string) =>
    (await prisma.face.findUniqueOrThrow({ where: { id: faceId } })).personName;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    userId = await addUser();
    token = jwt.sign({ sub: userId }, 'test-secret');
  });

  afterAll(() => app.close());

  it('a scanned face is named from the few photos it looks like, even if the person has many varied ones', async () => {
    // 40 photos spread 0.4 apart each step: the average of all is far from any single face.
    for (let i = 0; i < 40; i++)
      await addFace(enc(0.1, i * 0.1), { personName: 'Héctor' });
    const photoId = await addPhoto();

    await api('post', '/faces/ingest')
      .send({
        results: [
          {
            photoId,
            faces: [
              { encoding: enc(0.1, 1.01), ...box },
              { encoding: enc(STRANGER), ...box, boxX: 500 },
            ],
          },
        ],
      })
      .expect(200, { processed: 1, facesFound: 2 });

    const faces = await prisma.face.findMany({
      where: { photoId },
      orderBy: { boxX: 'asc' },
    });
    expect(faces.map((f) => [f.personName, f.confirmed])).toEqual([
      ['Héctor', true],
      [null, false],
    ]);
    const photo = await prisma.photo.findUniqueOrThrow({
      where: { id: photoId },
    });
    expect(photo.facesScannedAt).not.toBeNull();
  });

  it('naming one face names the clear ones waiting for review, and nothing else', async () => {
    const first = await addFace(enc(HEIDI));
    const same1 = await addFace(enc(HEIDI, 0.01));
    const same2 = await addFace(enc(HEIDI, 0.02));
    const maybe = await addFace(enc(HEIDI, 0.14)); // looks like her, not enough to name alone
    const ignored = await addFace(enc(HEIDI, 0.01), { ignored: true });
    const stranger = await addFace(enc(STRANGER));
    const otherUser = await addFace(enc(HEIDI, 0.01), {
      owner: await addUser(),
    });

    await api('patch', `/faces/${first}`)
      .send({ personName: 'Heidi', confirmed: true })
      .expect(200);
    await app.get(FacesService).rematch(userId);

    expect(await nameOf(same1)).toBe('Heidi');
    expect(await nameOf(same2)).toBe('Heidi');
    for (const id of [maybe, ignored, stranger, otherUser])
      expect(await nameOf(id)).toBeNull();

    const people = await api('get', '/faces/people').expect(200);
    expect(people.body).toMatchObject([{ name: 'Heidi', faceCount: 3 }]);

    // What is left for review: the doubtful one comes with her name as a suggestion.
    const review = await api('get', '/faces/unconfirmed').expect(200);
    const byId = new Map<string, string[]>(
      review.body.map((f: any) => [
        f.id,
        f.suggestions.map((s: any) => s.personName),
      ]),
    );
    expect([...byId.keys()].sort()).toEqual([maybe, stranger].sort());
    expect(byId.get(maybe)).toEqual(['Heidi']);
    expect(byId.get(stranger)).toEqual([]);
    // Enough to show just the face: the picture it was detected on and where it is.
    for (const f of review.body) {
      expect(f.box).toEqual(box);
      expect(f.faceUri).toContain(`/fotos/${f.photoId}.jpg`);
    }

    const more = await api('get', '/faces/find-more?person=Heidi').expect(200);
    expect(more.body.map((m: any) => m.faceId)).toEqual([maybe]);
    expect(more.body[0]).toMatchObject({ box });
    expect(more.body[0].faceUri).toContain(
      `/fotos/${more.body[0].photoId}.jpg`,
    );
  });

  it('lists what the desktop folder could be missing: own photos, not private nor deleted, with where each one goes', async () => {
    const add = (data: object) =>
      prisma.photo.create({
        data: {
          // As in production: the id in the key is not the owner's.
          s3Key: `fotos/${randomUUID()}/2026/12-Diciembre/2026-12-14_153000_${randomUUID().slice(0, 8)}.jpg`,
          url: 'x',
          filename: 'IMG_1.jpg',
          mimeType: 'image/jpeg',
          size: 123,
          userId,
          ...data,
        },
      });
    const mine = await add({ contentHash: 'abc' });
    await add({ private: true });
    await add({ deletedAt: new Date() });
    await addPhoto(await addUser());

    const res = await api('get', '/photos/backup-list').expect(200);
    expect(res.body).toEqual({
      photos: [
        {
          id: mine.id,
          filename: 'IMG_1.jpg',
          size: 123,
          contentHash: 'abc',
          path: `fotos/2026/12-Diciembre/${mine.s3Key.split('/').pop()}`,
        },
      ],
      nextToken: null,
    });

    // The link to download it is asked for one photo at a time.
    const link = await api('get', `/photos/${mine.id}`).expect(200);
    expect(link.body.url).toContain(mine.s3Key);
  });

  it('with automatic naming paused (the default) nothing is named, but the match is still suggested', async () => {
    process.env.FACE_AUTO_NAME = '';
    try {
      const first = await addFace(enc(HEIDI));
      const same = await addFace(enc(HEIDI, 0.01));
      await api('patch', `/faces/${first}`)
        .send({ personName: 'Heidi', confirmed: true })
        .expect(200);
      expect(await app.get(FacesService).rematch(userId)).toBe(0);

      const photoId = await addPhoto();
      await api('post', '/faces/ingest')
        .send({
          results: [
            { photoId, faces: [{ encoding: enc(HEIDI, 0.02), ...box }] },
          ],
        })
        .expect(200);
      const scanned = await prisma.face.findFirstOrThrow({
        where: { photoId },
      });

      expect(await nameOf(same)).toBeNull();
      expect(scanned.personName).toBeNull();
      const review = await api('get', '/faces/unconfirmed').expect(200);
      expect(
        review.body.map((f: any) =>
          f.suggestions.map((s: any) => s.personName),
        ),
      ).toEqual([['Heidi'], ['Heidi']]);
    } finally {
      process.env.FACE_AUTO_NAME = 'true';
    }
  });

  it('does not name a face that is about as close to two people', async () => {
    await addFace(enc(HEIDI), { personName: 'Heidi' });
    await addFace(enc(HEIDI, 0.02), { personName: 'Su hermana' });
    const between = await addFace(enc(HEIDI, 0.01));

    expect(await app.get(FacesService).rematch(userId)).toBe(0);
    expect(await nameOf(between)).toBeNull();
  });

  it('rescanning with the new engine moves each name to the new face under its old box, and touches nothing else', async () => {
    const enc512 = (v: number) => Array.from({ length: 512 }, () => v);
    const photoId = await addPhoto();
    // Old engine: a loose box around Heidi's face, a named box on a dog, and one waiting for review.
    const heidi = await prisma.face.create({
      data: {
        photoId,
        encoding: enc(HEIDI),
        boxX: 100,
        boxY: 100,
        boxWidth: 300,
        boxHeight: 300,
        personName: 'Heidi',
        confirmed: true,
      },
    });
    const dog = await prisma.face.create({
      data: {
        photoId,
        encoding: enc(HEIDI),
        boxX: 600,
        boxY: 600,
        boxWidth: 100,
        boxHeight: 100,
        personName: 'Heidi',
        confirmed: true,
      },
    });
    await prisma.face.create({
      data: {
        photoId,
        encoding: enc(STRANGER),
        boxX: 900,
        boxY: 0,
        boxWidth: 50,
        boxHeight: 50,
      },
    });

    await api('post', '/faces/ingest')
      .send({
        results: [
          {
            photoId,
            faces: [
              {
                encoding: enc512(0.01),
                boxX: 180,
                boxY: 150,
                boxWidth: 90,
                boxHeight: 110,
              },
              {
                encoding: enc512(0.02),
                boxX: 900,
                boxY: 0,
                boxWidth: 40,
                boxHeight: 40,
              },
            ],
          },
        ],
      })
      .expect(200, { processed: 1, facesFound: 1 });

    const after = await prisma.face.findUniqueOrThrow({
      where: { id: heidi.id },
    });
    expect([
      after.personName,
      after.confirmed,
      after.boxX,
      after.boxWidth,
      (after.encoding as number[]).length,
    ]).toEqual(['Heidi', true, 180, 90, 512]);
    const dogAfter = await prisma.face.findUniqueOrThrow({
      where: { id: dog.id },
    });
    expect([
      dogAfter.personName,
      (dogAfter.encoding as number[]).length,
    ]).toEqual(['Heidi', 128]);
    const unnamed = await prisma.face.findMany({
      where: { photoId, personName: null },
    });
    expect(
      unnamed.map((f) => [f.boxX, (f.encoding as number[]).length]),
    ).toEqual([[900, 512]]);

    await api('post', '/faces/ingest')
      .send({
        results: [
          { photoId, faces: [{ encoding: Array(300).fill(0), ...box }] },
        ],
      })
      .expect(400);

    // "Buscar más" for someone with only old-engine faces: nothing to compare the new faces with, no crash.
    await addFace(enc(0.1), { personName: 'Ana' });
    const more = await api('get', '/faces/find-more?person=Ana').expect(200);
    expect(more.body).toEqual([]);
  });

  it('lists the names the engine doubts, and each answer takes the face off the list in the data', async () => {
    /** A 512-number face; two of the same `base` are 4 × |delta difference| apart. */
    const e512 = (base: number, delta = 0) =>
      Array.from({ length: 512 }, (_, i) => base + (i < 16 ? delta : 0));
    for (const d of [0, 0.01, 0.02]) {
      await addFace(e512(0.5, d), { personName: 'Dante' });
      await addFace(e512(0.1, d), { personName: 'Julieta' });
    }
    const misnamed = await addFace(e512(0.5, 0.005), { personName: 'Julieta' });
    const oldDog = await addFace(enc(0.3), { personName: 'Diegos' });
    await addFace(enc(0.3), { personName: 'Diegos', ignored: true });
    const someoneElses = await addUser();
    await addFace(e512(0.5, 0.005), {
      personName: 'Julieta',
      owner: someoneElses,
    });

    const doubtful = async () =>
      (await api('get', '/faces/doubtful').expect(200)).body.map(
        (f: { id: string; personName: string; suggestion: string | null }) => [
          f.id,
          f.personName,
          f.suggestion,
        ],
      );
    expect(await doubtful()).toEqual(
      expect.arrayContaining([
        [misnamed, 'Julieta', 'Dante'],
        [oldDog, 'Diegos', null],
      ]),
    );
    expect(await doubtful()).toHaveLength(2);

    await api('patch', `/faces/${misnamed}`)
      .send({ personName: 'Dante', confirmed: true })
      .expect(200);
    await api('patch', `/faces/${oldDog}`).send({ checked: true }).expect(200);

    expect(await doubtful()).toEqual([]);
    expect(await nameOf(misnamed)).toBe('Dante');
    const dog = await prisma.face.findUniqueOrThrow({ where: { id: oldDog } });
    expect([dog.personName, dog.checked, dog.ignored]).toEqual([
      'Diegos',
      true,
      false,
    ]);
  });

  it('groups unnamed faces by who they look like, and naming or ignoring a group reaches the data', async () => {
    /** A 512-number unit vector along axis `who`, nudged along the last axis. */
    const unit = (who: number, jitter = 0) => {
      const v = Array.from({ length: 512 }, (_, k) => (k === who ? 1 : 0));
      v[511] += jitter;
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    };
    for (const j of [0, 0.05, 0.1])
      await addFace(unit(0, j), { personName: 'Heidi' });
    const heidiLike = [
      await addFace(unit(0, 0.02)),
      await addFace(unit(0, 0.07)),
      await addFace(unit(0, 0.12)),
    ];
    const stranger = [
      await addFace(unit(1)),
      await addFace(unit(1, 0.1)),
      await addFace(unit(1, 0.2)),
    ];
    await addFace(unit(2)); // a pair is not a group
    await addFace(unit(2, 0.1));
    const notMine = await addFace(unit(0, 0.03), { owner: await addUser() });

    const groups = async () => {
      for (let i = 0; i < 50; i++) {
        const { body } = await api('get', '/faces/groups').expect(200);
        if (body.ready && !body.updating) return body.groups;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('grouping never finished');
    };
    const first: { key: string; size: number; suggestion: string | null }[] =
      await groups();
    // Same size: their order is not fixed, so look them up by suggestion.
    expect(first.map((g) => [g.size, g.suggestion]).sort()).toEqual([
      [3, null],
      [3, 'Heidi'],
    ]);
    const heidiKey = first.find((g) => g.suggestion === 'Heidi')!.key;
    const faces = (await api('get', `/faces/groups/${heidiKey}`).expect(200))
      .body;
    expect(faces.map((f: { id: string }) => f.id).sort()).toEqual(
      [...heidiLike].sort(),
    );

    // Named but one: the one left is no group anymore; someone else's face is not touched.
    await api('post', '/faces/update-many')
      .send({ ids: [heidiLike[0], heidiLike[1], notMine], personName: 'Heidi' })
      .expect(200, { updated: 2 });
    expect(await nameOf(heidiLike[0])).toBe('Heidi');
    expect(await nameOf(heidiLike[2])).toBeNull();
    expect(await nameOf(notMine)).toBeNull();
    await api('post', '/faces/update-many').send({ ids: stranger }).expect(400);
    await api('post', '/faces/update-many')
      .send({ ids: stranger, ignored: true })
      .expect(200, { updated: 3 });
    const ignored = await prisma.face.findMany({
      where: { id: { in: stranger } },
    });
    expect(ignored.every((f) => f.ignored && f.personName === null)).toBe(true);
    expect(await groups()).toEqual([]);
  });

  describe('automatic naming in the background', () => {
    /** A 512-number face (worked out in workers); two of the same `base` are 4 × |delta difference| apart. */
    const wide = (base: number, delta = 0) =>
      Array.from({ length: 512 }, (_, i) => base + (i < 16 ? delta : 0));
    const pending = async (id = userId) =>
      (await prisma.user.findUniqueOrThrow({ where: { id } })).rematchPending;
    const name = (id: string, personName: string) =>
      api('patch', `/faces/${id}`)
        .send({ personName, confirmed: true })
        .expect(200);
    /** Runs `fn` once, after the workers finish and before their answer is used. */
    const whileCalculating = (fn: () => Promise<unknown>) => {
      const real = kernel.inWorker;
      return jest
        .spyOn(kernel, 'inWorker')
        .mockImplementationOnce(async (...args) => {
          const answer = await real(...args);
          await fn();
          return answer;
        });
    };

    afterEach(() => jest.restoreAllMocks());

    it('runs once, 10 s after the last click, and a restart picks up what was waiting', async () => {
      const faces = app.get(FacesService);
      // Another user's pass was lost in a restart.
      const other = await addUser();
      await addFace(wide(0.5), { personName: 'Ana', owner: other });
      const lost = await addFace(wide(0.5, 0.01), { owner: other });
      await prisma.user.update({
        where: { id: other },
        data: { rematchPending: true },
      });
      faces.onModuleInit();

      const pass = jest.spyOn(faces as any, 'rematchPass');
      const mine = () => pass.mock.calls.filter(([u]) => u === userId).length;
      const waiting = await addFace(wide(0.5, 0.02));
      for (const d of [0, 0.01]) {
        await name(await addFace(wide(0.5, d)), 'Heidi');
        await new Promise((r) => setTimeout(r, 2000));
      }
      expect(await pending()).toBe(true);
      await new Promise((r) => setTimeout(r, 7000)); // 11 s after the first click, 9 after the last
      expect(mine()).toBe(0);
      expect(await nameOf(waiting)).toBeNull();

      await new Promise((r) => setTimeout(r, 2500));
      expect(mine()).toBe(1);
      expect(await nameOf(waiting)).toBe('Heidi');
      expect(await nameOf(lost)).toBe('Ana');
      expect([await pending(), await pending(other)]).toEqual([false, false]);
    }, 20_000);

    it('never writes over a face named or ignored while it works', async () => {
      await addFace(wide(0.5), { personName: 'Heidi' });
      const [named, ignored, free] = [
        await addFace(wide(0.5, 0.01)),
        await addFace(wide(0.5, 0.01)),
        await addFace(wide(0.5, 0.01)),
      ];
      // Straight to the database: the pass does not hear about it and goes on to write.
      whileCalculating(async () => {
        await prisma.face.update({
          where: { id: named },
          data: { personName: 'Su hermana', confirmed: true },
        });
        await prisma.face.update({
          where: { id: ignored },
          data: { ignored: true },
        });
      });
      expect(await app.get(FacesService).rematch(userId)).toBe(1);
      expect(await nameOf(named)).toBe('Su hermana');
      expect(await nameOf(ignored)).toBeNull();
      expect(await nameOf(free)).toBe('Heidi');
    });

    it('does not bring back a name the user merged into another while it works', async () => {
      const faces = app.get(FacesService);
      await addFace(wide(0.5), { personName: 'Heidy' });
      const waiting = await addFace(wide(0.5, 0.01));
      whileCalculating(() =>
        api('post', '/faces/merge').send({
          fromPerson: 'Heidy',
          toPerson: 'Heidi',
        }),
      );
      expect(await faces.rematch(userId)).toBe(0);
      expect(await nameOf(waiting)).toBeNull();
      expect(await pending()).toBe(true); // it is scheduled again

      expect(await faces.rematch(userId)).toBe(1);
      expect(await nameOf(waiting)).toBe('Heidi');
      expect(await pending()).toBe(false);
    });

    it('two passes asked at once never overlap', async () => {
      const faces = app.get(FacesService);
      await addFace(wide(0.5), { personName: 'Heidi' });
      const waiting = await addFace(wide(0.5, 0.01));
      let running = 0;
      let most = 0;
      const real = (faces as any).rematchPass.bind(faces);
      jest.spyOn(faces as any, 'rematchPass').mockImplementation((id) => {
        most = Math.max(most, ++running);
        return real(id).finally(() => running--);
      });
      expect(
        await Promise.all([faces.rematch(userId), faces.rematch(userId)]),
      ).toEqual([1, 1]);
      expect(most).toBe(1);
      expect(await nameOf(waiting)).toBe('Heidi');
    });

    it('a worker that dies names nothing, leaves the pass pending and blocks nothing after it', async () => {
      const faces = app.get(FacesService);
      for (const d of [0, 0.01, 0.02]) {
        await addFace(wide(0.1, d), { personName: 'Heidi' });
        await addFace(wide(0.5, d), { personName: 'Dante' });
      }
      const misnamed = await addFace(wide(0.5, 0.01), { personName: 'Heidi' });
      const waiting = await addFace(wide(0.1, 0.01));
      await prisma.user.update({
        where: { id: userId },
        data: { rematchPending: true },
      });
      const dies = () =>
        jest
          .spyOn(kernel, 'inWorker')
          .mockRejectedValueOnce(new Error('worker died'));

      dies();
      expect(await faces.rematch(userId)).toBe(0);
      expect(await nameOf(waiting)).toBeNull();
      expect(await pending()).toBe(true);
      expect(await faces.rematch(userId)).toBe(1);
      expect(await nameOf(waiting)).toBe('Heidi');

      dies(); // An error, not an empty list that says there is nothing to check.
      await api('get', '/faces/doubtful').expect(500);
      const { body } = await api('get', '/faces/doubtful').expect(200);
      expect(body.map((f: any) => [f.id, f.suggestion])).toEqual([
        [misnamed, 'Dante'],
      ]);
    });

    it('a rescan that changes the measure of a named face is noticed', async () => {
      const heidi = await addFace(enc(HEIDI), { personName: 'Heidi' });
      const { photoId } = await prisma.face.findUniqueOrThrow({
        where: { id: heidi },
      });
      const waiting = await addFace(wide(0.5, 0.1));
      const suggested = async () =>
        (await api('get', '/faces/unconfirmed').expect(200)).body.map(
          (f: any) => [f.id, f.suggestions.map((x: any) => x.personName)],
        );
      expect(await suggested()).toEqual([[waiting, []]]);
      await api('post', '/faces/ingest')
        .send({
          results: [{ photoId, faces: [{ encoding: wide(0.5), ...box }] }],
        })
        .expect(200);
      expect(await suggested()).toEqual([[waiting, ['Heidi']]]);
    });
  });
});
