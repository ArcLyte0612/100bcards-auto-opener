import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  decideNextAction,
  createDefaultRuntime,
  parsePositiveInt,
  extractTimerText,
  isZeroTimer,
  ALL_RARITIES,
  normalizeStopRarities,
  normalizeMinScore,
  evaluateCardMatch,
} = require('../state-machine.js');

function makeSnapshot(overrides = {}) {
  return {
    now: 10000,
    levelDialogOpen: false,
    userDialogOpen: false,
    view: 'home',
    isCollectionDetail: false,
    cardRarity: null,
    cardKey: null,
    cardName: '',
    cardSerial: '',
    cardScore: 0,
    cardFavorited: false,
    canFavorite: false,
    againReady: false,
    againLabel: '',
    packProgress: '',
    homeEnteredAt: 0,
    isOpening: false,
    hasPacks: true,
    hasBaseBatchButton: false,
    pileCount: 5,
    hasAlternativeTrayPack: false,
    hasLevelChest: false,
    marketUnlocked: true,
    marketBadgeCount: 0,
    hasClaimableOffer: false,
    claimableCount: 0,
    nextCooldownText: '',
    cooldownExpiredWithoutOffer: false,
    claimedAnyInMarketVisit: false,
    homeHadPacksBeforeMarket: false,
    ...overrides,
  };
}

function makeRuntime(overrides = {}) {
  return {
    ...createDefaultRuntime(),
    running: true,
    lastMarketCheckAt: 10000,
    ...overrides,
  };
}

test('returns IDLE when automation is paused', () => {
  const action = decideNextAction(makeSnapshot(), makeRuntime({ running: false }));
  assert.equal(action.type, 'IDLE');
});

test('closes level-up dialog with highest priority regardless of view', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', levelDialogOpen: true, hasLevelChest: true }),
    makeRuntime()
  );
  assert.equal(action.type, 'CLOSE_LEVEL_DIALOG');
});

test('waits without interfering when user opened a native dialog', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', userDialogOpen: true }),
    makeRuntime()
  );
  assert.equal(action.type, 'WAIT');
  assert.match(action.statusText, /弹窗/);
});

test('waits during post-return home grace period to catch delayed level-up modal', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', now: 10500, homeEnteredAt: 10000 }),
    makeRuntime({ homeGraceMs: 850 })
  );
  assert.equal(action.type, 'WAIT');
});

test('opens stacked level chest before opening packs on home view', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', hasLevelChest: true, hasPacks: true }),
    makeRuntime()
  );
  assert.equal(action.type, 'OPEN_LEVEL_CHEST');
});

test('goes to market when market badge indicates claimable packs', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', marketUnlocked: true, marketBadgeCount: 2, hasPacks: true }),
    makeRuntime()
  );
  assert.equal(action.type, 'GO_MARKET');
  assert.equal(action.reason, 'badge');
});

test('skips badge-triggered market visit during ping-pong cooldown when home still has packs', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', now: 15000, marketUnlocked: true, marketBadgeCount: 1, hasPacks: true }),
    makeRuntime({ badgeSkipUntil: 20000, lastMarketCheckAt: 14000 })
  );
  assert.equal(action.type, 'OPEN_PACK');
});

test('periodically visits market to sweep refreshed free base packs even without badge', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', now: 300000, marketUnlocked: true, marketBadgeCount: 0, hasPacks: true }),
    makeRuntime({ lastMarketCheckAt: 10000, marketPeriodicCheckMs: 210000 })
  );
  assert.equal(action.type, 'GO_MARKET');
  assert.equal(action.reason, 'periodic');
});

test('opens current pack when home is ready and has packs', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', hasPacks: true, pileCount: 7 }),
    makeRuntime()
  );
  assert.equal(action.type, 'OPEN_PACK');
  assert.match(action.statusText, /7/);
});

