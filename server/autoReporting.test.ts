import assert from 'node:assert/strict'
import test from 'node:test'
import { AUTO_REPORTING_DELAY_MS, autoReportingCountdown, autoReportingDelayMs, autoReportingEnabled, autoReportingModality } from '../src/autoReporting'
import { formatBridgeStudyForClient } from './lib/bridgeStudyFormat'
import { worklistTatStart } from '../src/pacsWorklist'

test('each center independently controls each modality and all-off disables automatic reporting', () => {
  const ct = { modalities: ['CT'] }
  assert.equal(autoReportingEnabled(['CT'], ct), true)
  assert.equal(autoReportingEnabled(['XR'], ct), false)
  assert.equal(autoReportingEnabled([], ct), false)
  for (const modality of ['XR', 'CT', 'MR', 'MG', 'PT', 'US']) {
    assert.equal(autoReportingEnabled([modality], { modalities: [modality] }), true)
  }
})

test('DICOM aliases map to the center switches', () => {
  for (const modality of ['CR', 'DX', 'DR', 'XRAY']) assert.equal(autoReportingModality({ modalities: [modality] }), 'XR')
  assert.equal(autoReportingModality({ modalities: ['MRI'] }), 'MR')
  assert.equal(autoReportingModality({ modalities: ['USG'] }), 'US')
  assert.equal(autoReportingModality({ modalities: ['NM'] }), 'PT')
  assert.equal(autoReportingModality({ modalities: ['CT', 'PT'] }), 'PT')
  assert.equal(autoReportingEnabled(['XR'], { modalities: ['SR'] }), false)
})

test('special X-rays and mammograms do not inherit routine X-ray auto-send', () => {
  const special = { modalities: ['DX'], studyDescription: 'Barium swallow' }
  assert.equal(autoReportingEnabled(['XR'], special), false)
  assert.equal(autoReportingEnabled(['SPECIALXRAY'], special), true)
  assert.equal(autoReportingEnabled(['XR'], { modalities: ['MG', 'DX'] }), false)
  assert.equal(autoReportingEnabled(['MG'], { modalities: ['MG', 'DX'] }), true)
})

test('routine X-rays wait three minutes while other modalities retain five minutes', () => {
  assert.equal(autoReportingDelayMs({ modalities: ['DX'], studyDescription: 'CXR PA view' }), 180000)
  assert.equal(autoReportingDelayMs({ modalities: ['CR'], studyDescription: 'X-Ray Chest AP' }), 180000)
  assert.equal(autoReportingDelayMs({ modalities: ['DX'], studyDescription: 'X-Ray Knee' }), 180000)
  assert.equal(autoReportingDelayMs({ modalities: ['DX'], studyDescription: 'X-Ray Lumbo-Sacral Spine' }), 180000)
  for (const modality of ['XR', 'DR', 'XRAY']) assert.equal(autoReportingDelayMs({ modalities: [modality] }), 180000)
  assert.equal(autoReportingDelayMs({ modalities: ['CT'], studyDescription: 'CT Chest' }), AUTO_REPORTING_DELAY_MS)
  assert.equal(autoReportingDelayMs({ modalities: ['MR'], studyDescription: 'MRI Brain' }), 300000)
  assert.equal(autoReportingDelayMs({ modalities: ['DX'], studyDescription: 'Barium swallow' }), AUTO_REPORTING_DELAY_MS)
})

test('five-minute countdown is stable across refreshes and never goes negative', () => {
  const start = Date.parse('2026-09-30T12:00:00Z')
  const due = new Date(start + AUTO_REPORTING_DELAY_MS).toISOString()
  assert.equal(autoReportingCountdown(due, start), 'Auto-send in 5:00')
  assert.equal(autoReportingCountdown(due, start + 61000), 'Auto-send in 3:59')
  assert.equal(autoReportingCountdown(due, start + 299999), 'Auto-send in 0:01')
  assert.equal(autoReportingCountdown(due, start + 300000), 'Auto-send pending')
  assert.equal(autoReportingCountdown(due, start + 600000), 'Auto-send pending')
})

test('routine X-ray deadline displays a three-minute countdown through expiry', () => {
  const start = Date.parse('2026-10-17T12:00:00Z')
  const due = new Date(start + autoReportingDelayMs({ modalities: ['DX'] })).toISOString()
  assert.equal(autoReportingCountdown(due, start), 'Auto-send in 3:00')
  assert.equal(autoReportingCountdown(due, start + 61000), 'Auto-send in 1:59')
  assert.equal(autoReportingCountdown(due, start + 179999), 'Auto-send in 0:01')
  assert.equal(autoReportingCountdown(due, start + 180000), 'Auto-send pending')
})

