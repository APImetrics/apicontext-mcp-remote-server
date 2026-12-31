import { expect, it } from "vitest";
import { summarizeFailures } from "../src/arazzo/transforms/failures";
const row = (id:string, call_id:string, start_time:string) => ({id,meta:{call_id,start_time}});
it("names omitted categories even when the selected window is empty", () => {
  const r = summarizeFailures({failures:[],warnings:[],includeWarnings:false});
  expect(r.note).toContain("SLOW");
  expect(r.note).toContain("WARNING");
});
it("retains a fresh failure outside the most frequent monitor groups", () => {
  const failures = [row("a","noisy","2026-01-01T04:00:00+04:00"),row("b","noisy","2026-01-01T00:01:00Z"),row("c","fresh","2026-01-01T01:00:00Z")];
  for (const items of [failures,[...failures].reverse()]) {
    const r = summarizeFailures({failures:items,warnings:[],limit:1});
    expect(r.monitors.map(m=>m.callId)).toEqual(["noisy"]);
    expect(r.truncated).toBe(true);
    expect(r.latestFailure).toMatchObject({callId:"fresh",resultId:"c"});
    expect(r.note).toContain("SLOW");
  }
});
it("never promotes a warning or undated result to latest failure", () => {
  const r = summarizeFailures({failures:[row("a","x","invalid")],warnings:[row("b","y","2026-01-01T00:00:00Z")]});
  expect(r.latestFailure).toBeNull();
});
