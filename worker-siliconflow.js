// Odczyt backend — Cloudflare Worker + SiliconFlow free models
// POST /api/translate { "url": "https://www.xiaoyuzhoufm.com/episode/<id>" }
//   -> { title, podcast, cover, audioUrl, duration, segments: [{start,end,en,zh}], cached }
// Secret: SILICONFLOW_API_KEY (Worker secret, never hard-code, never send in chat)
// Optional: CACHE_KV binding, ALLOWED_ORIGIN var (default https://piggggycat.github.io)
//
// SiliconFlow notes (verified 2026-12-20):
// - Transcription: POST https://api.siliconflow.cn/v1/audio/transcriptions
//   multipart file + model=FunAudioLLM/SenseVoiceSmall (free), returns { text } only,
//   no timestamps -> segment times are estimated by character share of duration.
// - Translation: tencent/Hunyuan-MT-7B (free) via /v1/chat/completions with the
//   official prompt template. One segment per call, limited concurrency.

const SF_BASE = "https://api.siliconflow.cn/v1";
const ASR_MODEL = "FunAudioLLM/SenseVoiceSmall";
const MT_MODEL = "tencent/Hunyuan-MT-7B";
const MAX_AUDIO_BYTES = 120 * 1024 * 1024; // SiliconFlow upload limit ~50MB / 1h
const TRANSLATE_CONCURRENCY = 6;

