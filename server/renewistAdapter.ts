import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import FormData from 'form-data'
import type { TeleradiologyProviderAdapter, ProviderReport, ProviderStudySubmission } from './providerAdapters'
import { ProviderSubmissionError } from './providerAdapters'

const signedStatuses = new Set(['FINAL', 'SIGNED', 'AMENDED'])

export class RenewistAdapter implements TeleradiologyProviderAdapter {
  constructor(private readonly config: { apiBaseUrl?: string; studySubmissionEndpoint?: string | null; apiKey?: string; hmacSecret?: string; timeoutMs?: number } = {}) {}

  async submitStudy(input: ProviderStudySubmission) {
    const explicitUrl = process.env.RENEWIST_OUTBOUND_STUDY_SUBMISSION_URL
    const baseUrl = this.config.apiBaseUrl ?? process.env.RENEWIST_OUTBOUND_API_BASE_URL ?? 'https://radagent.renewist.com'
    const submitPath = this.config.studySubmissionEndpoint ?? process.env.RENEWIST_OUTBOUND_STUDY_SUBMISSION_PATH ?? '/api/v1/teleradiology/dectrocel/reports'
    // Outbound credentials are issued by Renewist for their API. Never fall
    // back to RENEWIST_API_KEY, which authenticates Renewist callbacks to us.
    const apiKey = this.config.apiKey ?? process.env.RENEWIST_OUTBOUND_API_KEY ?? process.env.DECTROCEL_TELERAD_API_KEY
    const hmacSecret = this.config.hmacSecret ?? process.env.RENEWIST_OUTBOUND_HMAC_SECRET ?? process.env.RENEWIST_HMAC_SECRET
    if (!baseUrl || !apiKey) {
      throw new Error('Renewist outbound API is not configured. Set the Renewist-issued RENEWIST_OUTBOUND_API_KEY; the inbound RENEWIST_API_KEY cannot be used for study uploads')
    }
    const metadata = input.metadata ?? {}
    const studyS3Url = firstString(input.studyS3Url, getStudyS3UrlFromMetadata(metadata))
    if (!studyS3Url) throw new Error('Study S3 URL is required for Renewist outbound submission')
    const clinicalIndicationAttachments = normalizeAttachmentFiles(metadata.clinicalIndicationAttachments ?? metadata.supportingFiles)
    const clinicalAttachmentS3Url = firstString(input.clinicalIndicationAttachmentS3Url, getClinicalAttachmentS3UrlFromMetadata(metadata))
    if (clinicalIndicationAttachments.length && !clinicalAttachmentS3Url) {
      throw new Error('Clinical indication attachment S3 URL is required for Renewist outbound submission')
    }
    const url = explicitUrl ?? new URL(submitPath, baseUrl).toString()
    const requestId = crypto.randomUUID()
    const timestamp = String(Math.floor(Date.now() / 1000))
    const dicomMetadata = metadata.dicomMetadata && typeof metadata.dicomMetadata === 'object' ? metadata.dicomMetadata as Record<string, unknown> : {}
    const hospitalSlug = 'marengo'
    const patientId = firstString(input.patientId, dicomMetadata.patientId, metadata.patientId, input.dectrocelJobId)
    const patientName = firstString(metadata.patientName, dicomMetadata.patientName)
    const patientAge = firstString(metadata.patientAge, dicomMetadata.patientAge)
    const patientSex = firstString(metadata.patientSex, dicomMetadata.patientSex)
    const referringDoctor = firstString(metadata.referringDoctor, metadata.referringPhysician, dicomMetadata.referringDoctor, dicomMetadata.referringPhysician)
    const modality = firstString(input.modality, dicomMetadata.modality, normalizeRenewistFallbackModality(metadata.service, input.modality))
    const clinicalHistory = firstString(metadata.clinicalHistory, metadata.clinicalIndication, dicomMetadata.clinicalHistory)
    const form = new FormData()
    form.append('job_id', input.dectrocelJobId)
    form.append('hospital_slug', hospitalSlug)
    form.append('location', input.location?.trim() ?? '')
    form.append('submission_mode', 'SIGNED_REPORT_ONLY')
    form.append('patient_id', patientId)
    form.append('study_instance_uid', firstString(input.studyInstanceUid, dicomMetadata.studyInstanceUid))
    form.append('accession_number', firstString(input.accessionNumber, dicomMetadata.accession, dicomMetadata.accessionNumber))
    form.append('modality', modality)
    form.append('patient_name', patientName)
    form.append('patient_age', patientAge)
    form.append('patient_sex', patientSex)
    form.append('referring_doctor', referringDoctor)
    form.append('clinical_history', clinicalHistory)
    form.append('study_date', formatRenewistStudyDate(metadata.studyDate ?? dicomMetadata.studyDate))
    form.append('urgent', String(firstString(input.priority, metadata.priority).toUpperCase() === 'URGENT'))
    form.append('study', studyS3Url)
    if (clinicalAttachmentS3Url) {
      form.append('clinical_indication_attachment', clinicalAttachmentS3Url)
    }
    const headers: Record<string, string> = {
      ...form.getHeaders(),
      'X-API-KEY': apiKey,
      'x-renewist-api-key': apiKey,
      'x-renewist-request-id': requestId,
      'X-Idempotency-Key': input.dectrocelJobId,
      'x-renewist-timestamp': timestamp,
    }
    if (hmacSecret) {
      headers['x-renewist-signature'] = crypto.createHmac('sha256', hmacSecret).update(`${timestamp}.${requestId}.${input.dectrocelJobId}`).digest('hex')
    }
    const timeoutMs = Number(process.env.RENEWIST_OUTBOUND_TIMEOUT_MS ?? this.config.timeoutMs ?? 1800000)
    const response = await postMultipartStream(url, form, headers, timeoutMs, input.signal)
    const responseBody = parseResponseBody(response.body)
    if (response.statusCode < 200 || response.statusCode >= 300) throw new ProviderSubmissionError(response.statusCode, responseBody)
    return {
      providerJobId: String(responseBody.renewist_job_id ?? responseBody.provider_job_id ?? responseBody.study_id ?? responseBody.scan_id ?? responseBody.job_id ?? input.dectrocelJobId),
      providerStatus: String(responseBody.provider_status ?? responseBody.status ?? 'SUBMITTED_TO_TELERADIOLOGY'),
      raw: responseBody,
      httpStatus: response.statusCode,
    }
  }

