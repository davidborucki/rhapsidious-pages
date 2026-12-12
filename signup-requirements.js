(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.VoxxlySignupRequirements = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const usernameHint = "3–32 characters. Use letters, numbers, dots, underscores or hyphens.";
  const row = (id, text, meets) => ({ id, text, meets });
  function requirements(field, value, now = new Date()) {
    if (field === "username") return [
      row("username-length", value ? "Use 3–32 characters." : "Enter a username.", value.length >= 3 && value.length <= 32),
      row("username-characters", "Use A–Z, numbers, dots, underscores or hyphens.", /^[A-Za-z0-9._-]+$/.test(value))
    ];
    if (field === "email") {
      const email = value.trim();
      return [row("email-format", "Enter an email like name@example.com.", email.length <= 254 && /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email))];
    }
    if (field === "password") {
      // Match the API's Unicode code point count without copying a pasted password.
      let count = 0, symbol = false;
      for (const character of value) {
        if ("!._-$&#".includes(character)) symbol = true;
        count++;
        if (count > 72 && symbol) break;
      }
      return [
        { ...row("password-length", "8–72 characters", count >= 8 && count <= 72), overLimit: count > 72 },
        { ...row("password-special", "Include one of", symbol), symbols:"! . _ - $ & #" }
      ];
    }
    if (field === "dob") {
      const birth = new Date(value + "T00:00:00Z");
      const valid = /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(birth.getTime()) && birth.toISOString().slice(0, 10) === value;
      const age = now.getUTCFullYear() - birth.getUTCFullYear() - (now.getUTCMonth() < birth.getUTCMonth() || (now.getUTCMonth() === birth.getUTCMonth() && now.getUTCDate() < birth.getUTCDate()) ? 1 : 0);
      return [row("age", valid ? "You must be at least 13 to create an account." : "Choose your date of birth.", valid && age >= 13)];
    }
    if (field === "gender") return [row("gender", "Choose a listed option.", ["", "MALE", "FEMALE"].includes(value))];
    if (field === "agreement") return [row("agreement", "Accept the agreement to continue.", value === true)];
    throw new Error("Unknown signup field");
  }
  const state = (checked, meets) => meets ? "valid" : checked ? "invalid" : "untouched";
  const statusText = value => ({ untouched: "Not checked", valid: "Met", invalid: "Not met" })[value];
  const valid = (field, value) => requirements(field, value).every(rule => rule.meets);
  return { requirements, state, statusText, valid, usernameHint };
});