export default {
  async fetch(request, env, ctx) {
    const reqOrigin = request.headers.get("Origin") || "";
    const originOk = reqOrigin === "https://piggggycat.github.io" || (reqOrigin.startsWith("https://odczyt") && reqOrigin.endsWith(".pages.dev"));
    const origin = originOk ? reqOrigin : (env.ALLOWED_ORIGIN || "https://piggggycat.github.io");
    const cors = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true, service: "odczyt-backend" }, 200, cors);
    const routes = ["/api/translate", "/api/transcribe", "/api/translate-batch", "/api/save-cache", "/api/start", "/api/job", "/api/transcribe-part", "/api/build-transcript"];
    if (!routes.includes(url.pathname) || request.method !== "POST") {
      return json({ error: "not_found", message: "接口不存在" }, 404, cors);
    }
    if (!env.SILICONFLOW_API_KEY) {
      return json({ error: "not_configured", message: "后端还没配置好，请稍后再试" }, 503, cors);
    }

    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json", message: "请求格式不对" }, 400, cors); }

    // Short requests only: the browser translates batch by batch, so one
    // dropped connection retries one batch instead of failing the episode.
    if (url.pathname === "/api/translate-batch") {
      const lines = Array.isArray(body?.lines) ? body.lines.map(x => String(x || "")).filter(Boolean).slice(0, 24) : [];
      if (!lines.length) return json({ error: "bad_lines", message: "没有要翻译的内容" }, 400, cors);
      try {
        const zh = await translateAll(env, lines);
        return json({ zh }, 200, cors);
      } catch (e) {
        return json({ error: "internal", message: "这一批翻译失败，正在重试", detail: String(e && e.message || e).slice(0, 200) }, 500, cors);
      }
    }
    if (url.pathname === "/api/save-cache") {
      const id = String(body?.episodeId || "").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 60);
      const result = body?.result;
      if (!id || !result || !Array.isArray(result.segments) || !result.segments.length || result.segments.length > 800
          || !String(result.audioUrl || "").startsWith("https://media.xyzcdn.net/")) {
        return json({ error: "bad_cache", message: "缓存内容不对" }, 400, cors);
      }
      ctx.waitUntil(cachePut(env, id, { ...result, cached: false }));
      return json({ ok: true }, 200, cors);
    }

    if (url.pathname === "/api/transcribe-part" || url.pathname === "/api/build-transcript") {
      const epId = parseEpisodeId(body?.url || "");
      const direct = typeof body?.audioUrl === "string" && body.audioUrl.startsWith("https://media.xyzcdn.net/") ? body.audioUrl : "";
      if (!epId && !direct) return json({ error: "bad_url", message: "请粘贴小宇宙单集链接（episode 链接，不是播客主页）" }, 400, cors);
      const cid = epId || ("audio-" + direct.split("/").pop().replace(/[^a-zA-Z0-9]/g, "").slice(0, 40));
      try {
        if (url.pathname === "/api/build-transcript") {
          const text = String(body?.text || "");
          const lines = segmentText(text);
          if (!lines.length) throw new AppError("empty_transcript", "这一集没听出内容，换一集试试", 422);
          const duration = Number(body.duration) || estimateDuration(lines);
          const tresult = {
            title: String(body.title || ""), podcast: String(body.podcast || ""), cover: String(body.cover || ""),
            audioUrl: direct, duration, segments: assignTimes(lines, duration),
            cached: false, episodeId: cid, needsTranslation: true,
          };
          await cachePut(env, cid + "-transcript", tresult);
          return json(tresult, 200, cors);
        }
        const part = Math.max(0, Math.min(11, Number(body.part) || 0));
        const parts = Math.max(1, Math.min(12, Number(body.parts) || 1));
        const partKey = cid + "-part-" + parts + "-" + part;
        const pcached = await cacheGet(env, partKey);
        if (pcached && typeof pcached.text === "string") return json({ text: pcached.text, part, parts, cached: true }, 200, cors);
        const ep = direct ? { audioUrl: direct } : await resolveEpisode(epId);
        const text = await transcribePart(env, ep.audioUrl, part, parts);
        await cachePut(env, partKey, { text });
        return json({ text, part, parts, cached: false }, 200, cors);
      } catch (e) {
        const status = e instanceof AppError ? e.status : 500;
        const message = e instanceof AppError ? e.message : "转录时出了点问题，正在重试";
        return json({ error: "part_failed", message }, status, cors);
      }
    }

    if (url.pathname === "/api/job") {
      const jid = String(body?.jobId || "").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 80);
      const job = jid ? await cacheGet(env, "job-" + jid) : null;
      if (!job) return json({ status: "unknown", message: "任务不见了，请再点一次翻译" }, 200, cors);
      return json(job, 200, cors);
    }

    const episodeId = parseEpisodeId(body?.url || "");
    const directAudio = typeof body?.audioUrl === "string" && body.audioUrl.startsWith("https://media.xyzcdn.net/") ? body.audioUrl : "";
    if (!episodeId && !directAudio) {
      return json({ error: "bad_url", message: "请粘贴小宇宙单集链接（episode 链接，不是播客主页）" }, 400, cors);
    }
    const cacheId = episodeId || ("audio-" + directAudio.split("/").pop().replace(/[^a-zA-Z0-9]/g, "").slice(0, 40));

    if (url.pathname === "/api/start") {
      const existing = await cacheGet(env, "job-" + cacheId);
      if (!existing || existing.status === "failed") {
        await cachePut(env, "job-" + cacheId, { status: "running", stage: "transcribe", done: 0, total: 0 });
        ctx.waitUntil(runJob(env, body, cacheId, episodeId, directAudio));
      }
      return json({ jobId: cacheId, status: "running" }, 200, cors);
    }

    try {
      const cached = await cacheGet(env, cacheId);
      if (cached) return json({ ...cached, cached: true }, 200, cors);
      if (url.pathname === "/api/transcribe") {
        const tcached = await cacheGet(env, cacheId + "-transcript");
        if (tcached) return json(tcached, 200, cors);
      }

      const ep = directAudio
        ? { title: String(body.title || ""), podcast: String(body.podcast || ""), cover: String(body.cover || ""), audioUrl: directAudio, duration: Number(body.duration) || 0 }
        : await resolveEpisode(episodeId);
      const text = await transcribe(env, ep.audioUrl);
      const lines = segmentText(text);
      if (!lines.length) throw new AppError("empty_transcript", "这一集没听出内容，换一集试试", 422);

      const duration = ep.duration || estimateDuration(lines);
      const segments = assignTimes(lines, duration);
      if (url.pathname === "/api/transcribe") {
        const tresult = {
          title: ep.title, podcast: ep.podcast, cover: ep.cover,
          audioUrl: ep.audioUrl, duration, segments, cached: false,
          episodeId: cacheId, needsTranslation: true,
        };
        ctx.waitUntil(cachePut(env, cacheId + "-transcript", tresult));
        return json(tresult, 200, cors);
      }
      const zhList = await translateAll(env, lines);
      segments.forEach((s, i) => { s.zh = zhList[i] || ""; });

      const result = {
        title: ep.title, podcast: ep.podcast, cover: ep.cover,
        audioUrl: ep.audioUrl, duration, segments, cached: false,
      };
      ctx.waitUntil(cachePut(env, cacheId, result));
      return json(result, 200, cors);
    } catch (e) {
      if (e instanceof AppError) return json({ error: e.code, message: e.message }, e.status, cors);
      return json({ error: "internal", message: "翻译时出了点问题，请稍后再试一次", detail: String(e && e.message || e).slice(0, 200) }, 500, cors);
    }
  },
};

