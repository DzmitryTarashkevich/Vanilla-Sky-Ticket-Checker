/**
 * HTTP utilities for consistent request handling
 */

/**
 * Extract cookies from response headers
 * @param {Object} headers - HTTP response headers
 * @returns {string} Cookie string
 */
function extractCookies(headers) {
  const rawCookies = headers.raw()['set-cookie'] || [];
  return rawCookies.map(cookie => cookie.split(';')[0]).join('; ');
}

/**
 * Create headers with origin and referer for a specific URL
 * @param {Object} baseHeaders - Base HTTP headers
 * @param {string} baseUrl - Base URL for origin
 * @param {string} refererUrl - Referer URL
 * @returns {Object} Headers object with origin and referer
 */
function createHeadersWithOrigin(baseHeaders, baseUrl, refererUrl) {
  return {
    ...baseHeaders,
    'Origin': baseUrl,
    'Referer': refererUrl
  };
}

/**
 * Create headers for JSON API requests
 * @param {Object} baseHeaders - Base HTTP headers
 * @returns {Object} Headers object for JSON requests
 */
function createJSONHeaders(baseHeaders) {
  return {
    ...baseHeaders,
    'Accept': 'application/json'
  };
}

module.exports = {
  extractCookies,
  createHeadersWithOrigin,
  createJSONHeaders
}; 