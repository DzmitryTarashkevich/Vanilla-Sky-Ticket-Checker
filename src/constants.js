/**
 * Application constants
 */

// City IDs and names mapping
const CITY_NAMES = {
  '1': 'Tbilisi',
  '2': 'Ambrolauri',
  '4': 'Batumi',
  '5': 'Kutaisi',
  '6': 'Mestia',
  '7': 'Natakhtari',
  '8': 'Aktau'
};

// Generate reverse mapping from CITY_NAMES
const CITIES = Object.fromEntries(
  Object.entries(CITY_NAMES).map(([id, name]) => [name, id])
);

// Reliable directions from the airline's published schedule. These are always
// present, so we show them as placeholder cards immediately (even on a cold DB)
// and check them first during a refresh. Maintained as compact undirected
// city-id pairs; expanded below into both ordered directions.
const KNOWN_ROUTE_PAIRS = [
  ['7', '6'], // Natakhtari <-> Mestia
  ['7', '4'], // Natakhtari <-> Batumi
  ['7', '2'], // Natakhtari <-> Ambrolauri
  ['6', '5'], // Mestia <-> Kutaisi
];

// Both directions, as flat ordered records. Field names match the dashboard DTO
// so they are consumed directly by both the backend (refresh ordering) and the
// frontend (placeholder cards). IDs are strings to match CITY_NAMES keys and
// the DB's TEXT columns.
const KNOWN_ROUTES = KNOWN_ROUTE_PAIRS.flatMap(([a, b]) => ([
  { departureId: a, arrivalId: b, departureName: CITY_NAMES[a], arrivalName: CITY_NAMES[b] },
  { departureId: b, arrivalId: a, departureName: CITY_NAMES[b], arrivalName: CITY_NAMES[a] },
]));

// API endpoints
const API_ENDPOINTS = {
  BASE_URL: 'https://ticket.vanillasky.ge',
  TICKETS: '/en/tickets',
  CHECK_DEST: '/custom/check-dest',
  CHECK_FLIGHT: '/custom/check-flight'
};

// Default values
const DEFAULT_VALUES = {
  // Default route: Kutaisi -> Mestia
  DEPARTURE: '5',
  ARRIVAL: '6',
  // Default passenger counts
  ADULT_COUNT: 1,
  CHILD_COUNT: 0,
  INFANT_COUNT: 0,
  // Default booking settings
  CHECK_RETURN: false,
  EXACT_AMOUNT: 1
};

// Application settings
const APP_SETTINGS = {
  MAX_RETRIES: 3,
  SESSION_TIMEOUT: 5 * 60 * 1000, // 5 minutes
  MAX_WORKERS: 10,
  MAX_TICKETS: 30,
  COMMON_MAX: 10
};

// Check modes
const CHECK_MODES = {
  AVAILABILITY: 'availability',
  FIND_MAX: 'find_max',
  EXACT_AMOUNT: 'exact_amount'
};

// Processing states
const PROCESSING_STATES = {
  INITIAL: 'initial',
  CHECKING: 'checking',
  COMPLETED: 'completed'
};

// HTTP headers template
const HTTP_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:138.0) Gecko/20100101 Firefox/138.0',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
  'Accept-Encoding': 'gzip, deflate, br, zstd',
  'Connection': 'keep-alive',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1'
};

module.exports = {
  CITIES,
  CITY_NAMES,
  KNOWN_ROUTE_PAIRS,
  KNOWN_ROUTES,
  API_ENDPOINTS,
  DEFAULT_VALUES,
  APP_SETTINGS,
  CHECK_MODES,
  PROCESSING_STATES,
  HTTP_HEADERS
}; 