class AppError extends Error {
  constructor(code, message, status = 500) { super(message); this.code = code; this.status = status; }
}
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
}
function parseEpisodeId(input) {
  const parts = String(input).split("xiaoyuzhoufm.com/episode/");
  if (parts.length < 2) return null;
  const id = parts[1].split("/")[0].split("?")[0].split("#")[0];
  return /^[a-zA-Z0-9]+/.test(id) ? id.match(/^[a-zA-Z0-9]+/)[0] : null;
}

// --- Xiaoyuzhou episode resolution (public page, no login) --------------------
async function resolveEpisode(episodeId) {
  const pageUrl = "https://www.xiaoyuzhoufm.com/episode/" + episodeId;
  const pageHeaders = { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1", "Accept-Language": "zh-CN,zh;q=0.9", "Accept": "text/html,application/xhtml+xml" };
  let res = await fetch(pageUrl, { headers: pageHeaders }).catch(() => null);
  if (!res || !res.ok) {
    // Xiaoyuzhou WAF rejects workerd TLS fingerprint; fall back to a public relay.
    for (let i = 0; i < 4 && (!res || !res.ok); i++) {
      if (i) await sleep(1500 * i);
      res = await fetch("https://api.allorigins.win/raw?url=" + encodeURIComponent(pageUrl), { headers: pageHeaders }).catch(() => null);
    }
  }
  if (!res || !res.ok) throw new AppError("episode_fetch_failed", "打不开这一集的页面，确认链接没错再试", 502);
  const html = await res.text();

  let title = metaContent(html, "og:title") || "";
  let cover = metaContent(html, "og:image") || "";
  let podcast = "";
  let audioUrl = "";
  let duration = 0;

  const ndStart = html.indexOf("__NEXT_DATA__");
  const ndJsonStart = ndStart >= 0 ? html.indexOf(">", ndStart) + 1 : -1;
  const ndJsonEnd = ndJsonStart > 0 ? html.indexOf("</" + "script>", ndJsonStart) : -1;
  if (ndJsonStart > 0 && ndJsonEnd > ndJsonStart) {
    try {
      const found = findEpisodeFields(JSON.parse(html.slice(ndJsonStart, ndJsonEnd)));
      title = found.title || title;
      cover = found.cover || cover;
      podcast = found.podcast || podcast;
      audioUrl = found.audioUrl || audioUrl;
      duration = found.duration || 0;
    } catch { /* fall through to regex */ }
  }
  if (!audioUrl) {
    const ai = html.indexOf("media.xyzcdn.net");
    if (ai > 0) {
      let end = ai;
      const stopChars = [" ", String.fromCharCode(34), String.fromCharCode(39), "<", ">"];
      while (end < html.length && !stopChars.includes(html[end])) end++;
      audioUrl = "https://" + html.slice(ai, end).split(String.fromCharCode(92) + "/").join("/");
    }
  }
  if (!audioUrl) throw new AppError("audio_not_found", "没找到这一集的音频，可能是付费或下架单集", 422);
  return { title: cleanTitle(title), podcast, cover, audioUrl, duration };
}

function metaContent(html, prop) {
  const i = html.indexOf(prop);
  if (i < 0) return "";
  const ci = html.indexOf("content=", i);
  if (ci < 0) return "";
  const q = html[ci + 8];
  const vs = ci + 9;
  const ve = html.indexOf(q, vs);
  return ve > vs ? decodeEntities(html.slice(vs, ve)) : "";
}
function decodeEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
function cleanTitle(t) { return t.replace(/ *[|｜-] *小宇宙.*/, "").trim(); }

function findEpisodeFields(root) {
  const out = { title: "", cover: "", podcast: "", audioUrl: "", duration: 0 };
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 12 || seen.has(node)) return;
    seen.add(node);
    if (!Array.isArray(node)) {
      const media = node.media || node.enclosure || {};
      const cand = media?.source?.url || media?.url || node.audioUrl || node.audio_url || "";
      if (!out.audioUrl && typeof cand === "string" && (cand.includes(".m4a") || cand.includes(".mp3"))) out.audioUrl = cand;
      if (!out.audioUrl && typeof node.url === "string" && node.url.includes("media.xyzcdn.net")) out.audioUrl = node.url;
      if (out.audioUrl && node.title && !out.title) out.title = String(node.title);
      const img = node.image?.picUrl || node.image?.url || node.coverUrl || node.cover_url || "";
      if (!out.cover && typeof img === "string" && img.startsWith("http")) out.cover = img;
      if (!out.podcast && node.podcast?.title) out.podcast = String(node.podcast.title);
      const d = Number(node.duration);
      if (!out.duration && d > 60 && d < 6 * 3600) out.duration = d;
    }
    for (const v of Object.values(node)) walk(v, depth + 1);
  };
  walk(root, 0);
  return out;
}

