/**
 * Midas Money Care - Private Telegram Document Storage Relay (Cloudflare Worker)
 *
 * Required Encrypted Worker Secrets (Cloudflare Dashboard -> Settings -> Variables and Secrets):
 *   BOT_TOKEN      : Telegram Bot Token from @BotFather
 *   CHANNEL_ID     : Private Telegram Channel ID (e.g. -1003753961612)
 *   ACCESS_SECRET  : Strong private passphrase shared with your browser Settings modal
 *
 * Optional Environment Variable:
 *   ALLOWED_ORIGINS: Comma-separated allowed origins
 *                    (defaults to GitHub Pages & localhost origins)
 */

const DEFAULT_ALLOWED_ORIGINS = [
  "https://shreymoghariya.github.io",
  "https://shrey2711-patel.github.io"
];

function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1")
    ) {
      return true;
    }
  } catch {
    return false;
  }

  const extra = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  const allowed = extra.length > 0 ? extra : DEFAULT_ALLOWED_ORIGINS;
  return allowed.includes(origin);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-MMC-Secret",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (isAllowedOrigin(origin, env)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function jsonResponse(payload, status, request, env) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(request, env)
    }
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    if (!env.BOT_TOKEN || !env.CHANNEL_ID || !env.ACCESS_SECRET) {
      return jsonResponse(
        { success: false, error: "Worker secrets (BOT_TOKEN, CHANNEL_ID, ACCESS_SECRET) are not configured." },
        500,
        request,
        env
      );
    }

    const providedSecret = request.headers.get("X-MMC-Secret") || "";
    if (!constantTimeEqual(providedSecret, env.ACCESS_SECRET)) {
      return jsonResponse({ success: false, error: "Unauthorized" }, 401, request, env);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // 1. Health & Channel Verification
    if (request.method === "GET" && path === "/ping") {
      const meRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getMe`);
      const meJson = await meRes.json();
      if (!meJson.ok) {
        return jsonResponse({ success: false, error: meJson.description || "Invalid BOT_TOKEN" }, 400, request, env);
      }

      const chatRes = await fetch(
        `https://api.telegram.org/bot${env.BOT_TOKEN}/getChat?chat_id=${encodeURIComponent(env.CHANNEL_ID)}`
      );
      const chatJson = await chatRes.json();
      if (!chatJson.ok) {
        return jsonResponse({ success: false, error: chatJson.description || "Cannot access CHANNEL_ID" }, 400, request, env);
      }

      return jsonResponse(
        {
          success: true,
          botUsername: meJson.result.username,
          channelTitle: chatJson.result.title || "Private Channel",
          channelType: chatJson.result.type
        },
        200,
        request,
        env
      );
    }

    // 2. Upload Document to Private Telegram Channel
    if (request.method === "POST" && path === "/upload") {
      const incomingForm = await request.formData();
      const file = incomingForm.get("file");
      const caption = String(incomingForm.get("caption") || "").slice(0, 1024);

      if (!file || typeof file === "string") {
        return jsonResponse({ success: false, error: "Missing file field" }, 400, request, env);
      }

      const tgForm = new FormData();
      tgForm.append("chat_id", env.CHANNEL_ID);
      tgForm.append("document", file, file.name || "document");
      if (caption) tgForm.append("caption", caption);
      tgForm.append("disable_notification", "true");

      const tgRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, {
        method: "POST",
        body: tgForm
      });
      const tgJson = await tgRes.json();

      if (tgRes.status === 429) {
        return jsonResponse(
          {
            success: false,
            error: tgJson.description || "Rate limited by Telegram",
            retryAfter: (tgJson.parameters && tgJson.parameters.retry_after) || 5
          },
          429,
          request,
          env
        );
      }

      if (!tgJson.ok || !tgJson.result) {
        return jsonResponse(
          { success: false, error: tgJson.description || "Telegram upload failed" },
          502,
          request,
          env
        );
      }

      const msg = tgJson.result;
      const docObj =
        msg.document ||
        msg.animation ||
        msg.video ||
        msg.audio ||
        (Array.isArray(msg.photo) && msg.photo[msg.photo.length - 1]);

      if (!docObj || !docObj.file_id) {
        return jsonResponse({ success: false, error: "Telegram did not return a file_id" }, 502, request, env);
      }

      return jsonResponse(
        {
          success: true,
          fileId: docObj.file_id,
          messageId: msg.message_id,
          fileSize: docObj.file_size || 0
        },
        200,
        request,
        env
      );
    }

    // 3. Stream File Back by fileId (keeps BOT_TOKEN private on server)
    if (request.method === "GET" && path === "/file") {
      const fileId = url.searchParams.get("fileId") || "";
      if (!fileId) {
        return jsonResponse({ success: false, error: "Missing fileId query parameter" }, 400, request, env);
      }

      const infoRes = await fetch(
        `https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`
      );
      const infoJson = await infoRes.json();
      if (!infoJson.ok || !infoJson.result || !infoJson.result.file_path) {
        return jsonResponse(
          { success: false, error: infoJson.description || "Failed to locate Telegram file" },
          404,
          request,
          env
        );
      }

      const fileRes = await fetch(
        `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${infoJson.result.file_path}`
      );
      if (!fileRes.ok) {
        return jsonResponse({ success: false, error: "Failed to download Telegram file bytes" }, 502, request, env);
      }

      const headers = new Headers(corsHeaders(request, env));
      headers.set("Content-Type", fileRes.headers.get("Content-Type") || "application/octet-stream");
      headers.set("Cache-Control", "private, max-age=86400");
      return new Response(fileRes.body, { status: 200, headers });
    }

    // 4. Optional Cleanup of Deleted Policy Documents
    if (request.method === "POST" && path === "/delete") {
      let body = {};
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ success: false, error: "Invalid JSON body" }, 400, request, env);
      }
      const messageId = body && body.messageId;
      if (!messageId) {
        return jsonResponse({ success: false, error: "Missing messageId" }, 400, request, env);
      }

      const delRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: env.CHANNEL_ID,
          message_id: Number(messageId)
        })
      });
      const delJson = await delRes.json();
      return jsonResponse({ success: !!delJson.ok }, 200, request, env);
    }

    return jsonResponse({ success: false, error: "Not found" }, 404, request, env);
  }
};
