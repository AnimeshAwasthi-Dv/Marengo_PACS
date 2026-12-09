import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RenewistAdapter } from './renewistAdapter';

test('Renewist multipart includes study ZIP, s3_url when mapped, configured location, and keeps the marengo slug', async () => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'renewist-location-'));
 const zip = path.join(dir, 'study.zip');
 const attachment = path.join(dir, 'notes.txt');
 await fs.writeFile(zip, 'test study archive');
 await fs.writeFile(attachment, 'clinical history note');
 const studyS3Url = 's3://marengo-studies/studies/test-job/study.zip';
 const bodies: string[] = [];
 const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
  bodies.push(Buffer.concat(chunks).toString()); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ job_id: 'accepted' }));
 });
 const previous = process.env.RENEWIST_OUTBOUND_STUDY_SUBMISSION_URL;
 try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address() as { port: number };
  process.env.RENEWIST_OUTBOUND_STUDY_SUBMISSION_URL = 'http://127.0.0.1:' + address.port + '/reports';
  const adapter = new RenewistAdapter({ apiKey: 'local-test-only' });
  for (const location of [' Ahmedabad ', 'Faridabad', null]) await adapter.submitStudy({ dectrocelJobId: 'test-job', workflowType: 'TELERADIOLOGY_ONLY', studyZipPath: zip, studyS3Url, location });
  assert(bodies[0].includes('name="location"\r\n\r\nAhmedabad\r\n'));
  assert(bodies[1].includes('name="location"\r\n\r\nFaridabad\r\n'));
  assert(bodies[2].includes('name="location"\r\n\r\n\r\n'));
  for (const body of bodies) {
    assert(body.includes('name="hospital_slug"\r\n\r\nmarengo\r\n'));
    assert(body.includes('name="study"; filename="study.zip"'));
    assert(body.includes(`name="s3_url"\r\n\r\n${studyS3Url}\r\n`));
  }
  await adapter.submitStudy({
    dectrocelJobId: 'metadata-s3-job',
    workflowType: 'TELERADIOLOGY_ONLY',
    studyZipPath: zip,
    metadata: {
      storage: { originalStudy: { bucket: 'b1', key: 'k1.zip', url: 'https://cdn.example.com/k1.zip' } },
      clinicalIndicationAttachments: [{ filePath: attachment, originalName: 'notes.txt' }],
    },
  });
  const metadataBody = bodies.at(-1)!;
  assert(metadataBody.includes('name="study"; filename="study.zip"'));
  assert(metadataBody.includes('name="s3_url"\r\n\r\nhttps://cdn.example.com/k1.zip\r\n'));
  assert(metadataBody.includes('name="clinical_indication_attachment"; filename="clinical-indication-metadata-s3-job.zip"'));
  // Capture the actual multipart request; never send test studies to the external service.
  for (const [priority, metadata, expected] of [
    ['URGENT', {}, 'true'], ['REGULAR', {}, 'false'],
    ['REGULAR', { priority: 'URGENT' }, 'false'],
    [' urgent ', {}, 'true'], [undefined, { priority: 'URGENT' }, 'true'],
    [undefined, {}, 'false'],
  ] as const) {
    await adapter.submitStudy({ dectrocelJobId: 'priority-test', workflowType: 'TELERADIOLOGY_ONLY', studyZipPath: zip, priority, metadata });
    const body = bodies.at(-1)!;
    assert.equal((body.match(/name="urgent"/g) ?? []).length, 1);
    assert.ok(body.includes(`name="urgent"\r\n\r\n${expected}\r\n`), `Priority ${priority} must send urgent=${expected}`);
  }
 } finally {
  if (previous === undefined) delete process.env.RENEWIST_OUTBOUND_STUDY_SUBMISSION_URL; else process.env.RENEWIST_OUTBOUND_STUDY_SUBMISSION_URL = previous;
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  await fs.rm(dir, { recursive: true, force: true });
 }
});