test('prefers base batch button when available and preferBaseBatch is enabled', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', hasPacks: true, hasBaseBatchButton: true, pileCount: 5 }),
    makeRuntime({ preferBaseBatch: true })
  );
  assert.equal(action.type, 'OPEN_BASE_BATCH');
  assert.match(action.statusText, /连抽/);
});

test('falls back to single pack open when preferBaseBatch is disabled', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', hasPacks: true, hasBaseBatchButton: true, pileCount: 5 }),
    makeRuntime({ preferBaseBatch: false })
  );
  assert.equal(action.type, 'OPEN_PACK');
});

test('pauses when card score meets stopMinScore threshold even if rarity is not checked', () => {
  const highScore = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'N',
      cardScore: 92,
      cardKey: 'NO.900|Genius|N',
      cardName: 'Genius',
      cardSerial: 'NO.900',
      canFavorite: true,
      cardFavorited: false,
      againReady: true,
    }),
    makeRuntime({ stopRarities: ['UR'], stopScoreEnabled: true, stopMinScore: 90, autoFavoriteUr: true })
  );
  assert.equal(highScore.type, 'PAUSE_FOR_UR');
  assert.equal(highScore.matchReason, 'score');
  assert.equal(highScore.cardScore, 92);
  assert.equal(highScore.shouldFavorite, true);

  const lowScore = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'N',
      cardScore: 81,
      cardKey: 'NO.901|Ordinary|N',
      againReady: true,
    }),
    makeRuntime({ stopRarities: ['UR'], stopScoreEnabled: true, stopMinScore: 90 })
  );
  assert.equal(lowScore.type, 'CLICK_AGAIN');
});

test('evaluateCardMatch reports both when rarity and score both match', () => {
  const match = evaluateCardMatch(
    { cardRarity: 'UR', cardScore: 96 },
    makeRuntime({ stopRarities: ['UR'], stopScoreEnabled: true, stopMinScore: 90 })
  );
  assert.deepEqual(match, { matched: true, reason: 'both' });

  const miss = evaluateCardMatch(
    { cardRarity: 'R', cardScore: 85 },
    makeRuntime({ stopRarities: ['UR'], stopScoreEnabled: false, stopMinScore: 80 })
  );
  assert.deepEqual(miss, { matched: false, reason: null });
});

test('normalizeMinScore clamps valid numbers to 1..100 and defaults invalid values to 90', () => {
  assert.equal(normalizeMinScore(95), 95);
  assert.equal(normalizeMinScore('88'), 88);
  assert.equal(normalizeMinScore(150), 100);
  assert.equal(normalizeMinScore(0), 1);
  assert.equal(normalizeMinScore('abc'), 90);
  assert.equal(normalizeMinScore(null), 90);
});

test('switches to another tray pack when current pile is empty', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', hasPacks: false, pileCount: 0, hasAlternativeTrayPack: true }),
    makeRuntime()
  );
  assert.equal(action.type, 'SWITCH_TRAY_PACK');
});

test('goes to market when all packs are empty and market is unlocked', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'home', hasPacks: false, pileCount: 0, hasAlternativeTrayPack: false, marketUnlocked: true }),
    makeRuntime()
  );
  assert.equal(action.type, 'GO_MARKET');
  assert.equal(action.reason, 'empty');
});

test('skips N, R, SR, and SSR cards when again button is ready', () => {
  for (const rarity of ['N', 'R', 'SR', 'SSR']) {
    const action = decideNextAction(
      makeSnapshot({
        view: 'result',
        cardRarity: rarity,
        cardKey: `NO.001|Alice|1/5`,
        againReady: true,
        againLabel: 'Next card',
        packProgress: '1 / 5',
      }),
      makeRuntime()
    );
    assert.equal(action.type, 'CLICK_AGAIN', `Expected CLICK_AGAIN for ${rarity}`);
  }
});

