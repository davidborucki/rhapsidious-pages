"use strict";
// The browser runs the real web login and cookie bridge over loopback TLS.
// No request leaves the test environment.
const assert = require("node:assert/strict");
const {chromium, webkit, devices} = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const os = require("node:os");
const {createHash,randomBytes} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const root = path.resolve(__dirname,"..");
const destination = "https://voxxly.ai";
const backend = "https://dev-backend-withered-thunder-4589.fly.dev";
const digest = s => createHash("sha256").update(s).digest("hex");
const encode = data => Buffer.from(JSON.stringify(data)).toString("base64url");
const request = () => {
  const data = {version:1, until:Math.floor(Date.now()/1000)+86400, account:"avery", title:"A better conversation",
    filename:"Morning conversation.mp4", video:digest("video"), host:"Avery", guests:"Kai", bytes:12342};
  return {link:destination+"/#/approve-upload?id="+randomBytes(32).toString("hex")+"&m="+encode(data)};
};
const mock = () => {
  const grants = new Map();
  return {
    prepare:request,
    upstream:async () => Response.json({accessToken:"test",refreshToken:"a".repeat(64),accessExpiresInSec:900,refreshExpiresInSec:3600}),
    async api(req,name) {
      if (name === "/app/config") return Response.json({});
      if (req.headers().authorization !== "Bearer test") return Response.json({}, {status:401});
      if (name === "/auth/me") return Response.json({id:1,username:"avery",emailConfirmed:true});
      if (!name.startsWith("/me/upload-grants")) return Response.json([]);
      const id = req.method()==="POST" ? req.postDataJSON().id : name.split("/").pop();
      if(req.method()==="POST") grants.set(id,{status:"APPROVED",expires:Math.floor(Date.now()/1000)+900,
        fingerprint:digest(req.postDataJSON().manifest)});
      if(req.method()==="DELETE") grants.get(id).status="CANCELLED";
      return Response.json(grants.get(id)||{status:"WAITING"});
    },
    send(job,expected) {
      const grant=grants.get(new URLSearchParams(job.link.split("?")[1]).get("id"));
      if(expected==="SUBMITTED" && grant.status==="APPROVED") grant.status="SUBMITTED";
      assert.equal(grant?.status || "WAITING",expected);
    }
  };
};
async function run(fixture) {
  const {handleSession}=await import("../session-bridge.mjs");
  const apple=process.env.BROWSER_ENGINE==="webkit";
  const browser=await (apple?webkit:chromium).launch();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"voxxly-handoff-test-"));
  let server;
  try {
    const cert=path.join(dir,"cert.pem"),key=path.join(dir,"key.pem");
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-keyout",key,"-out",cert,"-subj","/CN=localhost"],{stdio:"ignore"});
    const context=await browser.newContext({...devices["iPhone 13"],ignoreHTTPSErrors:true});
    context.setDefaultTimeout(8000);
    const errors=[];
    let approvals=0;
    server=https.createServer({cert:fs.readFileSync(cert),key:fs.readFileSync(key)},async(req,res)=>{
      const name=new URL(req.url,site).pathname;
      if(name.startsWith("/session/")){
        let body="";
        for await(const chunk of req) body+=chunk;
        const headers={...req.headers};
        if(headers.origin===site) headers.origin=destination;
        const result=await handleSession(new Request(destination+name,{method:req.method,headers,body}),name.split("/").pop(),fixture.upstream);
        res.writeHead(result.status,Object.fromEntries(result.headers));
        return res.end(await result.text());
      }
      const file=path.resolve(root,"."+(name==="/" ? "/index.html" : name));
      if(!file.startsWith(root+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()){
        res.writeHead(404);return res.end();
      }
      const type={".js":"text/javascript",".css":"text/css",".html":"text/html",".svg":"image/svg+xml"}[path.extname(file)];
      res.writeHead(200,{"Content-Type":type||"application/octet-stream","Referrer-Policy":"no-referrer"});
      if(name==="/config.js") return res.end(fs.readFileSync(file,"utf8").replace('["voxxly.ai"','["127.0.0.1","voxxly.ai"'));
      res.end(fs.readFileSync(file));
    });
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const site="https://127.0.0.1:"+server.address().port;
    await context.route(url=>url.origin!==site,async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==backend) return route.abort();
      if(u.pathname==="/me/upload-grants" && req.method()==="POST") approvals++;
      const response=await fixture.api(req,u.pathname+u.search);
      await route.fulfill({status:response.status,body:await response.text(),contentType:"application/json"});
    });
    const page=await context.newPage();
    page.on("pageerror",e=>errors.push(e.message));
    const goto=link=>page.goto(link.replace(destination,site));
    const job=fixture.prepare();
    const heading=name=>page.getByRole("heading",{name,exact:true}).waitFor();
    const approve=page.getByRole("button",{name:"Approve one upload"});
    async function check(name) {
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Overflow in "+name);
      assert.ok(await page.evaluate(()=>document.querySelector(".handoff h1").getBoundingClientRect().top + scrollY >=
        document.querySelector(".site-header").getBoundingClientRect().bottom), "Header overlap in "+name);
      if(process.env.REPORT_SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.REPORT_SCREENSHOT_DIR,name+".png"),scale:"css",fullPage:true});
    }
    await goto(job.link);
    await page.fill("#login","avery");
    await page.fill("#password","synthetic-testing-123");
    await page.click("#loginSubmit");
    await approve.waitFor();
    assert.equal(approvals,0);
    assert.equal(await page.locator(".handoff-code").innerText(),job.link.split("id=")[1].slice(0,8).toUpperCase());
    assert.equal(await page.locator("#primaryNav").isVisible(), false);
    await check("phone-review");
    fixture.send(job,"WAITING");
    await approve.evaluate(button=>{button.click();button.click();});
    await heading("Upload approved");
    assert.equal(approvals,1);
    await check("phone-approved");
    await page.reload();
    await heading("Upload approved");
    fixture.send(job,"SUBMITTED");
    fixture.send(job,"SUBMITTED");
    await page.reload();
    await heading("Clip submitted");
    await check("phone-submitted");
    const second=fixture.prepare();
    await goto(second.link);
    await approve.click();
    await heading("Upload approved");
    await page.getByText("Cancel approval").click();
    await heading("Approval cancelled");
    fixture.send(second,"CANCELLED");
    const data=JSON.parse(Buffer.from(second.link.split("&m=")[1],"base64url"));
    const edit=(values,link=second.link)=>goto(link.split("&m=")[0]+"&m="+encode({...data,...values}));
    await edit({title:"Altered title"});
    await heading("Request changed");
    await edit({account:"someoneElse"});
    await heading("Check the account");
    await goto(destination+"/#/approve-upload?id=bad&m=bad");
    await heading("Invalid upload link");
    await edit({until:1},request().link);
    await heading("Approval expired");
    await page.setViewportSize({width:320,height:640});
    const title="<b>🎙</b> "+"a".repeat(130);
    await edit({title},request().link);
    await approve.waitFor();
    assert.equal(await page.locator(".handoff h2").innerText(),title);
    assert.equal(await page.locator(".handoff h2 b").count(),0);
    await check("phone-small");
    assert.equal(approvals,2);
    assert.deepEqual(errors,[]);
    console.log("PASS phone login, approval, delivery, refresh, cancellation, mismatches, malformed links, expiry, escaping, phone widths");
  } finally {
    await browser.close();
    if(server) server.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
module.exports=run;
if(require.main===module) run(mock()).catch(e=>{console.error(e);process.exitCode=1;});
