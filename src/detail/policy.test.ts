import assert from "node:assert/strict";
import test from "node:test";
import { detailSaveChoice, formatUploadStatus } from "./policy";

test("49 high-detail photos still upload, with a warning under 80", () => {
  assert.equal(detailSaveChoice(true, 49), "warn-upload");
  assert.equal(detailSaveChoice(true, 20), "warn-upload");
  assert.equal(detailSaveChoice(true, 80), "upload");
  assert.equal(detailSaveChoice(true, 19), "too-few");
  assert.equal(detailSaveChoice(false, 49), "skip");
});

test("upload status names the queue step and the error", () => {
  assert.equal(formatUploadStatus(null), "not queued");
  assert.equal(formatUploadStatus({ phase: "uploading", uploaded: 12, total: 49 }), "uploading 12/49");
  assert.equal(formatUploadStatus({ phase: "submitted", taskId: "task-9" }), "submitted task-9");
  assert.equal(formatUploadStatus({ phase: "failed", message: "The PC answered 401" }), "failed · The PC answered 401");
});
