const test = require("node:test");
const assert = require("node:assert/strict");
const site = "https://voxxly.ai";
const headers = {Origin:site, "Content-Type":"application/json", "X-Voxxly-Session":"1", "Sec-Fetch-Site":"same-origin"};
const request = (action, data, opts={}) => new Request(site+"/session/"+action, {method:"POST",headers:{...headers,...opts},body:JSON.stringify(data)});
const fresh = c => ({accessToken:"access-"+c, refreshToken:c.repeat(64), accessExpiresInSec:900,refreshExpiresInSec:7776000});
async function call(action,data,opts,send) {
  const {handleSession}=await import("../session-bridge.mjs");
  const res=await handleSession(request(action,data,opts),action,send);
  assert.equal(res.headers.get("cache-control"),"private, no-store");
  return res;
}
test("session bridge rotates and revokes with an HttpOnly cookie and never returns refresh data", async () => {
  let calls = 0;
  const send = async (url, options) => {
    calls++;
    assert.equal(options.redirect,"manual");
    const body=JSON.parse(options.body);
    if (calls === 1) {
      assert.deepEqual(body,{login:"fixture",password:"fixture"});
      return Response.json(fresh("a"));
    }
    assert.equal(body.refreshToken,(calls===2 ? "a" : "b").repeat(64));
    return calls===2 ? Response.json(fresh("b")) : new Response(null,{status:204});
  };
  const login=await call("login",{login:"fixture",password:"fixture",ignored:1},{},send);
  const body=await login.json();
  assert.deepEqual(Object.keys(body).sort(),["accessExpiresInSec","accessToken","sessionId"]);
  assert.equal(body.accessToken,"access-a");
  const Cookie=login.headers.get("set-cookie").split(";")[0];
  assert.match(login.headers.get("set-cookie"),/^__Host-voxxly=.*; Max-Age=7776000; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  const data={sessionId:body.sessionId};
  const other=await call("logout",{sessionId:crypto.randomUUID()},{Cookie},send);
  assert.equal(other.status,401);
  assert.equal(other.headers.has("set-cookie"),false);
  const refresh=await call("refresh",data,{Cookie},send);
  assert.deepEqual(await refresh.json(),{...body,accessToken:"access-b"});
  const rotated=refresh.headers.get("set-cookie").split(";")[0];
  const logout=await call("logout",data,{Cookie:rotated},send);
  assert.equal(logout.status,200);
  assert.match(logout.headers.get("set-cookie"),/Max-Age=0/);
  assert.equal(calls,3);
});
test("requests must come from the same origin with the expected headers and size", async () => {
  let attempts=0;
  const send=()=>{attempts++;throw Error("unexpected");};
  for(const opts of [{Origin:"https://fixture.invalid"},{"Sec-Fetch-Site":"cross-site"},{"X-Voxxly-Session":""},{"Content-Type":"text/plain"}]){
    assert.equal((await call("login",{},opts,send)).status,403);
  }
  assert.equal((await call("login",{login:"x".repeat(4096)}, {},send)).status,413);
  assert.equal((await call("refresh",{}, {},send)).status,401);
  assert.equal(attempts,0);
});
test("session failures discard unexpected responses and remove cookies after logout failure",async()=>{
  for (const send of [async()=>Response.redirect(site),async()=>Response.json({error:"private"},{status:500}),async()=>Response.json({accessToken:"only"})]) {
    const response=await call("login",{login:"fixture",password:"fixture"},{},send);
    assert.equal(response.status,502);assert.deepEqual(await response.json(),{});
    assert.equal(response.headers.has("set-cookie"),false);
  }
  const sessionId=crypto.randomUUID(),Cookie="__Host-voxxly="+sessionId+"."+"r".repeat(64);
  for (const action of ["refresh","logout"]) {
    const res=await call(action,{sessionId},{Cookie},async()=>{throw Error("offline");});
    assert.equal(res.status,502);
    assert.equal(res.headers.has("set-cookie"),action==="logout");
  }
});
test("immutable asset references match the source tree",()=>{
  require("node:child_process").execFileSync(process.execPath,[require.resolve("../version-assets.cjs"),"--check"]);
});

test("one-time migration rotates a legacy credential without returning it",async()=>{
  const res=await call("migrate",{refreshToken:"r".repeat(64)}, {},async (url,opts)=>{
    assert.ok(url.endsWith("/auth/refresh"));
    assert.equal(JSON.parse(opts.body).refreshToken,"r".repeat(64));
    return Response.json(fresh("m"));
  });
  assert.equal(res.status,200);
  assert.ok(res.headers.get("set-cookie").includes("m".repeat(64)));
  assert.equal((await res.json()).refreshToken,undefined);
});
