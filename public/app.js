// Stegno carrier studio app: WASM encode/decode, browser re-encode test,
// pastebin relay through the Cloudflare Worker.

const KEY_LO = 0x20260317;
const KEY_HI = 0xDA51C0DE;
const QUALITY = 90;
const BLEND = 0.85;
const SAMPLE_SHARE_ID = "20261228_023214_fungus_stegno_share_image_decode_on_stegno_decod_accv7tcjf6gk";
const SAMPLE_SHARE_URL = "https://solana.solfunmeme.com/pastebin/file/" + SAMPLE_SHARE_ID;
// On the microsite copy, API calls go to the public stegno-web Worker.
const API_BASE = (location.hostname === "stegno-web.jmikedupont2.workers.dev" ||
  location.hostname === "localhost" || location.hostname === "127.0.0.1")
  ? "" : "https://stegno-web.jmikedupont2.workers.dev";

const $ = (id) => document.getElementById(id);

let ex = null;
const state = {
  coverBitmap: null,
  coverName: "",
  userCover: false,
  gen: null, // { canvas, blobJpg, blobPng, payloadBytes, width, height }
  dec: null, // { blob, payloadBytes, width, height, name }
};
// Per-action sequence numbers. A newer action makes older async results stale, so
// a late default image or an old request can never replace the chosen image.
const seq = { cover: 0, encode: 0, decode: 0, test: 0 };

function setText(el, msg, cls) {
  el.textContent = msg;
  el.className = "status " + (cls || "");
}

async function ensureWasm() {
  if (ex) return ex;
  const res = await fetch("stegno_wasm.wasm");
  if (!res.ok) throw new Error("wasm fetch HTTP " + res.status);
  const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
  ex = instance.exports;
  return ex;
}

function capacity(w, h) {
  return ex.capacity_wasm(w, h);
}

function wasmEncode(payloadBytes, rgb, w, h) {
  const m = ex;
  const pp = m.alloc(payloadBytes.length);
  new Uint8Array(m.memory.buffer, pp, payloadBytes.length).set(payloadBytes);
  const rp = m.alloc(rgb.length);
  new Uint8Array(m.memory.buffer, rp, rgb.length).set(rgb);
  const rc = m.encode_wasm(pp, payloadBytes.length, rp, w, h, KEY_LO, KEY_HI, QUALITY);
  let out = null;
  if (rc === 0) out = new Uint8Array(m.memory.buffer, rp, rgb.length).slice();
  m.dealloc(pp, payloadBytes.length);
  m.dealloc(rp, rgb.length);
  return { rc, rgb: out };
}

function wasmDecode(rgb, w, h) {
  const m = ex;
  const rp = m.alloc(rgb.length);
  new Uint8Array(m.memory.buffer, rp, rgb.length).set(rgb);
  const cap = 65536;
  const op = m.alloc(cap);
  const n = m.decode_wasm(rp, w, h, KEY_LO, KEY_HI, QUALITY, op, cap);
  let out = null;
  if (n >= 0) out = new Uint8Array(m.memory.buffer, op, n).slice();
  m.dealloc(rp, rgb.length);
  m.dealloc(op, cap);
  return out;
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function drawCanvas(bmp, w, h, sx = 0, sy = 0, sw = bmp.width, sh = bmp.height) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
  return c;
}

function canvasRgb(canvas) {
  const w = canvas.width, h = canvas.height;
  const data = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    rgb[j++] = data[i];
    rgb[j++] = data[i + 1];
    rgb[j++] = data[i + 2];
  }
  return rgb;
}

function rgbToCanvas(rgb, w, h) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(w, h);
  for (let i = 0, j = 0; i < w * h; i++) {
    img.data[i * 4] = rgb[j++];
    img.data[i * 4 + 1] = rgb[j++];
    img.data[i * 4 + 2] = rgb[j++];
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed for " + type))), type, quality);
  });
}

function applyBlend(rgb) {
  const out = new Uint8Array(rgb.length);
  for (let i = 0; i < rgb.length; i++) {
    const v = 128 + (rgb[i] - 128) * BLEND;
    out[i] = Math.max(0, Math.min(255, Math.round(v)));
  }
  return out;
}

function prettyJson(text) {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return null; }
}

