import { describe, expect, it } from "vitest";
import { hostnameFindings } from "../src/arazzo/transforms/hostnameFindings";
const window={from:"2026-01-01T00:00:00Z",to:"2026-01-02T00:00:00Z"};
const row=(id:string,host:string,time="2026-01-01T12:00:00Z")=>({id,meta:{url:`https://${host}/private?q=secret`,call_id:"m1",location_id:"west",start_time:time,result_category:"FAIL",result:"sensitive"}});
const run=(failures:unknown[])=>hostnameFindings({hostname:"shop.example",failures,warnings:[],slow:[],window});
describe("host findings",()=>{
 it("matches exact host and avoids echoing URLs or raw messages",()=>{ const x=run([row("a","shop.example"),row("b","shop.example.evil"),row("c","sub.shop.example")]);expect(x.findings).toHaveLength(1);expect(JSON.stringify(x)).not.toMatch(/secret|private|sensitive/);expect(x.coverage).toBe("incomplete"); });
 it("does not claim healthy when empty",()=>{const x=run([]);expect(x.findings).toEqual([]);expect(x.note).toMatch(/does not mean/);});
 it("excludes old, malformed and conflicting records",()=>{const x=run([row("a","shop.example","2025-01-01T00:00:00Z"),row("b","shop.example"),row("b","shop.example"),{id:"x",meta:{domain:"shop.example",url:"https://other.example/"}}]);expect(x.findings).toEqual([]);expect(x.excluded).toBe(4);});
 it("rejects wildcard hosts and invalid windows",()=>{expect(()=>hostnameFindings({hostname:"*.example",failures:[],warnings:[],slow:[],window})).toThrow();expect(()=>hostnameFindings({hostname:"shop.example",failures:[],warnings:[],slow:[],window:{}})).toThrow();});
 it("rejects a category that contradicts its source",()=>{const mismatch={...row("x","shop.example"),meta:{...row("x","shop.example").meta,result_category:"WARNING"}};const x=run([mismatch]);expect(x.findings).toEqual([]);expect(x.excluded).toBe(1);});
});