  async getStudyStatus(providerJobId: string) {
    return { providerStatus: 'UNKNOWN', raw: { providerJobId } }
  }

  async getReport() {
    return null
  }

  async cancelStudy(providerJobId: string, reason?: string) {
    return { cancelled: false, raw: { providerJobId, reason, message: 'Renewist cancellation endpoint is not configured' } }
  }

  async validateCallback(input: { headers: Record<string, string | string[] | undefined>; fields: Record<string, unknown> }) {
    const expectedKey = process.env.RENEWIST_API_KEY
    const secret = process.env.RENEWIST_HMAC_SECRET
    if (!expectedKey || !secret) return { ok: false, reason: 'Renewist API credentials are not configured' }

    const apiKey = header(input.headers, 'x-renewist-api-key')
    const signature = header(input.headers, 'x-renewist-signature')
    const timestamp = header(input.headers, 'x-renewist-timestamp')
    const requestId = header(input.headers, 'x-renewist-request-id')
    if (apiKey !== expectedKey) return { ok: false, reason: 'Invalid Renewist API key' }
    if (!signature || !timestamp || !requestId) return { ok: false, reason: 'Missing Renewist signature headers' }

    const toleranceSeconds = Number(process.env.RENEWIST_SIGNATURE_TOLERANCE_SECONDS ?? 300)
    const now = Math.floor(Date.now() / 1000)
    const sentAt = Number(timestamp)
    if (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > toleranceSeconds) return { ok: false, reason: 'Renewist timestamp expired' }

    const dectrocelJobId = String(input.fields.dectrocel_job_id ?? '')
    const renewistJobId = String(input.fields.renewist_job_id ?? '')
    const payload = `${timestamp}.${requestId}.${dectrocelJobId}.${renewistJobId}`
    const expectedSignature = crypto.createHmac('sha256', secret).update(payload).digest('hex')
    if (!timingSafeEqual(signature, expectedSignature)) return { ok: false, reason: 'Invalid Renewist signature' }
    return { ok: true }
  }

  normalizeProviderStatus(status: string) {
    const upper = status.toUpperCase()
    if (upper === 'DRAFT') return 'PRELIMINARY_REPORT_AVAILABLE'
    if (upper === 'PRELIMINARY') return 'PRELIMINARY_REPORT_AVAILABLE'
    if (signedStatuses.has(upper)) return 'REPORT_SIGNED'
    if (upper === 'FAILED') return 'FAILED'
    if (upper === 'CANCELLED') return 'CANCELLED'
    return upper
  }

  normalizeProviderReport(report: ProviderReport) {
    return {
      ...report,
      status: report.status.toUpperCase(),
      reportType: report.reportType.toUpperCase(),
      reportFormat: report.reportFormat.toUpperCase(),
    }
  }

  async testConnection() {
    if (!process.env.RENEWIST_API_KEY || !process.env.RENEWIST_HMAC_SECRET) {
      return { ok: false, message: 'Renewist callback credentials are not configured.' }
    }
    return { ok: true, message: 'Renewist callback credentials are configured.' }
  }
}