test('waits while R/SR/SSR reveal animation hides again button', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'result', cardRarity: 'SSR', cardKey: 'NO.9|Bob', againReady: false }),
    makeRuntime()
  );
  assert.equal(action.type, 'WAIT');
  assert.match(action.statusText, /SSR/);
});

test('pauses and requests auto-favorite when unacknowledged UR card is drawn', () => {
  const action = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'UR',
      cardKey: 'NO.777|Legend|1 / 1',
      cardName: 'Legend',
      cardSerial: 'NO.777',
      canFavorite: true,
      cardFavorited: false,
      againReady: true,
    }),
    makeRuntime({ autoFavoriteUr: true })
  );
  assert.equal(action.type, 'PAUSE_FOR_UR');
  assert.equal(action.cardRarity, 'UR');
  assert.equal(action.shouldFavorite, true);
  assert.equal(action.cardName, 'Legend');
  assert.equal(action.cardSerial, 'NO.777');
});

test('pauses on SSR or SR when those rarities are checked in stopRarities', () => {
  for (const rarity of ['SR', 'SSR']) {
    const action = decideNextAction(
      makeSnapshot({
        view: 'result',
        cardRarity: rarity,
        cardKey: `NO.123|Person|1 / 5|${rarity}`,
        cardName: 'Person',
        cardSerial: 'NO.123',
        canFavorite: true,
        cardFavorited: false,
        againReady: true,
      }),
      makeRuntime({ stopRarities: ['SR', 'SSR', 'UR'], autoFavoriteUr: true })
    );
    assert.equal(action.type, 'PAUSE_FOR_UR', `Expected pause for ${rarity}`);
    assert.equal(action.cardRarity, rarity);
    assert.equal(action.shouldFavorite, true);
    assert.match(action.statusText, new RegExp(rarity));
  }

  const skippedR = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'R',
      cardKey: 'NO.124|Other|2 / 5|R',
      againReady: true,
    }),
    makeRuntime({ stopRarities: ['SR', 'SSR', 'UR'] })
  );
  assert.equal(skippedR.type, 'CLICK_AGAIN');
});

test('does not pause on UR when stopRarities is empty', () => {
  const action = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'UR',
      cardKey: 'NO.777|Legend|1 / 1|UR',
      againReady: true,
    }),
    makeRuntime({ stopRarities: [] })
  );
  assert.equal(action.type, 'CLICK_AGAIN');
});

test('advances past matched SSR card once acknowledged', () => {
  const action = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'SSR',
      cardKey: 'NO.555|Star|1 / 5|SSR',
      againReady: true,
    }),
    makeRuntime({
      stopRarities: ['SSR', 'UR'],
      acknowledgedUrKey: 'NO.555|Star|1 / 5|SSR',
    })
  );
  assert.equal(action.type, 'CLICK_AGAIN');
});

test('normalizeStopRarities validates, deduplicates, and preserves canonical order', () => {
  assert.deepEqual(ALL_RARITIES, ['N', 'R', 'SR', 'SSR', 'UR']);
  assert.deepEqual(normalizeStopRarities(['ur', 'SSR', 'ssr', 'INVALID']), ['SSR', 'UR']);
  assert.deepEqual(normalizeStopRarities([]), []);
  assert.deepEqual(normalizeStopRarities(null), ['UR']);
});

test('does not favorite UR card when autoFavoriteUr is disabled or already favorited', () => {
  const disabledAction = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'UR',
      cardKey: 'NO.777|Legend',
      canFavorite: true,
      cardFavorited: false,
    }),
    makeRuntime({ autoFavoriteUr: false })
  );
  assert.equal(disabledAction.type, 'PAUSE_FOR_UR');
  assert.equal(disabledAction.shouldFavorite, false);

  const alreadyFavAction = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'UR',
      cardKey: 'NO.778|Hero',
      canFavorite: true,
      cardFavorited: true,
    }),
    makeRuntime({ autoFavoriteUr: true })
  );
  assert.equal(alreadyFavAction.type, 'PAUSE_FOR_UR');
  assert.equal(alreadyFavAction.shouldFavorite, false);
});

