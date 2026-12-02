(function () {
  'use strict';

  if (window.__cardsAutoOpenerLoaded) return;
  window.__cardsAutoOpenerLoaded = true;

  const SM = globalThis.CardsAutoStateMachine;
  if (!SM) {
    console.error('[100B Auto] State machine module missing.');
    return;
  }

  const STORAGE_KEY = 'cardsAutoSettingsV1';
  const FAST_STYLE_ID = 'cards-auto-fast-css';
  const TICK_INTERVAL_MS = 280;
  const ACTION_COOLDOWN_MS = 380;
  const MAX_HIT_HISTORY = 30;

  const settings = {
    preferBaseBatch: true,
    stopRarities: ['UR'],
    stopScoreEnabled: false,
    stopMinScore: 90,
    autoFavoriteUr: true,
    soundUr: true,
    desktopNotifyUr: true,
    fastMode: false,
    collapsed: false,
    historyOpen: false,
  };

  const runtime = SM.createDefaultRuntime();
  runtime.lastMarketCheckAt = Date.now();

  const tracker = {
    prevView: 'unknown',
    homeEnteredAt: null,
    homeHadPacksBeforeMarket: false,
    claimedAnyInMarketVisit: false,
    marketNoTimerSince: null,
    lastActionAt: 0,
    lastSeenCardKey: null,
    lastObservedHomeCount: null,
    inBatchDraw: false,
    caughtKeys: new Set(),
    activeUr: null, // { cardRarity, cardKey, cardName, cardSerial, cardScore, matchReason, batchHitCount }
    hitHistory: [], // newest first
    statusText: '已就绪 · 点击开始自动抽卡',
    stats: {
      packsOpened: 0,
      cardsSeen: 0,
      packsClaimed: 0,
      urFound: 0,
      rarityCounts: { N: 0, R: 0, SR: 0, SSR: 0, UR: 0 },
    },
  };

  let ui = null;
  let resultObserver = null;

  // ---------- Storage Helpers ----------
  function syncRuntimeFromSettings() {
    settings.stopRarities = SM.normalizeStopRarities(settings.stopRarities);
    settings.stopMinScore = SM.normalizeMinScore(settings.stopMinScore);
    runtime.preferBaseBatch = settings.preferBaseBatch !== false;
    runtime.autoFavoriteUr = Boolean(settings.autoFavoriteUr);
    runtime.stopRarities = settings.stopRarities.slice();
    runtime.stopScoreEnabled = Boolean(settings.stopScoreEnabled);
    runtime.stopMinScore = settings.stopMinScore;
  }

  function loadSettings() {
    return new Promise((resolve) => {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local) {
          chrome.storage.local.get(STORAGE_KEY, (data) => {
            if (data && data[STORAGE_KEY]) {
              Object.assign(settings, data[STORAGE_KEY]);
            }
            syncRuntimeFromSettings();
            applyFastModeCss();
            resolve();
          });
          return;
        }
      } catch {
        // Fallback if run outside extension context.
      }
      syncRuntimeFromSettings();
      applyFastModeCss();
      resolve();
    });
  }

  function saveSettings() {
    syncRuntimeFromSettings();
    applyFastModeCss();
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        chrome.storage.local.set({ [STORAGE_KEY]: { ...settings } });
      }
    } catch {
      // Ignore outside extension context.
    }
  }

  function applyFastModeCss() {
    const existing = document.getElementById(FAST_STYLE_ID);
    if (settings.fastMode) {
      if (!existing) {
        const style = document.createElement('style');
        style.id = FAST_STYLE_ID;
        style.textContent = `
          #personCard, #cardStage, #packWrap, #stage, #levelBar, #levelBar i {
            animation-duration: 0.08s !important;
            transition-duration: 0.08s !important;
          }
        `;
        (document.head || document.documentElement).appendChild(style);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  // ---------- Audio & Notification ----------
  function playUrChime(force = false) {
    if (!force && !settings.soundUr) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.value = freq;
        const start = ctx.currentTime + idx * 0.11;
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.exponentialRampToValueAtTime(0.18, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.35);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.38);
      });
      setTimeout(() => ctx.close().catch(() => {}), 1500);
    } catch {
      // Ignore autoplay restrictions.
    }
  }

  function notifyBackgroundUr(payload) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({
          type: 'UR_FOUND',
          cardRarity: payload.cardRarity,
          cardName: payload.cardName,
          cardSerial: payload.cardSerial,
          cardScore: payload.cardScore,
          matchReason: payload.matchReason,
          desktopNotify: settings.desktopNotifyUr,
        });
      }
    } catch {
      // Ignore if extension context invalidated.
    }
  }

  function sendTestNotification() {
    playUrChime(true);
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: 'TEST_NOTIFY' });
      }
    } catch {
      // Ignore outside extension context.
    }
    tracker.statusText = '已发送测试提示音与桌面通知';
    updatePanelUi();
  }

  function clearBackgroundUrBadge() {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: 'CLEAR_UR_BADGE' });
      }
    } catch {
      // Ignore.
    }
  }

  // ---------- DOM Helpers ----------
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function safeClick(el) {
    if (!el || !isVisible(el)) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    el.click();
    return true;
  }

  function detectView() {
    if (isVisible(document.getElementById('resultView'))) return 'result';
    if (isVisible(document.getElementById('marketView'))) return 'market';
    if (isVisible(document.getElementById('homeView'))) return 'home';
    if (isVisible(document.getElementById('binderView'))) return 'binder';
    if (isVisible(document.getElementById('trophyView'))) return 'trophy';
    return 'unknown';
  }

  function detectCardRarity() {
    const rarities = ['UR', 'SSR', 'SR', 'R', 'N'];
    const personCard = document.getElementById('personCard');
    const cardStage = document.getElementById('cardStage');

    for (const r of rarities) {
      if (personCard?.classList.contains(r) || cardStage?.classList.contains(r)) {
        return r;
      }
    }

    const badgeText = document
      .querySelector('#personCard .rarity, #personCard .name-grade')
      ?.textContent?.trim()
      ?.toUpperCase();
    if (badgeText && rarities.includes(badgeText)) {
      return badgeText;
    }

    return null;
  }

  function readDisplayedCard() {
    const isCollectionDetail = isVisible(document.getElementById('resultBack'));
    const cardRarity = detectCardRarity();
    const cardName = document.getElementById('personName')?.textContent?.trim() || '';
    const cardSerial = document.querySelector('#personCard .serial')?.textContent?.trim() || '';
    const cardScore = SM.parsePositiveInt(
      document.querySelector('#personCard .card-score')?.textContent || ''
    );
    const packProgress = document.getElementById('resultProgress')?.textContent?.trim() || '';

    let cardKey = null;
    if (cardRarity && (cardSerial || cardName)) {
      cardKey = cardSerial
        ? `${cardSerial}|${cardName}|${cardRarity}`
        : `${cardName}|${packProgress}|${cardRarity}`;
    }

    const favBtn = document.getElementById('favoriteButton');
    const canFavorite = isVisible(favBtn);
    const cardFavorited = Boolean(canFavorite && favBtn?.getAttribute('aria-pressed') === 'true');

    return {
      isCollectionDetail,
      cardRarity,
      cardName,
      cardSerial,
      cardScore,
      packProgress,
      cardKey,
      canFavorite,
      cardFavorited,
      favBtn,
    };
  }

  function syncOpenedPacksFromHomeCount() {
    const homeCountStrong = document.querySelector('#homeCount strong');
    if (!homeCountStrong) return;
    const total = SM.parsePositiveInt(homeCountStrong.textContent || '');
    if (total <= 0) return;

    if (tracker.lastObservedHomeCount === null) {
      tracker.lastObservedHomeCount = total;
      return;
    }

    if (total > tracker.lastObservedHomeCount) {
      const delta = total - tracker.lastObservedHomeCount;
      tracker.stats.packsOpened += delta;
      tracker.lastObservedHomeCount = total;
    } else if (total < tracker.lastObservedHomeCount) {
      tracker.lastObservedHomeCount = total;
    }
  }

  function findAlternativeTrayPack() {
    const tray =
      document.getElementById('tray') ||
      document.querySelector('.tray, .pack-tray, ul[aria-label="My packs"]');
    if (!tray || !isVisible(tray)) return null;
    const candidates = tray.querySelectorAll('button, .tray-pack, [role="button"], li');
    for (const item of candidates) {
      if (!isVisible(item)) continue;
      if (item.disabled || item.getAttribute('aria-disabled') === 'true') continue;
      const isSelected =
        item.classList.contains('active') ||
        item.classList.contains('selected') ||
        item.classList.contains('current') ||
        item.classList.contains('on') ||
        item.getAttribute('aria-current') === 'true' ||
        item.getAttribute('aria-pressed') === 'true' ||
        item.getAttribute('aria-selected') === 'true';
      if (isSelected) continue;
      if (SM.parsePositiveInt(item.textContent || '') > 0) {
        return item;
      }
    }
    return null;
  }

  function findClaimableOffers() {
    const selectors = [
      '#marketFree button.claim[data-free]:not([disabled])',
      '#baseOffer button.claim[data-base]:not([disabled])',
      '#marketGrid button.claim[data-claim]:not([disabled])',
    ];
    const buttons = [];
    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (isVisible(btn) && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
          buttons.push(btn);
        }
      }
    }
    return buttons;
  }

  function timerToSeconds(timerStr) {
    const parts = timerStr.split(':').map((p) => Number.parseInt(p, 10));
    if (parts.some((n) => !Number.isFinite(n))) return Infinity;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return Infinity;
  }

  function readMarketTimers(now) {
    const timerEls = [
      document.getElementById('baseTimer'),
      document.getElementById('marketTimer'),
    ].filter((el) => el && isVisible(el));

    let bestTimer = '';
    let bestSeconds = Infinity;
    let hasZero = false;

    for (const el of timerEls) {
      const text = el.textContent || '';
      if (SM.isZeroTimer(text)) {
        hasZero = true;
      }
      const extracted = SM.extractTimerText(text);
      if (extracted) {
        const secs = timerToSeconds(extracted);
        if (secs < bestSeconds) {
          bestSeconds = secs;
          bestTimer = extracted;
        }
      }
    }

    if (!bestTimer) {
      if (tracker.marketNoTimerSince === null) {
        tracker.marketNoTimerSince = now;
      }
    } else {
      tracker.marketNoTimerSince = null;
    }

    const stuckWithoutTimer =
      tracker.marketNoTimerSince !== null && now - tracker.marketNoTimerSince >= 5000;

    return {
      nextCooldownText: bestTimer,
      cooldownExpiredWithoutOffer: hasZero || stuckWithoutTimer,
    };
  }

  // ---------- Card Match & Real-Time Observer (Protects Batch Draws) ----------
  function formatTimeShort() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function recordCardObservation(card, { allowMatchTrigger }) {
    if (!card || card.isCollectionDetail || !card.cardKey || !card.cardRarity) return;

    if (card.cardKey !== tracker.lastSeenCardKey) {
      tracker.lastSeenCardKey = card.cardKey;
      tracker.stats.cardsSeen += 1;
      if (Object.prototype.hasOwnProperty.call(tracker.stats.rarityCounts, card.cardRarity)) {
        tracker.stats.rarityCounts[card.cardRarity] += 1;
      }
    }

    if (!allowMatchTrigger || (!runtime.running && !tracker.inBatchDraw)) return;
    if (card.cardKey === runtime.acknowledgedUrKey || tracker.caughtKeys.has(card.cardKey)) {
      return;
    }

    const match = SM.evaluateCardMatch(card, runtime);
    if (!match.matched) return;

    const shouldFavorite = Boolean(
      runtime.autoFavoriteUr && card.canFavorite && !card.cardFavorited
    );

    triggerMatchPause({
      cardRarity: card.cardRarity,
      cardKey: card.cardKey,
      cardName: card.cardName || '未知卡牌',
      cardSerial: card.cardSerial || '',
      cardScore: card.cardScore || 0,
      matchReason: match.reason,
      shouldFavorite,
      favBtn: card.favBtn,
    });
  }

  function triggerMatchPause(hit) {
    tracker.caughtKeys.add(hit.cardKey);
    runtime.running = false;
    tracker.stats.urFound += 1;

    const prevBatchHits = tracker.activeUr ? tracker.activeUr.batchHitCount || 1 : 0;
    tracker.activeUr = {
      cardRarity: hit.cardRarity || 'UR',
      cardKey: hit.cardKey,
      cardName: hit.cardName,
      cardSerial: hit.cardSerial,
      cardScore: hit.cardScore || 0,
      matchReason: hit.matchReason || 'rarity',
      batchHitCount: prevBatchHits + 1,
    };

    tracker.hitHistory.unshift({
      cardRarity: tracker.activeUr.cardRarity,
      cardName: tracker.activeUr.cardName,
      cardSerial: tracker.activeUr.cardSerial,
      cardScore: tracker.activeUr.cardScore,
      matchReason: tracker.activeUr.matchReason,
      time: formatTimeShort(),
    });
    if (tracker.hitHistory.length > MAX_HIT_HISTORY) {
      tracker.hitHistory.length = MAX_HIT_HISTORY;
    }

    tracker.statusText =
      hit.matchReason === 'score'
        ? `🎉 抽到高分卡 (${hit.cardRarity} · ${hit.cardScore}分)！已暂停`
        : hit.matchReason === 'both'
          ? `🎉 抽到 ${hit.cardRarity} 高分卡 (${hit.cardScore}分)！已暂停`
          : `🎉 抽到 ${hit.cardRarity}！已暂停等待查看`;

    if (hit.shouldFavorite && hit.favBtn) {
      safeClick(hit.favBtn);
      const targetKey = hit.cardKey;
      setTimeout(() => {
        const current = readDisplayedCard();
        if (
          current.cardKey === targetKey &&
          current.favBtn &&
          current.favBtn.getAttribute('aria-pressed') !== 'true'
        ) {
          safeClick(current.favBtn);
        }
      }, 420);
    }

    if (settings.collapsed) {
      settings.collapsed = false;
      saveSettings();
    }

    playUrChime();
    notifyBackgroundUr(tracker.activeUr);
    updatePanelUi();
  }

  function inspectLiveResultCard() {
    if (detectView() !== 'result') return;
    const card = readDisplayedCard();
    recordCardObservation(card, { allowMatchTrigger: true });
    updatePanelUi();
  }

  function ensureResultObserver() {
    const resultView = document.getElementById('resultView');
    if (!resultView || resultObserver) return;

    resultObserver = new MutationObserver(() => {
      inspectLiveResultCard();
    });
    resultObserver.observe(resultView, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'hidden'],
    });
  }

  function readDomSnapshot(now) {
    const levelDialog = document.getElementById('levelDialog');
    const levelDialogBtn = levelDialog?.querySelector('button');
    const levelDialogOpen = Boolean(
      levelDialog && levelDialog.classList.contains('in') && isVisible(levelDialogBtn)
    );

    const openNativeDialog = document.querySelector('dialog[open]');
    const userDialogOpen = Boolean(
      openNativeDialog && openNativeDialog !== levelDialog && isVisible(openNativeDialog)
    );

    const view = detectView();
    syncOpenedPacksFromHomeCount();

    if (view !== tracker.prevView) {
      if (view === 'home') {
        tracker.inBatchDraw = false;
      }
      if (view === 'home' && tracker.prevView === 'result') {
        tracker.homeEnteredAt = now;
      }
      if (view === 'market') {
        tracker.claimedAnyInMarketVisit = false;
        tracker.marketNoTimerSince = null;
        runtime.lastMarketCheckAt = now;
      }
      if (view === 'home' && tracker.prevView === 'market') {
        if (!tracker.claimedAnyInMarketVisit && tracker.homeHadPacksBeforeMarket) {
          runtime.badgeSkipUntil = now + 15000;
        }
        tracker.homeHadPacksBeforeMarket = false;
      }
      tracker.prevView = view;
    }

    // Result view data
    const card =
      view === 'result'
        ? readDisplayedCard()
        : {
            isCollectionDetail: false,
            cardRarity: null,
            cardName: '',
            cardSerial: '',
            cardScore: 0,
            packProgress: '',
            cardKey: null,
            canFavorite: false,
            cardFavorited: false,
            favBtn: null,
          };

    if (view === 'result') {
      recordCardObservation(card, { allowMatchTrigger: false });
    }

    const againBtn = document.getElementById('againButton');
    const againLabelEl = document.getElementById('againLabel');
    const againLabel = (againLabelEl?.textContent || againBtn?.textContent || '').trim();
    const againReady = Boolean(
      view === 'result' &&
        isVisible(againBtn) &&
        !againBtn.disabled &&
        againBtn.classList.contains('primary') &&
        againLabel.length > 0
    );

    // Home view data
    const stage = document.getElementById('stage');
    const pouch = document.getElementById('pouch');
    const baseBatchBtn = document.getElementById('baseBatchButton');
    const pileCount = SM.parsePositiveInt(document.getElementById('pileCount')?.textContent || '');
    const isOpening = Boolean(view === 'home' && stage?.classList.contains('opening'));
    const hasPacks = Boolean(
      view === 'home' &&
        stage &&
        !stage.classList.contains('no-packs') &&
        pileCount > 0 &&
        isVisible(pouch)
    );
    const hasBaseBatchButton = Boolean(
      view === 'home' &&
        hasPacks &&
        baseBatchBtn &&
        isVisible(baseBatchBtn) &&
        !baseBatchBtn.disabled &&
        baseBatchBtn.getAttribute('aria-disabled') !== 'true'
    );
    const altTrayPack = view === 'home' && !hasPacks ? findAlternativeTrayPack() : null;

    const chestBtn = document.getElementById('levelChest');
    const hasLevelChest = Boolean(
      view === 'home' && chestBtn && chestBtn.classList.contains('has') && isVisible(chestBtn)
    );

    const marketBtn = document.getElementById('marketButton');
    const marketUnlocked = isVisible(marketBtn);
    const badgeEl = marketBtn?.querySelector('.entry-badge');
    const marketBadgeCount =
      marketUnlocked && isVisible(badgeEl) ? SM.parsePositiveInt(badgeEl.textContent || '') : 0;

    // Market view data
    const claimableOffers = view === 'market' ? findClaimableOffers() : [];
    const timerInfo =
      view === 'market' && claimableOffers.length === 0
        ? readMarketTimers(now)
        : { nextCooldownText: '', cooldownExpiredWithoutOffer: false };

    return {
      now,
      levelDialogOpen,
      userDialogOpen,
      view,
      isCollectionDetail: card.isCollectionDetail,
      cardRarity: card.cardRarity,
      cardKey: card.cardKey,
      cardName: card.cardName,
      cardSerial: card.cardSerial,
      cardScore: card.cardScore,
      cardFavorited: card.cardFavorited,
      canFavorite: card.canFavorite,
      againReady,
      againLabel,
      packProgress: card.packProgress,
      homeEnteredAt: tracker.homeEnteredAt,
      isOpening,
      hasPacks,
      hasBaseBatchButton,
      pileCount,
      hasAlternativeTrayPack: Boolean(altTrayPack),
      hasLevelChest,
      marketUnlocked,
      marketBadgeCount,
      hasClaimableOffer: claimableOffers.length > 0,
      claimableCount: claimableOffers.length,
      nextCooldownText: timerInfo.nextCooldownText,
      cooldownExpiredWithoutOffer: timerInfo.cooldownExpiredWithoutOffer,
      claimedAnyInMarketVisit: tracker.claimedAnyInMarketVisit,
      homeHadPacksBeforeMarket: tracker.homeHadPacksBeforeMarket,
      _refs: {
        levelDialogBtn,
        favBtn: card.favBtn,
        againBtn,
        pouch,
        baseBatchBtn,
        altTrayPack,
        chestBtn,
        marketBtn,
        homeBtn: document.getElementById('homeButton'),
        firstClaimBtn: claimableOffers[0] || null,
      },
    };
  }

  // ---------- Action Execution ----------
  function executeAction(action, snapshot) {
    const now = snapshot.now;
    tracker.statusText = action.statusText || tracker.statusText;

    if (action.type === 'IDLE' || action.type === 'WAIT') {
      updatePanelUi();
      return;
    }

    if (action.type === 'PAUSE_FOR_UR') {
      if (!tracker.caughtKeys.has(action.cardKey)) {
        triggerMatchPause({
          cardRarity: action.cardRarity || 'UR',
          cardKey: action.cardKey,
          cardName: action.cardName,
          cardSerial: action.cardSerial,
          cardScore: action.cardScore || 0,
          matchReason: action.matchReason || 'rarity',
          shouldFavorite: action.shouldFavorite,
          favBtn: snapshot._refs.favBtn,
        });
      } else {
        runtime.running = false;
        updatePanelUi();
      }
      return;
    }

    if (now - tracker.lastActionAt < ACTION_COOLDOWN_MS) {
      updatePanelUi();
      return;
    }

    let clicked = false;

    switch (action.type) {
      case 'CLOSE_LEVEL_DIALOG':
        clicked = safeClick(snapshot._refs.levelDialogBtn);
        break;

      case 'CLICK_AGAIN':
        clicked = safeClick(snapshot._refs.againBtn);
        break;

      case 'OPEN_LEVEL_CHEST':
        clicked = safeClick(snapshot._refs.chestBtn);
        if (clicked) {
          tracker.stats.packsClaimed += 1;
        }
        break;

      case 'OPEN_BASE_BATCH':
        clicked = safeClick(snapshot._refs.baseBatchBtn);
        if (clicked) {
          tracker.inBatchDraw = true;
          if (tracker.lastObservedHomeCount === null) {
            tracker.stats.packsOpened += snapshot.pileCount > 0 ? snapshot.pileCount : 1;
          }
        }
        break;

      case 'OPEN_PACK':
        clicked = safeClick(snapshot._refs.pouch);
        if (clicked && tracker.lastObservedHomeCount === null) {
          tracker.stats.packsOpened += 1;
        }
        break;

      case 'SWITCH_TRAY_PACK':
        clicked = safeClick(snapshot._refs.altTrayPack);
        break;

      case 'GO_MARKET':
        tracker.homeHadPacksBeforeMarket = snapshot.hasPacks || snapshot.hasAlternativeTrayPack;
        clicked = safeClick(snapshot._refs.marketBtn);
        if (clicked) {
          runtime.lastMarketCheckAt = now;
        }
        break;

      case 'CLAIM_MARKET_OFFER':
        clicked = safeClick(snapshot._refs.firstClaimBtn);
        if (clicked) {
          tracker.claimedAnyInMarketVisit = true;
          tracker.stats.packsClaimed += 1;
        }
        break;

      case 'GO_HOME':
        clicked = safeClick(snapshot._refs.homeBtn);
        break;

      case 'REFRESH_MARKET_BOUNCE':
        runtime.lastMarketRefreshBounceAt = now;
        tracker.homeHadPacksBeforeMarket = false;
        clicked = safeClick(snapshot._refs.homeBtn);
        break;

      default:
        break;
    }

    if (clicked) {
      tracker.lastActionAt = now;
    }

    updatePanelUi();
  }

  function tick() {
    try {
      ensureResultObserver();
      const snapshot = readDomSnapshot(Date.now());
      const action = SM.decideNextAction(snapshot, runtime);
      executeAction(action, snapshot);
    } catch (err) {
      console.error('[100B Auto] Tick error:', err);
    }
  }

  // ---------- Controls ----------
  function startAutomation({ acknowledgeUr = false } = {}) {
    if (acknowledgeUr) {
      const currentCard = detectView() === 'result' ? readDisplayedCard() : null;
      if (currentCard?.cardKey) {
        runtime.acknowledgedUrKey = currentCard.cardKey;
      } else if (tracker.activeUr?.cardKey) {
        runtime.acknowledgedUrKey = tracker.activeUr.cardKey;
      }
    }
    tracker.activeUr = null;
    clearBackgroundUrBadge();
    runtime.running = true;
    tracker.statusText = '运行中...';
    updatePanelUi();
    tick();
  }

  function pauseAutomation() {
    runtime.running = false;
    tracker.statusText = '已暂停';
    updatePanelUi();
  }

  function toggleAutomation() {
    if (runtime.running) {
      pauseAutomation();
    } else {
      startAutomation({ acknowledgeUr: Boolean(tracker.activeUr) });
    }
  }

  function resetStats() {
    tracker.stats.packsOpened = 0;
    tracker.stats.cardsSeen = 0;
    tracker.stats.packsClaimed = 0;
    tracker.stats.urFound = 0;
    tracker.stats.rarityCounts = { N: 0, R: 0, SR: 0, SSR: 0, UR: 0 };
    tracker.hitHistory = [];
    tracker.caughtKeys.clear();
    updatePanelUi();
  }

  function escapeHtml(str) {
    return String(str || '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  }

  // ---------- Floating Panel UI (Shadow DOM) ----------
  function mountPanel() {
    if (document.getElementById('cards-auto-opener-root')) return;

    const host = document.createElement('div');
    host.id = 'cards-auto-opener-root';
    host.style.cssText =
      'position:fixed;right:16px;top:16px;z-index:2147483647;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        }
        * { box-sizing: border-box; }
        .panel {
          width: 276px;
          max-height: calc(100vh - 32px);
          display: flex;
          flex-direction: column;
          background: rgba(15, 23, 42, 0.93);
          backdrop-filter: blur(12px);
          color: #f8fafc;
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 14px;
          box-shadow: 0 12px 32px rgba(2, 6, 23, 0.45);
          overflow: hidden;
          transition: border-color 0.2s ease, box-shadow 0.2s ease;
        }
        .panel.ur-alert {
          border-color: #f59e0b;
          box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.35), 0 14px 36px rgba(245, 158, 11, 0.28);
        }
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 9px 14px;
          background: rgba(15, 23, 42, 0.92);
          backdrop-filter: blur(12px);
          color: #f8fafc;
          border: 1px solid rgba(148, 163, 184, 0.25);
          border-radius: 999px;
          box-shadow: 0 8px 24px rgba(2, 6, 23, 0.4);
          cursor: pointer;
          font-size: 13px;
          font-weight: 600;
        }
        .pill:hover { border-color: rgba(148, 163, 184, 0.5); }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 13px 8px;
          border-bottom: 1px solid rgba(148, 163, 184, 0.14);
          cursor: grab;
          user-select: none;
          flex-shrink: 0;
        }
        .header:active { cursor: grabbing; }
        .title-wrap {
          display: flex;
          align-items: center;
          gap: 7px;
          font-size: 13px;
          font-weight: 700;
          letter-spacing: 0.2px;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #64748b;
          flex-shrink: 0;
        }
        .dot.running {
          background: #22c55e;
          box-shadow: 0 0 8px #22c55e;
        }
        .dot.ur {
          background: #f59e0b;
          box-shadow: 0 0 10px #f59e0b;
        }
        .icon-btn {
          background: transparent;
          border: none;
          color: #94a3b8;
          cursor: pointer;
          padding: 2px 6px;
          border-radius: 6px;
          font-size: 14px;
          line-height: 1;
        }
        .icon-btn:hover { color: #f8fafc; background: rgba(148, 163, 184, 0.14); }
        .body {
          padding: 10px 12px 12px;
          display: flex;
          flex-direction: column;
          gap: 9px;
          overflow-y: auto;
        }
        .ur-banner {
          display: none;
          background: linear-gradient(135deg, rgba(245, 158, 11, 0.24), rgba(234, 88, 12, 0.2));
          border: 1px solid rgba(251, 191, 36, 0.55);
          border-radius: 10px;
          padding: 9px 10px;
          flex-direction: column;
          gap: 6px;
        }
        .ur-banner.show { display: flex; }
        .ur-title { font-size: 13px; font-weight: 700; color: #fde68a; }
        .ur-card { font-size: 12px; color: #fffbeb; word-break: break-word; line-height: 1.35; }
        .status {
          font-size: 12px;
          color: #cbd5e1;
          background: rgba(30, 41, 59, 0.78);
          border-radius: 8px;
          padding: 7px 9px;
          min-height: 30px;
          display: flex;
          align-items: center;
        }
        .actions { display: flex; gap: 7px; }
        .btn {
          border: none;
          border-radius: 9px;
          padding: 8px 10px;
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
          transition: transform 0.08s ease, opacity 0.15s ease;
        }
        .btn:active { transform: scale(0.98); }
        .btn-primary {
          flex: 1;
          background: #2563eb;
          color: #ffffff;
        }
        .btn-primary.stop {
          background: #dc2626;
        }
        .btn-ur {
          background: #f59e0b;
          color: #111827;
          width: 100%;
          font-weight: 700;
        }
        .btn-ghost {
          background: rgba(51, 65, 85, 0.75);
          color: #cbd5e1;
          padding: 7px 10px;
          font-size: 12px;
        }
        .btn-ghost:hover { color: #ffffff; }
        .btn-mini {
          background: rgba(51, 65, 85, 0.65);
          color: #cbd5e1;
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 7px;
          padding: 4px 8px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
        }
        .btn-mini:hover { color: #ffffff; border-color: rgba(148, 163, 184, 0.4); }
        .stats {
          display: grid;
          grid-template-columns: repeat(4, 1fr);
          gap: 5px;
        }
        .stat {
          background: rgba(30, 41, 59, 0.7);
          border-radius: 8px;
          padding: 6px 4px;
          text-align: center;
        }
        .stat-val {
          font-size: 14px;
          font-weight: 700;
          font-variant-numeric: tabular-nums;
          color: #f8fafc;
        }
        .stat-val.gold { color: #fbbf24; }
        .stat-lbl { font-size: 10px; color: #94a3b8; margin-top: 2px; }
        .rarity-counts {
          display: grid;
          grid-template-columns: repeat(5, 1fr);
          gap: 4px;
        }
        .rc-pill {
          font-size: 10px;
          font-variant-numeric: tabular-nums;
          text-align: center;
          padding: 3px 2px;
          border-radius: 6px;
          background: rgba(30, 41, 59, 0.55);
          color: #cbd5e1;
        }
        .rc-pill b { font-weight: 700; margin-right: 2px; }
        .rc-pill[data-r="N"] b { color: #94a3b8; }
        .rc-pill[data-r="R"] b { color: #38bdf8; }
        .rc-pill[data-r="SR"] b { color: #c084fc; }
        .rc-pill[data-r="SSR"] b { color: #fb923c; }
        .rc-pill[data-r="UR"] b { color: #fbbf24; }
        .rarity-box {
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding-top: 6px;
          border-top: 1px solid rgba(148, 163, 184, 0.12);
        }
        .section-lbl {
          font-size: 11px;
          font-weight: 600;
          color: #94a3b8;
        }
        .rarity-grid {
          display: grid;
          grid-template-columns: repeat(5, 1fr);
          gap: 4px;
        }
        .rarity-chip {
          position: relative;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 5px 2px;
          border-radius: 7px;
          border: 1px solid rgba(148, 163, 184, 0.22);
          background: rgba(30, 41, 59, 0.65);
          color: #94a3b8;
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
          user-select: none;
          transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
        }
        .rarity-chip input {
          position: absolute;
          opacity: 0;
          width: 1px;
          height: 1px;
          pointer-events: none;
        }
        .rarity-chip:hover { border-color: rgba(148, 163, 184, 0.48); }
        .rarity-chip.checked[data-rarity="N"] {
          background: rgba(148, 163, 184, 0.24);
          border-color: #94a3b8;
          color: #f1f5f9;
        }
        .rarity-chip.checked[data-rarity="R"] {
          background: rgba(56, 189, 248, 0.22);
          border-color: #38bdf8;
          color: #bae6fd;
        }
        .rarity-chip.checked[data-rarity="SR"] {
          background: rgba(192, 132, 252, 0.22);
          border-color: #c084fc;
          color: #e9d5ff;
        }
        .rarity-chip.checked[data-rarity="SSR"] {
          background: rgba(251, 146, 60, 0.24);
          border-color: #fb923c;
          color: #fed7aa;
        }
        .rarity-chip.checked[data-rarity="UR"] {
          background: rgba(251, 191, 36, 0.26);
          border-color: #fbbf24;
          color: #fef08a;
        }
        .score-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          font-size: 12px;
          color: #cbd5e1;
        }
        .score-left {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          cursor: pointer;
          user-select: none;
        }
        .score-input {
          width: 48px;
          padding: 2px 5px;
          border-radius: 6px;
          border: 1px solid rgba(148, 163, 184, 0.3);
          background: rgba(15, 23, 42, 0.85);
          color: #f8fafc;
          font-size: 12px;
          font-weight: 600;
          text-align: center;
          font-variant-numeric: tabular-nums;
        }
        .toggles {
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding-top: 6px;
          border-top: 1px solid rgba(148, 163, 184, 0.12);
        }
        .toggle {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 12px;
          color: #cbd5e1;
          cursor: pointer;
          user-select: none;
        }
        .toggle input, .score-left input[type="checkbox"] {
          accent-color: #3b82f6;
          width: 15px;
          height: 15px;
          cursor: pointer;
        }
        .tool-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          padding-top: 6px;
          border-top: 1px solid rgba(148, 163, 184, 0.12);
        }
        .history-list {
          display: none;
          flex-direction: column;
          gap: 4px;
          max-height: 132px;
          overflow-y: auto;
          background: rgba(15, 23, 42, 0.55);
          border: 1px solid rgba(148, 163, 184, 0.14);
          border-radius: 8px;
          padding: 6px;
        }
        .history-list.show { display: flex; }
        .history-empty {
          font-size: 11px;
          color: #64748b;
          text-align: center;
          padding: 6px 0;
        }
        .history-item {
          display: flex;
          align-items: center;
          gap: 6px;
          font-size: 11px;
          color: #e2e8f0;
          padding: 3px 4px;
          border-radius: 5px;
          background: rgba(30, 41, 59, 0.65);
        }
        .h-badge {
          font-size: 10px;
          font-weight: 800;
          padding: 1px 4px;
          border-radius: 4px;
          flex-shrink: 0;
        }
        .h-badge.N { background: rgba(148, 163, 184, 0.25); color: #e2e8f0; }
        .h-badge.R { background: rgba(56, 189, 248, 0.25); color: #bae6fd; }
        .h-badge.SR { background: rgba(192, 132, 252, 0.25); color: #e9d5ff; }
        .h-badge.SSR { background: rgba(251, 146, 60, 0.28); color: #fed7aa; }
        .h-badge.UR { background: rgba(251, 191, 36, 0.3); color: #fef08a; }
        .h-name {
          flex: 1;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .h-meta {
          color: #94a3b8;
          font-size: 10px;
          font-variant-numeric: tabular-nums;
          flex-shrink: 0;
        }
        .hint {
          font-size: 10px;
          color: #64748b;
          text-align: center;
        }
        .hidden { display: none !important; }
      </style>

      <button id="pill" class="pill hidden" type="button" title="展开 100B Cards 自动抽卡助手">
        <span id="pillDot" class="dot"></span>
        <span id="pillText">抽卡助手</span>
      </button>

      <div id="panel" class="panel">
        <div class="header">
          <div class="title-wrap">
            <span id="statusDot" class="dot"></span>
            <span>100B 自动抽卡</span>
          </div>
          <button id="collapseBtn" class="icon-btn" type="button" title="收起面板">—</button>
        </div>

        <div class="body">
          <div id="urBanner" class="ur-banner">
            <div id="urTitle" class="ur-title">🎉 抽到目标卡牌！已暂停</div>
            <div id="urCardText" class="ur-card"></div>
            <button id="urResumeBtn" class="btn btn-ur" type="button">看完了，继续自动</button>
          </div>

          <div id="statusText" class="status">已就绪 · 点击开始自动抽卡</div>

          <div class="actions">
            <button id="toggleBtn" class="btn btn-primary" type="button">开始自动抽卡</button>
            <button id="resetBtn" class="btn btn-ghost" type="button" title="清零本轮统计与记录">清零</button>
          </div>

          <div class="stats">
            <div class="stat">
              <div id="statPacks" class="stat-val">0</div>
              <div class="stat-lbl">开包</div>
            </div>
            <div class="stat">
              <div id="statCards" class="stat-val">0</div>
              <div class="stat-lbl">抽卡</div>
            </div>
            <div class="stat">
              <div id="statClaimed" class="stat-val">0</div>
              <div class="stat-lbl">补包</div>
            </div>
            <div class="stat">
              <div id="statUr" class="stat-val gold">0</div>
              <div class="stat-lbl">命中</div>
            </div>
          </div>

          <div class="rarity-counts">
            <div class="rc-pill" data-r="N"><b>N</b><span id="rcN">0</span></div>
            <div class="rc-pill" data-r="R"><b>R</b><span id="rcR">0</span></div>
            <div class="rc-pill" data-r="SR"><b>SR</b><span id="rcSR">0</span></div>
            <div class="rc-pill" data-r="SSR"><b>SSR</b><span id="rcSSR">0</span></div>
            <div class="rc-pill" data-r="UR"><b>UR</b><span id="rcUR">0</span></div>
          </div>

          <div class="rarity-box">
            <div class="section-lbl">遇到以下等级暂停（可多选）</div>
            <div class="rarity-grid" id="rarityGrid">
              <label class="rarity-chip" data-rarity="N"><input type="checkbox" value="N" />N</label>
              <label class="rarity-chip" data-rarity="R"><input type="checkbox" value="R" />R</label>
              <label class="rarity-chip" data-rarity="SR"><input type="checkbox" value="SR" />SR</label>
              <label class="rarity-chip" data-rarity="SSR"><input type="checkbox" value="SSR" />SSR</label>
              <label class="rarity-chip" data-rarity="UR"><input type="checkbox" value="UR" checked />UR</label>
            </div>
            <div class="score-row">
              <label class="score-left">
                <input id="optStopScore" type="checkbox" />
                <span>评分 ≥</span>
              </label>
              <div style="display:inline-flex;align-items:center;gap:4px;">
                <input id="inputMinScore" class="score-input" type="number" min="1" max="100" value="90" />
                <span>分暂停</span>
              </div>
            </div>
          </div>

          <div class="toggles">
            <label class="toggle">
              <span>基础包优先连抽</span>
              <input id="optBaseBatch" type="checkbox" checked />
            </label>
            <label class="toggle">
              <span>命中自动点收藏</span>
              <input id="optFavUr" type="checkbox" checked />
            </label>
            <label class="toggle">
              <span>命中提醒提示音</span>
              <input id="optSoundUr" type="checkbox" checked />
            </label>
            <label class="toggle">
              <span>命中桌面通知</span>
              <input id="optNotifyUr" type="checkbox" checked />
            </label>
            <label class="toggle">
              <span>极速动画模式</span>
              <input id="optFastMode" type="checkbox" />
            </label>
          </div>

          <div class="tool-row">
            <button id="historyToggleBtn" class="btn-mini" type="button">命中记录 (0)</button>
            <button id="testNotifyBtn" class="btn-mini" type="button">测试提醒</button>
          </div>

          <div id="historyList" class="history-list"></div>

          <div id="hintText" class="hint">快捷键 Alt+Shift+A · 暂停: UR</div>
        </div>
      </div>
    `;

    ui = {
      panel: shadow.getElementById('panel'),
      pill: shadow.getElementById('pill'),
      pillDot: shadow.getElementById('pillDot'),
      pillText: shadow.getElementById('pillText'),
      statusDot: shadow.getElementById('statusDot'),
      statusText: shadow.getElementById('statusText'),
      urBanner: shadow.getElementById('urBanner'),
      urTitle: shadow.getElementById('urTitle'),
      urCardText: shadow.getElementById('urCardText'),
      urResumeBtn: shadow.getElementById('urResumeBtn'),
      toggleBtn: shadow.getElementById('toggleBtn'),
      resetBtn: shadow.getElementById('resetBtn'),
      collapseBtn: shadow.getElementById('collapseBtn'),
      statPacks: shadow.getElementById('statPacks'),
      statCards: shadow.getElementById('statCards'),
      statClaimed: shadow.getElementById('statClaimed'),
      statUr: shadow.getElementById('statUr'),
      rcN: shadow.getElementById('rcN'),
      rcR: shadow.getElementById('rcR'),
      rcSR: shadow.getElementById('rcSR'),
      rcSSR: shadow.getElementById('rcSSR'),
      rcUR: shadow.getElementById('rcUR'),
      rarityChips: Array.from(shadow.querySelectorAll('.rarity-chip')),
      optStopScore: shadow.getElementById('optStopScore'),
      inputMinScore: shadow.getElementById('inputMinScore'),
      optBaseBatch: shadow.getElementById('optBaseBatch'),
      optFavUr: shadow.getElementById('optFavUr'),
      optSoundUr: shadow.getElementById('optSoundUr'),
      optNotifyUr: shadow.getElementById('optNotifyUr'),
      optFastMode: shadow.getElementById('optFastMode'),
      historyToggleBtn: shadow.getElementById('historyToggleBtn'),
      testNotifyBtn: shadow.getElementById('testNotifyBtn'),
      historyList: shadow.getElementById('historyList'),
      hintText: shadow.getElementById('hintText'),
    };

    ui.toggleBtn.addEventListener('click', toggleAutomation);
    ui.urResumeBtn.addEventListener('click', () => startAutomation({ acknowledgeUr: true }));
    ui.resetBtn.addEventListener('click', resetStats);
    ui.testNotifyBtn.addEventListener('click', sendTestNotification);

    ui.collapseBtn.addEventListener('click', () => {
      settings.collapsed = true;
      saveSettings();
      updatePanelUi();
    });

    ui.pill.addEventListener('click', () => {
      settings.collapsed = false;
      saveSettings();
      updatePanelUi();
    });

    ui.historyToggleBtn.addEventListener('click', () => {
      settings.historyOpen = !settings.historyOpen;
      saveSettings();
      updatePanelUi();
    });

    ui.rarityChips.forEach((chip) => {
      const checkbox = chip.querySelector('input[type="checkbox"]');
      checkbox.addEventListener('change', () => {
        const selected = ui.rarityChips
          .map((el) => el.querySelector('input[type="checkbox"]'))
          .filter((input) => input.checked)
          .map((input) => input.value);
        settings.stopRarities = SM.normalizeStopRarities(selected);
        saveSettings();
        updatePanelUi();
      });
    });

    ui.optStopScore.addEventListener('change', () => {
      settings.stopScoreEnabled = ui.optStopScore.checked;
      saveSettings();
      updatePanelUi();
    });

    ui.inputMinScore.addEventListener('change', () => {
      settings.stopMinScore = SM.normalizeMinScore(ui.inputMinScore.value);
      ui.inputMinScore.value = String(settings.stopMinScore);
      saveSettings();
      updatePanelUi();
    });

    ui.optBaseBatch.addEventListener('change', () => {
      settings.preferBaseBatch = ui.optBaseBatch.checked;
      saveSettings();
    });

    ui.optFavUr.addEventListener('change', () => {
      settings.autoFavoriteUr = ui.optFavUr.checked;
      saveSettings();
    });

    ui.optSoundUr.addEventListener('change', () => {
      settings.soundUr = ui.optSoundUr.checked;
      saveSettings();
    });

    ui.optNotifyUr.addEventListener('change', () => {
      settings.desktopNotifyUr = ui.optNotifyUr.checked;
      saveSettings();
    });

    ui.optFastMode.addEventListener('change', () => {
      settings.fastMode = ui.optFastMode.checked;
      saveSettings();
    });

    // Dragging support on header so the panel never blocks anything
    const headerEl = shadow.querySelector('.header');
    let dragState = null;
    headerEl.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const rect = host.getBoundingClientRect();
      dragState = {
        offsetX: e.clientX - rect.left,
        offsetY: e.clientY - rect.top,
      };
      headerEl.setPointerCapture(e.pointerId);
    });
    headerEl.addEventListener('pointermove', (e) => {
      if (!dragState) return;
      const left = Math.max(8, Math.min(window.innerWidth - 80, e.clientX - dragState.offsetX));
      const top = Math.max(8, Math.min(window.innerHeight - 60, e.clientY - dragState.offsetY));
      host.style.left = `${left}px`;
      host.style.top = `${top}px`;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
    });
    headerEl.addEventListener('pointerup', () => {
      dragState = null;
    });

    updatePanelUi();
  }

  function renderHitHistory() {
    if (!ui) return;
    ui.historyToggleBtn.textContent = `命中记录 (${tracker.hitHistory.length})`;
    ui.historyList.classList.toggle('show', settings.historyOpen);
    if (!settings.historyOpen) return;

    if (tracker.hitHistory.length === 0) {
      ui.historyList.innerHTML = '<div class="history-empty">暂无命中记录</div>';
      return;
    }

    ui.historyList.innerHTML = tracker.hitHistory
      .map((item) => {
        const scoreTag = item.cardScore > 0 ? `${item.cardScore}分` : '';
        const meta = [scoreTag, item.time].filter(Boolean).join(' · ');
        const title = [item.cardSerial, item.cardName].filter(Boolean).join(' ');
        return `<div class="history-item" title="${escapeHtml(title)}">
          <span class="h-badge ${escapeHtml(item.cardRarity)}">${escapeHtml(item.cardRarity)}</span>
          <span class="h-name">${escapeHtml(item.cardName || item.cardSerial || '未知卡牌')}</span>
          <span class="h-meta">${escapeHtml(meta)}</span>
        </div>`;
      })
      .join('');
  }

  function updatePanelUi() {
    if (!ui) return;

    const hasUr = Boolean(tracker.activeUr);
    const activeRarity = tracker.activeUr?.cardRarity || 'UR';
    ui.panel.classList.toggle('hidden', settings.collapsed);
    ui.pill.classList.toggle('hidden', !settings.collapsed);
    ui.panel.classList.toggle('ur-alert', hasUr);

    const dotClass = hasUr ? 'dot ur' : runtime.running ? 'dot running' : 'dot';
    ui.statusDot.className = dotClass;
    ui.pillDot.className = dotClass;
    ui.pillText.textContent = hasUr
      ? `抽卡助手 · 命中 ${activeRarity}!`
      : runtime.running
        ? '抽卡助手 · 运行中'
        : '抽卡助手 · 已暂停';

    ui.urBanner.classList.toggle('show', hasUr);
    if (hasUr) {
      const hit = tracker.activeUr;
      const batchNote = hit.batchHitCount > 1 ? `（本轮连抽命中 ${hit.batchHitCount} 张，见下方记录）` : '';
      ui.urTitle.textContent =
        hit.matchReason === 'score'
          ? `🎉 抽到高分卡 (${hit.cardRarity} · ${hit.cardScore}分)！已暂停`
          : `🎉 抽到 ${activeRarity} 卡牌！已暂停`;
      const parts = [
        hit.cardSerial,
        hit.cardName,
        hit.cardScore > 0 ? `${hit.cardScore}分` : '',
      ].filter(Boolean);
      ui.urCardText.textContent = (parts.join(' · ') || `发现 ${activeRarity} 卡牌`) + batchNote;
    }

    ui.statusText.textContent = tracker.statusText;
    ui.toggleBtn.textContent = runtime.running ? '暂停自动' : '开始自动抽卡';
    ui.toggleBtn.classList.toggle('stop', runtime.running);

    ui.statPacks.textContent = String(tracker.stats.packsOpened);
    ui.statCards.textContent = String(tracker.stats.cardsSeen);
    ui.statClaimed.textContent = String(tracker.stats.packsClaimed);
    ui.statUr.textContent = String(tracker.stats.urFound);

    ui.rcN.textContent = String(tracker.stats.rarityCounts.N);
    ui.rcR.textContent = String(tracker.stats.rarityCounts.R);
    ui.rcSR.textContent = String(tracker.stats.rarityCounts.SR);
    ui.rcSSR.textContent = String(tracker.stats.rarityCounts.SSR);
    ui.rcUR.textContent = String(tracker.stats.rarityCounts.UR);

    const stopSet = new Set(settings.stopRarities);
    ui.rarityChips.forEach((chip) => {
      const rarity = chip.getAttribute('data-rarity');
      const checked = stopSet.has(rarity);
      chip.classList.toggle('checked', checked);
      const input = chip.querySelector('input[type="checkbox"]');
      if (input) input.checked = checked;
    });

    ui.optStopScore.checked = settings.stopScoreEnabled;
    if (document.activeElement !== ui.inputMinScore) {
      ui.inputMinScore.value = String(settings.stopMinScore);
    }

    const rules = [];
    if (settings.stopRarities.length > 0) {
      rules.push(settings.stopRarities.join('/'));
    }
    if (settings.stopScoreEnabled) {
      rules.push(`≥${settings.stopMinScore}分`);
    }
    ui.hintText.textContent =
      rules.length > 0
        ? `Alt+Shift+A 启停 · 暂停: ${rules.join(' + ')}`
        : 'Alt+Shift+A 启停 · 全速不暂停';

    ui.optBaseBatch.checked = settings.preferBaseBatch;
    ui.optFavUr.checked = settings.autoFavoriteUr;
    ui.optSoundUr.checked = settings.soundUr;
    ui.optNotifyUr.checked = settings.desktopNotifyUr;
    ui.optFastMode.checked = settings.fastMode;

    renderHitHistory();
  }

  // ---------- Keyboard & Extension Messaging ----------
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyA') {
      e.preventDefault();
      toggleAutomation();
    }
  });

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'TOGGLE_PANEL') {
        settings.collapsed = !settings.collapsed;
        saveSettings();
        updatePanelUi();
      }
    });
  }

  // ---------- Bootstrap ----------
  loadSettings().then(() => {
    mountPanel();
    ensureResultObserver();
    setInterval(tick, TICK_INTERVAL_MS);
  });
})();