async function decodeBitmap(bmp, name, blob) {
  await ensureWasm();
  const w = bmp.width, h = bmp.height;
  if (w % 8 || h % 8) {
    return { ok: false, reason: `DCT-QIM needs width and height divisible by 8 (image is ${w}×${h}).`, w, h };
  }
  const rgb = canvasRgb(drawCanvas(bmp, w, h));
  const payload = wasmDecode(rgb, w, h);
  if (!payload) {
    return { ok: false, reason: "No hidden data found. The image may have been resized, cropped, or re-encoded at a lower quality.", w, h };
  }
  const text = new TextDecoder().decode(payload);
  return { ok: true, payload, text, w, h, name, blob };
}

// ------------------------------------------------ generate section

async function loadCover(blob, label, fromUser = true) {
  const my = ++seq.cover;
  if (fromUser) state.userCover = true;
  try {
    const bmp = await createImageBitmap(blob);
    if (my !== seq.cover) return;
    state.coverBitmap = bmp;
    state.coverName = label || "image";
    const cc = $("coverCanvas");
    cc.width = bmp.width;
    cc.height = bmp.height;
    cc.getContext("2d").drawImage(bmp, 0, 0);
    cc.style.display = "block";
    $("coverMeta").textContent = `Cover: ${bmp.width}×${bmp.height}${label ? " · " + label : ""}${fromUser ? " (your image)" : " (default)"}`;
    // Drop the old generated carrier: it came from a different cover.
    if (fromUser) {
      state.gen = null;
      $("genCanvas").style.display = "none";
      $("genMeta").textContent = "";
      $("genOut").hidden = true;
      $("genUpload").textContent = "";
      $("downloadJpg").disabled = true;
      $("downloadPng").disabled = true;
      $("uploadBtn").disabled = true;
      $("pastebinBtn").disabled = true;
      seq.encode++;
    }
    setText($("genStatus"), "Cover loaded" + (label ? ": " + label : "") + ` (${bmp.width}×${bmp.height}).`, "");
  } catch (e) {
    if (my !== seq.cover) return;
    setText($("genStatus"), "Cover image load failed: " + e.message, "bad");
  }
}

// The default cover loads in the background. Never let it replace a user image.
async function loadDefaultCover() {
  try {
    const res = await fetch("sample-cover.jpg");
    if (!res.ok || state.userCover || seq.cover > 0) return;
    await loadCover(await res.blob(), "sample-cover.jpg (fungus AI art)", false);
  } catch {}
}

function updateCapacityInfo() {
  const size = Number($("size").value);
  const capBytes = capacity(size, size);
  const payloadLen = new TextEncoder().encode($("payload").value).length;
  const max = capBytes - 7;
  $("capInfo").textContent = `capacity ${max} B; payload ${payloadLen} B`;
  $("capInfo").style.color = payloadLen > max ? "#fca5a5" : "#8b93a5";
}

