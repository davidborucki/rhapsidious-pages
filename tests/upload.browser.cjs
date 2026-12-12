"use strict";
// Real local video previews; all upload and processing requests are intercepted.
const { chromium, webkit, devices } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { execFileSync } = require("node:child_process");
(async () => {
  const root = path.resolve(__dirname, "..");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "voxxly-upload-"));
  const videoFile = path.join(directory, "Morning conversations.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=270x480:rate=12", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", videoFile]);
  const media = fs.readFileSync(process.env.VIDEO_FIXTURE || videoFile);
  let receive;
  const server = http.createServer((req, res) => {
    if (req.url === "/test-upload") return receive(req,res);
    const pathname = new URL(req.url, "http://localhost").pathname;
    const file = path.resolve(root, "." + (pathname === "/" ? "/index.html" : pathname));
    if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    fs.readFile(file, (error, data) => {
      if (error) { res.writeHead(404); res.end(); return; }
      res.setHeader("Content-Type", ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" })[path.extname(file)] || "application/octet-stream");
      if (pathname === "/config.js") data = data.toString().replace('singlePath: "/iosclips"', 'singlePath: location.origin + "/test-upload"');
      res.end(data);
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    const isWebkit = process.env.BROWSER_ENGINE === "webkit";
    browser = await (isWebkit ? webkit : chromium).launch({ headless: true });
    const page = await browser.newPage(isWebkit ? devices["iPhone 13"] : { viewport: { width: 390, height: 844 }, hasTouch: true });
    const origin = process.env.TEST_BASE_URL || `http://127.0.0.1:${server.address().port}`;
    const errors = [], uploads = [], processing = [];
    let pending = [], live = [], processingRetries = 0, failSecond = true, checks = 0, denied = false;
    const width = Number(process.env.WIDTH || 390);
    await page.setViewportSize({ width, height: width === 1440 ? 950 : width === 320 ? 640 : 844 });
    page.setDefaultTimeout(9000);
    receive = async (req,res) => {
      let status = 201, body = {};
      try {
        assert.equal(req.headers.authorization, "Bearer fixture-token");
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const payload = bytes.toString("latin1");
        const field = name => { const match = payload.match(new RegExp('name="' + name + '"\\r\\n\\r\\n([^\\r]*)')); return match && match[1]; };
        const start = bytes.indexOf(Buffer.from([255,216])), end = bytes.indexOf(Buffer.from([255,217]), start);
        assert.ok(start > 0 && end > start && payload.includes('name="thumbnail"') && payload.includes('name="file"'));
        const upload = { title:field("name"), host:field("host"), guests:field("guestCsv"), yt:field("youtubeUrl"), spotify:field("spotifyUrl"), thumb:bytes.subarray(start,end+2) };
        uploads.push(upload);
        if (denied) status = 403;
        else if (failSecond && upload.title === "Finding your voice") status = 500;
        else {
          body = { id: 10 + uploads.length };
          pending.push({...body, title:upload.title, status:"COMPLETED", thumbnailUrl:"https://images.rhapsidious.com/preview.jpg"});
        }
      } catch (error) { console.error(error); errors.push(error.message); status = 500; }
      res.writeHead(status,{"Content-Type":"application/json"});
      res.end(JSON.stringify(body));
    };
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    await page.route("https://dev-backend-withered-thunder-4589.fly.dev/**", async route => {
      const req = route.request(), url = new URL(req.url());
      let status = 200, body = [];
      if (url.pathname === "/auth/me") { checks++; body = { id: 1, username: "avery", emailConfirmed: true }; }
      else if (url.pathname === "/me/uploads") {
        processing.push(1);
        body = pending;
      } else if (/^\/me\/uploads\/\d+\/retry$/.test(url.pathname)) {
        assert.equal(req.method(),"POST");
        processingRetries++;
        pending.find(i => i.id === Number(url.pathname.split("/")[3])).status = "TRANSCRIBING";
        status = 202;
      } else if (url.pathname === "/ios/users/1/clips") body = live;
      else if (url.pathname === "/ios/users/2") body = {id:2, username:"other"};
      else if (url.pathname.endsWith("/follow-counts")) body = {followers:128, following:24};
      else if (url.pathname === "/app/config") body = {};
      await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.route("https://images.rhapsidious.com/**", route => route.fulfill({contentType:"image/jpeg",body:uploads[0].thumb}));
    await page.addInitScript(() => {
      localStorage.setItem("voxxly_web_access_token", "fixture-token");
      window.revokedPreviews = [];
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = url => { window.revokedPreviews.push(url); revoke(url); };
    });
    async function shot(name) {
      await page.waitForTimeout(280);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Overflow in "+name);
      if (process.env.REPORT_SCREENSHOT_DIR) {
        await page.evaluate(() => {document.activeElement.blur(); window.scrollTo(0,0);});
        await page.waitForTimeout(170);
        await page.screenshot({ path:path.join(process.env.REPORT_SCREENSHOT_DIR,`web-after-${width}-${name}.png`), fullPage: width >= 768 });
      }
    }
    const pick = name => ({name:name+".mp4",mimeType:"video/mp4",buffer:media});
    const select = async files => {
      await page.locator("#clipFiles").setInputFiles(files);
      await page.locator("#uploadSubmit:enabled").waitFor();
    };
    const cover = (index=0) => page.locator(".upload-preview video").nth(index).evaluate(async v => {
      const bytes = await (await fetch(v.poster)).arrayBuffer();
      const image = new Image(); image.src = v.poster; await image.decode();
      const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
      ctx.drawImage(image,0,0,48,80);
      if (!ctx.getImageData(0,0,48,80).data.some((v,i) => i%4!==3 && v>100)) throw Error("blank opening frame");
      return Array.from(new Uint8Array(bytes));
    });
    const pendingCount = async count => page.waitForFunction(n=>document.querySelectorAll("[data-transfer]").length === n, count);
    const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const load = async () => { await page.goto(origin+"/#/upload"); await page.locator("#clipFiles").waitFor({state:"attached"}); };
    await load();
    assert.doesNotMatch(await page.locator("#app").innerText(),/100 MB|10 minutes/);
    await shot("start");
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button",{name:"Choose videos", exact:true}).click();
    await (await chooser).setFiles(pick("A better conversation"));
    await page.locator("#uploadSubmit:enabled").waitFor();
    assert.doesNotMatch(await page.locator("#app").innerText(),/\bKB\b|1 video|reviewed before/i);
    await shot("draft");
    const firstCover = Buffer.from(await cover());
    await page.locator("[data-preview-upload]").click();
    await page.waitForFunction(()=>document.querySelector(".upload-preview video").currentTime > 0.02);
    await page.locator("[data-preview-upload]").click();
    await page.locator("[data-upload-title]").fill(" ");
    await page.locator("#uploadSubmit").click();
    await page.getByText("Add a video title.").waitFor();
    await shot("title");
    await page.locator("[data-upload-title]").fill("A better conversation");
    await page.locator(".open-episode").click();
    const youtube = page.locator('[data-source-provider="YOUTUBE"]');
    await youtube.fill("https://example.test/");
    await page.locator(".details-done").click();
    await page.getByText("Enter a YouTube video link.").waitFor();
    await youtube.fill("https://youtu.be/abc123");
    await page.locator('[data-source-provider="SPOTIFY"]').fill("https://open.spotify.com/episode/abc123");
    await shot("links");
    await page.locator("#uploadHost").fill("Dave");
    await page.locator("#uploadGuests").fill("Alex, Sam");
    await page.locator(".details-done").click();
    await select(pick("Finding your voice"));
    await page.locator("[data-upload-title]").nth(1).waitFor();
    const secondCover = Buffer.from(await cover(1));
    await shot("batch");
    const bottom = await page.locator("#uploadSubmit").evaluate(el=>el.getBoundingClientRect().bottom);
    console.log("batch bottom",width,bottom);
    if(width===390) assert.ok(bottom < 750);
    await page.locator(".open-episode").click();
    assert.equal(await youtube.count(),2);
    assert.equal(await youtube.first().inputValue(),"https://youtu.be/abc123");
    assert.equal(await youtube.last().inputValue(),"");
    await shot("batch-details");
    await page.locator(".details-done").click();
    const photo = await page.evaluate(() => {
      const c=document.createElement("canvas"); c.width=120;c.height=180;
      const ctx=c.getContext("2d");ctx.fillStyle="#e27934";ctx.fillRect(0,0,120,180);
      return c.toDataURL("image/png").split(",")[1];
    });
    if (!process.env.REPORT_SCREENSHOT_DIR) {
      await page.locator("[data-cover-file]").last().setInputFiles({name:"chosen.png",mimeType:"image/png",buffer:Buffer.from(photo,"base64")});
      await page.locator("#uploadSubmit:enabled").waitFor();
    }
    await page.locator("#uploadSubmit").click();
    await page.waitForURL("**/#/profile?userId=1");
    const retry = page.getByRole("button",{name:"Retry Finding your voice"});
    await retry.waitFor();
    await pendingCount(2);
    assert.equal(await page.locator("#uploadSubmit").count(),0);
    assert.ok(uploads[0].thumb.equals(firstCover), "JPEG submitted must be the preview");
    if (process.env.REPORT_SCREENSHOT_DIR) assert.ok(uploads[1].thumb.equals(secondCover));
    else assert.ok(!uploads[1].thumb.equals(secondCover));
    assert.equal(uploads[0].yt,"https://youtu.be/abc123");
    assert.equal(uploads[0].spotify,"https://open.spotify.com/episode/abc123");
    assert.equal(uploads[1].yt,null);
    assert.equal(uploads[0].host,"Dave");assert.equal(uploads[1].guests,"Alex,Sam");
    await shot("retry");
    failSecond = false;
    await retry.click();
    await page.waitForFunction(()=>[...document.querySelectorAll(".transfer span")].filter(el=>el.textContent==="99%").length===2);
    await shot("complete");
    assert.equal(uploads.length,3);
    assert.ok(uploads[2].thumb.equals(uploads[1].thumb));
    assert.equal(uploads.filter(u=>u.title==="A better conversation").length,1);
    live = [{id:2,iosUserId:1,name:"Earlier conversation",streamUrl:"/iosclips/2/stream",thumbnailUrl:pending[0].thumbnailUrl}];
    pending[0].status="FAILED";
    await page.reload();
    await pendingCount(2);
    await page.locator('[data-view-clip="2"]').waitFor();
    assert.ok(await page.locator(".clip-grid > :first-child").evaluate(el=>el.matches(".transfer")));
    await page.getByRole("button",{name:"Retry A better conversation"}).click();
    await page.waitForFunction(()=>document.querySelectorAll(".transfer:disabled").length===2);
    await page.waitForTimeout(450);
    assert.equal(processingRetries,1); assert.equal(uploads.length,3);
    await shot("grid");
    await page.goto(origin+"/#/profile?userId=2");
    await page.getByRole("heading",{name:"other"}).waitFor();
    await pendingCount(0);
    await page.goto(origin+"/#/profile?userId=1&tab=reposts");
    await page.locator(".profile-tab.is-active").waitFor();
    await pendingCount(0);
    await page.goto(origin+"/#/profile?userId=1"); await pendingCount(2);
    live.unshift(...pending.map(i=>({id:i.id,name:i.title,iosUserId:1,thumbnailUrl:i.thumbnailUrl,streamUrl:"/iosclips/"+i.id+"/stream"})));
    pending=[];
    await refresh();
    await pendingCount(0);
    await page.locator('[data-view-clip="11"]').waitFor();
    assert.equal(await page.locator(".clip-grid .profile-clip").count(),3);
    await shot("live");
    await load();
    await page.evaluate(() => {
      const big = new File(["oversized"],"big.mp4",{type:"video/mp4"});
      Object.defineProperty(big,"size",{value:101*1024*1024});
      const event = new Event("drop",{bubbles:true,cancelable:true});
      Object.defineProperty(event,"dataTransfer",{value:{files:[big]}});
      document.querySelector("#uploadDropzone").dispatchEvent(event);
    });
    await page.getByText("Choose a video that’s 100 MB or smaller.").waitFor();
    await shot("limit");
    const exact = path.join(directory,"exact.mp4");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=c=red:s=32x32:r=1","-t","600","-c:v","libx264","-pix_fmt","yuv420p",exact]);
    await select(exact);
    assert.equal(await page.locator(".file-meta").innerText(),"10:00");
    await page.locator("[data-remove-upload]").click();
    const long = path.join(directory,"long.mp4");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=c=red:s=32x32:r=1","-t","601","-c:v","libx264","-pix_fmt","yuv420p",long]);
    await page.locator("#clipFiles").setInputFiles(long);
    await page.getByText("Choose a video that’s 10 minutes or shorter.").waitFor();
    assert.equal(await page.locator("[data-upload-title]").count(),0);
    await page.locator("#clipFiles").setInputFiles({name:"bad.mov",mimeType:"video/quicktime",buffer:Buffer.from([1,2,3])});
    await page.getByText("Couldn’t preview this video. Try an MP4 file.").waitFor();
    await select([pick("One"),pick("Two")]);
    denied=true;
    await page.locator("#uploadSubmit").click();
    await page.waitForFunction(()=>document.querySelectorAll(".transfer:enabled").length===2);
    assert.equal(uploads.length,4);
    await page.reload();
    await page.locator("#profileTitle").waitFor();
    denied=false;
    await load();
    await select(Array.from({length:10},(_,i)=>pick("Queued "+i)));
    const before={checks,posts:uploads.length,polls:processing.length};
    await page.locator("#uploadSubmit").click();
    await pendingCount(10);
    await page.waitForFunction(()=>[...document.querySelectorAll(".transfer span")].filter(el=>el.textContent==="99%").length===10);
    await page.waitForTimeout(550);
    assert.equal(uploads.length-before.posts,10);
    assert.ok(checks-before.checks<=2);
    assert.ok(processing.length-before.polls<=2);
    await page.locator("#logoutButton").click();
    await page.locator("#loginTitle").waitFor();
    assert.ok(await page.evaluate(()=>window.revokedPreviews.length>=20));
    assert.deepEqual(errors,[]);
    console.log("PASS upload, both covers, batch, retry, publish, owner isolation, limits, sign-out");

  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); fs.rmSync(directory, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