export function postMultipartStream(url: string, form: FormData, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal) {
  return new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
    let deadline: ReturnType<typeof setTimeout>;
    let settled = false;
    const finish = (error?: Error, result?: { statusCode: number; body: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      form.destroy();
      if (error) { request.destroy(); reject(error); }
      else resolve(result!);
    };
    const target = new URL(url)
    const transport = target.protocol === 'https:' ? https : http
    const request = transport.request({
      method: 'POST',
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      headers,
      timeout: timeoutMs,
      signal,
    }, (response) => {
      const chunks: Buffer[] = []
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { response.destroy(); finish(new Error('Renewist response exceeded 4 MB')); }
        else chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on('error', error => finish(error));
      response.on('aborted', () => finish(new Error('Renewist response was interrupted')));
      response.on('end', () => finish(undefined, { statusCode: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    })
    deadline = setTimeout(() => finish(new Error(`Renewist outbound submit timed out after ${timeoutMs}ms`)), timeoutMs);
    deadline.unref();
    request.on('timeout', () => finish(new Error(`Renewist outbound submit timed out after ${timeoutMs}ms`)))
    request.on('error', error => finish(error))
    form.on('error', error => finish(error))
    form.pipe(request)
  })
}

function parseResponseBody(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed }
  } catch {
    return { text: value }
  }
}

function header(headers: Record<string, string | string[] | undefined>, name: string) {
  const value = headers[name] ?? headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

function formatRenewistStudyDate(value: unknown) {
  const raw = String(value ?? '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  const compactDicomDate = /^(\d{4})(\d{2})(\d{2})$/.exec(raw)
  if (compactDicomDate) return `${compactDicomDate[1]}-${compactDicomDate[2]}-${compactDicomDate[3]}`
  const parsed = raw ? new Date(raw) : new Date()
  if (Number.isFinite(parsed.getTime())) return parsed.toISOString().slice(0, 10)
  return new Date().toISOString().slice(0, 10)
}

function getStoredObjectUrlFromMetadata(metadata: Record<string, unknown>, field: 'originalStudy' | 'clinicalIndicationAttachment') {
  const storage = metadata.storage
  if (storage && typeof storage === 'object' && !Array.isArray(storage)) {
    const entry = (storage as Record<string, unknown>)[field]
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>
      if (typeof record.url === 'string' && record.url.trim()) return record.url.trim()
      if (typeof record.bucket === 'string' && record.bucket.trim() && typeof record.key === 'string' && record.key.trim()) {
        return `s3://${record.bucket.trim()}/${record.key.trim()}`
      }
    }
  }
  return ''
}

function getStudyS3UrlFromMetadata(metadata: Record<string, unknown>) {
  return getStoredObjectUrlFromMetadata(metadata, 'originalStudy')
    || (typeof metadata.studyS3Url === 'string' ? metadata.studyS3Url.trim() : '')
}

function getClinicalAttachmentS3UrlFromMetadata(metadata: Record<string, unknown>) {
  return getStoredObjectUrlFromMetadata(metadata, 'clinicalIndicationAttachment')
    || (typeof metadata.clinicalIndicationAttachmentS3Url === 'string' ? metadata.clinicalIndicationAttachmentS3Url.trim() : '')
}

function firstString(...values: unknown[]) {
  for (const value of values) {
    const text = String(value ?? '').trim()
    if (text) return text
  }
  return ''
}

function normalizeRenewistFallbackModality(service: unknown, modality: unknown) {
  const serviceName = service && typeof service === 'object' && !Array.isArray(service)
    ? String((service as Record<string, unknown>).name ?? '')
    : String(service ?? '')
  const text = `${serviceName} ${String(modality ?? '')}`.toLowerCase()
  if (text.includes('mammo')) return 'Mammography'
  if (text.includes('special') && text.includes('x')) return 'Special X-ray'
  if (text.includes('xray') || text.includes('x-ray') || text.includes('dx')) return 'X-Ray'
  if (text.includes('mrcp')) return 'MRCP'
  if (text.includes('mri') || text.includes('mr')) return 'MRI Screening'
  if (text.includes('ct')) return text.includes('angio') ? 'CT Angiography' : 'CT Thorax'
  return 'X-Ray'
}

type RenewistAttachmentFile = {
  filePath: string
  originalName?: string
}

function normalizeAttachmentFiles(value: unknown): RenewistAttachmentFile[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const record = item as Record<string, unknown>
    const filePath = typeof record.filePath === 'string' ? record.filePath : ''
    if (!filePath.trim()) return []
    const originalName = typeof record.originalName === 'string'
      ? record.originalName
      : typeof record.name === 'string'
        ? record.name
        : path.basename(filePath)
    return [{ filePath, originalName }]
  })
}

function timingSafeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left)
  const rightBuffer = Buffer.from(right)
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer)
}
