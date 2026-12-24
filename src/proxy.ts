import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';

const videoLimit = 2 * 1024 ** 3;
const srtLimit = 2 * 1024 ** 2;
const hashBlock = 16 * 1024 ** 2;
const platforms = {
  '9:16': 'youtube_shorts',
  '16:9': 'landscape',
  auto: 'auto',
};
const uuid = z
  .string()
  .regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i)
  .toLowerCase();
const options = z.strictObject({
  video_path: z.string().min(1).optional(),
  source_url: z.string().min(1).optional(),
  upload_id: uuid.optional(),
  subtitle_path: z.string().min(1).optional(),
  subtitle_srt: z.string().min(1).optional(),
  subtitle_name: z
    .string()
    .max(255)
    .regex(/^[^/\\\r\n]+\.srt$/i)
    .optional(),
  aspect_ratio: z.enum(['9:16', '16:9', 'auto']).optional(),
  captions: z.boolean().optional(),
  caption_style: z
    .enum(['auto', 'clean', 'bold', 'box', 'accent', 'highlight'])
    .optional(),
  wait: z.boolean().optional(),
  wait_timeout_seconds: z.number().min(0).max(55).optional(),
  idempotency_key: uuid.optional(),
});

export class InputError extends Error {}
export function checkedUrl(url: URL) {
  if (
    url.username ||
    url.password ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw new InputError('Use HTTPS or a local loopback address.');
  return url;
}

export function localTool(tool: Tool): Tool {
  if (tool.name !== 'create_clip_project') return tool;
  return {
    ...tool,
    description:
      'Choose one video source. Use video_path for a local file, source_url for a public link or upload_id for a finalized upload. Use subtitle_path or subtitle_srt for custom subtitles.',
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        video_path: {
          type: 'string',
          description:
            'Local MP4, MOV, MKV, WebM or AVI video up to 2 GB and two hours.',
        },
        subtitle_path: {
          type: 'string',
          description: 'Local UTF-8 .srt file up to 2 MB.',
        },
      },
    },
  };
}

async function withFile<T>(
  path: string,
  limit: number,
  read: (file: FileHandle, size: number) => Promise<T>
) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
  ).catch(() => {
    throw new InputError('Select a readable local file.');
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit)
      throw new InputError(
        limit === srtLimit
          ? 'Select a nonempty SRT file up to 2 MB.'
          : 'Select a nonempty video file up to 2 GB.'
      );
    return await read(file, stat.size);
  } finally {
    await file.close();
  }
}

async function readBytes(file: FileHandle, size: number, position = 0) {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(
      buffer,
      offset,
      size - offset,
      position + offset
    );
    if (!bytesRead) throw new InputError('The file changed during the upload.');
    offset += bytesRead;
  }
  return buffer;
}

// Match the workspace receipt: SHA-256 of the ordered binary 16 MiB block digests.
async function fingerprint(
  file: FileHandle,
  size: number,
  signal: AbortSignal
) {
  const hash = createHash('sha256');
  for (let pos = 0; pos < size; pos += hashBlock) {
    signal.throwIfAborted();
    const bytes = await readBytes(file, Math.min(hashBlock, size - pos), pos);
    hash.update(createHash('sha256').update(bytes).digest());
  }
  return hash.digest('hex');
}

