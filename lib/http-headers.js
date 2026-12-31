function securityHeaders(productionMode, https = productionMode) {
  const CSP_CONNECT_SRC = productionMode
    ? "'self'"
    : "'self' https://identitytoolkit.googleapis.com https://firestore.googleapis.com https://securetoken.googleapis.com";
  const CSP_STYLE_SRC = productionMode
    ? "'self' 'unsafe-inline'"
    : "'self' 'unsafe-inline' https://fonts.googleapis.com";
  const CSP_FONT_SRC = productionMode
    ? "'self' data:"
    : "'self' https://fonts.gstatic.com data:";

  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      `style-src ${CSP_STYLE_SRC}`,
      `font-src ${CSP_FONT_SRC}`,
      "img-src 'self' data: blob:",
      `connect-src ${CSP_CONNECT_SRC}`,
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'"
    ].join('; '),
    ...(https ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {})
  };
}

module.exports = { securityHeaders };