test('advances past UR card once user acknowledges and resumes', () => {
  const action = decideNextAction(
    makeSnapshot({
      view: 'result',
      cardRarity: 'UR',
      cardKey: 'NO.777|Legend',
      againReady: true,
      againLabel: 'Next pack',
    }),
    makeRuntime({ acknowledgedUrKey: 'NO.777|Legend' })
  );
  assert.equal(action.type, 'CLICK_AGAIN');
});

test('does not interfere when viewing a card from Collection detail view', () => {
  const action = decideNextAction(
    makeSnapshot({
      view: 'result',
      isCollectionDetail: true,
      cardRarity: 'UR',
      cardKey: 'NO.777|Legend',
      againReady: false,
    }),
    makeRuntime()
  );
  assert.equal(action.type, 'WAIT');
});

test('claims available offers in market view', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'market', hasClaimableOffer: true, claimableCount: 3 }),
    makeRuntime()
  );
  assert.equal(action.type, 'CLAIM_MARKET_OFFER');
  assert.match(action.statusText, /3/);
});

test('returns home from market after claiming packs', () => {
  const action = decideNextAction(
    makeSnapshot({ view: 'market', hasClaimableOffer: false, claimedAnyInMarketVisit: true }),
    makeRuntime()
  );
  assert.equal(action.type, 'GO_HOME');
});

test('waits in market with cooldown text when packs are empty and all offers on cooldown', () => {
  const action = decideNextAction(
    makeSnapshot({
      view: 'market',
      hasClaimableOffer: false,
      claimedAnyInMarketVisit: false,
      homeHadPacksBeforeMarket: false,
      hasPacks: false,
      nextCooldownText: '00:02:14',
    }),
    makeRuntime()
  );
  assert.equal(action.type, 'WAIT');
  assert.match(action.statusText, /00:02:14/);
});

test('triggers market refresh bounce when cooldown expired without unlocking button', () => {
  const action = decideNextAction(
    makeSnapshot({
      view: 'market',
      now: 50000,
      hasClaimableOffer: false,
      claimedAnyInMarketVisit: false,
      homeHadPacksBeforeMarket: false,
      hasPacks: false,
      cooldownExpiredWithoutOffer: true,
    }),
    makeRuntime({ lastMarketRefreshBounceAt: 10000, marketBounceIntervalMs: 30000 })
  );
  assert.equal(action.type, 'REFRESH_MARKET_BOUNCE');
});

test('waits politely when user navigates to binder or trophy view', () => {
  for (const view of ['binder', 'trophy']) {
    const action = decideNextAction(makeSnapshot({ view }), makeRuntime());
    assert.equal(action.type, 'WAIT');
  }
});

test('parsePositiveInt extracts integer counts from unicode pile badges', () => {
  assert.equal(parsePositiveInt('×10'), 10);
  assert.equal(parsePositiveInt('×0'), 0);
  assert.equal(parsePositiveInt(' 3 '), 3);
  assert.equal(parsePositiveInt(''), 0);
  assert.equal(parsePositiveInt(null), 0);
});

test('extractTimerText pulls hh:mm:ss or mm:ss out of localized timer labels', () => {
  assert.equal(extractTimerText('重置 00:01:25'), '00:01:25');
  assert.equal(extractTimerText('Refreshes in 12:04'), '12:04');
  assert.equal(extractTimerText('Free at level 10'), '');
  assert.equal(extractTimerText(''), '');
});

test('isZeroTimer identifies zeroed countdown strings', () => {
  assert.equal(isZeroTimer('00:00:00'), true);
  assert.equal(isZeroTimer('00:00'), true);
  assert.equal(isZeroTimer('重置 00:00:00'), true);
  assert.equal(isZeroTimer('重置 00:01:25'), false);
  assert.equal(isZeroTimer('Free at level 10'), false);
});
