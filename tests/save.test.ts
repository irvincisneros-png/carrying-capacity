import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  advanceDecade, applyAction, clearSave, cloneState, createGame, deserialize, generateTerrain, getScenario,
  LAST_SAVE_KEY, lastSavedSummary, listSavedSummaries, loadFromStorage, loadScenarioFromStorage,
  SAVE_KEY, SAVE_VERSION, saveKeyFor, saveToStorage, serialize, startAct2, tick,
} from '../src/sim';
import type { StorageLike } from '../src/sim';
import { GameController } from '../src/game/controller';
import { buildN } from './helpers/autoplay';

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function playedGame() {
  let s = createGame('coal-coast');
  s = buildN(s, 'cottage', 3).state;
  s = buildN(s, 'coalmine', 1).state;
  for (let i = 0; i < 4; i++) {
    s = advanceDecade(s).state;
    s = buildN(s, 'cottage', 2).state;
  }
  return s;
}

describe('save / load', () => {
  it('round-trips a played game exactly', () => {
    const s = playedGame();
    const back = deserialize(serialize(s));
    expect(back).not.toBeNull();
    expect(serialize(back as NonNullable<typeof back>)).toBe(serialize(s));
    expect(back?.grid.kind).toBeInstanceOf(Uint8Array);
    expect(back?.grid.building).toBeInstanceOf(Uint16Array);
    expect(back?.grid.airPollution).toBeInstanceOf(Float32Array);
    expect(Array.from(back?.grid.airPollution ?? [])).toEqual(Array.from(s.grid.airPollution));
    expect(back?.year).toBe(s.year);
    expect(back?.history).toEqual(s.history);
  });
  it('a loaded game keeps playing identically', () => {
    const s = playedGame();
    const back = deserialize(serialize(s)) as NonNullable<ReturnType<typeof deserialize>>;
    const a = advanceDecade(s).state;
    const b = advanceDecade(back).state;
    expect(JSON.stringify(a.history)).toBe(JSON.stringify(b.history));
    const home = s.buildings.find((b) => b.type === 'cottage');
    const x = applyAction(back, { type: 'demolish', x: home?.x ?? 0, y: home?.y ?? 0 });
    expect(x.result.ok).toBe(true);
  });
  it('is versioned', () => {
    expect(SAVE_KEY).toBe('cc.save.v1');
    const raw = JSON.parse(serialize(createGame('coal-coast'))) as Record<string, unknown>;
    expect(raw.saveVersion).toBe(SAVE_VERSION);
    raw.saveVersion = SAVE_VERSION + 1;
    expect(deserialize(JSON.stringify(raw))).toBeNull();
    raw.saveVersion = 0;
    expect(deserialize(JSON.stringify(raw))).toBeNull();
  });
  it.each([
    ['null', null],
    ['empty', ''],
    ['not json', '{oops'],
    ['array', '[]'],
    ['number', '42'],
    ['empty object', '{}'],
  ])('rejects %s', (_n, text) => {
    expect(deserialize(text)).toBeNull();
  });
  it('rejects structurally corrupted saves', () => {
    interface Raw {
      grid: { kind: number[]; building: number[] };
      year: number;
      budget: unknown;
      scenarioId: unknown;
      buildings: { type: unknown; x: number }[];
      history: unknown[];
      status: unknown;
      meters: unknown;
    }
    const text = serialize(playedGame());
    const corrupt = (mut: (o: Raw) => void): string => {
      const o = JSON.parse(text) as Raw;
      mut(o);
      return JSON.stringify(o);
    };
    expect(deserialize(corrupt((o) => { o.grid.kind.pop(); }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.grid.kind[5] = 99; }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.year = 1855; }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.year = 2500; }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.budget = 'lots'; }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.scenarioId = 'atlantis'; }))).toBeNull();
    expect(deserialize(corrupt((o) => { (o.buildings[0] as { type: unknown }).type = 'mansion'; }))).toBeNull();
    expect(deserialize(corrupt((o) => { (o.buildings[0] as { x: number }).x = 99; }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.history.pop(); }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.grid.building[0] = 60000; }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.status = 'won'; }))).toBeNull();
    expect(deserialize(corrupt((o) => { o.meters = null; }))).toBeNull();
  });
  it('a corrupted save in storage falls back to a fresh new game', () => {
    const st = memoryStorage();
    st.setItem(SAVE_KEY, '{"saveVersion":1,"broken":true}');
    const s = loadFromStorage(st, 'coal-coast');
    expect(s.year).toBe(1850);
    expect(s.buildings.every((b) => b.type === 'road')).toBe(true); // only the entrance road and the country road in
    expect(s.budget).toBe(100);
  });
  it('missing storage / throwing storage falls back to a new game and saving reports failure', () => {
    expect(loadFromStorage(null).year).toBe(1850);
    const bad: StorageLike = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('denied'); },
    };
    expect(loadFromStorage(bad).year).toBe(1850);
    expect(saveToStorage(bad, createGame('coal-coast'))).toBe(false);
    expect(() => clearSave(bad)).not.toThrow();
  });
  it('saves to and restores from storage, and clearSave resets', () => {
    const st = memoryStorage();
    const s = playedGame();
    expect(saveToStorage(st, s)).toBe(true);
    expect(st.data.has(SAVE_KEY)).toBe(true);
    const back = loadFromStorage(st);
    expect(back.year).toBe(s.year);
    expect(back.buildings).toHaveLength(s.buildings.length);
    clearSave(st);
    expect(loadFromStorage(st).year).toBe(1850);
  });
  it('saves every scenario', () => {
    for (const id of ['coal-coast', 'green-valley', 'river-town', 'reef-island', 'red-dirt', 'net-zero-city'] as const) {
      const s = createGame(id);
      expect(deserialize(serialize(s))?.scenarioId).toBe(id);
    }
  });
  it('still loads a save made on a scenario\'s original, smaller map: it keeps its own size and plays on', () => {
    // The scenarios were enlarged (coal-coast 32 -> 40, green-valley 16 -> 20, reef-island 32 -> 44, ...). Rebuild a game the
    // way the old code made it: the same scenario on its old map, and write it out as a version 3 save.
    const old: Record<string, number> = { 'coal-coast': 32, 'green-valley': 16, 'river-town': 32, 'reef-island': 32, 'red-dirt': 32 };
    for (const [id, size] of Object.entries(old)) {
      const sid = id as 'coal-coast';
      const sc = getScenario(sid);
      expect(sc.mapW).toBeGreaterThan(size);
      const s = cloneState(createGame(sid));
      s.grid = generateTerrain({ ...sc, mapW: size, mapH: size }, s.seed);
      // A game from before roads mattered: no entrance (one is added on load), and no roads on the old map.
      s.buildings = [];
      for (const k of Object.keys(s.flags)) if (k.startsWith('road.entrance')) delete s.flags[k];
      let b = 0;
      for (let i = 0; i < s.grid.kind.length && b < 3; i++) {
        const r = applyAction(s, { type: 'place', building: 'cottage', x: i % size, y: Math.floor(i / size) });
        if (r.result.ok) { Object.assign(s, r.state); b++; }
      }
      expect(s.buildings.length).toBeGreaterThan(0);
      const raw = JSON.parse(serialize(s)) as { saveVersion: number };
      raw.saveVersion = 3;
      const back = deserialize(JSON.stringify(raw));
      expect(back, id).not.toBeNull();
      expect([back?.grid.w, back?.grid.h], id).toEqual([size, size]);
      // Everything that was there survives; the load adds the entrance road (and the country road in) to a save from before roads mattered.
      expect(back?.buildings.filter((b) => b.type !== 'road').length).toBe(s.buildings.length);
      expect(back?.flags['road.entrance']).toBeDefined();
      expect(back?.saveVersion).toBe(SAVE_VERSION);
      // It is still a working game: a decade of Act 1 runs, then a year of Act 2 on the old-size map.
      let g = advanceDecade(back as NonNullable<typeof back>).state;
      expect(g.year).toBe(sc.startYear + 10);
      g = { ...g, grid: g.grid };
      const again = deserialize(serialize(g));
      expect([again?.grid.w, again?.grid.h]).toEqual([size, size]);
    }
    // And a corrupt size is refused.
    const bad = JSON.parse(serialize(createGame('coal-coast'))) as { grid: { w: number } };
    bad.grid.w = 41;
    expect(deserialize(JSON.stringify(bad))).toBeNull();
  });
  it('an old-size game in Act 2 keeps running (tick works on a non-scenario map size)', () => {
    const sc = getScenario('green-valley');
    const s = cloneState(createGame('green-valley'));
    s.grid = generateTerrain({ ...sc, mapW: 16, mapH: 16 }, s.seed);
    s.buildings = [];
    for (const k of Object.keys(s.flags)) if (k.startsWith('road.entrance')) delete s.flags[k];
    const raw = JSON.parse(serialize(s)) as { saveVersion: number };
    raw.saveVersion = 3;
    let back = deserialize(JSON.stringify(raw)) as NonNullable<ReturnType<typeof deserialize>>;
    while (back.status === 'playing') back = advanceDecade(back).state;
    back = startAct2(back);
    back = tick(back, 1).state;
    expect([back.grid.w, back.grid.h]).toEqual([16, 16]);
    expect(back.year).toBe(sc.act2.startYear + 1);
  });
});

