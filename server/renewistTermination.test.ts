import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import type { AddressInfo } from 'node:net'
import type { PrismaClient } from '@prisma/client'
import {
  authenticateRenewistTermination, createRenewistTerminationHandler, renewistTerminationSchema,
  RenewistTerminationError, terminateRenewistStudy,
} from './renewistTermination'

const input = renewistTerminationSchema.parse({ dectrocel_job_id: 'job-123', renewist_job_id: 'renewist-123', reason: 'Images are incomplete; please reacquire the study.' })
const context = { requestId: 'terminate-request-123', ip: '127.0.0.1' }
function fixture() {
  const writes: { model: string; data: Record<string, unknown> }[] = []
  const state = {
    provider: { id: 'renewist-provider', active: true },
    mapping: { id: 'mapping-123', providerId: 'renewist-provider', processingJobId: 'job-123', providerJobId: 'renewist-123', reportReviewId: 'report-123', status: 'SUBMITTED_TO_TELERADIOLOGY' },
    job: { id: 'job-123', clientId: 'center-a', providerJobId: 'renewist-123', status: 'submitted_to_outsourced_teleradiology', clinicalStatus: 'PENDING', updatedAt: new Date('2026-11-19T00:00:00Z') },
    study: { id: 'study-123', clientId: 'center-a', studyInstanceUid: '1.2.3', workflowStatus: 'SubmittedToRadiology', processingJobId: 'job-123' },
    finalReport: null as { id: string } | null,
    existing: null as Record<string, unknown> | null,
    claimCount: 1,
    failAudit: false,
  }
  const write = (model: string, args: { data: Record<string, unknown> }) => { writes.push({ model, data: args.data }); return {} }
  const tx = {
    teleradiologyProvider: { findUnique: async () => state.provider },
    providerApiRequest: {
      findUnique: async () => state.existing,
      create: async (args: { data: Record<string, unknown> }) => { state.existing = args.data; return write('request', args) },
    },
    providerJobMapping: {
      findUnique: async () => state.mapping,
      updateMany: async (args: { data: Record<string, unknown> }) => write('mapping', args),
      findMany: async () => [{ reportReviewId: state.mapping.reportReviewId }],
    },
    processingJob: {
      findUnique: async () => state.job,
      updateMany: async (args: { where: { id: string; status: string; updatedAt: Date }; data: Record<string, unknown> }) => {
        assert.deepEqual(args.where, { id: state.job.id, status: state.job.status, updatedAt: state.job.updatedAt })
        write('job', args); return { count: state.claimCount }
      },
    },
    availableBridgeStudy: { findUnique: async () => state.study, update: async (args: { data: Record<string, unknown> }) => write('study', args) },
    reportReview: { findFirst: async (args: { where: { clientId: string; status: unknown } }) => {
      assert.equal(args.where.clientId, state.job.clientId)
      assert.deepEqual(args.where.status, { in: ['APPROVED', 'PUSHED'] })
      return state.finalReport
    } },
    bridgeDispatchRequest: { updateMany: async (args: { data: Record<string, unknown> }) => write('dispatch', args) },
    notificationOutbox: { updateMany: async (args: { data: Record<string, unknown> }) => write('notifications', args) },
    pacsReturnJob: { updateMany: async (args: { data: Record<string, unknown> }) => write('pacs', args) },
    jobStatusHistory: { create: async (args: { data: Record<string, unknown> }) => write('history', args) },
    auditLog: { create: async (args: { data: Record<string, unknown> }) => {
      if (state.failAudit) throw new Error('Audit unavailable')
      return write('audit', args)
    } },
  }
  const db = { $transaction: async (task: (client: typeof tx) => Promise<unknown>, options: unknown) => {
    assert.deepEqual(options, { isolationLevel: 'Serializable', timeout: 15000, maxWait: 5000 })
    const before = writes.length
    try { return await task(tx) } catch (error) { writes.splice(before); throw error }
  } } as unknown as Pick<PrismaClient, '$transaction'>
  return { state, writes, db }
}

test('termination requires a dedicated inbound header key and applies the IP allowlist to keyed requests', () => {
  const req = (key?: string, ip = '::ffff:127.0.0.1') => ({ get: () => key, ip }) as Parameters<typeof authenticateRenewistTermination>[0]
  const env = { RENEWIST_API_KEY: 'inbound-secret', RENEWIST_ALLOWED_IPS: '127.0.0.1', RENEWIST_OUTBOUND_API_KEY: 'outbound-secret' }
  authenticateRenewistTermination(req('inbound-secret'), env)
  for (const key of [undefined, 'wrong', 'outbound-secret']) assert.throws(() => authenticateRenewistTermination(req(key), env), { status: 401 })
  assert.throws(() => authenticateRenewistTermination(req('inbound-secret', '10.0.0.1'), env), { status: 403 })
  assert.throws(() => authenticateRenewistTermination(req('inbound-secret'), { ...env, RENEWIST_API_ENABLED: 'false' }), { status: 503 })
  assert.throws(() => authenticateRenewistTermination(req('inbound-secret'), {}), { status: 503 })
})

