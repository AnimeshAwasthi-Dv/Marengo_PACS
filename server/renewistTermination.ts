import { createHash, timingSafeEqual } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'
import type { Request, RequestHandler } from 'express'
import { z } from 'zod'
import Busboy from 'busboy'

const endpoint = 'renewist/studies/terminate-processing'
export const renewistTerminationSchema = z.object({
  dectrocel_job_id: z.string().trim().min(3).max(200),
  renewist_job_id: z.string().trim().min(1).max(200).optional(),
  reason: z.string().trim().min(1).max(2000),
}).strict()
type TerminationInput = z.infer<typeof renewistTerminationSchema>
type TerminationResponse = {
  accepted: true; duplicate: boolean; request_id: string; dectrocel_job_id: string
  renewist_job_id: string | null; processing_job_id: string; study_id: string
  status: 'CANCELLED'; workflow_status: 'Available'; reason: string; terminated_at: string
}
export class RenewistTerminationError extends Error {
  constructor(public status: number, public code: string, message: string, public retryable = false) { super(message) }
}

/** This destructive callback accepts the dedicated inbound key, never outbound credentials or body/query tokens. */
export function authenticateRenewistTermination(req: Pick<Request, 'get' | 'ip'>, env: NodeJS.ProcessEnv = process.env) {
  if (env.RENEWIST_API_ENABLED === 'false') throw new RenewistTerminationError(503, 'PROVIDER_NOT_CONFIGURED', 'Renewist API is disabled')
  const expected = env.RENEWIST_API_KEY
  if (!expected) throw new RenewistTerminationError(503, 'PROVIDER_NOT_CONFIGURED', 'Renewist inbound API key is not configured')
  const keys = [req.get('x-api-key'), req.get('x-renewist-api-key')].filter(Boolean)
  const digest = (value: string) => createHash('sha256').update(value).digest()
  if (!keys.some(key => timingSafeEqual(digest(key), digest(expected)))) throw new RenewistTerminationError(401, 'INVALID_RENEWIST_API_KEY', 'A valid Renewist inbound API key is required')
  const allowed = (env.RENEWIST_ALLOWED_IPS ?? '').split(',').map(value => value.trim().replace(/^::ffff:/, '')).filter(Boolean)
  const ip = req.ip?.replace(/^::ffff:/, '')
  if (allowed.length && (!ip || !allowed.includes(ip))) throw new RenewistTerminationError(403, 'PROVIDER_AUTHENTICATION_FAILED', 'Renewist source IP is not allowed')
}

async function terminationFields(req: Request): Promise<unknown> {
  if (req.is('application/json')) return req.body
  if (!req.is('multipart/form-data')) throw new RenewistTerminationError(415, 'UNSUPPORTED_CONTENT_TYPE', 'Send multipart/form-data fields or application/json')
  return new Promise((resolve, reject) => {
    const invalid = () => new RenewistTerminationError(400, 'INVALID_TERMINATION_REQUEST', 'Send text fields only, without duplicate fields or file attachments; each field must be at most 8192 bytes')
    let parser: ReturnType<typeof Busboy>
    try { parser = Busboy({ headers: req.headers, limits: { fields: 3, files: 0, parts: 4, fieldSize: 8192, fieldNameSize: 100 } }) }
    catch { reject(invalid()); return }
    const fields: Record<string, string> = Object.create(null)
    let failure: Error | undefined
    parser.on('field', (name, value, info) => {
      if (info.nameTruncated || info.valueTruncated || Object.hasOwn(fields, name)) failure = invalid()
      else fields[name] = value
    })
    parser.on('filesLimit', () => { failure = invalid() })
    parser.on('fieldsLimit', () => { failure = invalid() })
    parser.on('partsLimit', () => { failure = invalid() })
    const onAborted = () => { parser.destroy(); reject(invalid()) }
    req.once('aborted', onAborted)
    parser.once('error', () => { failure = invalid() })
    parser.once('close', () => {
      req.off('aborted', onAborted)
      if (failure) reject(failure)
      else resolve(fields)
    })
    req.pipe(parser)
  })
}

