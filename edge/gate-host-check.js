// CloudFront Functions, JavaScript runtime 2.0.
// Viewer-request function for the /__gate* cache behavior. Behavior matching
// is path-only, so without this check the gate page would also be served on
// the distribution's default *.cloudfront.net hostname (and any other host).
// Only real, non-reserved site hosts reach the gate origin.

var SITE_SUFFIX = ".sites.heywegner.com";
var SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED = { api: true, gate: true, www: true, admin: true, mcp: true };

function notFound() {
  return {
    statusCode: 404,
    statusDescription: "Not Found",
    headers: {
      "content-type": { value: "text/plain; charset=utf-8" },
      "cache-control": { value: "no-store" }
    },
    body: { encoding: "text", data: "Not found" }
  };
}

function handler(event) {
  var request = event.request;
  var rawHost = (request.headers && request.headers.host && request.headers.host.value) || "";
  var host = String(rawHost).toLowerCase();
  var colon = host.indexOf(":");
  if (colon !== -1) host = host.slice(0, colon);

  if (host.length <= SITE_SUFFIX.length) return notFound();
  if (host.slice(host.length - SITE_SUFFIX.length) !== SITE_SUFFIX) return notFound();
  var label = host.slice(0, host.length - SITE_SUFFIX.length);
  if (!SLUG_RE.test(label) || RESERVED[label]) return notFound();

  return request;
}
