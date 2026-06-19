const fetch = require('node-fetch');
const { API_ENDPOINTS, APP_SETTINGS, HTTP_HEADERS } = require('./constants');
const { extractCookies, createHeadersWithOrigin } = require('./httpUtils');

class SessionManager {
  constructor() {
    if (SessionManager.instance) {
      return SessionManager.instance;
    }
    
    this.BASE_URL = API_ENDPOINTS.BASE_URL;
    this.TICKETS_URL = `${this.BASE_URL}${API_ENDPOINTS.TICKETS}`;
    this.sessionCookies = null;
    this.formBuildId = null;
    this.lastSessionUpdate = 0;
    this.SESSION_TIMEOUT = APP_SETTINGS.SESSION_TIMEOUT;
    this.MAX_RETRIES = APP_SETTINGS.MAX_RETRIES;
    this.sessionPromise = null;
    
    // Standard headers for requests
    this.headers = createHeadersWithOrigin(HTTP_HEADERS, this.BASE_URL, this.TICKETS_URL);
    
    SessionManager.instance = this;
    console.log('SessionManager initialized');
  }
  
  async getSessionCookies() {
    const now = Date.now();
    
    // Return cached session if it's still valid
    if (this.sessionCookies && this.formBuildId && (now - this.lastSessionUpdate) < this.SESSION_TIMEOUT) {
      const sessionAge = Math.round((now - this.lastSessionUpdate) / 1000);
      console.log(`Using cached session (age: ${sessionAge}s)`);
      return { cookies: this.sessionCookies, formBuildId: this.formBuildId };
    }

    if (this.sessionPromise) {
      console.log('Waiting for in-progress session request');
      return this.sessionPromise;
    }

    this.sessionPromise = (async () => {
      let retries = 0;
      while (retries < this.MAX_RETRIES) {
        try {
          console.log('Fetching new session and cookies');
          const response = await fetch(this.TICKETS_URL, {
            method: 'GET',
            headers: this.headers
          });

          if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
          }

          const cookies = extractCookies(response.headers);
          const html = await response.text();
          const formBuildIdMatch = html.match(/name="form_build_id" value="([^"]+)"/);
          const formBuildId = formBuildIdMatch ? formBuildIdMatch[1] : null;

          if (!formBuildId) {
            throw new Error('Could not find form_build_id');
          }

          // Update timestamp after successful request
          const now = Date.now();
          
          // Cache the session
          this.sessionCookies = cookies;
          this.formBuildId = formBuildId;
          this.lastSessionUpdate = now;

          return { cookies, formBuildId };
        } catch (error) {
          retries++;
          if (retries === this.MAX_RETRIES) {
            console.error('Failed to get session cookies after', this.MAX_RETRIES, 'attempts:', error);
            throw error;
          }
          // Wait before retrying (exponential backoff)
          await new Promise(resolve => setTimeout(resolve, Math.pow(2, retries) * 1000));
        }
      }
    })();

    try {
      const result = await this.sessionPromise;
      return result;
    } finally {
      // Clear the promise after it's done
      this.sessionPromise = null;
    }
  }
  
  // Reset session (useful for testing or if session is invalid)
  resetSession() {
    this.sessionCookies = null;
    this.formBuildId = null;
    this.lastSessionUpdate = 0;
    this.sessionPromise = null;
    console.log('Session reset');
  }
}

// Export the class, not an instance
module.exports = {
  // Lazy initialization of the singleton
  getInstance: () => {
    if (!SessionManager.instance) {
      return new SessionManager();
    }
    return SessionManager.instance;
  }
}; 