function cleanKey(env) {
  return String(env.SILICONFLOW_API_KEY).split(" ").join("").split(String.fromCharCode(10)).join("").split(String.fromCharCode(13)).join("").split(String.fromCharCode(9)).join("");
}
// --- SiliconFlow transcription -------------------------------------------------
async function transcribe(env, audioUrl) {
  const audioRes = await fetch(audioUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15", "Referer": "https://www.xiaoyuzhoufm.com/" },
  });
  if (!audioRes.ok) throw new AppError("audio_fetch_failed", "拿不到这一集的音频，换一集试试", 502);
  const buf = await audioRes.arrayBuffer();
  if (buf.byteLength > MAX_AUDIO_BYTES) {
    throw new AppError("too_long", "这一集太长了，先换一集短一点的试试", 422);
  }
  const form = new FormData();
  const isMp3 = audioUrl.includes(".mp3");
  form.append("file", new Blob([buf], { type: isMp3 ? "audio/mpeg" : "audio/mp4" }), isMp3 ? "episode.mp3" : "episode.m4a");
  form.append("model", ASR_MODEL);

  const res = await fetch(SF_BASE + "/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: "Bearer " + cleanKey(env) },
    body: form,
  });
  if (res.status === 429) throw new AppError("quota", "今天的免费额度用完了，明天再来听这一集", 429);
  if (!res.ok) throw new AppError("transcribe_failed", "转录失败（" + res.status + "），换一集 40 分钟内的试试", 502);
  const data = await res.json().catch(() => ({}));
  // SenseVoice may emit tags like <|en|><|NEUTRAL|><|Speech|> — strip them.
  return String(data.text || "").replace(/<[^>]*>/g, "").trim();
}

