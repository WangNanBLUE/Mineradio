'use strict';

const AUTOMIX_ENABLED_STORE_KEY = 'mineradio-automix-enabled-v1';

// ============================================================
//  AutoMix
// ============================================================
function readAutoMixEnabledPreference() {
  try { return localStorage.getItem(AUTOMIX_ENABLED_STORE_KEY) !== '0'; } catch (e) { return true; }
}
function syncAutoMixToggleUi() {
  var btn = document.getElementById('automix-toggle-btn');
  if (!btn) return;
  btn.classList.toggle('active', !!autoMixState.enabled);
  btn.title = autoMixState.enabled ? 'AutoMix 已开启' : 'AutoMix 已关闭';
  btn.setAttribute('aria-label', btn.title);
  btn.setAttribute('aria-pressed', autoMixState.enabled ? 'true' : 'false');
}
function setAutoMixEnabled(enabled, silent) {
  autoMixState.enabled = !!enabled;
  try { localStorage.setItem(AUTOMIX_ENABLED_STORE_KEY, autoMixState.enabled ? '1' : '0'); } catch (e) {}
  if (!autoMixState.enabled) resetAutoMixPrepared();
  else if (audio && !audio.paused && !audio.ended) scheduleAutoMixForCurrentTrack(trackSwitchToken);
  syncAutoMixToggleUi();
  if (!silent) showToast(autoMixState.enabled ? 'AutoMix 已开启' : 'AutoMix 已关闭');
}
function toggleAutoMixEnabled() {
  setAutoMixEnabled(!autoMixState.enabled);
}
function createPlaybackAudioElement() {
  var el = new Audio();
  el.crossOrigin = 'anonymous';
  return el;
}
function ensureAutoMixAudio() {
  if (!autoMixState.audio) {
    autoMixState.audio = new Audio();
    autoMixState.audio.crossOrigin = 'anonymous';
    bindPlaybackProgressEvents(autoMixState.audio);
  }
  return autoMixState.audio;
}
function resetAutoMixPrepared(reason) {
  autoMixState.token++;
  autoMixState.preparing = null;
  autoMixState.prepared = null;
  autoMixState.liveQuietTail = null;
  if (autoMixState.timeupdateHandler && autoMixState.timeupdateAudio) {
    try { autoMixState.timeupdateAudio.removeEventListener('timeupdate', autoMixState.timeupdateHandler); } catch (e) {}
  }
  autoMixState.timeupdateAudio = null;
  autoMixState.timeupdateHandler = null;
  if (reason !== 'keep-audio' && autoMixState.audio && autoMixState.audio !== audio) {
    try {
      autoMixState.audio.pause();
      autoMixState.audio.removeAttribute('src');
      autoMixState.audio.load();
    } catch (e) {}
  }
}
function canAutoMixCurrentTrack() {
  if (!autoMixState.enabled || autoMixState.transitionActive) return false;
  if (!audio || audio.paused || audio.ended || !isFinite(audio.duration) || audio.duration < 28) return false;
  if (!playQueue.length || currentIdx < 0 || currentIdx >= playQueue.length) return false;
  if (playQueue.length < 2) return false;
  if (playMode === 'single') return false;
  if (isPodcastSong(playQueue[currentIdx])) return false;
  return true;
}
function autoMixLogState(label, payload) {
  try { console.log('[AutoMixState]', Object.assign({ label: label }, payload || {})); } catch (e) {}
}
function abortAutoMixTransition(reason, prepared) {
  if (autoMixState.transitionFrame) {
    try { cancelAnimationFrame(autoMixState.transitionFrame); } catch (e) {}
  }
  autoMixState.transitionFrame = 0;
  autoMixState.transitionActive = false;
  autoMixState.scheduledAudio = null;
  disconnectAutoMixTransitionOutput(prepared && prepared.audio);
  resetAutoMixTempo(prepared && prepared.audio);
  autoMixLogState('abort-transition', {
    reason: reason || '',
    index: prepared ? prepared.index : -1,
    token: prepared ? prepared.token : -1,
    trackSwitchToken: trackSwitchToken
  });
}
function nextQueueIndexForAutoMix() {
  if (!playQueue.length || currentIdx < 0) return -1;
  if (playMode === 'shuffle') return Math.floor(Math.random() * playQueue.length);
  return (currentIdx + 1) % playQueue.length;
}
function isAutoMixSongCandidate(song) {
  if (!song || isPodcastSong(song)) return false;
  if (song.type === 'local' || song.localUrl || song.source === 'local') return false;
  return songProviderKey(song) === 'netease' || songProviderKey(song) === 'qq';
}
function autoMixBeatMapForSong(song) {
  var key = beatMapSongKey(song);
  return key && beatMapCache[key] ? beatMapCache[key] : null;
}
function autoMixBeatStepForSong(song) {
  var map = autoMixBeatMapForSong(song);
  var step = map && Number(map.gridStep);
  return isFinite(step) && step >= 0.32 && step <= 1.4 ? step : 0;
}
function autoMixIntroStartForMap(map) {
  if (!map) return 0;
  var beats = map.cameraBeats || map.beats || map.kicks || [];
  if (!beats || !beats.length) return 0;
  var step = Number(map.gridStep) || 0;
  var minStart = step ? Math.max(1.2, step * 4) : 2.0;
  var maxStart = Math.min(18, Math.max(3.5, (Number(map.duration) || 90) * 0.18));
  for (var i = 0; i < beats.length; i++) {
    var t = typeof beats[i] === 'number' ? beats[i] : Number(beats[i].time);
    if (isFinite(t) && t >= minStart && t <= maxStart) return t;
  }
  return 0;
}
function autoMixBeatTime(beat) {
  return typeof beat === 'number' ? beat : Number(beat && beat.time);
}
function autoMixBeatEnergy(beat) {
  if (typeof beat === 'number' || !beat) return 0.45;
  var strength = Number(beat.strength);
  var impact = Number(beat.impact);
  var low = Number(beat.low);
  var body = Number(beat.body);
  var snap = Number(beat.snap);
  var score = 0;
  var weight = 0;
  if (isFinite(strength)) { score += strength * 0.34; weight += 0.34; }
  if (isFinite(impact)) { score += impact * 0.30; weight += 0.30; }
  if (isFinite(low)) { score += low * 0.20; weight += 0.20; }
  if (isFinite(body)) { score += body * 0.10; weight += 0.10; }
  if (isFinite(snap)) { score += snap * 0.06; weight += 0.06; }
  return clampRange(weight ? score / weight : 0.45, 0, 1);
}
function autoMixBeatVocalRisk(beat) {
  if (typeof beat === 'number' || !beat) return 0.35;
  var body = Number(beat.body);
  var snap = Number(beat.snap);
  var low = Number(beat.low);
  var tone = String(beat.tone || '');
  var risk = 0.30;
  if (isFinite(body)) risk += clampRange(body, 0, 1) * 0.25;
  if (isFinite(snap)) risk += clampRange(snap, 0, 1) * 0.12;
  if (isFinite(low)) risk -= clampRange(low, 0, 1) * 0.14;
  if (/vocal|lyric|voice/i.test(tone)) risk += 0.20;
  return clampRange(risk, 0, 1);
}
function autoMixAnalyzeStructure(map) {
  var beats = map && (map.cameraBeats || map.beats || map.kicks) || [];
  var step = Number(map && map.gridStep) || 0;
  var duration = Number(map && map.duration) || 0;
  var phraseBeats = step ? (step < 0.48 ? 32 : 16) : 16;
  var phraseSec = step ? step * phraseBeats : 8;
  var introLimit = Math.min(24, Math.max(6, duration * 0.20 || 12));
  var outroStart = Math.max(0, duration - Math.min(28, Math.max(8, duration * 0.22 || 14)));
  var introEnergy = 0, introCount = 0, outroEnergy = 0, outroCount = 0, vocalRisk = 0, vocalCount = 0;
  for (var i = 0; i < beats.length; i++) {
    var t = autoMixBeatTime(beats[i]);
    if (!isFinite(t)) continue;
    var energy = autoMixBeatEnergy(beats[i]);
    var risk = autoMixBeatVocalRisk(beats[i]);
    if (t <= introLimit) { introEnergy += energy; introCount++; }
    if (t >= outroStart) { outroEnergy += energy; outroCount++; }
    if (t >= introLimit && (!duration || t <= outroStart)) { vocalRisk += risk; vocalCount++; }
  }
  return {
    duration: duration,
    step: step,
    phraseBeats: phraseBeats,
    phraseSec: phraseSec,
    introEnergy: introCount ? introEnergy / introCount : 0.45,
    outroEnergy: outroCount ? outroEnergy / outroCount : 0.42,
    vocalRisk: vocalCount ? vocalRisk / vocalCount : 0.35,
    introLimit: introLimit,
    outroStart: outroStart,
    hasGrid: !!(step && beats.length >= 8)
  };
}
function autoMixPhraseEntryForMap(map, structure) {
  var beats = map && (map.cameraBeats || map.beats || map.kicks) || [];
  var step = Number(map && map.gridStep) || 0;
  if (!beats.length) return { time: 0, phraseAligned: false, score: 0 };
  var phrase = structure && structure.phraseSec ? structure.phraseSec : (step ? step * 16 : 8);
  var minStart = Math.max(step ? step * 4 : 2, 1.4);
  var maxStart = Math.min(32, Math.max(6, (Number(map.duration) || 120) * 0.24));
  var best = { time: 0, phraseAligned: false, score: -Infinity };
  for (var i = 0; i < beats.length; i++) {
    var t = autoMixBeatTime(beats[i]);
    if (!isFinite(t) || t < minStart || t > maxStart) continue;
    var phrasePos = phrase ? Math.abs((t / phrase) - Math.round(t / phrase)) : 1;
    var phraseScore = 1 - clampRange(phrasePos * 4, 0, 1);
    var energy = autoMixBeatEnergy(beats[i]);
    var risk = autoMixBeatVocalRisk(beats[i]);
    var score = energy * 0.58 + phraseScore * 0.34 - risk * 0.16 - (t / Math.max(1, maxStart)) * 0.05;
    if (score > best.score) best = { time: t, phraseAligned: phraseScore > 0.58, score: score };
  }
  if (best.score > -Infinity) return best;
  return { time: autoMixIntroStartForMap(map), phraseAligned: false, score: 0 };
}
function autoMixNextStartForProfile() {
  return 0;
}
function autoMixOutgoingTailProfile(map, structure) {
  var beats = map && (map.cameraBeats || map.beats || map.kicks) || [];
  var duration = Number(map && map.duration) || 0;
  var tailStart = structure && structure.outroStart ? structure.outroStart : Math.max(0, duration - 18);
  var best = { time: tailStart, energy: 0.42, vocalRisk: 0.35 };
  for (var i = beats.length - 1; i >= 0; i--) {
    var t = autoMixBeatTime(beats[i]);
    if (!isFinite(t) || t < tailStart) continue;
    var energy = autoMixBeatEnergy(beats[i]);
    var risk = autoMixBeatVocalRisk(beats[i]);
    if (risk <= best.vocalRisk + 0.06 || energy < best.energy) best = { time: t, energy: energy, vocalRisk: risk };
  }
  return best;
}
function autoMixFadeShapeForPair(fromStructure, toStructure) {
  fromStructure = fromStructure || {};
  toStructure = toStructure || {};
  var energyDelta = clampRange((toStructure.introEnergy || 0.45) - (fromStructure.outroEnergy || 0.42), -0.55, 0.55);
  var vocalRisk = clampRange(((fromStructure.vocalRisk || 0.35) + (toStructure.vocalRisk || 0.35)) * 0.5, 0, 1);
  var selfFade = autoMixSelfFadeProfile(fromStructure, toStructure);
  return {
    inPower: clampRange(0.88 - energyDelta * 0.22 + vocalRisk * 0.16 - selfFade.intro * 0.34, 0.58, 1.24),
    outPower: clampRange(1.02 + energyDelta * 0.28 + vocalRisk * 0.22 - selfFade.outro * 0.28, 0.68, 1.38),
    overlapBias: clampRange(0.5 + energyDelta * 0.16 - vocalRisk * 0.10 + selfFade.amount * 0.08, 0.34, 0.70),
    selfFade: selfFade
  };
}
function autoMixSelfFadeProfile(fromStructure, toStructure) {
  fromStructure = fromStructure || {};
  toStructure = toStructure || {};
  var introEnergy = isFinite(Number(toStructure.introEnergy)) ? Number(toStructure.introEnergy) : 0.45;
  var outroEnergy = isFinite(Number(fromStructure.outroEnergy)) ? Number(fromStructure.outroEnergy) : 0.42;
  var intro = clampRange((0.30 - introEnergy) / 0.22, 0, 1);
  var outro = clampRange((0.30 - outroEnergy) / 0.22, 0, 1);
  return {
    intro: intro,
    outro: outro,
    amount: Math.max(intro, outro)
  };
}
function autoMixTempoRatio(fromStep, toStep) {
  if (!fromStep || !toStep) return 1;
  var ratio = toStep / fromStep;
  return ratio >= 0.92 && ratio <= 1.08 ? clampRange(ratio, 0.94, 1.06) : 1;
}
function autoMixFeaturesForMap(map) {
  var features = map && map.autoMixFeatures || {};
  var step = Number(map && map.gridStep) || 0;
  var bpm = Number(features.bpm) || (step ? 60 / step : 0);
  while (bpm && bpm < 72) bpm *= 2;
  while (bpm && bpm > 168) bpm /= 2;
  return {
    bpm: bpm || 0,
    bpmConfidence: Number(features.bpmConfidence) || (step ? 0.58 : 0),
    key: features.key || null,
    loudness: features.loudness || null
  };
}
function autoMixTempoRatioForFeatures(fromFeatures, toFeatures, fromStep, toStep) {
  var fromBpm = Number(fromFeatures && fromFeatures.bpm) || 0;
  var toBpm = Number(toFeatures && toFeatures.bpm) || 0;
  var confidence = Math.min(Number(fromFeatures && fromFeatures.bpmConfidence) || 0, Number(toFeatures && toFeatures.bpmConfidence) || 0);
  if (fromBpm && toBpm && confidence >= 0.48) {
    var ratio = fromBpm / toBpm;
    return ratio >= 0.92 && ratio <= 1.08 ? clampRange(ratio, 0.94, 1.06) : 1;
  }
  return autoMixTempoRatio(fromStep, toStep);
}
function autoMixParseCamelot(value) {
  var match = String(value || '').match(/^(\d{1,2})([AB])$/i);
  if (!match) return null;
  return { number: Number(match[1]), lane: match[2].toUpperCase() };
}
function autoMixKeyCompatible(fromKey, toKey) {
  if (!fromKey || !toKey) return false;
  var fromConfidence = Number(fromKey.confidence) || 0;
  var toConfidence = Number(toKey.confidence) || 0;
  if (fromConfidence < 0.42 || toConfidence < 0.42) return false;
  var fromCamelot = autoMixParseCamelot(fromKey.camelot);
  var toCamelot = autoMixParseCamelot(toKey.camelot);
  if (fromCamelot && toCamelot) {
    if (fromCamelot.number === toCamelot.number) return true;
    if (fromCamelot.lane === toCamelot.lane) {
      var diff = Math.abs(fromCamelot.number - toCamelot.number);
      return diff === 1 || diff === 11;
    }
  }
  var fromTonic = Number(fromKey.tonic);
  var toTonic = Number(toKey.tonic);
  if (!isFinite(fromTonic) || !isFinite(toTonic)) return false;
  var interval = (toTonic - fromTonic + 12) % 12;
  if (String(fromKey.mode || '') === String(toKey.mode || '') && (interval === 0 || interval === 5 || interval === 7)) return true;
  return interval === 3 || interval === 9;
}
function autoMixLoudnessRms(features) {
  var loudness = features && features.loudness || null;
  var confidence = Number(loudness && loudness.confidence) || 0;
  var rms = Number(loudness && (loudness.rms || loudness.relativeRms)) || 0;
  return confidence >= 0.45 && isFinite(rms) && rms > 0 ? rms : 0;
}
function autoMixLoudnessGainForPair(fromMap, toMap) {
  var fromRms = autoMixLoudnessRms(autoMixFeaturesForMap(fromMap));
  var toRms = autoMixLoudnessRms(autoMixFeaturesForMap(toMap));
  if (!fromRms || !toRms) return 1;
  var gain = Math.sqrt(fromRms / toRms);
  return clampRange(gain, 0.78, 1.24);
}
function roundAutoMixMetric(value) {
  value = Number(value);
  return isFinite(value) ? Number(value.toFixed(3)) : null;
}
function autoMixReadLiveRms() {
  if (!analyser || !timeDomainData || !timeDomainData.length || !audio || audio.paused) return null;
  try { analyser.getByteTimeDomainData(timeDomainData); } catch (e) { return null; }
  var sum = 0;
  for (var i = 0; i < timeDomainData.length; i++) {
    var v = (timeDomainData[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / timeDomainData.length);
}
function logAutoMixProfile(fromSong, toSong, profile) {
  if (!profile) return;
  console.log('[AutoMixProfile]', {
    from: fromSong ? (fromSong.name || fromSong.title || fromSong.id || '') : '',
    to: toSong ? (toSong.name || toSong.title || toSong.id || '') : '',
    duration: roundAutoMixMetric(profile.duration),
    leadIn: roundAutoMixMetric(profile.leadIn),
    nextStart: roundAutoMixMetric(profile.nextStart),
    beatMatched: !!profile.beatMatched,
    phraseAligned: !!profile.phraseAligned,
    fromBpm: roundAutoMixMetric(profile.fromBpm),
    toBpm: roundAutoMixMetric(profile.toBpm),
    tempoRatio: roundAutoMixMetric(profile.tempoRatio),
    fromKey: profile.fromKey || null,
    toKey: profile.toKey || null,
    harmonicCompatible: !!profile.harmonicCompatible,
    loudnessGain: roundAutoMixMetric(profile.loudnessGain),
    tailTime: roundAutoMixMetric(profile.tailProfile && profile.tailProfile.time),
    tailEnergy: roundAutoMixMetric(profile.tailProfile && profile.tailProfile.energy),
    introEnergy: roundAutoMixMetric(profile.structure && profile.structure.to && profile.structure.to.introEnergy),
    outroEnergy: roundAutoMixMetric(profile.structure && profile.structure.from && profile.structure.from.outroEnergy),
    selfFade: profile.fadeShape && profile.fadeShape.selfFade,
    fadeShape: profile.fadeShape ? {
      inPower: roundAutoMixMetric(profile.fadeShape.inPower),
      outPower: roundAutoMixMetric(profile.fadeShape.outPower),
      overlapBias: roundAutoMixMetric(profile.fadeShape.overlapBias)
    } : null
  });
}
function autoMixProfileForPair(fromSong, toSong) {
  var fromMap = autoMixBeatMapForSong(fromSong);
  var toMap = autoMixBeatMapForSong(toSong);
  var fromStructure = autoMixAnalyzeStructure(fromMap);
  var toStructure = autoMixAnalyzeStructure(toMap);
  var fromStep = fromStructure.step || autoMixBeatStepForSong(fromSong);
  var toStep = toStructure.step || autoMixBeatStepForSong(toSong);
  var fromFeatures = autoMixFeaturesForMap(fromMap);
  var toFeatures = autoMixFeaturesForMap(toMap);
  var beatStep = fromStep && toStep ? (fromStep + toStep) / 2 : (fromStep || toStep || 0);
  var nextEntry = autoMixPhraseEntryForMap(toMap, toStructure);
  var tailProfile = autoMixOutgoingTailProfile(fromMap, fromStructure);
  var fadeShape = autoMixFadeShapeForPair(fromStructure, toStructure);
  var selfFade = fadeShape.selfFade || { amount: 0 };
  var phraseSpan = beatStep ? beatStep * (nextEntry.phraseAligned ? 16 : 8) : 5.6;
  var duration = beatStep ? Math.min(phraseSpan, beatStep * 10) : 5.6;
  duration = clampRange(duration + selfFade.amount * 6.0, 3.8, 12.0);
  var tempoRatio = autoMixTempoRatioForFeatures(fromFeatures, toFeatures, fromStep, toStep);
  var harmonicCompatible = autoMixKeyCompatible(fromFeatures.key, toFeatures.key);
  var loudnessGain = autoMixLoudnessGainForPair(fromMap, toMap);
  var nextStart = autoMixNextStartForProfile(nextEntry, toMap);
  return {
    duration: duration,
    leadIn: clampRange(duration + 0.25 + selfFade.amount * 1.2, 4.0, 13.6),
    tempoRatio: tempoRatio,
    fromBpm: fromFeatures.bpm || 0,
    toBpm: toFeatures.bpm || 0,
    fromKey: fromFeatures.key || null,
    toKey: toFeatures.key || null,
    harmonicCompatible: harmonicCompatible,
    loudnessGain: loudnessGain,
    nextStart: nextStart,
    beatMatched: !!(fromStep && toStep),
    phraseAligned: !!(fromStep && toStep && nextEntry.phraseAligned),
    structure: { from: fromStructure, to: toStructure },
    tailProfile: tailProfile,
    fadeShape: fadeShape,
    curve: beatStep ? 'beat' : 'energy'
  };
}
async function ensureAutoMixBeatMap(song, audioUrl, token) {
  var key = beatMapSongKey(song);
  if (!key) return null;
  if (beatMapCache[key]) return beatMapCache[key];
  try {
    var diskMap = await readBeatDiskCache(key);
    if (diskMap || token !== trackSwitchToken || beatMapCache[key]) return diskMap || beatMapCache[key] || null;
    if (!audioUrl || localBeatAnalysis.active) return null;
    var analysisToken = beatMapToken;
    while (beatMapBusy && token === trackSwitchToken && analysisToken === beatMapToken) {
      await yieldToIdle(isHiddenForBackgroundOptimization() ? 30 : 220);
    }
    if (token !== trackSwitchToken || analysisToken !== beatMapToken || beatMapCache[key]) return beatMapCache[key] || null;
    var map = await analyzeAudioBeats(audioUrl, null, analysisToken, {
      background: true,
      prefetch: true,
      autoMix: true,
      song: song
    });
    if (analysisToken !== beatMapToken || token !== trackSwitchToken || !map) return null;
    beatMapCache[key] = map;
    writeBeatDiskCache(key, map, song, 'mr');
    console.log('AutoMix 下一首节奏预分析完成:', song && song.name || key, map.visualBeatCount || 0);
    return map;
  } catch (err) {
    console.warn('[AutoMixBeatPrepare]', err && err.message ? err.message : err);
    return null;
  }
}
function resolveSongPlaybackUrl(song, qualityOverride) {
  var isQQPlayback = songProviderKey(song) === 'qq';
  var requestedQuality = normalizePlaybackQuality(qualityOverride || playbackQuality);
  if (!isQQPlayback && requestedQuality === 'jymaster' && !hasProviderSvip('netease', loginStatus)) requestedQuality = 'hires';
  if (isQQPlayback && qqPlaybackQualityCeiling && (requestedQuality === 'jymaster' || requestedQuality === 'hires' || requestedQuality === 'lossless')) {
    requestedQuality = qqPlaybackQualityCeiling;
  }
  var qualityParam = '&quality=' + encodeURIComponent(requestedQuality);
  var request = isQQPlayback
    ? apiJson('/api/qq/song/url?mid=' + encodeURIComponent(song.mid || song.songmid || song.id || '') + '&mediaMid=' + encodeURIComponent(song.mediaMid || song.media_mid || '') + qualityParam)
    : apiJson('/api/song/url?id=' + encodeURIComponent(song.id) + qualityParam);
  return request.then(function(data){
    return { data: data || {}, requestedQuality: requestedQuality, isQQPlayback: isQQPlayback };
  });
}
function prepareAutoMixNextTrack(idx, token) {
  if (idx < 0 || idx >= playQueue.length || !canAutoMixCurrentTrack()) {
    autoMixLogState('prepare-skip', {
      index: idx,
      queueLength: playQueue.length,
      currentIdx: currentIdx,
      enabled: !!autoMixState.enabled,
      transitionActive: !!autoMixState.transitionActive,
      paused: audio ? !!audio.paused : true,
      duration: audio && isFinite(audio.duration) ? roundAutoMixMetric(audio.duration) : null
    });
    return Promise.resolve(null);
  }
  if (autoMixState.prepared && autoMixState.prepared.index === idx && autoMixState.prepared.token === token) return Promise.resolve(autoMixState.prepared);
  if (autoMixState.preparing && autoMixState.preparing.index === idx && autoMixState.preparing.token === token) return autoMixState.preparing.promise;
  var fromSong = playQueue[currentIdx];
  var nextSong = hydrateCustomCover(playQueue[idx]);
  if (!isAutoMixSongCandidate(fromSong) || !isAutoMixSongCandidate(nextSong)) return Promise.resolve(null);
  playQueue[idx] = nextSong;
  autoMixLogState('prepare-start', {
    from: fromSong ? (fromSong.name || fromSong.title || fromSong.id || '') : '',
    to: nextSong ? (nextSong.name || nextSong.title || nextSong.id || '') : '',
    index: idx,
    token: token
  });
  var promise = resolveSongPlaybackUrl(nextSong).then(function(resolved){
    if (token !== trackSwitchToken || !canAutoMixCurrentTrack()) return null;
    if (!resolved.data.url || resolved.data.trial) {
      autoMixLogState('prepare-no-url', {
        index: idx,
        trial: !!(resolved.data && resolved.data.trial),
        code: resolved.data && resolved.data.code
      });
      return null;
    }
    var nextAudio = ensureAutoMixAudio();
    nextAudio.pause();
    nextAudio.volume = 0;
    var proxyAudioUrl = '/api/audio?url=' + encodeURIComponent(resolved.data.url);
    nextAudio.src = proxyAudioUrl;
    nextAudio.preload = 'auto';
    nextAudio.load();
    return ensureAutoMixBeatMap(nextSong, proxyAudioUrl, token).then(function(){
      if (token !== trackSwitchToken || !canAutoMixCurrentTrack()) return null;
      var prepared = {
        token: token,
        index: idx,
        song: nextSong,
        audio: nextAudio,
        proxyAudioUrl: nextAudio.src,
        data: resolved.data,
        requestedQuality: resolved.requestedQuality,
        isQQPlayback: resolved.isQQPlayback,
        profile: autoMixProfileForPair(fromSong, nextSong)
      };
      logAutoMixProfile(fromSong, nextSong, prepared.profile);
      autoMixState.prepared = prepared;
      return prepared;
    });
  }).catch(function(err){
    console.warn('[AutoMixPrepare]', err && err.message ? err.message : err);
    return null;
  }).finally(function(){
    if (autoMixState.preparing && autoMixState.preparing.promise === promise) autoMixState.preparing = null;
  });
  autoMixState.preparing = { index: idx, token: token, promise: promise };
  return promise;
}
function autoMixTransitionReason(remain, profile, currentTime, liveQuiet) {
  if (!profile) return '';
  var leadIn = Number(profile.leadIn) || 5.8;
  if (remain <= leadIn) return 'lead-in';
  var tail = profile.tailProfile || {};
  var tailTime = Number(tail.time);
  var tailEnergy = Number(tail.energy);
  var earlyWindow = clampRange(leadIn + 12, 12, 28);
  if (isFinite(currentTime) && isFinite(tailTime) && currentTime >= tailTime && remain <= earlyWindow) {
    if (liveQuiet && liveQuiet.quiet) return 'live-quiet-outro';
    if (!isFinite(tailEnergy) || tailEnergy <= 0.22) return 'quiet-outro';
  }
  return '';
}
function autoMixShouldStartTransition(remain, profile, currentTime, liveQuiet) {
  return !!autoMixTransitionReason(remain, profile, currentTime, liveQuiet);
}
function updateAutoMixLiveQuietTail(remain, profile, currentTime) {
  profile = profile || {};
  var leadIn = Number(profile.leadIn) || 5.8;
  var tail = profile.tailProfile || {};
  var tailTime = Number(tail.time);
  var tailEnergy = Number(tail.energy);
  var earlyWindow = clampRange(leadIn + 12, 12, 28);
  var inWindow = isFinite(currentTime) && isFinite(tailTime) && currentTime >= tailTime && remain <= earlyWindow;
  var now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  if (!autoMixState.liveQuietTail) autoMixState.liveQuietTail = { holdMs: 0, lastMs: now, lastProbeMs: 0 };
  var st = autoMixState.liveQuietTail;
  var rms = autoMixReadLiveRms();
  var threshold = clampRange((Number(energyPeak) || 0.030) * 0.24, 0.020, 0.034);
  var dt = Math.max(0, Math.min(600, now - (st.lastMs || now)));
  st.lastMs = now;
  if (inWindow && rms !== null && rms <= threshold) st.holdMs = Math.min(4000, (st.holdMs || 0) + dt);
  else st.holdMs = 0;
  var quiet = inWindow && rms !== null && st.holdMs >= 1200;
  if (inWindow && now - (st.lastProbeMs || 0) >= 2000) {
    st.lastProbeMs = now;
    console.log('[AutoMixTailProbe]', {
      remain: roundAutoMixMetric(remain),
      currentTime: roundAutoMixMetric(currentTime),
      leadIn: roundAutoMixMetric(leadIn),
      tailTime: roundAutoMixMetric(tailTime),
      tailEnergy: roundAutoMixMetric(tailEnergy),
      rms: roundAutoMixMetric(rms),
      threshold: threshold,
      hold: roundAutoMixMetric((st.holdMs || 0) / 1000),
      quiet: quiet
    });
  }
  return { quiet: quiet, rms: rms, hold: (st.holdMs || 0) / 1000, inWindow: inWindow };
}
function logAutoMixTrigger(prepared, reason, remain, currentTime, liveQuiet) {
  var profile = prepared && prepared.profile;
  console.log('[AutoMixTrigger]', {
    reason: reason,
    song: prepared && prepared.song ? (prepared.song.name || prepared.song.title || prepared.song.id || '') : '',
    remain: roundAutoMixMetric(remain),
    currentTime: roundAutoMixMetric(currentTime),
    leadIn: roundAutoMixMetric(profile && profile.leadIn),
    duration: roundAutoMixMetric(profile && profile.duration),
    tailTime: roundAutoMixMetric(profile && profile.tailProfile && profile.tailProfile.time),
    tailEnergy: roundAutoMixMetric(profile && profile.tailProfile && profile.tailProfile.energy),
    liveRms: roundAutoMixMetric(liveQuiet && liveQuiet.rms),
    liveQuietHold: roundAutoMixMetric(liveQuiet && liveQuiet.hold),
    selfFade: profile && profile.fadeShape && profile.fadeShape.selfFade
  });
}
function scheduleAutoMixForCurrentTrack(token) {
  resetAutoMixPrepared('keep-audio');
  if (!canAutoMixCurrentTrack()) return;
  var nextIdx = nextQueueIndexForAutoMix();
  if (nextIdx < 0) return;
  var armed = false;
  autoMixState.timeupdateHandler = function(){
    if (token !== trackSwitchToken || !canAutoMixCurrentTrack()) {
      resetAutoMixPrepared('keep-audio');
      return;
    }
    var duration = Number(audio.duration) || 0;
    var remain = duration - (Number(audio.currentTime) || 0);
    if (remain <= AUTO_MIX_PREANALYZE_LEAD_SEC && !autoMixState.preparing && !autoMixState.prepared) prepareAutoMixNextTrack(nextIdx, token);
    var prepared = autoMixState.prepared;
    var currentTime = Number(audio.currentTime) || 0;
    var liveQuiet = prepared ? updateAutoMixLiveQuietTail(remain, prepared.profile, currentTime) : null;
    var triggerReason = prepared ? autoMixTransitionReason(remain, prepared.profile, currentTime, liveQuiet) : '';
    if (!armed && prepared && triggerReason) {
      logAutoMixTrigger(prepared, triggerReason, remain, currentTime, liveQuiet);
      armed = startAutoMixTransition(prepared);
    }
  };
  autoMixState.timeupdateAudio = audio;
  audio.addEventListener('timeupdate', autoMixState.timeupdateHandler);
}
function mixGainForProgress(t, fadeIn, fadeShape) {
  t = clampRange(t, 0, 1);
  fadeShape = fadeShape || {};
  if (fadeIn) return Math.pow(Math.sin(t * Math.PI / 2), fadeShape.inPower || 1);
  return Math.pow(Math.cos(t * Math.PI / 2), fadeShape.outPower || 1);
}
function safeAutoMixUrlHint(url) {
  url = String(url || '');
  if (!url) return '';
  return url.length > 220 ? url.slice(0, 180) + '...' + url.slice(-32) : url;
}
function logAutoMixStartFailure(prepared, err) {
  var nextAudio = prepared && prepared.audio;
  var song = prepared && prepared.song;
  var mediaError = nextAudio && nextAudio.error ? {
    code: nextAudio.error.code,
    message: nextAudio.error.message || ''
  } : null;
  console.warn('[AutoMixStartFailure]', {
    message: err && err.message ? err.message : String(err || 'unknown'),
    name: err && err.name ? err.name : '',
    index: prepared ? prepared.index : -1,
    song: song ? {
      name: song.name || song.title || '',
      artist: song.artist || '',
      provider: songProviderKey(song),
      id: song.id || song.mid || song.songmid || ''
    } : null,
    readyState: nextAudio ? nextAudio.readyState : -1,
    networkState: nextAudio ? nextAudio.networkState : -1,
    paused: nextAudio ? nextAudio.paused : true,
    currentTime: nextAudio && isFinite(nextAudio.currentTime) ? Number(nextAudio.currentTime.toFixed(3)) : 0,
    duration: nextAudio && isFinite(nextAudio.duration) ? Number(nextAudio.duration.toFixed(3)) : 0,
    mediaError: mediaError,
    src: safeAutoMixUrlHint(nextAudio && nextAudio.currentSrc || nextAudio && nextAudio.src || prepared && prepared.proxyAudioUrl || '')
  });
}
function disconnectAutoMixTransitionOutput(media) {
  if (autoMixState.transitionOutputSource) {
    try { autoMixState.transitionOutputSource.disconnect(autoMixState.transitionOutputGain); } catch (e) {}
  }
  if (autoMixState.transitionOutputGain) {
    try { autoMixState.transitionOutputGain.disconnect(audioCtx && audioCtx.destination); } catch (e) {}
  }
  autoMixState.transitionOutputSource = null;
  autoMixState.transitionOutputGain = null;
  if (media) media._mineradioAutoMixOutputConnected = false;
}
function connectAutoMixTransitionOutput(media) {
  if (!media) return false;
  if (!audioReady) initAudio();
  if (!audioCtx) return false;
  if (autoMixState.transitionOutputGain || autoMixState.transitionOutputSource) disconnectAutoMixTransitionOutput();
  var mediaSource = ensureMediaElementSource(media);
  if (!mediaSource) return false;
  autoMixState.transitionOutputGain = audioCtx.createGain();
  autoMixState.transitionOutputGain.gain.setValueAtTime(1, audioCtx.currentTime || 0);
  autoMixState.transitionOutputSource = mediaSource;
  mediaSource.connect(autoMixState.transitionOutputGain);
  autoMixState.transitionOutputGain.connect(audioCtx.destination);
  media._mineradioAutoMixOutputConnected = true;
  return true;
}
function applyAutoMixTempoStretch(media, profile) {
  if (!media || !profile) return;
  try { media.preservesPitch = true; } catch (e) {}
  try { media.mozPreservesPitch = true; } catch (e) {}
  try { media.webkitPreservesPitch = true; } catch (e) {}
  try { media.playbackRate = profile.tempoRatio || 1; } catch (e) {}
}
function resetAutoMixTempo(media) {
  if (!media) return;
  try { media.playbackRate = 1; } catch (e) {}
}
function beginAutoMixIncomingPlayback(prepared) {
  var nextAudio = prepared && prepared.audio;
  if (!nextAudio) return Promise.resolve(false);
  try {
    nextAudio.currentTime = prepared.profile.nextStart || 0;
    nextAudio.volume = 0;
    applyAutoMixTempoStretch(nextAudio, prepared.profile);
    connectAutoMixTransitionOutput(nextAudio);
    return Promise.resolve(nextAudio.play()).then(function(){ return true; }, function(err){
      disconnectAutoMixTransitionOutput(nextAudio);
      logAutoMixStartFailure(prepared, err);
      return false;
    });
  } catch (err) {
    disconnectAutoMixTransitionOutput(nextAudio);
    logAutoMixStartFailure(prepared, err);
    return Promise.resolve(false);
  }
}
function finishAutoMixTransition(oldAudio, nextAudio, fadeSerial) {
  try {
    oldAudio.pause();
    oldAudio.removeAttribute('src');
    oldAudio.load();
  } catch (e) {}
  if (audioReady && audio === nextAudio) switchAudioAnalysisSource(nextAudio);
  disconnectAutoMixTransitionOutput(nextAudio);
  resetAutoMixTempo(oldAudio);
  resetAutoMixTempo(nextAudio);
  applyVolumeToAudio();
  autoMixState.transitionFrame = 0;
  autoMixState.transitionActive = false;
  autoMixState.scheduledAudio = null;
  autoMixState.audio = oldAudio;
  if (audio === nextAudio && fadeSerial === autoMixState.fadeSerial) scheduleAutoMixForCurrentTrack(trackSwitchToken);
}
function runAutoMixFade(prepared, oldAudio, nextAudio, fadeSerial) {
  var durationMs = Math.max(1200, Math.round((prepared.profile.duration || 5.6) * 1000));
  var profileRate = prepared && prepared.profile ? (prepared.profile.tempoRatio || 1) : 1;
  var fadeShape = prepared && prepared.profile ? prepared.profile.fadeShape : null;
  var loudnessGain = prepared && prepared.profile ? (prepared.profile.loudnessGain || 1) : 1;
  var started = performance.now();
  function tickAutoMixFade(nowMs) {
    if (fadeSerial !== autoMixState.fadeSerial) return;
    var t = clampRange((nowMs - started) / durationMs, 0, 1);
    try { oldAudio.volume = mixGainForProgress(t, false, fadeShape); } catch (e) {}
    try { nextAudio.volume = mixGainForProgress(t, true, fadeShape) * targetVolume * loudnessGain; } catch (e) {}
    try { nextAudio.playbackRate = profileRate + (1 - profileRate) * Math.pow(t, 1.35); } catch (e) {}
    if (t < 1) {
      autoMixState.transitionFrame = requestAnimationFrame(tickAutoMixFade);
      return;
    }
    finishAutoMixTransition(oldAudio, nextAudio, fadeSerial);
  }
  if (autoMixState.transitionFrame) cancelAnimationFrame(autoMixState.transitionFrame);
  autoMixState.transitionFrame = requestAnimationFrame(tickAutoMixFade);
}
function startAutoMixTransition(prepared) {
  if (!prepared || autoMixState.transitionActive || prepared.token !== trackSwitchToken) return false;
  var oldAudio = audio;
  var nextAudio = prepared.audio;
  if (!oldAudio || !nextAudio || oldAudio === nextAudio) return false;
  autoMixState.transitionActive = true;
  autoMixState.fadeSerial++;
  var fadeSerial = autoMixState.fadeSerial;
  autoMixState.scheduledAudio = nextAudio;
  autoMixLogState('transition-start', {
    index: prepared.index,
    token: prepared.token,
    trackSwitchToken: trackSwitchToken,
    oldPaused: !!oldAudio.paused,
    nextReadyState: nextAudio.readyState,
    nextNetworkState: nextAudio.networkState
  });
  beginAutoMixIncomingPlayback(prepared).then(function(startedOk){
    if (fadeSerial !== autoMixState.fadeSerial) return;
    if (!startedOk) {
      abortAutoMixTransition('incoming-play-failed', prepared);
      resetAutoMixPrepared();
      advanceToNextTrack({ auto: true });
      return;
    }
    Promise.resolve(playQueueAt(prepared.index, { autoMixIncoming: prepared, fade: false, preserveHomeState: true })).catch(function(err){
      console.warn('[AutoMixStart]', err);
      abortAutoMixTransition('playQueueAt-failed', prepared);
      resetAutoMixPrepared();
    });
    runAutoMixFade(prepared, oldAudio, nextAudio, fadeSerial);
  }).catch(function(err){
    console.warn('[AutoMixTransition]', err);
    abortAutoMixTransition('transition-exception', prepared);
    resetAutoMixPrepared();
  });
  return true;
}
