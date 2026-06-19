const express = require('express');
const path = require('path');
const TicketChecker = require('./ticketChecker');
const DataService = require('./dataService');
const { DEFAULT_VALUES, CITY_NAMES, KNOWN_ROUTES } = require('./constants');
const { getDefaultDateRange } = require('./dateUtils');

const app = express();
const PORT = process.env.PORT || 3000;

// Create single global DataService instance
const dataService = new DataService();

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// Get list of cities from DB (only cities that have routes)
app.get('/api/cities', async (req, res) => {
  try {
    const cities = await dataService.getAvailableCities();
    res.json(cities);
  } catch (error) {
    console.error('Error getting cities from DB:', error);
    // Fallback to constants if DB fails
    res.json(TicketChecker.getCities());
  }
});

// Get cached routes that have schedule data
app.get('/api/cached-routes', async (req, res) => {
  try {
    const routes = await dataService.getRoutesWithSchedule();
    res.json(routes);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Check destinations from a departure city
app.get('/api/destinations/:departureId', async (req, res) => {
  try {
    const checker = new TicketChecker({ dataService });
    const destinations = await checker.checkDestinations(req.params.departureId);
    res.json(destinations);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Check flight schedule between two cities (from DB first, then API if needed)
app.get('/api/schedule/:departureId/:arrivalId', async (req, res) => {
  try {
    const { departureId, arrivalId } = req.params;

    const route = await dataService.getRoute(departureId, arrivalId);

    let schedule;
    if (route && route.last_schedule_check) {
      const age = Date.now() - new Date(route.last_schedule_check).getTime();
      if (age < 24 * 60 * 60 * 1000) {
        schedule = await dataService.getRouteSchedule(departureId, arrivalId);
        // Only trust the cache if it actually has dates. An empty cached
        // schedule (e.g. saved from a cold session that returned nothing)
        // should not suppress a fresh live lookup.
        const cachedDates = (schedule.from || []).length + (schedule.to || []).length;
        if (cachedDates > 0) {
          console.log(`Using cached schedule for route ${departureId} → ${arrivalId}`);
          res.json(schedule);
          return;
        }
      }
    }

    console.log(`No usable cached schedule, fetching from API for route ${departureId} → ${arrivalId}`);
    const checker = new TicketChecker({ dataService });
    schedule = await checker.checkFlightSchedule(departureId, arrivalId);
    res.json(schedule);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get saved ticket data for a route and date range
app.get('/api/saved-data/:departureId/:arrivalId', async (req, res) => {
  try {
    const { departureId, arrivalId } = req.params;
    const { startDate, endDate } = req.query;
    
    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'startDate and endDate are required' });
    }
    
    const savedData = await dataService.getTicketChecks(departureId, arrivalId, startDate, endDate);
    res.json(savedData);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Check single date (for refresh functionality)
app.post('/api/check-single', async (req, res) => {
  try {
    const {
      departure,
      arrival,
      date,
      checkMode,
      exactAmount,
      adultCount,
      childCount,
      infantCount
    } = req.body;

    if (!departure || !arrival || !date) {
      return res.status(400).json({ error: 'departure, arrival, and date are required' });
    }

    console.log(`Checking single date: ${date} for route ${departure} → ${arrival}`);

    // Create SSE connection for progress updates
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    
    const checker = new TicketChecker({
      departure,
      arrival,
      startDate: new Date(date),
      endDate: new Date(date),
      checkReturn: false,
      checkMode: checkMode || 'availability',
      exactAmount: parseInt(exactAmount) || 1,
      adultCount: parseInt(adultCount) || 1,
      dataService,
      onProgress: (progress) => {
        res.write(`data: ${JSON.stringify({ type: 'progress', data: progress })}\n\n`);
      },
      onResult: (results) => {
        res.write(`data: ${JSON.stringify({ type: 'results', data: results })}\n\n`);
      }
    });

    const results = await checker.checkDate(new Date(date));
    
    res.write(`data: ${JSON.stringify({ 
      type: 'complete', 
      data: [results]
    })}\n\n`);
    res.end();
  } catch (error) {
    res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`);
    res.end();
  }
});

// Get route statistics
app.get('/api/stats', async (req, res) => {
  try {
    const stats = await dataService.getRouteStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Monitoring dashboard summary (instant DB read, one row per checked route)
app.get('/api/dashboard', async (req, res) => {
  try {
    const summary = await dataService.getDashboardSummary(KNOWN_ROUTES);
    res.json(summary);
  } catch (error) {
    console.error('Error getting dashboard summary:', error);
    res.status(500).json({ error: error.message });
  }
});

// Schedule horizon: how far ahead flights are currently published (instant DB read)
app.get('/api/horizon', async (req, res) => {
  try {
    const horizon = await dataService.getScheduleHorizon();
    res.json(horizon);
  } catch (error) {
    console.error('Error getting schedule horizon:', error);
    res.status(500).json({ error: error.message });
  }
});

// Cleanup old data
app.post('/api/cleanup', async (req, res) => {
  try {
    const deletedCount = await dataService.cleanupOldData();
    res.json({ message: `Cleaned up ${deletedCount} past date records` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Estimate seconds remaining from a trailing window of per-check durations (ms).
// Returns null until we have at least 2 samples so the UI shows "estimating…"
// instead of a wildly-off number, and a moving average so one slow (or cached,
// near-instant) check doesn't whipsaw the estimate.
function estimateEta(durations, remaining, window = 8) {
  if (durations.length < 2 || remaining <= 0) return null;
  const recent = durations.slice(-window);
  const avgMs = recent.reduce((a, b) => a + b, 0) / recent.length;
  return Math.round((avgMs * remaining) / 1000);
}

// Refresh all routes and schedules from the website.
// Two phases: (1) discover the full work list (known routes first, then crawl
// every city's destinations); (2) check each schedule, streaming real
// percent/ETA and the direction currently being downloaded.
app.post('/api/refresh-routes', async (req, res) => {
  try {
    // Create SSE connection for progress updates
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const nameById = id => CITY_NAMES[id] || String(id);
    // One shared checker reuses its schedule cache and session across the crawl.
    const checker = new TicketChecker({ dataService });
    const cityIds = Object.values(TicketChecker.getCities());

    // ---- Phase 1: discover the work list -----------------------------------
    const workList = []; // [{ departureId, arrivalId, depName, arrName }]
    const seen = new Set(); // ordered 'dep-arr' keys, dedupes known ∩ crawl

    const addJob = (departureId, arrivalId) => {
      const dep = String(departureId);
      const arr = String(arrivalId);
      const key = `${dep}-${arr}`;
      if (seen.has(key)) return;
      seen.add(key);
      workList.push({ departureId: dep, arrivalId: arr, depName: nameById(dep), arrName: nameById(arr) });
    };

    // Known routes lead the list so useful results appear first.
    for (const r of KNOWN_ROUTES) addJob(r.departureId, r.arrivalId);

    let citiesProcessed = 0;
    for (const departureId of cityIds) {
      citiesProcessed++;
      res.write(`data: ${JSON.stringify({
        type: 'progress',
        phase: 1,
        message: `Discovering routes from ${nameById(departureId)}…`,
        citiesProcessed,
        citiesTotal: cityIds.length
      })}\n\n`);

      try {
        const destinations = await checker.checkDestinations(departureId);
        for (const arrivalId of destinations) addJob(departureId, arrivalId);
      } catch (error) {
        console.error(`Discovery failed for ${nameById(departureId)}:`, error.message);
      }
    }

    // ---- Phase 2: check each schedule with real %/ETA ----------------------
    const total = workList.length;
    let completed = 0;
    let saved = 0;
    const durations = []; // trailing per-check ms for ETA

    res.write(`data: ${JSON.stringify({ type: 'phase-change', phase: 2, total, completed: 0 })}\n\n`);

    for (const job of workList) {
      // Announce the direction BEFORE the (slow) network call so the UI names
      // the route currently being downloaded.
      res.write(`data: ${JSON.stringify({
        type: 'progress',
        phase: 2,
        total,
        completed,
        percent: total ? Math.round((completed / total) * 100) : 0,
        saved,
        current: { dep: job.departureId, arr: job.arrivalId, depName: job.depName, arrName: job.arrName },
        etaSeconds: estimateEta(durations, total - completed)
      })}\n\n`);

      const t0 = Date.now();
      try {
        // checkFlightSchedule persists the route + schedule and caches the result.
        const schedule = await checker.checkFlightSchedule(job.departureId, job.arrivalId);
        const hasDates = (schedule.from || []).length > 0 || (schedule.to || []).length > 0;
        if (hasDates) saved++;
      } catch (error) {
        console.error(`Check failed ${job.depName} → ${job.arrName}:`, error.message);
      }

      completed++;
      durations.push(Date.now() - t0);
    }

    res.write(`data: ${JSON.stringify({
      type: 'complete',
      phase: 2,
      total,
      completed,
      saved,
      message: `Done — checked ${total} directions, ${saved} with flights.`
    })}\n\n`);
    res.end();

  } catch (error) {
    res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`);
    res.end();
  }
});

// Check ticket availability for a date range
app.post('/api/check', async (req, res) => {
  try {
    const {
      departure,
      arrival,
      startDate,
      endDate,
      checkReturn,
      checkMode,
      exactAmount,
      adultCount,
      childCount,
      infantCount
    } = req.body;

    console.log(`Starting fresh check with checkMode=${checkMode}`);

    // Create SSE connection for progress updates
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    
    const progressUpdates = [];
    
    const checker = new TicketChecker({
      departure,
      arrival,
      startDate: new Date(startDate),
      endDate: new Date(endDate || startDate),
      checkReturn,
      checkMode,
      exactAmount: parseInt(exactAmount) || 1,
      adultCount: parseInt(adultCount) || 1,
      dataService,
      onProgress: (progress) => {
        // Log for debugging
        if (progress.stateChange) {
          console.log(`State change: ${progress.stateTitle}`);
        }
        
        // Send progress update
        progressUpdates.push(progress);
        res.write(`data: ${JSON.stringify({ type: 'progress', data: progress })}\n\n`);
      },
      onResult: (results) => {
        // Results are ready, send them
        res.write(`data: ${JSON.stringify({ type: 'results', data: results })}\n\n`);
      }
    });

    const results = await checker.check();
    
    // Send final results and close the connection
    // Include the last progress data along with results
    const lastProgress = progressUpdates[progressUpdates.length - 1] || {};
    res.write(`data: ${JSON.stringify({ 
      type: 'complete', 
      data: results, 
      progress: lastProgress 
    })}\n\n`);
    res.end();
  } catch (error) {
    // Send error if something goes wrong
    res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`);
    res.end();
  }
});

// Initialize application data
app.get('/api/init-data', async (req, res) => {
  try {
    // Get cities
    const cities = TicketChecker.getCities();
    
    // Get all available routes from database
    const routes = await dataService.getAllRoutes();
    
    // Get default date range
    const defaultDateRange = getDefaultDateRange();
    const startDate = defaultDateRange.startDate.toISOString().split('T')[0];
    const endDate = defaultDateRange.endDate.toISOString().split('T')[0];
    
    // Prepare response
    const initData = {
      cities,
      routes: routes.map(route => ({
        from: route.departure_id,
        to: route.arrival_id,
        fromName: route.departure_name,
        toName: route.arrival_name
      })),
      defaults: {
        departure: DEFAULT_VALUES.DEPARTURE,
        arrival: DEFAULT_VALUES.ARRIVAL,
        startDate,
        endDate,
        adultCount: DEFAULT_VALUES.ADULT_COUNT,
        childCount: DEFAULT_VALUES.CHILD_COUNT,
        infantCount: DEFAULT_VALUES.INFANT_COUNT,
        checkReturn: DEFAULT_VALUES.CHECK_RETURN,
        exactAmount: DEFAULT_VALUES.EXACT_AMOUNT
      }
    };
    
    res.json(initData);
  } catch (error) {
    console.error('Error getting init data:', error);
    res.status(500).json({ error: 'Failed to get initialization data' });
  }
});


app.listen(PORT, async () => {
  console.log(`Server running at http://localhost:${PORT}`);
  
  // Perform cleanup on startup
  try {
    await dataService.cleanupOldData(); // Clean up past dates
  } catch (error) {
    console.error('Error during startup cleanup:', error);
  }
  
  // Schedule periodic cleanup (every 24 hours)
  setInterval(async () => {
    try {
      await dataService.cleanupOldData();
    } catch (error) {
      console.error('Error during periodic cleanup:', error);
    }
  }, 24 * 60 * 60 * 1000); // 24 hours in milliseconds
}); 