import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Request, Router } from 'express';
import { Storage } from '@google-cloud/storage';
import multer from 'multer';
import type { Resume } from './generated/prisma/client.js';
import { config } from './config.js';
import {
  atomic,
  audited,
  authorize,
  currentUser,
  db,
  enforce,
  live,
  logger,
  ok,
  required,
  routeId,
  softDelete,
  stamp,
} from './core.js';

const mimeTypes: Record<string, string[]> = {
  '.pdf': ['application/pdf'],
  '.docx': [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/zip',
    'application/x-zip-compressed',
  ],
  '.doc': ['application/msword', 'application/vnd.ms-word', 'application/x-msword'],
};
const signatures: Record<string, Buffer> = {
  '.pdf': Buffer.from('%PDF'),
  '.docx': Buffer.from('504b0304', 'hex'),
  '.doc': Buffer.from('d0cf11e0a1b11ae1', 'hex'),
};
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, parts: 10 },
});
const gcs = ['googlecloudstorage', 'gcp', 'gcs'].includes(config.storage.toLowerCase());
const bucket = gcs && config.bucket ? new Storage().bucket(config.bucket) : undefined;

function storedFile(fileUrl: string) {
  if (bucket) {
    const base = `https://storage.googleapis.com/${bucket.name}/`;
    const uri = `gs://${bucket.name}/`;
    const key = fileUrl.startsWith(base)
      ? fileUrl.slice(base.length)
      : fileUrl.startsWith(uri)
        ? fileUrl.slice(uri.length)
        : undefined;
    return key ? { file: bucket.file(decodeURIComponent(key)) } : null;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(fileUrl, 'http://local').pathname);
  } catch {
    return null;
  }
  const match = /^\/uploads\/(resumes\/)?([^/\\]+)$/.exec(pathname);
  return match && match[2] !== '.' && match[2] !== '..'
    ? { path: resolve(config.uploads, match[1] ?? '', match[2]) }
    : null;
}