async function transcribePart(env, audioUrl, part, parts) {
  const audioRes = await fetch(audioUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15", "Referer": "https://www.xiaoyuzhoufm.com/" },
  });
  if (!audioRes.ok) throw new AppError("audio_fetch_failed", "拿不到这一集的音频，换一集试试", 502);
  const buf = await audioRes.arrayBuffer();
  if (buf.byteLength > MAX_AUDIO_BYTES) throw new AppError("too_long", "这一集太长了，先换一集短一点的试试", 422);
  const isMp3 = audioUrl.includes(".mp3");
  const chunk = Math.ceil(buf.byteLength / parts);
  const slice = isMp3 && parts > 1 ? buf.slice(part * chunk, Math.min(buf.byteLength, (part + 1) * chunk)) : buf;
  const form = new FormData();
  form.append("file", new Blob([slice], { type: isMp3 ? "audio/mpeg" : "audio/mp4" }), isMp3 ? "episode.mp3" : "episode.m4a");
  form.append("model", ASR_MODEL);
  const res = await fetch(SF_BASE + "/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: "Bearer " + cleanKey(env) },
    body: form,
  });
  if (res.status === 429) throw new AppError("quota", "今天的免费额度用完了，明天再来听这一集", 429);
  if (!res.ok) throw new AppError("transcribe_failed", "转录失败（" + res.status + "），正在重试", 502);
  const data = await res.json().catch(() => ({}));
  return String(data.text || "").replace(/<[^>]*>/g, "").trim();
}

// --- Segmentation + estimated timestamps ---------------------------------------
function segmentText(text) {
  const clean = text.split(String.fromCharCode(10)).join(" ").replace(/ +/g, " ").trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?。！？]+[.!?。！？]+["'”’)]? *|[^.!?。！？]+/g) || [clean];
  const lines = [];
  let cur = "";
  for (const s of sentences) {
    const piece = s.trim();
    if (!piece) continue;
    if (cur && (cur.length + piece.length > 220)) { lines.push(cur); cur = piece; }
    else cur = cur ? cur + " " + piece : piece;
    if (cur.length >= 140) { lines.push(cur); cur = ""; }
  }
  if (cur) lines.push(cur);
  return lines;
}
function estimateDuration(lines) {
  const words = lines.join(" ").split(" ").length;
  return Math.round(words / 2.5); // ~150 wpm
}
function assignTimes(lines, duration) {
  const totalChars = lines.reduce((a, l) => a + l.length, 0) || 1;
  let t = 0;
  return lines.map(line => {
    const span = duration * (line.length / totalChars);
    const seg = { start: round2(t), end: round2(t + span), en: line, zh: "" };
    t += span;
    return seg;
  });
}

// --- SiliconFlow translation (Hunyuan-MT-7B, one segment per call) -------------
async function translateAll(env, lines) {
  const out = new Array(lines.length).fill("");
  const BATCH = 12;
  const batches = [];
  for (let i = 0; i < lines.length; i += BATCH) batches.push(i);
  let idx = 0;
  async function worker() {
    while (idx < batches.length) {
      const start = batches[idx++];
      const slice = lines.slice(start, start + BATCH);
      const numbered = slice.map((l, j) => "[" + (j + 1) + "] " + l).join(String.fromCharCode(10));
      try {
        const text = await translateOne(env, numbered, 0, true);
        let curIdx = -1;
        for (const row of text.split(String.fromCharCode(10))) {
          const m = row.match(new RegExp("^..([0-9]+).. *(.*)"));
          if (m) { curIdx = start + Number(m[1]) - 1; out[curIdx] = m[2].trim(); }
          else if (curIdx >= 0 && row.trim()) out[curIdx] = (out[curIdx] + " " + row.trim()).trim();
        }
      } catch {}
      for (let j = 0; j < slice.length; j++) {
        if (!out[start + j]) out[start + j] = await translateOne(env, slice[j]).catch(() => "");
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, batches.length) }, worker));
  return out;
}
async function translateOne(env, line, attempt = 0, batched = false) {
  const res = await fetch(SF_BASE + "/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + cleanKey(env), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MT_MODEL,
      temperature: 0.2,
      messages: [{ role: "user", content: (batched ? "把下面带编号的英文逐条翻译成中文，保持编号和换行，不要额外解释。" : "把下面的文本翻译成中文，不要额外解释。") + String.fromCharCode(10) + line }],
    }),
  });
  if (res.status === 429 && attempt < 5) {
    await sleep(1500 * (attempt + 1));
    return translateOne(env, line, attempt + 1, batched);
  }
  if (!res.ok) throw new Error("translate_failed");
  const data = await res.json();
  return String(data.choices?.[0]?.message?.content || "").trim();
}