/** The caller holds the same per-job lease as report ingestion, so cancellation and report acceptance cannot overlap. */
export async function terminateRenewistStudy(db: Pick<PrismaClient, '$transaction'>, input: TerminationInput, context: { requestId: string; ip?: string }): Promise<TerminationResponse> {
  const requestHash = createHash('sha256').update(JSON.stringify({ endpoint, dectrocel_job_id: input.dectrocel_job_id, renewist_job_id: input.renewist_job_id, reason: input.reason })).digest('hex')
  return db.$transaction(async tx => {
    const provider = await tx.teleradiologyProvider.findUnique({ where: { code: 'RENEWIST' } })
    if (!provider?.active) throw new RenewistTerminationError(503, 'PROVIDER_NOT_CONFIGURED', 'The Renewist provider is not active')
    const existing = await tx.providerApiRequest.findUnique({ where: { requestId: context.requestId } })
    if (existing) {
      if (existing.endpoint !== endpoint || existing.requestHash !== requestHash || existing.providerId !== provider.id || existing.status !== 'ACCEPTED') {
        throw new RenewistTerminationError(409, 'REQUEST_ID_CONFLICT', 'This request ID has already been used for a different request')
      }
      const saved = existing.metadata as { response: TerminationResponse }
      return { ...saved.response, duplicate: true }
    }
    const mapping = await tx.providerJobMapping.findUnique({ where: { dectrocelJobId: input.dectrocel_job_id } })
    // Resolve by the exact outbound job mapping, never by patient ID or a study UID shared by later attempts.
    if (!mapping?.processingJobId || mapping.providerId !== provider.id) throw new RenewistTerminationError(404, 'STUDY_NOT_FOUND', 'No matching Renewist processing job was found')
    const job = await tx.processingJob.findUnique({ where: { id: mapping.processingJobId } })
    if (!job) throw new RenewistTerminationError(404, 'STUDY_NOT_FOUND', 'No matching Renewist processing job was found')
    if (input.renewist_job_id && [mapping.providerJobId, job.providerJobId].filter(Boolean).some(id => id !== input.renewist_job_id)) {
      throw new RenewistTerminationError(409, 'JOB_ID_MISMATCH', 'The Renewist job ID does not match this processing attempt')
    }
    const study = await tx.availableBridgeStudy.findUnique({ where: { processingJobId: job.id } })
    if (!study || study.clientId !== job.clientId || job.status === 'cancelled') throw new RenewistTerminationError(409, 'STUDY_NOT_UNDER_REPORTING', 'This processing attempt is no longer under reporting; retry an accepted termination with its original request ID')
    const finalReport = await tx.reportReview.findFirst({ where: {
      clientId: job.clientId, status: { in: ['APPROVED', 'PUSHED'] },
      OR: [{ studyUid: study.studyInstanceUid }, ...(mapping.reportReviewId ? [{ id: mapping.reportReviewId }] : [])],
    }, select: { id: true } })
    const finalWorkflow = ['reported', 'reportgenerated', 'pacs_sent', 'sent_to_pacs', 'report_delivered'].includes(study.workflowStatus.toLowerCase())
    if (finalReport || finalWorkflow || ['completed', 'sent_to_pacs'].includes(job.status) || ['APPROVED', 'PUSHED'].includes(job.clinicalStatus ?? '')) {
      throw new RenewistTerminationError(409, 'STUDY_ALREADY_REPORTED', 'A finalized or delivered study cannot be terminated')
    }
    const terminatedAt = new Date()
    const updated = await tx.processingJob.updateMany({
      where: { id: job.id, status: job.status, updatedAt: job.updatedAt },
      data: { status: 'cancelled', clinicalStatus: 'CANCELLED', error: input.reason, completedAt: terminatedAt, submissionRetryAt: null },
    })
    if (updated.count !== 1) throw new RenewistTerminationError(409, 'STUDY_CHANGED', 'The processing job changed; retry after refreshing', true)
    await tx.availableBridgeStudy.update({ where: { id: study.id }, data: {
      processingJobId: null, workflowStatus: 'Available', autoSubmitAt: null, modalityAutoSubmitAt: null, historyAutoSubmitAt: null, autoSubmitBlocked: true, selectedAt: null, submittedAt: null,
    } })
    await tx.bridgeDispatchRequest.updateMany({ where: { availableStudyId: study.id, status: { in: ['Pending', 'Acknowledged', 'Sending'] } }, data: { status: 'Cancelled' } })
    await tx.providerJobMapping.updateMany({ where: { processingJobId: job.id, providerId: provider.id }, data: { status: 'CANCELLED' } })
    const mappings = await tx.providerJobMapping.findMany({ where: { processingJobId: job.id, providerId: provider.id }, select: { reportReviewId: true } })
    const reportIds = [...new Set(mappings.flatMap(value => value.reportReviewId ? [value.reportReviewId] : []))]
    await tx.notificationOutbox.updateMany({ where: { aggregateId: { in: [job.id, ...reportIds] }, status: { in: ['PENDING', 'FAILED', 'SENDING'] } }, data: { status: 'CANCELLED' } })
    await tx.pacsReturnJob.updateMany({ where: { reportReviewId: { in: reportIds }, status: 'PENDING' }, data: { status: 'CANCELLED', errorMessage: input.reason } })
    const response: TerminationResponse = {
      accepted: true, duplicate: false, request_id: context.requestId, dectrocel_job_id: input.dectrocel_job_id,
      renewist_job_id: mapping.providerJobId ?? job.providerJobId ?? input.renewist_job_id ?? null,
      processing_job_id: job.id, study_id: study.id, status: 'CANCELLED', workflow_status: 'Available', reason: input.reason, terminated_at: terminatedAt.toISOString(),
    }
    const previous = { status: job.status, clinicalStatus: job.clinicalStatus, workflowStatus: study.workflowStatus }
    await tx.jobStatusHistory.create({ data: {
      processingJobId: job.id, reportReviewId: mapping.reportReviewId, previousStatus: job.status, newStatus: 'cancelled',
      sourceSystem: 'RENEWIST', reason: input.reason, relatedRequestId: context.requestId, relatedProviderStatus: 'CANCELLED', technicalDetails: { previous, response },
    } })
    await tx.auditLog.create({ data: {
      clientId: job.clientId, action: 'RENEWIST_PROCESSING_TERMINATED', ipAddress: context.ip,
      metadata: { providerId: provider.id, previous, response },
    } })
    await tx.providerApiRequest.create({ data: {
      providerId: provider.id, requestId: context.requestId, direction: 'INBOUND', endpoint, status: 'ACCEPTED',
      authenticated: true, requestHash, responseCode: 200, metadata: { response },
    } })
    return response
  }, { isolationLevel: 'Serializable', timeout: 15000, maxWait: 5000 })
}

