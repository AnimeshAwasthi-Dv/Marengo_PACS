ALTER TABLE "clients" ADD COLUMN "autoSendAfterHistorySave" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "available_bridge_studies" ADD COLUMN "historySavedAt" TIMESTAMP(3);
