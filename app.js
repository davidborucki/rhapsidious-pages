(function () {
  "use strict";

  const app = document.getElementById("app");
  const brandLink = document.getElementById("brandLink");
  const primaryNav = document.getElementById("primaryNav");
  const searchNavLink = document.getElementById("searchNavLink");
  const searchDrawer = document.getElementById("searchDrawer");
  const searchDrawerContent = document.getElementById("searchDrawerContent");
  const guestNav = document.getElementById("guestNav");
  const accountLink = document.getElementById("accountLink");
  const logoutButton = document.getElementById("logoutButton");
  const toastRegion = document.getElementById("toastRegion");

  if (!app || !brandLink || !primaryNav || !searchNavLink || !searchDrawer || !searchDrawerContent || !guestNav || !accountLink || !logoutButton || !toastRegion) {
    return;
  }

  const config = window.APP_CONFIG || {};
  const authConfig = config.auth || {};
  const uploadConfig = config.uploads || {};
  const processingConfig = config.processing || {};
  const feedConfig = config.feed || {};
  const playbackDebug = new URLSearchParams(location.search).get("playbackDebug") === "1";
  const playbackTelemetry = feedConfig.playbackTelemetry === true || playbackDebug;
  const socialConfig = config.social || {};
  const searchConfig = config.search || {};
  const profileConfig = config.profile || {};
  const clipUtils = window.CLIP_UTILS || {};
  const normalizeClip = clipUtils.normalizeClip || function (clip) {
    return clip && typeof clip === "object" ? { ...clip, thumbnailUrl: clip.thumbnailUrl || null } : clip;
  };
  const normalizeClipList = clipUtils.normalizeClipList || function (clips) {
    return Array.isArray(clips) ? clips.map(normalizeClip) : [];
  };
  const getAbsoluteThumbnailUrl = clipUtils.getAbsoluteThumbnailUrl || function () {
    return "";
  };

  const routes = {
    login: "#/login",
    signup: "#/signup",
    forgotPassword: "#/forgot-password",
    resetPassword: "#/reset-password",
    confirmEmail: "#/confirm-email",
    feed: "#/feed",
    saved: "#/saved",
    search: "#/search",
    upload: "#/upload",
    profile: "#/profile",
    settings: "#/settings",
    analytics: "#/analytics",
    inbox: "#/admin/support",
    connections: "#/connections"
  };

  const protectedRoutes = new Set([routes.feed, routes.saved, routes.search, routes.upload, routes.profile, routes.settings, routes.analytics, routes.inbox, routes.connections]);
  const accessTokenStorageKey = authConfig.accessTokenStorageKey || "voxxly_access_token";
  const refreshTokenStorageKey = authConfig.refreshTokenStorageKey || "voxxly_refresh_token";
  const deviceIdStorageKey = authConfig.deviceIdStorageKey || "voxxly_device_id";
  const recentSearchStorageKeyPrefix = "voxxly_recent_profile_searches";

  async function loadSessionUser() {
    const generation = sessionGeneration;
    const user = await requestJson(authConfig.mePath || "/auth/me");
    if (generation !== sessionGeneration) throw new Error("Session changed.");
    return { ...user, admin:false, isAdmin:false, supportChecked:false };
  }

  // Only Settings and the support inbox need this decision. Never grant on failure.
  let permissionFlight;
  async function resolveSupport() {
    const user = currentUser, generation = sessionGeneration;
    if (!user || permissionFlight?.user === user) return;
    const flight = permissionFlight = {user};
    let allowed = false;
    try { allowed = (await requestJson("/me/support-access", {retryForbidden:false})).admin === true; }
    catch (_) { /* Fail closed. */ }
    if (permissionFlight === flight) permissionFlight = null;
    if (user !== currentUser || generation !== sessionGeneration) return;
    user.admin = allowed;
    user.supportChecked = true;
    if ([routes.settings, routes.inbox].includes(getRoute())) render();
  }
  let currentUser = null;
  let verificationSentAt = 0;
  let verificationSending = false;
  let verificationRefresh = null;
  let activeRoute = null;
  let authNotice = null;
  // Remove legacy credentials before any network work. A single rotation
  // exchanges a legacy refresh token for an HttpOnly cookie on supported hosts.
  let storage;
  try { storage = window.localStorage; } catch (_) { /* Private browsing may disable storage. */ }
  const sessionKey = "voxxly.session.id";
  const cookieSessions = authConfig.cookieSessions === true;
  let sessionId = cookieSessions ? safeStorageGet(storage, sessionKey) : "";
  let accessTokenMemory = sessionId ? "" : safeStorageGet(storage, accessTokenStorageKey);
  let legacyRefresh = cookieSessions && !sessionId ? safeStorageGet(storage, refreshTokenStorageKey) : "";
  let refreshTokenMemory = "";
  safeStorageSet(storage, accessTokenStorageKey, "");
  safeStorageSet(storage, refreshTokenStorageKey, "");
  try {
    for (const name of Object.keys(storage)) {
      if (name.startsWith(recentSearchStorageKeyPrefix + "_")) storage.removeItem(name);
    }
  } catch (_) { /* Recent search results now live only in memory. */ }
  let accessDeadline = 0;
  let refreshPromise = null;
  let authGeneration = 0;
  let toastTimer = null;
  let sessionGeneration = 0;
  let pendingProtectedHash = "";
  let feedNavigationCleanup = null;
  let feedNavigationLocked = false;
  let feedTransitionGeneration = 0;
  let feedAnimationPromise = null;
  let feedTransitionCleanup = null;
  let feedAudioEnabled = true;
  let feedVolume = 1;
  const feedPlayRequests = new WeakMap();
  const playerBindings = new WeakMap();
  // Safari (including iOS browsers) scopes audible permission to a media element.
  // Keep the last authorized element as a fallback, preserving warm decoders when allowed.
  const needsStableAudio = /AppleWebKit/.test(navigator.userAgent) &&
    (!/Chrome|Chromium|Edg\//.test(navigator.userAgent) || /iPhone|iPad|iPod/.test(navigator.userAgent));
  const stableAudioVideo = needsStableAudio ? { video: null } : null;
  let feedStartupVideo = null;
  function releasePlayerBindings(video) {
    feedPlayRequests.set(video, (feedPlayRequests.get(video) || 0) + 1);
    const cleanup = playerBindings.get(video);
    if (cleanup) cleanup();
    playerBindings.delete(video);
    delete video.dataset.feedBound;
  }
  function playerEvents(video) {
    releasePlayerBindings(video);
    const cleanups = [];
    playerBindings.set(video, () => cleanups.forEach(cleanup => cleanup()));
    return (target, name, listener) => {
      target.addEventListener(name, listener);
      cleanups.push(() => target.removeEventListener(name, listener));
    };
  }
  let creatorCache = new Map();
  let creatorRequests = new Map();
  let feedPool = null;
  const drainingPlaybackQueues = new Set();
  const feedRequests = new Set();
  const playback = window.VoxxlyPlayback;
  const usePlaybackWindow = Boolean(playback && feedConfig.playbackWindow !== false);
  const nativeHls = Boolean(document.createElement("video").canPlayType("application/vnd.apple.mpegurl"));

  function playbackSource(clip) {
    const legacy = function (item) { return getSafeMediaUrl(item.streamUrl, `/iosclips/${item.id}/stream`); };
    return playback ? playback.sourceFor(clip, legacy, nativeHls) : legacy(clip);
  }

  function embeddedCreator(clip) {
    if (currentUser && String(currentUser.id) === String(clip.iosUserId)) return currentUser;
    const creator = clip.creator;
    return creator && String(creator.id) === String(clip.iosUserId) && typeof creator.username === "string" ? creator : null;
  }
  let feedWatchRecords = new Map();
  let failedThumbnailUrls = new Set();
  let clipViewerState = null;
  let settingsCleanup = null;
  let analyticsCleanup = null;
  const creatorTracking = window.VoxxlyCreatorTracking.create({ user: () => currentUser, request: requestJson });
  if (playbackTelemetry) window.voxxlyPlaybackDiagnostics = function () {
    const pool = clipViewerState && clipViewerState.pool || feedPool;
    return pool ? pool.samples.slice() : [];
  };
  if (playbackDebug) {
    // Local, opt-in diagnostics usable on a phone without a remote inspector.
    // No identifiers/URLs/tokens are sent to any analytics endpoint.
    const panel = document.createElement("details");
    panel.style.cssText = "position:fixed;z-index:1000;top:70px;left:10px;max-width:calc(100vw - 20px);max-height:55dvh;overflow:auto;background:#111;color:#fff;padding:10px;border:1px solid #777;font:12px monospace";
    const summary = document.createElement("summary");
    summary.textContent = "Playback diagnostics";
    const output = document.createElement("pre");
    output.style.cssText = "white-space:pre-wrap;margin:8px 0 0";
    panel.append(summary, output);
    document.body.appendChild(panel);
    window.setInterval(function () {
      const pool = clipViewerState && clipViewerState.pool || feedPool;
      panel.hidden = !pool;
      if (!pool || !panel.open) { output.textContent = ""; return; }
      const frame = pool.samples.filter(sample => sample.type === "first-frame").at(-1);
      const action = pool.samples.filter(sample => /^(prepare-next|neighbor-ready|prepare-cancelled)$/.test(sample.type)).at(-1);
      output.textContent = JSON.stringify({ lastFrameClipId: frame && frame.clipId, lastFrameMs: frame && Math.round(frame.activationMs), lastFrameWarm: frame && frame.warm, soundRequested: feedAudioEnabled, lastPreparation: action && { type: action.type, reason: action.reason }, ...pool.snapshot() }, null, 2);
    }, 1000);
  }

  function createFeedState(sharedClipId) {
    return {
      items: [],
      page: 0,
      loading: false,
      started: false,
      hasMore: true,
      usingFallback: false,
      fallbackAttempted: false,
      sharedClipId: sharedClipId || getHashQueryParam("clip"),
      sharedClipLoaded: false,
      activeIndex: 0,
      pendingAdvance: false,
      pendingAdvanceVelocity: 0.5,
      fetchingFromEnd: false,
      likedIds: new Set(),
      error: "",
      sessionId: randomId("soundbites"),
      queue: null,
      queueRefillRequested: false
    };
  }

  function createProfileState(userId) {
    return {
      userId: userId ? String(userId) : "",
      user: null,
      clips: [],
      reposts: [],
      repostsVersion: 0,
      postsReady: false,
      repostsReady: false,
      postsError: "",
      repostsError: "",
      counts: null,
      following: false,
      followStateKnown: false,
      followPending: false,
      blocked: false,
      blockPending: false,
      activeTab: "posts",
      loading: false,
      loaded: false,
      error: ""
    };
  }

  function createSocialState() {
    return {
      savedReady: false,
      repostedReady: false,
      savedClips: [],
      repostedClips: [],
      savedIds: new Set(),
      repostedIds: new Set(),
      pendingSaves: new Set(),
      pendingReposts: new Set(),
      loadPromise: null,
      loading: false,
      loaded: false,
      error: ""
    };
  }

  function createSearchState() {
    return {
      query: "",
      results: [],
      loading: false,
      searched: false,
      error: "",
      requestId: 0,
      recentRequestId: 0,
      recentSearches: []
    };
  }

  function createConnectionsState(userId, type) {
    return {
      userId: userId ? String(userId) : "",
      type: type === "following" ? "following" : "followers",
      owner: null,
      items: [],
      loading: false,
      loaded: false,
      error: ""
    };
  }

  let feedState = createFeedState();
  let profileState = createProfileState();
  let socialState = createSocialState();
  let searchState = createSearchState();
  let searchDebounceTimer = null;
  let searchDrawerOpen = false;
  let connectionsState = createConnectionsState();
  let uploadState = {
    items: [],
    host: "",
    guestCsv: "",
    isUploading: false,
    summary: null
  };

  class ApiError extends Error {
    constructor(message, status, payload) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.payload = payload;
    }
  }

  function safeStorageGet(storage, key) {
    try {
      return storage.getItem(key) || "";
    } catch (error) {
      return "";
    }
  }

  function safeStorageSet(storage, key, value) {
    try {
      if (value) {
        storage.setItem(key, value);
      } else {
        storage.removeItem(key);
      }
    } catch (error) {
      // In-memory auth still works when storage is unavailable.
    }
  }

  function getRecentSearchStorageKey() {
    return currentUser ? `${recentSearchStorageKeyPrefix}_${currentUser.id}` : "";
  }

  function normalizeRecentProfileSearches(payload) {
    const users = Array.isArray(payload) ? payload : payload && payload.users;
    if (!Array.isArray(users)) {
      return null;
    }
    const seenUserIds = new Set();
    return users.filter(function (user) {
      if (!user || user.id == null || typeof user.username !== "string" || !user.username) {
        return false;
      }
      const userId = String(user.id);
      if (seenUserIds.has(userId)) {
        return false;
      }
      seenUserIds.add(userId);
      return true;
    }).slice(0, 10).map(function (user) {
      return { id: user.id, username: user.username, profilePhotoUrl: user.profilePhotoUrl || "" };
    });
  }

  function setRecentProfileSearches(users) {
    searchState.recentSearches = users;
  }

  async function rememberRecentProfileSearch(user) {
    if (!user || user.id == null || !currentUser) {
      return;
    }
    const state = searchState;
    const generation = sessionGeneration;
    const viewerId = currentUser.id;
    const requestId = state.recentRequestId + 1;
    state.recentRequestId = requestId;
    const recentUser = {
      id: user.id,
      username: user.username || "Voxxly user",
      profilePhotoUrl: user.profilePhotoUrl || ""
    };
    const optimisticUsers = [recentUser].concat(state.recentSearches.filter(function (candidate) {
      return String(candidate.id) !== String(recentUser.id);
    })).slice(0, 10);
    setRecentProfileSearches(optimisticUsers);

    try {
      const payload = await requestJson(searchConfig.recentUsersPath || "/ios/users/me/recent-searches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ searchedUserId: user.id })
      });
      if (searchState !== state || state.recentRequestId !== requestId || sessionGeneration !== generation || !currentUser || String(currentUser.id) !== String(viewerId)) {
        return;
      }
      const syncedUsers = normalizeRecentProfileSearches(payload);
      if (syncedUsers) {
        setRecentProfileSearches(syncedUsers);
      }
    } catch (error) {
      // Keep the optimistic browser copy as an offline fallback. The next
      // successful drawer load will replace it with the server's account copy.
    }
  }

  function randomId(prefix) {
    const generated = window.crypto && typeof window.crypto.randomUUID === "function"
      ? window.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    return `${prefix}-${generated}`;
  }

  function getOrCreateDeviceId() {
    const existing = safeStorageGet(storage, deviceIdStorageKey);
    if (existing) {
      return existing;
    }

    const deviceId = randomId("web");
    safeStorageSet(storage, deviceIdStorageKey, deviceId);
    return deviceId;
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function getValueByPath(source, path) {
    if (!source || !path) {
      return undefined;
    }

    return String(path)
      .split(".")
      .reduce(function (value, key) {
        return value == null ? undefined : value[key];
      }, source);
  }

  function getApiUrl(path) {
    const rawPath = String(path || "");
    if (/^https?:\/\//i.test(rawPath)) {
      return rawPath;
    }

    const base = String(config.apiBaseUrl || window.location.origin).replace(/\/$/, "") + "/";
    return new URL(rawPath.replace(/^\//, ""), base).toString();
  }

  function getSafeMediaUrl(value, fallbackPath) {
    const candidate = value || fallbackPath;
    if (!candidate) {
      return "";
    }

    try {
      const url = new URL(getApiUrl(candidate));
      return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : "";
    } catch (error) {
      return "";
    }
  }

  function fillPathTemplate(template, values) {
    return Object.keys(values || {}).reduce(function (path, key) {
      return path.replaceAll(`{${key}}`, encodeURIComponent(values[key]));
    }, template);
  }

  function getAccessToken() {
    return accessTokenMemory;
  }

  function canRenew() {
    return Boolean(sessionId || refreshTokenMemory);
  }

  // Web Locks serialize rotating cookies across tabs. The binding also prevents
  // a late request from using another account's newer cookie.
  function sessionRequest(action, data) {
    const send = async () => {
      if (action === "refresh" && (data.sessionId !== sessionId || (storage && data.sessionId !== safeStorageGet(storage, sessionKey)))) throw new ApiError("Session changed.", 409, {staleAuth:true});
      if (action === "migrate" && safeStorageGet(storage, sessionKey)) throw new ApiError("Session changed.", 409, null);
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), action === "logout" ? 6000 : 17000);
      try {
        const response = await window.fetch("/session/" + action, {
          method:"POST", credentials:"same-origin", referrerPolicy:"same-origin", redirect:"error", cache:"no-store",
          keepalive:action === "logout", signal:controller.signal,
          headers:{"Content-Type":"application/json", "X-Voxxly-Session":"1"},
          body:JSON.stringify(data)
        });
        if (!response.ok) throw new ApiError("Couldn’t complete the session request.", response.status, null);
        return await response.json();
      } finally { window.clearTimeout(timer); }
    };
    return navigator.locks ? navigator.locks.request("voxxly.session", send) : send();
  }

  function storeTokens(payload) {
    if (!payload || !payload.accessToken || (cookieSessions && !payload.sessionId)) return false;
    accessTokenMemory = payload.accessToken;
    accessDeadline = Number(payload.accessExpiresInSec) > 0 ? Date.now() + 1000 * Number(payload.accessExpiresInSec) : 0;
    if (cookieSessions) {
      sessionId = payload.sessionId;
      safeStorageSet(storage, sessionKey, sessionId);
    } else {
      // Static development hosts have no server-side session bridge.
      refreshTokenMemory = payload.refreshToken || "";
    }
    return true;
  }

  function clearTokens() {
    authGeneration += 1;
    refreshPromise = null;
    accessTokenMemory = "";
    legacyRefresh = "";
    refreshTokenMemory = "";
    accessDeadline = 0;
    if (sessionId && sessionId === safeStorageGet(storage, sessionKey)) {
      safeStorageSet(storage, sessionKey, "");
    }
    sessionId = "";
  }

  async function parseResponse(response) {
    const text = await response.text();
    if (!text) {
      return null;
    }

    try {
      return JSON.parse(text);
    } catch (error) {
      return { raw: text };
    }
  }

  function getErrorMessage(payload, fallback) {
    const candidates = [
      payload && payload.message,
      payload && payload.error,
      payload && payload.detail,
      payload && payload.details,
      payload && payload.raw
    ];
    const message = candidates.find(function (value) {
      return typeof value === "string" && value.trim();
    });
    return message || fallback;
  }

  function buildAuthHeaders(headers) {
    const resolved = new window.Headers(headers || {});
    const token = getAccessToken();
    if (token) {
      const headerName = authConfig.authHeaderName || "Authorization";
      const scheme = authConfig.authScheme || "Bearer";
      resolved.set(headerName, scheme ? `${scheme} ${token}` : token);
    }
    return resolved;
  }

  async function refreshAccessToken() {
    if (refreshPromise) return refreshPromise;
    if (!canRenew()) throw new ApiError("Session ended.", 401, null);
    const generation = authGeneration;
    const pending = (async () => {
      const deviceId = getOrCreateDeviceId();
      const payload = cookieSessions
        ? await sessionRequest("refresh", {sessionId, deviceId})
        : await requestJson(authConfig.refreshPath || "/auth/refresh", {
            method:"POST", auth:false, retryAuth:false, headers:{"Content-Type":"application/json"},
            body:JSON.stringify({refreshToken:refreshTokenMemory, deviceId})
          });
      if (generation !== authGeneration) throw new ApiError("Session changed.", 409, {staleAuth:true});
      if (!storeTokens(payload)) throw new ApiError("Session ended.", 401, null);
    })();
    refreshPromise = pending;
    try { await pending; }
    finally { if (pending === refreshPromise) refreshPromise = null; }
  }

  async function requestJson(path, options) {
    const requestOptions = options || {};
    const useAuth = requestOptions.auth !== false;
    const retryAuth = requestOptions.retryAuth !== false;
    const requestAuthGeneration = authGeneration;
    const headers = useAuth ? buildAuthHeaders(requestOptions.headers) : new window.Headers(requestOptions.headers || {});

    const response = await window.fetch(getApiUrl(path), {
      method: requestOptions.method || "GET",
      headers: headers,
      credentials: requestOptions.withCredentials || authConfig.withCredentials ? "include" : "same-origin",
      body: requestOptions.body,
      signal: requestOptions.signal,
      keepalive: Boolean(requestOptions.keepalive),
      cache: requestOptions.cache || "no-store"
    });

    if (useAuth && requestAuthGeneration !== authGeneration) throw new ApiError("Session changed.", 409, {staleAuth:true});
    const shouldRetryAuth = response.status === 401 || (response.status === 403 && requestOptions.retryForbidden !== false);
    if (shouldRetryAuth && useAuth && retryAuth && canRenew()) {
      try {
        if (headers.get("Authorization") === buildAuthHeaders().get("Authorization")) await refreshAccessToken();
        if (requestAuthGeneration !== authGeneration) throw new ApiError("Session changed.", 409, {staleAuth:true});
        return requestJson(path, { ...requestOptions, retryAuth: false });
      } catch (error) {
        if (authGeneration !== requestAuthGeneration || ![401,403].includes(error.status) || getValueByPath(error, "payload.staleAuth")) {
          throw error;
        }
        if (protectedRoutes.has(getRoute())) {
          pendingProtectedHash = window.location.hash;
        }
        clearSession();
        authNotice = { type: "info", message: "Your session ended. Log in to continue." };
        if (protectedRoutes.has(getRoute())) {
          window.queueMicrotask(function () {
            navigate(routes.login);
          });
        }
        throw error;
      }
    }

    const payload = await parseResponse(response);
    if (useAuth && requestAuthGeneration !== authGeneration) throw new ApiError("Session changed.", 409, {staleAuth:true});
    if (!response.ok) {
      const error = new ApiError(
        getErrorMessage(payload, `Request failed with status ${response.status}.`),
        response.status,
        payload
      );
      const retryAfter = response.headers.get("Retry-After");
      error.retryAfterMs = retryAfter ? Math.max(0, /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now()) : 0;
      throw error;
    }
    return payload;
  }

  function renderStatus(status, id) {
    if (!status || !status.message) {
      return `<div id="${escapeHtml(id || "formStatus")}"></div>`;
    }

    const type = status.type || "info";
    const role = type === "error" ? "alert" : "status";
    return `<div id="${escapeHtml(id || "formStatus")}" class="status status-${escapeHtml(type)}" role="${role}">${escapeHtml(status.message)}</div>`;
  }

  function setStatusMessage(id, status) {
    const target = document.getElementById(id);
    if (!target) {
      return;
    }

    const type = status && status.type ? status.type : "info";
    target.className = status && status.message ? `status status-${type}` : "";
    target.setAttribute("role", type === "error" ? "alert" : "status");
    target.textContent = status && status.message ? status.message : "";
  }

  function showToast(message) {
    window.clearTimeout(toastTimer);
    toastRegion.innerHTML = `<div class="toast">${escapeHtml(message)}</div>`;
    toastTimer = window.setTimeout(function () {
      toastRegion.innerHTML = "";
    }, 3600);
  }

  function getRoute() {
    const rawHash = window.location.hash || "";
    const route = rawHash.split("?")[0];
    return Object.values(routes).includes(route) ? route : "";
  }

  function getHashQueryParam(name, rawHash) {
    const hash = String(rawHash == null ? window.location.hash : rawHash);
    const query = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
    return new URLSearchParams(query).get(name) || "";
  }

  function navigate(route) {
    if (window.location.hash !== route) {
      window.location.hash = route;
      return;
    }
    render();
  }

  function consumePostAuthRoute() {
    const destination = pendingProtectedHash || routes.feed;
    pendingProtectedHash = "";
    return destination;
  }

  function syncShell(route) {
    const isAuthRoute = [routes.login, routes.signup, routes.forgotPassword, routes.resetPassword, routes.confirmEmail].includes(route) || !route;
    const isSignedIn = Boolean(currentUser) && !isAuthRoute;
    document.documentElement.classList.toggle("auth-route", isAuthRoute);
    document.documentElement.classList.toggle("feed-route", route === routes.feed);
    document.documentElement.classList.toggle("settings-route", route === routes.settings);
    document.documentElement.classList.toggle("signed-in", isSignedIn);
    brandLink.href = isSignedIn ? routes.feed : routes.login;
    brandLink.setAttribute("aria-label", isSignedIn ? "Voxxly Soundbytes" : "Voxxly login");
    primaryNav.classList.toggle("hidden", !isSignedIn || route === routes.settings);
    guestNav.classList.add("hidden");
    accountLink.classList.toggle("hidden", !isSignedIn);
    logoutButton.classList.toggle("hidden", !isSignedIn);

    if (isSignedIn) {
      accountLink.innerHTML = avatarMarkup(currentUser, currentUser.username, "header-avatar");
      accountLink.setAttribute("aria-label", `Open @${currentUser.username || "your"} profile`);
      accountLink.setAttribute("title", `@${currentUser.username || "profile"}`);
    } else {
      accountLink.innerHTML = "";
      accountLink.removeAttribute("title");
    }

    const profileUserId = getHashQueryParam("userId");
    const isOwnProfile = route === routes.profile && (!profileUserId || (currentUser && String(profileUserId) === String(currentUser.id)));
    if (isOwnProfile) {
      accountLink.setAttribute("aria-current", "page");
    } else {
      accountLink.removeAttribute("aria-current");
    }

    primaryNav.querySelectorAll("[data-route]").forEach(function (link) {
      const linkRoute = link.getAttribute("data-route");
      if ((searchDrawerOpen && linkRoute === routes.search) || (!searchDrawerOpen && (linkRoute === route || (route === routes.analytics && linkRoute === routes.profile)))) {
        link.setAttribute("aria-current", "page");
      } else {
        link.removeAttribute("aria-current");
      }
    });
    searchNavLink.setAttribute("aria-expanded", String(searchDrawerOpen));
  }

  function focusPageHeading() {
    window.requestAnimationFrame(function () {
      const heading = app.querySelector("#loginTitle, #signupTitle, #feedTitle, #savedTitle, #searchTitle, #uploadTitle, #profileTitle, #connectionsTitle") || app.querySelector("h1");
      if (!heading) {
        return;
      }
      const focused = document.activeElement;
      if (focused && app.contains(focused) && focused.matches("input, select, textarea, button, a, [contenteditable=true]")) return;
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    });
  }

  function resetUserData() {
    if (analyticsCleanup) { analyticsCleanup(); analyticsCleanup = null; }
    const toolsDialog = document.getElementById("clipTools");
    if (toolsDialog) { toolsDialog.close(); toolsDialog.remove(); }
    feedRequests.forEach(function (controller) { controller.abort(); });
    feedRequests.clear();
    creatorRequests.forEach(function (request) { if (request.abortController) request.abortController.abort(); });
    drainingPlaybackQueues.forEach(function (queue) { queue.destroy(); });
    drainingPlaybackQueues.clear();
    if (feedState.queue) feedState.queue.destroy();
    if (feedPool) { feedPool.destroy(); feedPool = null; }
    closeClipViewer({ restoreFocus: false });
    if (settingsCleanup) { settingsCleanup(); settingsCleanup = null; }
    closeProfileEditor();
    closeVideoReport();
    sessionGeneration += 1;
    searchDrawerOpen = false;
    searchDrawer.classList.remove("is-open");
    searchDrawer.setAttribute("aria-hidden", "true");
    searchDrawer.inert = true;
    feedAudioEnabled = true;
    feedVolume = 1;
    feedState = createFeedState(getHashQueryParam("clip", pendingProtectedHash || window.location.hash));
    profileState = createProfileState();
    socialState = createSocialState();
    searchState = createSearchState();
    connectionsState = createConnectionsState();
    uploadState.controller?.abort();
    releaseUploadItems(uploadState.items);
    uploadState = {
      items: [],
      host: "",
      guestCsv: "",
      isUploading: false,
      summary: null
    };
    creatorCache = new Map();
    creatorRequests = new Map();
    feedWatchRecords = new Map();
    failedThumbnailUrls = new Set();
  }

  function clearSession() {
    try {
      creatorTracking.stop();
      creatorTracking.flush(true);
    } catch (_) { /* Analytics must never prevent local sign-out. */ }
    verificationSentAt = 0;
    verificationSending = false;
    verificationRefresh = null;
    permissionFlight = null;
    if (currentUser) safeStorageSet(storage, getRecentSearchStorageKey(), "");
    currentUser = null;
    feedStartupVideo = null;
    clearTokens();
    try { cleanupFeedObservers(false); }
    finally { resetUserData(); }
  }

  function authFooterMarkup() {
    return `<nav class="auth-legal" aria-label="Legal"><a href="./terms-of-service/" target="_blank" rel="noopener">Terms</a><a href="./privacy-policy/" target="_blank" rel="noopener">Privacy</a><a href="./support/" target="_blank" rel="noopener">Support</a></nav>`;
  }

  function passwordField(id, label, autocomplete) {
    return `<div class="field"><label for="${id}">${label}</label><div class="password-input"><input id="${id}" name="${id}" type="password" autocomplete="${autocomplete}" required /><button type="button" class="password-toggle" aria-label="Show ${label.toLowerCase()}" aria-pressed="false" data-password="${id}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button></div></div>`;
  }

  function bindPasswordToggles() {
    app.querySelectorAll("[data-password]").forEach(button => button.addEventListener("click", () => {
      const input = document.getElementById(button.dataset.password);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.setAttribute("aria-pressed", String(show));
      const label = app.querySelector(`label[for="${input.id}"]`).textContent.toLowerCase();
      button.setAttribute("aria-label", `${show ? "Hide" : "Show"} ${label}`);
    }));
  }

  function showInputProblem(input, message) {
    const hint = document.getElementById(input.id + "Hint");
    hint.textContent = message;
    hint.hidden = !message;
    input.setAttribute("aria-invalid", String(Boolean(message)));
    if (message) input.focus();
  }

  // Keep only the identifier during the trip to email recovery. Never store it in history.
  let recoveryLogin = "";

  function renderLogin() {
    const notice = authNotice;
    authNotice = null;
    app.innerHTML = `<section class="auth-page entry-page login-page" aria-labelledby="loginTitle">
      <div class="auth-content">
        <header class="auth-heading"><h1 id="loginTitle">Welcome back</h1></header>
        <form id="loginForm" class="auth-form" novalidate>
          <div class="field">
            <label for="login">Username or email</label>
            <input id="login" name="login" type="text" placeholder="you@example.com" autocomplete="username" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-describedby="loginHint" required />
            <span id="loginHint" class="entry-error" role="alert" hidden></span>
          </div>
          <div class="login-password">
            ${passwordField("password", "Password", "current-password")}
            <span id="passwordHint" class="entry-error" role="alert" hidden></span>
            <a class="auth-forgot" href="#/forgot-password">Forgot password?</a>
          </div>
          ${renderStatus(notice, "loginStatus")}
          <button id="loginSubmit" class="primary-button auth-submit" type="submit">Log in</button>
        </form>
        <p class="auth-switch">New here? <a href="#/signup">Create an account</a></p>
        ${authFooterMarkup()}
      </div>
    </section>`;
    const form = document.getElementById("loginForm");
    form.login.value = recoveryLogin;
    recoveryLogin = "";
    form.password.placeholder = "Enter your password";
    form.password.setAttribute("aria-describedby", "passwordHint");
    form.password.enterKeyHint = "go";
    form.password.spellcheck = false;
    form.password.autocapitalize = "none";
    bindPasswordToggles();
    form.login.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      if (form.login.value.trim()) form.password.focus();
      else showInputProblem(form.login, "Enter your username or email.");
    });
    form.addEventListener("input", event => {
      if (event.target.getAttribute("aria-invalid") === "true") showInputProblem(event.target, "");
      if (form.querySelector("#loginStatus[role=alert]")) setStatusMessage("loginStatus", null);
    });
    form.addEventListener("submit", handleLoginSubmit);
  }


  // Keep the draft in the live form. Only the step number goes into history.
  let restoreSignupStep = null;
  window.addEventListener("popstate", event => {
    if (getRoute() === routes.signup) restoreSignupStep?.(event.state?.signupStep === 2 ? 2 : 1);
  });

  function renderSignup() {
    const rules = window.VoxxlySignupRequirements;
    const passwordHints = rules.requirements("password", "").map(rule => `
      <li id="requirement-${rule.id}" data-state="untouched">
        <span class="rule-icon" aria-hidden="true"></span>
        <span>${escapeHtml(rule.text)}${rule.symbols ? '<span class="signup-symbols"> ' + escapeHtml(rule.symbols) + '</span>' : ""}<span class="sr-only requirement-status">. Not checked</span></span>
      </li>`).join("");
    app.innerHTML = `<section class="auth-page entry-page signup-page" aria-labelledby="signupTitle"><div class="auth-content">
      <header class="auth-heading">
        <div class="signup-progress">
          <span id="signupStepLabel">Step 1 of 2</span><span class="signup-track" aria-hidden="true"><i></i><i></i></span>
        </div>
        <div class="signup-heading">
          <h1 id="signupTitle" aria-describedby="signupStepLabel">Create account</h1>
          <button id="signupBack" type="button" aria-label="Back to account details" hidden>← Back</button>
        </div>
      </header>
      <form id="signupForm" class="auth-form" novalidate>
        <div id="signupAccount" class="auth-fields">
          <div class="field">
            <label for="signupUsername">Username</label>
            <div class="signup-input signup-handle">
              <span aria-hidden="true">@</span>
              <input id="signupUsername" name="username" placeholder="username" autocomplete="username" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-describedby="usernameHint" required />
            </div>
            <span class="signup-hint" id="usernameHint">${rules.usernameHint}</span>
          </div>
          <div class="field">
            <label for="signupEmail">Email</label>
            <div class="signup-input">
              <input id="signupEmail" name="email" type="email" placeholder="you@example.com" autocomplete="email" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-describedby="emailHint" required />
            </div>
            <span class="signup-hint" id="emailHint" hidden></span>
          </div>
          <div class="password-group">
            ${passwordField("signupPassword", "Password", "new-password")}
            <ul id="passwordHints" class="signup-hint">${passwordHints}</ul>
          </div>
        </div>
        <div id="signupAbout" class="auth-fields" hidden>
          <div class="field">
            <label for="signupDob">Date of birth</label>
            <div class="signup-date is-empty">
              <input id="signupDob" name="dob" type="date" autocomplete="bday" max="${new Date().toISOString().slice(0,10)}" aria-describedby="dobHint" required />
              <span aria-hidden="true">Choose date</span>
            </div>
            <span class="signup-hint" id="dobHint">You must be at least 13 to create an account.</span>
          </div>
          <div class="field">
            <label for="signupGender">Gender <span class="optional">(optional)</span></label>
            <select id="signupGender" name="gender">
              <option value="">Prefer not to say</option><option value="FEMALE">Female</option><option value="MALE">Male</option>
            </select>
          </div>
          <div class="signup-disclosure">
            <h2>How uploads are processed</h2>
            <p id="processingInfo">Voxxly automatically sends audio and transcripts from your uploads, including any personal information in them, to OpenAI for transcription and topic labels.</p>
          </div>
          <div>
            <label class="checkbox-field auth-agreement">
              <input name="agreement" type="checkbox" aria-describedby="processingInfo agreementHint" required />
              <span>I allow this processing, agree to the <a href="./terms-of-service/" target="_blank" rel="noopener">Terms</a> and acknowledge the <a href="./privacy-policy/" target="_blank" rel="noopener">Privacy Policy</a>. I’m 13 or older and have a parent’s permission if I’m a minor.</span>
            </label>
            <span class="signup-hint" id="agreementHint" hidden></span>
          </div>
        </div>
        ${renderStatus(null, "signupStatus")}
        <button id="signupSubmit" class="primary-button auth-submit" type="submit">Continue</button>
      </form>
      <p class="auth-switch">Already have an account? <a href="#/login">Log in</a></p>
      ${authFooterMarkup()}
    </div></section>`;
    const form = document.getElementById("signupForm");
    const submit = document.getElementById("signupSubmit");
    const back = document.getElementById("signupBack");
    const page = form.closest(".signup-page");
    const fields = { username: form.username, email: form.email, password: form.signupPassword, dob: form.dob, agreement: form.agreement };
    fields.password.placeholder = "Choose a password";
    fields.password.setAttribute("aria-describedby", "passwordHints");
    const checked = new Set();
    for (const [name,next] of [["username","email"],["email","password"]]) {
      fields[name].addEventListener("keydown", event => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        checked.add(name);
        if (validate(name)) fields[next].focus();
      });
    }

    function validate(field) {
      const input = fields[field];
      const value = field === "agreement" ? input.checked : input.value;
      const results = rules.requirements(field, value);
      const issue = results.find(rule => !rule.meets);
      const invalid = Boolean(issue && (checked.has(field) || issue.overLimit));
      input.setAttribute("aria-invalid", String(invalid));
      if (field === "dob") input.parentElement.classList.toggle("is-empty", !value);
      if (field === "password") {
        for (const rule of results) {
          const item = document.getElementById("requirement-" + rule.id);
          const state = rules.state(checked.has(field) || rule.overLimit, rule.meets);
          if (item.dataset.state !== state) {
            item.dataset.state = state;
            item.querySelector(".requirement-status").textContent = ". " + rules.statusText(state);
          }
        }
      } else {
        const hint = document.getElementById(field + "Hint");
        const normal = field === "username" ? rules.usernameHint : field === "dob" ? "You must be at least 13 to create an account." : "";
        const message = invalid ? issue.text : normal;
        if (hint.textContent !== message) hint.textContent = message;
        hint.hidden = !message;
        hint.classList.toggle("is-error", invalid);
        input.parentElement.classList.toggle("is-valid", !issue);
      }
      return !issue;
    }

    for (const [field,input] of Object.entries(fields)) {
      input.addEventListener("input", () => {
        if (field === "dob" && input.value) checked.add(field);
        validate(field);
        if (document.getElementById("signupStatus").textContent) setStatusMessage("signupStatus", null);
      });
      input.addEventListener("blur", () => {
        if (input.value && field !== "agreement") { checked.add(field); validate(field); }
      });
    }
    bindPasswordToggles();
    function setStep(step) {
      form.dataset.step = String(step);
      page.classList.toggle("signup-final", step === 2);
      document.getElementById("signupAccount").hidden = step !== 1;
      document.getElementById("signupAbout").hidden = step !== 2;
      back.hidden = step !== 2;
      document.getElementById("signupStepLabel").textContent = `Step ${step} of 2`;
      document.getElementById("signupTitle").textContent = step === 1 ? "Create account" : "About you";
      submit.textContent = step === 1 ? "Continue" : "Create account";
      if (fields.password.type === "text") form.querySelector("[data-password]").click();
      setStatusMessage("signupStatus", null);
      document.activeElement?.blur();
      window.scrollTo({top:0, behavior:"instant"});
      focusPageHeading();
    }
    if (history.state?.signupStep === 2) history.replaceState(null, "");
    restoreSignupStep = step => {
      if (form.isConnected && !submit.disabled && form.dataset.step !== String(step)) setStep(step);
    };
    back.addEventListener("click", () => {
      if (submit.disabled) return;
      if (history.state?.signupStep === 2) history.back();
      else setStep(1);
    });
    form.dataset.step = "1";
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const account = ["username", "email", "password"];
      const firstStep = form.dataset.step === "1";
      for (const field of firstStep ? account : [...account, "dob", "agreement"]) {
        checked.add(field);
        if (validate(field)) continue;
        if (!firstStep && account.includes(field)) setStep(1);
        fields[field].focus();
        return;
      }
      if (firstStep) {
        if (history.state?.signupStep !== 2) history.pushState({signupStep:2}, "");
        setStep(2);
        return;
      }

      const email = fields.email.value.trim(), password = fields.password.value;
      const registration = {
        username: fields.username.value, email, password, dob: fields.dob.value,
        termsVersion:"2026-11-25", privacyVersion:"2026-11-25",
        aiProcessingConsent:fields.agreement.checked, aiConsentVersion:"2026-11-25"
      };
      if (form.gender.value && rules.valid("gender",form.gender.value)) registration.gender = form.gender.value;
      const setBusy = busy => {
        for (const control of form.elements) control.disabled = busy;
        back.disabled = busy;
        submit.textContent = busy ? "Creating…" : "Create account";
      };
      setBusy(true);
      beginFeedAudioGesture();
      setStatusMessage("signupStatus", null);
      try {
        await requestJson(authConfig.registerPath || "/ios/users", {
          method:"POST", auth:false, headers:{"Content-Type":"application/json"}, body:JSON.stringify(registration)
        });
      } catch (error) {
        if (!form.isConnected) return;
        setBusy(false);
        if (error.status === 409) {
          if (history.state?.signupStep === 2) history.back();
          setStep(1);
          setStatusMessage("signupStatus", {type:"error", message:"That username or email is already in use."});
        } else {
          const message = error.status === 429 ? "Too many attempts. Try again later." : "Couldn’t create your account. Check your details and try again.";
          setStatusMessage("signupStatus", {type:"error",message});
        }
        return;
      }
      if (!form.isConnected) return;
      fields.password.value = "";
      try {
        await loginWithCredentials(email,password);
        showToast("Welcome to Voxxly.");
        navigate(consumePostAuthRoute());
      } catch (error) {
        if (!form.isConnected || error.payload?.staleAuth) return;
        clearSession();
        authNotice = {type:"success", message:"Your account was created. Log in to continue."};
        navigate(routes.login);
      }
    });
  }


  function renderForgotPassword(prefill = true) {
    app.innerHTML = `<section class="auth-page entry-page recovery-page" aria-labelledby="forgotTitle"><div class="auth-content">
      <a class="auth-back" href="#/login">← Log in</a>
      <header class="auth-heading"><h1 id="forgotTitle">Forgot password?</h1><p>We’ll email you a reset link.</p></header>
      <form id="forgotForm" class="auth-form" novalidate>
        <div class="field"><label for="resetEmail">Email</label><input id="resetEmail" type="email" name="email" placeholder="you@example.com" aria-describedby="resetEmailHint" enterkeyhint="send" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="254" required /><span id="resetEmailHint" class="entry-error" role="alert" hidden></span></div>
        ${renderStatus(null, "forgotStatus")}
        <button class="primary-button auth-submit" type="submit">Send reset link</button>
      </form>
      ${authFooterMarkup()}
    </div></section>`;
    const form = document.getElementById("forgotForm");
    const validEmail = value => window.VoxxlySignupRequirements.valid("email", value);
    if (prefill && validEmail(recoveryLogin)) form.email.value = recoveryLogin;
    form.email.addEventListener("input", () => {
      if (form.email.getAttribute("aria-invalid") === "true") showInputProblem(form.email, "");
      if (form.querySelector("#forgotStatus[role=alert]")) setStatusMessage("forgotStatus", null);
    });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const button = form.querySelector("button[type=submit]");
      if (button.disabled) return;
      if (!validEmail(form.email.value)) return showInputProblem(form.email, "Enter an email like name@example.com.");
      const email = form.email.value.trim();
      form.email.readOnly = true;
      button.disabled = true; button.textContent = "Sending…";
      setStatusMessage("forgotStatus", null);
      try {
        await requestJson("/auth/password/forgot", { method: "POST", auth: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
        if (!form.isConnected) return;
        app.innerHTML = `<section class="auth-page entry-page recovery-page" aria-labelledby="forgotTitle"><div class="auth-content"><div class="auth-result-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/></svg></div><header class="auth-heading"><h1 id="forgotTitle">Check your inbox.</h1><p>If there’s an account for <bdi id="sentEmail"></bdi>, we’ll send a reset link.</p></header><a class="primary-button auth-submit" href="#/login">Back to log in</a><p class="auth-switch"><a href="#/forgot-password" id="tryResetAgain">Try another email</a></p>${authFooterMarkup()}</div></section>`;
        if (!recoveryLogin || validEmail(recoveryLogin)) recoveryLogin = email;
        document.getElementById("sentEmail").textContent = email;
        document.getElementById("tryResetAgain").addEventListener("click", event => {
          event.preventDefault();
          renderForgotPassword(false);
          document.getElementById("resetEmail").focus();
        });
        focusPageHeading();
      } catch (error) {
        if (!form.isConnected) return;
        setStatusMessage("forgotStatus", { type: "error", message: error.status === 429 ? "Too many attempts. Try again later." : "Couldn’t send the link. Try again shortly." });
        form.email.readOnly = false;
        button.disabled = false; button.textContent = "Send reset link";
      }
    });
  }

  let passwordResetSecret = "";
  function verificationPrompt() {
    return `<div class="email-verification"><p>Confirm your email to upload.</p><button class="secondary-button" type="button" data-send-verification ${verificationSending ? "disabled" : ""}>${verificationSending ? "Sending…" : verificationSentAt ? "Resend link" : "Send link"}</button></div>`;
  }

  function bindVerificationPrompt() {
    const button = app.querySelector("[data-send-verification]");
    if (!button) return;
    button.addEventListener("click", async () => {
      if (verificationSending) return;
      if (verificationSentAt && Date.now() - verificationSentAt < 60000) {
        showToast("Check your email. You can resend in a minute."); return;
      }
      const generation = sessionGeneration;
      verificationSending = true; button.disabled = true; button.textContent = "Sending…";
      try {
        await requestJson("/me/email-verification", { method: "POST" });
        if (generation !== sessionGeneration || !currentUser) return;
        verificationSentAt = Date.now(); showToast("Confirmation link sent");
        await refreshEmailConfirmation();
      } catch (error) {
        if (generation !== sessionGeneration || !currentUser) return;
        showToast(error.status === 429 ? "Wait a minute before resending." : "Couldn’t send email. Try again.");
      } finally {
        if (generation === sessionGeneration) {
          verificationSending = false;
          const activeButton = app.querySelector("[data-send-verification]");
          if (activeButton) { activeButton.disabled = false; activeButton.textContent = verificationSentAt ? "Resend link" : "Send link"; }
        }
      }
    });
  }

  async function refreshEmailConfirmation() {
    if (!currentUser || currentUser.emailConfirmed === true) return;
    if (verificationRefresh) return verificationRefresh;
    const userId = currentUser.id, generation = sessionGeneration;
    const pending = (async () => {
      try {
        const me = await requestJson(authConfig.mePath || "/auth/me");
        if (!currentUser || generation !== sessionGeneration || String(currentUser.id) !== String(userId)) return;
        if (me.emailConfirmed === true) {
          currentUser.emailConfirmed = true;
          if (getRoute() === routes.profile) renderProfile();
          if (getRoute() === routes.upload) renderUpload();
        }
      } catch (_) { /* Keep the prompt available while offline. */ }
    })();
    verificationRefresh = pending;
    try { await pending; } finally { if (verificationRefresh === pending) verificationRefresh = null; }
  }

  function renderConfirmEmail() {
    const secret = getHashQueryParam("token");
    const valid = /^[A-Za-z0-9_-]{43}$/.test(secret || "");
    app.innerHTML = `<section class="auth-page" aria-labelledby="confirmEmailTitle"><div class="auth-content"><header class="auth-heading"><h1 id="confirmEmailTitle">${valid ? "Confirm your email." : "Get a new link."}</h1>${valid ? "" : "<p>Request another link from your profile.</p>"}</header>${valid ? '<button id="confirmEmailButton" class="primary-button auth-submit" type="button">Confirm email</button>' : `<a class="primary-button auth-submit" href="${currentUser ? routes.profile : routes.login}">${currentUser ? "Go to profile" : "Log in"}</a>`}${renderStatus(null, "confirmEmailStatus")}${authFooterMarkup()}</div></section>`;
    focusPageHeading();
    const button = document.getElementById("confirmEmailButton");
    if (!button) return;
    const content = app.querySelector(".auth-content");
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      button.disabled = true; button.textContent = "Confirming…";
      setStatusMessage("confirmEmailStatus", null);
      try {
        await requestJson("/auth/email/confirm", { method: "POST", auth: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: secret }) });
        await refreshEmailConfirmation();
        if (!content.isConnected) return;
        window.history.replaceState(null, "", window.location.pathname + window.location.search + routes.confirmEmail);
        content.innerHTML = `<header class="auth-heading"><h1 id="confirmEmailTitle">Email confirmed.</h1></header><a class="primary-button auth-submit" href="${currentUser ? routes.upload : routes.login}">${currentUser ? "Continue" : "Log in"}</a>${authFooterMarkup()}`;
        focusPageHeading();
      } catch (error) {
        if (!content.isConnected) return;
        if (error.status === 400) {
          content.innerHTML = `<header class="auth-heading"><h1 id="confirmEmailTitle">Get a new link.</h1><p>This link has expired or was already used.</p></header><a class="primary-button auth-submit" href="${currentUser ? routes.profile : routes.login}">${currentUser ? "Go to profile" : "Log in"}</a>${authFooterMarkup()}`;
          window.history.replaceState(null, "", window.location.pathname + window.location.search + routes.confirmEmail);
        } else {
          setStatusMessage("confirmEmailStatus", { type: "error", message: error.status === 429 ? "Too many attempts. Try again later." : "Couldn’t confirm. Try again." });
          button.disabled = false; button.textContent = "Confirm email";
        }
      }
    });
  }

  async function renderResetPassword() {
    const incomingToken = getHashQueryParam("token");
    if (incomingToken) {
      passwordResetSecret = incomingToken;
      // The fragment never goes to the server; retain it until completion so reloads work.
    }
    const secret = passwordResetSecret;
    app.innerHTML = `<section class="auth-page" aria-labelledby="resetTitle"><div class="auth-content"><header class="auth-heading"><h1 id="resetTitle">A fresh start.</h1><p id="resetLoading" role="status">Checking your link…</p></header></div></section>`;
    const content = app.querySelector(".auth-content");
    const invalid = () => {
      if (!content.isConnected) return;
      content.innerHTML = `<header class="auth-heading"><h1 id="resetTitle">Let’s try a new link.</h1><p>This link has expired or was already used.</p></header><a class="primary-button auth-submit" href="#/forgot-password">Get a reset link</a><p class="auth-switch"><a href="#/login">Back to log in</a></p>${authFooterMarkup()}`;
      passwordResetSecret = "";
      window.history.replaceState(null, "", window.location.pathname + window.location.search + routes.resetPassword);
      focusPageHeading();
    };
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) { invalid(); return; }
    try {
      await requestJson("/auth/password/validate", { method: "POST", auth: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: secret }) });
    } catch (error) {
      if (!content.isConnected) return;
      if (error.status === 400) { invalid(); return; }
      content.innerHTML = `<header class="auth-heading"><h1 id="resetTitle">Try again shortly.</h1><p>We couldn’t check your link.</p></header><button class="primary-button auth-submit" id="retryReset" type="button">Try again</button>${authFooterMarkup()}`;
      document.getElementById("retryReset").addEventListener("click", renderResetPassword); focusPageHeading(); return;
    }
    if (!content.isConnected) return;
    content.innerHTML = `<header class="auth-heading"><h1 id="resetTitle">A fresh start.</h1><p>Choose your new password.</p></header><form id="resetForm" class="auth-form" novalidate>${passwordField("newPassword", "New password", "new-password")}${passwordField("confirmPassword", "Confirm password", "new-password")}<span class="auth-hint">Use 8–72 characters and at least one special character: ! . _ - $ &amp; #</span>${renderStatus(null, "resetStatus")}<button class="primary-button auth-submit" type="submit">Save password</button></form>${authFooterMarkup()}`;
    bindPasswordToggles(); focusPageHeading();
    const form = document.getElementById("resetForm");
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const button = form.querySelector("button[type=submit]");
      if (button.disabled) return;
      const password = form.newPassword.value;
      if (!window.VoxxlySignupRequirements.valid("password", password)) { setStatusMessage("resetStatus", { type: "error", message: "Use 8–72 characters and at least one special character: ! . _ - $ & #" }); form.newPassword.focus(); return; }
      if (password !== form.confirmPassword.value) { setStatusMessage("resetStatus", { type: "error", message: "Passwords don’t match." }); form.confirmPassword.focus(); return; }
      button.disabled = true; button.textContent = "Saving…"; setStatusMessage("resetStatus", null);
      try {
        await requestJson("/auth/password/reset", { method: "POST", auth: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: secret, password }) });
        passwordResetSecret = ""; clearSession();
        if (!form.isConnected) return;
        window.history.replaceState(null, "", window.location.pathname + window.location.search + routes.resetPassword);
        syncShell(routes.resetPassword);
        content.innerHTML = `<div class="auth-result-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m5 12 4 4L19 6"/></svg></div><header class="auth-heading"><h1 id="resetTitle">You’re all set.</h1><p>Log in with your new password.</p></header><a class="primary-button auth-submit" href="#/login">Log in</a>${authFooterMarkup()}`;
        focusPageHeading();
      } catch (error) {
        if (!form.isConnected) return;
        if (error.status === 400) { invalid(); return; }
        setStatusMessage("resetStatus", { type: "error", message: error.status === 429 ? "Too many attempts. Try again later." : "Couldn’t save your password. Try again." });
        button.disabled = false; button.textContent = "Save password";
      }
    });
  }

  async function loginWithCredentials(login, password) {
    const generation = ++authGeneration;
    const data = {login, password, deviceId:getOrCreateDeviceId()};
    const stale = () => new ApiError("Session changed.", 409, {staleAuth:true});
    try {
      const payload = cookieSessions ? await sessionRequest("login", data) :
        await requestJson(authConfig.loginPath || "/auth/login", {
          method:"POST", auth:false, headers:{"Content-Type":"application/json"}, body:JSON.stringify(data)
        });
      if (authGeneration !== generation) throw stale();
      if (!storeTokens(payload)) {
        throw new ApiError("Login succeeded, but no access token was returned.", 500, payload);
      }
      const user = await loadSessionUser();
      if (authGeneration !== generation) throw stale();
      currentUser = user;
    } catch (error) {
      // A late failure must not sign out a newer login.
      if (authGeneration !== generation) throw stale();
      throw error;
    }
    resetUserData();
    uploadState.host = currentUser.username || "";
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const submitButton = form.querySelector("#loginSubmit");
    if (submitButton.disabled) return;
    const login = form.login.value.trim();
    const password = form.password.value;
    if (!login) return showInputProblem(form.login, "Enter your username or email.");
    if (!password) return showInputProblem(form.password, "Enter your password.");

    if (form.password.type === "text") form.querySelector("[data-password]").click();
    const setBusy = busy => {
      for (const control of form.elements) control.disabled = busy;
      submitButton.textContent = busy ? "Logging in…" : "Log in";
    };
    setBusy(true);
    beginFeedAudioGesture();
    setStatusMessage("loginStatus", null);

    try {
      await loginWithCredentials(login, password);
      navigate(consumePostAuthRoute());
    } catch (error) {
      if (error.payload?.staleAuth) return;
      clearSession();
      if (!form.isConnected) return;
      const message = error.status === 401 ? "Incorrect username or password." :
        error.status === 429 ? "Too many attempts. Try again later." :
        error.name === "AbortError" || error instanceof TypeError || !navigator.onLine
          ? "Check your connection and try again." : "Couldn’t log in right now. Try again shortly.";
      setStatusMessage("loginStatus", { type:"error", message });
    } finally {
      if (form.isConnected && !currentUser) setBusy(false);
    }
  }


  function initialsFor(value) {
    const parts = String(value || "V")
      .replace(/^@/, "")
      .split(/[\s._-]+/)
      .filter(Boolean);
    return parts.slice(0, 2).map(function (part) { return part.charAt(0).toUpperCase(); }).join("") || "V";
  }

  function avatarMarkup(user, fallbackName, extraClass) {
    const photoUrl = getSafeMediaUrl(user && user.profilePhotoUrl);
    return `
      <span class="avatar ${escapeHtml(extraClass || "")}" aria-hidden="true">
        ${photoUrl ? `<img src="${escapeHtml(photoUrl)}" alt="" />` : escapeHtml(initialsFor((user && user.username) || fallbackName))}
      </span>
    `;
  }

  function formatCount(value) {
    const number = Number(value || 0);
    return new Intl.NumberFormat(undefined, { notation: number >= 1000 ? "compact" : "standard" }).format(number);
  }

  function pluralize(count, singular, plural) {
    return `${count} ${count === 1 ? singular : (plural || `${singular}s`)}`;
  }

  function getProfileRoute(userId, tab) {
    const params = new URLSearchParams();
    if (userId) {
      params.set("userId", String(userId));
    }
    if (tab === "reposts") {
      params.set("tab", "reposts");
    }
    const query = params.toString();
    return `${routes.profile}${query ? `?${query}` : ""}`;
  }

  function renderSocialButton(kind, clipId) {
    const isSave = kind === "save";
    const active = isSave ? socialState.savedIds.has(String(clipId)) : socialState.repostedIds.has(String(clipId));
    const actionPending = isSave ? socialState.pendingSaves.has(String(clipId)) : socialState.pendingReposts.has(String(clipId));
    const statePending = !(isSave ? socialState.savedReady : socialState.repostedReady) && !socialState.error;
    const pending = actionPending || statePending;
    const label = isSave ? (active ? "Saved" : "Save") : (active ? "Reposted" : "Repost");
    const dataName = isSave ? "save-clip" : "repost-clip";
    const iconName = isSave ? "bookmark" : "repeat-2";
    return `<button class="social-action${active ? " is-active" : ""}" type="button" data-${dataName}="${escapeHtml(clipId)}" aria-label="${label} clip" aria-pressed="${active}" ${statePending ? 'aria-busy="true"' : ""} ${pending ? "disabled" : ""}><span class="feed-action-icon feed-action-icon-${iconName}" aria-hidden="true"></span><span data-social-label>${label}</span></button>`;
  }

  function clipModalOpen() { return document.getElementById("videoReport") || document.getElementById("clipTools") || document.getElementById("repostDetails"); }

  function openClipTools(clipId, trigger, keyboardTriggered = false) {
    const clip = findKnownClip(clipId) || (clipViewerState && clipViewerState.clips.find(item => String(item.id) === String(clipId)));
    if (!clip || !currentUser || String(clip.iosUserId) !== String(currentUser.id) || clipModalOpen()) return;
    const generation = sessionGeneration;
    const video = document.querySelector("[data-clip-viewer-video]") || app.querySelector(".soundbite-card.is-active [data-feed-video]");
    const resume = video && !video.paused;
    if (video) video.pause();
    const dialog = document.createElement("dialog");
    dialog.id = "clipTools"; dialog.className = "clip-tools"; dialog.setAttribute("aria-labelledby", "clipToolsTitle");
    document.body.appendChild(dialog);
    let busy = false;
    const valid = () => dialog.isConnected && generation === sessionGeneration;
    function dismiss(restorePlayback = true) {
      if (busy) return;
      dialog.close(); dialog.remove();
      if (trigger.isConnected) {
        if (keyboardTriggered) trigger.focus({ preventScroll: true });
        else trigger.blur();
      }
      if (restorePlayback && resume && video.isConnected && generation === sessionGeneration && !document.hidden) video.play().catch(() => {});
    }
    const icons = {
      delete: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
      edit: '<path d="m14 4 6 6M3 21l5-1L21 7l-6-6L2 14z"/>',
      analytics: '<path d="M4 3v17h17M8 15v-4m5 4V6m5 9V9"/>'
    };
    function menu() {
      dialog.innerHTML = `<h2 id="clipToolsTitle" tabindex="-1">Your clip</h2>${[["delete","Delete"],["edit","Edit"],["analytics","View analytics"]].map(([key,label]) => `<button class="clip-tool-choice" type="button" data-action="${key}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[key]}</svg>${label}</button>`).join("")}<button class="secondary-button tool-cancel" type="button">Cancel</button>`;
      dialog.querySelector(".tool-cancel").onclick = () => dismiss();
      dialog.querySelectorAll("[data-action]").forEach(button => button.onclick = () => {
        if (button.dataset.action === "analytics") { dismiss(false); navigate(`#/analytics?clipId=${encodeURIComponent(clipId)}`); }
        else form(button.dataset.action);
      });
    }
    function refreshClipCollections(deleted, title) {
      for (const list of [feedState.items, profileState.clips, profileState.reposts, socialState.savedClips, socialState.repostedClips]) {
        for (let i = list.length - 1; i >= 0; i--) if (String(list[i].id) === String(clipId)) {
          if (deleted) list.splice(i, 1); else list[i].name = title;
        }
      }
      if (deleted) { socialState.savedIds.delete(String(clipId)); socialState.repostedIds.delete(String(clipId)); feedState.likedIds.delete(String(clipId)); }
      if (clipViewerState) {
        const state = clipViewerState;
        if (deleted) state.clips = state.clips.filter(item => String(item.id) !== String(clipId));
        else state.clips.forEach(item => { if (String(item.id) === String(clipId)) item.name = title; });
        if (!state.clips.length) closeClipViewer();
        else { state.index = Math.min(state.index, state.clips.length - 1); updateClipViewer(); }
      }
      if (getRoute() === routes.profile) renderProfile();
      else if (getRoute() === routes.saved) renderSaved();
      else if (getRoute() === routes.feed) {
        feedState.activeIndex = Math.min(feedState.activeIndex, Math.max(0, feedState.items.length - 1));
        cleanupFeedObservers(false); renderFeed();
      }
    }
    function form(action) {
      const deleting = action === "delete";
      dialog.innerHTML = `<h2 id="clipToolsTitle" tabindex="-1">${deleting ? "Delete this clip?" : "Edit clip"}</h2><form>${deleting ? '<p>It will be removed from your profile and feeds.</p>' : `<div class="field"><label for="clipTitle">Title</label><input id="clipTitle" name="title" value="${escapeHtml(clip.name || "")}" maxlength="200" required></div>`}<p class="tool-error" role="alert" hidden></p><div class="actions"><button class="secondary-button" type="button">Cancel</button><button class="${deleting ? "danger-button" : "primary-button"}" type="submit">${deleting ? "Delete" : "Save"}</button></div></form>`;
      dialog.querySelector('[type="button"]').onclick = () => dismiss();
      (dialog.querySelector("input") || dialog.querySelector("h2")).focus();
      dialog.querySelector("form").onsubmit = async event => {
        event.preventDefault(); if (busy || !valid()) return;
        const title = deleting ? "" : dialog.querySelector("input").value.trim();
        if (!deleting && !title) { dialog.querySelector("input").focus(); return; }
        busy = true; dialog.querySelectorAll("button, input").forEach(el => el.disabled = true);
        try {
          await requestJson(`/me/clips/${encodeURIComponent(clipId)}`, { method: deleting ? "DELETE" : "PATCH", headers: { "Content-Type": "application/json" }, body: deleting ? undefined : JSON.stringify({ title }), retryForbidden: false });
          if (!valid()) return;
          busy = false; dismiss(false); refreshClipCollections(deleting, title); showToast(deleting ? "Clip deleted" : "Clip updated");
        } catch (error) {
          if (!valid()) return;
          const message = dialog.querySelector(".tool-error"); message.hidden = false; message.textContent = deleting ? "Couldn’t delete. Try again." : "Couldn’t save. Try again.";
        } finally { busy = false; if (valid()) dialog.querySelectorAll("button, input").forEach(el => el.disabled = false); }
      };
    }
    dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
    dialog.addEventListener("keydown", event => event.stopPropagation());
    dialog.addEventListener("click", event => { if (event.target === dialog && event.clientX && (event.clientX < dialog.getBoundingClientRect().left || event.clientX > dialog.getBoundingClientRect().right || event.clientY < dialog.getBoundingClientRect().top || event.clientY > dialog.getBoundingClientRect().bottom)) dismiss(); });
    menu(); dialog.showModal(); dialog.querySelector("h2").focus();
  }

  function renderReportButton(clipId) {
    return `<button class="social-action video-report-action" type="button" data-report-clip="${escapeHtml(clipId)}" aria-label="Report video" title="Report video"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V3m0 1c5-4 9 4 14 0v10c-5 4-9-4-14 0"/></svg><span>Report</span></button>`;
  }

  function closeVideoReport() {
    const dialog = document.getElementById("videoReport");
    if (dialog) { dialog.close(); dialog.remove(); }
  }

  function openVideoReport(clipId, trigger, keyboardTriggered = false) {
    openReport({ type: "video", id: clipId }, trigger, keyboardTriggered);
  }

  function openReport(target, trigger, keyboardTriggered = false) {
    const isAccount = target.type === "account";
    if (isAccount && (!currentUser || String(target.id) === String(currentUser.id))) return;
    const reasons = isAccount
      ? [["HARASSMENT_OR_ABUSE", "Harassment or abuse"], ["IMPERSONATION", "Impersonation"], ["INAPPROPRIATE_PROFILE", "Inappropriate profile"], ["SPAM", "Spam"], ["OTHER", "Other"]]
      : [["COPYRIGHT", "Copyright"], ["MATURE_OR_INAPPROPRIATE", "Inappropriate content"], ["INCORRECT_CREATOR_OR_SOURCE", "Wrong creator or source"], ["HATE_OR_HARASSMENT", "Hate or harassment"], ["SPAM_OR_MISLEADING", "Spam or misleading"], ["OTHER", "Other"]];
    if (!currentUser || document.getElementById("videoReport")) return;
    const generation = sessionGeneration;
    const dialog = document.createElement("dialog");
    dialog.id = "videoReport";
    dialog.className = "profile-editor video-report";
    dialog.setAttribute("aria-labelledby", "videoReportTitle");
    dialog.innerHTML = `
      <h2 id="videoReportTitle" tabindex="-1" autofocus>Report ${isAccount ? "account" : "video"}</h2>
      <form class="stack">
        <div class="field">
          <label for="reportReason">Reason</label>
          <select id="reportReason" required>
            <option value="" disabled selected>Select a reason</option>
            ${reasons.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label for="reportDetails">Details (optional)</label>
          <textarea id="reportDetails" rows="3" maxlength="2000"></textarea>
        </div>
        <p class="status-error" data-report-error role="alert" hidden></p>
        <div class="actions">
          <button class="secondary-button" type="button" data-report-cancel>Cancel</button>
          <button class="primary-button" type="submit" disabled>Submit</button>
        </div>
      </form>
      ${isAccount ? '<button class="profile-block-action" type="button" data-report-block>Block account</button>' : ""}`;
    document.body.appendChild(dialog);
    const reason = dialog.querySelector("select");
    const details = dialog.querySelector("textarea");
    const submit = dialog.querySelector('[type="submit"]');
    const error = dialog.querySelector("[data-report-error]");
    let busy = false;
    const active = () => dialog.isConnected && generation === sessionGeneration && currentUser;
    const dismiss = () => {
      closeVideoReport();
      if (trigger && trigger.isConnected) {
        if (keyboardTriggered) trigger.focus({ preventScroll: true });
        else trigger.blur();
      }
    };
    dialog.querySelector("[data-report-cancel]").addEventListener("click", dismiss);
    const block = dialog.querySelector("[data-report-block]");
    if (block) block.addEventListener("click", () => {
      if (busy || !active() || String(profileState.userId) !== String(target.id)) return;
      dismiss();
      handleBlockToggle();
    });
    dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
    // Keep viewer/feed keyboard shortcuts out of the modal, including Escape.
    dialog.addEventListener("keydown", event => event.stopPropagation());
    reason.addEventListener("change", () => { submit.disabled = busy || !reason.value; });
    dialog.querySelector("form").addEventListener("submit", async event => {
      event.preventDefault();
      if (busy || !reason.value || !active()) return;
      busy = true;
      submit.disabled = reason.disabled = details.disabled = true;
      submit.textContent = "Submitting…";
      error.hidden = true;
      try {
        await requestJson(`/${isAccount ? "users" : "clips"}/${encodeURIComponent(target.id)}/reports`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: reason.value, details: details.value.trim() || null })
        });
        if (!active()) return;
        dismiss();
        showToast("Report sent");
      } catch (failure) {
        if (!active()) return;
        if (failure.status === 409) {
          dismiss();
          showToast("Already reported");
          return;
        }
        error.textContent = failure.status === 404 ? (isAccount ? "Account unavailable." : "Video unavailable.") :
          failure.status === 429 ? "Too many reports. Try again later." : "Couldn’t send report. Try again.";
        error.hidden = false;
      } finally {
        busy = false;
        if (active()) {
          reason.disabled = details.disabled = false;
          submit.disabled = !reason.value;
          submit.textContent = "Submit";
        }
      }
    });
    dialog.showModal();
  }

  function renderLikeButton(clipId) {
    const active = feedState.likedIds.has(String(clipId));
    const label = active ? "Liked" : "Like";
    return `<button class="social-action${active ? " is-active" : ""}" type="button" data-like-clip="${escapeHtml(clipId)}" aria-label="${label} clip" aria-pressed="${active}"><span class="feed-action-icon feed-action-icon-heart" aria-hidden="true"></span><span data-like-label>${label}</span></button>`;
  }

  function renderClipActionRail(item, creator, creatorName, allowsOwnerActions = false) {
    const creatorRoute = getProfileRoute(item.iosUserId);
    const episodeUrl = window.VoxxlyEpisodeSources.resolve(item, currentUser && currentUser.preferredSource);
    return `
        <aside class="feed-action-rail" aria-label="Soundbite actions">
          ${episodeUrl
            ? `<a class="social-action feed-watch-action" data-full-episode="${escapeHtml(item.id)}" href="${escapeHtml(episodeUrl)}" target="_blank" rel="noreferrer" aria-label="Watch the full episode for ${escapeHtml(item.name || "this soundbite")}"><img class="feed-watch-icon" src="./assets/popcorn.svg" alt="" aria-hidden="true"><span>Watch</span></a>`
            : ""}
          <a class="feed-avatar-link" href="${escapeHtml(creatorRoute)}" aria-label="View @${escapeHtml(creatorName)} profile">
            ${avatarMarkup(creator, creatorName, "feed-creator-avatar")}
          </a>
          ${renderLikeButton(item.id)}
          ${renderSocialButton("save", item.id)}
          ${renderSocialButton("repost", item.id)}
          ${currentUser && String(item.iosUserId) === String(currentUser.id) ? (allowsOwnerActions ? `<button class="social-action video-report-action" type="button" data-more-clip="${escapeHtml(item.id)}" aria-label="More clip options" aria-haspopup="dialog"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg><span>More</span></button>` : "") : renderReportButton(item.id)}
        </aside>`;
  }

  function renderRepostAttribution(item) {
    const names = Array.isArray(item.repostedByUsernames) ? item.repostedByUsernames.filter(name => typeof name === "string" && name.trim()) : [];
    if (!names.length) return "";
    const label = names.length === 1 ? `${names[0]} reposted` : `${names[0]} and ${names.length - 1} more reposted`;
    return `<button type="button" class="repost-attribution" data-repost-attribution="${escapeHtml(item.id)}" aria-haspopup="dialog">${escapeHtml(label)}</button>`;
  }

  async function openRepostAttribution(clipId, trigger, keyboardTriggered = false) {
    document.getElementById("repostDetails")?.close();
    const clip = findKnownClip(clipId);
    if (!clip) return;
    const names = [...new Set((clip.repostedByUsernames || []).filter(name => typeof name === "string" && name.trim()))].slice(0, 5);
    const generation = sessionGeneration;
    const dialog = document.createElement("dialog");
    dialog.id = "repostDetails";
    dialog.className = "repost-details";
    dialog.setAttribute("aria-label", "Reposted by");
    dialog.innerHTML = '<p role="status">Loading…</p>';
    document.body.appendChild(dialog);
    const close = () => dialog.close();
    dialog.addEventListener("click", event => {
      if (event.target === dialog) {
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
      }
      if (event.target.closest("a")) close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove(); window.removeEventListener("hashchange", close);
      if (trigger.isConnected) {
        if (keyboardTriggered) trigger.focus({ preventScroll: true });
        else trigger.blur();
      }
    }, { once: true });
    window.addEventListener("hashchange", close);
    dialog.showModal();
    try {
      const users = [];
      for (const name of names) {
        if (!dialog.open || generation !== sessionGeneration) return;
        const url = new URL(getApiUrl(searchConfig.usersPath || "/ios/users/search"));
        url.searchParams.set("q", name);
        const matches = await requestJson(url.toString());
        const user = Array.isArray(matches) && matches.find(user => user && user.id != null && typeof user.username === "string" && user.username.toLowerCase() === name.toLowerCase());
        if (user) users.push(user);
      }
      if (!dialog.open || generation !== sessionGeneration) { close(); return; }
      dialog.innerHTML = users.length ? users.map(user => `<div class="repost-detail-row"><a href="${escapeHtml(getProfileRoute(user.id))}" aria-label="View ${escapeHtml(user.username)} profile">${avatarMarkup(user, user.username, "repost-detail-avatar")}</a><div><a href="${escapeHtml(getProfileRoute(user.id))}"><strong>${escapeHtml(user.username)}</strong></a><span>reposted this soundbyte</span></div></div>`).join("") : '<p>Profile unavailable</p>';
    } catch (_) {
      if (dialog.open) dialog.innerHTML = '<p>Couldn’t load profile.</p>';
    }
  }

  function renderFeedItem(item, deferred) {
    const creator = embeddedCreator(item) || creatorCache.get(String(item.iosUserId)) || null;
    const creatorName = (creator && creator.username) || item.creatorName || "Voxxly creator";
    const streamUrl = playbackSource(item);
    const posterUrl = getAbsoluteThumbnailUrl(item.thumbnailUrl);
    const creatorRoute = getProfileRoute(item.iosUserId);

    return `
      <article class="soundbite-card" data-feed-card data-clip-id="${escapeHtml(item.id)}" aria-labelledby="clipTitle-${escapeHtml(item.id)}">
        ${posterUrl
          ? `<img class="feed-ambient-glow" src="${escapeHtml(posterUrl)}" alt="" aria-hidden="true" decoding="async">`
          : ""}
        <div class="soundbite-media">
          <video
            class="soundbite-video"
            data-feed-video
            data-clip-title="${escapeHtml(item.name || "soundbite")}"
            playsinline
            loop
            tabindex="0"
            role="button"
            preload="${deferred ? "none" : "metadata"}"
            ${deferred ? "" : `src="${escapeHtml(streamUrl)}"`}
            ${posterUrl ? `poster="${escapeHtml(posterUrl)}"` : ""}
            aria-label="Play ${escapeHtml(item.name || "soundbite")}">
          </video>
          <span class="feed-play-indicator" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="m6.5 5 11 7-11 7V5Z"></path></svg>
          </span>
          ${renderVideoVolumeControl(item.name)}
          <button class="feed-audio-prompt hidden" type="button" data-feed-audio-prompt>Tap for sound</button>
          ${item.isMature || item.mature
            ? `<div class="soundbite-labels"><span class="badge badge-warning">Mature${item.minimumAge ? ` · ${escapeHtml(item.minimumAge)}+` : ""}</span></div>`
            : ""}
          <div class="feed-video-copy">
            ${renderRepostAttribution(item)}
            <a class="feed-overlay-creator" href="${escapeHtml(creatorRoute)}" aria-label="View @${escapeHtml(creatorName)} profile">@${escapeHtml(creatorName)}</a>
            <h2 id="clipTitle-${escapeHtml(item.id)}" class="feed-overlay-title">${escapeHtml(item.name || "Untitled soundbite")}</h2>
          </div>
        </div>
        ${renderClipActionRail(item, creator, creatorName)}
      </article>
    `;
  }

  function renderFeed(options) {
    const renderOptions = options || {};
    // Social/metadata publication must not detach or reload the active player.
    if (usePlaybackWindow && feedPool && document.getElementById("feedList") && feedState.items.length) {
      if (!feedNavigationLocked) syncFeedWindow(feedState.activeIndex, feedPool.scheduler.direction);
      updateFeedFooter();
      return;
    }
    cleanupFeedObservers(Boolean(renderOptions.reportWatch), true);
    const hasItems = feedState.items.length > 0;
    const needsInitialLoad = !feedState.started && !feedState.error;

    let content = "";
    if (hasItems) {
      feedState.activeIndex = Math.max(0, Math.min(feedState.activeIndex, feedState.items.length - 1));
      content = `<div id="feedList" class="feed-list${feedState.fetchingFromEnd ? " is-fetching-more" : ""}">${usePlaybackWindow ? "" : `<div class="feed-slide" data-feed-slide>${renderFeedItem(feedState.items[feedState.activeIndex])}</div>`}</div>`;
    } else if (feedState.loading || needsInitialLoad) {
      content = `<div class="skeleton skeleton-card" role="status" aria-label="Loading your recommended Soundbites"></div>`;
    } else if (feedState.error) {
      content = `
        <section class="panel error-state">
          <div class="stack-tight">
            <h2>We couldn’t load your mix.</h2>
            <p class="muted">${escapeHtml(feedState.error)}</p>
            <div class="actions" style="justify-content:center"><button id="retryFeed" class="primary-button" type="button">Try again</button></div>
          </div>
        </section>
      `;
    } else {
      content = `
        <section class="panel empty-state">
          <div class="stack-tight">
            <h2>No Soundbites yet</h2>
            <p class="muted">Your recommendation queue is caught up. Refresh it in a moment.</p>
          </div>
        </section>
      `;
    }

    app.innerHTML = `
      <section class="feed-page" aria-labelledby="feedTitle">
        <h1 id="feedTitle" class="sr-only">Soundbytes</h1>
        ${content}
        ${hasItems ? `<div id="feedEndLoader" class="feed-end-loader${feedState.fetchingFromEnd ? " is-visible" : ""}" role="status" aria-live="polite" aria-hidden="${feedState.fetchingFromEnd ? "false" : "true"}"><span class="feed-end-spinner" aria-hidden="true"></span><span>Fetching more soundbytes</span></div>` : ""}
        ${hasItems ? `<div id="feedInlineStatus" class="${feedState.error ? "status status-error" : "hidden"}" role="alert" style="margin-top:18px">${escapeHtml(feedState.error)}</div>` : ""}
      </section>
    `;

    const retryButton = document.getElementById("retryFeed");
    if (retryButton) {
      retryButton.addEventListener("click", function () {
        feedState.error = "";
        loadMoreFeed();
      });
    }
    if (hasItems && usePlaybackWindow) {
      const entry = syncFeedWindow(feedState.activeIndex, 1);
      activateFeedCard(entry.wrapper.querySelector("[data-feed-card]"));
    } else {
      if (hasItems) adoptFeedStartupVideo(app);
      bindFeedItemActions();
      bindFeedPlayers();
    }
    bindFeedNavigation();

    if (!socialState.loaded && !socialState.loading && !socialState.error) {
      window.queueMicrotask(loadSocialCollections);
    }

    if (needsInitialLoad) {
      window.queueMicrotask(loadMoreFeed);
    }
  }

  function syncFeedWindow(index, direction) {
    if (!feedPool) {
      feedPool = new playback.NativePool({
        source: playbackSource,
        stableVideo: stableAudioVideo,
        releaseVideo: releasePlayerBindings,
        speculativeNative: feedConfig.speculativeNative === true,
        prepareNextClip: feedConfig.prepareNextClip === true,
        prepareWindow: feedConfig.prepareWindow === true,
        telemetry: playbackTelemetry,
        onExpired: function () {
          if (feedState.queue && getRoute() === routes.feed) loadQueueFeed({ reconnect: true });
        },
        create: function (clip) {
          const slide = document.createElement("div");
          slide.className = "feed-slide";
          slide.setAttribute("data-feed-slide", "");
          slide.innerHTML = renderFeedItem(clip, true);
          adoptFeedStartupVideo(slide);
          return slide;
        }
      });
    }
    const previousActive = feedPool.active;
    if (previousActive && previousActive.clip !== feedState.items[index]) {
      // Capture the old clip before Safari reuses its media element/source.
      creatorTracking.stop();
      stopWatching(String(previousActive.clip.id), true);
    }
    const entry = feedPool.reconcile(feedState.items, index, direction);
    const list = document.getElementById("feedList");
    const pool = feedPool;
    const generation = sessionGeneration;
    pool.scheduler.ordered.forEach(function (item) {
      if (item.wrapper.parentNode !== list) list.appendChild(item.wrapper);
      const summary = embeddedCreator(item.clip);
      if (summary) creatorCache.set(String(summary.id), summary);
      if (!summary && item.clip.iosUserId) loadCreator(item.clip.iosUserId).then(function (creator) {
        if (!creator || feedPool !== pool || generation !== sessionGeneration || !pool.scheduler.entries.has(item.key)) return;
        const name = creator.username || item.clip.creatorName || "Voxxly creator";
        const link = item.wrapper.querySelector(".feed-overlay-creator");
        const avatar = item.wrapper.querySelector(".feed-avatar-link");
        link.textContent = "@" + name;
        link.setAttribute("aria-label", `View @${name} profile`);
        avatar.setAttribute("aria-label", `View @${name} profile`);
        avatar.innerHTML = avatarMarkup(creator, name, "feed-creator-avatar");
      });
    });
    bindFeedItemActions();
    bindFeedPlayers(null, false);
    if (previousActive && !feedPool.active && entry) activateFeedCard(entry.wrapper.querySelector("[data-feed-card]"));
    return entry;
  }

  function bindFeedItemActions(root = app) {
    root.querySelectorAll("[data-repost-attribution]").forEach(button => {
      if (button.dataset.actionBound === "true") return;
      button.dataset.actionBound = "true";
      button.addEventListener("click", event => { event.stopPropagation(); openRepostAttribution(button.dataset.repostAttribution, button, event.detail === 0); });
    });
    root.querySelectorAll("[data-more-clip]").forEach(button => {
      if (button.dataset.actionBound === "true") return;
      button.dataset.actionBound = "true";
      button.addEventListener("click", event => openClipTools(button.dataset.moreClip, button, event.detail === 0));
    });
    root.querySelectorAll("[data-report-clip]").forEach(function (button) {
      if (button.dataset.actionBound === "true") return;
      button.dataset.actionBound = "true";
      button.addEventListener("click", function (event) { openVideoReport(button.dataset.reportClip, button, event.detail === 0); });
    });
    root.querySelectorAll("[data-like-clip]").forEach(function (button) {
      if (button.dataset.actionBound === "true") {
        return;
      }
      button.dataset.actionBound = "true";
      button.addEventListener("click", handleLikeToggle);
    });
    root.querySelectorAll("[data-save-clip]").forEach(function (button) {
      if (button.dataset.actionBound === "true") {
        return;
      }
      button.dataset.actionBound = "true";
      button.addEventListener("click", function (event) {
        handleSocialToggle(event, "save");
      });
    });
    root.querySelectorAll("[data-repost-clip]").forEach(function (button) {
      if (button.dataset.actionBound === "true") {
        return;
      }
      button.dataset.actionBound = "true";
      button.addEventListener("click", function (event) {
        handleSocialToggle(event, "repost");
      });
    });
    root.querySelectorAll("[data-full-episode]").forEach(function (link) {
      if (link.dataset.actionBound === "true") {
        return;
      }
      link.dataset.actionBound = "true";
      link.addEventListener("click", function (event) {
        const clipId = event.currentTarget.getAttribute("data-full-episode");
        creatorTracking.episode(clipId);
        const record = getWatchRecord(clipId);
        reportInteraction(clipId, record.watchedSec, { hasClickedToFullEpisode: true });
      });
    });
  }

  function handleLikeToggle(event) {
    const button = event.currentTarget;
    const clipId = String(button.getAttribute("data-like-clip") || "");
    if (!currentUser || !clipId) {
      return;
    }

    const wasLiked = feedState.likedIds.has(clipId);
    if (wasLiked) {
      feedState.likedIds.delete(clipId);
    } else {
      feedState.likedIds.add(clipId);
      const record = getWatchRecord(clipId);
      reportInteraction(clipId, record.watchedSec, { hasLiked: true });
    }

    document.querySelectorAll(`[data-like-clip="${clipId}"]`).forEach(function (control) {
      control.classList.toggle("is-active", !wasLiked);
      control.setAttribute("aria-pressed", String(!wasLiked));
      control.setAttribute("aria-label", `${wasLiked ? "Like" : "Liked"} clip`);
      const label = control.querySelector("[data-like-label]");
      if (label) label.textContent = wasLiked ? "Like" : "Liked";
    });
  }

  function updateSocialActionButtons(clipId) {
    const selector = clipId
      ? `[data-save-clip="${String(clipId)}"], [data-repost-clip="${String(clipId)}"]`
      : "[data-save-clip], [data-repost-clip]";
    document.querySelectorAll(selector).forEach(function (button) {
      const isSave = button.hasAttribute("data-save-clip");
      const id = String(button.getAttribute(isSave ? "data-save-clip" : "data-repost-clip"));
      const active = isSave ? socialState.savedIds.has(id) : socialState.repostedIds.has(id);
      const actionPending = isSave ? socialState.pendingSaves.has(id) : socialState.pendingReposts.has(id);
      const statePending = !(isSave ? socialState.savedReady : socialState.repostedReady) && !socialState.error;
      const pending = actionPending || statePending;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
      button.disabled = pending;
      if (statePending) {
        button.setAttribute("aria-busy", "true");
      } else {
        button.removeAttribute("aria-busy");
      }
      const label = button.querySelector("[data-social-label]");
      if (label) {
        const nextLabel = isSave ? (active ? "Saved" : "Save") : (active ? "Reposted" : "Repost");
        label.textContent = nextLabel;
        button.setAttribute("aria-label", `${nextLabel} clip`);
      }
    });
  }

  function findKnownClip(clipId) {
    const id = String(clipId);
    return feedState.items.concat(socialState.savedClips, socialState.repostedClips, profileState.clips, profileState.reposts, clipViewerState ? clipViewerState.clips : []).find(function (clip) {
      return clip && String(clip.id) === id;
    }) || null;
  }

  function loadSocialCollections() {
    if (!currentUser || socialState.loaded) {
      return Promise.resolve();
    }
    if (socialState.loading) {
      return socialState.loadPromise || Promise.resolve();
    }

    const state = socialState;
    const generation = sessionGeneration;
    const userId = currentUser.id;
    const isCurrentRequest = function () {
      return socialState === state && sessionGeneration === generation && currentUser && String(currentUser.id) === String(userId);
    };
    state.loading = true;
    state.error = "";
    updateSocialActionButtons();
    if (getRoute() === routes.saved) {
      renderSaved();
    }
    const savedPath = fillPathTemplate(socialConfig.savedListPathTemplate || "/ios/users/{userId}/saved-clips", { userId: userId });
    const repostedPath = fillPathTemplate(socialConfig.repostedListPathTemplate || "/ios/users/{userId}/reposted-clips", { userId: userId });
    const task = (async function () {
      try {
        async function readCollection(kind, path) {
          if (state[kind + "Ready"]) return;
          try {
            const clips = await requestJson(path);
            if (!isCurrentRequest()) return;
            if (!Array.isArray(clips)) throw new Error("Unable to load this collection.");
            const items = normalizeClipList(clips);
            for (const clip of items) {
              const creator = embeddedCreator(clip);
              if (creator) creatorCache.set(String(creator.id), creator);
            }
            state[kind + "Clips"] = items;
            state[kind + "Ids"] = new Set(items.map(clip => String(clip.id)));
            state[kind + "Ready"] = true;
            updateSocialActionButtons();
            if (kind === "saved" && getRoute() === routes.saved) renderSaved();
          } catch (error) {
            if (isCurrentRequest()) state.error = error.message || "Unable to load this collection.";
          }
        }
        await Promise.all([readCollection("saved", savedPath), readCollection("reposted", repostedPath)]);
        state.loaded = state.savedReady && state.repostedReady;
      } finally {
        state.loading = false;
        if (state.loadPromise === task) {
          state.loadPromise = null;
        }
        if (!isCurrentRequest()) {
          return;
        }
        updateSocialActionButtons();
        if (getRoute() === routes.saved && !state.savedReady) {
          renderSaved();
        }
      }
    })();
    state.loadPromise = task;
    return task;
  }

  async function handleSocialToggle(event, kind) {
    const button = event.currentTarget;
    const isSave = kind === "save";
    const clipId = String(button.getAttribute(isSave ? "data-save-clip" : "data-repost-clip"));
    if (!currentUser || !clipId) {
      return;
    }

    const ready = isSave ? "savedReady" : "repostedReady";
    const neededStateSync = !socialState[ready];
    if (neededStateSync) {
      await loadSocialCollections();
    }
    if (!currentUser || !socialState[ready]) {
      showToast(socialState.error || "Your social actions are unavailable right now.");
      return;
    }
    if (neededStateSync) {
      showToast("Save and repost status updated. Choose your action again.");
      return;
    }

    const state = socialState;
    const generation = sessionGeneration;
    const userId = currentUser.id;
    const activeSet = isSave ? state.savedIds : state.repostedIds;
    const pendingSet = isSave ? state.pendingSaves : state.pendingReposts;
    if (pendingSet.has(clipId)) {
      return;
    }
    const wasActive = activeSet.has(clipId);
    pendingSet.add(clipId);
    if (wasActive) {
      activeSet.delete(clipId);
    } else {
      activeSet.add(clipId);
    }
    updateSocialActionButtons(clipId);

    try {
      const path = isSave ? (socialConfig.savedPath || "/ios/saved-clips") : (socialConfig.repostedPath || "/ios/reposted-clips");
      await requestJson(path, {
        method: wasActive ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ iosUserId: Number(userId), iosClipId: Number(clipId) })
      });
      if (socialState !== state || sessionGeneration !== generation || !currentUser || String(currentUser.id) !== String(userId)) {
        return;
      }

      const collection = isSave ? state.savedClips : state.repostedClips;
      if (wasActive) {
        const filtered = collection.filter(function (clip) { return String(clip.id) !== clipId; });
        if (isSave) {
          state.savedClips = filtered;
        } else {
          state.repostedClips = filtered;
        }
      } else {
        const clip = findKnownClip(clipId);
        if (clip && !collection.some(function (candidate) { return String(candidate.id) === clipId; })) {
          collection.unshift(clip);
        }
        const record = getWatchRecord(clipId);
        reportInteraction(clipId, record.watchedSec, isSave ? { hasSavedClip: true } : { hasRepostedClip: true });
      }

      if (!isSave && profileState.userId === String(userId)) {
        profileState.reposts = state.repostedClips.slice();
        profileState.repostsVersion += 1;
      }
    } catch (error) {
      if (wasActive) {
        activeSet.add(clipId);
      } else {
        activeSet.delete(clipId);
      }
      showToast(error.message || `Unable to ${isSave ? "save" : "repost"} this clip.`);
    } finally {
      if (socialState === state) {
        pendingSet.delete(clipId);
        updateSocialActionButtons(clipId);
        if (getRoute() === routes.saved && !state.savedReady) {
          renderSaved();
        } else if (getRoute() === routes.profile && profileState.userId === String(userId)) {
          renderProfile();
        }
      }
    }
  }

  function updateFeedFooter() {
    const status = document.getElementById("feedInlineStatus");
    if (status) {
      status.textContent = feedState.error || "";
      status.className = feedState.error ? "status status-error" : "hidden";
    }
  }

  function setFeedEndLoading(isLoading) {
    feedState.fetchingFromEnd = Boolean(isLoading);
    const feedList = document.getElementById("feedList");
    const loader = document.getElementById("feedEndLoader");
    if (feedList) {
      feedList.classList.toggle("is-fetching-more", feedState.fetchingFromEnd);
    }
    if (loader) {
      loader.classList.toggle("is-visible", feedState.fetchingFromEnd);
      loader.setAttribute("aria-hidden", String(!feedState.fetchingFromEnd));
    }
  }

  async function loadCreator(userId) {
    const cacheKey = String(userId);
    const cache = creatorCache;
    const generation = sessionGeneration;
    const viewerId = currentUser && currentUser.id;
    const isCurrentRequest = function () {
      return creatorCache === cache && sessionGeneration === generation && currentUser && String(currentUser.id) === String(viewerId);
    };
    if (creatorCache.has(cacheKey)) {
      return creatorCache.get(cacheKey);
    }
    const requests = creatorRequests;
    if (requests.has(cacheKey)) return requests.get(cacheKey);
    const controller = new AbortController();
    const pending = (async function () { try {
      const path = fillPathTemplate(profileConfig.userPathTemplate || "/ios/users/{userId}", { userId: userId });
      const creator = await requestJson(path, { signal: controller.signal });
      if (isCurrentRequest()) {
        cache.set(cacheKey, creator || null);
      }
      return creator;
    } catch (error) {
      if (isCurrentRequest() && !controller.signal.aborted) {
        cache.set(cacheKey, null);
      }
      return null;
    } finally { if (requests.get(cacheKey) === pending) requests.delete(cacheKey); } })();
    requests.set(cacheKey, pending);
    pending.abortController = controller;
    return pending;
  }

  async function loadMoreFeed(options) {
    if (usePlaybackWindow && feedConfig.queueV2 === true && window.VoxxlyPlaybackQueue && !feedState.sharedClipId) return loadQueueFeed(options);
    const loadOptions = options || {};
    const restartFromEnd = Boolean(loadOptions.restartFromEnd);
    const fromEnd = Boolean(loadOptions.fromEnd || restartFromEnd);
    if (feedState.loading || (!feedState.hasMore && !restartFromEnd) || !currentUser) {
      return;
    }

    const state = feedState;
    const generation = sessionGeneration;
    const userId = currentUser.id;
    const controller = new AbortController();
    feedRequests.add(controller);
    let hadItems = state.items.length > 0;
    let sharedItems = [];
    const lastClip = fromEnd && hadItems
      ? state.items[state.activeIndex] || state.items[state.items.length - 1]
      : null;
    let advancedToNewItem = -1;
    let advanceVelocity = state.pendingAdvanceVelocity;
    const isCurrentRequest = function () {
      return !controller.signal.aborted && feedState === state && sessionGeneration === generation && currentUser && String(currentUser.id) === String(userId);
    };
    if (restartFromEnd) {
      state.sessionId = randomId("soundbites");
      state.page = 0;
      state.hasMore = true;
      state.usingFallback = false;
      state.fallbackAttempted = false;
    }
    state.loading = true;
    state.started = true;
    state.error = "";
    if (getRoute() === routes.feed) {
      if (hadItems) {
        updateFeedFooter();
      } else {
        renderFeed();
      }
    }

    const batchSize = Math.max(1, Number(feedConfig.batchSize) || 10);
    const url = new URL(getApiUrl(feedConfig.path || "/iosclips/feed"));
    url.searchParams.set("userId", userId);
    url.searchParams.set("sessionId", state.sessionId);
    url.searchParams.set("batchSize", batchSize);
    if (lastClip && lastClip.id != null) {
      url.searchParams.set(feedConfig.lastClipIdQueryParam || "lastClipId", lastClip.id);
    }
    if (restartFromEnd) {
      url.searchParams.set(feedConfig.restartQueryParam || "restart", "true");
    } else if (state.page > 0) {
      url.searchParams.set("cursor", `batch-${state.page + 1}`);
    }

    try {
      // Settle both branches even if the visitor changes routes while the shared clip loads.
      const recommendations = requestJson(url.toString(), {signal:controller.signal})
        .then(payload => ({payload}), error => ({error}));
      if (state.sharedClipId && !state.sharedClipLoaded) {
        state.sharedClipLoaded = true;
        try {
          const sharedClip = await requestJson(`/iosclips/${encodeURIComponent(state.sharedClipId)}`, { signal: controller.signal });
          if (!isCurrentRequest()) {
            return;
          }
          if (sharedClip?.id && String(sharedClip.id) === String(state.sharedClipId)) {
            sharedItems = [normalizeClip({
              ...sharedClip,
              streamUrl: sharedClip.streamUrl || `/iosclips/${sharedClip.id}/stream`,
              youtubeUrl: sharedClip.youtubeUrl,
              spotifyUrl: sharedClip.spotifyUrl,
              fullEpisodeName: sharedClip.fullEpisodeName || getValueByPath(sharedClip, "fullEpisode.name"),
              fullEpisodeFilepath: sharedClip.fullEpisodeFilepath || getValueByPath(sharedClip, "fullEpisode.filepath")
            })];
            if (!hadItems) {
              state.items = sharedItems;
              hadItems = true;
              if (getRoute() === routes.feed) renderFeed();
            }
          }
        } catch (error) {
          // A removed or unavailable shared clip should not block the rest of the feed.
        }
      }

      let payload;
      try {
        const result = await recommendations;
        if (!isCurrentRequest()) return;
        if (result.error) throw result.error;
        payload = result.payload;
      } catch (recommendationError) {
        if (controller.signal.aborted) throw recommendationError;
        if (state.fallbackAttempted) {
          throw recommendationError;
        }
        state.fallbackAttempted = true;
        const fallbackUrl = new URL(getApiUrl(feedConfig.path || "/iosclips/feed"));
        fallbackUrl.searchParams.set("viewerUserId", userId);
        if (lastClip && lastClip.id != null) {
          fallbackUrl.searchParams.set(feedConfig.lastClipIdQueryParam || "lastClipId", lastClip.id);
        }
        if (restartFromEnd) {
          fallbackUrl.searchParams.set(feedConfig.restartQueryParam || "restart", "true");
        }
        payload = await requestJson(fallbackUrl.toString(), { signal: controller.signal });
        state.usingFallback = true;
      }

      if (!isCurrentRequest()) {
        return;
      }
      if (!Array.isArray(payload)) {
        throw new ApiError("The Soundbites feed returned an unexpected response.", 500, payload);
      }

      const normalizedPayload = normalizeClipList(payload);
      const knownIds = new Set((restartFromEnd && lastClip ? [lastClip] : state.items).map(function (item) { return String(item.id); }));
      const newItems = sharedItems.concat(normalizedPayload).filter(function (item) {
        const id = String(item && item.id);
        if (!item || !item.id || knownIds.has(id)) {
          return false;
        }
        knownIds.add(id);
        return true;
      });

      // Publish immediately. Only the bounded nearby window enriches missing creators.
      newItems.forEach(function (item) {
        const creator = embeddedCreator(item);
        if (creator) creatorCache.set(String(creator.id), creator);
      });
      if (!isCurrentRequest()) {
        return;
      }
      let firstNewIndex = state.items.length;
      if (restartFromEnd && lastClip) {
        // Preserve the two previous clips across an exhausted-batch rebuild.
        // Repeated cycle IDs share a retained player; the scheduler deduplicates DOM IDs.
        const history = state.items.slice(Math.max(0, state.activeIndex - 2), state.activeIndex);
        state.items = history.concat(lastClip, newItems);
        state.activeIndex = history.length;
        firstNewIndex = history.length + 1;
      } else {
        state.items = state.items.concat(newItems);
      }
      state.page += 1;
      state.hasMore = !state.usingFallback && normalizedPayload.length >= batchSize && newItems.length > 0;

      if (state.pendingAdvance && newItems.length) {
        advancedToNewItem = firstNewIndex;
        advanceVelocity = state.pendingAdvanceVelocity;
      }
      state.pendingAdvance = false;
      state.pendingAdvanceVelocity = 0.5;
    } catch (error) {
      if (isCurrentRequest()) {
        state.pendingAdvance = false;
        state.pendingAdvanceVelocity = 0.5;
        state.error = error.message || "Unable to load recommendations right now.";
      }
    } finally {
      feedRequests.delete(controller);
      state.loading = false;
      if (!isCurrentRequest()) {
        return;
      }
      if (getRoute() !== routes.feed) {
        state.fetchingFromEnd = false;
        return;
      }
      if (hadItems) {
        if (advancedToNewItem >= 0) {
          setFeedEndLoading(false);
          transitionFeedToIndex(advancedToNewItem, 1, advanceVelocity);
        } else {
          setFeedEndLoading(false);
          feedNavigationLocked = false;
          if (sharedItems.length && feedPool) syncFeedWindow(state.activeIndex, 1);
          updateFeedFooter();
        }
      } else {
        renderFeed();
      }
    }
  }

  async function settleQueueClip(clip) {
    if (!feedState.queue || !clip || !clip._displayed || clip._settled) return;
    stopWatching(clip.id, false);
    if (clip._watchFinal == null) clip._watchFinal = Math.max(0, getWatchRecord(clip.id).watchedSec - (clip._watchStart || 0));
    try { await feedState.queue.ack(clip, clip._watchFinal, true); }
    catch (error) {
      if ([403, 404, 409].includes(error.status)) clip._reservationInvalid = true;
      throw error;
    }
    clip._settled = true;
  }

  async function loadQueueFeed(options) {
    const settings = options || {};
    const state = feedState;
    if (!currentUser || state.loading || document.hidden || getRoute() !== routes.feed) return;
    if (feedNavigationLocked && !state.fetchingFromEnd) { state.queueRefillRequested = true; return; }
    const generation = sessionGeneration;
    const valid = function () { return feedState === state && state.queue === queue && generation === sessionGeneration && currentUser && getRoute() === routes.feed; };
    if (!state.queue) state.queue = new window.VoxxlyPlaybackQueue.Queue(requestJson, state.sessionId, function () { return crypto.randomUUID(); });
    const queue = state.queue;
    state.loading = true;
    state.started = true;
    state.error = "";
    state.queueRefillRequested = false;
    if (!state.items.length) renderFeed();
    try {
      // Retry only actual displayed watches, with each original eventId/payload.
      for (const item of state.items) if (item._watchFinal != null && !item._settled && !item._reservationInvalid && item._reservation.expiresAt > Date.now()) await settleQueueClip(item);
      const reserved = normalizeClipList(await queue.reserve());
      if (feedAnimationPromise) await feedAnimationPromise;
      if (!valid() || state.queue !== queue) return;
      const oldCurrent = state.items[state.activeIndex];
      const oldByReservation = new Map(state.items.filter(function (item) { return item._reservation; }).map(function (item) { return [item._reservation.id, item]; }));
      const upcoming = reserved.map(function (item) {
        const previous = oldByReservation.get(item._reservation.id);
        // Keep watch bookkeeping but accept revalidated metadata/revisions.
        return previous ? Object.assign(previous, item) : item;
      });
      const oldReservation = oldCurrent && oldCurrent._reservation && oldCurrent._reservation.id;
      const isOldCurrentReserved = upcoming.some(function (item) { return item._reservation.id === oldReservation; });
      const retainCurrent = oldCurrent && !oldCurrent._reservationInvalid && !settings.reconnect && (oldCurrent._settled || isOldCurrentReserved);
      const history = state.items.slice(Math.max(0, state.activeIndex - 2), state.activeIndex).filter(function (item) {
        return item._settled && !item._reservationInvalid && item._reservation.expiresAt > Date.now();
      });
      if (retainCurrent) {
        state.items = history.concat(oldCurrent, upcoming.filter(function (item) { return item._reservation.id !== oldReservation; }));
        state.activeIndex = history.length;
      } else {
        // Missing/expired/removed current reservations cannot keep playing cached bytes.
        if (feedPool) { feedPool.destroy(); feedPool = null; }
        state.items = upcoming;
        state.activeIndex = 0;
      }
      state.hasMore = true;
      if (state.pendingAdvance && retainCurrent && state.items[state.activeIndex + 1]) {
        state.pendingAdvance = false;
        setFeedEndLoading(false);
        transitionFeedToIndex(state.activeIndex + 1, 1, state.pendingAdvanceVelocity);
      } else if (feedPool) {
        if (!feedNavigationLocked) syncFeedWindow(state.activeIndex, 1);
      } else renderFeed();
    } catch (error) {
      if (valid()) state.error = error.message || "Unable to refill the playback queue. Swipe again to retry.";
    } finally {
      if (state.queue !== queue) return;
      state.loading = false;
      if (valid()) {
        if (state.fetchingFromEnd) { setFeedEndLoading(false); feedNavigationLocked = false; }
        if (!feedPool) renderFeed();
        else updateFeedFooter();
      }
    }
  }

  function getWatchRecord(clipId) {
    const key = String(clipId);
    if (!feedWatchRecords.has(key)) {
      feedWatchRecords.set(key, { startedAt: null, watchedSec: 0, reportedSec: 0 });
    }
    return feedWatchRecords.get(key);
  }

  function startWatching(clipId) {
    const record = getWatchRecord(clipId);
    if (record.startedAt == null) {
      record.startedAt = window.performance.now();
    }
  }

  function stopWatching(clipId, shouldReport) {
    const record = getWatchRecord(clipId);
    if (record.startedAt != null) {
      record.watchedSec += Math.max(0, (window.performance.now() - record.startedAt) / 1000);
      record.startedAt = null;
    }

    if (shouldReport && record.watchedSec - record.reportedSec >= 3) {
      record.reportedSec = record.watchedSec;
      reportInteraction(clipId, record.watchedSec, {});
    }
  }

  function reportInteraction(clipId, watchSec, flags) {
    if (!currentUser || !clipId) {
      return Promise.resolve(null);
    }

    const extraFlags = flags || {};
    if (feedState.queue) {
      if (!Object.values(extraFlags).some(Boolean)) return Promise.resolve(null);
      // Social events keep their existing endpoint, but v2 owns all watch seconds.
      watchSec = 0;
    }
    return requestJson(feedConfig.interactionPath || "/iosclips/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clipId: Number(clipId),
        userId: Number(currentUser.id),
        sessionId: feedState.sessionId,
        watchSec: Number(Number(watchSec || 0).toFixed(2)),
        didVideoRepeat: Boolean(extraFlags.didVideoRepeat),
        hasClickedToFullEpisode: Boolean(extraFlags.hasClickedToFullEpisode),
        hasRepostedClip: Boolean(extraFlags.hasRepostedClip),
        hasSharedClip: Boolean(extraFlags.hasSharedClip),
        hasSavedClip: Boolean(extraFlags.hasSavedClip),
        hasLiked: Boolean(extraFlags.hasLiked)
      })
    }).catch(function () {
      // Interaction telemetry should never interrupt playback.
      return null;
    });
  }

  async function finalizeFeedClipBeforeRefresh(clipId) {
    const record = getWatchRecord(clipId);
    if (record.startedAt != null) {
      record.watchedSec += Math.max(0, (window.performance.now() - record.startedAt) / 1000);
      record.startedAt = null;
    }
    record.reportedSec = record.watchedSec;

    const activeCard = Array.from(app.querySelectorAll("[data-feed-card]")).find(function (card) {
      return String(card.getAttribute("data-clip-id")) === String(clipId);
    });
    const video = activeCard && activeCard.querySelector("[data-feed-video]");
    if (video && !video.paused) {
      video.pause();
    }

    await reportInteraction(clipId, record.watchedSec, {});
  }

  async function refreshFeedAfterLastClip(clipId) {
    const state = feedState;
    const generation = sessionGeneration;
    const userId = currentUser && currentUser.id;
    if (state.queue) {
      try { await settleQueueClip(state.items[state.activeIndex]); }
      catch (error) {
        if (feedState === state && getRoute() === routes.feed) {
          state.error = "Couldn’t confirm your last watch. Swipe again to retry.";
          setFeedEndLoading(false);
          feedNavigationLocked = false;
          updateFeedFooter();
          if ([403, 404, 409].includes(error.status)) {
            state.pendingAdvance = false;
            loadQueueFeed({ reconnect: true });
          }
        }
        return;
      }
    } else await finalizeFeedClipBeforeRefresh(clipId);
    if (feedState !== state || sessionGeneration !== generation || !currentUser || String(currentUser.id) !== String(userId) || getRoute() !== routes.feed) {
      return;
    }
    await loadMoreFeed({ fromEnd: true, restartFromEnd: true });
  }

  function playFeedVideo(card) {
    const video = card.querySelector("[data-feed-video]");
    if (!video || !card.classList.contains("is-active") || document.hidden) return;
    playSoundbiteVideo(card, video, () => card.isConnected && card.classList.contains("is-active"));
  }

  function playViewerVideo() {
    const state = clipViewerState;
    const video = state && state.overlay.querySelector("[data-clip-viewer-video]");
    if (!video) return;
    playSoundbiteVideo(state.overlay, video, () => clipViewerState === state &&
      state.overlay.isConnected && state.overlay.querySelector("[data-clip-viewer-video]") === video);
  }

  function playSoundbiteVideo(card, video, isCurrent) {
    const request = (feedPlayRequests.get(video) || 0) + 1;
    feedPlayRequests.set(video, request);
    const stillCurrent = () => feedPlayRequests.get(video) === request && isCurrent() && !document.hidden;
    if (!isCurrent() || document.hidden) return;
    video.volume = feedVolume;
    video.muted = !feedAudioEnabled;
    delete card.dataset.audioBlocked;
    updateFeedVolumeControl(card, video);
    video.play().then(function () {
      if (stableAudioVideo && stillCurrent() && feedAudioEnabled && !video.muted) stableAudioVideo.video = video;
    }).catch(function (error) {
      // A late rejection from an older activation must not mute a newer play or
      // override a pause/volume choice. AbortError is not an autoplay rejection.
      if (!stillCurrent() || !error || error.name !== "NotAllowedError") return;
      if (feedPool) {
        const entry = feedPool.scheduler.ordered.find(item => item.video === video);
        feedPool.record("autoplay-blocked", entry, { requestedSound: feedAudioEnabled });
      }
      if (feedAudioEnabled && recoverSoundbiteAudio(card, video)) return;
      if (feedAudioEnabled) card.dataset.audioBlocked = "true";
      video.muted = true;
      updateFeedVolumeControl(card, video);
      // Keep visuals moving when permitted; never change the user's sound preference.
      video.play().catch(function () {});
    });
  }

  function recoverSoundbiteAudio(card, video) {
    if (!stableAudioVideo?.video || stableAudioVideo.video === video) return false;
    const isFeed = card.matches("[data-feed-card]");
    const pool = isFeed ? feedPool : clipViewerState?.pool;
    const entry = pool?.active;
    if (!entry || entry.video !== video) return false;
    const restoreFocus = document.activeElement === video;
    creatorTracking.stop();
    const recovered = pool.recoverAudio(entry);
    if (!recovered) return false;
    if (isFeed) bindFeedPlayers(null, false);
    else recovered.setAttribute("data-clip-viewer-video", "");
    creatorTracking.select(recovered, entry.clip, isFeed ? (feedState.sharedClipId ? "shared" : "feed") : getRoute() === routes.saved ? "saved" : "profile");
    if (restoreFocus) recovered.focus({ preventScroll: true });
    if (isFeed) playFeedVideo(card); else playViewerVideo();
    return true;
  }

  function beginFeedAudioGesture() {
    if (!feedAudioEnabled || document.hidden) return;
    const card = app.querySelector(".soundbite-card.is-active");
    if (card && getRoute() === routes.feed) {
      if (card.dataset.audioBlocked !== "true") return;
      // Start on the loaded player before a swipe replaces it. The permission
      // can be granted synchronously even if its play promise settles later.
      const video = card.querySelector("[data-feed-video]");
      if (stableAudioVideo && !stableAudioVideo.video) stableAudioVideo.video = video;
      playFeedVideo(card);
      return;
    }
    if (!stableAudioVideo || stableAudioVideo.video) return;
    // Preserve the Soundbytes/login tap across the asynchronous feed request.
    // This is the future foreground player, with no source, download or audio.
    const video = feedStartupVideo || document.createElement("video");
    feedStartupVideo = video;
    video.playsInline = true;
    video.muted = false;
    video.play().catch(function () {});
    video.pause();
  }

  function adoptFeedStartupVideo(slide) {
    if (!feedStartupVideo) return;
    const fresh = slide.querySelector("[data-feed-video]");
    const video = feedStartupVideo;
    feedStartupVideo = null;
    for (const attribute of Array.from(fresh.attributes)) video.setAttribute(attribute.name, attribute.value);
    fresh.replaceWith(video);
  }

  function renderVideoVolumeControl(name) {
    return `
          <div class="feed-volume-control" data-feed-volume-control>
            <button class="feed-mute-toggle" type="button" data-feed-mute-toggle aria-label="Mute ${escapeHtml(name || "soundbite")}" aria-pressed="false">
              <svg class="feed-volume-icon feed-volume-icon-high" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M11 5 6 9H2v6h4l5 4V5Z"></path>
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
              </svg>
              <svg class="feed-volume-icon feed-volume-icon-low" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M11 5 6 9H2v6h4l5 4V5Z"></path>
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
              </svg>
              <svg class="feed-volume-icon feed-volume-icon-muted" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M11 5 6 9H2v6h4l5 4V5Z"></path>
                <path d="m22 9-6 6"></path>
                <path d="m16 9 6 6"></path>
              </svg>
            </button>
            <input class="feed-volume-slider" data-feed-volume-slider type="range" min="0" max="100" step="1" value="${Math.round(feedVolume * 100)}" aria-label="Volume for ${escapeHtml(name || "soundbite")}">
          </div>
    `;
  }

  function updateFeedVolumeControl(card, video) {
    const control = card && card.querySelector("[data-feed-volume-control]");
    const button = control && control.querySelector("[data-feed-mute-toggle]");
    const slider = control && control.querySelector("[data-feed-volume-slider]");
    if (!control || !button || !slider || !video) {
      return;
    }

    const isMuted = video.muted || video.volume === 0;
    const title = video.getAttribute("data-clip-title") || "soundbite";
    control.classList.toggle("is-muted", isMuted);
    control.classList.toggle("is-volume-low", !isMuted && video.volume <= 0.5);
    button.setAttribute("aria-pressed", String(isMuted));
    button.setAttribute("aria-label", `${isMuted ? "Unmute" : "Mute"} ${title}`);
    slider.setAttribute("aria-label", `Volume for ${title}`);
    slider.value = String(isMuted ? 0 : Math.round(video.volume * 100));
    const audioPrompt = card.querySelector("[data-feed-audio-prompt]");
    if (audioPrompt) audioPrompt.classList.toggle("hidden", !(card.dataset.audioBlocked === "true" && feedAudioEnabled && isMuted));
  }

  function applyFeedAudioState() {
    app.querySelectorAll("[data-feed-card]").forEach(function (card) {
      const video = card.querySelector("[data-feed-video]");
      if (!video) {
        return;
      }
      feedPlayRequests.set(video, (feedPlayRequests.get(video) || 0) + 1);
      delete card.dataset.audioBlocked;
      video.volume = feedVolume;
      video.muted = !feedAudioEnabled || !card.classList.contains("is-active");
      updateFeedVolumeControl(card, video);
    });
    if (clipViewerState) {
      const overlay = clipViewerState.overlay;
      const video = overlay.querySelector("[data-clip-viewer-video]");
      if (video) {
        feedPlayRequests.set(video, (feedPlayRequests.get(video) || 0) + 1);
        delete overlay.dataset.audioBlocked;
        video.volume = feedVolume;
        video.muted = !feedAudioEnabled;
        updateFeedVolumeControl(overlay, video);
      }
    }
  }

  function bindFeedVolumeControl(card, video) {
    const control = card.querySelector("[data-feed-volume-control]");
    const button = control && control.querySelector("[data-feed-mute-toggle]");
    const slider = control && control.querySelector("[data-feed-volume-slider]");
    if (!control || !button || !slider || control.dataset.volumeBound === "true") {
      return;
    }

    control.dataset.volumeBound = "true";
    button.addEventListener("click", function (event) {
      event.stopPropagation();
      const activeVideo = card.querySelector("[data-clip-viewer-video], [data-feed-video]") || video;
      const wasBlocked = card.dataset.audioBlocked === "true";
      feedAudioEnabled = activeVideo.muted || activeVideo.volume === 0;
      applyFeedAudioState();
      if (feedAudioEnabled && (wasBlocked || !activeVideo.paused)) {
        if (card.matches("[data-feed-card]")) playFeedVideo(card); else playViewerVideo();
      }
    });
    slider.addEventListener("input", function (event) {
      event.stopPropagation();
      const activeVideo = card.querySelector("[data-clip-viewer-video], [data-feed-video]") || video;
      const nextVolume = Math.max(0, Math.min(1, Number(slider.value) / 100));
      const wasBlocked = card.dataset.audioBlocked === "true";
      if (nextVolume === 0) {
        feedAudioEnabled = false;
      } else {
        feedVolume = nextVolume;
        feedAudioEnabled = true;
      }
      applyFeedAudioState();
      if (feedAudioEnabled && (wasBlocked || !activeVideo.paused)) {
        if (card.matches("[data-feed-card]")) playFeedVideo(card); else playViewerVideo();
      }
    });
    control.addEventListener("click", function (event) {
      event.stopPropagation();
    });
    updateFeedVolumeControl(card, video);
  }

  function transitionFeedToIndex(nextIndex, direction, velocity) {
    const feedList = document.getElementById("feedList");
    const currentSlide = feedList && (feedPool && feedPool.active ? feedPool.active.wrapper : feedList.querySelector("[data-feed-slide]"));
    const nextItem = feedState.items[nextIndex];
    if (nextItem && nextItem._reservation && nextItem._reservation.expiresAt <= Date.now()) {
      feedState.error = "This playback reservation expired. Reconnecting…";
      // Reconnect revalidates metadata; don't reuse expired media while it is pending.
      if (feedPool) { feedPool.destroy(); feedPool = null; }
      loadQueueFeed({ reconnect: true });
      return;
    }
    if (nextItem && nextItem._reservationInvalid) {
      loadQueueFeed({ reconnect: true });
      return;
    }
    if (!feedList || !currentSlide || !nextItem) {
      feedState.activeIndex = nextIndex;
      renderFeed({ reportWatch: true });
      return;
    }
    if (typeof currentSlide.animate !== "function" && !usePlaybackWindow) {
      feedState.activeIndex = nextIndex;
      renderFeed({ reportWatch: true });
      return;
    }
    if (typeof currentSlide.animate !== "function" && usePlaybackWindow) {
      const entry = syncFeedWindow(nextIndex, direction);
      activateFeedCard(entry.wrapper.querySelector("[data-feed-card]"));
      feedPool.scheduler.ordered.forEach(function (item) { if (item !== entry) feedPool.hide(item); });
      feedState.activeIndex = nextIndex;
      return;
    }

    feedNavigationLocked = true;
    const outgoingClip = feedState.items[feedState.activeIndex];
    if (feedState.queue && outgoingClip !== nextItem) {
      const state = feedState;
      settleQueueClip(outgoingClip).then(function () {
        if (feedState === state && getRoute() === routes.feed) loadQueueFeed();
      }).catch(function () {
        if (feedState === state) state.error = "Watch sync paused. It will retry at the end of the queue.";
      });
    }
    const transitionGeneration = ++feedTransitionGeneration;
    const navigationAt = performance.now();
    const incomingEntry = usePlaybackWindow ? syncFeedWindow(nextIndex, direction) : null;
    const incomingSlide = incomingEntry ? incomingEntry.wrapper : document.createElement("div");
    if (incomingEntry) {
      feedPool.show(incomingEntry, false);
      incomingEntry.navigationAt = navigationAt;
    } else {
      incomingSlide.className = "feed-slide";
      incomingSlide.setAttribute("data-feed-slide", "");
      incomingSlide.innerHTML = renderFeedItem(nextItem);
    }
    if (incomingSlide === currentSlide) {
      feedState.activeIndex = nextIndex;
      incomingEntry.video.currentTime = 0;
      activateFeedCard(incomingSlide.querySelector("[data-feed-card]"));
      feedNavigationLocked = false;
      return;
    }
    const incomingStart = direction > 0 ? 100 : -100;
    const outgoingEnd = direction > 0 ? -100 : 100;
    incomingSlide.style.transform = `translate3d(0, ${incomingStart}%, 0)`;
    if (incomingSlide.parentNode !== feedList) feedList.appendChild(incomingSlide);

    bindFeedItemActions();
    const incomingCard = incomingSlide.querySelector("[data-feed-card]");
    const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const normalizedVelocity = Math.max(0, Math.min(1, Number(velocity) || 0));
    const duration = reducedMotion ? 1 : Math.round(560 - normalizedVelocity * 220);
    const timing = {
      duration: duration,
      easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      fill: "forwards"
    };
    bindFeedPlayers(null, false);
    const outgoingAnimation = currentSlide.animate([
      { transform: "translate3d(0, 0, 0)" },
      { transform: `translate3d(0, ${outgoingEnd}%, 0)` }
    ], timing);
    const incomingAnimation = incomingSlide.animate([
      { transform: `translate3d(0, ${incomingStart}%, 0)` },
      { transform: "translate3d(0, 0, 0)" }
    ], timing);
    feedTransitionCleanup = function () {
      outgoingAnimation.cancel();
      incomingAnimation.cancel();
    };
    // Start the selected clip in this navigation gesture, not after an animation
    // timer. This also starts a cold source request immediately and keeps play()
    // inside the user gesture when the browser requires one for audible playback.
    activateFeedCard(incomingCard);

    feedAnimationPromise = Promise.all([
      outgoingAnimation.finished.catch(function () {}),
      incomingAnimation.finished.catch(function () {})
    ]).then(function () {
      if (transitionGeneration !== feedTransitionGeneration || getRoute() !== routes.feed || feedState.items[nextIndex] !== nextItem) {
        return;
      }

      feedState.activeIndex = nextIndex;
      if (feedPool) {
        feedPool.scheduler.ordered.forEach(function (entry) {
          if (entry !== incomingEntry) feedPool.hide(entry);
        });
      } else currentSlide.remove();
      incomingSlide.style.transform = "translate3d(0, 0, 0)";
      incomingAnimation.cancel();
      outgoingAnimation.cancel();
      feedTransitionCleanup = null;
      feedNavigationLocked = false;
      if (feedState.queueRefillRequested) loadQueueFeed();

    });
  }

  function navigateFeedBy(direction, velocity) {
    if (!direction || feedNavigationLocked || !feedState.items.length) {
      return;
    }

    const nextIndex = feedState.activeIndex + (direction > 0 ? 1 : -1);
    if (nextIndex < 0) {
      return;
    }
    if (nextIndex >= feedState.items.length) {
      if (direction > 0 && !feedState.fetchingFromEnd && !feedState.loading) {
        const lastClip = feedState.items[feedState.activeIndex];
        feedState.pendingAdvance = true;
        feedState.pendingAdvanceVelocity = velocity;
        setFeedEndLoading(true);
        feedNavigationLocked = true;
        refreshFeedAfterLastClip(lastClip.id);
      }
      return;
    }

    transitionFeedToIndex(nextIndex, direction, velocity);
  }

  function bindFeedNavigation() {
    const feedPage = app.querySelector(".feed-page");
    if (!feedPage) {
      return;
    }

    let wheelDistance = 0;
    let wheelGestureEndTimer = null;
    let wheelGestureConsumed = false;
    let wheelGestureDirection = 0;
    let wheelGestureConsumedAt = 0;
    let lastWheelMagnitude = 0;
    let lastWheelTime = window.performance.now();
    let touchStartY = null;
    let touchStartTime = 0;
    let touchStartedOnVolumeControl = false;

    const resetWheelGesture = function () {
      wheelDistance = 0;
      wheelGestureConsumed = false;
      wheelGestureDirection = 0;
      wheelGestureConsumedAt = 0;
      lastWheelMagnitude = 0;
    };
    const handleWheel = function (event) {
      if (clipModalOpen() || (event.target.closest && event.target.closest(".search-drawer, [data-feed-volume-control]"))) {
        return;
      }
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
        return;
      }
      event.preventDefault();
      const now = window.performance.now();
      const elapsed = Math.max(8, now - lastWheelTime);
      const magnitude = Math.abs(event.deltaY);
      const eventDirection = event.deltaY > 0 ? 1 : -1;
      lastWheelTime = now;
      window.clearTimeout(wheelGestureEndTimer);
      wheelGestureEndTimer = window.setTimeout(resetWheelGesture, 150);
      if (wheelGestureConsumed) {
        const canStartAnotherGesture = !feedNavigationLocked && now - wheelGestureConsumedAt >= 300;
        const reversedWithIntent = eventDirection !== wheelGestureDirection && magnitude >= 12;
        const renewedFingerImpulse = magnitude >= 14 && magnitude >= lastWheelMagnitude * 1.8;
        lastWheelMagnitude = magnitude;
        if (!canStartAnotherGesture || (!reversedWithIntent && !renewedFingerImpulse)) {
          return;
        }
        wheelDistance = 0;
        wheelGestureConsumed = false;
      }
      wheelDistance += event.deltaY;
      lastWheelMagnitude = magnitude;
      if (Math.abs(wheelDistance) < 44) {
        return;
      }
      const direction = wheelDistance > 0 ? 1 : -1;
      const velocity = Math.min(1, Math.abs(event.deltaY) / elapsed / 3 + Math.abs(wheelDistance) / 180);
      wheelDistance = 0;
      wheelGestureConsumed = true;
      wheelGestureDirection = direction;
      wheelGestureConsumedAt = now;
      navigateFeedBy(direction, velocity);
    };
    const handleTouchStart = function (event) {
      touchStartedOnVolumeControl = Boolean(event.target.closest && event.target.closest("[data-feed-volume-control]"));
      if (touchStartedOnVolumeControl) {
        touchStartY = null;
        return;
      }
      touchStartY = event.touches.length ? event.touches[0].clientY : null;
      touchStartTime = window.performance.now();
    };
    const handleTouchEnd = function (event) {
      if (touchStartedOnVolumeControl) {
        touchStartedOnVolumeControl = false;
        touchStartY = null;
        return;
      }
      if (touchStartY == null || !event.changedTouches.length) {
        touchStartY = null;
        return;
      }
      const distance = touchStartY - event.changedTouches[0].clientY;
      touchStartY = null;
      if (Math.abs(distance) >= 48) {
        beginFeedAudioGesture();
        const elapsed = Math.max(40, window.performance.now() - touchStartTime);
        const velocity = Math.min(1, Math.abs(distance) / elapsed / 1.2 + Math.abs(distance) / 400);
        navigateFeedBy(distance > 0 ? 1 : -1, velocity);
      }
    };
    const handleKeydown = function (event) {
      if (searchDrawerOpen) {
        return;
      }
      const target = event.target;
      if (target && target.closest && target.closest("input, textarea, select, button, a")) {
        return;
      }
      if (event.key === "ArrowDown" || event.key === "PageDown") {
        event.preventDefault();
        beginFeedAudioGesture();
        navigateFeedBy(1, 0.55);
      } else if (event.key === "ArrowUp" || event.key === "PageUp") {
        event.preventDefault();
        beginFeedAudioGesture();
        navigateFeedBy(-1, 0.55);
      }
    };

    window.addEventListener("wheel", handleWheel, { passive: false });
    feedPage.addEventListener("touchstart", handleTouchStart, { passive: true });
    feedPage.addEventListener("touchend", handleTouchEnd, { passive: true });
    window.addEventListener("keydown", handleKeydown);

    feedNavigationCleanup = function () {
      window.clearTimeout(wheelGestureEndTimer);
      window.removeEventListener("wheel", handleWheel);
      feedPage.removeEventListener("touchstart", handleTouchStart);
      feedPage.removeEventListener("touchend", handleTouchEnd);
      window.removeEventListener("keydown", handleKeydown);
      feedNavigationCleanup = null;
    };
  }

  function activateFeedCard(card) {
    if (feedPool) {
      const entry = feedPool.scheduler.ordered.find(function (item) { return item.wrapper.contains(card); });
      if (!entry) return;
      if (entry.clip._watchStart == null) entry.clip._watchStart = getWatchRecord(entry.clip.id).watchedSec;
      entry.clip._displayed = true;
      feedPool.activate(entry, entry.navigationAt);
    }
    app.querySelectorAll("[data-feed-card]").forEach(function (candidate) {
      const video = candidate.querySelector("[data-feed-video]");
      const isActive = candidate === card;
      candidate.classList.toggle("is-active", isActive);
      if (!video) {
        return;
      }
      if (isActive) {
        const clip = findKnownClip(candidate.getAttribute("data-clip-id"));
        if (clip) creatorTracking.select(video, clip, feedState.sharedClipId ? "shared" : "feed");
        playFeedVideo(candidate);
      } else {
        feedPlayRequests.set(video, (feedPlayRequests.get(video) || 0) + 1);
        video.muted = true;
        if (!video.paused) video.pause();
      }
    });
  }

  function bindFeedPlayers(preferredCard, shouldActivate) {
    const cards = Array.from(app.querySelectorAll("[data-feed-card]"));
    if (!cards.length) {
      return;
    }

    cards.forEach(function (card) {
      const video = card.querySelector("[data-feed-video]");
      const clipId = card.getAttribute("data-clip-id");
      if (!video || video.dataset.feedBound === "true") {
        return;
      }

      const on = playerEvents(video);
      video.dataset.feedBound = "true";
      bindFeedVolumeControl(card, video);
      let previousPlaybackTime = 0;
      const updatePlaybackLabel = function () {
        const title = video.getAttribute("data-clip-title") || "soundbite";
        card.querySelector(".soundbite-media").classList.toggle("is-paused", video.paused);
        video.setAttribute("aria-label", `${video.paused ? "Play" : "Pause"} ${title}`);
        updateFeedVolumeControl(card, video);
      };
      const togglePlayback = function () {
        if (video.paused || (feedAudioEnabled && card.dataset.audioBlocked === "true")) {
          playFeedVideo(card);
        } else {
          feedPlayRequests.set(video, (feedPlayRequests.get(video) || 0) + 1);
          video.pause();
        }
      };
      on(card.querySelector("[data-feed-audio-prompt]"), "click", function (event) {
        event.stopPropagation();
        playFeedVideo(card);
        video.focus({ preventScroll: true });
      });
      on(video, "volumechange", updatePlaybackLabel);
      on(video, "click", togglePlayback);
      on(video, "keydown", function (event) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          togglePlayback();
        }
      });
      on(video, "play", function () {
        if (!card.classList.contains("is-active") || document.hidden) { video.pause(); return; }
        app.querySelectorAll("[data-feed-video]").forEach(function (otherVideo) {
          if (otherVideo !== video && !otherVideo.paused) {
            otherVideo.pause();
          }
        });
        updatePlaybackLabel();
      });
      on(video, "playing", function () {
        if (card.classList.contains("is-active") && !document.hidden) startWatching(clipId);
      });
      on(video, "waiting", function () { stopWatching(clipId, false); });
      on(video, "pause", function () {
        stopWatching(clipId, true);
        updatePlaybackLabel();
      });
      on(video, "ended", function () {
        stopWatching(clipId, true);
        updatePlaybackLabel();
      });
      on(video, "timeupdate", function () {
        if (card.classList.contains("is-active") && !video.paused && previousPlaybackTime > 1 && video.currentTime + 0.5 < previousPlaybackTime) {
          stopWatching(clipId, false);
          const record = getWatchRecord(clipId);
          reportInteraction(clipId, record.watchedSec, { didVideoRepeat: true });
          startWatching(clipId);
        }
        previousPlaybackTime = video.currentTime;
      });
    });
    if (shouldActivate !== false) {
      activateFeedCard(preferredCard || cards[0]);
    }
  }

  function cleanupFeedObservers(reportWatch, preserveQueue) {
    creatorTracking.stop();
    const departingClip = feedPool && feedPool.active ? feedPool.active.clip : feedState.items[feedState.activeIndex];
    feedTransitionGeneration += 1;
    if (feedTransitionCleanup) { feedTransitionCleanup(); feedTransitionCleanup = null; }
    feedAnimationPromise = null;
    if (feedNavigationCleanup) {
      feedNavigationCleanup();
    }
    feedNavigationLocked = false;

    app.querySelectorAll("[data-feed-card]").forEach(function (card) {
      const video = card.querySelector("[data-feed-video]");
      const clipId = card.getAttribute("data-clip-id");
      if (video && !video.paused) {
        video.pause();
      }
      if (reportWatch) {
        stopWatching(clipId, true);
      }
    });
    if (feedPool) { feedPool.destroy(); feedPool = null; }
    if (!preserveQueue) {
      feedRequests.forEach(function (controller) { controller.abort(); });
      feedRequests.clear();
      creatorRequests.forEach(function (request) { if (request.abortController) request.abortController.abort(); });
      creatorRequests.clear();
      feedState.loading = false;
      feedState.started = feedState.items.length > 0;
    }
    if (!preserveQueue && feedState.queue) {
      const queue = feedState.queue;
      // Finalize only the actually displayed clip. A short bounded drain allows
      // real watch reporting on route exit; all preparation is already disposed.
      const pending = settleQueueClip(departingClip);
      drainingPlaybackQueues.add(queue);
      const timeout = window.setTimeout(function () { queue.destroy(); }, 5000);
      pending.catch(function () {}).finally(function () {
        window.clearTimeout(timeout);
        queue.destroy();
        drainingPlaybackQueues.delete(queue);
      });
      feedState.queue = null;
      // A fresh visit reconnects and revalidates access rather than replaying stale reservations.
      feedState.items = [];
      feedState.started = false;
      feedState.loading = false;
    }
  }

  function getDefaultClipName(file) {
    return String(file.name || "Untitled clip").replace(/\.[^/.]+$/, "") || file.name;
  }

  function formatFileSize(bytes) {
    const size = Number(bytes || 0);
    if (size < 1024 * 1024) {
      return `${Math.max(1, Math.round(size / 1024))} KB`;
    }
    return `${(size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  }

  function createUploadItem(file) {
    return {
      id: randomId("upload"),
      file: file,
      previewUrl: URL.createObjectURL(file),
      attempted: false,
      youtubeUrl: "",
      spotifyUrl: "",
      sourceOpen: false,
      name: getDefaultClipName(file).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 200),
      status: { type: "info", message: "Ready" },
      clipId: null,
      uploaded: false
    };
  }

  function addUploadFiles(files) {
    if (uploadState.isUploading) {
      return;
    }

    if (!files?.length) return;
    const existing = new Set(uploadState.items.map(function (item) {
      return `${item.file.name}-${item.file.size}-${item.file.lastModified}`;
    }));
    const skipped = new Map();
    let added = 0;
    for (const file of files) {
      const key = `${file.name}-${file.size}-${file.lastModified}`;
      const reason = existing.has(key) ? "Already selected." : window.UploadLimits.videoError(file, uploadState.items.length);
      if (reason) {
        skipped.set(reason, (skipped.get(reason) || 0) + 1);
        continue;
      }
      existing.add(key);
      uploadState.items.push(createUploadItem(file));
      added++;
    }

    const reasons = Array.from(skipped, ([reason, count]) => count === 1 ? reason : `${reason} (${count} files)`);
    uploadState.summary = reasons.length ? { type: "error", message: reasons.join(" ") } : null;
    if (added || !uploadState.items.length) {
      // A details toggle event can arrive after a new selection redraws the form.
      for (const item of uploadState.items) {
        const disclosure = app.querySelector(`[data-source-details="${item.id}"]`);
        if (disclosure) item.sourceOpen = disclosure.open;
      }
      renderUpload();
    } else {
      // A rejected drop should not recreate video players or discard the focused draft.
      setStatusMessage("uploadSummary", uploadState.summary);
      const summary = document.getElementById("uploadSummary");
      summary.className = "upload-message is-error";
      summary.scrollIntoView({block:"nearest"});
      document.getElementById("clipFiles").value = "";
      return;
    }
    document.getElementById("uploadTitle").focus({ preventScroll: true });
  }

  function uploadIcon(name) {
    const paths = {
      video: '<rect x="3" y="7" width="18" height="14" rx="3"/><path d="M6 3.5h12M10 11l5 3-5 3Z"/>',
      play: '<path d="m9 5 11 7-11 7Z"/>',
      pause: '<path d="M9 5v14m6-14v14"/>',
      close: '<path d="m6 6 12 12M18 6 6 18"/>',
      check: '<path d="m5 12 4 4L19 6"/>',
      chevron: '<path d="m9 5 7 7-7 7"/>'
    };
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
  }

  function releaseUploadItems(items) {
    items.forEach(item => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); });
  }

  function uploadMetadata(item) {
    const extension = (item.file.name.match(/\.([a-z0-9]{1,5})$/i) || [])[1];
    const seconds = item.duration;
    const time = seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "";
    return [time, extension?.toUpperCase(), formatFileSize(item.file.size)].filter(Boolean).join(" · ");
  }

  function renderUploadItem(item) {
    const editable = !uploadState.isUploading && !item.uploaded;
    const showProgress = !editable || item.status.type === "error";
    const id = escapeHtml(item.id);
    const name = escapeHtml(item.file.name);
    const working = uploadState.isUploading && item.status.type === "info" && item.attempted;
    return `
      <article class="upload-item${editable ? "" : " is-locked"}" data-upload-item="${id}">
        <button class="upload-preview" type="button" data-preview-upload aria-label="Preview ${name}" aria-pressed="false">
          <video ${item.previewPoster ? `poster="${escapeHtml(item.previewPoster)}" preload="none"` : `src="${escapeHtml(item.previewUrl)}" preload="metadata"`} muted playsinline aria-hidden="true"></video>
          <span class="upload-preview-symbol">${uploadIcon("play")}</span>
        </button>
        <div class="upload-item-content">
          ${editable ? `<div class="field">
            <div class="upload-label">
              <label for="title-${id}">Video title</label>
              <button class="upload-remove" type="button" data-remove-upload="${id}" aria-label="Remove ${name}">${uploadIcon("close")}</button>
            </div>
            <input id="title-${id}" data-upload-title="${id}" type="text" placeholder="Add a title" value="${escapeHtml(item.name)}" maxlength="200" required aria-describedby="title-error-${id}" />
            <span id="title-error-${id}" class="upload-field-error" role="alert" hidden></span>
          </div>` : `<h2 class="upload-item-title">${escapeHtml(item.name)}</h2>`}
          <p class="file-meta" title="${name}">${escapeHtml(uploadMetadata(item))}</p>
          ${showProgress ? `<div class="progress-wrap" data-state="${escapeHtml(item.status.type)}" role="status" aria-label="Status for ${name}">
            <div class="progress-label"><span>${escapeHtml(item.status.message)}</span></div>
            ${uploadState.isUploading ? `<div class="upload-working-track" aria-hidden="true" ${working ? "" : "hidden"}><span></span></div>` : ""}
          </div>` : ""}
        </div>
        ${editable ? `<details class="upload-details episode-upload" data-source-details="${id}" ${item.sourceOpen ? "open" : ""}>
          <summary>Full episode <span class="muted">(optional)</span>${uploadIcon("chevron")}</summary>
          <div class="upload-details-fields">${["YOUTUBE", "SPOTIFY"].map(provider => {
            const key = provider === "YOUTUBE" ? "youtubeUrl" : "spotifyUrl";
            return `<div class="field">
              <label class="episode-source-label" for="${key}-${id}">${window.VoxxlyEpisodeSources.logo(provider)}${window.VoxxlyEpisodeSources.names[provider]}</label>
              <input id="${key}-${id}" type="url" maxlength="2048" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" data-source-clip="${id}" data-source-provider="${provider}" value="${escapeHtml(item[key])}" aria-describedby="${key}-error-${id}" placeholder="${provider === "YOUTUBE" ? "https://youtube.com/watch?v=…" : "https://open.spotify.com/episode/…"}">
              <span id="${key}-error-${id}" class="upload-field-error" role="alert" hidden></span>
            </div>`;
          }).join("")}</div>
        </details>` : ""}
      </article>`;
  }

  function validateUploadField(input, focus = false) {
    const provider = input.dataset.sourceProvider;
    let issue = "";
    if (provider) {
      if (!window.VoxxlyEpisodeSources.valid(input.value, provider)) {
        issue = provider === "YOUTUBE" ? "Enter a YouTube video link." : "Enter a Spotify episode link.";
      }
    } else if (!window.UploadLimits.validTitle(input.value)) {
      issue = input.value.trim() ? "Use 1–200 characters without control characters." : "Add a video title.";
    }
    const hint = document.getElementById(input.getAttribute("aria-describedby"));
    hint.hidden = !issue;
    hint.textContent = issue;
    input.setAttribute("aria-invalid", String(Boolean(issue)));
    if (issue && focus) {
      const details = input.closest("details");
      if (details) details.open = true;
      input.focus({ preventScroll: true });
      input.scrollIntoView({ block: "center" });
    }
    return !issue;
  }

  function renderUpload(options) {
    if (!currentUser || currentUser.emailConfirmed !== true) {
      app.innerHTML = `<section class="page-wrap upload-page"><header class="upload-heading"><h1>Upload</h1></header>${verificationPrompt()}</section>`;
      bindVerificationPrompt();
      return;
    }
    const renderOptions = options || {};
    const savedScrollY = renderOptions.preserveScroll ? window.scrollY : null;
    const count = uploadState.items.length;
    const readyCount = uploadState.items.filter(item => !item.uploaded).length;
    const finished = count > 0 && !readyCount && !uploadState.isUploading;
    const processing = uploadState.isUploading && !uploadState.items.some(item => !item.uploaded && item.status.type !== "error");
    const pendingProcessing = uploadState.items.some(item => item.uploaded && item.status.type === "info");
    const hasIssues = uploadState.items.some(item => item.uploaded && item.status.type === "error");
    const retrying = uploadState.items.some(item => !item.uploaded && item.status.type === "error");
    const heading = finished ? "Uploaded" : processing ? "Finishing up" : uploadState.isUploading ? "Uploading" : "Upload";
    const summary = uploadState.summary;
    const showSummary = summary?.message && !finished;

    app.innerHTML = `
      <section class="page-wrap upload-page" aria-labelledby="uploadTitle">
        <header class="upload-heading">
          <h1 id="uploadTitle" tabindex="-1">${heading}</h1>
          ${count && !finished ? `<span class="upload-count" id="uploadCount">${escapeHtml(pluralize(count, "video"))}</span>` : ""}
        </header>
        <input id="clipFiles" class="hidden" type="file" accept="video/mp4,video/quicktime,video/x-m4v,video/webm,video/*" multiple ${uploadState.isUploading ? "disabled" : ""} />
        ${!count ? `
          <div id="uploadDropzone" class="upload-start">
            <span class="upload-start-icon">${uploadIcon("video")}</span>
            <h2>Start with a video</h2>
            <p class="upload-file-help" id="uploadFileHelp">Up to ${window.UploadLimits.MAX_FILES} videos · ${escapeHtml(uploadConfig.maxFileSizeMb || 100)} MB each</p>
            <button class="primary-button upload-choose" type="button" data-choose-upload aria-describedby="uploadFileHelp">Choose videos</button>
            <p class="upload-drop-hint">Or drag and drop here</p>
            <p class="upload-formats">MP4, MOV, M4V or WebM</p>
          </div>` : `
          ${finished ? `<div class="upload-complete" role="status"><span>${uploadIcon("check")}</span><p>${hasIssues ? "Uploaded. Some videos still need processing." : pendingProcessing ? "Your videos are still processing." : count === 1 ? "Your video was submitted for review." : "Your videos were submitted for review."}</p></div>` : ""}
          <p id="uploadSummary" class="upload-message${showSummary && summary.type === "error" ? " is-error" : ""}" role="${showSummary && summary.type === "error" ? "alert" : "status"}">${showSummary ? escapeHtml(summary.message) : ""}</p>
          <form id="uploadForm" novalidate>
            <div ${!finished ? 'id="uploadDropzone"' : ""} class="upload-list${finished ? " is-complete" : ""}">${uploadState.items.map(renderUploadItem).join("")}</div>
            ${!uploadState.isUploading && readyCount ? `
              <div class="upload-list-tools">
                ${count < window.UploadLimits.MAX_FILES ? '<button class="upload-text-button" type="button" data-choose-upload>Add videos</button>' : '<span class="file-meta">10 video limit</span>'}
                ${count > 1 ? '<button id="clearUploadQueue" class="upload-text-button" type="button">Clear</button>' : ""}
              </div>
              <details class="upload-details" ${uploadState.detailsOpen ? "open" : ""}>
                <summary>Host &amp; guests ${uploadIcon("chevron")}</summary>
                <div class="upload-details-fields">
                  <div class="field"><label for="uploadHost">Host</label><input id="uploadHost" type="text" maxlength="255" value="${escapeHtml(uploadState.host || (currentUser && currentUser.username) || "")}" placeholder="Host name" /></div>
                  <div class="field"><label for="uploadGuests">Guests <span class="muted">(optional)</span></label><input id="uploadGuests" type="text" maxlength="1000" value="${escapeHtml(uploadState.guestCsv)}" placeholder="Names, separated by commas" /></div>
                </div>
              </details>
              <div class="upload-footer">
                <p class="upload-review">Videos are reviewed before they appear publicly.</p>
                <button id="uploadSubmit" class="primary-button" type="submit">${retrying ? "Retry upload" : readyCount === 1 ? "Upload video" : `Upload ${readyCount} videos`}</button></div>` : ""}
            ${uploadState.isUploading ? '<p class="upload-stay">Keep this tab open until the upload finishes.</p>' : ""}
          </form>
          ${finished ? `<div class="upload-footer upload-finished-actions"><a class="primary-button" href="${escapeHtml(getProfileRoute(currentUser.id))}">View profile</a><button id="clearUploadQueue" class="upload-text-button" type="button">Upload more</button></div>` : ""}`}
        ${!count && showSummary ? `<p id="uploadSummary" class="upload-message is-error" role="alert">${escapeHtml(summary.message)}</p>` : ""}
      </section>`;

    const fileInput = document.getElementById("clipFiles");
    const dropzone = document.getElementById("uploadDropzone");
    const hostInput = document.getElementById("uploadHost");
    const guestsInput = document.getElementById("uploadGuests");
    app.querySelectorAll("[data-choose-upload]").forEach(button => {
      button.addEventListener("click", () => { if (fileInput && !fileInput.disabled) fileInput.click(); });
    });
    const details = app.querySelector(".upload-details:not(.episode-upload)");
    if (details) details.addEventListener("toggle", () => { if (details.isConnected) uploadState.detailsOpen = details.open; });
    app.querySelectorAll("[data-preview-upload]").forEach(button => {
      const video = button.querySelector("video");
      const item = uploadState.items.find(candidate => candidate.id === button.closest("[data-upload-item]").dataset.uploadItem);
      const rememberPoster = () => {
        if (!button.isConnected || !item || item.previewPoster || video.readyState < 2 || video.seeking || !video.videoWidth) return;
        try {
          const canvas = document.createElement("canvas");
          const scale = Math.min(240 / video.videoWidth, 360 / video.videoHeight);
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
          canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
          item.previewPoster = canvas.toDataURL("image/jpeg", 0.8);
          video.poster = item.previewPoster;
        } catch (_) { /* A preview is optional; the original file can still upload. */ }
      };
      video.addEventListener("loadedmetadata", () => {
        if (!item || !button.isConnected) return;
        if (Number.isFinite(video.duration) && video.duration > 0) {
          item.duration = Math.max(1, Math.round(video.duration));
          button.closest("[data-upload-item]").querySelector(".file-meta").textContent = uploadMetadata(item);
        }
        if (!item.previewPoster && video.paused && video.duration > 0.1) video.currentTime = 0.1;
      });
      // The decoder may have fired loadeddata before WebKit paints the seeked frame.
      if (!item.previewPoster) {
        let scheduled = false;
        const onFrame = () => {
          if (scheduled || item.previewPoster || video.seeking) return;
          scheduled = true;
          requestAnimationFrame(() => requestAnimationFrame(() => {
            scheduled = false;
            rememberPoster();
          }));
        };
        video.addEventListener("loadeddata", onFrame);
        video.addEventListener("seeked", onFrame);
      }
      video.addEventListener("error", () => {
        button.classList.add("is-unavailable");
        button.disabled = true;
        button.setAttribute("aria-label", "Video preview unavailable");
        button.querySelector(".upload-preview-symbol").innerHTML = uploadIcon("video");
      });
      const update = () => {
        button.setAttribute("aria-pressed", String(!video.paused));
        button.querySelector(".upload-preview-symbol").innerHTML = uploadIcon(video.paused ? "play" : "pause");
      };
      video.addEventListener("play", update);
      video.addEventListener("pause", update);
      video.addEventListener("ended", update);
      button.addEventListener("click", () => {
        if (!video.paused) { video.pause(); return; }
        app.querySelectorAll(".upload-preview video").forEach(other => { if (other !== video) other.pause(); });
        if (!video.hasAttribute("src")) video.src = item.previewUrl;
        video.muted = false;
        video.play().catch(update);
      });
    });

    if (fileInput) {
      fileInput.addEventListener("change", function (event) {
        addUploadFiles(event.currentTarget.files);
      });
    }
    if (hostInput) {
      hostInput.addEventListener("input", function (event) {
        uploadState.host = event.currentTarget.value;
      });
    }
    if (guestsInput) {
      guestsInput.addEventListener("input", function (event) {
        uploadState.guestCsv = event.currentTarget.value;
      });
    }
    if (dropzone) {
      ["dragenter", "dragover"].forEach(function (eventName) {
        dropzone.addEventListener(eventName, function (event) {
          if (!event.dataTransfer || !Array.from(event.dataTransfer.types).includes("Files")) return;
          event.preventDefault();
          if (!uploadState.isUploading) {
            dropzone.classList.add("is-dragging");
          }
        });
      });
      ["dragleave", "drop"].forEach(function (eventName) {
        dropzone.addEventListener(eventName, function (event) {
          if (event.dataTransfer && Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault();
          dropzone.classList.remove("is-dragging");
        });
      });
      dropzone.addEventListener("drop", function (event) {
        if (!uploadState.isUploading && event.dataTransfer && event.dataTransfer.files.length) {
          addUploadFiles(event.dataTransfer.files);
        }
      });
    }

    app.querySelectorAll("[data-source-details]").forEach(details => details.addEventListener("toggle", () => {
      const item = uploadState.items.find(item => item.id === details.dataset.sourceDetails);
      if (item && details.isConnected) item.sourceOpen = details.open;
    }));
    app.querySelectorAll("[data-source-clip], [data-upload-title]").forEach(input => {
      input.addEventListener("blur", () => {
        if (input.isConnected && input.value) validateUploadField(input);
      });
    });
    app.querySelectorAll("[data-source-clip]").forEach(input => input.addEventListener("input", () => {
      const item = uploadState.items.find(item => item.id === input.dataset.sourceClip);
      const provider = input.dataset.sourceProvider;
      if (item) item[provider === "YOUTUBE" ? "youtubeUrl" : "spotifyUrl"] = input.value;
      if (input.getAttribute("aria-invalid") === "true") validateUploadField(input);
    }));
    app.querySelectorAll("[data-upload-title]").forEach(function (input) {
      input.addEventListener("input", function (event) {
        const item = uploadState.items.find(function (candidate) {
          return candidate.id === event.currentTarget.getAttribute("data-upload-title");
        });
        if (item) {
          item.name = event.currentTarget.value;
          if (input.getAttribute("aria-invalid") === "true") validateUploadField(input);
        }
      });
    });

    app.querySelectorAll("[data-remove-upload]").forEach(function (button) {
      button.addEventListener("click", function (event) {
        if (uploadState.isUploading) return;
        const itemId = event.currentTarget.getAttribute("data-remove-upload");
        releaseUploadItems(uploadState.items.filter(item => item.id === itemId));
        uploadState.items = uploadState.items.filter(function (item) { return item.id !== itemId; });
        uploadState.summary = null;
        renderUpload();
      });
    });

    const clearButton = document.getElementById("clearUploadQueue");
    if (clearButton) {
      clearButton.addEventListener("click", function () {
        if (uploadState.isUploading) return;
        releaseUploadItems(uploadState.items);
        uploadState.items = [];
        uploadState.detailsOpen = false;
        uploadState.summary = null;
        renderUpload();
      });
    }

    const uploadForm = document.getElementById("uploadForm");
    if (uploadForm) {
      uploadForm.addEventListener("submit", handleUploadSubmit);
    }

    if (savedScrollY != null) {
      window.requestAnimationFrame(function () {
        window.scrollTo({ top: savedScrollY, behavior: "auto" });
      });
    }
  }

  function renderUploadIfActive(options) {
    if (getRoute() === routes.upload) {
      renderUpload(options);
    }
  }

  function updateUploadItemProgress(item) {
    if (getRoute() !== routes.upload) return;
    const itemNode = app.querySelector(`[data-upload-item="${item.id}"]`);
    if (!itemNode) {
      return;
    }

    const progressWrap = itemNode.querySelector(".progress-wrap");
    if (progressWrap) {
      progressWrap.dataset.state = item.status.type;
      progressWrap.querySelector(".progress-label span").textContent = item.status.message;
      const track = progressWrap.querySelector(".upload-working-track");
      if (track) track.hidden = item.status.type !== "info" || !item.attempted;
      const count = document.getElementById("uploadCount");
      if (count && uploadState.isUploading) {
        const done = uploadState.items.filter(video => video.uploaded).length;
        const label = `${done} of ${uploadState.items.length} uploaded`;
        if (count.textContent !== label) count.textContent = label;
      }
    }
  }

  function normalizeCsv(value) {
    return String(value || "")
      .split(",")
      .map(function (part) { return part.trim(); })
      .filter(Boolean)
      .join(",");
  }

  function buildClipFormData(item, uploader) {
    const formData = new window.FormData();
    formData.append(uploadConfig.iosUserIdField || "iosUserId", String(uploader.id));
    formData.append(uploadConfig.titleField || "name", item.name.trim());
    formData.append(uploadConfig.guestCsvField || "guestCsv", normalizeCsv(uploadState.guestCsv));
    formData.append(uploadConfig.hostField || "host", uploadState.host.trim() || uploader.username || "");
    if (item.youtubeUrl.trim()) formData.append("youtubeUrl", item.youtubeUrl.trim());
    if (item.spotifyUrl.trim()) formData.append("spotifyUrl", item.spotifyUrl.trim());
    formData.append(uploadConfig.singleFileField || "file", item.file);
    return formData;
  }

  function processingStatus(value) {
    const status = String(value || "").trim().replace(/[\s-]+/g, "_").toUpperCase();
    if (["COMPLETED", "DONE", "SUCCESS"].includes(status)) return {type:"success", message:"Pending review"};
    if (["FAILED", "ERROR"].includes(status)) return {type:"error", message:"Uploaded · processing failed"};
    if (["TRANSCRIBING", "TRANSCRIPTION"].includes(status)) return {type:"info", message:"Transcribing"};
    if (["FINALIZING", "SAVING", "COMPLETING"].includes(status)) return {type:"info", message:"Finishing up"};
    return {type:"info", message:"Preparing video"};
  }

  function wait(ms, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const timer = window.setTimeout(finish, ms);
      function finish() {
        window.clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      signal.addEventListener("abort", finish, {once:true});
    });
  }

  async function pollClipProcessing(item, isActive, signal) {
    const maxAttempts = Math.min(16, Math.max(1, Number(processingConfig.maxPollAttempts) || 16));
    const interval = Math.max(750, Number(processingConfig.pollIntervalMs) || 1500);
    const url = new URL(getApiUrl(processingConfig.statusPath || "/processing/status"));
    url.searchParams.set(processingConfig.clipIdQueryParam || "clipId", item.clipId);
    const deadline = Date.now() + 120000;
    for (let attempt = 0; attempt < maxAttempts && Date.now() < deadline; attempt++) {
      if (!isActive() || signal.aborted) return;
      let delay = Math.min(10000, interval * 1.6 ** attempt) * (0.9 + 0.2 * Math.random());
      try {
        const payload = await requestJson(url.toString(), {signal, retryForbidden:false});
        if (!isActive() || signal.aborted) return;
        const rawStatus = getValueByPath(payload, processingConfig.statusResponseField || "status") || payload?.processingStatus || payload?.state;
        const status = processingStatus(rawStatus);
        if (status.message !== item.status.message || status.type !== item.status.type) {
          item.status = status;
          updateUploadItemProgress(item);
        }
        if (status.type !== "info") return;
      } catch (error) {
        if (error.status === 429 || error.status === 503) delay = Math.max(delay, error.retryAfterMs || 0);
        else if (!(error.status === 404 && attempt < 5)) throw error;
      }
      if (attempt + 1 >= maxAttempts || Date.now() + delay >= deadline) break;
      await wait(delay, signal);
    }
    if (!isActive() || signal.aborted) return;
    item.status = {type:"info", message:"Still processing"};
    updateUploadItemProgress(item);
  }

  async function handleUploadSubmit(event) {
    event.preventDefault();
    if (uploadState.isUploading || !currentUser || currentUser.emailConfirmed !== true) {
      return;
    }

    const state = uploadState;
    const generation = sessionGeneration;
    const uploader = { id: currentUser.id, username: currentUser.username };
    const isCurrentRun = function () {
      return uploadState === state && sessionGeneration === generation && currentUser && String(currentUser.id) === String(uploader.id);
    };

    for (const input of event.currentTarget.querySelectorAll("[data-upload-title], [data-source-clip]")) {
      if (!validateUploadField(input, true)) return;
    }
    state.host = String(state.host || uploader.username || "").trim();
    const pendingItems = state.items.filter(item => !item.uploaded);
    if (!pendingItems.length) return;
    for (const item of pendingItems) {
      const problem = window.UploadLimits.videoError(item.file, 0);
      if (problem) {
        state.summary = { type: "error", message: problem };
        renderUpload();
        return;
      }
      item.attempted = false;
      item.status = {type:"info", message:"Waiting"};
    }
    if (!state.host) {
      state.summary = { type: "error", message: "Enter a host name before uploading." };
      renderUpload();
      return;
    }

    state.isUploading = true;
    app.querySelectorAll(".upload-preview video").forEach(video => video.pause());
    state.summary = null;
    renderUploadIfActive({ preserveScroll: true });
    let completed = 0;
    let failed = 0;
    let verifiedUntil = 0;
    state.controller = new AbortController();
    const signal = state.controller.signal;
    let permissionDenied = false;
    const processingItems = [];

    for (let index = 0; index < pendingItems.length; index += 1) {
      if (!isCurrentRun()) {
        return;
      }
      const item = pendingItems[index];
      item.attempted = true;
      item.status = { type: "info", message: "Uploading" };
      updateUploadItemProgress(item);

      try {
        // Refresh only on a lightweight request. The server authorizes each upload.
        if (Date.now() >= verifiedUntil) {
          if (accessDeadline && Date.now() + 30000 >= accessDeadline && canRenew()) await refreshAccessToken();
          if (!isCurrentRun()) return;
          const me = await requestJson(authConfig.mePath || "/auth/me", {signal});
          if (!isCurrentRun()) return;
          if (String(me?.id) !== String(uploader.id) || me.emailConfirmed !== true) {
            throw new ApiError("Check your account before uploading.", 403, null);
          }
          verifiedUntil = Math.min(Date.now() + 60000, accessDeadline ? accessDeadline - 30000 : Infinity);
        }
        const payload = await requestJson(uploadConfig.singlePath || "/iosclips", {
          method: "POST",
          signal, withCredentials: uploadConfig.withCredentials,
          retryAuth: false,
          body: buildClipFormData(item, uploader)
        });
        if (!isCurrentRun()) {
          return;
        }
        item.clipId = payload && (payload.id || payload.clipId || getValueByPath(payload, "clip.id"));
        item.uploaded = true;
        profileState.loaded = false;
        completed += 1;
        if (item.clipId) {
          item.status = { type: "info", message: "Preparing video" };
          processingItems.push(item);
        } else {
          item.status = { type: "success", message: "Submitted for review" };
        }
      } catch (error) {
        if (!isCurrentRun()) {
          return;
        }
        failed += 1;
        item.status = {
          type: "error",
          message: error.status === 413 ? "Choose a video up to 100 MB." :
            error.status === 429 ? "Upload limit reached. Try again later." :
            error.status === 503 ? "Service busy. Try again shortly." :
            error.status === 401 || error.status === 403 ? "Check your account before uploading." :
            error.status === 400 ? error.message : "Upload failed. Try again."
        };

        if ([401, 403, 429, 503].includes(error.status)) {
          permissionDenied = true;
          pendingItems.slice(index + 1).forEach(function (remaining) {
            remaining.status = { type: "error", message: "Not uploaded" };
          });
          failed += pendingItems.length - index - 1;
          state.summary = pendingItems.length > 1 ? { type: "error", message: "Upload stopped. Your remaining videos are still here." } : null;
          break;
        }
      }
      updateUploadItemProgress(item);
    }

    if (!isCurrentRun()) {
      return;
    }

    if (processingItems.length) {
      // Keep existing video elements and their decoded posters while polling.
      if (getRoute() === routes.upload) {
        const heading = document.getElementById("uploadTitle");
        if (heading) heading.textContent = "Finishing up";
      }
      await Promise.all(processingItems.map(async item => {
        try {
          await pollClipProcessing(item, isCurrentRun, signal);
        } catch {
          if (!isCurrentRun()) return;
          item.status = {type:"error", message:"Uploaded · processing status unavailable"};
          updateUploadItemProgress(item);
        }
      }));
    }

    if (!isCurrentRun()) {
      return;
    }

    state.isUploading = false;
    state.controller = null;
    profileState.loaded = false;
    if (!permissionDenied) {
      if (failed) {
        const accepted = state.items.filter(item => item.uploaded).length;
        state.summary = accepted ? { type: "error", message: `${accepted} of ${state.items.length} uploaded. Retry sends only the remaining ${failed === 1 ? "video" : "videos"}.` } : null;
      } else {
        state.summary = null;
      }
    }
    renderUploadIfActive({ preserveScroll: true });
    if (completed && getRoute() !== routes.upload) {
      showToast(failed ? "Some videos couldn’t upload. Return to Upload to retry." : `${pluralize(completed, "video")} uploaded.`);
    }
  }

  function getFollowCount(counts, keys) {
    for (let index = 0; index < keys.length; index += 1) {
      const value = counts && counts[keys[index]];
      if (value != null && !Number.isNaN(Number(value))) {
        return Number(value);
      }
    }
    return 0;
  }

  function renderClipThumbnail(clip) {
    const thumbnailUrl = getAbsoluteThumbnailUrl(clip && clip.thumbnailUrl);
    const usableThumbnailUrl = thumbnailUrl && !failedThumbnailUrls.has(thumbnailUrl) ? thumbnailUrl : "";
    const clipName = (clip && clip.name) || "Untitled soundbite";
    const clipId = clip && clip.id != null ? clip.id : "";
    return `
      <a class="clip-thumbnail-link" data-view-clip="${escapeHtml(clipId)}" href="${routes.feed}?clip=${encodeURIComponent(clipId)}" aria-label="Play ${escapeHtml(clipName)}">
        <span class="clip-thumbnail-placeholder" aria-hidden="true"><span>V</span></span>
        ${usableThumbnailUrl ? `<img class="clip-thumbnail-image" data-clip-thumbnail-image data-thumbnail-url="${escapeHtml(usableThumbnailUrl)}" src="${escapeHtml(usableThumbnailUrl)}" width="540" height="960" loading="lazy" decoding="async" alt="">` : ""}
      </a>
    `;
  }

  function bindClipThumbnailErrors() {
    app.querySelectorAll("[data-clip-thumbnail-image]").forEach(function (image) {
      if (image.dataset.errorBound === "true") {
        return;
      }
      image.dataset.errorBound = "true";
      let errorHandled = false;
      const handleThumbnailError = function () {
        if (errorHandled) {
          return;
        }
        errorHandled = true;
        const thumbnailUrl = image.dataset.thumbnailUrl || "";
        if (thumbnailUrl) {
          failedThumbnailUrls.add(thumbnailUrl);
        }
        image.hidden = true;
        const thumbnailLink = image.closest(".clip-thumbnail-link");
        if (thumbnailLink) {
          thumbnailLink.classList.add("has-thumbnail-error");
        }
      };
      image.addEventListener("error", handleThumbnailError, { once: true });
      if (image.complete && image.naturalWidth === 0) {
        handleThumbnailError();
      }
    });
  }

  function setClipViewerPageInert(isInert) {
    [app, primaryNav, document.querySelector(".site-header")].forEach(function (element) {
      if (element) {
        element.inert = Boolean(isInert);
      }
    });
  }

  function closeClipViewer(options) {
    if (!clipViewerState) {
      return;
    }
    creatorTracking.stop();
    const closeOptions = options || {};
    const state = clipViewerState;
    clipViewerState = null;
    if (state.cleanupNavigation) state.cleanupNavigation();
    document.removeEventListener("keydown", handleClipViewerKeydown);
    const video = state.overlay.querySelector("[data-clip-viewer-video]");
    if (state.pool) state.pool.destroy();
    else if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    state.overlay.remove();
    document.documentElement.classList.remove("clip-viewer-open");
    setClipViewerPageInert(false);
    if (closeOptions.restoreFocus !== false && state.previousFocus && state.previousFocus.isConnected) {
      state.previousFocus.focus({ preventScroll: true });
    }
  }

  function updateClipViewer() {
    if (!clipViewerState) {
      return;
    }
    const state = clipViewerState;
    const clip = state.clips[state.index];
    if (!clip) {
      closeClipViewer();
      return;
    }

    // Finish attribution while the outgoing video's duration is still available.
    if (!state.pool || state.pool.active?.clip !== clip) creatorTracking.stop();
    let video = state.overlay.querySelector("[data-clip-viewer-video]");
    if (state.pool) {
      const direction = state.index < (state.previousIndex || 0) ? -1 : 1;
      const entry = state.pool.reconcile(state.clips, state.index, direction);
      const dialog = state.overlay.querySelector(".clip-viewer-dialog");
      state.pool.scheduler.ordered.forEach(function (item) {
        if (item.video.parentNode !== dialog) dialog.prepend(item.video);
        item.video.removeAttribute("data-clip-viewer-video");
        if (item !== entry) state.pool.hide(item);
      });
      video = entry.video;
      video.setAttribute("data-clip-viewer-video", "");
      state.pool.activate(entry);
      state.previousIndex = state.index;
    }
    const title = state.overlay.querySelector("[data-clip-viewer-title]");
    const creatorLink = state.overlay.querySelector("[data-clip-viewer-creator]");
    const creator = embeddedCreator(clip) || creatorCache.get(String(clip.iosUserId)) || (profileState.user && String(profileState.user.id) === String(clip.iosUserId) ? profileState.user : null);
    const creatorName = (creator && creator.username) || clip.creatorName || "Voxxly creator";
    const rail = state.overlay.querySelector(".feed-action-rail");
    const markup = renderClipActionRail(clip, creator, creatorName, getRoute() === routes.profile && currentUser && String(profileState.userId) === String(currentUser.id));
    if (rail) rail.outerHTML = markup;
    else state.overlay.querySelector(".clip-viewer-stage").insertAdjacentHTML("beforeend", markup);
    bindFeedItemActions(state.overlay);
    creatorTracking.select(video, clip, getRoute() === routes.saved ? "saved" : "profile");
    const clipName = clip.name || "Untitled soundbite";
    const streamUrl = playbackSource(clip);
    const posterUrl = getAbsoluteThumbnailUrl(clip.thumbnailUrl);

    if (!state.pool) {
      video.pause();
      video.src = streamUrl;
    }
    if (posterUrl) {
      video.poster = posterUrl;
    } else {
      video.removeAttribute("poster");
    }
    video.setAttribute("aria-label", `Pause ${clipName}`);
    video.setAttribute("data-clip-title", clipName);
    applyFeedAudioState();
    title.textContent = clipName;
    creatorLink.href = getProfileRoute(clip.iosUserId);
    creatorLink.setAttribute("aria-label", `View @${creatorName} profile`);
    creatorLink.innerHTML = `${avatarMarkup(creator, creatorName, "clip-viewer-avatar")}<span>@${escapeHtml(creatorName)}</span>`;
    if (!creator && clip.iosUserId) {
      if (state.creatorId && state.creatorId !== String(clip.iosUserId)) {
        creatorRequests.get(state.creatorId)?.abortController?.abort();
      }
      state.creatorId = String(clip.iosUserId);
      loadCreator(clip.iosUserId).then(author => {
        if (!author?.username || clipViewerState !== state || state.clips[state.index] !== clip || !creatorLink.isConnected) return;
        creatorLink.setAttribute("aria-label", `View @${author.username} profile`);
        creatorLink.innerHTML = `${avatarMarkup(author, author.username, "clip-viewer-avatar")}<span>@${escapeHtml(author.username)}</span>`;
      });
    }
    if (!state.pool) video.load();
    playViewerVideo();
  }

  function updateClipViewerPlaybackState() {
    if (!clipViewerState) {
      return;
    }
    const video = clipViewerState.overlay.querySelector("[data-clip-viewer-video]");
    const dialog = clipViewerState.overlay.querySelector(".clip-viewer-dialog");
    if (!video || !dialog) {
      return;
    }
    const clip = clipViewerState.clips[clipViewerState.index];
    const clipName = (clip && clip.name) || "soundbite";
    dialog.classList.toggle("is-paused", video.paused);
    video.setAttribute("aria-label", `${video.paused ? "Play" : "Pause"} ${clipName}`);
  }

  function toggleClipViewerPlayback() {
    if (!clipViewerState) {
      return;
    }
    const video = clipViewerState.overlay.querySelector("[data-clip-viewer-video]");
    if (!video) {
      return;
    }
    if (video.paused || (feedAudioEnabled && clipViewerState.overlay.dataset.audioBlocked === "true")) {
      playViewerVideo();
    } else {
      feedPlayRequests.set(video, (feedPlayRequests.get(video) || 0) + 1);
      video.pause();
    }
  }

  function moveClipViewer(direction) {
    const state = clipViewerState;
    if (!state || clipModalOpen()) return false;
    const nextIndex = state.index + direction;
    if (nextIndex < 0 || nextIndex >= state.clips.length) return false;
    if (state.transition) state.transition.cancel();
    const stage = state.overlay.querySelector(".clip-viewer-stage");
    stage.style.transform = "";
    state.index = nextIndex;
    // Select and play in the gesture itself so mobile audio permission is retained.
    updateClipViewer();
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const animation = stage.animate([
        { transform: `translate3d(0, ${direction * 18}%, 0)`, opacity: 0.65 },
        { transform: "translate3d(0, 0, 0)", opacity: 1 }
      ], { duration: 220, easing: "cubic-bezier(0.16, 1, 0.3, 1)" });
      state.transition = animation;
      animation.finished.catch(function () {}).then(function () {
        if (state.transition === animation) {
          state.transition = null;
        }
      });
    }
    return true;
  }

  function bindClipViewerNavigation(state) {
    const overlay = state.overlay;
    const stage = overlay.querySelector(".clip-viewer-stage");
    let gesture = null;
    let suppressClickUntil = 0;
    let wheelDistance = 0;
    let wheelConsumed = false;
    let wheelDirection = 0;
    let wheelConsumedAt = 0;
    let wheelTailMagnitude = Infinity;
    let wheelTimer = null;
    const blocked = target => Boolean(target.closest("button, a, input, select, textarea, [data-feed-volume-control]"));
    const active = () => clipViewerState === state && !clipModalOpen();
    const resetDrag = () => { gesture = null; stage.style.transform = ""; };
    stage.addEventListener("pointerdown", function (event) {
      if (!event.isPrimary) { resetDrag(); return; }
      if (!active() || event.pointerType === "mouse" || blocked(event.target)) return;
      if (state.transition) state.transition.cancel();
      gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false };
    });
    stage.addEventListener("pointermove", function (event) {
      if (!gesture || gesture.id !== event.pointerId || !active()) return;
      const dx = event.clientX - gesture.x;
      const dy = event.clientY - gesture.y;
      if (!gesture.dragging) {
        if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) { resetDrag(); return; }
        if (Math.abs(dy) < 10 || Math.abs(dy) <= Math.abs(dx)) return;
        gesture.dragging = true;
        stage.setPointerCapture(event.pointerId);
      }
      event.preventDefault();
      const atEdge = dy > 0 ? state.index === 0 : state.index === state.clips.length - 1;
      const offset = Math.max(-160, Math.min(160, dy * (atEdge ? 0.15 : 0.45)));
      stage.style.transform = `translate3d(0, ${offset}px, 0)`;
    });
    stage.addEventListener("pointerup", function (event) {
      if (!gesture || gesture.id !== event.pointerId) return;
      const dy = event.clientY - gesture.y;
      const dx = event.clientX - gesture.x;
      const dragging = gesture.dragging;
      resetDrag();
      if (!dragging) return;
      suppressClickUntil = performance.now() + 400;
      if (active() && Math.abs(dy) >= 48 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        moveClipViewer(dy < 0 ? 1 : -1);
      }
    });
    stage.addEventListener("pointercancel", resetDrag);
    stage.addEventListener("lostpointercapture", function (event) {
      // The video's implicit touch capture ends when the stage takes over.
      if (event.target === stage) resetDrag();
    });
    stage.addEventListener("click", function (event) {
      if (event.detail !== 0 && performance.now() < suppressClickUntil && !blocked(event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    overlay.addEventListener("wheel", function (event) {
      if (!active() || event.ctrlKey || event.target.closest("input, select, textarea, [data-feed-volume-control]") || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      event.preventDefault();
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(function () {
        wheelDistance = 0;
        wheelConsumed = false;
        wheelDirection = 0;
        wheelTailMagnitude = Infinity;
      }, 180);
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1;
      const delta = event.deltaY * unit;
      const magnitude = Math.abs(delta);
      const direction = delta > 0 ? 1 : -1;
      const now = performance.now();
      if (wheelConsumed) {
        // Trackpads keep emitting momentum between swipes. Accept a deliberate
        // reversal or a fresh impulse after the tail, without skipping on inertia.
        const reversed = direction !== wheelDirection && magnitude >= 12;
        const renewed = now - wheelConsumedAt >= 300 && magnitude >= 14 && magnitude >= wheelTailMagnitude * 1.8;
        wheelTailMagnitude = Math.min(wheelTailMagnitude, magnitude);
        if (!reversed && !renewed) return;
        wheelConsumed = false;
        wheelDistance = 0;
      }
      if (direction !== wheelDirection) wheelDistance = 0;
      wheelDirection = direction;
      wheelDistance += delta;
      if (Math.abs(wheelDistance) < 44) return;
      wheelConsumed = true;
      wheelConsumedAt = now;
      wheelTailMagnitude = magnitude;
      wheelDistance = 0;
      moveClipViewer(direction);
    }, { passive: false });
    return function () {
      clearTimeout(wheelTimer);
      if (state.transition) state.transition.cancel();
      resetDrag();
    };
  }

  function handleClipViewerKeydown(event) {
    if (clipModalOpen() || !clipViewerState) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeClipViewer();
      return;
    }
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(event.key)) {
      if (event.target.closest && event.target.closest("[data-feed-volume-control]")) {
        return;
      }
      event.preventDefault();
      moveClipViewer(event.key === "ArrowUp" || event.key === "PageUp" ? -1 : 1);
      return;
    }
    if (event.key !== "Tab") {
      return;
    }
    const focusable = Array.from(clipViewerState.overlay.querySelectorAll("button:not([hidden]):not(:disabled), input:not(:disabled), a[href], video")).filter(function (element) {
      return element.getClientRects().length > 0;
    });
    if (!focusable.length) {
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function openClipViewer(clips, startIndex, trigger) {
    const sourceClips = Array.isArray(clips) ? clips : [];
    const availableClips = sourceClips.filter(function (clip) { return clip && clip.id != null; });
    const selectedClip = sourceClips[startIndex];
    const selectedIndex = availableClips.findIndex(function (clip) { return selectedClip && String(clip.id) === String(selectedClip.id); });
    if (!availableClips.length || selectedIndex < 0) {
      return;
    }
    if (searchDrawerOpen) {
      closeSearchDrawer();
    }
    closeClipViewer({ restoreFocus: false });

    const overlay = document.createElement("div");
    overlay.className = "clip-viewer-backdrop";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "clipViewerTitle");
    overlay.innerHTML = `
      <div class="clip-viewer-stage">
      <section class="clip-viewer-dialog">
        <video class="clip-viewer-video" data-clip-viewer-video playsinline loop preload="metadata" tabindex="0" role="button"></video>
        ${renderVideoVolumeControl(selectedClip.name)}
        <button class="clip-viewer-close" type="button" data-clip-viewer-close aria-label="Close clip viewer"></button>
        <span class="clip-viewer-play-indicator" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="m6.5 5 11 7-11 7V5Z"></path></svg>
        </span>
        <div class="clip-viewer-copy">
          <a class="clip-viewer-creator" data-clip-viewer-creator href="#"></a>
          <h2 id="clipViewerTitle" data-clip-viewer-title></h2>
        </div>
      </section>
      </div>
    `;
    document.body.appendChild(overlay);
    clipViewerState = {
      clips: availableClips,
      index: selectedIndex,
      overlay: overlay,
      previousFocus: trigger || document.activeElement
    };
    if (usePlaybackWindow) {
      clipViewerState.pool = new playback.NativePool({
        source: playbackSource,
        stableVideo: stableAudioVideo,
        releaseVideo: releasePlayerBindings,
        videoChanged: entry => bindViewerVideo(entry.video, overlay),
        speculativeNative: feedConfig.speculativeNative === true,
        prepareNextClip: feedConfig.prepareNextClip === true,
        prepareWindow: feedConfig.prepareWindow === true,
        telemetry: playbackTelemetry,
        create: function (clip) {
          const video = document.createElement("video");
          video.className = "clip-viewer-video";
          video.playsInline = true;
          video.loop = true;
          video.setAttribute("role", "button");
          video.setAttribute("data-clip-title", clip.name || "soundbite");
          const poster = getAbsoluteThumbnailUrl(clip.thumbnailUrl);
          if (poster) video.poster = poster;
          bindViewerVideo(video, overlay);
          return video;
        }
      });
    }
    document.documentElement.classList.add("clip-viewer-open");
    setClipViewerPageInert(true);

    overlay.addEventListener("click", function (event) {
      if (event.target === overlay) {
        closeClipViewer();
      }
    });
    overlay.querySelector("[data-clip-viewer-close]").addEventListener("click", function () { closeClipViewer(); });
    const viewerVideo = overlay.querySelector("[data-clip-viewer-video]");
    bindFeedVolumeControl(overlay, viewerVideo);
    if (clipViewerState.pool) viewerVideo.remove();
    else bindViewerVideo(viewerVideo, overlay);
    document.addEventListener("keydown", handleClipViewerKeydown);
    updateClipViewer();
    clipViewerState.cleanupNavigation = bindClipViewerNavigation(clipViewerState);
    if (!socialState.loaded) loadSocialCollections();
    overlay.querySelector("[data-clip-viewer-close]").focus({ preventScroll: true });
  }

  function bindViewerVideo(viewerVideo, overlay) {
    const on = playerEvents(viewerVideo);
    on(viewerVideo, "volumechange", function () {
      if (viewerVideo.hasAttribute("data-clip-viewer-video")) updateFeedVolumeControl(overlay, viewerVideo);
    });
    on(viewerVideo, "click", toggleClipViewerPlayback);
    on(viewerVideo, "play", updateClipViewerPlaybackState);
    on(viewerVideo, "pause", updateClipViewerPlaybackState);
    on(viewerVideo, "keydown", function (event) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleClipViewerPlayback();
      }
    });
  }

  function bindClipViewerLinks(clips) {
    app.querySelectorAll("[data-view-clip]").forEach(function (link) {
      link.addEventListener("click", function (event) {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        const clipId = link.getAttribute("data-view-clip");
        const index = clips.findIndex(function (clip) { return clip && String(clip.id) === String(clipId); });
        if (index < 0) {
          return;
        }
        event.preventDefault();
        openClipViewer(clips, index, link);
      });
    });
  }

  function renderSavedClip(clip) {
    return `
      <article class="profile-clip saved-clip">
        ${renderClipThumbnail(clip)}
        <div class="profile-clip-copy">
          <h3 title="${escapeHtml(clip.name || "Untitled soundbite")}">${escapeHtml(clip.name || "Untitled soundbite")}</h3>
        </div>
      </article>
    `;
  }

  function renderSaved() {
    let content = "";
    if (socialState.loading && !socialState.savedReady) {
      content = `<div class="skeleton skeleton-card" role="status" aria-label="Loading saved clips"></div>`;
    } else if (socialState.error && !socialState.savedReady) {
      content = `
        <div class="panel error-state">
          <div class="stack-tight">
            <h2>We couldn’t load your saved clips.</h2>
            <p class="muted">${escapeHtml(socialState.error)}</p>
            <div class="actions" style="justify-content:center"><button id="retrySaved" class="primary-button" type="button">Try again</button></div>
          </div>
        </div>
      `;
    } else if (socialState.savedClips.length) {
      content = `<div class="clip-grid-shell"><div class="clip-grid">${socialState.savedClips.map(renderSavedClip).join("")}</div></div>`;
    } else {
      content = `
        <div class="empty-state">
          <h2>No saved clips yet</h2>
        </div>
      `;
    }

    app.innerHTML = `
      <section class="page-wrap saved-page" aria-labelledby="savedTitle">
        <div class="simple-page-header">
          <div>
            <h1 id="savedTitle" class="page-title">Saved</h1>
          </div>
        </div>
        ${content}
      </section>
    `;

    const retryButton = document.getElementById("retrySaved");
    if (retryButton) {
      retryButton.addEventListener("click", function () {
        socialState.error = "";
        loadSocialCollections();
      });
    }
    if (!socialState.loaded && !socialState.loading && !socialState.error) {
      window.queueMicrotask(loadSocialCollections);
    }
    bindClipThumbnailErrors();
    bindClipViewerLinks(socialState.savedClips);
  }

  function renderSearchResult(user) {
    return `
      <a class="user-result" data-search-user-id="${escapeHtml(user.id)}" href="${escapeHtml(getProfileRoute(user.id))}">
        ${avatarMarkup(user, user.username, "user-result-avatar")}
        <span><strong>${escapeHtml(user.username || "Voxxly user")}</strong><small>@${escapeHtml(user.username || "user")}</small></span>
      </a>
    `;
  }

  function getRecentSearchesMarkup() {
    const recentResults = searchState.recentSearches.length
      ? `<div class="user-results">${searchState.recentSearches.map(renderSearchResult).join("")}</div>`
      : `<p class="recent-searches-empty">No recent searches yet.</p>`;
    return `<section class="recent-searches" aria-labelledby="recentSearchesTitle"><h3 id="recentSearchesTitle">Recent</h3>${recentResults}</section>`;
  }

  function getSearchResultsMarkup() {
    let results = "";
    if (!searchState.query) {
      results = getRecentSearchesMarkup();
    } else if (searchState.loading) {
      results = `<div class="search-loading" role="status">Searching profiles…</div>`;
    } else if (searchState.error) {
      results = `<div class="status status-error" role="alert">${escapeHtml(searchState.error)}</div>`;
    } else if (searchState.results.length) {
      results = `<div class="user-results">${searchState.results.map(renderSearchResult).join("")}</div>`;
    } else if (searchState.searched) {
      results = `<div class="panel empty-state"><div><h2>No profiles found.</h2><p class="muted">Try the beginning of another username.</p></div></div>`;
    }
    return results;
  }

  function updateSearchResults() {
    document.querySelectorAll(".search-results").forEach(function (results) {
      results.innerHTML = getSearchResultsMarkup();
    });
    document.querySelectorAll("[data-clear-search]").forEach(function (clearButton) {
      clearButton.classList.toggle("hidden", !searchState.query);
    });
  }

  function renderSearchDrawer(options) {
    const renderOptions = options || {};
    searchDrawerContent.innerHTML = `
      <div class="search-drawer-header">
        <h2 id="searchDrawerTitle">Search</h2>
        <button id="closeSearchDrawer" class="search-drawer-close" type="button" aria-label="Close search">
          <span class="search-close-icon" aria-hidden="true"></span>
        </button>
      </div>
      <form id="profileSearchForm" class="search-form search-drawer-form" role="search">
        <label class="sr-only" for="profileSearchInput">Search usernames</label>
        <div class="search-input-wrap">
          <input id="profileSearchInput" name="query" type="search" autocomplete="off" value="${escapeHtml(searchState.query)}" placeholder="Search" maxlength="33" required />
          <button class="search-clear-button${searchState.query ? "" : " hidden"}" data-clear-search type="button" aria-label="Clear search">
            <span class="search-close-icon" aria-hidden="true"></span>
          </button>
        </div>
      </form>
      <div class="search-results" aria-live="polite">${getSearchResultsMarkup()}</div>
    `;

    document.getElementById("closeSearchDrawer").addEventListener("click", closeSearchDrawer);
    document.getElementById("profileSearchForm").addEventListener("submit", handleProfileSearch);
    document.getElementById("profileSearchInput").addEventListener("input", handleProfileSearchInput);
    searchDrawerContent.querySelector("[data-clear-search]").addEventListener("click", clearProfileSearch);
    searchDrawerContent.querySelector(".search-results").addEventListener("click", function (event) {
      const result = event.target.closest("[data-search-user-id]");
      if (result) {
        const userId = result.getAttribute("data-search-user-id");
        const user = searchState.results.concat(searchState.recentSearches).find(function (candidate) {
          return String(candidate.id) === String(userId);
        });
        rememberRecentProfileSearch(user);
        closeSearchDrawer();
      }
    });

    if (renderOptions.focus !== false) {
      window.requestAnimationFrame(function () {
        const input = document.getElementById("profileSearchInput");
        if (input && searchDrawerOpen) {
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        }
      });
    }
  }

  async function loadSyncedRecentProfileSearches() {
    if (!currentUser) {
      return;
    }
    const state = searchState;
    const generation = sessionGeneration;
    const viewerId = currentUser.id;
    const requestId = state.recentRequestId + 1;
    state.recentRequestId = requestId;

    try {
      const payload = await requestJson(searchConfig.recentUsersPath || "/ios/users/me/recent-searches");
      if (searchState !== state || state.recentRequestId !== requestId || sessionGeneration !== generation || !currentUser || String(currentUser.id) !== String(viewerId)) {
        return;
      }
      const syncedUsers = normalizeRecentProfileSearches(payload);
      if (!syncedUsers) {
        throw new ApiError("Recent profile searches returned an unexpected response.", 500, payload);
      }
      setRecentProfileSearches(syncedUsers);
      if (searchDrawerOpen && !state.query) {
        updateSearchResults();
      }
    } catch (error) {
      // The cached account-scoped list remains visible if the server is
      // temporarily unavailable.
    }
  }

  function openSearchDrawer(options) {
    if (!currentUser) {
      return;
    }
    searchDrawerOpen = true;
    renderSearchDrawer(options);
    searchDrawer.inert = false;
    searchDrawer.setAttribute("aria-hidden", "false");
    window.requestAnimationFrame(function () {
      if (searchDrawerOpen) {
        searchDrawer.classList.add("is-open");
      }
    });
    syncShell(getRoute());
    loadSyncedRecentProfileSearches();
  }

  function closeSearchDrawer() {
    if (!searchDrawerOpen) {
      return;
    }
    searchDrawerOpen = false;
    searchDrawer.classList.remove("is-open");
    searchDrawer.setAttribute("aria-hidden", "true");
    searchDrawer.inert = true;
    syncShell(getRoute());
  }

  function normalizeProfileSearchQuery(value) {
    return String(value || "").trim().replace(/^@+/, "");
  }

  function validateProfileSearchQuery(query) {
    if (!query || query.length > 32 || !/^[A-Za-z0-9._-]+$/.test(query)) {
      return query ? "Use 1–32 letters, numbers, periods, underscores, or dashes." : "";
    }
    return "";
  }

  function clearProfileSearch() {
    window.clearTimeout(searchDebounceTimer);
    searchState.requestId += 1;
    searchState.query = "";
    searchState.results = [];
    searchState.loading = false;
    searchState.searched = false;
    searchState.error = "";
    const input = document.getElementById("profileSearchInput");
    if (input) {
      input.value = "";
    }
    updateSearchResults();
    if (input) {
      input.focus();
    }
  }

  function handleProfileSearchInput(event) {
    window.clearTimeout(searchDebounceTimer);
    const query = normalizeProfileSearchQuery(event.currentTarget.value);
    const validationError = validateProfileSearchQuery(query);

    searchState.requestId += 1;
    searchState.query = query;
    searchState.results = [];
    searchState.loading = Boolean(query && !validationError);
    searchState.searched = Boolean(query);
    searchState.error = validationError;
    updateSearchResults();

    if (!query || validationError) {
      return;
    }

    searchDebounceTimer = window.setTimeout(function () {
      searchProfiles(query);
    }, 250);
  }

  function handleProfileSearch(event) {
    event.preventDefault();
    window.clearTimeout(searchDebounceTimer);
    const query = normalizeProfileSearchQuery(event.currentTarget.elements.query.value);
    const validationError = validateProfileSearchQuery(query);

    if (!query || validationError) {
      searchState.requestId += 1;
      searchState.query = query;
      searchState.results = [];
      searchState.loading = false;
      searchState.searched = Boolean(query);
      searchState.error = validationError;
      updateSearchResults();
      return;
    }

    searchProfiles(query);
  }

  async function searchProfiles(query) {
    const state = searchState;
    const generation = sessionGeneration;
    const userId = currentUser && currentUser.id;
    const requestId = state.requestId + 1;
    state.requestId = requestId;
    state.query = query;
    state.loading = true;
    state.searched = true;
    state.error = "";
    updateSearchResults();

    try {
      const url = new URL(getApiUrl(searchConfig.usersPath || "/ios/users/search"));
      url.searchParams.set("q", query);
      const payload = await requestJson(url.toString());
      if (searchState !== state || state.requestId !== requestId || sessionGeneration !== generation || !currentUser || String(currentUser.id) !== String(userId)) {
        return;
      }
      if (!Array.isArray(payload)) {
        throw new ApiError("Profile search returned an unexpected response.", 500, payload);
      }
      state.results = payload.filter(function (user) {
        return user && user.id != null && typeof user.username === "string" && user.username.length > 0;
      }).map(function (user) {
        return { id: user.id, username: user.username, profilePhotoUrl: user.profilePhotoUrl };
      });
    } catch (error) {
      if (searchState === state && state.requestId === requestId) {
        state.results = [];
        state.error = error.message || "Unable to search profiles right now.";
      }
    } finally {
      if (searchState === state && state.requestId === requestId) {
        state.loading = false;
        if (searchDrawerOpen || getRoute() === routes.search) {
          updateSearchResults();
        }
      }
    }
  }

  function renderProfileClip(clip) {
    return `
      <article class="profile-clip">
        ${renderClipThumbnail(clip)}
        <div class="profile-clip-copy">
          <h3 title="${escapeHtml(clip.name || "Untitled soundbite")}">${escapeHtml(clip.name || "Untitled soundbite")}</h3>
        </div>
      </article>
    `;
  }

  function closeProfileEditor() {
    const dialog = document.getElementById("profileEditor");
    if (dialog) dialog.dismiss();
  }

  async function prepareAvatar(file) {
    await window.UploadLimits.validatePhoto(file);
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 16000000) throw new Error("Choose a photo up to 16 megapixels.");
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1024;
      const context = canvas.getContext("2d");
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 1024, 1024);
      return await new Promise(function (resolve, reject) {
        canvas.toBlob(function (blob) { blob ? resolve(blob) : reject(new Error("Couldn’t prepare this photo.")); }, "image/jpeg", 0.9);
      });
    } finally { URL.revokeObjectURL(url); }
  }

  function openProfileEditor() {
    if (!currentUser || document.getElementById("profileEditor")) return;
    const userId = currentUser.id;
    const generation = sessionGeneration;
    const user = profileState.user || currentUser;
    let original = user.username || "";
    let photo = null;
    let preview = "";
    let busy = false;
    let preparing = false;
    let photoRevision = 0;
    let availability = "unchanged";
    const dialog = document.createElement("dialog");
    dialog.id = "profileEditor";
    dialog.className = "profile-editor";
    dialog.setAttribute("aria-labelledby", "profileEditorTitle");
    dialog.innerHTML = `
      <button class="clip-viewer-close" type="button" aria-label="Close edit profile"></button>
      <h2 id="profileEditorTitle">Edit profile</h2>
      <form class="profile-editor-form">
        <div id="editPhotoPreview">${avatarMarkup(user, original, "profile-avatar")}</div>
        <label class="secondary-button profile-photo-picker">Change profile picture<input id="editPhoto" type="file" accept="image/jpeg,image/png,image/webp" class="sr-only"></label>
        <label for="editUsername">@username</label>
        <input id="editUsername" type="text" maxlength="32" autocomplete="username" spellcheck="false" value="${escapeHtml(original)}" aria-describedby="editUsernameStatus">
        <p id="editUsernameStatus" class="muted" role="status" aria-live="polite">Current username</p>
        <p id="editProfileError" role="alert"></p>
        <button class="primary-button" id="applyProfile" type="submit" disabled>Apply</button>
      </form>`;
    document.body.appendChild(dialog);
    const input = dialog.querySelector("#editUsername");
    const apply = dialog.querySelector("#applyProfile");
    const error = dialog.querySelector("#editProfileError");
    const photoInput = dialog.querySelector("#editPhoto");
    const active = function () { return dialog.isConnected && generation === sessionGeneration && currentUser && String(currentUser.id) === String(userId); };
    const update = function () {
      apply.disabled = busy || preparing || !["available", "unchanged"].includes(availability);
      apply.textContent = busy ? "Applying…" : "Apply";
      input.disabled = photoInput.disabled = busy;
      dialog.querySelector(".clip-viewer-close").disabled = busy;
    };
    let checker;
    function makeChecker() {
      return window.ProfileEditor.createUsernameChecker(original, function (username) {
        return requestJson("/ios/check-username?username=" + encodeURIComponent(username));
      }, function (status, message) {
        availability = status;
        dialog.querySelector("#editUsernameStatus").textContent = message;
        dialog.querySelector("#editUsernameStatus").classList.toggle("is-taken", status === "taken");
        input.setAttribute("aria-invalid", String(status === "taken" || status === "invalid"));
        update();
      });
    }
    checker = makeChecker();
    dialog.dismiss = function () {
      checker.cancel();
      ++photoRevision;
      if (preview) URL.revokeObjectURL(preview);
      dialog.close();
      dialog.remove();
      bindVerificationPrompt();
    const editButton = document.getElementById("editProfile");
      if (editButton) editButton.focus();
    };
    dialog.querySelector(".clip-viewer-close").addEventListener("click", function () { if (!busy) dialog.dismiss(); });
    dialog.addEventListener("cancel", function (event) { event.preventDefault(); if (!busy) dialog.dismiss(); });
    input.addEventListener("input", function () { error.textContent = ""; checker.check(input.value); });
    photoInput.addEventListener("change", async function () {
      const file = photoInput.files[0];
      if (!file) return;
      const revision = ++photoRevision;
      preparing = true;
      error.textContent = "";
      update();
      try {
        if (file.size > 20 * 1024 * 1024) throw new Error("Choose a photo smaller than 20 MB.");
        const blob = await prepareAvatar(file);
        if (!active() || revision !== photoRevision) return;
        photo = blob;
        if (preview) URL.revokeObjectURL(preview);
        preview = URL.createObjectURL(blob);
        dialog.querySelector("#editPhotoPreview").innerHTML = `<span class="avatar profile-avatar"><img src="${preview}" alt="New profile picture preview"></span>`;
      } catch (err) {
        if (active() && revision === photoRevision) error.textContent = err.message || "Choose a supported image.";
      } finally {
        if (active() && revision === photoRevision) { preparing = false; update(); }
      }
    });
    function mergeUser(changes) {
      Object.assign(currentUser, changes);
      if (profileState.user && String(profileState.user.id) === String(userId)) Object.assign(profileState.user, changes);
      creatorCache.clear();
      syncShell(getRoute());
      renderProfile();
    }
    dialog.querySelector("form").addEventListener("submit", async function (event) {
      event.preventDefault();
      if (apply.disabled || !active()) return;
      // Applying an unchanged profile is a local dismiss, never an API call.
      if (input.value.trim() === original && !photo) {
        dialog.dismiss();
        return;
      }
      busy = true;
      error.textContent = "";
      update();
      let savedName = false;
      try {
        const username = input.value.trim();
        if (username !== original) {
          await requestJson("/ios/users/" + encodeURIComponent(userId), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: username }) });
          if (!active()) return;
          original = username;
          savedName = true;
          checker.cancel();
          checker = makeChecker();
          availability = "unchanged";
          mergeUser({ username: username });
        }
        if (photo) {
          const form = new FormData();
          form.append("file", photo, "avatar.jpg");
          const result = await requestJson("/ios/profile-photo", { method: "POST", headers: { "X-User-Id": String(userId) }, body: form });
          if (!active()) return;
          const photoUrl = getSafeMediaUrl(result && result.profilePhotoUrl);
          if (!photoUrl) throw new Error("Photo uploaded, but its URL was missing. Reload your profile to check it.");
          const refreshed = new URL(photoUrl);
          refreshed.searchParams.set("t", String(Date.now()));
          mergeUser({ profilePhotoUrl: refreshed.href });
          photo = null;
        }
        dialog.dismiss();
      } catch (err) {
        if (!active()) return;
        if (err.status === 409) {
          availability = "taken";
          dialog.querySelector("#editUsernameStatus").textContent = "Username already taken";
          dialog.querySelector("#editUsernameStatus").classList.add("is-taken");
          input.setAttribute("aria-invalid", "true");
        }
        error.textContent = (savedName ? "Username saved. Photo update failed: " : "") + (err.message || "Couldn’t update your profile. Try again.");
      } finally { if (active()) { busy = false; update(); } }
    });
    update();
    dialog.showModal();
    input.focus();
  }

  async function shareProfile(userId) {
    const url = new URL(window.location.href);
    url.search = "";
    url.hash = getProfileRoute(userId);
    const generation = sessionGeneration;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url.href);
      } else {
        const field = document.createElement("textarea");
        field.value = url.href;
        field.className = "clipboard-copy-field";
        field.setAttribute("readonly", "");
        document.body.appendChild(field);
        const previousFocus = document.activeElement;
        try {
          field.select();
          field.setSelectionRange(0, field.value.length);
          if (!document.execCommand("copy")) throw new Error("Clipboard unavailable");
        } finally {
          field.remove();
          if (previousFocus && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
        }
      }
      if (generation === sessionGeneration) showToast("Copied to clipboard");
    } catch (_) {
      if (generation === sessionGeneration) showToast("Couldn’t copy link. Try again.");
    }
  }

  function profileIcon(name) {
    const paths = {
      follow: '<circle cx="9" cy="8" r="4"/><path d="M2 21v-2a7 7 0 0 1 14 0v2m3-14v6m-3-3h6"/>',
      following: '<circle cx="9" cy="8" r="4"/><path d="M2 21v-2a7 7 0 0 1 14 0v2m0-10 2 2 4-4"/>',
      share: '<path d="M12 16V3m-5 5 5-5 5 5M5 13v8h14v-8"/>',
      edit: '<path d="m16 3 5 5-12 12-6 1 1-6L16 3Zm-3 3 5 5"/>',
      settings: '<path d="m9 3-1 3-3 1-2 4 2 2v3l3 2 1 3h6l1-3 3-2v-3l2-2-2-4-3-1-1-3Z"/><circle cx="12" cy="12" r="3"/>',
      report: '<path d="M5 21V3m0 1c5-4 9 4 14 0v10c-5 4-9-4-14 0"/>'
    };
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
  }

  function renderProfile() {
    const state = profileState;
    const targetUserId = state.userId || (currentUser && String(currentUser.id)) || "";
    const isOwnProfile = currentUser && String(currentUser.id) === String(targetUserId);
    const knownUser = state.user || (isOwnProfile ? currentUser : null);

    if (state.blocked) {
      app.innerHTML = `<section class="page-wrap profile-page" aria-labelledby="profileTitle">
        <div class="panel profile-hero">${avatarMarkup(knownUser, knownUser && knownUser.username, "profile-avatar")}
          <div class="profile-identity"><h1 id="profileTitle" class="profile-name">${escapeHtml(knownUser && knownUser.username || "User")}</h1>
            <p class="muted">User blocked</p><button id="blockProfile" class="secondary-button" type="button" ${state.blockPending ? "disabled" : ""}>${state.blockPending ? "…" : "Unblock"}</button>
          </div>
        </div></section>`;
      document.getElementById("blockProfile").addEventListener("click", handleBlockToggle);
      return;
    }

    if (!knownUser) {
      const unavailable = Boolean(state.error);
      app.innerHTML = `
        <section class="page-wrap profile-page" aria-labelledby="profileTitle">
          <header class="page-header">
            <h1 id="profileTitle" class="page-title">${unavailable ? "Profile unavailable" : "Profile"}</h1>
          </header>
          ${unavailable
            ? `<div class="panel error-state"><div class="stack-tight"><h2>We couldn’t load this profile.</h2><p class="muted">${escapeHtml(state.error)}</p><div class="actions" style="justify-content:center"><a class="secondary-button" href="#/search">Back to Search</a><button id="retryProfile" class="primary-button" type="button">Try again</button></div></div></div>`
            : `<div class="skeleton skeleton-card" role="status" aria-label="Loading profile"></div>`}
        </section>
      `;

      const retryButton = document.getElementById("retryProfile");
      if (retryButton) {
        retryButton.addEventListener("click", function () {
          state.error = "";
          loadProfile();
        });
      }
      if (!state.loaded && !state.loading && !state.error) {
        window.queueMicrotask(loadProfile);
      }
      return;
    }

    const user = knownUser;
    const clipCount = state.clips.length;
    const followerCount = getFollowCount(state.counts, ["followerCount", "followersCount", "followers"]);
    const followingCount = getFollowCount(state.counts, ["followingCount", "followedCount", "following"]);
    const followerDisplay = state.counts ? formatCount(followerCount) : "—";
    const followingDisplay = state.counts ? formatCount(followingCount) : "—";
    const activeCollection = state.activeTab === "reposts" ? state.reposts : state.clips;
    let clipsMarkup = "";

    const collectionError = state.error || state[state.activeTab + "Error"];
    if (!state[state.activeTab + "Ready"] && !collectionError) {
      clipsMarkup = `<div class="skeleton skeleton-card" role="status" aria-label="Loading profile clips"></div>`;
    } else if (collectionError) {
      clipsMarkup = `
        <div class="panel error-state">
          <div class="stack-tight">
            <h2>We couldn’t load this profile.</h2>
            <p class="muted">${escapeHtml(collectionError)}</p>
            <div class="actions" style="justify-content:center"><button id="retryProfile" class="primary-button" type="button">Try again</button></div>
          </div>
        </div>
      `;
    } else if (activeCollection.length) {
      clipsMarkup = `<div class="clip-grid-shell"><div class="clip-grid">${activeCollection.map(function (clip) {
        return renderProfileClip(clip);
      }).join("")}</div></div>`;
    } else {
      const emptyTitle = state.activeTab === "reposts" ? "No reposts yet" : "No posts yet";
      clipsMarkup = `
        <div class="empty-state">
          <div class="stack-tight">
            <h2>${escapeHtml(emptyTitle)}</h2>
          </div>
        </div>
      `;
    }

    app.innerHTML = `
      <section class="page-wrap profile-page" aria-labelledby="profileTitle">
        <div class="panel profile-hero">
          <div class="profile-overview">
            ${avatarMarkup(user, user.username, "profile-avatar")}
            <div class="profile-identity">
              <h1 id="profileTitle" class="profile-name">${escapeHtml(user.username || "Voxxly creator")}</h1>
              <p class="profile-handle">@${escapeHtml(user.username || "creator")}</p>
            </div>
            <div class="profile-stats" aria-label="Profile statistics">
              <div class="profile-stat"><strong>${formatCount(clipCount)}</strong><span>Posts</span></div>
              <a class="profile-stat" href="${routes.connections}?userId=${encodeURIComponent(targetUserId)}&type=followers"><strong>${followerDisplay}</strong><span>Followers</span></a>
              <a class="profile-stat" href="${routes.connections}?userId=${encodeURIComponent(targetUserId)}&type=following"><strong>${followingDisplay}</strong><span>Following</span></a>
            </div>
          </div>
          <div class="profile-actions${isOwnProfile ? "" : " profile-actions-with-report"}">
            ${isOwnProfile
              ? `<button id="editProfile" class="secondary-button" type="button">${profileIcon("edit")}<span>Edit profile</span></button><a class="secondary-button" href="#/settings">${profileIcon("settings")}<span>Settings</span></a>`
              : `<button id="followProfile" class="${state.following ? "secondary-button" : "primary-button"} follow-button" type="button" aria-pressed="${state.following}" ${!state.loaded || !state.followStateKnown || state.followPending || state.blockPending ? "disabled" : ""}>${profileIcon(state.following ? "following" : "follow")}<span>${state.following ? "Following" : "Follow"}</span></button><button id="shareProfile" class="secondary-button" type="button">${profileIcon("share")}<span>Share</span></button><button id="reportProfile" class="profile-report-button" type="button" aria-label="Report account" title="Report account">${profileIcon("report")}</button>`}
          </div>
        </div>
        ${isOwnProfile && currentUser.emailConfirmed !== true ? verificationPrompt() : ""}
        <section class="profile-section" aria-labelledby="profileClipsTitle">
          <div class="profile-section-head">
            <nav class="profile-tabs" aria-label="Profile clips">
              <a class="profile-tab${state.activeTab === "posts" ? " is-active" : ""}" href="${escapeHtml(getProfileRoute(targetUserId))}" ${state.activeTab === "posts" ? 'aria-current="page"' : ""}>Posts <span>${formatCount(state.clips.length)}</span></a>
              <a class="profile-tab${state.activeTab === "reposts" ? " is-active" : ""}" href="${escapeHtml(getProfileRoute(targetUserId, "reposts"))}" ${state.activeTab === "reposts" ? 'aria-current="page"' : ""}>Reposts <span>${formatCount(state.reposts.length)}</span></a>
            </nav>
            <h2 id="profileClipsTitle" class="sr-only">${state.activeTab === "reposts" ? "Reposted clips" : "Posted clips"}</h2>
          </div>
          ${clipsMarkup}
        </section>
      </section>
    `;

    const retryButton = document.getElementById("retryProfile");
    if (retryButton) {
      retryButton.addEventListener("click", function () {
        state.error = "";
        loadProfile();
      });
    }

    bindVerificationPrompt();
    const editButton = document.getElementById("editProfile");
    if (editButton) editButton.addEventListener("click", openProfileEditor);
    const shareButton = document.getElementById("shareProfile");
    if (shareButton) shareButton.addEventListener("click", () => shareProfile(targetUserId));
    const reportButton = document.getElementById("reportProfile");
    if (reportButton) reportButton.addEventListener("click", event => openReport({ type: "account", id: targetUserId }, reportButton, event.detail === 0));
    const followButton = document.getElementById("followProfile");
    if (followButton) {
      followButton.addEventListener("click", handleFollowToggle);
    }

    if (!profileState.loaded && !profileState.loading && !profileState.error) {
      window.queueMicrotask(loadProfile);
    }
    bindClipThumbnailErrors();
    bindClipViewerLinks(activeCollection);
  }

  async function loadProfile() {
    if (!currentUser || profileState.loading || !profileState.userId) {
      return;
    }

    const state = profileState;
    const generation = sessionGeneration;
    const viewerId = currentUser.id;
    const targetUserId = state.userId;
    const repostsVersion = state.repostsVersion;
    const isCurrentRequest = function () {
      return profileState === state && sessionGeneration === generation && currentUser && String(currentUser.id) === String(viewerId) && state.userId === String(targetUserId);
    };
    state.loading = true;
    state.error = "";
    if (getRoute() === routes.profile) {
      renderProfile();
    }

    const userPath = fillPathTemplate(profileConfig.userPathTemplate || "/ios/users/{userId}", { userId: targetUserId });
    const clipsPath = fillPathTemplate(profileConfig.clipsPathTemplate || "/ios/users/{userId}/clips", { userId: targetUserId });
    const repostedPath = fillPathTemplate(profileConfig.repostedClipsPathTemplate || "/ios/users/{userId}/reposted-clips", { userId: targetUserId });
    const countsPath = fillPathTemplate(profileConfig.followCountsPathTemplate || "/ios/users/{userId}/follow-counts", { userId: targetUserId });
    const followStatePath = fillPathTemplate(socialConfig.followStatePathTemplate || "/ios/users/{viewerId}/follows/{creatorId}", { viewerId: viewerId, creatorId: targetUserId });

    try {
      if (String(targetUserId) !== String(viewerId)) {
        const blockedUsers = await requestJson("/me/blocked-users");
        if (!isCurrentRequest()) return;
        if (!Array.isArray(blockedUsers)) throw new Error("Couldn’t load this profile.");
        const blockedUser = blockedUsers.find(user => String(user.id) === String(targetUserId));
        if (blockedUser) {
          state.user = blockedUser;
          state.blocked = true;
          state.clips = [];
          state.reposts = [];
          state.loaded = true;
          return;
        }
      }
      const own = String(targetUserId) === String(viewerId);
      const user = own ? currentUser : await requestJson(userPath);
      if (!isCurrentRequest()) return;
      if (String(user?.id) !== String(targetUserId)) throw new Error("Unable to load this profile.");
      state.user = {id:user.id, username:user.username, profilePhotoUrl:user.profilePhotoUrl};
      async function collection(tab, path) {
        state[tab + "Error"] = "";
        try {
          const clips = await requestJson(path);
          if (!isCurrentRequest()) return;
          if (!Array.isArray(clips)) throw new Error("Unable to load this collection.");
          if (tab === "posts") state.clips = normalizeClipList(clips);
          else if (state.repostsVersion === repostsVersion) state.reposts = normalizeClipList(clips);
          state[tab + "Ready"] = true;
        } catch (error) {
          if (!isCurrentRequest()) return;
          state[tab + "Error"] = error.message || "Unable to load this collection.";
        }
        if (getRoute() === routes.profile && state.activeTab === tab) renderProfile();
      }
      await Promise.all([
        collection("posts", clipsPath), collection("reposts", repostedPath),
        requestJson(countsPath).then(counts => { if (isCurrentRequest()) state.counts = counts; }, () => {}),
        own ? null : requestJson(followStatePath).then(status => {
          if (!isCurrentRequest() || typeof status?.following !== "boolean") return;
          state.followStateKnown = true;
          state.following = status.following;
        }, () => {})
      ]);
      if (isCurrentRequest()) state.loaded = true;
    } catch (error) {
      if (isCurrentRequest()) {
        state.error = error.message || "Unable to load this profile.";
      }
    } finally {
      state.loading = false;
      if (isCurrentRequest() && getRoute() === routes.profile) {
        renderProfile();
      }
    }
  }

  function invalidateBlockedContent() {
    feedRequests.forEach(controller => controller.abort());
    feedRequests.clear();
    if (feedState.queue) feedState.queue.destroy();
    if (feedPool) { feedPool.destroy(); feedPool = null; }
    feedState = createFeedState();
    feedWatchRecords = new Map();
    creatorCache.clear();
    socialState = createSocialState();
    searchState = createSearchState();
    connectionsState = createConnectionsState();
  }

  async function handleBlockToggle() {
    const state = profileState;
    if (!currentUser || !state.user || state.blockPending || state.followPending || state.userId === String(currentUser.id)) return;
    const generation = sessionGeneration;
    const wasBlocked = state.blocked;
    state.blockPending = true;
    window.clearTimeout(toastTimer);
    toastRegion.innerHTML = "";
    renderProfile();
    try {
      await requestJson("/users/" + encodeURIComponent(state.userId) + "/block", { method: wasBlocked ? "DELETE" : "POST" });
      if (generation !== sessionGeneration) return;
      invalidateBlockedContent();
      if (profileState === state) {
        state.blocked = !wasBlocked;
        state.following = false;
        state.counts = null;
        state.clips = [];
        state.reposts = [];
        state.loaded = !wasBlocked;
        state.error = "";
      }
    } catch (_) {
      if (generation === sessionGeneration) showToast(wasBlocked ? "Couldn’t unblock user." : "Couldn’t block user.");
    } finally {
      state.blockPending = false;
      if (profileState === state && generation === sessionGeneration && getRoute() === routes.profile) {
        renderProfile();
        const button = document.getElementById("blockProfile");
        if (button) button.focus({ preventScroll: true });
      } else if (generation === sessionGeneration) {
        // Navigation can finish before the mutation does; refresh the visible cache too.
        render();
      }
    }
  }

  async function handleFollowToggle() {
    if (!currentUser || profileState.blocked || profileState.blockPending || !profileState.followStateKnown || profileState.followPending || !profileState.userId || String(profileState.userId) === String(currentUser.id)) {
      return;
    }

    const state = profileState;
    const generation = sessionGeneration;
    const viewerId = currentUser.id;
    const targetUserId = state.userId;
    const wasFollowing = state.following;
    const activeButton = document.getElementById("followProfile");
    state.followPending = true;
    if (activeButton) {
      activeButton.disabled = true;
      activeButton.setAttribute("aria-busy", "true");
    }

    try {
      const payload = await requestJson(socialConfig.followPath || "/ios/follows", {
        method: wasFollowing ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json" },
        retryForbidden: false,
        body: JSON.stringify({ followerUserId: Number(viewerId), followedUserId: Number(targetUserId) })
      });
      if (profileState !== state || sessionGeneration !== generation || !currentUser || String(currentUser.id) !== String(viewerId)) {
        return;
      }
      state.following = payload && typeof payload.following === "boolean" ? payload.following : !wasFollowing;
      if (state.counts) {
        const currentCount = getFollowCount(state.counts, ["followerCount", "followersCount", "followers"]);
        const followDelta = Number(state.following) - Number(wasFollowing);
        state.counts = { ...state.counts, followerCount: Math.max(0, currentCount + followDelta) };
      }
      const cachedListChanged = (
        connectionsState.userId === String(targetUserId) && connectionsState.type === "followers"
      ) || (
        connectionsState.userId === String(viewerId) && connectionsState.type === "following"
      );
      if (cachedListChanged) {
        connectionsState = createConnectionsState(connectionsState.userId, connectionsState.type);
      }
      showToast(state.following ? `Following @${state.user.username}.` : `Unfollowed @${state.user.username}.`);
    } catch (error) {
      showToast(error.message || "Unable to update this follow right now.");
    } finally {
      if (profileState === state) {
        state.followPending = false;
        if (getRoute() === routes.profile) {
          renderProfile();
          window.requestAnimationFrame(function () {
            const nextButton = document.getElementById("followProfile");
            if (nextButton) {
              nextButton.focus({ preventScroll: true });
            }
          });
        }
      }
    }
  }

  function renderConnectionRow(user) {
    return `
      <a class="user-result" href="${escapeHtml(getProfileRoute(user.id))}">
        ${avatarMarkup(user, user.username, "user-result-avatar")}
        <span><strong>${escapeHtml(user.username || "Voxxly user")}</strong><small>@${escapeHtml(user.username || "user")}</small></span>
      </a>
    `;
  }

  function renderConnections() {
    const state = connectionsState;
    const ownerName = (state.owner && state.owner.username) || "profile";
    const label = state.type === "following" ? "Following" : "Followers";
    let content = "";
    if (state.loading && !state.loaded) {
      content = `<div class="search-loading" role="status">Loading ${label.toLowerCase()}…</div>`;
    } else if (state.error) {
      content = `
        <div class="panel error-state">
          <div class="stack-tight">
            <h2>We couldn’t load this list.</h2>
            <p class="muted">${escapeHtml(state.error)}</p>
            <div class="actions" style="justify-content:center"><button id="retryConnections" class="primary-button" type="button">Try again</button></div>
          </div>
        </div>
      `;
    } else if (state.items.length) {
      content = `<div class="user-results">${state.items.map(renderConnectionRow).join("")}</div>`;
    } else if (state.loaded) {
      content = `<div class="panel empty-state"><div><h2>No ${label.toLowerCase()} yet.</h2><p class="muted">This list will update as connections are made.</p></div></div>`;
    }

    app.innerHTML = `
      <section class="page-wrap connections-page" aria-labelledby="connectionsTitle">
        <a class="back-link" href="${escapeHtml(getProfileRoute(state.userId))}">Back to @${escapeHtml(ownerName)}</a>
        <header class="page-header">
          <h1 id="connectionsTitle" class="page-title">${label}</h1>
        </header>
        ${content}
      </section>
    `;

    const retryButton = document.getElementById("retryConnections");
    if (retryButton) {
      retryButton.addEventListener("click", function () {
        state.error = "";
        loadConnections();
      });
    }

    if (!state.loaded && !state.loading && !state.error) {
      window.queueMicrotask(loadConnections);
    }
  }

  async function loadConnections() {
    if (!currentUser || connectionsState.loading || !connectionsState.userId) {
      return;
    }
    const state = connectionsState;
    const generation = sessionGeneration;
    const viewerId = currentUser.id;
    const userId = state.userId;
    const isCurrentRequest = function () {
      return connectionsState === state && sessionGeneration === generation && currentUser && String(currentUser.id) === String(viewerId);
    };
    state.loading = true;
    state.error = "";
    renderConnections();

    const userPath = fillPathTemplate(profileConfig.userPathTemplate || "/ios/users/{userId}", { userId: userId });
    const listTemplate = state.type === "following"
      ? (profileConfig.followingPathTemplate || "/ios/users/{userId}/following")
      : (profileConfig.followersPathTemplate || "/ios/users/{userId}/followers");
    const listPath = fillPathTemplate(listTemplate, { userId: userId });

    try {
      const results = await Promise.all([
        String(userId) === String(viewerId) ? Promise.resolve(currentUser) : requestJson(userPath),
        requestJson(listPath)
      ]);
      if (!isCurrentRequest()) {
        return;
      }
      if (!Array.isArray(results[1])) {
        throw new ApiError("This connection list returned an unexpected response.", 500, results[1]);
      }
      state.owner = { id: results[0].id, username: results[0].username, profilePhotoUrl: results[0].profilePhotoUrl };
      state.items = results[1].map(function (user) {
        return { id: user.id, username: user.username, profilePhotoUrl: user.profilePhotoUrl };
      });
      state.loaded = true;
    } catch (error) {
      if (isCurrentRequest()) {
        state.error = error.message || "Unable to load this connection list.";
      }
    } finally {
      state.loading = false;
      if (isCurrentRequest() && getRoute() === routes.connections) {
        renderConnections();
      }
    }
  }

  function renderSettings() {
    const generation = sessionGeneration;
    settingsCleanup = window.VoxxlySettings.mount(app, {
      user: currentUser,
      request: requestJson,
      escape: escapeHtml,
      avatar: avatarMarkup,
      onSourceChanged: function (value) { if (generation === sessionGeneration && currentUser) currentUser.preferredSource = value; },
      onAccountDeleted: function () {
        if (generation !== sessionGeneration) return;
        pendingProtectedHash = "";
        clearSession();
        authNotice = { type: "success", message: "Your account has been deleted." };
        navigate(routes.login);
      },
      onUnblock: function () {
        if (generation !== sessionGeneration) return;
        invalidateBlockedContent();
        profileState = createProfileState(profileState.userId);
        if (getRoute() !== routes.settings) render();
      }
    });
  }

  const optionalAssets = document.currentScript.dataset;
  const loadingAssets = new Map();
  let routeVersion = 0;

  function loadAsset(url, style = false) {
    if (!loadingAssets.has(url)) {
      loadingAssets.set(url, new Promise((resolve, reject) => {
        const element = document.createElement(style ? "link" : "script");
        if (style) { element.rel = "stylesheet"; element.href = url; }
        else element.src = url;
        element.onload = resolve;
        element.onerror = () => { loadingAssets.delete(url); element.remove(); reject(new Error("Asset unavailable.")); };
        document.head.append(element);
      }));
    }
    return loadingAssets.get(url);
  }

  function loadPanel(assets, mount) {
    const version = routeVersion, generation = sessionGeneration;
    const active = () => version === routeVersion && generation === sessionGeneration && currentUser;
    app.innerHTML = '<div role="status">Loading…</div>';
    Promise.all(assets).then(() => {
      if (!active()) return;
      mount();
      focusPageHeading();
    }).catch(() => {
      if (!active()) return;
      app.innerHTML = '<p>Couldn’t load this page.</p><button type="button">Try again</button>';
      app.querySelector("button").onclick = render;
    });
  }

  function render() {
    restoreSignupStep = null;
    routeVersion++;
    if (analyticsCleanup) { analyticsCleanup(); analyticsCleanup = null; }
    const toolsDialog = document.getElementById("clipTools");
    if (toolsDialog) { toolsDialog.close(); toolsDialog.remove(); }
    // Keep settings state (including unsent support drafts) across its nested routes.
    if (settingsCleanup && currentUser && activeRoute === routes.settings && getRoute() === routes.settings) {
      settingsCleanup.updateRoute();
      return;
    }
    if (settingsCleanup) { settingsCleanup(); settingsCleanup = null; }
    closeProfileEditor();
    closeVideoReport();
    closeClipViewer({ restoreFocus: false });
    let route = getRoute();
    if (!route) {
      navigate(currentUser ? routes.feed : routes.login);
      return;
    }

    if (!currentUser && protectedRoutes.has(route)) {
      pendingProtectedHash = window.location.hash;
      navigate(routes.login);
      return;
    }

    if (currentUser && (route === routes.login || route === routes.signup)) {
      navigate(routes.feed);
      return;
    }

    if (currentUser && route === routes.search) {
      openSearchDrawer();
      navigate(activeRoute && activeRoute !== routes.search ? activeRoute : routes.feed);
      return;
    }

    if (activeRoute === routes.feed && route !== routes.feed) {
      cleanupFeedObservers(true);
    }

    if (activeRoute === routes.search && route !== routes.search) {
      window.clearTimeout(searchDebounceTimer);
      searchState.requestId += 1;
      searchState.loading = false;
    }

    if (route === routes.feed) {
      const nextSharedClipId = getHashQueryParam("clip");
      if (String(nextSharedClipId || "") !== String(feedState.sharedClipId || "")) {
        if (activeRoute === routes.feed) {
          cleanupFeedObservers(true);
        }
        feedState = createFeedState(nextSharedClipId);
        feedWatchRecords = new Map();
      }
    }

    if (route === routes.profile && currentUser) {
      const targetUserId = getHashQueryParam("userId") || String(currentUser.id);
      const targetTab = getHashQueryParam("tab") === "reposts" ? "reposts" : "posts";
      if (profileState.userId !== String(targetUserId)) {
        profileState = createProfileState(targetUserId);
      }
      profileState.activeTab = targetTab;
    }

    if (route === routes.connections && currentUser) {
      const targetUserId = getHashQueryParam("userId") || String(currentUser.id);
      const listType = getHashQueryParam("type") === "following" ? "following" : "followers";
      if (connectionsState.userId !== String(targetUserId) || connectionsState.type !== listType) {
        connectionsState = createConnectionsState(targetUserId, listType);
      }
    }

    if (route !== routes.resetPassword) passwordResetSecret = "";
    if (route === routes.forgotPassword && activeRoute === routes.login) {
      recoveryLogin = document.getElementById("login")?.value.trim() || "";
    } else if (route !== routes.login || activeRoute !== routes.forgotPassword) {
      recoveryLogin = "";
    }
    if ([routes.profile, routes.upload].includes(route)) window.queueMicrotask(refreshEmailConfirmation);
    activeRoute = route;
    syncShell(route);

    if ([routes.settings, routes.inbox].includes(route) && !currentUser.supportChecked) {
      app.innerHTML = '<div role="status">Loading settings…</div>';
      resolveSupport();
      return;
    }
    switch (route) {
      case routes.signup:
        renderSignup();
        break;
      case routes.forgotPassword:
        renderForgotPassword();
        break;
      case routes.confirmEmail:
        renderConfirmEmail();
        break;
      case routes.resetPassword:
        renderResetPassword();
        break;
      case routes.feed:
        renderFeed();
        break;
      case routes.saved:
        renderSaved();
        break;
      case routes.search:
        renderFeed();
        break;
      case routes.upload:
        if (!uploadState.host && currentUser) {
          uploadState.host = currentUser.username || "";
        }
        renderUpload();
        break;
      case routes.profile:
        renderProfile();
        break;
      case routes.analytics:
        creatorTracking.stop();
        creatorTracking.flush();
        loadPanel([loadAsset(optionalAssets.analytics), loadAsset(optionalAssets.analyticsStyle, true)], () => {
          analyticsCleanup = window.VoxxlyCreatorAnalytics.mount(app, { request: requestJson, escape: escapeHtml });
        });
        break;
      case routes.inbox:
        if (!(currentUser && (currentUser.admin === true || currentUser.isAdmin === true))) {
          app.innerHTML = '<section class="page-wrap"><h1>Administrators only</h1></section>';
          break;
        }
        loadPanel([loadAsset(optionalAssets.inbox)], () => {
          settingsCleanup = window.VoxxlySupportInbox.mount(app, { request: requestJson, escape: escapeHtml, toast: showToast });
        });
        break;
      case routes.settings:
        renderSettings();
        break;
      case routes.connections:
        renderConnections();
        break;
      case routes.login:
      default:
        renderLogin();
        break;
    }

    focusPageHeading();
  }

  function exitLocally(message) {
    pendingProtectedHash = "";
    clearSession();
    authNotice = {type:"info", message};
    syncShell("");
    app.replaceChildren();
    navigate(routes.login);
  }

  function handleLogout() {
    const ending = sessionId, token = refreshTokenMemory;
    exitLocally("You’ve been logged out.");
    const generation = authGeneration;
    safeStorageSet(storage, "voxxly.signout", randomId("logout"));
    if (!ending && !token) return;
    const revoke = ending ? sessionRequest("logout", {sessionId:ending})
      : requestJson(authConfig.logoutPath || "/auth/logout", {
          method:"POST", auth:false, retryAuth:false, keepalive:true, signal:AbortSignal.timeout(6000),
          headers:{"Content-Type":"application/json"}, body:JSON.stringify({refreshToken:token})
        });
    revoke.catch(() => {
      if (generation === authGeneration) showToast("Signed out here. Server sign-out couldn’t be confirmed.");
    });
  }

  window.addEventListener("storage", event => {
    if ((sessionId && event.key === sessionKey && safeStorageGet(storage, sessionKey) !== sessionId) ||
        (!sessionId && currentUser && event.key === "voxxly.signout")) {
      exitLocally("Your session changed in another tab.");
    }
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted && sessionId && sessionId !== safeStorageGet(storage, sessionKey)) {
      exitLocally("Your session ended.");
    }
  });

  brandLink.addEventListener("click", function () {
    if (currentUser) beginFeedAudioGesture();
  });

  primaryNav.addEventListener("click", function (event) {
    const link = event.target.closest("[data-route]");
    if (!link) {
      return;
    }
    if (link.getAttribute("data-route") === routes.feed) beginFeedAudioGesture();
    if (link.getAttribute("data-route") === routes.search) {
      event.preventDefault();
      openSearchDrawer();
    } else if (searchDrawerOpen) {
      closeSearchDrawer();
    }
  });
  window.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && searchDrawerOpen) {
      closeSearchDrawer();
      searchNavLink.focus();
    }
  });
  logoutButton.addEventListener("click", handleLogout);
  window.addEventListener("hashchange", function (event) {
    // A redirect can queue another event after the visitor has already moved on.
    // Ignore that stale navigation instead of rebuilding an in-progress form.
    if (!event.newURL || new URL(event.newURL).hash === window.location.hash) render();
  });
  window.addEventListener("focus", refreshEmailConfirmation);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refreshEmailConfirmation();
    if (feedPool) feedPool.suspend(document.hidden);
    if (clipViewerState && clipViewerState.pool) clipViewerState.pool.suspend(document.hidden);
    if (clipViewerState && document.hidden) clipViewerState.overlay.querySelector("[data-clip-viewer-video]").pause();
    if (document.hidden && getRoute() === routes.feed) {
      app.querySelectorAll("[data-feed-video]").forEach(function (video) {
        if (!video.paused) {
          video.pause();
        }
      });
    }
  });

  (async function initialize() {
    syncShell("");
    if (legacyRefresh || getAccessToken() || canRenew()) {
      const generation = authGeneration;
      try {
        if (legacyRefresh) {
          const data = {refreshToken:legacyRefresh, deviceId:getOrCreateDeviceId()};
          legacyRefresh = "";
          const payload = await sessionRequest("migrate", data);
          if (generation !== authGeneration) return;
          if (!storeTokens(payload)) throw new ApiError("Session ended.", 401, null);
        } else if (!getAccessToken()) await refreshAccessToken();
        currentUser = await loadSessionUser();
        uploadState.host = currentUser.username || "";
      } catch (error) {
        if (generation !== authGeneration || error.payload?.staleAuth) return;
        if (![401,403].includes(error.status) && sessionId) {
          app.innerHTML = '<section class="page-wrap"><p>Couldn’t reach your account.</p><button id="retrySession">Try again</button><button id="endSession">Log out</button></section>';
          app.querySelector("#retrySession").onclick = () => window.location.reload();
          app.querySelector("#endSession").onclick = handleLogout;
          return;
        }
        clearSession();
        authNotice = { type: "info", message: "Your session ended. Log in to continue." };
      }
    }
    render();
  })();
})();
