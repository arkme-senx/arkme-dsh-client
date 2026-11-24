import { expect, test } from "vitest";
import { withStagingCleanup } from "../src/runtime/cleanup-diagnostics.js";
test("cleanup failure records safe primary cause without changing public error", async () => {
  const primary = Object.assign(new Error("private token/path"), {code:"ENOSPC",syscall:"open"});
  const cleanup = Object.assign(new Error("cleanup failed"), {code:"ENOTEMPTY",syscall:"rmdir"});
  await expect(withStagingCleanup(async()=>{throw primary},async()=>{throw cleanup})).rejects.toBe(cleanup);
  expect(cleanup.message).toBe("cleanup failed");
  expect(cleanup.stack).toContain('"operationFailed":true');
  expect(cleanup.stack).toContain('"code":"ENOSPC"');
  expect(cleanup.stack).not.toContain("private token/path");
});
test("successful cleanup preserves original error and successful work remains successful", async()=>{
  const original=new Error("original");
  await expect(withStagingCleanup(async()=>{throw original},async()=>{})).rejects.toBe(original);
  await expect(withStagingCleanup(async()=>{},async()=>{})).resolves.toBeUndefined();
});
test("cleanup after success and untrusted fields are classified safely",async()=>{
  const error=Object.assign(new Error("cleanup"),{code:"secret",syscall:"private/path"});
  await expect(withStagingCleanup(async()=>{},async()=>{throw error})).rejects.toBe(error);
  expect(error.stack).toContain('"operationFailed":false');
  expect(error.stack).toContain('"code":"other"');
  expect(error.stack).not.toContain("secret");
});