describe('per-scenario save slots & controller autosave flush', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stores each scenario in its own slot while mirroring SAVE_KEY and tracking LAST_SAVE_KEY', () => {
    const st = memoryStorage();
    let coal = playedGame();
    coal = applyAction(coal, { type: 'learn', op: 'reflect', key: 'q1', text: 'Coal reflection' }).state;
    coal = applyAction(coal, { type: 'learn', op: 'letter', text: 'Dear Sam and Jordan' }).state;
    expect(saveToStorage(st, coal)).toBe(true);
    expect(st.getItem(LAST_SAVE_KEY)).toBe('coal-coast');
    expect(st.data.has(saveKeyFor('coal-coast'))).toBe(true);
    expect(st.data.has(SAVE_KEY)).toBe(true);

    let river = createGame('river-town');
    river = advanceDecade(river).state;
    river = advanceDecade(river).state;
    expect(saveToStorage(st, river)).toBe(true);
    expect(st.getItem(LAST_SAVE_KEY)).toBe('river-town');

    // Both scenarios coexist; most recent is river-town, while coal-coast keeps its progress and writing.
    expect(lastSavedSummary(st)).toEqual({ scenarioId: 'river-town', year: river.year, phase: river.phase });
    expect(loadFromStorage(st).scenarioId).toBe('river-town');
    expect(loadFromStorage(st).year).toBe(river.year);

    const summaries = listSavedSummaries(st);
    expect(Object.keys(summaries).sort()).toEqual(['coal-coast', 'river-town']);
    expect(summaries['coal-coast']?.year).toBe(coal.year);
    expect(summaries['river-town']?.year).toBe(river.year);

    const loadedCoal = loadScenarioFromStorage(st, 'coal-coast');
    expect(loadedCoal).not.toBeNull();
    expect(loadedCoal?.year).toBe(coal.year);
    expect(loadedCoal?.learn?.reflections['q1']).toBe('Coal reflection');
    expect(loadedCoal?.learn?.letter).toBe('Dear Sam and Jordan');

    // Starting river-town over only overwrites river-town, never coal-coast.
    const freshRiver = createGame('river-town');
    saveToStorage(st, freshRiver);
    expect(loadScenarioFromStorage(st, 'river-town')?.year).toBe(freshRiver.year);
    expect(loadScenarioFromStorage(st, 'coal-coast')?.year).toBe(coal.year);
  });

  it('migrates legacy single-slot SAVE_KEY saves transparently and supports per-scenario clearSave', () => {
    const st = memoryStorage();
    const legacyCoal = playedGame();
    // Simulate a pre-slot browser that only ever wrote cc.save.v1.
    st.setItem(SAVE_KEY, serialize(legacyCoal));

    expect(loadScenarioFromStorage(st, 'coal-coast')?.year).toBe(legacyCoal.year);
    expect(loadScenarioFromStorage(st, 'river-town')).toBeNull();
    expect(lastSavedSummary(st)?.scenarioId).toBe('coal-coast');
    expect(listSavedSummaries(st)['coal-coast']?.year).toBe(legacyCoal.year);

    // Add a second scenario save, then clear only river-town: coal-coast remains the active save.
    saveToStorage(st, legacyCoal);
    const river = advanceDecade(createGame('river-town')).state;
    saveToStorage(st, river);
    expect(lastSavedSummary(st)?.scenarioId).toBe('river-town');

    clearSave(st, 'river-town');
    expect(loadScenarioFromStorage(st, 'river-town')).toBeNull();
    expect(loadScenarioFromStorage(st, 'coal-coast')?.year).toBe(legacyCoal.year);
    expect(lastSavedSummary(st)?.scenarioId).toBe('coal-coast');
    expect(loadFromStorage(st).scenarioId).toBe('coal-coast');

    // Full clearSave() wipes every slot, LAST_SAVE_KEY, and SAVE_KEY.
    clearSave(st);
    expect(lastSavedSummary(st)).toBeNull();
    expect(listSavedSummaries(st)).toEqual({});
    expect(st.data.size).toBe(0);
  });

  it('GameController flushes pending reflection saves immediately and switches scenarios without losing work', () => {
    vi.useFakeTimers();
    const st = memoryStorage();
    vi.stubGlobal('localStorage', st);

    const ctrl = new GameController(createGame('coal-coast'));
    ctrl.newGame('coal-coast');
    ctrl.nextDecade();
    const coalYear = ctrl.state.year;

    // Dispatching a reflection schedules a 1500ms debounced save; flushSave() persists immediately.
    ctrl.dispatch({ type: 'learn', op: 'reflect', key: 'prompt-1', text: 'Immediate student reflection' });
    ctrl.dispatch({ type: 'learn', op: 'letter', text: 'Immediate letter text' });
    expect(loadScenarioFromStorage(st, 'coal-coast')?.learn?.letter ?? '').toBe('');

    ctrl.flushSave();
    expect(loadScenarioFromStorage(st, 'coal-coast')?.learn?.reflections['prompt-1']).toBe('Immediate student reflection');
    expect(loadScenarioFromStorage(st, 'coal-coast')?.learn?.letter).toBe('Immediate letter text');

    // Starting a new game in another scenario preserves coal-coast's slot.
    ctrl.newGame('green-valley');
    expect(GameController.savedSummary()?.scenarioId).toBe('green-valley');
    expect(Object.keys(GameController.savedSummaries()).sort()).toEqual(['coal-coast', 'green-valley']);

    // Unsaved scenario returns false without clobbering current state.
    expect(ctrl.loadSaved('red-dirt')).toBe(false);
    expect(ctrl.state.scenarioId).toBe('green-valley');

    // Resuming coal-coast restores its exact year and student reflections.
    expect(ctrl.loadSaved('coal-coast')).toBe(true);
    expect(ctrl.state.scenarioId).toBe('coal-coast');
    expect(ctrl.state.year).toBe(coalYear);
    expect(ctrl.state.learn?.reflections['prompt-1']).toBe('Immediate student reflection');
    expect(ctrl.state.learn?.letter).toBe('Immediate letter text');
    expect(GameController.savedSummary()?.scenarioId).toBe('coal-coast');
  });
});
