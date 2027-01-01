const { app, webContents } = require('electron');

const AD_HOSTS = ['doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'googletagservices.com',
  'adservice.google.com', 'google-analytics.com', 'adnxs.com', 'taboola.com', 'outbrain.com',
  'criteo.com', 'scorecardresearch.com', 'amazon-adsystem.com'];
const YOUTUBE_PATHS = ['/pagead/', '/api/stats/ads', '/ptracking', '/get_midroll_info'];
const matches = (host, domain) => host === domain || host.endsWith('.' + domain);

function shouldBlock({ url, resourceType }) {
  if (resourceType === 'mainFrame' || !url.startsWith('http')) return false;
  try {
    const { hostname, pathname } = new URL(url);
    if (AD_HOSTS.some(domain => matches(hostname, domain))) return true;
    if (matches(hostname, 'youtube.com')) return YOUTUBE_PATHS.some(p => pathname.startsWith(p));
    return matches(hostname, 'google.com') && pathname.startsWith('/pagead/');
  } catch {
    return false;
  }
}

function youtubeScript(enabled) {
  if (!window.aetherAds) {
    const css = `ytd-ad-slot-renderer, ytd-rich-item-renderer:has(ytd-ad-slot-renderer),
      ytd-promoted-sparkles-web-renderer, ytd-promoted-video-renderer, ytd-display-ad-renderer,
      ytd-in-feed-ad-layout-renderer, ytd-banner-promo-renderer, #masthead-ad, #player-ads,
      .ytp-ad-overlay-container, .ytp-ad-image-overlay { display: none !important; }`;
    const saved = new Map();
    let style = null;
    let timer = null;
    const restore = video => {
      const before = saved.get(video);
      if (!before) return;
      video.muted = before.muted;
      video.playbackRate = before.rate;
      saved.delete(video);
    };
    const check = () => {
      for (const player of document.querySelectorAll('#movie_player, #shorts-player')) {
        const video = player.querySelector('video');
        if (!video) continue;
        if (!player.classList.contains('ad-showing')) {
          restore(video);
          continue;
        }
        if (!saved.has(video)) saved.set(video, { muted: video.muted, rate: video.playbackRate });
        video.muted = true;
        video.playbackRate = 16;
        if (video.duration <= 180 && video.currentTime < video.duration - 0.5) video.currentTime = video.duration - 0.1;
        player.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern')?.click();
      }
    };
    window.aetherAds = on => {
      if (on && !timer) {
        style = document.createElement('style');
        style.textContent = css;
        document.documentElement.append(style);
        timer = setInterval(check, 250);
        check();
      } else if (!on && timer) {
        clearInterval(timer);
        timer = null;
        style.remove();
        [...saved.keys()].forEach(restore);
      }
    };
  }
  window.aetherAds(enabled);
}

module.exports = function setupAdBlocker(isEnabled) {
  const apply = wc => {
    if (wc.isDestroyed()) return;
    let host = '';
    try { host = new URL(wc.getURL()).hostname; } catch { return; }
    if (!matches(host, 'youtube.com')) return;
    wc.executeJavaScript(`(${youtubeScript})(${Boolean(isEnabled())})`)
      .catch(err => console.error('Ad blocker:', err.message));
  };
  app.on('web-contents-created', (e, wc) => wc.on('dom-ready', () => apply(wc)));

  return {
    attach: ses => ses.webRequest.onBeforeRequest((details, done) => {
      const cancel = Boolean(isEnabled()) && shouldBlock(details);
      if (cancel) app.emit('aether-blocked', details.webContentsId);
      done({ cancel });
    }),
    refresh: () => webContents.getAllWebContents().forEach(apply)
  };
};