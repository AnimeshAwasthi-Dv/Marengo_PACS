import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { RenewistAdapter } from './renewistAdapter';

test('Renewist multipart sends S3 URLs in study and clinical_indication_attachment fields with configured location and priority', async () => {
 const studyS3Url = 's3://marengo-studies/studies/test-job/study.zip';
 const attachmentS3Url = 's3://marengo-studies/studies/metadata-s3-job/clinical-indication-metadata-s3-job.zip';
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
  await assert.rejects(
    adapter.submitStudy({ dectrocelJobId: 'missing-s3', workflowType: 'TELERADIOLOGY_ONLY' }),
    /Study S3 URL is required/,
  );
  await assert.rejects(
    adapter.submitStudy({
      dectrocelJobId: 'missing-attachment-s3',
      workflowType: 'TELERADIOLOGY_ONLY',
      studyS3Url,
      metadata: { clinicalIndicationAttachments: [{ filePath: '/tmp/notes.txt', originalName: 'notes.txt' }] },
    }),
    /Clinical indication attachment S3 URL is required/,
  );
  for (const location of [' Ahmedabad ', 'Faridabad', null]) await adapter.submitStudy({ dectrocelJobId: 'test-job', workflowType: 'TELERADIOLOGY_ONLY', studyS3Url, location });
  assert(bodies[0].includes('name="location"\r\n\r\nAhmedabad\r\n'));
  assert(bodies[1].includes('name="location"\r\n\r\nFaridabad\r\n'));
  assert(bodies[2].includes('name="location"\r\n\r\n\r\n'));
  for (const body of bodies) {
    assert(body.includes('name="hospital_slug"\r\n\r\nmarengo\r\n'));
    assert(body.includes(`name="study"\r\n\r\n${studyS3Url}\r\n`));
    assert(!body.includes('filename="study.zip"'));
  }
  await adapter.submitStudy({
    dectrocelJobId: 'metadata-s3-job',
    workflowType: 'TELERADIOLOGY_ONLY',
    metadata: {
      storage: {
        originalStudy: { bucket: 'b1', key: 'k1.zip', url: 'https://cdn.example.com/k1.zip' },
        clinicalIndicationAttachment: { bucket: 'b1', key: 'att.zip', url: attachmentS3Url },
      },
      clinicalIndicationAttachments: [{ filePath: '/tmp/notes.txt', originalName: 'notes.txt' }],
    },
  });
  const metadataBody = bodies.at(-1)!;
  assert(metadataBody.includes('name="study"\r\n\r\nhttps://cdn.example.com/k1.zip\r\n'));
  assert(metadataBody.includes(`name="clinical_indication_attachment"\r\n\r\n${attachmentS3Url}\r\n`));
  // Capture the actual multipart request; never send test studies to the external service.
  for (const [priority, metadata, expected] of [
    ['URGENT', {}, 'true'], ['REGULAR', {}, 'false'],
    ['REGULAR', { priority: 'URGENT' }, 'false'],
    [' urgent ', {}, 'true'], [undefined, { priority: 'URGENT' }, 'true'],
    [undefined, {}, 'false'],
  ] as const) {
    await adapter.submitStudy({ dectrocelJobId: 'priority-test', workflowType: 'TELERADIOLOGY_ONLY', studyS3Url, priority, metadata });
    const body = bodies.at(-1)!;
    assert.equal((body.match(/name="urgent"/g) ?? []).length, 1);
    assert.ok(body.includes(`name="urgent"\r\n\r\n${expected}\r\n`), `Priority ${priority} must send urgent=${expected}`);
  }
 } finally {
  if (previous === undefined) delete process.env.RENEWIST_OUTBOUND_STUDY_SUBMISSION_URL; else process.env.RENEWIST_OUTBOUND_STUDY_SUBMISSION_URL = previous;
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
 }
});