// --- Async job: server keeps working, browser only polls ----------------------
async function runJob(env, body, cacheId, episodeId, directAudio) {
  try {
    const cached = await cacheGet(env, cacheId);
    if (cached) {
      await cachePut(env, "job-" + cacheId, { status: "done", result: { ...cached, cached: true } });
      return;
    }
    let tresult = await cacheGet(env, cacheId + "-transcript");
    if (!tresult) {
      const ep = directAudio
        ? { title: String(body.title || ""), podcast: String(body.podcast || ""), cover: String(body.cover || ""), audioUrl: directAudio, duration: Number(body.duration) || 0 }
        : await resolveEpisode(episodeId);
      const text = await transcribe(env, ep.audioUrl);
      const lines = segmentText(text);
      if (!lines.length) throw new AppError("empty_transcript", "这一集没听出内容，换一集试试", 422);
      const duration = ep.duration || estimateDuration(lines);
      tresult = {
        title: ep.title, podcast: ep.podcast, cover: ep.cover,
        audioUrl: ep.audioUrl, duration, segments: assignTimes(lines, duration),
        cached: false, episodeId: cacheId, needsTranslation: true,
      };
      await cachePut(env, cacheId + "-transcript", tresult);
    }
    const segs = tresult.segments;
    const total = Math.ceil(segs.length / 12);
    for (let i = 0, batch = 0; i < segs.length; i += 12, batch++) {
      const slice = segs.slice(i, i + 12).map(s => s.en || "");
      const zh = await translateAll(env, slice).catch(() => []);
      zh.forEach((z, j) => { if (segs[i + j]) segs[i + j].zh = z || ""; });
      await cachePut(env, "job-" + cacheId, { status: "running", stage: "translate", done: batch + 1, total });
    }
    const result = { ...tresult, segments: segs, needsTranslation: false };
    await cachePut(env, cacheId, result);
    await cachePut(env, "job-" + cacheId, { status: "done", result });
  } catch (e) {
    const message = e instanceof AppError ? e.message : "翻译时出了点问题，请稍后再试一次";
    await cachePut(env, "job-" + cacheId, { status: "failed", message }).catch(() => {});
  }
}

// --- Cache: KV if bound, else Cache API ----------------------------------------
async function cacheGet(env, episodeId) {
  if (env.CACHE_KV) {
    const v = await env.CACHE_KV.get("ep:v2:" + episodeId, "json").catch(() => null);
    if (v) return v;
  }
  const hit = await caches.default.match(cacheKey(episodeId)).catch(() => null);
  return hit ? hit.json().catch(() => null) : null;
}
async function cachePut(env, episodeId, result) {
  if (env.CACHE_KV) await env.CACHE_KV.put("ep:v2:" + episodeId, JSON.stringify(result)).catch(() => {});
  await caches.default.put(cacheKey(episodeId),
    new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=604800" } })
  ).catch(() => {});
}
function cacheKey(episodeId) { return new Request("https://odczyt-cache.internal/ep/v2/" + episodeId); }
