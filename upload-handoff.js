(function () {
  "use strict";
  const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  function decode(id, text) {
    if (!validHash(id) || text.length > 6000 || !/^[\w-]+$/.test(text)) return null;
    try {
      const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
      const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(raw, c => c.charCodeAt(0))));
      if (data.version !== 1 || !Number.isSafeInteger(data.until) || !Number.isSafeInteger(data.bytes)
          || data.bytes < 1 || data.bytes > 104857600 || !validHash(data.video)
          || (data.cover != null && !validHash(data.cover))) return null;
      for (const key of ["title", "filename", "account"]) {
        if (typeof data[key] !== "string" || !data[key].trim()) return null;
      }
      for (const key of ["title", "filename", "account", "host", "guests", "youtube", "spotify"]) {
        const value = data[key];
        if (value != null && (typeof value !== "string" || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value))) return null;
      }
      return data;
    } catch { return null; }
  }

  function mount(root, { request, user, escape, id, manifest }) {
    let closed = false, timer, busy = false;
    const data = decode(id, manifest);
    const endpoint = "/me/upload-grants";
    const href = location.hash;
    const active = () => !closed && href === location.hash;
    function message(heading, note) {
      root.innerHTML = '<section class="page-wrap handoff"><h1>' + escape(heading) +
        '</h1><p class="muted">' + escape(note) + '</p><a href="#/profile" class="text-link">Go to profile</a></section>';
    }
    if (!data) return message("Invalid upload link", "Ask for a new link in the chat.");
    if (user.username !== data.account) return message("Check the account", "This request is for @" + data.account +
      ". You’re signed in as @" + user.username + ". Switch accounts and reopen the link.");
    if (user.emailConfirmed !== true) return message("Confirm your email", "Verify your email from your profile, then reopen the link.");
    const fields = [["File", data.filename], ["Cover", data.cover ? "Custom image" : "Opening frame"],
      ["Host", data.host], ["Guests", data.guests], ["YouTube", data.youtube], ["Spotify", data.spotify]];
    const rows = fields.filter(([,v]) => v).map(([label,v]) =>
      "<div><dt>" + label + "</dt><dd><bdi>" + escape(v) + "</bdi></dd></div>").join("");
    root.innerHTML = '<section class="page-wrap handoff" aria-labelledby="handoffTitle">' +
      '<h1 id="handoffTitle" tabindex="-1">Review upload</h1><p class="handoff-account">Posting as <bdi>@' + escape(user.username) + '</bdi></p>' +
      '<div class="handoff-card"><h2><bdi>' + escape(data.title) + '</bdi></h2><dl>' + rows +
      '<div><dt>Request</dt><dd class="handoff-code">' + id.slice(0,8).toUpperCase() + '</dd></div></dl></div>' +
      '<div id="handoffState" role="status" aria-live="polite">Checking approval…</div>' +
      '<div id="handoffActions"></div></section>';
    const heading = root.querySelector("h1"), state = root.querySelector("#handoffState"), actions = root.querySelector("#handoffActions");

    function button(text, action, primary) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = primary ? "primary-button" : "text-link";
      item.textContent = text;
      item.onclick = () => update(action);
      actions.append(item);
    }
    function show(receipt) {
      actions.replaceChildren();
      const expiry = Math.min(receipt.expires || data.until, data.until);
      let status = receipt.status;
      if (["WAITING","APPROVED"].includes(status) && expiry <= Date.now()/1000) status = "EXPIRED";
      if (status === "WAITING") {
        heading.textContent = "Review upload";
        state.textContent = "Check the code in your chat. Approval lets the sender upload only this clip within 15 minutes.";
        button("Approve one upload", "POST", true);
        const leave = document.createElement("a");
        leave.href = "#/profile";
        leave.className = "text-link";
        leave.textContent = "Leave without approving";
        actions.append(leave);
      } else if (status === "APPROVED") {
        heading.textContent = "Upload approved";
        state.textContent = "Tell the sender in chat that you approved. Approval ends at " +
          new Date(expiry * 1000).toLocaleTimeString([], {hour:"numeric", minute:"2-digit"}) + ".";
        button("Cancel approval", "DELETE", false);
        timer = setTimeout(() => update("GET"), 7000);
      } else if (status === "SUBMITTED") {
        heading.textContent = "Clip submitted";
        state.textContent = "Follow its progress on your profile.";
        actions.innerHTML = '<a class="primary-button" href="#/profile">View profile</a>';
      } else if (status === "CANCELLED" || status === "EXPIRED") {
        heading.textContent = status === "CANCELLED" ? "Approval cancelled" : "Approval expired";
        state.textContent = "This link can’t be used again. Ask for a new one in the chat.";
      } else throw new Error("Invalid status");
    }

    async function update(method) {
      if (busy || !active()) return;
      busy = true;
      clearTimeout(timer);
      actions.querySelectorAll("button").forEach(b => { b.disabled = true; });
      try {
        const options = {method, retryForbidden:false, signal:AbortSignal.timeout(15000)};
        if (method === "POST") {
          options.headers = {"Content-Type":"application/json"};
          options.body = JSON.stringify({id, manifest});
        }
        const result = await request(method === "POST" ? endpoint : endpoint + "/" + id, options);
        if (!active()) return;
        if (result.fingerprint && result.fingerprint !== await fingerprint) {
          if (active()) message("Request changed", "Reopen the original link in your chat.");
          return;
        }
        if (active()) show(result);
      } catch (e) {
        if (!active()) return;
        if ([400,403,409].includes(e.status)) {
          message("Unable to approve", "Check your account and request a fresh link.");
        } else {
          state.textContent = "Couldn’t confirm the upload status. Check again before continuing.";
          actions.replaceChildren();
          button("Check again", "GET", true);
        }
      } finally { busy = false; }
    }
    const fingerprint = crypto.subtle.digest("SHA-256", new TextEncoder().encode(manifest))
      .then(bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,"0")).join(""));
    update("GET");
    return () => { closed = true; clearTimeout(timer); };
  }
  window.VoxxlyHandoff = {mount};
})();
