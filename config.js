window.APP_CONFIG = {
  apiBaseUrl: "https://dev-backend-withered-thunder-4589.fly.dev",
  auth: {
    cookieSessions: ["voxxly.ai", "www.voxxly.ai", "upload.rhapsidious.com", "rhapsidious-pages.pages.dev"].includes(location.hostname),
    loginPath: "/auth/login",
    registerPath: "/ios/users",
    refreshPath: "/auth/refresh",
    logoutPath: "/auth/logout",
    mePath: "/auth/me",
    mode: "bearer",
    accessTokenResponseField: "accessToken",
    refreshTokenResponseField: "refreshToken",
    accessTokenStorageKey: "voxxly_web_access_token",
    refreshTokenStorageKey: "voxxly_web_refresh_token",
    deviceIdStorageKey: "voxxly_web_device_id",
    authHeaderName: "Authorization",
    authScheme: "Bearer",
    withCredentials: false
  },
  uploads: {
    singlePath: "/iosclips",
    iosUserIdField: "iosUserId",
    titleField: "name",
    singleFileField: "file",
    guestCsvField: "guestCsv",
    hostField: "host",
    maxFileSizeMb: 100,
    withCredentials: false
  },
  processing: {
    statusPath: "/processing/status",
    clipIdQueryParam: "clipId",
    statusResponseField: "status",
    pollIntervalMs: 1500,
    maxPollAttempts: 16
  },
  feed: {
    // Roll back native player retention independently of the backend contract.
    playbackWindow: true,
    // Opt in only after platform/transfer qualification; preload is not a byte cap.
    speculativeNative: false,
    // Current-first, single-neighbor native attempt, including Safari. Rollback:
    // false retains visited players but does not assign upcoming video sources.
    prepareNextClip: true,
    // Prepare two clips on either side, serially, after current playback is healthy.
    prepareWindow: true,
    playbackTelemetry: false,
    // Queue v2 requires the backend schema/flag rollout; never probe legacy feed early.
    queueV2: false,
    path: "/iosclips/feed",
    interactionPath: "/iosclips/interactions",
    batchSize: 10,
    lastClipIdQueryParam: "lastClipId",
    restartQueryParam: "restart"
  },
  social: {
    savedPath: "/ios/saved-clips",
    savedListPathTemplate: "/ios/users/{userId}/saved-clips",
    repostedPath: "/ios/reposted-clips",
    repostedListPathTemplate: "/ios/users/{userId}/reposted-clips",
    followPath: "/ios/follows",
    followStatePathTemplate: "/ios/users/{viewerId}/follows/{creatorId}"
  },
  search: {
    usersPath: "/ios/users/search",
    recentUsersPath: "/ios/users/me/recent-searches"
  },
  profile: {
    clipsPathTemplate: "/ios/users/{userId}/clips",
    repostedClipsPathTemplate: "/ios/users/{userId}/reposted-clips",
    followCountsPathTemplate: "/ios/users/{userId}/follow-counts",
    followersPathTemplate: "/ios/users/{userId}/followers",
    followingPathTemplate: "/ios/users/{userId}/following",
    userPathTemplate: "/ios/users/{userId}"
  }
};