async function removeFile(fileUrl: string) {
  const target = storedFile(fileUrl);
  try {
    if (target?.file) await target.file.delete({ ignoreNotFound: true });
    else if (target?.path) await unlink(target.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      logger.warn({ type: (error as Error).name }, 'resume file cleanup failed');
  }
}

function resumeDto({ id, candidateId, fileUrl, fileName, fileType, fileSize, uploadedAt, isActive }: Resume) {
  return { id, candidateId, fileUrl, fileName, fileType, fileSize: Number(fileSize), uploadedAt, isActive };
}

async function canReadResume(req: Request, resume: Resume) {
  if (currentUser(req).id === resume.candidateId || req.identity?.role === 'ADMIN') return true;
  if (req.identity?.role !== 'RECRUITER' && req.identity?.role !== 'INTERVIEWER') return false;
  const companyId = req.identity.companyId;
  if (!companyId) return false;
  return Boolean(
    await db.application.count({
      where: { ...live, candidateId: resume.candidateId, job: { ...live, companyId, company: live } },
    }),
  );
}

export function resumeRoutes(api: Router) {
  api.post('/resumes/upload', authorize(), upload.single('file'), async (req, res) => {
    const candidate = currentUser(req);
    const file = required(req.file, 'Please select a valid resume file.', 400);
    enforce(file.size > 0, 400, 'Please select a valid resume file.');
    const name = basename(file.originalname.replaceAll('\\', '/'));
    const extension = extname(name).toLowerCase();
    enforce(
      signatures[extension],
      400,
      'Invalid file type. Only PDF and Word documents (.pdf, .docx, .doc) are permitted.',
    );
    enforce(
      mimeTypes[extension].includes(file.mimetype.toLowerCase()),
      400,
      `Content-Type header '${file.mimetype}' does not match the file extension '${extension}'.`,
    );
    enforce(
      file.buffer.subarray(0, signatures[extension].length).equals(signatures[extension]),
      400,
      `File signature validation failed. The contents do not match a valid ${extension.slice(1).toUpperCase()} document.`,
    );
    const base = name
      .slice(0, -extension.length)
      .replace(/[^\p{L}\p{N}\w\s.-]/gu, '_')
      .replace(/\s+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 160);
    const fileName = `${base || `document_${randomUUID().slice(0, 8)}`}${extension}`;
    const objectName = `resumes/${randomUUID().replaceAll('-', '')}_${fileName}`;
    let fileUrl: string;
    if (gcs) {
      const storage = required(bucket, 'Resume storage is unavailable.', 503);
      await storage.file(objectName).save(file.buffer, { contentType: file.mimetype, resumable: false });
      fileUrl = `https://storage.googleapis.com/${storage.name}/${objectName}`;
    } else {
      const path = resolve(config.uploads, objectName);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.buffer, { flag: 'wx' });
      fileUrl = `/uploads/${objectName}`;
    }
    try {
      const resume = await atomic(async (tx) => {
        const previous = await tx.resume.findMany({
          where: { ...live, candidateId: candidate.id, isActive: true },
        });
        for (const old of previous)
          await audited(
            tx,
            req,
            'Resume',
            old,
            tx.resume.update({ where: { id: old.id }, data: { isActive: false } }),
          );
        return audited(
          tx,
          req,
          'Resume',
          null,
          tx.resume.create({
            data: {
              ...stamp(),
              candidateId: candidate.id,
              fileUrl,
              fileName,
              fileType: file.mimetype,
              fileSize: BigInt(file.size),
              uploadedAt: new Date(),
              isActive: true,
            },
          }),
        );
      });
      ok(
        res,
        {
          id: resume.id,
          fileUrl,
          fileName,
          fileSize: file.size,
          message: 'Resume uploaded and set as active successfully.',
        },
        'Resume uploaded successfully',
      );
    } catch (error) {
      await removeFile(fileUrl);
      throw error;
    }
  });

  api.get('/resumes/me', authorize(), async (req, res) => {
    const resume = required(
      await db.resume.findFirst({
        where: { ...live, candidateId: currentUser(req).id, isActive: true },
        orderBy: { uploadedAt: 'desc' },
      }),
      'No active resume found for this candidate.',
    );
    ok(res, resumeDto(resume));
  });

  api.get('/resumes/:id', authorize(), async (req, res) => {
    const resume = required(
      await db.resume.findFirst({ where: { ...live, id: routeId(req), candidate: live } }),
      'Resume not found.',
    );
    enforce(await canReadResume(req, resume), 403, 'You do not have permission to view this resume.');
    ok(res, resumeDto(resume));
  });

  api.get('/resumes/:id/download', authorize(), async (req, res) => {
    const missing = 'Resume file not found on server';
    const resume = required(
      await db.resume.findFirst({ where: { ...live, id: routeId(req), candidate: live } }),
      missing,
    );
    enforce(await canReadResume(req, resume), 404, missing);
    const target = required(storedFile(resume.fileUrl), missing);
    if (target.file) {
      enforce((await target.file.exists())[0], 404, missing);
      res.attachment(basename(target.file.name)).type(resume.fileType);
      await pipeline(target.file.createReadStream(), res);
    } else if (target.path) {
      enforce(
        await stat(target.path).then(
          (file) => file.isFile(),
          () => false,
        ),
        404,
        missing,
      );
      res.attachment(basename(target.path)).type(resume.fileType);
      await pipeline(createReadStream(target.path), res);
    }
  });

  api.delete('/resumes/:id', authorize(), async (req, res) => {
    const id = routeId(req);
    const candidateId = currentUser(req).id;
    const resume = await atomic(async (tx) => {
      const before = required(
        await tx.resume.findFirst({ where: { ...live, id, candidateId } }),
        'Resume not found.',
      );
      return audited(
        tx,
        req,
        'Resume',
        before,
        tx.resume.update({ where: { id }, data: { ...softDelete(), isActive: false } }),
      );
    });
    if (!(await db.application.count({ where: { ...live, resumeSnapshotUrl: resume.fileUrl } })))
      await removeFile(resume.fileUrl);
    ok(res, true, 'Resume deleted successfully');
  });
}
