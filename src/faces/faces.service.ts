import { Injectable, Inject, Logger, OnModuleInit } from '@nestjs/common';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { PrismaService } from '../prisma.service';
import { S3_CLIENT, stableSigning } from '../common/s3.provider';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import { FACE_DETECT_CONCURRENCY } from '../common/constants';
import {
  NEAREST,
  decideMatch,
  limitsFor,
  mapYielding,
  matchPerson,
  rankFromMeans,
  rankPeople,
  type KnownPerson,
  type Ranked,
} from './match';
import { inWorker, nearestMeans, shared } from './kernel';
import {
  GROUP_LIMIT,
  MIN_GROUP,
  centroid,
  groupsFromRoots,
  linkInWorker,
} from './grouping';

const MODELS_DIR = path.join(process.cwd(), 'models', 'face-api');
const FIND_MORE_MAX = 500;
const UNTOUCHED = { personName: null, confirmed: false, ignored: false };
// Paused by default: names given while the app showed whole photos mixed people under one name,
// and naming from the closest faces spreads those mistakes. Matches are still offered as suggestions.
const autoName = (): boolean => process.env.FACE_AUTO_NAME === 'true';
/** Measure size of the new engine; only its faces go through the workers. */
const DIM = 512;
/** Workers per heavy job: the server must keep a core for the requests. */
const WORKERS = Math.max(1, Math.min(4, os.availableParallelism() - 1));
/** Automatic naming runs this long after the last face the user names: one pass, not one per click. */
const REMATCH_DELAY_MS = 10_000;

/** The user's named faces, packed for the workers. Rebuilt only when a name changes (`key`). */
interface Known {
  key: string;
  people: KnownPerson[];
  names: string[];
  refs: Float64Array;
  refPerson: Int32Array;
  refPhoto: Int32Array;
  photoIndex: Map<string, number>;
}

export interface DetectedFace {
  encoding: number[];
  boxX: number;
  boxY: number;
  boxWidth: number;
  boxHeight: number;
}

type Box = { boxX: number; boxY: number; boxWidth: number; boxHeight: number };
const sameEngine = (a: { encoding: unknown }, b: { encoding: number[] }) =>
  (a.encoding as number[]).length === b.encoding.length;

/** True when two face boxes are the same face (intersection over union > 0.3). */
export function boxesOverlap(a: Box, b: Box): boolean {
  const w =
    Math.min(a.boxX + a.boxWidth, b.boxX + b.boxWidth) -
    Math.max(a.boxX, b.boxX);
  const h =
    Math.min(a.boxY + a.boxHeight, b.boxY + b.boxHeight) -
    Math.max(a.boxY, b.boxY);
  if (w <= 0 || h <= 0) return false;
  const inter = w * h;
  const union = a.boxWidth * a.boxHeight + b.boxWidth * b.boxHeight - inter;
  return inter / union > 0.3;
}

/**
 * Pairs faces kept from the old engine with the same face found by the new one, one to one.
 * The old boxes are loose (often several times the face), so IoU misses; instead the new box
 * must lie at least 60% inside the old one. Tighter, smaller fits win. Measured on 81 named
 * faces of the real library: keeps 71, and the 10 left out were boxes on dogs, plates, clothes.
 */
export function pairByContainment<K extends Box, F extends Box>(
  kept: K[],
  found: F[],
): [K, F][] {
  const inside = (k: Box, f: Box) => {
    const w =
      Math.min(k.boxX + k.boxWidth, f.boxX + f.boxWidth) -
      Math.max(k.boxX, f.boxX);
    const h =
      Math.min(k.boxY + k.boxHeight, f.boxY + f.boxHeight) -
      Math.max(k.boxY, f.boxY);
    return w > 0 && h > 0 ? (w * h) / (f.boxWidth * f.boxHeight) : 0;
  };
  const candidates = kept
    .flatMap((k) =>
      found.map((f) => ({
        k,
        f,
        inside: inside(k, f),
        ratio: (k.boxWidth * k.boxHeight) / (f.boxWidth * f.boxHeight),
      })),
    )
    .filter((c) => c.inside >= 0.6)
    .sort((a, b) => b.inside - a.inside || a.ratio - b.ratio);
  const usedK = new Set<K>();
  const usedF = new Set<F>();
  const pairs: [K, F][] = [];
  for (const c of candidates) {
    if (usedK.has(c.k) || usedF.has(c.f)) continue;
    usedK.add(c.k);
    usedF.add(c.f);
    pairs.push([c.k, c.f]);
  }
  return pairs;
}

@Injectable()
export class FacesService implements OnModuleInit {
  private readonly logger = new Logger(FacesService.name);
  private _ready = false;
  private _error = '';

  constructor(
    private prisma: PrismaService,
    @Inject(S3_CLIENT) private s3: S3Client,
  ) {}

  onModuleInit() {
    try {
      this.ensureModelsExist();
      this._ready = true;
      this.logger.log('Face detection models verified on disk');
    } catch (err) {
      this._error = (err as Error).message;
      this.logger.warn(
        `Face detection models not available: ${this._error}. Face features disabled.`,
      );
    }
    void this.resumeRematch();
  }

  get ready(): boolean {
    return this._ready;
  }

  get lastError(): string {
    return this._error;
  }

