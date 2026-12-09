/**
 * KC3改 configured Chrome Desktop Notifications sender triggered from devtools panel events.
 * @see Timer.js - another notifications sender triggered by managed timer events.
 * @see Service.js - background messaging service to invoke `chrome.notifications` API actually.
 */
(() => {
  'use strict';

  var audio = null;

  function clearSound() {
    if (!audio) {
      return;
    }

    audio.pause();
    audio = null;
  }

  function getSoundSrc(alertType, alertCustomSrc) {
    switch (alertType) {
      case 1:
        return '/assets/snd/pop.mp3';
      case 2:
        return alertCustomSrc;
      case 3:
        return '/assets/snd/ding.mp3';
      case 4:
        return '/assets/snd/dong.mp3';
      case 5:
        return '/assets/snd/bell.mp3';
    }
    return;
  }

  function playSound(alertType, alertCustomSrc) {
    const src = getSoundSrc(alertType, alertCustomSrc);
    if (!src) {
      return;
    }

    clearSound();
    audio = new Audio(src);
    audio.volume = ConfigManager.alert_volume / 100;
    const p = audio.play();
    if (p instanceof Promise) p.catch(e => {
      console.debug('Audio play', e);
    });
  }

  function focusTab() {
    if (!ConfigManager.alert_focustab) {
      return;
    }

    (new RMsg('service', 'focusGameTab', {
      tabId: chrome.devtools.inspectedWindow.tabId
    })).execute();
  }

  function notifyDesktop(notifId, data) {
    if (!ConfigManager.alert_desktop) {
      return;
    }

    (new RMsg('service', 'notify_desktop', {
      notifId,
      data,
      tabId: chrome.devtools.inspectedWindow.tabId
    })).execute();
  }

  /** On event of ship morale recovered to average */
  function notifyMorale() {
    const canNotify = !!ConfigManager.alert_morale_notif
      && !(KC3SortieManager.isOnSortie() || KC3SortieManager.isPvP());
    if (!canNotify) {
      return;
    }

    playSound(ConfigManager.alert_type, ConfigManager.alert_custom);
    notifyDesktop('morale', {
      type: 'basic',
      title: KC3Meta.term('DesktopNotifyMoraleTitle'),
      message: KC3Meta.term('DesktopNotifyMoraleMessage'),
      iconUrl: '/assets/img/ui/morale.png'
    });
    focusTab();
  }

  /** On event of ship morale increased above average (sparkled state) */
  function notifySparkle() {
    const canNotify = !!ConfigManager.alert_sparkle;
    if (!canNotify) {
      return;
    }

    playSound(ConfigManager.alert_type_sparkle, ConfigManager.alert_custom_sparkle);
    notifyDesktop('sparkle', {
      type: 'basic',
      title: KC3Meta.term('DesktopNotifySparkleTitle'),
      message: KC3Meta.term('DesktopNotifySparkleMessage'),
      iconUrl: '/assets/img/ui/foodsup.png'
    });
    focusTab();
  }

  /**
   * On event of a battle (sortie or exercise) ended, or paused by night battle decision screen,
   * where game is waiting for player's input.
   */
  function notifyBattleEnd(isNightDecision = false) {
    const canNotify = !!ConfigManager.alert_battle_end;
    if (!canNotify) {
      return;
    }

    playSound(ConfigManager.alert_type_battle, ConfigManager.alert_custom_battle);
    notifyDesktop('battle', {
      type: 'basic',
      title: KC3Meta.term('DesktopNotifyBattleEndTitle'),
      message: KC3Meta.term(isNightDecision ? 'DesktopNotifyBattleNightMessage' : 'DesktopNotifyBattleEndMessage'),
      iconUrl: '/assets/img/quests/sortie.jpg'
    });
    focusTab();
  }

  /*--------------------------------------------------------*/
  /* Lead alerts of home port counters (anchorage repair, homeport supply),
   * which keep running even if no repair ship / sparkler in fleets,
   * to remind player some seconds before counter reaching its threshold. */

  const MS_PER_MINUTE = 60 * 1000;
  const lastCounterElapsed = {};
  const leadCounters = {
    akashi: {
      counter: () => PlayerManager.akashiRepair,
      threshold: 20 * MS_PER_MINUTE,
      iconUrl: '/assets/img/items/26.png',
    },
    nosaki: {
      counter: () => PlayerManager.nosakiSparkle,
      threshold: 15 * MS_PER_MINUTE,
      iconUrl: '/assets/img/ui/foodsup.png',
    },
  };

  /** @return configured lead seconds of specified counter, 0 if turned off */
  function getCounterLeadSeconds(key) {
    const lead = Number(ConfigManager['alert_lead_' + key]) || 0;
    const seconds = lead < 0 ? Number(ConfigManager['alert_lead_custom_' + key]) || 0 : lead;
    return Math.max(0, seconds);
  }

  /**
   * @return true if counter has just passed the lead time point since last check.
   * No alert on the first check (eg: panel just opened), or threshold already reached.
   */
  function isCounterLeadReached(key, elapsedMs, thresholdMs, leadSeconds) {
    const last = lastCounterElapsed[key];
    lastCounterElapsed[key] = elapsedMs;
    const leadPoint = thresholdMs - leadSeconds * 1000;
    return leadSeconds > 0 && leadPoint > 0
      && last !== undefined && last < leadPoint
      && elapsedMs >= leadPoint && elapsedMs < thresholdMs;
  }

  /** Should be invoked every second by panel UI timer */
  function checkCounterLeads() {
    Object.keys(leadCounters).forEach(key => {
      const def = leadCounters[key], counter = def.counter();
      if (!counter || !counter.isRunning()) {
        delete lastCounterElapsed[key];
        return;
      }
      const leadSeconds = getCounterLeadSeconds(key);
      if (isCounterLeadReached(key, counter.getElapsed(), def.threshold, leadSeconds)) {
        notifyCounterLead(key, leadSeconds);
      }
    });
  }

  /** On event of counter about to reach its threshold */
  function notifyCounterLead(key, leadSeconds) {
    const def = leadCounters[key];
    const termKey = 'DesktopNotifyCounterLead' + key.charAt(0).toUpperCase() + key.slice(1);
    playSound(ConfigManager.alert_type_lead, ConfigManager.alert_custom_lead);
    notifyDesktop('lead_' + key, {
      type: 'basic',
      title: KC3Meta.term(termKey + 'Title'),
      message: KC3Meta.term(termKey + 'Message').format(leadSeconds, def.threshold / MS_PER_MINUTE),
      iconUrl: def.iconUrl
    });
    focusTab();
  }

  /*--------------------------------------------------------*/
  /* Morale recovery of ships in fleet presets, which might not be in current fleets */

  const presetMoraleStates = {};

  /**
   * Should be invoked every second by panel UI timer.
   * Notifies once when all ships of a fleet preset estimated to be recovered to configured morale value.
   * @return text lines of presets still recovering, for tooltips. Empty string if nothing or turned off.
   */
  function checkPresetMorale() {
    if (!ConfigManager.alert_preset_morale) {
      return '';
    }
    const threshold = Number(ConfigManager.alert_preset_morale_value) || 49;
    const now = Date.now(), recovered = [], lines = [], seen = {};
    PlayerManager.getFleetPresetMorales(threshold).forEach(preset => {
      seen[preset.no] = true;
      // morale values of ships in battle are unreliable, wait for next home port
      if (preset.onSortie) { return; }
      if (preset.lowest >= threshold) {
        delete presetMoraleStates[preset.no];
        return;
      }
      const state = presetMoraleStates[preset.no] || (presetMoraleStates[preset.no] = {});
      if (now < preset.recoverAt) {
        state.pending = true;
        state.notified = false;
        lines.push(KC3Meta.term('PanelPresetMoraleLine').format(
          preset.name, preset.lowest, threshold, new Date(preset.recoverAt).toTimeString().slice(0, 5)
        ));
      } else if (state.pending && !state.notified) {
        // no alert if recovering not seen, eg: panel just opened with outdated data
        state.notified = true;
        recovered.push(preset);
      }
    });
    Object.keys(presetMoraleStates).forEach(no => {
      if (!seen[no]) { delete presetMoraleStates[no]; }
    });
    if (recovered.length) {
      notifyPresetMorale(recovered, threshold);
    }
    return lines.length ? [KC3Meta.term('PanelPresetMoraleTitle')].concat(lines).join('\n') : '';
  }

  /** On event of all ships in fleet presets estimated to be recovered to expected morale */
  function notifyPresetMorale(presets, threshold) {
    playSound(ConfigManager.alert_type, ConfigManager.alert_custom);
    notifyDesktop('preset_morale', {
      type: 'basic',
      title: KC3Meta.term('DesktopNotifyPresetMoraleTitle'),
      message: KC3Meta.term('DesktopNotifyPresetMoraleMessage')
        .format(presets.map(p => p.name).join(', '), threshold),
      iconUrl: '/assets/img/ui/morale.png'
    });
    focusTab();
  }

  window.KC3Notification = {
    checkPresetMorale,
    notifyPresetMorale,
    getCounterLeadSeconds,
    isCounterLeadReached,
    checkCounterLeads,
    notifyCounterLead,
    playSound,
    focusTab,
    notifyDesktop,
    notifyMorale,
    notifySparkle,
    notifyBattleEnd,
  };

})();
