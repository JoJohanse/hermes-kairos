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