test('study responses expose the deadline only before submission; reporting TAT excludes the grace period', () => {
  const now = new Date('2026-09-30T12:00:00Z')
  const study = {
    id: 'study', publicStudyId: 'public', agentId: 'agent', studyInstanceUid: 'uid',
    modalities: ['DX'], seriesCount: 1, instanceCount: 1, availabilityStatus: 'Available',
    workflowStatus: 'Available', lastSyncedAt: now, autoSubmitAt: new Date(now.getTime() + autoReportingDelayMs({ modalities: ['DX'] })),
  }
  assert.equal(formatBridgeStudyForClient(study).autoSubmitAt, study.autoSubmitAt)
  assert.equal(worklistTatStart('AVAILABLE', null), null)
  const submittedAt = study.autoSubmitAt.toISOString()
  assert.equal(worklistTatStart('REPORTING', submittedAt), submittedAt)
  assert.equal(formatBridgeStudyForClient({ ...study, processingJobId: 'job' }).autoSubmitAt, null)
})


test('history auto-send starts twenty minutes after the later of save and complete receipt', async () => {
  const { historyAutoSubmitAt } = await import('../src/autoReporting');
  const saved = new Date('2026-11-23T10:00:00Z');
  const ready = new Date('2026-11-23T10:10:00Z');
  assert.equal(historyAutoSubmitAt(saved, ready, ready).toISOString(), '2026-11-23T10:30:00.000Z');
  assert.equal(historyAutoSubmitAt(ready, saved, ready).toISOString(), '2026-11-23T10:30:00.000Z');
  assert.equal(historyAutoSubmitAt(saved, null, ready).toISOString(), '2026-11-23T10:30:00.000Z');
});

test('saved history uses its own client switch for every modality', async () => {
  const { studyAutoReportingEnabled } = await import('../src/autoReporting');
  for (const modality of ['XR', 'CT', 'MR', 'MG', 'PT', 'US', 'SPECIALXRAY']) {
    const study = { modalities: [modality], historySavedAt: new Date() };
    assert.equal(studyAutoReportingEnabled({ autoReportingModalities: [] }, study), true);
    assert.equal(studyAutoReportingEnabled({ autoReportingModalities: [modality], autoSendAfterHistorySave: false }, study), false);
  }
  assert.equal(studyAutoReportingEnabled({ autoReportingModalities: ['CT'], autoSendAfterHistorySave: false }, { modalities: ['CT'] }), true);
  assert.equal(studyAutoReportingEnabled({ autoReportingModalities: [], autoSendAfterHistorySave: true }, { modalities: ['CT'] }), false);
});


test('only Save details with actual indication/history or a new attachment triggers the history countdown', async () => {
  const { shouldStartHistoryAutoSend } = await import('../src/autoReporting');
  assert.equal(shouldStartHistoryAutoSend(true, 'Chest pain', 0, false), true);
  assert.equal(shouldStartHistoryAutoSend(true, '', 1, false), true);
  assert.equal(shouldStartHistoryAutoSend(false, 'Chest pain', 1, false), false);
  assert.equal(shouldStartHistoryAutoSend(true, '  ', 0, false), false);
  assert.equal(shouldStartHistoryAutoSend(true, 'Ignored text', 0, true), false);
});


test('saving additional files restarts the full twenty-minute countdown and supersedes the old deadline', async () => {
  const { historyAutoSubmitAt, shouldStartHistoryAutoSend } = await import('../src/autoReporting');
  const readyAt = new Date('2026-11-23T10:00:00Z');
  const firstSave = new Date('2026-11-23T10:02:00Z');
  const laterSave = new Date('2026-11-23T10:17:00Z');
  const firstDue = historyAutoSubmitAt(firstSave, readyAt, firstSave);
  assert.equal(shouldStartHistoryAutoSend(true, '', 2, true), true);
  const resetDue = historyAutoSubmitAt(laterSave, readyAt, laterSave);
  assert.equal(firstDue.toISOString(), '2026-11-23T10:22:00.000Z');
  assert.equal(resetDue.toISOString(), '2026-11-23T10:37:00.000Z');
  assert.ok(resetDue > firstDue);
  assert.equal(resetDue.getTime() - laterSave.getTime(), 20 * 60 * 1000);
});
