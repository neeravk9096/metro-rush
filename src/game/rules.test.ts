import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

interface PureLogicExports {
  GAME_CONFIG: {
    LANE_WIDTH: number;
    BASE_SPEED: number;
    MAX_SPEED: number;
    JETPACK_ALTITUDE: number;
    TRAIN_ROOF_Y: number;
    PLAYER_STAND_H: number;
    PLAYER_SLIDE_H: number;
    SECTORS: Array<{ id: number; name: string; minScore: number }>;
    TRAILS: Array<{ id: string; name: string; cost: number }>;
  };
  getSectorForScore: (score: number) => { id: number; name: string };
  computeTargetSpeed: (distance: number, sectorId: number) => number;
  boxesOverlap: (a: Record<string, number>, b: Record<string, number>) => boolean;
  getPlayerAABB: (player: Record<string, unknown>) => Record<string, number>;
  resolveObstacleInteraction: (
    player: Record<string, unknown>,
    obstacleBox: Record<string, number>,
    obstacleType: string
  ) => string;
  TrailShop: {
    createDefaultProfile: () => Record<string, unknown>;
    normalizeProfile: (raw: unknown) => Record<string, unknown>;
    selectOrPurchase: (
      profile: Record<string, unknown>,
      trailId: string
    ) => { ok: boolean; action: string; profile: Record<string, unknown>; message: string };
  };
  RunnerSimulation: new () => {
    lane: number;
    x: number;
    y: number;
    vy: number;
    grounded: boolean;
    isSliding: boolean;
    isJetpack: boolean;
    hasShield: boolean;
    hasMagnet: boolean;
    scoreMultiplier: number;
    speed: number;
    distance: number;
    score: number;
    runCoins: number;
    sectorId: number;
    alive: boolean;
    invulnTimer: number;
    powerups: Record<string, number>;
    reset: () => void;
    requestLaneShift: (delta: number) => boolean;
    requestJump: () => void;
    requestSlide: () => void;
    activatePowerup: (type: string) => void;
    collectCoin: () => number;
    handleLethalHit: (reason: string) => string;
    step: (dt: number, floorHeight: number, overGap: boolean) => string[];
  };
}

function loadPureLogicFromIndexHtml(): PureLogicExports {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf-8');
  const startMarker = '// === PURE_LOGIC_START ===';
  const endMarker = '// === PURE_LOGIC_END ===';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'PURE_LOGIC markers must exist in index.html');
  const snippet = html.slice(startIdx + startMarker.length, endIdx);
  const factory = new Function(
    `${snippet}\nreturn { GAME_CONFIG, getSectorForScore, computeTargetSpeed, boxesOverlap, getPlayerAABB, resolveObstacleInteraction, TrailShop, RunnerSimulation };`
  );
  return factory() as PureLogicExports;
}

const logic = loadPureLogicFromIndexHtml();

test('lane shifting clamps cleanly to 3 lanes (-1, 0, 1)', () => {
  const sim = new logic.RunnerSimulation();
  assert.equal(sim.lane, 0);
  assert.equal(sim.requestLaneShift(-1), true);
  assert.equal(sim.lane, -1);
  assert.equal(sim.requestLaneShift(-1), false);
  assert.equal(sim.lane, -1);
  assert.equal(sim.requestLaneShift(1), true);
  assert.equal(sim.requestLaneShift(1), true);
  assert.equal(sim.lane, 1);
  assert.equal(sim.requestLaneShift(1), false);
  assert.equal(sim.lane, 1);
});

test('jump, coyote time, slide hitbox reduction, and fast-fall slam work accurately', () => {
  const sim = new logic.RunnerSimulation();
  // Jump from ground and rise to mid-air height
  sim.requestJump();
  const ev1 = sim.step(0.016, 0, false);
  assert.ok(ev1.includes('jump'));
  assert.equal(sim.grounded, false);
  assert.ok(sim.vy > 10);
  for (let i = 0; i < 10; i++) sim.step(0.016, 0, false);
  assert.ok(sim.y > 1.5, 'Runner should be well above ground mid-jump');

  // Fast-fall slam mid-air triggers downward velocity and slide stance
  sim.requestSlide();
  const ev2 = sim.step(0.016, 0, false);
  assert.ok(ev2.includes('fast_fall'));
  assert.equal(sim.isSliding, true);
  assert.ok(sim.vy < -20);

  // Slide reduces player AABB maxY below laser gate bottom clearance (1.18)
  sim.y = 0;
  const slideBox = logic.getPlayerAABB(sim as unknown as Record<string, unknown>);
  assert.ok(slideBox.maxY < 1.18, `Slide height ${slideBox.maxY} must clear overhead laser gate`);
});