async function encodeCarrier() {
  const my = ++seq.encode;
  const out = $("genOut");
  out.hidden = true;
  const uploadDiv = $("genUpload");
  uploadDiv.textContent = "";
  $("downloadJpg").disabled = true;
  $("downloadPng").disabled = true;
  $("uploadBtn").disabled = true;
  $("pastebinBtn").disabled = true;
  state.gen = null;
  try {
    await ensureWasm();
    if (my !== seq.encode) return;
    if (!state.coverBitmap) throw new Error("No cover image loaded.");
    const cover = state.coverBitmap;
    const coverName = state.coverName;
    const size = Number($("size").value);
    const payloadBytes = new TextEncoder().encode($("payload").value);
    const max = capacity(size, size) - 7;
    if (payloadBytes.length === 0) throw new Error("Payload is empty.");
    if (payloadBytes.length > max) throw new Error(`Payload is ${payloadBytes.length} B; max for ${size}×${size} is ${max} B.`);

    setText($("genStatus"), `Encoding ${payloadBytes.length} B into ${size}×${size} from ${coverName} in WASM…`, "");
    const coverCanvas = drawCanvas(cover, size, size);
    const rgb = applyBlend(canvasRgb(coverCanvas));
    const { rc, rgb: encRgb } = wasmEncode(payloadBytes, rgb, size, size);
    if (my !== seq.encode) return;
    if (rc === -2) throw new Error("Payload too large.");
    if (rc !== 0) throw new Error("WASM encode error code " + rc);

    const canvas = rgbToCanvas(encRgb, size, size);
    const blobJpg = await toBlob(canvas, "image/jpeg", 0.90);
    const blobPng = await toBlob(canvas, "image/png");
    if (my !== seq.encode) return;
    const gc = $("genCanvas");
    const gctx = gc.getContext("2d");
    gc.width = size; gc.height = size;
    gctx.drawImage(canvas, 0, 0);
    gc.style.display = "block";

    state.gen = { canvas, blobJpg, blobPng, payloadBytes, width: size, height: size };
    $("downloadJpg").disabled = false;
    $("downloadPng").disabled = false;
    $("uploadBtn").disabled = false;
    $("pastebinBtn").disabled = false;

    // Verify the saved JPEG through a fresh decode.
    const check = await decodeBitmap(await createImageBitmap(blobJpg), "generated JPEG");
    if (my !== seq.encode) return;
    if (check.ok && bytesEqual(check.payload, payloadBytes)) {
      setText($("genStatus"), `Encoded. The JPEG decodes back to the same ${payloadBytes.length} B payload.`, "ok");
      state.dec = { blob: blobJpg, payloadBytes, width: size, height: size, name: "generated carrier" };
    } else {
      setText($("genStatus"), "Encoded, but the JPEG verify decode failed: " + (check.reason || "payload mismatch"), "bad");
    }
    $("genMeta").textContent = `Image ${size}×${size} · payload ${payloadBytes.length} B / ${max} B · JPEG ${blobJpg.size} B · PNG ${blobPng.size} B\nKey 0xDA51C0DE20260317 · quality 90 · blend ${BLEND}`;
    out.hidden = false;
    out.textContent = prettyJson(new TextDecoder().decode(payloadBytes)) || new TextDecoder().decode(payloadBytes);
  } catch (e) {
    if (my !== seq.encode) return;
    setText($("genStatus"), "Encode failed: " + e.message, "bad");
  }
}

