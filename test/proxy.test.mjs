import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { localTool, prepareProject } from '../dist/proxy.js';

const directory = await mkdtemp(join(tmpdir(), 'acg-mcp-'));
const video = join(directory, 'sample.mp4');
const subtitles = join(directory, 'captions.srt');
const bytes = Buffer.from(
  '000000186674797069736f6d0000000069736f6d6d703432',
  'hex'
);
const srt = '1\n00:00:00,000 --> 00:00:01,000\n字幕';
const link = 'https://youtu.be/abcdefghijk';
const prepare = (args) =>
  prepareProject(
    args,
    new URL('https://api.test/api/mcp'),
    'test-key',
    new AbortController().signal
  );
before(async () => {
  await writeFile(video, bytes);
  await writeFile(subtitles, srt);
});
after(() => rm(directory, { recursive: true, force: true }));

test('local paths are advertised only for project creation and never sent with a public link', async () => {
  const tool = {
    name: 'create_clip_project',
    inputSchema: {
      type: 'object',
      properties: { source_url: { type: 'string' } },
    },
  };
  const properties = localTool(tool).inputSchema.properties;
  assert.ok(
    properties.video_path && properties.subtitle_path && properties.source_url
  );
  assert.deepEqual(
    await prepare({ source_url: link, subtitle_path: subtitles }),
    { source_url: link, subtitle_name: 'captions.srt', subtitle_srt: srt }
  );
});

test('multipart upload skips completed parts, streams exact ranges and isolates credentials', async (t) => {
  const id = randomUUID();
  const actions = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    if (init.method === 'PUT') {
      assert.equal(url.hostname, 'storage.test');
      assert.equal(headers.get('authorization'), null);
      assert.equal(headers.get('x-api-key'), null);
      assert.equal(headers.get('content-length'), '9');
      assert.equal(typeof init.body.pipe, 'function');
      const chunks = [];
      for await (const chunk of init.body) chunks.push(chunk);
      const start = Number(url.pathname.slice(1)) === 1 ? 0 : 9;
      assert.deepEqual(Buffer.concat(chunks), bytes.subarray(start, start + 9));
      actions.push('put');
      return new Response(null, { status: 200 });
    }
    assert.equal(url.href, 'https://api.test/api/mcp/uploads');
    assert.equal(headers.get('authorization'), 'Bearer test-key');
    const body = JSON.parse(init.body);
    assert.equal(body.id, id);
    actions.push(body.action);
    if (body.action === 'sign') {
      const n = body.numbers[0];
      return Response.json({ urls: { [n]: 'https://storage.test/' + n } });
    }
    assert.equal(body.subtitle, srt);
    assert.equal(body.output_captions, false);
    assert.equal(body.platform, 'landscape');
    assert.equal(body.caption_style, 'bold');
    if (body.action === 'begin') {
      assert.equal(body.name, 'sample.mp4');
      assert.equal(body.analysis_mode, 'speech_first');
      assert.equal(
        body.fingerprint,
        createHash('sha256')
          .update(createHash('sha256').update(bytes).digest())
          .digest('hex')
      );
      return Response.json({ id, partSize: 9, done: [3] });
    }
    return Response.json({ id, accepted: true });
  });
  const args = await prepare({
    source_url: video,
    subtitle_path: subtitles,
    captions: false,
    caption_style: 'bold',
    aspect_ratio: '16:9',
    idempotency_key: id,
    wait: true,
    wait_timeout_seconds: 21,
  });
  assert.deepEqual(args, {
    upload_id: id,
    wait: true,
    wait_timeout_seconds: 21,
  });
  assert.deepEqual(actions, ['begin', 'sign', 'put', 'sign', 'put', 'finish']);
});

test('accepted receipts return directly and a mismatched receipt fails closed', async (t) => {
  const id = randomUUID();
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ id, accepted: true })
  );
  assert.equal(
    (await prepare({ video_path: video, idempotency_key: id })).upload_id,
    id
  );
  await assert.rejects(prepare({ video_path: video }), /ID/);
});

test('rejects invalid, oversized and conflicting files before contacting the service', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('unexpected request');
  });
  const fake = join(directory, 'fake.mp4');
  const bad = join(directory, 'bad.srt');
  await writeFile(fake, 'not a video');
  await writeFile(bad, Buffer.from([255]));
  await assert.rejects(prepare({ video_path: fake }), /MP4/);
  await assert.rejects(prepare({ video_path: directory }), /video/);
  await assert.rejects(
    prepare({ video_path: video, source_url: link }),
    /one video/
  );
  await assert.rejects(
    prepare({ source_url: link, subtitle_path: bad }),
    /UTF-8/
  );
  await assert.rejects(
    prepare({ source_url: link, subtitle_path: subtitles, subtitle_srt: srt }),
    /one UTF-8/
  );
  await truncate(fake, 2 * 1024 ** 3 + 1);
  await truncate(bad, 2 * 1024 ** 2 + 1);
  await assert.rejects(prepare({ video_path: fake }), /2 GB/);
  await assert.rejects(
    prepare({ video_path: video, subtitle_path: bad }),
    /2 MB/
  );
  assert.equal(network.mock.callCount(), 0);
});
