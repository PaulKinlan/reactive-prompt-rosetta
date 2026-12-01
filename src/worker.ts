import { handlePromptStep } from "./prompt-step.ts";

const STRICT_CSP =
  "default-src 'self'; " +
  "script-src 'self'; " +
  "style-src 'self' https://fonts.googleapis.com; " +
  "font-src 'self' https://fonts.gstatic.com; " +
  "img-src 'self' data:; " +
  "connect-src 'self'; " +
  "object-src 'none'; " +
  "base-uri 'self'; " +
  "form-action 'self'; " +
  "frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*;";

function withSecurityHeaders(
  response: Response,
  isHtml: boolean,
  extraHeaders?: Record<string, string>,
  method = "GET"
): Response {
  const headers = new Headers(response.headers);
  headers.delete("X-Frame-Options");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (isHtml) {
    headers.set("Content-Security-Policy", STRICT_CSP);
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/prompt-step") {
        return await handlePromptStep(request);
      }

      if (url.pathname === "/api/health") {
        return Response.json(
          {
            ok: true,
            service: "reactive-prompt-rosetta",
            timestamp: new Date().toISOString(),
          },
          {
            headers: {
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          }
        );
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        const assetReq = new Request(new URL("/index.html", url.origin), {
          method: request.method === "HEAD" ? "HEAD" : "GET",
          headers: request.headers,
        });
        const assetResp = await env.ASSETS.fetch(assetReq);
        return withSecurityHeaders(
          assetResp,
          true,
          {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
          },
          request.method
        );
      }

      const assetResp = await env.ASSETS.fetch(request);
      const isNoCacheAsset =
        url.pathname === "/styles.css" ||
        url.pathname === "/app.js" ||
        url.pathname.startsWith("/lib/");
      return withSecurityHeaders(
        assetResp,
        false,
        isNoCacheAsset ? { "Cache-Control": "no-cache" } : undefined,
        request.method
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          path: url.pathname,
          method: request.method,
          error: message,
        })
      );
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
