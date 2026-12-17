import { expect, it } from "vitest";
import { findResources } from "../src/arazzo/transforms/findResources";

const lookup = (count: number) => findResources({
  monitors: [{id: "m", meta: {name: "Cart", monitor_type: "api", tags: []}}],
  workflows: Array.from({length: count}, (_, i) => ({
    id: "w"+i, meta:{name: "Group "+i}, workflow:{call_ids:["m"]},
  })),
  filters:{ids:["m"]},
  schedules: Array.from({length: 2}, () => ({
    meta:{id:"s", name:"Daily"},
    schedule:{target_ids:Array.from({length: count}, (_, i) => "w"+i)},
  })),
}).matches[0];

it("coalesces an overlapping schedule page without losing distinct routes", () => {
  const match = lookup(100);
  const links = match.viaWorkflows ?? [];
  expect(match.schedules).toEqual([]);
  expect(links.length).toBe(100);
  expect(new Set(links.map(l => l.workflowId)).size).toBe(100);
  expect(links.every(l => l.scheduleId === "s")).toBe(true);
});

it("reports incomplete paths and recovers remaining schedules via direct workflow lookup", () => {
  const input = {
    monitors: [{id: "m", meta: {name: "Cart", monitor_type: "api", tags: []}}],
    workflows: [{id:"w", meta:{name:"Group"}, workflow:{call_ids:["m"]}}],
    schedules: Array.from({length: 300}, (_, i) => ({
      meta:{id:"s"+i, name:"Daily"}, schedule:{target_ids:["w"]},
    })),
  };
  const r = findResources({...input, filters:{ids:["m"]}});
  expect(r.truncated).toBe(false);
  expect(r.matches[0].viaWorkflows).toHaveLength(256);
  expect(r.matches[0].viaWorkflowsTruncated).toBe(true);
  expect(r.matches[0].viaWorkflowsTotal).toBe(300);
  const direct = findResources({...input, filters:{ids:["w"],type:"workflow"}});
  expect(direct.matches[0].schedules).toHaveLength(300);
});

it("shares a UTF-8 byte budget across monitors and marks every omission", () => {
  const ids = ["m", "m2"];
  const result = findResources({
    monitors: ids.map(id=>({id, meta: {name:id,monitor_type:"api",tags:[]}})),
    workflows: [{id:"w",meta:{name:"Group"},workflow:{call_ids:ids}}],
    schedules: Array.from({length: 80}, (_, i) => ({
      meta:{id:"界".repeat(100)+i,name:"Daily"}, schedule:{target_ids:["w"]},
    })), filters:{ids},
  });
  const all = result.matches.flatMap(m => m.viaWorkflows ?? []);
  expect(Buffer.byteLength(JSON.stringify(all))).toBeLessThanOrEqual(32768);
  expect(result.matches.map(m => m.viaWorkflowsTruncated)).toEqual([false,true]);
  expect(result.matches.map(m => m.viaWorkflowsTotal)).toEqual([80,80]);
});

it("recovers all indirect paths across five queries and exposes a missing workflow on access change", () => {
  const ids = Array.from({length: 100}, (_, i) => "w"+i);
  const workflows = ids.map(id => ({id, meta:{name:id}, workflow:{call_ids:["m"]}}));
  const inventory = {
    monitors: [{id:"m",meta:{name:"Cart",monitor_type:"api",tags:[]}}],
    workflows,
    schedules: Array.from({length:100}, (_,i)=>({
      meta:{id:"s"+i,name:"Daily"},schedule:{target_ids:ids},
    })),
  };
  const initial = findResources({...inventory,filters:{ids:["m"]}}).matches[0];
  expect(initial.viaWorkflowsTruncated).toBe(true);
  expect(initial.viaWorkflowsTotal).toBe(10000);
  const requested = initial.workflows!.map(w=>w.id);
  const recover = (revoked:boolean) => {
    const pairs = new Set<string>();
    for (let i=0; i<requested.length; i+=20) {
      const batch = requested.slice(i,i+20);
      const page = findResources({
        ...inventory, workflows: revoked && i>=20 ? workflows.filter(w=>w.id!=="w25") : workflows,
        filters:{type:"workflow",ids:batch},
      });
      if (page.truncated || batch.some(id=>!page.matches.some(w=>w.id===id))) return undefined;
      for (const w of page.matches) for (const s of w.schedules) pairs.add(w.id+"/"+s.id);
    }
    return pairs;
  };
  const expected = new Set(ids.flatMap(id=>inventory.schedules.map(s=>id+"/"+s.meta.id)));
  expect(recover(false)).toEqual(expected);
  expect(recover(true)).toBeUndefined();
});
