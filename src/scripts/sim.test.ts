import { describe, expect, it } from 'vitest';
import { formatSimReport, runSimSuite, runSimulation, SIM_SCENARIOS, checkScenario } from './sim.js';

const scenario = (id: string) => {
  const found = SIM_SCENARIOS.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no scenario ${id}`);
  return found;
};

describe('baseline simulation (npm run sim)', () => {
  it('reproduces every baseline scenario', async () => {
    const results = await runSimSuite();

    for (const { scenario: entry, problems } of results) {
      expect(problems, entry.id).toEqual([]);
    }
    expect(formatSimReport(results)).toContain(`${SIM_SCENARIOS.length} scenarios match their baselines.`);
  }, 30_000);

  it('shows that ignoring the user changes nothing and that the host marker paces the sends', async () => {
    // A user who never replies and one who replies every time get the same week.
    const never = await runSimulation(scenario('B').startAt, scenario('B').options);
    const always = await runSimulation(scenario('F').startAt, scenario('F').options);
    expect(never.sendTimes).toEqual(always.sendTimes);
    // Each send lands on the hour: the first tick of the next fitness window.
    expect(never.sendTimes.slice(0, 4)).toEqual(['Mon 18:00', 'Tue 07:00', 'Tue 18:00', 'Wed 07:00']);
  });

  it('asks the gate about once per eligible hour, whatever the heartbeat', async () => {
    const g1 = await runSimulation(scenario('G1').startAt, scenario('G1').options);
    const g3 = await runSimulation(scenario('G3').startAt, scenario('G3').options);

    // 403,201 ticks in G3 against 10,081 in G1, and the same number of calls.
    expect(g1.gateCalls).toBe(g3.gateCalls);
    expect(g1.gateCalls / 7).toBeLessThanOrEqual(24);
  });

  it('the utility policy meets its two acceptance criteria (phase 1)', async () => {
    const never = await runSimulation(scenario('U1').startAt, scenario('U1').options);
    // At most two greetings in a silence episode.
    expect(never.sends).toBeLessThanOrEqual(2);
    // ...and the second one later than the first.
    const [first, second] = never.sendTimes;
    expect(first).toBeDefined();
    if (first !== undefined && second !== undefined) {
      expect(second).not.toBe(first);
    }

    const always = await runSimulation(scenario('U2').startAt, scenario('U2').options);
    // A user who always answers converges to the ~6h floor: about three a day.
    const perDay = always.sends / scenario('U2').options.days;
    expect(perDay).toBeGreaterThan(2);
    expect(perDay).toBeLessThan(4);
  }, 90_000);

  it('sends a digest candidate with its intent, and ranks deterministically (phase 2)', async () => {
    const c1 = await runSimulation(scenario('C1').startAt, scenario('C1').options);
    // The whole point of the candidate layer: the send is attributed to its
    // intent, and it happens without waiting for the user to go silent.
    expect(c1.sendIntents).toEqual(['followup']);
    expect(c1.candidateSends).toBe(1);

    const c2 = await runSimulation(scenario('C2').startAt, scenario('C2').options);
    // Two candidates with equal priority: the intent prior breaks the tie, so the
    // follow-up (0.8) goes before care (0.5) — and both eventually send.
    expect(c2.sendIntents).toEqual(['followup', 'care']);
    expect(c2.candidateSends).toBe(2);

    // Ranking is a pure function of the candidates, so the same inputs on a
    // re-run must pick the same one.
    const again = await runSimulation(scenario('C2').startAt, scenario('C2').options);
    expect(again.sendIntents).toEqual(c2.sendIntents);
    expect(again.sendTimes).toEqual(c2.sendTimes);

    // `care` must be reachable from a cold start: its θ has to sit at or below
    // its cold-start prior, or the intent can never fire and its prior can never
    // learn (the design doc's original θ 0.7 made it dead).
    const care = await runSimulation(scenario('C3').startAt, scenario('C3').options);
    expect(care.sendIntents).toEqual(['care']);
    expect(care.candidateSends).toBe(1);
  }, 90_000);

  it('reports a drift with the numbers on both sides', async () => {
    const base = scenario('B');
    const result = await runSimulation(base.startAt, base.options);

    const wrong = {
      ...base,
      expected: { sends: 13, firstSend: 'Sun 00:00', gateCalls: 7 },
    };
    expect(checkScenario(wrong, result)).toEqual([
      'sends: expected 13, got 14',
      'first send: expected Sun 00:00, got Mon 18:00',
      'gate calls: expected 7, got 0',
    ]);

    const overBudget = { ...base, expected: { sends: 14, gateCallsPerDayMax: 10 } };
    expect(checkScenario(overBudget, { ...result, gateCalls: 400 })).toEqual([
      'gate calls: 57.1 a day, over the ceiling of 10',
    ]);
  });
});