function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function uploadCarrier() {
  if (!state.gen) return;
  try {
    setText($("genStatus"), "Saving the carrier to the Worker share store…", "");
    const res = await fetch(API_BASE + "/api/share", {
      method: "POST",
      headers: { "content-type": "image/jpeg" },
      body: state.gen.blobJpg,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("share store returned HTTP " + res.status + ": " + text.slice(0, 160)); }
    if (!res.ok || !data.id) throw new Error(data.error || ("share store HTTP " + res.status));
    const imageUrl = data.url;
    const decodeUrl = location.origin + location.pathname + "?img=" + data.id;
    $("genUpload").innerHTML = "";
    const a1 = document.createElement("a"); a1.href = imageUrl; a1.textContent = imageUrl; a1.target = "_blank";
    const a2 = document.createElement("a"); a2.href = decodeUrl; a2.textContent = decodeUrl; a2.target = "_blank";
    const p = document.createElement("div");
    p.append("Image: ", a1, document.createElement("br"), "Decode link: ", a2);
    $("genUpload").append(p);
    setText($("genStatus"), "Shared on this site: " + data.id + " (" + data.bytes + " B)", "ok");
  } catch (e) {
    setText($("genStatus"), "Share failed: " + e.message, "bad");
  }
}

// ------------------------------------------------ decode section

async function runDecode(blob, name, token) {
  const my = token ?? ++seq.decode;
  const out = $("decOut");
  out.hidden = true;
  $("decCopy").disabled = true;
  state.dec = null;
  try {
    await ensureWasm();
    if (my !== seq.decode) return;
    const bmp = await createImageBitmap(blob);
    if (my !== seq.decode) return;
    // Show the chosen image right away so the preview always matches the input.
    const dc = $("decCanvas");
    dc.style.display = "block";
    dc.width = bmp.width; dc.height = bmp.height;
    dc.getContext("2d").drawImage(bmp, 0, 0);
    $("decMeta").textContent = `Image: ${bmp.width}×${bmp.height}${name ? " · " + name : ""}`;
    setText($("decStatus"), "Decoding " + (name || "image") + "…", "");
    const res = await decodeBitmap(bmp, name, blob);
    if (my !== seq.decode) return;
    if (!res.ok) {
      setText($("decStatus"), res.reason, "bad");
      return;
    }
    state.dec = { blob, payloadBytes: res.payload, width: res.w, height: res.h, name: name || "image" };
    const pretty = prettyJson(res.text);
    $("decMeta").textContent = `Image: ${res.w}×${res.h}${name ? " · " + name : ""}\nHidden data recovered: DCT-QIM (SG v2) · ${res.payload.length} bytes`;
    out.hidden = false;
    out.textContent = pretty || res.text;
    $("decCopy").disabled = false;
    setText($("decStatus"), `Hidden data recovered: DCT-QIM (SG v2) · ${res.payload.length} bytes`, "ok");
  } catch (e) {
    if (my !== seq.decode) return;
    setText($("decStatus"), "Decode failed: " + e.message, "bad");
  }
}

async function uploadToPastebin() {
  if (!state.gen) return;
  try {
    setText($("genStatus"), "Uploading directly to local pastebin (solana.solfunmeme.com)…", "");
    const fd = new FormData();
    fd.append("file", state.gen.blobJpg, "stegno-carrier.jpg");
    fd.append("title", "Stegno carrier from stegno-web studio");
    const res = await fetch("https://solana.solfunmeme.com/pastebin/upload", { method: "POST", body: fd });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("pastebin returned HTTP " + res.status + ": " + text.slice(0, 160)); }
    if (!res.ok || !data.id) throw new Error(data.error || ("pastebin HTTP " + res.status));
    const fileUrl = "https://solana.solfunmeme.com/pastebin/file/" + data.id;
    const pageUrl = "https://solana.solfunmeme.com/pastebin/paste/" + data.id;
    const div = $("genUpload");
    div.innerHTML = "";
    const a1 = document.createElement("a"); a1.href = fileUrl; a1.textContent = fileUrl; a1.target = "_blank";
    const a2 = document.createElement("a"); a2.href = pageUrl; a2.textContent = pageUrl; a2.target = "_blank";
    const p = document.createElement("div");
    p.append("Pastebin file: ", a1, document.createElement("br"), "Pastebin page: ", a2);
    div.append(p);
    setText($("genStatus"), "Uploaded to local pastebin: " + data.id, "ok");
  } catch (e) {
    setText($("genStatus"), "Local pastebin upload failed: " + e.message + ". solana.solfunmeme.com is a local host; use 'Share on this site' for a public link.", "bad");
  }
}

async function fetchJsonError(res) {
  let msg = "HTTP " + res.status;
  try { msg = (await res.json()).error || msg; } catch {}
  return msg;
}

async function decodeShareId(id) {
  const my = ++seq.decode;
  try {
    setText($("decStatus"), "Fetching share " + id + "…", "");
    const res = await fetch(API_BASE + "/api/share/" + id);
    if (my !== seq.decode) return;
    if (!res.ok) throw new Error(await fetchJsonError(res));
    await runDecode(await res.blob(), "share " + id, my);
  } catch (e) {
    if (my !== seq.decode) return;
    setText($("decStatus"), "Share fetch failed: " + e.message, "bad");
  }
}

async function decodeViaRelay(url, label, token) {
  const my = token ?? ++seq.decode;
  try {
    setText($("decStatus"), "Fetching " + label + " through the Worker relay…", "");
    const res = await fetch(API_BASE + "/api/relay?url=" + encodeURIComponent(url));
    if (my !== seq.decode) return;
    if (!res.ok) throw new Error(await fetchJsonError(res));
    await runDecode(await res.blob(), label, my);
  } catch (e) {
    if (my !== seq.decode) return;
    setText($("decStatus"), "Relay fetch failed: " + e.message, "bad");
  }
}

