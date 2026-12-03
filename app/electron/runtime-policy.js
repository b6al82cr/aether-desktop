'use strict';

// Pure policy: keep input routing independent of background sampling.
function deriveRuntimePolicy(prefs = {}, environment = {}) {
  const paused = Boolean(environment.locked || environment.suspended);
  const fullscreen = Boolean(environment.fullscreen);
  const saving = prefs.powerMode === 'saving' ||
    (prefs.powerMode !== 'balanced' && Boolean(environment.onBattery));
  const quiet = paused || prefs.quietMode === 'on' ||
    (prefs.quietMode !== 'off' && fullscreen);
  const performanceEnabled = prefs.widgetsMaster !== false && prefs.widgets?.perf !== false;
  const temperatures = prefs.perfTemperatures || {cpuTemp:true,gpuTemp:true,diskTemp:true};
  return {
    quiet, saving, paused, fullscreen,
    scanMs: paused ? 60000 : fullscreen ? 15000 : saving ? 10000 : 2500,
    notificationMs: 3000,
    wechatMs: 1000,
    attentionMs: paused || fullscreen ? 0 : saving ? 15000 : 2500,
    warmThumbnails: !paused && !fullscreen && !saving,
    perfEnabled: performanceEnabled && !paused && !fullscreen,
    perfMs: saving ? 5000 : 1000,
    temperatureMs: saving ? 30000 : 5000,
    temperaturesEnabled: Object.values(temperatures).some(value => value === true)
  };
}

module.exports = {deriveRuntimePolicy};