  private ensureModelsExist() {
    if (!fs.existsSync(MODELS_DIR)) {
      throw new Error(`Models directory not found: ${MODELS_DIR}`);
    }
    const required = [
      'tiny_face_detector_model.bin',
      'face_landmark_68_model.bin',
      'face_recognition_model.bin',
    ];
    const missing = required.filter(
      (f) => !fs.existsSync(path.join(MODELS_DIR, f)),
    );
    if (missing.length > 0) {
      throw new Error(
        `Missing face model files: ${missing.join(', ')} in ${MODELS_DIR}`,
      );
    }
  }

  private async getImageBuffer(s3Key: string): Promise<Buffer> {
    const bucket =
      process.env.R2_BUCKET_NAME || process.env.AWS_S3_BUCKET || '';

    const response = await this.s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: s3Key }),
    );

    const chunks: Uint8Array[] = [];
    if (!response.Body) throw new Error('Empty response from S3');
    const stream = response.Body as NodeJS.ReadableStream;
    for await (const chunk of stream) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }

    return Buffer.concat(chunks);
  }

  private resolveScriptPath(): string {
    const candidates = [
      path.join(__dirname, '..', '..', 'faces', 'face-detect.mjs'),
      path.join(process.cwd(), 'dist', 'faces', 'face-detect.mjs'),
      path.join(process.cwd(), 'src', 'faces', 'face-detect.mjs'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return candidates[0];
  }

  private runDetection(imagePath: string): Promise<DetectedFace[]> {
    return new Promise((resolve, reject) => {
      const scriptPath = this.resolveScriptPath();

      const proc = spawn('node', [scriptPath, imagePath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
      });

      let stdout = '';
      let stderr = '';

      proc.stdout?.on('data', (data) => {
        stdout += data.toString();
      });

      proc.stderr?.on('data', (data) => {
        stderr += data.toString();
      });

      proc.on('error', (err) => {
        reject(
          new Error(`spawn error: ${err.message}, scriptPath: ${scriptPath}`),
        );
      });

      proc.on('close', (code) => {
        if (code !== 0) {
          this.logger.warn(
            `face-detect.mjs exited with code ${code}: ${stderr}, scriptPath: ${scriptPath}`,
          );
        }
        try {
          const result = JSON.parse(stdout);
          resolve(result.faces || []);
        } catch {
          reject(new Error(`parse error (code ${code}): ${stderr}`));
        }
      });
    });
  }

  async detectFaces(photoId: string, userId: string): Promise<DetectedFace[]> {
    if (!this._ready) {
      this.logger.warn('Face detection not ready, skipping');
      return [];
    }

    const photo = await this.prisma.photo.findUnique({
      where: { id: photoId },
      select: { s3Key: true, mimeType: true, userId: true, private: true },
    });

    if (!photo || photo.userId !== userId) {
      throw new Error('Photo not found');
    }

    if (photo.private) {
      return [];
    }

    const isVideo = photo.mimeType.startsWith('video/');
    if (isVideo) {
      return [];
    }

    const tmpDir = path.join(os.tmpdir(), 'vaulta-faces');
    if (!fs.existsSync(tmpDir)) {
      fs.mkdirSync(tmpDir, { recursive: true });
    }

    const tmpFile = path.join(
      tmpDir,
      `${photoId}${path.extname(photo.s3Key) || '.jpg'}`,
    );

    try {
      const buffer = await this.getImageBuffer(photo.s3Key);
      fs.writeFileSync(tmpFile, buffer);

      const faces = await this.runDetection(tmpFile);

      try {
        fs.unlinkSync(tmpFile);
      } catch {
        /* ignore */
      }

      return faces;
    } catch (err) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        /* ignore */
      }
      this.logger.error(
        `Face detection failed for photo ${photoId}: ${(err as Error).message}`,
      );
      throw err;
    }
  }

  private markScanned(photoId: string) {
    return this.prisma.photo.update({
      where: { id: photoId },
      data: { facesScannedAt: new Date() },
    });
  }

  async detectAndSave(photoId: string, userId: string): Promise<number> {
    const faces = await this.detectFaces(photoId, userId);

    if (faces.length === 0) {
      await this.markScanned(photoId);
      return 0;
    }

    const { people } = await this.getConfirmedEncodings(userId);
    await this.prisma.$transaction(async (tx) => {
      await tx.face.deleteMany({ where: { photoId } });
      await tx.photo.update({
        where: { id: photoId },
        data: { facesScannedAt: new Date() },
      });

      await tx.face.createMany({
        data: faces.map((f) => {
          const personName =
            (autoName() && matchPerson(f.encoding, people)) || null;
          return { photoId, ...f, personName, confirmed: !!personName };
        }),
      });
    });

    return faces.length;
  }

  async detectBatch(
    userId: string,
    photoIds: string[],
  ): Promise<{ processed: number; facesFound: number; failed: number }> {
    let processed = 0;
    let facesFound = 0;
    let failed = 0;

    for (let i = 0; i < photoIds.length; i += FACE_DETECT_CONCURRENCY) {
      const chunk = photoIds.slice(i, i + FACE_DETECT_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map(async (photoId) => {
          const count = await this.detectAndSave(photoId, userId);
          return { photoId, count };
        }),
      );

      for (const result of results) {
        if (result.status === 'fulfilled') {
          processed++;
          facesFound += result.value.count;
        } else {
          this.logger.error(`Failed to detect faces: ${result.reason}`);
          failed++;
        }
      }
    }

    return { processed, facesFound, failed };
  }

  async getDetectStatus(
    userId: string,
  ): Promise<{ total: number; pending: number; detected: number }> {
    const photos = await this.prisma.photo.findMany({
      where: {
        userId,
        deletedAt: null,
        mimeType: { not: { startsWith: 'video/' } },
      },
      select: { facesScannedAt: true },
    });
    const total = photos.length;
    const detected = photos.filter((p) => p.facesScannedAt).length;
    return { total, pending: total - detected, detected };
  }

  async getPendingPhotos(
    userId: string,
    take = 50,
    cursor?: string,
    page?: number,
  ): Promise<{
    photos: { id: string; s3Key: string; url: string }[];
    nextCursor: string | null;
  }> {
    const skip = page ? (page - 1) * take : undefined;
    const photos = await this.prisma.photo.findMany({
      where: {
        userId,
        deletedAt: null,
        private: false,
        mimeType: { startsWith: 'image/' },
        facesScannedAt: null,
      },
      select: { id: true, s3Key: true },
      take: take + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      ...(skip !== undefined ? { skip } : {}),
      orderBy: { createdAt: 'asc' },
    });

    const hasMore = photos.length > take;
    if (hasMore) photos.pop();

    const nextCursor = hasMore ? photos[photos.length - 1].id : null;

    // Signed URLs so a scanner without R2 keys (the desktop app) can download them.
    const bucket =
      process.env.R2_BUCKET_NAME || process.env.AWS_S3_BUCKET || '';
    const withUrls = await Promise.all(
      photos.map(async (p) => ({
        ...p,
        url: await getSignedUrl(
          this.s3,
          new GetObjectCommand({ Bucket: bucket, Key: p.s3Key }),
          stableSigning(),
        ),
      })),
    );

    return { photos: withUrls, nextCursor };
  }

  async getConfirmedEncodings(
    userId: string,
    onlyPerson?: string,
  ): Promise<{ people: { personName: string; encodings: number[][] }[] }> {
    const faces = await this.prisma.face.findMany({
      where: {
        photo: { userId, deletedAt: null, private: false },
        personName: onlyPerson ?? { not: null },
        confirmed: true,
        ignored: false,
      },
      select: { personName: true, encoding: true },
    });

    const grouped = new Map<string, number[][]>();
    for (const f of faces) {
      if (!f.personName) continue;
      const encs = grouped.get(f.personName) || [];
      encs.push(f.encoding as number[]);
      grouped.set(f.personName, encs);
    }

    const people = Array.from(grouped.entries()).map(
      ([personName, encodings]) => ({
        personName,
        encodings,
      }),
    );

    return { people };
  }

  async ingestResults(
    userId: string,
    results: Array<{
      photoId: string;
      faces: Array<{
        encoding: number[];
        boxX: number;
        boxY: number;
        boxWidth: number;
        boxHeight: number;
        personName?: string;
      }>;
    }>,
  ): Promise<{ processed: number; facesFound: number }> {
    let processed = 0;
    let facesFound = 0;
    const { people } = await this.knownPeople(userId);

    for (const result of results) {
      await this.prisma.$transaction(async (tx) => {
        const photo = await tx.photo.findUnique({
          where: { id: result.photoId },
          select: { userId: true, private: true },
        });
        if (!photo || photo.userId !== userId || photo.private) return;

        // A rescan replaces only untouched detections: faces the user named,
        // confirmed or ignored stay, and new detections on top of them are dropped.
        await tx.face.deleteMany({
          where: { photoId: result.photoId, ...UNTOUCHED },
        });
        const kept = await tx.face.findMany({
          where: { photoId: result.photoId },
          select: {
            id: true,
            encoding: true,
            boxX: true,
            boxY: true,
            boxWidth: true,
            boxHeight: true,
          },
        });
        await tx.photo.update({
          where: { id: result.photoId },
          data: { facesScannedAt: new Date() },
        });
        processed++;

        // Rescan with another engine: a named/ignored face keeps its name but takes the new
        // measure and box. Old faces with no new face under them stay as they are, for review.
        const pairs = pairByContainment(
          kept.filter((k) => !result.faces.some((f) => sameEngine(k, f))),
          result.faces,
        );
        for (const [k, f] of pairs) {
          await tx.face.update({
            where: { id: k.id },
            data: {
              encoding: f.encoding,
              boxX: f.boxX,
              boxY: f.boxY,
              boxWidth: f.boxWidth,
              boxHeight: f.boxHeight,
            },
          });
        }
        const taken = new Set(pairs.map(([, f]) => f));
        const newFaces = result.faces.filter(
          (f) => !taken.has(f) && !kept.some((k) => boxesOverlap(f, k)),
        );
        if (newFaces.length === 0) return;

        await tx.face.createMany({
          data: newFaces.map((f) => {
            const personName =
              f.personName ||
              (autoName() && matchPerson(f.encoding, people)) ||
              null;
            return {
              photoId: result.photoId,
              encoding: f.encoding,
              boxX: f.boxX,
              boxY: f.boxY,
              boxWidth: f.boxWidth,
              boxHeight: f.boxHeight,
              personName,
              confirmed: !!personName,
            };
          }),
        });

        facesFound += newFaces.length;
      });
    }

    return { processed, facesFound };
  }

  async getPeople(userId: string): Promise<
    {
      name: string;
      faceCount: number;
      photoCount: number;
      thumbnailPhotoId: string | null;
      thumbnailUri: string | null;
    }[]
  > {
    const faces = await this.prisma.face.findMany({
      where: {
        photo: { userId, deletedAt: null, private: false },
        personName: { not: null },
        confirmed: true,
        ignored: false,
      },
      select: {
        personName: true,
        photoId: true,
        photo: { select: { id: true, thumbS3Key: true, s3Key: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const byPerson = new Map<
      string,
      {
        faceCount: number;
        photoIds: Set<string>;
        firstPhoto: (typeof faces)[0]['photo'] | null;
      }
    >();

    for (const f of faces) {
      if (!f.personName) continue;
      let entry = byPerson.get(f.personName);
      if (!entry) {
        entry = { faceCount: 0, photoIds: new Set(), firstPhoto: null };
        byPerson.set(f.personName, entry);
      }
      entry.faceCount++;
      entry.photoIds.add(f.photoId);
      if (!entry.firstPhoto) entry.firstPhoto = f.photo;
    }

    const bucket =
      process.env.R2_BUCKET_NAME || process.env.AWS_S3_BUCKET || '';

    return Promise.all(
      Array.from(byPerson.entries()).map(async ([name, data]) => {
        let thumbnailUri: string | null = null;
        if (data.firstPhoto) {
          const thumbKey = data.firstPhoto.thumbS3Key || data.firstPhoto.s3Key;
          thumbnailUri = await getSignedUrl(
            this.s3,
            new GetObjectCommand({ Bucket: bucket, Key: thumbKey }),
            stableSigning(),
          );
        }
        return {
          name,
          faceCount: data.faceCount,
          photoCount: data.photoIds.size,
          thumbnailPhotoId: data.firstPhoto?.id ?? null,
          thumbnailUri,
        };
      }),
    ).then((results) => results.sort((a, b) => b.photoCount - a.photoCount));
  }

  /** Where the face is: the picture it was detected on (at most 1024 px on its long side) and its box there. */
  private async faceCrop(face: Box & { photo: { s3Key: string } }) {
    const { boxX, boxY, boxWidth, boxHeight } = face;
    return {
      faceUri: await getSignedUrl(
        this.s3,
        new GetObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME || process.env.AWS_S3_BUCKET || '',
          Key: face.photo.s3Key,
        }),
        stableSigning(),
      ),
      box: { boxX, boxY, boxWidth, boxHeight },
    };
  }

  async getUnconfirmed(userId: string): Promise<
    {
      id: string;
      photoId: string;
      photoUri: string | null;
      faceUri: string;
      box: Box;
      suggestions: { personName: string; distance: number }[];
    }[]
  > {
    const faces = await this.prisma.face.findMany({
      where: {
        photo: { userId, deletedAt: null, private: false },
        confirmed: false,
        ignored: false,
      },
      select: {
        id: true,
        photoId: true,
        encoding: true,
        boxX: true,
        boxY: true,
        boxWidth: true,
        boxHeight: true,
        photo: { select: { id: true, thumbS3Key: true, s3Key: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    const encodings = faces.map((f) => f.encoding as number[]);
    const suggested = (
      await this.rankMany(await this.knownPeople(userId), encodings)
    ).map((ranked, i) =>
      ranked
        .filter((r) => r.distance < limitsFor(encodings[i]).suggest)
        .slice(0, 3),
    );

    const bucket =
      process.env.R2_BUCKET_NAME || process.env.AWS_S3_BUCKET || '';

    const results = await Promise.all(
      faces.map(async (f, i) => {
        const suggestions = suggested[i];

        const thumbKey = f.photo.thumbS3Key || f.photo.s3Key;
        const uri = await getSignedUrl(
          this.s3,
          new GetObjectCommand({ Bucket: bucket, Key: thumbKey }),
          stableSigning(),
        );
        return {
          id: f.id,
          photoId: f.photoId,
          photoUri: uri,
          ...(await this.faceCrop(f)),
          suggestions,
        };
      }),
    );

    return results;
  }

  /** Per user: the last "Nombres dudosos" list and the names it was worked out with. */
  private doubtCache = new Map<
    string,
    {
      key: string;
      faces: (Box & {
        id: string;
        photoId: string;
        personName: string;
        suggestion: string | null;
        photo: { s3Key: string };
      })[];
    }
  >();
  private doubting = new Map<string, Promise<void>>();

  /** Works the doubtful list out again; one run per user at a time. Rejects if it cannot. */
  private findDoubts(userId: string): Promise<void> {
    const running = this.doubting.get(userId);
    if (running) return running;
    const run = (async () => {
      const known = await this.knownPeople(userId);
      const faces = await this.prisma.face.findMany({
        where: {
          photo: { userId, deletedAt: null, private: false },
          personName: { not: null },
          ignored: false,
          checked: false,
        },
        select: {
          id: true,
          photoId: true,
          personName: true,
          encoding: true,
          boxX: true,
          boxY: true,
          boxWidth: true,
          boxHeight: true,
          photo: { select: { s3Key: true } },
        },
      });
      const fresh = faces.filter(
        (f) => (f.encoding as number[]).length === DIM,
      );
      const ranked = await this.rankMany(
        known,
        fresh.map((f) => f.encoding as number[]),
        fresh.map((f) => f.photoId),
      );
      const looksLike = new Map(
        fresh.map((f, i) => {
          const [top] = ranked[i];
          const other =
            top &&
            top.personName !== f.personName &&
            top.distance < limitsFor(f.encoding as number[]).suggest;
          return [f.id, other ? top.personName : undefined];
        }),
      );
      this.doubtCache.set(userId, {
        key: known.key,
        // Old-engine faces the new engine found nothing under: maybe not a face (suggestion null).
        faces: faces.flatMap(({ encoding, ...f }) => {
          const fromNew = (encoding as number[]).length === DIM;
          const suggestion = fromNew ? looksLike.get(f.id) : null;
          return suggestion === undefined
            ? []
            : [{ ...f, personName: f.personName as string, suggestion }];
        }),
      });
    })().finally(() => this.doubting.delete(userId));
    this.doubting.set(userId, run);
    return run;
  }

  /**
   * Named faces the engine doubts, not yet checked by the user: `suggestion` is who the face looks
   * more like; null means an old-engine face the new engine found nothing under (maybe not a face).
   * Served from the last run; when names changed since, a new run starts in the background.
   */
  async getDoubtful(userId: string): Promise<
    {
      id: string;
      photoId: string;
      personName: string;
      suggestion: string | null;
      faceUri: string;
      box: Box;
    }[]
  > {
    const known = await this.knownPeople(userId);
    if (!this.doubtCache.has(userId)) await this.findDoubts(userId);
    else if (this.doubtCache.get(userId)!.key !== known.key)
      this.findDoubts(userId).catch((e) =>
        this.logger.error(`Doubtful names failed: ${e}`),
      );
    const cache = this.doubtCache.get(userId)!;
    // Faces answered since (renamed, checked, ignored, deleted) leave the list right away.
    const now = new Map(
      (
        await this.prisma.face.findMany({
          where: {
            id: { in: cache.faces.map((f) => f.id) },
            photo: { userId, deletedAt: null, private: false },
            ignored: false,
            checked: false,
          },
          select: { id: true, personName: true },
        })
      ).map((f) => [f.id, f.personName]),
    );
    return Promise.all(
      cache.faces
        .filter(
          (f) =>
            now.get(f.id) === f.personName &&
            // A person merged into another since is not offered.
            (f.suggestion === null || known.names.includes(f.suggestion)),
        )
        .map(async (f) => ({
          id: f.id,
          photoId: f.photoId,
          personName: f.personName,
          suggestion: f.suggestion,
          ...(await this.faceCrop(f)),
        })),
    );
  }

  /** Per user: the last grouping and every unnamed face it looked at (so new faces are noticed). */
  private groupCache = new Map<
    string,
    { seen: Set<string>; groups: string[][] }
  >();
  private grouping = new Map<string, Promise<void>>();

  /** Groups the unnamed faces again, in the background; one run per user at a time. */
  private regroup(userId: string): Promise<void> {
    const running = this.grouping.get(userId);
    if (running) return running;
    const run = (async () => {
      const DIM = 512; // only the new engine's faces are grouped
      const seen = new Set<string>();
      const ids: string[] = [];
      const photo: number[] = [];
      const photoIndex = new Map<string, number>();
      const rows: Float32Array[] = [];
      await this.eachUnnamedBatch(userId, (batch) => {
        for (const f of batch) {
          seen.add(f.id);
          const e = f.encoding as number[];
          if (e.length !== DIM) continue;
          if (!photoIndex.has(f.photoId))
            photoIndex.set(f.photoId, photoIndex.size);
          ids.push(f.id);
          photo.push(photoIndex.get(f.photoId)!);
          rows.push(Float32Array.from(e));
        }
        return Promise.resolve();
      });
      const x = new Float32Array(ids.length * DIM);
      rows.forEach((r, i) => x.set(r, i * DIM));
      const t0 = Date.now();
      const roots = await linkInWorker(
        x,
        Int32Array.from(photo),
        DIM,
        GROUP_LIMIT,
      );
      const groups = groupsFromRoots(ids, roots);
      this.groupCache.set(userId, { seen, groups });
      this.logger.log(
        `Grouped ${ids.length} faces into ${groups.length} groups in ${Date.now() - t0} ms`,
      );
    })()
      .catch((e) => this.logger.error(`Face grouping failed: ${e}`))
      .finally(() => this.grouping.delete(userId));
    this.grouping.set(userId, run);
    return run;
  }

  /**
   * "¿Quién es?": groups of unnamed faces that look alike, biggest first, each with one face to show
   * and who it looks like. ready=false the first time, while the groups are being made (~2 min).
   */
  async getGroups(userId: string): Promise<{
    ready: boolean;
    updating: boolean;
    groups: {
      key: string;
      size: number;
      suggestion: string | null;
      faceUri: string;
      box: Box;
    }[];
  }> {
    const current = new Set(
      (
        await this.prisma.face.findMany({
          where: {
            photo: { userId, deletedAt: null, private: false },
            ...UNTOUCHED,
          },
          select: { id: true },
        })
      ).map((f) => f.id),
    );
    const cache = this.groupCache.get(userId);
    if (!cache || [...current].some((id) => !cache.seen.has(id)))
      void this.regroup(userId);
    if (!cache) return { ready: false, updating: true, groups: [] };

    // Faces named or ignored since the grouping leave their group; the rest of it stays.
    const groups = cache.groups
      .map((g) => g.filter((id) => current.has(id)))
      .filter((g) => g.length >= MIN_GROUP)
      .sort((a, b) => b.length - a.length);
    const SAMPLE = 5;
    const sample = new Map(
      (
        await this.prisma.face.findMany({
          where: { id: { in: groups.flatMap((g) => g.slice(0, SAMPLE)) } },
          select: {
            id: true,
            encoding: true,
            boxX: true,
            boxY: true,
            boxWidth: true,
            boxHeight: true,
            photo: { select: { s3Key: true } },
          },
        })
      ).map((f) => [f.id, f]),
    );
    const centroids = groups.map((g) =>
      centroid(
        g.slice(0, SAMPLE).map((id) => sample.get(id)!.encoding as number[]),
      ),
    );
    const suggestions = (
      await this.rankMany(await this.knownPeople(userId), centroids)
    ).map(([top], i) =>
      top && top.distance < limitsFor(centroids[i]).suggest
        ? top.personName
        : null,
    );
    return {
      ready: true,
      updating: this.grouping.has(userId),
      groups: await Promise.all(
        groups.map(async (g, i) => ({
          key: g[0],
          size: g.length,
          suggestion: suggestions[i],
          ...(await this.faceCrop(sample.get(g[0])!)),
        })),
      ),
    };
  }

  /** The unnamed faces of the group that holds `key` (any of its faces). */
  async getGroupFaces(
    userId: string,
    key: string,
  ): Promise<{ id: string; photoId: string; faceUri: string; box: Box }[]> {
    const group = this.groupCache
      .get(userId)
      ?.groups.find((g) => g.includes(key));
    if (!group) return [];
    const faces = await this.prisma.face.findMany({
      where: {
        id: { in: group },
        photo: { userId, deletedAt: null, private: false },
        ...UNTOUCHED,
      },
      select: {
        id: true,
        photoId: true,
        boxX: true,
        boxY: true,
        boxWidth: true,
        boxHeight: true,
        photo: { select: { s3Key: true } },
      },
      orderBy: { id: 'asc' },
    });
    return Promise.all(
      faces.map(async (f) => ({
        id: f.id,
        photoId: f.photoId,
        ...(await this.faceCrop(f)),
      })),
    );
  }

  /** Names (confirmed) or ignores many of the user's faces in one go. */
  async updateMany(
    userId: string,
    ids: string[],
    data: { personName?: string; ignored?: boolean },
  ): Promise<{ updated: number }> {
    await this.namesEdited(userId, !!data.personName);
    const { count } = await this.prisma.face.updateMany({
      where: { id: { in: ids }, photo: { userId } },
      data: data.personName
        ? { personName: data.personName, confirmed: true }
        : { ignored: true },
    });
    return { updated: count };
  }

  async getPhotosByPerson(
    userId: string,
    personName: string,
    cursor?: string,
    maxKeys = 50,
  ): Promise<{ photos: any[]; nextToken: string | null }> {
    const facePhotoIds = await this.prisma.face.findMany({
      where: {
        photo: { userId, deletedAt: null, private: false },
        personName,
        confirmed: true,
        ignored: false,
      },
      select: { photoId: true },
      distinct: ['photoId'],
    });

    const photoIds = facePhotoIds.map((f) => f.photoId);

    if (photoIds.length === 0) return { photos: [], nextToken: null };

    const dbPhotos = await this.prisma.photo.findMany({
      where: { id: { in: photoIds } },
      take: maxKeys,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { createdAt: 'desc' },
    });

    const bucket =
      process.env.R2_BUCKET_NAME || process.env.AWS_S3_BUCKET || '';

    const results = await Promise.all(
      dbPhotos.map(async (photo) => {
        const thumbKey = photo.thumbS3Key || photo.s3Key;
        const uri = await getSignedUrl(
          this.s3,
          new GetObjectCommand({ Bucket: bucket, Key: thumbKey }),
          stableSigning(),
        );
        return {
          uri,
          date: photo.createdAt.toISOString().slice(0, 10),
          id: photo.id,
          favorite: photo.favorite,
          tags: photo.tags,
          blurred: photo.blurred,
          private: photo.private,
          mimeType: photo.mimeType,
        };
      }),
    );

    const nextToken =
      dbPhotos.length === maxKeys ? dbPhotos[dbPhotos.length - 1].id : null;

    return { photos: results, nextToken };
  }

  async updateFace(
    faceId: string,
    userId: string,
    data: {
      personName?: string;
      confirmed?: boolean;
      ignored?: boolean;
      checked?: boolean;
    },
  ) {
    const face = await this.prisma.face.findUnique({
      where: { id: faceId },
      select: { id: true, photo: { select: { userId: true, id: true } } },
    });

    if (!face || face.photo.userId !== userId) return null;

    await this.namesEdited(userId, !!(data.confirmed && data.personName));
    const updated = await this.prisma.face.update({
      where: { id: faceId },
      data: {
        ...(data.personName !== undefined
          ? { personName: data.personName }
          : {}),
        ...(data.confirmed !== undefined ? { confirmed: data.confirmed } : {}),
        ...(data.ignored !== undefined ? { ignored: data.ignored } : {}),
        ...(data.checked !== undefined ? { checked: data.checked } : {}),
      },
    });

    let suggestedTag: string | null = null;
    if (data.confirmed && data.personName) {
      const photo = await this.prisma.photo.findUnique({
        where: { id: face.photo.id },
        select: { tags: true },
      });
      const normalized = data.personName.trim().toLowerCase();
      if (photo && !photo.tags.includes(normalized)) {
        suggestedTag = normalized;
      }
    }

    return { ...updated, suggestedTag };
  }

  async deleteFacesByPhoto(
    photoId: string,
    userId: string,
    personName?: string,
  ) {
    const photo = await this.prisma.photo.findUnique({
      where: { id: photoId },
      select: { userId: true },
    });

    if (!photo || photo.userId !== userId) throw new Error('Photo not found');

    const where: any = { photoId };
    if (personName) where.personName = personName;

    await this.namesEdited(userId);
    const { count } = await this.prisma.face.deleteMany({ where });
    return { deleted: count };
  }

  async mergePeople(
    userId: string,
    fromPerson: string,
    toPerson: string,
  ): Promise<number> {
    await this.namesEdited(userId);
    const result = await this.prisma.face.updateMany({
      where: {
        photo: { userId },
        personName: fromPerson,
      },
      data: { personName: toPerson },
    });

    return result.count;
  }

  async findMoreFaces(
    userId: string,
    personName: string,
  ): Promise<
    {
      faceId: string;
      photoId: string;
      photoUri: string;
      faceUri: string;
      box: Box;
      distance: number;
    }[]
  > {
    const { people } = await this.getConfirmedEncodings(userId, personName);
    if (people.length === 0) return [];

    const matches: (Box & {
      id: string;
      photoId: string;
      photo: { thumbS3Key: string | null; s3Key: string };
      distance: number;
    })[] = [];
    await this.eachUnnamedBatch(userId, async (batch) => {
      // Infinity: the person has no faces from this face's engine yet.
      const distances = await mapYielding(
        batch,
        (f) =>
          rankPeople(f.encoding as number[], people)[0]?.distance ?? Infinity,
      );
      batch.forEach((f, i) => {
        if (distances[i] < limitsFor(f.encoding as number[]).suggest)
          matches.push({ ...f, distance: distances[i] });
      });
    });
    matches.sort((a, b) => a.distance - b.distance);

    const bucket =
      process.env.R2_BUCKET_NAME || process.env.AWS_S3_BUCKET || '';

    return Promise.all(
      matches.slice(0, FIND_MORE_MAX).map(async (m) => ({
        faceId: m.id,
        photoId: m.photoId,
        photoUri: await getSignedUrl(
          this.s3,
          new GetObjectCommand({
            Bucket: bucket,
            Key: m.photo.thumbS3Key || m.photo.s3Key,
          }),
          stableSigning(),
        ),
        ...(await this.faceCrop(m)),
        distance: Math.round(m.distance * 1000) / 1000,
      })),
    );
  }

  /** Every unnamed face, 500 at a time; fn returns false to stop. */
  private async eachUnnamedBatch(
    userId: string,
    fn: (
      batch: (Box & {
        id: string;
        photoId: string;
        encoding: unknown;
        photo: { thumbS3Key: string | null; s3Key: string };
      })[],
    ) => Promise<void | false>,
  ): Promise<void> {
    let after: string | undefined;
    for (;;) {
      const batch = await this.prisma.face.findMany({
        where: {
          photo: { userId, deletedAt: null, private: false },
          ...UNTOUCHED,
          ...(after ? { id: { gt: after } } : {}),
        },
        select: {
          id: true,
          photoId: true,
          encoding: true,
          boxX: true,
          boxY: true,
          boxWidth: true,
          boxHeight: true,
          photo: { select: { thumbS3Key: true, s3Key: true } },
        },
        orderBy: { id: 'asc' },
        take: 500,
      });
      if (batch.length === 0) return;
      after = batch[batch.length - 1].id;
      if ((await fn(batch)) === false) return;
    }
  }

  private rematching = new Map<
    string,
    { again: boolean; done: Promise<number> }
  >();

  /**
   * Names the faces waiting for review that clearly belong to someone already named.
   * One pass at a time per user; a call during a pass stops it and starts over with today's names.
   */
  // shortcut: every pass compares all unnamed faces with all named ones; make it incremental if a pass takes minutes.
  rematch(userId: string): Promise<number> {
    if (!autoName()) return Promise.resolve(0);
    const running = this.rematching.get(userId);
    if (running) {
      running.again = true;
      return running.done;
    }
    clearTimeout(this.rematchTimers.get(userId));
    this.rematchTimers.delete(userId);
    const state = { again: false, done: Promise.resolve(0) };
    state.done = this.rematchPass(userId)
      .catch((err: Error) => {
        this.logger.error(`Face rematch failed: ${err.message}`);
        return 0;
      })
      .then(async (named) => {
        this.rematching.delete(userId);
        return state.again ? named + (await this.rematch(userId)) : named;
      });
    this.rematching.set(userId, state);
    return state.done;
  }

  private rematchTimers = new Map<string, NodeJS.Timeout>();

  /**
   * Call before writing any change the user makes to names. Naming starts automatic naming once the
   * user stops for a moment (the pass takes minutes of CPU). Any other change only matters to a pass
   * already running: it works with the names from before, so it stops and runs again.
   */
  private async namesEdited(userId: string, naming = false): Promise<void> {
    if (!autoName()) return;
    if (
      !naming &&
      !this.rematching.has(userId) &&
      !this.rematchTimers.has(userId)
    )
      return;
    this.scheduleRematch(userId);
    // Kept in the database so a restart before the pass ends does not lose it (resumeRematch).
    await this.prisma.user.updateMany({
      where: { id: userId, rematchPending: false },
      data: { rematchPending: true },
    });
  }

  private scheduleRematch(userId: string): void {
    clearTimeout(this.rematchTimers.get(userId));
    const timer = setTimeout(() => void this.rematch(userId), REMATCH_DELAY_MS);
    timer.unref();
    this.rematchTimers.set(userId, timer);
  }

  /** On start: the passes a restart left waiting or halfway. */
  private async resumeRematch(): Promise<void> {
    if (!autoName()) return;
    try {
      const users = await this.prisma.user.findMany({
        where: { rematchPending: true },
        select: { id: true },
      });
      for (const { id } of users) this.scheduleRematch(id);
    } catch (e) {
      this.logger.error(`Could not resume automatic naming: ${e}`);
    }
  }

  /**
   * A fingerprint of the user's names: changes whenever a named face is added, renamed or dropped,
   * or a rescan gives it the other engine's measure (its size changes).
   */
  private async namesKey(userId: string): Promise<string> {
    const [r] = await this.prisma.$queryRaw<{ n: bigint; h: bigint | null }[]>`
      SELECT count(*) AS n, sum(hashtext(f.id || ':' || pg_column_size(f.encoding) || ':' || f."personName"))::bigint AS h
      FROM "Face" f JOIN "Photo" p ON p.id = f."photoId"
      WHERE p."userId" = ${userId} AND p."deletedAt" IS NULL AND NOT p.private
        AND f."personName" IS NOT NULL AND f.confirmed AND NOT f.ignored`;
    return `${r.n}:${r.h}`;
  }

  private known = new Map<string, Known>();

  /** The user's confirmed named faces (as getConfirmedEncodings), kept in memory until a name changes. */
  private async knownPeople(userId: string): Promise<Known> {
    const key = await this.namesKey(userId);
    const hit = this.known.get(userId);
    if (hit?.key === key) return hit;
    const faces = await this.prisma.face.findMany({
      where: {
        photo: { userId, deletedAt: null, private: false },
        personName: { not: null },
        confirmed: true,
        ignored: false,
      },
      select: { personName: true, encoding: true, photoId: true },
    });
    const byName = new Map<string, number[][]>();
    for (const f of faces) {
      const name = f.personName as string;
      byName.set(name, [...(byName.get(name) ?? []), f.encoding as number[]]);
    }
    const names = [...byName.keys()];
    const fresh = faces.filter((f) => (f.encoding as number[]).length === DIM);
    const photoIndex = new Map<string, number>();
    for (const f of fresh)
      if (!photoIndex.has(f.photoId))
        photoIndex.set(f.photoId, photoIndex.size);
    const known: Known = {
      key,
      people: names.map((personName) => ({
        personName,
        encodings: byName.get(personName)!,
      })),
      names,
      refs: shared(
        fresh.map((f) => f.encoding as number[]),
        DIM,
      ),
      refPerson: Int32Array.from(fresh, (f) =>
        names.indexOf(f.personName as string),
      ),
      refPhoto: Int32Array.from(fresh, (f) => photoIndex.get(f.photoId)!),
      photoIndex,
    };
    this.known.set(userId, known);
    return known;
  }

  /**
   * rankPeople for many faces at once; the new engine's are worked out in workers. With photoIds,
   * faces of the same photo are not compared (a face must not vouch for itself).
   */
  private async rankMany(
    known: Known,
    encodings: number[][],
    photoIds?: string[],
  ): Promise<Ranked[][]> {
    const out = await mapYielding(encodings, (e) =>
      e.length === DIM ? [] : rankPeople(e, known.people),
    );
    const idx = encodings.flatMap((e, i) => (e.length === DIM ? [i] : []));
    if (idx.length === 0 || known.refPerson.length === 0) return out;
    const people = known.names.length;
    const q = shared(
      idx.map((i) => encodings[i]),
      DIM,
    );
    const qPhoto = Int32Array.from(idx, (i) =>
      photoIds ? (known.photoIndex.get(photoIds[i]) ?? -2) : -1,
    );
    const parts = Math.min(WORKERS, Math.ceil(idx.length / 200));
    const per = Math.ceil(idx.length / parts);
    const chunks = await Promise.all(
      Array.from({ length: parts }, (_, c) =>
        inWorker(
          nearestMeans,
          q.subarray(c * per * DIM, (c + 1) * per * DIM),
          qPhoto.slice(c * per, (c + 1) * per),
          known.refs,
          known.refPerson,
          known.refPhoto,
          people,
          DIM,
          NEAREST,
        ),
      ),
    );
    chunks.forEach((means, c) => {
      for (let j = 0; j * people < means.length; j++)
        out[idx[c * per + j]] = rankFromMeans(
          means.subarray(j * people, (j + 1) * people),
          known.names,
        );
    });
    return out;
  }

  private async rematchPass(userId: string): Promise<number> {
    const known = await this.knownPeople(userId);
    // The user changed names since `known` was read: writing them would bring back what they corrected.
    const outdated = () =>
      this.rematchTimers.has(userId) || !!this.rematching.get(userId)?.again;
    let named = 0;
    if (known.names.length > 0)
      await this.eachUnnamedBatch(userId, async (batch) => {
        if (outdated()) return false;
        const encodings = batch.map((f) => f.encoding as number[]);
        const names = (await this.rankMany(known, encodings)).map((r, i) =>
          decideMatch(r, encodings[i]),
        );
        const idsByName = new Map<string, string[]>();
        batch.forEach((f, i) => {
          const name = names[i];
          if (name) idsByName.set(name, [...(idsByName.get(name) ?? []), f.id]);
        });
        for (const [personName, ids] of idsByName) {
          if (outdated()) return false;
          const { count } = await this.prisma.face.updateMany({
            where: { id: { in: ids }, ...UNTOUCHED },
            data: { personName, confirmed: true },
          });
          named += count;
        }
      });
    if (!outdated())
      await this.prisma.user.updateMany({
        where: { id: userId, rematchPending: true },
        data: { rematchPending: false },
      });
    if (named > 0)
      this.logger.log(`Face rematch named ${named} faces for user ${userId}`);
    return named;
  }

  async cleanupPrivateFaces(userId: string): Promise<{ deleted: number }> {
    const result = await this.prisma.face.deleteMany({
      where: {
        photo: { userId, private: true },
      },
    });
    return { deleted: result.count };
  }
}
