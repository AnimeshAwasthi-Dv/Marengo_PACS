ALTER TABLE "available_bridge_studies"
  ADD COLUMN "modalityAutoSubmitAt" TIMESTAMP(3),
  ADD COLUMN "historyAutoSubmitAt" TIMESTAMP(3);

-- Preserve timers created by either the original modality workflow or history-save workflow.
UPDATE "available_bridge_studies"
SET "modalityAutoSubmitAt" = CASE WHEN "historySavedAt" IS NULL THEN "autoSubmitAt" ELSE NULL END,
    "historyAutoSubmitAt" = CASE WHEN "historySavedAt" IS NOT NULL THEN "autoSubmitAt" ELSE NULL END
WHERE "autoSubmitAt" IS NOT NULL;