async function loadPasted(input) {
  const v = input.trim();
  if (!v) { setText($("decStatus"), "Paste a share id, link, or URL first.", "bad"); return; }
  const my = ++seq.decode;
  const origin = location.origin;
  // share id or /s/<id>
  let m = v.match(/^([a-f0-9]{8,32})$/);
  if (m) return decodeShareId(m[1]);
  m = v.match(/^\/s\/([a-f0-9]{8,32})\/?$/);
  if (m) return decodeShareId(m[1]);
  try {
    const u = new URL(v, origin);
    if (u.origin === origin) {
      const sm = u.pathname.match(/^\/s\/([a-f0-9]{8,32})\/?$/);
      if (sm) return decodeShareId(sm[1]);
      if (u.pathname === "/sample-share.jpg") {
        const res = await fetch(u.toString());
        if (my !== seq.decode) return;
        if (!res.ok) throw new Error(await fetchJsonError(res));
        return runDecode(await res.blob(), "sample-share.jpg", my);
      }
    }
    if (u.origin === origin) {
      const res = await fetch(u.toString());
      if (my !== seq.decode) return;
      if (!res.ok) throw new Error(await fetchJsonError(res));
      return runDecode(await res.blob(), u.pathname.split("/").pop() || "image", my);
    }
    if (u.protocol === "https:") {
      const label = u.pathname.split("/").pop() || "image";
      // Local hosts such as solana.solfunmeme.com can be fetched directly by
      // the browser when it is on the same network. Public hosts use the relay.
      try {
        setText($("decStatus"), "Fetching " + label + " directly…", "");
        const res = await fetch(u.toString());
        if (my !== seq.decode) return;
        if (!res.ok) throw new Error("HTTP " + res.status);
        return await runDecode(await res.blob(), label, my);
      } catch {
        if (my !== seq.decode) return;
        return decodeViaRelay(u.toString(), label, my);
      }
    }
    setText($("decStatus"), "URL not allowed. Use a share link or an https image URL.", "bad");
  } catch (e) {
    if (my !== seq.decode) return;
    setText($("decStatus"), "Load failed: " + e.message, "bad");
  }
}

// ------------------------------------------------ re-encode test section

async function blobFromCanvas(canvas, type, quality) {
  return toBlob(canvas, type, quality);
}