function localSource(value?: string) {
  if (!value) return;
  if (/^file:\/\//i.test(value)) return fileURLToPath(value);
  if (/^https?:\/\//i.test(value) || /^([\w-]+\.)+[a-z]+\//i.test(value))
    return;
  if (
    /^(?:[./\\]|[a-z]:[\\/])/i.test(value) ||
    /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(value)
  )
    return value;
}

export async function prepareProject(
  args: Record<string, unknown>,
  endpoint: URL,
  key: string,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  const parsed = options.safeParse(args);
  if (!parsed.success)
    throw new InputError('Check the project options and file paths.');
  const { video_path, subtitle_path, ...input } = parsed.data;
  if (
    [video_path, input.source_url, input.upload_id].filter(Boolean).length !== 1
  )
    throw new InputError('Provide one video source.');
  if (subtitle_path) {
    if (input.subtitle_srt || extname(subtitle_path).toLowerCase() !== '.srt')
      throw new InputError('Provide one UTF-8 SRT file or inline subtitles.');
    input.subtitle_srt = await withFile(
      subtitle_path,
      srtLimit,
      async (file, size) => {
        const bytes = await readBytes(file, size);
        try {
          return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          throw new InputError('Save the SRT file as UTF-8.');
        }
      }
    );
    input.subtitle_name = basename(subtitle_path);
  }
  if (
    (input.subtitle_name && !input.subtitle_srt) ||
    (input.subtitle_srt &&
      (input.upload_id ||
        Buffer.byteLength(input.subtitle_srt) > srtLimit ||
        Buffer.from(input.subtitle_srt).toString() !== input.subtitle_srt))
  )
    throw new InputError(
      'Provide UTF-8 SRT subtitles up to 2 MB with a new video source.'
    );
  const path = video_path ?? localSource(input.source_url);
  if (!path) return input;
  const id = input.idempotency_key ?? randomUUID();
  const url = checkedUrl(new URL(endpoint));
  url.pathname = url.pathname.replace(/\/$/, '') + '/uploads';
  async function control(body: Record<string, unknown>) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id, ...body }),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(65000)]),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok)
      throw new InputError(
        typeof json?.error === 'string'
          ? json.error
          : 'The upload request failed. Check your API key and credit balance.'
      );
    return json;
  }

  await withFile(path, videoLimit, async (file, size) => {
    const header = await readBytes(file, Math.min(size, 8192));
    const type = await fileTypeFromBuffer(header).catch(() => undefined);
    if (
      !type ||
      !['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi'].includes(type.ext) ||
      !type.mime.startsWith('video/')
    )
      throw new InputError('Select an MP4, MOV, MKV, WebM or AVI video.');
    const name = /\.(mp4|mov|webm|mkv|avi)$/i.test(path)
      ? basename(path)
      : basename(path, extname(path)) +
        '.' +
        (type.ext === 'm4v' ? 'mp4' : type.ext);
    const settings = {
      platform: platforms[input.aspect_ratio ?? '9:16'],
      output_captions: input.captions ?? true,
      caption_style: input.caption_style ?? 'auto',
      subtitle: input.subtitle_srt,
    };
    const receipt = await control({
      action: 'begin',
      name,
      size,
      fingerprint: await fingerprint(file, size, signal),
      analysis_mode: 'speech_first',
      ...settings,
    });
    if (receipt?.id !== id)
      throw new InputError('The upload ID could not be verified.');
    if (receipt.accepted === true) return;
    const { partSize, done } = receipt;
    if (
      !Number.isSafeInteger(partSize) ||
      partSize <= 0 ||
      Math.ceil(size / partSize) > 128 ||
      !Array.isArray(done)
    )
      throw new InputError('The upload session is invalid.');
    for (let n = 1; n <= Math.ceil(size / partSize); n++) {
      if (done.includes(n)) continue;
      const signed = await control({ action: 'sign', numbers: [n] });
      const target = checkedUrl(new URL(signed.urls[n]));
      const start = (n - 1) * partSize;
      const end = Math.min(n * partSize, size) - 1;
      const stream = file.createReadStream({ start, end, autoClose: false });
      const init: RequestInit & { duplex: 'half' } = {
        method: 'PUT',
        redirect: 'error',
        duplex: 'half',
        headers: { 'Content-Length': String(end - start + 1) },
        body: stream as unknown as BodyInit,
        signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      };
      const part = await fetch(target, init);
      await part.body?.cancel();
      if (!part.ok)
        throw new InputError(
          'A video part could not be uploaded. Retry with the same idempotency key.'
        );
    }
    const result = await control({ action: 'finish', ...settings });
    if (result?.id !== id || result.accepted !== true)
      throw new InputError('The project submission could not be verified.');
  });
  return {
    upload_id: id,
    wait: input.wait,
    wait_timeout_seconds: input.wait_timeout_seconds,
  };
}