test('termination rejects empty reasons, oversized reasons, missing IDs and unrecognized parameters', () => {
  for (const change of [{ reason: '   ' }, { reason: 'a'.repeat(2001) }, { dectrocel_job_id: '' }, { client_id: 'other-center' }]) {
    assert.equal(renewistTerminationSchema.safeParse({ ...input, ...change }).success, false)
  }
})

test('termination atomically stops a mapped reporting attempt, blocks automatic resubmission, and records the reason', async () => {
  const { db, writes } = fixture()
  const response = await terminateRenewistStudy(db, input, context)
  assert.equal(response.status, 'CANCELLED')
  assert.equal(response.workflow_status, 'Available')
  assert.equal(response.reason, input.reason)
  assert.equal(response.duplicate, false)
  assert.deepEqual(writes.map(w => w.model), ['job', 'study', 'dispatch', 'mapping', 'notifications', 'pacs', 'history', 'audit', 'request'])
  const job = writes.find(w => w.model === 'job')!.data
  assert.equal(job.status, 'cancelled'); assert.equal(job.error, input.reason); assert.equal(job.submissionRetryAt, null)
  const study = writes.find(w => w.model === 'study')!.data
  assert.equal(study.processingJobId, null); assert.equal(study.submittedAt, null); assert.equal(study.autoSubmitAt, null); assert.equal(study.autoSubmitBlocked, true)
  assert.equal(writes.find(w => w.model === 'history')!.data.reason, input.reason)
  assert.equal(writes.find(w => w.model === 'audit')!.data.action, 'RENEWIST_PROCESSING_TERMINATED')
})

test('retrying the same request returns the stored result without modifying a later reporting attempt', async () => {
  const { db, writes, state } = fixture()
  const first = await terminateRenewistStudy(db, input, context)
  writes.length = 0
  state.job.id = 'new-reporting-attempt'
  const duplicate = await terminateRenewistStudy(db, input, context)
  assert.deepEqual(duplicate, { ...first, duplicate: true })
  assert.equal(writes.length, 0)
  await assert.rejects(terminateRenewistStudy(db, { ...input, reason: 'Different reason' }, context), { code: 'REQUEST_ID_CONFLICT' })
})

test('request IDs from report callbacks cannot be reused as termination requests', async () => {
  const { db, writes, state } = fixture()
  state.existing = { endpoint: '/reports', status: 'ACCEPTED' }
  await assert.rejects(terminateRenewistStudy(db, input, context), { code: 'REQUEST_ID_CONFLICT' })
  assert.equal(writes.length, 0)
})

test('other providers and mismatched Renewist IDs cannot terminate an attempt', async () => {
  for (const wrongProvider of [true, false]) {
    const { db, writes, state } = fixture()
    if (wrongProvider) state.mapping.providerId = 'another-provider'
    else state.mapping.providerJobId = 'another-renewist-job'
    await assert.rejects(terminateRenewistStudy(db, input, context), { code: wrongProvider ? 'STUDY_NOT_FOUND' : 'JOB_ID_MISMATCH' })
    assert.equal(writes.length, 0)
  }
})

test('final reports, delivered jobs and finalized workflow states are protected', async () => {
  for (const variant of ['final-report', 'completed-job', 'delivered-study', 'approved-job']) {
    const { db, writes, state } = fixture()
    if (variant === 'final-report') state.finalReport = { id: 'signed-report' }
    if (variant === 'completed-job') state.job.status = 'completed'
    if (variant === 'delivered-study') state.study.workflowStatus = 'ReportGenerated'
    if (variant === 'approved-job') state.job.clinicalStatus = 'APPROVED'
    await assert.rejects(terminateRenewistStudy(db, input, context), { code: 'STUDY_ALREADY_REPORTED' })
    assert.equal(writes.length, 0)
  }
})

test('tenant mismatches, cancelled attempts and inactive providers cannot be changed', async () => {
  for (const variant of ['tenant', 'cancelled', 'provider']) {
    const { db, writes, state } = fixture()
    if (variant === 'tenant') state.study.clientId = 'another-center'
    if (variant === 'cancelled') state.job.status = 'cancelled'
    if (variant === 'provider') state.provider.active = false
    await assert.rejects(terminateRenewistStudy(db, input, context), { code: variant === 'provider' ? 'PROVIDER_NOT_CONFIGURED' : 'STUDY_NOT_UNDER_REPORTING' })
    assert.equal(writes.length, 0)
  }
})

