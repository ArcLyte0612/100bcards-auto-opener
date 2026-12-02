'use strict';

const TARGET_ORIGIN = 'https://100bcards.com/';
const NOTIFICATION_TAB_KEY = 'urNotificationTabs';
const RARITY_BADGE_COLORS = {
  N: '#64748b',
  R: '#0284c7',
  SR: '#9333ea',
  SSR: '#ea580c',
  UR: '#f59e0b',
};

async function saveNotificationTab(notificationId, tabInfo) {
  try {
    const store = chrome.storage.session || chrome.storage.local;
    const data = await store.get(NOTIFICATION_TAB_KEY);
    const map = data[NOTIFICATION_TAB_KEY] || {};
    map[notificationId] = tabInfo;
    await store.set({ [NOTIFICATION_TAB_KEY]: map });
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

async function consumeNotificationTab(notificationId) {
  try {
    const store = chrome.storage.session || chrome.storage.local;
    const data = await store.get(NOTIFICATION_TAB_KEY);
    const map = data[NOTIFICATION_TAB_KEY] || {};
    const info = map[notificationId] || null;
    if (info) {
      delete map[notificationId];
      await store.set({ [NOTIFICATION_TAB_KEY]: map });
    }
    return info;
  } catch {
    return null;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'UR_FOUND') {
    const tabId = sender.tab?.id;
    const windowId = sender.tab?.windowId;
    const rarity = typeof message.cardRarity === 'string' && message.cardRarity.trim()
      ? message.cardRarity.trim().toUpperCase()
      : 'UR';
    const badgeColor = RARITY_BADGE_COLORS[rarity] || '#f59e0b';

    if (typeof tabId === 'number') {
      chrome.action.setBadgeText({ text: rarity, tabId }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ color: badgeColor, tabId }).catch(() => {});
    }

    if (message.desktopNotify !== false) {
      const scoreText = Number(message.cardScore) > 0 ? `${message.cardScore}分` : '';
      const cardLabel =
        [message.cardSerial, message.cardName, scoreText].filter(Boolean).join(' · ') ||
        `${rarity} 卡牌`;
      const title =
        message.matchReason === 'score'
          ? `🎉 100B Cards 抽到高分卡 (${rarity} · ${scoreText})！`
          : `🎉 100B Cards 抽到 ${rarity}！`;
      const notificationId = `100bcards-card-${Date.now()}`;
      chrome.notifications.create(
        notificationId,
        {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title,
          message: `${cardLabel}（已为你暂停自动抽卡，点击返回查看）`,
          priority: 2,
          requireInteraction: true,
        },
        () => {
          if (typeof tabId === 'number') {
            saveNotificationTab(notificationId, { tabId, windowId });
          }
        }
      );
    }

    sendResponse({ ok: true });
    return;
  }

  if (message.type === 'TEST_NOTIFY') {
    const tabId = sender.tab?.id;
    const windowId = sender.tab?.windowId;
    const notificationId = `100bcards-test-${Date.now()}`;
    chrome.notifications.create(
      notificationId,
      {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: '🔔 100B Cards 提醒测试正常',
        message: '后台抽到目标卡牌时，你会看到类似这条桌面通知，点击即可切回游戏页。',
        priority: 1,
      },
      () => {
        if (typeof tabId === 'number') {
          saveNotificationTab(notificationId, { tabId, windowId });
        }
      }
    );
    sendResponse({ ok: true });
    return;
  }

  if (message.type === 'CLEAR_UR_BADGE') {
    const tabId = sender.tab?.id;
    if (typeof tabId === 'number') {
      chrome.action.setBadgeText({ text: '', tabId }).catch(() => {});
    }
    sendResponse({ ok: true });
  }
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  const info = await consumeNotificationTab(notificationId);
  chrome.notifications.clear(notificationId);

  if (info && typeof info.tabId === 'number') {
    try {
      if (typeof info.windowId === 'number') {
        await chrome.windows.update(info.windowId, { focused: true });
      }
      await chrome.tabs.update(info.tabId, { active: true });
      return;
    } catch {
      // Tab may have been closed; fall through to opening the site.
    }
  }

  const existing = await chrome.tabs.query({ url: ['https://100bcards.com/*', 'https://www.100bcards.com/*'] });
  if (existing.length > 0 && typeof existing[0].id === 'number') {
    await chrome.windows.update(existing[0].windowId, { focused: true }).catch(() => {});
    await chrome.tabs.update(existing[0].id, { active: true }).catch(() => {});
  } else {
    await chrome.tabs.create({ url: TARGET_ORIGIN });
  }
});

chrome.action.onClicked.addListener(async (tab) => {
  const url = tab?.url || '';
  if (url.startsWith('https://100bcards.com/') || url.startsWith('https://www.100bcards.com/')) {
    if (typeof tab.id === 'number') {
      chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' }).catch(() => {});
    }
    return;
  }

  await chrome.tabs.create({ url: TARGET_ORIGIN });
});
