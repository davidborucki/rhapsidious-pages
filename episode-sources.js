(function (root) {
  "use strict";
  const names = { YOUTUBE: "YouTube", SPOTIFY: "Spotify" };
  function safeURL(value) {
    if (typeof value !== "string" || value.trim().length > 2048 || /[\u0000-\u001f\u007f-\u009f]/.test(value.trim())) return "";
    try { const url = new URL(value.trim()); return url.protocol === "https:" && !url.username && !url.password && !url.port ? url.href : ""; } catch (_) { return ""; }
  }
  function url(value, provider) {
    const safe = safeURL(value); if (!safe) return "";
    const u = new URL(safe);
    if (provider === "YOUTUBE") {
      if (!["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"].includes(u.hostname)) return "";
      const valid = u.hostname === "youtu.be" ? /^\/[A-Za-z0-9_-]+$/.test(u.pathname)
        : (u.pathname === "/watch" && /^[A-Za-z0-9_-]+$/.test(u.searchParams.get("v") || "")) || /^\/(live|shorts|embed)\/[A-Za-z0-9_-]+$/.test(u.pathname);
      return valid ? safe : "";
    }
    return provider === "SPOTIFY" && u.hostname === "open.spotify.com" && /^\/(intl-[A-Za-z-]+\/)?episode\/[A-Za-z0-9]+$/.test(u.pathname) ? safe : "";
  }
  function valid(value, provider) { return !String(value || "").trim() || !!url(value, provider); }
  function resolve(clip, preference) {
    const youtube = url(clip.youtubeUrl, "YOUTUBE"), spotify = url(clip.spotifyUrl, "SPOTIFY");
    return (preference === "SPOTIFY" ? spotify || youtube : youtube || spotify) || safeURL(clip.fullEpisodeFilepath) || safeURL(clip.sourceUrl);
  }
  function logo(provider) {
    const path = provider === "YOUTUBE"
      ? '<path fill="currentColor" fill-rule="evenodd" d="M6 4h12a5 5 0 0 1 5 5v6a5 5 0 0 1-5 5H6a5 5 0 0 1-5-5V9a5 5 0 0 1 5-5Zm4 4v8l6-4Z"/>'
      : '<path fill="currentColor" fill-rule="evenodd" d="M12 0a12 12 0 1 0 0 24A12 12 0 1 0 12 0Z M4.12 7.04C8.91 5.58 15.57 5.86 20.03 8.52a1.12 1.12 0 0 1-1.14 1.93C15.12 8.19 9.05 7.91 4.77 9.18a1.12 1.12 0 0 1-.65-2.14Z M5.09 11.02c4.21-1.28 9.57-.89 13.21 1.35a.94.94 0 0 1-.98 1.6c-3.11-1.92-7.89-2.3-11.68-1.15a.94.94 0 0 1-.55-1.8Z M6.01 14.78c3.91-.89 7.6-.67 10.65 1.2a.75.75 0 0 1-.78 1.28c-2.61-1.6-5.9-1.85-9.54-1.02a.75.75 0 0 1-.33-1.46Z"/>';
    return '<svg class="episode-source-logo" viewBox="0 0 24 24" aria-hidden="true">'+path+'</svg>';
  }
  const api = { names, safeURL, url, valid, resolve, logo };
  if (typeof module !== "undefined") module.exports = api;
  root.VoxxlyEpisodeSources = api;
})(typeof window === "undefined" ? globalThis : window);