export function createRenewistTerminationHandler(deps: {
  db: Pick<PrismaClient, '$transaction'>
  authenticate: (req: Request) => void
  withJobLease: (key: string, task: () => Promise<TerminationResponse>) => Promise<TerminationResponse>
  cancelProcessing: (jobId: string) => Promise<void>
  invalidateCaches: () => Promise<unknown>
}): RequestHandler {
  return async (req, res, next) => {
    try {
      deps.authenticate(req)
      const parsed = renewistTerminationSchema.safeParse(await terminationFields(req))
      const requestId = z.string().trim().min(3).max(128).optional().safeParse(req.get('x-renewist-request-id'))
      if (!parsed.success || !requestId.success) throw new RenewistTerminationError(400, 'INVALID_TERMINATION_REQUEST', 'Provide dectrocel_job_id and a reason of 1-2000 characters; if supplied, X-Renewist-Request-Id must contain 3-128 characters')
      const effectiveRequestId = requestId.data ?? `termination-${createHash('sha256').update(JSON.stringify(parsed.data)).digest('hex')}`
      const response = await deps.withJobLease(`renewist-callback:${parsed.data.dectrocel_job_id}`, () => terminateRenewistStudy(deps.db, parsed.data, { requestId: effectiveRequestId, ip: req.ip }))
      // Database cancellation is authoritative even during a Redis/cache outage. Workers also poll cancelled jobs.
      await deps.cancelProcessing(response.processing_job_id).catch(() => console.error('Renewist termination saved; immediate worker cancellation notification failed'))
      await deps.invalidateCaches().catch(() => console.error('Renewist termination saved; dashboard cache invalidation failed'))
      res.set('Cache-Control', 'no-store').json(response)
    } catch (error) {
      if (error instanceof RenewistTerminationError) {
        if (error.retryable && error.status === 503) res.set('Retry-After', '5')
        res.status(error.status).json({ accepted: false, error: { code: error.code, message: error.message, retryable: error.retryable } })
      } else if (error && typeof error === 'object' && 'code' in error && ['P2034', 'P2002', 'P2028'].includes(String(error.code))) {
        res.status(409).json({ accepted: false, error: { code: 'STUDY_CHANGED', message: 'The study or request changed concurrently; retry with the same request ID', retryable: true } })
      } else next(error)
    }
  }
}
