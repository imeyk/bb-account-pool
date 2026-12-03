import { afterEach, expect, it, vi } from "vitest";
import {
  clearComposerSubmissionData,
  getComposerSubmissionData,
  resolveComposerSubmissionData,
  setComposerSubmissionData,
  subscribeComposerSubmissionData,
} from "./composer-handle.js";

const key = "submission-test";
afterEach(() => {
  setComposerSubmissionData(key, "pool", null);
});

it("keeps draft data separate from other drafts and protects its owner", () => {
  const listener = vi.fn();
  const stop = subscribeComposerSubmissionData(key, listener);
  setComposerSubmissionData(key, "pool", { accountId: "one" });
  expect(listener).toHaveBeenCalledOnce();
  expect(getComposerSubmissionData("another-draft")).toBeNull();
  setComposerSubmissionData(key, "other", null);
  expect(getComposerSubmissionData(key)?.data).toEqual({ accountId: "one" });
  expect(() =>
    setComposerSubmissionData(key, "other", { accountId: "two" }),
  ).toThrow("Another plugin");
  stop();
});

it("uses explicit submission data and never clears a newer choice", () => {
  setComposerSubmissionData(key, "pool", { accountId: "one" });
  const pending = getComposerSubmissionData(key)!;
  expect(resolveComposerSubmissionData(key)).toEqual({
    pluginSubmission: pending,
  });
  const explicit = {
    pluginSubmission: { pluginId: "other", data: { value: true } },
  };
  expect(resolveComposerSubmissionData(key, explicit)).toBe(explicit);
  setComposerSubmissionData(key, "pool", { accountId: "two" });
  clearComposerSubmissionData(key, pending);
  expect(getComposerSubmissionData(key)?.data).toEqual({ accountId: "two" });
  clearComposerSubmissionData(key, getComposerSubmissionData(key)!);
  expect(getComposerSubmissionData(key)).toBeNull();
});
