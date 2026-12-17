import { describe, expect, it } from "vitest";
import { assessHostObservations, type HostObservation } from "../src/arazzo/transforms/hostnameAssessment";
const sample = (id: string, location: string, state: HostObservation["state"]): HostObservation => ({ id, hostname: "shop.example", location, state, check: "http", observedAt: "2026-01-01T00:00:00Z" });
const scope = {hostname:"shop.example",complete:true};
const window = {from:"2026-01-01T00:00:00Z",to:"2026-01-02T00:00:00Z"};
const expected = [{check:"http",location:"west"},{check:"http",location:"east"}];
describe("hostname evidence assessment", () => {
  it("shows failure and incomplete evidence together", () => {
    const a=assessHostObservations([sample("a","west","fail")],expected,window,scope);
    expect(a.status).toBe("issues_observed"); expect(a.incomplete).toBe(true); expect(a.missing).toEqual([{check:"http",location:"east"}]);
  });
  it("withholds healthy conclusions on empty, unknown or partial evidence", () => {
    for(const obs of [[],[sample("a","west","unknown")],[sample("a","west","pass")]])
      expect(assessHostObservations(obs,expected,window,scope).status).toBe("insufficient_evidence");
  });
  it("retains regional differences without asserting a cause", () => {
    const a=assessHostObservations([sample("a","west","slow"),sample("b","east","pass")],expected,window,scope);
    expect(a.status).toBe("issues_observed"); expect(a.issues.map(x=>x.location)).toEqual(["west"]); expect(a.incomplete).toBe(false);
  });
  it("requires every check and location and a defined expected scope", () => {
    const obs=[sample("a","west","pass"),sample("b","east","pass")];
    expect(assessHostObservations(obs,expected,window,scope).status).toBe("no_issues_observed");
    expect(assessHostObservations(obs,[],window,scope).status).toBe("insufficient_evidence");
    expect(assessHostObservations(obs,[...expected,{check:"dns",location:"west"}],window,scope).status).toBe("insufficient_evidence");
  });
  it("marks duplicate and undated evidence incomplete", () => {
    expect(assessHostObservations([sample("a","west","pass"),sample("a","east","pass")],expected,window,scope).incomplete).toBe(true);
    expect(assessHostObservations([{...sample("a","west","pass"),observedAt:"bad"}],expected,window,scope).status).toBe("insufficient_evidence");
  });
  it("does not accept stale or future evidence as current", () => {
    const obs=[sample("a","west","pass"),sample("b","east","pass")];
    expect(assessHostObservations(obs,expected,{from:"2026-02-01T00:00:00Z",to:"2026-02-02T00:00:00Z"},scope).status).toBe("insufficient_evidence");
    expect(assessHostObservations(obs,expected,{from:"2025-01-01T00:00:00Z",to:"2025-02-02T00:00:00Z"},scope).status).toBe("insufficient_evidence");
  });
  it("holds partial pages and rejects cross-host evidence", () => {
    const obs=[sample("a","west","pass"),sample("b","east","pass")];
    expect(assessHostObservations(obs,expected,window,{...scope,complete:false}).status).toBe("insufficient_evidence");
    expect(assessHostObservations([{...obs[0],hostname:"other.example"},obs[1]],expected,window,scope).status).toBe("insufficient_evidence");
    expect(assessHostObservations(obs,expected,window,{hostname:"shop.example.evil",complete:true}).status).toBe("insufficient_evidence");
    expect(assessHostObservations(obs,expected,window).status).toBe("insufficient_evidence");
  });
  it("does not treat conflicting records for the same result as a confirmed issue", () => {
    const a=assessHostObservations([sample("a","west","fail"),sample("a","west","pass"),sample("b","east","pass")],expected,window,scope);
    expect(a.status).toBe("insufficient_evidence"); expect(a.issues).toHaveLength(0);
  });
});
