(function (root) {
  'use strict';

  const ALL_RARITIES = ['N', 'R', 'SR', 'SSR', 'UR'];
  const DEFAULT_STOP_RARITIES = ['UR'];
  const DEFAULT_STOP_MIN_SCORE = 90;

  function normalizeStopRarities(input) {
    if (!Array.isArray(input)) {
      return DEFAULT_STOP_RARITIES.slice();
    }
    const picked = new Set();
    for (const item of input) {
      if (typeof item !== 'string') continue;
      const upper = item.trim().toUpperCase();
      if (ALL_RARITIES.includes(upper)) {
        picked.add(upper);
      }
    }
    return ALL_RARITIES.filter((rarity) => picked.has(rarity));
  }

  function normalizeMinScore(input) {
    if (input === null || input === undefined || input === '') {
      return DEFAULT_STOP_MIN_SCORE;
    }
    const num = Number(input);
    if (!Number.isFinite(num)) {
      return DEFAULT_STOP_MIN_SCORE;
    }
    const rounded = Math.round(num);
    if (rounded < 1) return 1;
    if (rounded > 100) return 100;
    return rounded;
  }

  function evaluateCardMatch(card, runtime) {
    if (!card || !runtime) {
      return { matched: false, reason: null };
    }
    const stopRarities = normalizeStopRarities(runtime.stopRarities);
    const rarityMatched = Boolean(card.cardRarity && stopRarities.includes(card.cardRarity));

    const minScore = normalizeMinScore(runtime.stopMinScore);
    const score = Number(card.cardScore) || 0;
    const scoreMatched = Boolean(runtime.stopScoreEnabled && score >= minScore);

    if (rarityMatched && scoreMatched) {
      return { matched: true, reason: 'both' };
    }
    if (rarityMatched) {
      return { matched: true, reason: 'rarity' };
    }
    if (scoreMatched) {
      return { matched: true, reason: 'score' };
    }
    return { matched: false, reason: null };
  }

  function parsePositiveInt(text) {
    if (typeof text !== 'string') return 0;
    const match = text.match(/\d+/);
    if (!match) return 0;
    const n = Number.parseInt(match[0], 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function extractTimerText(text) {
    if (typeof text !== 'string') return '';
    const match = text.match(/\b\d{1,2}:\d{2}(?::\d{2})?\b/);
    return match ? match[0] : '';
  }

  function isZeroTimer(text) {
    const timer = extractTimerText(text);
    if (!timer) return false;
    return timer.split(':').every((part) => Number.parseInt(part, 10) === 0);
  }

  function createDefaultRuntime() {
    return {
      running: false,
      preferBaseBatch: true,
      autoFavoriteUr: true,
      stopRarities: DEFAULT_STOP_RARITIES.slice(),
      stopScoreEnabled: false,
      stopMinScore: DEFAULT_STOP_MIN_SCORE,
      acknowledgedUrKey: null,
      lastMarketCheckAt: 0,
      badgeSkipUntil: 0,
      lastMarketRefreshBounceAt: 0,
      homeGraceMs: 850,
      marketPeriodicCheckMs: 210000,
      marketBounceIntervalMs: 30000,
    };
  }

  function decideNextAction(snapshot, runtime) {
    if (!runtime || !runtime.running) {
      return { type: 'IDLE', statusText: '已暂停' };
    }

    if (snapshot.levelDialogOpen) {
      return { type: 'CLOSE_LEVEL_DIALOG', statusText: '关闭升级弹窗' };
    }

    if (snapshot.userDialogOpen) {
      return { type: 'WAIT', statusText: '检测到弹窗，等待关闭' };
    }

    if (snapshot.view === 'result') {
      if (snapshot.isCollectionDetail) {
        return { type: 'WAIT', statusText: '正在查看图鉴卡牌，返回主页后继续' };
      }

      const match = evaluateCardMatch(snapshot, runtime);

      if (match.matched && snapshot.cardKey !== runtime.acknowledgedUrKey) {
        const shouldFavorite = Boolean(
          runtime.autoFavoriteUr && snapshot.canFavorite && !snapshot.cardFavorited
        );
        const rarityText = snapshot.cardRarity || '目标';
        const scoreNum = Number(snapshot.cardScore) || 0;
        const statusText =
          match.reason === 'score'
            ? `🎉 抽到高分卡 (${rarityText} · ${scoreNum}分)！已暂停`
            : match.reason === 'both'
              ? `🎉 抽到 ${rarityText} 高分卡 (${scoreNum}分)！已暂停`
              : `🎉 抽到 ${rarityText}！已暂停等待查看`;
        return {
          type: 'PAUSE_FOR_UR',
          shouldFavorite,
          matchReason: match.reason,
          cardRarity: snapshot.cardRarity || 'UR',
          cardScore: scoreNum,
          cardKey: snapshot.cardKey || rarityText,
          cardName: snapshot.cardName || '未知卡牌',
          cardSerial: snapshot.cardSerial || '',
          statusText,
        };
      }

      if (snapshot.againReady) {
        const label = snapshot.packProgress
          ? `跳过卡牌 (${snapshot.packProgress})`
          : '继续下一包';
        return { type: 'CLICK_AGAIN', statusText: label };
      }

      const waitLabel = snapshot.cardRarity
        ? `等待 ${snapshot.cardRarity} 翻牌动画...`
        : '等待翻牌动画...';
      return { type: 'WAIT', statusText: waitLabel };
    }

    if (snapshot.view === 'market') {
      if (snapshot.hasClaimableOffer) {
        const countText = snapshot.claimableCount > 0 ? ` (${snapshot.claimableCount})` : '';
        return {
          type: 'CLAIM_MARKET_OFFER',
          statusText: `领取商店免费卡包${countText}`,
        };
      }

      if (
        snapshot.claimedAnyInMarketVisit ||
        snapshot.homeHadPacksBeforeMarket ||
        snapshot.hasPacks
      ) {
        return { type: 'GO_HOME', statusText: '商店已领完，返回主页' };
      }

      if (
        snapshot.cooldownExpiredWithoutOffer &&
        snapshot.now - runtime.lastMarketRefreshBounceAt >= runtime.marketBounceIntervalMs
      ) {
        return { type: 'REFRESH_MARKET_BOUNCE', statusText: '刷新商店冷却状态...' };
      }

      const timerText = snapshot.nextCooldownText
        ? `等待商店刷新 (${snapshot.nextCooldownText})`
        : '等待商店刷新...';
      return { type: 'WAIT', statusText: timerText };
    }

    if (snapshot.view === 'home') {
      if (snapshot.isOpening) {
        return { type: 'WAIT', statusText: '正在开启卡包...' };
      }

      if (
        snapshot.homeEnteredAt !== null &&
        snapshot.homeEnteredAt !== undefined &&
        snapshot.now - snapshot.homeEnteredAt < runtime.homeGraceMs
      ) {
        return { type: 'WAIT', statusText: '等待结算/升级检测...' };
      }

      if (snapshot.hasLevelChest) {
        return { type: 'OPEN_LEVEL_CHEST', statusText: '领取升级宝箱 (+1卡包)' };
      }

      if (snapshot.marketUnlocked) {
        const badgeActive =
          snapshot.marketBadgeCount > 0 && snapshot.now >= (runtime.badgeSkipUntil || 0);
        if (badgeActive) {
          return {
            type: 'GO_MARKET',
            reason: 'badge',
            statusText: '发现商店新卡包，前往领取',
          };
        }

        const periodicDue =
          snapshot.now - (runtime.lastMarketCheckAt || 0) >= runtime.marketPeriodicCheckMs &&
          snapshot.now >= (runtime.badgeSkipUntil || 0);
        if (periodicDue) {
          return {
            type: 'GO_MARKET',
            reason: 'periodic',
            statusText: '定时检查商店免费卡包',
          };
        }
      }

      if (runtime.preferBaseBatch !== false && snapshot.hasBaseBatchButton) {
        const count = snapshot.pileCount > 0 ? ` (×${snapshot.pileCount})` : '';
        return { type: 'OPEN_BASE_BATCH', statusText: `点击基础包连抽${count}` };
      }

      if (snapshot.hasPacks) {
        const count = snapshot.pileCount > 0 ? ` (×${snapshot.pileCount})` : '';
        return { type: 'OPEN_PACK', statusText: `点击开包${count}` };
      }

      if (snapshot.hasAlternativeTrayPack) {
        return { type: 'SWITCH_TRAY_PACK', statusText: '切换其他有余量卡包' };
      }

      if (snapshot.marketUnlocked) {
        return {
          type: 'GO_MARKET',
          reason: 'empty',
          statusText: '卡包已空，前往商店补包',
        };
      }

      return { type: 'WAIT', statusText: '暂无可用卡包' };
    }

    if (snapshot.view === 'binder' || snapshot.view === 'trophy') {
      return { type: 'WAIT', statusText: '正在查看图鉴/成就，切回主页后自动继续' };
    }

    return { type: 'WAIT', statusText: '等待页面就绪...' };
  }

  const api = {
    ALL_RARITIES,
    normalizeStopRarities,
    normalizeMinScore,
    evaluateCardMatch,
    decideNextAction,
    createDefaultRuntime,
    parsePositiveInt,
    extractTimerText,
    isZeroTimer,
  };

  root.CardsAutoStateMachine = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