test('a concurrent job change or missing audit rolls back the complete cancellation', async () => {
  for (const failAudit of [true, false]) {
    const { db, writes, state } = fixture()
    state.failAudit = failAudit
    if (!failAudit) state.claimCount = 0
    await assert.rejects(terminateRenewistStudy(db, input, context))
    assert.equal(writes.length, 0)
  }
})

test('HTTP contract authenticates before database access, validates headers and notifies workers only after commit', async t => {
  const { db, writes } = fixture()
  const events: string[] = []
  const app = express()
  app.use(express.json())
  app.post('/terminate', createRenewistTerminationHandler({
    db,
    authenticate: req => authenticateRenewistTermination(req, { RENEWIST_API_KEY: 'test-inbound-key' }),
    withJobLease: async (key, task) => { assert.equal(key, 'renewist-callback:job-123'); events.push('lease'); return task() },
    cancelProcessing: async id => { assert(writes.some(w => w.model === 'request')); assert.equal(id, 'job-123'); events.push('cancel') },
    invalidateCaches: async () => { events.push('cache') },
  }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.on('listening', resolve))
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/terminate`
  const headers = { 'Content-Type': 'application/json', 'X-API-KEY': 'test-inbound-key' }
  for (const [customHeaders, body, status] of [
    [{ ...headers, 'X-API-KEY': 'wrong' }, input, 401],
    [{ ...headers, 'X-Renewist-Request-Id': '' }, input, 400],
    [headers, { ...input, reason: ' ' }, 400],
    [{ ...headers, 'Content-Type': 'text/plain' }, input, 415],
  ] as const) {
    const response = await fetch(url, { method: 'POST', headers: customHeaders, body: JSON.stringify(body) })
    assert.equal(response.status, status); assert.equal(writes.length, 0); assert.equal(events.length, 0)
  }
  const formHeaders = { 'X-API-KEY': 'test-inbound-key' }
  const form = () => {
    const fields = new FormData()
    fields.set('dectrocel_job_id', input.dectrocel_job_id)
    fields.set('reason', input.reason)
    fields.set('renewist_job_id', input.renewist_job_id!)
    return fields
  }
  for (const variant of ['duplicate', 'file', 'oversized', 'unknown', 'blank', 'malformed']) {
    const body = form()
    if (variant === 'duplicate') body.append('reason', 'A different reason')
    if (variant === 'file') body.set('reason', new Blob(['reason']), 'reason.txt')
    if (variant === 'oversized') body.set('reason', 'a'.repeat(9000))
    if (variant === 'unknown') body.set('unexpected', 'value')
    if (variant === 'blank') body.set('reason', ' ')
    const response = await fetch(url, {
      method: 'POST', headers: variant === 'malformed' ? { ...formHeaders, 'Content-Type': 'multipart/form-data' } : formHeaders,
      body: variant === 'malformed' ? 'broken multipart' : body,
    })
    assert.equal(response.status, 400, variant)
    assert.equal(writes.length, 0); assert.equal(events.length, 0)
  }
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(input) })
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store')
  const accepted = await response.json(); assert.equal(accepted.status, 'CANCELLED'); assert.match(accepted.request_id, /^termination-[a-f0-9]{64}$/)
  assert.deepEqual(events, ['lease', 'cancel', 'cache'])
  const replay = await fetch(url, { method: 'POST', headers: formHeaders, body: form() })
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).duplicate, true)
  assert.equal(writes.filter(w => w.model === 'job').length, 1)
})

test('busy report callbacks return retryable 503 and never mutate the study', async () => {
  const { db, writes } = fixture()
  const handler = createRenewistTerminationHandler({ db, authenticate: () => {}, withJobLease: async () => { throw new RenewistTerminationError(503, 'CALLBACK_IN_PROGRESS', 'Retry later', true) }, cancelProcessing: async () => {}, invalidateCaches: async () => {} })
  const req = { is: () => true, body: input, get: () => context.requestId }
  let code = 0
  let retryAfter = ''
  let response: unknown
  const res = { set: (_key: string, value: string) => { retryAfter = value; return res }, status: (value: number) => { code = value; return res }, json: (value: unknown) => { response = value; return res } }
  await handler(req as Parameters<typeof handler>[0], res as unknown as Parameters<typeof handler>[1], error => { throw error })
  assert.equal(code, 503); assert.equal(retryAfter, '5'); assert.equal(writes.length, 0)
  assert.deepEqual(response, { accepted: false, error: { code: 'CALLBACK_IN_PROGRESS', message: 'Retry later', retryable: true } })
})