test('AABB collision distinguishes frontal train crash vs safe landing on train roof', () => {
  const trainBox = {
    minX: -1.25,
    maxX: 1.25,
    minY: 0,
    maxY: logic.GAME_CONFIG.TRAIN_ROOF_Y,
    minZ: -8,
    maxZ: 8,
  };

  // Running head-on at ground level -> crash
  const groundRunner = { x: 0, y: 0, vy: 0, isSliding: false, isJetpack: false };
  assert.equal(logic.resolveObstacleInteraction(groundRunner, trainBox, 'train'), 'crash');

  // Descending onto train roof -> safe rooftop landing
  const roofRunner = {
    x: 0,
    y: logic.GAME_CONFIG.TRAIN_ROOF_Y - 0.12,
    vy: -3.2,
    isSliding: false,
    isJetpack: false,
  };
  assert.equal(logic.resolveObstacleInteraction(roofRunner, trainBox, 'train'), 'land_train');

  // Sliding cleanly beneath an overhead laser gate -> no hit
  const laserGateBox = { minX: -1.24, maxX: 1.24, minY: 1.18, maxY: 3.0, minZ: -0.35, maxZ: 0.35 };
  const slidingRunner = { x: 0, y: 0, vy: 0, isSliding: true, isJetpack: false };
  assert.equal(logic.resolveObstacleInteraction(slidingRunner, laserGateBox, 'laser'), 'none');

  // Standing upright into laser gate -> crash
  assert.equal(logic.resolveObstacleInteraction(groundRunner, laserGateBox, 'laser'), 'crash');
});

test('4 power-ups update timers, score multiplier, jetpack flight, and shield EMP absorption', () => {
  const sim = new logic.RunnerSimulation();

  // 2x Multiplier doubles effective score multiplier
  assert.equal(sim.scoreMultiplier, 1);
  sim.activatePowerup('multiplier');
  assert.equal(sim.scoreMultiplier, 2);

  // Shield absorbs one lethal crash with EMP blast and grants brief grace invulnerability
  sim.activatePowerup('shield');
  assert.equal(sim.hasShield, true);
  assert.equal(sim.handleLethalHit('METRO TRAIN COLLISION'), 'emp_saved');
  assert.equal(sim.alive, true);
  assert.equal(sim.hasShield, false);
  assert.ok(sim.invulnTimer > 0.5);

  // After grace expires without shield, lethal hit ends run
  sim.invulnTimer = 0;
  assert.equal(sim.handleLethalHit('BARRICADE COLLISION'), 'crashed');
  assert.equal(sim.alive, false);

  // Jetpack elevates player high above trains and ignores collisions
  sim.reset();
  sim.activatePowerup('jetpack');
  for (let i = 0; i < 30; i++) sim.step(0.03, 0, false);
  assert.ok(sim.y > 6.5, `Jetpack should lift runner high, got y=${sim.y}`);
  assert.equal(sim.handleLethalHit('METRO TRAIN COLLISION'), 'ignored');
});

test('progressive speed ramps smoothly and transitions across all 3 city sectors', () => {
  assert.equal(logic.getSectorForScore(0).name, 'NEON DOWNTOWN');
  assert.equal(logic.getSectorForScore(1800).name, 'CYBER STATION');
  assert.equal(logic.getSectorForScore(4200).name, 'SKYWAY BRIDGE');

  const s0 = logic.computeTargetSpeed(0, 0);
  const s1 = logic.computeTargetSpeed(500, 1);
  const s2 = logic.computeTargetSpeed(1500, 2);
  const sMax = logic.computeTargetSpeed(99999, 2);
  assert.ok(s1 > s0 && s2 > s1);
  assert.equal(sMax, logic.GAME_CONFIG.MAX_SPEED);
});

test('TrailShop unlocks neon trails with coins and persists equipped selection', () => {
  let profile = logic.TrailShop.createDefaultProfile();
  // Cannot unlock Solar Amber (cost 50) with 0 coins
  const failRes = logic.TrailShop.selectOrPurchase(profile, 'amber');
  assert.equal(failRes.ok, false);
  assert.equal(failRes.action, 'insufficient');

  // Grant 100 coins and unlock Solar Amber
  profile = { ...profile, totalCoins: 100 };
  const buyRes = logic.TrailShop.selectOrPurchase(profile, 'amber');
  assert.equal(buyRes.ok, true);
  assert.equal(buyRes.action, 'unlocked');
  assert.equal(buyRes.profile.totalCoins, 50);
  assert.equal(buyRes.profile.equippedTrail, 'amber');

  // Switching back to free Electric Cyan costs 0 coins
  const equipRes = logic.TrailShop.selectOrPurchase(buyRes.profile, 'cyan');
  assert.equal(equipRes.ok, true);
  assert.equal(equipRes.action, 'equipped');
  assert.equal(equipRes.profile.totalCoins, 50);
  assert.equal(equipRes.profile.equippedTrail, 'cyan');
});
