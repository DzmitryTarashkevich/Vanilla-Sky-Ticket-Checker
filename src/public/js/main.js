document.addEventListener('DOMContentLoaded', async function() {
    // Helper function to format date in Georgian timezone
    function formatDateGeorgian(date) {
        return date.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tbilisi' });
    }

    // Constants for DOM selectors to avoid repetition
    const CALENDAR_IDS = {
        FORWARD: 'progress-log',
        RETURN: 'return-progress-log'
    };
    
    const SELECTORS = {
        FLIGHT_CELL: '.calendar-cell.flight-cell',
        SELECTED_CELL: '.calendar-cell.selected'
    };
    
    // Centralized state object
    const state = {
        view: 'dashboard',          // 'dashboard' | 'route'
        defaults: null,             // default form values from /api/init-data
        dashboard: [],              // last-loaded dashboard summary DTOs
        currentRoute: null,         // { dep, arr } currently open in route view
        schedule: {
            forward: null,
            return: null
        },
        cities: {
            all: null,
            availableDestinations: null
        },
        selectedDates: {
            forward: null,
            return: null
        },
        booking: {
            forward: null,
            return: null
        }
    };
    
    // Cache DOM elements
    const DOM = {
        departure: document.getElementById('departure'),
        arrival: document.getElementById('arrival'),
        departureLoading: document.getElementById('departure-loading'),
        arrivalLoading: document.getElementById('arrival-loading'),
        scheduleContainer: document.getElementById('schedule-container'),
        checkReturn: document.getElementById('checkReturn'),
        startDate: document.getElementById('startDate'),
        endDate: document.getElementById('endDate'),
        forwardCalendar: document.getElementById('forward-calendar-container'),
        returnCalendar: document.getElementById('return-calendar-container'),
        progressLog: document.getElementById('progress-log'),
        returnProgressLog: document.getElementById('return-progress-log'),
        bookingSection: document.getElementById('booking-section')
    };
    
    // Get references to DOM elements
    const departureSelect = DOM.departure;
    const arrivalSelect = DOM.arrival;
    const departureLoading = DOM.departureLoading;
    const arrivalLoading = DOM.arrivalLoading;
    const scheduleContainer = DOM.scheduleContainer;
    const checkReturnCheckbox = DOM.checkReturn;
    const startDateInput = DOM.startDate;
    const endDateInput = DOM.endDate;
    
    // Initialize application with data from server.
    // Instant only: one /api/init-data call (pure DB reads) + one /api/dashboard
    // call (instant aggregate). NO destinations/schedule cascade on load.
    async function initializeApp() {
        try {
            const response = await fetch('/api/init-data');
            const data = await response.json();

            // Store data in state
            state.cities.all = data.cities;
            state.defaults = data.defaults;
            window.availableRoutes = data.routes;

            // Populate the modal's From-select and set default form values (no network)
            populateDepartureSelect();
            setFormDefaults(data.defaults);

            // Render the monitoring dashboard (one instant call)
            await renderDashboard();

            // Honor a bookmarked route in the URL (#/route/dep-arr) synchronously
            const routeFromHash = parseRouteHash();
            if (routeFromHash) {
                openRouteView(routeFromHash.dep, routeFromHash.arr);
            }
        } catch (error) {
            console.error('Failed to initialize app:', error);
            showError('Failed to load application data. Please refresh the page.');
        }
    }
    
    // Populate departure select with all cities
    function populateDepartureSelect() {
        departureSelect.innerHTML = '<option value="" disabled>Select departure city</option>';
        
        for (const [name, id] of Object.entries(state.cities.all)) {
            const option = document.createElement('option');
            option.value = id;
            option.textContent = name;
            departureSelect.appendChild(option);
        }
    }
    
    // Set all form defaults from server data
    function setFormDefaults(defaults) {
        // Set route defaults
        departureSelect.value = defaults.departure;
        arrivalSelect.value = defaults.arrival;
        
        // Set date defaults
        startDateInput.value = defaults.startDate;
        endDateInput.value = defaults.endDate;
        startDateInput.min = defaults.startDate;
        endDateInput.min = defaults.startDate;
        
        // Set passenger defaults
        document.getElementById('adultCount').value = defaults.adultCount;
        document.getElementById('childCount').value = defaults.childCount;
        document.getElementById('infantCount').value = defaults.infantCount;
        
        // Set other defaults
        document.getElementById('checkReturn').checked = defaults.checkReturn;
        document.getElementById('exactAmount').value = defaults.exactAmount;
        // NOTE: no destinations cascade here — destinations load only when the
        // user picks a From city in the Add-route modal.
    }

    // Show error message
    function showError(message) {
        // You can implement a more sophisticated error display here
        alert(message);
    }

    // Resolve a city name from its id using the static cities map ({name: id})
    function cityNameById(id) {
        if (!state.cities.all) return id;
        const entry = Object.entries(state.cities.all).find(([, cityId]) => String(cityId) === String(id));
        return entry ? entry[0] : id;
    }

    // ===================== DASHBOARD =====================

    // Human-friendly "x ago" from a timestamp (SQLite UTC or ISO). Extracted so
    // both cards and calendar cells share one implementation.
    function formatTimeAgo(ts) {
        if (!ts) return '';
        const date = ts.includes('T') ? new Date(ts) : new Date(ts + ' UTC');
        const diffMin = Math.floor((Date.now() - date.getTime()) / 60000);
        if (diffMin < 1) return 'just now';
        if (diffMin < 60) return `${diffMin}m ago`;
        const diffH = Math.floor(diffMin / 60);
        if (diffH < 24) return `${diffH}h ago`;
        const diffD = Math.floor(diffH / 24);
        return `${diffD}d ago`;
    }

    // localStorage snapshot of dates_with_tickets per route → "+N since last visit"
    function computeDelta(dep, arr, current) {
        const key = `vsc_snapshot_${dep}-${arr}`;
        let previous = null;
        try {
            const raw = localStorage.getItem(key);
            if (raw !== null) previous = parseInt(raw, 10);
        } catch (e) { /* localStorage unavailable */ }
        try { localStorage.setItem(key, String(current)); } catch (e) { /* ignore */ }
        if (previous === null || isNaN(previous)) return null; // first visit
        return current - previous;
    }

    // fetch() that rejects after `ms` instead of hanging forever (so an
    // unreachable/stalled server never leaves the dashboard stuck on skeletons).
    async function fetchWithTimeout(url, ms = 8000) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), ms);
        try {
            return await fetch(url, { signal: ctrl.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    // Fetch + render the monitoring dashboard. One instant call.
    async function renderDashboard() {
        const grid = document.getElementById('route-cards');
        const empty = document.getElementById('dashboard-empty');
        const errorBox = document.getElementById('dashboard-error');
        let summary = [];
        let failed = false;
        try {
            const resp = await fetchWithTimeout('/api/dashboard');
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            summary = await resp.json();
        } catch (error) {
            console.error('Error loading dashboard:', error);
            failed = true;
        }

        // On failure, drop the skeletons and show a clear, retryable error.
        if (failed) {
            grid.innerHTML = '';
            grid.classList.add('d-none');
            empty.classList.add('d-none');
            errorBox.classList.remove('d-none');
            return;
        }
        errorBox.classList.add('d-none');
        state.dashboard = Array.isArray(summary) ? summary : [];

        // Schedule horizon banner (awaited so cards can compare against the global horizon)
        await renderHorizon();

        if (state.dashboard.length === 0) {
            grid.innerHTML = '';
            grid.classList.add('d-none');
            empty.classList.remove('d-none');
            return;
        }

        empty.classList.add('d-none');
        grid.classList.remove('d-none');
        grid.innerHTML = '';
        state.dashboard.forEach(dto => grid.appendChild(renderRouteCard(dto)));
    }

    // Fetch + show the schedule-horizon banner. Hidden when no schedule is known.
    async function renderHorizon() {
        const banner = document.getElementById('schedule-horizon');
        let data = null;
        try {
            const resp = await fetchWithTimeout('/api/horizon');
            data = await resp.json();
        } catch (e) { /* keep hidden on error */ }

        state.globalHorizon = data && data.horizon ? data.horizon : null;
        if (!state.globalHorizon) {
            banner.classList.add('d-none');
            return;
        }
        document.getElementById('horizon-date').textContent = formatHorizonDate(state.globalHorizon);
        banner.classList.remove('d-none');
    }

    // "2026-08-31" → "31 Aug 2026 (~2 months out)"
    function formatHorizonDate(iso) {
        const d = new Date(iso + 'T00:00:00');
        const label = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
        const days = Math.round((d.getTime() - Date.now()) / 86400000);
        if (days <= 0) return label;
        const months = Math.round(days / 30);
        const rel = months >= 1 ? `~${months} month${months > 1 ? 's' : ''} out` : `${days} days out`;
        return `${label} (${rel})`;
    }

    // Build one route card DOM node from a dashboard DTO.
    function renderRouteCard(dto) {
        const tpl = document.getElementById('route-card-template').content.cloneNode(true);
        const col = tpl.querySelector('.col');
        const card = tpl.querySelector('.route-card');

        tpl.querySelector('.route-card-title').textContent = `${dto.departureName} → ${dto.arrivalName}`;

        // Availability chip (availability axis only)
        const chip = tpl.querySelector('.card-chip');
        if (dto.datesWithTickets > 0) {
            chip.textContent = 'Tickets available';
            chip.classList.add('card-chip--available');
        } else if (dto.checkedDates > 0) {
            chip.textContent = 'No tickets';
            chip.classList.add('card-chip--empty');
        } else {
            // Placeholder routes (known directions not yet downloaded) read more
            // clearly as "awaiting first check" than a generic "not checked yet".
            chip.textContent = dto.isPlaceholder ? 'Awaiting first check' : 'Not checked yet';
            chip.classList.add('card-chip--unchecked');
        }

        // Summary line + soonest date with tickets
        let summaryText;
        if (dto.isPlaceholder) {
            summaryText = 'Known route — refresh to download its schedule';
        } else if (dto.checkedDates === 0) {
            // Schedule downloaded but availability not checked yet.
            const n = dto.scheduledDates || 0;
            summaryText = `${n} scheduled date${n === 1 ? '' : 's'} — open to check availability`;
        } else {
            summaryText = `${dto.datesWithTickets} of ${dto.checkedDates} checked dates have tickets`;
            if (dto.soonestDateWithTickets) {
                summaryText += ` · next seats: ${dto.soonestDateWithTickets}`;
            }
        }
        tpl.querySelector('.route-card-summary').textContent = summaryText;

        // Delta vs last visit
        const deltaEl = tpl.querySelector('.route-card-delta');
        const delta = computeDelta(dto.departureId, dto.arrivalId, dto.datesWithTickets);
        if (delta !== null && delta !== 0) {
            deltaEl.textContent = delta > 0 ? `+${delta} since last visit` : `${delta} since last visit`;
            deltaEl.classList.add(delta > 0 ? 'text-success' : 'text-danger');
        } else {
            deltaEl.classList.add('d-none');
        }

        // Mini-strip: one tiny cell per scheduled date in the next 60 days
        const strip = tpl.querySelector('.mini-strip');
        dto.strip.forEach(d => {
            const cell = document.createElement('span');
            cell.className = 'mini-cell';
            if (d.hasTickets === 1) cell.classList.add('mini-has');
            else if (d.hasTickets === 0) cell.classList.add('mini-no');
            else cell.classList.add('mini-unchecked');
            cell.title = d.date;
            strip.appendChild(cell);
        });

        // Per-route horizon: last date this route flies (may be earlier than the
        // global booking window if the route flies less often).
        const horizonEl = tpl.querySelector('.route-card-horizon');
        if (dto.routeHorizon) {
            const endsEarly = state.globalHorizon && dto.routeHorizon < state.globalHorizon;
            horizonEl.textContent = `✈ through ${dto.routeHorizon}`;
            if (endsEarly) {
                horizonEl.classList.add('text-warning-emphasis');
                horizonEl.title = 'This route ends before the overall booking window — it flies less often.';
            }
        } else {
            horizonEl.classList.add('d-none');
        }

        // Freshness line
        const fresh = tpl.querySelector('.freshness');
        fresh.textContent = dto.lastChecked ? `checked ${formatTimeAgo(dto.lastChecked)}` : 'not checked';
        const stale = dto.lastChecked && (Date.now() - new Date(dto.lastChecked + ' UTC').getTime()) > 24 * 3600 * 1000;
        if (stale) fresh.classList.add('stale');

        // Click → open route view
        const open = () => openRouteView(dto.departureId, dto.arrivalId);
        card.addEventListener('click', open);

        return col;
    }

    // ===================== NAVIGATION =====================

    function syncHash(dep, arr) {
        const target = (dep && arr) ? `#/route/${dep}-${arr}` : '#/';
        if (window.location.hash !== target) {
            history.pushState(null, '', target);
        }
    }

    // Parse #/route/dep-arr from the URL. Returns {dep, arr} or null.
    function parseRouteHash() {
        const m = (window.location.hash || '').match(/^#\/route\/([^-]+)-([^-]+)$/);
        return m ? { dep: m[1], arr: m[2] } : null;
    }

    function showDashboard(updateHash = true) {
        state.view = 'dashboard';
        state.currentRoute = null;
        document.getElementById('route-view').classList.add('d-none');
        document.getElementById('dashboard-view').classList.remove('d-none');
        if (updateHash) syncHash(null, null);
        // Re-render so any just-completed check is reflected on the cards
        renderDashboard();
    }

    // Open the route-detail view for a route and load its (cached-first) calendar.
    async function openRouteView(dep, arr, updateHash = true) {
        state.view = 'route';
        state.currentRoute = { dep: String(dep), arr: String(arr) };

        // Keep the hidden selects in sync so existing booking/schedule code that
        // reads departureSelect.value / arrivalSelect.value keeps working.
        ensureSelectOption(departureSelect, dep, cityNameById(dep));
        ensureSelectOption(arrivalSelect, arr, cityNameById(arr));
        departureSelect.value = String(dep);
        arrivalSelect.value = String(arr);

        // Reset transient per-route state
        state.selectedDates.forward = null;
        state.selectedDates.return = null;
        state.booking.forward = null;
        state.booking.return = null;

        document.getElementById('dashboard-view').classList.add('d-none');
        document.getElementById('route-view').classList.remove('d-none');
        document.getElementById('route-view-title').textContent = `${cityNameById(dep)} → ${cityNameById(arr)}`;
        document.getElementById('booking-section').classList.add('hidden');

        if (updateHash) syncHash(dep, arr);

        // Load schedule + cached availability for this route (cache-first; live fallback)
        await loadFlightSchedule(dep, arr);
        updateRouteFreshness();
    }

    // Ensure a <select> contains an option with the given value (cards may open
    // a route whose option was never populated via the modal).
    function ensureSelectOption(select, value, label) {
        if (![...select.options].some(o => o.value === String(value))) {
            const opt = document.createElement('option');
            opt.value = String(value);
            opt.textContent = label;
            select.appendChild(opt);
        }
    }

    // Update the freshness + per-route horizon line in the route view.
    function updateRouteFreshness() {
        const el = document.getElementById('route-view-freshness');
        if (!el || !state.currentRoute) return;
        const dto = state.dashboard.find(d =>
            String(d.departureId) === state.currentRoute.dep &&
            String(d.arrivalId) === state.currentRoute.arr);

        const parts = [];
        parts.push(dto && dto.lastChecked ? `Last checked ${formatTimeAgo(dto.lastChecked)}` : 'Not checked yet');

        // Per-route horizon: prefer the DTO, else derive from the loaded schedule.
        let routeHorizon = dto ? dto.routeHorizon : null;
        if (!routeHorizon && state.schedule.forward) {
            const dates = [...(state.schedule.forward.from || []), ...(state.schedule.forward.to || [])]
                .filter(d => d >= new Date().toISOString().slice(0, 10));
            if (dates.length) routeHorizon = dates.sort().slice(-1)[0];
        }
        if (routeHorizon) {
            parts.push(`flights through ${routeHorizon}`);
        }
        el.textContent = parts.join(' · ');
        const endsEarly = routeHorizon && state.globalHorizon && routeHorizon < state.globalHorizon;
        el.title = endsEarly ? 'This route ends before the overall booking window — it flies less often.' : '';
    }

    // Enable the modal's "Open route" button only when both cities are picked.
    function updateModalOpenButton() {
        const btn = document.getElementById('modal-open-route-btn');
        if (btn) btn.disabled = !(departureSelect.value && arrivalSelect.value);
    }

    // Populate the modal's To-select with destinations for the chosen From city.
    // Uses cached routes when available, otherwise fetches the live destination
    // list from the airline. Called ONLY from the Add-route modal — never on load.
    async function updateDestinations(departureId) {
        let availableDestinations = window.availableRoutes
            .filter(route => route.from === departureId)
            .map(route => ({ id: route.to, name: route.toName }));

        // No cached destinations for this departure → fetch live from the airline
        if (availableDestinations.length === 0) {
            arrivalSelect.innerHTML = '<option value="" selected disabled>🔄 Loading destinations...</option>';
            arrivalSelect.disabled = true;
            try {
                const resp = await fetch(`/api/destinations/${departureId}`);
                if (resp.ok) {
                    const destinationIds = await resp.json();
                    availableDestinations = (Array.isArray(destinationIds) ? destinationIds : [])
                        .map(id => ({ id: String(id), name: cityNameById(id) }));

                    // Merge into the in-memory route cache so re-selecting is instant
                    availableDestinations.forEach(dest => {
                        const exists = window.availableRoutes.some(r => r.from === departureId && r.to === dest.id);
                        if (!exists) {
                            window.availableRoutes.push({
                                from: departureId,
                                to: dest.id,
                                fromName: cityNameById(departureId),
                                toName: dest.name
                            });
                        }
                    });
                }
            } catch (error) {
                console.error('Error loading live destinations:', error);
            } finally {
                arrivalSelect.disabled = false;
            }
        }

        // Clear and populate arrival select
        arrivalSelect.innerHTML = '<option value="" selected disabled>Select arrival city</option>';

        availableDestinations.forEach(dest => {
            const option = document.createElement('option');
            option.value = dest.id;
            option.textContent = dest.name;
            arrivalSelect.appendChild(option);
        });

        state.cities.availableDestinations = availableDestinations;
        updateModalOpenButton();
    }

    // Load flight schedule for a route
    async function loadFlightSchedule(departureId, arrivalId) {
        document.getElementById('forward-calendar-container').classList.remove('d-none');

        // Set route title from the cities map (selects may be empty when opened from a card)
        const departureText = cityNameById(departureId);
        const arrivalText = cityNameById(arrivalId);
        document.getElementById('forward-route').textContent = `${departureText} → ${arrivalText}`;

        // Show loading indicator
        const scheduleLoadingIndicator = document.getElementById('schedule-loading-indicator');
        if (scheduleLoadingIndicator) scheduleLoadingIndicator.classList.remove('d-none');

        // Show return schedule if needed
        if (checkReturnCheckbox.checked) {
            showReturnScheduleLoadingUI();
        } else {
            document.getElementById('return-calendar-container').classList.add('return-hidden');
        }
        
        try {
            // Load schedule (from DB first, then API if needed)
            const scheduleResp = await fetch(`/api/schedule/${departureId}/${arrivalId}`);
            state.schedule.forward = await scheduleResp.json();
            
            // Process and filter schedule dates
            const startDate = startDateInput.value;
            const endDate = endDateInput.value;
            const filteredDates = processScheduleDates(state.schedule.forward, startDate, endDate);
            
            // Create calendar with loading spinners for flight dates
            createCalendarWithSpinners(filteredDates, 'forward', 'progress-log');
            
            // Show booking section immediately after schedule loads
            updateBookingSection();
            
            // Load return flight schedule if needed
            if (checkReturnCheckbox.checked) {
                loadReturnFlightSchedule();
            }
        } catch (error) {
            document.getElementById('progress-log').innerHTML = 
                '<div class="calendar-loading text-danger">Error loading flight schedule</div>';
            const headerElement = document.getElementById('forward-calendar-header');
            if (headerElement) headerElement.textContent = 'Error';
        } finally {
            if (scheduleLoadingIndicator) scheduleLoadingIndicator.classList.add('d-none');
        }
    }
    
    // Function to show return schedule loading UI.
    // Toggles visibility only — column classes stay fixed (col-md-6) to avoid layout shift.
    function showReturnScheduleLoadingUI() {
        const returnContainer = document.getElementById('return-calendar-container');
        returnContainer.classList.remove('return-hidden');

        // Set route from cities map (reverse direction)
        const dep = state.currentRoute ? state.currentRoute.dep : departureSelect.value;
        const arr = state.currentRoute ? state.currentRoute.arr : arrivalSelect.value;
        document.getElementById('return-route').textContent = `${cityNameById(arr)} → ${cityNameById(dep)}`;

        // Show loading indicator
        const returnLoadingIndicator = document.getElementById('return-schedule-loading-indicator');
        if (returnLoadingIndicator) returnLoadingIndicator.classList.remove('d-none');
    }
    
    // Function to load return flight schedule
    async function loadReturnFlightSchedule() {
        // Reverse direction of the currently open route
        const dep = state.currentRoute ? state.currentRoute.dep : departureSelect.value;
        const arr = state.currentRoute ? state.currentRoute.arr : arrivalSelect.value;
        const departureId = arr; // Reverse direction
        const arrivalId = dep;   // Reverse direction

        if (!departureId || !arrivalId) return;
        
        const returnLoadingIndicator = document.getElementById('return-schedule-loading-indicator');
        
        try {
            // Load return schedule (from DB first, then API if needed)
            const returnScheduleResp = await fetch(`/api/schedule/${departureId}/${arrivalId}`);
            state.schedule.return = await returnScheduleResp.json();
            
            // Process and filter schedule dates
            const startDate = startDateInput.value;
            const endDate = endDateInput.value;
            const filteredDates = processScheduleDates(state.schedule.return, startDate, endDate);
            
                    // Create calendar with loading spinners for flight dates
        createCalendarWithSpinners(filteredDates, 'return', 'return-progress-log');
        
        // Update booking section after return schedule loads
        updateBookingSection();
    } catch (error) {
            document.getElementById('return-progress-log').innerHTML = 
                '<div class="calendar-loading text-danger">Error loading return flight schedule</div>';
            const headerElement = document.getElementById('return-calendar-header');
            if (headerElement) headerElement.textContent = 'Error';
        } finally {
            if (returnLoadingIndicator) returnLoadingIndicator.classList.add('d-none');
        }
    }
    
    // Вспомогательная функция для создания HTML сообщения загрузки
    function createLoadingMessage(text) {
        return `<div class="calendar-loading">
            <div class="spinner-border spinner-border-sm me-2" role="status"></div>
            ${text}
        </div>`;
    }
    

    
    // Простая функция для создания кнопки обновления  
    function addRefreshButton(cell, direction, dateString) {
        const dateElement = cell.querySelector('.calendar-date');
        if (!dateElement) return;

        const btn = document.createElement('span');
        btn.className = 'refresh-btn';
        btn.innerHTML = '↻';
        btn.title = 'Update this date';
        btn.onclick = (e) => {
            e.stopPropagation();
            refreshSingleDate(cell, direction, dateString);
        };
        dateElement.appendChild(btn);
    }
    
    // Показать/скрыть индикатор загрузки
    function setRefreshLoading(btn, isLoading) {
        if (isLoading) {
            btn.innerHTML = '<div class="loading-indicator" style="margin: 0; width: 14px; height: 14px;"></div>';
            btn.style.cursor = 'default';
        } else {
            btn.innerHTML = '↻';
            btn.style.cursor = 'pointer';
        }
    }
    
    // Helper function to process and filter schedule dates
    function processScheduleDates(schedule, startDate, endDate) {
        if (!schedule) return [];
        
        const allDates = Array.from(new Set([
            ...(schedule.from || []), 
            ...(schedule.to || [])
        ])).sort();
        
        return allDates.filter(date => date >= startDate && date <= endDate);
    }
    
    // Helper function to create DOM element with class
    function createElement(tag, className, textContent = '') {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (textContent) element.textContent = textContent;
        return element;
    }
    


    // Optimized function to create calendar with loading spinners for flight dates
    function createCalendarWithSpinners(dates, direction, calendarId) {
        const calendar = document.getElementById(calendarId);
        const headerElement = document.getElementById(direction === 'forward' ? 'forward-calendar-header' : 'return-calendar-header');
        calendar.innerHTML = '';
        
        if (dates.length === 0) {
            const startDate = startDateInput.value;
            const endDate = endDateInput.value;
            calendar.innerHTML = `<div class="calendar-loading">No scheduled flights for this route between ${startDate} and ${endDate}. Try a wider date range.</div>`;
            if (headerElement) headerElement.textContent = '';
            return;
        }
        
        // Create map for quick lookup of flight dates
        const flightDates = new Set(dates);
        
        // Determine date range for display
        const startDate = new Date(dates[0]);
        const endDate = new Date(dates[dates.length - 1]);
        
        // Create calendar for each month in range
        let currentDate = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
        const lastDate = new Date(endDate.getFullYear(), endDate.getMonth() + 1, 0);
        
        while (currentDate <= lastDate) {
            const monthCalendar = createMonthCalendarWithSpinners(currentDate, flightDates, direction);
            calendar.appendChild(monthCalendar);
            
            // Move to next month
            currentDate.setMonth(currentDate.getMonth() + 1);
        }
        
        // Hide the main calendar header since each month has its own header
        if (headerElement) {
            headerElement.style.display = 'none';
        }
        
        // Load saved data for this calendar after creation
        loadSavedDataForCalendar(direction, dates);
    }

    // Optimized function to create calendar for one month with table layout
    function createMonthCalendarWithSpinners(monthDate, flightDates, direction) {
        const year = monthDate.getFullYear();
        const month = monthDate.getMonth();
        const now = new Date();
        const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));

        // Get templates
        const monthTemplate = document.getElementById('month-calendar-template').content.cloneNode(true);
        const cellTemplate = document.getElementById('calendar-cell-template').content;

        // Populate month header
        monthTemplate.querySelector('.month-header').textContent = monthDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
        const tbody = monthTemplate.querySelector('tbody');
        
        // First and last day of month
        const firstDay = new Date(year, month, 1);
        const lastDay = new Date(year, month + 1, 0);
        
        // Determine which weekday the month starts (Monday = 0)
        let startWeekday = firstDay.getDay();
        startWeekday = startWeekday === 0 ? 6 : startWeekday - 1; // Convert Sunday to 6
        
        // Calculate calendar rows
        const totalCells = startWeekday + lastDay.getDate();
        const rows = Math.ceil(totalCells / 7);
        
        let dayCounter = 1;
        let currentTr = document.createElement('tr');
        tbody.appendChild(currentTr);
        
        for (let i = 0; i < rows * 7; i++) {
            const td = cellTemplate.cloneNode(true).firstElementChild;

            if (i % 7 === 0 && i > 0) {
                currentTr = document.createElement('tr');
                tbody.appendChild(currentTr);
            }

            if (i < startWeekday || dayCounter > lastDay.getDate()) {
                td.classList.add('empty');
            } else {
                // Valid day
                const cellDate = new Date(Date.UTC(year, month, dayCounter));
                const dateString = formatDateGeorgian(cellDate);
                const isToday = cellDate.toDateString() === today.toDateString();
                const hasFlights = flightDates.has(dateString);

                td.id = `schedule-cell-${dateString}-${direction}`;
                td.querySelector('.calendar-date').textContent = dayCounter;
                
                if (isToday) td.classList.add('today');
                
                if (hasFlights) {
                    td.querySelector('.calendar-status').innerHTML = '<span>In schedule</span>';
                    td.setAttribute('data-direction', direction);
                    td.setAttribute('data-date', dateString);
                    td.classList.add('flight-cell');
                    
                    // Add simple refresh button
                    addRefreshButton(td, direction, dateString);
                    
                    // Add click handler for cell
                    td.addEventListener('click', () => handleCellClick(td, direction, dateString));
                } else {
                    td.classList.add('other-month');
                }
                
                dayCounter++;
            }
            
            currentTr.appendChild(td);
        }

        return monthTemplate;
    }

    // Date initialization is now handled by initializeApp() using server data
    

    
    // Modal: picking a From city loads its destinations (the one intentional network hit)
    departureSelect.addEventListener('change', function() {
        updateModalOpenButton();
        updateDestinations(this.value);
    });

    // Modal: picking a To city just enables the "Open route" button
    arrivalSelect.addEventListener('change', function() {
        updateModalOpenButton();
    });

    checkReturnCheckbox.addEventListener('change', function() {
        if (this.checked && state.currentRoute) {
            showReturnScheduleLoadingUI();
            loadReturnFlightSchedule();
        } else {
            document.getElementById('return-calendar-container').classList.add('return-hidden');
            state.selectedDates.return = null;
        }
    });
    
    // Form submission handler
    async function handleFormSubmit(e) {
        e.preventDefault();
        
        // 1. Collect parameters from the form
        const params = collectFormParameters();
        if (!params) return;

        // 2. Reset booking data and rebuild calendars to show loading state
        state.booking.forward = null;
        state.booking.return = null;
        rebuildCalendars(params);

        // 3. Reset progress bar and initiate the check
        resetProgressState();
        try {
            await setupEventSource(params);
            // Refresh the in-memory dashboard so the card reflects this check
            // when the user navigates back.
            fetch('/api/dashboard').then(r => r.json()).then(d => {
                state.dashboard = Array.isArray(d) ? d : state.dashboard;
                updateRouteFreshness();
            }).catch(() => {});
        } catch (error) {
            alert('Error: ' + error.message);
        }
    }

    // Collects all data from the form
    function collectFormParameters() {
        const departure = departureSelect.value;
        const arrival = arrivalSelect.value;
        const startDate = startDateInput.value;
        const endDate = endDateInput.value;
        
        if (!startDate) {
            alert('Please select a start date');
            return null;
        }

        return {
            departure,
            arrival,
            startDate,
            endDate,
            checkReturn: checkReturnCheckbox.checked,
            checkMode: document.querySelector('input[name="checkMode"]:checked').value,
            exactAmount: document.getElementById('exactAmount').value,
            adultCount: document.getElementById('adultCount')?.value || 1,
            childCount: document.getElementById('childCount')?.value || 0,
            infantCount: document.getElementById('infantCount')?.value || 0
        };
    }

    // Rebuilds calendars to show a loading state before the check
    function rebuildCalendars(params) {
        // Rebuild forward calendar
        if (state.schedule.forward) {
            const allDates = Array.from(new Set([
                ...(state.schedule.forward.from || []), 
                ...(state.schedule.forward.to || [])
            ])).sort();
            
            const filteredDates = allDates.filter(date => date >= params.startDate && date <= params.endDate);
            createCalendarWithSpinners(filteredDates, 'forward', 'progress-log');
            
            document.querySelectorAll(`#${CALENDAR_IDS.FORWARD} ${SELECTORS.FLIGHT_CELL}`).forEach(cell => {
                setCellChecking(cell);
            });
            document.getElementById('forward-calendar-container').classList.remove('d-none');
        } else {
            document.getElementById('progress-log').innerHTML = createLoadingMessage('Loading flight schedule...');
        }

        // Rebuild return calendar
        if (params.checkReturn) {
            if (state.schedule.return) {
                const returnDates = Array.from(new Set([
                    ...(state.schedule.return.from || []), 
                    ...(state.schedule.return.to || [])
                ])).sort();
                
                const filteredReturnDates = returnDates.filter(date => date >= params.startDate && date <= params.endDate);
                createCalendarWithSpinners(filteredReturnDates, 'return', 'return-progress-log');

                document.querySelectorAll(`#${CALENDAR_IDS.RETURN} ${SELECTORS.FLIGHT_CELL}`).forEach(cell => {
                    setCellChecking(cell);
                });
                document.getElementById('return-calendar-container').classList.remove('return-hidden');
            } else {
                document.getElementById('return-progress-log').innerHTML = createLoadingMessage('Loading return flight schedule...');
            }
        } else {
            document.getElementById('return-calendar-container').classList.add('return-hidden');
            // Clear previous return flight data from UI
            document.querySelectorAll(`#${CALENDAR_IDS.RETURN} ${SELECTORS.FLIGHT_CELL}`).forEach(cell => {
                updateRowStatus(cell, { checkCompleted: true }); 
            });
        }
    }

    // Sets a calendar cell to its "checking" state
    function setCellChecking(cell) {
        const statusDiv = cell.querySelector('.calendar-status');
        const refreshBtn = cell.querySelector('.refresh-btn');
        if (statusDiv) {
            statusDiv.innerHTML = '<span>In schedule</span>';
            cell.classList.add('checking');
            cell.classList.remove('has-tickets', 'no-tickets');
        }
        if (refreshBtn) setRefreshLoading(refreshBtn, true);
    }

    // Set up and manage the Server-Sent Events source
    async function setupEventSource(params) {
        const response = await fetch('/api/check', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params)
        });

        if (!response.ok) {
            throw new Error('Server returned an error: ' + response.status);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        
        // Process the event stream
        function processStream() {
            return reader.read().then(({ done, value }) => {
                if (done) return;

                const chunk = decoder.decode(value, { stream: true });
                const events = chunk.split('\n\n').filter(Boolean);

                for (const eventString of events) {
                    if (eventString.startsWith('data: ')) {
                        try {
                            const event = JSON.parse(eventString.slice(6));
                            handleServerEvent(event);
                        } catch (e) {
                            console.error('Failed to parse SSE event:', e);
                        }
                    }
                }
                
                return processStream();
            });
        }
        
        await processStream();
    }

    // Handles events received from the server
    function handleServerEvent(event) {
        switch (event.type) {
            case 'progress':
                updateProgress(event.data);
                break;
            case 'saved_data':
                console.log('Saved data received:', event.data);
                handleSavedData(event.data);
                break;
            case 'complete':
                const completionProgressData = event.progress || {};
                updateProgress({
                    message: 'Check completed',
                    percent: 100,
                    completed: completionProgressData.completed,
                    total: completionProgressData.total,
                    state: 'completed',
                    stateChange: true,
                    stateTitle: 'Check completed'
                });
                break;
            case 'error':
                throw new Error(event.error);
        }
    }

    function handleSavedData(savedData) {
        // Process saved data and update the calendar
        savedData.forEach(record => {
            const date = record.date;
            const direction = record.direction;
            
            // Find the corresponding calendar cell
            const cellId = `schedule-cell-${date}-${direction}`;
            const cell = document.getElementById(cellId);
            
            if (cell) {
                // Update the cell with saved data
                const progress = {
                    date: date,
                    direction: direction,
                    hasTickets: record.hasTickets,
                    count: record.count,
                    time: record.time,
                    formBuildId: record.formBuildId,
                    lastChecked: record.lastChecked,
                    checkCompleted: true
                };
                
                updateRowStatus(cell, progress);
            }
        });
    }

    // Load saved data for calendar when it's created
    async function loadSavedDataForCalendar(direction, dates) {
        try {
            // For return direction, swap departure and arrival
            const departure = direction === 'return' ? arrivalSelect.value : departureSelect.value;
            const arrival = direction === 'return' ? departureSelect.value : arrivalSelect.value;
            
            if (!departure || !arrival || !dates || dates.length === 0) return;
            
            const startDate = dates[0];
            const endDate = dates[dates.length - 1];
            
            const response = await fetch(`/api/saved-data/${departure}/${arrival}?startDate=${startDate}&endDate=${endDate}`);
            if (!response.ok) return;
            
            const savedData = await response.json();
            
            // Update calendar cells with saved data
            savedData.forEach(record => {
                const cellId = `schedule-cell-${record.date}-${direction}`;
                const cell = document.getElementById(cellId);
                
                if (cell) {
                    // has_tickets is tri-state: 1 = available, 0 = sold out,
                    // NULL = date is in the schedule but availability hasn't been
                    // checked yet. Preserve undefined (not false) for NULL so the
                    // status renders "In schedule" rather than "No tickets".
                    const checked = record.has_tickets !== null && record.has_tickets !== undefined;
                    const progress = {
                        date: record.date,
                        direction: direction,
                        hasTickets: checked ? record.has_tickets === 1 : undefined,
                        count: record.ticket_count ? record.ticket_count.toString() : '',
                        time: record.flight_time || '',
                        formBuildId: record.form_build_id || '',
                        lastChecked: record.last_checked_at,
                        checkCompleted: checked,
                        bookingParams: record.booking_params ? JSON.parse(record.booking_params) : null
                    };

                    updateRowStatus(cell, progress);
                }
            });
            
            if (savedData.length > 0) {
                console.log(`Loaded ${savedData.length} saved records for ${direction} direction`);
            }
        } catch (error) {
            console.error('Error loading saved data for calendar:', error);
        }
    }
    document.getElementById('checkForm').addEventListener('submit', handleFormSubmit);
    
    // Update progress
    function updateProgress(progress) {
        // Handle state changes
        if (progress.stateChange) {
            const button = document.getElementById('check-tickets-btn');
            
            // Устанавливаем единый текст для любого режима проверки
            if (progress.state === 'checking') {
                button.textContent = 'Running...';
            } else if (progress.state === 'completed') {
                button.textContent = 'Check Tickets Availability';
            }
            
            if (progress.state === 'checking_quantity') {
                // Сначала сбрасываем прогресс-бар
                resetProgressState();
                
                // Принудительно устанавливаем все ячейки статуса для дат с билетами в статус "проверка количества"
                [...document.querySelectorAll('#progress-log .date-row'), 
                 ...document.querySelectorAll('#return-progress-log .date-row')].forEach(row => {
                    const radioBtn = row.querySelector('.flight-radio');
                    if (radioBtn && radioBtn.dataset.hasTickets === "true") {
                        const statusCell = row.querySelector('td:last-child');
                        if (statusCell) {
                            statusCell.innerHTML = createTicketStatus({checkingMax: true});
                        }
                    }
                });
                
            } else if (progress.state === 'completed') {
                completeProgress();
            }
        }
        
        // Update row status if date is provided
        if (progress.date) {
            const direction = progress.direction || 'forward';
            const tableId = direction === 'forward' ? 'progress-log' : 'return-progress-log';
            const row = findRowByDate(progress.date, tableId);
            
            if (row) {
                updateRowStatus(row, progress);
            }
        }
        
        // Update progress bar with server data (more reliable than DOM counting)
        if (progress.total !== undefined && progress.completed !== undefined) {
            updateProgressDisplay(progress.completed, progress.total);
        }
    }
    
    // Find calendar cell by date in specified calendar
    function findRowByDate(date, calendarId) {
        const displayDate = date.includes('/') ? convertDateFormat(date) : date;
        const cellId = `schedule-cell-${displayDate}-${calendarId === 'progress-log' ? 'forward' : 'return'}`;
        return document.getElementById(cellId);
    }
    
    // Update progress display
    function updateProgressDisplay(completed, total) {
        if (total === 0) return;
        
        const percent = Math.min(Math.round((completed / total) * 100), 100);
        const progressBar = document.getElementById('progress-bar');
        const progressInfo = document.getElementById('progress-info');
        
        progressBar.style.width = `${percent}%`;
        progressBar.setAttribute('aria-valuenow', percent);
        progressInfo.textContent = `${percent}% (${completed}/${total} dates checked)`;
        progressInfo.className = percent > 50 ? 'text-white' : 'text-dark';
    }
    
    // Reset progress state
    function resetProgressState() {
        const progressBar = document.getElementById('progress-bar');
        const progressInfo = document.getElementById('progress-info');
        
        // Принудительно сбрасываем значение прогресс-бара
        progressBar.style.width = '0%';
        progressBar.setAttribute('aria-valuenow', 0);
        progressBar.className = 'progress-bar progress-bar-striped progress-bar-animated';
        progressInfo.textContent = '0% (0/0 dates checked)';
        progressInfo.className = 'text-dark';
        
        // Не сбрасываем статусы билетов при переходе к этапу проверки количества
        // если это не начальная инициализация
        const isCheckingQuantity = document.getElementById('check-tickets-btn').textContent.includes('quantities');
        
        if (!isCheckingQuantity) {
            document.querySelectorAll(SELECTORS.FLIGHT_CELL).forEach(cell => {
                cell.dataset.hasTickets = "";
                cell.dataset.checkCompleted = "";
                cell.classList.remove('selected');
                const refreshBtn = cell.querySelector('.refresh-btn');
                if (refreshBtn) setRefreshLoading(refreshBtn, false);
            });
        }
    }
    
    // Complete progress
    function completeProgress() {
        const progressBar = document.getElementById('progress-bar');
        const progressInfo = document.getElementById('progress-info');
        const button = document.getElementById('check-tickets-btn');
        
        progressBar.className = 'progress-bar bg-success';
        progressInfo.className = 'text-white';
        button.textContent = 'Check Tickets Availability';
    }
    
    // Update calendar cell status
    function updateRowStatus(cell, progress) {
        const statusDiv = cell.querySelector('.calendar-status');
        const refreshBtn = cell.querySelector('.refresh-btn');
        if (!statusDiv) return;
        
        // Remove previous status classes
        cell.classList.remove('has-tickets', 'no-tickets', 'checking');
        
        // Update cell data and styling
        if (progress.hasTickets === true) {
            cell.dataset.params = JSON.stringify(progress.bookingParams || {});
            cell.dataset.count = progress.count || "1";
            cell.dataset.time = progress.time || "";
            cell.dataset.fbid = progress.formBuildId || "";
            cell.dataset.hasTickets = "true";
            cell.classList.add('has-tickets');
        } else if (progress.hasTickets === false) {
            cell.dataset.hasTickets = "false";
            cell.classList.add('no-tickets');
            if (progress.count !== undefined) {
                cell.dataset.count = progress.count;
            }
        } else if (progress.checkingMax || (!progress.hasTickets && progress.hasTickets !== false)) {
            cell.classList.add('checking');
        }
        
        // Mark as completed only when server explicitly says check is completed
        if (progress.checkCompleted) {
            cell.dataset.checkCompleted = "true";
        }
        
        // Update status div content
        statusDiv.innerHTML = createTicketStatus(progress);
        
        // Update refresh button state
        if (refreshBtn) {
            const isChecking = progress.checkingMax || (!progress.hasTickets && progress.hasTickets !== false && !progress.checkCompleted);
            setRefreshLoading(refreshBtn, isChecking);
        }
    }
    
    // Status cell content creators
    function createTicketStatus(progress) {
        // Извлекаем данные из объекта progress
        const { count, time, checkingMax, searchRange, lastChecked } = progress || {};
        
        let statusContent = '';
        let timeContent = '';
        let lastUpdateContent = '';
        
        if (checkingMax) {
            // Проверка максимального количества билетов - показываем диапазон
            const range = searchRange || '?';
            statusContent = `<span>${range}</span>`;
        } else if (progress.hasTickets === false) {
            // Нет билетов
            statusContent = `<span>No tickets</span>`;
        } else if (count) {
            // Известно точное количество билетов
            const countNum = parseInt(count);
            const ticketWord = countNum === 1 ? 'ticket' : 'tickets';
            statusContent = `<span>${count} ${ticketWord}</span>`;
        } else if (progress.hasTickets === true) {
            // Билеты доступны, но точное количество неизвестно
            statusContent = `<span>Available</span>`;
        } else if (progress.hasTickets === undefined && !progress.checkCompleted) {
            // Показываем "In schedule" пока идет проверка
            statusContent = `<span>In schedule</span>`;
        } else {
            // Пустой статус для неопределенного состояния
            statusContent = `<span></span>`;
        }
        
        // Добавляем время если оно есть
        if (time) {
            timeContent = `<div class="calendar-time">${time}</div>`;
        }
        
        // Добавляем время последнего обновления
        if (lastChecked) {
            // SQLite CURRENT_TIMESTAMP returns UTC time, need to handle it correctly
            let lastCheckDate;
            if (lastChecked.includes('T')) {
                // ISO format with timezone
                lastCheckDate = new Date(lastChecked);
            } else {
                // SQLite format without timezone - assume UTC
                lastCheckDate = new Date(lastChecked + ' UTC');
            }
            
            const now = new Date();
            const diffMinutes = Math.floor((now - lastCheckDate) / (1000 * 60));
            
            let timeAgo = '';
            if (diffMinutes < 1) {
                timeAgo = 'Just now';
            } else if (diffMinutes < 60) {
                timeAgo = `${diffMinutes}m ago`;
            } else if (diffMinutes < 1440) {
                const hours = Math.floor(diffMinutes / 60);
                timeAgo = `${hours}h ago`;
            } else {
                const days = Math.floor(diffMinutes / 1440);
                timeAgo = `${days}d ago`;
            }
            
            lastUpdateContent = `<div class="calendar-last-update" title="${lastCheckDate.toLocaleString()}">${timeAgo}</div>`;
        }
        
        return statusContent + timeContent + lastUpdateContent;
    }
    
    // Convert date from MM/DD/YYYY to YYYY-MM-DD format
    function convertDateFormat(dateStr) {
        if (dateStr.includes('/')) {
            const parts = dateStr.split('/');
            return `${parts[2]}-${parts[0].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
        }
        return dateStr;
    }
    
    // Простая функция обновления одной даты
    async function refreshSingleDate(cell, direction, dateString) {
        const departure = departureSelect.value;
        const arrival = arrivalSelect.value;
        
        if (!departure || !arrival) {
            alert('Please select cities first');
            return;
        }
        
        const btn = cell.querySelector('.refresh-btn');
        const statusDiv = cell.querySelector('.calendar-status');
        
        // Показываем что идет обновление
        if (btn) setRefreshLoading(btn, true);
        cell.classList.add('checking');
        cell.classList.remove('has-tickets', 'no-tickets');
        
        try {
            // Используем новый API endpoint для обновления одной даты
            // For return direction, swap departure and arrival
            const params = {
                departure: direction === 'return' ? arrival : departure,
                arrival: direction === 'return' ? departure : arrival,
                date: dateString,
                checkMode: document.querySelector('input[name="checkMode"]:checked').value,
                exactAmount: document.getElementById('exactAmount').value,
                adultCount: document.getElementById('adultCount')?.value || 1,
                childCount: document.getElementById('childCount')?.value || 0,
                infantCount: document.getElementById('infantCount')?.value || 0
            };
            
            const response = await fetch('/api/check-single', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(params)
            });
            
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                
                const chunk = decoder.decode(value);
                chunk.split('\n').forEach(line => {
                    if (line.startsWith('data: ')) {
                        try {
                            const event = JSON.parse(line.substring(6));
                            if (event.type === 'progress' && event.data.date === dateString) {
                                updateRowStatus(cell, event.data);
                            } else if (event.type === 'complete') {
                                console.log('Single date check completed');
                            }
                        } catch (e) {}
                    }
                });
            }
        } catch (error) {
            alert('Error: ' + error.message);
            if (statusDiv) statusDiv.innerHTML = '<span>Error</span>';
        } finally {
            if (btn) setRefreshLoading(btn, false);
        }
    }
    
    // Helper function to generate ticket info HTML
    function getTicketsInfoHTML(flightData) {
        if (!flightData.hasTickets) {
            return '<br><span class="ticket-info">No tickets available</span>';
        }
        
        const countNum = parseInt(flightData.count);
        if (isNaN(countNum) || flightData.count === 'Available') {
            return '<br><span class="ticket-info">Tickets available</span>';
        }
        
        return `<br><span class="ticket-info">Available tickets: ${countNum}</span>`;
    }
    
    // Helper function to render flight info
    function renderFlightInfo(flightData, departureText, arrivalText) {
        return flightData ? `
            <strong>${departureText} → ${arrivalText}</strong><br>
            Date: ${flightData.date}
            ${flightData.time ? `<br>Time: ${flightData.time}` : ''}
            ${getTicketsInfoHTML(flightData)}
        ` : null;
    }
    
    // Helper function to update flight container
    function updateFlightContainer(container, flightData, departureText, arrivalText, emptyMessage) {
        const content = renderFlightInfo(flightData, departureText, arrivalText);
        container.className = content ? 'selected-flight' : 'selected-flight-empty';
        container.innerHTML = content || emptyMessage;
    }
    
    // Update the booking section with selected flight data
    function updateBookingSection() {
        // Show booking section only in route view
        if (state.view === 'route') {
            DOM.bookingSection.classList.remove('hidden');
        }

        const departureText = cityNameById(departureSelect.value);
        const arrivalText = cityNameById(arrivalSelect.value);
        
        // Update forward flight
        updateFlightContainer(
            document.getElementById('selected-forward-flight'),
            state.booking.forward, 
            departureText, 
            arrivalText, 
            'No forward flight selected'
        );
        
        // Update return flight
        const returnContainer = document.getElementById('selected-return-flight');
        if (checkReturnCheckbox.checked) {
            returnContainer.classList.remove('d-none');
            updateFlightContainer(returnContainer, state.booking.return, arrivalText, departureText, 'No return flight selected');
        } else {
            returnContainer.classList.add('d-none');
        }
        
        updateBookingButtonStatus();
    }
    
    // Separate function for booking button status
    function updateBookingButtonStatus() {
        const bookingBtn = document.getElementById('go-to-booking-btn');
        const bookingWarning = document.getElementById('booking-warning');
        
        const forwardSelected = state.booking.forward !== null;
        const returnSelected = !checkReturnCheckbox.checked || state.booking.return !== null;
        const hasForwardTickets = state.booking.forward?.hasTickets;
        const hasReturnTickets = !checkReturnCheckbox.checked || state.booking.return?.hasTickets;
        
        bookingBtn.disabled = !(forwardSelected && returnSelected);
        
        if (forwardSelected && returnSelected && (!hasForwardTickets || !hasReturnTickets)) {
            bookingWarning.classList.remove('d-none');
        } else {
            bookingWarning.classList.add('d-none');
        }
    }
    

    
    // Handle Go to Booking button
    document.getElementById('go-to-booking-btn').addEventListener('click', function() {
        // Get passenger counts
        const adultCount = parseInt(document.getElementById('adultCount').value);
        const childCount = parseInt(document.getElementById('childCount').value);
        const infantCount = parseInt(document.getElementById('infantCount').value);
        const totalPassengers = adultCount + childCount + infantCount;
        
        if (totalPassengers > 0 && state.booking.forward) {
            // Create a temporary form for POST submission
            const form = document.createElement('form');
            form.method = 'post';
            form.action = 'https://ticket.vanillasky.ge/en/tickets';
            form.target = '_blank';
            
            // Add required parameters
            const params = {
                types: checkReturnCheckbox.checked ? '1' : '0',
                flight_type: checkReturnCheckbox.checked ? 'round' : 'oneway',
                departure: departureSelect.value,
                arrive: arrivalSelect.value,
                date_picker: state.booking.forward.date,
                person_count: totalPassengers,
                'person_types[adult]': adultCount,
                'person_types[child]': childCount,
                'person_types[infant]': infantCount,
                form_id: 'form_select_date',
                op: ''
            };
            
            // Override with forward flight booking data parameters if available
            if (state.booking.forward.params) {
                if (state.booking.forward.params.types) params.types = state.booking.forward.params.types;
                if (state.booking.forward.params.departure) params.departure = state.booking.forward.params.departure;
                if (state.booking.forward.params.arrive) params.arrive = state.booking.forward.params.arrive;
            }
            
            // Add form build ID if available for forward flight
            if (state.booking.forward.fbid) {
                params.form_build_id = state.booking.forward.fbid;
            }
            
            // Add return date if this is a round trip
            if (checkReturnCheckbox.checked && state.booking.return) {
                params.date_picker_arrive = state.booking.return.date;
                
                // Add return flight form build ID if available
                if (state.booking.return.fbid) {
                    // Если есть form_build_id для обратного рейса, используем его
                    params.form_build_id = state.booking.return.fbid;
                }
                
                // Override with return flight booking data parameters if available
                if (state.booking.return.params) {
                    // Для обратного рейса параметры могут отличаться
                    if (state.booking.return.params.form_build_id) {
                        params.form_build_id = state.booking.return.params.form_build_id;
                    }
                }
            }
            
            // Add parameters to form as hidden inputs
            for (const [key, value] of Object.entries(params)) {
                if (value !== undefined && value !== null) {
                    const input = document.createElement('input');
                    input.type = 'hidden';
                    input.name = key;
                    input.value = value;
                    form.appendChild(input);
                }
            }
            
            console.log('Booking parameters:', params);
            
            // Submit form and clean up
            document.body.appendChild(form);
            form.submit();
            document.body.removeChild(form);
        } else {
            alert('Please select at least one passenger');
        }
    });
    
    // Update booking section when return checkbox changes
    checkReturnCheckbox.addEventListener('change', function() {
        updateBookingSection();
    });
    

    
    // Date inputs re-render the calendar only when a route is already open.
    // Never fires a live call on load (route view starts closed).
    [startDateInput, endDateInput].forEach(input => {
        input.addEventListener('change', function() {
            if (state.view === 'route' && state.currentRoute) {
                loadFlightSchedule(state.currentRoute.dep, state.currentRoute.arr);
            }
        });
    });
    
    // Universal cell click handler
    function handleCellClick(cell, direction, dateString) {
        // Check return flight date restrictions
        if (direction === 'return' && state.selectedDates.forward && dateString < state.selectedDates.forward) {
            alert(`Return date cannot be earlier than departure date (${state.selectedDates.forward})`);
            return;
        }
        
        const calendarId = direction === 'forward' ? CALENDAR_IDS.FORWARD : CALENDAR_IDS.RETURN;
        
        // Remove previous selection
        document.querySelectorAll(`#${calendarId} ${SELECTORS.SELECTED_CELL}`).forEach(c => {
            c.classList.remove('selected');
        });
        
        // Select current cell
        cell.classList.add('selected');
        
        // Update selected dates for schedule selection
        if (direction === 'forward') {
            startDateInput.value = dateString;
            state.selectedDates.forward = dateString;
            
            // Reset return date if it's earlier than forward date
            if (checkReturnCheckbox.checked && state.selectedDates.return && state.selectedDates.return < dateString) {
                state.selectedDates.return = null;
                document.querySelectorAll(`#${CALENDAR_IDS.RETURN} ${SELECTORS.SELECTED_CELL}`).forEach(c => {
                    c.classList.remove('selected');
                });
            }
        } else {
            endDateInput.value = dateString;
            state.selectedDates.return = dateString;
        }
        
        // Always handle booking selection for any date in the schedule
        handleBookingSelection(cell, direction, dateString);
    }
    
    // Handle booking data selection
    function handleBookingSelection(cell, direction, dateString) {
        // Parse JSON data from cell attributes
        let params = {};
        try {
            const paramsString = cell.dataset.params;
            if (paramsString && paramsString !== 'undefined' && paramsString !== '{}') {
                params = JSON.parse(paramsString);
            }
        } catch (error) {
            // Silent error, use empty params
        }
        
        // Ensure basic parameters
        params.departure = params.departure || departureSelect.value;
        params.arrive = params.arrive || arrivalSelect.value;
        params.date_picker = params.date_picker || dateString;
        
        // Store booking data
        state.booking[direction] = {
            date: dateString,
            params,
            count: cell.dataset.count || "0",
            time: cell.dataset.time || "",
            fbid: cell.dataset.fbid || "",
            hasTickets: cell.dataset.hasTickets === "true"
        };
        
        // Update booking section
        updateBookingSection();
        
        // Show booking section
        document.getElementById('booking-section').classList.remove('hidden');
    }
    
    // Global click handler for flight cells
    document.addEventListener('click', function(e) {
        const cell = e.target.closest(SELECTORS.FLIGHT_CELL);
        if (cell && cell.dataset.direction && cell.dataset.date) {
            handleCellClick(cell, cell.dataset.direction, cell.dataset.date);
        }
    });
    

    
    // Add UI logic for check mode radio buttons
    document.querySelectorAll('input[name="checkMode"]').forEach(radio => {
        radio.addEventListener('change', function() {
            // Show or hide exact amount input based on selected mode
            const exactAmountContainer = document.getElementById('exactAmountContainer');
            exactAmountContainer.style.display = this.value === 'exact_amount' ? 'block' : 'none';
        });
    });
    
    // Initialize exact amount container visibility
    document.getElementById('exactAmountContainer').style.display = 
        document.getElementById('modeExactAmount').checked ? 'block' : 'none';
    
    // ===================== DASHBOARD / MODAL / NAV HANDLERS =====================

    const addRouteModal = new bootstrap.Modal(document.getElementById('add-route-modal'));

    function openAddRouteModal() {
        // Reset modal selects to defaults
        departureSelect.value = '';
        arrivalSelect.innerHTML = '<option value="" selected disabled>Select a From city first</option>';
        updateModalOpenButton();
        addRouteModal.show();
    }

    document.getElementById('add-route-btn').addEventListener('click', openAddRouteModal);
    document.getElementById('empty-add-route-btn').addEventListener('click', openAddRouteModal);

    // Modal confirm → open the route detail view
    document.getElementById('modal-open-route-btn').addEventListener('click', function() {
        const dep = departureSelect.value;
        const arr = arrivalSelect.value;
        if (!dep || !arr) return;
        addRouteModal.hide();
        openRouteView(dep, arr);
    });

    // Back to dashboard
    document.getElementById('back-to-dashboard').addEventListener('click', () => showDashboard());

    // Browser back/forward → sync the view to the URL hash
    window.addEventListener('popstate', function() {
        const route = parseRouteHash();
        if (route) {
            openRouteView(route.dep, route.arr, false);
        } else {
            showDashboard(false);
        }
    });

    // Refresh routes (dashboard overflow menu) — streams two-phase progress into
    // the #dashboard-progress block (phase label, bar, ETA, current direction).
    document.getElementById('refresh-routes-btn').addEventListener('click', async function() {
        const box = document.getElementById('dashboard-progress');
        const label = document.getElementById('refresh-phase-label');
        const eta = document.getElementById('refresh-eta');
        const bar = document.getElementById('refresh-bar');
        const current = document.getElementById('refresh-current');

        box.classList.remove('d-none');
        label.textContent = 'Discovering routes…';
        bar.style.width = '0%';
        bar.setAttribute('aria-valuenow', 0);
        bar.classList.add('progress-bar-striped', 'progress-bar-animated');
        current.textContent = '';
        eta.textContent = '';

        const fmtEta = s => s == null ? 'estimating…'
            : s < 60 ? `~${s}s left` : `~${Math.round(s / 60)} min left`;

        try {
            const response = await fetch('/api/refresh-routes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);

            const reader = response.body.getReader();
            const decoder = new TextDecoder();

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                decoder.decode(value).split('\n').forEach(line => {
                    if (!line.startsWith('data: ')) return;
                    let event;
                    try {
                        event = JSON.parse(line.substring(6));
                    } catch (e) {
                        console.error('Error parsing SSE event:', e);
                        return;
                    }

                    if (event.type === 'progress' && event.phase === 1) {
                        // Discovery has no known total → indeterminate striped bar.
                        label.textContent = `Discovering routes (${event.citiesProcessed}/${event.citiesTotal} cities)`;
                        bar.style.width = '100%';
                        bar.classList.add('progress-bar-striped', 'progress-bar-animated');
                        current.textContent = event.message || '';
                        eta.textContent = '';
                    } else if (event.type === 'phase-change' && event.phase === 2) {
                        bar.style.width = '0%';
                        bar.setAttribute('aria-valuenow', 0);
                        label.textContent = `Checking schedules (0/${event.total})`;
                    } else if (event.type === 'progress' && event.phase === 2) {
                        bar.style.width = `${event.percent}%`;
                        bar.setAttribute('aria-valuenow', event.percent);
                        label.textContent = `Checking schedules (${event.completed}/${event.total}) · ${event.percent}%`;
                        eta.textContent = fmtEta(event.etaSeconds);
                        if (event.current) {
                            const n = event.completed + 1; // event fires before the check runs
                            current.textContent = `${event.current.depName} → ${event.current.arrName} (${n}/${event.total})`;
                        }
                    } else if (event.type === 'complete') {
                        bar.style.width = '100%';
                        bar.setAttribute('aria-valuenow', 100);
                        bar.classList.remove('progress-bar-animated');
                        label.textContent = event.message || `Completed! ${event.saved} routes saved`;
                        eta.textContent = '';
                        current.textContent = '';
                        renderDashboard();
                    } else if (event.type === 'error') {
                        label.textContent = `Error: ${event.error}`;
                    }
                });
            }
        } catch (error) {
            label.textContent = `Error refreshing routes: ${error.message}`;
        } finally {
            setTimeout(() => box.classList.add('d-none'), 5000);
        }
    });

    document.getElementById('empty-preload-btn').addEventListener('click', () =>
        document.getElementById('refresh-routes-btn').click());

    // Horizon refresh = re-run the route refresh (repopulates schedules), then re-render.
    document.getElementById('horizon-refresh-btn').addEventListener('click', () =>
        document.getElementById('refresh-routes-btn').click());

    // Retry loading the dashboard after a connection error.
    document.getElementById('dashboard-retry-btn').addEventListener('click', () => renderDashboard());

    // Cleanup past dates. #dashboard-progress is now a structured block, so we
    // write status into its label and reset the bar/current for this operation.
    document.getElementById('cleanup-btn').addEventListener('click', async function() {
        const box = document.getElementById('dashboard-progress');
        const label = document.getElementById('refresh-phase-label');
        const bar = document.getElementById('refresh-bar');
        const eta = document.getElementById('refresh-eta');
        const current = document.getElementById('refresh-current');

        box.classList.remove('d-none');
        label.textContent = 'Cleaning up past dates…';
        bar.style.width = '0%';
        bar.setAttribute('aria-valuenow', 0);
        eta.textContent = '';
        current.textContent = '';
        try {
            const resp = await fetch('/api/cleanup', { method: 'POST' });
            const data = await resp.json();
            label.textContent = data.message || 'Cleanup complete';
            renderDashboard();
        } catch (error) {
            label.textContent = `Cleanup failed: ${error.message}`;
        } finally {
            setTimeout(() => box.classList.add('d-none'), 5000);
        }
    });

    // Initialize Bootstrap tooltips
    const tooltipTriggerList = document.querySelectorAll('[data-bs-toggle="tooltip"]');
    const tooltipList = [...tooltipTriggerList].map(tooltipTriggerEl => new bootstrap.Tooltip(tooltipTriggerEl));

    // Initialize the app
    initializeApp();
});
