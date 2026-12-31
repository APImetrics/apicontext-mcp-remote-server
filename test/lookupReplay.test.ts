import { expect, it } from "vitest";
import { findResources } from "../src/arazzo/transforms/findResources";

it("returns every schedule of a workflow looked up directly", () => {
  const input = {
    monitors: [{id: "m", meta: {name: "Cart", monitor_type: "api", tags: []}}],
    workflows: [{id:"w", meta:{name:"Group"}, workflow:{call_ids:["m"]}}],
    schedules: Array.from({length: 300}, (_, i) => ({
      meta:{id:"s"+i, name:"Daily"}, schedule:{target_ids:["w"]},
    })),
  };
  const direct = findResources({...input, filters:{ids:["w"],type:"workflow"}});
  expect(direct.matches[0].schedules).toHaveLength(300);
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