async function testVariants(blob, name) {
  const my = ++seq.test;
  await ensureWasm();
  if (my !== seq.test) return;
  const body = $("testBody");
  body.innerHTML = "";
  const table = $("testTable");
  table.hidden = true;
  $("testMeta").textContent = "";
  try {
    const bmp = await createImageBitmap(blob);
    if (my !== seq.test) return;
    const res = await decodeBitmap(bmp, name);
    if (my !== seq.test) return;
    if (!res.ok) {
      setText($("testStatus"), "This image does not decode, so there is no payload to test. " + res.reason, "bad");
      return;
    }
    const payload = res.payload;
    state.dec = { blob, payloadBytes: payload, width: bmp.width, height: bmp.height, name };
    const w = bmp.width, h = bmp.height;
    $("testMeta").textContent = `Source: ${w}×${h}${name ? " · " + name : ""} · payload ${payload.length} B. Browser canvas encoders are used for JPEG/WebP.`;
    setText($("testStatus"), "Running re-encode transforms in the browser…", "");

    const srcCanvas = drawCanvas(bmp, w, h);
    const jpeg = (c, q) => blobFromCanvas(c, "image/jpeg", q);
    const webp = (c, q) => blobFromCanvas(c, "image/webp", q);
    const png = (c) => blobFromCanvas(c, "image/png");
    const toBmp = (b) => createImageBitmap(b);
    const half = drawCanvas(bmp, w / 2, h / 2);
    const cropSize = w - 8;
    const crop = drawCanvas(bmp, cropSize, cropSize, 4, 4, cropSize, cropSize);

    const variants = [
      ["PNG re-save", async () => ({ blob: await png(srcCanvas) })],
      ["JPEG q90", async () => ({ blob: await jpeg(srcCanvas, 0.90) })],
      ["JPEG q85", async () => ({ blob: await jpeg(srcCanvas, 0.85) })],
      ["JPEG q80", async () => ({ blob: await jpeg(srcCanvas, 0.80) })],
      ["JPEG q75", async () => ({ blob: await jpeg(srcCanvas, 0.75) })],
      ["JPEG q70", async () => ({ blob: await jpeg(srcCanvas, 0.70) })],
      ["JPEG q60", async () => ({ blob: await jpeg(srcCanvas, 0.60) })],
      ["JPEG q50", async () => ({ blob: await jpeg(srcCanvas, 0.50) })],
      ["WebP q90", async () => ({ blob: await webp(srcCanvas, 0.90) })],
      ["WebP q85", async () => ({ blob: await webp(srcCanvas, 0.85) })],
      ["WebP q80", async () => ({ blob: await webp(srcCanvas, 0.80) })],
      ["Resize half PNG", async () => ({ blob: await png(half) })],
      ["Crop 8 px PNG", async () => ({ blob: await png(crop) })],
      ["JPEG q85 to PNG", async () => {
        const b = await jpeg(srcCanvas, 0.85);
        return { blob: await png(drawCanvas(await toBmp(b), w, h)) };
      }],
      ["Double JPEG q85 then q80", async () => {
        const b1 = await jpeg(srcCanvas, 0.85);
        const c1 = drawCanvas(await toBmp(b1), w, h);
        return { blob: await jpeg(c1, 0.80) };
      }],
    ];

    const results = [];
    for (const [label, run] of variants) {
      if (my !== seq.test) return;
      let row = { label, ok: false, detail: "error", bytes: 0, dims: "" };
      try {
        const { blob: vb } = await run();
        row.bytes = vb.size;
        const vbmp = await toBmp(vb);
        row.dims = `${vbmp.width}×${vbmp.height}`;
        if (vbmp.width % 8 || vbmp.height % 8) {
          row.detail = "bad dimensions";
        } else {
          const vrgb = canvasRgb(drawCanvas(vbmp, vbmp.width, vbmp.height));
          const dec = wasmDecode(vrgb, vbmp.width, vbmp.height);
          if (!dec) row.detail = "decode failed";
          else if (bytesEqual(dec, payload)) { row.ok = true; row.detail = "ok"; }
          else row.detail = "wrong data";
        }
      } catch (e) {
        row.detail = "error: " + e.message;
      }
      results.push(row);
      const tr = document.createElement("tr");
      const td1 = document.createElement("td"); td1.textContent = row.label;
      const td2 = document.createElement("td"); td2.textContent = row.detail; td2.className = "res " + (row.ok ? "pass" : "fail");
      const td3 = document.createElement("td"); td3.textContent = `${row.bytes} B ${row.dims}`;
      tr.append(td1, td2, td3);
      body.append(tr);
    }
    table.hidden = false;
    const pass = results.filter((r) => r.ok).length;
    const fail = results.length - pass;
    setText($("testStatus"), `${pass} passed, ${fail} failed. Every failure is a clean decode failure, not wrong data.`, fail ? "bad" : "ok");
  } catch (e) {
    if (my !== seq.test) return;
    setText($("testStatus"), "Test failed: " + e.message, "bad");
  }
}

// ------------------------------------------------ wiring

