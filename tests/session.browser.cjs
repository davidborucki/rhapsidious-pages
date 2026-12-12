// Serve local assets and the real session handler over loopback HTTPS.
// All external calls, including upstream authentication, are synthetic.
const assert = require("node:assert/strict");
const {chromium,webkit}=require("playwright");
const path = require("node:path");
const fs = require("node:fs");
const root = path.resolve(__dirname,"..");
const https=require("node:https");
const os=require("node:os");
const {execFileSync}=require("node:child_process");
const destination="https://voxxly.ai";
const backend="https://dev-backend-withered-thunder-4589.fly.dev";
const clip=id=>({id,iosUserId:2,name:"sample "+id,streamUrl:"https://fixture.invalid/sample.mp4"});
(async()=>{
  const {handleSession}=await import("../session-bridge.mjs");
  const browser=await (process.env.BROWSER_ENGINE==="webkit"?webkit:chromium).launch();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"voxxly-tls-"));
  const certificate=path.join(dir,"cert.pem"), key=path.join(dir,"key.pem");
  let server;
  try {
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-keyout",key,"-out",certificate,"-subj","/CN=localhost"],{stdio:"ignore"});
    const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:390,height:844}});
    context.setDefaultTimeout(8000);
    const errors=[],calls=[],sessions=[],assets=[];
    let releaseFeed, releaseReposts, releaseLogout, badRefresh=false, admin=false;
    let delayedFeed=new Promise(r=>releaseFeed=r);
    let delayedReposts=new Promise(r=>releaseReposts=r);
    const delayedLogout=new Promise(r=>releaseLogout=r);
    const refresh = n => String(n).padStart(64,"a");
    let rotations=0;
    async function upstream(url,opts) {
      const action=url.split("/").pop();
      sessions.push(action);
      const data=JSON.parse(opts.body);
      if(action!=="login" && data.refreshToken!==refresh(rotations)) {
        errors.push("wrong refresh credential"); return new Response(null,{status:401});
      }
      if(action==="logout") {
        await delayedLogout;
        return new Response(null,{status:503});
      }
      if(badRefresh) return new Response(null,{status:503});
      rotations++;
      return Response.json({accessToken:"fixture-access-"+rotations,refreshToken:refresh(rotations),accessExpiresInSec:900,refreshExpiresInSec:86400});
    }
    context.on("page",p=>p.on("pageerror",e=>errors.push(e.message)));
    // WebKit route interception can omit cookies. Use real loopback TLS and
    // translate only this exact test origin to the production allowlist entry.
    server=https.createServer({cert:fs.readFileSync(certificate),key:fs.readFileSync(key)},async(req,reply)=>{
      const name=new URL(req.url,site).pathname;
      if(name.startsWith("/session/")){
        let data="";
        for await (const chunk of req) data+=chunk;
        const headers={...req.headers};
        if(headers.origin===site) headers.origin=destination;
        const res=await handleSession(new Request(destination+name,{method:req.method,headers,body:data}),name.split("/").pop(),upstream);
        const body=await res.text();
        if (body.includes("refreshToken") || body.includes(refresh(rotations))) errors.push("refresh leak");
        reply.writeHead(res.status,Object.fromEntries(res.headers));
        return reply.end(body);
      }
      const file=path.resolve(root,"."+(name==="/" ? "/index.html" : name));
      assets.push(name);
      if(file.startsWith(root+path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()){
        const type={".js":"text/javascript",".css":"text/css",".html":"text/html",".svg":"image/svg+xml"}[path.extname(file)];
        reply.writeHead(200,{"Content-Type":type||"application/octet-stream","Referrer-Policy":"no-referrer"});
        if(name==="/config.js") return reply.end(fs.readFileSync(file,"utf8").replace('["voxxly.ai"','["127.0.0.1","voxxly.ai"'));
        return reply.end(fs.readFileSync(file));
      }
      reply.writeHead(404);reply.end();
    });
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const site="https://127.0.0.1:"+server.address().port;
    await context.route(url=>url.origin!==site,async route=>{
      const req=route.request(), u=new URL(req.url()), name=u.pathname;
      if(u.origin===backend) {
        calls.push(name);
        let json=[];
        if(name==="/auth/me") json={id:1,username:"viewer",admin:true,isAdmin:true,emailConfirmed:true};
        if(name==="/me/support-access") json={admin};
        if(name==="/iosclips/77") json=clip(77);
        if(name==="/iosclips/feed") {
          await delayedFeed;
          json=[clip(77),clip(2)];
        }
        if(name.endsWith("/reposted-clips")) { await delayedReposts; return route.fulfill({status:503,json:{}}); }
        if(name.endsWith("/saved-clips") || name.endsWith("/clips")) json=[clip(9)];
        if(name==="/ios/users/2") json={id:2,username:"author"};
        return route.fulfill({json});
      }
      return route.abort();
    });
    const page=await context.newPage();
    await page.goto(site+"/#/feed?clip=77");
    await page.locator("[name=login]").fill("fixture");
    await page.locator("[name=password]").fill("fixture");
    await page.locator("#loginSubmit").click();
    const card=page.locator('[data-feed-card][data-clip-id="77"]');
    await card.waitFor();
    await card.evaluate(el=>window.firstVideo=el.querySelector("video"));
    assert.equal(calls.includes("/me/support-access"),false);
    assert.equal(assets.some(a=>/analytics|support-inbox/.test(a)),false);
    assert.deepEqual(sessions,["login"]);
    const cookies=await context.cookies(site);
    assert.ok(cookies.some(c=>c.httpOnly && c.secure && c.sameSite==="Strict" && c.name==="__Host-voxxly"));
    assert.equal(await page.evaluate(()=>document.cookie.includes("__Host-voxxly")),false);
    assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/fixture-access|aaaaaaaaaaaaa/);
    releaseFeed();
    await page.waitForFunction(()=>document.querySelector('[data-feed-card][data-clip-id="2"]'));
    assert.equal(await card.count(),1);
    assert.ok(await card.evaluate(el=>window.firstVideo && window.firstVideo===el.querySelector("video")));
    await page.goto(site+"/#/saved");
    await page.locator('[data-view-clip="9"]').waitFor();
    await page.goto(site+"/#/profile");
    await page.locator('[data-view-clip="9"]').waitFor();
    releaseReposts();
    await page.goto(site+"/#/profile?tab=reposts");
    await page.locator("#retryProfile").waitFor();
    await page.goto(site+"/#/profile");
    await page.locator('[data-view-clip="9"]').waitFor();
    await page.goto(site+"/#/admin/support");
    await page.getByText("Administrators only").waitFor();
    assert.equal(assets.includes("/support-inbox.js"),false);
    badRefresh=true;
    await page.reload();
    await page.locator("#retrySession").waitFor();
    badRefresh=false;
    await page.locator("#retrySession").click();
    await page.getByText("Administrators only").waitFor();
    const tab=await context.newPage();
    await tab.goto(site+"/#/saved");
    await tab.locator('[data-view-clip="9"]').waitFor();
    assert.equal(rotations,3);
    await page.evaluate(()=>localStorage.setItem("voxxly_recent_profile_searches_1","private"));
    await page.locator("#logoutButton").click();
    await Promise.all([page,tab].map(p=>p.locator("#loginTitle").waitFor({timeout:2500})));
    assert.equal(await tab.evaluate(()=>localStorage.getItem("voxxly.session.id") || localStorage.getItem("voxxly_recent_profile_searches_1")),null);
    releaseLogout();
    await page.getByText(/Server sign-out couldn/).waitFor();
    assert.equal((await context.cookies(site)).some(c=>c.name==="__Host-voxxly"),false);
    await tab.reload();
    await tab.locator("#loginTitle").waitFor();
    await tab.evaluate(value=>{
      localStorage.setItem("voxxly_web_refresh_token",value);
      localStorage.setItem("voxxly_web_access_token","fixture-access-old");
    },refresh(rotations));
    await tab.goto(site+"/?restore=1#/saved");
    await tab.locator('[data-view-clip="9"]').waitFor();
    assert.equal(rotations,4);
    assert.doesNotMatch(await tab.evaluate(()=>JSON.stringify(localStorage)),/voxxly_web_(refresh|access)_token|fixture-access|aaaaaaaaaaaaa/);
    assert.deepEqual(errors,[]);
    console.log("Session, reload, permission, partial collection, shared playback and cross-tab checks passed.");
  } finally {
    await browser.close();
    if(server) server.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1});
