# DecXpert PACS: Renewist study termination API

POST /api/v1/integrations/renewist/studies/terminate-processing

Use the HTTPS base URL supplied by the DecXpert operator. This endpoint cancels the exact active reporting attempt. It requires a reason and rejects studies that already have a finalized/delivered report.

## Request

Headers:

- Content-Type: multipart/form-data (curl/Postman sets the boundary automatically; do not set this header manually)
- X-API-KEY: the dedicated inbound Renewist callback key supplied securely by DecXpert
- X-Renewist-Request-Id is optional. If omitted, the server generates a stable ID from the normalized job IDs and reason. Identical retries automatically replay the original result.

X-Renewist-API-Key is also accepted. Outbound credentials, query-string keys, body tokens, and portal usernames/passwords are not accepted for this operation.

Send these as Postman Body -> form-data text fields:

| Field | Required | Example |
| --- | --- | --- |
| dectrocel_job_id | Yes | dectrocel-job-123 |
| reason | Yes | Images are incomplete; repeat acquisition is required. |
| renewist_job_id | No | renewist-job-456 |

Example curl (import directly into Postman):

~~~bash
curl --request POST 'https://YOUR-PORTAL-DOMAIN/api/v1/integrations/renewist/studies/terminate-processing' \
  --header 'X-API-KEY: YOUR_INBOUND_RENEWIST_KEY' \
  --form-string 'dectrocel_job_id=dectrocel-job-123' \
  --form-string 'reason=Images are incomplete; repeat acquisition is required.'
~~~

JSON bodies remain supported for existing integrations. Files, duplicate form fields, unexpected fields and oversized fields are rejected. All form values must be text.

dectrocel_job_id is the original DecXpert job_id sent to Renewist for this reporting attempt, not a patient ID, study UID, or center code. renewist_job_id is optional; omit it if unavailable (do not send an empty string). When supplied, it must agree with any mapped provider ID. reason is mandatory, trimmed, and must contain 1-2000 characters. Unknown fields are rejected.

## Successful response

HTTP 200:

~~~json
{
  "accepted": true,
  "duplicate": false,
  "request_id": "renewist-terminate-20261119-001",
  "dectrocel_job_id": "dectrocel-job-123",
  "renewist_job_id": "renewist-job-456",
  "processing_job_id": "dectrocel-job-123",
  "study_id": "portal-study-789",
  "status": "CANCELLED",
  "workflow_status": "Available",
  "reason": "Study images are incomplete; repeat acquisition is required.",
  "terminated_at": "2026-11-19T10:30:00.000Z"
}
~~~

The portal cancels the processing job and pending retries/dispatch/notifications/PACS-return work, then returns the study to Available. Automatic resubmission is blocked; an authorized portal user may manually submit a new attempt after resolving the issue. Study files and report/audit history remain. The reason is retained in job history, the processing error, and the audit log.

An identical retry without a request-ID header (or using the same optional header) returns the original result with duplicate=true, including after a later reporting attempt begins. It does not cancel that later attempt. Reusing the request ID with different content returns HTTP 409. An already-cancelled attempt with changed fields or a new explicit request ID returns HTTP 409; resend the original fields and preserve your choice to omit or supply the optional header to recover a lost response.

Late reports for the cancelled attempt are rejected by the existing report callback guard with STUDY_CANCELLED. Report ingestion and termination share a per-job lease; if a report callback is busy, retry termination rather than issuing another operation ID. If a final report is accepted first, termination is rejected.

## Errors

| HTTP | Meaning |
| --- | --- |
| 400 | INVALID_TERMINATION_REQUEST: missing/invalid IDs or reason, malformed optional request-ID header, or unexpected fields. |
| 401 | INVALID_RENEWIST_API_KEY: missing or invalid dedicated inbound key. |
| 403 | PROVIDER_AUTHENTICATION_FAILED: source IP is not allowed. |
| 404 | STUDY_NOT_FOUND: no exact job mapping owned by Renewist. |
| 409 | REQUEST_ID_CONFLICT, JOB_ID_MISMATCH, STUDY_NOT_UNDER_REPORTING, STUDY_ALREADY_REPORTED, or STUDY_CHANGED. |
| 415 | UNSUPPORTED_CONTENT_TYPE: send multipart/form-data text fields or application/json. |
| 503 | PROVIDER_NOT_CONFIGURED or CALLBACK_IN_PROGRESS. Retry busy callbacks with the original request ID. |

Errors return accepted=false plus error.code, error.message, and error.retryable. Retry only when retryable=true, or after a network timeout. Keep the same field values and, if supplied, the same optional request ID. CALLBACK_IN_PROGRESS includes Retry-After: 5. Resolve non-retryable errors before sending a new operation. Unexpected server failures may use the portal's standard HTTP 500 error envelope; retry with the original ID.

## Files to import

- renewist-termination.openapi.json: OpenAPI 3.0 contract.
- renewist-termination.postman_collection.json: request and idempotent replay examples. Set base_url, the inbound key, job IDs and termination_reason before sending. The optional renewist_job_id field is disabled by default; enable it only when supplying a value. Share the collection without exported secret values.

## Operator setup

Deploy the updated API code. Set RENEWIST_API_KEY through the existing secret configuration, keep RENEWIST_API_ENABLED enabled, and ensure the RENEWIST provider record is active. This endpoint needs no new database migration. It accepts only mappings owned by that provider. Existing RENEWIST_ALLOWED_IPS, when configured, also applies to API-key requests. Existing aliases /api/v1/teleradiology/dectrocel, /api/integrations/renewist and /api/teleradiology/dectrocel accept the same /studies/terminate-processing suffix. Provision the inbound key to Renewist through your agreed secure channel.

Implementation has local automated coverage; production deployment and a coordinated live test are still required.