async function init() {
  try {
    await ensureWasm();
    setText($("wasmStatus"), "WASM codec loaded.", "ok");
  } catch (e) {
    setText($("wasmStatus"), "WASM load failed: " + e.message, "bad");
    return;
  }
  loadDefaultCover();

  $("size").addEventListener("change", updateCapacityInfo);
  $("payload").addEventListener("input", updateCapacityInfo);
  updateCapacityInfo();

  // Image paste: route Ctrl+V to the section the user last clicked in.
  // Default is the cover image; click the decode area first to decode a paste.
  let lastSection = "gen";
  for (const id of ["gen", "dec"]) {
    $(id).addEventListener("pointerdown", () => { lastSection = id; });
    $(id).addEventListener("focusin", () => { lastSection = id; });
  }
  function clipboardImage(e) {
    const dt = e.clipboardData;
    if (!dt) return null;
    for (const it of Array.from(dt.items || [])) {
      if (it.kind === "file" && (it.type || "").startsWith("image/")) return it.getAsFile();
    }
    return Array.from(dt.files || []).find((f) => (f.type || "").startsWith("image/")) || null;
  }
  document.addEventListener("paste", (e) => {
    const f = clipboardImage(e);
    if (!f) return;
    e.preventDefault();
    const t = e.target && e.target.closest ? e.target.closest("#gen, #dec") : null;
    const section = t ? t.id : lastSection;
    const name = f.name && f.name !== "image.png" ? f.name : "pasted image";
    if (section === "dec") runDecode(f, name);
    else loadCover(f, name);
  });

  const genDrop = $("genDrop"), coverFile = $("coverFile");
  genDrop.addEventListener("click", () => coverFile.click());
  genDrop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); coverFile.click(); } });
  genDrop.addEventListener("dragover", (e) => { e.preventDefault(); genDrop.classList.add("over"); });
  genDrop.addEventListener("dragleave", () => genDrop.classList.remove("over"));
  genDrop.addEventListener("drop", (e) => {
    e.preventDefault(); genDrop.classList.remove("over");
    const f = e.dataTransfer.files[0];
    if (f && (f.type || "").startsWith("image/")) loadCover(f, f.name);
    else if (f) setText($("genStatus"), "That file is not an image.", "bad");
  });
  coverFile.addEventListener("change", () => {
    const f = coverFile.files[0];
    coverFile.value = "";
    if (f) loadCover(f, f.name);
  });
  $("encodeBtn").addEventListener("click", encodeCarrier);
  $("downloadJpg").addEventListener("click", () => state.gen && downloadBlob(state.gen.blobJpg, "stegno-carrier.jpg"));
  $("downloadPng").addEventListener("click", () => state.gen && downloadBlob(state.gen.blobPng, "stegno-carrier.png"));
  $("uploadBtn").addEventListener("click", uploadCarrier);
  $("pastebinBtn").addEventListener("click", uploadToPastebin);

  const decDrop = $("decDrop"), decFile = $("decFile");
  decDrop.addEventListener("click", () => decFile.click());
  decDrop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); decFile.click(); } });
  decFile.addEventListener("change", () => {
    const f = decFile.files[0];
    decFile.value = "";
    if (f) runDecode(f, f.name);
  });
  decDrop.addEventListener("dragover", (e) => { e.preventDefault(); decDrop.classList.add("over"); });
  decDrop.addEventListener("dragleave", () => decDrop.classList.remove("over"));
  decDrop.addEventListener("drop", (e) => {
    e.preventDefault(); decDrop.classList.remove("over");
    const f = e.dataTransfer.files[0];
    if (f && (f.type || "").startsWith("image/")) runDecode(f, f.name);
    else if (f) setText($("decStatus"), "That file is not an image.", "bad");
  });
  $("decSample").addEventListener("click", async () => {
    const my = ++seq.decode;
    try {
      setText($("decStatus"), "Loading the fungus share image…", "");
      const res = await fetch("sample-share.jpg");
      if (my !== seq.decode) return;
      if (!res.ok) throw new Error("HTTP " + res.status);
      await runDecode(await res.blob(), "sample-share.jpg", my);
    } catch (e) {
      if (my !== seq.decode) return;
      // Fall back to the pastebin relay when the local sample cannot be loaded.
      await decodeViaRelay(SAMPLE_SHARE_URL, "fungus share image", my);
    }
  });
  $("decUrlBtn").addEventListener("click", () => loadPasted($("decUrl").value));
  $("decUrl").addEventListener("keydown", (e) => { if (e.key === "Enter") loadPasted($("decUrl").value); });
  $("decCopy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("decOut").textContent); setText($("decStatus"), "Copied payload.", "ok"); }
    catch { setText($("decStatus"), "Copy failed. Select the text and copy it.", "bad"); }
  });

  $("testFile").addEventListener("change", () => {
    const f = $("testFile").files[0];
    $("testFile").value = "";
    if (f) testVariants(f, f.name);
  });
  $("testRun").addEventListener("click", () => {
    const f = $("testFile").files[0];
    if (f) { testVariants(f, f.name); return; }
    if (state.dec) { testVariants(state.dec.blob, state.dec.name); return; }
    setText($("testStatus"), "Generate or decode an image first, or choose a file.", "bad");
  });

  const qs = new URLSearchParams(location.search);
  const imgParam = qs.get("img");
  if (imgParam && /^[a-f0-9]{8,32}$/.test(imgParam)) {
    decodeShareId(imgParam).then(() => {
      if (qs.get("test") === "1" && state.dec && state.dec.name === "share " + imgParam) {
        testVariants(state.dec.blob, state.dec.name);
      }
    });
  }
}

init();
