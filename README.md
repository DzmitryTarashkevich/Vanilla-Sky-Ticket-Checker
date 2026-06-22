# Vanilla Sky Ticket Checker

A Node.js tool to monitor ticket availability for [Vanilla Sky](https://ticket.vanillasky.ge) airline flights between Georgian cities. Provides a web interface and a CLI. Does not book tickets — generates direct booking links so you complete the purchase on the official site.

> **Disclaimer:** This project is not affiliated with Vanilla Sky. It uses publicly accessible endpoints for personal use only.

## Features

- **Monitoring dashboard** — landing page is a grid of route cards (well-known routes appear immediately; the rest as you check them), each showing last-known availability, a 60-day mini-strip, and how much it changed since your last visit
- Check ticket availability between any two destinations, with a calendar view and real-time progress updates (SSE)
- Find the maximum number of available tickets (binary search)
- Track availability over time in a local SQLite database
- **Schedule horizon** — see how far ahead the airline currently sells tickets, both globally and per route
- Shareable URL bookmarks for individual routes (generated automatically when you open a route)
- CLI for scripting and automation
- Example shell script for periodic monitoring with Telegram notifications

## Requirements

- Node.js 18+
- npm

`sqlite3` is a native module — `npm install` will compile it automatically. Make sure you have a C++ build toolchain available (`build-essential` on Linux, Xcode Command Line Tools on macOS).

## Installation

```bash
git clone https://github.com/DzmitryTarashkevich/Vanilla-Sky-Ticket-Checker.git
cd Vanilla-Sky-Ticket-Checker
npm install
```

## Web Interface (recommended)

```bash
npm start
# Open http://localhost:3000
```

The web UI is a **monitoring dashboard**:

- The landing page shows a card for each route, with its last-known availability, a 60-day mini-strip, and a "+N since last visit" delta. Well-known routes show up right away as "Awaiting first check" placeholders (even on a fresh install); routes you've actually checked are sorted to the top with live data.
- **+ Watch a new route** opens a dialog to pick a From/To city; confirming opens that route's detail view.
- The **route detail view** has the date-range form, check modes, the calendar, and live progress (SSE). Run a check here and the cards update. Individual routes are bookmarkable — the URL updates automatically as you navigate.
- A **schedule-horizon** banner shows the furthest date the airline currently sells across all routes; each route card also shows its own last flight date (which can be earlier if the route flies less often).
- The **⋯** menu refreshes all routes from the airline or cleans up past dates. A link to the airline's official schedule is in the header.

Nothing hits the network on load beyond two instant database reads — live airline calls happen only when you explicitly add a route or run a check.

The port can be changed via the `PORT` environment variable (see `.env.example`).

## CLI

Cities are given by **name** (case-insensitive).

```bash
# Check availability for a single date
node src/cli.js -d Kutaisi -a Mestia -s "2026-07-15"

# Check a date range
node src/cli.js -d Kutaisi -a Mestia -s "2026-07-01" -e "2026-07-31"

# Include return flights
node src/cli.js -d Kutaisi -a Mestia -s "2026-07-01" -e "2026-07-31" -r

# Find the maximum number of available tickets
node src/cli.js -d Kutaisi -a Mestia -s "2026-07-15" -q

# List all available cities
node src/cli.js -l

# Check available destinations from a city
node src/cli.js -cd Kutaisi

# Check the flight schedule for a route
node src/cli.js -cf "Kutaisi,Mestia"
```

All options: `node src/cli.js --help`

## Cities

Tbilisi, Ambrolauri, Batumi, Kutaisi, Mestia, Natakhtari, Aktau

(Run `node src/cli.js -l` for the current list.)

## Periodic Monitoring (check_date.sh)

`check_date.sh` is a shell script that polls specific routes on a target date until tickets are found on all of them. It calls `tg_notify "<message>"` for Telegram notifications — define this function yourself (see the comment block at the top of the script for a minimal `curl`-based example). Without it, results are logged to stdout only.

```bash
# Run with a custom date
TARGET_DATE="2026-08-20" ./check_date.sh

# Or edit TARGET_DATE inside the script
```

## Configuration

Copy `.env.example` to `.env` and adjust as needed:

```bash
cp .env.example .env
```

## How It Works

The app deals with three layers of information:

1. **Routes** — which destinations exist from a city (airline `check-dest` endpoint).
2. **Schedule** — which dates have scheduled flights on a route (airline `check-flight` endpoint, cached for 24h).
3. **Availability** — whether tickets are actually buyable on a given date, and how many. This is the expensive step:
   - Fetches a session cookie and `form_build_id` from the Vanilla Sky website.
   - Submits the flight search form with the requested date and passenger count.
   - Parses the HTML response to detect ticket availability and flight time.
   - Checks are parallelized with a worker pool and streamed back over SSE.

All results are stored in a local SQLite database (`data/tickets.db`, created automatically). The dashboard is derived from this database — checked routes become cards with live data, well-known routes are shown as placeholders until checked, and the schedule horizon is the furthest date stored. The database is excluded from the repository, so each user gets a fresh one on first run.

## Web API

The web server exposes these endpoints (all relative to `http://localhost:3000`):

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/init-data` | GET | Cities, cached routes, and default form values (instant) |
| `/api/dashboard` | GET | Per-route monitoring summary for the dashboard cards (instant) |
| `/api/horizon` | GET | Furthest scheduled date across all routes (instant) |
| `/api/cities` | GET | List of cities |
| `/api/destinations/:departureId` | GET | Live destinations from a city |
| `/api/schedule/:departureId/:arrivalId` | GET | Flight schedule for a route (cached or live) |
| `/api/saved-data/:departureId/:arrivalId` | GET | Stored ticket checks for a route/date range |
| `/api/check` | POST | Check availability across a date range (SSE) |
| `/api/check-single` | POST | Check a single date (SSE) |
| `/api/refresh-routes` | POST | Re-fetch all routes and schedules from the airline (SSE) |
| `/api/stats` | GET | Route statistics |
| `/api/cleanup` | POST | Delete checks for past dates |

## Running Tests

```bash
npm test
```

## License

MIT
